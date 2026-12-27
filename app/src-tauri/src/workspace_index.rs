//! Workspace index — shared backbone for v2.0 features (F1 wikilinks/
//! backlinks, F3 tags panel, F6 Bases-style properties view).
//!
//! Scans the active workspace folder for `.md`/`.markdown` files, extracts
//! YAML front matter, wikilinks (`[[X]]`), `#tags`, and headings. Holds
//! everything in-memory; persists a JSON cache per workspace at
//! `<app_data_dir>/index/<sha256(folder)>.json` so warm starts are fast.
//!
//! A file watcher (notify) keeps the index live; on debounced changes the
//! affected file is re-scanned and an `solomd://index-updated` event is
//! emitted to the frontend.

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, SystemTime};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use regex_lite::Regex;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use walkdir::WalkDir;

// ---------------------------------------------------------------------------
// Public types (match the TS interface in `app/src/lib/workspace-index.ts`).
// ---------------------------------------------------------------------------

/// One `- [ ]` / `- [x]` item, as found in a file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskRef {
    /// 1-based line number **in the file**, front matter included.
    ///
    /// Same convention as `WikilinkRef::line`: the
    /// panel both jumps to this line and rewrites the checkbox on it, so an
    /// off-by-front-matter number would tick the wrong box.
    pub line: u32,
    /// The task text, marker and leading bullet stripped. Priority and due
    /// tokens are left in — the frontend parses those (`lib/tasks.ts`) so the
    /// syntax lives in one place rather than being written twice.
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexEntry {
    /// Absolute filesystem path.
    pub path: String,
    /// File name (without folder), e.g. `Welcome.md`.
    pub name: String,
    /// File name without extension — used as the canonical wikilink target.
    pub stem: String,
    /// Modification time (seconds since UNIX epoch).
    pub mtime: u64,
    /// Sub-second modification timestamp (nanoseconds since UNIX epoch) used
    /// for warm-cache & watcher dedup without missing same-second edits.
    #[serde(default)]
    pub mtime_ns: u128,
    /// File size in bytes.
    pub size: u64,
    /// Parsed YAML front matter (empty map if none).
    pub frontmatter: serde_json::Value,
    /// Outbound wikilinks (just the targets, not the alias / heading parts).
    pub wikilinks: Vec<WikilinkRef>,
    /// Tags found in body (`#tag`) and front matter (`tags: [...]`).
    pub tags: Vec<String>,
    /// Headings, e.g. `["Introduction", "Setup"]`.
    pub headings: Vec<String>,
    /// GFM task-list items (`- [ ]` / `- [x]`), for the workspace task panel.
    /// Defaults to empty when deserialized from an index cache written before
    /// this field existed.
    #[serde(default)]
    pub tasks: Vec<TaskRef>,
    /// First non-empty body line (front matter stripped), trimmed to 200 chars.
    pub summary: String,
    /// First H1 heading text (used for resolution by-title).
    pub title: Option<String>,
    /// F3 (v4.6) typed relationships: map `frontmatter key → list of canonical
    /// `[[ref]]`s`. Any non-reserved front-matter key whose value contains a
    /// wikilink. Mirrors `app/src/lib/relationships.ts::extractRelationships`.
    /// Defaults to empty for entries deserialized from an older index cache
    /// that predates this field.
    #[serde(default)]
    pub relationships: HashMap<String, Vec<String>>,
}

