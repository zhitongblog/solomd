//! MCP tool definitions + handlers.
//!
//! All seventeen tools live here. The five that write to disk (`write_note`,
//! `edit_note`, `append_to_note`, `autogit_rollback`, `export_note`) are gated
//! by `allow_write` — when false they return an error explaining how to enable
//! them, and they are still listed so clients see consistent capabilities
//! (this matches what most MCP servers do for safety toggles). The one
//! exception is `export_note` when its Node backend is missing: then it is
//! not listed at all, since no flag would make it work.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use rmcp::{
    ErrorData as McpError, ServerHandler,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, Content, Implementation, ServerCapabilities, ServerInfo},
    schemars::{self, JsonSchema},
    tool, tool_handler, tool_router,
};
use serde::{Deserialize, Serialize};
use tokio::process::Command as AsyncCommand;
use tracing::debug;

use crate::safety;
use crate::trace_reader;
use crate::workspace::{self, BacklinkRef, HeadingRef, NoteMeta, TagCount};

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct SoloMdServer {
    inner: Arc<ServerState>,
    tool_router: ToolRouter<Self>,
}

struct ServerState {
    /// Ordered list of `(alias, canonical_path)` workspaces. The first entry
    /// is the *default* — tool calls without an explicit `workspace`
    /// argument resolve to it (back-compat with single-workspace clients).
    workspaces: Vec<(String, PathBuf)>,
    allow_write: bool,
}

impl SoloMdServer {
    /// `workspaces` is required to be non-empty (the CLI parser enforces
    /// this); the first entry becomes the default workspace.
    pub fn new(workspaces: Vec<(String, PathBuf)>, allow_write: bool) -> Self {
        assert!(
            !workspaces.is_empty(),
            "SoloMdServer requires at least one workspace"
        );
        let mut tool_router = Self::tool_router();
        // `export_note` needs `app/scripts/solomd-export.mjs`, its
        // node_modules and `node` itself. The installed app ships none of
        // them, so advertising the tool there only produced a confusing
        // failure on the first call. Hide it unless the backend is present.
        if let Err(e) = export_backend() {
            debug!("export_note hidden: {e}");
            tool_router.remove_route("export_note");
        }
        Self {
            inner: Arc::new(ServerState {
                workspaces,
                allow_write,
            }),
            tool_router,
        }
    }

    /// Default workspace (first registered).
    fn default_workspace(&self) -> &Path {
        &self.inner.workspaces[0].1
    }

