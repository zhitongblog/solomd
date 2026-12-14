//! GitHub-backed sync (v2.6).
//!
//! Builds on the v2.2 AutoGit foundation. Where AutoGit gives every save a
//! local commit, this module wires that local repo to a GitHub remote so
//! the same vault can be pushed / pulled from any device the user logs in
//! on.
//!
//! Architecture:
//!   1. User pastes a GitHub Personal Access Token into Settings. We
//!      store it in the OS keychain via the `keyring` crate (same backend
//!      as v2.0 AI keys) under service `solomd-github`.
//!   2. User picks an existing repo or creates a fresh private one
//!      (`github_create_vault_repo`). The remote URL is written into
//!      `<workspace>/.solomd/sync.json` so we can pick up the binding on
//!      relaunch without depending on git's remote config alone.
//!   3. Each save still triggers AutoGit's local commit. After the local
//!      commit lands we optionally `git push` to the remote (the frontend
//!      decides via the `auto_push` setting).
//!   4. A periodic timer on the frontend calls `github_pull` to fetch +
//!      fast-forward. If the remote has diverged we surface a conflict
//!      list rather than auto-merging — the writer-class user is going
//!      to want a side-by-side diff for prose conflicts.
//!
//! Authentication uses HTTPS + PAT, not SSH. PAT is sent via the
//! libgit2 credential callback as basic-auth username `x-access-token`,
//! password = the token. Same shape that GitHub Codespaces uses.
//!
//! Tauri commands exported (registered in `lib.rs` AND `runner.rs` —
//! see the v2.5 lesson about the dual-registration trap):
//!   * `github_set_token` / `github_clear_token` / `github_has_token`
//!   * `github_user` — `/user` API
//!   * `github_list_repos` — `/user/repos` (owner+private)
//!   * `github_create_vault_repo` — `POST /user/repos`
//!   * `github_link_workspace` — write `.solomd/sync.json`, set remote
//!   * `github_unlink_workspace`
//!   * `github_sync_status` — fast read-only summary
//!   * `github_push`
//!   * `github_pull` — fetch + ff-merge, or list conflicts
//!   * `github_resolve_conflict` — for one path: keep local / remote / both

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use git2::{AutotagOption, FetchOptions, PushOptions, Repository, Signature};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};

const KEYRING_SERVICE: &str = "solomd-github";
const KEYRING_USER: &str = "personal-access-token";
const SYNC_CONFIG_FILE: &str = ".solomd/sync.json";
const GITHUB_API: &str = "https://api.github.com";
const USER_AGENT: &str = "SoloMD-sync/2.6";

/// v3.0 — process-local token cache. Auto-push fires every save and
/// auto-pull every N minutes; without this each call would re-read the
/// keychain (= macOS prompt on every sync if the user hasn't clicked
/// "Always Allow"). Cache lives only in this process's RAM — never
/// persisted, never logged. Cleared on `clear_token` and on a successful
/// `set_token` (which overwrites it with the fresh value).
static TOKEN_CACHE: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

// ---------------------------------------------------------------------------
// Token storage (OS keychain via `keyring`)
// ---------------------------------------------------------------------------

fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

/// `~/.solomd/github-token-set` — a non-secret marker file written
/// alongside `github_set_token` and removed by `github_clear_token`.
/// Lets `github_has_token()` answer the "did the user log in?" question
/// WITHOUT touching the OS keychain. macOS's keyring fires a
/// password-prompt on every read — opening Settings was triggering it
/// just to render a green dot. The marker file moves that prompt off
/// the read path; the keychain only gets touched on push / pull (which
/// the user explicitly initiates and where the prompt is meaningful).
fn user_home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(std::path::PathBuf::from))
        .or_else(|| {
            if cfg!(target_os = "android") {
                let p = std::path::PathBuf::from("/data/user/0/app.solomd/files");
                if p.exists() {
                    return Some(p);
                }
                return Some(std::env::temp_dir());
            }
            None
        })
}

fn token_marker_path() -> Option<std::path::PathBuf> {
    user_home_dir().map(|h| h.join(".solomd").join("github-token-set"))
}

fn write_token_marker() {
    if let Some(p) = token_marker_path() {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&p, b"1");
    }
}

fn remove_token_marker() {
    if let Some(p) = token_marker_path() {
        let _ = std::fs::remove_file(&p);
    }
}

fn read_token() -> Result<Option<String>, String> {
    // Cached read first — if the user already authorized the keychain
    // earlier in this session, never bother them again.
    if let Ok(guard) = TOKEN_CACHE.lock() {
        if let Some(s) = guard.as_ref() {
            return Ok(Some(s.clone()));
        }
    }
    let entry = keyring_entry()?;
    let token = match entry.get_password() {
        Ok(s) => Some(s),
        Err(keyring::Error::NoEntry) => None,
        Err(e) => return Err(e.to_string()),
    };
    if let (Ok(mut guard), Some(t)) = (TOKEN_CACHE.lock(), token.as_ref()) {
        *guard = Some(t.clone());
    }
    Ok(token)
}

/// Off the main thread: a keychain write can wait on a macOS access prompt
/// (see `ai_proxy::ai_set_key`).
#[tauri::command]
pub async fn github_set_token(token: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || github_set_token_blocking(token))
        .await
        .map_err(|e| e.to_string())?
}

fn github_set_token_blocking(token: String) -> Result<(), String> {
    let trimmed = token.trim().to_string();
    if trimmed.is_empty() {
        return Err("token is empty".into());
    }
    let entry = keyring_entry()?;
    // Order matters: keyring write FIRST, cache populate SECOND. Otherwise
    // a keyring write failure leaves the in-process cache holding a token
    // that the keychain doesn't know about — fine for this run but it
    // disappears on relaunch with no obvious cause.
    entry.set_password(&trimmed).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = TOKEN_CACHE.lock() {
        *guard = Some(trimmed);
    }
    write_token_marker();
    Ok(())
}

/// Off the main thread: a keychain write can wait on a macOS access prompt
/// (see `ai_proxy::ai_set_key`).
#[tauri::command]
pub async fn github_clear_token() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || github_clear_token_blocking())
        .await
        .map_err(|e| e.to_string())?
}

fn github_clear_token_blocking() -> Result<(), String> {
    let entry = keyring_entry()?;
    let r = match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    };
    if let Ok(mut guard) = TOKEN_CACHE.lock() {
        *guard = None;
    }
    remove_token_marker();
    r
}

#[tauri::command]
pub fn github_has_token() -> Result<bool, String> {
    // Marker-file check — no keychain access, no macOS password prompt.
    Ok(token_marker_path().map(|p| p.exists()).unwrap_or(false))
}

// ---------------------------------------------------------------------------
// Gitea token storage (OS keychain via `keyring`) — separate service name
// so users can keep different PATs for GitHub and Gitea.
// ---------------------------------------------------------------------------

const KEYRING_SERVICE_GITEA: &str = "solomd-gitea";

static GITEA_TOKEN_CACHE: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

fn gitea_keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE_GITEA, KEYRING_USER).map_err(|e| e.to_string())
}

fn gitea_token_marker_path() -> Option<std::path::PathBuf> {
    user_home_dir().map(|h| h.join(".solomd").join("gitea-token-set"))
}

fn gitea_write_token_marker() {
    if let Some(p) = gitea_token_marker_path() {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&p, b"1");
    }
}

fn gitea_remove_token_marker() {
    if let Some(p) = gitea_token_marker_path() {
        let _ = std::fs::remove_file(&p);
    }
}

fn gitea_read_token() -> Result<Option<String>, String> {
    if let Ok(guard) = GITEA_TOKEN_CACHE.lock() {
        if let Some(s) = guard.as_ref() {
            return Ok(Some(s.clone()));
        }
    }
    let entry = gitea_keyring_entry()?;
    let token = match entry.get_password() {
        Ok(s) => Some(s),
        Err(keyring::Error::NoEntry) => None,
        Err(e) => return Err(e.to_string()),
    };
    if let (Ok(mut guard), Some(t)) = (GITEA_TOKEN_CACHE.lock(), token.as_ref()) {
        *guard = Some(t.clone());
    }
    Ok(token)
}

/// Off the main thread: a keychain write can wait on a macOS access prompt
/// (see `ai_proxy::ai_set_key`).
#[tauri::command]
pub async fn gitea_set_token(token: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gitea_set_token_blocking(token))
        .await
        .map_err(|e| e.to_string())?
}

fn gitea_set_token_blocking(token: String) -> Result<(), String> {
    let trimmed = token.trim().to_string();
    if trimmed.is_empty() {
        return Err("token is empty".into());
    }
    let entry = gitea_keyring_entry()?;
    entry.set_password(&trimmed).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = GITEA_TOKEN_CACHE.lock() {
        *guard = Some(trimmed);
    }
    gitea_write_token_marker();
    Ok(())
}

/// Off the main thread: a keychain write can wait on a macOS access prompt
/// (see `ai_proxy::ai_set_key`).
#[tauri::command]
pub async fn gitea_clear_token() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gitea_clear_token_blocking())
        .await
        .map_err(|e| e.to_string())?
}