/// F3 — one inverse (referenced-by) edge resolved over the in-memory index.
#[derive(Debug, Clone, Serialize)]
pub struct ReferencedByRef {
    pub from_path: String,
    pub from_name: String,
    /// The forward-relationship front-matter key on the source note.
    pub via_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WikilinkRef {
    pub target: String,
    pub heading: Option<String>,
    pub alias: Option<String>,
    /// 1-based line number **in the file** (front matter included) where the
    /// link appears — backlinks read context from and jump to this line.
    pub line: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct BacklinkRef {
    pub from_path: String,
    pub from_name: String,
    pub line: u32,
    /// Three-line snippet: prev / matching / next line for context.
    pub context: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TagCount {
    pub tag: String,
    pub count: u32,
    /// Files (paths) that contain this tag.
    pub files: Vec<String>,
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct State {
    /// Workspace root currently watched (None until init).
    root: Option<PathBuf>,
    /// path -> entry
    entries: HashMap<PathBuf, IndexEntry>,
    /// notify watcher kept alive while index is active.
    _watcher: Option<RecommendedWatcher>,
}

static STATE: Lazy<RwLock<State>> = Lazy::new(|| {
    RwLock::new(State {
        root: None,
        entries: HashMap::new(),
        _watcher: None,
    })
});

/// Channel used to debounce raw notify events before re-scanning a file.
/// Keep one global for the whole app; a single workspace at a time is fine.
static PENDING: Lazy<Mutex<HashMap<PathBuf, SystemTime>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn workspace_index_init(app: AppHandle, folder: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || workspace_index_init_inner(app, folder))
        .await
        .map_err(|e| format!("join: {e}"))?
}

fn workspace_index_init_inner(app: AppHandle, folder: String) -> Result<usize, String> {
    let root = PathBuf::from(&folder);
    if !root.is_dir() {
        return Err(format!("not a directory: {folder}"));
    }

    // Reset state.
    {
        let mut s = STATE.write().map_err(|e| e.to_string())?;
        s.entries.clear();
        s.root = Some(root.clone());
        s._watcher = None;
    }

    // Try cache first (fast warm start). Entries are keyed by `canonical_index_key`
    // so `scan_into` can reuse unchanged `(mtime, size)` entries in O(1) without
    // re-reading or re-parsing every markdown file from disk.
    let mut cached_entries: HashMap<PathBuf, IndexEntry> = HashMap::new();
    if let Some(cached) = load_cache(&app, &root) {
        for entry in cached {
            let key = canonical_index_key(Path::new(&entry.path));
            cached_entries.insert(key, entry);
        }
    }

    // Incremental scan (reuses unchanged cached entries; prunes junk dirs).
    scan_into(&root, &cached_entries)?;

    // Set up watcher.
    let app_for_watch = app.clone();
    let watcher = make_watcher(app_for_watch, root.clone())?;
    {
        let mut s = STATE.write().map_err(|e| e.to_string())?;
        s._watcher = Some(watcher);
    }

    let count = STATE.read().map_err(|e| e.to_string())?.entries.len();
    save_cache(&app, &root)?;
    let _ = app.emit("solomd://index-updated", &"init");
    Ok(count)
}

#[tauri::command]
pub fn workspace_index_files() -> Result<Vec<IndexEntry>, String> {
    let s = STATE.read().map_err(|e| e.to_string())?;
    let mut v: Vec<IndexEntry> = s.entries.values().cloned().collect();
    v.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(v)
}

/// #825 — True when a wikilink target is an explicit local absolute path
/// (`C:/...`, `C:\...`, `\\server\...`, `/Users/...`, or `file:///...`).
fn is_absolute_local_wikilink_path(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("file://") {
        return true;
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
    {
        return true;
    }
    if s.starts_with(r"\\") && s.len() > 2 {
        return true;
    }
    s.starts_with('/') && !s.starts_with("//")
}

/// Normalize a filesystem or wikilink path for case-insensitive cross-platform comparison.
fn normalize_wikilink_path_cmp(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("file:///").or_else(|| s.strip_prefix("FILE:///")) {
        s = if rest.len() >= 2 && rest.as_bytes()[0].is_ascii_alphabetic() && rest.as_bytes()[1] == b':' {
            rest.to_string()
        } else {
            format!("/{rest}")
        };
    }
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s.to_lowercase()
}

/// #825 — Match a wikilink target against either a bare stem (`target_lc`) or a
/// full file path (`target_path`, including standalone `.md` files outside the workspace).
fn wikilink_matches_target(
    link_target: &str,
    target_lc: &str,
    target_path_cmp: Option<&str>,
) -> bool {
    let lt = link_target.trim();
    if lt.is_empty() {
        return false;
    }
    let lt_lc = lt.to_lowercase();
    if !target_lc.is_empty() && lt_lc == target_lc {
        return true;
    }
    let lt_norm = normalize_wikilink_path_cmp(lt);
    let lt_no_ext = lt_norm.strip_suffix(".md").unwrap_or(&lt_norm);
    if !target_lc.is_empty() && !is_absolute_local_wikilink_path(lt) {
        let target_no_ext = target_lc.strip_suffix(".md").unwrap_or(target_lc);
        if lt_no_ext == target_no_ext {
            return true;
        }
    }
    if let Some(tp) = target_path_cmp {
        let tp_no_ext = tp.strip_suffix(".md").unwrap_or(tp);
        if is_absolute_local_wikilink_path(lt) {
            return lt_norm == tp || lt_no_ext == tp_no_ext;
        }
        // Vault-relative folder path like `[[folder/note]]` or `[[folder/note.md]]`
        if lt_norm.contains('/') {
            if tp.ends_with(&format!("/{lt_norm}"))
                || tp.ends_with(&format!("/{lt_no_ext}.md"))
                || tp_no_ext.ends_with(&format!("/{lt_no_ext}"))
            {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
pub fn workspace_index_backlinks(
    target: String,
    target_path: Option<String>,
) -> Result<Vec<BacklinkRef>, String> {
    let s = STATE.read().map_err(|e| e.to_string())?;
    let target_lc = target.trim().to_lowercase();
    let target_path_cmp = target_path
        .as_deref()
        .map(normalize_wikilink_path_cmp)
        .filter(|p| !p.is_empty());
    let mut out: Vec<BacklinkRef> = Vec::new();
    for entry in s.entries.values() {
        for link in &entry.wikilinks {
            if wikilink_matches_target(&link.target, &target_lc, target_path_cmp.as_deref()) {
                let context = read_context(&PathBuf::from(&entry.path), link.line);
                out.push(BacklinkRef {
                    from_path: entry.path.clone(),
                    from_name: entry.name.clone(),
                    line: link.line,
                    context,
                });
            }
        }
    }
    out.sort_by(|a, b| a.from_name.cmp(&b.from_name));
    Ok(out)
}

/// F3 — inverse relationships: notes whose front matter has a typed
/// relationship key pointing at `target`. Resolution mirrors
/// `workspace_index_resolve`'s precedence (stem → title → alias →
/// path-suffix), case-insensitive; the source note is self-excluded.
#[tauri::command]
pub fn workspace_index_referenced_by(target: String) -> Result<Vec<ReferencedByRef>, String> {
    let s = STATE.read().map_err(|e| e.to_string())?;
    let needle = target.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }

    // Resolve which entry `target` names (so refs by title/alias/stem all
    // collapse to one path). First-match wins, mirroring resolve precedence.
    let resolved_path: Option<String> = {
        let by_stem = s
            .entries
            .values()
            .find(|e| e.stem.to_lowercase() == needle);
        let by_title = || {
            s.entries.values().find(|e| {
                e.title
                    .as_ref()
                    .map(|t| t.to_lowercase() == needle)
                    .unwrap_or(false)
            })
        };
        let by_alias = || {
            s.entries.values().find(|e| {
                if let serde_json::Value::Object(map) = &e.frontmatter {
                    if let Some(a) = map.get("aliases").or_else(|| map.get("alias")) {
                        let mut names = Vec::new();
                        collect_alias_names(a, &mut names);
                        return names.iter().any(|n| n.to_lowercase() == needle);
                    }
                }
                false
            })
        };
        by_stem
            .or_else(by_title)
            .or_else(by_alias)
            .map(|e| e.path.clone())
    };

    let mut out: Vec<ReferencedByRef> = Vec::new();
    for entry in s.entries.values() {
        for (via_key, refs) in &entry.relationships {
            for reference in refs {
                let ref_target = parse_ref_target(reference).to_lowercase();
                // A ref matches if it names this target directly (stem/title/
                // alias) — compare to both the literal needle AND the resolved
                // entry's stem so e.g. `[[The Title]]` resolves to the file.
                let matches_needle = ref_target == needle;
                let matches_resolved = match &resolved_path {
                    Some(p) => s
                        .entries
                        .get(&PathBuf::from(p))
                        .map(|te| te.stem.to_lowercase() == ref_target)
                        .unwrap_or(false),
                    None => false,
                };
                if !(matches_needle || matches_resolved) {
                    continue;
                }
                // Self-exclusion: a note referencing itself isn't an inverse.
                if let Some(p) = &resolved_path {
                    if &entry.path == p {
                        continue;
                    }
                }
                out.push(ReferencedByRef {
                    from_path: entry.path.clone(),
                    from_name: entry.name.clone(),
                    via_key: via_key.clone(),
                });
            }
        }
    }
    out.sort_by(|a, b| {
        a.via_key
            .cmp(&b.via_key)
            .then_with(|| a.from_name.cmp(&b.from_name))
    });
    out.dedup_by(|a, b| a.from_path == b.from_path && a.via_key == b.via_key);
    Ok(out)
}

/// Collect alias names from a front-matter `aliases` value (string or array).
fn collect_alias_names(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(s) => out.push(s.trim().to_string()),
        serde_json::Value::Array(arr) => {
            for v in arr {
                collect_alias_names(v, out);
            }
        }
        _ => {}
    }
}

#[tauri::command]
pub fn workspace_index_tags() -> Result<Vec<TagCount>, String> {
    let s = STATE.read().map_err(|e| e.to_string())?;
    let mut by_tag: HashMap<String, (u32, Vec<String>)> = HashMap::new();
    for entry in s.entries.values() {
        let mut seen_in_file: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for tag in &entry.tags {
            if seen_in_file.insert(tag) {
                let e = by_tag.entry(tag.clone()).or_insert_with(|| (0, vec![]));
                e.0 += 1;
                e.1.push(entry.path.clone());
            }
        }
    }
    let mut out: Vec<TagCount> = by_tag
        .into_iter()
        .map(|(tag, (count, files))| TagCount { tag, count, files })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
    Ok(out)
}

#[tauri::command]
pub fn workspace_index_resolve(name: String) -> Result<Option<String>, String> {
    // #825 — Strip optional `|alias` and `#heading` / `#^blockid` fragments so
    // callers passing raw wikilink targets resolve cleanly.
    let without_alias = name.split('|').next().unwrap_or(&name);
    let needle = without_alias.split('#').next().unwrap_or(without_alias).trim();
    if needle.is_empty() {
        return Ok(None);
    }
    // #825 — Explicit local absolute filesystem path (workspace or external `.md`).
    if is_absolute_local_wikilink_path(needle) {
        let mut raw_abs = needle.to_string();
        if let Some(rest) = raw_abs
            .strip_prefix("file:///")
            .or_else(|| raw_abs.strip_prefix("FILE:///"))
        {
            raw_abs = if rest.len() >= 2
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && rest.as_bytes()[1] == b':'
            {
                rest.to_string()
            } else {
                format!("/{rest}")
            };
        }
        let direct = PathBuf::from(&raw_abs);
        if direct.is_file() {
            return Ok(Some(direct.to_string_lossy().into_owned()));
        }
        if !raw_abs.to_ascii_lowercase().ends_with(".md") {
            let with_md = PathBuf::from(format!("{raw_abs}.md"));
            if with_md.is_file() {
                return Ok(Some(with_md.to_string_lossy().into_owned()));
            }
        }
        return Ok(None);
    }
    let s = STATE.read().map_err(|e| e.to_string())?;
    let needle_lc = needle.to_lowercase();
    // 1. Exact stem match (case-insensitive)
    for entry in s.entries.values() {
        if entry.stem.to_lowercase() == needle_lc {
            return Ok(Some(entry.path.clone()));
        }
    }
    // 2. Title (H1) match
    for entry in s.entries.values() {
        if entry
            .title
            .as_ref()
            .map(|t| t.to_lowercase() == needle_lc)
            .unwrap_or(false)
        {
            return Ok(Some(entry.path.clone()));
        }
    }
    // 3. Alias match (frontmatter aliases / alias)
    for entry in s.entries.values() {
        if let serde_json::Value::Object(map) = &entry.frontmatter {
            if let Some(a) = map.get("aliases").or_else(|| map.get("alias")) {
                let mut names = Vec::new();
                collect_alias_names(a, &mut names);
                if names.iter().any(|n| n.to_lowercase() == needle_lc) {
                    return Ok(Some(entry.path.clone()));
                }
            }
        }
    }
    // 4. Path-suffix match — handles Obsidian-style [[folder/note]] where
    //    the target includes a folder component. Check if the absolute path
    //    ends with "/needle" or "/needle.md" (case-insensitive, normalized
    //    to forward slashes). This is the fix for wikilinks that previously
    //    fell through and created a new file instead of opening.
    {
        let needle_norm = needle_lc.replace('\\', "/");
        // strip optional .md suffix for suffix check
        let needle_no_ext = needle_norm
            .strip_suffix(".md")
            .unwrap_or(&needle_norm)
            .to_string();
        for entry in s.entries.values() {
            let path_norm = entry.path.replace('\\', "/").to_lowercase();
            // try with and without extension
            if path_norm.ends_with(&format!("/{}", needle_norm))
                || path_norm.ends_with(&format!("/{}", needle_no_ext))
                || path_norm.ends_with(&format!("/{}", format!("{}.md", needle_no_ext)))
            {
                return Ok(Some(entry.path.clone()));
            }
            // also handle needle already containing sub-path without leading slash
            // e.g. entry.path = ".../a/b/c.md", needle = "b/c" → already covered
        }
    }
    // 5. Substring match in stem (legacy fallback)
    for entry in s.entries.values() {
        if entry.stem.to_lowercase().contains(&needle_lc) {
            return Ok(Some(entry.path.clone()));
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn workspace_index_rescan(app: AppHandle) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || workspace_index_rescan_inner(app))
        .await
        .map_err(|e| format!("join: {e}"))?
}

fn workspace_index_rescan_inner(app: AppHandle) -> Result<usize, String> {
    let root = {
        let s = STATE.read().map_err(|e| e.to_string())?;
        match &s.root {
            Some(r) => r.clone(),
            None => return Err("workspace not initialized".into()),
        }
    };
    // Explicit rescan bypasses warm-cache reuse so parser upgrades or
    // manual refreshes always re-read disk, while keeping old entries
    // readable until `scan_into` atomically swaps in the fresh map.
    let empty = HashMap::new();
    scan_into(&root, &empty)?;
    save_cache(&app, &root)?;
    let _ = app.emit("solomd://index-updated", &"rescan");
    let count = STATE.read().map_err(|e| e.to_string())?.entries.len();
    Ok(count)
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// Skip files larger than 2 MB in the workspace metadata index to prevent
/// memory bloat and CPU spikes when a vault contains giant log/dump `.md` files.
const MAX_INDEX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// Hard ceiling on indexed `.md` files per workspace so accidentally opening
/// `C:\` or a home directory can never pin CPU or exhaust RAM.
const MAX_INDEXED_FILES: usize = 25_000;

/// Directory names excluded from both recursive workspace scans and file-watch
/// events. Only unambiguously tool/system directories are pruned (never generic
/// prose folder names like `build` or `out`).
pub(crate) fn should_ignore_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | ".solomd"
            | ".solomd-sync"
            | "target"
            | "dist"
            | ".next"
            | ".nuxt"
            | ".cache"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".idea"
            | ".vscode"
    ) || name.eq_ignore_ascii_case("$recycle.bin")
        || name.eq_ignore_ascii_case("system volume information")
}

fn normalize_index_key(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    PathBuf::from(stripped)
}

/// Canonical O(1) HashMap key for `STATE.entries`: strips Windows `\\?\` prefix
/// and normalizes path separators + case on Windows/macOS so `upsert_entry` and
/// `remove_entry` run in O(1) instead of O(N) linear scans (eliminating O(N^2)
/// CPU blowup during workspace scans). `IndexEntry.path` still stores the real
/// display path returned by `normalize_index_key`.
fn canonical_index_key(path: &Path) -> PathBuf {
    let norm = normalize_index_key(path);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        PathBuf::from(norm.to_string_lossy().replace('\\', "/").to_lowercase())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        norm
    }
}

fn upsert_entry(entries: &mut HashMap<PathBuf, IndexEntry>, path: &Path, mut idx: IndexEntry) {
    let display = normalize_index_key(path);
    let key = canonical_index_key(&display);
    idx.path = display.to_string_lossy().to_string();
    entries.insert(key, idx);
}

fn remove_entry(entries: &mut HashMap<PathBuf, IndexEntry>, path: &Path) -> bool {
    let key = canonical_index_key(path);
    entries.remove(&key).is_some()
}

fn file_mtime_ns_and_size(path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((mtime_ns, meta.len()))
}

/// Immediately re-index a single file after an in-app write/delete so tag,
/// backlink, and property panels update synchronously without waiting on OS
/// file-watcher delivery or risking stale path-variant duplicates (#621).
pub fn reindex_path(app: &AppHandle, path: &Path) {
    let lower = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    if lower != "md" && lower != "markdown" && lower != "mdown" {
        return;
    }
    let root = match STATE.read().ok().and_then(|s| s.root.clone()) {
        Some(r) => r,
        None => return,
    };
    if should_ignore_watch_path(&root, path) {
        return;
    }
    let norm_root = normalize_index_key(&root);
    let norm_path = normalize_index_key(path);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let inside = {
        let r = norm_root.to_string_lossy().replace('\\', "/").to_lowercase();
        let p = norm_path.to_string_lossy().replace('\\', "/").to_lowercase();
        let r_trim = r.trim_end_matches('/');
        p == r_trim || p.starts_with(&format!("{r_trim}/"))
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let inside = norm_path.starts_with(&norm_root);
    if !inside {
        return;
    }
    let mut changed = false;
    if norm_path.is_file() {
        let oversized = fs::metadata(&norm_path)
            .map(|m| m.len() > MAX_INDEX_FILE_BYTES)
            .unwrap_or(false);
        if oversized {
            if let Ok(mut s) = STATE.write() {
                changed = remove_entry(&mut s.entries, &norm_path);
            }
        } else if let Ok(idx) = scan_file(&norm_path) {
            if let Ok(mut s) = STATE.write() {
                upsert_entry(&mut s.entries, &norm_path, idx);
                changed = true;
            }
        }
    } else if let Ok(mut s) = STATE.write() {
        changed = remove_entry(&mut s.entries, &norm_path);
    }
    if changed {
        let _ = save_cache(app, &root);
        let _ = app.emit("solomd://index-updated", &"write");
    }
}

/// Pure workspace directory scanner that reuses unchanged `(mtime_ns, size)`
/// entries from `cached`, prunes tool/system directories, and skips files
/// larger than `MAX_INDEX_FILE_BYTES`.
fn scan_entries(root: &Path, cached: &HashMap<PathBuf, IndexEntry>) -> HashMap<PathBuf, IndexEntry> {
    let mut new_entries: HashMap<PathBuf, IndexEntry> = HashMap::new();
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                if let Some(name) = e.file_name().to_str() {
                    if should_ignore_dir_name(name) {
                        return false;
                    }
                }
            }
            true
        })
        .filter_map(|e| e.ok())
    {
        if new_entries.len() >= MAX_INDEXED_FILES {
            break;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let lower = path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_default();
        if lower != "md" && lower != "markdown" && lower != "mdown" {
            continue;
        }
        let Some((mtime_ns, size)) = file_mtime_ns_and_size(path) else {
            continue;
        };
        if size > MAX_INDEX_FILE_BYTES {
            continue;
        }
        let key = canonical_index_key(path);
        if let Some(prev) = cached.get(&key) {
            if prev.mtime_ns != 0 && prev.mtime_ns == mtime_ns && prev.size == size {
                let mut reused = prev.clone();
                reused.path = normalize_index_key(path).to_string_lossy().to_string();
                new_entries.insert(key, reused);
                continue;
            }
        }
        if let Ok(idx) = scan_file(path) {
            upsert_entry(&mut new_entries, path, idx);
        }
    }
    new_entries
}

fn scan_into(root: &Path, cached: &HashMap<PathBuf, IndexEntry>) -> Result<(), String> {
    let new_entries = scan_entries(root, cached);
    let mut s = STATE.write().map_err(|e| e.to_string())?;
    s.entries = new_entries;
    Ok(())
}

fn scan_file(path: &Path) -> Result<IndexEntry, String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_INDEX_FILE_BYTES {
        return Err(format!("file too large to index ({} bytes)", meta.len()));
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let modified_dur = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok());
    let mtime = modified_dur.map(|d| d.as_secs()).unwrap_or(0);
    let mtime_ns = modified_dur.map(|d| d.as_nanos()).unwrap_or(0);
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    let (frontmatter, body) = split_front_matter(&raw);
    let frontmatter_json: serde_json::Value = match frontmatter {
        Some(fm) => serde_yaml::from_str::<serde_json::Value>(&fm).unwrap_or(serde_json::Value::Null),
        None => serde_json::Value::Null,
    };

    let wikilinks = extract_wikilinks(body, body_line_offset(&raw, body));
    let mut tags = extract_body_tags(body);
    if let serde_json::Value::Object(map) = &frontmatter_json {
        if let Some(t) = map.get("tags") {
            collect_yaml_tags(t, &mut tags);
        }
        // #648 — Also recognize singular `tag:` frontmatter key.
        if let Some(t) = map.get("tag") {
            collect_yaml_tags(t, &mut tags);
        }
    }
    tags.sort();
    tags.dedup();

    let headings = extract_headings(body);
    // Over `raw`, not `body`: task line numbers have to match the file.
    let tasks = extract_tasks(&raw);
    let title = extract_title(&frontmatter_json, &headings);
    let summary = extract_summary(body);
    let relationships = extract_relationships(&frontmatter_json);

    Ok(IndexEntry {
        path: path.to_string_lossy().to_string(),
        name,
        stem,
        mtime,
        mtime_ns,
        size: meta.len(),
        frontmatter: frontmatter_json,
        wikilinks,
        tags,
        headings,
        tasks,
        summary,
        title,
        relationships,
    })
}

// ---------------------------------------------------------------------------
// F3 — typed relationships extraction (mirrors lib/relationships.ts).
// ---------------------------------------------------------------------------

/// Front-matter keys that are structural and never count as a typed
/// relationship even if they contain a wikilink. Must stay byte-for-byte in
/// sync with `RESERVED_RELATIONSHIP_KEYS` in `app/src/lib/relationships.ts`.
/// `_`-prefixed keys are also reserved (handled in `is_reserved_key`).
const RESERVED_RELATIONSHIP_KEYS: &[&str] = &[
    "title",
    "aliases",
    "alias",
    "tags",
    "tag",
    "status",
    "date",
    "created",
    "modified",
    "updated",
    "icon",
    "color",
    "colour",
    "cssclass",
    "cssclasses",
    "publish",
    "permalink",
    "inbox",
];

fn is_reserved_key(key: &str) -> bool {
    let k = key.trim();
    if k.is_empty() || k.starts_with('_') {
        return true;
    }
    let lc = k.to_lowercase();
    RESERVED_RELATIONSHIP_KEYS.iter().any(|r| *r == lc)
}

/// Collect every wikilink in `text`, returning each in canonical `[[target]]`
/// form (alias / heading stripped). Mirrors the regex used by
/// `extract_wikilinks`.
fn refs_in_str(text: &str, out: &mut Vec<String>) {
    static RE: Lazy<Regex> =
        Lazy::new(|| Regex::new(r"\[\[([^\[\]\n]+?)\]\]").expect("wikilink regex"));
    for cap in RE.captures_iter(text) {
        let inner = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let target_raw = match inner.split_once('|') {
            Some((t, _)) => t.trim().to_string(),
            None => inner.trim().to_string(),
        };
        let target = match target_raw.split_once('#') {
            Some((t, _)) => t.trim().to_string(),
            None => target_raw,
        };
        if !target.is_empty() {
            out.push(format!("[[{target}]]"));
        }
    }
}

/// Recurse into a front-matter value collecting wikilink refs (string scalars
/// and arrays of strings, at any depth).
fn collect_refs(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(s) => refs_in_str(s, out),
        serde_json::Value::Array(arr) => {
            for v in arr {
                collect_refs(v, out);
            }
        }
        _ => {}
    }
}

/// Extract typed relationships from parsed front matter: every non-reserved
/// key whose value contains at least one wikilink, mapped to its canonical
/// `[[ref]]` list. Mirrors `extractRelationships` in `lib/relationships.ts`.
fn extract_relationships(fm: &serde_json::Value) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    if let serde_json::Value::Object(map) = fm {
        for (key, value) in map {
            if is_reserved_key(key) {
                continue;
            }
            let mut refs = Vec::new();
            collect_refs(value, &mut refs);
            if !refs.is_empty() {
                out.insert(key.clone(), refs);
            }
        }
    }
    out
}

/// Strip `[[ ]]` (and any `#heading` / `|alias`) from a ref, returning the
/// bare target stem.
fn parse_ref_target(reference: &str) -> String {
    let mut v = Vec::new();
    refs_in_str(reference, &mut v);
    if let Some(first) = v.first() {
        // first is `[[target]]`
        return first
            .trim_start_matches("[[")
            .trim_end_matches("]]")
            .to_string();
    }
    reference.trim().to_string()
}

fn split_front_matter(raw: &str) -> (Option<String>, &str) {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if !trimmed.starts_with("---") {
        return (None, raw);
    }
    let after_first = match trimmed.find('\n') {
        Some(i) => &trimmed[i + 1..],
        None => return (None, raw),
    };
    if let Some(end) = after_first.find("\n---") {
        let yaml = &after_first[..end];
        let rest_offset_in_after = end + "\n---".len();
        // skip past the closing line break
        let rest = &after_first[rest_offset_in_after..];
        let rest = rest.strip_prefix('\n').unwrap_or(rest);
        return (Some(yaml.to_string()), rest);
    }
    (None, raw)
}

/// Number of lines that precede `body` in `raw` — i.e. the front-matter
/// block's height. `body` must be a sub-slice of `raw`, as returned by
/// `split_front_matter`. Adding this to a body-relative 0-based line index
/// yields the index in the file, which is what anything that opens the file
/// at that line (backlinks context, jump-to-line) needs.
pub(crate) fn body_line_offset(raw: &str, body: &str) -> u32 {
    let start = body.as_ptr() as usize;
    let base = raw.as_ptr() as usize;
    if start < base || start > base + raw.len() {
        return 0;
    }
    raw.as_bytes()[..start - base]
        .iter()
        .filter(|&&b| b == b'\n')
        .count() as u32
}

/// `line_offset` is `body_line_offset(raw, body)`, so `WikilinkRef::line` is
/// the 1-based line **in the file** (front matter included).
fn extract_wikilinks(body: &str, line_offset: u32) -> Vec<WikilinkRef> {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"\[\[([^\[\]\n]+?)\]\]").expect("wikilink regex")
    });
    let mut out = Vec::new();
    for (line_idx, line) in body.lines().enumerate() {
        for cap in RE.captures_iter(line) {
            let inner = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            // Form: target[#heading][|alias]
            let (target_raw, alias) = match inner.split_once('|') {
                Some((t, a)) => (t.trim().to_string(), Some(a.trim().to_string())),
                None => (inner.trim().to_string(), None),
            };
            let (target, heading) = match target_raw.split_once('#') {
                Some((t, h)) => (t.trim().to_string(), Some(h.trim().to_string())),
                None => (target_raw, None),
            };
            if target.is_empty() {
                continue;
            }
            out.push(WikilinkRef {
                target,
                heading,
                alias,
                line: line_offset + (line_idx as u32) + 1,
            });
        }
    }
    out
}