    /// Comma-separated list of registered aliases — used in error messages.
    fn known_aliases(&self) -> String {
        self.inner
            .workspaces
            .iter()
            .map(|(a, _)| a.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// Resolve a tool argument's `workspace` field to a concrete workspace
    /// path. Resolution order:
    ///
    /// 1. `None` → default workspace (back-compat).
    /// 2. `Some(s)` matches a registered alias → that alias's path.
    /// 3. `Some(s)` is an absolute path that canonicalises to a registered
    ///    workspace path → that workspace.
    /// 4. Otherwise → `Err`.
    pub fn resolve_workspace(&self, opt: Option<&str>) -> Result<&Path, String> {
        let s = match opt {
            None => return Ok(self.default_workspace()),
            Some(s) if s.is_empty() => return Ok(self.default_workspace()),
            Some(s) => s,
        };

        // Alias match (exact, case-sensitive — aliases are user-controlled
        // tokens, not file paths).
        for (alias, path) in &self.inner.workspaces {
            if alias == s {
                return Ok(path.as_path());
            }
        }

        // Absolute path match — canonicalise both sides so symlinks /
        // trailing slashes don't trip us up.
        let candidate = PathBuf::from(s);
        if candidate.is_absolute() {
            if let Ok(canon) = candidate.canonicalize() {
                for (_, path) in &self.inner.workspaces {
                    if path == &canon {
                        return Ok(path.as_path());
                    }
                }
            }
        }

        Err(format!(
            "unknown workspace: {s}. Available aliases: {}",
            self.known_aliases()
        ))
    }
}

// ---------------------------------------------------------------------------
// Tool parameter structs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ListNotesArgs {
    /// Optional sub-folder under the workspace root.
    #[serde(default)]
    pub folder: Option<String>,
    /// Maximum number of notes to return. Defaults to 100.
    #[serde(default)]
    pub limit: Option<u32>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ReadNoteArgs {
    /// Path to the note. May be absolute (inside the workspace) or relative.
    pub path: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct SearchArgs {
    /// Query string. Treated as a literal substring unless `mode == "regex"`.
    pub query: String,
    /// `"literal"` (default) or `"regex"`.
    #[serde(default)]
    pub mode: Option<String>,
    /// Cap on number of matches. Default 200.
    #[serde(default)]
    pub limit: Option<u32>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct GetBacklinksArgs {
    /// Note name (file stem) to search for as a wikilink target.
    pub note_name: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

/// Truly-empty args (no inputs, no workspace selector).
///
/// Currently unused — every tool now accepts an optional `workspace`. Kept
/// in case a future tool genuinely takes nothing.
#[allow(dead_code)]
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct EmptyArgs {}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ListTagsArgs {
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ListTasksArgs {
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
    /// `false` for open tasks only, `true` for completed only. Omit for both.
    #[serde(default)]
    pub done: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct SyncStatusArgs {
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct GetOutlineArgs {
    /// Path to the note.
    pub path: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct WriteNoteArgs {
    /// Path to the note (`.md`, `.markdown` or `.txt`). Created if it does
    /// not exist; missing folders inside the workspace are created too.
    pub path: String,
    /// New file content (UTF-8).
    pub content: String,
    /// If false (default), refuse to overwrite an existing file.
    #[serde(default)]
    pub allow_overwrite: Option<bool>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct EditNoteArgs {
    /// Path to an existing note (`.md`, `.markdown` or `.txt`).
    pub path: String,
    /// Exact text to find. Matched literally, not as a regex.
    pub old_string: String,
    /// Replacement text.
    pub new_string: String,
    /// Replace every occurrence instead of requiring a unique match.
    #[serde(default)]
    pub replace_all: Option<bool>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct AppendArgs {
    /// Path to an existing note.
    pub path: String,
    /// Text to append. A newline is added between existing content and the
    /// new text if the file does not already end with one.
    pub content: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub snippet: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct WriteResult {
    pub ok: bool,
    pub bytes_written: usize,
    pub path: String,
}

// ---------------------------------------------------------------------------
// v3.1 SoloMD-only tool args (autogit / sync / share)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct AutogitLogArgs {
    /// Path to the note (absolute or workspace-relative).
    pub path: String,
    /// Max commits to return (default 50, max 500).
    #[serde(default)]
    pub limit: Option<u32>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct AutogitDiffArgs {
    /// Path to the note.
    pub path: String,
    /// SHA (or short SHA) to diff. Defaults to comparing HEAD against
    /// the previous commit.
    #[serde(default)]
    pub sha: Option<String>,
    /// Base SHA (defaults to the parent of `sha`). Use this to compare
    /// arbitrary two commits.
    #[serde(default)]
    pub base: Option<String>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct AutogitRollbackArgs {
    /// Path to the note.
    pub path: String,
    /// SHA whose version of the file should overwrite the current
    /// working-tree copy.
    pub sha: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ShareUrlArgs {
    /// Path to the note.
    pub path: String,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

/// v4.1 — args for `export_note`. Drives `app/scripts/solomd-export.mjs`,
/// the same headless export tool the `solomd export` CLI uses, so MCP
/// clients can produce .docx / .html / .txt artifacts in a CI / agent
/// loop without a running SoloMD GUI. Engine parity with the in-app GUI
/// export — same markdown-it config, same `docx` library.
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ExportNoteArgs {
    /// Path to the source `.md` (relative to the workspace, or absolute
    /// inside it).
    pub path: String,
    /// Output format. One of: `html`, `md`, `txt`, `docx`. Defaults to
    /// `html`.
    #[serde(default)]
    pub format: Option<String>,
    /// Where to write the result. Defaults to a sibling file next to
    /// `path` with the format-appropriate extension. Pass an absolute
    /// path or a workspace-relative path to override. Missing folders are
    /// created inside the workspace only; outside it the folder must exist.
    #[serde(default)]
    pub output_path: Option<String>,
    /// Replace the output file if it already exists. Defaults to false:
    /// an existing file is never overwritten unless this is true.
    #[serde(default)]
    pub overwrite: Option<bool>,
    /// Workspace selector — alias or absolute path. Default = first workspace.
    #[serde(default)]
    pub workspace: Option<String>,
    /// v4.11 — promote plain-text numbered section lines (`6.2 标题`,
    /// `6.2.1 标题`) to real headings during export, mirroring the GUI's
    /// opt-in «编号章节自动转标题» setting and the CLI's
    /// `--number-headings` flag. Defaults to false.
    #[serde(default)]
    pub number_headings: Option<bool>,
    /// Embed local linked attachments as Base64 click-to-download links in
    /// exported HTML (mirrors GUI «嵌入链接附件» and CLI `--embed-attachments`).
    /// Defaults to true.
    #[serde(default)]
    pub embed_attachments: Option<bool>,
}

/// v4.0 Pillar 3 — args for `read_agent_trace`.
///
/// `workspace` is optional for back-compat with v3.x single-workspace
/// clients; if absent we fall back to the (currently single) workspace
/// the server was started with. P4's federation work will turn that into
/// a real "first registered workspace" lookup; for v4.0 it's a 1:1.
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
pub struct ReadAgentTraceArgs {
    /// Run id under `<workspace>/.solomd/agent-runs/<run_id>/`.
    pub run_id: String,
    /// Optional workspace override. Defaults to the server's workspace.
    #[serde(default)]
    pub workspace: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AutogitCommitMeta {
    pub sha: String,
    pub short_sha: String,
    pub author: String,
    pub time: i64,
    pub summary: String,
}

// ---------------------------------------------------------------------------
// Tool router
// ---------------------------------------------------------------------------

#[tool_router(router = tool_router)]
impl SoloMdServer {
    /// List notes in the workspace (metadata only — content is *not* loaded).
    #[tool(
        name = "list_notes",
        description = "List Markdown notes in a SoloMD workspace. Returns metadata only (path, name, title, mtime, size, summary). Use read_note to fetch full content. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn list_notes(
        &self,
        args: Parameters<ListNotesArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let limit = args.0.limit.unwrap_or(100).min(1000) as usize;
        let folder = match args.0.folder.as_deref() {
            Some(f) => safety::resolve_subfolder(workspace, f)
                .map_err(|e| McpError::invalid_params(e, None))?,
            None => workspace.to_path_buf(),
        };

        let mut metas: Vec<NoteMeta> = Vec::new();
        for path in workspace::walk_markdown_files(&folder) {
            match workspace::scan_meta(&path) {
                Ok(m) => metas.push(m),
                Err(e) => debug!("scan_meta failed for {}: {}", path.display(), e),
            }
            if metas.len() >= limit {
                break;
            }
        }
        metas.sort_by(|a, b| b.mtime.cmp(&a.mtime));
        let json = serde_json::json!({ "notes": metas, "count": metas.len() });
        Ok(CallToolResult::success(vec![
            Content::json(json).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Read the full content + parsed metadata of a single note.
    #[tool(
        name = "read_note",
        description = "Read a single Markdown note. Returns full content plus parsed front matter, headings, tags, and outbound wikilinks. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn read_note(
        &self,
        args: Parameters<ReadNoteArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let path = safety::resolve_in(workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let note = workspace::read_full(&path)
            .map_err(|e| McpError::internal_error(e, None))?;
        Ok(CallToolResult::success(vec![
            Content::json(note).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Search across notes. Prefers `rg` if on PATH, otherwise falls back to
    /// a Rust regex walk.
    #[tool(
        name = "search",
        description = "Search notes for a query. Returns up to `limit` matches with 3-line context. mode defaults to \"literal\"; pass \"regex\" for a regular-expression search. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn search(
        &self,
        args: Parameters<SearchArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let mode = args.0.mode.as_deref().unwrap_or("literal");
        let limit = args.0.limit.unwrap_or(200).min(1000) as usize;
        let regex = matches!(mode, "regex");
        let hits = if has_rg().await {
            search_with_rg(workspace, &args.0.query, regex, limit).await
        } else {
            search_native(workspace, &args.0.query, regex, limit)
        }
        .map_err(|e| McpError::internal_error(e, None))?;
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "hits": hits, "count": hits.len() }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Find every place that wikilinks `[[note_name]]`.
    #[tool(
        name = "get_backlinks",
        description = "Return wikilink-style backlinks (`[[note_name]]`) to the given note. Match is case-insensitive on the file stem. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn get_backlinks(
        &self,
        args: Parameters<GetBacklinksArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let needle = args.0.note_name.trim();
        if needle.is_empty() {
            return Err(McpError::invalid_params("note_name must not be empty", None));
        }
        let mut out: Vec<BacklinkRef> = Vec::new();
        for path in workspace::walk_markdown_files(workspace) {
            let note = match workspace::read_full(&path) {
                Ok(n) => n,
                Err(_) => continue,
            };
            for link in &note.wikilinks {
                if backlink_matches(&link.target, needle) {
                    let from_name = path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    out.push(BacklinkRef {
                        from_path: path.to_string_lossy().to_string(),
                        from_name,
                        line: link.line,
                        context: workspace::read_context(&path, link.line),
                    });
                }
            }
        }
        out.sort_by(|a, b| a.from_name.cmp(&b.from_name));
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "backlinks": out, "count": out.len() }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Aggregated tag counts across the vault.
    #[tool(
        name = "list_tags",
        description = "List every tag found in a workspace (body `#tag` and front-matter `tags:`), sorted by count desc. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn list_tags(
        &self,
        args: Parameters<ListTagsArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        use std::collections::HashMap;
        let mut by_tag: HashMap<String, (u32, Vec<String>)> = HashMap::new();
        for path in workspace::walk_markdown_files(workspace) {
            let note = match workspace::read_full(&path) {
                Ok(n) => n,
                Err(_) => continue,
            };
            let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
            for tag in &note.tags {
                if seen.insert(tag) {
                    let e = by_tag.entry(tag.clone()).or_insert_with(|| (0, vec![]));
                    e.0 += 1;
                    e.1.push(note.path.clone());
                }
            }
        }
        let mut out: Vec<TagCount> = by_tag
            .into_iter()
            .map(|(tag, (count, files))| TagCount { tag, count, files })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "tags": out, "count": out.len() }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Every checkbox in the workspace.
    ///
    /// The line numbers are counted over the file as it sits on disk, front
    /// matter included — a caller that wants to toggle a box has to seek to
    /// the same line the editor would, and counting from the body instead
    /// would silently shift every task in a note that has front matter.
    #[tool(
        name = "list_tasks",
        description = "Return every Markdown checkbox (`- [ ]` / `- [x]`) in the workspace, with its file, 1-based line number, done state, and text. Checkboxes inside fenced code blocks and front matter are skipped. Pass `done` to filter to open or completed tasks only, and `workspace` (alias or absolute path) to target a non-default workspace."
    )]
    pub async fn list_tasks(
        &self,
        args: Parameters<ListTasksArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let want_done = args.0.done;
        let mut out: Vec<serde_json::Value> = Vec::new();
        for path in workspace::walk_markdown_files(workspace) {
            let note = match workspace::read_full(&path) {
                Ok(n) => n,
                Err(_) => continue,
            };
            for task in workspace::extract_tasks(&note.content) {
                if want_done.is_some_and(|w| w != task.done) {
                    continue;
                }
                out.push(serde_json::json!({
                    "file": note.path,
                    "line": task.line,
                    "done": task.done,
                    "text": task.text,
                }));
            }
        }
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "tasks": out, "count": out.len() }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Heading outline for a note.
    #[tool(
        name = "get_outline",
        description = "Return the heading outline of a note, with level (1-6), text, and 1-based line number in the file (front matter counted, same as list_tasks and search). Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn get_outline(
        &self,
        args: Parameters<GetOutlineArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        let path = safety::resolve_in(workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let (_fm, body) = workspace::split_front_matter(&raw);
        // File line numbers, like list_tasks and search — not body-relative.
        let offset = workspace::body_line_offset(&raw, body);
        let headings: Vec<HeadingRef> = workspace::extract_headings(body)
            .into_iter()
            .map(|h| HeadingRef { line: h.line + offset, ..h })
            .collect();
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "outline": headings }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Write (or overwrite) a note. Gated by `--allow-write`.
    #[tool(
        name = "write_note",
        description = "Write a Markdown note to disk. Requires the server to be started with --allow-write. Only .md, .markdown and .txt paths inside the workspace are accepted; missing folders are created. Refuses to overwrite an existing file unless `allow_overwrite` is true. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn write_note(
        &self,
        args: Parameters<WriteNoteArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !self.inner.allow_write {
            return Err(McpError::invalid_request(
                "write_note is disabled. Restart solomd-mcp with --allow-write to enable it.",
                None,
            ));
        }
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        // Notes only: an agent with write access should not be able to drop
        // scripts or dotfiles into the vault under the name of a note.
        if !is_note_extension(Path::new(&args.0.path)) {
            return Err(McpError::invalid_params(
                "write_note only writes .md, .markdown or .txt files",
                None,
            ));
        }
        let (path, inside) = safety::resolve_new(workspace, &args.0.path)
            .map_err(|e| McpError::invalid_params(e, None))?;
        if !inside {
            return Err(McpError::invalid_params(
                format!("path {} escapes workspace {}", path.display(), workspace.display()),
                None,
            ));
        }
        let allow_overwrite = args.0.allow_overwrite.unwrap_or(false);
        if path.exists() && !allow_overwrite {
            return Err(McpError::invalid_request(
                format!(
                    "{} already exists. Pass allow_overwrite=true to replace it.",
                    path.display()
                ),
                None,
            ));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        }
        let bytes = args.0.content.len();
        std::fs::write(&path, args.0.content)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let result = WriteResult {
            ok: true,
            bytes_written: bytes,
            path: path.to_string_lossy().to_string(),
        };
        Ok(CallToolResult::success(vec![
            Content::json(result).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Replace an exact substring in an existing note. Gated by
    /// `--allow-write`.
    #[tool(
        name = "edit_note",
        description = "Replace exact text inside an existing note (.md, .markdown or .txt). Requires --allow-write. `old_string` must match exactly once unless `replace_all` is true; zero or multiple matches return an error. Matching is literal (not a regex), and the rest of the file — including BOM and CRLF line endings — is left untouched. Returns the replacement count and bytes written. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn edit_note(
        &self,
        args: Parameters<EditNoteArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !self.inner.allow_write {
            return Err(McpError::invalid_request(
                "edit_note is disabled. Restart solomd-mcp with --allow-write to enable it.",
                None,
            ));
        }
        if args.0.old_string.is_empty() {
            return Err(McpError::invalid_params(
                "old_string must not be empty",
                None,
            ));
        }
        if args.0.old_string == args.0.new_string {
            return Err(McpError::invalid_params(
                "old_string and new_string are identical; nothing to replace",
                None,
            ));
        }
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        // Same note-extension whitelist as `write_note` / `append_to_note`,
        // checked on both the caller-supplied path and the canonical target.
        if !is_note_extension(Path::new(&args.0.path)) {
            return Err(McpError::invalid_params(
                "edit_note only edits .md, .markdown or .txt files",
                None,
            ));
        }
        let path = safety::resolve_in(workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        if !is_note_extension(&path) {
            return Err(McpError::invalid_params(
                "edit_note only edits .md, .markdown or .txt files",
                None,
            ));
        }
        let existing = std::fs::read_to_string(&path)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let found = existing.matches(&args.0.old_string).count();
        if found == 0 {
            return Err(McpError::invalid_request(
                format!("old_string not found in {}", path.display()),
                None,
            ));
        }
        let replace_all = args.0.replace_all.unwrap_or(false);
        if found > 1 && !replace_all {
            return Err(McpError::invalid_request(
                format!(
                    "old_string matches {found} times in {}. Pass replace_all=true or include more context to make it unique.",
                    path.display()
                ),
                None,
            ));
        }
        let updated = if replace_all {
            existing.replace(&args.0.old_string, &args.0.new_string)
        } else {
            existing.replacen(&args.0.old_string, &args.0.new_string, 1)
        };
        let bytes = updated.len();
        std::fs::write(&path, &updated)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let result = serde_json::json!({
            "ok": true,
            "replacements": if replace_all { found } else { 1 },
            "bytes_written": bytes,
            "path": path.to_string_lossy(),
        });
        Ok(CallToolResult::success(vec![
            Content::json(result).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    // ---- v3.1 SoloMD-only tools (autogit / sync / share) -----------------

    /// List per-note commit history from SoloMD's AutoGit repo.
    #[tool(
        name = "autogit_log",
        description = "List the commit history for a single note from SoloMD's AutoGit repo (saves are auto-committed). Returns sha + short_sha + author + time (unix seconds) + summary, newest first. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn autogit_log(
        &self,
        args: Parameters<AutogitLogArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let path = safety::resolve_in(&workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let limit = args.0.limit.unwrap_or(50).min(500) as usize;
        let commits = tokio::task::spawn_blocking(move || autogit_log_inner(&workspace, &path, limit))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        let json = serde_json::json!({ "commits": commits, "count": commits.len() });
        Ok(CallToolResult::success(vec![
            Content::json(json).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Show the textual diff for one note between two AutoGit commits.
    #[tool(
        name = "autogit_diff",
        description = "Show a unified diff for one note between two AutoGit commits. Defaults: sha=HEAD, base=parent of sha. Returns the diff as a string plus the resolved sha/base. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn autogit_diff(
        &self,
        args: Parameters<AutogitDiffArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let path = safety::resolve_in(&workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let sha = args.0.sha.clone();
        let base = args.0.base.clone();
        let result = tokio::task::spawn_blocking(move || autogit_diff_inner(&workspace, &path, sha.as_deref(), base.as_deref()))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        Ok(CallToolResult::success(vec![
            Content::json(result).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Restore a note's content from a specific AutoGit commit. Gated by
    /// `--allow-write`. Writes through the AutoGit repo so the rollback
    /// itself becomes a new commit on top.
    #[tool(
        name = "autogit_rollback",
        description = "Restore a note's content from a specific AutoGit commit by overwriting the working tree. Requires --allow-write. The rollback is itself a new save (and thus a new AutoGit commit), so the prior history is preserved. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn autogit_rollback(
        &self,
        args: Parameters<AutogitRollbackArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !self.inner.allow_write {
            return Err(McpError::invalid_request(
                "autogit_rollback is disabled. Restart solomd-mcp with --allow-write to enable it.",
                None,
            ));
        }
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let path = safety::resolve_in(&workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let sha = args.0.sha.clone();
        let path_str = path.to_string_lossy().to_string();
        let bytes = tokio::task::spawn_blocking(move || autogit_rollback_inner(&workspace, &path, &sha))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        let result = WriteResult {
            ok: true,
            bytes_written: bytes,
            path: path_str,
        };
        Ok(CallToolResult::success(vec![
            Content::json(result).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Read SoloMD's GitHub-sync state for the workspace.
    #[tool(
        name = "sync_status",
        description = "Return SoloMD's GitHub-sync configuration for a workspace: linked remote, current branch, encryption flag, last push/pull timestamps. Reads .solomd/sync.json — does not require credentials. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn sync_status(
        &self,
        args: Parameters<SyncStatusArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let json = tokio::task::spawn_blocking(move || sync_status_inner(&workspace))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        Ok(CallToolResult::success(vec![
            Content::json(json).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Compute the public share URL for a note (only valid if the
    /// workspace is linked to a public GitHub repo).
    #[tool(
        name = "share_url",
        description = "Return the public solomd.app/share/ URL for a note. Only resolves to a real page if the workspace's linked repo is public; for private repos the URL exists but raw.githubusercontent.com will 404. Use sync_status first to check `private`. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn share_url(
        &self,
        args: Parameters<ShareUrlArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let path = safety::resolve_in(&workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        let json = tokio::task::spawn_blocking(move || share_url_inner(&workspace, &path))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e, None))?;
        Ok(CallToolResult::success(vec![
            Content::json(json).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// Append to an existing note. Gated by `--allow-write`.
    #[tool(
        name = "append_to_note",
        description = "Append text to an existing note (.md, .markdown or .txt). Requires --allow-write. A newline is inserted between existing content and new text if needed. Pass `workspace` (alias or absolute path) to target a non-default workspace; omit it to use the first registered workspace."
    )]
    pub async fn append_to_note(
        &self,
        args: Parameters<AppendArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !self.inner.allow_write {
            return Err(McpError::invalid_request(
                "append_to_note is disabled. Restart solomd-mcp with --allow-write to enable it.",
                None,
            ));
        }
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?;
        // #763 — Enforce the same note-extension whitelist as `write_note` on both
        // the caller-supplied path and the canonicalized target (so symlinks or
        // dotfiles like `.git/config` and `.solomd/*.json` can never be modified).
        if !is_note_extension(Path::new(&args.0.path)) {
            return Err(McpError::invalid_params(
                "append_to_note only appends to .md, .markdown or .txt files",
                None,
            ));
        }
        let path = safety::resolve_in(workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;
        if !is_note_extension(&path) {
            return Err(McpError::invalid_params(
                "append_to_note only appends to .md, .markdown or .txt files",
                None,
            ));
        }
        let mut existing = std::fs::read_to_string(&path)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        if !existing.ends_with('\n') && !existing.is_empty() {
            existing.push('\n');
        }
        existing.push_str(&args.0.content);
        let bytes = existing.len();
        std::fs::write(&path, existing)
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let result = WriteResult {
            ok: true,
            bytes_written: bytes,
            path: path.to_string_lossy().to_string(),
        };
        Ok(CallToolResult::success(vec![
            Content::json(result).map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// v4.1 — Headless export. Shells out to
    /// `app/scripts/solomd-export.mjs` (Node) so we share the engine the
    /// `solomd export` CLI uses + the in-app GUI's markdown-it config.
    ///
    /// Every export writes a file, so the tool is gated by `--allow-write`
    /// like the other write tools, wherever `output_path` points. It used
    /// to treat outside-the-workspace paths as harmless "derived
    /// artifacts", which let a read-only server overwrite any file the
    /// user could write. An existing file is never replaced unless the
    /// caller passes `overwrite: true`, and missing folders are only
    /// created inside the workspace.
    ///
    /// The tool is only listed when the script and `node` were found at
    /// startup (see `SoloMdServer::new`): the app bundle ships neither.
    #[tool(
        name = "export_note",
        description = "Export a Markdown note to html / md / txt / docx. Engine-parity with the SoloMD GUI export. Requires --allow-write (it writes a file). Args: `path` (workspace-relative), `format` (default html), optional `output_path` (default: sibling file next to `path` with format-appropriate extension; may be outside the workspace, but then its folder must exist), optional `overwrite` (default false: an existing output file is never replaced unless this is true), optional `number_headings` (promote plain-text numbered sections like 6.2 / 6.2.1 to headings, default false), optional `embed_attachments` (embed local linked attachments as Base64 click-to-download links in HTML, default true). Returns the absolute output path. Needs Node.js and a SoloMD source checkout with `pnpm install` run in app/."
    )]
    pub async fn export_note(
        &self,
        args: Parameters<ExportNoteArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !self.inner.allow_write {
            return Err(McpError::invalid_request(
                "export_note writes a file and is disabled. Restart solomd-mcp with --allow-write to enable it.",
                None,
            ));
        }
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let input_path = safety::resolve_in(&workspace, &args.0.path, true)
            .map_err(|e| McpError::invalid_params(e, None))?;

        let fmt = args.0.format.as_deref().unwrap_or("html").to_lowercase();
        if !matches!(fmt.as_str(), "html" | "md" | "txt" | "docx") {
            return Err(McpError::invalid_params(
                format!("unknown format: {fmt} (try html|md|txt|docx)"),
                None,
            ));
        }

        let requested = match args.0.output_path.as_deref() {
            Some(p) => p.to_string(),
            None => {
                let stem = input_path.file_stem().unwrap_or_default();
                let mut sibling = input_path.clone();
                sibling.set_file_name(format!("{}.{}", stem.to_string_lossy(), fmt));
                sibling.to_string_lossy().to_string()
            }
        };
        let (output_path, inside_workspace) = safety::resolve_new(&workspace, &requested)
            .map_err(|e| McpError::invalid_params(e, None))?;
        if output_path == input_path {
            return Err(McpError::invalid_params(
                "output_path is the source note itself; pick another file",
                None,
            ));
        }
        if output_path.exists() && !args.0.overwrite.unwrap_or(false) {
            return Err(McpError::invalid_request(
                format!(
                    "{} already exists. Pass overwrite=true to replace it.",
                    output_path.display()
                ),
                None,
            ));
        }
        match output_path.parent() {
            Some(parent) if inside_workspace => std::fs::create_dir_all(parent)
                .map_err(|e| McpError::internal_error(e.to_string(), None))?,
            Some(parent) if !parent.is_dir() => {
                return Err(McpError::invalid_params(
                    format!(
                        "folder does not exist: {} (export_note only creates folders inside the workspace)",
                        parent.display()
                    ),
                    None,
                ));
            }
            _ => {}
        }

        let script = find_export_script().map_err(|e| {
            McpError::internal_error(format!("export script not found: {e}"), None)
        })?;
        let script_dir = script.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();

        let mut cmd = AsyncCommand::new("node");
        cmd.arg(&script)
            .arg(&input_path)
            .arg("--format").arg(&fmt)
            .arg("--output").arg(&output_path)
            .arg("--workspace").arg(&workspace);
        if args.0.number_headings.unwrap_or(false) {
            cmd.arg("--number-headings");
        }
        if args.0.embed_attachments.unwrap_or(true) {
            cmd.arg("--embed-attachments");
        } else {
            cmd.arg("--no-embed-attachments");
        }
        let out = cmd
            .current_dir(&script_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await
            .map_err(|e| McpError::internal_error(format!("spawn node: {e}"), None))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(McpError::internal_error(
                format!("export failed: {stderr}"),
                None,
            ));
        }

        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({
                "output_path": output_path.to_string_lossy(),
                "format": fmt,
            }))
            .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }

    /// v4.0 Pillar 3 — return the agent trace for a single run.
    ///
    /// Reads `<workspace>/.solomd/agent-runs/<run_id>/trace.jsonl` and
    /// returns its lines as a JSON array, plus a count. Tolerates malformed
    /// lines (skipped, not errored) so partial / crashed runs are still
    /// inspectable. A run id with no trace on disk is an error, not an
    /// empty success, so a mistyped id can't pass for a run that did
    /// nothing. The reader is a slim duplicate of the canonical
    /// `app/src-tauri/src/trace.rs` parser — we don't path-dep into the
    /// app crate to keep `solomd-mcp` self-contained.
    #[tool(
        name = "read_agent_trace",
        description = "Return the agent run trace as an array of step objects. Lines from `<workspace>/.solomd/agent-runs/<run_id>/trace.jsonl`; an unknown run id is an error. Each step has ts (unix ms), seq (1-based), kind, plus kind-specific fields (provider/model/tool/result/...). See SoloMD v4 contracts C2 for the schema."
    )]
    pub async fn read_agent_trace(
        &self,
        args: Parameters<ReadAgentTraceArgs>,
    ) -> Result<CallToolResult, McpError> {
        let workspace = self
            .resolve_workspace(args.0.workspace.as_deref())
            .map_err(|e| McpError::invalid_params(e, None))?
            .to_path_buf();
        let run_id = args.0.run_id.trim().to_string();
        if !trace_reader::is_safe_run_id(&run_id) {
            return Err(McpError::invalid_params(
                format!("invalid run_id: {run_id:?}"),
                None,
            ));
        }
        let dir = workspace
            .join(".solomd")
            .join("agent-runs")
            .join(&run_id);
        if !dir.join("trace.jsonl").is_file() {
            return Err(McpError::invalid_params(
                format!("agent run not found: {run_id} (no .solomd/agent-runs/{run_id}/trace.jsonl)"),
                None,
            ));
        }
        let steps = tokio::task::spawn_blocking(move || trace_reader::read_trace(&dir))
            .await
            .map_err(|e| McpError::internal_error(format!("join: {e}"), None))?
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let count = steps.len();
        Ok(CallToolResult::success(vec![
            Content::json(serde_json::json!({ "steps": steps, "count": count }))
                .map_err(|e| McpError::internal_error(e.to_string(), None))?
        ]))
    }
}

// ---------------------------------------------------------------------------
// ServerHandler
// ---------------------------------------------------------------------------

#[tool_handler(router = self.tool_router)]
impl ServerHandler for SoloMdServer {
    fn get_info(&self) -> ServerInfo {
        let implementation =
            Implementation::new("solomd-mcp", env!("CARGO_PKG_VERSION")).with_title("SoloMD Vault");
        let aliases: Vec<&str> = self
            .inner
            .workspaces
            .iter()
            .map(|(a, _)| a.as_str())
            .collect();
        let workspace_blurb = if aliases.len() == 1 {
            format!("Single workspace registered: {}.", aliases[0])
        } else {
            format!(
                "Multiple workspaces registered: [{}]. The first ({}) is the default; pass `workspace: \"<alias>\"` (or an absolute path) to target a different one.",
                aliases.join(", "),
                aliases[0]
            )
        };
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(implementation)
            .with_instructions(format!(
                "Read and (optionally) write SoloMD Markdown notes vaults. \
                 Tools are read-only by default; restart with --allow-write to expose \
                 write_note + append_to_note + autogit_rollback + export_note. {workspace_blurb}"
            ))
    }
}

// ---------------------------------------------------------------------------
// Search backends
// ---------------------------------------------------------------------------

async fn has_rg() -> bool {
    AsyncCommand::new("rg")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map(|s| s.success())
        .unwrap_or(false)
}

async fn search_with_rg(
    root: &std::path::Path,
    query: &str,
    regex: bool,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let mut cmd = AsyncCommand::new("rg");
    cmd.arg("--json")
        .arg("--with-filename")
        .arg("--line-number")
        .arg("--column")
        .arg("--no-heading")
        .arg("--max-count")
        .arg(limit.to_string())
        .arg("--type-add")
        .arg("md:*.md")
        .arg("--type-add")
        .arg("md:*.markdown")
        .arg("--type-add")
        .arg("md:*.mdown")
        .arg("--type")
        .arg("md");
    if !regex {
        cmd.arg("--fixed-strings");
    }
    cmd.arg("--").arg(query).arg(root);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("rg failed to start: {e}"))?;
    if !output.status.success() && !output.status.code().map(|c| c == 1).unwrap_or(false) {
        // exit 1 == no matches; otherwise it's an error.
        return Err(format!(
            "rg exited with {:?}: {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let mut hits: Vec<SearchHit> = Vec::new();
    for line in output.stdout.split(|b| *b == b'\n') {
        if line.is_empty() {
            continue;
        }
        let v: serde_json::Value = match serde_json::from_slice(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("match") {
            continue;
        }
        let data = match v.get("data") {
            Some(d) => d,
            None => continue,
        };
        let path = data
            .pointer("/path/text")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        let line_no = data.get("line_number").and_then(|n| n.as_u64()).unwrap_or(0) as u32;
        // rg reports byte offsets; clients count characters, so a match
        // after CJK text would otherwise land several columns too far.
        let start = data
            .pointer("/submatches/0/start")
            .and_then(|n| n.as_u64())
            .unwrap_or(0) as usize;
        let column = match data.pointer("/lines/text").and_then(|t| t.as_str()) {
            Some(text) => char_column(text, start),
            None => start as u32 + 1,
        };
        let snippet = workspace::read_context(std::path::Path::new(&path), line_no);
        hits.push(SearchHit {
            path,
            line: line_no,
            column,
            snippet,
        });
        if hits.len() >= limit {
            break;
        }
    }
    Ok(hits)
}

fn search_native(
    root: &std::path::Path,
    query: &str,
    regex: bool,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let pattern = if regex {
        Some(regex_lite::Regex::new(query).map_err(|e| format!("invalid regex: {e}"))?)
    } else {
        None
    };
    let needle_lower = query.to_lowercase();
    let mut hits: Vec<SearchHit> = Vec::new();
    'outer: for path in workspace::walk_markdown_files(root) {
        let raw = match std::fs::read_to_string(&path) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for (line_idx, line) in raw.lines().enumerate() {
            let col = if let Some(re) = &pattern {
                re.find(line).map(|m| char_column(line, m.start()))
            } else {
                let lower = line.to_lowercase();
                lower.find(&needle_lower).map(|c| char_column(&lower, c))
            };
            if let Some(column) = col {
                hits.push(SearchHit {
                    path: path.to_string_lossy().to_string(),
                    line: (line_idx as u32) + 1,
                    column,
                    snippet: workspace::read_context(&path, (line_idx as u32) + 1),
                });
                if hits.len() >= limit {
                    break 'outer;
                }
            }
        }
    }
    Ok(hits)
}

/// Does wikilink `target` point at `note_name`? Mirrors the app's
/// path-suffix resolution (#278): case-insensitive, with or without the
/// extension, and a folder component on either side matches on whole
/// segments — `[[projects/sub/deep]]`, `[[deep.md]]` and `[[Deep]]` all
/// link to `deep`.
fn backlink_matches(target: &str, note_name: &str) -> bool {
    fn normalize(s: &str) -> String {
        let s = s.trim().replace('\\', "/").to_lowercase();
        for ext in [".md", ".markdown", ".mdown"] {
            if let Some(stem) = s.strip_suffix(ext) {
                return stem.to_string();
            }
        }
        s
    }
    let t = normalize(target);
    let n = normalize(note_name);
    t == n || t.ends_with(&format!("/{n}")) || n.ends_with(&format!("/{t}"))
}

// ---------------------------------------------------------------------------
// v3.1 inner helpers — git2 / sync.json / share URL
// ---------------------------------------------------------------------------

fn autogit_log_inner(
    workspace: &std::path::Path,
    note_path: &std::path::Path,
    limit: usize,
) -> Result<Vec<AutogitCommitMeta>, String> {
    let repo = git2::Repository::open(workspace)
        .map_err(|e| format!("not an AutoGit workspace: {e}"))?;
    let rel = note_path
        .strip_prefix(workspace)
        .map_err(|_| "note is outside the workspace".to_string())?;
    let mut walker = repo.revwalk().map_err(|e| e.to_string())?;
    walker.push_head().map_err(|e| e.to_string())?;

    let mut out: Vec<AutogitCommitMeta> = Vec::new();
    for oid in walker.flatten() {
        let commit = match repo.find_commit(oid) {
            Ok(c) => c,
            Err(_) => continue,
        };
        if !commit_touches(&repo, &commit, rel).unwrap_or(false) {
            continue;
        }
        let summary = commit.summary().unwrap_or("").to_string();
        let name = commit.author().name().unwrap_or("").to_string();
        out.push(AutogitCommitMeta {
            sha: commit.id().to_string(),
            short_sha: commit.id().to_string().chars().take(7).collect(),
            author: name,
            time: commit.time().seconds(),
            summary,
        });
    }
    // Sort newest-first by author time. Doing it in Rust dodges git2's
    // sorting modes — Sort::TIME is ascending, REVERSE is non-obvious,
    // and the resulting filter+visit order is fragile across history
    // shapes. A plain sort_by here is unambiguous.
    out.sort_by(|a, b| b.time.cmp(&a.time));
    out.truncate(limit);
    Ok(out)
}

fn commit_touches(
    repo: &git2::Repository,
    commit: &git2::Commit,
    rel: &std::path::Path,
) -> Result<bool, git2::Error> {
    let tree = commit.tree()?;
    let parent_tree = if commit.parent_count() > 0 {
        Some(commit.parent(0)?.tree()?)
    } else {
        None
    };
    let diff = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)?;
    let mut hit = false;
    diff.foreach(
        &mut |delta, _| {
            if delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .map(|p| p == rel)
                .unwrap_or(false)
            {
                hit = true;
            }
            true
        },
        None,
        None,
        None,
    )?;
    Ok(hit)
}

fn autogit_diff_inner(
    workspace: &std::path::Path,
    note_path: &std::path::Path,
    sha: Option<&str>,
    base: Option<&str>,
) -> Result<serde_json::Value, String> {
    let repo = git2::Repository::open(workspace)
        .map_err(|e| format!("not an AutoGit workspace: {e}"))?;
    let rel = note_path
        .strip_prefix(workspace)
        .map_err(|_| "note is outside the workspace".to_string())?;

    let new_oid = match sha {
        Some(s) => repo
            .revparse_single(s)
            .map_err(|e| format!("resolve {s}: {e}"))?
            .id(),
        None => {
            // Default: the most recent commit that actually touched this
            // path. Plain HEAD-vs-parent is misleading when HEAD only
            // changed *other* files — the diff would be empty even though
            // there's plenty of history for the requested path.
            let mut walker = repo.revwalk().map_err(|e| e.to_string())?;
            walker.push_head().map_err(|e| e.to_string())?;
            // Collect every commit that touches the path, then pick the
            // newest by author time. (Don't rely on revwalk sort modes.)
            let mut candidates: Vec<(git2::Oid, i64)> = Vec::new();
            for oid in walker.flatten() {
                if let Ok(c) = repo.find_commit(oid) {
                    if commit_touches(&repo, &c, rel).unwrap_or(false) {
                        candidates.push((oid, c.time().seconds()));
                    }
                }
            }
            candidates.sort_by(|a, b| b.1.cmp(&a.1));
            candidates
                .into_iter()
                .next()
                .map(|(oid, _)| oid)
                .ok_or_else(|| format!("no commit in this repo has touched '{}'", rel.display()))?
        }
    };
    let new_commit = repo.find_commit(new_oid).map_err(|e| e.to_string())?;
    let new_tree = new_commit.tree().map_err(|e| e.to_string())?;

    let base_commit = match base {
        Some(s) => Some(
            repo.revparse_single(s)
                .map_err(|e| format!("resolve {s}: {e}"))?
                .peel_to_commit()
                .map_err(|e| e.to_string())?,
        ),
        None => {
            if new_commit.parent_count() > 0 {
                Some(new_commit.parent(0).map_err(|e| e.to_string())?)
            } else {
                None
            }
        }
    };
    let base_tree = match &base_commit {
        Some(c) => Some(c.tree().map_err(|e| e.to_string())?),
        None => None,
    };

    let mut diff_opts = git2::DiffOptions::new();
    diff_opts.pathspec(rel.to_string_lossy().as_ref());
    let diff = repo
        .diff_tree_to_tree(base_tree.as_ref(), Some(&new_tree), Some(&mut diff_opts))
        .map_err(|e| e.to_string())?;

    let mut out = String::new();
    diff.print(git2::DiffFormat::Patch, |_d, _h, line| {
        let origin = line.origin();
        if origin == '+' || origin == '-' || origin == ' ' {
            out.push(origin);
        }
        out.push_str(std::str::from_utf8(line.content()).unwrap_or(""));
        true
    })
    .map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "sha": new_oid.to_string(),
        "base": base_commit.as_ref().map(|c| c.id().to_string()),
        "diff": out,
        "path": rel.to_string_lossy(),
    }))
}

fn autogit_rollback_inner(
    workspace: &std::path::Path,
    note_path: &std::path::Path,
    sha: &str,
) -> Result<usize, String> {
    let repo = git2::Repository::open(workspace)
        .map_err(|e| format!("not an AutoGit workspace: {e}"))?;
    let rel = note_path
        .strip_prefix(workspace)
        .map_err(|_| "note is outside the workspace".to_string())?;
    let object = repo
        .revparse_single(sha)
        .map_err(|e| format!("resolve {sha}: {e}"))?;
    let commit = object
        .peel_to_commit()
        .map_err(|e| format!("not a commit: {e}"))?;
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let entry = tree
        .get_path(rel)
        .map_err(|_| format!("file '{}' not in commit {}", rel.display(), sha))?;
    let blob = repo
        .find_blob(entry.id())
        .map_err(|e| format!("blob: {e}"))?;
    let bytes = blob.content().to_vec();
    let n = bytes.len();
    std::fs::write(note_path, bytes).map_err(|e| format!("write: {e}"))?;
    Ok(n)
}

fn sync_status_inner(workspace: &std::path::Path) -> Result<serde_json::Value, String> {
    let cfg_path = workspace.join(".solomd").join("sync.json");
    if !cfg_path.exists() {
        return Ok(serde_json::json!({
            "linked": false,
            "remote_url": null,
            "encrypted": false,
        }));
    }
    let raw = std::fs::read_to_string(&cfg_path).map_err(|e| e.to_string())?;
    // Refuse to invent state if the config is corrupted — same fail-closed
    // posture as the desktop app's github_push_inner / github_pull_inner.
    let mut value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("sync.json corrupted: {e}"))?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("linked".into(), serde_json::Value::Bool(true));
    }
    Ok(value)
}

fn share_url_inner(
    workspace: &std::path::Path,
    note_path: &std::path::Path,
) -> Result<serde_json::Value, String> {
    let cfg_path = workspace.join(".solomd").join("sync.json");
    if !cfg_path.exists() {
        return Err("workspace is not linked to a GitHub repo".into());
    }
    let raw = std::fs::read_to_string(&cfg_path).map_err(|e| e.to_string())?;
    let cfg: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("sync.json corrupted: {e}"))?;
    let remote = cfg
        .get("remote_url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "remote_url missing in sync.json".to_string())?;
    // Accept both https://github.com/<owner>/<repo>.git and the bare form.
    let owner_repo = parse_owner_repo(remote)
        .ok_or_else(|| format!("not a GitHub remote: {remote}"))?;
    let branch = cfg
        .get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("main")
        .to_string();
    let rel = note_path
        .strip_prefix(workspace)
        .map_err(|_| "note is outside the workspace".to_string())?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    let url = format!(
        "https://solomd.app/share/?repo={}&path={}&branch={}",
        urlencode(&owner_repo),
        urlencode(&rel_str),
        urlencode(&branch),
    );
    Ok(serde_json::json!({
        "url": url,
        "repo": owner_repo,
        "branch": branch,
        "path": rel_str,
        "warning": "Public share only renders if the linked repo is public. Use sync_status if unsure.",
    }))
}

fn parse_owner_repo(remote: &str) -> Option<String> {
    let trimmed = remote.trim().trim_end_matches('/').trim_end_matches(".git");
    let after = trimmed.split("github.com").nth(1)?.trim_start_matches([':', '/']);
    let parts: Vec<&str> = after.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 2 {
        Some(format!("{}/{}", parts[0], parts[1]))
    } else {
        None
    }
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// v3.1 unit tests for SoloMD-only inner helpers.
//
// These don't go through the MCP protocol layer — they call the inner
// functions directly so we can pin down behavior (fail-closed on bad
// sync.json, smart default for autogit_diff, branch-with-slash for share
// URL, etc.) without spinning up the JSON-RPC server.
// ---------------------------------------------------------------------------

/// 1-based character column of byte offset `byte` in `line`. Offsets that
/// fall inside a character (or past the end) are clamped.
fn char_column(line: &str, byte: usize) -> u32 {
    let mut end = byte.min(line.len());
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    line[..end].chars().count() as u32 + 1
}

/// `write_note` only creates notes; anything else is refused.
fn is_note_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "md" | "markdown" | "txt"))
        .unwrap_or(false)
}

/// Is `export_note` usable here? Needs the script and a working `node`.
/// Checked once at startup to decide whether the tool is listed.
fn export_backend() -> Result<PathBuf, String> {
    let script = find_export_script()?;
    let node_ok = std::process::Command::new("node")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !node_ok {
        return Err("node is not on PATH".into());
    }
    Ok(script)
}

/// Locate `app/scripts/solomd-export.mjs`, the Node tool that backs the
/// `export_note` MCP tool and the `solomd export` CLI subcommand.
///
/// Search order:
///   1. `$SOLOMD_EXPORT_SCRIPT` env var (explicit override).
///   2. `<exe-dir>/../app/scripts/solomd-export.mjs` (running from the
///      SoloMD repo's release build, e.g. `mcp-server/target/release/`).
///   3. `<exe-dir>/../../app/scripts/solomd-export.mjs` and
///      `<exe-dir>/../../../app/…` (running from a monorepo dev build,
///      e.g. `mcp-server/target/debug/`).
///   4. `<cwd>/app/scripts/solomd-export.mjs` (running from repo root).
///   5. `~/.solomd/solomd-export.mjs` (manually installed).
fn find_export_script() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("SOLOMD_EXPORT_SCRIPT") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Ok(pb);
        }
    }
    let exe = std::env::current_exe().ok();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(exe) = exe {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("../app/scripts/solomd-export.mjs"));
            candidates.push(parent.join("../../app/scripts/solomd-export.mjs"));
            candidates.push(parent.join("../../../app/scripts/solomd-export.mjs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("app/scripts/solomd-export.mjs"));
        candidates.push(cwd.join("../app/scripts/solomd-export.mjs"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join(".solomd/solomd-export.mjs"));
    }
    for c in &candidates {
        if c.is_file() {
            return c.canonicalize().map_err(|e| e.to_string());
        }
    }
    Err(format!(
        "tried {} candidate paths; set SOLOMD_EXPORT_SCRIPT to point at app/scripts/solomd-export.mjs",
        candidates.len()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fresh_repo(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("solomd-mcp-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // git init + identity (avoid test depending on user's git config)
        Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&dir).status().unwrap();
        Command::new("git").args(["config", "user.email", "test@local"]).current_dir(&dir).status().unwrap();
        Command::new("git").args(["config", "user.name", "Test"]).current_dir(&dir).status().unwrap();
        dir
    }

    fn commit(repo: &std::path::Path, path: &str, body: &str, msg: &str) {
        let full = repo.join(path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&full, body).unwrap();
        Command::new("git").args(["add", "."]).current_dir(repo).status().unwrap();
        Command::new("git").args(["commit", "-q", "-m", msg]).current_dir(repo).status().unwrap();
    }

    #[test]
    fn autogit_log_returns_only_commits_touching_path_newest_first() {
        let repo = fresh_repo("log");
        commit(&repo, "notes/foo.md", "v1\n", "initial: foo");
        // Sleep 1s so author times differ deterministically.
        std::thread::sleep(std::time::Duration::from_secs(1));
        commit(&repo, "notes/bar.md", "bar\n", "add: bar (does not touch foo)");
        std::thread::sleep(std::time::Duration::from_secs(1));
        commit(&repo, "notes/foo.md", "v2\n", "edit: foo round 2");

        let foo = repo.join("notes/foo.md");
        let log = autogit_log_inner(&repo, &foo, 50).unwrap();
        assert_eq!(log.len(), 2, "should skip the bar-only commit");
        assert_eq!(log[0].summary, "edit: foo round 2", "newest first");
        assert_eq!(log[1].summary, "initial: foo");
        assert!(log[0].time >= log[1].time);
    }

    #[test]
    fn autogit_diff_default_picks_most_recent_commit_touching_path() {
        let repo = fresh_repo("diff");
        commit(&repo, "notes/foo.md", "v1\n", "initial: foo");
        std::thread::sleep(std::time::Duration::from_secs(1));
        commit(&repo, "notes/foo.md", "v2\n", "edit: foo round 2");
        std::thread::sleep(std::time::Duration::from_secs(1));
        // HEAD doesn't touch foo — naive HEAD-vs-parent would diff empty.
        commit(&repo, "notes/bar.md", "bar\n", "add: bar (HEAD)");

        let foo = repo.join("notes/foo.md");
        let result = autogit_diff_inner(&repo, &foo, None, None).unwrap();
        let diff = result.get("diff").unwrap().as_str().unwrap();
        assert!(diff.contains("-v1"), "expected the foo edit diff, got: {diff}");
        assert!(diff.contains("+v2"), "expected the foo edit diff, got: {diff}");
    }

    #[test]
    fn autogit_rollback_overwrites_working_tree() {
        let repo = fresh_repo("roll");
        commit(&repo, "notes/foo.md", "first\n", "initial");
        let initial_sha = String::from_utf8(
            Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&repo).output().unwrap().stdout,
        )
        .unwrap()
        .trim()
        .to_string();
        commit(&repo, "notes/foo.md", "second\n", "round 2");

        let foo = repo.join("notes/foo.md");
        assert_eq!(fs::read_to_string(&foo).unwrap(), "second\n");
        let written = autogit_rollback_inner(&repo, &foo, &initial_sha).unwrap();
        assert_eq!(written, 6); // "first\n"
        assert_eq!(fs::read_to_string(&foo).unwrap(), "first\n");
    }

    #[test]
    fn sync_status_no_config_means_unlinked() {
        let repo = fresh_repo("st1");
        let v = sync_status_inner(&repo).unwrap();
        assert_eq!(v.get("linked").and_then(|x| x.as_bool()), Some(false));
    }

    #[test]
    fn sync_status_corrupted_json_fails_closed() {
        let repo = fresh_repo("st2");
        fs::create_dir_all(repo.join(".solomd")).unwrap();
        fs::write(repo.join(".solomd/sync.json"), b"{not valid json").unwrap();
        let err = sync_status_inner(&repo).unwrap_err();
        // Same posture as desktop github_push_inner: refuse to invent state.
        assert!(err.contains("corrupted"), "got: {err}");
    }

    #[test]
    fn sync_status_happy_path() {
        let repo = fresh_repo("st3");
        fs::create_dir_all(repo.join(".solomd")).unwrap();
        fs::write(
            repo.join(".solomd/sync.json"),
            br#"{"remote_url":"https://github.com/me/notes.git","branch":"main","encrypted":true}"#,
        )
        .unwrap();
        let v = sync_status_inner(&repo).unwrap();
        assert_eq!(v.get("linked").and_then(|x| x.as_bool()), Some(true));
        assert_eq!(v.get("encrypted").and_then(|x| x.as_bool()), Some(true));
        assert_eq!(v.get("branch").and_then(|x| x.as_str()), Some("main"));
    }

    #[test]
    fn share_url_handles_branch_with_slash() {
        let repo = fresh_repo("share");
        fs::create_dir_all(repo.join(".solomd")).unwrap();
        // Branch name contains '/' — used to be the share-page bug.
        fs::write(
            repo.join(".solomd/sync.json"),
            br#"{"remote_url":"https://github.com/owner/repo.git","branch":"feature/foo"}"#,
        )
        .unwrap();
        let note = repo.join("notes/a.md");
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, b"# A").unwrap();

        let v = share_url_inner(&repo, &note).unwrap();
        let url = v.get("url").unwrap().as_str().unwrap();
        // The slash in feature/foo must survive — encodeURIComponent on the
        // whole branch would turn it into %2F and 404 the share page.
        assert!(url.contains("branch=feature/foo"), "url={url}");
        assert!(url.contains("repo=owner/repo"));
        assert!(url.contains("path=notes/a.md"));
    }

    #[test]
    fn parse_owner_repo_handles_https_ssh_with_or_without_dot_git() {
        assert_eq!(parse_owner_repo("https://github.com/owner/repo.git"), Some("owner/repo".into()));
        assert_eq!(parse_owner_repo("https://github.com/owner/repo"), Some("owner/repo".into()));
        assert_eq!(parse_owner_repo("git@github.com:owner/repo.git"), Some("owner/repo".into()));
        assert_eq!(parse_owner_repo("https://gitlab.com/owner/repo.git"), None);
    }

    #[test]
    fn share_url_refuses_when_workspace_not_linked() {
        let repo = fresh_repo("nolink");
        let note = repo.join("notes/a.md");
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, b"# A").unwrap();
        let err = share_url_inner(&repo, &note).unwrap_err();
        assert!(err.contains("not linked"), "got: {err}");
    }

    // ----- v4.0 federation: SoloMdServer::resolve_workspace ----------------

    fn fresh_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("solomd-mcp-rw-{label}-{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_workspace_none_returns_default() {
        let a = fresh_dir("rw-default-a").canonicalize().unwrap();
        let b = fresh_dir("rw-default-b").canonicalize().unwrap();
        let server = SoloMdServer::new(
            vec![
                ("first".into(), a.clone()),
                ("second".into(), b.clone()),
            ],
            false,
        );
        // None falls through to the first registered workspace — back-compat
        // with single-workspace clients.
        assert_eq!(server.resolve_workspace(None).unwrap(), a.as_path());
        // Empty string is treated the same as None (defensive).
        assert_eq!(server.resolve_workspace(Some("")).unwrap(), a.as_path());
    }

    #[test]
    fn resolve_workspace_alias_match() {
        let a = fresh_dir("rw-alias-a").canonicalize().unwrap();
        let b = fresh_dir("rw-alias-b").canonicalize().unwrap();
        let server = SoloMdServer::new(
            vec![
                ("notes".into(), a.clone()),
                ("scratch".into(), b.clone()),
            ],
            false,
        );
        assert_eq!(server.resolve_workspace(Some("notes")).unwrap(), a.as_path());
        assert_eq!(server.resolve_workspace(Some("scratch")).unwrap(), b.as_path());
    }

    #[test]
    fn resolve_workspace_absolute_path_match() {
        let a = fresh_dir("rw-abs-a").canonicalize().unwrap();
        let server = SoloMdServer::new(vec![("only".into(), a.clone())], false);
        let s = a.to_string_lossy().to_string();
        let resolved = server.resolve_workspace(Some(&s)).unwrap();
        assert_eq!(resolved, a.as_path());
    }

    #[test]
    fn resolve_workspace_unknown_alias_errors_with_available_list() {
        let a = fresh_dir("rw-unknown-a").canonicalize().unwrap();
        let server = SoloMdServer::new(vec![("home".into(), a.clone())], false);
        let err = server.resolve_workspace(Some("bogus")).unwrap_err();
        assert!(err.contains("unknown workspace: bogus"), "got: {err}");
        assert!(err.contains("home"), "error should list available aliases, got: {err}");
    }

    #[test]
    fn resolve_workspace_unregistered_absolute_path_errors() {
        let a = fresh_dir("rw-bad-abs").canonicalize().unwrap();
        let server = SoloMdServer::new(vec![("only".into(), a.clone())], false);
        // /tmp itself is not a registered workspace — must reject even though
        // it canonicalises fine.
        let err = server.resolve_workspace(Some("/tmp")).unwrap_err();
        assert!(err.contains("unknown workspace"), "got: {err}");
    }

    #[test]
    fn resolve_workspace_single_workspace_back_compat() {
        // Exactly the legacy case: one workspace, no alias arg ever passed.
        // This is what every existing single-`--workspace` client does.
        let a = fresh_dir("rw-legacy").canonicalize().unwrap();
        let server = SoloMdServer::new(vec![("legacy".into(), a.clone())], false);
        assert_eq!(server.resolve_workspace(None).unwrap(), a.as_path());
        // And the alias still works if a curious client sends one.
        assert_eq!(
            server.resolve_workspace(Some("legacy")).unwrap(),
            a.as_path()
        );
    }

    // ----- get_backlinks -----------------------------------------------------

    /// Backlink sources, by file name, for `note_name`.
    fn backlinks_from(server: &SoloMdServer, note_name: &str) -> Vec<String> {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let res = rt
            .block_on(server.get_backlinks(Parameters(GetBacklinksArgs {
                note_name: note_name.into(),
                workspace: None,
            })))
            .unwrap();
        let text = &res.content[0].as_text().unwrap().text;
        let v: serde_json::Value = serde_json::from_str(text).unwrap();
        v["backlinks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["from_name"].as_str().unwrap().to_string())
            .collect()
    }

    /// `[[folder/note]]` and `[[note.md]]` link to `note` just like
    /// `[[Note]]` does, the `name` that `list_notes` returns (`note.md`)
    /// works as `note_name`, and a link in fenced code is not a backlink.
    #[test]
    fn get_backlinks_matches_folder_paths_and_extensions_but_not_fences() {
        let dir = fresh_dir("backlinks").canonicalize().unwrap();
        fs::create_dir_all(dir.join("projects/sub")).unwrap();
        fs::write(dir.join("projects/sub/deep.md"), "# Deep\n").unwrap();
        fs::write(dir.join("a.md"), "See [[projects/sub/deep|Deep note]].\n").unwrap();
        fs::write(dir.join("b.md"), "See [[deep.md]].\n").unwrap();
        fs::write(dir.join("c.md"), "See [[Deep]].\n").unwrap();
        fs::write(dir.join("d.md"), "See [[other/deep]].\n").unwrap();
        fs::write(dir.join("e.md"), "```\nexample: [[deep]]\n```\n").unwrap();
        fs::write(dir.join("f.md"), "See [[undeep]].\n").unwrap();
        let server = SoloMdServer::new(vec![("v".into(), dir)], false);

        let all = vec!["a.md", "b.md", "c.md", "d.md"];
        assert_eq!(backlinks_from(&server, "deep"), all);
        assert_eq!(backlinks_from(&server, "deep.md"), all);
        // A folder in the query narrows on whole segments: `[[other/deep]]`
        // is a different note, a bare `[[deep]]` may be this one.
        assert_eq!(
            backlinks_from(&server, "projects/sub/deep"),
            vec!["a.md", "b.md", "c.md"]
        );
        assert_eq!(
            backlinks_from(&server, "sub/deep.md"),
            vec!["a.md", "b.md", "c.md"]
        );
    }

    #[test]
    fn issue_763_append_to_note_enforces_note_extension_whitelist() {
        let dir = fresh_dir("issue-763-append").canonicalize().unwrap();
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::create_dir_all(dir.join(".solomd")).unwrap();
        let git_config = dir.join(".git/config");
        let sync_json = dir.join(".solomd/sync.json");
        let note_md = dir.join("note.md");
        fs::write(&git_config, "[core]\n\trepositoryformatversion = 0\n").unwrap();
        fs::write(&sync_json, "{\"ok\":true}\n").unwrap();
        fs::write(&note_md, "# Hello\n").unwrap();

        let server = SoloMdServer::new(vec![("v".into(), dir)], true);
        let rt = tokio::runtime::Runtime::new().unwrap();

        for blocked in [".git/config", ".solomd/sync.json"] {
            let err = rt
                .block_on(server.append_to_note(Parameters(AppendArgs {
                    path: blocked.into(),
                    content: "\n[injected]\n".into(),
                    workspace: None,
                })))
                .expect_err(&format!("append_to_note must reject {blocked}"));
            assert!(
                err.message.contains("only appends to .md, .markdown or .txt"),
                "unexpected error for {blocked}: {}",
                err.message
            );
        }
        assert_eq!(
            fs::read_to_string(&git_config).unwrap(),
            "[core]\n\trepositoryformatversion = 0\n"
        );
        assert_eq!(fs::read_to_string(&sync_json).unwrap(), "{\"ok\":true}\n");

        // Legitimate .md note still appends cleanly
        let ok = rt
            .block_on(server.append_to_note(Parameters(AppendArgs {
                path: "note.md".into(),
                content: "World".into(),
                workspace: None,
            })))
            .expect("append_to_note should allow .md files");
        assert!(!ok.content.is_empty());
        assert_eq!(fs::read_to_string(&note_md).unwrap(), "# Hello\nWorld");
    }

    // ----- issue #854: edit_note --------------------------------------------

    fn edit(server: &SoloMdServer, path: &str, old: &str, new: &str, all: Option<bool>) -> Result<serde_json::Value, String> {
        let rt = tokio::runtime::Runtime::new().unwrap();
        match rt.block_on(server.edit_note(Parameters(EditNoteArgs {
            path: path.into(),
            old_string: old.into(),
            new_string: new.into(),
            replace_all: all,
            workspace: None,
        }))) {
            Ok(res) => {
                let text = &res.content[0].as_text().unwrap().text;
                Ok(serde_json::from_str(text).unwrap())
            }
            Err(e) => Err(e.message.to_string()),
        }
    }

    #[test]
    fn issue_854_edit_note_replaces_exact_text_and_preserves_bom_crlf() {
        let dir = fresh_dir("issue-854-edit").canonicalize().unwrap();
        let note = dir.join("note.md");
        fs::write(&note, "\u{feff}# Title\r\n\r\nold body\r\n").unwrap();
        let server = SoloMdServer::new(vec![("v".into(), dir)], true);

        let v = edit(&server, "note.md", "old body", "new body", None).unwrap();
        assert_eq!(v["replacements"], 1);
        assert_eq!(v["bytes_written"], "\u{feff}# Title\r\n\r\nnew body\r\n".len());
        assert_eq!(
            fs::read_to_string(&note).unwrap(),
            "\u{feff}# Title\r\n\r\nnew body\r\n"
        );
    }

    #[test]
    fn issue_854_edit_note_refuses_ambiguous_missing_and_unsafe_edits() {
        let dir = fresh_dir("issue-854-edit-bad").canonicalize().unwrap();
        let dup = dir.join("dup.md");
        fs::write(&dup, "alpha beta alpha\n").unwrap();
        let server = SoloMdServer::new(vec![("v".into(), dir.clone())], true);

        let err = edit(&server, "dup.md", "alpha", "gamma", None).unwrap_err();
        assert!(err.contains("matches 2 times"), "got: {err}");
        assert_eq!(fs::read_to_string(&dup).unwrap(), "alpha beta alpha\n");

        let v = edit(&server, "dup.md", "alpha", "gamma", Some(true)).unwrap();
        assert_eq!(v["replacements"], 2);
        assert_eq!(fs::read_to_string(&dup).unwrap(), "gamma beta gamma\n");

        let err = edit(&server, "dup.md", "missing", "x", None).unwrap_err();
        assert!(err.contains("not found"), "got: {err}");
        let err = edit(&server, "dup.md", "", "x", None).unwrap_err();
        assert!(err.contains("must not be empty"), "got: {err}");
        let err = edit(&server, "dup.md", "beta", "beta", None).unwrap_err();
        assert!(err.contains("identical"), "got: {err}");
        let err = edit(&server, "evil.sh", "x", "y", None).unwrap_err();
        assert!(err.contains(".md"), "got: {err}");
        let err = edit(&server, "nope.md", "x", "y", None).unwrap_err();
        assert!(err.contains("not found"), "got: {err}");

        let ro = SoloMdServer::new(vec![("v".into(), dir)], false);
        let err = edit(&ro, "dup.md", "gamma", "delta", None).unwrap_err();
        assert!(err.contains("--allow-write"), "got: {err}");
    }
}