fn gitea_clear_token_blocking() -> Result<(), String> {
    let entry = gitea_keyring_entry()?;
    let r = match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    };
    if let Ok(mut guard) = GITEA_TOKEN_CACHE.lock() {
        *guard = None;
    }
    gitea_remove_token_marker();
    r
}

#[tauri::command]
pub fn gitea_has_token() -> Result<bool, String> {
    Ok(gitea_token_marker_path().map(|p| p.exists()).unwrap_or(false))
}

// ---------------------------------------------------------------------------
// #602 — Gitee (码云, gitee.com) token storage & OpenAPI v5 integration
// ---------------------------------------------------------------------------

const KEYRING_SERVICE_GITEE: &str = "solomd-gitee";
const GITEE_API: &str = "https://gitee.com/api/v5";

static GITEE_TOKEN_CACHE: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

fn gitee_keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE_GITEE, KEYRING_USER).map_err(|e| e.to_string())
}

fn gitee_token_marker_path() -> Option<std::path::PathBuf> {
    user_home_dir().map(|h| h.join(".solomd").join("gitee-token-set"))
}

fn gitee_write_token_marker() {
    if let Some(p) = gitee_token_marker_path() {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&p, b"1");
    }
}

fn gitee_remove_token_marker() {
    if let Some(p) = gitee_token_marker_path() {
        let _ = std::fs::remove_file(&p);
    }
}

fn gitee_read_token() -> Result<Option<String>, String> {
    if let Ok(guard) = GITEE_TOKEN_CACHE.lock() {
        if let Some(s) = guard.as_ref() {
            return Ok(Some(s.clone()));
        }
    }
    let entry = gitee_keyring_entry()?;
    let token = match entry.get_password() {
        Ok(s) => Some(s),
        Err(keyring::Error::NoEntry) => None,
        Err(e) => return Err(e.to_string()),
    };
    if let (Ok(mut guard), Some(t)) = (GITEE_TOKEN_CACHE.lock(), token.as_ref()) {
        *guard = Some(t.clone());
    }
    Ok(token)
}

#[tauri::command]
pub async fn gitee_set_token(token: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gitee_set_token_blocking(token))
        .await
        .map_err(|e| e.to_string())?
}

fn gitee_set_token_blocking(token: String) -> Result<(), String> {
    let trimmed = token.trim().to_string();
    if trimmed.is_empty() {
        return Err("token is empty".into());
    }
    let entry = gitee_keyring_entry()?;
    entry.set_password(&trimmed).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = GITEE_TOKEN_CACHE.lock() {
        *guard = Some(trimmed);
    }
    gitee_write_token_marker();
    Ok(())
}

#[tauri::command]
pub async fn gitee_clear_token() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gitee_clear_token_blocking())
        .await
        .map_err(|e| e.to_string())?
}

fn gitee_clear_token_blocking() -> Result<(), String> {
    let entry = gitee_keyring_entry()?;
    let r = match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    };
    if let Ok(mut guard) = GITEE_TOKEN_CACHE.lock() {
        *guard = None;
    }
    gitee_remove_token_marker();
    r
}

#[tauri::command]
pub fn gitee_has_token() -> Result<bool, String> {
    Ok(gitee_token_marker_path().map(|p| p.exists()).unwrap_or(false))
}

// ---------------------------------------------------------------------------
// REST API: /user, /user/repos, POST /user/repos
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Debug)]
pub struct GitHubUser {
    pub login: String,
    /// Gitea returns `full_name` instead of `name` — alias handles both.
    #[serde(alias = "full_name")]
    pub name: Option<String>,
    pub avatar_url: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct GitHubRepo {
    pub name: String,
    pub full_name: String,
    pub clone_url: String,
    pub private: bool,
    pub default_branch: String,
    pub html_url: String,
    pub updated_at: String,
}

async fn api_get<T: for<'de> Deserialize<'de>>(path: &str, token: &str) -> Result<T, String> {
    let url = format!("{}{}", GITHUB_API, path);
    let res = reqwest::Client::new()
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("GitHub API {}: {}", status, body));
    }
    res.json::<T>().await.map_err(|e| e.to_string())
}

async fn api_post<B: Serialize, T: for<'de> Deserialize<'de>>(
    path: &str,
    token: &str,
    body: &B,
) -> Result<T, String> {
    let url = format!("{}{}", GITHUB_API, path);
    let res = reqwest::Client::new()
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", USER_AGENT)
        .json(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("GitHub API {}: {}", status, body));
    }
    res.json::<T>().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn github_user() -> Result<GitHubUser, String> {
    let token = read_token()?.ok_or("no GitHub token set")?;
    api_get("/user", &token).await
}

#[tauri::command]
pub async fn github_list_repos() -> Result<Vec<GitHubRepo>, String> {
    let token = read_token()?.ok_or("no GitHub token set")?;
    // 100 most-recently-updated owned repos. Plenty for picker UX.
    api_get("/user/repos?per_page=100&sort=updated&affiliation=owner", &token).await
}

#[derive(Serialize)]
struct CreateRepoRequest<'a> {
    name: &'a str,
    private: bool,
    auto_init: bool,
    description: &'a str,
}

#[tauri::command]
pub async fn github_create_vault_repo(name: String, private: bool) -> Result<GitHubRepo, String> {
    let token = read_token()?.ok_or("no GitHub token set")?;
    let req = CreateRepoRequest {
        name: &name,
        private,
        // auto_init=true gives us an initial commit + main branch on the
        // remote, which simplifies the first push. Without it a brand-new
        // vault would have to push --set-upstream into nothing.
        auto_init: true,
        description: "Notes vault — synced by SoloMD",
    };
    api_post("/user/repos", &token, &req).await
}

// ---------------------------------------------------------------------------
// Workspace ↔ remote linking
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct SyncConfig {
    pub remote_url: String,
    /// If true, every successful local commit triggers a `git push` to the
    /// remote. Default false so users opt in.
    pub auto_push: bool,
    /// Minutes between background `github_pull` calls. 0 = manual only.
    pub auto_pull_minutes: u32,
    /// Unix epoch seconds.
    pub last_push_at: Option<i64>,
    pub last_pull_at: Option<i64>,
    /// v2.6.3 — when true, push/pull operate on `<workspace>/.solomd-encrypted/`
    /// instead of the workspace itself, and we run encrypt-before-push +
    /// decrypt-after-pull around every sync. Old configs without this
    /// field deserialize to `false`, preserving v2.6.0/v2.6.1 behavior.
    #[serde(default)]
    pub encrypted: bool,
    /// v2.6.3 — provider hint stored for the UI ("github" / "gitea").
    /// libgit2 + PAT credentials work uniformly across providers.
    #[serde(default = "default_provider")]
    pub provider: String,
}

fn default_provider() -> String {
    "github".into()
}

const ENCRYPTED_SHADOW: &str = ".solomd-encrypted";

/// Resolve the directory the git repo actually lives in. With E2EE on
/// that's the encrypted shadow; otherwise it's the workspace itself.
///
/// Returns Err if sync.json is corrupted — refusing to guess is the
/// **only** safe behavior here. Treating "can't read config" as
/// "encryption off" used to silently push plaintext workspaces from
/// users who had E2EE enabled but whose config got truncated.
fn git_dir(workspace: &Path) -> Result<PathBuf, String> {
    let cfg = load_config(workspace)?.unwrap_or_default();
    Ok(if cfg.encrypted {
        workspace.join(ENCRYPTED_SHADOW)
    } else {
        workspace.to_path_buf()
    })
}

fn config_path(workspace: &Path) -> PathBuf {
    workspace.join(SYNC_CONFIG_FILE)
}

fn load_config(workspace: &Path) -> Result<Option<SyncConfig>, String> {
    let path = config_path(workspace);
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map(Some).map_err(|e| e.to_string())
}

fn save_config(workspace: &Path, cfg: &SyncConfig) -> Result<(), String> {
    let path = config_path(workspace);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&path, body).map_err(|e| e.to_string())
}