fn extract_body_tags(body: &str) -> Vec<String> {
    // Hand-rolled scanner — `regex-lite` does NOT support Unicode classes
    // (`\p{L}` / `\p{N}`), and trying to compile such a pattern panics at
    // runtime. We use `char::is_alphanumeric` which IS Unicode-aware.
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        // Strip inline code spans (cheap pass) before scanning.
        let stripped = strip_inline_code(line);
        scan_tags_in_line(&stripped, &mut out);
    }
    out
}

fn scan_tags_in_line(line: &str, out: &mut Vec<String>) {
    let bytes = line.as_bytes();
    let mut chars = line.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c != '#' {
            continue;
        }
        // `#` must be at start of line OR preceded by whitespace.
        if i > 0 {
            let prev = bytes[i - 1];
            if !(prev as char).is_whitespace() {
                continue;
            }
        }
        // First char of tag must be alphanumeric (Unicode-aware).
        let mut tag = String::new();
        // Peek next char.
        let first = match chars.peek() {
            Some(&(_, ch)) if ch.is_alphanumeric() => ch,
            _ => continue,
        };
        chars.next();
        tag.push(first);
        // Subsequent chars: alphanumeric or `_` `/` `-`.
        while let Some(&(_, ch)) = chars.peek() {
            if ch.is_alphanumeric() || ch == '_' || ch == '/' || ch == '-' {
                tag.push(ch);
                chars.next();
            } else {
                break;
            }
        }
        if !tag.is_empty() {
            // a) Tag must be followed by whitespace or end-of-line — otherwise
            //    it is likely a CSS property value (e.g. `#488878;`).
            if let Some(&(_, ch)) = chars.peek() {
                if !ch.is_whitespace() {
                    continue;
                }
            }
            // b) 6-char pure hex string → almost certainly a colour code.
            if tag.len() == 6 && tag.chars().all(|c| c.is_ascii_hexdigit()) {
                continue;
            }
            // c) In table rows, skip purely numeric "tags" — they are rankings
            //    (#1, #2, #3) or issue/row numbers (#12, #26), not real tags.
            if tag.chars().all(|c| c.is_ascii_digit()) && line.trim_start().starts_with('|') {
                continue;
            }
            out.push(tag);
        }
    }
}

fn strip_inline_code(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_code = false;
    for ch in s.chars() {
        if ch == '`' {
            in_code = !in_code;
            out.push(' ');
        } else if in_code {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn collect_yaml_tags(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(s) => {
            for piece in s.split(|c: char| c == ',' || c == '，' || c == '、' || c.is_whitespace()) {
                let t = piece.trim().trim_start_matches('#');
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                collect_yaml_tags(v, out);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_strip_inline_code_basic() {
        let stripped = strip_inline_code("purple bg `#1A1033` + text `#9B7EE0`");
        assert!(!stripped.contains('#'), "inline code should be stripped: {:?}", stripped);
    }

    #[test]
    fn test_body_tags_skip_inline_code() {
        let body = "- Active item: purple bg `#1A1033` + text `#9B7EE0` + fontWeight 600\n- Inactive: no fill + text `#94A3B8`\n- Sub-item: padding `[8,12,8,40]`, fontSize 13\n\n#real-tag";
        let tags = extract_body_tags(body);
        assert!(tags.contains(&"real-tag".to_string()), "should find #real-tag");
        assert!(!tags.iter().any(|t| t.contains("9B7EE0")), "should NOT pick up hex color from inline code");
        assert!(!tags.iter().any(|t| t.contains("1A1033")), "should NOT pick up hex color from inline code");
        assert!(!tags.iter().any(|t| t.contains("94A3B8")), "should NOT pick up hex color from inline code");
    }

    #[test]
    fn test_table_backtick_hex_colors() {
        // Exact user-reported lines with backtick-enclosed hex colors in table cells
        let lines = [
            "| `#ffffff` | `#111B27` | Card bg |",
            "| `#f1f5f9` | `#1E293B` | Gray bg / status |",
            "| `#e2e8f0` | `#1E293B` | Dividers |",
        ];
        for line in &lines {
            let stripped = strip_inline_code(line);
            // After stripping inline code, no `#` should remain
            assert!(
                !stripped.contains('#'),
                "strip_inline_code should remove # from backtick content in: {:?} → {:?}",
                line, stripped
            );
        }
        // Full extraction should find zero tags
        let body = lines.join("\n");
        let tags = extract_body_tags(&body);
        assert!(
            tags.is_empty(),
            "backtick-enclosed hex colors should NOT be tags, found: {:?}",
            tags
        );
    }

    #[test]
    fn test_table_no_backtick_hex_colors() {
        // Same content WITHOUT backticks — hex filter should catch them
        let lines = [
            "| #ffffff | #111B27 | Card bg |",
            "| #f1f5f9 | #1E293B | Gray bg / status |",
            "| #e2e8f0 | #1E293B | Dividers |",
        ];
        let body = lines.join("\n");
        let tags = extract_body_tags(&body);
        assert!(
            tags.is_empty(),
            "hex colors without backticks should be filtered by hex check, found: {:?}",
            tags
        );
    }

    #[test]
    fn test_link_anchor_not_tag() {
        // Markdown link: (#12-tab-可见性规则) — # is preceded by '(' not whitespace
        let line = "12. [Tab 可见性规则](#12-tab-可见性规则)";
        let mut tags = vec![];
        scan_tags_in_line(line, &mut tags);
        assert!(
            tags.is_empty(),
            "link anchor #12 should NOT be a tag, found: {:?}",
            tags
        );
    }

    #[test]
    fn hex_colors_not_tags() {
        let mut tags = vec![];
        // CSS-like contexts — semicolons / non-space after hex → filtered by boundary
        scan_tags_in_line("color: #488878;", &mut tags);
        scan_tags_in_line("bg: #9B7EE0 solid", &mut tags);
        // Valid tags (non-table lines — numeric tags OK)
        scan_tags_in_line("see #TaskOn here", &mut tags);
        scan_tags_in_line("ref #1 and #12 ok", &mut tags);
        assert_eq!(tags, vec!["TaskOn", "1", "12"]);
    }

    #[test]
    fn table_numeric_not_tags() {
        // Rankings and issue numbers in table rows should be excluded
        let mut tags = vec![];
        scan_tags_in_line("| P67 | #1 DeFi_Whale 12,800pts, #2 CryptoKing |", &mut tags);
        scan_tags_in_line("| #1 (center) | highest | amber |", &mut tags);
        scan_tags_in_line("| #26 Community Wizard preview |", &mut tags);
        // Non-table numeric tags still valid
        scan_tags_in_line("see #12 here", &mut tags);
        assert_eq!(tags, vec!["12"]);
    }

    #[test]
    fn hex_colors_in_table_not_tags() {
        // Exact user-reported line: hex colors in markdown table cells, no backticks
        let line = "| Theme | Dark (#0A0F1A bg, #111B27 cards) |";
        let mut tags = vec![];
        scan_tags_in_line(line, &mut tags);
        assert!(
            tags.is_empty(),
            "hex colors in table should NOT be tags, but found: {:?}",
            tags
        );
    }

    #[test]
    fn test_body_tags_skip_table_inline_code() {
        let body = "\
| 属性 | 值 |
|------|-----|
| 页面背景 | `#0A0F1A` (深色) |
| Header 背景 | `#0F172A` |
| 卡片背景 | `#111B27` |
| 边框 | `#1E293B` |
| Primary 强调色 | `#F59E0B` (amber) |
| 主文本 | `#F1F5F9` |
| 次级文本 | `#94A3B8` |
| 按钮主色 | `#F59E0B` fill, `#000000` text |
| 状态绿 | `#48BB78` (completed/claimed) |
| 状态灰 | `#64748B` (locked/disabled) |
";
        let tags = extract_body_tags(body);
        let hex_tags: Vec<&String> = tags.iter().filter(|t| t.chars().all(|c| c.is_ascii_hexdigit())).collect();
        assert!(
            hex_tags.is_empty(),
            "hex color codes inside backticks should NOT be tags, but found: {:?}",
            hex_tags
        );
    }

    // -----------------------------------------------------------------------
    // F3 — typed relationships extraction (mirrors lib/relationships.ts).
    // -----------------------------------------------------------------------

    fn fm(yaml: &str) -> serde_json::Value {
        serde_yaml::from_str::<serde_json::Value>(yaml).unwrap_or(serde_json::Value::Null)
    }

    #[test]
    fn relationships_scalar_and_array() {
        let v = fm("belongs_to: \"[[b]]\"\ncites:\n  - \"[[a]]\"\n  - \"[[c]]\"");
        let rel = extract_relationships(&v);
        assert_eq!(rel.get("belongs_to").unwrap(), &vec!["[[b]]".to_string()]);
        assert_eq!(
            rel.get("cites").unwrap(),
            &vec!["[[a]]".to_string(), "[[c]]".to_string()]
        );
    }

    #[test]
    fn relationships_arbitrary_custom_key() {
        let v = fm("author: \"[[jane]]\"");
        let rel = extract_relationships(&v);
        assert_eq!(rel.get("author").unwrap(), &vec!["[[jane]]".to_string()]);
    }

    #[test]
    fn relationships_reserved_keys_excluded() {
        let v = fm("title: \"[[x]]\"\ntags:\n  - \"[[y]]\"\nrelated_to: \"[[z]]\"");
        let rel = extract_relationships(&v);
        assert!(!rel.contains_key("title"));
        assert!(!rel.contains_key("tags"));
        assert_eq!(rel.get("related_to").unwrap(), &vec!["[[z]]".to_string()]);
    }

    #[test]
    fn relationships_underscore_prefixed_excluded() {
        let v = fm("_internal: \"[[a]]\"\ncites: \"[[b]]\"");
        let rel = extract_relationships(&v);
        assert!(!rel.contains_key("_internal"));
        assert!(rel.contains_key("cites"));
    }

    #[test]
    fn relationships_non_wikilink_ignored() {
        let v = fm("status: draft\ncount: 3\nbelongs_to: \"[[b]]\"");
        let rel = extract_relationships(&v);
        assert_eq!(rel.len(), 1);
        assert!(rel.contains_key("belongs_to"));
    }

    #[test]
    fn relationships_alias_heading_collapse() {
        let v = fm("ref: \"[[Paper A|the paper]]\"\nsee: \"[[Doc#Heading]]\"");
        let rel = extract_relationships(&v);
        assert_eq!(rel.get("ref").unwrap(), &vec!["[[Paper A]]".to_string()]);
        assert_eq!(rel.get("see").unwrap(), &vec!["[[Doc]]".to_string()]);
    }

    #[test]
    fn is_reserved_key_matches_ts_set() {
        assert!(is_reserved_key("_foo"));
        assert!(is_reserved_key("Title"));
        assert!(is_reserved_key("CSSClass"));
        assert!(!is_reserved_key("belongs_to"));
        assert!(!is_reserved_key("cites"));
    }

    #[test]
    fn parse_ref_target_strips_brackets() {
        assert_eq!(parse_ref_target("[[b]]"), "b");
        assert_eq!(parse_ref_target("[[a|alias]]"), "a");
        assert_eq!(parse_ref_target("[[a#h]]"), "a");
        assert_eq!(parse_ref_target("plain"), "plain");
    }

    /// Build a synthetic index in STATE and assert referenced_by resolves the
    /// inverse edges (stem + self-exclusion). Uses the real STATE lock so the
    /// command path is exercised end-to-end.
    #[test]
    fn referenced_by_resolves_inverse_with_self_exclusion() {
        fn entry(stem: &str, fm_yaml: &str) -> IndexEntry {
            let fmv = fm(fm_yaml);
            IndexEntry {
                path: format!("/{stem}.md"),
                name: format!("{stem}.md"),
                stem: stem.to_string(),
                mtime: 0,
                mtime_ns: 0,
                size: 0,
                relationships: extract_relationships(&fmv),
                frontmatter: fmv,
                wikilinks: vec![],
                tags: vec![],
                headings: vec![],
                tasks: vec![],
                summary: String::new(),
                title: None,
            }
        }
        {
            let mut s = STATE.write().unwrap();
            s.entries.clear();
            for e in [
                entry("a", "belongs_to: \"[[b]]\"\ncites: \"[[c]]\"\nself: \"[[a]]\""),
                entry("b", ""),
                entry("c", ""),
            ] {
                s.entries.insert(PathBuf::from(&e.path), e);
            }
        }

        let b_inv = workspace_index_referenced_by("b".into()).unwrap();
        assert_eq!(b_inv.len(), 1);
        assert_eq!(b_inv[0].from_path, "/a.md");
        assert_eq!(b_inv[0].via_key, "belongs_to");

        let c_inv = workspace_index_referenced_by("c".into()).unwrap();
        assert_eq!(c_inv.len(), 1);
        assert_eq!(c_inv[0].via_key, "cites");

        // a.md's self-reference must NOT show up as an inverse on a.md.
        let a_inv = workspace_index_referenced_by("a".into()).unwrap();
        assert!(a_inv.is_empty(), "self-reference must be excluded: {a_inv:?}");

        // --- Second scenario (same test fn so the two never race over the
        // shared STATE lock, which cargo would otherwise run in parallel) ---
        fn entry_titled(stem: &str, title: Option<&str>, fm_yaml: &str) -> IndexEntry {
            let fmv = fm(fm_yaml);
            IndexEntry {
                path: format!("/{stem}.md"),
                name: format!("{stem}.md"),
                stem: stem.to_string(),
                mtime: 0,
                mtime_ns: 0,
                size: 0,
                relationships: extract_relationships(&fmv),
                frontmatter: fmv,
                wikilinks: vec![],
                tags: vec![],
                headings: vec![],
                tasks: vec![],
                summary: String::new(),
                title: title.map(|s| s.to_string()),
            }
        }
        {
            let mut s = STATE.write().unwrap();
            s.entries.clear();
            for e in [
                entry_titled("a", None, "related_to: \"[[The Topic]]\""),
                entry_titled("t", Some("The Topic"), ""),
            ] {
                s.entries.insert(PathBuf::from(&e.path), e);
            }
        }
        let t_inv = workspace_index_referenced_by("The Topic".into()).unwrap();
        assert_eq!(t_inv.len(), 1, "title resolution: {t_inv:?}");
        assert_eq!(t_inv[0].from_path, "/a.md");
        assert_eq!(t_inv[0].via_key, "related_to");

        // Cleanup so we don't leak state into other tests.
        STATE.write().unwrap().entries.clear();
    }

    #[test]
    fn scan_entries_prunes_junk_dirs_skips_oversized_and_reuses_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join("note.md"), "# Real Note\nHello #tag1").unwrap();
        // Generic prose folder names like `build` and `out` MUST still be indexed.
        fs::create_dir_all(root.join("build")).unwrap();
        fs::write(root.join("build").join("roadmap.md"), "# Build Roadmap").unwrap();

        // Unambiguously tool/system directories that must NEVER be walked or indexed.
        for junk in [".git", "node_modules/pkg", "target/debug", ".solomd/versions", ".venv/lib", "dist"] {
            let dir = root.join(junk);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("README.md"), "# Junk README #should_not_index").unwrap();
        }

        // Oversized file (> 2 MB) must be skipped cleanly.
        let huge = "x".repeat((MAX_INDEX_FILE_BYTES as usize) + 128);
        fs::write(root.join("huge.md"), huge).unwrap();

        let empty = HashMap::new();
        let first_pass = scan_entries(root, &empty);
        assert_eq!(first_pass.len(), 2, "expected note.md and build/roadmap.md, got {:?}", first_pass.keys());
        assert!(first_pass.values().all(|e| !e.tags.contains(&"should_not_index".to_string())));

        // Warm-cache pass: mutate cached summary sentinel while keeping matching (mtime_ns, size)
        // and verify `scan_entries` reuses the cached entry without re-reading disk.
        let mut warm = first_pass.clone();
        for v in warm.values_mut() {
            v.summary = "CACHE_HIT_SENTINEL".to_string();
        }
        let second_pass = scan_entries(root, &warm);
        assert_eq!(second_pass.len(), 2);
        assert!(
            second_pass.values().all(|e| e.summary == "CACHE_HIT_SENTINEL"),
            "expected unchanged files to reuse warm cache entries"
        );
    }

    #[test]
    fn canonical_upsert_and_remove_dedup_o1() {
        let mut map: HashMap<PathBuf, IndexEntry> = HashMap::new();
        let mk = |p: &str| IndexEntry {
            path: p.to_string(),
            name: "Note.md".to_string(),
            stem: "Note".to_string(),
            mtime: 1,
            mtime_ns: 1_000_000_000,
            size: 10,
            frontmatter: serde_json::Value::Null,
            wikilinks: vec![],
            tags: vec![],
            headings: vec![],
            tasks: vec![],
            summary: String::new(),
            title: None,
            relationships: HashMap::new(),
        };
        upsert_entry(&mut map, Path::new("/tmp/Vault/Note.md"), mk("/tmp/Vault/Note.md"));
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        {
            upsert_entry(&mut map, Path::new("/tmp/vault/note.md"), mk("/tmp/vault/note.md"));
            assert_eq!(map.len(), 1, "case-variant upsert must replace in O(1)");
            assert!(remove_entry(&mut map, Path::new("/TMP/VAULT/NOTE.MD")));
            assert!(map.is_empty());
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            assert!(remove_entry(&mut map, Path::new("/tmp/Vault/Note.md")));
            assert!(map.is_empty());
        }
    }

    #[test]
    fn scan_entries_scales_linearly_on_1000_notes_with_junk_dirs() {
        use std::time::Instant;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();

        // Create 1,000 real notes spread across 20 subfolders.
        for folder_idx in 0..20 {
            let sub = root.join(format!("topic_{folder_idx:02}"));
            fs::create_dir_all(&sub).unwrap();
            for note_idx in 0..50 {
                let path = sub.join(format!("note_{folder_idx:02}_{note_idx:02}.md"));
                let body = format!(
                    "---\ntitle: Note {folder_idx}-{note_idx}\ntags: [perf, topic{folder_idx}]\n---\n\n# Heading {note_idx}\nLink to [[note_{folder_idx:02}_00]] and #inline{note_idx}\n- [ ] task {note_idx}\n"
                );
                fs::write(path, body).unwrap();
            }
        }

        // Plant 300 junk markdown files inside ignored tool directories.
        for junk_dir in ["node_modules/pkg_a", "node_modules/pkg_b", ".git/hooks", ".solomd/versions", "target/doc", ".venv/lib"] {
            let dir = root.join(junk_dir);
            fs::create_dir_all(&dir).unwrap();
            for j in 0..50 {
                fs::write(dir.join(format!("README_{j}.md")), "# Junk #never_index").unwrap();
            }
        }

        let empty = HashMap::new();
        let t0 = Instant::now();
        let cold = scan_entries(root, &empty);
        let cold_ms = t0.elapsed().as_millis();
        assert_eq!(cold.len(), 1_000, "must index exact 1,000 real notes and 0 junk files");
        assert!(
            cold_ms < 10_000,
            "cold scan of 1,000 notes + 300 junk files took {cold_ms}ms (budget < 10000ms — check for O(N^2) regression)"
        );

        let t1 = Instant::now();
        let warm = scan_entries(root, &cold);
        let warm_ms = t1.elapsed().as_millis();
        assert_eq!(warm.len(), 1_000);
        assert!(
            warm_ms < 4_000,
            "warm cache-hit scan of 1,000 notes took {warm_ms}ms (budget < 4000ms)"
        );
    }
}

fn extract_headings(body: &str) -> Vec<String> {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(#{1,6})\s+(.+?)\s*$").expect("heading regex"));
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(cap) = RE.captures(line) {
            if let Some(m) = cap.get(2) {
                out.push(m.as_str().trim().to_string());
            }
        }
    }
    out
}

/// GFM task-list items, scanned over the raw file so line numbers are the
/// file's own.
///
/// Skips fenced code (a `- [ ] step one` inside a shell block is
/// documentation, not a task) and YAML front matter.
fn extract_tasks(raw: &str) -> Vec<TaskRef> {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$").expect("task regex")
    });
    let mut out = Vec::new();
    let mut in_fence = false;
    let mut in_front_matter = false;
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim_start();
        if idx == 0 && line.trim_end() == "---" {
            in_front_matter = true;
            continue;
        }
        if in_front_matter {
            if line.trim_end() == "---" || line.trim_end() == "..." {
                in_front_matter = false;
            }
            continue;
        }
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(cap) = RE.captures(line) {
            let done = cap.get(1).map(|m| m.as_str() != " ").unwrap_or(false);
            let text = cap.get(2).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
            if text.is_empty() {
                continue;
            }
            out.push(TaskRef {
                line: idx as u32 + 1,
                text,
                done,
            });
        }
    }
    out
}