/// Ensure `.solomd/`, `.solomd-sync/`, and `.solomd-encrypted/` are in the
/// workspace's git ignore list. Each device has its own sync.json, client_id,
/// and local-base manifest, so committing them produces cross-device conflicts
/// (#872). Idempotent — safe to call before every push and after bootstrap pull.
fn ensure_gitignore_excludes_solomd(workspace: &Path) -> Result<(), String> {
    let gitignore = workspace.join(".gitignore");
    let existing = fs::read_to_string(&gitignore).unwrap_or_default();
    let required = [".solomd/", ".solomd-sync/", ".solomd-encrypted/"];
    let mut missing: Vec<&str> = Vec::new();
    for rule in required {
        let bare = rule.trim_end_matches('/');
        let has_rule = existing
            .lines()
            .any(|l| l.trim() == rule || l.trim() == bare);
        if !has_rule {
            missing.push(rule);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let mut new = existing;
    if !new.is_empty() && !new.ends_with('\n') {
        new.push('\n');
    }
    if !new.contains("# SoloMD workspace metadata") {
        new.push_str("# SoloMD workspace metadata — per-device, do not sync.\n");
    }
    for rule in missing {
        new.push_str(rule);
        new.push('\n');
    }
    fs::write(&gitignore, new).map_err(|e| e.to_string())
}

fn is_repo_unborn(repo: &Repository) -> bool {
    match repo.head() {
        Ok(_) => false,
        Err(e) => e.code() == git2::ErrorCode::UnbornBranch || repo.is_empty().unwrap_or(false),
    }
}

fn is_internal_sync_meta_rel(rel: &str) -> bool {
    let norm = rel.replace('\\', "/");
    norm == ".gitignore"
        || norm == ".solomd"
        || norm.starts_with(".solomd/")
        || norm == ".solomd-sync"
        || norm.starts_with(".solomd-sync/")
        || norm == ".solomd-encrypted"
        || norm.starts_with(".solomd-encrypted/")
}

/// True when a newly initialized local repo has never synced yet and only has
/// a single auto-generated root commit containing metadata (`.gitignore` /
/// `.solomd*`) with zero user notes — safe to adopt remote history cleanly (#872).
fn is_metadata_only_bootstrap(repo: &Repository, cfg: &SyncConfig) -> bool {
    if cfg.last_push_at.is_some() || cfg.last_pull_at.is_some() {
        return false;
    }
    let Ok(head) = repo.head() else {
        return false;
    };
    let Ok(commit) = head.peel_to_commit() else {
        return false;
    };
    if commit.parent_count() > 0 {
        return false;
    }
    let Ok(tree) = commit.tree() else {
        return false;
    };
    let mut has_user_entry = false;
    let _ = tree.walk(git2::TreeWalkMode::PreOrder, |root, entry| {
        if entry.kind() == Some(git2::ObjectType::Blob) {
            let name = entry.name().unwrap_or("");
            let rel = if root.is_empty() {
                name.to_string()
            } else {
                format!("{root}{name}")
            };
            if !is_internal_sync_meta_rel(&rel) {
                has_user_entry = true;
                return git2::TreeWalkResult::Abort;
            }
        }
        git2::TreeWalkResult::Ok
    });
    !has_user_entry
}

fn backup_colliding_local_files_before_bootstrap(
    repo: &Repository,
    workdir: &Path,
    upstream_oid: git2::Oid,
) {
    let Ok(commit) = repo.find_commit(upstream_oid) else {
        return;
    };
    let Ok(tree) = commit.tree() else {
        return;
    };
    let _ = tree.walk(git2::TreeWalkMode::PreOrder, |root, entry| {
        if entry.kind() != Some(git2::ObjectType::Blob) {
            return git2::TreeWalkResult::Ok;
        }
        let Some(name) = entry.name() else {
            return git2::TreeWalkResult::Ok;
        };
        let rel = if root.is_empty() {
            name.to_string()
        } else {
            format!("{root}{name}")
        };
        if is_internal_sync_meta_rel(&rel) {
            return git2::TreeWalkResult::Ok;
        }
        let local_path = workdir.join(&rel);
        if !local_path.is_file() {
            return git2::TreeWalkResult::Ok;
        }
        if let (Ok(local_bytes), Ok(obj)) = (fs::read(&local_path), entry.to_object(repo)) {
            if let Some(blob) = obj.as_blob() {
                if blob.content() == local_bytes.as_slice() {
                    return git2::TreeWalkResult::Ok;
                }
            }
            let stem = local_path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("note");
            let ext = local_path
                .extension()
                .and_then(|s| s.to_str())
                .map(|e| format!(".{e}"))
                .unwrap_or_default();
            let backup_name = format!("{stem} (local-before-sync){ext}");
            let backup_path = local_path
                .parent()
                .unwrap_or(workdir)
                .join(backup_name);
            let _ = fs::copy(&local_path, backup_path);
        }
        git2::TreeWalkResult::Ok
    });
}

fn open_or_init_repo(workspace: &Path) -> Result<Repository, String> {
    if let Ok(repo) = Repository::open(workspace) {
        return Ok(repo);
    }
    // #872 — Initialize fresh repositories directly on `main` instead of
    // libgit2's legacy `master` default so linking to modern GitHub/Gitea/Gitee
    // repositories works seamlessly on first pull/push.
    let mut opts = git2::RepositoryInitOptions::new();
    opts.initial_head("main");
    Repository::init_opts(workspace, &opts).map_err(|e| format!("git init failed: {}", e))
}

#[tauri::command]
pub async fn github_link_workspace(
    folder: String,
    remote_url: String,
    encrypted: Option<bool>,
    provider: Option<String>,
) -> Result<SyncConfig, String> {
    if folder.is_empty() || remote_url.is_empty() {
        return Err("folder and remote_url are required".into());
    }
    let encrypted = encrypted.unwrap_or(false);
    let provider = provider.unwrap_or_else(default_provider);
    tauri::async_runtime::spawn_blocking(move || -> Result<SyncConfig, String> {
        let path = PathBuf::from(&folder);
        // The git repo lives in the shadow when E2EE is on, otherwise in
        // the workspace itself. The init also creates the shadow dir on
        // demand so the first push has somewhere to mirror into.
        let repo_dir = if encrypted {
            let s = path.join(ENCRYPTED_SHADOW);
            fs::create_dir_all(&s).map_err(|e| e.to_string())?;
            s
        } else {
            path.clone()
        };
        let repo = open_or_init_repo(&repo_dir)?;
        if repo.find_remote("origin").is_ok() {
            repo.remote_delete("origin").map_err(|e| e.to_string())?;
        }
        repo.remote("origin", &remote_url).map_err(|e| e.to_string())?;

        let cfg = SyncConfig {
            remote_url: remote_url.clone(),
            auto_push: true,
            auto_pull_minutes: 5,
            last_push_at: None,
            last_pull_at: None,
            encrypted,
            provider,
        };
        save_config(&path, &cfg)?;
        // .solomd/ holds per-device state — never committed.
        // .solomd-encrypted/ is the shadow git repo when E2EE is on —
        // never committed into the workspace's own (optional AutoGit)
        // history, otherwise a local AutoGit pass would scoop up the
        // ciphertext mirror as duplicate noise.
        // #872 — Only write `.gitignore` immediately if the repo already has
        // local commits (or E2EE shadow mode). On an unborn empty workspace,
        // deferring `.gitignore` until the first pull/push keeps the working
        // tree clean so initial checkout from an existing remote never trips
        // over untracked `.gitignore` or falsely flags `status.dirty = true`.
        if encrypted || !is_repo_unborn(&repo) {
            ensure_gitignore_excludes_solomd(&path)?;
        }
        Ok(cfg)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Update `auto_push` and `auto_pull_minutes` without re-linking. Used by
/// the Settings UI when the user flips the toggles. Preserves
/// `last_push_at` / `last_pull_at` so the "last synced N min ago" label
/// doesn't reset.
#[tauri::command]
pub async fn github_set_config(
    folder: String,
    auto_push: bool,
    auto_pull_minutes: u32,
) -> Result<SyncConfig, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SyncConfig, String> {
        let path = PathBuf::from(&folder);
        let mut cfg = load_config(&path)?
            .ok_or("workspace not linked")?;
        cfg.auto_push = auto_push;
        cfg.auto_pull_minutes = auto_pull_minutes;
        save_config(&path, &cfg)?;
        Ok(cfg)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// v3.0 — turn an already-linked, currently-plaintext workspace into an
/// E2EE workspace, in one shot. The user's mental model: "I'm using
/// GitHub sync, I want to encrypt it now."
///
/// Order of operations matters because we want this to be safe to retry
/// if any step fails:
/// 1. Sets the passphrase via `crypto_set_passphrase` (idempotent if
///    the same passphrase is used; refuses on mismatch).
/// 2. Initialises the encrypted shadow at `<workspace>/.solomd-encrypted/`
///    with the same `origin` URL the workspace was linked to.
/// 3. Runs `crypto_encrypt_for_push` to populate the shadow.
/// 4. Stages + commits in the shadow.
/// 5. Flips `encrypted: true` in sync.json (so `git_dir()` now points
///    at the shadow).
/// 6. **Force-pushes** to the remote — this overwrites the plaintext
///    history with the encrypted one. Without force, the plaintext
///    commits would still be reachable on the remote forever; with
///    force, they're orphaned and become unreachable (modulo GitHub's
///    internal backup retention which is opaque to us).
///
/// The caller is expected to surface a confirmation dialog explaining
/// the force-push to the user before invoking. This command does not
/// re-confirm; it's a power-user action.
#[tauri::command]
pub async fn github_enable_encryption(
    folder: String,
    passphrase: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let path = PathBuf::from(&folder);
        let cfg = load_config(&path)?
            .ok_or("workspace is not linked to a remote")?;
        if cfg.encrypted {
            return Err("workspace is already encrypted".into());
        }
        let remote_url = cfg.remote_url.clone();
        if remote_url.is_empty() {
            return Err("workspace has no remote URL".into());
        }
        let token = match cfg.provider.as_str() {
            "gitea" => gitea_read_token()?.ok_or("no Gitea token set")?,
            "gitee" => gitee_read_token()?.ok_or("no Gitee token set")?,
            _ => read_token()?.ok_or("no GitHub token set")?,
        };

        // 1. Set passphrase (also writes shadow salt + workspace metadata
        //    + keychain entry + marker file via crypto.rs side effects).
        super::crypto::crypto_set_passphrase_blocking(folder.clone(), passphrase)?;

        // 2. Initialise the shadow as a fresh git repo with the same
        //    origin URL. The previous workspace .git/ keeps its origin
        //    too, but `git_dir()` will route all sync ops to the shadow
        //    once we flip `encrypted: true` below.
        let shadow = path.join(ENCRYPTED_SHADOW);
        fs::create_dir_all(&shadow).map_err(|e| e.to_string())?;
        let shadow_repo = if Repository::open(&shadow).is_ok() {
            // Possible if user retried; reuse it.
            Repository::open(&shadow).map_err(|e| e.to_string())?
        } else {
            Repository::init(&shadow).map_err(|e| e.to_string())?
        };
        if shadow_repo.find_remote("origin").is_ok() {
            shadow_repo
                .remote_delete("origin")
                .map_err(|e| e.to_string())?;
        }
        shadow_repo
            .remote("origin", &remote_url)
            .map_err(|e| e.to_string())?;
        // Default-branch fix (libgit2 still ships HEAD pointing at master
        // on init; force it to main so the upstream branch matches).
        if let Ok(head) = shadow_repo.find_reference("HEAD") {
            if head.symbolic_target() == Some("refs/heads/master") {
                shadow_repo
                    .reference_symbolic("HEAD", "refs/heads/main", true, "switch to main")
                    .map_err(|e| e.to_string())?;
            }
        }
        // Local .gitignore inside the shadow — the shadow's own `.solomd/`
        // metadata (in case anyone ever drops one there) shouldn't be
        // committed to the encrypted repo.
        let shadow_gi = shadow.join(".gitignore");
        if !shadow_gi.exists() {
            fs::write(&shadow_gi, ".solomd/\n").map_err(|e| e.to_string())?;
        }
        drop(shadow_repo);

        // 3 + 4. Encrypt the workspace into the shadow, commit.
        super::crypto::crypto_encrypt_for_push_inner(folder.clone())?;
        commit_shadow_if_dirty(&shadow, "encrypted: enable end-to-end encryption")?;

        // 5. Flip the bit. `git_dir()` reads this on every subsequent
        //    sync call, so all push/pull ops go to the shadow from now on.
        let mut new_cfg = cfg;
        new_cfg.encrypted = true;
        save_config(&path, &new_cfg)?;

        // 6. Force-push the encrypted main onto the remote, replacing
        //    the plaintext history. The leading `+` in the refspec is
        //    libgit2's force flag.
        let repo = Repository::open(&shadow).map_err(|e| e.to_string())?;
        let mut origin = repo.find_remote("origin").map_err(|e| e.to_string())?;
        let head = repo.head().map_err(|e| e.to_string())?;
        let branch_name = head
            .shorthand()
            .ok_or_else(|| "shadow HEAD detached after init".to_string())?;
        let refspec = format!("+refs/heads/{0}:refs/heads/{0}", branch_name);
        let mut opts = PushOptions::new();
        opts.remote_callbacks(make_callbacks(token));
        opts.proxy_options(make_proxy_options());
        origin
            .push(&[refspec.as_str()], Some(&mut opts))
            .map_err(|e| format!("force push failed: {}", e))?;

        if let Ok(Some(mut cfg2)) = load_config(&path) {
            cfg2.last_push_at = Some(now_secs());
            let _ = save_config(&path, &cfg2);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn github_unlink_workspace(folder: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let path = PathBuf::from(&folder);
        let repo_dir = git_dir(&path)?;
        if let Ok(repo) = Repository::open(&repo_dir) {
            let _ = repo.remote_delete("origin");
        }
        let cfg_path = config_path(&path);
        if cfg_path.exists() {
            fs::remove_file(cfg_path).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Status, push, pull
// ---------------------------------------------------------------------------

#[derive(Serialize, Default)]
pub struct SyncStatus {
    pub linked: bool,
    pub remote_url: String,
    pub auto_push: bool,
    pub auto_pull_minutes: u32,
    pub encrypted: bool,
    pub provider: String,
    pub ahead: usize,
    pub behind: usize,
    pub dirty: bool,
    pub has_conflicts: bool,
    pub conflicts: Vec<String>,
    pub last_push_at: Option<i64>,
    pub last_pull_at: Option<i64>,
}

#[tauri::command]
pub async fn github_sync_status(folder: String) -> Result<SyncStatus, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SyncStatus, String> {
        let path = PathBuf::from(&folder);
        let cfg = load_config(&path)?.unwrap_or_default();
        let mut status = SyncStatus {
            linked: !cfg.remote_url.is_empty(),
            remote_url: cfg.remote_url.clone(),
            auto_push: cfg.auto_push,
            auto_pull_minutes: cfg.auto_pull_minutes,
            encrypted: cfg.encrypted,
            provider: cfg.provider.clone(),
            last_push_at: cfg.last_push_at,
            last_pull_at: cfg.last_pull_at,
            ..Default::default()
        };
        if !status.linked {
            return Ok(status);
        }
        let repo_dir = git_dir(&path)?;
        let repo = match Repository::open(&repo_dir) {
            Ok(r) => r,
            // Repo was deleted but config remained — degrade gracefully
            // rather than 500-ing the entire UI.
            Err(_) => return Ok(status),
        };

        // Dirty = uncommitted working-tree changes (ignoring SoloMD's own
        // bootstrap metadata files when the repo is still unborn before its first pull).
        let unborn = is_repo_unborn(&repo);
        if let Ok(statuses) = repo.statuses(None) {
            status.dirty = statuses.iter().any(|e| {
                if e.status().is_ignored() || e.status().is_empty() {
                    return false;
                }
                if unborn {
                    if let Some(p) = e.path() {
                        if is_internal_sync_meta_rel(p) {
                            return false;
                        }
                    }
                }
                true
            });
        }

        // Ahead / behind counts vs origin/<head>. Quietly skip if origin
        // hasn't been fetched yet.
        if let (Ok(local), Ok(upstream)) = (
            repo.head().and_then(|h| h.peel_to_commit()),
            repo.find_branch("origin/main", git2::BranchType::Remote)
                .or_else(|_| repo.find_branch("origin/master", git2::BranchType::Remote))
                .and_then(|b| b.get().peel_to_commit()),
        ) {
            if let Ok((a, b)) = repo.graph_ahead_behind(local.id(), upstream.id()) {
                status.ahead = a;
                status.behind = b;
            }
        }

        // Surface any unresolved conflicts (paths with merge markers).
        if let Ok(index) = repo.index() {
            if index.has_conflicts() {
                status.has_conflicts = true;
                status.conflicts = index
                    .conflicts()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c.ok())
                    .filter_map(|c| {
                        c.our
                            .as_ref()
                            .or(c.their.as_ref())
                            .or(c.ancestor.as_ref())
                            .map(|e| String::from_utf8_lossy(&e.path).to_string())
                    })
                    .collect();
            }
        }

        Ok(status)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Build credential + push/fetch options that authenticate over HTTPS using
/// our PAT. Same shape used by `gh-cli` / GitHub Codespaces.
/// Owner segment of an HTTPS git URL — `https://host/OWNER/repo.git` → `OWNER`.
/// Used to authenticate against forges that validate the Basic-auth username
/// instead of ignoring it (see `make_callbacks`).
fn owner_from_url(url: &str) -> Option<String> {
    let after_scheme = url.split("://").nth(1)?;
    let mut segs = after_scheme.split('/');
    let _host = segs.next()?;
    let owner = segs.next()?;
    if owner.is_empty() { None } else { Some(owner.to_string()) }
}

fn make_callbacks(token: String) -> git2::RemoteCallbacks<'static> {
    let mut cb = git2::RemoteCallbacks::new();
    cb.credentials(move |url, username, _allowed| {
        // GitHub accepts the PAT as the password with the literal username
        // "x-access-token", regardless of the user's login, and Gitea /
        // Forgejo ignore the username field entirely — verified against a
        // real Gitea 1.27 instance, where even a nonexistent username
        // authenticates fine.
        //
        // Gitee (gitee.com) does NOT. It validates the username and answers
        //     remote: The token username invalid
        //     403
        // for anything that is not the account name, which made every
        // Gitee remote fail no matter how many times the user re-entered a
        // working token (#249). Confirmed against a private Gitee repo:
        // owner+token succeeds, x-access-token+token 403s.
        //
        // The owner segment of the remote URL is that account name, so use it
        // for hosts that need a real one. git may also hand us a username
        // parsed out of the URL itself — prefer that when present.
        let host_needs_real_username = url.contains("gitee.com");
        if host_needs_real_username {
            if let Some(u) = username.filter(|u| !u.is_empty()) {
                return git2::Cred::userpass_plaintext(u, &token);
            }
            if let Some(owner) = owner_from_url(url) {
                return git2::Cred::userpass_plaintext(&owner, &token);
            }
        }
        git2::Cred::userpass_plaintext("x-access-token", &token)
    });
    cb
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// v3.0 — global proxy URL for users in regions where direct GitHub is
// blocked (China). We can't rely on launchctl-set env vars because Tauri
// apps started from Finder/Dock don't inherit the user's shell env.
// Storage: ~/.solomd/proxy (single-line URL like
// `http://127.0.0.1:7897` or `socks5://127.0.0.1:1080`). Empty file = no
// proxy = direct connect. Read on every push/pull (dirt-cheap).
// ---------------------------------------------------------------------------

fn proxy_path() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".solomd").join("proxy"))
}

fn read_proxy_url() -> Option<String> {
    let p = proxy_path()?;
    let raw = fs::read_to_string(&p).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[tauri::command]
pub fn proxy_get() -> Result<String, String> {
    Ok(read_proxy_url().unwrap_or_default())
}

#[tauri::command]
pub fn proxy_set(url: String) -> Result<(), String> {
    let p = proxy_path().ok_or("no HOME directory")?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let trimmed = url.trim();
    if trimmed.is_empty() {
        // Empty input = remove the file = direct connect.
        let _ = fs::remove_file(&p);
        return Ok(());
    }
    fs::write(&p, trimmed).map_err(|e| e.to_string())
}

/// Build a `ProxyOptions` for libgit2 fetch/push. When the user has set
/// a proxy URL, return `specified(url)`. Otherwise fall back to `auto()`
/// which lets libgit2 try standard env vars / system config — usually a
/// no-op in our GUI context but harmless. Returns a fresh options
/// struct each call (ProxyOptions has no Clone).
///
/// libgit2's `ProxyOptions::url` takes `&'a str`. We hand it a `&'static
/// str` from a process-local cache so we don't allocate-and-leak a new
/// `Box<str>` on every push/pull (which would happen thousands of times
/// per session for users with auto-push on). The cache leaks at most
/// once per distinct proxy URL and reuses the leaked &'static str on
/// subsequent calls — bounded by the count of times the user changes
/// the proxy setting in a single session, which is essentially zero.
static PROXY_URL_CACHE: Lazy<Mutex<Option<&'static str>>> = Lazy::new(|| Mutex::new(None));

fn make_proxy_options() -> git2::ProxyOptions<'static> {
    let mut po = git2::ProxyOptions::new();
    let current = read_proxy_url();
    let mut guard = PROXY_URL_CACHE.lock().expect("proxy cache poisoned");
    let cached_matches = matches!(
        (&current, &*guard),
        (Some(c), Some(g)) if c.as_str() == *g
    );
    if !cached_matches {
        *guard = current.map(|s| Box::leak(s.into_boxed_str()) as &'static str);
    }
    if let Some(s) = *guard {
        po.url(s);
    } else {
        po.auto();
    }
    po
}

// ---------------------------------------------------------------------------
// Gitea instance URL (global setting) — used for Gitea API calls before
// linking. Stored as a single-line URL in ~/.solomd/gitea-url. Empty or
// missing = no Gitea instance configured.
// ---------------------------------------------------------------------------

fn gitea_url_path() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".solomd").join("gitea-url"))
}

fn read_gitea_url() -> Option<String> {
    let p = gitea_url_path()?;
    let raw = fs::read_to_string(&p).ok()?;
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

#[tauri::command]
pub fn gitea_get_url() -> Result<String, String> {
    Ok(read_gitea_url().unwrap_or_default())
}

#[tauri::command]
pub fn gitea_set_url(url: String) -> Result<(), String> {
    let p = gitea_url_path().ok_or("no HOME directory")?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let trimmed = url.trim().to_string();
    // Strip trailing slash for consistency.
    let cleaned = trimmed.trim_end_matches('/').to_string();
    fs::write(&p, &cleaned).map_err(|e| e.to_string())
}

/// Validate that a URL points to a live Gitea instance by hitting
/// GET /api/v1/version and checking for a 200 response.
#[tauri::command]
pub async fn gitea_validate_url(url: String) -> Result<bool, String> {
    let base = url.trim_end_matches('/').to_string();
    let version_url = format!("{}/api/v1/version", base);
    let res = reqwest::Client::new()
        .get(&version_url)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Connection failed: {}", e))?;
    Ok(res.status().is_success())
}

// ---------------------------------------------------------------------------
// Gitea REST API (v1) — /user, /user/repos, POST /user/repos
// Uses the globally-configured Gitea instance URL.
// API docs: https://docs.gitea.com/api/1.22/
// ---------------------------------------------------------------------------

async fn gitea_api_get<T: for<'de> Deserialize<'de>>(
    base_url: &str,
    path: &str,
    token: &str,
) -> Result<T, String> {
    let url = format!("{}{}", base_url, path);
    let res = reqwest::Client::new()
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Gitea API {}: {}", status, body));
    }
    res.json::<T>().await.map_err(|e| e.to_string())
}

async fn gitea_api_post<B: Serialize, T: for<'de> Deserialize<'de>>(
    base_url: &str,
    path: &str,
    token: &str,
    body: &B,
) -> Result<T, String> {
    let url = format!("{}{}", base_url, path);
    let res = reqwest::Client::new()
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("User-Agent", USER_AGENT)
        .json(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Gitea API {}: {}", status, body));
    }
    res.json::<T>().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gitea_user(base_url: String) -> Result<GitHubUser, String> {
    let token = gitea_read_token()?.ok_or("no Gitea token set")?;
    let base = base_url.trim_end_matches('/').to_string();
    gitea_api_get(&base, "/api/v1/user", &token).await
}

#[tauri::command]
pub async fn gitea_list_repos(base_url: String) -> Result<Vec<GitHubRepo>, String> {
    let token = gitea_read_token()?.ok_or("no Gitea token set")?;
    let base = base_url.trim_end_matches('/').to_string();
    // Gitea uses `limit` instead of `per_page` and doesn't support `affiliation`.
    gitea_api_get(&base, "/api/v1/user/repos?limit=100", &token).await
}

#[tauri::command]
pub async fn gitea_create_vault_repo(
    base_url: String,
    name: String,
    private: bool,
) -> Result<GitHubRepo, String> {
    let token = gitea_read_token()?.ok_or("no Gitea token set")?;
    let base = base_url.trim_end_matches('/').to_string();
    let req = CreateRepoRequest {
        name: &name,
        private,
        auto_init: true,
        description: "Notes vault — synced by SoloMD",
    };
    // Gitea uses the same POST /api/v1/user/repos endpoint.
    gitea_api_post(&base, "/api/v1/user/repos", &token, &req).await
}

// ---------------------------------------------------------------------------
// #602 — Gitee REST API v5 (`https://gitee.com/api/v5`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct GiteeRepoRaw {
    name: String,
    #[serde(default)]
    full_name: String,
    #[serde(default)]
    clone_url: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    default_branch: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
}

impl From<GiteeRepoRaw> for GitHubRepo {
    fn from(raw: GiteeRepoRaw) -> Self {
        let trimmed_html = raw.html_url.trim_end_matches('/').to_string();
        let clean_html = trimmed_html.trim_end_matches(".git").to_string();
        let clone_url = raw.clone_url.unwrap_or_else(|| {
            if trimmed_html.ends_with(".git") {
                trimmed_html.clone()
            } else if !trimmed_html.is_empty() {
                format!("{trimmed_html}.git")
            } else {
                format!("https://gitee.com/{}.git", raw.full_name)
            }
        });
        let full_name = if raw.full_name.is_empty() {
            raw.name.clone()
        } else {
            raw.full_name
        };
        Self {
            name: raw.name,
            full_name,
            clone_url,
            private: raw.private,
            default_branch: raw.default_branch.unwrap_or_else(|| "master".into()),
            html_url: clean_html,
            updated_at: raw.updated_at.unwrap_or_default(),
        }
    }
}

#[derive(Serialize)]
struct GiteeCreateRepoRequest<'a> {
    access_token: &'a str,
    name: &'a str,
    private: bool,
    auto_init: bool,
    description: &'a str,
}

#[tauri::command]
pub async fn gitee_user() -> Result<GitHubUser, String> {
    let token = gitee_read_token()?.ok_or("no Gitee token set")?;
    let url = format!("{GITEE_API}/user");
    let res = reqwest::Client::new()
        .get(&url)
        .query(&[("access_token", token.as_str())])
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Gitee API {}: {}", status, body));
    }
    res.json::<GitHubUser>().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gitee_list_repos() -> Result<Vec<GitHubRepo>, String> {
    let token = gitee_read_token()?.ok_or("no Gitee token set")?;
    let url = format!("{GITEE_API}/user/repos");
    let res = reqwest::Client::new()
        .get(&url)
        .query(&[
            ("access_token", token.as_str()),
            ("sort", "updated"),
            ("per_page", "100"),
            ("type", "personal"),
        ])
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Gitee API {}: {}", status, body));
    }
    let raw = res.json::<Vec<GiteeRepoRaw>>().await.map_err(|e| e.to_string())?;
    Ok(raw.into_iter().map(Into::into).collect())
}

#[tauri::command]
pub async fn gitee_create_vault_repo(name: String, private: bool) -> Result<GitHubRepo, String> {
    let token = gitee_read_token()?.ok_or("no Gitee token set")?;
    let url = format!("{GITEE_API}/user/repos");
    let req = GiteeCreateRepoRequest {
        access_token: &token,
        name: &name,
        private,
        auto_init: true,
        description: "Notes vault — synced by SoloMD",
    };
    let res = reqwest::Client::new()
        .post(&url)
        .header("User-Agent", USER_AGENT)
        .json(&req)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Gitee API {}: {}", status, body));
    }
    let raw = res.json::<GiteeRepoRaw>().await.map_err(|e| e.to_string())?;
    Ok(raw.into())
}

/// In a repo, stage every change in the working tree and commit. No-op
/// if there's nothing to commit. Used by E2EE push/pull to keep the
/// shadow's git history advancing as the user edits the workspace.
fn commit_shadow_if_dirty(repo_dir: &Path, message: &str) -> Result<(), String> {
    let repo = Repository::open(repo_dir).map_err(|e| e.to_string())?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    index
        .add_all(["."].iter(), git2::IndexAddOption::DEFAULT, None)
        .map_err(|e| e.to_string())?;
    index.write().map_err(|e| e.to_string())?;
    let tree_oid = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_oid).map_err(|e| e.to_string())?;

    let parent_commit = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    if let Some(ref p) = parent_commit {
        if p.tree_id() == tree_oid {
            return Ok(()); // nothing to do
        }
    }
    let sig = signature(&repo)?;
    let parents: Vec<&git2::Commit> = parent_commit.iter().collect();
    repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parents)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Sync core for push — exposed so integration tests can drive it
/// against a `file://` remote without touching the OS keychain.
///
/// When E2EE is enabled, this runs `crypto_encrypt_for_push` first so
/// the shadow dir holds fresh ciphertext, then commits and pushes from
/// the shadow's git repo. Plaintext never reaches the remote.
pub fn github_push_inner(
    folder: String,
    token: String,
    commit_message: Option<String>,
) -> Result<(), String> {
    let path = PathBuf::from(&folder);
    super::webdav_sync::append_sync_log("github", "push", &format!("开始 Git 推送: {folder}"));
    let cfg = load_config(&path)?.unwrap_or_default();
    let repo_dir = git_dir(&path)?;
    if cfg.encrypted {
        super::crypto::crypto_encrypt_for_push_inner(folder.clone())?;
        let msg = commit_message
            .clone()
            .unwrap_or_else(|| "encrypted: workspace state at push".to_string());
        commit_shadow_if_dirty(&repo_dir, &msg)?;
    } else {
        let _ = ensure_gitignore_excludes_solomd(&path);
        // #641 — Always auto-commit pending staged/working-tree edits before
        // pushing (commit_staged is a clean no-op when the tree matches HEAD).
        super::git_history::git_auto_commit_inner(folder.clone(), None, commit_message)?;
    }
    let repo = Repository::open(&repo_dir).map_err(|e| e.to_string())?;

    normalize_master_to_main(&repo);

    let mut origin = repo.find_remote("origin").map_err(|e| e.to_string())?;

    // Push the current HEAD branch's local ref to the same ref name on
    // the remote.
    let head = repo.head().map_err(|e| e.to_string())?;
    let branch_name = head
        .shorthand()
        .ok_or_else(|| "HEAD is detached; cannot push".to_string())?;
    let refspec = format!("refs/heads/{0}:refs/heads/{0}", branch_name);

    let mut opts = PushOptions::new();
    opts.remote_callbacks(make_callbacks(token));
    opts.proxy_options(make_proxy_options());
    origin.push(&[refspec.as_str()], Some(&mut opts)).map_err(|e| {
        let msg = e.message();
        if msg.contains("protected branch")
            || msg.contains("refusing to allow")
            || msg.contains("pre-receive hook")
        {
            format!(
                "Protected branch on remote. Create a Pull Request instead. Details: {}",
                msg
            )
        } else if msg.contains("non-fast-forward") {
            "Remote has newer commits. Pull first, then push again.".into()
        } else {
            format!("push failed: {}", msg)
        }
    })?;

    // Stamp the config with the last successful push.
    if let Ok(Some(mut cfg)) = load_config(&path) {
        cfg.last_push_at = Some(now_secs());
        let _ = save_config(&path, &cfg);
    }
    Ok(())
}

#[tauri::command]
pub async fn github_push(
    folder: String,
    commit_message: Option<String>,
) -> Result<(), String> {
    let path = PathBuf::from(&folder);
    let cfg = load_config(&path)?.unwrap_or_default();
    let token = match cfg.provider.as_str() {
        "gitea" => gitea_read_token()?.ok_or("no Gitea token set")?,
        "gitee" => gitee_read_token()?.ok_or("no Gitee token set")?,
        _ => read_token()?.ok_or("no GitHub token set")?,
    };
    tauri::async_runtime::spawn_blocking(move || github_push_inner(folder, token, commit_message))
        .await
        .map_err(|e| e.to_string())?
}

/// One-time master → main rewrite, shared by push AND pull (#147).
///
/// The init path (link_workspace) does this for fresh inits, but a vault
/// initialized on a different machine (or pre-v3.0 SoloMD) can still be on
/// `master`. Push has always normalized before pushing — which meant the
/// remote ends up with `main` — but pull used the raw local HEAD name, so a
/// second device stuck on `master` fetched the nonexistent `origin/master`
/// forever and never received the first device's pushes (issue #147).
///
/// Only safe to rename when:
///   - HEAD points at refs/heads/master (we are on master, not detached)
///   - There is no existing local `main` branch (otherwise the rename would
///     collide; user has explicitly created both)
///
/// After rename, HEAD follows the renamed branch automatically.
fn normalize_master_to_main(repo: &Repository) {
    if let Ok(head_ref) = repo.find_reference("HEAD") {
        if head_ref.symbolic_target() == Some("refs/heads/master")
            && repo.find_branch("main", git2::BranchType::Local).is_err()
        {
            if let Ok(mut master) = repo.find_branch("master", git2::BranchType::Local) {
                let _ = master.rename("main", false);
            } else {
                // #872 — Unborn `refs/heads/master` (no commits yet): repoint
                // symbolic HEAD directly to `refs/heads/main`.
                let _ = repo.reference_symbolic(
                    "HEAD",
                    "refs/heads/main",
                    true,
                    "normalize unborn master to main",
                );
            }
        }
    }
}

#[derive(Serialize)]
pub struct PullResult {
    /// "fast_forward" | "up_to_date" | "conflicts"
    pub kind: String,
    pub conflicts: Vec<String>,
}

/// Sync core for pull — exposed for integration tests.
///
/// When E2EE is enabled, this fetches/merges into the shadow dir as
/// usual and then runs `crypto_decrypt_after_pull` so the user's
/// plaintext working tree picks up remote edits.
pub fn github_pull_inner(folder: String, token: String) -> Result<PullResult, String> {
    let workspace = PathBuf::from(&folder);
    // Same fail-closed logic as github_push_inner: corrupted sync.json
    // must not be downgraded to "no encryption".
    let cfg = load_config(&workspace)?.unwrap_or_default();
    let path = git_dir(&workspace)?;
    // PR #24 file-watcher integration: a successful pull legitimately
    // rewrites many files. Open a 30s rewrite window so the watcher
    // doesn't pop the "external change" dialog for every file.
    super::watcher::mark_workspace_rewrite_window(&workspace);
    if cfg.encrypted {
        // First-pull bootstrap: when the user has linked an encrypted
        // remote but not yet entered the passphrase on this device,
        // skip the encrypt-then-commit step. The fetch+merge can still
        // happen — that's how the device learns the salt + ciphertext.
        // Decrypt is also skipped (see finalize_decrypt); the user
        // sets the passphrase, then we decrypt explicitly.
        if super::crypto::crypto_encrypt_for_push_inner(folder.clone()).is_ok() {
            commit_shadow_if_dirty(&path, "encrypted: workspace state at pull")?;
        }
    }
        let repo = Repository::open(&path).map_err(|e| e.to_string())?;
        // #147 / #872 — normalize both born and unborn `master` -> `main`.
        normalize_master_to_main(&repo);
        let unborn = is_repo_unborn(&repo);
        let metadata_bootstrap = !unborn && !cfg.encrypted && is_metadata_only_bootstrap(&repo, &cfg);
        let mut branch_name = if unborn {
            repo.find_reference("HEAD")
                .ok()
                .and_then(|r| {
                    r.symbolic_target()
                        .and_then(|t| t.strip_prefix("refs/heads/"))
                        .map(|s| s.to_string())
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "main".to_string())
        } else {
            let head = repo.head().map_err(|e| e.to_string())?;
            head.shorthand()
                .ok_or_else(|| "HEAD is detached; cannot pull".to_string())?
                .to_string()
        };

        // 1) Fetch. On an unborn / first-time bootstrap workspace (#872), also
        // auto-discover any custom remote branch if neither `main` nor `master` exists.
        let mut origin = repo.find_remote("origin").map_err(|e| e.to_string())?;
        let mut upstream_branch = branch_name.clone();
        let mut fetch_err: Option<String> = None;
        {
            let mut fetch_opts = FetchOptions::new();
            fetch_opts.remote_callbacks(make_callbacks(token.clone()));
            fetch_opts.proxy_options(make_proxy_options());
            fetch_opts.download_tags(AutotagOption::All);
            if let Err(e) = origin.fetch(&[&branch_name], Some(&mut fetch_opts), None) {
                fetch_err = Some(e.to_string());
            }
        }
        let ref_exists = |name: &str| {
            repo.find_reference(&format!("refs/remotes/origin/{name}"))
                .is_ok()
        };
        if !ref_exists(&upstream_branch) && branch_name != "main" {
            let mut retry_opts = FetchOptions::new();
            retry_opts.remote_callbacks(make_callbacks(token.clone()));
            retry_opts.proxy_options(make_proxy_options());
            retry_opts.download_tags(AutotagOption::All);
            let _ = origin.fetch(&["main"], Some(&mut retry_opts), None);
            if ref_exists("main") {
                upstream_branch = "main".to_string();
            }
        }
        if !ref_exists(&upstream_branch) {
            let mut retry_opts = FetchOptions::new();
            retry_opts.remote_callbacks(make_callbacks(token.clone()));
            retry_opts.proxy_options(make_proxy_options());
            retry_opts.download_tags(AutotagOption::All);
            let _ = origin.fetch(&["master"], Some(&mut retry_opts), None);
            if ref_exists("master") {
                upstream_branch = "master".to_string();
            }
        }
        if !ref_exists(&upstream_branch) && (unborn || metadata_bootstrap) {
            let mut wildcard_opts = FetchOptions::new();
            wildcard_opts.remote_callbacks(make_callbacks(token.clone()));
            wildcard_opts.proxy_options(make_proxy_options());
            wildcard_opts.download_tags(AutotagOption::All);
            if origin
                .fetch(
                    &["+refs/heads/*:refs/remotes/origin/*"],
                    Some(&mut wildcard_opts),
                    None,
                )
                .is_ok()
            {
                if ref_exists("main") {
                    upstream_branch = "main".to_string();
                } else if ref_exists("master") {
                    upstream_branch = "master".to_string();
                } else if let Ok(branches) = repo.branches(Some(git2::BranchType::Remote)) {
                    for b in branches.flatten() {
                        if let Ok(Some(name)) = b.0.name() {
                            if let Some(short) = name.strip_prefix("origin/") {
                                if short != "HEAD" && !short.is_empty() {
                                    upstream_branch = short.to_string();
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        if !ref_exists(&upstream_branch) {
            return Err(match fetch_err {
                Some(e) => format!("fetch failed: {}", e),
                None => format!(
                    "fetch found no '{}' branch on the remote (nor a legacy 'master')",
                    branch_name
                ),
            });
        }

        // 2) Look up the upstream ref we just fetched.
        let upstream_ref = repo
            .find_reference(&format!("refs/remotes/origin/{}", upstream_branch))
            .map_err(|e| e.to_string())?;
        let upstream_commit = repo
            .reference_to_annotated_commit(&upstream_ref)
            .map_err(|e| e.to_string())?;

        // #872 — Unborn local repository (or metadata-only single init commit):
        // adopt the remote branch's name & commit directly, safely reconciling
        // `.gitignore` and preserving this device's own `.solomd-sync/client_id`
        // (and backing up any pre-existing colliding local user files).
        if unborn || metadata_bootstrap {
            branch_name = upstream_branch.clone();
            let client_id_path = path.join(".solomd-sync").join("client_id");
            let saved_client_id = fs::read(&client_id_path).ok();
            if !cfg.encrypted {
                backup_colliding_local_files_before_bootstrap(&repo, &path, upstream_commit.id());
            }
            let upstream_oid = upstream_commit.id();
            repo.reference(
                &format!("refs/heads/{}", branch_name),
                upstream_oid,
                true,
                "bootstrap local branch from remote via SoloMD GitHub sync",
            )
            .map_err(|e| e.to_string())?;
            repo.set_head(&format!("refs/heads/{}", branch_name))
                .map_err(|e| e.to_string())?;
            repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
                .map_err(|e| e.to_string())?;
            if let Some(cid_bytes) = saved_client_id {
                if let Some(parent) = client_id_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(&client_id_path, cid_bytes);
            }
            if !cfg.encrypted {
                let _ = ensure_gitignore_excludes_solomd(&workspace);
            }
            stamp_pull(&workspace);
            finalize_decrypt(&cfg, &workspace)?;
            return Ok(PullResult {
                kind: "fast_forward".into(),
                conflicts: vec![],
            });
        }

        // 3) Decide what to do.
        let analysis = repo
            .merge_analysis(&[&upstream_commit])
            .map_err(|e| e.to_string())?;

        if analysis.0.is_up_to_date() {
            stamp_pull(&workspace);
            // No remote changes to decrypt back, but if E2EE is on and the
            // workspace had local edits we just committed in the shadow,
            // they're already in the shadow — no action needed.
            return Ok(PullResult {
                kind: "up_to_date".into(),
                conflicts: vec![],
            });
        }

        if analysis.0.is_fast_forward() {
            // FF: move HEAD to the upstream commit and check out the tree.
            let upstream_oid = upstream_commit.id();
            repo.reference(
                &format!("refs/heads/{}", branch_name),
                upstream_oid,
                true,
                "fast-forward via SoloMD GitHub sync",
            )
            .map_err(|e| e.to_string())?;
            repo.set_head(&format!("refs/heads/{}", branch_name))
                .map_err(|e| e.to_string())?;
            repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
                .map_err(|e| e.to_string())?;
            stamp_pull(&workspace);
            finalize_decrypt(&cfg, &workspace)?;
            return Ok(PullResult {
                kind: "fast_forward".into(),
                conflicts: vec![],
            });
        }

        // Diverged: try a normal merge. If it produces conflicts we
        // surface the list and stop — the writer-class user wants a UI,
        // not a bare merge marker file.
        let head = repo.head().map_err(|e| e.to_string())?;
        let local_commit = repo
            .reference_to_annotated_commit(&head)
            .map_err(|e| e.to_string())?;
        repo.merge(&[&upstream_commit], None, None)
            .map_err(|e| format!("merge failed: {}", e))?;

        let mut index = repo.index().map_err(|e| e.to_string())?;
        if index.has_conflicts() {
            let conflicts: Vec<String> = index
                .conflicts()
                .into_iter()
                .flatten()
                .filter_map(|c| c.ok())
                .filter_map(|c| {
                    c.our
                        .as_ref()
                        .or(c.their.as_ref())
                        .or(c.ancestor.as_ref())
                        .map(|e| String::from_utf8_lossy(&e.path).to_string())
                })
                .collect();
            return Ok(PullResult {
                kind: "conflicts".into(),
                conflicts,
            });
        }

        // No conflicts — write the merge commit ourselves.
        let tree_oid = index.write_tree().map_err(|e| e.to_string())?;
        let tree = repo.find_tree(tree_oid).map_err(|e| e.to_string())?;
        let local = repo
            .find_commit(local_commit.id())
            .map_err(|e| e.to_string())?;
        let upstream_real = repo
            .find_commit(upstream_commit.id())
            .map_err(|e| e.to_string())?;
        let sig = signature(&repo)?;
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            &format!("Merge branch 'origin/{}' into {}", upstream_branch, branch_name),
            &tree,
            &[&local, &upstream_real],
        )
        .map_err(|e| e.to_string())?;
    repo.cleanup_state().map_err(|e| e.to_string())?;
    stamp_pull(&workspace);
    finalize_decrypt(&cfg, &workspace)?;
    Ok(PullResult {
        kind: "merged".into(),
        conflicts: vec![],
    })
}

/// On every clean (non-conflicting) pull, mirror the freshly-fetched
/// shadow back to plaintext if E2EE is on. No-op for non-encrypted
/// vaults. Conflict path skips this — the user resolves on the shadow
/// side first.
fn finalize_decrypt(cfg: &SyncConfig, workspace: &Path) -> Result<(), String> {
    if !cfg.encrypted {
        return Ok(());
    }
    // Bootstrap-tolerant: if the key isn't in the keyring yet (a
    // brand-new device that just pulled), don't fail the pull —
    // surface a soft-OK and let the frontend prompt for passphrase
    // post-pull, then call crypto_decrypt_after_pull explicitly.
    match super::crypto::crypto_decrypt_after_pull_inner(workspace.to_string_lossy().into_owned()) {
        Ok(()) => Ok(()),
        Err(e) if e.contains("key missing") || e.contains("not enabled") => Ok(()),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn github_pull(folder: String) -> Result<PullResult, String> {
    let path = PathBuf::from(&folder);
    super::webdav_sync::append_sync_log("github", "pull", &format!("开始 Git 拉取: {folder}"));
    let cfg = load_config(&path)?.unwrap_or_default();
    let token = match cfg.provider.as_str() {
        "gitea" => gitea_read_token()?.ok_or("no Gitea token set")?,
        "gitee" => gitee_read_token()?.ok_or("no Gitee token set")?,
        _ => read_token()?.ok_or("no GitHub token set")?,
    };
    tauri::async_runtime::spawn_blocking(move || github_pull_inner(folder, token))
        .await
        .map_err(|e| e.to_string())?
}

fn stamp_pull(workspace: &Path) {
    if let Ok(Some(mut cfg)) = load_config(workspace) {
        cfg.last_pull_at = Some(now_secs());
        let _ = save_config(workspace, &cfg);
    }
}

fn signature(repo: &Repository) -> Result<Signature<'static>, String> {
    if let Ok(sig) = repo.signature() {
        return Ok(sig.to_owned());
    }
    Signature::now("SoloMD", "solomd@local").map_err(|e| e.to_string())
}

fn read_config_opt(workspace: &Path) -> Option<SyncConfig> {
    load_config(workspace).ok().flatten()
}

#[tauri::command]
pub async fn github_resolve_conflict(
    folder: String,
    file: String,
    choice: String, // "local" | "remote" | "both"
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let path = PathBuf::from(&folder);
        let cfg = read_config_opt(&path);
        let is_enc = cfg.as_ref().map(|c| c.encrypted).unwrap_or(false);
        let repo_dir = if is_enc { git_dir(&path)? } else { path.clone() };
        let repo = Repository::open(&repo_dir).map_err(|e| e.to_string())?;
        let mut index = repo.index().map_err(|e| e.to_string())?;
        if !index.has_conflicts() {
            return Ok(());
        }
        let plain_file = if is_enc {
            file.strip_suffix(".enc").unwrap_or(&file).to_string()
        } else {
            file.clone()
        };
        let abs = path.join(&plain_file);

        // Find the conflict entry for this path.
        let conflicts = index.conflicts().map_err(|e| e.to_string())?;
        let mut found_ours: Option<git2::IndexEntry> = None;
        let mut found_theirs: Option<git2::IndexEntry> = None;
        for c in conflicts {
            let c = c.map_err(|e| e.to_string())?;
            let p = c
                .our
                .as_ref()
                .or(c.their.as_ref())
                .or(c.ancestor.as_ref())
                .map(|e| String::from_utf8_lossy(&e.path).to_string())
                .unwrap_or_default();
            if p == file {
                found_ours = c.our;
                found_theirs = c.their;
                break;
            }
        }

        let decrypt_if_needed = |raw: &[u8]| -> Result<Vec<u8>, String> {
            if is_enc && file.ends_with(".enc") {
                let key = super::crypto::load_key(&path)?;
                super::crypto::decrypt_bytes(&key, &plain_file, raw)
                    .or_else(|_| super::crypto::decrypt_bytes(&key, &file, raw))
            } else {
                Ok(raw.to_vec())
            }
        };

        match choice.as_str() {
            "local" | "ours" => {
                if is_enc {
                    if abs.exists() {
                        let plain = fs::read(&abs).map_err(|e| e.to_string())?;
                        if file.ends_with(".enc") {
                            let key = super::crypto::load_key(&path)?;
                            let enc = super::crypto::encrypt_bytes(&key, &plain_file, &plain)?;
                            let shadow_file = repo_dir.join(&file);
                            if let Some(parent) = shadow_file.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            fs::write(&shadow_file, enc).map_err(|e| e.to_string())?;
                        } else {
                            let shadow_file = repo_dir.join(&file);
                            if let Some(parent) = shadow_file.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            fs::write(&shadow_file, &plain).map_err(|e| e.to_string())?;
                        }
                    } else if let Some(ours) = found_ours {
                        let blob = repo.find_blob(ours.id).map_err(|e| e.to_string())?;
                        let plain = decrypt_if_needed(blob.content())?;
                        if let Some(parent) = abs.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        super::watcher::mark_self_write(&abs.to_string_lossy());
                        fs::write(&abs, &plain).map_err(|e| e.to_string())?;
                        let shadow_file = repo_dir.join(&file);
                        if let Some(parent) = shadow_file.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        fs::write(&shadow_file, blob.content()).map_err(|e| e.to_string())?;
                    }
                } else if let Some(ours) = found_ours {
                    let blob = repo.find_blob(ours.id).map_err(|e| e.to_string())?;
                    if let Some(parent) = abs.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    super::watcher::mark_self_write(&abs.to_string_lossy());
                    fs::write(&abs, blob.content()).map_err(|e| e.to_string())?;
                }
            }
            "remote" | "theirs" => {
                if let Some(theirs) = found_theirs {
                    let blob = repo.find_blob(theirs.id).map_err(|e| e.to_string())?;
                    let plain = decrypt_if_needed(blob.content())?;
                    if let Some(parent) = abs.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    super::watcher::mark_self_write(&abs.to_string_lossy());
                    fs::write(&abs, &plain).map_err(|e| e.to_string())?;
                    if is_enc {
                        let shadow_file = repo_dir.join(&file);
                        if let Some(parent) = shadow_file.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        fs::write(&shadow_file, blob.content()).map_err(|e| e.to_string())?;
                    }
                }
            }
            "both" => {
                // Keep local AS-IS, write remote alongside as `<name>.remote-<date>.md`.
                if let Some(theirs) = found_theirs {
                    let blob = repo.find_blob(theirs.id).map_err(|e| e.to_string())?;
                    let plain = decrypt_if_needed(blob.content())?;
                    let stem = abs.file_stem().and_then(|s| s.to_str()).unwrap_or("note");
                    let ext = abs
                        .extension()
                        .and_then(|s| s.to_str())
                        .map(|s| format!(".{}", s))
                        .unwrap_or_default();
                    let now = chrono_like_date();
                    let neighbor = abs.with_file_name(format!("{}.remote-{}{}", stem, now, ext));
                    super::watcher::mark_self_write(&neighbor.to_string_lossy());
                    fs::write(&neighbor, &plain).map_err(|e| e.to_string())?;
                    if is_enc && abs.exists() {
                        let local_plain = fs::read(&abs).map_err(|e| e.to_string())?;
                        let shadow_file = repo_dir.join(&file);
                        if let Some(parent) = shadow_file.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        if file.ends_with(".enc") {
                            let key = super::crypto::load_key(&path)?;
                            let enc = super::crypto::encrypt_bytes(&key, &plain_file, &local_plain)?;
                            fs::write(&shadow_file, enc).map_err(|e| e.to_string())?;
                        } else {
                            fs::write(&shadow_file, &local_plain).map_err(|e| e.to_string())?;
                        }
                    }
                }
            }
            _ => return Err(format!("unknown choice: {}", choice)),
        }

        // Mark resolved + stage the chosen content.
        index.remove_path(Path::new(&file)).ok();
        index
            .add_path(Path::new(&file))
            .map_err(|e| e.to_string())?;
        index.write().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Tiny date stamp without pulling a chrono dep — `2026-04-27`.
fn chrono_like_date() -> String {
    let secs = now_secs();
    // 1970-01-01 + secs / 86400 days. Crude but good enough for filenames.
    let days = secs / 86_400;
    let (y, m, d) = epoch_days_to_ymd(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// Civil-from-days, Howard Hinnant's algorithm. Public domain.
fn epoch_days_to_ymd(z: i64) -> (i32, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m, d)
}

#[cfg(test)]
mod url_owner_tests {
    use super::owner_from_url;

    #[test]
    fn extracts_the_account_segment() {
        assert_eq!(
            owner_from_url("https://gitee.com/zhitong45/notes.git").as_deref(),
            Some("zhitong45")
        );
        assert_eq!(
            owner_from_url("https://github.com/octocat/hello.git").as_deref(),
            Some("octocat")
        );
        // Self-hosted forge under its own domain behaves the same.
        assert_eq!(
            owner_from_url("https://git.example.com/team/repo.git").as_deref(),
            Some("team")
        );
    }

    #[test]
    fn rejects_urls_without_an_owner() {
        assert_eq!(owner_from_url("https://gitee.com/").as_deref(), None);
        assert_eq!(owner_from_url("https://gitee.com").as_deref(), None);
        assert_eq!(owner_from_url("not a url").as_deref(), None);
    }

    #[test]
    fn gitee_repo_raw_derives_clone_and_clean_html_urls() {
        let json = r#"{
            "name": "vault",
            "full_name": "zhitongblog/vault",
            "html_url": "https://gitee.com/zhitongblog/vault.git",
            "private": true,
            "default_branch": "master",
            "updated_at": "2026-11-18T10:00:00+08:00"
        }"#;
        let raw: super::GiteeRepoRaw = serde_json::from_str(json).unwrap();
        let repo: super::GitHubRepo = raw.into();
        assert_eq!(repo.name, "vault");
        assert_eq!(repo.full_name, "zhitongblog/vault");
        assert_eq!(repo.clone_url, "https://gitee.com/zhitongblog/vault.git");
        assert_eq!(repo.html_url, "https://gitee.com/zhitongblog/vault");
        assert!(repo.private);
        assert_eq!(repo.default_branch, "master");
    }
}