fn extract_title(fm: &serde_json::Value, headings: &[String]) -> Option<String> {
    if let serde_json::Value::Object(map) = fm {
        if let Some(serde_json::Value::String(t)) = map.get("title") {
            let trimmed = t.trim().to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    headings.first().cloned()
}

fn extract_summary(body: &str) -> String {
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cleaned: String = trimmed
            .chars()
            .take(200)
            .collect();
        return cleaned;
    }
    String::new()
}

// ---------------------------------------------------------------------------
// Watcher
// ---------------------------------------------------------------------------

fn make_watcher(app: AppHandle, root: PathBuf) -> Result<RecommendedWatcher, String> {
    let app_for_handler = app.clone();
    let root_for_handler = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(ev) = res {
            handle_event(&app_for_handler, &root_for_handler, ev);
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    Ok(watcher)
}

static WATCHER_FLUSH_RUNNING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn should_ignore_watch_path(root: &Path, path: &Path) -> bool {
    let norm_root = canonical_index_key(root);
    let norm_path = canonical_index_key(path);
    let rel = match norm_path.strip_prefix(&norm_root) {
        Ok(r) => r,
        Err(_) => path.strip_prefix(root).unwrap_or(path),
    };
    for comp in rel.components() {
        if let std::path::Component::Normal(os) = comp {
            if let Some(name) = os.to_str() {
                if should_ignore_dir_name(name) {
                    return true;
                }
            }
        }
    }
    false
}

fn handle_event(app: &AppHandle, root: &Path, event: Event) {
    let interesting = matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
    );
    if !interesting {
        return;
    }
    let now = SystemTime::now();
    let should_spawn = {
        let mut pending = match PENDING.lock() {
            Ok(p) => p,
            Err(_) => return,
        };
        let mut added = false;
        for path in event.paths {
            if should_ignore_watch_path(root, &path) {
                continue;
            }
            let lower = path
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if lower != "md" && lower != "markdown" && lower != "mdown" {
                continue;
            }
            pending.insert(path, now);
            added = true;
        }
        if !added {
            false
        } else {
            // Acquire the worker flag while holding `PENDING` lock so the worker
            // thread cannot observe an empty map and clear the flag concurrently.
            WATCHER_FLUSH_RUNNING
                .compare_exchange(
                    false,
                    true,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                )
                .is_ok()
        }
    };
    if !should_spawn {
        return;
    }
    let app_for_thread = app.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(450));
            let now2 = SystemTime::now();
            let ready_paths: Vec<(PathBuf, SystemTime)> = {
                let pending = match PENDING.lock() {
                    Ok(p) => p,
                    Err(_) => {
                        WATCHER_FLUSH_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
                        return;
                    }
                };
                if pending.is_empty() {
                    WATCHER_FLUSH_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
                    return;
                }
                pending
                    .iter()
                    .filter_map(|(p, &t)| {
                        let is_ready = now2
                            .duration_since(t)
                            .map(|d| d.as_millis() >= 380)
                            .unwrap_or(true);
                        if is_ready {
                            Some((p.clone(), t))
                        } else {
                            None
                        }
                    })
                    .collect()
            };
            if ready_paths.is_empty() {
                continue;
            }
            let mut changed = false;
            for (path, _) in &ready_paths {
                let norm = normalize_index_key(path);
                if norm.is_file() {
                    // Skip redundant re-scan when `reindex_path` on save already
                    // indexed this exact `(mtime_ns, size)` milliseconds earlier;
                    // remove stale entry if file grew past `MAX_INDEX_FILE_BYTES`.
                    if let Some((mtime_ns, size)) = file_mtime_ns_and_size(&norm) {
                        if size > MAX_INDEX_FILE_BYTES {
                            if let Ok(mut s) = STATE.write() {
                                if remove_entry(&mut s.entries, &norm) {
                                    changed = true;
                                }
                            }
                            continue;
                        }
                        let key = canonical_index_key(&norm);
                        let unchanged = STATE
                            .read()
                            .ok()
                            .and_then(|s| {
                                s.entries.get(&key).map(|e| {
                                    e.mtime_ns != 0 && e.mtime_ns == mtime_ns && e.size == size
                                })
                            })
                            .unwrap_or(false);
                        if unchanged {
                            continue;
                        }
                    }
                    if let Ok(idx) = scan_file(&norm) {
                        if let Ok(mut s) = STATE.write() {
                            upsert_entry(&mut s.entries, &norm, idx);
                            changed = true;
                        }
                    }
                } else if let Ok(mut s) = STATE.write() {
                    if remove_entry(&mut s.entries, &norm) {
                        changed = true;
                    }
                }
            }
            if let Ok(mut pending) = PENDING.lock() {
                for (p, snapshot_ts) in &ready_paths {
                    if pending.get(p).is_some_and(|&cur_ts| cur_ts <= *snapshot_ts) {
                        pending.remove(p);
                    }
                }
            }
            if changed {
                let root = STATE.read().ok().and_then(|s| s.root.clone());
                if let Some(root) = root {
                    let _ = save_cache(&app_for_thread, &root);
                }
                let _ = app_for_thread.emit("solomd://index-updated", &"watch");
            }
            // Atomically check `PENDING` and release `WATCHER_FLUSH_RUNNING`
            // under the same mutex so no event can be stranded.
            if let Ok(pending) = PENDING.lock() {
                if pending.is_empty() {
                    WATCHER_FLUSH_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
                    return;
                }
            } else {
                WATCHER_FLUSH_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
                return;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Cache (JSON on disk per workspace)
// ---------------------------------------------------------------------------

fn cache_path(app: &AppHandle, root: &Path) -> Option<PathBuf> {
    let app_data = super::portable::app_data_dir(app.path()).ok()?;
    let mut hasher = Sha256::new();
    hasher.update(root.to_string_lossy().as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    let dir = app_data.join("index");
    let _ = fs::create_dir_all(&dir);
    Some(dir.join(format!("{}.json", &hash[..16])))
}

/// Bump whenever `IndexEntry` schema or extraction logic changes so warm
/// disk caches cleanly invalidate and re-scan once on upgrade.
const CACHE_SCHEMA_VERSION: u32 = 2;

#[derive(Serialize)]
struct CacheEnvelopeRef<'a> {
    version: u32,
    entries: Vec<&'a IndexEntry>,
}

#[derive(Deserialize)]
struct CacheEnvelopeOwned {
    version: u32,
    entries: Vec<IndexEntry>,
}

fn save_cache(app: &AppHandle, root: &Path) -> Result<(), String> {
    let path = match cache_path(app, root) {
        Some(p) => p,
        None => return Ok(()),
    };
    let s = STATE.read().map_err(|e| e.to_string())?;
    let env = CacheEnvelopeRef {
        version: CACHE_SCHEMA_VERSION,
        entries: s.entries.values().collect(),
    };
    let json = serde_json::to_vec(&env).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

fn load_cache(app: &AppHandle, root: &Path) -> Option<Vec<IndexEntry>> {
    let path = cache_path(app, root)?;
    if !path.exists() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let env: CacheEnvelopeOwned = serde_json::from_str(&raw).ok()?;
    if env.version != CACHE_SCHEMA_VERSION {
        return None;
    }
    Some(env.entries)
}

// Helper for backlink context.
fn read_context(path: &Path, line_no: u32) -> Vec<String> {
    let raw = match fs::read_to_string(path) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let lines: Vec<&str> = raw.lines().collect();
    let i = (line_no as usize).saturating_sub(1);
    let prev = if i > 0 { lines.get(i - 1) } else { None };
    let cur = lines.get(i);
    let next = lines.get(i + 1);
    [prev, cur, next]
        .iter()
        .filter_map(|x| x.map(|s| s.to_string()))
        .collect()
}

#[cfg(test)]
mod wikilink_line_tests {
    use super::*;

    #[test]
    fn wikilink_lines_are_file_absolute_with_front_matter() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("Table Note.md");
        let raw = "---\ntitle: T\ntags: [a]\ntype: note\n---\n# Table Note\n\n| Name | Qty |\n|---|---|\n| a | 1 |\n\nBack to [[README]].\n";
        fs::write(&p, raw).unwrap();
        let entry = scan_file(&p).unwrap();
        assert_eq!(entry.wikilinks.len(), 1);
        let line = entry.wikilinks[0].line;
        assert_eq!(line, 12);
        let ctx = read_context(&p, line);
        assert_eq!(ctx[1], "Back to [[README]].");
    }

    #[test]
    fn wikilink_lines_without_front_matter_and_with_bom_crlf() {
        assert_eq!(extract_wikilinks("a\n[[X]]\n", 0)[0].line, 2);
        let raw = "\u{feff}---\r\na: 1\r\n---\r\nbody [[Y]]\r\n";
        let (_, body) = split_front_matter(raw);
        assert_eq!(extract_wikilinks(body, body_line_offset(raw, body))[0].line, 4);
    }
}

#[cfg(test)]
mod task_scan_tests {
    use super::*;

    #[test]
    fn finds_open_and_done_items_with_file_line_numbers() {
        let raw = "---\ntitle: x\n---\n\n# Heading\n\n- [ ] first\n- [x] second\n";
        let tasks = extract_tasks(raw);
        assert_eq!(tasks.len(), 2);
        // Line 7 in the FILE, not line 4 of the body — the panel rewrites the
        // checkbox on this line.
        assert_eq!(tasks[0].line, 7);
        assert_eq!(tasks[0].text, "first");
        assert!(!tasks[0].done);
        assert_eq!(tasks[1].line, 8);
        assert!(tasks[1].done);
    }

    #[test]
    fn ignores_task_shaped_lines_inside_fenced_code() {
        let raw = "- [ ] real\n\n```sh\n- [ ] not a task\n```\n\n- [x] also real\n";
        let tasks = extract_tasks(raw);
        assert_eq!(
            tasks.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(),
            vec!["real", "also real"]
        );
    }

    #[test]
    fn ignores_front_matter_and_accepts_every_bullet_marker() {
        let raw = "---\nlist:\n  - [ ] not a task\n---\n* [ ] star\n+ [X] plus\n  - [ ] nested\n";
        let tasks = extract_tasks(raw);
        assert_eq!(
            tasks.iter().map(|t| (t.line, t.text.as_str(), t.done)).collect::<Vec<_>>(),
            vec![(5, "star", false), (6, "plus", true), (7, "nested", false)]
        );
    }

    #[test]
    fn a_bare_checkbox_with_no_text_is_not_a_task() {
        assert!(extract_tasks("- [ ]\n- [ ]   \n").is_empty());
    }

    #[test]
    fn keeps_priority_and_due_tokens_for_the_frontend_to_parse() {
        let tasks = extract_tasks("- [ ] ship it ⏫ 📅 2026-09-10\n");
        assert_eq!(tasks[0].text, "ship it ⏫ 📅 2026-09-10");
    }

    #[test]
    fn issue_825_extracts_block_ref_and_absolute_path_wikilinks_and_matches_backlinks() {
        let body = "See [[note#^my-id]] and [[C:/Users/me/notes/ext.md#^blk-2]] and [[/Users/me/notes/mac.md#Heading]].\n";
        let links = extract_wikilinks(body, 0);
        assert_eq!(links.len(), 3);
        assert_eq!(links[0].target, "note");
        assert_eq!(links[0].heading.as_deref(), Some("^my-id"));
        assert_eq!(links[1].target, "C:/Users/me/notes/ext.md");
        assert_eq!(links[1].heading.as_deref(), Some("^blk-2"));
        assert_eq!(links[2].target, "/Users/me/notes/mac.md");
        assert_eq!(links[2].heading.as_deref(), Some("Heading"));

        assert!(is_absolute_local_wikilink_path(r"C:/Users/me/notes/ext.md"));
        assert!(is_absolute_local_wikilink_path(r"D:\notes\ext.md"));
        assert!(is_absolute_local_wikilink_path("/Users/me/notes/mac.md"));
        assert!(!is_absolute_local_wikilink_path("folder/note"));

        // Backlink matching for external absolute-path note referenced with backslashes or forward slashes
        assert!(wikilink_matches_target(
            "C:/Users/me/notes/ext.md",
            "ext",
            Some(&normalize_wikilink_path_cmp(r"C:\Users\me\notes\ext.md")),
        ));
        assert!(wikilink_matches_target(
            "/Users/me/notes/mac.md",
            "mac",
            Some(&normalize_wikilink_path_cmp("/Users/me/notes/mac.md")),
        ));
        // Does NOT falsely match a different absolute file that happens to share the same stem
        assert!(!wikilink_matches_target(
            "C:/Other/ext.md",
            "ext",
            Some(&normalize_wikilink_path_cmp(r"C:\Users\me\notes\ext.md")),
        ));
        // Still matches workspace folder-relative wikilinks
        assert!(wikilink_matches_target(
            "sub/note",
            "note",
            Some(&normalize_wikilink_path_cmp("C:/vault/sub/note.md")),
        ));
    }
}
