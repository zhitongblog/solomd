//! #458 — WebDAV workspace sync (坚果云 Nutstore, Nextcloud, ownCloud, AList /
//! OpenList, Synology WebDAV, etc.).
//!
//! Uses pure HTTP/WebDAV (`PROPFIND`, `MKCOL`, `GET`, `PUT`) over `reqwest`
//! with Basic Auth so it works across macOS, Windows, Linux, iOS, and Android
//! without needing `libgit2`.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static SYNC_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static SYNC_DATA_DIR_OVERRIDE: OnceLock<PathBuf> = OnceLock::new();
static SYNC_LOG_LOCK: OnceLock<Mutex<Option<String>>> = OnceLock::new();

const SYNC_LOG_RETENTION_DAYS: i64 = 30;

/// #636 / #824 — Initialize the global sync AppHandle (and optional portable-mode app_data_dir)
/// once at app startup so sync and local operation logs are never dropped, and record startup.
pub fn init_sync_app_handle(app: &tauri::AppHandle, data_dir_override: Option<PathBuf>) {
    if let Some(dir) = data_dir_override {
        let _ = SYNC_DATA_DIR_OVERRIDE.set(dir);
    }
    let first_init = SYNC_APP_HANDLE.set(app.clone()).is_ok();
    if first_init {
        append_local_log(&format!("SoloMD开始启动 (v{})", env!("CARGO_PKG_VERSION")));
    }
}

fn resolve_sync_log_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = if let Some(dir) = SYNC_DATA_DIR_OVERRIDE.get() {
        dir.clone()
    } else {
        app.path()
            .app_data_dir()
            .map_err(|e| format!("failed to resolve app data dir: {e}"))?
    };
    let dir = base.join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create logs dir: {e}"))?;
    Ok(dir)
}

static SYNC_DEVICE_SHORT_ID: OnceLock<String> = OnceLock::new();

fn sync_device_short_id() -> &'static str {
    SYNC_DEVICE_SHORT_ID
        .get_or_init(|| {
            let full = super::cloud_folder::device_id_get_or_create()
                .unwrap_or_else(|_| "unknown".to_string());
            let clean: String = full
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
                .take(8)
                .collect();
            if clean.is_empty() {
                "unknown".to_string()
            } else {
                clean
            }
        })
        .as_str()
}

fn prune_old_sync_logs(log_dir: &Path, today: chrono::NaiveDate) {
    let Ok(entries) = std::fs::read_dir(log_dir) else {
        return;
    };
    let cutoff = today - chrono::Duration::days(SYNC_LOG_RETENTION_DAYS);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let date_str_opt = name
            .strip_prefix("sync-")
            .and_then(|s| s.strip_suffix(".log"))
            .or_else(|| {
                // #707 — legacy `solomd(<uuid>)_sync_YYYY-MM-DD.log`
                name.find("_sync_")
                    .and_then(|idx| name[idx + 6..].strip_suffix(".log"))
            })
            .or_else(|| {
                // #824 — unified `solomd(<uuid>)_YYYY-MM-DD.log`
                if name.starts_with("solomd(") {
                    name.find(")_")
                        .and_then(|idx| name[idx + 2..].strip_suffix(".log"))
                } else {
                    None
                }
            });
        if let Some(date_str) = date_str_opt {
            if let Ok(d) = chrono::NaiveDate::parse_from_str(date_str, "%Y-%m-%d") {
                if d < cutoff {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
}

/// #824 — Build the daily unified log filename `solomd(<short_uuid>)_YYYY-MM-DD.log`.
fn format_daily_log_filename(dev_id: &str, date_key: &str) -> String {
    format!("solomd({dev_id})_{date_key}.log")
}

/// #824 — Format one log line. When `direction` is empty, emit `[channel]` (e.g.
/// `[local]`, `[cloud_api]`); otherwise emit `[channel/direction]`.
fn format_app_log_line(ts: &str, dev_id: &str, channel: &str, direction: &str, message: &str) -> String {
    let clean = message.replace('\r', " ").replace('\n', " ");
    if direction.is_empty() {
        format!("[{ts}] [{dev_id}] [{channel}] {clean}")
    } else {
        format!("[{ts}] [{dev_id}] [{channel}/{direction}] {clean}")
    }
}

/// #636 / #707 / #824 — Append one timestamped line (tagged with the local device ID) to
/// `<app_data_dir>/logs/solomd(<short_uuid>)_YYYY-MM-DD.log`
/// and prune daily log files older than 30 days once per day.
pub fn append_sync_log(channel: &str, direction: &str, message: &str) {
    let Some(app) = SYNC_APP_HANDLE.get() else {
        return;
    };
    let Ok(log_dir) = resolve_sync_log_dir(app) else {
        return;
    };
    let now = chrono::Local::now();
    let date_key = now.format("%Y-%m-%d").to_string();
    let ts = now.format("%Y-%m-%d %H:%M:%S").to_string();
    let dev_id = sync_device_short_id();
    let lock = SYNC_LOG_LOCK.get_or_init(|| Mutex::new(None));
    let Ok(mut last_pruned) = lock.lock() else {
        return;
    };
    if last_pruned.as_deref() != Some(date_key.as_str()) {
        prune_old_sync_logs(&log_dir, now.date_naive());
        *last_pruned = Some(date_key.clone());
    }
    let log_file = log_dir.join(format_daily_log_filename(dev_id, &date_key));
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_file)
    {
        let line = format_app_log_line(&ts, dev_id, channel, direction, message);
        let _ = writeln!(f, "{line}");
    }
}

/// #824 — Convenience wrapper for local app lifecycle & file-operation logs (`[local]`).
pub fn append_local_log(message: &str) {
    append_sync_log("local", "", message);
}

/// #824 — Frontend bridge for writing local app lifecycle, network, update, and
/// pre-rename diagnostic events into the unified daily log file.
#[tauri::command]
pub fn append_app_log(
    app: tauri::AppHandle,
    category: Option<String>,
    message: String,
) {
    set_sync_app_handle(&app);
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return;
    }
    let cat = category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    append_sync_log(cat, "", trimmed);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncProgressPayload {
    pub channel: String,
    pub direction: String,
    pub current: usize,
    pub total: usize,
    pub percent: u8,
    pub message: String,
}

fn set_sync_app_handle(app: &tauri::AppHandle) {
    let _ = SYNC_APP_HANDLE.set(app.clone());
}

fn emit_sync_progress(
    channel: &str,
    direction: &str,
    current: usize,
    total: usize,
    message: impl Into<String>,
) {
    let msg = message.into();
    append_sync_log(channel, direction, &msg);
    if let Some(app) = SYNC_APP_HANDLE.get() {
        use tauri::Emitter;
        let percent = if total == 0 {
            0
        } else {
            ((current.saturating_mul(100)) / total).min(100) as u8
        };
        let _ = app.emit(
            "solomd://sync-progress",
            SyncProgressPayload {
                channel: channel.to_string(),
                direction: direction.to_string(),
                current,
                total,
                percent,
                message: msg,
            },
        );
    }
}

/// #834 — Record why this sync push/pull was triggered at the start of the daily log.
fn log_sync_trigger_reason(channel: &str, direction: &str, trigger_reason: Option<&str>) {
    let reason = trigger_reason
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if direction == "pull" {
            "客户端触发同步下载"
        } else {
            "客户端触发同步上传"
        });
    append_sync_log(channel, direction, &format!("触发原因：{reason}"));
}

/// #834 + #835 — Ensure every failed sync writes an explicit failure line to the daily
/// log AND emits a terminal 100% progress event so UI progress indicators (`StatsPill`,
/// `WebdavSyncSettings`) never remain stuck spinning at e.g. `5%` after an error.
fn finalize_sync_command_result(
    channel: &str,
    direction: &str,
    res: Result<WebdavSyncResult, String>,
) -> Result<WebdavSyncResult, String> {
    if let Err(ref err) = res {
        let dir_zh = if direction == "pull" { "下载" } else { "上传" };
        emit_sync_progress(
            channel,
            direction,
            100,
            100,
            format!("❌ 同步{dir_zh}失败：{err}"),
        );
    }
    res
}

/// #835 — Recognize Baidu Netdisk Open API authentication / token expiry errors
/// (`errno=-6 Invalid Bduss`, `errno=110/111 Access token invalid/expired`, or HTTP 401)
/// so sync fails fast with an actionable re-login message instead of falsely reporting
/// "manifest not found", queuing all local files for re-upload, or falling back to slow BFS.
pub(crate) fn baidu_auth_error_message(errno: i64, errmsg: &str) -> Option<String> {
    if matches!(errno, -6 | 110 | 111) {
        let detail = if errmsg.trim().is_empty() {
            format!("errno={errno}")
        } else {
            format!("errno={errno} {}", errmsg.trim())
        };
        return Some(format!(
            "百度网盘授权已过期或失效（{detail}），请在「设置 → 同步 → 网盘直连」中重新授权登录百度网盘"
        ));
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebdavSyncResult {
    pub uploaded: usize,
    pub downloaded: usize,
    pub message: String,
    /// #777 — Number of other files on the cloud that are newer than (or absent
    /// from / removed relative to) this local workspace, allowing the frontend
    /// to trigger an automatic follow-up pull after a successful push.
    #[serde(default)]
    pub remote_updates_available: usize,
}

const VAULT_MANIFEST_NAME: &str = "solomd-vault.json";
const VAULT_PROBE_AAD: &str = "encryption.probe";
const VAULT_PROBE_PLAIN: &[u8] = b"SoloMD probe v1";

const SYNC_META_DIR: &str = ".solomd-sync";
const SYNC_MANIFEST_REL: &str = ".solomd-sync/manifest.json";
const SYNC_VERSIONS_REL: &str = ".solomd-sync/versions";
const DEFAULT_MAX_VERSIONS: usize = 20;

/// Built-in public OAuth Client IDs so users can authorize via browser
/// without registering a developer account first, while still allowing custom Client ID overrides.
const DEFAULT_BAIDU_OAUTH_CLIENT_ID: &str = "iYCeC9g08h5vuP9UqvPHKKSVrKFXGa1v";
const DEFAULT_ALIPAN_OAUTH_CLIENT_ID: &str = "50929a2f00194127a7f3ce9d7b604e7f";
const DEFAULT_ONEDRIVE_OAUTH_CLIENT_ID: &str = "d50ca740-c83f-4d1b-b616-12c519384f0c";
const DEFAULT_DROPBOX_OAUTH_CLIENT_ID: &str = "n6f039234p498c0";
const DEFAULT_GDRIVE_OAUTH_CLIENT_ID: &str = "202264815644.apps.googleusercontent.com";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SyncFileManifestEntry {
    pub local_rel: String,
    pub remote_rel: String,
    pub sha256: String,
    pub size: u64,
    pub updated_at: i64,
    #[serde(default)]
    pub encrypted: bool,
    /// #752 — Per-workspace replica ID that uploaded this version, so rapid
    /// consecutive saves on the same machine never falsely trigger multi-device
    /// overwrite protection against this replica's own recent upload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// #757 (v5.5) — Per-file monotonic logical revision number. Merging shards
    /// compares `rev` before wall-clock `updated_at` so a slow-clock PC's newer
    /// edit always beats an older shard from a fast-clock PC.
    #[serde(default)]
    pub rev: u64,
    /// #757 (v5.5) — Causal parent SHA-256 that this upload descended from,
    /// allowing shard merge to distinguish fast-forward edits from true concurrent forks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_sha256: Option<String>,
    /// #924 — Original `local_rel` used as AEAD AAD when an encrypted `.enc`
    /// file was moved/renamed server-side without re-encrypting & re-uploading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crypto_aad_rel: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ManifestTombstone {
    pub deleted_at: i64,
    pub deleted_sha256: String,
    /// #757 (v5.5) — Logical revision at deletion time (`base_rev + 1`).
    #[serde(default)]
    pub deleted_rev: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SyncFolderManifest {
    pub version: u8,
    pub workspace_name: String,
    pub updated_at: i64,
    pub encrypted: bool,
    #[serde(default)]
    pub vault_crypto: Option<CloudVaultManifest>,
    #[serde(default)]
    pub files: BTreeMap<String, SyncFileManifestEntry>,
    /// #760 — Full recursive workspace directory tree (1st-level + nested subdirectories,
    /// excluding `.solomd` / `.solomd-sync` / hidden dot-dirs) so empty folders and
    /// directory deletions stay identical across devices.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dirs: Vec<String>,
    /// #786 / #787 — Recent `old_local_rel -> new_local_rel` rename mappings recorded
    /// during push so other devices can reliably distinguish renames from deletions
    /// and pair concurrent edits without creating dual-live duplicates.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub renames: BTreeMap<String, String>,
    /// #757 — Explicit per-file deletion tombstones so merging per-device shard
    /// manifests (`manifest_<client_id>.json`) never resurrects deleted files while
    /// preserving concurrent edits to different notes across devices.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tombstones: BTreeMap<String, ManifestTombstone>,
    /// #757 (v5.5) — Explicit directory deletion tombstones (`dir_rel -> deleted_at`)
    /// so deleting an empty folder on Device A isn't resurrected by Device B's older shard.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dir_tombstones: BTreeMap<String, i64>,
    /// #757 — Workspace replica ID that authored this manifest shard.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_client_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ShardedManifestMergeReport {
    pub manifest: SyncFolderManifest,
    pub shard_count: usize,
    /// #757 (v5.5) — Paths where two different devices produced divergent content at the
    /// same logical revision without causal ancestry (true concurrent same-file fork).
    pub concurrent_forks: BTreeMap<String, Vec<SyncFileManifestEntry>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceShardInfo {
    pub client_id: String,
    pub shard_filename: String,
    pub local_base_files: usize,
    pub has_local_base: bool,
    pub protocol_version: u8,
}

const SHARD_MANIFEST_MAX_KEEP: usize = 5;
const SHARD_MANIFEST_STALE_SECS: i64 = 30 * 86_400;

/// #757 (v5.5) + #839 + #845 — Compute next monotonic per-file logical revision and
/// causal parent SHA-256. Must also exceed any existing deletion tombstone's `deleted_rev`
/// (from both the merged remote manifest and `local_base`) so recreating or renaming a
/// file/folder back to a previously tombstoned path produces a strictly higher revision
/// that supersedes stale tombstones across all device shards.
fn next_entry_revision(
    prev_remote: Option<&SyncFileManifestEntry>,
    base_entry: Option<&SyncFileManifestEntry>,
    prev_tomb: Option<&ManifestTombstone>,
    base_tomb: Option<&ManifestTombstone>,
) -> (u64, Option<String>) {
    let max_rev = prev_remote
        .map(|e| e.rev)
        .unwrap_or(0)
        .max(base_entry.map(|e| e.rev).unwrap_or(0))
        .max(prev_tomb.map(|t| t.deleted_rev).unwrap_or(0))
        .max(base_tomb.map(|t| t.deleted_rev).unwrap_or(0));
    let parent_sha = prev_remote
        .map(|e| e.sha256.clone())
        .or_else(|| base_entry.map(|e| e.sha256.clone()))
        .filter(|s| !s.is_empty());
    (max_rev + 1, parent_sha)
}

/// #757 — Deterministic per-device shard filename (`manifest_<client_id>.json`).
pub fn shard_manifest_filename(client_id: &str) -> String {
    let clean: String = client_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(40)
        .collect();
    let suffix = if clean.is_empty() { "default" } else { clean.as_str() };
    format!("manifest_{suffix}.json")
}

/// #757 — Relative path inside workspace/remote root for this device's shard manifest.
pub fn shard_manifest_rel(client_id: &str) -> String {
    format!("{SYNC_META_DIR}/{}", shard_manifest_filename(client_id))
}

/// #757 — Identify per-device shard filenames (`manifest_<id>.json`), excluding legacy `manifest.json`.
pub fn is_shard_manifest_name(name: &str) -> bool {
    name.starts_with("manifest_") && name.ends_with(".json") && name.len() > "manifest_.json".len()
}

fn tombstone_suppresses_entry(tomb: &ManifestTombstone, entry: &SyncFileManifestEntry) -> bool {
    // If another device edited the file to DIFFERENT content (`entry.sha256 != deleted_sha256`)
    // never silently discard their new edits — preserve the modified version.
    if !tomb.deleted_sha256.is_empty() && tomb.deleted_sha256 != entry.sha256 {
        return false;
    }
    // #845 — Backwards-healing guard for pre-fix v5.5.4 manifests where the SAME device
    // renamed/recreated a path back after its own deletion and reset `entry.rev = 1`
    // while its own monotonic clock proves `entry.updated_at > tomb.deleted_at`.
    if tomb.client_id.is_some()
        && tomb.client_id == entry.client_id
        && entry.updated_at > tomb.deleted_at
    {
        return false;
    }
    if tomb.deleted_rev > 0 || entry.rev > 0 {
        tomb.deleted_rev > entry.rev
            || (tomb.deleted_rev == entry.rev && tomb.deleted_at >= entry.updated_at)
    } else {
        tomb.deleted_at >= entry.updated_at
    }
}

/// #757 (v5.5) — Merge multiple per-device shard manifests (plus legacy `manifest.json`)
/// into a single conflict-free `SyncFolderManifest` using monotonic per-file logical
/// revisions (`rev`), causal parent hashes (`prev_sha256`), and deletion tombstones.
pub fn merge_sharded_manifests_detailed(manifests: &[SyncFolderManifest]) -> ShardedManifestMergeReport {
    let mut merged = SyncFolderManifest {
        version: 2,
        ..Default::default()
    };
    let mut concurrent_forks: BTreeMap<String, Vec<SyncFileManifestEntry>> = BTreeMap::new();
    if manifests.is_empty() {
        return ShardedManifestMergeReport {
            manifest: merged,
            shard_count: 0,
            concurrent_forks,
        };
    }

    // 1. Collect newest metadata, file tombstones, and directory tombstones across all shards
    let mut latest_meta_ts: i64 = -1;
    let mut dir_latest_seen: BTreeMap<String, i64> = BTreeMap::new();
    for m in manifests {
        if m.version > merged.version {
            merged.version = m.version;
        }
        if m.updated_at >= latest_meta_ts {
            latest_meta_ts = m.updated_at;
            merged.updated_at = m.updated_at;
            if !m.workspace_name.is_empty() {
                merged.workspace_name = m.workspace_name.clone();
            }
            merged.encrypted = m.encrypted;
            if m.vault_crypto.is_some() {
                merged.vault_crypto = m.vault_crypto.clone();
            }
        } else if merged.vault_crypto.is_none() && m.vault_crypto.is_some() {
            merged.vault_crypto = m.vault_crypto.clone();
        }
        for d in &m.dirs {
            let e = dir_latest_seen.entry(d.clone()).or_insert(i64::MIN);
            if m.updated_at > *e {
                *e = m.updated_at;
            }
        }
        for (old_rel, new_rel) in &m.renames {
            merged.renames.insert(old_rel.clone(), new_rel.clone());
        }
        for (rel, tomb) in &m.tombstones {
            let replace = merged
                .tombstones
                .get(rel)
                .map(|cur| {
                    tomb.deleted_rev > cur.deleted_rev
                        || (tomb.deleted_rev == cur.deleted_rev && tomb.deleted_at > cur.deleted_at)
                })
                .unwrap_or(true);
            if replace {
                merged.tombstones.insert(rel.clone(), tomb.clone());
            }
        }
        for (dir_rel, del_ts) in &m.dir_tombstones {
            let e = merged.dir_tombstones.entry(dir_rel.clone()).or_insert(i64::MIN);
            if *del_ts > *e {
                *e = *del_ts;
            }
        }
    }

    // 2. Merge file entries across all shards using clock-skew-proof logical revision (`rev`)
    for m in manifests {
        for (rel, entry) in &m.files {
            if let Some(tomb) = merged.tombstones.get(rel) {
                if tombstone_suppresses_entry(tomb, entry) {
                    continue;
                }
            }
            match merged.files.get(rel).cloned() {
                None => {
                    merged.files.insert(rel.clone(), entry.clone());
                }
                Some(cur) => {
                    if cur.sha256 == entry.sha256 {
                        if entry.rev > cur.rev || (entry.rev == cur.rev && entry.updated_at > cur.updated_at) {
                            merged.files.insert(rel.clone(), entry.clone());
                        }
                        continue;
                    }
                    // Different content: compare logical revision first (immune to clock skew!)
                    if entry.rev > cur.rev {
                        concurrent_forks.remove(rel);
                        merged.files.insert(rel.clone(), entry.clone());
                    } else if entry.rev < cur.rev {
                        // Existing entry is logically newer; keep `cur`.
                    } else {
                        // Equal logical revision with different SHA-256: check causal ancestry
                        if entry.prev_sha256.as_deref() == Some(cur.sha256.as_str()) {
                            merged.files.insert(rel.clone(), entry.clone());
                        } else if cur.prev_sha256.as_deref() == Some(entry.sha256.as_str()) {
                            // `cur` is causal child of `entry`; keep `cur`.
                        } else {
                            // True concurrent fork between two different devices at the same `rev`!
                            if entry.rev > 0 && cur.client_id != entry.client_id {
                                let fork_list = concurrent_forks.entry(rel.clone()).or_default();
                                if !fork_list.iter().any(|x| x.sha256 == cur.sha256) {
                                    fork_list.push(cur.clone());
                                }
                                if !fork_list.iter().any(|x| x.sha256 == entry.sha256) {
                                    fork_list.push(entry.clone());
                                }
                            }
                            let entry_wins = entry.updated_at > cur.updated_at
                                || (entry.updated_at == cur.updated_at && entry.sha256 > cur.sha256);
                            if entry_wins {
                                merged.files.insert(rel.clone(), entry.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    // Prune file tombstones superseded by a live newer entry; cap at 500 newest tombstones
    merged.tombstones.retain(|rel, tomb| match merged.files.get(rel) {
        Some(live) => tombstone_suppresses_entry(tomb, live),
        None => true,
    });
    if merged.tombstones.len() > 500 {
        let mut by_age: Vec<(String, i64)> = merged
            .tombstones
            .iter()
            .map(|(k, v)| (k.clone(), v.deleted_at))
            .collect();
        by_age.sort_by(|a, b| b.1.cmp(&a.1));
        let keep: HashSet<String> = by_age.into_iter().take(500).map(|(k, _)| k).collect();
        merged.tombstones.retain(|k, _| keep.contains(k));
    }

    // 3. Reconcile directories with `dir_tombstones` while always keeping parents of live files
    let mut live_dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for rel in merged.files.keys() {
        let mut cur = rel.as_str();
        while let Some(slash) = cur.rfind('/') {
            let parent = &cur[..slash];
            if parent.is_empty() {
                break;
            }
            live_dirs.insert(parent.to_string());
            cur = parent;
        }
    }
    for (dir_rel, seen_ts) in dir_latest_seen {
        if live_dirs.contains(&dir_rel) {
            continue;
        }
        let suppressed = merged
            .dir_tombstones
            .get(&dir_rel)
            .map(|del_ts| *del_ts >= seen_ts)
            .unwrap_or(false);
        if !suppressed {
            live_dirs.insert(dir_rel);
        }
    }
    merged.dir_tombstones.retain(|d, _| !live_dirs.contains(d));
    if merged.dir_tombstones.len() > 200 {
        let mut by_age: Vec<(String, i64)> = merged
            .dir_tombstones
            .iter()
            .map(|(k, v)| (k.clone(), *v))
            .collect();
        by_age.sort_by(|a, b| b.1.cmp(&a.1));
        let keep: HashSet<String> = by_age.into_iter().take(200).map(|(k, _)| k).collect();
        merged.dir_tombstones.retain(|k, _| keep.contains(k));
    }

    merged.dirs = live_dirs.into_iter().collect();
    ShardedManifestMergeReport {
        manifest: merged,
        shard_count: manifests.len(),
        concurrent_forks,
    }
}

pub fn merge_sharded_manifests(manifests: &[SyncFolderManifest]) -> SyncFolderManifest {
    merge_sharded_manifests_detailed(manifests).manifest
}

#[tauri::command]
pub fn sync_get_workspace_shard_info(workspace: String) -> Result<WorkspaceShardInfo, String> {
    let ws = validate_workspace_dir(&workspace, "Open a workspace folder first")?;
    let client_id = get_or_create_workspace_client_id(&ws);
    let shard_filename = shard_manifest_filename(&client_id);
    let base = read_latest_local_base_manifest(&ws);
    Ok(WorkspaceShardInfo {
        client_id,
        shard_filename,
        local_base_files: base.as_ref().map(|m| m.files.len()).unwrap_or(0),
        has_local_base: base.is_some(),
        protocol_version: 2,
    })
}

fn pending_local_push_marker_path(workspace: &Path) -> PathBuf {
    workspace.join(SYNC_META_DIR).join("pending-push.json")
}

fn sanitize_sync_backend_segment(backend: &str) -> String {
    backend
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn pending_local_push_marker_path_for_backend(workspace: &Path, backend: &str) -> PathBuf {
    let safe = sanitize_sync_backend_segment(backend);
    workspace
        .join(SYNC_META_DIR)
        .join(format!("pending-push_{safe}.json"))
}

fn has_any_scoped_pending_push(workspace: &Path) -> bool {
    let meta_dir = workspace.join(SYNC_META_DIR);
    let Ok(rd) = std::fs::read_dir(&meta_dir) else {
        return false;
    };
    rd.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().to_string();
        name.starts_with("pending-push_") && name.ends_with(".json") && entry.path().is_file()
    })
}

pub fn mark_pending_local_push(workspace: &Path, reason: Option<&str>) {
    let marker = pending_local_push_marker_path(workspace);
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = serde_json::json!({
        "pending": true,
        "reason": reason.unwrap_or("本地修改待同步上传"),
        "updated_at": now_unix_secs(),
    });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = std::fs::write(&marker, &bytes);
        // #979 — Fan out per-backend pending markers for every known baseline so
        // pushing one backend never clears another backend's delete-protection guard.
        let meta_dir = workspace.join(SYNC_META_DIR);
        if let Ok(rd) = std::fs::read_dir(&meta_dir) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Some(stem) = name
                    .strip_prefix("local_base_")
                    .and_then(|s| s.strip_suffix(".json"))
                {
                    let scoped = pending_local_push_marker_path_for_backend(workspace, stem);
                    let _ = std::fs::write(&scoped, &bytes);
                }
            }
        }
    }
}

pub fn mark_pending_local_push_for_backend(workspace: &Path, backend: &str, reason: Option<&str>) {
    let marker = pending_local_push_marker_path(workspace);
    let scoped = pending_local_push_marker_path_for_backend(workspace, backend);
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = serde_json::json!({
        "pending": true,
        "backend": backend,
        "reason": reason.unwrap_or("本地修改待同步上传"),
        "updated_at": now_unix_secs(),
    });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = std::fs::write(&marker, &bytes);
        let _ = std::fs::write(&scoped, &bytes);
    }
}

pub fn clear_pending_local_push(workspace: &Path) {
    let marker = pending_local_push_marker_path(workspace);
    if marker.exists() {
        let _ = std::fs::remove_file(marker);
    }
    let meta_dir = workspace.join(SYNC_META_DIR);
    if let Ok(rd) = std::fs::read_dir(&meta_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("pending-push_") && name.ends_with(".json") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

pub fn clear_pending_local_push_for_backend(workspace: &Path, backend: &str) {
    let scoped = pending_local_push_marker_path_for_backend(workspace, backend);
    if scoped.exists() {
        let _ = std::fs::remove_file(scoped);
    }
    if !has_any_scoped_pending_push(workspace) {
        let marker = pending_local_push_marker_path(workspace);
        if marker.exists() {
            let _ = std::fs::remove_file(marker);
        }
    }
}

pub fn has_pending_local_push(workspace: &Path) -> bool {
    pending_local_push_marker_path(workspace).is_file() || has_any_scoped_pending_push(workspace)
}

#[tauri::command]
pub fn sync_mark_pending_push(workspace: String, reason: Option<String>) -> Result<(), String> {
    let ws = validate_workspace_dir(&workspace, "Open a workspace folder first")?;
    mark_pending_local_push(&ws, reason.as_deref());
    Ok(())
}

#[tauri::command]
pub fn sync_has_pending_push(workspace: String) -> Result<bool, String> {
    let ws = validate_workspace_dir(&workspace, "Open a workspace folder first")?;
    Ok(has_pending_local_push(&ws))
}

/// #865 — When an uncommitted local push transaction is pending (`pending-push.json`)
/// and `target_local` does NOT exist on local disk, skip re-downloading `local_rel`
/// if `local_base` already tracked `local_rel` with the exact same `sha256` as the
/// remote manifest (meaning the cloud copy was NOT edited since our last sync, and
/// the missing local file was locally deleted or renamed awaiting push).
pub fn should_skip_pull_for_local_delete(
    workspace: &Path,
    target_local: &Path,
    local_rel: &str,
    remote_sha: Option<&str>,
    local_base: Option<&SyncFolderManifest>,
) -> bool {
    if target_local.exists() || is_sync_tree_meta(Path::new(local_rel)) {
        return false;
    }
    if !has_pending_local_push(workspace) {
        return false;
    }
    let Some(r_sha) = remote_sha.filter(|s| !s.is_empty()) else {
        return false;
    };
    local_base
        .and_then(|b| b.files.get(local_rel))
        .is_some_and(|base_entry| !base_entry.sha256.is_empty() && base_entry.sha256 == r_sha)
}

/// #865 — Validate downloaded plaintext SHA-256 against `expected_sha256` from the
/// remote manifest before writing atomically via a temporary sibling file. Refuses to
/// overwrite a local copy with a truncated / corrupted remote file and logs the failure.
pub fn verify_and_write_pulled_file(
    local_rel: &str,
    target_local: &Path,
    raw_plain_bytes: &[u8],
    final_write_bytes: &[u8],
    expected_sha256: Option<&str>,
    channel: &str,
) -> Result<bool, String> {
    if let Some(exp) = expected_sha256.filter(|s| !s.is_empty()) {
        let actual = sha256_hex(raw_plain_bytes);
        if actual != exp {
            append_sync_log(
                channel,
                "pull",
                &format!(
                    "⚠️ 检测到远端残缺或校验不匹配文件，已拒绝覆盖本地副本: {local_rel} (期望 sha256={exp}, 实际 sha256={actual})"
                ),
            );
            return Ok(false);
        }
    }
    if let Some(parent) = target_local.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建本地目录失败 ({local_rel}): {e}"))?;
        let leaf = target_local
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("pull");
        let tmp_name = format!(".solomd-tmp-{}-{leaf}", std::process::id());
        let tmp_path = parent.join(tmp_name);
        if std::fs::write(&tmp_path, final_write_bytes).is_ok() {
            if std::fs::rename(&tmp_path, target_local).is_ok() {
                return Ok(true);
            }
            let _ = std::fs::remove_file(&tmp_path);
        }
    }
    std::fs::write(target_local, final_write_bytes)
        .map_err(|e| format!("写入本地文件 {local_rel} 失败: {e}"))?;
    Ok(true)
}

/// #757 — Select stale remote shard manifests to garbage-collect when shard count exceeds
/// `max_shards` (default 5). Only prunes shards older than `max_age_secs` (default 30 days),
/// ALWAYS keeping at least the single newest shard and NEVER deleting `own_shard_name`.
pub fn select_stale_shard_manifests(
    shards: &[(String, i64)],
    own_shard_name: &str,
    now_secs: i64,
    max_shards: usize,
    max_age_secs: i64,
) -> Vec<String> {
    if shards.len() <= max_shards {
        return Vec::new();
    }
    let newest_name = shards
        .iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)))
        .map(|(name, _)| name.as_str());
    let cutoff = now_secs.saturating_sub(max_age_secs);
    let mut to_remove: Vec<String> = shards
        .iter()
        .filter(|(name, mtime)| {
            name != own_shard_name
                && Some(name.as_str()) != newest_name
                && *mtime < cutoff
        })
        .map(|(name, _)| name.clone())
        .collect();
    to_remove.sort();
    to_remove
}

/// #757 — Read and merge `manifest.json` + all `manifest_*.json` shards in a local cloud vault.
fn read_merged_local_vault_manifest(target_root: &Path) -> Option<SyncFolderManifest> {
    let meta_dir = target_root.join(SYNC_META_DIR);
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    if let Ok(raw) = std::fs::read_to_string(target_root.join(SYNC_MANIFEST_REL)) {
        if let Ok(m) = serde_json::from_str::<SyncFolderManifest>(&raw) {
            loaded.push(m);
        }
    }
    if let Ok(rd) = std::fs::read_dir(&meta_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if is_shard_manifest_name(&name) {
                if let Ok(raw) = std::fs::read_to_string(entry.path()) {
                    if let Ok(m) = serde_json::from_str::<SyncFolderManifest>(&raw) {
                        loaded.push(m);
                    }
                }
            }
        }
    }
    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        Some(merge_sharded_manifests(&loaded))
    }
}

/// #757 — Write both this device's isolated shard (`manifest_<client_id>.json`) AND the
/// backward-compatible merged `manifest.json`, then prune stale shards (>5 & >30 days old).
fn write_sharded_local_vault_manifest(
    target_root: &Path,
    manifest: &SyncFolderManifest,
    client_id: &str,
) {
    let meta_dir = target_root.join(SYNC_META_DIR);
    let _ = std::fs::create_dir_all(&meta_dir);
    let mut shard_doc = manifest.clone();
    shard_doc.writer_client_id = Some(client_id.to_string());
    let own_shard_name = shard_manifest_filename(client_id);
    if let Ok(json) = serde_json::to_string_pretty(&shard_doc) {
        let _ = std::fs::write(meta_dir.join(&own_shard_name), &json);
        let _ = std::fs::write(target_root.join(SYNC_MANIFEST_REL), &json);
    }
    // Prune stale shards (>5 total, >30 days old, always keep newest + own)
    if let Ok(rd) = std::fs::read_dir(&meta_dir) {
        let mut shards: Vec<(String, i64)> = Vec::new();
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if is_shard_manifest_name(&name) {
                let mtime = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                shards.push((name, mtime));
            }
        }
        let stale = select_stale_shard_manifests(
            &shards,
            &own_shard_name,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        );
        for name in stale {
            let _ = std::fs::remove_file(meta_dir.join(name));
        }
    }
}

/// #782 — Result of pre-flight cloud manifest check before running Repair Upload.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteUpdateCheck {
    pub updated_paths: Vec<String>,
    pub added_paths: Vec<String>,
}

impl RemoteUpdateCheck {
    pub fn is_empty(&self) -> bool {
        self.updated_paths.is_empty() && self.added_paths.is_empty()
    }
    pub fn total(&self) -> usize {
        self.updated_paths.len() + self.added_paths.len()
    }
}

/// #786 / #787 — Structured rename-conflict detail surfaced on push conflicts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameConflictInfo {
    /// `"file_rename"` | `"dir_rename"` | `"remote_file_updated"` | `"remote_dir_updated"`
    pub kind: String,
    pub old_path: String,
    pub new_path: String,
    pub affected_file: String,
}

/// #786 / #787 — Pre-rename cloud freshness check result for a file or directory.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemotePathFreshnessResult {
    pub has_remote_updates: bool,
    pub remote_removed_or_renamed: bool,
    pub remote_renamed_to: Option<String>,
    pub updated_files: Vec<String>,
    pub added_files: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncVersionEntry {
    pub id: String,
    pub rel_path: String,
    pub sha256: String,
    pub size: u64,
    pub created_at: i64,
    pub label: String,
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotDiffLine {
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotDiffHunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<SnapshotDiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotDiffResult {
    pub from_sha: Option<String>,
    pub to_sha: String,
    pub hunks: Vec<SnapshotDiffHunk>,
    pub unified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedCloudDir {
    pub provider: String,
    pub label: String,
    pub base_dir: String,
    pub suggested_vault_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuickAuthInfo {
    pub auth_url: String,
    pub instructions: String,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    super::crypto::hex_encode(&digest)
}

/// #743 — Calibrated network-time baseline `(monotonic Instant, authoritative server UTC unix secs)`.
/// Populated passively from standard HTTP `Date` headers returned by cloud sync APIs (zero extra
/// network requests, zero rate-limit risk). Once calibrated, timestamps advance purely via the OS
/// monotonic clock (`Instant`), remaining immune to local PC clock skew or mid-session clock jumps.
static NETWORK_CLOCK_BASELINE: OnceLock<Mutex<Option<(std::time::Instant, i64)>>> =
    OnceLock::new();

/// Parse an RFC 7231 / RFC 1123 HTTP `Date` header (e.g. `"Sun, 29 Nov 2026 07:05:54 GMT"`)
/// into Unix epoch seconds (UTC).
pub fn parse_http_date_to_unix_secs(raw: &str) -> Option<i64> {
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let day: i64 = parts[1].parse().ok()?;
    let month: i64 = match parts[2].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[3].parse().ok()?;
    let hms: Vec<&str> = parts[4].split(':').collect();
    if hms.len() != 3 {
        return None;
    }
    let hour: i64 = hms[0].parse().ok()?;
    let min: i64 = hms[1].parse().ok()?;
    let sec: i64 = hms[2].parse().ok()?;
    if !(1..=31).contains(&day)
        || !(1970..=3000).contains(&year)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=60).contains(&sec)
    {
        return None;
    }
    // Civil date to days since 1970-01-01 (Howard Hinnant's algorithm)
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + min * 60 + sec)
}

pub fn calibrate_network_clock_from_http_date(date_header: &str) -> Option<i64> {
    let server_secs = parse_http_date_to_unix_secs(date_header)?;
    let cell = NETWORK_CLOCK_BASELINE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = cell.lock() {
        *guard = Some((std::time::Instant::now(), server_secs));
    }
    Some(server_secs)
}

fn update_network_clock_from_response(resp: &reqwest::Response) {
    if let Some(date_val) = resp.headers().get(reqwest::header::DATE) {
        if let Ok(date_str) = date_val.to_str() {
            let _ = calibrate_network_clock_from_http_date(date_str);
        }
    }
}

fn now_unix_secs() -> i64 {
    if let Some(cell) = NETWORK_CLOCK_BASELINE.get() {
        if let Ok(guard) = cell.lock() {
            if let Some((base_instant, base_unix)) = *guard {
                return base_unix + base_instant.elapsed().as_secs() as i64;
            }
        }
    }
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn device_hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "SoloMD".to_string())
}

/// Sanitize a workspace folder name for safe use as a dedicated cloud subdirectory.
pub fn workspace_folder_name(workspace: &Path) -> String {
    let raw = workspace
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Notes")
        .trim();
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "Notes".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Resolve the remote workspace root directory. When `auto_workspace_subdir` is true,
/// automatically creates/targets a dedicated subdirectory named after the local workspace
/// folder (e.g. `/apps/SoloMD/MyNotes`), unless `base_remote_dir` already ends with it.
pub fn resolve_remote_workspace_dir(
    provider: &str,
    base_remote_dir: &str,
    workspace: &Path,
    auto_workspace_subdir: bool,
) -> String {
    let cleaned = base_remote_dir.trim().replace('\\', "/");
    let trimmed = cleaned.trim_matches('/');
    let mut base = if trimmed.is_empty() {
        if provider == "baidu" {
            "/apps/SoloMD".to_string()
        } else {
            "/SoloMD".to_string()
        }
    } else if provider == "baidu" && !trimmed.starts_with("apps/") {
        format!("/apps/{trimmed}")
    } else {
        format!("/{trimmed}")
    };

    if auto_workspace_subdir {
        let ws_name = workspace_folder_name(workspace);
        let suffix = format!("/{ws_name}");
        if !base.ends_with(&suffix) {
            base.push_str(&suffix);
        }
    }
    base
}

/// Map a workspace-relative path (`rel_path`) to its cloud-drive relative path.
/// - Files already in a user-created subdirectory (e.g. `工作笔记/周报.md`, `_assets/a.png`)
///   always keep their exact subdirectory hierarchy (`工作笔记/周报.md`).
/// - Root-level loose files can optionally be sorted into category folders (`笔记文档/`, `图片素材/`, `文献附件/`)
///   when `categorize_loose_files` is enabled.
pub fn map_categorized_rel_path(rel_path: &str, categorize_loose_files: bool) -> String {
    let normalized = rel_path.replace('\\', "/");
    let clean = normalized.trim_matches('/');
    if !categorize_loose_files || clean.contains('/') {
        return clean.to_string();
    }
    let ext = Path::new(clean)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" | "mdown" | "mkd" | "txt" => format!("笔记文档/{clean}"),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "tif" | "tiff"
        | "avif" | "heic" | "heif" => format!("图片素材/{clean}"),
        "pdf" | "bib" | "csl" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt"
        | "ods" | "odp" | "wps" | "et" | "dps" | "rtf" | "csv" | "tsv" | "epub" | "zip"
        | "rar" | "7z" | "tar" | "gz" | "xmind" | "drawio" | "excalidraw" | "tldraw"
        | "mdz" | "textpack" | "mp3" | "wav" | "m4a" | "ogg" | "flac" | "mp4" | "mov"
        | "webm" | "mkv" | "avi" => format!("文献附件/{clean}"),
        _ => clean.to_string(),
    }
}

/// Reverse a categorized cloud path back to the local workspace-relative path
/// when no manifest mapping is present.
pub fn unmap_categorized_rel_path(remote_rel: &str, categorize_loose_files: bool) -> String {
    let clean = remote_rel.replace('\\', "/");
    let clean = clean.trim_matches('/');
    if !categorize_loose_files {
        return clean.to_string();
    }
    for prefix in ["笔记文档/", "图片素材/", "文献附件/"] {
        if let Some(rest) = clean.strip_prefix(prefix) {
            if !rest.contains('/') && !rest.is_empty() {
                return rest.to_string();
            }
        }
    }
    clean.to_string()
}

/// Extract an OAuth `access_token` from either a raw token string, a full callback URL
/// (e.g. `https://openapi.baidu.com/oauth/2.0/login_success#expires_in=2592000&access_token=24.xxx&...`),
/// or a JSON snippet (`{"access_token": "24.xxx"}`).
pub fn extract_access_token(input: &str) -> String {
    let s = input.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(s) {
            if let Some(tok) = val.get("access_token").and_then(|v| v.as_str()) {
                return tok.trim().to_string();
            }
        }
    }
    if let Some(idx) = s.find("access_token=") {
        let after = &s[idx + "access_token=".len()..];
        let end = after.find(&['&', '#', ' ', '"', '\'', '\n', '\r'][..]).unwrap_or(after.len());
        let extracted = percent_decode(&after[..end]);
        if !extracted.trim().is_empty() {
            return extracted.trim().to_string();
        }
    }
    s.to_string()
}

// ─────────────────────────────────────────────────────────────────────────────
// Local & Cloud Sync Snapshot Version Manager (`.solomd-sync/versions/`)
// Works on all platforms (Desktop + Android + iOS) without requiring libgit2,
// and travels with the workspace across Baidu Netdisk / WebDAV / Cloud Vault.
// ─────────────────────────────────────────────────────────────────────────────

fn version_slot_dir(workspace: &Path, rel_path: &str) -> PathBuf {
    let clean = rel_path.replace('\\', "/");
    let clean = clean.trim_matches('/');
    let path_hash = &sha256_hex(clean.as_bytes())[..16];
    let leaf = Path::new(clean)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let safe_leaf: String = leaf
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    workspace
        .join(SYNC_VERSIONS_REL)
        .join(format!("{safe_leaf}_{path_hash}"))
}

fn local_base_manifest_path_for_backend(workspace: &Path, backend: &str) -> PathBuf {
    let safe: String = backend
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    workspace
        .join(SYNC_META_DIR)
        .join(format!("local_base_{safe}.json"))
}

fn canonical_base_backend_key(backend: &str, provider: Option<&str>) -> String {
    let normalized = backend.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "cloud_vault" | "local_vault" => "local_vault".to_string(),
        "cloud_api" => {
            if let Some(p) = provider.map(str::trim).filter(|s| !s.is_empty()) {
                format!("cloud_api_{}", p.to_ascii_lowercase())
            } else {
                "cloud_api".to_string()
            }
        }
        _ => normalized,
    }
}

fn has_any_scoped_local_base(workspace: &Path) -> bool {
    let meta_dir = workspace.join(SYNC_META_DIR);
    let Ok(rd) = std::fs::read_dir(&meta_dir) else {
        return false;
    };
    rd.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().to_string();
        name.starts_with("local_base_") && name.ends_with(".json") && entry.path().is_file()
    })
}

fn read_local_base_manifest(workspace: &Path) -> Option<SyncFolderManifest> {
    let path = workspace.join(SYNC_MANIFEST_REL);
    if !path.exists() {
        return None;
    }
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

/// #979 — Isolate local sync baseline per backend (`webdav`, `local_vault`,
/// `cloud_api_<provider>`) so pushing to one backend (e.g. a local cloud drive
/// folder) can NEVER poison another backend's baseline and trick a follow-up
/// pull into deleting newly created local files. Falls back read-only to the
/// legacy shared `.solomd-sync/manifest.json` ONLY before any backend has
/// migrated to a scoped `local_base_*.json`, so newly added backends later
/// start with a clean `None` baseline instead of inheriting an old manifest.
fn read_local_base_manifest_for_backend(
    workspace: &Path,
    backend: &str,
) -> Option<SyncFolderManifest> {
    let scoped = local_base_manifest_path_for_backend(workspace, backend);
    if scoped.exists() {
        return std::fs::read_to_string(&scoped)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());
    }
    if has_any_scoped_local_base(workspace) {
        return None;
    }
    read_local_base_manifest(workspace)
}

fn read_latest_local_base_manifest(workspace: &Path) -> Option<SyncFolderManifest> {
    let meta_dir = workspace.join(SYNC_META_DIR);
    let mut best: Option<(std::time::SystemTime, SyncFolderManifest)> = None;
    if let Ok(rd) = std::fs::read_dir(&meta_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("local_base_") && name.ends_with(".json") {
                let mtime = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                if let Ok(raw) = std::fs::read_to_string(entry.path()) {
                    if let Ok(manifest) = serde_json::from_str::<SyncFolderManifest>(&raw) {
                        if best.as_ref().map(|(t, _)| mtime >= *t).unwrap_or(true) {
                            best = Some((mtime, manifest));
                        }
                    }
                }
            }
        }
    }
    best.map(|(_, m)| m)
        .or_else(|| read_local_base_manifest(workspace))
}

fn write_local_base_manifest(workspace: &Path, manifest: &SyncFolderManifest) {
    let path = workspace.join(SYNC_MANIFEST_REL);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(manifest) {
        let _ = std::fs::write(&path, json);
    }
}

fn write_local_base_manifest_for_backend(
    workspace: &Path,
    backend: &str,
    manifest: &SyncFolderManifest,
) {
    let path = local_base_manifest_path_for_backend(workspace, backend);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(manifest) {
        if std::fs::write(&path, json).is_ok() {
            // Archive the legacy shared manifest once the first scoped baseline is written
            // so future newly-added backends never inherit another backend's legacy baseline.
            let legacy = workspace.join(SYNC_MANIFEST_REL);
            if legacy.is_file() {
                let archived = workspace.join(SYNC_META_DIR).join("manifest.legacy.json");
                let _ = std::fs::rename(&legacy, &archived);
            }
        }
    }
}

/// #744 — Propagate remote file deletions/moves during pull.
///
/// Any file tracked in `local_base` (meaning this device previously synced it)
/// that is no longer present in `remote_manifest` was deleted or moved on
/// another device.
///
/// Zero-data-loss safety rule:
/// - If the local file's SHA-256 still matches `prev_entry.sha256` (no unsynced
///   local edits), save a local version snapshot, delete the stale file, and
///   prune empty parent folders inside `workspace`.
/// - If the local file was modified locally (`local_sha != prev_entry.sha256`),
///   keep it on disk so user edits are never lost.
/// #786 / #787 — Given an old local path that disappeared from `remote_manifest`
/// (relative to `local_base`), try to find the new path it was renamed/moved to on
/// the cloud using (1) explicit `remote_manifest.renames`, (2) content SHA-256
/// match against newly added remote entries, or (3) sibling directory-rename mapping.
pub fn find_remote_rename_target(
    old_rel: &str,
    base_entry: &SyncFileManifestEntry,
    remote_manifest: &SyncFolderManifest,
    local_base: &SyncFolderManifest,
) -> Option<String> {
    // 1. Explicit rename recorded in cloud manifest
    if let Some(target) = remote_manifest.renames.get(old_rel) {
        if remote_manifest.files.contains_key(target) {
            return Some(target.clone());
        }
    }
    // 2. Content SHA-256 match against a remote path absent from `local_base`
    if !base_entry.sha256.is_empty() {
        let mut candidates: Vec<&String> = remote_manifest
            .files
            .iter()
            .filter(|(rem_rel, rem_entry)| {
                *rem_rel != old_rel
                    && !local_base.files.contains_key(*rem_rel)
                    && rem_entry.sha256 == base_entry.sha256
            })
            .map(|(rem_rel, _)| rem_rel)
            .collect();
        if candidates.len() == 1 {
            return Some(candidates[0].clone());
        }
        // Prefer same parent directory or same leaf filename if multiple identical files exist
        if !candidates.is_empty() {
            let old_leaf = old_rel.rsplit('/').next().unwrap_or(old_rel);
            let old_parent = old_rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            candidates.sort();
            if let Some(same_parent) = candidates
                .iter()
                .find(|c| c.rsplit_once('/').map(|(p, _)| p).unwrap_or("") == old_parent)
            {
                return Some((*same_parent).clone());
            }
            if let Some(same_leaf) = candidates
                .iter()
                .find(|c| c.rsplit('/').next().unwrap_or(c.as_str()) == old_leaf)
            {
                return Some((*same_leaf).clone());
            }
            return Some(candidates[0].clone());
        }
    }
    // 3. Sibling directory-rename inference (`old_dir/sub` -> `new_dir/sub`)
    if let Some((old_dir, sub_name)) = old_rel.rsplit_once('/') {
        let dir_prefix = format!("{old_dir}/");
        for (other_old, other_base) in &local_base.files {
            if other_old == old_rel || !other_old.starts_with(&dir_prefix) {
                continue;
            }
            if remote_manifest.files.contains_key(other_old) {
                continue;
            }
            let other_target = remote_manifest
                .renames
                .get(other_old)
                .filter(|t| remote_manifest.files.contains_key(*t))
                .cloned()
                .or_else(|| {
                    remote_manifest
                        .files
                        .iter()
                        .find(|(rem_rel, rem_entry)| {
                            !local_base.files.contains_key(*rem_rel)
                                && !other_base.sha256.is_empty()
                                && rem_entry.sha256 == other_base.sha256
                        })
                        .map(|(rem_rel, _)| rem_rel.clone())
                });
            if let Some(t) = other_target {
                let other_tail = &other_old[dir_prefix.len()..];
                if let Some(new_dir) = t.strip_suffix(&format!("/{other_tail}")) {
                    let candidate = format!("{new_dir}/{sub_name}");
                    if remote_manifest.files.contains_key(&candidate) {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    // 4. #817 / #818 — Unique same-leaf cross-directory move fallback:
    // if `old_rel` disappeared from remote and a single newly-added remote file
    // (absent from `local_base`) shares the exact same leaf filename in a
    // different folder, treat it as the move target even when content was also
    // modified after moving or `renames` was pruned.
    let old_leaf = old_rel.rsplit('/').next().unwrap_or(old_rel);
    if !old_leaf.is_empty() && !is_sync_tree_meta(Path::new(old_rel)) {
        let leaf_matches: Vec<&String> = remote_manifest
            .files
            .keys()
            .filter(|rem_rel| {
                *rem_rel != old_rel
                    && !local_base.files.contains_key(*rem_rel)
                    && rem_rel.rsplit('/').next().unwrap_or(rem_rel.as_str()) == old_leaf
            })
            .collect();
        if leaf_matches.len() == 1 {
            return Some(leaf_matches[0].clone());
        }
    }
    None
}

/// #787 — If `old_rel` and `new_rel` share the same trailing filename (or relative
/// subpath) under different parent directories, extract `(old_dir, new_dir)`.
fn infer_dir_rename_pair(old_rel: &str, new_rel: &str) -> Option<(String, String)> {
    let (old_dir, old_leaf) = old_rel.rsplit_once('/')?;
    let (new_dir, new_leaf) = new_rel.rsplit_once('/')?;
    if old_leaf != new_leaf || old_dir == new_dir {
        return None;
    }
    // Walk up common trailing path segments so `a/b/c.md -> x/b/c.md` reports `a -> x`
    let mut old_segs: Vec<&str> = old_dir.split('/').collect();
    let mut new_segs: Vec<&str> = new_dir.split('/').collect();
    while old_segs.len() > 1
        && new_segs.len() > 1
        && old_segs.last() == new_segs.last()
    {
        old_segs.pop();
        new_segs.pop();
    }
    Some((old_segs.join("/"), new_segs.join("/")))
}

/// #786 / #787 — Record `old_rel -> new_rel` rename entries on push whenever a file
/// tracked in `local_base` disappeared locally and a newly-added local file shares
/// its `sha256` (or moved from a deleted folder into a new folder with matching leaf).
fn record_push_renames(
    local_base: Option<&SyncFolderManifest>,
    new_files_map: &BTreeMap<String, SyncFileManifestEntry>,
    existing_renames: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = existing_renames
        .iter()
        .filter(|(old_k, new_v)| {
            !new_files_map.contains_key(*old_k) && new_files_map.contains_key(*new_v)
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    if let Some(base) = local_base {
        let mut added_by_sha: HashMap<&str, Vec<&String>> = HashMap::new();
        let mut all_added: Vec<&String> = Vec::new();
        for (rel, entry) in new_files_map {
            if !base.files.contains_key(rel) {
                all_added.push(rel);
                if !entry.sha256.is_empty() {
                    added_by_sha.entry(entry.sha256.as_str()).or_default().push(rel);
                }
            }
        }
        // #817 / #818 — Disambiguate multiple moved/renamed files that share identical
        // content (same SHA-256) by preferring exact same leaf filename, then same
        // parent directory, and never mapping two different old paths to the same target.
        let mut used_targets: HashSet<&String> = HashSet::new();
        let mut unmatched_old: Vec<&String> = Vec::new();
        for (old_rel, base_entry) in &base.files {
            if new_files_map.contains_key(old_rel) {
                continue;
            }
            let old_leaf = old_rel.rsplit('/').next().unwrap_or(old_rel.as_str());
            let old_parent = old_rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            let mut matched_target: Option<&String> = None;
            if !base_entry.sha256.is_empty() {
                if let Some(cands) = added_by_sha.get(base_entry.sha256.as_str()) {
                    let mut avail: Vec<&String> = cands
                        .iter()
                        .copied()
                        .filter(|c| !used_targets.contains(c))
                        .collect();
                    avail.sort();
                    matched_target = avail
                        .iter()
                        .copied()
                        .find(|c| c.rsplit('/').next().unwrap_or(c.as_str()) == old_leaf)
                        .or_else(|| {
                            avail
                                .iter()
                                .copied()
                                .find(|c| c.rsplit_once('/').map(|(p, _)| p).unwrap_or("") == old_parent)
                        })
                        .or_else(|| avail.first().copied());
                }
            }
            if let Some(target) = matched_target {
                used_targets.insert(target);
                out.insert(old_rel.clone(), target.clone());
            } else {
                unmatched_old.push(old_rel);
            }
        }
        // Second pass (#817): if a file was moved across folders AND edited before push,
        // match unique removed+added entries sharing the exact same leaf filename.
        if !unmatched_old.is_empty() {
            let mut old_by_leaf: HashMap<&str, Vec<&String>> = HashMap::new();
            for old_rel in &unmatched_old {
                let leaf = old_rel.rsplit('/').next().unwrap_or(old_rel.as_str());
                if !leaf.is_empty() && !is_sync_tree_meta(Path::new(old_rel.as_str())) {
                    old_by_leaf.entry(leaf).or_default().push(*old_rel);
                }
            }
            let mut add_by_leaf: HashMap<&str, Vec<&String>> = HashMap::new();
            for add_rel in &all_added {
                if used_targets.contains(add_rel) {
                    continue;
                }
                let leaf = add_rel.rsplit('/').next().unwrap_or(add_rel.as_str());
                if !leaf.is_empty() && !is_sync_tree_meta(Path::new(add_rel.as_str())) {
                    add_by_leaf.entry(leaf).or_default().push(*add_rel);
                }
            }
            for (leaf, olds) in old_by_leaf {
                if olds.len() == 1 {
                    if let Some(adds) = add_by_leaf.get(leaf) {
                        if adds.len() == 1 {
                            out.insert(olds[0].clone(), adds[0].clone());
                        }
                    }
                }
            }
        }
    }
    // Keep manifest compact (cap at 200 most recent rename hints)
    while out.len() > 200 {
        if let Some(first_key) = out.keys().next().cloned() {
            out.remove(&first_key);
        } else {
            break;
        }
    }
    out
}

/// #827 — True when a remote file encountered during directory listing is NOT
/// present in `manifest.files`, yet is explicitly covered by a file tombstone
/// or a deleted ancestor directory tombstone in `manifest`. Skipping these
/// stale/orphan cloud objects prevents pull from resurrecting already-deleted
/// files onto local disk without recording them in `local_base`.
pub fn is_tombstoned_orphan_in_manifest(manifest: &SyncFolderManifest, local_rel: &str) -> bool {
    let clean_rel = local_rel.replace('\\', "/");
    let clean_rel = clean_rel.trim_matches('/');
    if clean_rel.is_empty() || manifest.files.contains_key(clean_rel) {
        return false;
    }
    if manifest.tombstones.contains_key(clean_rel) {
        return true;
    }
    if !manifest.dir_tombstones.is_empty() {
        let mut ancestors = std::collections::BTreeSet::new();
        push_ancestor_dirs(clean_rel, &mut ancestors);
        for anc in ancestors {
            if manifest.dir_tombstones.contains_key(&anc) {
                let is_active_dir = manifest
                    .dirs
                    .iter()
                    .any(|d| d.replace('\\', "/").trim_matches('/') == anc)
                    || manifest
                        .files
                        .keys()
                        .any(|k| k.starts_with(&format!("{anc}/")));
                if !is_active_dir {
                    return true;
                }
            }
        }
    }
    false
}

/// #786 / #787 / #827 — Reconcile local files that disappeared from `remote_manifest` during pull:
/// - Unmodified locally (`local_sha == prev_entry.sha256`, or matching a
///   `remote_manifest.tombstones` entry's `deleted_sha256`): snapshot + remove + prune empty dirs.
/// - Modified locally AND renamed on remote (`find_remote_rename_target == Some(new_rel)`):
///   snapshot + write a conflict copy linked to `new_rel` so `SyncConflictModal` opens for
///   side-by-side merge, then remove the stale `old_rel` and empty parent dir -> ZERO dual-live
///   ("多活") files or folders!
/// - Modified locally AND genuinely deleted on remote (no rename target): preserve local file.
/// Returns `(removed_count, rename_conflicts_count)`.
pub fn reconcile_remotely_deleted_local_files(
    workspace: &Path,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    max_versions: usize,
    channel: &str,
) -> (usize, usize) {
    let mut removed = 0usize;
    let mut rename_conflicts = 0usize;
    let mut candidate_dirs: Vec<PathBuf> = Vec::new();
    let mut handled_rels: HashSet<String> = HashSet::new();
    if let Some(base) = local_base {
        for (local_rel, prev_entry) in &base.files {
            if remote_manifest.files.contains_key(local_rel) {
                continue;
            }
            handled_rels.insert(local_rel.clone());
            let local_path = workspace.join(local_rel);
            if !local_path.is_file() {
                continue;
            }
            let Ok(existing_bytes) = std::fs::read(&local_path) else {
                continue;
            };
            let local_sha = sha256_hex(&existing_bytes);
            if local_sha == prev_entry.sha256 {
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing_bytes,
                    "远程已移走/删除，拉取清理前自动备份",
                    max_versions,
                );
                if std::fs::remove_file(&local_path).is_ok() {
                    removed += 1;
                    append_sync_log(
                        channel,
                        "pull",
                        &format!("远程已移走/删除，已清理本地旧文件: {local_rel}"),
                    );
                    if let Some(parent) = local_path.parent() {
                        candidate_dirs.push(parent.to_path_buf());
                    }
                }
            } else if let Some(new_rel) =
                find_remote_rename_target(local_rel, prev_entry, remote_manifest, base)
            {
                let new_target = workspace.join(&new_rel);
                if new_target.is_file() {
                    let _ = save_local_version_snapshot(
                        workspace,
                        &new_rel,
                        &existing_bytes,
                        &format!("多端更名冲突备份 (本地原路径: {local_rel})"),
                        max_versions,
                    );
                    let old_leaf = Path::new(local_rel)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(local_rel);
                    let conflict_written = write_conflict_copy_file(
                        workspace,
                        &new_rel,
                        &existing_bytes,
                        &format!("原-{old_leaf}"),
                    );
                    let removed_old = std::fs::remove_file(&local_path).is_ok();
                    if removed_old {
                        removed += 1;
                        if let Some(parent) = local_path.parent() {
                            candidate_dirs.push(parent.to_path_buf());
                        }
                    }
                    // #817 / #818 — Always count the conflict once the conflict copy is written
                    // so SyncConflictModal opens reliably even if removing the old file hits a
                    // transient Windows handle lock.
                    if conflict_written.is_some() || removed_old {
                        rename_conflicts += 1;
                        append_sync_log(
                            channel,
                            "pull",
                            &format!(
                                "🔄 远程已将「{local_rel}」更名/移动为「{new_rel}」，已将本地修改转为「{new_rel}」的冲突副本并清理旧路径（避免多活）"
                            ),
                        );
                    }
                } else {
                    append_sync_log(
                        channel,
                        "pull",
                        &format!("远程已更名为 {new_rel} 但目标文件尚未就绪，暂保留本地修改文件: {local_rel}"),
                    );
                }
            } else {
                append_sync_log(
                    channel,
                    "pull",
                    &format!("远程已删除但本地存在未同步修改，已保留本地文件: {local_rel}"),
                );
            }
        }
    }

    // #827 — Also reconcile local residue covered by `remote_manifest.tombstones`
    // even when those paths were missing from `local_base.files` (e.g. after
    // multi-device renames, shard merges, or previously resurrected cloud orphans).
    // Require exact SHA-256 match with `tomb.deleted_sha256` so genuinely new or
    // locally modified files are never deleted.
    for (local_rel, tomb) in &remote_manifest.tombstones {
        if handled_rels.contains(local_rel)
            || remote_manifest.files.contains_key(local_rel)
            || tomb.deleted_sha256.is_empty()
        {
            continue;
        }
        // #865 — If `local_base` already recorded this exact (or newer) tombstone,
        // this device already processed that historical deletion; any file now at
        // `local_rel` was recreated/renamed back onto this path locally after the
        // last sync and MUST NOT be wiped out before push runs.
        if local_base.is_some_and(|b| {
            b.tombstones.get(local_rel).is_some_and(|bt| {
                bt.deleted_at >= tomb.deleted_at && bt.deleted_sha256 == tomb.deleted_sha256
            })
        }) {
            continue;
        }
        let Ok(local_path) = resolve_safe_workspace_rel(workspace, local_rel) else {
            continue;
        };
        if !local_path.is_file() {
            continue;
        }
        let Ok(existing_bytes) = std::fs::read(&local_path) else {
            continue;
        };
        if sha256_hex(&existing_bytes) == tomb.deleted_sha256 {
            let _ = save_local_version_snapshot(
                workspace,
                local_rel,
                &existing_bytes,
                "远程已移走/删除，拉取清理前自动备份",
                max_versions,
            );
            if std::fs::remove_file(&local_path).is_ok() {
                removed += 1;
                append_sync_log(
                    channel,
                    "pull",
                    &format!("远程已移走/删除，已清理本地旧文件: {local_rel}"),
                );
                if let Some(parent) = local_path.parent() {
                    candidate_dirs.push(parent.to_path_buf());
                }
            }
        }
    }
    // Prune now-empty ancestor directories strictly inside `workspace` (deepest first).
    candidate_dirs.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    for mut dir in candidate_dirs {
        while dir != workspace && dir.starts_with(workspace) {
            let is_empty = std::fs::read_dir(&dir)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(false);
            if !is_empty {
                break;
            }
            if std::fs::remove_dir(&dir).is_err() {
                break;
            }
            match dir.parent() {
                Some(p) => dir = p.to_path_buf(),
                None => break,
            }
        }
    }
    (removed, rename_conflicts)
}

/// Backward-compatible wrapper returning only `removed_count`.
#[allow(dead_code)]
pub fn cleanup_remotely_deleted_local_files(
    workspace: &Path,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    max_versions: usize,
    channel: &str,
) -> usize {
    reconcile_remotely_deleted_local_files(
        workspace,
        remote_manifest,
        local_base,
        max_versions,
        channel,
    )
    .0
}

/// #760 — Collect all ancestor directories of a slash-separated relative path,
/// excluding `.solomd` / `.solomd-sync` internal metadata directories.
fn push_ancestor_dirs(rel: &str, out: &mut std::collections::BTreeSet<String>) {
    let clean = rel.replace('\\', "/");
    let clean = clean.trim_matches('/');
    let mut cur = clean;
    while let Some(slash) = cur.rfind('/') {
        let parent = &cur[..slash];
        if parent.is_empty() {
            break;
        }
        let first_seg = parent.split('/').next().unwrap_or("");
        if first_seg != ".solomd" && first_seg != SYNC_META_DIR && !should_skip_dir(first_seg) {
            out.insert(parent.to_string());
        }
        cur = parent;
    }
}

/// #760 + #833 — Compute 3-way merged workspace directory list for push:
/// - Preserves directories newly created on other devices (`in remote_dirs && !in local_base`).
/// - Propagates local directory deletions (`in remote_dirs && !in local_dirs && in local_base`).
/// - Prevents resurrecting directories already deleted on another device (`in local_dirs &&
///   !in remote_dirs` when tracked in `local_base` against an existing remote manifest, or
///   explicitly tombstoned in `remote_dir_tombstones` when `local_base` is absent), UNLESS
///   `new_files_map` still contains a live file under that directory.
/// Returns `(merged_dirs, locally_deleted_dirs_deepest_first)`.
fn merge_synced_dirs_for_push(
    local_dirs: &[String],
    new_files_map: &BTreeMap<String, SyncFileManifestEntry>,
    remote_dirs: &[String],
    remote_dir_tombstones: &BTreeMap<String, i64>,
    remote_had_manifest: bool,
    local_base: Option<&SyncFolderManifest>,
) -> (Vec<String>, Vec<String>) {
    let mut remote_dir_set: HashSet<String> = HashSet::new();
    for rem_dir in remote_dirs {
        let clean = rem_dir.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if !clean.is_empty() {
            remote_dir_set.insert(clean.to_string());
        }
    }

    let mut base_dir_set: HashSet<String> = HashSet::new();
    if let Some(base) = local_base {
        for bd in &base.dirs {
            let clean = bd.replace('\\', "/");
            let clean = clean.trim_matches('/');
            if !clean.is_empty() {
                base_dir_set.insert(clean.to_string());
            }
        }
        let mut base_ancestors = std::collections::BTreeSet::new();
        for rel in base.files.keys() {
            push_ancestor_dirs(rel, &mut base_ancestors);
        }
        base_dir_set.extend(base_ancestors);
    }

    let mut merged: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for d in local_dirs {
        let clean = d.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if clean.is_empty() {
            continue;
        }
        // #833 — Do NOT resurrect a directory that another device already deleted on the cloud
        // while this device has not pulled yet. If `new_files_map` still contains a live file
        // under `clean/`, `push_ancestor_dirs` below will automatically keep `clean` alive.
        if !remote_dir_set.contains(clean) {
            let deleted_remotely = if local_base.is_some() {
                remote_had_manifest && base_dir_set.contains(clean)
            } else {
                remote_dir_tombstones.contains_key(clean)
            };
            if deleted_remotely {
                continue;
            }
        }
        merged.insert(clean.to_string());
        push_ancestor_dirs(clean, &mut merged);
    }
    for rel in new_files_map.keys() {
        push_ancestor_dirs(rel, &mut merged);
    }

    let mut locally_deleted: Vec<String> = Vec::new();
    for rem_dir in remote_dirs {
        let clean = rem_dir.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if clean.is_empty() || merged.contains(clean) {
            continue;
        }
        if base_dir_set.contains(clean) {
            locally_deleted.push(clean.to_string());
        } else {
            merged.insert(clean.to_string());
            push_ancestor_dirs(clean, &mut merged);
        }
    }

    locally_deleted.sort_by(|a, b| {
        b.matches('/')
            .count()
            .cmp(&a.matches('/').count())
            .then_with(|| b.len().cmp(&a.len()))
    });

    (merged.into_iter().collect(), locally_deleted)
}

/// #760 — Mirror remote directory tree (1st-level + recursive subdirectories, including
/// empty folders) onto the local workspace during pull, and remove now-empty directories
/// that were previously tracked in `local_base` and deleted on the remote device.
/// Returns `(created_count, removed_count)`.
pub fn sync_local_dirs_from_manifest(
    workspace: &Path,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    channel: &str,
) -> (usize, usize) {
    let mut created = 0usize;
    let mut removed = 0usize;

    let mut remote_active_dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for d in &remote_manifest.dirs {
        let clean = d.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if clean.is_empty() {
            continue;
        }
        let first_seg = clean.split('/').next().unwrap_or("");
        if first_seg == ".solomd" || first_seg == SYNC_META_DIR || should_skip_dir(first_seg) {
            continue;
        }
        remote_active_dirs.insert(clean.to_string());
        push_ancestor_dirs(clean, &mut remote_active_dirs);
    }
    for rel in remote_manifest.files.keys() {
        push_ancestor_dirs(rel, &mut remote_active_dirs);
    }

    let pending_local_push = has_pending_local_push(workspace);
    let mut base_known_dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    if let Some(base) = local_base {
        for d in &base.dirs {
            let clean = d.replace('\\', "/");
            let clean = clean.trim_matches('/');
            if !clean.is_empty() {
                base_known_dirs.insert(clean.to_string());
                push_ancestor_dirs(clean, &mut base_known_dirs);
            }
        }
        for rel in base.files.keys() {
            push_ancestor_dirs(rel, &mut base_known_dirs);
        }
    }

    // 1. Ensure all remote 1st-level & recursive subdirectories exist locally
    for dir_rel in &remote_active_dirs {
        let Ok(target) = resolve_safe_workspace_rel(workspace, dir_rel) else {
            continue;
        };
        if !target.exists() {
            // #865 — Do not resurrect a directory that was already known in `local_base`
            // and just deleted/renamed locally while a push transaction is pending.
            if pending_local_push && base_known_dirs.contains(dir_rel) {
                continue;
            }
            if std::fs::create_dir_all(&target).is_ok() {
                created += 1;
            }
        }
    }

    // 2. Remove now-empty directories that existed in `local_base` or are explicitly
    //    tombstoned in `remote_manifest.dir_tombstones` and no longer active remotely (#827).
    let mut candidates: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    if let Some(base) = local_base {
        for d in &base.dirs {
            let clean = d.replace('\\', "/");
            let clean = clean.trim_matches('/');
            if !clean.is_empty() && !remote_active_dirs.contains(clean) {
                candidates.insert(clean.to_string());
            }
        }
        for rel in base.files.keys() {
            let mut ancestors = std::collections::BTreeSet::new();
            push_ancestor_dirs(rel, &mut ancestors);
            for a in ancestors {
                if !remote_active_dirs.contains(&a) {
                    candidates.insert(a);
                }
            }
        }
    }
    for (d, rem_ts) in &remote_manifest.dir_tombstones {
        if local_base.is_some_and(|b| b.dir_tombstones.get(d).is_some_and(|bt| *bt >= *rem_ts)) {
            continue;
        }
        let clean = d.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if !clean.is_empty() && !remote_active_dirs.contains(clean) {
            candidates.insert(clean.to_string());
        }
    }
    if !candidates.is_empty() {
        let mut sorted: Vec<String> = candidates.into_iter().collect();
        sorted.sort_by(|a, b| {
            b.matches('/')
                .count()
                .cmp(&a.matches('/').count())
                .then_with(|| b.len().cmp(&a.len()))
        });
        for dir_rel in sorted {
            let Ok(target) = resolve_safe_workspace_rel(workspace, &dir_rel) else {
                continue;
            };
            if target == workspace || !target.is_dir() {
                continue;
            }
            let is_empty = std::fs::read_dir(&target)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(false);
            if is_empty && std::fs::remove_dir(&target).is_ok() {
                removed += 1;
            }
        }
    }

    if created > 0 || removed > 0 {
        append_sync_log(
            channel,
            "pull",
            &format!("目录树结构已同步：新建空目录 {created} 个，清理已移除空目录 {removed} 个"),
        );
    }
    (created, removed)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct LocalFileHashEntry {
    size: u64,
    mtime_secs: i64,
    mtime_nanos: u32,
    sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LocalHashCache {
    entries: HashMap<String, LocalFileHashEntry>,
}

fn local_hash_cache_path(workspace: &Path) -> PathBuf {
    workspace.join(SYNC_META_DIR).join("local-hash-cache.json")
}

fn read_local_hash_cache(workspace: &Path) -> LocalHashCache {
    let path = local_hash_cache_path(workspace);
    std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_local_hash_cache(workspace: &Path, cache: &LocalHashCache) {
    let path = local_hash_cache_path(workspace);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(cache) {
        let _ = std::fs::write(path, bytes);
    }
}

/// #810 — Drop a single entry from `local-hash-cache.json` after resolving a
/// conflict so the follow-up push always re-hashes the repaired working copy
/// even on filesystems with coarse mtime granularity and identical byte size.
fn invalidate_local_hash_cache_entry(workspace: &Path, rel: &str) {
    let key = rel.trim().replace('\\', "/");
    if key.is_empty() {
        return;
    }
    let mut cache = read_local_hash_cache(workspace);
    if cache.entries.remove(&key).is_some() {
        write_local_hash_cache(workspace, &cache);
    }
}

fn file_stat_fingerprint(path: &Path) -> Option<(u64, i64, u32)> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    let modified = meta.modified().ok()?;
    let (secs, nanos) = match modified.duration_since(std::time::UNIX_EPOCH) {
        Ok(dur) => (dur.as_secs() as i64, dur.subsec_nanos()),
        Err(err) => {
            let dur = err.duration();
            (-(dur.as_secs() as i64), dur.subsec_nanos())
        }
    };
    Some((size, secs, nanos))
}

/// #758 / #761 — Compute a file's SHA-256 with `(size, mtime)` stat caching so
/// unchanged files in large vaults avoid redundant disk reads and hashing on push.
/// Returns `(sha256, size, cache_hit, optional_loaded_bytes)`.
fn compute_file_sha256_cached(
    rel: &str,
    full_path: &Path,
    cache: &mut LocalHashCache,
) -> Result<(String, u64, bool, Option<Vec<u8>>), String> {
    if let Some((size, mtime_secs, mtime_nanos)) = file_stat_fingerprint(full_path) {
        if let Some(hit) = cache.entries.get(rel) {
            if hit.size == size && hit.mtime_secs == mtime_secs && hit.mtime_nanos == mtime_nanos {
                return Ok((hit.sha256.clone(), size, true, None));
            }
        }
        let bytes = std::fs::read(full_path)
            .map_err(|e| format!("读取本地文件 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&bytes);
        cache.entries.insert(
            rel.to_string(),
            LocalFileHashEntry {
                size: bytes.len() as u64,
                mtime_secs,
                mtime_nanos,
                sha256: sha.clone(),
            },
        );
        return Ok((sha, bytes.len() as u64, false, Some(bytes)));
    }
    let bytes = std::fs::read(full_path)
        .map_err(|e| format!("读取本地文件 {rel} 失败: {e}"))?;
    let sha = sha256_hex(&bytes);
    let len = bytes.len() as u64;
    Ok((sha, len, false, Some(bytes)))
}

#[cfg(test)]
fn write_local_base_manifest_after_pull(
    workspace: &Path,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    downloaded_or_matched: &HashSet<String>,
) {
    write_local_base_manifest_after_pull_for_backend(
        workspace,
        None,
        remote_manifest,
        local_base,
        downloaded_or_matched,
    );
}

fn write_local_base_manifest_after_pull_for_backend(
    workspace: &Path,
    backend: Option<&str>,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    downloaded_or_matched: &HashSet<String>,
) {
    let mut updated = remote_manifest.clone();
    let mut files = BTreeMap::new();
    for (local_rel, remote_entry) in &remote_manifest.files {
        if downloaded_or_matched.contains(local_rel) {
            files.insert(local_rel.clone(), remote_entry.clone());
        } else if let Some(prev) = local_base.and_then(|b| b.files.get(local_rel)) {
            files.insert(local_rel.clone(), prev.clone());
        }
    }
    // #744 — Do NOT re-insert entries from `local_base` that are absent from
    // `remote_manifest`: once remotely deleted/moved, unmodified local copies
    // are cleaned up and locally edited copies become unsynced local files.
    updated.files = files;
    match backend {
        Some(b) => write_local_base_manifest_for_backend(workspace, b, &updated),
        None => write_local_base_manifest(workspace, &updated),
    }
}


/// #752 — Serialize concurrent push/pull operations targeting the same workspace
/// so overlapping auto-sync pushes or push+pull never race on `.solomd-sync/manifest.json`.
static WORKSPACE_SYNC_LOCKS: once_cell::sync::Lazy<
    Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>>,
> = once_cell::sync::Lazy::new(|| Mutex::new(std::collections::HashMap::new()));

fn workspace_sync_mutex(workspace: &Path) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let key = std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let mut map = WORKSPACE_SYNC_LOCKS.lock().unwrap();
    map.entry(key)
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// #752 — Stable per-workspace replica identifier stored at `.solomd-sync/client_id`.
/// Unlike a machine-wide ID, storing it inside `.solomd-sync/` keeps two test
/// workspaces on the same PC distinct while letting a single workspace recognize
/// its own recent uploads across rapid consecutive saves.
fn get_or_create_workspace_client_id(workspace: &Path) -> String {
    let path = workspace.join(SYNC_META_DIR).join("client_id");
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let mut rng = rand::thread_rng();
    let id = format!("ws_{:016x}{:016x}", rand::Rng::gen::<u64>(&mut rng), rand::Rng::gen::<u64>(&mut rng));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&path, &id);
    id
}

/// #706 + #752 + #792 — Decide whether pushing a locally created or edited file
/// would overwrite a genuine concurrent creation/modification from another device.
/// Completely independent of local wall-clock time (safe under clock skew).
fn is_concurrent_remote_conflict(
    prev: &SyncFileManifestEntry,
    remote_rel: &str,
    encrypted: bool,
    base_sha: Option<&str>,
    has_local_base: bool,
    this_client_id: &str,
) -> bool {
    if prev.remote_rel != remote_rel || prev.encrypted != encrypted {
        return false;
    }
    // Same workspace replica authored `prev` (e.g. rapid consecutive edits or
    // eventual-consistency CDN returning our own recent manifest): never block
    // our own fast-forward upload as a cross-device conflict (#752).
    if prev.client_id.as_deref() == Some(this_client_id) {
        return false;
    }
    match base_sha {
        Some(base) => base != prev.sha256.as_str(),
        None => {
            // #792 — Add/Add conflict: both devices independently created the same
            // path with different content (`prev.sha256 != local_sha` is guaranteed
            // by the caller). Block overwrite whenever this workspace already had a
            // sync baseline lacking this file OR the remote manifest explicitly tags
            // another device (`prev.client_id.is_some()`). Only permit an unguarded
            // first push on legacy single-device upgrades (`!has_local_base &&
            // prev.client_id.is_none()`).
            has_local_base || prev.client_id.is_some()
        }
    }
}

/// #769 — Decide what to do on push when a file exists in the remote manifest
/// but no longer exists in the local workspace (e.g. deleted locally or moved
/// via a folder rename on this PC while another PC modified the file).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MissingLocalDisposition {
    /// Never present in our `local_base`: created by another device. Always preserve.
    KeepRemoteNew,
    /// Present in our `local_base`, AND modified on the cloud by another device
    /// since our last sync (delete/rename vs modify conflict). Never delete or drop
    /// from the remote manifest; preserve it and alert the user to pull & merge.
    PreserveRemoteModified,
    /// Present in our `local_base` and unchanged on the cloud (or last updated by
    /// this same workspace): safe to propagate our local deletion/rename.
    SafeDelete,
}

fn classify_missing_local_on_push(
    local_base: Option<&SyncFolderManifest>,
    rem_rel_key: &str,
    rem_entry: &SyncFileManifestEntry,
    this_client_id: &str,
) -> MissingLocalDisposition {
    let Some(base_entry) = local_base.and_then(|b| b.files.get(rem_rel_key)) else {
        return MissingLocalDisposition::KeepRemoteNew;
    };
    let remote_changed = if !rem_entry.sha256.is_empty() && !base_entry.sha256.is_empty() {
        rem_entry.sha256 != base_entry.sha256
    } else {
        rem_entry.updated_at > base_entry.updated_at || rem_entry.size != base_entry.size
    };
    if remote_changed && rem_entry.client_id.as_deref() != Some(this_client_id) {
        return MissingLocalDisposition::PreserveRemoteModified;
    }
    MissingLocalDisposition::SafeDelete
}

/// #769 + #777 — Merge entries that exist in the remote manifest but are absent locally:
/// preserve newly created remote files (`KeepRemoteNew`) and protect files that
/// another device modified since our `local_base` (`PreserveRemoteModified`,
/// recording non-metadata files in `conflict_blocked` so the user is prompted to
/// pull & merge). Returns the count of newly created remote files (`KeepRemoteNew`)
/// so the caller can report `remote_updates_available` (#777).
fn merge_missing_remote_entries_for_push(
    remote_files: &BTreeMap<String, SyncFileManifestEntry>,
    new_files_map: &mut BTreeMap<String, SyncFileManifestEntry>,
    local_base: Option<&SyncFolderManifest>,
    this_client_id: &str,
    conflict_blocked: &mut Vec<String>,
    channel: &str,
) -> usize {
    let mut remote_new_count = 0usize;
    for (rem_rel_key, rem_entry) in remote_files {
        if new_files_map.contains_key(rem_rel_key) {
            continue;
        }
        match classify_missing_local_on_push(local_base, rem_rel_key, rem_entry, this_client_id) {
            MissingLocalDisposition::KeepRemoteNew => {
                new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                remote_new_count += 1;
            }
            MissingLocalDisposition::PreserveRemoteModified => {
                new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                if is_sync_tree_meta(Path::new(rem_rel_key)) {
                    remote_new_count += 1;
                } else if !conflict_blocked.contains(rem_rel_key) {
                    conflict_blocked.push(rem_rel_key.clone());
                }
                append_sync_log(
                    channel,
                    "push",
                    &format!(
                        "🛡️ 远端存在其他设备的新修改，已阻止因本地删除/重命名而移除云端文件: {rem_rel_key}"
                    ),
                );
            }
            MissingLocalDisposition::SafeDelete => {}
        }
    }
    remote_new_count
}

/// #775 — Decide what to do on push when a local file is ABSENT from the cloud
/// manifest (`manifest.files.get(&rel)` is `None`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AbsentFromRemoteDisposition {
    /// Truly new local file (never in `local_base`, or cloud manifest didn't exist yet).
    UploadNew,
    /// Previously synced (`base_sha` matches local file) and deleted/moved on another
    /// device -> skip uploading so we never resurrect it; let follow-up pull clean up.
    SkipRemotelyRemoved,
    /// Previously synced, modified locally (`local_sha != base_sha`), and deleted/moved
    /// on another device -> block upload and prompt user to pull & reconcile.
    ConflictRemotelyRemoved,
}

fn classify_absent_from_remote_on_push_with_tombstone(
    remote_had_manifest: bool,
    rel: &str,
    local_sha: &str,
    base_sha: Option<&str>,
    remote_tombstone: Option<&ManifestTombstone>,
    this_client_id: &str,
) -> AbsentFromRemoteDisposition {
    // #925 — If THIS device itself authored the remote deletion tombstone for
    // `rel`, then finding `rel` back on local disk means the user recreated or
    // re-copied it locally (not a remote deletion by another device). Always
    // upload it so it clears the tombstone and propagates to other devices.
    if !this_client_id.is_empty()
        && remote_tombstone
            .and_then(|t| t.client_id.as_deref())
            .is_some_and(|cid| cid == this_client_id)
    {
        return AbsentFromRemoteDisposition::UploadNew;
    }
    classify_absent_from_remote_on_push(remote_had_manifest, rel, local_sha, base_sha)
}

fn classify_absent_from_remote_on_push(
    remote_had_manifest: bool,
    rel: &str,
    local_sha: &str,
    base_sha: Option<&str>,
) -> AbsentFromRemoteDisposition {
    if !remote_had_manifest {
        return AbsentFromRemoteDisposition::UploadNew;
    }
    let Some(base) = base_sha else {
        return AbsentFromRemoteDisposition::UploadNew;
    };
    if is_sync_tree_meta(Path::new(rel)) {
        return AbsentFromRemoteDisposition::UploadNew;
    }
    if base == local_sha {
        AbsentFromRemoteDisposition::SkipRemotelyRemoved
    } else {
        AbsentFromRemoteDisposition::ConflictRemotelyRemoved
    }
}

/// #776 — Collect direct child names per directory from a set of slash-separated
/// relative file paths and directory paths so `merge_tree_order_json` can prune
/// entries that no longer exist on disk or in the cloud manifest.
fn collect_live_children_by_dir(
    files: impl IntoIterator<Item = String>,
    dirs: impl IntoIterator<Item = String>,
) -> BTreeMap<String, HashSet<String>> {
    let mut by_dir: BTreeMap<String, HashSet<String>> = BTreeMap::new();
    let mut register = |rel: &str| {
        let clean = rel.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if clean.is_empty() {
            return;
        }
        let first_seg = clean.split('/').next().unwrap_or("");
        if first_seg == ".solomd" || first_seg == SYNC_META_DIR || should_skip_dir(first_seg) {
            return;
        }
        let mut cur = clean;
        loop {
            match cur.rsplit_once('/') {
                Some((parent, name)) => {
                    if !name.is_empty() {
                        by_dir
                            .entry(parent.to_string())
                            .or_default()
                            .insert(name.to_string());
                    }
                    cur = parent;
                }
                None => {
                    by_dir
                        .entry(String::new())
                        .or_default()
                        .insert(cur.to_string());
                    break;
                }
            }
        }
    };
    for f in files {
        register(&f);
    }
    for d in dirs {
        register(&d);
    }
    by_dir
}

/// #776 / #916 — Structurally merge two `.solomd/order.json` payloads without conflict:
/// preserves `remote` ordering per directory (including bounded ghost ranks for
/// folders deleted-and-recreated on the author device), appends any newly created
/// entries from `local` not already listed that pass `live_children_by_dir`, and
/// deduplicates.
pub fn merge_tree_order_json(
    local_bytes: &[u8],
    remote_bytes: &[u8],
    live_children_by_dir: Option<&BTreeMap<String, HashSet<String>>>,
) -> Option<Vec<u8>> {
    let local_map: BTreeMap<String, Vec<String>> = serde_json::from_slice(local_bytes).ok()?;
    let remote_map: BTreeMap<String, Vec<String>> = serde_json::from_slice(remote_bytes).ok()?;

    let mut all_dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for k in remote_map.keys() {
        all_dirs.insert(k.clone());
    }
    for k in local_map.keys() {
        all_dirs.insert(k.clone());
    }

    let mut merged: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for dir_key in all_dirs {
        let mut seen: HashSet<String> = HashSet::new();
        let mut items: Vec<String> = Vec::new();
        let live_set = live_children_by_dir.and_then(|m| m.get(&dir_key));
        let keep_item = |name: &str| -> bool {
            match live_set {
                Some(set) => set.contains(name),
                None => live_children_by_dir.is_none(),
            }
        };
        if let Some(r_items) = remote_map.get(&dir_key) {
            for item in r_items {
                // #916 — Always keep remote's explicit order (including ghost ranks
                // for folders deleted-and-recreated on the author device). Only local
                // additions below are pruned against `live_children_by_dir`.
                if !item.is_empty() && seen.insert(item.clone()) {
                    items.push(item.clone());
                }
            }
        }
        if let Some(l_items) = local_map.get(&dir_key) {
            for item in l_items {
                if !item.is_empty() && keep_item(item) && seen.insert(item.clone()) {
                    items.push(item.clone());
                }
            }
        }
        if !items.is_empty() {
            merged.insert(dir_key, items);
        }
    }

    serde_json::to_vec_pretty(&merged).ok()
}

/// #776 — On pull, if `.solomd/order.json` already exists locally with different
/// content, structurally merge local + remote entries against the union of local
/// disk files/dirs and remote manifest files/dirs so neither device loses newly
/// created notes from the tree order.
fn resolve_pull_tree_order_bytes(
    workspace: &Path,
    local_rel: &str,
    local_target: &Path,
    remote_plain: Vec<u8>,
    remote_manifest: &SyncFolderManifest,
) -> Vec<u8> {
    if local_rel != ".solomd/order.json" || !local_target.is_file() {
        return remote_plain;
    }
    let Ok(existing_bytes) = std::fs::read(local_target) else {
        return remote_plain;
    };
    if existing_bytes == remote_plain {
        return remote_plain;
    }
    let mut local_files_vec = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files_vec);
    let mut local_dirs_vec = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs_vec);
    let remote_dir_set: HashSet<String> = remote_manifest
        .dirs
        .iter()
        .map(|s| s.replace('\\', "/").trim_matches('/').to_string())
        .collect();
    let is_tombstoned_dir = |dir_rel: &str| -> bool {
        let clean = dir_rel.replace('\\', "/");
        let clean = clean.trim_matches('/');
        if clean.is_empty() {
            return false;
        }
        let mut check_dirs = std::collections::BTreeSet::new();
        check_dirs.insert(clean.to_string());
        push_ancestor_dirs(clean, &mut check_dirs);
        for d in check_dirs {
            if remote_manifest.dir_tombstones.contains_key(&d) {
                let active_remote = remote_dir_set.contains(&d)
                    || remote_manifest
                        .files
                        .keys()
                        .any(|k| k.starts_with(&format!("{d}/")));
                if !active_remote {
                    return true;
                }
            }
        }
        false
    };
    // #916 — Exclude local paths (including nested children under tombstoned ancestor
    // dirs) that are already tombstoned on remote and about to be deleted by this pull.
    let mut all_files: Vec<String> = local_files_vec
        .into_iter()
        .map(|(r, _)| r)
        .filter(|r| !is_tombstoned_orphan_in_manifest(remote_manifest, r))
        .collect();
    all_files.extend(remote_manifest.files.keys().cloned());
    let mut all_dirs: Vec<String> = local_dirs_vec
        .into_iter()
        .filter(|d| !is_tombstoned_dir(d))
        .collect();
    all_dirs.extend(remote_manifest.dirs.iter().cloned());
    let live = collect_live_children_by_dir(all_files, all_dirs);
    merge_tree_order_json(&existing_bytes, &remote_plain, Some(&live)).unwrap_or(remote_plain)
}

/// #700 + #752 — Write `.solomd-sync/manifest.json` after a push WITHOUT poisoning
/// it with remote-only versions this device has never downloaded, WHILE always
/// promoting entries that THIS push just uploaded (`uploaded_rels`).
///
/// Why `uploaded_rels` matters (#752):
/// If the user edits & saves file X from V8 -> V9 while Push #1 (uploading V8)
/// is still uploading `manifest.json`, the file on disk is already V9 so
/// `disk_sha == remote_entry.sha256` (V9 == V8) is false. Without `uploaded_rels`,
/// `local_base[X]` stayed stuck at V7, causing Push #2 seconds later to see
/// `base_sha (V7) != remote_sha (V8)` and falsely fire multi-device overwrite
/// protection against our own upload!
#[cfg(test)]
fn write_local_base_manifest_after_push(
    workspace: &Path,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    uploaded_rels: &HashSet<String>,
) {
    write_local_base_manifest_after_push_for_backend(
        workspace,
        None,
        remote_manifest,
        local_base,
        uploaded_rels,
    );
}

fn write_local_base_manifest_after_push_for_backend(
    workspace: &Path,
    backend: Option<&str>,
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    uploaded_rels: &HashSet<String>,
) {
    let mut hash_cache = read_local_hash_cache(workspace);
    let mut cache_dirty = false;
    let mut updated = remote_manifest.clone();
    let mut files = BTreeMap::new();
    for (local_rel, remote_entry) in &remote_manifest.files {
        if uploaded_rels.contains(local_rel) {
            files.insert(local_rel.clone(), remote_entry.clone());
            continue;
        }
        let local_path = workspace.join(local_rel);
        if !local_path.is_file() {
            // #807 — CRITICAL: If the user deleted `local_rel` on disk WHILE this push was
            // still in flight, `local_rel` is still present in `remote_manifest.files` AND
            // was already tracked in `local_base`. Dropping it from `local_base` here would
            // trick the very next push into thinking `local_rel` is a brand-new file created
            // on another device (`KeepRemoteNew`), skipping remote deletion and resurrecting
            // the deleted file on post-push auto-pull! Keep `prev` so the next push classifies
            // it as `SafeDelete` and propagates the deletion cleanly.
            if let Some(prev) = local_base.and_then(|b| b.files.get(local_rel)) {
                files.insert(local_rel.clone(), prev.clone());
            }
            continue;
        }
        let local_matches_remote = match compute_file_sha256_cached(local_rel, &local_path, &mut hash_cache) {
            Ok((sha, _, hit, _)) => {
                if !hit {
                    cache_dirty = true;
                }
                sha == remote_entry.sha256
            }
            Err(_) => false,
        };
        if local_matches_remote {
            files.insert(local_rel.clone(), remote_entry.clone());
        } else if let Some(prev) = local_base.and_then(|b| b.files.get(local_rel)) {
            files.insert(local_rel.clone(), prev.clone());
        }
    }
    // #808 — CRITICAL: If a file was tracked in `local_base`, is absent from `remote_manifest`
    // (because ANOTHER device renamed or deleted it on the cloud), AND still exists on local
    // disk, preserve its `local_base` entry until a subsequent Pull reconciles it.
    // #925 — CRITICAL EXCEPTION: if THIS device itself just deleted `old_rel` in this push
    // (`remote_manifest.tombstones[old_rel].client_id == remote_manifest.writer_client_id`),
    // NEVER preserve `old_rel` even if the user already copied/recreated it back onto disk
    // while this delete-push was in flight! Preserving it tricked the next push into
    // `SkipRemotelyRemoved` and caused a later pull to reverse-delete the recreated files.
    let writer_cid = remote_manifest.writer_client_id.as_deref().unwrap_or("");
    let is_self_tombstoned = |rel: &str| -> bool {
        !writer_cid.is_empty()
            && remote_manifest
                .tombstones
                .get(rel)
                .and_then(|t| t.client_id.as_deref())
                .is_some_and(|cid| cid == writer_cid)
    };
    if let Some(base) = local_base {
        for (old_rel, prev_entry) in &base.files {
            if !files.contains_key(old_rel)
                && !is_self_tombstoned(old_rel)
                && workspace.join(old_rel).is_file()
            {
                files.insert(old_rel.clone(), prev_entry.clone());
            }
        }
    }
    if cache_dirty {
        write_local_hash_cache(workspace, &hash_cache);
    }
    updated.files = files;
    // #760 + #807 + #808 + #925 — Keep directories that exist locally OR were already tracked in
    // `local_base` (deleted locally while this push was in flight), AND preserve remotely
    // removed/renamed directories still on local disk so subsequent Pull can prune them —
    // EXCEPT directories whose files were tombstoned by THIS device in this push.
    let mut next_dirs: Vec<String> = remote_manifest
        .dirs
        .iter()
        .filter(|d| {
            workspace.join(d).is_dir()
                || local_base.is_some_and(|b| b.dirs.iter().any(|bd| bd == *d))
        })
        .cloned()
        .collect();
    if let Some(base) = local_base {
        for old_dir in &base.dirs {
            let dir_prefix = format!("{old_dir}/");
            let has_preserved_child = updated.files.keys().any(|k| k.starts_with(&dir_prefix));
            let self_deleted_dir = !has_preserved_child
                && !writer_cid.is_empty()
                && remote_manifest.tombstones.iter().any(|(k, t)| {
                    k.starts_with(&dir_prefix) && t.client_id.as_deref() == Some(writer_cid)
                });
            if !self_deleted_dir
                && !next_dirs.iter().any(|d| d == old_dir)
                && workspace.join(old_dir).is_dir()
            {
                next_dirs.push(old_dir.clone());
            }
        }
    }
    updated.dirs = next_dirs;
    match backend {
        Some(b) => {
            write_local_base_manifest_for_backend(workspace, b, &updated);
            clear_pending_local_push_for_backend(workspace, b);
        }
        None => {
            write_local_base_manifest(workspace, &updated);
            clear_pending_local_push(workspace);
        }
    }
}

/// #782 — Pre-flight cloud manifest check before running Repair Upload:
/// returns any non-metadata files added or modified on the cloud by another device
/// since `local_base`. If non-empty, repair upload MUST abort and ask the user to
/// pull first so we never risk mid-upload conflicts or overwriting newer cloud edits.
pub fn detect_unpulled_remote_updates(
    remote_manifest: Option<&SyncFolderManifest>,
    local_base: Option<&SyncFolderManifest>,
    this_client_id: &str,
) -> RemoteUpdateCheck {
    let mut check = RemoteUpdateCheck::default();
    let Some(remote) = remote_manifest else {
        return check;
    };
    let Some(base) = local_base else {
        return check;
    };
    for (rel, rem_entry) in &remote.files {
        if is_sync_tree_meta(Path::new(rel)) || is_conflict_copy_rel(rel) {
            continue;
        }
        if rem_entry.client_id.as_deref() == Some(this_client_id) {
            continue;
        }
        match base.files.get(rel) {
            None => check.added_paths.push(rel.clone()),
            Some(base_entry) => {
                let changed = if !rem_entry.sha256.is_empty() && !base_entry.sha256.is_empty() {
                    rem_entry.sha256 != base_entry.sha256
                } else {
                    rem_entry.updated_at > base_entry.updated_at || rem_entry.size != base_entry.size
                };
                if changed {
                    check.updated_paths.push(rel.clone());
                }
            }
        }
    }
    check
}

/// #782 / #831 — Format a clear error message when Repair Upload is aborted by
/// newer cloud updates, listing every affected file (no `.take(5)` truncation).
pub fn format_repair_upload_blocked_error(check: &RemoteUpdateCheck) -> String {
    let mut all: Vec<&str> = Vec::with_capacity(check.total());
    for p in &check.updated_paths {
        all.push(p.as_str());
    }
    for p in &check.added_paths {
        all.push(p.as_str());
    }
    let suffix = if all.len() > 1 {
        format!("，共 {} 个文件", all.len())
    } else {
        String::new()
    };
    format!(
        "检测到云端存在其他设备的较新更新（{}{suffix}），为避免冲突与覆盖风险，修复性上传已终止。请先执行「从网盘下载」同步最新内容后再执行修复性上传。",
        all.join("、")
    )
}

/// #786 / #787 — Pre-rename cloud freshness check for a single file or directory.
/// Detects whether another device updated/added files under `rel_path` OR already
/// renamed/removed `rel_path` on the cloud relative to `local_base`.
pub fn check_remote_updates_under_path(
    remote_manifest: &SyncFolderManifest,
    local_base: &SyncFolderManifest,
    rel_path: &str,
    is_dir: bool,
    this_client_id: &str,
) -> RemotePathFreshnessResult {
    let clean = rel_path.replace('\\', "/");
    let clean = clean.trim_matches('/');
    let mut res = RemotePathFreshnessResult::default();
    if clean.is_empty() {
        return res;
    }

    if !is_dir {
        if let Some(rem_entry) = remote_manifest.files.get(clean) {
            if rem_entry.client_id.as_deref() != Some(this_client_id) {
                match local_base.files.get(clean) {
                    Some(base_entry) if rem_entry.sha256 != base_entry.sha256 => {
                        res.has_remote_updates = true;
                        res.updated_files.push(clean.to_string());
                    }
                    None => {
                        res.has_remote_updates = true;
                        res.added_files.push(clean.to_string());
                    }
                    _ => {}
                }
            }
        } else if let Some(base_entry) = local_base.files.get(clean) {
            res.remote_removed_or_renamed = true;
            res.remote_renamed_to =
                find_remote_rename_target(clean, base_entry, remote_manifest, local_base);
        }
    } else {
        let prefix = format!("{clean}/");
        for (rem_rel, rem_entry) in &remote_manifest.files {
            if !rem_rel.starts_with(&prefix) || is_sync_tree_meta(Path::new(rem_rel)) {
                continue;
            }
            if rem_entry.client_id.as_deref() == Some(this_client_id) {
                continue;
            }
            match local_base.files.get(rem_rel) {
                None => {
                    res.has_remote_updates = true;
                    res.added_files.push(rem_rel.clone());
                }
                Some(base_entry) if rem_entry.sha256 != base_entry.sha256 => {
                    res.has_remote_updates = true;
                    res.updated_files.push(rem_rel.clone());
                }
                _ => {}
            }
        }
        // #821 — Only treat the directory itself as remotely removed/renamed when
        // the directory no longer has ANY live files or dir entry on the cloud,
        // ignoring tombstones authored by `this_client_id`. Otherwise a stale
        // single-file removal under a still-live directory falsely blocks renaming!
        let remote_dir_still_live = remote_manifest
            .dirs
            .iter()
            .any(|d| d == clean || d.starts_with(&prefix))
            || remote_manifest
                .files
                .keys()
                .any(|r| r.starts_with(&prefix) && !is_sync_tree_meta(Path::new(r)));
        if !remote_dir_still_live {
            for (old_rel, base_entry) in &local_base.files {
                if !old_rel.starts_with(&prefix)
                    || is_sync_tree_meta(Path::new(old_rel))
                    || remote_manifest.files.contains_key(old_rel)
                {
                    continue;
                }
                if remote_manifest
                    .tombstones
                    .get(old_rel)
                    .and_then(|t| t.client_id.as_deref())
                    == Some(this_client_id)
                {
                    continue;
                }
                res.remote_removed_or_renamed = true;
                if res.remote_renamed_to.is_none() {
                    if let Some(target) =
                        find_remote_rename_target(old_rel, base_entry, remote_manifest, local_base)
                    {
                        if let Some((_, new_dir)) = infer_dir_rename_pair(old_rel, &target) {
                            res.remote_renamed_to = Some(new_dir);
                        }
                    }
                }
            }
        }
    }

    if res.has_remote_updates {
        let mut changed: Vec<&str> = res
            .updated_files
            .iter()
            .chain(res.added_files.iter())
            .map(|s| s.as_str())
            .collect();
        changed.sort();
        let suffix = if changed.len() > 1 {
            format!("，共 {} 个文件", changed.len())
        } else {
            String::new()
        };
        res.message = if is_dir {
            format!(
                "云端本目录「{clean}」下已有其他设备的文件更新（{}{suffix}），无法直接改名！请先执行「同步下载」后再重新改名。",
                changed.join("、")
            )
        } else {
            format!(
                "云端文件「{clean}」已有其他设备的较新更新，无法直接改名！请先执行「同步下载」后再重新改名。"
            )
        };
    } else if res.remote_removed_or_renamed {
        if let Some(ref target) = res.remote_renamed_to {
            res.message = if is_dir {
                format!(
                    "云端目录「{clean}」已被其他设备更名为「{target}」，无法直接改名！请先执行「同步下载」同步最新目录结构。"
                )
            } else {
                format!(
                    "云端文件「{clean}」已被其他设备更名为「{target}」，无法直接改名！请先执行「同步下载」同步最新文件名。"
                )
            };
        } else {
            res.message = format!(
                "云端「{clean}」已被其他设备移除或移动，无法直接改名！请先执行「同步下载」同步最新状态。"
            );
        }
    }

    res
}

/// #786 / #787 — When a device renamed a file or folder offline (or outside the UI)
/// and now pushes while `protected_remote_rels` have unpulled remote updates on the
/// cloud, identify which newly-added local paths correspond to the renamed old paths
/// so we DO NOT upload them (avoiding dual-live files/folders on the cloud!).
/// Returns `new_local_rel -> old_protected_remote_rel`.
pub fn find_local_renamed_paths_for_protected_remote(
    protected_remote_rels: &[String],
    local_base: Option<&SyncFolderManifest>,
    local_new_sha_by_rel: &HashMap<String, String>,
) -> BTreeMap<String, String> {
    let mut blocked_new_to_old: BTreeMap<String, String> = BTreeMap::new();
    let Some(base) = local_base else {
        return blocked_new_to_old;
    };
    if protected_remote_rels.is_empty() || local_new_sha_by_rel.is_empty() {
        return blocked_new_to_old;
    }

    // 1. Direct content-hash match (`local_sha(new_rel) == base_sha(old_rel)`)
    let mut protected_dirs: HashSet<&str> = HashSet::new();
    for old_rel in protected_remote_rels {
        if let Some((old_dir, _)) = old_rel.rsplit_once('/') {
            protected_dirs.insert(old_dir);
        }
        let Some(base_entry) = base.files.get(old_rel) else {
            continue;
        };
        for (new_rel, new_sha) in local_new_sha_by_rel {
            if !base_entry.sha256.is_empty() && new_sha == &base_entry.sha256 {
                blocked_new_to_old
                    .entry(new_rel.clone())
                    .or_insert_with(|| old_rel.clone());
            }
        }
    }

    // 2. Directory-level match: if ANY file under a protected dir moved to `new_dir`,
    // block ALL files in `new_dir` that came from `old_dir` (even if also edited locally!)
    let mut dir_moves: Vec<(String, String)> = Vec::new();
    for (new_rel, old_rel) in &blocked_new_to_old {
        if let Some((old_dir, new_dir)) = infer_dir_rename_pair(old_rel, new_rel) {
            dir_moves.push((old_dir, new_dir));
        }
    }
    // Also detect dir moves from untouched sibling files inside the same protected directory
    for (old_rel, base_entry) in &base.files {
        let Some((old_dir, _)) = old_rel.rsplit_once('/') else {
            continue;
        };
        if !protected_dirs.contains(old_dir) || base_entry.sha256.is_empty() {
            continue;
        }
        for (new_rel, new_sha) in local_new_sha_by_rel {
            if new_sha == &base_entry.sha256 {
                if let Some((od, nd)) = infer_dir_rename_pair(old_rel, new_rel) {
                    dir_moves.push((od, nd));
                }
            }
        }
    }
    for (old_dir, new_dir) in dir_moves {
        let new_prefix = format!("{new_dir}/");
        for new_rel in local_new_sha_by_rel.keys() {
            if let Some(tail) = new_rel.strip_prefix(&new_prefix) {
                let candidate_old = format!("{old_dir}/{tail}");
                if base.files.contains_key(&candidate_old) {
                    blocked_new_to_old
                        .entry(new_rel.clone())
                        .or_insert(candidate_old);
                }
            }
        }
    }

    blocked_new_to_old
}

/// #786 / #787 — Classify push conflicts into rich rename-conflict records (file rename,
/// directory rename, remote file updated under local rename, remote dir updated under local rename).
pub fn analyze_push_rename_conflicts(
    conflict_blocked: &[String],
    remote_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    local_renamed_blocked: &BTreeMap<String, String>,
) -> Vec<RenameConflictInfo> {
    let mut infos: Vec<RenameConflictInfo> = Vec::new();
    let mut seen: HashSet<(String, String, String, String)> = HashSet::new();

    // Case A: Remote renamed a file or directory while local edited the old path
    if let Some(base) = local_base {
        for rel in conflict_blocked {
            if remote_manifest.files.contains_key(rel) {
                continue;
            }
            let Some(base_entry) = base.files.get(rel) else {
                continue;
            };
            if let Some(new_rel) =
                find_remote_rename_target(rel, base_entry, remote_manifest, base)
            {
                if let Some((old_dir, new_dir)) = infer_dir_rename_pair(rel, &new_rel) {
                    // #843 — Deduplicate per `(kind, old_dir, new_dir, affected_file)` so
                    // when multiple files inside the renamed directory were edited locally,
                    // EVERY affected file is classified as `dir_rename` instead of letting
                    // the 2nd..Nth files fall through to a misleading "云端版本较新" row.
                    let key = (
                        "dir_rename".to_string(),
                        old_dir.clone(),
                        new_dir.clone(),
                        rel.clone(),
                    );
                    if seen.insert(key) {
                        infos.push(RenameConflictInfo {
                            kind: "dir_rename".to_string(),
                            old_path: old_dir,
                            new_path: new_dir,
                            affected_file: rel.clone(),
                        });
                    }
                } else {
                    let key = (
                        "file_rename".to_string(),
                        rel.clone(),
                        new_rel.clone(),
                        rel.clone(),
                    );
                    if seen.insert(key) {
                        infos.push(RenameConflictInfo {
                            kind: "file_rename".to_string(),
                            old_path: rel.clone(),
                            new_path: new_rel,
                            affected_file: rel.clone(),
                        });
                    }
                }
            }
        }
    }

    // Case B: Local renamed a file or directory while remote updated the old path
    for (new_rel, old_rel) in local_renamed_blocked {
        if let Some((old_dir, new_dir)) = infer_dir_rename_pair(old_rel, new_rel) {
            let key = (
                "remote_dir_updated".to_string(),
                old_dir.clone(),
                new_dir.clone(),
                old_rel.clone(),
            );
            if seen.insert(key) {
                infos.push(RenameConflictInfo {
                    kind: "remote_dir_updated".to_string(),
                    old_path: old_dir,
                    new_path: new_dir,
                    affected_file: old_rel.clone(),
                });
            }
        } else {
            let key = (
                "remote_file_updated".to_string(),
                old_rel.clone(),
                new_rel.clone(),
                old_rel.clone(),
            );
            if seen.insert(key) {
                infos.push(RenameConflictInfo {
                    kind: "remote_file_updated".to_string(),
                    old_path: old_rel.clone(),
                    new_path: new_rel.clone(),
                    affected_file: old_rel.clone(),
                });
            }
        }
    }

    // Case C (#792 / #797): Both devices independently created the same filename (add/add conflict)
    for rel in conflict_blocked {
        if remote_manifest.files.contains_key(rel)
            && local_base.is_none_or(|b| !b.files.contains_key(rel))
        {
            let key = (
                "same_name_create".to_string(),
                rel.clone(),
                rel.clone(),
                rel.clone(),
            );
            if seen.insert(key) {
                infos.push(RenameConflictInfo {
                    kind: "same_name_create".to_string(),
                    old_path: rel.clone(),
                    new_path: rel.clone(),
                    affected_file: rel.clone(),
                });
            }
        }
    }

    infos
}

/// #706 + #786 + #787 + #797 — Format a clear error message when concurrent multi-device edits,
/// same-name file creation conflicts, or file/directory rename conflicts are detected during push.
fn format_push_conflict_error_detailed(
    conflict_blocked: &[String],
    rename_conflicts: &[RenameConflictInfo],
    uploaded: usize,
) -> String {
    let uploaded_note = if uploaded > 0 {
        format!("（其余 {uploaded} 个无冲突文件已正常上传）")
    } else {
        String::new()
    };
    if !rename_conflicts.is_empty() {
        // #831 — Include EVERY rename/same-name conflict and any additional
        // blocked files (no `.take(4)` truncation) so the scrollable table in
        // SyncConflictGuardModal displays the complete list.
        let mut lines: Vec<String> = Vec::new();
        let mut covered: HashSet<String> = HashSet::new();
        for rc in rename_conflicts {
            covered.insert(rc.old_path.clone());
            covered.insert(rc.new_path.clone());
            if !rc.affected_file.is_empty() {
                covered.insert(rc.affected_file.clone());
            }
            match rc.kind.as_str() {
                "file_rename" => lines.push(format!(
                    "• 冲突类型：文件名修改｜原文件名：{} → 云端新文件名：{}",
                    rc.old_path, rc.new_path
                )),
                "dir_rename" => lines.push(format!(
                    "• 冲突类型：目录更名｜原目录：{} → 云端新目录：{}（涉及本地修改：{}）",
                    rc.old_path, rc.new_path, rc.affected_file
                )),
                "remote_file_updated" => lines.push(format!(
                    "• 冲突类型：文件改名与云端更新冲突｜云端原文件「{}」已有更新，已阻止上传本地改名后的「{}」",
                    rc.old_path, rc.new_path
                )),
                "remote_dir_updated" => lines.push(format!(
                    "• 冲突类型：目录改名与云端更新冲突｜云端本目录「{}」下已有文件更新（{}），已阻止上传本地改名后的目录「{}」",
                    rc.old_path, rc.affected_file, rc.new_path
                )),
                "same_name_create" => lines.push(format!(
                    "• 冲突类型：同名文件冲突｜云端已存在其他设备新建的「{}」，已阻止覆盖",
                    rc.old_path
                )),
                _ => {}
            }
        }
        for blocked in conflict_blocked {
            if !covered.contains(blocked) {
                lines.push(format!(
                    "• 冲突类型：云端版本较新｜云端「{}」已有其他设备的较新更新，已阻止覆盖",
                    blocked
                ));
            }
        }
        return format!(
            "检测到多端并发修改，已阻止覆盖或产生双份重复文件：\n{}\n请先执行「从网盘下载」合并冲突后再上传{uploaded_note}",
            lines.join("\n")
        );
    }
    format_push_conflict_error(conflict_blocked, uploaded)
}

/// #706 / #831 — Format a clear error message when concurrent multi-device edits are
/// detected during push, listing EVERY conflicting file (no `.take(5)` truncation)
/// so the conflict guard table shows the full list with vertical scrolling.
fn format_push_conflict_error(conflict_blocked: &[String], uploaded: usize) -> String {
    let suffix = if conflict_blocked.len() > 1 {
        format!("，共 {} 个文件", conflict_blocked.len())
    } else {
        String::new()
    };
    let uploaded_note = if uploaded > 0 {
        format!("（其余 {uploaded} 个无冲突文件已正常上传）")
    } else {
        String::new()
    };
    format!(
        "检测到多端并发修改，已阻止覆盖云端较新版本：{}{suffix}。请先执行「从网盘下载」合并冲突后再上传{uploaded_note}",
        conflict_blocked.join("、")
    )
}

fn is_conflict_copy_rel(rel_path: &str) -> bool {
    Path::new(rel_path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|name| name.contains(" (冲突副本 "))
        .unwrap_or(false)
}

/// Write a side-by-side conflict copy (`<stem> (冲突副本 <origin> <timestamp>_<sha6>).<ext>`)
/// so multi-device concurrent modifications never silently overwrite each other in the file tree.
pub fn write_conflict_copy_file(
    workspace: &Path,
    local_rel: &str,
    conflicting_bytes: &[u8],
    origin_tag: &str,
) -> Option<String> {
    if conflicting_bytes.is_empty() || is_conflict_copy_rel(local_rel) {
        return None;
    }
    let rel_p = Path::new(local_rel);
    let parent = rel_p.parent();
    let stem = rel_p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("note");
    let ext = rel_p.extension().and_then(|e| e.to_str()).unwrap_or("md");
    let sha6 = &sha256_hex(conflicting_bytes)[..6];
    let ts = now_unix_secs();
    let conflict_filename = if ext.is_empty() {
        format!("{stem} (冲突副本 {origin_tag} {ts}_{sha6})")
    } else {
        format!("{stem} (冲突副本 {origin_tag} {ts}_{sha6}).{ext}")
    };
    let conflict_rel = match parent {
        Some(p) if !p.as_os_str().is_empty() => {
            let p_str = p
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            format!("{p_str}/{conflict_filename}")
        }
        _ => conflict_filename,
    };
    let target = workspace.join(&conflict_rel);
    if let Some(tp) = target.parent() {
        let _ = std::fs::create_dir_all(tp);
    }
    if std::fs::write(&target, conflicting_bytes).is_ok() {
        // #636 / #637 — Record exact conflict copy filename and snapshot directory
        // in both the live sync log stream and the persistent daily log file.
        emit_sync_progress(
            "sync",
            "conflict",
            0,
            0,
            format!(
                "冲突已处理: 原文件={local_rel} | 冲突副本={conflict_rel} | 快照目录={SYNC_VERSIONS_REL}"
            ),
        );
        Some(conflict_rel)
    } else {
        None
    }
}

fn normalize_workspace_rel(workspace: &Path, file_or_rel: &str) -> Option<String> {
    let p = Path::new(file_or_rel);
    if p.is_absolute() {
        if let Ok(stripped) = p.strip_prefix(workspace) {
            let s = stripped
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            if !s.is_empty() {
                return Some(s);
            }
        }
        // Canonicalize parent fallback for macOS /private/var symlinks
        if let (Some(parent), Some(name)) = (p.parent(), p.file_name()) {
            if let (Ok(canon_parent), Ok(canon_ws)) = (parent.canonicalize(), workspace.canonicalize()) {
                let full_canon = canon_parent.join(name);
                if let Ok(stripped) = full_canon.strip_prefix(&canon_ws) {
                    let s = stripped
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                        .join("/");
                    if !s.is_empty() {
                        return Some(s);
                    }
                }
            }
        }
        None
    } else {
        let s = file_or_rel.replace('\\', "/").trim_matches('/').to_string();
        if s.is_empty() { None } else { Some(s) }
    }
}

pub fn save_local_version_snapshot(
    workspace: &Path,
    rel_path: &str,
    content: &[u8],
    label: &str,
    max_versions: usize,
) -> Result<Option<SyncVersionEntry>, String> {
    if content.is_empty() {
        return Ok(None);
    }
    let clean_rel = rel_path.replace('\\', "/").trim_matches('/').to_string();
    if clean_rel.is_empty() {
        return Ok(None);
    }
    let sha = sha256_hex(content);
    let slot_dir = version_slot_dir(workspace, &clean_rel);
    std::fs::create_dir_all(&slot_dir)
        .map_err(|e| format!("创建版本历史目录失败: {e}"))?;

    let index_path = slot_dir.join("index.json");
    let mut entries: Vec<SyncVersionEntry> = if index_path.exists() {
        std::fs::read_to_string(&index_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    // Deduplicate: if any existing snapshot already has identical SHA-256 and same label, or newest has identical SHA-256, skip.
    if entries.first().map(|e| e.sha256.as_str()) == Some(sha.as_str()) {
        return Ok(None);
    }

    let now = now_unix_secs();
    let short_sha = &sha[..8];
    let id = format!("{now}_{short_sha}");
    let snap_path = slot_dir.join(format!("{id}.snap"));
    std::fs::write(&snap_path, content)
        .map_err(|e| format!("写入版本快照失败: {e}"))?;

    let entry = SyncVersionEntry {
        id: id.clone(),
        rel_path: clean_rel,
        sha256: sha,
        size: content.len() as u64,
        created_at: now,
        label: if label.trim().is_empty() {
            "自动保存快照".to_string()
        } else {
            label.trim().to_string()
        },
        device: device_hostname(),
    };
    entries.insert(0, entry.clone());

    let keep = max_versions.max(1);
    while entries.len() > keep {
        if let Some(removed) = entries.pop() {
            let old_snap = slot_dir.join(format!("{}.snap", removed.id));
            let _ = std::fs::remove_file(old_snap);
        }
    }

    let json = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
    std::fs::write(&index_path, json)
        .map_err(|e| format!("更新版本索引失败: {e}"))?;

    Ok(Some(entry))
}

pub fn list_local_version_snapshots(
    workspace: &Path,
    rel_path: &str,
) -> Result<Vec<SyncVersionEntry>, String> {
    let slot_dir = version_slot_dir(workspace, rel_path);
    if !slot_dir.is_dir() {
        return Ok(Vec::new());
    }
    let index_path = slot_dir.join("index.json");
    let mut entries: Vec<SyncVersionEntry> = if index_path.exists() {
        std::fs::read_to_string(&index_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    entries.retain(|e| slot_dir.join(format!("{}.snap", e.id)).exists());

    // Self-healing discovery: include any `.snap` files synced from other devices
    // that were not yet merged into `index.json`.
    let known_ids: HashSet<String> = entries.iter().map(|e| e.id.clone()).collect();
    if let Ok(rd) = std::fs::read_dir(&slot_dir) {
        let clean_rel = rel_path.replace('\\', "/").trim_matches('/').to_string();
        for f in rd.flatten() {
            let fp = f.path();
            let Some(name) = fp.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(stem_id) = name.strip_suffix(".snap") else {
                continue;
            };
            if known_ids.contains(stem_id) {
                continue;
            }
            if let Ok(bytes) = std::fs::read(&fp) {
                let sha = sha256_hex(&bytes);
                let ts = stem_id
                    .split('_')
                    .next()
                    .and_then(|t| t.parse::<i64>().ok())
                    .unwrap_or_else(now_unix_secs);
                entries.push(SyncVersionEntry {
                    id: stem_id.to_string(),
                    rel_path: clean_rel.clone(),
                    sha256: sha,
                    size: bytes.len() as u64,
                    created_at: ts,
                    label: "跨设备同步历史快照".to_string(),
                    device: "remote".to_string(),
                });
            }
        }
    }

    entries.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
    Ok(entries)
}

pub fn read_local_version_snapshot(
    workspace: &Path,
    rel_path: &str,
    version_id: &str,
) -> Result<Vec<u8>, String> {
    let safe_id: String = version_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let slot_dir = version_slot_dir(workspace, rel_path);
    let snap_path = slot_dir.join(format!("{safe_id}.snap"));
    if !snap_path.exists() {
        return Err(format!("未找到历史版本快照: {safe_id}"));
    }
    std::fs::read(&snap_path).map_err(|e| format!("读取历史版本快照失败: {e}"))
}

/// Simple line-based LCS diff between `old_text` (snapshot) and `new_text` (current file).
pub fn compute_snapshot_diff(old_text: &str, new_text: &str, version_id: &str) -> SnapshotDiffResult {
    let old_lines: Vec<&str> = old_text.lines().collect();
    let new_lines: Vec<&str> = new_text.lines().collect();
    let n = old_lines.len();
    let m = new_lines.len();

    let mut diff_lines = Vec::new();
    // Use LCS DP for reasonable line counts, fallback to prefix/suffix diff for huge files
    if n.saturating_mul(m) <= 400_000 {
        let mut dp = vec![vec![0u32; m + 1]; n + 1];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                if old_lines[i] == new_lines[j] {
                    dp[i][j] = dp[i + 1][j + 1] + 1;
                } else {
                    dp[i][j] = dp[i + 1][j].max(dp[i][j + 1]);
                }
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < n && j < m {
            if old_lines[i] == new_lines[j] {
                diff_lines.push(SnapshotDiffLine {
                    kind: "context".into(),
                    text: old_lines[i].to_string(),
                });
                i += 1;
                j += 1;
            } else if dp[i + 1][j] >= dp[i][j + 1] {
                diff_lines.push(SnapshotDiffLine {
                    kind: "remove".into(),
                    text: old_lines[i].to_string(),
                });
                i += 1;
            } else {
                diff_lines.push(SnapshotDiffLine {
                    kind: "add".into(),
                    text: new_lines[j].to_string(),
                });
                j += 1;
            }
        }
        while i < n {
            diff_lines.push(SnapshotDiffLine {
                kind: "remove".into(),
                text: old_lines[i].to_string(),
            });
            i += 1;
        }
        while j < m {
            diff_lines.push(SnapshotDiffLine {
                kind: "add".into(),
                text: new_lines[j].to_string(),
            });
            j += 1;
        }
    } else {
        for l in &old_lines {
            diff_lines.push(SnapshotDiffLine {
                kind: "remove".into(),
                text: (*l).to_string(),
            });
        }
        for l in &new_lines {
            diff_lines.push(SnapshotDiffLine {
                kind: "add".into(),
                text: (*l).to_string(),
            });
        }
    }

    let mut unified = format!("@@ -1,{} +1,{} @@\n", n, m);
    for l in &diff_lines {
        let prefix = match l.kind.as_str() {
            "add" => '+',
            "remove" => '-',
            _ => ' ',
        };
        unified.push(prefix);
        unified.push_str(&l.text);
        unified.push('\n');
    }

    SnapshotDiffResult {
        from_sha: Some(version_id.to_string()),
        to_sha: "working-copy".into(),
        hunks: vec![SnapshotDiffHunk {
            old_start: 1,
            old_lines: n as u32,
            new_start: 1,
            new_lines: m as u32,
            lines: diff_lines,
        }],
        unified,
    }
}

#[tauri::command]
pub async fn sync_save_file_snapshot(
    workspace: String,
    file_path: String,
    label: Option<String>,
    max_versions: Option<usize>,
) -> Result<Option<SyncVersionEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let Some(rel) = normalize_workspace_rel(ws, file_path.trim()) else {
            return Ok(None);
        };
        let full = ws.join(&rel);
        if !full.is_file() {
            return Ok(None);
        }
        let bytes = std::fs::read(&full).map_err(|e| format!("读取文件失败: {e}"))?;
        let lbl = label.unwrap_or_else(|| "保存快照".to_string());
        let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);
        save_local_version_snapshot(ws, &rel, &bytes, &lbl, max_v)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[tauri::command]
pub async fn sync_list_file_versions(
    workspace: String,
    file_path: String,
) -> Result<Vec<SyncVersionEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let Some(rel) = normalize_workspace_rel(ws, file_path.trim()) else {
            return Ok(Vec::new());
        };
        list_local_version_snapshots(ws, &rel)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[tauri::command]
pub async fn sync_get_file_version_diff(
    workspace: String,
    file_path: String,
    version_id: String,
) -> Result<SnapshotDiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let rel = normalize_workspace_rel(ws, file_path.trim())
            .ok_or("文件不在当前工作区目录内")?;
        let snap_bytes = read_local_version_snapshot(ws, &rel, &version_id)?;
        let snap_text = String::from_utf8_lossy(&snap_bytes).into_owned();
        let current_path = ws.join(&rel);
        let current_text = if current_path.exists() {
            std::fs::read_to_string(&current_path).unwrap_or_default()
        } else {
            String::new()
        };
        Ok(compute_snapshot_diff(&snap_text, &current_text, &version_id))
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[tauri::command]
pub async fn sync_restore_file_version(
    workspace: String,
    file_path: String,
    version_id: String,
    max_versions: Option<usize>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let rel = normalize_workspace_rel(ws, file_path.trim())
            .ok_or("文件不在当前工作区目录内")?;
        let snap_bytes = read_local_version_snapshot(ws, &rel, &version_id)?;
        let target = ws.join(&rel);
        let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);
        if target.exists() {
            if let Ok(cur_bytes) = std::fs::read(&target) {
                let _ = save_local_version_snapshot(
                    ws,
                    &rel,
                    &cur_bytes,
                    "版本回滚前自动备份",
                    max_v,
                );
            }
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败: {e}"))?;
        }
        super::watcher::mark_self_write(&target.to_string_lossy());
        std::fs::write(&target, &snap_bytes)
            .map_err(|e| format!("写入恢复文件失败: {e}"))?;
        Ok(String::from_utf8_lossy(&snap_bytes).into_owned())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[tauri::command]
pub async fn sync_prune_file_versions(
    workspace: String,
    file_path: Option<String>,
    keep: usize,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let versions_root = ws.join(SYNC_VERSIONS_REL);
        if !versions_root.is_dir() {
            return Ok(0);
        }
        let keep_count = keep.max(1);
        let mut pruned = 0usize;

        let target_slots: Vec<PathBuf> = if let Some(fp) = file_path {
            if let Some(rel) = normalize_workspace_rel(ws, fp.trim()) {
                vec![version_slot_dir(ws, &rel)]
            } else {
                vec![]
            }
        } else {
            std::fs::read_dir(&versions_root)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect()
        };

        for slot in target_slots {
            let idx_path = slot.join("index.json");
            if !idx_path.is_file() {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&idx_path) {
                if let Ok(mut entries) = serde_json::from_str::<Vec<SyncVersionEntry>>(&raw) {
                    while entries.len() > keep_count {
                        if let Some(old) = entries.pop() {
                            let _ = std::fs::remove_file(slot.join(format!("{}.snap", old.id)));
                            pruned += 1;
                        }
                    }
                    if let Ok(json) = serde_json::to_string_pretty(&entries) {
                        let _ = std::fs::write(&idx_path, json);
                    }
                }
            }
        }
        Ok(pruned)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// #636 — Return `<app_data_dir>/logs` (creating it if needed) so the Help menu
/// can open it in the OS file manager.
#[tauri::command]
pub fn sync_get_log_dir(app: tauri::AppHandle) -> Result<String, String> {
    set_sync_app_handle(&app);
    let dir = resolve_sync_log_dir(&app)?;
    Ok(dir.to_string_lossy().to_string())
}

/// #636 — Zip all `.log` files in `<app_data_dir>/logs` to the user's Desktop
/// (falling back to `<app_data_dir>` if Desktop is unavailable) and return the zip path.
#[tauri::command]
pub async fn sync_export_logs_to_desktop(app: tauri::AppHandle) -> Result<String, String> {
    set_sync_app_handle(&app);
    use tauri::Manager;
    let log_dir = resolve_sync_log_dir(&app)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let desktop_dir = app
        .path()
        .desktop_dir()
        .ok()
        .filter(|d| d.is_dir())
        .or_else(|| SYNC_DATA_DIR_OVERRIDE.get().cloned())
        .or_else(|| app.path().app_data_dir().ok())
        .ok_or_else(|| "failed to resolve desktop or app data dir".to_string())?;
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let desktop_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app data dir: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        let date_tag = chrono::Local::now().format("%Y-%m-%d_%H%M%S").to_string();
        let zip_path = desktop_dir.join(format!("SoloMD-logs-{date_tag}.zip"));
        let file = std::fs::File::create(&zip_path)
            .map_err(|e| format!("failed to create log archive: {e}"))?;
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);

        let mut added = 0usize;
        if let Ok(entries) = std::fs::read_dir(&log_dir) {
            let mut log_files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.extension()
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("log"))
                            .unwrap_or(false)
                })
                .collect();
            log_files.sort();
            for p in log_files {
                if let (Some(name), Ok(bytes)) =
                    (p.file_name().and_then(|n| n.to_str()), std::fs::read(&p))
                {
                    if zip.start_file(name, options).is_ok() && zip.write_all(&bytes).is_ok() {
                        added += 1;
                    }
                }
            }
        }
        if added == 0 {
            let _ = zip.start_file("README.txt", options);
            let _ = zip.write_all(b"No sync log files recorded yet.\n");
        }
        zip.finish()
            .map_err(|e| format!("failed to finalize log archive: {e}"))?;
        Ok(zip_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConflictEntry {
    pub base_rel: String,
    pub conflict_rel: String,
    pub base_exists: bool,
    pub conflict_mtime: u64,
    pub conflict_size: u64,
    pub snapshot_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConflictDiff {
    pub base_rel: String,
    pub conflict_rel: String,
    pub base_text: String,
    pub conflict_text: String,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub hunks: Vec<SnapshotDiffHunk>,
}

fn derive_base_rel_from_conflict(conflict_rel: &str) -> Option<String> {
    let p = Path::new(conflict_rel);
    let fname = p.file_name()?.to_str()?;
    let marker_idx = fname.rfind(" (冲突副本 ")?;
    let after = &fname[marker_idx..];
    let close_idx = after.find(')')?;
    let base_name = format!("{}{}", &fname[..marker_idx], &after[close_idx + 1..]);
    if base_name.is_empty() {
        return None;
    }
    match p.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            let parent_str = parent
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            Some(format!("{parent_str}/{base_name}"))
        }
        _ => Some(base_name),
    }
}

/// #637 — Strictly validate that a relative path stays inside `ws` (no absolute
/// paths, no `..` traversal, and canonicalized path/parent stays under `ws`).
fn resolve_safe_workspace_rel(ws: &Path, rel: &str) -> Result<PathBuf, String> {
    use std::path::Component;
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    let rel_path = Path::new(trimmed);
    if rel_path.is_absolute() {
        return Err("不允许使用绝对路径".to_string());
    }
    let mut clean = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("不允许访问工作区之外的路径".to_string());
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("无效的相对路径".to_string());
    }
    let ws_canon = std::fs::canonicalize(ws).map_err(|e| format!("无效的工作区目录: {e}"))?;
    let joined = ws_canon.join(&clean);
    if joined.exists() {
        let canon = std::fs::canonicalize(&joined).map_err(|e| format!("无法解析目标路径: {e}"))?;
        if !canon.starts_with(&ws_canon) {
            return Err("路径超出工作区范围".to_string());
        }
        return Ok(canon);
    }
    // For not-yet-existing base files, verify the nearest existing ancestor is inside `ws_canon`.
    let mut anc = joined.parent();
    while let Some(a) = anc {
        if a.exists() {
            let a_canon = std::fs::canonicalize(a).map_err(|e| format!("无法解析父目录: {e}"))?;
            if !a_canon.starts_with(&ws_canon) {
                return Err("路径超出工作区范围".to_string());
            }
            break;
        }
        anc = a.parent();
    }
    Ok(joined)
}

fn current_android_primary_storage_root() -> PathBuf {
    #[cfg(target_os = "android")]
    { super::saf_android::primary_external_storage_root() }
    #[cfg(not(target_os = "android"))]
    { PathBuf::from("/storage/emulated/0") }
}

fn remap_secondary_user_path(raw: &str, primary_root: &Path) -> PathBuf {
    let is_secondary = primary_root.to_string_lossy().trim_end_matches('/') != "/storage/emulated/0";
    if is_secondary {
        if let Some(rel) = raw.strip_prefix("/storage/emulated/0/") {
            let remapped = primary_root.join(rel.trim_start_matches('/'));
            if !Path::new(raw).is_dir() && remapped.is_dir() {
                return remapped;
            }
        }
    }
    PathBuf::from(raw)
}

fn resolve_workspace_path_with_primary_root(workspace: &str, primary_root: &Path) -> PathBuf {
    let trimmed = workspace.trim();
    if let Some(rest) = trimmed.strip_prefix("saf:") {
        let decoded = rest.replace("%3A", ":").replace("%3a", ":").replace("%2F", "/").replace("%2f", "/");
        let join_opt = |base: PathBuf, rel: &str| {
            let clean = rel.trim_start_matches('/');
            if clean.is_empty() { base } else { base.join(clean) }
        };
        if let Some(rel) = decoded.strip_prefix("primary:") {
            return join_opt(primary_root.to_path_buf(), rel);
        }
        if let Some(rel) = decoded.strip_prefix("home:") {
            return join_opt(primary_root.join("Documents"), rel);
        }
        if decoded == "downloads" || decoded.starts_with("downloads:") || decoded.starts_with("downloads/") {
            let clean = decoded.trim_start_matches("downloads").trim_start_matches([':', '/']);
            return join_opt(primary_root.join("Download"), clean);
        }
        if let Some(raw) = decoded.strip_prefix("raw:").filter(|r| !r.is_empty()) {
            return remap_secondary_user_path(raw, primary_root);
        }
        if let Some((vol, rel)) = decoded.split_once(':') {
            if !vol.is_empty() && !vol.contains('/') {
                return join_opt(PathBuf::from("/storage").join(vol), rel);
            }
        }
    }
    remap_secondary_user_path(trimmed, primary_root)
}

/// #718 — Resolve a frontend workspace string to a real filesystem `PathBuf`.
/// Maps Android SAF virtual paths (`saf:primary:...`) to the active Android user's
/// primary external storage (`/storage/emulated/<userId>/...`).
fn resolve_workspace_path(workspace: &str) -> PathBuf {
    resolve_workspace_path_with_primary_root(workspace, &current_android_primary_storage_root())
}

fn validate_workspace_dir_with_primary_root(
    workspace: &str,
    default_err: &str,
    primary_root: &Path,
) -> Result<PathBuf, String> {
    let ws = resolve_workspace_path_with_primary_root(workspace, primary_root);
    if ws.is_dir() || std::fs::read_dir(&ws).is_ok() {
        return Ok(ws);
    }
    if workspace.trim().starts_with("saf:") {
        return Err(format!(
            "Android 端云同步需要「所有文件访问」权限才能读写目录 {}，请在系统设置中授予 SoloMD 文件管理权限，或通过本地存储路径重新打开工作区 (Android sync requires All Files Access for {})",
            ws.display(),
            ws.display()
        ));
    }
    Err(default_err.to_string())
}

fn validate_workspace_dir(workspace: &str, default_err: &str) -> Result<PathBuf, String> {
    validate_workspace_dir_with_primary_root(workspace, default_err, &current_android_primary_storage_root())
}

/// #637 — Ensure `<workspace>/.solomd-sync/versions` exists and return its native path.
#[tauri::command]
pub fn sync_ensure_snapshot_dir(workspace: String) -> Result<String, String> {
    let ws = validate_workspace_dir(&workspace, "工作区目录不存在")?;
    let dir = ws.join(SYNC_VERSIONS_REL);
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建快照目录: {e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// #637 — Scan the workspace for sync conflict copies (`* (冲突副本 *).*`) paired
/// with their working copy file and snapshot directory.
#[tauri::command]
pub async fn sync_list_conflicts(workspace: String) -> Result<Vec<SyncConflictEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = resolve_workspace_path(&workspace);
        if !ws.is_dir() {
            return Ok(vec![]);
        }
        let snapshot_dir = ws.join(SYNC_VERSIONS_REL).to_string_lossy().to_string();
        let mut out = Vec::new();
        for entry in walkdir::WalkDir::new(&ws)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                name != ".git" && name != SYNC_META_DIR && name != "node_modules"
            })
            .flatten()
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let Ok(rel_p) = entry.path().strip_prefix(&ws) else {
                continue;
            };
            let rel = rel_p
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            if !is_conflict_copy_rel(&rel) {
                continue;
            }
            let Some(base_rel) = derive_base_rel_from_conflict(&rel) else {
                continue;
            };
            let meta = entry.metadata().ok();
            let conflict_size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let conflict_mtime = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let base_exists = ws.join(&base_rel).is_file();
            out.push(SyncConflictEntry {
                base_rel,
                conflict_rel: rel,
                base_exists,
                conflict_mtime,
                conflict_size,
                snapshot_dir: snapshot_dir.clone(),
            });
        }
        out.sort_by(|a, b| b.conflict_mtime.cmp(&a.conflict_mtime));
        Ok(out)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// #637 — Return both texts and a line-level diff between the working copy and conflict copy.
#[tauri::command]
pub async fn sync_diff_conflict(
    workspace: String,
    base_rel: String,
    conflict_rel: String,
) -> Result<SyncConflictDiff, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        let base_path = resolve_safe_workspace_rel(ws, &base_rel)?;
        let conflict_path = resolve_safe_workspace_rel(ws, &conflict_rel)?;
        if !is_conflict_copy_rel(&conflict_rel) {
            return Err("目标文件不是同步冲突副本".to_string());
        }
        let base_text = if base_path.is_file() {
            std::fs::read_to_string(&base_path).unwrap_or_default()
        } else {
            String::new()
        };
        let conflict_text = std::fs::read_to_string(&conflict_path)
            .map_err(|e| format!("无法读取冲突副本: {e}"))?;
        let diff = compute_snapshot_diff(&base_text, &conflict_text, &conflict_rel);
        let mut added_lines = 0usize;
        let mut removed_lines = 0usize;
        for h in &diff.hunks {
            for ln in &h.lines {
                if ln.kind == "add" {
                    added_lines += 1;
                } else if ln.kind == "remove" || ln.kind == "del" {
                    removed_lines += 1;
                }
            }
        }
        Ok(SyncConflictDiff {
            base_rel,
            conflict_rel,
            base_text,
            conflict_text,
            added_lines,
            removed_lines,
            hunks: diff.hunks,
        })
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// #637 — Resolve a sync conflict copy via `keep_base`, `use_conflict`, or `manual_merge`.
#[tauri::command]
pub async fn sync_resolve_conflict(
    workspace: String,
    base_rel: String,
    conflict_rel: String,
    strategy: String,
    merged_content: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(workspace.trim());
        if !is_conflict_copy_rel(&conflict_rel) {
            return Err("目标文件不是同步冲突副本，拒绝修改或删除".to_string());
        }
        let base_path = resolve_safe_workspace_rel(ws, &base_rel)?;
        let conflict_path = resolve_safe_workspace_rel(ws, &conflict_rel)?;
        if !conflict_path.is_file() {
            return Err("冲突副本文件不存在".to_string());
        }
        match strategy.as_str() {
            "keep_base" => {
                std::fs::remove_file(&conflict_path)
                    .map_err(|e| format!("删除冲突副本失败: {e}"))?;
                append_sync_log(
                    "sync",
                    "resolve",
                    &format!("保留工作副本并删除冲突副本: {conflict_rel}"),
                );
            }
            "use_conflict" => {
                if base_path.is_file() {
                    if let Ok(old_bytes) = std::fs::read(&base_path) {
                        let _ = save_local_version_snapshot(
                            ws,
                            base_rel.trim(),
                            &old_bytes,
                            "before-conflict-replace",
                            DEFAULT_MAX_VERSIONS,
                        );
                    }
                }
                let conflict_bytes = std::fs::read(&conflict_path)
                    .map_err(|e| format!("读取冲突副本失败: {e}"))?;
                if let Some(parent) = base_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                super::watcher::mark_self_write(&base_path.to_string_lossy());
                std::fs::write(&base_path, &conflict_bytes)
                    .map_err(|e| format!("写入工作副本失败: {e}"))?;
                invalidate_local_hash_cache_entry(ws, base_rel.trim());
                std::fs::remove_file(&conflict_path)
                    .map_err(|e| format!("删除冲突副本失败: {e}"))?;
                append_sync_log(
                    "sync",
                    "resolve",
                    &format!("采用冲突副本覆盖工作副本: {base_rel} <- {conflict_rel}"),
                );
            }
            "manual_merge" => {
                let merged = merged_content
                    .ok_or_else(|| "缺少手工合并后的内容".to_string())?;
                if base_path.is_file() {
                    if let Ok(old_bytes) = std::fs::read(&base_path) {
                        let _ = save_local_version_snapshot(
                            ws,
                            base_rel.trim(),
                            &old_bytes,
                            "before-conflict-merge",
                            DEFAULT_MAX_VERSIONS,
                        );
                    }
                }
                if let Some(parent) = base_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                super::watcher::mark_self_write(&base_path.to_string_lossy());
                std::fs::write(&base_path, merged.as_bytes())
                    .map_err(|e| format!("写入合并结果失败: {e}"))?;
                invalidate_local_hash_cache_entry(ws, base_rel.trim());
                std::fs::remove_file(&conflict_path)
                    .map_err(|e| format!("删除冲突副本失败: {e}"))?;
                append_sync_log(
                    "sync",
                    "resolve",
                    &format!("手工合并冲突并删除冲突副本: {base_rel} (已移除 {conflict_rel})"),
                );
            }
            other => return Err(format!("未知的冲突处理策略: {other}")),
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// Auto-detect installed personal cloud drive sync folders on the local computer
/// (Baidu Netdisk, Aliyun Drive, OneDrive, iCloud Drive, Dropbox, Nutstore, Quark Drive).
#[tauri::command]
pub fn cloud_vault_detect_local_dirs() -> Vec<DetectedCloudDir> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let home_dir = std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from));

    let mut candidates: Vec<(String, String, PathBuf)> = Vec::new();

    if let Some(ref h) = home_dir {
        candidates.push(("baidu".into(), "百度网盘同步空间".into(), h.join("BaiduNetdiskWorkspace")));
        candidates.push(("baidu".into(), "百度网盘同步盘".into(), h.join("百度网盘同步空间")));
        candidates.push(("baidu".into(), "百度网盘".into(), h.join("BaiduNetdisk")));
        candidates.push(("onedrive".into(), "OneDrive".into(), h.join("OneDrive")));
        candidates.push(("dropbox".into(), "Dropbox".into(), h.join("Dropbox")));
        candidates.push(("gdrive".into(), "Google Drive".into(), h.join("Google Drive")));
        candidates.push(("gdrive".into(), "Google Drive (My Drive)".into(), h.join("My Drive")));
        candidates.push(("nutstore".into(), "坚果云 (Nutstore)".into(), h.join("Nutstore Files")));
        candidates.push(("nutstore".into(), "我的坚果云".into(), h.join("我的坚果云")));
        candidates.push(("alipan".into(), "阿里云盘".into(), h.join("AliyunDrive")));
        candidates.push(("quark".into(), "夸克网盘".into(), h.join("QuarkDrive")));
        candidates.push(("123pan".into(), "123云盘".into(), h.join("123Pan")));
        candidates.push(("189cloud".into(), "天翼云盘".into(), h.join("天翼云盘")));
        candidates.push(("mega".into(), "MEGA".into(), h.join("MEGA")));
        candidates.push(("pcloud".into(), "pCloud".into(), h.join("pCloud Drive")));
        candidates.push((
            "icloud".into(),
            "iCloud Drive".into(),
            h.join("Library/Mobile Documents/com~apple~CloudDocs"),
        ));

        let cloud_storage = h.join("Library/CloudStorage");
        if let Ok(entries) = std::fs::read_dir(&cloud_storage) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    let lower = name.to_ascii_lowercase();
                    if lower.contains("baidunetdisk") {
                        candidates.push(("baidu".into(), format!("百度网盘 ({name})"), p));
                    } else if lower.contains("onedrive") {
                        candidates.push(("onedrive".into(), format!("OneDrive ({name})"), p));
                    } else if lower.contains("dropbox") {
                        candidates.push(("dropbox".into(), format!("Dropbox ({name})"), p));
                    } else if lower.contains("googledrive") {
                        let my_drive = p.join("My Drive");
                        let cn_drive = p.join("我的云端硬盘");
                        if my_drive.is_dir() {
                            candidates.push(("gdrive".into(), format!("Google Drive ({name})"), my_drive));
                        } else if cn_drive.is_dir() {
                            candidates.push(("gdrive".into(), format!("Google Drive ({name})"), cn_drive));
                        } else {
                            candidates.push(("gdrive".into(), format!("Google Drive ({name})"), p));
                        }
                    } else if lower.contains("aliyundrive") || lower.contains("adrive") {
                        candidates.push(("alipan".into(), format!("阿里云盘 ({name})"), p));
                    }
                }
            }
        }
    }

    // Windows common drive letters for Baidu Netdisk / Aliyun Drive / Nutstore / Google Drive
    for drive in ["C:\\", "D:\\", "E:\\", "F:\\", "G:\\"] {
        let root = PathBuf::from(drive);
        if root.is_dir() {
            candidates.push(("baidu".into(), format!("百度网盘同步空间 ({drive})"), root.join("BaiduNetdiskWorkspace")));
            candidates.push(("baidu".into(), format!("百度网盘下载/同步 ({drive})"), root.join("BaiduNetdiskDownload")));
            candidates.push(("baidu".into(), format!("百度网盘 ({drive})"), root.join("百度网盘同步空间")));
            candidates.push(("alipan".into(), format!("阿里云盘 ({drive})"), root.join("AliyunDrive")));
            candidates.push(("quark".into(), format!("夸克网盘 ({drive})"), root.join("QuarkDrive")));
            candidates.push(("nutstore".into(), format!("我的坚果云 ({drive})"), root.join("我的坚果云")));
            candidates.push(("gdrive".into(), format!("Google Drive ({drive})"), root.join("My Drive")));
            candidates.push(("gdrive".into(), format!("Google Drive ({drive})"), root.join("我的云端硬盘")));
            candidates.push(("123pan".into(), format!("123云盘 ({drive})"), root.join("123云盘")));
            candidates.push(("189cloud".into(), format!("天翼云盘 ({drive})"), root.join("天翼云盘")));
        }
    }

    for (provider, label, base_path) in candidates {
        if base_path.is_dir() {
            let base_str = base_path.to_string_lossy().into_owned();
            if seen.insert(base_str.clone()) {
                let suggested = base_path.join("SoloMD").to_string_lossy().into_owned();
                out.push(DetectedCloudDir {
                    provider,
                    label,
                    base_dir: base_str,
                    suggested_vault_dir: suggested,
                });
            }
        }
    }
    out
}

#[tauri::command]
pub fn cloud_api_build_quick_auth_url(
    provider: String,
    client_id: Option<String>,
) -> Result<QuickAuthInfo, String> {
    let prov = provider.trim().to_ascii_lowercase();
    let custom_cid = client_id.unwrap_or_default().trim().to_string();
    match prov.as_str() {
        "baidu" => {
            let cid = if custom_cid.is_empty() {
                DEFAULT_BAIDU_OAUTH_CLIENT_ID
            } else {
                custom_cid.as_str()
            };
            let auth_url = format!(
                "https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&client_id={}&redirect_uri=oob&scope=basic,netdisk&display=page",
                percent_encode_segment(cid)
            );
            Ok(QuickAuthInfo {
                auth_url,
                instructions: "在打开的百度网盘授权页扫码/确认登录 → 跳转后直接复制浏览器地址栏中的整段网址（或 access_token）→ 粘贴到下方 Token 输入框即可自动识别，无需申请 SecretKey！".into(),
            })
        }
        "alipan" => {
            let cid = if custom_cid.is_empty() {
                DEFAULT_ALIPAN_OAUTH_CLIENT_ID
            } else {
                custom_cid.as_str()
            };
            let auth_url = format!(
                "https://openapi.alipan.com/oauth/authorize?client_id={}&redirect_uri=oob&scope=user:base,file:all:read,file:all:write&response_type=token",
                percent_encode_segment(cid)
            );
            Ok(QuickAuthInfo {
                auth_url,
                instructions: "在打开的阿里云盘授权页面扫码登录 → 授权成功后复制跳转地址栏中的整段网址（或 access_token）→ 粘贴到下方 Token 输入框即可自动提取。".into(),
            })
        }
        "onedrive" => {
            let cid = if custom_cid.is_empty() {
                DEFAULT_ONEDRIVE_OAUTH_CLIENT_ID
            } else {
                custom_cid.as_str()
            };
            let auth_url = format!(
                "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id={}&response_type=token&redirect_uri=https://login.microsoftonline.com/common/oauth2/nativeclient&scope=Files.ReadWrite",
                percent_encode_segment(cid)
            );
            Ok(QuickAuthInfo {
                auth_url,
                instructions: "在浏览器完成微软 OneDrive 账号授权后，复制跳转后地址栏中的整段 URL（含 #access_token=...）粘贴到下方 Token 输入框即可自动提取 Token，或使用下方「设备码扫码登录」。".into(),
            })
        }
        "dropbox" => {
            let cid = if custom_cid.is_empty() {
                DEFAULT_DROPBOX_OAUTH_CLIENT_ID
            } else {
                custom_cid.as_str()
            };
            let auth_url = format!(
                "https://www.dropbox.com/oauth2/authorize?client_id={}&response_type=token&redirect_uri=https://localhost",
                percent_encode_segment(cid)
            );
            Ok(QuickAuthInfo {
                auth_url,
                instructions: "在浏览器完成 Dropbox 授权后，即使 localhost 页面提示无法连接，只需复制浏览器地址栏中的整段 URL（含 #access_token=...）粘贴到下方 Token 输入框即可自动提取 Token！".into(),
            })
        }
        "gdrive" => {
            let cid = if custom_cid.is_empty() {
                DEFAULT_GDRIVE_OAUTH_CLIENT_ID
            } else {
                custom_cid.as_str()
            };
            let auth_url = format!(
                "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri=https://developers.google.com/oauthplayground&response_type=token&scope=https://www.googleapis.com/auth/drive.file",
                percent_encode_segment(cid)
            );
            Ok(QuickAuthInfo {
                auth_url,
                instructions: "在打开的 Google 账号授权页完成授权后，复制跳转地址栏中的整段 URL（含 #access_token=...）粘贴到下方 Token 输入框即可自动识别！".into(),
            })
        }
        other => Err(format!("暂不支持 {other} 免 Key 快捷跳转，请直接粘贴凭证")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudVaultManifest {
    pub version: u8,
    pub salt: String,
    pub kdf: super::crypto::KdfParams,
    pub probe: String,
}

fn create_vault_manifest(passphrase: &str) -> Result<(CloudVaultManifest, [u8; 32]), String> {
    let pass = passphrase.trim();
    if pass.is_empty() {
        return Err("请先设置加密口令 (Encryption passphrase is required)".into());
    }
    let salt = super::crypto::random_bytes(16);
    let kdf = super::crypto::KdfParams::default();
    let key = super::crypto::derive_key(pass, &salt, &kdf)?;
    let probe_bytes = super::crypto::encrypt_bytes(&key, VAULT_PROBE_AAD, VAULT_PROBE_PLAIN)?;
    let manifest = CloudVaultManifest {
        version: 1,
        salt: super::crypto::hex_encode(&salt),
        kdf,
        probe: super::crypto::hex_encode(&probe_bytes),
    };
    Ok((manifest, key))
}

/// #758 / #761 — Process-local cache of derived Argon2id vault keys so repeated
/// pushes/pulls with the same salt/kdf/probe/passphrase don't pay ~200-400ms KDF cost
/// on every single sync.
static VAULT_KEY_CACHE: once_cell::sync::Lazy<Mutex<HashMap<String, [u8; 32]>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));

/// #758 / #761 — Shared pooled HTTP client so consecutive push/pull requests reuse
/// keep-alive TLS connections instead of re-handshaking DNS+TCP+TLS on every sync.
/// Shorter idle timeout + TCP keepalive reduces stale half-open sockets after OS
/// sleep/wake on Windows 10.
static SHARED_HTTP_CLIENT: once_cell::sync::Lazy<Result<reqwest::Client, String>> =
    once_cell::sync::Lazy::new(build_fresh_client);

fn build_fresh_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_keepalive(Some(Duration::from_secs(30)))
        .user_agent("SoloMD-WebDAV/5.0")
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))
}

fn is_retryable_http_status(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500 | 502 | 503 | 504)
}

fn is_retryable_transport_error(err: &reqwest::Error) -> bool {
    err.is_connect() || err.is_timeout() || err.is_request() || err.is_body()
}

async fn refresh_and_backoff(attempt: usize, base_ms: u64, active: &mut reqwest::Client) {
    if let Ok(fresh) = build_fresh_client() {
        *active = fresh;
    }
    let delay = base_ms.saturating_mul(1u64 << attempt.min(4));
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
}

/// Retry idempotent HTTP reads with a fresh client on post-sleep stale sockets or transient 5xx.
async fn send_idempotent_with_retry<F>(
    client: &reqwest::Client,
    max_attempts: usize,
    base_delay_ms: u64,
    mut make_req: F,
) -> Result<reqwest::Response, reqwest::Error>
where
    F: FnMut(&reqwest::Client) -> reqwest::RequestBuilder,
{
    let attempts = max_attempts.max(1);
    let mut active = client.clone();
    for attempt in 0..attempts {
        match make_req(&active).send().await {
            Ok(r) if is_retryable_http_status(r.status().as_u16()) && attempt + 1 < attempts => {
                refresh_and_backoff(attempt, base_delay_ms, &mut active).await;
            }
            Ok(r) => return Ok(r),
            Err(e) if is_retryable_transport_error(&e) && attempt + 1 < attempts => {
                refresh_and_backoff(attempt, base_delay_ms, &mut active).await;
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!("attempts >= 1 guarantees loop returns")
}

/// Retry idempotent JSON reads (sanitizing URLs/tokens in errors and preserving 401 bodies).
async fn send_json_with_retry<F>(
    client: &reqwest::Client,
    max_attempts: usize,
    base_delay_ms: u64,
    mut make_req: F,
) -> Result<(reqwest::StatusCode, serde_json::Value), String>
where
    F: FnMut(&reqwest::Client) -> reqwest::RequestBuilder,
{
    let attempts = max_attempts.max(1);
    let mut active = client.clone();
    for attempt in 0..attempts {
        let resp = match make_req(&active).send().await {
            Ok(r) if is_retryable_http_status(r.status().as_u16()) && attempt + 1 < attempts => {
                refresh_and_backoff(attempt, base_delay_ms, &mut active).await;
                continue;
            }
            Ok(r) => r,
            Err(e) if is_retryable_transport_error(&e) && attempt + 1 < attempts => {
                refresh_and_backoff(attempt, base_delay_ms, &mut active).await;
                continue;
            }
            Err(e) => return Err(sanitize_sync_error_message(&e.to_string())),
        };
        update_network_clock_from_response(&resp);
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Ok((status, resp.json().await.unwrap_or(serde_json::Value::Null)));
        }
        match resp.json::<serde_json::Value>().await {
            Ok(json) => return Ok((status, json)),
            Err(e) => {
                let safe = sanitize_sync_error_message(&e.to_string());
                if status.is_success() && attempt + 1 < attempts {
                    refresh_and_backoff(attempt, base_delay_ms, &mut active).await;
                    continue;
                }
                return Err(format!("HTTP {status} JSON 解析失败: {safe}"));
            }
        }
    }
    unreachable!("attempts >= 1 guarantees loop returns")
}

fn unlock_vault_manifest(
    manifest: &CloudVaultManifest,
    passphrase: &str,
) -> Result<[u8; 32], String> {
    let pass = passphrase.trim();
    if pass.is_empty() {
        return Err("需要输入加密口令才能解密同步 (Encryption passphrase is required)".into());
    }
    let cache_key = format!(
        "{}|{}|{}|{}|{}|{}",
        manifest.salt,
        manifest.kdf.mem_kib,
        manifest.kdf.iterations,
        manifest.kdf.parallelism,
        manifest.probe,
        sha256_hex(pass.as_bytes()),
    );
    if let Ok(guard) = VAULT_KEY_CACHE.lock() {
        if let Some(&cached_key) = guard.get(&cache_key) {
            return Ok(cached_key);
        }
    }
    let salt = super::crypto::hex_decode(&manifest.salt)?;
    let key = super::crypto::derive_key(pass, &salt, &manifest.kdf)?;
    let probe_bytes = super::crypto::hex_decode(&manifest.probe)?;
    let decrypted = super::crypto::decrypt_bytes(&key, VAULT_PROBE_AAD, &probe_bytes)
        .map_err(|_| "加密口令不正确，无法解密该网盘库 (Incorrect encryption passphrase)".to_string())?;
    if decrypted != VAULT_PROBE_PLAIN {
        return Err("加密口令校验失败 (Encryption probe mismatch)".into());
    }
    if let Ok(mut guard) = VAULT_KEY_CACHE.lock() {
        if guard.len() > 32 {
            guard.clear();
        }
        guard.insert(cache_key, key);
    }
    Ok(key)
}

fn build_client() -> Result<reqwest::Client, String> {
    SHARED_HTTP_CLIENT.clone()
}

fn normalize_base_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn normalize_remote_path(remote_path: &str) -> String {
    let trimmed = remote_path.trim().replace('\\', "/");
    let stripped = trimmed.trim_matches('/');
    if stripped.is_empty() {
        String::new()
    } else {
        format!("/{stripped}")
    }
}

fn percent_encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for &b in seg.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

fn encode_rel_segments(rel: &str) -> String {
    rel.split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn build_target_url(base_url: &str, remote_path: &str, rel_path: &str) -> String {
    let base = normalize_base_url(base_url);
    let root = normalize_remote_path(remote_path);
    let root_encoded = if root.is_empty() {
        String::new()
    } else {
        format!("/{}", encode_rel_segments(&root[1..]))
    };
    let rel_encoded = encode_rel_segments(rel_path);
    if rel_encoded.is_empty() {
        format!("{base}{root_encoded}/")
    } else {
        format!("{base}{root_encoded}/{rel_encoded}")
    }
}

async fn ensure_remote_dir(
    client: &reqwest::Client,
    base_url: &str,
    remote_path: &str,
    rel_dir: &str,
    username: &str,
    password: &str,
    created_cache: &mut HashSet<String>,
) -> Result<(), String> {
    let mut parts: Vec<String> = Vec::new();
    let root = normalize_remote_path(remote_path);
    if !root.is_empty() {
        for seg in root.trim_matches('/').split('/') {
            if !seg.is_empty() {
                parts.push(seg.to_string());
            }
        }
    }
    for seg in rel_dir.trim_matches('/').split('/') {
        if !seg.is_empty() && seg != "." {
            parts.push(seg.to_string());
        }
    }

    let base = normalize_base_url(base_url);
    let mut current = String::new();
    for seg in parts {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(&seg);
        if created_cache.contains(&current) {
            continue;
        }
        let encoded = encode_rel_segments(&current);
        let dir_url = format!("{base}/{encoded}/");
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
        let resp = client
            .request(mkcol, &dir_url)
            .basic_auth(username, Some(password))
            .send()
            .await
            .map_err(|e| {
                let raw = format!(
                    "MKCOL {} failed: {}",
                    redact_url_userinfo(&dir_url),
                    format_error_chain(&e)
                );
                sanitize_sync_error_message(&raw)
            })?;
        let code = resp.status().as_u16();
        // 201 Created, 405 Method Not Allowed (already exists), 301/200/409
        if code == 401 || code == 403 {
            return Err(format!("Authentication failed (HTTP {code})"));
        }
        created_cache.insert(current.clone());
    }
    Ok(())
}

/// #903 — Server-side WebDAV `MOVE` for renamed folders or individual files
/// so unchanged content does not need to be re-uploaded.
///
/// Returns:
/// - `Ok(true)` when the server accepted the `MOVE` (2xx: 201 Created / 204 No Content / 200 OK).
/// - `Ok(false)` when the server does not support `MOVE` or rejects this move
///   (e.g. 404/405/409/412/501/502/503 or transport failure), letting the caller
///   fall back cleanly to standard `PUT` upload.
/// - `Err(...)` on authentication errors (`401`/`403`).
async fn webdav_move_item(
    client: &reqwest::Client,
    base_url: &str,
    remote_path: &str,
    from_rel: &str,
    to_rel: &str,
    is_dir: bool,
    username: &str,
    password: &str,
) -> Result<bool, String> {
    let mut src_url = build_target_url(base_url, remote_path, from_rel);
    let mut dst_url = build_target_url(base_url, remote_path, to_rel);
    if is_dir {
        if !src_url.ends_with('/') {
            src_url.push('/');
        }
        if !dst_url.ends_with('/') {
            dst_url.push('/');
        }
    }
    if src_url == dst_url {
        return Ok(false);
    }
    let move_method = Method::from_bytes(b"MOVE").map_err(|e| e.to_string())?;
    let resp = match client
        .request(move_method, &src_url)
        .basic_auth(username, Some(password))
        .header("Destination", &dst_url)
        // Overwrite: F prevents RFC 4918 destructive overwrite of untracked remote dirs/files;
        // HTTP 412 falls back safely to standard PUT upload.
        .header("Overwrite", "F")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            append_sync_log(
                "webdav",
                "push",
                &format!("⚠️ WebDAV MOVE {from_rel} ➜ {to_rel} 请求异常（将回退为常规上传）: {e}"),
            );
            return Ok(false);
        }
    };
    let code = resp.status().as_u16();
    if code == 401 || code == 403 {
        return Err(format!(
            "Authentication failed during MOVE {from_rel} -> {to_rel} (HTTP {code})"
        ));
    }
    if (200..300).contains(&code) {
        return Ok(true);
    }
    append_sync_log(
        "webdav",
        "push",
        &format!("⚠️ WebDAV MOVE {from_rel} ➜ {to_rel} 返回 HTTP {code}，回退为常规上传"),
    );
    Ok(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WebdavDirMovePlan {
    old_dir: String,
    new_dir: String,
    /// `(old_rel, new_rel)` pairs whose SHA-256 is unchanged and can skip `PUT`.
    unchanged_files: Vec<(String, String)>,
    /// `old_rel` entries inside `old_dir/` (offline-deleted OR historically tombstoned)
    /// that must be `DELETE`d and tombstoned at their post-MOVE location under `new_dir/`
    /// so no zombie file can ever resurrect on pull.
    deleted_inside: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WebdavFileMovePlan {
    old_rel: String,
    new_rel: String,
    old_remote_rel: String,
    new_remote_rel: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct WebdavPushMovePlan {
    dir_moves: Vec<WebdavDirMovePlan>,
    file_moves: Vec<WebdavFileMovePlan>,
}

/// #903 — Plan safe server-side WebDAV `MOVE` operations before uploading new
/// local files on push:
/// 1. Folder-level `MOVE`: detects renamed folders where no local files remain
///    under `old_dir/`, no remote file under `old_dir/` was modified by another
///    device, no unrelated remote file already occupies `new_dir/`, and at least
///    one file shares an identical SHA-256 at the same relative subpath.
///    Unchanged files inside the renamed folder skip `PUT` completely; modified
///    or newly-added files inside `new_dir/` are still uploaded normally.
/// 2. Individual file `MOVE`: remaining vanished remote files matched 1-to-1 by
///    identical SHA-256 to newly-added local files move server-side instead of
///    re-uploading.
/// 3. Encrypted mode (`use_encryption == true`) intentionally returns an empty
///    plan because XChaCha20-Poly1305 AEAD binds `local_rel` as AAD + nonce input;
///    encrypted renames must re-encrypt under the new path.
fn plan_webdav_push_moves(
    local_entries: &[(String, String)],
    folder_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    local_renamed_blocked: &BTreeMap<String, String>,
    cat_files: bool,
    use_encryption: bool,
    this_client_id: &str,
) -> WebdavPushMovePlan {
    plan_cloud_push_moves(
        local_entries,
        folder_manifest,
        local_base,
        local_renamed_blocked,
        cat_files,
        use_encryption,
        this_client_id,
        false,
    )
}

/// #924 — Preserve the original pre-rename `local_rel` AEAD AAD across one or
/// more chained server-side `.enc` moves without re-encrypting.
fn resolve_moved_crypto_aad(
    old_entry: &SyncFileManifestEntry,
    encrypted: bool,
) -> Option<String> {
    if !encrypted {
        return None;
    }
    Some(
        old_entry
            .crypto_aad_rel
            .clone()
            .unwrap_or_else(|| old_entry.local_rel.clone()),
    )
}

/// #924 — Decrypt a cloud `.enc` payload trying preserved `crypto_aad_rel`
/// first, then `local_rel`, then the un-suffixed remote relative path.
fn decrypt_cloud_enc_bytes(
    key: &[u8; 32],
    local_rel: &str,
    rel_from_ws: &str,
    manifest_aad: Option<&str>,
    raw_bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let first_aad = manifest_aad.unwrap_or(local_rel);
    super::crypto::decrypt_bytes(key, first_aad, raw_bytes)
        .or_else(|_| super::crypto::decrypt_bytes(key, local_rel, raw_bytes))
        .or_else(|_| {
            let s = rel_from_ws.strip_suffix(".enc").unwrap_or(rel_from_ws);
            super::crypto::decrypt_bytes(key, s, raw_bytes)
        })
}

/// #903 / #924 — Plan safe server-side MOVE/rename operations before uploading.
/// When `allow_encrypted` is true (Baidu Netdisk), unchanged encrypted `.enc`
/// files are also moved server-side and their original AEAD AAD path is
/// preserved in `SyncFileManifestEntry::crypto_aad_rel`.
fn plan_cloud_push_moves(
    local_entries: &[(String, String)],
    folder_manifest: &SyncFolderManifest,
    local_base: Option<&SyncFolderManifest>,
    local_renamed_blocked: &BTreeMap<String, String>,
    cat_files: bool,
    use_encryption: bool,
    this_client_id: &str,
    allow_encrypted: bool,
) -> WebdavPushMovePlan {
    let mut plan = WebdavPushMovePlan::default();
    if (use_encryption && !allow_encrypted) || folder_manifest.files.is_empty() {
        return plan;
    }

    let local_sha_by_rel: HashMap<&str, &str> = local_entries
        .iter()
        .map(|(rel, sha)| (rel.as_str(), sha.as_str()))
        .collect();

    // Remote files that vanished locally and are safe to delete/move (not modified remotely by another device).
    let mut safe_vanished: BTreeMap<String, &SyncFileManifestEntry> = BTreeMap::new();
    let mut protected_vanished: HashSet<String> = HashSet::new();
    for (rem_rel, rem_entry) in &folder_manifest.files {
        if local_sha_by_rel.contains_key(rem_rel.as_str()) {
            continue;
        }
        if is_sync_tree_meta(Path::new(rem_rel))
            || (rem_entry.encrypted != use_encryption)
            || (rem_entry.encrypted && !allow_encrypted)
        {
            protected_vanished.insert(rem_rel.clone());
            continue;
        }
        let disp = classify_missing_local_on_push(local_base, rem_rel, rem_entry, this_client_id);
        if matches!(disp, MissingLocalDisposition::SafeDelete) {
            safe_vanished.insert(rem_rel.clone(), rem_entry);
        } else {
            protected_vanished.insert(rem_rel.clone());
        }
    }

    // Newly-added local files eligible for upload (absent from remote manifest, not conflict-blocked, not remotely deleted).
    let mut candidate_new: BTreeMap<String, String> = BTreeMap::new();
    for (rel, sha) in local_entries {
        if folder_manifest.files.contains_key(rel)
            || local_renamed_blocked.contains_key(rel)
            || is_sync_tree_meta(Path::new(rel))
        {
            continue;
        }
        let base_sha = local_base
            .as_ref()
            .and_then(|b| b.files.get(rel))
            .map(|e| e.sha256.as_str());
        if matches!(
            classify_absent_from_remote_on_push_with_tombstone(
                true,
                rel,
                sha,
                base_sha,
                folder_manifest.tombstones.get(rel),
                this_client_id,
            ),
            AbsentFromRemoteDisposition::UploadNew
        ) {
            candidate_new.insert(rel.clone(), sha.clone());
        }
    }

    if safe_vanished.is_empty() || candidate_new.is_empty() {
        return plan;
    }

    let mut claimed_old: HashSet<String> = HashSet::new();
    let mut claimed_new: HashSet<String> = HashSet::new();

    // Step 1: Folder-level MOVE detection (#903 / #934).
    // Even when `cat_files` (Baidu categorized mode) is enabled, `map_categorized_rel_path`
    // only relocates root-level loose files (paths without `/`); every subfolder mirrors its
    // exact local relative path, so renamed subdirectories can be moved in 1 server-side call
    // as long as we avoid the 3 virtual root category directories.
    {
        let is_reserved_category_dir = |dir: &str| -> bool {
            if !cat_files {
                return false;
            }
            matches!(dir, "笔记文档" | "图片素材" | "文献附件")
                || dir.starts_with("笔记文档/")
                || dir.starts_with("图片素材/")
                || dir.starts_with("文献附件/")
        };
        let mut candidate_dir_pairs: HashSet<(String, String)> = HashSet::new();
        for (old_rel, old_entry) in &safe_vanished {
            for (new_rel, new_sha) in &candidate_new {
                if old_entry.sha256 == *new_sha {
                    if let Some((old_dir, new_dir)) = infer_dir_rename_pair(old_rel, new_rel) {
                        candidate_dir_pairs.insert((old_dir, new_dir));
                    }
                }
            }
        }

        // Validate candidate directory pairs (shortest/outermost first so outer renames subsume inner ones).
        let mut sorted_pairs: Vec<(String, String)> = candidate_dir_pairs.into_iter().collect();
        sorted_pairs.sort_by(|a, b| {
            a.0.matches('/')
                .count()
                .cmp(&b.0.matches('/').count())
                .then_with(|| a.0.len().cmp(&b.0.len()))
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.1.cmp(&b.1))
        });

        let mut accepted_old_dirs: Vec<String> = Vec::new();
        let mut accepted_new_dirs: Vec<String> = Vec::new();

        for (old_dir, new_dir) in sorted_pairs {
            if old_dir.is_empty()
                || new_dir.is_empty()
                || old_dir == new_dir
                || is_reserved_category_dir(&old_dir)
                || is_reserved_category_dir(&new_dir)
            {
                continue;
            }
            let old_prefix = format!("{old_dir}/");
            let new_prefix = format!("{new_dir}/");
            // RFC 4918: cannot MOVE a directory into its own descendant or ancestor.
            if new_dir.starts_with(&old_prefix) || old_dir.starts_with(&new_prefix) {
                continue;
            }
            // Skip if already covered by an outer accepted directory move or overlapping destination.
            if accepted_old_dirs.iter().any(|d| {
                old_dir == *d
                    || old_dir.starts_with(&format!("{d}/"))
                    || d.starts_with(&old_prefix)
            }) {
                continue;
            }
            if accepted_new_dirs.iter().any(|d| {
                new_dir == *d
                    || new_dir.starts_with(&format!("{d}/"))
                    || d.starts_with(&new_prefix)
            }) {
                continue;
            }
            // 1) No surviving local file may still exist under old_dir/.
            if local_sha_by_rel.keys().any(|r| r.starts_with(&old_prefix)) {
                continue;
            }
            // 2) No protected / remote-modified / encrypted file may exist under old_dir/.
            if protected_vanished.iter().any(|r| r.starts_with(&old_prefix)) {
                continue;
            }
            // 3) No existing remote file or tracked dir may already occupy new_dir/.
            if folder_manifest.files.keys().any(|r| r.starts_with(&new_prefix))
                || folder_manifest
                    .dirs
                    .iter()
                    .any(|d| d == &new_dir || d.starts_with(&new_prefix))
            {
                continue;
            }

            let mut unchanged_files: Vec<(String, String)> = Vec::new();
            let mut deleted_inside: Vec<String> = Vec::new();
            let mut old_under_dir: Vec<(String, &SyncFileManifestEntry)> = safe_vanished
                .iter()
                .filter(|(r, _)| r.starts_with(&old_prefix))
                .map(|(r, e)| (r.clone(), *e))
                .collect();
            old_under_dir.sort_by(|a, b| a.0.cmp(&b.0));

            let mut layout_mismatch = false;
            for (old_rel, old_entry) in &old_under_dir {
                // Ensure the remote object actually lives at old_rel (or old_rel.enc when encrypted).
                let expected_old_cat = map_categorized_rel_path(old_rel, cat_files);
                let expected_old_remote = if use_encryption {
                    format!("{expected_old_cat}.enc")
                } else {
                    expected_old_cat
                };
                if old_entry.remote_rel != expected_old_remote {
                    layout_mismatch = true;
                    break;
                }
                let sub = &old_rel[old_prefix.len()..];
                let mapped_new = format!("{new_prefix}{sub}");
                if let Some(new_sha) = candidate_new.get(&mapped_new) {
                    if *new_sha == old_entry.sha256 {
                        unchanged_files.push((old_rel.clone(), mapped_new));
                    }
                    // else: file at mapped_new was modified locally while offline -> folder MOVE
                    // brings the directory over and the upload loop overwrites only this file!
                } else if local_sha_by_rel.contains_key(mapped_new.as_str()) {
                    // `mapped_new` exists locally but was excluded from `candidate_new`
                    // (e.g. conflict-blocked or remotely removed): abort folder MOVE so we
                    // never physically move an untracked/conflicting object onto WebDAV.
                    layout_mismatch = true;
                    break;
                } else {
                    deleted_inside.push(old_rel.clone());
                }
            }
            if layout_mismatch || unchanged_files.is_empty() {
                continue;
            }

            // Include historically tombstoned entries under `old_dir/` so they are
            // deleted + re-tombstoned under `new_dir/` and can never resurrect on pull.
            for tomb_rel in folder_manifest.tombstones.keys() {
                if tomb_rel.starts_with(&old_prefix) {
                    let sub = &tomb_rel[old_prefix.len()..];
                    let mapped_new = format!("{new_prefix}{sub}");
                    if !local_sha_by_rel.contains_key(mapped_new.as_str())
                        && !deleted_inside.contains(tomb_rel)
                    {
                        deleted_inside.push(tomb_rel.clone());
                    }
                }
            }
            deleted_inside.sort();

            for (old_rel, _) in &old_under_dir {
                claimed_old.insert(old_rel.clone());
            }
            for (_, new_rel) in &unchanged_files {
                claimed_new.insert(new_rel.clone());
            }
            accepted_old_dirs.push(old_dir.clone());
            accepted_new_dirs.push(new_dir.clone());
            plan.dir_moves.push(WebdavDirMovePlan {
                old_dir,
                new_dir,
                unchanged_files,
                deleted_inside,
            });
        }
    }

    // Step 2: Individual file MOVE for remaining 1-to-1 SHA-256 matches.
    let occupied_remote_rels: HashSet<&str> = folder_manifest
        .files
        .values()
        .map(|e| e.remote_rel.as_str())
        .collect();
    let mut new_by_sha: HashMap<&str, Vec<&String>> = HashMap::new();
    for (new_rel, sha) in &candidate_new {
        if claimed_new.contains(new_rel) || sha.is_empty() {
            continue;
        }
        new_by_sha.entry(sha.as_str()).or_default().push(new_rel);
    }

    for (old_rel, old_entry) in &safe_vanished {
        if claimed_old.contains(old_rel) || old_entry.sha256.is_empty() {
            continue;
        }
        let Some(cands) = new_by_sha.get(old_entry.sha256.as_str()) else {
            continue;
        };
        let old_leaf = old_rel.rsplit('/').next().unwrap_or(old_rel.as_str());
        let old_parent = old_rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let mut avail: Vec<&String> = cands
            .iter()
            .copied()
            .filter(|c| !claimed_new.contains(*c))
            .collect();
        avail.sort();
        let chosen = avail
            .iter()
            .copied()
            .find(|c| c.rsplit('/').next().unwrap_or(c.as_str()) == old_leaf)
            .or_else(|| {
                avail
                    .iter()
                    .copied()
                    .find(|c| c.rsplit_once('/').map(|(p, _)| p).unwrap_or("") == old_parent)
            })
            .or_else(|| avail.first().copied());
        if let Some(new_rel) = chosen {
            let new_cat_rel = map_categorized_rel_path(new_rel, cat_files);
            let new_remote_rel = if use_encryption {
                format!("{new_cat_rel}.enc")
            } else {
                new_cat_rel
            };
            if old_entry.remote_rel != new_remote_rel
                && !occupied_remote_rels.contains(new_remote_rel.as_str())
            {
                claimed_old.insert(old_rel.clone());
                claimed_new.insert(new_rel.clone());
                plan.file_moves.push(WebdavFileMovePlan {
                    old_rel: old_rel.clone(),
                    new_rel: new_rel.clone(),
                    old_remote_rel: old_entry.remote_rel.clone(),
                    new_remote_rel,
                });
            }
        }
    }

    plan
}

/// #675 — Sync `.solomd/order.json` and `.solomd/sort.json` across devices so
/// file-tree manual order and sort mode remain identical after cloud sync.
fn is_sync_tree_meta(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if name != "order.json" && name != "sort.json" && name != "sync-journal.log" {
        return false;
    }
    path.parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some(".solomd")
}

fn should_skip_dir(name: &str) -> bool {
    if name == ".solomd" {
        return false;
    }
    name.starts_with('.')
        || name == "node_modules"
        || name == "target"
        || name == "dist"
}

fn is_attachment_dir_component(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "_assets"
        || lower.ends_with(".assets")
        || lower == "assets"
        || lower == "attachments"
        || lower == "attachment"
        || name == "附件"
}

fn is_excluded_local_artifact_ext(ext_lower: &str) -> bool {
    matches!(
        ext_lower,
        "lnk" | "url" | "tmp" | "temp" | "bak" | "swp" | "swo" | "part" | "crdownload"
            | "download" | "lock" | "lck" | "pid" | "orig" | "rej"
            | "db-wal" | "db-shm" | "db-journal" | "sqlite-wal" | "sqlite-shm" | "sqlite-journal"
    )
}

fn is_workspace_relative_path(path: &Path) -> bool {
    use std::path::Component;
    let mut saw_normal = false;
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                // On Unix, Windows drive-prefixed (`C:/...`, `C:foo/...`) and
                // backslash-rooted / UNC (`\Users\...`, `\\server\...`) paths parse
                // their first segment as `Component::Normal` rather than `Prefix`/`RootDir`.
                if !saw_normal {
                    let b = seg.as_encoded_bytes();
                    let is_drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
                    let is_backslash_rooted = b.starts_with(b"\\");
                    if is_drive || is_backslash_rooted {
                        return false;
                    }
                }
                saw_normal = true;
            }
            // On Windows, rooted paths (`/Users/...`, `\Users\...`) and drive-relative
            // paths (`C:assets\...`) still report `is_relative() == true`.
            Component::Prefix(_) | Component::RootDir | Component::ParentDir => return false,
        }
    }
    saw_normal
}

fn should_sync_file(path: &Path) -> bool {
    if is_sync_tree_meta(path) {
        return true;
    }
    // Never sync arbitrary files inside `.solomd/` other than the allowlisted tree meta files above.
    if path.components().any(|c| c.as_os_str() == ".solomd") {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if name.starts_with('.')
        || name.starts_with("~$")
        || name.ends_with('~')
        || name.eq_ignore_ascii_case("Thumbs.db")
        || name == ".DS_Store"
        || name.eq_ignore_ascii_case("desktop.ini")
        || name.contains(" (冲突副本 ")
    {
        return false;
    }
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let ext_lower = ext.to_ascii_lowercase();
    if is_excluded_local_artifact_ext(&ext_lower) {
        return false;
    }
    // Sync any non-artifact file inside a workspace-relative attachment folder.
    if is_workspace_relative_path(path)
        && path.parent().is_some_and(|p| {
            p.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::Normal(s)
                        if s.to_str().is_some_and(is_attachment_dir_component)
                )
            })
        })
    {
        return true;
    }
    matches!(
        ext_lower.as_str(),
        "md" | "markdown" | "mdown" | "mkd" | "txt" | "rtf" | "org" | "rst" | "adoc" | "tex" | "latex" | "bib" | "csl" | "csv" | "tsv"
            | "json" | "jsonc" | "jsonl" | "yaml" | "yml" | "toml" | "xml" | "html" | "htm" | "css" | "scss" | "less" | "ini" | "conf" | "cfg" | "log" | "opml" | "mm" | "ics" | "vcf" | "eml" | "msg" | "base" | "canvas"
            | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "tif" | "tiff" | "avif" | "heic" | "heif" | "apng" | "jfif" | "psd" | "ai" | "eps"
            | "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp" | "wps" | "et" | "dps" | "pages" | "numbers" | "key" | "epub" | "mobi" | "azw3" | "djvu" | "chm"
            | "xmind" | "drawio" | "dio" | "excalidraw" | "tldraw" | "vsdx" | "vsd" | "mdz" | "textpack" | "textbundle" | "km" | "mmap" | "mind"
            | "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst"
            | "mp3" | "wav" | "m4a" | "ogg" | "oga" | "flac" | "aac" | "wma" | "opus" | "amr" | "mp4" | "mov" | "webm" | "mkv" | "avi" | "m4v" | "wmv" | "flv" | "3gp"
            | "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py" | "rs" | "go" | "java" | "kt" | "swift" | "c" | "cc" | "cpp" | "h" | "hpp" | "cs" | "rb" | "php" | "lua" | "r" | "sql" | "sh" | "bash" | "zsh" | "ps1" | "bat" | "cmd" | "vue" | "svelte" | "dart" | "scala" | "pl" | "m"
    )
}

fn collect_local_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            if should_skip_dir(name) {
                continue;
            }
            collect_local_files(root, &path, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                if !should_sync_file(rel) {
                    continue;
                }
                let rel_str = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if !rel_str.is_empty() {
                    out.push((rel_str, path));
                }
            }
        }
    }
}

/// #760 — Recursively collect all user directories (1st-level + nested subdirectories,
/// including empty folders) excluding `.solomd`, `.solomd-sync`, and hidden/ignored dirs.
fn collect_local_dirs(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            if name == ".solomd" || name == SYNC_META_DIR || should_skip_dir(name) {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if !rel_str.is_empty() {
                    out.push(rel_str);
                }
            }
            collect_local_dirs(root, &path, out);
        }
    }
}

/// Case-insensitive natural string comparator ("2" before "10"), matching
/// `Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })` in `tree-sort.ts`.
fn natural_cmp_name(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                while let Some(&c) = ai.peek() {
                    if c.is_ascii_digit() {
                        an.push(c);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut bn = String::new();
                while let Some(&c) = bi.peek() {
                    if c.is_ascii_digit() {
                        bn.push(c);
                        bi.next();
                    } else {
                        break;
                    }
                }
                let at = an.trim_start_matches('0');
                let bt = bn.trim_start_matches('0');
                let ord = at.len().cmp(&bt.len()).then_with(|| at.cmp(bt)).then_with(|| an.len().cmp(&bn.len()));
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
            (Some(ac), Some(bc)) => {
                ai.next();
                bi.next();
                let ord = ac.to_lowercase().cmp(bc.to_lowercase());
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

/// #765 — When the workspace uses `manual` tree ordering (either `.solomd/sort.json`
/// specifies `"mode": "manual"` or `.solomd/order.json` exists), snapshot the exact
/// visible order of EVERY folder recursively (root `""`, 1st-level, 2nd-level, and
/// all nested subdirectories + their files) into `.solomd/order.json` before push.
///
/// Why: `FileTree.vue` only wrote `.solomd/order.json` for folders the user manually
/// dragged, leaving 2nd-level+ subfolders unrecorded so `byManual` fell back to OS
/// `created` timestamps — which get scrambled when Computer B downloads files in
/// cloud listing order. Only rewrites `.solomd/order.json` when the snapshot differs.
pub fn snapshot_workspace_tree_order_for_push(workspace: &Path) -> bool {
    let solomd_dir = workspace.join(".solomd");
    let order_path = solomd_dir.join("order.json");
    let sort_path = solomd_dir.join("sort.json");

    let sort_mode: Option<String> = std::fs::read_to_string(&sort_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(|s| s.to_string()));

    let order_exists = order_path.is_file();
    let is_manual = match sort_mode.as_deref() {
        Some("manual") => true,
        Some(_) => false,
        None => order_exists,
    };
    if !is_manual {
        return false;
    }

    let existing_raw = std::fs::read_to_string(&order_path).ok();
    let mut existing: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(ref raw) = existing_raw {
        if let Ok(parsed) = serde_json::from_str::<BTreeMap<String, Vec<String>>>(raw) {
            for (k, v) in parsed {
                let norm = k.replace('\\', "/").trim_matches('/').to_string();
                existing.insert(norm, v);
            }
        }
    }

    let mut folder_paths: Vec<(String, PathBuf)> = vec![(String::new(), workspace.to_path_buf())];
    let mut subdirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut subdirs);
    subdirs.sort();
    for rel in subdirs {
        folder_paths.push((rel.clone(), workspace.join(&rel)));
    }

    let mut next_order: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (rel_key, abs_dir) in folder_paths {
        let Ok(rd) = std::fs::read_dir(&abs_dir) else {
            continue;
        };
        let mut dirs: Vec<(String, Option<u64>)> = Vec::new();
        let mut files: Vec<(String, Option<u64>)> = Vec::new();
        for entry in rd.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') || name == "Thumbs.db" || name == ".DS_Store" {
                continue;
            }
            let is_dir = path.is_dir();
            if is_dir && (should_skip_dir(name) || name == "_assets" || name.ends_with(".assets")) {
                continue;
            }
            // #916 — Match `commands.rs::entry_times` precision (epoch ms, falling back to
            // modified time) so tie-breaking matches FileTree.vue `byManual` identically.
            let created_ms = entry.metadata().ok().and_then(|m| {
                let to_ms = |r: std::io::Result<std::time::SystemTime>| {
                    r.ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                };
                to_ms(m.created()).or_else(|| to_ms(m.modified()))
            });
            if is_dir {
                dirs.push((name.to_string(), created_ms));
            } else {
                files.push((name.to_string(), created_ms));
            }
        }
        const MAX_GHOST_ORDER_ENTRIES_PER_DIR: usize = 64;
        if dirs.is_empty() && files.is_empty() {
            // #916 — When an existing folder becomes temporarily empty (e.g. user deleted
            // all its subfolders and is about to paste regenerated ones), preserve its
            // previous order entries as bounded deduplicated ghost ranks instead of wiping
            // the folder key.
            if let Some(prev_list) = existing.get(&rel_key) {
                let mut seen_kept: HashSet<String> = HashSet::new();
                let mut kept: Vec<String> = Vec::new();
                for n in prev_list {
                    if !n.is_empty() && seen_kept.insert(n.clone()) {
                        kept.push(n.clone());
                        if kept.len() >= MAX_GHOST_ORDER_ENTRIES_PER_DIR {
                            break;
                        }
                    }
                }
                if !kept.is_empty() {
                    next_order.insert(rel_key, kept);
                }
            }
            continue;
        }
        let rank: HashMap<&str, usize> = existing
            .get(&rel_key)
            .map(|list| list.iter().enumerate().map(|(i, n)| (n.as_str(), i)).collect())
            .unwrap_or_default();
        let sort_group = |group: &mut Vec<(String, Option<u64>)>| {
            if rank.is_empty() || !group.iter().any(|(n, _)| rank.contains_key(n.as_str())) {
                // #916 + #865 — Match `tree-sort.ts` `byManual`: when a folder has no
                // explicit manual order matching any live item in this group (including
                // ghost-only history), sort deterministically by natural name rather
                // than OS/NTFS creation timestamps (which scramble batch copies).
                group.sort_by(|(na, _), (nb, _)| natural_cmp_name(na, nb));
                return;
            }
            group.sort_by(|(na, ta), (nb, tb)| {
                match (rank.get(na.as_str()), rank.get(nb.as_str())) {
                    (Some(ra), Some(rb)) => ra.cmp(rb),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => match (ta, tb) {
                        (Some(a), Some(b)) => a.cmp(b).then_with(|| natural_cmp_name(na, nb)),
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => natural_cmp_name(na, nb),
                    },
                }
            });
        };
        sort_group(&mut dirs);
        sort_group(&mut files);
        let mut combined: Vec<String> = Vec::with_capacity(dirs.len() + files.len());
        combined.extend(dirs.into_iter().map(|(n, _)| n));
        combined.extend(files.into_iter().map(|(n, _)| n));
        // #916 — Keep bounded "ghost" entries (names listed before but currently absent,
        // e.g. a folder deleted and about to be recreated) at their previous relative
        // position so a mid-way push doesn't forget their manual rank, capped to avoid
        // unbounded growth across long-lived vaults.
        if let Some(prev_list) = existing.get(&rel_key) {
            let present: HashSet<String> = combined.iter().cloned().collect();
            let mut seen_in_combined: HashSet<String> = present.clone();
            let mut ghost_count = 0usize;
            let mut anchor: Option<String> = None;
            for name in prev_list {
                if present.contains(name) {
                    anchor = Some(name.clone());
                } else if !name.is_empty()
                    && ghost_count < MAX_GHOST_ORDER_ENTRIES_PER_DIR
                    && seen_in_combined.insert(name.clone())
                {
                    let at = anchor
                        .as_ref()
                        .and_then(|a| combined.iter().position(|n| n == a))
                        .map(|p| p + 1)
                        .unwrap_or(0);
                    combined.insert(at, name.clone());
                    anchor = Some(name.clone());
                    ghost_count += 1;
                }
            }
        }
        next_order.insert(rel_key, combined);
    }

    let mut wrote = false;
    if next_order != existing {
        let _ = std::fs::create_dir_all(&solomd_dir);
        if let Ok(mut json) = serde_json::to_string_pretty(&next_order) {
            json.push('\n');
            if std::fs::write(&order_path, json).is_ok() {
                wrote = true;
            }
        }
    }
    if sort_mode.is_none() && !next_order.is_empty() {
        let _ = std::fs::create_dir_all(&solomd_dir);
        let _ = std::fs::write(&sort_path, "{\n  \"mode\": \"manual\"\n}\n");
        wrote = true;
    }
    wrote
}

/// #760 — Check whether a remote relative file path (e.g. `.solomd/order.json.enc`
/// or `01 文件夹/笔记.md.enc`) should be skipped during pull listing.
/// Crucially ALLOWS `.solomd/order.json`, `.solomd/sort.json`, and `.solomd/sync-journal.log`
/// (with or without `.enc`) so file-tree manual order & sort mode sync reliably across devices.
fn should_skip_remote_file_rel(rel: &str, leaf_name: &str) -> bool {
    let plain_rel = rel.strip_suffix(".enc").unwrap_or(rel);
    if is_sync_tree_meta(Path::new(plain_rel)) {
        return false;
    }
    if leaf_name.is_empty()
        || leaf_name.starts_with('.')
        || leaf_name == SYNC_META_DIR
        || leaf_name == BUNDLE_FILENAME
        || leaf_name == VAULT_MANIFEST_NAME
    {
        return true;
    }
    for seg in rel.split('/').rev().skip(1) {
        if seg == SYNC_META_DIR || seg == ".solomd" || should_skip_dir(seg) {
            return true;
        }
    }
    false
}

/// #731 — Extract `<d:href>` / `<D:href>` / `<href>` entries from a WebDAV
/// `PROPFIND` XML response, paired with whether the `<response>` contains
/// `<collection/>`. Properly advances past the opening `<d:response>` tag before
/// searching for the closing `</d:response>` tag so servers like Nutstore (坚果云)
/// that emit `<d:response>` without attributes are parsed reliably.
fn parse_propfind_xml(xml: &str) -> Vec<(String, bool)> {
    let mut results = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut pos = 0;

    while let Some(rel) = lower[pos..].find("response") {
        let abs_start = pos + rel;
        // Must be an opening tag (`<response` or `<prefix:response`), NOT a closing `</...response>`.
        let is_open_tag = if abs_start > 0 && bytes[abs_start - 1] == b'<' {
            true
        } else if abs_start > 1 && bytes[abs_start - 1] == b':' {
            // Walk back over namespace prefix to verify `<` without `/`
            let mut k = abs_start - 2;
            while k > 0 && bytes[k] != b'<' && bytes[k] != b'>' && !bytes[k].is_ascii_whitespace() {
                k -= 1;
            }
            bytes[k] == b'<' && bytes.get(k + 1) != Some(&b'/')
        } else {
            false
        };
        if !is_open_tag {
            pos = abs_start + 8;
            continue;
        }
        // Verify tag name ends with whitespace, `>`, or `/`
        let after_name = abs_start + 8;
        if let Some(&next_b) = bytes.get(after_name) {
            if !matches!(next_b, b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n') {
                pos = after_name;
                continue;
            }
        }
        let Some(open_end_rel) = lower[after_name..].find('>') else {
            break;
        };
        let body_start = after_name + open_end_rel + 1;

        // Find matching closing `</...response>` after the opening tag's `>`.
        let mut search = body_start;
        let mut block_end = None;
        while let Some(close_rel) = lower[search..].find("response>") {
            let close_pos = search + close_rel;
            // Verify it's a closing tag (`</response>` or `</prefix:response>`)
            let mut k = close_pos;
            while k > body_start && bytes[k - 1] != b'<' && bytes[k - 1] != b'>' {
                k -= 1;
            }
            if k > body_start && bytes[k - 1] == b'<' && bytes.get(k) == Some(&b'/') {
                block_end = Some(close_pos + 9);
                break;
            }
            search = close_pos + 9;
        }
        let Some(end) = block_end else {
            break;
        };

        let block = &xml[body_start..end];
        let block_lower = &lower[body_start..end];
        pos = end;

        // Extract `<...href>...</...href>`
        let mut hpos = 0;
        while let Some(hrel) = block_lower[hpos..].find("href") {
            let hstart = hpos + hrel;
            let hb = block_lower.as_bytes();
            let valid_open = (hstart > 0 && hb[hstart - 1] == b'<')
                || (hstart > 1 && hb[hstart - 1] == b':' && !block_lower[..hstart].ends_with("</"));
            let hafter = hstart + 4;
            if !valid_open
                || !matches!(
                    hb.get(hafter),
                    Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')
                )
            {
                hpos = hafter;
                continue;
            }
            let Some(hopen_gt) = block_lower[hafter..].find('>') else {
                break;
            };
            let content_start = hafter + hopen_gt + 1;
            if let Some(hclose_rel) = block_lower[content_start..].find("href>") {
                let raw_inside = &block[content_start..content_start + hclose_rel];
                let href = raw_inside
                    .trim_end_matches(|c: char| c != '<')
                    .trim_end_matches('<')
                    .trim();
                let is_collection =
                    block_lower.contains(":collection") || block_lower.contains("<collection");
                if !href.is_empty() {
                    results.push((href.to_string(), is_collection));
                }
                break;
            }
            break;
        }
    }
    results
}

/// #999 — Strip `user:pass@` userinfo from a URL before writing it to sync logs.
fn redact_url_userinfo(raw: &str) -> String {
    let Some(scheme_end) = raw.find("://") else {
        return raw.to_string();
    };
    let rest_start = scheme_end + 3;
    let rest = &raw[rest_start..];
    let authority_end = rest
        .find(|c: char| c == '/' || c == '?' || c == '#')
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_pos) = authority.rfind('@') else {
        return raw.to_string();
    };
    format!(
        "{}[REDACTED]@{}",
        &raw[..rest_start],
        &raw[rest_start + at_pos + 1..]
    )
}

/// #999 — Format an error together with its nested `source()` causes so TLS
/// certificate / root CA failures are not hidden behind reqwest's generic
/// `"error sending request for url (...)"` message.
fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        let s = src.to_string();
        if !s.is_empty() && !parts.last().is_some_and(|p| p == &s || p.contains(&s)) {
            parts.push(s);
        }
        cur = src.source();
    }
    parts.join(": ")
}

#[tauri::command]
pub async fn webdav_test_connection(
    url: String,
    username: String,
    password: String,
    remote_path: String,
) -> Result<String, String> {
    if url.trim().is_empty() {
        return Err("WebDAV server URL is required".into());
    }
    let client = build_client().map_err(|e| {
        append_sync_log("webdav", "test", &format!("测试连接失败：{e}"));
        e
    })?;
    let target = build_target_url(&url, &remote_path, "");
    let safe_target = redact_url_userinfo(&target);
    let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let resp = client
        .request(propfind.clone(), &target)
        .header("Depth", "0")
        .basic_auth(username.trim(), Some(password.as_str()))
        .send()
        .await
        .map_err(|e| {
            let detail = sanitize_sync_error_message(&format_error_chain(&e));
            let msg = format!("Connection failed: {detail}");
            append_sync_log(
                "webdav",
                "test",
                &format!("测试连接失败 ({safe_target})：{msg}"),
            );
            msg
        })?;

    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        let msg = format!("Authentication failed (HTTP {status})");
        append_sync_log(
            "webdav",
            "test",
            &format!("测试连接失败 ({safe_target})：{msg}"),
        );
        return Err(msg);
    }
    if status == 404 {
        // Attempt to create the remote folder automatically
        let mut cache = HashSet::new();
        ensure_remote_dir(
            &client,
            &url,
            &remote_path,
            "",
            username.trim(),
            password.as_str(),
            &mut cache,
        )
        .await
        .map_err(|e| {
            let safe = sanitize_sync_error_message(&e);
            append_sync_log(
                "webdav",
                "test",
                &format!("测试连接创建远端目录失败 ({safe_target})：{safe}"),
            );
            e
        })?;
        return Ok("Connected (created remote folder)".into());
    }
    if (200..300).contains(&status) || status == 207 {
        return Ok(format!("Connected (HTTP {status})"));
    }
    let msg = format!("WebDAV server returned HTTP {status}");
    append_sync_log(
        "webdav",
        "test",
        &format!("测试连接失败 ({safe_target})：{msg}"),
    );
    Err(msg)
}

/// #757 (v5.5) + #839 + #845 — Record file tombstones for entries removed by `SafeDelete`
/// during push (present in `remote_files`, absent in `new_files_map`) and clear stale
/// tombstones for paths that are genuinely live in `new_files_map`.
fn record_safe_delete_tombstones(
    remote_files: &BTreeMap<String, SyncFileManifestEntry>,
    new_files_map: &BTreeMap<String, SyncFileManifestEntry>,
    tombstones: &mut BTreeMap<String, ManifestTombstone>,
    this_client_id: &str,
) {
    tombstones.retain(|rel, _| !new_files_map.contains_key(rel));
    let now = now_unix_secs();
    for (rel, rem_entry) in remote_files {
        if !new_files_map.contains_key(rel) {
            let prev_tomb_rev = tombstones.get(rel).map(|t| t.deleted_rev).unwrap_or(0);
            tombstones.insert(
                rel.clone(),
                ManifestTombstone {
                    deleted_at: now,
                    deleted_sha256: rem_entry.sha256.clone(),
                    deleted_rev: rem_entry.rev.max(prev_tomb_rev) + 1,
                    client_id: Some(this_client_id.to_string()),
                },
            );
        }
    }
}

/// #757 (v5.5) + #833 — Record directory tombstones for directories intentionally deleted locally,
/// clear stale tombstones only for directories that are genuinely live in `merged_dirs`, and
/// preserve tombstones for directories already deleted on other devices.
fn reconcile_dir_tombstones_for_push(
    dir_tombstones: &mut BTreeMap<String, i64>,
    merged_dirs: &[String],
    deleted_dirs: &[String],
) {
    let live: HashSet<&str> = merged_dirs.iter().map(|s| s.as_str()).collect();
    dir_tombstones.retain(|d, _| !live.contains(d.as_str()));
    let now = now_unix_secs();
    for d in deleted_dirs {
        dir_tombstones.insert(d.clone(), now);
    }
}

/// #757 (v5.5) — Fetch and merge `manifest.json` + all `manifest_<client_id>.json` shards
/// on WebDAV via `PROPFIND .solomd-sync/ Depth: 1`, and opportunistically delete stale
/// shards (`>5` total and `>30` days old).
async fn webdav_fetch_merged_manifest(
    client: &reqwest::Client,
    url: &str,
    target_remote: &str,
    username: &str,
    password: &str,
    own_client_id: &str,
    direction: &str,
) -> Option<SyncFolderManifest> {
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut discovered_names: Vec<String> = Vec::new();

    if let Ok(propfind) = Method::from_bytes(b"PROPFIND") {
        let meta_url = format!("{}/", build_target_url(url, target_remote, SYNC_META_DIR).trim_end_matches('/'));
        if let Ok(resp) = send_idempotent_with_retry(client, 3, 400, |c| {
            c.request(propfind.clone(), &meta_url)
                .header("Depth", "1")
                .basic_auth(username, Some(password))
        })
        .await
        {
            let st = resp.status().as_u16();
            if (200..300).contains(&st) || st == 207 {
                let xml = resp.text().await.unwrap_or_default();
                for (idx, (href, is_col)) in parse_propfind_xml(&xml).into_iter().enumerate() {
                    if idx == 0 || is_col {
                        continue;
                    }
                    let decoded = percent_decode(&href);
                    let leaf = decoded.trim_end_matches('/').rsplit('/').next().unwrap_or("");
                    if leaf == "manifest.json" || is_shard_manifest_name(leaf) {
                        if !discovered_names.iter().any(|n| n == leaf) {
                            discovered_names.push(leaf.to_string());
                        }
                    }
                }
            }
        }
    }

    if discovered_names.is_empty() {
        discovered_names.push("manifest.json".to_string());
    }

    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    for fname in &discovered_names {
        let rel = format!("{SYNC_META_DIR}/{fname}");
        let file_url = build_target_url(url, target_remote, &rel);
        if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| {
            c.get(&file_url).basic_auth(username, Some(password))
        })
        .await
        {
            if r.status().is_success() {
                let b = r.bytes().await.unwrap_or_default();
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&b) {
                    if is_shard_manifest_name(fname) {
                        shard_ages.push((fname.clone(), m.updated_at));
                    }
                    loaded.push(m);
                }
            }
        }
    }

    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        let stale = select_stale_shard_manifests(
            &shard_ages,
            &own_shard,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        );
        for fname in &stale {
            let del_url = build_target_url(url, target_remote, &format!("{SYNC_META_DIR}/{fname}"));
            let _ = client
                .delete(&del_url)
                .basic_auth(username, Some(password))
                .send()
                .await;
        }
        if !stale.is_empty() {
            append_sync_log(
                "webdav",
                direction,
                &format!("🧹 已清理 {} 个超过 30 天的过期分片清单", stale.len()),
            );
        }
    }

    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        let report = merge_sharded_manifests_detailed(&loaded);
        append_sync_log(
            "webdav",
            direction,
            &format!(
                "🔀 已合并 {} 份 WebDAV 同步清单（共 {} 文件，并发分叉 {} 处）",
                report.shard_count,
                report.manifest.files.len(),
                report.concurrent_forks.len(),
            ),
        );
        Some(report.manifest)
    }
}

/// #757 (v5.5) — Dual-write this device's isolated shard (`manifest_<client_id>.json`)
/// plus the backward-compatible merged `manifest.json` on WebDAV.
async fn webdav_put_sharded_manifest(
    client: &reqwest::Client,
    url: &str,
    target_remote: &str,
    username: &str,
    password: &str,
    manifest: &SyncFolderManifest,
    client_id: &str,
) {
    if let Ok(m_bytes) = serde_json::to_vec_pretty(manifest) {
        let shard_url = build_target_url(url, target_remote, &shard_manifest_rel(client_id));
        let _ = client
            .put(&shard_url)
            .basic_auth(username, Some(password))
            .body(m_bytes.clone())
            .send()
            .await;
        let main_url = build_target_url(url, target_remote, SYNC_MANIFEST_REL);
        let _ = client
            .put(&main_url)
            .basic_auth(username, Some(password))
            .body(m_bytes)
            .send()
            .await;
    }
}

/// #782 — List all live file relative paths currently present on WebDAV via Depth:1 PROPFIND BFS.
async fn webdav_list_live_remote_rels(
    client: &reqwest::Client,
    url: &str,
    target_remote: &str,
    username: &str,
    password: &str,
) -> Result<HashSet<String>, String> {
    let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let mut queue: Vec<String> = vec![String::new()];
    let mut visited: HashSet<String> = HashSet::new();
    let mut live: HashSet<String> = HashSet::new();
    while let Some(rel_dir) = queue.pop() {
        if !visited.insert(rel_dir.clone()) {
            continue;
        }
        let dir_url = build_target_url(url, target_remote, &rel_dir);
        let resp = send_idempotent_with_retry(client, 3, 400, |c| {
            c.request(propfind.clone(), &dir_url)
                .header("Depth", "1")
                .basic_auth(username, Some(password))
        })
        .await
        .map_err(|e| format!("WebDAV 修复校验 PROPFIND 失败: {e}"))?;
        let status = resp.status().as_u16();
        if status == 404 {
            continue;
        }
        if status == 401 || status == 403 {
            return Err(format!("WebDAV 认证失败 (HTTP {status})"));
        }
        if !(200..300).contains(&status) && status != 207 {
            return Err(format!("WebDAV 修复校验返回 HTTP {status}"));
        }
        let xml = resp.text().await.unwrap_or_default();
        for (idx, (href, is_collection)) in parse_propfind_xml(&xml).into_iter().enumerate() {
            if idx == 0 {
                continue;
            }
            let decoded = percent_decode(&href);
            let trimmed_href = decoded.trim_end_matches('/');
            let Some(leaf) = trimmed_href.rsplit('/').next() else {
                continue;
            };
            if leaf.is_empty() || leaf == VAULT_MANIFEST_NAME || leaf == SYNC_META_DIR {
                continue;
            }
            let child_rel = if rel_dir.is_empty() {
                leaf.to_string()
            } else {
                format!("{rel_dir}/{leaf}")
            };
            if is_collection {
                if !should_skip_dir(leaf) && visited.len() < 300 {
                    queue.push(child_rel);
                }
            } else {
                live.insert(child_rel);
            }
        }
    }
    Ok(live)
}

#[tauri::command]
pub async fn webdav_push_workspace(
    app: tauri::AppHandle,
    workspace: String,
    url: String,
    username: String,
    password: String,
    remote_path: String,
    encrypted: Option<bool>,
    passphrase: Option<String>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    repair_missing: Option<bool>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    if let Ok(ws) = validate_workspace_dir(&workspace, "") {
        mark_pending_local_push_for_backend(&ws, "webdav", trigger_reason.as_deref());
    }
    let ws_copy = workspace.clone();
    let res = webdav_push_workspace_inner(
        workspace,
        url,
        username,
        password,
        remote_path,
        encrypted,
        passphrase,
        auto_workspace_subdir,
        categorize_files,
        max_versions,
        repair_missing,
        trigger_reason,
    )
    .await;
    if res.is_ok() {
        if let Ok(ws) = validate_workspace_dir(&ws_copy, "") {
            clear_pending_local_push_for_backend(&ws, "webdav");
        }
    }
    finalize_sync_command_result("webdav", "push", res)
}

async fn webdav_push_workspace_inner(
    workspace: String,
    url: String,
    username: String,
    password: String,
    remote_path: String,
    encrypted: Option<bool>,
    passphrase: Option<String>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    repair_missing: Option<bool>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    let ws_path = validate_workspace_dir(&workspace, "Open a workspace folder before syncing")?;
    let ws_lock = workspace_sync_mutex(&ws_path);
    let _sync_guard = ws_lock.lock().await;
    log_sync_trigger_reason("webdav", "push", trigger_reason.as_deref());
    if url.trim().is_empty() {
        return Err("Configure WebDAV server URL in Settings › Sync first".into());
    }

    let use_encryption = encrypted.unwrap_or(false);
    let pass_str = passphrase.unwrap_or_default();
    let auto_sub = auto_workspace_subdir.unwrap_or(true);
    let cat_files = categorize_files.unwrap_or(false);
    let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);
    let repair_mode = repair_missing.unwrap_or(false);

    let target_remote = resolve_remote_workspace_dir("webdav", &remote_path, &ws_path, auto_sub);

    snapshot_workspace_tree_order_for_push(&ws_path);
    let mut files = Vec::new();
    collect_local_files(&ws_path, &ws_path, &mut files);
    let total_files = files.len();
    emit_sync_progress(
        "webdav",
        "push",
        0,
        total_files.max(1),
        format!("正在连接 WebDAV 服务器 ({target_remote})，共扫描到 {total_files} 个本地文件…"),
    );

    let client = build_client()?;
    let mut created_dirs = HashSet::new();
    ensure_remote_dir(
        &client,
        &url,
        &target_remote,
        "",
        username.trim(),
        password.as_str(),
        &mut created_dirs,
    )
    .await?;

    let enc_key: Option<[u8; 32]> = if use_encryption {
        let manifest_url = build_target_url(&url, &target_remote, VAULT_MANIFEST_NAME);
        let existing_resp = client
            .get(&manifest_url)
            .basic_auth(username.trim(), Some(password.as_str()))
            .send()
            .await
            .map_err(|e| format!("Failed to check remote vault manifest: {e}"))?;
        let key = if existing_resp.status().is_success() {
            let text = existing_resp.text().await.unwrap_or_default();
            let manifest: CloudVaultManifest = serde_json::from_str(&text)
                .map_err(|e| format!("Invalid remote solomd-vault.json: {e}"))?;
            unlock_vault_manifest(&manifest, &pass_str)?
        } else {
            let (manifest, k) = create_vault_manifest(&pass_str)?;
            let manifest_json = serde_json::to_string_pretty(&manifest)
                .map_err(|e| e.to_string())?;
            let put_resp = client
                .put(&manifest_url)
                .basic_auth(username.trim(), Some(password.as_str()))
                .body(manifest_json.into_bytes())
                .send()
                .await
                .map_err(|e| format!("Failed to upload vault manifest: {e}"))?;
            if !put_resp.status().is_success() {
                return Err(format!(
                    "Failed to upload solomd-vault.json (HTTP {})",
                    put_resp.status()
                ));
            }
            k
        };
        Some(key)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(&ws_path, "webdav");
    let this_client_id = get_or_create_workspace_client_id(&ws_path);

    // #757 (v5.5) — Fetch & merge `.solomd-sync/manifest.json` + all `manifest_<id>.json` shards
    let merged_remote = webdav_fetch_merged_manifest(
        &client,
        &url,
        &target_remote,
        username.trim(),
        password.as_str(),
        &this_client_id,
        "push",
    )
    .await;
    let remote_had_manifest = merged_remote.is_some();
    let mut folder_manifest: SyncFolderManifest = merged_remote.unwrap_or_else(|| SyncFolderManifest {
        version: 2,
        workspace_name: workspace_folder_name(&ws_path),
        updated_at: now_unix_secs(),
        encrypted: use_encryption,
        vault_crypto: None,
        files: BTreeMap::new(),
        dirs: Vec::new(),
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    });

    // #782 — Repair Upload pre-flight check: verify remote manifest has NO unpulled updates
    // from other devices first, then collect the actual live file inventory on WebDAV.
    let mut live_remote_rels: Option<HashSet<String>> = if repair_mode {
        if remote_had_manifest {
            let check = detect_unpulled_remote_updates(
                Some(&folder_manifest),
                local_base.as_ref(),
                &this_client_id,
            );
            if !check.is_empty() {
                let err = format_repair_upload_blocked_error(&check);
                emit_sync_progress("webdav", "push", 100, 100, &err);
                return Err(err);
            }
        }
        emit_sync_progress(
            "webdav",
            "push",
            5,
            100,
            "🔧 修复性上传：正在扫描 WebDAV 云端实际文件清单以识别缺失文件…",
        );
        Some(
            webdav_list_live_remote_rels(
                &client,
                &url,
                &target_remote,
                username.trim(),
                password.as_str(),
            )
            .await?,
        )
    } else {
        None
    };

    // #786 / #787 — Pre-detect offline local renames whose old path has unpulled remote updates
    let mut local_entries: Vec<(String, PathBuf, Vec<u8>, String)> = Vec::with_capacity(files.len());
    let mut local_rel_set: HashSet<String> = HashSet::with_capacity(files.len());
    let mut local_new_sha_by_rel: HashMap<String, String> = HashMap::new();
    for (rel, full_path) in files {
        let plain_bytes = std::fs::read(&full_path)
            .map_err(|e| format!("Failed to read {rel}: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        local_rel_set.insert(rel.clone());
        if !folder_manifest.files.contains_key(&rel) {
            local_new_sha_by_rel.insert(rel.clone(), sha.clone());
        }
        local_entries.push((rel, full_path, plain_bytes, sha));
    }
    let protected_remote_rels: Vec<String> = folder_manifest
        .files
        .iter()
        .filter(|(rem_rel_key, rem_entry)| {
            !local_rel_set.contains(*rem_rel_key)
                && !is_sync_tree_meta(Path::new(rem_rel_key))
                && matches!(
                    classify_missing_local_on_push(
                        local_base.as_ref(),
                        rem_rel_key,
                        rem_entry,
                        &this_client_id,
                    ),
                    MissingLocalDisposition::PreserveRemoteModified
                )
        })
        .map(|(k, _)| k.clone())
        .collect();
    let local_renamed_blocked = find_local_renamed_paths_for_protected_remote(
        &protected_remote_rels,
        local_base.as_ref(),
        &local_new_sha_by_rel,
    );

    let mut uploaded = 0usize;
    let mut moved_dirs = 0usize;
    let mut moved_files = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();

    // #903 — Before uploading new files, detect renamed folders/files whose
    // content SHA-256 matches the remote baseline and issue server-side WebDAV
    // `MOVE` so unchanged files are reused without re-uploading.
    let mut moved_unchanged_map: HashMap<String, SyncFileManifestEntry> = HashMap::new();
    if !repair_mode && !use_encryption {
        let local_sha_pairs: Vec<(String, String)> = local_entries
            .iter()
            .map(|(rel, _, _, sha)| (rel.clone(), sha.clone()))
            .collect();
        let move_plan = plan_webdav_push_moves(
            &local_sha_pairs,
            &folder_manifest,
            local_base.as_ref(),
            &local_renamed_blocked,
            cat_files,
            use_encryption,
            &this_client_id,
        );

        for dm in &move_plan.dir_moves {
            if let Some((parent, _)) = dm.new_dir.rsplit_once('/') {
                let _ = ensure_remote_dir(
                    &client,
                    &url,
                    &target_remote,
                    parent,
                    username.trim(),
                    password.as_str(),
                    &mut created_dirs,
                )
                .await;
            }
            emit_sync_progress(
                "webdav",
                "push",
                0,
                total_files.max(1),
                format!("正在云端改名目录: {} ➜ {}", dm.old_dir, dm.new_dir),
            );
            if webdav_move_item(
                &client,
                &url,
                &target_remote,
                &dm.old_dir,
                &dm.new_dir,
                true,
                username.trim(),
                password.as_str(),
            )
            .await?
            {
                moved_dirs += 1;
                let now = now_unix_secs();
                for (old_rel, new_rel) in &dm.unchanged_files {
                    if let Some(old_entry) = folder_manifest.files.get(old_rel) {
                        let new_remote_rel = map_categorized_rel_path(new_rel, cat_files);
                        let (next_rev, prev_sha256) = next_entry_revision(
                            Some(old_entry),
                            local_base.as_ref().and_then(|b| b.files.get(old_rel)),
                            folder_manifest.tombstones.get(new_rel),
                            local_base.as_ref().and_then(|b| b.tombstones.get(new_rel)),
                        );
                        moved_unchanged_map.insert(
                            new_rel.clone(),
                            SyncFileManifestEntry {
                                local_rel: new_rel.clone(),
                                remote_rel: new_remote_rel.clone(),
                                sha256: old_entry.sha256.clone(),
                                size: old_entry.size,
                                updated_at: now,
                                encrypted: false,
                                client_id: Some(this_client_id.clone()),
                                rev: next_rev,
                                prev_sha256,
                                crypto_aad_rel: None,
                            },
                        );
                        if let Some(ref mut live) = live_remote_rels {
                            live.remove(&old_entry.remote_rel);
                            live.insert(new_remote_rel);
                        }
                    }
                }
                // Best-effort remove files that lived inside old_dir/ (offline-deleted or
                // historically tombstoned) AND write tombstones under new_dir/ so even if
                // DELETE returns 404/error, pull will never resurrect zombie files.
                let old_prefix = format!("{}/", dm.old_dir);
                let new_prefix = format!("{}/", dm.new_dir);
                for del_old_rel in &dm.deleted_inside {
                    if let Some(sub) = del_old_rel.strip_prefix(&old_prefix) {
                        let orphan_remote = format!("{new_prefix}{sub}");
                        let orphan_url = build_target_url(&url, &target_remote, &orphan_remote);
                        let _ = client
                            .delete(&orphan_url)
                            .basic_auth(username.trim(), Some(password.as_str()))
                            .send()
                            .await;
                        let prev_sha = folder_manifest
                            .files
                            .get(del_old_rel)
                            .map(|e| e.sha256.clone())
                            .or_else(|| {
                                folder_manifest
                                    .tombstones
                                    .get(del_old_rel)
                                    .map(|t| t.deleted_sha256.clone())
                            })
                            .unwrap_or_default();
                        let prev_rev = folder_manifest
                            .tombstones
                            .get(&orphan_remote)
                            .map(|t| t.deleted_rev)
                            .unwrap_or(0)
                            .max(
                                folder_manifest
                                    .tombstones
                                    .get(del_old_rel)
                                    .map(|t| t.deleted_rev)
                                    .unwrap_or(0),
                            );
                        folder_manifest.tombstones.insert(
                            orphan_remote,
                            ManifestTombstone {
                                deleted_at: now,
                                deleted_sha256: prev_sha,
                                deleted_rev: prev_rev + 1,
                                client_id: Some(this_client_id.clone()),
                            },
                        );
                    }
                }
                append_sync_log(
                    "webdav",
                    "push",
                    &format!(
                        "📁 云端目录改名（免重复上传）：{} ➜ {}（复用 {} 个未改动文件）",
                        dm.old_dir,
                        dm.new_dir,
                        dm.unchanged_files.len()
                    ),
                );
            }
        }

        for fm in &move_plan.file_moves {
            if let Some((parent, _)) = fm.new_remote_rel.rsplit_once('/') {
                let _ = ensure_remote_dir(
                    &client,
                    &url,
                    &target_remote,
                    parent,
                    username.trim(),
                    password.as_str(),
                    &mut created_dirs,
                )
                .await;
            }
            if webdav_move_item(
                &client,
                &url,
                &target_remote,
                &fm.old_remote_rel,
                &fm.new_remote_rel,
                false,
                username.trim(),
                password.as_str(),
            )
            .await?
            {
                if let Some(old_entry) = folder_manifest.files.get(&fm.old_rel) {
                    let (next_rev, prev_sha256) = next_entry_revision(
                        Some(old_entry),
                        local_base.as_ref().and_then(|b| b.files.get(&fm.old_rel)),
                        folder_manifest.tombstones.get(&fm.new_rel),
                        local_base.as_ref().and_then(|b| b.tombstones.get(&fm.new_rel)),
                    );
                    moved_unchanged_map.insert(
                        fm.new_rel.clone(),
                        SyncFileManifestEntry {
                            local_rel: fm.new_rel.clone(),
                            remote_rel: fm.new_remote_rel.clone(),
                            sha256: old_entry.sha256.clone(),
                            size: old_entry.size,
                            updated_at: now_unix_secs(),
                            encrypted: false,
                            client_id: Some(this_client_id.clone()),
                            rev: next_rev,
                            prev_sha256,
                            crypto_aad_rel: None,
                        },
                    );
                    if let Some(ref mut live) = live_remote_rels {
                        live.remove(&fm.old_remote_rel);
                        live.insert(fm.new_remote_rel.clone());
                    }
                    append_sync_log(
                        "webdav",
                        "push",
                        &format!(
                            "📄 云端文件改名（免重复上传）：{} ➜ {}",
                            fm.old_rel, fm.new_rel
                        ),
                    );
                }
            }
        }
    }

    for (idx, (rel, _full_path, plain_bytes, sha)) in local_entries.into_iter().enumerate() {
        let cat_rel = map_categorized_rel_path(&rel, cat_files);
        let remote_rel = if use_encryption {
            format!("{cat_rel}.enc")
        } else {
            cat_rel.clone()
        };

        if let Some(moved_entry) = moved_unchanged_map.remove(&rel) {
            new_files_map.insert(rel.clone(), moved_entry);
            uploaded_rels.insert(rel.clone());
            moved_files += 1;
            skipped += 1;
            emit_sync_progress(
                "webdav",
                "push",
                idx + 1,
                total_files.max(1),
                format!("[{}/{}] 云端改名复用（免上传）: {rel}", idx + 1, total_files),
            );
            continue;
        }

        if let Some(old_rel) = local_renamed_blocked.get(&rel) {
            skipped += 1;
            if !conflict_blocked.contains(old_rel) {
                conflict_blocked.push(old_rel.clone());
            }
            append_sync_log(
                "webdav",
                "push",
                &format!("🛡️ 云端原文件「{old_rel}」已有更新，已阻止上传本地改名后的「{rel}」"),
            );
            continue;
        }

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());
        let missing_on_cloud_repair = live_remote_rels
            .as_ref()
            .map(|live| !live.contains(&remote_rel))
            .unwrap_or(false);

        let mut stale_remote_rel: Option<String> = None;
        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log(
                "webdav",
                "push",
                &format!("🔧 修复性上传：检测到云端缺失文件，正在补齐上传: {rel}"),
            );
        } else if let Some(prev) = folder_manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == use_encryption {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                emit_sync_progress(
                    "webdav",
                    "push",
                    idx + 1,
                    total_files.max(1),
                    format!("[{}/{}] 跳过未改动: {rel}", idx + 1, total_files),
                );
                continue;
            }
            if prev.remote_rel == remote_rel && prev.encrypted == use_encryption && base_sha == Some(sha.as_str()) {
                // Local file was NOT modified on this device since last sync, while another device updated WebDAV
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                emit_sync_progress(
                    "webdav",
                    "push",
                    idx + 1,
                    total_files.max(1),
                    format!("[{}/{}] 保留云端更新: {rel}", idx + 1, total_files),
                );
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, use_encryption, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    // #776 — Never block push on `.solomd/order.json` / `sort.json`; merge cleanly on follow-up pull.
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            if prev.remote_rel != remote_rel {
                stale_remote_rel = Some(prev.remote_rel.clone());
            }
            let _ = save_local_version_snapshot(&ws_path, &rel, &plain_bytes, "WebDAV 同步快照", max_v);
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                folder_manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log(
                        "webdav",
                        "push",
                        &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"),
                    );
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {
                    let _ = save_local_version_snapshot(&ws_path, &rel, &plain_bytes, "首次 WebDAV 同步快照", max_v);
                }
            }
        }

        emit_sync_progress(
            "webdav",
            "push",
            idx,
            total_files.max(1),
            format!("[{}/{}] 正在上传: {rel}", idx + 1, total_files),
        );

        if let Some((parent, _)) = remote_rel.rsplit_once('/') {
            ensure_remote_dir(
                &client,
                &url,
                &target_remote,
                parent,
                username.trim(),
                password.as_str(),
                &mut created_dirs,
            )
            .await?;
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let file_url = build_target_url(&url, &target_remote, &remote_rel);
        let resp = client
            .put(&file_url)
            .basic_auth(username.trim(), Some(password.as_str()))
            .body(upload_bytes)
            .send()
            .await
            .map_err(|e| format!("Failed to upload {remote_rel}: {e}"))?;
        let code = resp.status().as_u16();
        if code == 401 || code == 403 {
            return Err(format!(
                "Authentication failed while uploading {remote_rel} (HTTP {code})"
            ));
        }
        if !(200..300).contains(&code) {
            return Err(format!("Upload failed for {remote_rel} (HTTP {code})"));
        }
        if let Some(old_rel) = stale_remote_rel {
            let old_url = build_target_url(&url, &target_remote, &old_rel);
            let _ = client
                .delete(&old_url)
                .basic_auth(username.trim(), Some(password.as_str()))
                .send()
                .await;
        }
        let (next_rev, prev_sha256) = next_entry_revision(
            folder_manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            folder_manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted: use_encryption,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "webdav",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &folder_manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "webdav",
    );
    record_safe_delete_tombstones(
        &folder_manifest.files,
        &new_files_map,
        &mut folder_manifest.tombstones,
        &this_client_id,
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(&ws_path, &ws_path, &mut local_dirs);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &folder_manifest.dirs,
        &folder_manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut folder_manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    // #839 / #845 — Drop stale file tombstones for any path that is live in `new_files_map`.
    folder_manifest
        .tombstones
        .retain(|rel, _| !new_files_map.contains_key(rel));

    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &folder_manifest,
        local_base.as_ref(),
        &local_renamed_blocked,
    );
    let next_renames = record_push_renames(
        local_base.as_ref(),
        &new_files_map,
        &folder_manifest.renames,
    );

    // #817/#818 parity — When every candidate change was blocked by a remote
    // conflict and nothing was uploaded or moved, abort BEFORE overwriting
    // local_base or cloud manifest.json so follow-up pull still detects conflicts.
    if !conflict_blocked.is_empty() && uploaded == 0 && moved_files == 0 {
        let err_msg =
            format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("webdav", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    folder_manifest.version = 2;
    folder_manifest.workspace_name = workspace_folder_name(&ws_path);
    folder_manifest.updated_at = now_unix_secs();
    folder_manifest.encrypted = use_encryption;
    folder_manifest.files = new_files_map;
    folder_manifest.dirs = merged_dirs;
    folder_manifest.renames = next_renames;
    folder_manifest.writer_client_id = Some(this_client_id.clone());

    write_local_base_manifest_after_push_for_backend(&ws_path, Some("webdav"), &folder_manifest, local_base.as_ref(), &uploaded_rels);
    if ensure_remote_dir(
        &client,
        &url,
        &target_remote,
        SYNC_META_DIR,
        username.trim(),
        password.as_str(),
        &mut created_dirs,
    )
    .await
    .is_ok()
    {
        webdav_put_sharded_manifest(
            &client,
            &url,
            &target_remote,
            username.trim(),
            password.as_str(),
            &folder_manifest,
            &this_client_id,
        )
        .await;
    }

    if !conflict_blocked.is_empty() {
        let err_msg =
            format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("webdav", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_mode {
        format!("WebDAV 修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个文件，跳过已一致 {skipped} 个（{target_remote}）")
    } else if use_encryption {
        format!("已端到端加密上传 {uploaded} 个文件到 WebDAV ({target_remote}，跳过未改动 {skipped} 个)")
    } else if moved_files > 0 {
        format!(
            "已增量同步到 WebDAV ({target_remote})：云端改名复用 {moved_files} 个文件（{moved_dirs} 个目录，免重复上传），上传 {uploaded} 个文件，跳过未改动 {} 个",
            skipped.saturating_sub(moved_files)
        )
    } else {
        format!("已增量同步 {uploaded} 个文件到 WebDAV ({target_remote}，跳过未改动 {skipped} 个)")
    };
    emit_sync_progress("webdav", "push", 100, 100, &msg);

    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

#[tauri::command]
pub async fn webdav_pull_workspace(
    app: tauri::AppHandle,
    workspace: String,
    url: String,
    username: String,
    password: String,
    remote_path: String,
    encrypted: Option<bool>,
    passphrase: Option<String>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    let res = webdav_pull_workspace_inner(
        workspace,
        url,
        username,
        password,
        remote_path,
        encrypted,
        passphrase,
        auto_workspace_subdir,
        categorize_files,
        max_versions,
        trigger_reason,
    )
    .await;
    finalize_sync_command_result("webdav", "pull", res)
}

async fn webdav_pull_workspace_inner(
    workspace: String,
    url: String,
    username: String,
    password: String,
    remote_path: String,
    encrypted: Option<bool>,
    passphrase: Option<String>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    let ws_path = validate_workspace_dir(&workspace, "Open a workspace folder before syncing")?;
    let ws_lock = workspace_sync_mutex(&ws_path);
    let _sync_guard = ws_lock.lock().await;
    log_sync_trigger_reason("webdav", "pull", trigger_reason.as_deref());
    if url.trim().is_empty() {
        return Err("Configure WebDAV server URL in Settings › Sync first".into());
    }

    emit_sync_progress(
        "webdav",
        "pull",
        5,
        100,
        format!("正在连接 WebDAV 服务器 ({url})，读取远程目录清单…"),
    );

    let client = build_client()?;
    let pass_str = passphrase.unwrap_or_default();
    let auto_sub = auto_workspace_subdir.unwrap_or(true);
    let cat_files = categorize_files.unwrap_or(false);
    let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);

    // Check dedicated workspace subdir first; fallback to raw `remote_path` if subdir 404s
    let candidate_remote = resolve_remote_workspace_dir("webdav", &remote_path, &ws_path, auto_sub);
    let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let probe_url = build_target_url(&url, &candidate_remote, "");
    let target_remote = match send_idempotent_with_retry(&client, 3, 400, |c| {
        c.request(propfind.clone(), &probe_url)
            .header("Depth", "0")
            .basic_auth(username.trim(), Some(password.as_str()))
    })
    .await
    {
        Ok(r) if r.status().as_u16() == 404 && candidate_remote != normalize_remote_path(&remote_path) => {
            remote_path.clone()
        }
        _ => candidate_remote,
    };

    // Check if the remote folder has a `solomd-vault.json` encrypted manifest.
    let manifest_url = build_target_url(&url, &target_remote, VAULT_MANIFEST_NAME);
    let manifest_resp = send_idempotent_with_retry(&client, 3, 400, |c| {
        c.get(&manifest_url)
            .basic_auth(username.trim(), Some(password.as_str()))
    })
    .await;

    let enc_key: Option<[u8; 32]> = match manifest_resp {
        Ok(r) if r.status().is_success() => {
            let text = r.text().await.unwrap_or_default();
            if let Ok(manifest) = serde_json::from_str::<CloudVaultManifest>(&text) {
                Some(unlock_vault_manifest(&manifest, &pass_str)?)
            } else if encrypted.unwrap_or(false) {
                return Err("远程网盘未找到有效的加密元数据 solomd-vault.json".into());
            } else {
                None
            }
        }
        Err(e) if encrypted.unwrap_or(false) => {
            return Err(format!(
                "连接 WebDAV 检查加密元数据失败: {}",
                sanitize_sync_error_message(&format_error_chain(&e))
            ));
        }
        _ => {
            if encrypted.unwrap_or(false) {
                return Err("远程网盘尚未初始化加密库 (Remote encrypted vault not found — push first)".into());
            }
            None
        }
    };

    let this_client_id = get_or_create_workspace_client_id(&ws_path);
    let folder_manifest: Option<SyncFolderManifest> = webdav_fetch_merged_manifest(
        &client,
        &url,
        &target_remote,
        username.trim(),
        password.as_str(),
        &this_client_id,
        "pull",
    )
    .await;

    let mut remote_to_entry: BTreeMap<String, SyncFileManifestEntry> = BTreeMap::new();
    if let Some(ref fm) = folder_manifest {
        for entry in fm.files.values() {
            remote_to_entry.insert(entry.remote_rel.clone(), entry.clone());
        }
    }
    let local_base = read_local_base_manifest_for_backend(&ws_path, "webdav");

    // Breadth-first `Depth: 1` traversal (works on all WebDAV servers including
    // 坚果云 Nutstore and Nextcloud, which reject `Depth: infinity`).
    let mut queue: Vec<String> = vec![String::new()];
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;

    while let Some(rel_dir) = queue.pop() {
        if !visited_dirs.insert(rel_dir.clone()) {
            continue;
        }
        let dir_url = build_target_url(&url, &target_remote, &rel_dir);
        let resp = send_idempotent_with_retry(&client, 3, 400, |c| {
            c.request(propfind.clone(), &dir_url)
                .header("Depth", "1")
                .basic_auth(username.trim(), Some(password.as_str()))
        })
        .await
        .map_err(|e| format!("PROPFIND failed: {e}"))?;

        let status = resp.status().as_u16();
        if status == 404 && rel_dir.is_empty() {
            return Ok(WebdavSyncResult {
                uploaded: 0,
                downloaded: 0,
                message: "Remote WebDAV folder is empty".into(),
                remote_updates_available: 0,
            });
        }
        if status == 401 || status == 403 {
            return Err(format!("Authentication failed (HTTP {status})"));
        }
        if !(200..300).contains(&status) && status != 207 {
            return Err(format!("WebDAV PROPFIND returned HTTP {status}"));
        }

        let xml = resp.text().await.unwrap_or_default();
        let entries = parse_propfind_xml(&xml);
        for (idx, (href, is_collection)) in entries.into_iter().enumerate() {
            if idx == 0 {
                continue;
            }
            let decoded = percent_decode(&href);
            let trimmed_href = decoded.trim_end_matches('/');
            let Some(leaf) = trimmed_href.rsplit('/').next() else {
                continue;
            };
            if leaf.is_empty() || leaf == VAULT_MANIFEST_NAME || leaf == SYNC_META_DIR {
                continue;
            }
            let child_rel = if rel_dir.is_empty() {
                leaf.to_string()
            } else {
                format!("{rel_dir}/{leaf}")
            };
            if is_collection {
                if !should_skip_dir(leaf) && visited_dirs.len() < 200 {
                    queue.push(child_rel);
                }
            } else {
                if should_skip_remote_file_rel(&child_rel, leaf) {
                    continue;
                }
                let manifest_entry = remote_to_entry.get(&child_rel);
                let local_rel = if let Some(me) = manifest_entry {
                    me.local_rel.clone()
                } else {
                    let stripped = child_rel.strip_suffix(".enc").unwrap_or(&child_rel);
                    unmap_categorized_rel_path(stripped, cat_files)
                };
                if manifest_entry.is_none() {
                    if let Some(ref fm) = folder_manifest {
                        if is_tombstoned_orphan_in_manifest(fm, &local_rel) {
                            skipped += 1;
                            continue;
                        }
                    }
                }
                let local_target = ws_path.join(&local_rel);
                if !should_sync_file(Path::new(&local_rel)) {
                    continue;
                }

                if let Some(me) = manifest_entry {
                    if should_skip_pull_for_local_delete(
                        &ws_path,
                        &local_target,
                        &local_rel,
                        Some(me.sha256.as_str()),
                        local_base.as_ref(),
                    ) {
                        skipped += 1;
                        continue;
                    }
                    if local_target.exists() {
                        if let Ok(existing_bytes) = std::fs::read(&local_target) {
                            if sha256_hex(&existing_bytes) == me.sha256 {
                                downloaded_or_matched.insert(local_rel.clone());
                                skipped += 1;
                                let total_est = remote_to_entry.len().max(downloaded + skipped + 1);
                                emit_sync_progress(
                                    "webdav",
                                    "pull",
                                    downloaded + skipped,
                                    total_est,
                                    format!("跳过未改动: {local_rel}"),
                                );
                                continue;
                            }
                        }
                    }
                }

                let total_est = remote_to_entry.len().max(downloaded + skipped + 1);
                emit_sync_progress(
                    "webdav",
                    "pull",
                    downloaded + skipped,
                    total_est,
                    format!("正在下载: {local_rel}"),
                );
                let file_url = build_target_url(&url, &target_remote, &child_rel);
                let get_resp = client
                    .get(&file_url)
                    .basic_auth(username.trim(), Some(password.as_str()))
                    .send()
                    .await
                    .map_err(|e| format!("Failed to download {child_rel}: {e}"))?;
                if !get_resp.status().is_success() {
                    continue;
                }
                let raw_bytes = get_resp
                    .bytes()
                    .await
                    .map_err(|e| format!("Read error for {child_rel}: {e}"))?
                    .to_vec();
                let plain_bytes = if child_rel.ends_with(".enc") {
                    let Some(ref key) = enc_key else {
                        continue;
                    };
                    let stripped = child_rel.strip_suffix(".enc").unwrap_or(&child_rel);
                    super::crypto::decrypt_bytes(key, &local_rel, &raw_bytes)
                        .or_else(|_| super::crypto::decrypt_bytes(key, stripped, &raw_bytes))?
                } else {
                    raw_bytes
                };

                if local_target.exists() {
                    if let Ok(existing) = std::fs::read(&local_target) {
                        if existing != plain_bytes {
                            let local_sha = sha256_hex(&existing);
                            let remote_sha = sha256_hex(&plain_bytes);
                            let base_sha = local_base
                                .as_ref()
                                .and_then(|m| m.files.get(&local_rel))
                                .map(|e| e.sha256.as_str());
                            if base_sha == Some(remote_sha.as_str()) {
                                skipped += 1;
                                continue;
                            }
                            if base_sha != Some(local_sha.as_str()) && !is_sync_tree_meta(&local_target) {
                                let _ = save_local_version_snapshot(
                                    &ws_path,
                                    &local_rel,
                                    &existing,
                                    "WebDAV 多端冲突备份 (本地修改)",
                                    max_v,
                                );
                                let _ = write_conflict_copy_file(
                                    &ws_path,
                                    &local_rel,
                                    &existing,
                                    &device_hostname(),
                                );
                                conflicts += 1;
                            } else {
                                let _ = save_local_version_snapshot(
                                    &ws_path,
                                    &local_rel,
                                    &existing,
                                    "WebDAV 拉取覆盖前备份",
                                    max_v,
                                );
                            }
                        } else {
                            downloaded_or_matched.insert(local_rel.clone());
                            skipped += 1;
                            continue;
                        }
                    }
                }
                let write_bytes = if let Some(ref fm) = folder_manifest {
                    resolve_pull_tree_order_bytes(&ws_path, &local_rel, &local_target, plain_bytes.clone(), fm)
                } else {
                    plain_bytes.clone()
                };
                let expected_sha = manifest_entry.map(|me| me.sha256.as_str());
                if !verify_and_write_pulled_file(
                    &local_rel,
                    &local_target,
                    &plain_bytes,
                    &write_bytes,
                    expected_sha,
                    "webdav",
                )? {
                    skipped += 1;
                    continue;
                }
                downloaded_or_matched.insert(local_rel.clone());
                downloaded += 1;
                let total_est = remote_to_entry.len().max(downloaded + skipped);
                emit_sync_progress(
                    "webdav",
                    "pull",
                    downloaded + skipped,
                    total_est,
                    format!("已下载还原: {local_rel}"),
                );
            }
        }
    }

    if let Some(ref fm) = folder_manifest {
        let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
            &ws_path,
            fm,
            local_base.as_ref(),
            max_v,
            "webdav",
        );
        conflicts += rename_conflicts;
        let _ = sync_local_dirs_from_manifest(&ws_path, fm, local_base.as_ref(), "webdav");
        write_local_base_manifest_after_pull_for_backend(&ws_path, Some("webdav"), fm, local_base.as_ref(), &downloaded_or_matched);
    }

    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端冲突并已保存冲突副本")
    } else {
        String::new()
    };
    let msg = if enc_key.is_some() {
        format!("已从 WebDAV ({target_remote}) 下载并解密 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）")
    } else {
        format!("已从 WebDAV ({target_remote}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）")
    };
    emit_sync_progress("webdav", "pull", 100, 100, &msg);

    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: msg,
        remote_updates_available: 0,
    })
}

fn merge_version_slot_dirs(slot_a: &Path, slot_b: &Path) {
    let _ = std::fs::create_dir_all(slot_a);
    let _ = std::fs::create_dir_all(slot_b);

    // 1. Copy missing `.snap` files in both directions (content-addressed IDs never collide)
    for (from_dir, to_dir) in [(slot_a, slot_b), (slot_b, slot_a)] {
        if let Ok(files) = std::fs::read_dir(from_dir) {
            for f in files.flatten() {
                let fp = f.path();
                if !fp.is_file() {
                    continue;
                }
                let Some(fname) = fp.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if fname == "index.json" {
                    continue;
                }
                let dst_fp = to_dir.join(fname);
                if !dst_fp.exists() {
                    let _ = std::fs::copy(&fp, &dst_fp);
                }
            }
        }
    }

    // 2. Union-merge `index.json` from both sides by `id` so multi-device snapshots never overwrite each other
    let read_idx = |dir: &Path| -> Vec<SyncVersionEntry> {
        let p = dir.join("index.json");
        std::fs::read_to_string(&p)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    };
    let list_a = read_idx(slot_a);
    let list_b = read_idx(slot_b);
    let mut by_id: BTreeMap<String, SyncVersionEntry> = BTreeMap::new();
    for item in list_a.into_iter().chain(list_b.into_iter()) {
        if slot_a.join(format!("{}.snap", item.id)).exists()
            || slot_b.join(format!("{}.snap", item.id)).exists()
        {
            by_id.entry(item.id.clone()).or_insert(item);
        }
    }
    let mut merged: Vec<SyncVersionEntry> = by_id.into_values().collect();
    merged.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
    if let Ok(json) = serde_json::to_string_pretty(&merged) {
        let _ = std::fs::write(slot_a.join("index.json"), &json);
        let _ = std::fs::write(slot_b.join("index.json"), &json);
    }
}

fn sync_versions_dir_between(src_versions: &Path, dst_versions: &Path) {
    let mut slot_names: HashSet<std::ffi::OsString> = HashSet::new();
    for root in [src_versions, dst_versions] {
        if let Ok(slots) = std::fs::read_dir(root) {
            for entry in slots.flatten() {
                if entry.path().is_dir() {
                    slot_names.insert(entry.file_name());
                }
            }
        }
    }
    for slot_name in slot_names {
        let src_slot = src_versions.join(&slot_name);
        let dst_slot = dst_versions.join(&slot_name);
        merge_version_slot_dirs(&src_slot, &dst_slot);
    }
}

#[cfg(test)]
pub fn cloud_vault_push_inner(
    workspace: &Path,
    vault_dir: &Path,
    passphrase: &str,
) -> Result<WebdavSyncResult, String> {
    cloud_vault_push_options_inner(
        workspace,
        vault_dir,
        passphrase,
        true,
        false,
        false,
        DEFAULT_MAX_VERSIONS,
    )
}

#[allow(dead_code)]
pub fn cloud_vault_push_options_inner(
    workspace: &Path,
    vault_dir: &Path,
    passphrase: &str,
    encrypted: bool,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    cloud_vault_push_full_options_inner(
        workspace,
        vault_dir,
        passphrase,
        encrypted,
        auto_workspace_subdir,
        categorize_files,
        max_versions,
        false,
    )
}

pub fn cloud_vault_push_full_options_inner(
    workspace: &Path,
    vault_dir: &Path,
    passphrase: &str,
    encrypted: bool,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    if !workspace.is_dir() {
        return Err("请先打开一个笔记文件夹 (Open a workspace folder first)".into());
    }
    if vault_dir.as_os_str().is_empty() {
        return Err("请先选择个人网盘同步目录 (Select a cloud drive folder first)".into());
    }
    if workspace == vault_dir || vault_dir.starts_with(workspace) {
        return Err("网盘同步目录不能与当前笔记目录相同或位于其内部 (Vault folder must be outside workspace)".into());
    }
    if let (Ok(ws_canon), Ok(vault_canon)) = (
        std::fs::canonicalize(workspace),
        std::fs::canonicalize(vault_dir),
    ) {
        if ws_canon == vault_canon || vault_canon.starts_with(&ws_canon) {
            return Err("网盘同步目录不能与当前笔记目录相同或位于其内部 (Vault folder must be outside workspace)".into());
        }
    }

    // #980 — Do not silently recreate an uninstalled cloud-drive root (e.g.
    // `C:\Users\alice\OneDrive` or `C:\Users\alice\OneDrive\SoloMD`) when
    // `vault_dir` does not exist on disk.
    if vault_dir.is_file() {
        return Err(format!(
            "网盘同步路径是文件而非目录，无法同步：{}",
            vault_dir.display()
        ));
    }
    if !vault_dir.exists() {
        let parent_is_dir = vault_dir.parent().map(|p| p.is_dir()).unwrap_or(false);
        let leaf_low = vault_dir
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let is_cloud_drive_root = leaf_low == "onedrive"
            || leaf_low.starts_with("onedrive - ")
            || leaf_low == "icloud drive"
            || leaf_low == "dropbox"
            || leaf_low == "google drive"
            || leaf_low == "nutstore"
            || leaf_low == "坚果云";
        if !parent_is_dir || is_cloud_drive_root {
            return Err(format!(
                "网盘同步目录不存在（网盘客户端可能未安装或已卸载）：{}",
                vault_dir.display()
            ));
        }
    }

    let target_root = if auto_workspace_subdir {
        let ws_name = workspace_folder_name(workspace);
        if vault_dir.file_name().and_then(|n| n.to_str()) == Some(ws_name.as_str()) {
            vault_dir.to_path_buf()
        } else {
            vault_dir.join(ws_name)
        }
    } else {
        vault_dir.to_path_buf()
    };

    std::fs::create_dir_all(&target_root)
        .map_err(|e| format!("无法创建网盘专用目录: {e}"))?;

    let enc_key: Option<[u8; 32]> = if encrypted {
        let manifest_path = target_root.join(VAULT_MANIFEST_NAME);
        let key = if manifest_path.exists() {
            let raw = std::fs::read_to_string(&manifest_path)
                .map_err(|e| format!("读取网盘加密元数据失败: {e}"))?;
            let manifest: CloudVaultManifest = serde_json::from_str(&raw)
                .map_err(|e| format!("解析 solomd-vault.json 失败: {e}"))?;
            unlock_vault_manifest(&manifest, passphrase)?
        } else {
            let (manifest, k) = create_vault_manifest(passphrase)?;
            let raw = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
            std::fs::write(&manifest_path, raw)
                .map_err(|e| format!("写入 solomd-vault.json 失败: {e}"))?;
            k
        };
        Some(key)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "local_vault");
    let merged_remote_manifest = read_merged_local_vault_manifest(&target_root);
    let remote_had_manifest = merged_remote_manifest.is_some();
    let mut folder_manifest: SyncFolderManifest = merged_remote_manifest.unwrap_or_else(|| SyncFolderManifest {
        version: 1,
        workspace_name: workspace_folder_name(workspace),
        updated_at: now_unix_secs(),
        encrypted,
        vault_crypto: None,
        files: BTreeMap::new(),
        dirs: Vec::new(),
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    });

    let this_client_id = get_or_create_workspace_client_id(workspace);
    // #782 — Repair Upload pre-flight check: abort immediately if cloud manifest has
    // newer updates from another device before repairing missing files.
    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(
            Some(&folder_manifest),
            local_base.as_ref(),
            &this_client_id,
        );
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("local_vault", "push", 100, 100, &err);
            return Err(err);
        }
    }

    snapshot_workspace_tree_order_for_push(workspace);
    let mut files = Vec::new();
    collect_local_files(workspace, workspace, &mut files);
    let total_files = files.len();
    emit_sync_progress(
        "local_vault",
        "push",
        0,
        total_files.max(1),
        format!("开始同步到网盘目录 ({})，共 {total_files} 个文件…", target_root.display()),
    );

    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut downloaded = 0usize;
    let mut conflicts = 0usize;
    let mut remote_updates_available = 0usize;
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();

    for (idx, (rel, full_path)) in files.into_iter().enumerate() {
        let mut plain_bytes = std::fs::read(&full_path)
            .map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let mut sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted {
            format!("{cat_rel}.enc")
        } else {
            cat_rel.clone()
        };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = repair_missing && !target_root.join(&remote_rel).is_file();
        let mut stale_remote_rel: Option<String> = None;
        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log(
                "local_vault",
                "push",
                &format!("🔧 修复性上传：检测到网盘目录缺失文件，正在补齐: {rel}"),
            );
        } else if let Some(prev) = folder_manifest.files.get(&rel) {
            if prev.remote_rel != remote_rel {
                stale_remote_rel = Some(prev.remote_rel.clone());
            }
            if prev.sha256 != sha {
                // Multi-device three-way check:
                if prev.remote_rel == remote_rel
                    && prev.encrypted == encrypted
                    && base_sha == Some(sha.as_str())
                {
                    // Local file was NOT modified on this device since last sync (`sha == base_sha`),
                    // while another device updated it on the cloud (`prev.sha256 != sha`).
                    // Fast-forward local file from cloud instead of overwriting cloud with stale local!
                    let rem_file = target_root.join(&prev.remote_rel);
                    if let Ok(rem_raw) = std::fs::read(&rem_file) {
                        let rem_plain_res = if let Some(ref key) = enc_key {
                            super::crypto::decrypt_bytes(key, &rel, &rem_raw)
                                .or_else(|_| {
                                    let s = prev.remote_rel.strip_suffix(".enc").unwrap_or(&prev.remote_rel);
                                    super::crypto::decrypt_bytes(key, s, &rem_raw)
                                })
                        } else {
                            Ok(rem_raw)
                        };
                        if let Ok(rem_plain) = rem_plain_res {
                            let _ = save_local_version_snapshot(
                                workspace,
                                &rel,
                                &plain_bytes,
                                "自动拉取云端新版本前备份",
                                max_versions,
                            );
                            let _ = std::fs::write(&full_path, &rem_plain);
                            new_files_map.insert(rel.clone(), prev.clone());
                            downloaded += 1;
                            continue;
                        }
                    }
                } else if base_sha != Some(prev.sha256.as_str()) {
                    // Both this device (`sha != base_sha`) and another device (`prev.sha256 != base_sha`)
                    // modified `rel` concurrently! Preserve the cloud version as both a snapshot AND a conflict copy.
                    let rem_file = target_root.join(&prev.remote_rel);
                    if let Ok(rem_raw) = std::fs::read(&rem_file) {
                        let rem_plain_opt = if let Some(ref key) = enc_key {
                            super::crypto::decrypt_bytes(key, &rel, &rem_raw)
                                .or_else(|_| {
                                    let s = prev.remote_rel.strip_suffix(".enc").unwrap_or(&prev.remote_rel);
                                    super::crypto::decrypt_bytes(key, s, &rem_raw)
                                })
                                .ok()
                        } else {
                            Some(rem_raw)
                        };
                        if let Some(rem_plain) = rem_plain_opt {
                            if rem_plain != plain_bytes {
                                if rel == ".solomd/order.json" {
                                    // #776 — Auto-merge concurrent `.solomd/order.json` updates without conflict.
                                    if let Some(merged) = merge_tree_order_json(&plain_bytes, &rem_plain, None) {
                                        let _ = std::fs::write(&full_path, &merged);
                                        plain_bytes = merged;
                                        sha = sha256_hex(&plain_bytes);
                                    }
                                } else if !is_sync_tree_meta(Path::new(&rel)) {
                                    let _ = save_local_version_snapshot(
                                        workspace,
                                        &rel,
                                        &rem_plain,
                                        "多端冲突备份 (云端另一设备版本)",
                                        max_versions,
                                    );
                                    let _ = write_conflict_copy_file(
                                        workspace,
                                        &rel,
                                        &rem_plain,
                                        "云端版本",
                                    );
                                    conflicts += 1;
                                }
                            }
                        }
                    }
                }

                let _ = save_local_version_snapshot(
                    workspace,
                    &rel,
                    &plain_bytes,
                    "网盘同步快照",
                    max_versions,
                );
            }
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                folder_manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    conflicts += 1;
                    append_sync_log(
                        "local_vault",
                        "push",
                        &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"),
                    );
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {
                    let _ = save_local_version_snapshot(
                        workspace,
                        &rel,
                        &plain_bytes,
                        "首次同步快照",
                        max_versions,
                    );
                }
            }
        }

        let target_file = target_root.join(&remote_rel);
        if let Some(parent) = target_file.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建分类子目录失败: {e}"))?;
        }

        let write_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let unchanged = target_file.exists()
            && std::fs::read(&target_file)
                .map(|existing| existing == write_bytes)
                .unwrap_or(false);
        if !unchanged {
            std::fs::write(&target_file, &write_bytes)
                .map_err(|e| format!("写入网盘文件 {remote_rel} 失败: {e}"))?;
        }
        if let Some(old_rel) = stale_remote_rel {
            let old_file = target_root.join(&old_rel);
            if old_file != target_file && old_file.is_file() {
                let _ = std::fs::remove_file(old_file);
            }
        }

        let prev_entry = folder_manifest.files.get(&rel);
        let unchanged_manifest_entry = !missing_on_cloud_repair
            && unchanged
            && prev_entry.is_some_and(|p| {
                p.sha256 == sha && p.remote_rel == remote_rel && p.encrypted == encrypted
            });
        if unchanged_manifest_entry {
            if let Some(prev) = prev_entry {
                new_files_map.insert(rel.clone(), prev.clone());
            }
        } else {
            let (next_rev, prev_sha256) = next_entry_revision(
                prev_entry,
                local_base.as_ref().and_then(|b| b.files.get(&rel)),
                folder_manifest.tombstones.get(&rel),
                local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
            );
            new_files_map.insert(
                rel.clone(),
                SyncFileManifestEntry {
                    local_rel: rel.clone(),
                    remote_rel,
                    sha256: sha,
                    size: plain_bytes.len() as u64,
                    updated_at: now_unix_secs(),
                    encrypted,
                    client_id: Some(this_client_id.clone()),
                    rev: next_rev,
                    prev_sha256,
                    crypto_aad_rel: None,
                },
            );
        }
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "local_vault",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已同步: {rel}", idx + 1, total_files),
        );
    }

    // Preserve any files in remote manifest that were created OR modified by another device (#769)
    for (rem_rel_key, rem_entry) in &folder_manifest.files {
        if !new_files_map.contains_key(rem_rel_key)
            && target_root.join(&rem_entry.remote_rel).exists()
        {
            match classify_missing_local_on_push(
                local_base.as_ref(),
                rem_rel_key,
                rem_entry,
                &this_client_id,
            ) {
                MissingLocalDisposition::KeepRemoteNew => {
                    new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                    remote_updates_available += 1;
                }
                MissingLocalDisposition::PreserveRemoteModified => {
                    new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                    conflicts += 1;
                    append_sync_log(
                        "local_vault",
                        "push",
                        &format!(
                            "🛡️ 远端存在其他设备的新修改，已阻止因本地删除/重命名而移除云端文件: {rem_rel_key}"
                        ),
                    );
                }
                MissingLocalDisposition::SafeDelete => {
                    // #807 — Physically remove the deleted file from the local cloud vault dir
                    // so subsequent pulls never resurrect it from stale files on disk.
                    let stale = target_root.join(&rem_entry.remote_rel);
                    if stale.is_file() {
                        let _ = std::fs::remove_file(&stale);
                    }
                    let prev_tomb_rev = folder_manifest
                        .tombstones
                        .get(rem_rel_key)
                        .map(|t| t.deleted_rev)
                        .unwrap_or(0);
                    folder_manifest.tombstones.insert(
                        rem_rel_key.clone(),
                        ManifestTombstone {
                            deleted_at: now_unix_secs(),
                            deleted_sha256: rem_entry.sha256.clone(),
                            deleted_rev: rem_entry.rev.max(prev_tomb_rev) + 1,
                            client_id: Some(this_client_id.clone()),
                        },
                    );
                }
            }
        }
    }

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &folder_manifest.dirs,
        &folder_manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    // Remove deleted empty folders from the local cloud vault dir (deepest first).
    let mut dirs_to_rm = deleted_dirs.clone();
    dirs_to_rm.sort_by(|a, b| b.len().cmp(&a.len()));
    for d in &dirs_to_rm {
        let p = target_root.join(d);
        if p.is_dir() {
            let _ = std::fs::remove_dir(&p);
        }
    }
    reconcile_dir_tombstones_for_push(&mut folder_manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    // #839 / #845 — Drop stale file tombstones for any path that is live in `new_files_map`.
    folder_manifest
        .tombstones
        .retain(|rel, _| !new_files_map.contains_key(rel));

    let next_renames = record_push_renames(
        local_base.as_ref(),
        &new_files_map,
        &folder_manifest.renames,
    );
    folder_manifest.version = 2;
    folder_manifest.workspace_name = workspace_folder_name(workspace);
    folder_manifest.updated_at = now_unix_secs();
    folder_manifest.encrypted = encrypted;
    folder_manifest.files = new_files_map;
    folder_manifest.dirs = merged_dirs;
    folder_manifest.renames = next_renames;
    folder_manifest.writer_client_id = Some(this_client_id.clone());

    write_sharded_local_vault_manifest(&target_root, &folder_manifest, &this_client_id);
    write_local_base_manifest_after_push_for_backend(workspace, Some("local_vault"), &folder_manifest, local_base.as_ref(), &uploaded_rels);

    // Sync & union-merge version history snapshots between local workspace and cloud drive folder
    sync_versions_dir_between(
        &workspace.join(SYNC_VERSIONS_REL),
        &target_root.join(SYNC_VERSIONS_REL),
    );

    let mode_desc = if encrypted { "加密分类备份" } else { "分类目录同步" };
    let conflict_note = if conflicts > 0 {
        format!("（检测到 {conflicts} 处多端并发修改，已自动生成冲突副本与历史快照）")
    } else {
        String::new()
    };
    let final_msg = if repair_missing {
        format!(
            "网盘目录修复性上传完成：补齐缺失文件 {repaired} 个，共同步 {uploaded} 个文件 ({}){conflict_note}",
            target_root.display()
        )
    } else {
        format!(
            "已{mode_desc} {uploaded} 个文件到网盘专用目录 ({}){conflict_note}",
            target_root.display()
        )
    };
    emit_sync_progress("local_vault", "push", 100, 100, &final_msg);
    Ok(WebdavSyncResult {
        uploaded,
        downloaded,
        message: final_msg,
        remote_updates_available,
    })
}

fn collect_vault_files_any(
    root: &Path,
    dir: &Path,
    encrypted: bool,
    out: &mut Vec<(String, PathBuf)>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            if should_skip_dir(name) || name == SYNC_META_DIR {
                continue;
            }
            collect_vault_files_any(root, &path, encrypted, out);
        } else if path.is_file() && !name.starts_with('.') && name != VAULT_MANIFEST_NAME {
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if encrypted {
                    if let Some(plain_rel) = rel_str.strip_suffix(".enc") {
                        if !plain_rel.is_empty() {
                            out.push((plain_rel.to_string(), path));
                        }
                    }
                } else if !rel_str.ends_with(".enc") && !rel_str.is_empty() {
                    out.push((rel_str, path));
                }
            }
        }
    }
}

#[cfg(test)]
pub fn cloud_vault_pull_inner(
    workspace: &Path,
    vault_dir: &Path,
    passphrase: &str,
) -> Result<WebdavSyncResult, String> {
    cloud_vault_pull_options_inner(
        workspace,
        vault_dir,
        passphrase,
        true,
        false,
        false,
        DEFAULT_MAX_VERSIONS,
    )
}

pub fn cloud_vault_pull_options_inner(
    workspace: &Path,
    vault_dir: &Path,
    passphrase: &str,
    encrypted: bool,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    if !workspace.is_dir() {
        return Err("请先打开一个笔记文件夹 (Open a workspace folder first)".into());
    }
    if !vault_dir.is_dir() {
        return Err("网盘同步目录不存在 (Cloud drive folder does not exist)".into());
    }

    let ws_name = workspace_folder_name(workspace);
    let subdir_candidate = vault_dir.join(&ws_name);
    let target_root = if auto_workspace_subdir && subdir_candidate.is_dir() {
        subdir_candidate
    } else {
        vault_dir.to_path_buf()
    };

    let manifest_path = target_root.join(VAULT_MANIFEST_NAME);
    let is_actually_encrypted = encrypted || manifest_path.exists();
    let enc_key: Option<[u8; 32]> = if is_actually_encrypted {
        if !manifest_path.exists() {
            return Err("该网盘目录中未找到加密库元数据 solomd-vault.json，请先执行一次加密备份或关闭加密开关".into());
        }
        let raw = std::fs::read_to_string(&manifest_path)
            .map_err(|e| format!("读取 solomd-vault.json 失败: {e}"))?;
        let manifest: CloudVaultManifest = serde_json::from_str(&raw)
            .map_err(|e| format!("解析 solomd-vault.json 失败: {e}"))?;
        Some(unlock_vault_manifest(&manifest, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "local_vault");
    let folder_manifest: Option<SyncFolderManifest> = read_merged_local_vault_manifest(&target_root);

    // Map remote_rel (without .enc) -> local_rel from manifest if available
    let mut remote_to_local: BTreeMap<String, String> = BTreeMap::new();
    if let Some(ref fm) = folder_manifest {
        for entry in fm.files.values() {
            let clean_rem = entry
                .remote_rel
                .strip_suffix(".enc")
                .unwrap_or(&entry.remote_rel)
                .to_string();
            remote_to_local.insert(clean_rem, entry.local_rel.clone());
        }
    }

    let mut vault_files = Vec::new();
    collect_vault_files_any(&target_root, &target_root, is_actually_encrypted, &mut vault_files);
    let total_files = vault_files.len();
    emit_sync_progress(
        "local_vault",
        "pull",
        0,
        total_files.max(1),
        format!("开始从网盘目录拉取 ({})，共 {total_files} 个文件…", target_root.display()),
    );

    let mut downloaded = 0usize;
    let mut conflicts = 0usize;
    let mut pulled_files_map: BTreeMap<String, SyncFileManifestEntry> = local_base
        .as_ref()
        .map(|b| b.files.clone())
        .unwrap_or_default();

    for (idx, (rem_rel_no_enc, file_path)) in vault_files.into_iter().enumerate() {
        let mapped_local = remote_to_local.get(&rem_rel_no_enc).cloned();
        let local_rel = mapped_local
            .clone()
            .unwrap_or_else(|| unmap_categorized_rel_path(&rem_rel_no_enc, categorize_files));
        if mapped_local.is_none() {
            if let Some(ref fm) = folder_manifest {
                if is_tombstoned_orphan_in_manifest(fm, &local_rel) {
                    continue;
                }
            }
        }

        let local_target = workspace.join(&local_rel);
        if !should_sync_file(Path::new(&local_rel)) {
            continue;
        }
        let raw_bytes = std::fs::read(&file_path)
            .map_err(|e| format!("读取网盘文件 {rem_rel_no_enc} 失败: {e}"))?;
        let plain_bytes = if let Some(ref key) = enc_key {
            // Try decrypting with `local_rel` AAD first, fallback to `rem_rel_no_enc`
            super::crypto::decrypt_bytes(key, &local_rel, &raw_bytes)
                .or_else(|_| super::crypto::decrypt_bytes(key, &rem_rel_no_enc, &raw_bytes))?
        } else {
            raw_bytes
        };
        let remote_sha = sha256_hex(&plain_bytes);

        if let Some(parent) = local_target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建本地目录失败: {e}"))?;
        }
        if local_target.exists() {
            if let Ok(existing) = std::fs::read(&local_target) {
                if existing != plain_bytes {
                    let local_sha = sha256_hex(&existing);
                    let base_sha = local_base
                        .as_ref()
                        .and_then(|m| m.files.get(&local_rel))
                        .map(|e| e.sha256.as_str());

                    if base_sha == Some(remote_sha.as_str()) {
                        // Cloud file has NOT changed since our last sync (`remote_sha == base_sha`),
                        // whereas local file has newer unsynced edits (`local_sha != base_sha`).
                        // Keep the newer local file untouched so it can be pushed on the next sync!
                        continue;
                    }

                    if base_sha != Some(local_sha.as_str()) {
                        // Multi-device conflict: local file has unsynced edits (`local_sha != base_sha`)
                        // AND cloud file also differs (`remote_sha != local_sha`)!
                        // Save BOTH a version snapshot AND a side-by-side conflict copy file.
                        let _ = save_local_version_snapshot(
                            workspace,
                            &local_rel,
                            &existing,
                            "多端冲突备份 (本地未同步修改)",
                            max_versions,
                        );
                        let _ = write_conflict_copy_file(
                            workspace,
                            &local_rel,
                            &existing,
                            &device_hostname(),
                        );
                        conflicts += 1;
                    } else {
                        let _ = save_local_version_snapshot(
                            workspace,
                            &local_rel,
                            &existing,
                            "网盘拉取覆盖前备份",
                            max_versions,
                        );
                    }
                    let write_bytes = if let Some(ref fm) = folder_manifest {
                        resolve_pull_tree_order_bytes(workspace, &local_rel, &local_target, plain_bytes.clone(), fm)
                    } else {
                        plain_bytes.clone()
                    };
                    std::fs::write(&local_target, &write_bytes)
                        .map_err(|e| format!("写入文件 {local_rel} 失败: {e}"))?;
                }
            }
        } else {
            std::fs::write(&local_target, &plain_bytes)
                .map_err(|e| format!("写入文件 {local_rel} 失败: {e}"))?;
        }

        let remote_rel_stored = if is_actually_encrypted {
            format!("{rem_rel_no_enc}.enc")
        } else {
            rem_rel_no_enc.clone()
        };
        pulled_files_map.insert(
            local_rel.clone(),
            SyncFileManifestEntry {
                local_rel: local_rel.clone(),
                remote_rel: remote_rel_stored,
                sha256: remote_sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted: is_actually_encrypted,
                client_id: None,
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        downloaded += 1;
        emit_sync_progress(
            "local_vault",
            "pull",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已还原: {local_rel}", idx + 1, total_files),
        );
    }

    let pulled_dirs = folder_manifest
        .as_ref()
        .map(|m| m.dirs.clone())
        .unwrap_or_default();
    if let Some(ref fm) = folder_manifest {
        let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
            workspace,
            fm,
            local_base.as_ref(),
            max_versions,
            "local_vault",
        );
        conflicts += rename_conflicts;
        let _ = sync_local_dirs_from_manifest(workspace, fm, local_base.as_ref(), "local_vault");
    }

    let updated_base = SyncFolderManifest {
        version: 1,
        workspace_name: workspace_folder_name(workspace),
        updated_at: now_unix_secs(),
        encrypted: is_actually_encrypted,
        vault_crypto: folder_manifest.and_then(|m| m.vault_crypto),
        files: pulled_files_map,
        dirs: pulled_dirs,
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    };
    write_local_base_manifest_for_backend(workspace, "local_vault", &updated_base);

    // Also pull & union-merge version snapshots between the cloud drive folder and local workspace
    sync_versions_dir_between(
        &target_root.join(SYNC_VERSIONS_REL),
        &workspace.join(SYNC_VERSIONS_REL),
    );

    let conflict_note = if conflicts > 0 {
        format!("（检测到 {conflicts} 处多端并发修改，已自动生成冲突副本并保留历史快照）")
    } else {
        String::new()
    };
    let final_msg = format!(
        "已从网盘专用目录同步还原 {downloaded} 个文件 ({}){conflict_note}",
        target_root.display()
    );
    emit_sync_progress("local_vault", "pull", 100, 100, &final_msg);
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: final_msg,
        remote_updates_available: 0,
    })
}

/// Sync all notes & attachments in `workspace` into a local personal cloud drive
/// directory (`vault_dir`, e.g. 百度网盘 / 阿里云盘 / 夸克网盘 / 坚果云 / OneDrive / iCloud),
/// creating a dedicated workspace folder and organizing files into categorized folders.
#[tauri::command]
pub async fn cloud_vault_push_workspace(
    app: tauri::AppHandle,
    workspace: String,
    vault_dir: String,
    passphrase: String,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    repair_missing: Option<bool>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    log_sync_trigger_reason("local_vault", "push", trigger_reason.as_deref());
    if let Ok(ws) = validate_workspace_dir(&workspace, "") {
        mark_pending_local_push_for_backend(&ws, "local_vault", trigger_reason.as_deref());
    }
    let ws_copy = workspace.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let ws = validate_workspace_dir(&workspace, "请先打开一个笔记文件夹 (Open a workspace folder first)")?;
        cloud_vault_push_full_options_inner(
            &ws,
            Path::new(vault_dir.trim()),
            &passphrase,
            encrypted.unwrap_or(true),
            auto_workspace_subdir.unwrap_or(true),
            categorize_files.unwrap_or(false),
            max_versions.unwrap_or(DEFAULT_MAX_VERSIONS),
            repair_missing.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("join: {e}"))
    .and_then(|inner| inner);
    if res.is_ok() {
        if let Ok(ws) = validate_workspace_dir(&ws_copy, "") {
            clear_pending_local_push_for_backend(&ws, "local_vault");
        }
    }
    finalize_sync_command_result("local_vault", "push", res)
}

/// Sync notes & attachments from a local personal cloud drive directory (`vault_dir`)
/// back into `workspace`, preserving version history before overwriting modified files.
#[tauri::command]
pub async fn cloud_vault_pull_workspace(
    app: tauri::AppHandle,
    workspace: String,
    vault_dir: String,
    passphrase: String,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    log_sync_trigger_reason("local_vault", "pull", trigger_reason.as_deref());
    let res = tauri::async_runtime::spawn_blocking(move || {
        let ws = validate_workspace_dir(&workspace, "请先打开一个笔记文件夹 (Open a workspace folder first)")?;
        cloud_vault_pull_options_inner(
            &ws,
            Path::new(vault_dir.trim()),
            &passphrase,
            encrypted.unwrap_or(true),
            auto_workspace_subdir.unwrap_or(true),
            categorize_files.unwrap_or(false),
            max_versions.unwrap_or(DEFAULT_MAX_VERSIONS),
        )
    })
    .await
    .map_err(|e| format!("join: {e}"))
    .and_then(|inner| inner);
    finalize_sync_command_result("local_vault", "pull", res)
}

// ─────────────────────────────────────────────────────────────────────────────
// Solution 3: Direct Personal Cloud Drive OpenAPI (百度网盘 / 阿里云盘 / OneDrive / Dropbox)
// Packs all workspace files into a compressed ZIP archive and encrypts the entire
// archive with Argon2id + XChaCha20-Poly1305 (`solomd-vault.enc`), so even
// filenames and directory structure remain 100% hidden from the cloud provider.
// ─────────────────────────────────────────────────────────────────────────────

const BUNDLE_MAGIC: &[u8; 5] = b"SLMB\x01";
const BUNDLE_AAD: &str = "solomd-cloud-bundle-v1";
const BUNDLE_FILENAME: &str = "solomd-vault.enc";

pub fn pack_encrypted_vault_bundle(
    workspace: &Path,
    passphrase: &str,
) -> Result<(Vec<u8>, usize), String> {
    if !workspace.is_dir() {
        return Err("请先打开一个笔记文件夹 (Open a workspace folder first)".into());
    }
    let (manifest, key) = create_vault_manifest(passphrase)?;
    let manifest_bytes =
        serde_json::to_vec(&manifest).map_err(|e| format!("序列化加密元数据失败: {e}"))?;

    snapshot_workspace_tree_order_for_push(workspace);
    let mut files = Vec::new();
    collect_local_files(workspace, workspace, &mut files);

    let mut zip_buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut zip_buf);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (rel, full_path) in &files {
            let bytes =
                std::fs::read(full_path).map_err(|e| format!("读取文件 {rel} 失败: {e}"))?;
            zip.start_file(rel, options)
                .map_err(|e| format!("打包文件 {rel} 失败: {e}"))?;
            std::io::Write::write_all(&mut zip, &bytes)
                .map_err(|e| format!("写入压缩包 {rel} 失败: {e}"))?;
        }
        zip.finish()
            .map_err(|e| format!("完成压缩包打包失败: {e}"))?;
    }

    let plain_zip = zip_buf.into_inner();
    let cipher_zip = super::crypto::encrypt_bytes(&key, BUNDLE_AAD, &plain_zip)?;

    let manifest_len = manifest_bytes.len() as u32;
    let mut out =
        Vec::with_capacity(BUNDLE_MAGIC.len() + 4 + manifest_bytes.len() + cipher_zip.len());
    out.extend_from_slice(BUNDLE_MAGIC);
    out.extend_from_slice(&manifest_len.to_le_bytes());
    out.extend_from_slice(&manifest_bytes);
    out.extend_from_slice(&cipher_zip);

    Ok((out, files.len()))
}

pub fn unpack_encrypted_vault_bundle(
    workspace: &Path,
    bundle_bytes: &[u8],
    passphrase: &str,
) -> Result<usize, String> {
    if !workspace.is_dir() {
        return Err("请先打开一个笔记文件夹 (Open a workspace folder first)".into());
    }
    if bundle_bytes.len() < BUNDLE_MAGIC.len() + 4 {
        return Err("网盘加密包数据损坏或格式无效 (Invalid encrypted vault bundle)".into());
    }
    if &bundle_bytes[..BUNDLE_MAGIC.len()] != BUNDLE_MAGIC {
        return Err("不是有效的 SoloMD 加密网盘备份包 (Unrecognized bundle magic)".into());
    }
    let len_offset = BUNDLE_MAGIC.len();
    let manifest_len = u32::from_le_bytes([
        bundle_bytes[len_offset],
        bundle_bytes[len_offset + 1],
        bundle_bytes[len_offset + 2],
        bundle_bytes[len_offset + 3],
    ]) as usize;
    let manifest_start = len_offset + 4;
    let manifest_end = manifest_start.saturating_add(manifest_len);
    if bundle_bytes.len() <= manifest_end {
        return Err("网盘加密包元数据长度异常 (Corrupted bundle manifest)".into());
    }

    let manifest: CloudVaultManifest =
        serde_json::from_slice(&bundle_bytes[manifest_start..manifest_end])
            .map_err(|e| format!("解析加密包元数据失败: {e}"))?;
    let key = unlock_vault_manifest(&manifest, passphrase)?;
    let cipher_zip = &bundle_bytes[manifest_end..];
    let plain_zip = super::crypto::decrypt_bytes(&key, BUNDLE_AAD, cipher_zip)?;

    let reader = std::io::Cursor::new(plain_zip);
    let mut archive =
        zip::ZipArchive::new(reader).map_err(|e| format!("解压网盘加密包失败: {e}"))?;

    let mut extracted = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("读取压缩条目失败: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        let clean_segs: Vec<&str> = raw_name
            .split('/')
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .collect();
        if clean_segs.is_empty() {
            continue;
        }
        let rel_path = clean_segs.join("/");
        let target = workspace.join(&rel_path);
        if !should_sync_file(Path::new(&rel_path)) {
            continue;
        }
        let mut buf = Vec::with_capacity(entry.size() as usize);
        std::io::Read::read_to_end(&mut entry, &mut buf)
            .map_err(|e| format!("读取条目 {rel_path} 失败: {e}"))?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建本地目录失败: {e}"))?;
        }
        let unchanged = target.exists()
            && std::fs::read(&target)
                .map(|existing| existing == buf)
                .unwrap_or(false);
        if !unchanged {
            std::fs::write(&target, &buf)
                .map_err(|e| format!("写入文件 {rel_path} 失败: {e}"))?;
        }
        extracted += 1;
    }

    Ok(extracted)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceAuthStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_url: String,
    pub qrcode_url: Option<String>,
    pub interval: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceAuthPoll {
    pub status: String,
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub message: String,
}

#[tauri::command]
pub async fn cloud_api_start_device_auth(
    provider: String,
    client_id: String,
) -> Result<DeviceAuthStart, String> {
    let prov = provider.trim().to_ascii_lowercase();
    let custom_cid = client_id.trim();
    let cid = if !custom_cid.is_empty() {
        custom_cid
    } else {
        match prov.as_str() {
            "baidu" => DEFAULT_BAIDU_OAUTH_CLIENT_ID,
            "onedrive" => DEFAULT_ONEDRIVE_OAUTH_CLIENT_ID,
            "gdrive" => DEFAULT_GDRIVE_OAUTH_CLIENT_ID,
            "alipan" => DEFAULT_ALIPAN_OAUTH_CLIENT_ID,
            "dropbox" => DEFAULT_DROPBOX_OAUTH_CLIENT_ID,
            _ => return Err("请先填写开放平台 AppKey / Client ID，或使用「一键浏览器免 Key 授权」".into()),
        }
    };
    let client = build_client()?;
    match prov.as_str() {
        "baidu" => {
            let url = format!(
                "https://openapi.baidu.com/oauth/2.0/device/code?response_type=device_code&client_id={}&scope=basic,netdisk",
                percent_encode_segment(cid)
            );
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("请求百度网盘设备授权失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析百度网盘响应失败: {e}"))?;
            if let Some(err) = json.get("error_description").and_then(|v| v.as_str()) {
                return Err(format!("百度网盘授权错误: {err}"));
            }
            let device_code = json
                .get("device_code")
                .and_then(|v| v.as_str())
                .ok_or("未返回 device_code")?
                .to_string();
            let user_code = json
                .get("user_code")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let verification_url = json
                .get("verification_url")
                .and_then(|v| v.as_str())
                .unwrap_or("https://openapi.baidu.com/device")
                .to_string();
            let qrcode_url = json
                .get("qrcode_url")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let interval = json.get("interval").and_then(|v| v.as_u64()).unwrap_or(5);
            Ok(DeviceAuthStart {
                device_code,
                user_code: user_code.clone(),
                verification_url: verification_url.clone(),
                qrcode_url,
                interval,
                message: format!(
                    "请在浏览器打开 {verification_url} 并输入授权码 【{user_code}】（或扫描二维码），完成后点击「完成授权获取 Token」"
                ),
            })
        }
        "onedrive" => {
            let resp = client
                .post("https://login.microsoftonline.com/common/oauth2/v2.0/devicecode")
                .form(&[
                    ("client_id", cid),
                    ("scope", "Files.ReadWrite offline_access"),
                ])
                .send()
                .await
                .map_err(|e| format!("请求 OneDrive 设备授权失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析 OneDrive 响应失败: {e}"))?;
            if let Some(err) = json.get("error_description").and_then(|v| v.as_str()) {
                return Err(format!("OneDrive 授权错误: {err}"));
            }
            let device_code = json
                .get("device_code")
                .and_then(|v| v.as_str())
                .ok_or("未返回 device_code")?
                .to_string();
            let user_code = json
                .get("user_code")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let verification_url = json
                .get("verification_uri")
                .and_then(|v| v.as_str())
                .unwrap_or("https://microsoft.com/devicelogin")
                .to_string();
            let interval = json.get("interval").and_then(|v| v.as_u64()).unwrap_or(5);
            Ok(DeviceAuthStart {
                device_code,
                user_code: user_code.clone(),
                verification_url: verification_url.clone(),
                qrcode_url: None,
                interval,
                message: format!(
                    "请在浏览器打开 {verification_url} 并输入代码 【{user_code}】，授权后点击「完成授权获取 Token」"
                ),
            })
        }
        "gdrive" => {
            let resp = client
                .post("https://oauth2.googleapis.com/device/code")
                .form(&[
                    ("client_id", cid),
                    ("scope", "https://www.googleapis.com/auth/drive.file"),
                ])
                .send()
                .await
                .map_err(|e| format!("请求 Google Drive 设备授权失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析 Google Drive 响应失败: {e}"))?;
            if let Some(err) = json.get("error_description").and_then(|v| v.as_str()) {
                return Err(format!("Google Drive 授权错误: {err}"));
            }
            let device_code = json
                .get("device_code")
                .and_then(|v| v.as_str())
                .ok_or("未返回 device_code")?
                .to_string();
            let user_code = json
                .get("user_code")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let verification_url = json
                .get("verification_url")
                .or_else(|| json.get("verification_uri"))
                .and_then(|v| v.as_str())
                .unwrap_or("https://www.google.com/device")
                .to_string();
            let interval = json.get("interval").and_then(|v| v.as_u64()).unwrap_or(5);
            Ok(DeviceAuthStart {
                device_code,
                user_code: user_code.clone(),
                verification_url: verification_url.clone(),
                qrcode_url: None,
                interval,
                message: format!(
                    "请在浏览器打开 {verification_url} 并输入代码 【{user_code}】，授权后点击「完成授权获取 Token」"
                ),
            })
        }
        other => Err(format!(
            "当前网盘 ({other}) 请使用上方「一键浏览器免 Key 授权」或直接粘贴 Access Token"
        )),
    }
}

#[tauri::command]
pub async fn cloud_api_poll_device_auth(
    provider: String,
    client_id: String,
    client_secret: String,
    device_code: String,
) -> Result<DeviceAuthPoll, String> {
    let client = build_client()?;
    let prov = provider.trim().to_ascii_lowercase();
    let custom_cid = client_id.trim();
    let cid = if !custom_cid.is_empty() {
        custom_cid
    } else {
        match prov.as_str() {
            "baidu" => DEFAULT_BAIDU_OAUTH_CLIENT_ID,
            "onedrive" => DEFAULT_ONEDRIVE_OAUTH_CLIENT_ID,
            "gdrive" => DEFAULT_GDRIVE_OAUTH_CLIENT_ID,
            _ => custom_cid,
        }
    };
    match prov.as_str() {
        "baidu" => {
            let url = format!(
                "https://openapi.baidu.com/oauth/2.0/token?grant_type=device_token&code={}&client_id={}&client_secret={}",
                percent_encode_segment(device_code.trim()),
                percent_encode_segment(cid),
                percent_encode_segment(client_secret.trim()),
            );
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("轮询百度网盘 Token 失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析百度网盘 Token 失败: {e}"))?;
            if let Some(token) = json.get("access_token").and_then(|v| v.as_str()) {
                return Ok(DeviceAuthPoll {
                    status: "ok".into(),
                    access_token: Some(token.to_string()),
                    refresh_token: json
                        .get("refresh_token")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    message: "百度网盘授权成功！已自动填入 Access Token".into(),
                });
            }
            let err = json
                .get("error_description")
                .or_else(|| json.get("error"))
                .and_then(|v| v.as_str())
                .unwrap_or("等待扫码授权中");
            Ok(DeviceAuthPoll {
                status: "pending".into(),
                access_token: None,
                refresh_token: None,
                message: format!("尚未完成授权: {err}"),
            })
        }
        "onedrive" => {
            let resp = client
                .post("https://login.microsoftonline.com/common/oauth2/v2.0/token")
                .form(&[
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                    ("client_id", cid),
                    ("device_code", device_code.trim()),
                ])
                .send()
                .await
                .map_err(|e| format!("轮询 OneDrive Token 失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析 OneDrive Token 失败: {e}"))?;
            if let Some(token) = json.get("access_token").and_then(|v| v.as_str()) {
                return Ok(DeviceAuthPoll {
                    status: "ok".into(),
                    access_token: Some(token.to_string()),
                    refresh_token: json
                        .get("refresh_token")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    message: "OneDrive 授权成功！已自动填入 Access Token".into(),
                });
            }
            let err = json
                .get("error_description")
                .or_else(|| json.get("error"))
                .and_then(|v| v.as_str())
                .unwrap_or("等待授权中");
            Ok(DeviceAuthPoll {
                status: "pending".into(),
                access_token: None,
                refresh_token: None,
                message: format!("尚未完成授权: {err}"),
            })
        }
        "gdrive" => {
            let resp = client
                .post("https://oauth2.googleapis.com/token")
                .form(&[
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                    ("client_id", cid),
                    ("client_secret", client_secret.trim()),
                    ("device_code", device_code.trim()),
                ])
                .send()
                .await
                .map_err(|e| format!("轮询 Google Drive Token 失败: {e}"))?;
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析 Google Drive Token 失败: {e}"))?;
            if let Some(token) = json.get("access_token").and_then(|v| v.as_str()) {
                return Ok(DeviceAuthPoll {
                    status: "ok".into(),
                    access_token: Some(token.to_string()),
                    refresh_token: json
                        .get("refresh_token")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    message: "Google Drive 授权成功！已自动填入 Access Token".into(),
                });
            }
            let err = json
                .get("error_description")
                .or_else(|| json.get("error"))
                .and_then(|v| v.as_str())
                .unwrap_or("等待授权中");
            Ok(DeviceAuthPoll {
                status: "pending".into(),
                access_token: None,
                refresh_token: None,
                message: format!("尚未完成授权: {err}"),
            })
        }
        other => Err(format!("不支持的设备码轮询类型: {other}")),
    }
}

fn build_cloud_remote_file_path(provider: &str, remote_dir: &str) -> (String, String) {
    let cleaned = remote_dir.trim().replace('\\', "/");
    let trimmed = cleaned.trim_matches('/');
    let dir = if trimmed.is_empty() {
        if provider == "baidu" {
            "/apps/SoloMD".to_string()
        } else {
            "/SoloMD".to_string()
        }
    } else if provider == "baidu" && !trimmed.starts_with("apps/") {
        format!("/apps/{trimmed}")
    } else {
        format!("/{trimmed}")
    };
    let full = format!("{dir}/{BUNDLE_FILENAME}");
    (dir, full)
}

async fn baidu_upload_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let (_, full_path) = build_cloud_remote_file_path("baidu", remote_dir);
    baidu_upload_single_file(client, token, &full_path, bundle).await
}

async fn baidu_download_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let (dir_path, full_path) = build_cloud_remote_file_path("baidu", remote_dir);
    let list_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir={}&access_token={}",
        percent_encode_segment(&dir_path),
        percent_encode_segment(token)
    );
    let (status, list_json) = send_json_with_retry(client, 3, 400, |c| {
        c.get(&list_url).header("User-Agent", "pan.baidu.com")
    })
    .await
    .map_err(|e| format!("百度网盘目录查询失败: {e}"))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
    }
    let errno = list_json.get("errno").and_then(|v| v.as_i64()).unwrap_or(0);
    if errno != 0 {
        let errmsg = list_json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
            return Err(auth_err);
        }
        return Err(format!("百度网盘 API 返回错误码 errno={errno}: {list_json}"));
    }
    let items = list_json
        .get("list")
        .and_then(|v| v.as_array())
        .ok_or("百度网盘未返回文件列表")?;
    let fs_id = items
        .iter()
        .find(|item| {
            item.get("path").and_then(|p| p.as_str()) == Some(full_path.as_str())
                || item.get("server_filename").and_then(|n| n.as_str()) == Some(BUNDLE_FILENAME)
        })
        .and_then(|item| item.get("fs_id"))
        .and_then(|v| v.as_u64())
        .ok_or_else(|| format!("百度网盘目录 {dir_path} 下未找到加密备份包 {BUNDLE_FILENAME}"))?;

    let meta_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&fsids=[{fs_id}]&dlink=1&access_token={}",
        percent_encode_segment(token)
    );
    let meta_resp = client
        .get(&meta_url)
        .header("User-Agent", "pan.baidu.com")
        .send()
        .await
        .map_err(|e| format!("获取百度网盘下载地址失败: {e}"))?;
    let meta_json: serde_json::Value = meta_resp
        .json()
        .await
        .map_err(|e| format!("解析百度网盘下载地址失败: {e}"))?;
    let dlink = meta_json
        .get("list")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("dlink"))
        .and_then(|v| v.as_str())
        .ok_or("百度网盘未返回有效 dlink")?;

    let dl_url = format!("{dlink}&access_token={}", percent_encode_segment(token));
    let dl_resp = client
        .get(&dl_url)
        .header("User-Agent", "pan.baidu.com")
        .send()
        .await
        .map_err(|e| format!("下载百度网盘加密包失败: {e}"))?;
    if !dl_resp.status().is_success() {
        return Err(format!("下载百度网盘加密包返回 HTTP {}", dl_resp.status()));
    }
    dl_resp
        .bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("读取百度网盘加密包字节失败: {e}"))
}

async fn alipan_get_drive_id(client: &reqwest::Client, token: &str) -> Result<String, String> {
    let (status, json) = send_json_with_retry(client, 3, 400, |c| {
        c.post("https://openapi.alipan.com/adrive/v1.0/user/getDriveInfo")
            .bearer_auth(token)
            .json(&serde_json::json!({}))
    })
    .await
    .map_err(|e| format!("请求阿里云盘 getDriveInfo 失败: {e}"))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("阿里云盘授权已过期或无效 (HTTP 401)，请重新获取 Access Token".into());
    }
    if let Some(id) = json
        .get("backup_drive_id")
        .or_else(|| json.get("default_drive_id"))
        .and_then(|v| v.as_str())
    {
        if !id.is_empty() {
            return Ok(id.to_string());
        }
    }
    Err(format!("未能获取阿里云盘 drive_id: {json}"))
}

async fn alipan_find_file_id(
    client: &reqwest::Client,
    token: &str,
    drive_id: &str,
    parent_file_id: &str,
    name: &str,
) -> Result<Option<String>, String> {
    let (status, json) = send_json_with_retry(client, 3, 400, |c| {
        c.post("https://openapi.alipan.com/adrive/v1.0/openFile/list")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "drive_id": drive_id,
                "parent_file_id": parent_file_id,
                "limit": 100
            }))
    })
    .await
    .map_err(|e| format!("查询阿里云盘目录失败: {e}"))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("阿里云盘授权已过期或无效 (HTTP 401)，请重新获取 Access Token".into());
    }
    let items = json.get("items").and_then(|v| v.as_array());
    if let Some(arr) = items {
        for item in arr {
            if item.get("name").and_then(|v| v.as_str()) == Some(name) {
                if let Some(fid) = item.get("file_id").and_then(|v| v.as_str()) {
                    return Ok(Some(fid.to_string()));
                }
            }
        }
    }
    Ok(None)
}

async fn alipan_ensure_folder(
    client: &reqwest::Client,
    token: &str,
    drive_id: &str,
    remote_dir: &str,
) -> Result<String, String> {
    let mut parent_id = "root".to_string();
    let cleaned = remote_dir.trim().replace('\\', "/");
    let segs: Vec<&str> = cleaned
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    let target_segs = if segs.is_empty() {
        vec!["SoloMD"]
    } else {
        segs
    };
    for seg in target_segs {
        if let Some(existing) = alipan_find_file_id(client, token, drive_id, &parent_id, seg).await?
        {
            parent_id = existing;
            continue;
        }
        let create_resp = client
            .post("https://openapi.alipan.com/adrive/v1.0/openFile/create")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "drive_id": drive_id,
                "parent_file_id": parent_id,
                "name": seg,
                "type": "folder",
                "check_name_mode": "refuse"
            }))
            .send()
            .await
            .map_err(|e| format!("创建阿里云盘目录 {seg} 失败: {e}"))?;
        let json: serde_json::Value = create_resp
            .json()
            .await
            .map_err(|e| format!("解析阿里云盘目录创建结果失败: {e}"))?;
        parent_id = json
            .get("file_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("阿里云盘未返回目录 file_id: {json}"))?
            .to_string();
    }
    Ok(parent_id)
}

async fn alipan_upload_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let drive_id = alipan_get_drive_id(client, token).await?;
    let folder_id = alipan_ensure_folder(client, token, &drive_id, remote_dir).await?;

    if let Some(old_file_id) =
        alipan_find_file_id(client, token, &drive_id, &folder_id, BUNDLE_FILENAME).await?
    {
        let _ = client
            .post("https://openapi.alipan.com/adrive/v1.0/openFile/delete")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "drive_id": drive_id,
                "file_id": old_file_id
            }))
            .send()
            .await;
    }

    let create_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/create")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "parent_file_id": folder_id,
            "name": BUNDLE_FILENAME,
            "type": "file",
            "check_name_mode": "overwrite",
            "size": bundle.len(),
            "part_info_list": [{ "part_number": 1 }]
        }))
        .send()
        .await
        .map_err(|e| format!("阿里云盘创建上传任务失败: {e}"))?;
    let create_json: serde_json::Value = create_resp
        .json()
        .await
        .map_err(|e| format!("解析阿里云盘上传任务失败: {e}"))?;
    let file_id = create_json
        .get("file_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 file_id: {create_json}"))?;
    let upload_id = create_json
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 upload_id: {create_json}"))?;
    let upload_url = create_json
        .get("part_info_list")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|p| p.get("upload_url"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 upload_url: {create_json}"))?;

    let put_resp = client
        .put(upload_url)
        .body(bundle)
        .send()
        .await
        .map_err(|e| format!("上传数据到阿里云盘失败: {e}"))?;
    if !put_resp.status().is_success() {
        return Err(format!("阿里云盘分片上传返回 HTTP {}", put_resp.status()));
    }

    let complete_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/complete")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "file_id": file_id,
            "upload_id": upload_id
        }))
        .send()
        .await
        .map_err(|e| format!("完成阿里云盘上传请求失败: {e}"))?;
    if !complete_resp.status().is_success() {
        let t = complete_resp.text().await.unwrap_or_default();
        return Err(format!("阿里云盘确认上传失败: {t}"));
    }
    Ok(())
}

async fn alipan_download_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let drive_id = alipan_get_drive_id(client, token).await?;
    let folder_id = alipan_ensure_folder(client, token, &drive_id, remote_dir).await?;
    let file_id = alipan_find_file_id(client, token, &drive_id, &folder_id, BUNDLE_FILENAME)
        .await?
        .ok_or_else(|| format!("阿里云盘目录中未找到加密备份包 {BUNDLE_FILENAME}"))?;

    let dl_meta_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/getDownloadUrl")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "file_id": file_id,
            "expire_sec": 900
        }))
        .send()
        .await
        .map_err(|e| format!("获取阿里云盘下载链接失败: {e}"))?;
    let dl_meta: serde_json::Value = dl_meta_resp
        .json()
        .await
        .map_err(|e| format!("解析阿里云盘下载链接失败: {e}"))?;
    let url = dl_meta
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回下载 url: {dl_meta}"))?;

    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载阿里云盘加密包失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载阿里云盘加密包返回 HTTP {}", resp.status()));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("读取阿里云盘加密包失败: {e}"))
}

async fn onedrive_upload_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let (_, full_path) = build_cloud_remote_file_path("onedrive", remote_dir);
    let encoded_path = encode_rel_segments(full_path.trim_start_matches('/'));
    let url = format!("https://graph.microsoft.com/v1.0/me/drive/root:/{encoded_path}:/content");
    let resp = client
        .put(&url)
        .bearer_auth(token)
        .header("Content-Type", "application/octet-stream")
        .body(bundle)
        .send()
        .await
        .map_err(|e| format!("OneDrive 上传失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("OneDrive 上传返回 HTTP {status}: {text}"));
    }
    Ok(())
}

async fn onedrive_download_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let (_, full_path) = build_cloud_remote_file_path("onedrive", remote_dir);
    let encoded_path = encode_rel_segments(full_path.trim_start_matches('/'));
    let url = format!("https://graph.microsoft.com/v1.0/me/drive/root:/{encoded_path}:/content");
    let resp = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("OneDrive 下载失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("OneDrive 下载返回 HTTP {status}: {text}"));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("读取 OneDrive 加密包失败: {e}"))
}

async fn dropbox_upload_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let (_, full_path) = build_cloud_remote_file_path("dropbox", remote_dir);
    let arg = serde_json::json!({
        "path": full_path,
        "mode": "overwrite",
        "mute": true
    })
    .to_string();
    let resp = client
        .post("https://content.dropboxapi.com/2/files/upload")
        .bearer_auth(token)
        .header("Dropbox-API-Arg", arg)
        .header("Content-Type", "application/octet-stream")
        .body(bundle)
        .send()
        .await
        .map_err(|e| format!("Dropbox 上传失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Dropbox 上传返回 HTTP {status}: {text}"));
    }
    Ok(())
}

async fn dropbox_download_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let (_, full_path) = build_cloud_remote_file_path("dropbox", remote_dir);
    let arg = serde_json::json!({ "path": full_path }).to_string();
    let resp = client
        .post("https://content.dropboxapi.com/2/files/download")
        .bearer_auth(token)
        .header("Dropbox-API-Arg", arg)
        .send()
        .await
        .map_err(|e| format!("Dropbox 下载失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Dropbox 下载返回 HTTP {status}: {text}"));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("读取 Dropbox 加密包失败: {e}"))
}

/// Pure-Rust RFC 1321 MD5 digest (hex string) for Baidu Netdisk `xpan` `block_list`.
pub(crate) fn md5_hex(data: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
        0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
        0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
        0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
        0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
        0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
        0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
        0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];

    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, w) in chunk.chunks_exact(4).enumerate() {
            m[i] = u32::from_le_bytes([w[0], w[1], w[2], w[3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    super::crypto::hex_encode(&out)
}

#[derive(Debug, Clone, Default)]
struct BaiduUploadTiming {
    precreate_ms: u128,
    upload_ms: u128,
    create_ms: u128,
    rapid_upload: bool,
    fallback_pcs: bool,
    remote_meta: Option<BaiduRemoteFileMeta>,
}

impl BaiduUploadTiming {
    fn total_ms(&self) -> u128 {
        self.precreate_ms + self.upload_ms + self.create_ms
    }

    fn format_breakdown(&self) -> String {
        if self.fallback_pcs {
            format!("PCS直传 {}ms", self.upload_ms)
        } else if self.rapid_upload {
            format!(
                "秒传 precreate {}ms + create {}ms",
                self.precreate_ms, self.create_ms
            )
        } else {
            format!(
                "precreate {}ms + 分片 {}ms + create {}ms",
                self.precreate_ms, self.upload_ms, self.create_ms
            )
        }
    }
}

async fn baidu_delete_remote_files(
    client: &reqwest::Client,
    token: &str,
    full_remote_paths: &[String],
) {
    if full_remote_paths.is_empty() {
        return;
    }
    use futures_util::StreamExt as _;
    let url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&opera=delete&access_token={}",
        percent_encode_segment(token)
    );
    // #893 — Delete chunks of 100 concurrently (bounded) instead of serially; each call is
    // `async=1` so most of the wall time is API round-trip latency.
    let chunks: Vec<Vec<String>> = full_remote_paths
        .chunks(100)
        .map(|chunk| chunk.to_vec())
        .collect();
    let mut stream = Box::pin(
        futures_util::stream::iter(chunks.into_iter())
            .map(|chunk| {
                let client_c = client.clone();
                let url_c = url.clone();
                async move {
                    let filelist = serde_json::json!(chunk).to_string();
                    let _ = client_c
                        .post(&url_c)
                        .header("User-Agent", "pan.baidu.com")
                        .form(&[("async", "1"), ("filelist", filelist.as_str())])
                        .send()
                        .await;
                }
            })
            .buffer_unordered(3),
    );
    while stream.next().await.is_some() {}
}

#[allow(dead_code)]
async fn baidu_delete_remote_file(
    client: &reqwest::Client,
    token: &str,
    full_remote_path: &str,
) {
    baidu_delete_remote_files(client, token, &[full_remote_path.to_string()]).await;
}

/// #903 — Server-side rename/move specification for Baidu Netdisk `xpan/file?method=filemanager`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum BaiduMoveOp {
    /// Same parent directory (`opera=rename`): `[{"path": old_full, "newname": new_name}]`.
    Rename { old_full: String, new_name: String },
    /// Different parent directory (`opera=move`): `[{"path": old_full, "dest": new_parent, "newname": new_name, "ondup": "fail"}]`.
    Move {
        old_full: String,
        dest_dir: String,
        new_name: String,
    },
}

fn split_baidu_full_path(full_path: &str) -> Option<(&str, &str)> {
    let trimmed = full_path.trim_end_matches('/');
    let (parent, name) = trimmed.rsplit_once('/')?;
    if name.is_empty() {
        return None;
    }
    let parent = if parent.is_empty() { "/" } else { parent };
    Some((parent, name))
}

fn build_baidu_move_request(
    ws_remote_root: &str,
    old_remote_rel: &str,
    new_remote_rel: &str,
) -> Option<BaiduMoveOp> {
    let root = ws_remote_root.trim_end_matches('/');
    let old_rel = old_remote_rel.trim_matches('/');
    let new_rel = new_remote_rel.trim_matches('/');
    if old_rel.is_empty() || new_rel.is_empty() || old_rel == new_rel {
        return None;
    }
    let old_full = format!("{root}/{old_rel}");
    let new_full = format!("{root}/{new_rel}");
    let (old_parent, _) = split_baidu_full_path(&old_full)?;
    let (new_parent, new_name) = split_baidu_full_path(&new_full)?;
    if old_parent == new_parent {
        Some(BaiduMoveOp::Rename {
            old_full,
            new_name: new_name.to_string(),
        })
    } else {
        Some(BaiduMoveOp::Move {
            old_full,
            dest_dir: new_parent.to_string(),
            new_name: new_name.to_string(),
        })
    }
}

/// #903 — Parse Baidu Netdisk `filemanager?opera=rename|move` JSON response.
/// - Returns `Err(auth_msg)` on expired/invalid OAuth token so the sync aborts cleanly.
/// - Returns `Ok(true)` only when top-level `errno == 0` AND no per-item failure exists in `info`.
/// - Returns `Ok(false)` on non-fatal errors (e.g. `-8` target already exists, `-9` source missing)
///   so the caller safely falls back to normal upload + delete.
fn parse_baidu_filemanager_move_response(json: &serde_json::Value) -> Result<bool, String> {
    let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
    let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
        return Err(auth_err);
    }
    if errno != 0 {
        return Ok(false);
    }
    if let Some(info) = json.get("info").and_then(|v| v.as_array()) {
        for item in info {
            let item_errno = item.get("errno").and_then(|v| v.as_i64()).unwrap_or(0);
            if item_errno != 0 {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// Ensure a destination directory exists on Baidu Netdisk (`method=create`, `isdir=1`, `rtype=0`)
/// before issuing `filemanager?opera=move`.
async fn baidu_ensure_remote_dir(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
    full_dir_path: &str,
    created_dirs: &mut HashSet<String>,
) -> Result<(), String> {
    let root = ws_remote_root.trim_end_matches('/');
    let target = full_dir_path.trim_end_matches('/');
    if target.is_empty() || target == root || created_dirs.contains(target) {
        return Ok(());
    }
    let rel = match target.strip_prefix(&format!("{root}/")) {
        Some(r) if !r.is_empty() => r,
        _ => return Ok(()),
    };
    let create_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token={}",
        percent_encode_segment(token)
    );
    let mut acc = root.to_string();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        acc.push('/');
        acc.push_str(seg);
        if created_dirs.contains(&acc) {
            continue;
        }
        let resp = match client
            .post(&create_url)
            .header("User-Agent", "pan.baidu.com")
            .form(&[
                ("path", acc.as_str()),
                ("size", "0"),
                ("isdir", "1"),
                ("rtype", "0"),
            ])
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        update_network_clock_from_response(&resp);
        if let Ok(json) = resp.json::<serde_json::Value>().await {
            let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
            let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                return Err(auth_err);
            }
            if errno == 0 || errno == -8 {
                created_dirs.insert(acc.clone());
            }
        }
    }
    Ok(())
}

/// #903 — Server-side rename/move on Baidu Netdisk (`opera=rename` / `opera=move` with
/// `async=0` and `ondup=fail`) so renamed folders/files reuse existing remote objects
/// without re-uploading. Returns `Ok(true)` if moved, `Ok(false)` to fall back to upload,
/// and `Err(...)` only for authentication errors.
async fn baidu_move_remote_item(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
    old_remote_rel: &str,
    new_remote_rel: &str,
    created_dirs: &mut HashSet<String>,
) -> Result<bool, String> {
    let Some(op) = build_baidu_move_request(ws_remote_root, old_remote_rel, new_remote_rel) else {
        return Ok(false);
    };
    let (opera, filelist) = match op {
        BaiduMoveOp::Rename { old_full, new_name } => (
            "rename",
            serde_json::json!([{
                "path": old_full,
                "newname": new_name,
            }])
            .to_string(),
        ),
        BaiduMoveOp::Move {
            old_full,
            dest_dir,
            new_name,
        } => {
            baidu_ensure_remote_dir(client, token, ws_remote_root, &dest_dir, created_dirs).await?;
            (
                "move",
                serde_json::json!([{
                    "path": old_full,
                    "dest": dest_dir,
                    "newname": new_name,
                    "ondup": "fail",
                }])
                .to_string(),
            )
        }
    };
    let url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&opera={opera}&access_token={}",
        percent_encode_segment(token)
    );
    let resp = match client
        .post(&url)
        .header("User-Agent", "pan.baidu.com")
        .form(&[
            ("async", "0"),
            ("ondup", "fail"),
            ("filelist", filelist.as_str()),
        ])
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let safe_err = sanitize_sync_error_message(&e.to_string());
            append_sync_log(
                "cloud_api",
                "push",
                &format!("⚠️ 百度网盘云端改名请求失败，将回退为重新上传: {old_remote_rel} ➜ {new_remote_rel} ({safe_err})"),
            );
            return Ok(false);
        }
    };
    update_network_clock_from_response(&resp);
    let json: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let ok = parse_baidu_filemanager_move_response(&json)?;
    if !ok {
        let top_errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
        let effective_errno = if top_errno != 0 {
            top_errno
        } else {
            json.get("info")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .filter_map(|item| item.get("errno").and_then(|e| e.as_i64()))
                        .find(|&e| e != 0)
                })
                .unwrap_or(top_errno)
        };
        append_sync_log(
            "cloud_api",
            "push",
            &format!("⚠️ 百度网盘云端改名未生效 (errno={effective_errno})，将回退为重新上传: {old_remote_rel} ➜ {new_remote_rel}"),
        );
    }
    Ok(ok)
}

/// Official Baidu Netdisk `xpan` 3-step upload (`precreate` -> `pcs/superfile2` -> `create`).
/// Automatically creates parent directories when `rtype=3` is set, supports rapid upload
/// (`return_type == 2`, skipping `superfile2`), and returns per-step timing + created file meta.
async fn baidu_xpan_upload_file(
    client: &reqwest::Client,
    token: &str,
    full_remote_path: &str,
    bytes: &[u8],
) -> Result<BaiduUploadTiming, String> {
    const CHUNK_SIZE: usize = 4 * 1024 * 1024;
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[][..]]
    } else {
        bytes.chunks(CHUNK_SIZE).collect()
    };
    let block_md5s: Vec<String> = chunks.iter().map(|c| md5_hex(c)).collect();
    let block_list_json = serde_json::to_string(&block_md5s).unwrap_or_else(|_| "[]".to_string());
    let size_str = bytes.len().to_string();

    let t_pre = std::time::Instant::now();
    let precreate_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=precreate&access_token={}",
        percent_encode_segment(token)
    );
    let pre_resp = client
        .post(&precreate_url)
        .header("User-Agent", "pan.baidu.com")
        .form(&[
            ("path", full_remote_path),
            ("size", size_str.as_str()),
            ("isdir", "0"),
            ("autoinit", "1"),
            ("rtype", "3"),
            ("block_list", block_list_json.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘 precreate {full_remote_path} 失败: {e}"))?;
    update_network_clock_from_response(&pre_resp);
    let pre_json: serde_json::Value = pre_resp
        .json()
        .await
        .map_err(|e| format!("解析百度网盘 precreate 响应失败: {e}"))?;
    let precreate_ms = t_pre.elapsed().as_millis();
    let pre_errno = pre_json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
    if pre_errno != 0 {
        let errmsg = pre_json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(auth_err) = baidu_auth_error_message(pre_errno, errmsg) {
            return Err(auth_err);
        }
        return Err(format!(
            "百度网盘 precreate {full_remote_path} 失败 (errno={pre_errno}): {pre_json}"
        ));
    }
    let uploadid = pre_json
        .get("uploadid")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let return_type = pre_json.get("return_type").and_then(|v| v.as_i64()).unwrap_or(1);

    let mut upload_ms = 0u128;
    let rapid_upload = return_type == 2;
    if !rapid_upload {
        let t_up = std::time::Instant::now();
        for (partseq, chunk) in chunks.iter().enumerate() {
            let superfile_url = format!(
                "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&access_token={}&type=tmpfile&path={}&uploadid={}&partseq={partseq}",
                percent_encode_segment(token),
                percent_encode_segment(full_remote_path),
                percent_encode_segment(&uploadid),
            );
            let part = reqwest::multipart::Part::bytes(chunk.to_vec()).file_name("upload.bin");
            let form = reqwest::multipart::Form::new().part("file", part);
            let up_resp = client
                .post(&superfile_url)
                .header("User-Agent", "pan.baidu.com")
                .multipart(form)
                .send()
                .await
                .map_err(|e| format!("百度网盘分片上传 {full_remote_path} 失败: {e}"))?;
            let up_status = up_resp.status();
            let up_text = up_resp.text().await.unwrap_or_default();
            if !up_status.is_success() || up_text.contains("\"error_code\"") {
                return Err(format!(
                    "百度网盘分片上传 {full_remote_path} 失败 (HTTP {up_status}): {up_text}"
                ));
            }
        }
        upload_ms = t_up.elapsed().as_millis();
    }

    let t_create = std::time::Instant::now();
    let create_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token={}",
        percent_encode_segment(token)
    );
    let create_resp = client
        .post(&create_url)
        .header("User-Agent", "pan.baidu.com")
        .form(&[
            ("path", full_remote_path),
            ("size", size_str.as_str()),
            ("isdir", "0"),
            ("rtype", "3"),
            ("uploadid", uploadid.as_str()),
            ("block_list", block_list_json.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘 create {full_remote_path} 失败: {e}"))?;
    update_network_clock_from_response(&create_resp);
    let create_json: serde_json::Value = create_resp
        .json()
        .await
        .map_err(|e| format!("解析百度网盘 create 响应失败: {e}"))?;
    let create_ms = t_create.elapsed().as_millis();
    let create_errno = create_json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
    if create_errno != 0 {
        return Err(format!(
            "百度网盘创建文件 {full_remote_path} 失败 (errno={create_errno}): {create_json}"
        ));
    }

    let remote_meta = create_json.get("fs_id").and_then(|v| v.as_u64()).map(|fs_id| {
        let md5 = create_json
            .get("md5")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let size = create_json
            .get("size")
            .and_then(|v| v.as_u64())
            .unwrap_or(bytes.len() as u64);
        let server_mtime = create_json
            .get("server_mtime")
            .or_else(|| create_json.get("mtime"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let remote_path = create_json
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or(full_remote_path)
            .to_string();
        BaiduRemoteFileMeta {
            remote_path,
            fs_id,
            md5,
            size,
            server_mtime,
        }
    });

    Ok(BaiduUploadTiming {
        precreate_ms,
        upload_ms,
        create_ms,
        rapid_upload,
        fallback_pcs: false,
        remote_meta,
    })
}

async fn baidu_upload_single_file_timed(
    client: &reqwest::Client,
    token: &str,
    full_remote_path: &str,
    bytes: Vec<u8>,
) -> Result<BaiduUploadTiming, String> {
    // Prefer official xpan 3-step upload (precreate -> superfile2 -> create), which
    // reliably creates any deleted/missing parent directories (such as `/apps/SoloMD/<工作区>`)
    // and supports `.enc` files of any size; fall back to direct PCS upload if needed.
    if let Ok(timing) = baidu_xpan_upload_file(client, token, full_remote_path, &bytes).await {
        return Ok(timing);
    }

    let t_pcs = std::time::Instant::now();
    let url = format!(
        "https://d.pcs.baidu.com/rest/2.0/pcs/file?method=upload&access_token={}&path={}&ondup=overwrite",
        percent_encode_segment(token),
        percent_encode_segment(full_remote_path)
    );
    // Always use an ASCII filename in the multipart Content-Disposition header;
    // Baidu PCS uses the `path=` query parameter for the actual destination path.
    let part = reqwest::multipart::Part::bytes(bytes).file_name("upload.bin");
    let form = reqwest::multipart::Form::new().part("file", part);
    let resp = client
        .post(&url)
        .header("User-Agent", "pan.baidu.com")
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("百度网盘上传 {full_remote_path} 失败: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let upload_ms = t_pcs.elapsed().as_millis();
    let errno = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("errno").and_then(|e| e.as_i64()))
        .unwrap_or(0);
    if !status.is_success() || text.contains("\"error_code\"") || errno != 0 {
        return Err(format!("百度网盘上传 {full_remote_path} 失败 (HTTP {status}): {text}"));
    }
    Ok(BaiduUploadTiming {
        precreate_ms: 0,
        upload_ms,
        create_ms: 0,
        rapid_upload: false,
        fallback_pcs: true,
        remote_meta: None,
    })
}

#[allow(dead_code)]
async fn baidu_upload_single_file(
    client: &reqwest::Client,
    token: &str,
    full_remote_path: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    baidu_upload_single_file_timed(client, token, full_remote_path, bytes)
        .await
        .map(|_| ())
}

/// #758 / #761 — Batch server-side copy on Baidu Netdisk to archive multiple older
/// versions into `.solomd-sync/versions/` in a single `filemanager?opera=copy` request
/// instead of N sequential round-trips.
async fn baidu_archive_remote_versions(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
    items: &[(String, String, String)], // (src_full_path, rel_path, old_sha8)
) {
    if items.is_empty() {
        return;
    }
    let dest_dir = format!("{ws_remote_root}/{SYNC_VERSIONS_REL}");
    let ts = now_unix_secs();
    let url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&opera=copy&access_token={}",
        percent_encode_segment(token)
    );
    use futures_util::StreamExt as _;
    // #893 — Copy archive chunks (50 per call) with bounded concurrency.
    let chunks: Vec<Vec<(String, String, String)>> =
        items.chunks(50).map(|chunk| chunk.to_vec()).collect();
    let mut stream = Box::pin(
        futures_util::stream::iter(chunks.into_iter())
            .map(|chunk| {
                let client_c = client.clone();
                let url_c = url.clone();
                let dest_dir_c = dest_dir.clone();
                async move {
                    let specs: Vec<serde_json::Value> = chunk
                        .iter()
                        .map(|(src_full_path, rel_path, old_sha8)| {
                            let safe_name: String = rel_path
                                .chars()
                                .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
                                .collect();
                            let new_name = format!("{safe_name}_{ts}_{old_sha8}.bak");
                            serde_json::json!({
                                "path": src_full_path,
                                "dest": dest_dir_c.clone(),
                                "newname": new_name,
                                "ondup": "overwrite"
                            })
                        })
                        .collect();
                    let filelist = serde_json::Value::Array(specs).to_string();
                    let _ = client_c
                        .post(&url_c)
                        .header("User-Agent", "pan.baidu.com")
                        .form(&[("async", "1"), ("filelist", filelist.as_str())])
                        .send()
                        .await;
                }
            })
            .buffer_unordered(3),
    );
    while stream.next().await.is_some() {}
}

fn redact_all_url_userinfo(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let mut rest = msg;
    while let Some(scheme_rel) = rest.find("://") {
        let authority_start = scheme_rel + 3;
        out.push_str(&rest[..authority_start]);
        let after_scheme = &rest[authority_start..];
        let authority_end = after_scheme
            .find(|c: char| {
                c == '/' || c == '?' || c == '#' || c == ')' || c == '"' || c == '\'' || c.is_whitespace()
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str("[REDACTED]@");
            out.push_str(&authority[at_pos + 1..]);
        } else {
            out.push_str(authority);
        }
        rest = &after_scheme[authority_end..];
    }
    out.push_str(rest);
    out
}

fn sanitize_sync_error_message(msg: &str) -> String {
    // Strip all embedded URL userinfo (`user:pass@`) and all `access_token=...`
    // query params so credentials/tokens never leak into sync logs or errors.
    let no_userinfo = redact_all_url_userinfo(msg);
    let mut out = String::with_capacity(no_userinfo.len());
    let mut rest = no_userinfo.as_str();
    let needle = "access_token=";
    while let Some(pos) = rest.find(needle) {
        let prefix_end = pos + needle.len();
        out.push_str(&rest[..prefix_end]);
        let after_eq = &rest[prefix_end..];
        let end = after_eq
            .find(|c: char| c == '&' || c == ')' || c == ' ' || c == '"' || c == '\'')
            .unwrap_or(after_eq.len());
        out.push_str("[REDACTED]");
        rest = &after_eq[end..];
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct BaiduRemoteFileMeta {
    remote_path: String,
    fs_id: u64,
    md5: String,
    size: u64,
    server_mtime: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BaiduRemoteManifestCache {
    meta: BaiduRemoteFileMeta,
    manifest: SyncFolderManifest,
}

struct BaiduManifestFetchReport {
    manifest: Option<SyncFolderManifest>,
    list_ms: u128,
    filemetas_ms: u128,
    download_ms: u128,
    parse_ms: u128,
    bytes_len: usize,
    cache_hit: bool,
}

fn baidu_manifest_cache_path(workspace: &Path) -> PathBuf {
    workspace.join(SYNC_META_DIR).join("baidu-manifest-cache.json")
}

fn read_baidu_manifest_cache(workspace: &Path, expected: &BaiduRemoteFileMeta) -> Option<SyncFolderManifest> {
    if expected.md5.is_empty() {
        return None;
    }
    let raw = std::fs::read(baidu_manifest_cache_path(workspace)).ok()?;
    let cached: BaiduRemoteManifestCache = serde_json::from_slice(&raw).ok()?;
    let mtime_ok = cached.meta.server_mtime == 0
        || expected.server_mtime == 0
        || (cached.meta.server_mtime - expected.server_mtime).abs() <= 2;
    if cached.meta.remote_path == expected.remote_path
        && cached.meta.fs_id == expected.fs_id
        && cached.meta.md5 == expected.md5
        && cached.meta.size == expected.size
        && mtime_ok
    {
        Some(cached.manifest)
    } else {
        None
    }
}

fn write_baidu_manifest_cache(workspace: &Path, meta: BaiduRemoteFileMeta, manifest: &SyncFolderManifest) {
    if meta.md5.is_empty() {
        return;
    }
    let path = baidu_manifest_cache_path(workspace);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let cache = BaiduRemoteManifestCache {
        meta,
        manifest: manifest.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&cache) {
        let _ = std::fs::write(path, bytes);
    }
}

fn invalidate_baidu_manifest_cache(workspace: &Path) {
    let _ = std::fs::remove_file(baidu_manifest_cache_path(workspace));
}

fn extract_baidu_file_meta(item: &serde_json::Value, fallback_path: &str) -> Option<BaiduRemoteFileMeta> {
    let fs_id = item.get("fs_id").and_then(|v| v.as_u64())?;
    let remote_path = item
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_path)
        .to_string();
    let md5 = item
        .get("md5")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let size = item.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    let server_mtime = item.get("server_mtime").and_then(|v| v.as_i64()).unwrap_or(0);
    Some(BaiduRemoteFileMeta {
        remote_path,
        fs_id,
        md5,
        size,
        server_mtime,
    })
}

async fn baidu_download_by_fsid_timed(
    client: &reqwest::Client,
    token: &str,
    fs_id: u64,
) -> Result<(Vec<u8>, u128, u128), String> {
    const MAX_ATTEMPTS: usize = 4;
    let backoff_ms = [400u64, 1000, 2200];
    let mut last_err = String::new();

    for attempt in 0..MAX_ATTEMPTS {
        if attempt > 0 {
            let delay = backoff_ms.get(attempt - 1).copied().unwrap_or(2200);
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }

        let t_meta = std::time::Instant::now();
        let meta_url = format!(
            "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&fsids=[{fs_id}]&dlink=1&access_token={}",
            percent_encode_segment(token)
        );
        let mut meta_req = client.get(&meta_url).header("User-Agent", "pan.baidu.com");
        if attempt > 0 {
            meta_req = meta_req.header("Connection", "close");
        }
        let meta_resp = match meta_req.send().await {
            Ok(r) => {
                update_network_clock_from_response(&r);
                r
            }
            Err(e) => {
                last_err = sanitize_sync_error_message(&format!("获取百度网盘下载地址失败: {e}"));
                continue;
            }
        };
        let meta_json: serde_json::Value = match meta_resp.json().await {
            Ok(j) => j,
            Err(e) => {
                last_err = sanitize_sync_error_message(&format!("解析百度网盘下载地址失败: {e}"));
                continue;
            }
        };
        let filemetas_ms = t_meta.elapsed().as_millis();
        let Some(dlink) = meta_json
            .get("list")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("dlink"))
            .and_then(|v| v.as_str())
        else {
            let errno = meta_json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
            let errmsg = meta_json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                return Err(auth_err);
            }
            last_err = format!("百度网盘未返回有效 dlink (errno={errno})");
            continue;
        };

        let t_dl = std::time::Instant::now();
        let dl_url = format!("{dlink}&access_token={}", percent_encode_segment(token));
        let mut dl_req = client.get(&dl_url).header("User-Agent", "pan.baidu.com");
        if attempt > 0 {
            // #618 — Avoid reusing dropped/stale keep-alive sockets on d.pcs.baidu.com.
            dl_req = dl_req.header("Connection", "close");
        }
        let dl_resp = match dl_req.send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = sanitize_sync_error_message(&format!("下载百度网盘文件失败: {e}"));
                continue;
            }
        };
        if !dl_resp.status().is_success() {
            last_err = format!("下载百度网盘文件返回 HTTP {}", dl_resp.status());
            continue;
        }
        match dl_resp.bytes().await {
            Ok(b) => return Ok((b.to_vec(), filemetas_ms, t_dl.elapsed().as_millis())),
            Err(e) => {
                last_err = sanitize_sync_error_message(&format!("读取百度网盘文件字节失败: {e}"));
                continue;
            }
        }
    }

    Err(if last_err.is_empty() {
        "下载百度网盘文件失败（多次重试后仍未成功）".to_string()
    } else {
        last_err
    })
}

async fn baidu_download_by_fsid(
    client: &reqwest::Client,
    token: &str,
    fs_id: u64,
) -> Result<Vec<u8>, String> {
    baidu_download_by_fsid_timed(client, token, fs_id)
        .await
        .map(|(bytes, _, _)| bytes)
}

const BAIDU_FILEMETAS_BATCH_SIZE: usize = 100;

/// #893 — Split fsids into chunks accepted by Baidu `xpan/multimedia?method=filemetas`
/// (at most 100 fsids per request).
fn baidu_dlink_batch_chunks(fs_ids: &[u64]) -> Vec<&[u64]> {
    fs_ids.chunks(BAIDU_FILEMETAS_BATCH_SIZE).collect()
}

fn extract_baidu_dlinks_from_filemetas(json: &serde_json::Value) -> HashMap<u64, String> {
    let mut links = HashMap::new();
    let Some(list) = json.get("list").and_then(|v| v.as_array()) else {
        return links;
    };
    for item in list {
        let Some(fs_id) = item.get("fs_id").and_then(|v| v.as_u64()) else {
            continue;
        };
        let Some(dlink) = item
            .get("dlink")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        links.insert(fs_id, dlink.to_string());
    }
    links
}

/// #893 — Resolve download links for many fsids with batched `filemetas` calls instead
/// of one round-trip per file. Failures are tolerated: any missing fs_id falls back to
/// the per-file resolution path inside `baidu_download_for_pull`.
async fn baidu_resolve_dlinks_batched(
    client: &reqwest::Client,
    token: &str,
    fs_ids: &[u64],
) -> HashMap<u64, String> {
    let mut links = HashMap::new();
    let mut unique_ids: Vec<u64> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    for fs_id in fs_ids {
        if seen.insert(*fs_id) {
            unique_ids.push(*fs_id);
        }
    }
    for chunk in baidu_dlink_batch_chunks(&unique_ids) {
        let fsids_joined = chunk
            .iter()
            .map(u64::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let url = format!(
            "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&fsids=[{fsids_joined}]&dlink=1&access_token={}",
            percent_encode_segment(token)
        );
        let resp = match client
            .get(&url)
            .header("User-Agent", "pan.baidu.com")
            .send()
            .await
        {
            Ok(resp) => {
                update_network_clock_from_response(&resp);
                resp
            }
            Err(e) => {
                append_sync_log(
                    "cloud_api",
                    "pull",
                    &format!(
                        "批量获取百度网盘下载直链失败（{} 个文件），将回退逐个获取: {}",
                        chunk.len(),
                        sanitize_sync_error_message(&e.to_string())
                    ),
                );
                continue;
            }
        };
        let json: serde_json::Value = match resp.json().await {
            Ok(json) => json,
            Err(e) => {
                append_sync_log(
                    "cloud_api",
                    "pull",
                    &format!(
                        "解析百度网盘批量直链响应失败（{} 个文件），将回退逐个获取: {e}",
                        chunk.len()
                    ),
                );
                continue;
            }
        };
        let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
        if errno != 0 {
            let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
            // Auth failures surface per-file in the fallback path; stop hammering the API.
            if baidu_auth_error_message(errno, errmsg).is_some() {
                break;
            }
            append_sync_log(
                "cloud_api",
                "pull",
                &format!(
                    "批量获取百度网盘下载直链失败（{} 个文件，errno={errno} {errmsg}），将回退逐个获取",
                    chunk.len()
                ),
            );
            continue;
        }
        links.extend(extract_baidu_dlinks_from_filemetas(&json));
    }
    links
}

const BAIDU_DLINK_MAX_ATTEMPTS: usize = 3;

async fn baidu_download_from_dlink(
    client: &reqwest::Client,
    token: &str,
    dlink: &str,
) -> Result<Vec<u8>, String> {
    let backoff_ms = [350u64, 900];
    let sep = if dlink.contains('?') { '&' } else { '?' };
    let dl_url = format!("{dlink}{sep}access_token={}", percent_encode_segment(token));
    let mut last_err = String::new();
    for attempt in 0..BAIDU_DLINK_MAX_ATTEMPTS {
        if attempt > 0 {
            let delay = backoff_ms.get(attempt - 1).copied().unwrap_or(900);
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let mut req = client.get(&dl_url).header("User-Agent", "pan.baidu.com");
        if attempt > 0 {
            // #618 — Avoid reusing dropped/stale keep-alive sockets on d.pcs.baidu.com.
            req = req.header("Connection", "close");
        }
        match req.send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    last_err = format!("下载百度网盘文件返回 HTTP {}", resp.status());
                    continue;
                }
                match resp.bytes().await {
                    Ok(bytes) => return Ok(bytes.to_vec()),
                    Err(e) => {
                        last_err = sanitize_sync_error_message(&format!("读取百度网盘文件字节失败: {e}"));
                    }
                }
            }
            Err(e) => {
                last_err = sanitize_sync_error_message(&format!("下载百度网盘文件失败: {e}"));
            }
        }
    }
    Err(last_err)
}

/// #893 — Download one file with a pre-resolved dlink, falling back to the per-file
/// `filemetas` + dlink flow (and the #860 stale-fs_id refresh) when needed.
async fn baidu_download_for_pull(
    client: &reqwest::Client,
    token: &str,
    server_path: &str,
    rel_from_ws: &str,
    fs_id: u64,
    prefetched_dlink: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut prefetched_err: Option<String> = None;
    if let Some(dlink) = prefetched_dlink {
        match baidu_download_from_dlink(client, token, dlink).await {
            Ok(bytes) => return Ok(bytes),
            Err(err) => prefetched_err = Some(err),
        }
    }
    let first_err = match baidu_download_by_fsid(client, token, fs_id).await {
        Ok(bytes) => return Ok(bytes),
        Err(err) => err,
    };
    let combined_err = match prefetched_err {
        Some(err) => format!("{err}；{first_err}"),
        None => first_err.clone(),
    };
    // #860 — A stale fs_id (file replaced on another device between listing and download)
    // makes `filemetas` return errno=0 with an empty list. Re-resolve the fs_id from the
    // parent directory listing and retry once.
    let refreshed = match server_path.rsplit_once('/') {
        Some((parent, name)) => baidu_list_single_file_meta(client, token, parent, name)
            .await
            .filter(|meta| meta.fs_id != fs_id)
            .map(|meta| meta.fs_id),
        None => None,
    };
    let retried = match refreshed {
        Some(new_fs_id) => {
            append_sync_log(
                "cloud_api",
                "pull",
                &format!("文件 {rel_from_ws} 的 fs_id 已过期，刷新为 {new_fs_id} 后重试下载"),
            );
            baidu_download_by_fsid(client, token, new_fs_id).await
        }
        None => Err(first_err.clone()),
    };
    match retried {
        Ok(bytes) => Ok(bytes),
        Err(retry_err) => {
            let reason = if retry_err == first_err {
                combined_err
            } else {
                format!("{combined_err}；刷新 fs_id 后重试仍失败: {retry_err}")
            };
            Err(reason)
        }
    }
}

/// #893 — Index local files from the previous baseline whose remote path vanished from
/// the new manifest, keyed by plaintext SHA-256. Only files that are no longer live in
/// the new remote tree qualify as rename-reuse sources.
fn build_reusable_local_sources(
    local_base: Option<&SyncFolderManifest>,
    remote_manifest: &SyncFolderManifest,
    remote_to_entry: &BTreeMap<String, SyncFileManifestEntry>,
) -> HashMap<String, Vec<String>> {
    let Some(base) = local_base else {
        return HashMap::new();
    };
    let mut sources: HashMap<String, Vec<String>> = HashMap::new();
    for (old_local_rel, old_entry) in &base.files {
        if old_entry.sha256.is_empty()
            || remote_manifest.files.contains_key(old_local_rel)
            || remote_to_entry.contains_key(&old_entry.remote_rel)
            || is_sync_tree_meta(Path::new(old_local_rel))
        {
            continue;
        }
        sources
            .entry(old_entry.sha256.clone())
            .or_default()
            .push(old_local_rel.clone());
    }
    sources
}

/// #893 — Pick an unclaimed local file whose bytes still match the expected plaintext
/// SHA-256 and size, so a folder rename can be applied locally instead of re-downloading.
fn find_reusable_local_source(
    workspace: &Path,
    candidates: &[String],
    expected_sha256: &str,
    expected_size: u64,
    claimed: &HashSet<String>,
) -> Option<String> {
    for old_local_rel in candidates {
        if claimed.contains(old_local_rel) {
            continue;
        }
        let old_path = workspace.join(old_local_rel);
        let Ok(meta) = std::fs::metadata(&old_path) else {
            continue;
        };
        if !meta.is_file()
            || meta.len() != expected_size
            || !should_sync_file(Path::new(old_local_rel))
        {
            continue;
        }
        let Ok(old_bytes) = std::fs::read(&old_path) else {
            continue;
        };
        if sha256_hex(&old_bytes) != expected_sha256 {
            continue;
        }
        return Some(old_local_rel.clone());
    }
    None
}

async fn baidu_list_single_file_meta(
    client: &reqwest::Client,
    token: &str,
    dir_path: &str,
    file_name: &str,
) -> Option<BaiduRemoteFileMeta> {
    let list_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir={}&access_token={}",
        percent_encode_segment(dir_path),
        percent_encode_segment(token)
    );
    let (_, json) = send_json_with_retry(client, 3, 400, |c| {
        c.get(&list_url).header("User-Agent", "pan.baidu.com")
    })
    .await
    .ok()?;
    if json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1) != 0 {
        return None;
    }
    let items = json.get("list")?.as_array()?;
    let fallback_path = format!("{dir_path}/{file_name}");
    items
        .iter()
        .find(|item| item.get("server_filename").and_then(|n| n.as_str()) == Some(file_name))
        .and_then(|item| extract_baidu_file_meta(item, &fallback_path))
}

/// #757 + #835 — List `manifest.json` plus all per-device `manifest_<client_id>.json` shards
/// in one call. Returns `Ok((None, vec![]))` ONLY when `.solomd-sync` genuinely does not exist
/// yet (`errno=-9`) or is empty; returns `Err(...)` on auth expiry (`errno=-6/110/111`, HTTP 401)
/// or transport/API errors so callers never misinterpret auth failure as an empty cloud vault.
async fn baidu_list_all_manifest_metas(
    client: &reqwest::Client,
    token: &str,
    dir_path: &str,
) -> Result<(Option<BaiduRemoteFileMeta>, Vec<(String, BaiduRemoteFileMeta)>), String> {
    let list_url = format!(
        "https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir={}&access_token={}",
        percent_encode_segment(dir_path),
        percent_encode_segment(token)
    );
    let (status, json) = send_json_with_retry(client, 3, 400, |c| {
        c.get(&list_url).header("User-Agent", "pan.baidu.com")
    })
    .await
    .map_err(|e| sanitize_sync_error_message(&format!("连接百度网盘查询同步清单失败: {e}")))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
    }
    let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
    if errno != 0 {
        let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
            return Err(auth_err);
        }
        // `errno = -9` means the `.solomd-sync` directory does not exist yet (fresh remote).
        if errno == -9 {
            return Ok((None, Vec::new()));
        }
        return Err(format!(
            "查询百度网盘同步清单目录失败 (errno={errno}{})",
            if errmsg.trim().is_empty() {
                String::new()
            } else {
                format!(" {}", errmsg.trim())
            }
        ));
    }
    let Some(items) = json.get("list").and_then(|v| v.as_array()) else {
        return Ok((None, Vec::new()));
    };
    let mut main_meta = None;
    let mut shards = Vec::new();
    for item in items {
        let Some(fname) = item.get("server_filename").and_then(|n| n.as_str()) else {
            continue;
        };
        let fallback_path = format!("{dir_path}/{fname}");
        if fname == "manifest.json" {
            main_meta = extract_baidu_file_meta(item, &fallback_path);
        } else if is_shard_manifest_name(fname) {
            if let Some(m) = extract_baidu_file_meta(item, &fallback_path) {
                shards.push((fname.to_string(), m));
            }
        }
    }
    Ok((main_meta, shards))
}

/// #750 + #757 + #835 — Fetch Baidu `manifest.json` + any newer per-device `manifest_<id>.json`
/// shards and merge them into a unified manifest. Preserves the zero-download metadata
/// cache fast path when no shard is newer than the cached manifest, while propagating auth /
/// transport errors instead of pretending the remote vault is empty.
async fn baidu_fetch_manifest_smart(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    meta_remote_dir: &str,
    prefetched_meta: Option<BaiduRemoteFileMeta>,
    prefetched_shards: Option<Vec<(String, BaiduRemoteFileMeta)>>,
) -> Result<BaiduManifestFetchReport, String> {
    let mut list_ms = 0u128;
    let (meta, shard_metas) = match (prefetched_meta, prefetched_shards) {
        (Some(m), Some(shards)) => (Some(m), shards),
        (None, Some(shards)) if !shards.is_empty() => (None, shards),
        _ => {
            let t_list = std::time::Instant::now();
            let found = baidu_list_all_manifest_metas(client, token, meta_remote_dir).await?;
            list_ms = t_list.elapsed().as_millis();
            found
        }
    };
    if meta.is_none() && shard_metas.is_empty() {
        return Ok(BaiduManifestFetchReport {
            manifest: None,
            list_ms,
            filemetas_ms: 0,
            download_ms: 0,
            parse_ms: 0,
            bytes_len: 0,
            cache_hit: false,
        });
    }

    // Fast path: if `manifest.json` hits metadata cache AND no other device's shard is newer
    // than `manifest.json`, skip downloading completely.
    let mut loaded_manifests: Vec<SyncFolderManifest> = Vec::new();
    let mut total_filemetas_ms = 0u128;
    let mut total_download_ms = 0u128;
    let mut total_parse_ms = 0u128;
    let mut total_bytes = 0usize;
    let mut any_downloaded = false;

    let main_mtime = meta.as_ref().map(|m| m.server_mtime).unwrap_or(0);
    let own_shard_name = shard_manifest_filename(&get_or_create_workspace_client_id(workspace));
    // Download shards when there are multiple devices' shards (or main manifest is missing)
    // and a shard has `server_mtime >= main_mtime` (could hold concurrent edits clobbered from `manifest.json`).
    let shards_to_merge: Vec<&BaiduRemoteFileMeta> = shard_metas
        .iter()
        .filter(|(fname, sm)| {
            meta.is_none() || (fname != &own_shard_name && sm.server_mtime + 300 >= main_mtime)
        })
        .map(|(_, sm)| sm)
        .collect();

    let mut retried_with_fresh_shards = false;
    if let Some(ref main_m) = meta {
        let t_cache = std::time::Instant::now();
        if let Some(cached_manifest) = read_baidu_manifest_cache(workspace, main_m) {
            total_parse_ms += t_cache.elapsed().as_millis();
            total_bytes += main_m.size as usize;
            loaded_manifests.push(cached_manifest);
        } else if let Ok((bytes, fm_ms, dl_ms)) = baidu_download_by_fsid_timed(client, token, main_m.fs_id).await {
            any_downloaded = true;
            total_filemetas_ms += fm_ms;
            total_download_ms += dl_ms;
            total_bytes += bytes.len();
            let t_parse = std::time::Instant::now();
            if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&bytes) {
                total_parse_ms += t_parse.elapsed().as_millis();
                write_baidu_manifest_cache(workspace, main_m.clone(), &m);
                loaded_manifests.push(m);
            }
        } else {
            // #807 — Stale `fs_id` race or transient download failure: another device may
            // have overwritten `manifest.json` between listing and downloading. Re-query the
            // meta dir once for the fresh `fs_id` & shards instead of falling back to a slow
            // full directory scan!
            retried_with_fresh_shards = true;
            let t_retry_list = std::time::Instant::now();
            let (fresh_meta, fresh_shards) =
                baidu_list_all_manifest_metas(client, token, meta_remote_dir).await?;
            list_ms += t_retry_list.elapsed().as_millis();
            if let Some(ref fm) = fresh_meta {
                if let Some(cached_manifest) = read_baidu_manifest_cache(workspace, fm) {
                    total_bytes += fm.size as usize;
                    loaded_manifests.push(cached_manifest);
                } else if let Ok((bytes, fm_ms, dl_ms)) =
                    baidu_download_by_fsid_timed(client, token, fm.fs_id).await
                {
                    any_downloaded = true;
                    total_filemetas_ms += fm_ms;
                    total_download_ms += dl_ms;
                    total_bytes += bytes.len();
                    let t_parse = std::time::Instant::now();
                    if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&bytes) {
                        total_parse_ms += t_parse.elapsed().as_millis();
                        write_baidu_manifest_cache(workspace, fm.clone(), &m);
                        loaded_manifests.push(m);
                    }
                }
            }
            let fresh_main_mtime = fresh_meta.as_ref().map(|m| m.server_mtime).unwrap_or(0);
            for (fname, sm) in &fresh_shards {
                if fresh_meta.is_none()
                    || (fname != &own_shard_name && sm.server_mtime + 300 >= fresh_main_mtime)
                {
                    if let Ok((bytes, fm_ms, dl_ms)) =
                        baidu_download_by_fsid_timed(client, token, sm.fs_id).await
                    {
                        any_downloaded = true;
                        total_filemetas_ms += fm_ms;
                        total_download_ms += dl_ms;
                        total_bytes += bytes.len();
                        let t_parse = std::time::Instant::now();
                        if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&bytes) {
                            total_parse_ms += t_parse.elapsed().as_millis();
                            loaded_manifests.push(m);
                        }
                    }
                }
            }
        }
    }

    if !retried_with_fresh_shards {
        for sm in shards_to_merge {
            if let Ok((bytes, fm_ms, dl_ms)) = baidu_download_by_fsid_timed(client, token, sm.fs_id).await {
                any_downloaded = true;
                total_filemetas_ms += fm_ms;
                total_download_ms += dl_ms;
                total_bytes += bytes.len();
                let t_parse = std::time::Instant::now();
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&bytes) {
                    total_parse_ms += t_parse.elapsed().as_millis();
                    loaded_manifests.push(m);
                }
            }
        }
    }

    // #757 — Opportunistically clean up stale remote shards (>5 total, >30 days old)
    if shard_metas.len() > SHARD_MANIFEST_MAX_KEEP {
        let shard_ages: Vec<(String, i64)> = shard_metas
            .iter()
            .map(|(n, m)| (n.clone(), m.server_mtime))
            .collect();
        let stale_names = select_stale_shard_manifests(
            &shard_ages,
            &own_shard_name,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        );
        if !stale_names.is_empty() {
            let stale_paths: Vec<String> = stale_names
                .into_iter()
                .map(|n| format!("{meta_remote_dir}/{n}"))
                .collect();
            let _ = baidu_delete_remote_files(client, token, &stale_paths).await;
        }
    }

    let final_manifest = if loaded_manifests.is_empty() {
        None
    } else if loaded_manifests.len() == 1 {
        loaded_manifests.into_iter().next()
    } else {
        let report = merge_sharded_manifests_detailed(&loaded_manifests);
        if !report.concurrent_forks.is_empty() {
            append_sync_log(
                "cloud_api",
                "pull",
                &format!(
                    "⚡ 百度网盘分片合并检测到 {} 处同文件并发分叉: {}",
                    report.concurrent_forks.len(),
                    report.concurrent_forks.keys().cloned().collect::<Vec<_>>().join(", ")
                ),
            );
        }
        Some(report.manifest)
    };

    Ok(BaiduManifestFetchReport {
        manifest: final_manifest,
        list_ms,
        filemetas_ms: total_filemetas_ms,
        download_ms: total_download_ms,
        parse_ms: total_parse_ms,
        bytes_len: total_bytes,
        cache_hit: !any_downloaded && meta.is_some(),
    })
}

fn format_baidu_manifest_timing_log(step_prefix: &str, report: &BaiduManifestFetchReport, total_ms: u128) -> String {
    match &report.manifest {
        Some(m) if report.cache_hit => format!(
            "{step_prefix} 已读取远程同步清单：{} 条记录（命中元数据缓存，跳过下载，总耗时 {}ms：查元信息 {}ms / 读缓存 {}ms）",
            m.files.len(),
            total_ms,
            report.list_ms,
            report.parse_ms
        ),
        Some(m) => {
            let kb = (report.bytes_len + 512) / 1024;
            format!(
                "{step_prefix} 已读取远程同步清单：{} 条记录（总耗时 {}ms：查元信息 {}ms / 取直链 {}ms / 下载 {}KB {}ms / 解析 {}ms）",
                m.files.len(),
                total_ms,
                report.list_ms,
                report.filemetas_ms,
                kb,
                report.download_ms,
                report.parse_ms
            )
        }
        None => format!(
            "{step_prefix} 未找到远程同步清单，将按目录全量比对（耗时 {}ms：查元信息 {}ms）",
            total_ms,
            report.list_ms
        ),
    }
}

/// #782 — List all live remote relative file paths currently present under
/// `ws_remote_root` on Baidu Netdisk using `multimedia/listall` (with `method=list`
/// BFS fallback), used by Repair Upload to detect files deleted directly on the cloud.
async fn baidu_list_live_remote_rels(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
) -> Result<HashSet<String>, String> {
    let mut live: HashSet<String> = HashSet::new();
    let mut start: u64 = 0;
    let mut listall_ok = true;
    for _page in 0..50 {
        let listall_url = format!(
            "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=listall&path={}&recursion=1&limit=1000&start={}&access_token={}",
            percent_encode_segment(ws_remote_root),
            start,
            percent_encode_segment(token)
        );
        let (status, json) = match send_json_with_retry(client, 3, 400, |c| {
            c.get(&listall_url).header("User-Agent", "pan.baidu.com")
        })
        .await
        {
            Ok(pair) => pair,
            Err(_) => {
                listall_ok = false;
                break;
            }
        };
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
        }
        let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
        if errno == -9 {
            return Ok(live);
        }
        if errno != 0 {
            let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                return Err(auth_err);
            }
            listall_ok = false;
            break;
        }
        if let Some(items) = json.get("list").and_then(|v| v.as_array()) {
            for item in items {
                if item.get("isdir").and_then(|v| v.as_u64()).unwrap_or(0) == 1 {
                    continue;
                }
                let Some(server_path) = item.get("path").and_then(|v| v.as_str()) else {
                    continue;
                };
                let rel = server_path
                    .strip_prefix(ws_remote_root)
                    .unwrap_or(server_path)
                    .trim_start_matches('/');
                if !rel.is_empty() && !rel.starts_with(SYNC_META_DIR) {
                    live.insert(rel.to_string());
                }
            }
        }
        let has_more = json.get("has_more").and_then(|v| v.as_u64()).unwrap_or(0) == 1;
        if !has_more {
            break;
        }
        let cursor = json.get("cursor").and_then(|v| v.as_u64()).unwrap_or(0);
        if cursor <= start {
            break;
        }
        start = cursor;
    }
    if listall_ok {
        return Ok(live);
    }

    live.clear();
    let mut queue = vec![ws_remote_root.to_string()];
    let mut visited: HashSet<String> = HashSet::new();
    while let Some(cur_dir) = queue.pop() {
        if !visited.insert(cur_dir.clone()) {
            continue;
        }
        let list_url = format!(
            "https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir={}&access_token={}",
            percent_encode_segment(&cur_dir),
            percent_encode_segment(token)
        );
        let (status, json) = send_json_with_retry(client, 3, 400, |c| {
            c.get(&list_url).header("User-Agent", "pan.baidu.com")
        })
        .await
        .map_err(|e| format!("百度网盘修复校验列举目录失败: {e}"))?;
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
        }
        let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(0);
        if errno == -9 {
            continue;
        }
        if errno != 0 {
            let errmsg = json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                return Err(auth_err);
            }
            return Err(format!("百度网盘修复校验列举目录失败 (errno={errno})"));
        }
        let Some(items) = json.get("list").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in items {
            let is_dir = item.get("isdir").and_then(|v| v.as_u64()).unwrap_or(0) == 1;
            let Some(server_path) = item.get("path").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(name) = item.get("server_filename").and_then(|v| v.as_str()) else {
                continue;
            };
            if name == SYNC_META_DIR || name == BUNDLE_FILENAME || name == VAULT_MANIFEST_NAME {
                continue;
            }
            if is_dir {
                if !should_skip_dir(name) && visited.len() < 300 {
                    queue.push(server_path.to_string());
                }
            } else {
                let rel = server_path
                    .strip_prefix(ws_remote_root)
                    .unwrap_or(server_path)
                    .trim_start_matches('/');
                if !rel.is_empty() {
                    live.insert(rel.to_string());
                }
            }
        }
    }
    Ok(live)
}

/// Push workspace to Baidu Netdisk as a dedicated folder (`/apps/SoloMD/<工作区名>/`)
/// with categorized subdirectories, stat-cached incremental SHA-256 skipping (#758/#761),
/// batched version archiving & remote deletes, bounded concurrent uploads, full directory
/// tree syncing (#760), and 5-stage fine-grained timing logs.
async fn baidu_push_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let push_started = std::time::Instant::now();
    let ws_remote_root =
        resolve_remote_workspace_dir("baidu", remote_dir, workspace, auto_workspace_subdir);
    let meta_remote_dir = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let manifest_remote_path = format!("{ws_remote_root}/{SYNC_MANIFEST_REL}");

    // [1/5] Connect & fetch existing remote manifest (with metadata cache validation, #750/#758)
    let t_manifest = std::time::Instant::now();
    append_sync_log(
        "cloud_api",
        "push",
        &format!("[1/5] 正在连接百度网盘并读取远程同步清单 ({manifest_remote_path})…"),
    );
    let fetch_report = baidu_fetch_manifest_smart(client, token, workspace, &meta_remote_dir, None, None).await?;
    append_sync_log(
        "cloud_api",
        "push",
        &format_baidu_manifest_timing_log("[1/5]", &fetch_report, t_manifest.elapsed().as_millis()),
    );
    let remote_had_manifest = fetch_report.manifest.is_some();
    let old_manifest_dirs = fetch_report
        .manifest
        .as_ref()
        .map(|m| m.dirs.clone())
        .unwrap_or_default();
    let old_manifest_encrypted = fetch_report
        .manifest
        .as_ref()
        .map(|m| m.encrypted)
        .unwrap_or(encrypted);
    let mut manifest: SyncFolderManifest = fetch_report.manifest.unwrap_or_else(|| SyncFolderManifest {
        version: 1,
        workspace_name: workspace_folder_name(workspace),
        updated_at: now_unix_secs(),
        encrypted,
        vault_crypto: None,
        files: BTreeMap::new(),
        dirs: Vec::new(),
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    });

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_baidu");
    let this_client_id = get_or_create_workspace_client_id(workspace);

    // #782 — Repair Upload pre-flight check: verify remote manifest has NO unpulled updates
    // from other devices first, then collect the actual live file inventory on Baidu Netdisk.
    let mut live_remote_rels: Option<HashSet<String>> = if repair_missing {
        if remote_had_manifest {
            let check = detect_unpulled_remote_updates(
                Some(&manifest),
                local_base.as_ref(),
                &this_client_id,
            );
            if !check.is_empty() {
                let err = format_repair_upload_blocked_error(&check);
                emit_sync_progress("cloud_api", "push", 100, 100, &err);
                return Err(err);
            }
        }
        emit_sync_progress(
            "cloud_api",
            "push",
            5,
            100,
            "🔧 修复性上传：正在扫描百度网盘实际文件列表以识别缺失文件…",
        );
        let live = baidu_list_live_remote_rels(client, token, &ws_remote_root).await?;
        append_sync_log(
            "cloud_api",
            "push",
            &format!("🔧 修复性上传：百度网盘当前实际存在 {} 个文件，开始比对补齐…", live.len()),
        );
        Some(live)
    } else {
        None
    };

    // [2/5] Unlock encryption key + scan local workspace + stat-cached incremental diff
    let t_key = std::time::Instant::now();
    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else if let Some(vc) = local_base
            .as_ref()
            .and_then(|m| m.vault_crypto.clone())
            .filter(|vc| unlock_vault_manifest(vc, passphrase).is_ok())
        {
            let key = unlock_vault_manifest(&vc, passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(key)
        } else {
            let (vc, key) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(key)
        }
    } else {
        None
    };
    let key_ms = t_key.elapsed().as_millis();

    let t_scan = std::time::Instant::now();
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    let scan_ms = t_scan.elapsed().as_millis();
    let total_files = local_files.len();

    let t_diff = std::time::Instant::now();
    let mut hash_cache = read_local_hash_cache(workspace);
    let mut hash_cache_dirty = false;
    let mut hash_cache_hits = 0usize;

    struct PendingBaiduUpload {
        rel: String,
        full_path: PathBuf,
        remote_rel: String,
        sha: String,
        size: u64,
        loaded_bytes: Option<Vec<u8>>,
        is_first_sync: bool,
    }

    let mut pending_uploads: Vec<PendingBaiduUpload> = Vec::new();
    let mut archive_specs: Vec<(String, String, String)> = Vec::new();
    let mut stale_remote_paths: Vec<String> = Vec::new();
    let mut skipped = 0usize;
    let mut repaired = 0usize;
    let mut moved_dirs = 0usize;
    let mut moved_files = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut new_files_map = BTreeMap::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_tombstones: Vec<(String, ManifestTombstone)> = Vec::new();

    // First pass: hash all local files (using stat cache) so we can detect
    // conflict-protected renames (#786/#787) and plan server-side Baidu Netdisk
    // `filemanager?opera=rename|move` (#903) before queueing uploads.
    let mut local_entries: Vec<(String, PathBuf, String, u64, Option<Vec<u8>>)> =
        Vec::with_capacity(local_files.len());
    let mut local_rel_set: HashSet<String> = HashSet::with_capacity(local_files.len());
    let mut local_new_sha_by_rel: HashMap<String, String> = HashMap::new();
    for (rel, full_path) in local_files {
        let (sha, size, hit, loaded_bytes) =
            compute_file_sha256_cached(&rel, &full_path, &mut hash_cache)?;
        if hit {
            hash_cache_hits += 1;
        } else {
            hash_cache_dirty = true;
        }
        local_rel_set.insert(rel.clone());
        if !manifest.files.contains_key(&rel) {
            local_new_sha_by_rel.insert(rel.clone(), sha.clone());
        }
        local_entries.push((rel, full_path, sha, size, loaded_bytes));
    }
    if hash_cache_dirty {
        write_local_hash_cache(workspace, &hash_cache);
    }

    let pre_protected_remote_rels: Vec<String> = manifest
        .files
        .iter()
        .filter(|(rem_rel_key, rem_entry)| {
            !local_rel_set.contains(*rem_rel_key)
                && !is_sync_tree_meta(Path::new(rem_rel_key))
                && matches!(
                    classify_missing_local_on_push(
                        local_base.as_ref(),
                        rem_rel_key,
                        rem_entry,
                        &this_client_id,
                    ),
                    MissingLocalDisposition::PreserveRemoteModified
                )
        })
        .map(|(k, _)| k.clone())
        .collect();
    let pre_local_renamed_blocked = find_local_renamed_paths_for_protected_remote(
        &pre_protected_remote_rels,
        local_base.as_ref(),
        &local_new_sha_by_rel,
    );

    // #903 / #924 — Server-side Baidu Netdisk rename/move (`filemanager?opera=rename|move`)
    // for renamed folders or individual unchanged files (including encrypted + categorized
    // mode by preserving `crypto_aad_rel`), skipping re-upload.
    let mut moved_unchanged_map: HashMap<String, SyncFileManifestEntry> = HashMap::new();
    let mut moved_old_remote_rels: HashSet<String> = HashSet::new();
    let mut moved_old_dirs: HashSet<String> = HashSet::new();
    if !repair_missing {
        let local_sha_pairs: Vec<(String, String)> = local_entries
            .iter()
            .map(|(rel, _, sha, _, _)| (rel.clone(), sha.clone()))
            .collect();
        let move_plan = plan_cloud_push_moves(
            &local_sha_pairs,
            &manifest,
            local_base.as_ref(),
            &pre_local_renamed_blocked,
            categorize_files,
            encrypted,
            &this_client_id,
            true,
        );
        let mut created_dirs: HashSet<String> = HashSet::new();

        for dm in &move_plan.dir_moves {
            emit_sync_progress(
                "cloud_api",
                "push",
                0,
                total_files.max(1),
                format!("正在百度网盘云端改名目录: {} ➜ {}", dm.old_dir, dm.new_dir),
            );
            if baidu_move_remote_item(
                client,
                token,
                &ws_remote_root,
                &dm.old_dir,
                &dm.new_dir,
                &mut created_dirs,
            )
            .await?
            {
                moved_dirs += 1;
                moved_old_dirs.insert(dm.old_dir.clone());
                let now = now_unix_secs();
                let old_prefix = format!("{}/", dm.old_dir);
                let new_prefix = format!("{}/", dm.new_dir);
                // Mark every previously-manifested file under old_dir/ as already moved
                // so step [4/5] does not send redundant `opera=delete` for old paths.
                for (rem_rel, rem_entry) in &manifest.files {
                    if rem_rel.starts_with(&old_prefix) {
                        moved_old_remote_rels.insert(rem_entry.remote_rel.clone());
                    }
                }
                for (old_rel, new_rel) in &dm.unchanged_files {
                    if let Some(old_entry) = manifest.files.get(old_rel) {
                        let new_cat_rel = map_categorized_rel_path(new_rel, categorize_files);
                        let new_remote_rel = if encrypted {
                            format!("{new_cat_rel}.enc")
                        } else {
                            new_cat_rel
                        };
                        let (next_rev, prev_sha256) = next_entry_revision(
                            Some(old_entry),
                            local_base.as_ref().and_then(|b| b.files.get(old_rel)),
                            manifest.tombstones.get(new_rel),
                            local_base.as_ref().and_then(|b| b.tombstones.get(new_rel)),
                        );
                        let preserved_aad = resolve_moved_crypto_aad(old_entry, encrypted);
                        moved_unchanged_map.insert(
                            new_rel.clone(),
                            SyncFileManifestEntry {
                                local_rel: new_rel.clone(),
                                remote_rel: new_remote_rel.clone(),
                                sha256: old_entry.sha256.clone(),
                                size: old_entry.size,
                                updated_at: now,
                                encrypted,
                                client_id: Some(this_client_id.clone()),
                                rev: next_rev,
                                prev_sha256,
                                crypto_aad_rel: preserved_aad,
                            },
                        );
                        if let Some(ref mut live) = live_remote_rels {
                            live.remove(&old_entry.remote_rel);
                            live.insert(new_remote_rel);
                        }
                    }
                }
                for del_old_rel in &dm.deleted_inside {
                    if let Some(sub) = del_old_rel.strip_prefix(&old_prefix) {
                        let orphan_remote = format!("{new_prefix}{sub}");
                        let orphan_cloud_path = if encrypted {
                            format!("{ws_remote_root}/{orphan_remote}.enc")
                        } else {
                            format!("{ws_remote_root}/{orphan_remote}")
                        };
                        stale_remote_paths.push(orphan_cloud_path);
                        let prev_sha = manifest
                            .files
                            .get(del_old_rel)
                            .map(|e| e.sha256.clone())
                            .or_else(|| {
                                manifest
                                    .tombstones
                                    .get(del_old_rel)
                                    .map(|t| t.deleted_sha256.clone())
                            })
                            .unwrap_or_default();
                        let prev_rev = manifest
                            .tombstones
                            .get(&orphan_remote)
                            .map(|t| t.deleted_rev)
                            .unwrap_or(0)
                            .max(
                                manifest
                                    .tombstones
                                    .get(del_old_rel)
                                    .map(|t| t.deleted_rev)
                                    .unwrap_or(0),
                            );
                        new_tombstones.push((
                            orphan_remote,
                            ManifestTombstone {
                                deleted_at: now,
                                deleted_sha256: prev_sha,
                                deleted_rev: prev_rev + 1,
                                client_id: Some(this_client_id.clone()),
                            },
                        ));
                    }
                }
                append_sync_log(
                    "cloud_api",
                    "push",
                    &format!(
                        "📁 百度网盘云端目录改名（免重复上传）：{} ➜ {}（复用 {} 个未改动文件）",
                        dm.old_dir,
                        dm.new_dir,
                        dm.unchanged_files.len()
                    ),
                );
            }
        }

        let total_file_moves = move_plan.file_moves.len();
        for (move_idx, fm) in move_plan.file_moves.iter().enumerate() {
            emit_sync_progress(
                "cloud_api",
                "push",
                move_idx + 1,
                total_file_moves,
                &format!("移动云端文件：{} ➜ {}", fm.old_rel, fm.new_rel),
            );
            if baidu_move_remote_item(
                client,
                token,
                &ws_remote_root,
                &fm.old_remote_rel,
                &fm.new_remote_rel,
                &mut created_dirs,
            )
            .await?
            {
                if let Some(old_entry) = manifest.files.get(&fm.old_rel) {
                    let (next_rev, prev_sha256) = next_entry_revision(
                        Some(old_entry),
                        local_base.as_ref().and_then(|b| b.files.get(&fm.old_rel)),
                        manifest.tombstones.get(&fm.new_rel),
                        local_base.as_ref().and_then(|b| b.tombstones.get(&fm.new_rel)),
                    );
                    let preserved_aad = resolve_moved_crypto_aad(old_entry, encrypted);
                    moved_old_remote_rels.insert(fm.old_remote_rel.clone());
                    moved_unchanged_map.insert(
                        fm.new_rel.clone(),
                        SyncFileManifestEntry {
                            local_rel: fm.new_rel.clone(),
                            remote_rel: fm.new_remote_rel.clone(),
                            sha256: old_entry.sha256.clone(),
                            size: old_entry.size,
                            updated_at: now_unix_secs(),
                            encrypted,
                            client_id: Some(this_client_id.clone()),
                            rev: next_rev,
                            prev_sha256,
                            crypto_aad_rel: preserved_aad,
                        },
                    );
                    if let Some(ref mut live) = live_remote_rels {
                        live.remove(&fm.old_remote_rel);
                        live.insert(fm.new_remote_rel.clone());
                    }
                    append_sync_log(
                        "cloud_api",
                        "push",
                        &format!(
                            "📄 百度网盘云端文件改名（免重复上传）：{} ➜ {}",
                            fm.old_rel, fm.new_rel
                        ),
                    );
                }
            }
        }
    }

    for (rel, full_path, sha, size, loaded_bytes) in local_entries {
        if let Some(moved_entry) = moved_unchanged_map.remove(&rel) {
            new_files_map.insert(rel.clone(), moved_entry);
            uploaded_rels.insert(rel.clone());
            moved_files += 1;
            skipped += 1;
            continue;
        }
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted {
            format!("{cat_rel}.enc")
        } else {
            cat_rel.clone()
        };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = live_remote_rels
            .as_ref()
            .map(|live| !live.contains(&remote_rel))
            .unwrap_or(false);

        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log(
                "cloud_api",
                "push",
                &format!("🔧 修复性上传：检测到百度网盘缺失文件，已加入补齐队列: {rel}"),
            );
            pending_uploads.push(PendingBaiduUpload {
                rel,
                full_path,
                remote_rel,
                sha,
                size,
                loaded_bytes,
                is_first_sync: false,
            });
            continue;
        }

        if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel, prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                // Local file was NOT modified on this device since last sync (`sha == base_sha`),
                // while another device updated it on Baidu Netdisk (`prev.sha256 != sha`).
                new_files_map.insert(rel, prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                // #706 + #752 + #776 — True concurrent modification by ANOTHER workspace replica.
                // Never block push on `.solomd/order.json` / `sort.json`; merge cleanly on follow-up pull.
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel);
                }
                continue;
            }
            let old_remote_full = format!("{ws_remote_root}/{}", prev.remote_rel);
            let old_sha8 = if prev.sha256.len() >= 8 {
                prev.sha256[..8].to_string()
            } else {
                "old".to_string()
            };
            archive_specs.push((old_remote_full.clone(), rel.clone(), old_sha8));
            if prev.remote_rel != remote_rel {
                stale_remote_paths.push(old_remote_full);
            }
            pending_uploads.push(PendingBaiduUpload {
                rel,
                full_path,
                remote_rel,
                sha,
                size,
                loaded_bytes,
                is_first_sync: false,
            });
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log(
                        "cloud_api",
                        "push",
                        &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"),
                    );
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {
                    pending_uploads.push(PendingBaiduUpload {
                        rel,
                        full_path,
                        remote_rel,
                        sha,
                        size,
                        loaded_bytes,
                        is_first_sync: true,
                    });
                }
            }
        }
    }
    // Identify locally-deleted remote files & empty dirs ahead of upload so stage 2 log is complete
    let mut candidate_stale_dirs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut pending_upload_rels: HashSet<String> = HashSet::with_capacity(pending_uploads.len());
    for item in &pending_uploads {
        pending_upload_rels.insert(item.rel.clone());
    }
    let mut protected_remote_rels: Vec<String> = Vec::new();
    for (rem_rel_key, rem_entry) in &manifest.files {
        if !new_files_map.contains_key(rem_rel_key) && !pending_upload_rels.contains(rem_rel_key) {
            match classify_missing_local_on_push(
                local_base.as_ref(),
                rem_rel_key,
                rem_entry,
                &this_client_id,
            ) {
                MissingLocalDisposition::SafeDelete => {
                    let prev_tomb_rev = manifest
                        .tombstones
                        .get(rem_rel_key)
                        .map(|t| t.deleted_rev)
                        .unwrap_or(0);
                    new_tombstones.push((
                        rem_rel_key.clone(),
                        ManifestTombstone {
                            deleted_at: now_unix_secs(),
                            deleted_sha256: rem_entry.sha256.clone(),
                            deleted_rev: rem_entry.rev.max(prev_tomb_rev) + 1,
                            client_id: Some(this_client_id.clone()),
                        },
                    ));
                    if !moved_old_remote_rels.contains(&rem_entry.remote_rel) {
                        stale_remote_paths.push(format!("{ws_remote_root}/{}", rem_entry.remote_rel));
                    }
                    let mut cur = rem_entry.remote_rel.as_str();
                    while let Some(slash) = cur.rfind('/') {
                        let parent = &cur[..slash];
                        if parent.is_empty() {
                            break;
                        }
                        candidate_stale_dirs.insert(parent.to_string());
                        cur = parent;
                    }
                }
                MissingLocalDisposition::KeepRemoteNew => {
                    new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                    remote_updates_available += 1;
                }
                MissingLocalDisposition::PreserveRemoteModified => {
                    new_files_map.insert(rem_rel_key.clone(), rem_entry.clone());
                    if is_sync_tree_meta(Path::new(rem_rel_key)) {
                        remote_updates_available += 1;
                    } else {
                        protected_remote_rels.push(rem_rel_key.clone());
                        if !conflict_blocked.contains(rem_rel_key) {
                            conflict_blocked.push(rem_rel_key.clone());
                        }
                    }
                    append_sync_log(
                        "cloud_api",
                        "push",
                        &format!(
                            "🛡️ 远端存在其他设备的新修改，已阻止因本地删除/重命名而移除云端文件: {rem_rel_key}"
                        ),
                    );
                }
            }
        }
    }
    // #786 / #787 — If local renamed a file/folder offline whose old path has newer edits on
    // the cloud, do NOT upload the renamed local path (preventing dual-live copies on Baidu!).
    let local_new_sha_by_rel: HashMap<String, String> = pending_uploads
        .iter()
        .filter(|item| !manifest.files.contains_key(&item.rel))
        .map(|item| (item.rel.clone(), item.sha.clone()))
        .collect();
    let local_renamed_blocked = find_local_renamed_paths_for_protected_remote(
        &protected_remote_rels,
        local_base.as_ref(),
        &local_new_sha_by_rel,
    );
    if !local_renamed_blocked.is_empty() {
        pending_uploads.retain(|item| {
            if let Some(old_rel) = local_renamed_blocked.get(&item.rel) {
                skipped += 1;
                append_sync_log(
                    "cloud_api",
                    "push",
                    &format!(
                        "🛡️ 云端原文件「{old_rel}」已有更新，已阻止上传本地改名后的「{}」",
                        item.rel
                    ),
                );
                false
            } else {
                true
            }
        });
    }
    let diff_ms = t_diff.elapsed().as_millis();
    let to_upload_total = pending_uploads.len();
    emit_sync_progress(
        "cloud_api",
        "push",
        0,
        to_upload_total.max(1),
        format!(
            "[2/5] 本地扫描与增量分析完成：共 {total_files} 文件、{} 目录（扫描 {scan_ms}ms / 比对 {diff_ms}ms，哈希缓存命中 {hash_cache_hits}/{total_files}，密钥解锁 {key_ms}ms）→ 待上传 {to_upload_total} 个，跳过未改动 {skipped} 个，待清理远程 {} 个",
            local_dirs.len(),
            stale_remote_paths.len(),
        ),
    );

    // [3/5] Batch archive old cloud versions + encrypt & upload changed files (bounded concurrency)
    let mut uploaded = 0usize;
    if !archive_specs.is_empty() {
        let t_arch = std::time::Instant::now();
        baidu_archive_remote_versions(client, token, &ws_remote_root, &archive_specs).await;
        append_sync_log(
            "cloud_api",
            "push",
            &format!(
                "[3/5] 已批量归档 {} 个云端旧版本（耗时 {}ms）",
                archive_specs.len(),
                t_arch.elapsed().as_millis()
            ),
        );
    }

    // #893 — Bounded concurrent upload with streaming dispatch (4 parallel files): keeps
    // request pressure well under Baidu Open Platform limits while fast files no longer
    // wait for the slowest member of a fixed batch.
    const UPLOAD_CONCURRENCY: usize = 4;
    {
        use futures_util::StreamExt as _;
        let mut upload_stream = Box::pin(
            futures_util::stream::iter(pending_uploads.into_iter())
                .map(|item| {
                    let client_c = client.clone();
                    let token_c = token.to_string();
                    let ws_c = workspace.to_path_buf();
                    let ws_remote_root_c = ws_remote_root.clone();
                    let this_client_id_c = this_client_id.clone();
                    async move {
                        let plain_bytes = match item.loaded_bytes {
                            Some(b) => b,
                            None => std::fs::read(&item.full_path)
                                .map_err(|e| format!("读取本地文件 {} 失败: {e}", item.rel))?,
                        };
                        let snap_label = if item.is_first_sync {
                            "首次同步百度网盘快照"
                        } else {
                            "百度网盘同步快照"
                        };
                        let _ = save_local_version_snapshot(&ws_c, &item.rel, &plain_bytes, snap_label, max_versions);

                        let t_enc = std::time::Instant::now();
                        let upload_bytes = if let Some(ref key) = enc_key {
                            super::crypto::encrypt_bytes(key, &item.rel, &plain_bytes)?
                        } else {
                            plain_bytes.clone()
                        };
                        let enc_ms = t_enc.elapsed().as_millis();
                        let upload_len = upload_bytes.len();
                        let remote_full_path = format!("{ws_remote_root_c}/{}", item.remote_rel);
                        let timing = baidu_upload_single_file_timed(
                            &client_c,
                            &token_c,
                            &remote_full_path,
                            upload_bytes,
                        )
                        .await?;
                        let entry = SyncFileManifestEntry {
                            local_rel: item.rel.clone(),
                            remote_rel: item.remote_rel,
                            sha256: item.sha,
                            size: item.size,
                            updated_at: now_unix_secs(),
                            encrypted,
                            client_id: Some(this_client_id_c),
                            rev: 0,
                            prev_sha256: None,
                            crypto_aad_rel: None,
                        };
                        Ok::<(String, SyncFileManifestEntry, usize, u128, BaiduUploadTiming), String>((
                            item.rel,
                            entry,
                            upload_len,
                            enc_ms,
                            timing,
                        ))
                    }
                })
                .buffer_unordered(UPLOAD_CONCURRENCY),
        );
        while let Some(res) = upload_stream.next().await {
            let (rel, mut entry, upload_len, enc_ms, timing) = res?;
            let (next_rev, prev_sha256) = next_entry_revision(
                manifest.files.get(&rel),
                local_base.as_ref().and_then(|b| b.files.get(&rel)),
                manifest.tombstones.get(&rel),
                local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
            );
            entry.rev = next_rev;
            entry.prev_sha256 = prev_sha256;
            new_files_map.insert(rel.clone(), entry);
            uploaded_rels.insert(rel.clone());
            uploaded += 1;
            let kb = (upload_len + 512) / 1024;
            emit_sync_progress(
                "cloud_api",
                "push",
                uploaded,
                to_upload_total.max(1),
                format!(
                    "[3/5] [{uploaded}/{to_upload_total}] 已上传: {rel}（{kb}KB，加密 {enc_ms}ms / 上传 {}ms [{}]）",
                    timing.total_ms(),
                    timing.format_breakdown()
                ),
            );
        }
    }

    // [4/5] Merge directory tree (#760 + #833) & batch delete removed remote files/empty dirs
    let (merged_dirs, locally_deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &old_manifest_dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &locally_deleted_dirs);
    for d in locally_deleted_dirs {
        candidate_stale_dirs.insert(d);
    }
    if !candidate_stale_dirs.is_empty() {
        let mut active_dirs: std::collections::HashSet<String> = std::collections::HashSet::new();
        for d in &merged_dirs {
            active_dirs.insert(d.clone());
        }
        for entry in new_files_map.values() {
            let mut cur = entry.remote_rel.as_str();
            while let Some(slash) = cur.rfind('/') {
                let parent = &cur[..slash];
                if parent.is_empty() {
                    break;
                }
                active_dirs.insert(parent.to_string());
                cur = parent;
            }
        }
        let mut stale_dirs: Vec<String> = candidate_stale_dirs
            .into_iter()
            .filter(|d| {
                !active_dirs.contains(d)
                    && !moved_old_dirs.contains(d)
                    && !moved_old_dirs
                        .iter()
                        .any(|md| d.starts_with(&format!("{md}/")))
            })
            .collect();
        stale_dirs.sort_by(|a, b| {
            b.matches('/')
                .count()
                .cmp(&a.matches('/').count())
                .then_with(|| b.len().cmp(&a.len()))
        });
        for stale_dir in stale_dirs {
            stale_remote_paths.push(format!("{ws_remote_root}/{stale_dir}"));
        }
    }

    let remote_deleted_count = stale_remote_paths.len();
    if !stale_remote_paths.is_empty() {
        let t_del = std::time::Instant::now();
        baidu_delete_remote_files(client, token, &stale_remote_paths).await;
        append_sync_log(
            "cloud_api",
            "push",
            &format!(
                "[4/5] 已批量清理远程已删除文件/空目录 {remote_deleted_count} 项（耗时 {}ms）",
                t_del.elapsed().as_millis()
            ),
        );
    } else {
        append_sync_log("cloud_api", "push", "[4/5] 无需清理远程旧文件或空目录");
    }

    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &local_renamed_blocked,
    );
    let next_renames = record_push_renames(
        local_base.as_ref(),
        &new_files_map,
        &manifest.renames,
    );
    let renames_changed = manifest.renames != next_renames;

    // [5/5] Upload compact manifest.json only when changed, and update caches
    let dirs_changed = old_manifest_dirs != merged_dirs;
    manifest.version = 2;
    manifest.workspace_name = workspace_folder_name(workspace);
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    for (rel, tomb) in new_tombstones {
        manifest.tombstones.insert(rel, tomb);
    }
    // #839 / #845 — Drop stale file tombstones for paths that are live in `manifest.files`.
    manifest
        .tombstones
        .retain(|rel, _| !manifest.files.contains_key(rel));
    manifest.writer_client_id = Some(this_client_id.clone());

    // #817 / #818 — CRITICAL: When a push uploaded 0 files, deleted 0 remote files,
    // AND is aborting on multi-device conflicts, NEVER overwrite cloud `manifest.json`
    // / `manifest_<id>.json` or `local_base`! Doing so from a stale conflicting client
    // resurrected remotely-renamed/deleted folders in `manifest.dirs`, clobbered cloud
    // `renames`, and prevented the immediate follow-up Pull from creating conflict copies.
    if !conflict_blocked.is_empty() && uploaded == 0 && remote_deleted_count == 0 && moved_files == 0 {
        let err_msg =
            format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        append_sync_log(
            "cloud_api",
            "push",
            &format!("🛡️ 推送因多端并发冲突中止（未上传任何文件，保留云端清单与本地基线不变）: {err_msg}"),
        );
        return Err(err_msg);
    }

    let manifest_changed = !remote_had_manifest
        || uploaded > 0
        || moved_files > 0
        || moved_dirs > 0
        || remote_deleted_count > 0
        || dirs_changed
        || renames_changed
        || old_manifest_encrypted != encrypted;

    if manifest_changed {
        if let Ok(manifest_bytes) = serde_json::to_vec(&manifest) {
            let kb = (manifest_bytes.len() + 512) / 1024;
            let t_up_m = std::time::Instant::now();
            let own_shard_remote_path = format!("{ws_remote_root}/{}", shard_manifest_rel(&this_client_id));
            append_sync_log(
                "cloud_api",
                "push",
                &format!(
                    "[5/5] 正在上传分片清单 {} 与同步清单 manifest.json（{kb}KB，{} 文件 / {} 目录）…",
                    shard_manifest_filename(&this_client_id),
                    manifest.files.len(),
                    manifest.dirs.len()
                ),
            );
            // #757 — Upload this device's isolated shard first so concurrent pushes
            // from other devices never lose our changes even if `manifest.json` races.
            let _ = baidu_upload_single_file_timed(
                client,
                token,
                &own_shard_remote_path,
                manifest_bytes.clone(),
            )
            .await;
            let m_timing = baidu_upload_single_file_timed(
                client,
                token,
                &manifest_remote_path,
                manifest_bytes,
            )
            .await?;
            if let Some(meta) = m_timing.remote_meta.clone().filter(|m| !m.md5.is_empty()) {
                write_baidu_manifest_cache(workspace, meta, &manifest);
            } else {
                invalidate_baidu_manifest_cache(workspace);
            }
            append_sync_log(
                "cloud_api",
                "push",
                &format!(
                    "[5/5] 同步清单 manifest.json 已上传（耗时 {}ms [{}]）",
                    t_up_m.elapsed().as_millis(),
                    m_timing.format_breakdown()
                ),
            );
        }
    } else {
        append_sync_log(
            "cloud_api",
            "push",
            "[5/5] 文件与目录树均无变更，跳过 manifest.json 上传",
        );
    }

    let t_base = std::time::Instant::now();
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_baidu"), &manifest, local_base.as_ref(), &uploaded_rels);
    append_sync_log(
        "cloud_api",
        "push",
        &format!(
            "[5/5] 本地基线清单已更新（耗时 {}ms），本次推送总耗时 {}ms",
            t_base.elapsed().as_millis(),
            push_started.elapsed().as_millis()
        ),
    );

    if !conflict_blocked.is_empty() {
        let err_msg =
            format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let mode_label = if encrypted { "加密分类目录" } else { "分类目录" };
    let msg = if repair_missing {
        format!(
            "百度网盘修复性上传完成：补齐云端缺失文件 {repaired} 个，本次共上传 {uploaded} 个文件，跳过已一致 {skipped} 个（网盘路径：{ws_remote_root}）"
        )
    } else if moved_files > 0 {
        format!(
            "百度网盘{mode_label}同步完成：云端改名复用 {moved_files} 个文件（{moved_dirs} 个目录，免重复上传），新增/更新 {uploaded} 个文件，跳过未改动 {} 个文件（网盘路径：{ws_remote_root}）",
            skipped.saturating_sub(moved_files)
        )
    } else {
        format!(
            "百度网盘{mode_label}同步完成：新增/更新 {uploaded} 个文件，跳过未改动 {skipped} 个文件（网盘路径：{ws_remote_root}）"
        )
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

/// Pull workspace from Baidu Netdisk dedicated folder (`/apps/SoloMD/<工作区名>/`),
/// supporting both manifest-guided incremental pull and recursive directory walk,
/// with automatic local version backup before overwriting modified files.
async fn baidu_pull_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let pull_started = std::time::Instant::now();
    let ws_remote_root =
        resolve_remote_workspace_dir("baidu", remote_dir, workspace, auto_workspace_subdir);
    let meta_remote_dir = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let manifest_remote_path = format!("{meta_remote_dir}/manifest.json");

    // #733 + #750 — Stage 1: Fast path via Baidu Pan `xpan/multimedia?method=listall&recursion=1`
    // Run `listall` BEFORE reading `manifest.json` so we harvest `.solomd-sync/manifest.json`'s
    // live `(fs_id, md5, size, server_mtime)` in the exact same single HTTP request, eliminating
    // the redundant `xpan/file?method=list` round-trip and enabling metadata cache hits (~1ms).
    let t_list = std::time::Instant::now();
    append_sync_log(
        "cloud_api",
        "pull",
        &format!("[1/4] 正在获取远程文件列表（方式: multimedia/listall 递归，目录: {ws_remote_root}）…"),
    );
    let mut fast_files: Option<Vec<(String, String, u64)>> = None;
    let mut manifest_meta_from_listall: Option<BaiduRemoteFileMeta> = None;
    let mut shard_metas_from_listall: Vec<(String, BaiduRemoteFileMeta)> = Vec::new();
    let mut listall_fail_reason: Option<String> = None;
    let mut listall_pages: usize = 0;
    {
        let mut collected: Vec<(String, String, u64)> = Vec::new();
        let mut start: u64 = 0;
        let mut ok = true;
        for _page in 0..50 {
            listall_pages += 1;
            let listall_url = format!(
                "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=listall&path={}&recursion=1&limit=1000&start={}&access_token={}",
                percent_encode_segment(&ws_remote_root),
                start,
                percent_encode_segment(token)
            );
            let (status, json) = match send_json_with_retry(client, 3, 400, |c| {
                c.get(&listall_url).header("User-Agent", "pan.baidu.com")
            })
            .await
            {
                Ok(pair) => pair,
                Err(e) => {
                    listall_fail_reason = Some(format!("网络请求失败: {e}"));
                    ok = false;
                    break;
                }
            };
            if status == reqwest::StatusCode::UNAUTHORIZED {
                return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
            }
            let errno = json.get("errno").and_then(|v| v.as_i64()).unwrap_or(-1);
            if errno != 0 {
                let errmsg = json
                    .get("errmsg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                    return Err(auth_err);
                }
                listall_fail_reason = Some(format!("errno={errno} {errmsg}").trim().to_string());
                ok = false;
                break;
            }
            if let Some(items) = json.get("list").and_then(|v| v.as_array()) {
                for item in items {
                    if item.get("isdir").and_then(|v| v.as_u64()).unwrap_or(0) == 1 {
                        continue;
                    }
                    let Some(server_path) = item.get("path").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(name) = item.get("server_filename").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(fs_id) = item.get("fs_id").and_then(|v| v.as_u64()) else {
                        continue;
                    };
                    let rel = server_path
                        .strip_prefix(&ws_remote_root)
                        .unwrap_or(server_path)
                        .trim_start_matches('/');
                    // #750 + #817/#818 — Capture `.solomd-sync/manifest.json` AND every
                    // per-device shard `manifest_<id>.json` directly from `listall` so
                    // pull never drops peer device shards when `listall` succeeds!
                    if rel == SYNC_MANIFEST_REL || server_path == manifest_remote_path {
                        manifest_meta_from_listall = extract_baidu_file_meta(item, &manifest_remote_path);
                        continue;
                    }
                    if rel.starts_with(&format!("{SYNC_META_DIR}/")) && is_shard_manifest_name(name) {
                        if let Some(sm) = extract_baidu_file_meta(item, server_path) {
                            shard_metas_from_listall.push((name.to_string(), sm));
                        }
                        continue;
                    }
                    // #760 — Allow `.solomd/order.json` and `.solomd/sort.json` (plus `.enc`) so
                    // manual tree order & sort mode always sync from Computer A to Computer B.
                    if should_skip_remote_file_rel(rel, name) {
                        continue;
                    }
                    collected.push((server_path.to_string(), name.to_string(), fs_id));
                }
            }
            let has_more = json.get("has_more").and_then(|v| v.as_u64()).unwrap_or(0) == 1;
            if !has_more {
                break;
            }
            let cursor = json.get("cursor").and_then(|v| v.as_u64()).unwrap_or(0);
            if cursor <= start {
                break;
            }
            start = cursor;
        }
        if ok {
            fast_files = Some(collected);
        }
    }

    if let Some(ref fast) = fast_files {
        append_sync_log(
            "cloud_api",
            "pull",
            &format!(
                "[1/4] listall 快速列举成功：共 {} 个文件（{} 页，耗时 {}ms）",
                fast.len(),
                listall_pages,
                t_list.elapsed().as_millis()
            ),
        );
    }

    // #750 — Stage 2: Fetch remote manifest.json with metadata cache & fine-grained timing log
    let t_manifest = std::time::Instant::now();
    append_sync_log(
        "cloud_api",
        "pull",
        &format!("[2/4] 正在读取百度网盘同步清单 ({manifest_remote_path})…"),
    );
    let prefetched_shards = if fast_files.is_some() {
        Some(shard_metas_from_listall)
    } else {
        None
    };
    let manifest_report = baidu_fetch_manifest_smart(
        client,
        token,
        workspace,
        &meta_remote_dir,
        manifest_meta_from_listall,
        prefetched_shards,
    )
    .await?;
    append_sync_log(
        "cloud_api",
        "pull",
        &format_baidu_manifest_timing_log("[2/4]", &manifest_report, t_manifest.elapsed().as_millis()),
    );
    let manifest_opt = manifest_report.manifest;

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_baidu");
    let is_encrypted = manifest_opt
        .as_ref()
        .map(|m| m.encrypted)
        .unwrap_or(encrypted);
    let enc_key: Option<[u8; 32]> = if is_encrypted {
        if let Some(vc) = manifest_opt
            .as_ref()
            .and_then(|m| m.vault_crypto.as_ref())
            .or_else(|| local_base.as_ref().and_then(|m| m.vault_crypto.as_ref()))
        {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            None
        }
    } else {
        None
    };

    let mut remote_to_entry: BTreeMap<String, SyncFileManifestEntry> = BTreeMap::new();
    if let Some(ref m) = manifest_opt {
        for entry in m.files.values() {
            remote_to_entry.insert(entry.remote_rel.clone(), entry.clone());
        }
    }

    // Collect files via fast `listall` when available, else concurrent BFS traversal of ws_remote_root
    let mut remote_files: Vec<(String, u64)> = Vec::new();
    if let Some(fast) = fast_files {
        for (server_path, _name, fs_id) in fast {
            remote_files.push((server_path, fs_id));
        }
    } else {
        append_sync_log(
            "cloud_api",
            "pull",
            &format!(
                "[2/4] listall 不可用（{}），回退并发目录遍历 method=list…",
                listall_fail_reason.as_deref().unwrap_or("未知错误")
            ),
        );
        let t_bfs = std::time::Instant::now();
        const BFS_FALLBACK_TIMEOUT_SECS: u64 = 90;
        let mut queue = vec![ws_remote_root.clone()];
        let mut visited = HashSet::new();
        const BFS_CONCURRENCY: usize = 4;

        while !queue.is_empty() {
            if t_bfs.elapsed().as_secs() >= BFS_FALLBACK_TIMEOUT_SECS {
                return Err(format!(
                    "百度网盘目录遍历超时（超过 {BFS_FALLBACK_TIMEOUT_SECS} 秒，已扫描 {} 个目录），请检查网络或重新授权后重试",
                    visited.len()
                ));
            }
            let mut batch: Vec<String> = Vec::with_capacity(BFS_CONCURRENCY);
            while batch.len() < BFS_CONCURRENCY {
                let Some(cur_dir) = queue.pop() else {
                    break;
                };
                if visited.insert(cur_dir.clone()) {
                    batch.push(cur_dir);
                }
            }
            if batch.is_empty() {
                break;
            }

            let mut handles = Vec::with_capacity(batch.len());
            for cur_dir in batch {
                let client_c = client.clone();
                let token_c = token.to_string();
                let list_url = format!(
                    "https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir={}&access_token={}",
                    percent_encode_segment(&cur_dir),
                    percent_encode_segment(&token_c)
                );
                handles.push(async move {
                    let (status, list_json) = send_json_with_retry(&client_c, 3, 400, |c| {
                        c.get(&list_url).header("User-Agent", "pan.baidu.com")
                    })
                    .await
                    .map_err(|e| format!("百度网盘目录查询失败: {e}"))?;
                    if status == reqwest::StatusCode::UNAUTHORIZED {
                        return Err(baidu_auth_error_message(111, "HTTP 401").unwrap());
                    }
                    Ok::<(String, serde_json::Value), String>((cur_dir, list_json))
                });
            }

            let results = futures_util::future::join_all(handles).await;
            for res in results {
                let (cur_dir, list_json) = res?;
                let errno = list_json.get("errno").and_then(|v| v.as_i64()).unwrap_or(0);
                if errno != 0 {
                    let errmsg = list_json.get("errmsg").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some(auth_err) = baidu_auth_error_message(errno, errmsg) {
                        return Err(auth_err);
                    }
                    // If the dedicated workspace folder doesn't exist yet (`errno=-9`), try legacy bundle fallback
                    if cur_dir == ws_remote_root && errno == -9 {
                        if let Ok(bundle) = baidu_download_bundle(client, token, remote_dir).await {
                            let ws_buf = workspace.to_path_buf();
                            let pass_str = passphrase.to_string();
                            let count = tauri::async_runtime::spawn_blocking(move || {
                                unpack_encrypted_vault_bundle(&ws_buf, &bundle, &pass_str)
                            })
                            .await
                            .map_err(|e| format!("join: {e}"))??;
                            return Ok(WebdavSyncResult {
                                uploaded: 0,
                                downloaded: count,
                                message: format!("已从百度网盘旧版加密包还原 {count} 个文件"),
                                remote_updates_available: 0,
                            });
                        }
                    }
                    return Err(format!(
                        "百度网盘目录 {cur_dir} 查询失败 (errno={errno})，请确认已执行过上传同步"
                    ));
                }

                let Some(items) = list_json.get("list").and_then(|v| v.as_array()) else {
                    continue;
                };
                for item in items {
                    let is_dir = item.get("isdir").and_then(|v| v.as_u64()).unwrap_or(0) == 1;
                    let Some(server_path) = item.get("path").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(name) = item.get("server_filename").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if name == SYNC_META_DIR || name == BUNDLE_FILENAME || name == VAULT_MANIFEST_NAME {
                        continue;
                    }
                    if is_dir {
                        // #760 — Descend into `.solomd` so `.solomd/order.json` and `.solomd/sort.json`
                        // are discovered even in BFS fallback mode.
                        if !should_skip_dir(name) && visited.len() < 200 {
                            queue.push(server_path.to_string());
                        }
                        continue;
                    }
                    let rel_from_ws = server_path
                        .strip_prefix(&ws_remote_root)
                        .unwrap_or(server_path)
                        .trim_start_matches('/');
                    if should_skip_remote_file_rel(rel_from_ws, name) {
                        continue;
                    }
                    let Some(fs_id) = item.get("fs_id").and_then(|v| v.as_u64()) else {
                        continue;
                    };
                    remote_files.push((server_path.to_string(), fs_id));
                }
            }
        }
        append_sync_log(
            "cloud_api",
            "pull",
            &format!(
                "[2/4] 并发目录遍历完成：扫描 {} 个目录，发现 {} 个文件（耗时 {}ms）",
                visited.len(),
                remote_files.len(),
                t_bfs.elapsed().as_millis()
            ),
        );
    }

    let t_compare = std::time::Instant::now();
    append_sync_log(
        "cloud_api",
        "pull",
        &format!("[3/4] 开始比对本地文件（远程共 {} 个文件）…", remote_files.len()),
    );

    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;
    // #860 — Per-file download failures must not abort the whole pull: the
    // conflict copies produced by other files are what the UI's conflict
    // modal needs to surface.
    let mut failed_downloads: Vec<(String, String)> = Vec::new();

    // #893 — Build SHA-256 index of old local files whose remote paths disappeared from
    // the new manifest (e.g. after a folder rename on another device). When content is
    // byte-identical we move the local file into its new path instead of re-downloading.
    let reusable_local_sources: HashMap<String, Vec<String>> = match manifest_opt.as_ref() {
        Some(new_manifest) => {
            build_reusable_local_sources(local_base.as_ref(), new_manifest, &remote_to_entry)
        }
        None => HashMap::new(),
    };
    let mut claimed_reused_old_rels: HashSet<String> = HashSet::new();
    let mut locally_reused = 0usize;

    struct PendingBaiduDownload {
        server_path: String,
        rel_from_ws: String,
        fs_id: u64,
        local_rel: String,
        local_target: PathBuf,
        expected_sha: Option<String>,
    }
    let mut pending_downloads: Vec<PendingBaiduDownload> = Vec::new();

    for (server_path, fs_id) in remote_files {
        let rel_from_ws = server_path
            .strip_prefix(&ws_remote_root)
            .unwrap_or(&server_path)
            .trim_start_matches('/')
            .to_string();

        let manifest_entry = remote_to_entry.get(&rel_from_ws);
        let local_rel = if let Some(me) = manifest_entry {
            me.local_rel.clone()
        } else {
            let stripped = rel_from_ws.strip_suffix(".enc").unwrap_or(&rel_from_ws);
            unmap_categorized_rel_path(stripped, categorize_files)
        };
        // #827 — Never re-download stale cloud objects that are already
        // deleted/tombstoned in the authoritative remote manifest.
        if manifest_entry.is_none() {
            if let Some(ref fm) = manifest_opt {
                if is_tombstoned_orphan_in_manifest(fm, &local_rel) {
                    skipped += 1;
                    continue;
                }
            }
        }

        let local_target = workspace.join(&local_rel);
        if !should_sync_file(Path::new(&local_rel)) {
            continue;
        }

        // Incremental check: skip download if local file already matches remote manifest SHA-256
        if let Some(me) = manifest_entry {
            if should_skip_pull_for_local_delete(
                workspace,
                &local_target,
                &local_rel,
                Some(me.sha256.as_str()),
                local_base.as_ref(),
            ) {
                skipped += 1;
                continue;
            }
            if local_target.exists() {
                if let Ok(existing_bytes) = std::fs::read(&local_target) {
                    if sha256_hex(&existing_bytes) == me.sha256 {
                        downloaded_or_matched.insert(local_rel.clone());
                        skipped += 1;
                        continue;
                    }
                }
            }
        }

        // #893 — Reuse a locally renamed/moved file (same plaintext SHA-256) instead of
        // downloading the identical bytes again from Baidu Netdisk.
        if !local_target.exists() && !is_sync_tree_meta(Path::new(&local_rel)) {
            if let Some(me) = manifest_entry.filter(|me| !me.sha256.is_empty()) {
                if let Some(candidates) = reusable_local_sources.get(&me.sha256) {
                    let reused_source = find_reusable_local_source(
                        workspace,
                        candidates,
                        &me.sha256,
                        me.size,
                        &claimed_reused_old_rels,
                    );
                    if let Some(old_local_rel) = reused_source {
                        let old_path = workspace.join(&old_local_rel);
                        let target_parent_ok = local_target
                            .parent()
                            .map(|parent| std::fs::create_dir_all(parent).is_ok())
                            .unwrap_or(false);
                        if target_parent_ok && std::fs::rename(&old_path, &local_target).is_ok() {
                            claimed_reused_old_rels.insert(old_local_rel.clone());
                            downloaded_or_matched.insert(local_rel.clone());
                            locally_reused += 1;
                            append_sync_log(
                                "cloud_api",
                                "pull",
                                &format!("本地重命名复用（免下载）: {old_local_rel} → {local_rel}"),
                            );
                            continue;
                        }
                    }
                }
            }
        }

        pending_downloads.push(PendingBaiduDownload {
            server_path,
            rel_from_ws,
            fs_id,
            local_rel,
            local_target,
            expected_sha: manifest_entry.map(|me| me.sha256.clone()),
        });
    }

    // #893 — Batch-resolve download links (up to 100 fs_id per xpan filemetas call) so
    // dozens of small notes don't pay one metadata round-trip per file, then download
    // with bounded concurrency (kept conservative to respect Baidu API rate limits).
    const DOWNLOAD_CONCURRENCY: usize = 4;
    let total_download_tasks = pending_downloads.len();
    let dlink_map = if total_download_tasks > 0 {
        let fs_ids: Vec<u64> = pending_downloads.iter().map(|task| task.fs_id).collect();
        let t_dlinks = std::time::Instant::now();
        let map = baidu_resolve_dlinks_batched(client, token, &fs_ids).await;
        append_sync_log(
            "cloud_api",
            "pull",
            &format!(
                "[3/4] 待下载 {total_download_tasks} 个文件（本地复用 {locally_reused} 个），已批量解析 {}/{} 个直链（耗时 {}ms），开始并发下载（并发数 {DOWNLOAD_CONCURRENCY}）",
                map.len(),
                fs_ids.len(),
                t_dlinks.elapsed().as_millis(),
            ),
        );
        map
    } else {
        HashMap::new()
    };

    {
        use futures_util::StreamExt as _;
        let total_est = remote_to_entry
            .len()
            .max(downloaded + skipped + locally_reused + total_download_tasks);
        let mut download_stream = Box::pin(
            futures_util::stream::iter(pending_downloads.into_iter())
                .map(|task| {
                    let client_c = client.clone();
                    let token_c = token.to_string();
                    let dlink = dlink_map.get(&task.fs_id).cloned();
                    async move {
                        let result = baidu_download_for_pull(
                            &client_c,
                            &token_c,
                            &task.server_path,
                            &task.rel_from_ws,
                            task.fs_id,
                            dlink.as_deref(),
                        )
                        .await;
                        (task, result)
                    }
                })
                .buffer_unordered(DOWNLOAD_CONCURRENCY),
        );
        while let Some((task, result)) = download_stream.next().await {
            let PendingBaiduDownload {
                server_path: _,
                rel_from_ws,
                fs_id: _,
                local_rel,
                local_target,
                expected_sha,
            } = task;
            let raw_bytes = match result {
                Ok(bytes) => bytes,
                Err(reason) => {
                    append_sync_log(
                        "cloud_api",
                        "pull",
                        &format!("下载失败 {local_rel}：{reason}"),
                    );
                    failed_downloads.push((local_rel, reason));
                    continue;
                }
            };
            let plain_bytes = if rel_from_ws.ends_with(".enc") {
                let Some(ref key) = enc_key else {
                    return Err(format!("文件 {rel_from_ws} 已加密，请输入正确的加密口令"));
                };
                let manifest_aad = manifest_opt
                    .as_ref()
                    .and_then(|m| m.files.get(&local_rel))
                    .and_then(|e| e.crypto_aad_rel.as_deref());
                match decrypt_cloud_enc_bytes(key, &local_rel, &rel_from_ws, manifest_aad, &raw_bytes)
                {
                    Ok(pt) => pt,
                    Err(reason) => {
                        append_sync_log(
                            "cloud_api",
                            "pull",
                            &format!(
                                "解密失败 {local_rel}（请检查加密口令或确认多端均已升级至 v5.6.6+）：{reason}"
                            ),
                        );
                        failed_downloads.push((local_rel, format!("解密失败：{reason}")));
                        continue;
                    }
                }
            } else {
                raw_bytes
            };

            if local_target.exists() {
                if let Ok(existing_bytes) = std::fs::read(&local_target) {
                    if existing_bytes != plain_bytes {
                        let local_sha = sha256_hex(&existing_bytes);
                        let remote_sha = sha256_hex(&plain_bytes);
                        let base_sha = local_base
                            .as_ref()
                            .and_then(|m| m.files.get(&local_rel))
                            .map(|e| e.sha256.as_str());
                        if base_sha == Some(remote_sha.as_str()) {
                            // Remote has not changed since last sync, while local has unsynced edits -> preserve local
                            skipped += 1;
                            continue;
                        }
                        if base_sha != Some(local_sha.as_str()) && !is_sync_tree_meta(&local_target) {
                            let _ = save_local_version_snapshot(
                                workspace,
                                &local_rel,
                                &existing_bytes,
                                "多端冲突备份 (本地未同步修改)",
                                max_versions,
                            );
                            let _ = write_conflict_copy_file(
                                workspace,
                                &local_rel,
                                &existing_bytes,
                                &device_hostname(),
                            );
                            conflicts += 1;
                        } else {
                            let _ = save_local_version_snapshot(
                                workspace,
                                &local_rel,
                                &existing_bytes,
                                "从百度网盘拉取覆盖前自动备份",
                                max_versions,
                            );
                        }
                    } else {
                        downloaded_or_matched.insert(local_rel.clone());
                        skipped += 1;
                        continue;
                    }
                }
            }

            let write_bytes = if let Some(ref fm) = manifest_opt {
                resolve_pull_tree_order_bytes(workspace, &local_rel, &local_target, plain_bytes.clone(), fm)
            } else {
                plain_bytes.clone()
            };
            let expected_sha = expected_sha.as_deref();
            if !verify_and_write_pulled_file(
                &local_rel,
                &local_target,
                &plain_bytes,
                &write_bytes,
                expected_sha,
                "cloud_api",
            )? {
                failed_downloads.push((local_rel.clone(), "远端文件校验不匹配（可能未上传完整）".into()));
                continue;
            }
            downloaded_or_matched.insert(local_rel.clone());
            downloaded += 1;
            emit_sync_progress(
                "cloud_api",
                "pull",
                downloaded + skipped + locally_reused,
                total_est,
                format!("已下载还原: {local_rel}"),
            );
        }
    }

    let mut removed_stale = 0usize;
    let mut created_dirs = 0usize;
    let mut removed_dirs = 0usize;
    if let Some(ref m) = manifest_opt {
        let (rem_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
            workspace,
            m,
            local_base.as_ref(),
            max_versions,
            "cloud_api",
        );
        removed_stale = rem_stale;
        conflicts += rename_conflicts;
        let (c_dirs, r_dirs) = sync_local_dirs_from_manifest(
            workspace,
            m,
            local_base.as_ref(),
            "cloud_api",
        );
        created_dirs = c_dirs;
        removed_dirs = r_dirs;
        write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_baidu"), m, local_base.as_ref(), &downloaded_or_matched);
    }

    append_sync_log(
        "cloud_api",
        "pull",
        &format!(
            "[4/4] 比对与下载完成：更新 {downloaded} 个，跳过 {skipped} 个，清理已移除 {removed_stale} 个，目录新建 {created_dirs}/清理 {removed_dirs} 个，冲突 {conflicts} 个（比对+下载耗时 {}ms，总耗时 {}ms）",
            t_compare.elapsed().as_millis(),
            pull_started.elapsed().as_millis()
        ),
    );

    let removed_note = if removed_stale > 0 {
        format!("，清理远程已移走/删除旧文件 {removed_stale} 个")
    } else {
        String::new()
    };
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本与历史快照")
    } else {
        String::new()
    };
    let failed_note = if failed_downloads.is_empty() {
        String::new()
    } else {
        format!(
            "，{} 个文件下载失败（详见同步日志）",
            failed_downloads.len()
        )
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从百度网盘专用目录 ({ws_remote_root}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个文件{removed_note}{conflict_note}{failed_note}）"
        ),
        remote_updates_available: 0,
    })
}

/// #757 (v5.5) — Fetch & merge OneDrive `.solomd-sync/manifest.json` + all `manifest_<id>.json`
/// shards and opportunistically delete stale shards (>5 total & >30 days old).
async fn onedrive_fetch_merged_manifest(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
    own_client_id: &str,
) -> Option<SyncFolderManifest> {
    let meta_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), SYNC_META_DIR);
    let list_url = format!(
        "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/children?$select=name",
        encode_rel_segments(&meta_rel)
    );
    let mut names: Vec<String> = Vec::new();
    if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| c.get(&list_url).bearer_auth(token)).await {
        if r.status().is_success() {
            if let Ok(json) = r.json::<serde_json::Value>().await {
                if let Some(arr) = json.get("value").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(n) = item.get("name").and_then(|v| v.as_str()) {
                            if n == "manifest.json" || is_shard_manifest_name(n) {
                                names.push(n.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    if names.is_empty() {
        names.push("manifest.json".to_string());
    }
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    for fname in &names {
        let rel = format!("{meta_rel}/{fname}");
        let url = format!(
            "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/content",
            encode_rel_segments(&rel)
        );
        if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| c.get(&url).bearer_auth(token)).await {
            if r.status().is_success() {
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&r.bytes().await.unwrap_or_default()) {
                    if is_shard_manifest_name(fname) {
                        shard_ages.push((fname.clone(), m.updated_at));
                    }
                    loaded.push(m);
                }
            }
        }
    }
    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        for fname in select_stale_shard_manifests(&shard_ages, &own_shard, now_unix_secs(), SHARD_MANIFEST_MAX_KEEP, SHARD_MANIFEST_STALE_SECS) {
            let del_rel = format!("{meta_rel}/{fname}");
            let del_url = format!(
                "https://graph.microsoft.com/v1.0/me/drive/root:/{}",
                encode_rel_segments(&del_rel)
            );
            let _ = client.delete(&del_url).bearer_auth(token).send().await;
        }
    }
    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        Some(merge_sharded_manifests_detailed(&loaded).manifest)
    }
}

async fn onedrive_push_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("onedrive", remote_dir, workspace, auto_workspace_subdir);
    let manifest_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), SYNC_MANIFEST_REL);
    let manifest_url = format!(
        "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/content",
        encode_rel_segments(&manifest_rel)
    );
    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_onedrive");
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let merged_remote = onedrive_fetch_merged_manifest(client, token, &ws_remote_root, &this_client_id).await;
    let remote_had_manifest = merged_remote.is_some();
    let mut manifest: SyncFolderManifest = merged_remote.unwrap_or_else(|| SyncFolderManifest {
        version: 2,
        workspace_name: workspace_folder_name(workspace),
        updated_at: now_unix_secs(),
        encrypted,
        vault_crypto: None,
        files: BTreeMap::new(),
        dirs: Vec::new(),
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    });

    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            let (vc, k) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(k)
        }
    } else {
        None
    };

    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(Some(&manifest), local_base.as_ref(), &this_client_id);
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("cloud_api", "push", 100, 100, &err);
            return Err(err);
        }
    }
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let total_files = local_files.len();
    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();

    for (idx, (rel, full_path)) in local_files.into_iter().enumerate() {
        let plain_bytes = std::fs::read(&full_path).map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted { format!("{cat_rel}.enc") } else { cat_rel };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = if repair_missing {
            let full_remote = format!("{}/{}", ws_remote_root.trim_start_matches('/'), remote_rel);
            let check_url = format!(
                "https://graph.microsoft.com/v1.0/me/drive/root:/{}:?$select=id",
                encode_rel_segments(&full_remote)
            );
            match client.get(&check_url).bearer_auth(token).send().await {
                Ok(r) => !r.status().is_success(),
                Err(_) => false,
            }
        } else {
            false
        };

        let mut stale_remote_rel: Option<String> = None;
        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log("cloud_api", "push", &format!("🔧 修复性上传：检测到 OneDrive 缺失文件，正在补齐: {rel}"));
        } else if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            if prev.remote_rel != remote_rel {
                stale_remote_rel = Some(prev.remote_rel.clone());
            }
            let _ = save_local_version_snapshot(workspace, &rel, &plain_bytes, "OneDrive 同步快照", max_versions);
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log("cloud_api", "push", &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"));
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {}
            }
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let full_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), remote_rel);
        let put_url = format!(
            "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/content",
            encode_rel_segments(&full_rel)
        );
        let resp = client
            .put(&put_url)
            .bearer_auth(token)
            .header("Content-Type", "application/octet-stream")
            .body(upload_bytes)
            .send()
            .await
            .map_err(|e| format!("OneDrive 上传 {remote_rel} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("OneDrive 上传 {remote_rel} 返回 HTTP {}", resp.status()));
        }
        if let Some(old_rel) = stale_remote_rel {
            let old_full_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), old_rel);
            let del_url = format!(
                "https://graph.microsoft.com/v1.0/me/drive/root:/{}",
                encode_rel_segments(&old_full_rel)
            );
            let _ = client.delete(&del_url).bearer_auth(token).send().await;
        }
        let (next_rev, prev_sha256) = next_entry_revision(
            manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "cloud_api",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "cloud_api",
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    record_safe_delete_tombstones(&manifest.files, &new_files_map, &mut manifest.tombstones, &this_client_id);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &manifest.dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &BTreeMap::new(),
    );
    let next_renames = record_push_renames(local_base.as_ref(), &new_files_map, &manifest.renames);
    manifest.version = 2;
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    manifest.writer_client_id = Some(this_client_id.clone());
    if let Ok(m_bytes) = serde_json::to_vec_pretty(&manifest) {
        let shard_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), shard_manifest_rel(&this_client_id));
        let shard_url = format!(
            "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/content",
            encode_rel_segments(&shard_rel)
        );
        let _ = client
            .put(&shard_url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(m_bytes.clone())
            .send()
            .await;
        let _ = client
            .put(&manifest_url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(m_bytes)
            .send()
            .await;
    }
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_onedrive"), &manifest, local_base.as_ref(), &uploaded_rels);

    if !conflict_blocked.is_empty() {
        let err_msg = format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_missing {
        format!("OneDrive 修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个，跳过 {skipped} 个 ({ws_remote_root})")
    } else {
        format!("OneDrive 分类目录同步完成：上传 {uploaded} 个文件，跳过 {skipped} 个未改动文件 ({ws_remote_root})")
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

async fn onedrive_pull_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    _categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("onedrive", remote_dir, workspace, auto_workspace_subdir);
    let this_client_id = get_or_create_workspace_client_id(workspace);
    let manifest = onedrive_fetch_merged_manifest(client, token, &ws_remote_root, &this_client_id)
        .await
        .ok_or_else(|| format!("OneDrive 目录 ({ws_remote_root}) 下未找到同步清单 manifest.json"))?;

    let dec_key: Option<[u8; 32]> = if manifest.encrypted || encrypted {
        let vc = manifest
            .vault_crypto
            .as_ref()
            .ok_or("云端文件已开启加密，但清单缺少加密元数据")?;
        Some(unlock_vault_manifest(vc, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_onedrive");
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;

    for (local_rel, entry) in &manifest.files {
        let target_local = workspace.join(local_rel);
        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(local_rel))
            .map(|e| e.sha256.as_str());
        if should_skip_pull_for_local_delete(
            workspace,
            &target_local,
            local_rel,
            Some(entry.sha256.as_str()),
            local_base.as_ref(),
        ) {
            skipped += 1;
            continue;
        }

        if target_local.is_file() {
            if let Ok(existing) = std::fs::read(&target_local) {
                let local_sha = sha256_hex(&existing);
                if local_sha == entry.sha256 {
                    downloaded_or_matched.insert(local_rel.clone());
                    skipped += 1;
                    continue;
                }
                if base_sha == Some(entry.sha256.as_str()) {
                    skipped += 1;
                    continue;
                }
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing,
                    "OneDrive 拉取前本地快照",
                    max_versions,
                );
                let is_conflict = match base_sha {
                    Some(b_sha) => local_sha != b_sha && entry.sha256 != b_sha,
                    None => true,
                };
                if is_conflict
                    && !is_sync_tree_meta(Path::new(local_rel))
                    && write_conflict_copy_file(workspace, local_rel, &existing, "本地修改").is_some()
                {
                    conflicts += 1;
                }
            }
        }

        let full_rel = format!("{}/{}", ws_remote_root.trim_start_matches('/'), entry.remote_rel);
        let dl_url = format!(
            "https://graph.microsoft.com/v1.0/me/drive/root:/{}:/content",
            encode_rel_segments(&full_rel)
        );
        let dl_resp = client
            .get(&dl_url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| format!("OneDrive 下载 {} 失败: {e}", entry.remote_rel))?;
        if !dl_resp.status().is_success() {
            continue;
        }
        let raw_bytes = dl_resp.bytes().await.unwrap_or_default().to_vec();
        let plain_bytes = if entry.encrypted {
            let key = dec_key.as_ref().ok_or("需要加密口令以解密 OneDrive 文件")?;
            super::crypto::decrypt_bytes(key, local_rel, &raw_bytes)?
        } else {
            raw_bytes
        };
        let write_bytes = resolve_pull_tree_order_bytes(
            workspace,
            local_rel,
            &target_local,
            plain_bytes.clone(),
            &manifest,
        );
        if !verify_and_write_pulled_file(
            local_rel,
            &target_local,
            &plain_bytes,
            &write_bytes,
            Some(entry.sha256.as_str()),
            "cloud_api",
        )? {
            skipped += 1;
            continue;
        }
        let plain_bytes = write_bytes;
        let _ = save_local_version_snapshot(
            workspace,
            local_rel,
            &plain_bytes,
            "从 OneDrive 同步版本",
            max_versions,
        );
        downloaded_or_matched.insert(local_rel.clone());
        downloaded += 1;
        emit_sync_progress(
            "cloud_api",
            "pull",
            downloaded + skipped,
            manifest.files.len().max(1),
            format!("已下载还原: {local_rel}"),
        );
    }

    let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
        workspace,
        &manifest,
        local_base.as_ref(),
        max_versions,
        "cloud_api",
    );
    conflicts += rename_conflicts;
    let _ = sync_local_dirs_from_manifest(workspace, &manifest, local_base.as_ref(), "cloud_api");
    write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_onedrive"), &manifest, local_base.as_ref(), &downloaded_or_matched);
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本")
    } else {
        String::new()
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从 OneDrive 专用目录 ({ws_remote_root}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）"
        ),
        remote_updates_available: 0,
    })
}

/// #757 (v5.5) — Fetch & merge Dropbox `.solomd-sync/manifest.json` + all `manifest_<id>.json`
/// shards and opportunistically delete stale shards (>5 total & >30 days old).
async fn dropbox_fetch_merged_manifest(
    client: &reqwest::Client,
    token: &str,
    ws_remote_root: &str,
    own_client_id: &str,
) -> Option<SyncFolderManifest> {
    let meta_dir = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let mut names: Vec<String> = Vec::new();
    if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| {
        c.post("https://api.dropboxapi.com/2/files/list_folder")
            .bearer_auth(token)
            .json(&serde_json::json!({ "path": meta_dir, "recursive": false }))
    }).await {
        if r.status().is_success() {
            if let Ok(json) = r.json::<serde_json::Value>().await {
                if let Some(entries) = json.get("entries").and_then(|v| v.as_array()) {
                    for e in entries {
                        if let Some(n) = e.get("name").and_then(|v| v.as_str()) {
                            if n == "manifest.json" || is_shard_manifest_name(n) {
                                names.push(n.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    if names.is_empty() {
        names.push("manifest.json".to_string());
    }
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    for fname in &names {
        let arg = serde_json::json!({ "path": format!("{meta_dir}/{fname}") }).to_string();
        if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| {
            c.post("https://content.dropboxapi.com/2/files/download")
                .bearer_auth(token)
                .header("Dropbox-API-Arg", arg.clone())
        })
        .await
        {
            if r.status().is_success() {
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&r.bytes().await.unwrap_or_default()) {
                    if is_shard_manifest_name(fname) {
                        shard_ages.push((fname.clone(), m.updated_at));
                    }
                    loaded.push(m);
                }
            }
        }
    }
    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        for fname in select_stale_shard_manifests(&shard_ages, &own_shard, now_unix_secs(), SHARD_MANIFEST_MAX_KEEP, SHARD_MANIFEST_STALE_SECS) {
            let _ = client
                .post("https://api.dropboxapi.com/2/files/delete_v2")
                .bearer_auth(token)
                .json(&serde_json::json!({ "path": format!("{meta_dir}/{fname}") }))
                .send()
                .await;
        }
    }
    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        Some(merge_sharded_manifests_detailed(&loaded).manifest)
    }
}

async fn dropbox_push_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("dropbox", remote_dir, workspace, auto_workspace_subdir);
    let manifest_path = format!("{ws_remote_root}/{SYNC_MANIFEST_REL}");
    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_dropbox");
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let merged_remote = dropbox_fetch_merged_manifest(client, token, &ws_remote_root, &this_client_id).await;
    let remote_had_manifest = merged_remote.is_some();
    let mut manifest: SyncFolderManifest = merged_remote.unwrap_or_else(|| SyncFolderManifest {
        version: 2,
        workspace_name: workspace_folder_name(workspace),
        updated_at: now_unix_secs(),
        encrypted,
        vault_crypto: None,
        files: BTreeMap::new(),
        dirs: Vec::new(),
        renames: BTreeMap::new(),
        tombstones: BTreeMap::new(),
        dir_tombstones: BTreeMap::new(),
        writer_client_id: None,
    });

    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            let (vc, k) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(k)
        }
    } else {
        None
    };

    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(Some(&manifest), local_base.as_ref(), &this_client_id);
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("cloud_api", "push", 100, 100, &err);
            return Err(err);
        }
    }
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let total_files = local_files.len();
    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();

    for (idx, (rel, full_path)) in local_files.into_iter().enumerate() {
        let plain_bytes = std::fs::read(&full_path).map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted { format!("{cat_rel}.enc") } else { cat_rel };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = if repair_missing {
            let full_path_dbx = format!("{ws_remote_root}/{remote_rel}");
            match client
                .post("https://api.dropboxapi.com/2/files/get_metadata")
                .bearer_auth(token)
                .json(&serde_json::json!({ "path": full_path_dbx }))
                .send()
                .await
            {
                Ok(r) => !r.status().is_success(),
                Err(_) => false,
            }
        } else {
            false
        };

        let mut stale_remote_rel: Option<String> = None;
        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log("cloud_api", "push", &format!("🔧 修复性上传：检测到 Dropbox 缺失文件，正在补齐: {rel}"));
        } else if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            if prev.remote_rel != remote_rel {
                stale_remote_rel = Some(prev.remote_rel.clone());
            }
            let _ = save_local_version_snapshot(workspace, &rel, &plain_bytes, "Dropbox 同步快照", max_versions);
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log("cloud_api", "push", &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"));
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {}
            }
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let target_path = format!("{ws_remote_root}/{remote_rel}");
        let arg = serde_json::json!({
            "path": target_path,
            "mode": "overwrite",
            "mute": true
        })
        .to_string();
        let resp = client
            .post("https://content.dropboxapi.com/2/files/upload")
            .bearer_auth(token)
            .header("Dropbox-API-Arg", arg)
            .header("Content-Type", "application/octet-stream")
            .body(upload_bytes)
            .send()
            .await
            .map_err(|e| format!("Dropbox 上传 {remote_rel} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Dropbox 上传 {remote_rel} 返回 HTTP {}", resp.status()));
        }
        if let Some(old_rel) = stale_remote_rel {
            let old_path = format!("{ws_remote_root}/{old_rel}");
            let _ = client
                .post("https://api.dropboxapi.com/2/files/delete_v2")
                .bearer_auth(token)
                .json(&serde_json::json!({ "path": old_path }))
                .send()
                .await;
        }
        let (next_rev, prev_sha256) = next_entry_revision(
            manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "cloud_api",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "cloud_api",
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    record_safe_delete_tombstones(&manifest.files, &new_files_map, &mut manifest.tombstones, &this_client_id);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &manifest.dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &BTreeMap::new(),
    );
    let next_renames = record_push_renames(local_base.as_ref(), &new_files_map, &manifest.renames);
    manifest.version = 2;
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    manifest.writer_client_id = Some(this_client_id.clone());
    if let Ok(m_bytes) = serde_json::to_vec_pretty(&manifest) {
        let shard_arg = serde_json::json!({
            "path": format!("{ws_remote_root}/{}", shard_manifest_rel(&this_client_id)),
            "mode": "overwrite",
            "mute": true
        })
        .to_string();
        let _ = client
            .post("https://content.dropboxapi.com/2/files/upload")
            .bearer_auth(token)
            .header("Dropbox-API-Arg", shard_arg)
            .header("Content-Type", "application/octet-stream")
            .body(m_bytes.clone())
            .send()
            .await;
        let arg = serde_json::json!({
            "path": manifest_path,
            "mode": "overwrite",
            "mute": true
        })
        .to_string();
        let _ = client
            .post("https://content.dropboxapi.com/2/files/upload")
            .bearer_auth(token)
            .header("Dropbox-API-Arg", arg)
            .header("Content-Type", "application/octet-stream")
            .body(m_bytes)
            .send()
            .await;
    }
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_dropbox"), &manifest, local_base.as_ref(), &uploaded_rels);

    if !conflict_blocked.is_empty() {
        let err_msg = format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_missing {
        format!("Dropbox 修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个，跳过 {skipped} 个 ({ws_remote_root})")
    } else {
        format!("Dropbox 分类目录同步完成：上传 {uploaded} 个文件，跳过 {skipped} 个未改动文件 ({ws_remote_root})")
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

async fn dropbox_pull_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    _categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("dropbox", remote_dir, workspace, auto_workspace_subdir);
    let this_client_id = get_or_create_workspace_client_id(workspace);
    let manifest = dropbox_fetch_merged_manifest(client, token, &ws_remote_root, &this_client_id)
        .await
        .ok_or_else(|| format!("Dropbox 目录 ({ws_remote_root}) 下未找到同步清单 manifest.json"))?;

    let dec_key: Option<[u8; 32]> = if manifest.encrypted || encrypted {
        let vc = manifest
            .vault_crypto
            .as_ref()
            .ok_or("云端文件已开启加密，但清单缺少加密元数据")?;
        Some(unlock_vault_manifest(vc, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_dropbox");
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;

    for (local_rel, entry) in &manifest.files {
        let target_local = workspace.join(local_rel);
        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(local_rel))
            .map(|e| e.sha256.as_str());
        if should_skip_pull_for_local_delete(
            workspace,
            &target_local,
            local_rel,
            Some(entry.sha256.as_str()),
            local_base.as_ref(),
        ) {
            skipped += 1;
            continue;
        }

        if target_local.is_file() {
            if let Ok(existing) = std::fs::read(&target_local) {
                let local_sha = sha256_hex(&existing);
                if local_sha == entry.sha256 {
                    downloaded_or_matched.insert(local_rel.clone());
                    skipped += 1;
                    continue;
                }
                if base_sha == Some(entry.sha256.as_str()) {
                    skipped += 1;
                    continue;
                }
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing,
                    "Dropbox 拉取前本地快照",
                    max_versions,
                );
                let is_conflict = match base_sha {
                    Some(b_sha) => local_sha != b_sha && entry.sha256 != b_sha,
                    None => true,
                };
                if is_conflict
                    && !is_sync_tree_meta(Path::new(local_rel))
                    && write_conflict_copy_file(workspace, local_rel, &existing, "本地修改").is_some()
                {
                    conflicts += 1;
                }
            }
        }

        let target_path = format!("{ws_remote_root}/{}", entry.remote_rel);
        let dl_arg = serde_json::json!({ "path": target_path }).to_string();
        let dl_resp = client
            .post("https://content.dropboxapi.com/2/files/download")
            .bearer_auth(token)
            .header("Dropbox-API-Arg", dl_arg)
            .send()
            .await
            .map_err(|e| format!("Dropbox 下载 {} 失败: {e}", entry.remote_rel))?;
        if !dl_resp.status().is_success() {
            continue;
        }
        let raw_bytes = dl_resp.bytes().await.unwrap_or_default().to_vec();
        let plain_bytes = if entry.encrypted {
            let key = dec_key.as_ref().ok_or("需要加密口令以解密 Dropbox 文件")?;
            super::crypto::decrypt_bytes(key, local_rel, &raw_bytes)?
        } else {
            raw_bytes
        };
        let write_bytes = resolve_pull_tree_order_bytes(
            workspace,
            local_rel,
            &target_local,
            plain_bytes.clone(),
            &manifest,
        );
        if !verify_and_write_pulled_file(
            local_rel,
            &target_local,
            &plain_bytes,
            &write_bytes,
            Some(entry.sha256.as_str()),
            "cloud_api",
        )? {
            skipped += 1;
            continue;
        }
        let plain_bytes = write_bytes;
        let _ = save_local_version_snapshot(
            workspace,
            local_rel,
            &plain_bytes,
            "从 Dropbox 同步版本",
            max_versions,
        );
        downloaded_or_matched.insert(local_rel.clone());
        downloaded += 1;
        emit_sync_progress(
            "cloud_api",
            "pull",
            downloaded + skipped,
            manifest.files.len().max(1),
            format!("已下载还原: {local_rel}"),
        );
    }

    let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
        workspace,
        &manifest,
        local_base.as_ref(),
        max_versions,
        "cloud_api",
    );
    conflicts += rename_conflicts;
    let _ = sync_local_dirs_from_manifest(workspace, &manifest, local_base.as_ref(), "cloud_api");
    write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_dropbox"), &manifest, local_base.as_ref(), &downloaded_or_matched);
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本")
    } else {
        String::new()
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从 Dropbox 专用目录 ({ws_remote_root}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）"
        ),
        remote_updates_available: 0,
    })
}

async fn alipan_upload_bytes_to_folder(
    client: &reqwest::Client,
    token: &str,
    drive_id: &str,
    folder_id: &str,
    file_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    if let Some(old_id) = alipan_find_file_id(client, token, drive_id, folder_id, file_name).await? {
        let _ = client
            .post("https://openapi.alipan.com/adrive/v1.0/openFile/delete")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "drive_id": drive_id,
                "file_id": old_id
            }))
            .send()
            .await;
    }

    let create_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/create")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "parent_file_id": folder_id,
            "name": file_name,
            "type": "file",
            "check_name_mode": "overwrite",
            "size": bytes.len(),
            "part_info_list": [{ "part_number": 1 }]
        }))
        .send()
        .await
        .map_err(|e| format!("阿里云盘创建上传任务 {file_name} 失败: {e}"))?;
    let create_json: serde_json::Value = create_resp
        .json()
        .await
        .map_err(|e| format!("解析阿里云盘上传任务失败: {e}"))?;
    let file_id = create_json
        .get("file_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 file_id: {create_json}"))?;
    let upload_id = create_json
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 upload_id: {create_json}"))?;
    let upload_url = create_json
        .get("part_info_list")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|p| p.get("upload_url"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("阿里云盘未返回 upload_url: {create_json}"))?;

    let put_resp = client
        .put(upload_url)
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("上传数据到阿里云盘失败: {e}"))?;
    if !put_resp.status().is_success() {
        return Err(format!("阿里云盘分片上传返回 HTTP {}", put_resp.status()));
    }

    let complete_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/complete")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "file_id": file_id,
            "upload_id": upload_id
        }))
        .send()
        .await
        .map_err(|e| format!("完成阿里云盘上传请求失败: {e}"))?;
    if !complete_resp.status().is_success() {
        let t = complete_resp.text().await.unwrap_or_default();
        return Err(format!("阿里云盘确认上传失败: {t}"));
    }
    Ok(())
}

async fn alipan_download_bytes_from_folder(
    client: &reqwest::Client,
    token: &str,
    drive_id: &str,
    folder_id: &str,
    file_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(file_id) = alipan_find_file_id(client, token, drive_id, folder_id, file_name).await? else {
        return Ok(None);
    };
    let dl_meta_resp = client
        .post("https://openapi.alipan.com/adrive/v1.0/openFile/getDownloadUrl")
        .bearer_auth(token)
        .json(&serde_json::json!({
            "drive_id": drive_id,
            "file_id": file_id,
            "expire_sec": 900
        }))
        .send()
        .await
        .map_err(|e| format!("获取阿里云盘下载链接失败: {e}"))?;
    let dl_meta: serde_json::Value = dl_meta_resp
        .json()
        .await
        .map_err(|e| format!("解析阿里云盘下载链接失败: {e}"))?;
    let Some(url) = dl_meta.get("url").and_then(|v| v.as_str()) else {
        return Ok(None);
    };
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载阿里云盘文件失败: {e}"))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let b = resp
        .bytes()
        .await
        .map_err(|e| format!("读取阿里云盘文件字节失败: {e}"))?;
    Ok(Some(b.to_vec()))
}

/// #757 (v5.5) — Fetch & merge Aliyun Drive `.solomd-sync/manifest.json` + all `manifest_<id>.json`
/// shards and opportunistically delete stale shards (>5 total & >30 days old).
async fn alipan_fetch_merged_manifest(
    client: &reqwest::Client,
    token: &str,
    drive_id: &str,
    meta_folder_id: &str,
    own_client_id: &str,
) -> Option<SyncFolderManifest> {
    let mut entries: Vec<(String, String)> = Vec::new();
    if let Ok(resp) = send_idempotent_with_retry(client, 3, 400, |c| {
        c.post("https://openapi.alipan.com/adrive/v1.0/openFile/list")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "drive_id": drive_id,
                "parent_file_id": meta_folder_id,
                "limit": 100
            }))
    }).await {
        if resp.status().is_success() {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                if let Some(arr) = json.get("items").and_then(|v| v.as_array()) {
                    for item in arr {
                        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        let fid = item.get("file_id").and_then(|v| v.as_str()).unwrap_or("");
                        if !fid.is_empty() && (name == "manifest.json" || is_shard_manifest_name(name)) {
                            entries.push((name.to_string(), fid.to_string()));
                        }
                    }
                }
            }
        }
    }
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    let mut name_to_id: BTreeMap<String, String> = BTreeMap::new();
    for (fname, fid) in entries {
        name_to_id.insert(fname.clone(), fid.clone());
        let dl_meta = match send_json_with_retry(client, 3, 400, |c| {
            c.post("https://openapi.alipan.com/adrive/v1.0/openFile/getDownloadUrl")
                .bearer_auth(token)
                .json(&serde_json::json!({
                    "drive_id": drive_id,
                    "file_id": fid,
                    "expire_sec": 300
                }))
        })
        .await
        {
            Ok((st, j)) if st.is_success() => Some(j),
            _ => None,
        };
        let Some(url) = dl_meta.as_ref().and_then(|j| j.get("url")).and_then(|v| v.as_str()) else {
            continue;
        };
        if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| c.get(url)).await {
            if r.status().is_success() {
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&r.bytes().await.unwrap_or_default()) {
                    if is_shard_manifest_name(&fname) {
                        shard_ages.push((fname, m.updated_at));
                    }
                    loaded.push(m);
                }
            }
        }
    }
    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        for fname in select_stale_shard_manifests(
            &shard_ages,
            &own_shard,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        ) {
            if let Some(fid) = name_to_id.get(&fname) {
                let _ = client
                    .post("https://openapi.alipan.com/adrive/v1.0/openFile/delete")
                    .bearer_auth(token)
                    .json(&serde_json::json!({
                        "drive_id": drive_id,
                        "file_id": fid
                    }))
                    .send()
                    .await;
            }
        }
    }
    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        let report = merge_sharded_manifests_detailed(&loaded);
        if !report.concurrent_forks.is_empty() {
            append_sync_log(
                "cloud_api",
                "pull",
                &format!(
                    "⚡ 阿里云盘分片合并检测到 {} 处同文件并发分叉: {}",
                    report.concurrent_forks.len(),
                    report.concurrent_forks.keys().cloned().collect::<Vec<_>>().join(", ")
                ),
            );
        }
        Some(report.manifest)
    }
}

async fn alipan_push_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("alipan", remote_dir, workspace, auto_workspace_subdir);
    let drive_id = alipan_get_drive_id(client, token).await?;
    let meta_folder_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let meta_folder_id = alipan_ensure_folder(client, token, &drive_id, &meta_folder_path).await?;
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let mut manifest: SyncFolderManifest = match alipan_fetch_merged_manifest(
        client,
        token,
        &drive_id,
        &meta_folder_id,
        &this_client_id,
    )
    .await
    {
        Some(m) => m,
        None => SyncFolderManifest {
            version: 2,
            workspace_name: workspace_folder_name(workspace),
            updated_at: now_unix_secs(),
            encrypted,
            vault_crypto: None,
            files: BTreeMap::new(),
            dirs: Vec::new(),
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: Some(this_client_id.clone()),
        },
    };

    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            let (vc, k) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(k)
        }
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_alipan");
    let remote_had_manifest = !manifest.files.is_empty()
        || !manifest.dirs.is_empty()
        || !manifest.tombstones.is_empty()
        || !manifest.dir_tombstones.is_empty();
    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(Some(&manifest), local_base.as_ref(), &this_client_id);
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("cloud_api", "push", 100, 100, &err);
            return Err(err);
        }
    }
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let total_files = local_files.len();
    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();
    let mut folder_cache: BTreeMap<String, String> = BTreeMap::new();

    for (idx, (rel, full_path)) in local_files.into_iter().enumerate() {
        let plain_bytes = std::fs::read(&full_path).map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted { format!("{cat_rel}.enc") } else { cat_rel };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = if repair_missing {
            let (parent_sub, leaf) = match remote_rel.rsplit_once('/') {
                Some((p, n)) => (format!("{ws_remote_root}/{p}"), n),
                None => (ws_remote_root.clone(), remote_rel.as_str()),
            };
            let parent_id = if let Some(cached) = folder_cache.get(&parent_sub) {
                Some(cached.clone())
            } else {
                match alipan_ensure_folder(client, token, &drive_id, &parent_sub).await {
                    Ok(fid) => {
                        folder_cache.insert(parent_sub.clone(), fid.clone());
                        Some(fid)
                    }
                    Err(_) => None,
                }
            };
            match parent_id {
                Some(pid) => alipan_find_file_id(client, token, &drive_id, &pid, leaf)
                    .await
                    .ok()
                    .flatten()
                    .is_none(),
                None => true,
            }
        } else {
            false
        };

        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log("cloud_api", "push", &format!("🔧 修复性上传：检测到阿里云盘缺失文件，正在补齐: {rel}"));
        } else if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            let _ = save_local_version_snapshot(workspace, &rel, &plain_bytes, "阿里云盘同步快照", max_versions);
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log("cloud_api", "push", &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"));
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {}
            }
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let full_remote = format!("{ws_remote_root}/{remote_rel}");
        let (parent_dir, fname) = match full_remote.rfind('/') {
            Some(slash_pos) => (&full_remote[..slash_pos], &full_remote[slash_pos + 1..]),
            None => (ws_remote_root.as_str(), full_remote.as_str()),
        };
        let parent_id = if let Some(cached) = folder_cache.get(parent_dir) {
            cached.clone()
        } else {
            let pid = alipan_ensure_folder(client, token, &drive_id, parent_dir).await?;
            folder_cache.insert(parent_dir.to_string(), pid.clone());
            pid
        };

        alipan_upload_bytes_to_folder(client, token, &drive_id, &parent_id, fname, upload_bytes).await?;
        let (next_rev, prev_sha256) = next_entry_revision(
            manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "cloud_api",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "cloud_api",
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    record_safe_delete_tombstones(&manifest.files, &new_files_map, &mut manifest.tombstones, &this_client_id);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &manifest.dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &BTreeMap::new(),
    );
    let next_renames = record_push_renames(local_base.as_ref(), &new_files_map, &manifest.renames);
    manifest.version = 2;
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    manifest.writer_client_id = Some(this_client_id.clone());
    if let Ok(m_bytes) = serde_json::to_vec_pretty(&manifest) {
        let shard_fname = shard_manifest_filename(&this_client_id);
        let _ = alipan_upload_bytes_to_folder(
            client,
            token,
            &drive_id,
            &meta_folder_id,
            &shard_fname,
            m_bytes.clone(),
        )
        .await;
        let _ = alipan_upload_bytes_to_folder(
            client,
            token,
            &drive_id,
            &meta_folder_id,
            "manifest.json",
            m_bytes,
        )
        .await;
    }
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_alipan"), &manifest, local_base.as_ref(), &uploaded_rels);

    if !conflict_blocked.is_empty() {
        let err_msg = format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_missing {
        format!("阿里云盘修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个，跳过 {skipped} 个 ({ws_remote_root})")
    } else {
        format!("阿里云盘分类目录同步完成：上传 {uploaded} 个文件，跳过 {skipped} 个未改动文件 ({ws_remote_root})")
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

async fn alipan_pull_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    _categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("alipan", remote_dir, workspace, auto_workspace_subdir);
    let drive_id = alipan_get_drive_id(client, token).await?;
    let meta_folder_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let meta_folder_id = alipan_ensure_folder(client, token, &drive_id, &meta_folder_path).await?;
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let manifest: SyncFolderManifest = alipan_fetch_merged_manifest(
        client,
        token,
        &drive_id,
        &meta_folder_id,
        &this_client_id,
    )
    .await
    .ok_or_else(|| format!("阿里云盘专用目录 ({ws_remote_root}) 下未找到同步清单 manifest.json"))?;

    let dec_key: Option<[u8; 32]> = if manifest.encrypted || encrypted {
        let vc = manifest
            .vault_crypto
            .as_ref()
            .ok_or("云端文件已开启加密，但清单缺少加密元数据")?;
        Some(unlock_vault_manifest(vc, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_alipan");
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;
    let mut folder_cache: BTreeMap<String, String> = BTreeMap::new();

    for (local_rel, entry) in &manifest.files {
        let target_local = workspace.join(local_rel);
        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(local_rel))
            .map(|e| e.sha256.as_str());

        if should_skip_pull_for_local_delete(
            workspace,
            &target_local,
            local_rel,
            Some(entry.sha256.as_str()),
            local_base.as_ref(),
        ) {
            skipped += 1;
            continue;
        }
        if target_local.is_file() {
            if let Ok(existing) = std::fs::read(&target_local) {
                let local_sha = sha256_hex(&existing);
                if local_sha == entry.sha256 {
                    downloaded_or_matched.insert(local_rel.clone());
                    skipped += 1;
                    continue;
                }
                if base_sha == Some(entry.sha256.as_str()) {
                    skipped += 1;
                    continue;
                }
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing,
                    "阿里云盘拉取前本地快照",
                    max_versions,
                );
                let is_conflict = match base_sha {
                    Some(b_sha) => local_sha != b_sha && entry.sha256 != b_sha,
                    None => true,
                };
                if is_conflict
                    && !is_sync_tree_meta(Path::new(local_rel))
                    && write_conflict_copy_file(workspace, local_rel, &existing, "本地修改").is_some()
                {
                    conflicts += 1;
                }
            }
        }

        let full_remote = format!("{ws_remote_root}/{}", entry.remote_rel);
        let (parent_dir, fname) = match full_remote.rfind('/') {
            Some(slash_pos) => (&full_remote[..slash_pos], &full_remote[slash_pos + 1..]),
            None => (ws_remote_root.as_str(), full_remote.as_str()),
        };
        let parent_id = if let Some(cached) = folder_cache.get(parent_dir) {
            cached.clone()
        } else {
            let pid = alipan_ensure_folder(client, token, &drive_id, parent_dir).await?;
            folder_cache.insert(parent_dir.to_string(), pid.clone());
            pid
        };

        let Some(raw_bytes) =
            alipan_download_bytes_from_folder(client, token, &drive_id, &parent_id, fname).await?
        else {
            continue;
        };
        let plain_bytes = if entry.encrypted {
            let key = dec_key.as_ref().ok_or("需要加密口令以解密阿里云盘文件")?;
            super::crypto::decrypt_bytes(key, local_rel, &raw_bytes)?
        } else {
            raw_bytes
        };
        let write_bytes = resolve_pull_tree_order_bytes(
            workspace,
            local_rel,
            &target_local,
            plain_bytes.clone(),
            &manifest,
        );
        if !verify_and_write_pulled_file(
            local_rel,
            &target_local,
            &plain_bytes,
            &write_bytes,
            Some(entry.sha256.as_str()),
            "cloud_api",
        )? {
            skipped += 1;
            continue;
        }
        let plain_bytes = write_bytes;
        let _ = save_local_version_snapshot(
            workspace,
            local_rel,
            &plain_bytes,
            "从阿里云盘同步版本",
            max_versions,
        );
        downloaded_or_matched.insert(local_rel.clone());
        downloaded += 1;
        emit_sync_progress(
            "cloud_api",
            "pull",
            downloaded + skipped,
            manifest.files.len().max(1),
            format!("已下载还原: {local_rel}"),
        );
    }

    let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
        workspace,
        &manifest,
        local_base.as_ref(),
        max_versions,
        "cloud_api",
    );
    conflicts += rename_conflicts;
    let _ = sync_local_dirs_from_manifest(workspace, &manifest, local_base.as_ref(), "cloud_api");
    write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_alipan"), &manifest, local_base.as_ref(), &downloaded_or_matched);
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本")
    } else {
        String::new()
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从阿里云盘专用目录 ({ws_remote_root}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）"
        ),
        remote_updates_available: 0,
    })
}

// ============================================================================
// Google Drive REST API v3 Direct Folder & Bundle Sync
// ============================================================================

async fn gdrive_find_child_id(
    client: &reqwest::Client,
    token: &str,
    parent_id: &str,
    name: &str,
    is_folder: bool,
) -> Result<Option<String>, String> {
    let escaped_name = name.replace('\\', "\\\\").replace('\'', "\\'");
    let mime_clause = if is_folder {
        " and mimeType = 'application/vnd.google-apps.folder'"
    } else {
        " and mimeType != 'application/vnd.google-apps.folder'"
    };
    let q = format!(
        "'{parent_id}' in parents and name = '{escaped_name}' and trashed = false{mime_clause}"
    );
    let url = format!(
        "https://www.googleapis.com/drive/v3/files?q={}&fields=files(id,name)&pageSize=5",
        percent_encode_segment(&q)
    );
    let resp = send_idempotent_with_retry(client, 3, 400, |c| c.get(&url).bearer_auth(token))
        .await
        .map_err(|e| format!("查询 Google Drive 目录失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Google Drive 查询返回 HTTP {status}: {text}"));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 Google Drive 响应失败: {e}"))?;
    let id = json
        .get("files")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Ok(id)
}

async fn gdrive_ensure_folder_path(
    client: &reqwest::Client,
    token: &str,
    folder_path: &str,
) -> Result<String, String> {
    let mut parent_id = "root".to_string();
    for seg in folder_path.split('/').filter(|s| !s.is_empty()) {
        if let Some(existing_id) = gdrive_find_child_id(client, token, &parent_id, seg, true).await? {
            parent_id = existing_id;
            continue;
        }
        let resp = client
            .post("https://www.googleapis.com/drive/v3/files?fields=id")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "name": seg,
                "mimeType": "application/vnd.google-apps.folder",
                "parents": [parent_id]
            }))
            .send()
            .await
            .map_err(|e| format!("创建 Google Drive 目录 {seg} 失败: {e}"))?;
        if !resp.status().is_success() {
            let t = resp.text().await.unwrap_or_default();
            return Err(format!("创建 Google Drive 目录 {seg} 失败: {t}"));
        }
        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("解析 Google Drive 目录创建响应失败: {e}"))?;
        parent_id = json
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("Google Drive 未返回目录 id: {json}"))?
            .to_string();
    }
    Ok(parent_id)
}

async fn gdrive_upload_bytes_in_folder(
    client: &reqwest::Client,
    token: &str,
    parent_id: &str,
    file_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let existing_id = gdrive_find_child_id(client, token, parent_id, file_name, false).await?;
    let file_id = if let Some(id) = existing_id {
        id
    } else {
        let create_resp = client
            .post("https://www.googleapis.com/drive/v3/files?fields=id")
            .bearer_auth(token)
            .json(&serde_json::json!({
                "name": file_name,
                "parents": [parent_id]
            }))
            .send()
            .await
            .map_err(|e| format!("Google Drive 创建文件元数据 {file_name} 失败: {e}"))?;
        if !create_resp.status().is_success() {
            let t = create_resp.text().await.unwrap_or_default();
            return Err(format!("Google Drive 创建文件 {file_name} 失败: {t}"));
        }
        let j: serde_json::Value = create_resp
            .json()
            .await
            .map_err(|e| format!("解析 Google Drive 创建文件响应失败: {e}"))?;
        j.get("id")
            .and_then(|v| v.as_str())
            .ok_or("Google Drive 未返回文件 id")?
            .to_string()
    };

    let upload_url = format!(
        "https://www.googleapis.com/upload/drive/v3/files/{}?uploadType=media",
        percent_encode_segment(&file_id)
    );
    let resp = client
        .patch(&upload_url)
        .bearer_auth(token)
        .header("Content-Type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("Google Drive 上传文件内容 {file_name} 失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Google Drive 上传 {file_name} 返回 HTTP {status}: {text}"));
    }
    Ok(())
}

async fn gdrive_download_bytes_in_folder(
    client: &reqwest::Client,
    token: &str,
    parent_id: &str,
    file_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(file_id) = gdrive_find_child_id(client, token, parent_id, file_name, false).await? else {
        return Ok(None);
    };
    let url = format!(
        "https://www.googleapis.com/drive/v3/files/{}?alt=media",
        percent_encode_segment(&file_id)
    );
    let resp = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Google Drive 下载 {file_name} 失败: {e}"))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let b = resp
        .bytes()
        .await
        .map_err(|e| format!("读取 Google Drive 文件字节失败: {e}"))?;
    Ok(Some(b.to_vec()))
}

async fn gdrive_upload_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let folder_id = gdrive_ensure_folder_path(client, token, remote_dir).await?;
    gdrive_upload_bytes_in_folder(client, token, &folder_id, BUNDLE_FILENAME, bundle).await
}

async fn gdrive_download_bundle(
    client: &reqwest::Client,
    token: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let folder_id = gdrive_ensure_folder_path(client, token, remote_dir).await?;
    gdrive_download_bytes_in_folder(client, token, &folder_id, BUNDLE_FILENAME)
        .await?
        .ok_or_else(|| format!("Google Drive 目录 ({remote_dir}) 下未找到加密备份包 {BUNDLE_FILENAME}"))
}

/// #757 (v5.5) — Fetch & merge Google Drive `.solomd-sync/manifest.json` + all `manifest_<id>.json`
/// shards and opportunistically delete stale shards (>5 total & >30 days old).
async fn gdrive_fetch_merged_manifest(
    client: &reqwest::Client,
    token: &str,
    meta_folder_id: &str,
    own_client_id: &str,
) -> Option<SyncFolderManifest> {
    let q = format!(
        "'{meta_folder_id}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'"
    );
    let list_url = format!(
        "https://www.googleapis.com/drive/v3/files?q={}&fields=files(id,name)&pageSize=100",
        percent_encode_segment(&q)
    );
    let mut entries: Vec<(String, String)> = Vec::new();
    if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| c.get(&list_url).bearer_auth(token)).await {
        if r.status().is_success() {
            if let Ok(json) = r.json::<serde_json::Value>().await {
                if let Some(arr) = json.get("files").and_then(|v| v.as_array()) {
                    for item in arr {
                        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        let fid = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if !fid.is_empty() && (name == "manifest.json" || is_shard_manifest_name(name)) {
                            entries.push((name.to_string(), fid.to_string()));
                        }
                    }
                }
            }
        }
    }
    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    let mut name_to_id: BTreeMap<String, String> = BTreeMap::new();
    for (fname, fid) in entries {
        name_to_id.insert(fname.clone(), fid.clone());
        let dl_url = format!(
            "https://www.googleapis.com/drive/v3/files/{}?alt=media",
            percent_encode_segment(&fid)
        );
        if let Ok(r) = send_idempotent_with_retry(client, 3, 400, |c| c.get(&dl_url).bearer_auth(token)).await {
            if r.status().is_success() {
                if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&r.bytes().await.unwrap_or_default()) {
                    if is_shard_manifest_name(&fname) {
                        shard_ages.push((fname, m.updated_at));
                    }
                    loaded.push(m);
                }
            }
        }
    }
    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        for fname in select_stale_shard_manifests(
            &shard_ages,
            &own_shard,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        ) {
            if let Some(fid) = name_to_id.get(&fname) {
                let del_url = format!(
                    "https://www.googleapis.com/drive/v3/files/{}",
                    percent_encode_segment(fid)
                );
                let _ = client.delete(&del_url).bearer_auth(token).send().await;
            }
        }
    }
    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        let report = merge_sharded_manifests_detailed(&loaded);
        if !report.concurrent_forks.is_empty() {
            append_sync_log(
                "cloud_api",
                "pull",
                &format!(
                    "⚡ Google Drive 分片合并检测到 {} 处同文件并发分叉: {}",
                    report.concurrent_forks.len(),
                    report.concurrent_forks.keys().cloned().collect::<Vec<_>>().join(", ")
                ),
            );
        }
        Some(report.manifest)
    }
}

async fn gdrive_push_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("gdrive", remote_dir, workspace, auto_workspace_subdir);
    let meta_folder_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let meta_folder_id = gdrive_ensure_folder_path(client, token, &meta_folder_path).await?;
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let mut manifest: SyncFolderManifest = match gdrive_fetch_merged_manifest(
        client,
        token,
        &meta_folder_id,
        &this_client_id,
    )
    .await
    {
        Some(m) => m,
        None => SyncFolderManifest {
            version: 2,
            workspace_name: workspace_folder_name(workspace),
            updated_at: now_unix_secs(),
            encrypted,
            vault_crypto: None,
            files: BTreeMap::new(),
            dirs: Vec::new(),
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: Some(this_client_id.clone()),
        },
    };

    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            let (vc, k) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(k)
        }
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_gdrive");
    let remote_had_manifest = !manifest.files.is_empty()
        || !manifest.dirs.is_empty()
        || !manifest.tombstones.is_empty()
        || !manifest.dir_tombstones.is_empty();
    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(Some(&manifest), local_base.as_ref(), &this_client_id);
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("cloud_api", "push", 100, 100, &err);
            return Err(err);
        }
    }
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let total_files = local_files.len();
    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();
    let mut folder_cache: BTreeMap<String, String> = BTreeMap::new();

    for (idx, (rel, full_path)) in local_files.into_iter().enumerate() {
        let plain_bytes = std::fs::read(&full_path).map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted { format!("{cat_rel}.enc") } else { cat_rel };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = if repair_missing {
            let (parent_sub, leaf) = match remote_rel.rsplit_once('/') {
                Some((p, n)) => (format!("{ws_remote_root}/{p}"), n),
                None => (ws_remote_root.clone(), remote_rel.as_str()),
            };
            let parent_id = if let Some(cached) = folder_cache.get(&parent_sub) {
                Some(cached.clone())
            } else {
                match gdrive_ensure_folder_path(client, token, &parent_sub).await {
                    Ok(fid) => {
                        folder_cache.insert(parent_sub.clone(), fid.clone());
                        Some(fid)
                    }
                    Err(_) => None,
                }
            };
            match parent_id {
                Some(pid) => gdrive_find_child_id(client, token, &pid, leaf, false)
                    .await
                    .ok()
                    .flatten()
                    .is_none(),
                None => true,
            }
        } else {
            false
        };

        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log("cloud_api", "push", &format!("🔧 修复性上传：检测到 Google Drive 缺失文件，正在补齐: {rel}"));
        } else if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            let _ = save_local_version_snapshot(workspace, &rel, &plain_bytes, "Google Drive 同步快照", max_versions);
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log("cloud_api", "push", &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"));
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {}
            }
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let full_remote = format!("{ws_remote_root}/{remote_rel}");
        let (parent_dir, fname) = match full_remote.rfind('/') {
            Some(slash_pos) => (&full_remote[..slash_pos], &full_remote[slash_pos + 1..]),
            None => (ws_remote_root.as_str(), full_remote.as_str()),
        };
        let parent_id = if let Some(cached) = folder_cache.get(parent_dir) {
            cached.clone()
        } else {
            let pid = gdrive_ensure_folder_path(client, token, parent_dir).await?;
            folder_cache.insert(parent_dir.to_string(), pid.clone());
            pid
        };

        gdrive_upload_bytes_in_folder(client, token, &parent_id, fname, upload_bytes).await?;
        let (next_rev, prev_sha256) = next_entry_revision(
            manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "cloud_api",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "cloud_api",
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    record_safe_delete_tombstones(&manifest.files, &new_files_map, &mut manifest.tombstones, &this_client_id);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &manifest.dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &BTreeMap::new(),
    );
    let next_renames = record_push_renames(local_base.as_ref(), &new_files_map, &manifest.renames);
    manifest.version = 2;
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    manifest.writer_client_id = Some(this_client_id.clone());
    if let Ok(m_bytes) = serde_json::to_vec_pretty(&manifest) {
        let shard_fname = shard_manifest_filename(&this_client_id);
        let _ = gdrive_upload_bytes_in_folder(
            client,
            token,
            &meta_folder_id,
            &shard_fname,
            m_bytes.clone(),
        )
        .await;
        let _ = gdrive_upload_bytes_in_folder(
            client,
            token,
            &meta_folder_id,
            "manifest.json",
            m_bytes,
        )
        .await;
    }
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_gdrive"), &manifest, local_base.as_ref(), &uploaded_rels);

    if !conflict_blocked.is_empty() {
        let err_msg = format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_missing {
        format!("Google Drive 修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个，跳过 {skipped} 个 ({ws_remote_root})")
    } else {
        format!("Google Drive 分类目录同步完成：上传 {uploaded} 个文件，跳过 {skipped} 个未改动文件 ({ws_remote_root})")
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

async fn gdrive_pull_folder(
    client: &reqwest::Client,
    token: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    _categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let ws_remote_root =
        resolve_remote_workspace_dir("gdrive", remote_dir, workspace, auto_workspace_subdir);
    let meta_folder_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
    let meta_folder_id = gdrive_ensure_folder_path(client, token, &meta_folder_path).await?;
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let manifest: SyncFolderManifest = gdrive_fetch_merged_manifest(
        client,
        token,
        &meta_folder_id,
        &this_client_id,
    )
    .await
    .ok_or_else(|| format!("Google Drive 专用目录 ({ws_remote_root}) 下未找到同步清单 manifest.json"))?;

    let dec_key: Option<[u8; 32]> = if manifest.encrypted || encrypted {
        let vc = manifest
            .vault_crypto
            .as_ref()
            .ok_or("云端文件已开启加密，但清单缺少加密元数据")?;
        Some(unlock_vault_manifest(vc, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_gdrive");
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;
    let mut folder_cache: BTreeMap<String, String> = BTreeMap::new();

    for (local_rel, entry) in &manifest.files {
        let target_local = workspace.join(local_rel);
        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(local_rel))
            .map(|e| e.sha256.as_str());

        if should_skip_pull_for_local_delete(
            workspace,
            &target_local,
            local_rel,
            Some(entry.sha256.as_str()),
            local_base.as_ref(),
        ) {
            skipped += 1;
            continue;
        }
        if target_local.is_file() {
            if let Ok(existing) = std::fs::read(&target_local) {
                let local_sha = sha256_hex(&existing);
                if local_sha == entry.sha256 {
                    downloaded_or_matched.insert(local_rel.clone());
                    skipped += 1;
                    continue;
                }
                if base_sha == Some(entry.sha256.as_str()) {
                    skipped += 1;
                    continue;
                }
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing,
                    "Google Drive 拉取前本地快照",
                    max_versions,
                );
                let is_conflict = match base_sha {
                    Some(b_sha) => local_sha != b_sha && entry.sha256 != b_sha,
                    None => true,
                };
                if is_conflict
                    && !is_sync_tree_meta(Path::new(local_rel))
                    && write_conflict_copy_file(workspace, local_rel, &existing, "本地修改").is_some()
                {
                    conflicts += 1;
                }
            }
        }

        let full_remote = format!("{ws_remote_root}/{}", entry.remote_rel);
        let (parent_dir, fname) = match full_remote.rfind('/') {
            Some(slash_pos) => (&full_remote[..slash_pos], &full_remote[slash_pos + 1..]),
            None => (ws_remote_root.as_str(), full_remote.as_str()),
        };
        let parent_id = if let Some(cached) = folder_cache.get(parent_dir) {
            cached.clone()
        } else {
            let pid = gdrive_ensure_folder_path(client, token, parent_dir).await?;
            folder_cache.insert(parent_dir.to_string(), pid.clone());
            pid
        };

        let Some(raw_bytes) =
            gdrive_download_bytes_in_folder(client, token, &parent_id, fname).await?
        else {
            continue;
        };
        let plain_bytes = if entry.encrypted {
            let key = dec_key.as_ref().ok_or("需要加密口令以解密 Google Drive 文件")?;
            super::crypto::decrypt_bytes(key, local_rel, &raw_bytes)?
        } else {
            raw_bytes
        };
        let write_bytes = resolve_pull_tree_order_bytes(
            workspace,
            local_rel,
            &target_local,
            plain_bytes.clone(),
            &manifest,
        );
        if !verify_and_write_pulled_file(
            local_rel,
            &target_local,
            &plain_bytes,
            &write_bytes,
            Some(entry.sha256.as_str()),
            "cloud_api",
        )? {
            skipped += 1;
            continue;
        }
        let plain_bytes = write_bytes;
        let _ = save_local_version_snapshot(
            workspace,
            local_rel,
            &plain_bytes,
            "从 Google Drive 同步版本",
            max_versions,
        );
        downloaded_or_matched.insert(local_rel.clone());
        downloaded += 1;
        emit_sync_progress(
            "cloud_api",
            "pull",
            downloaded + skipped,
            manifest.files.len().max(1),
            format!("已下载还原: {local_rel}"),
        );
    }

    let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
        workspace,
        &manifest,
        local_base.as_ref(),
        max_versions,
        "cloud_api",
    );
    conflicts += rename_conflicts;
    let _ = sync_local_dirs_from_manifest(workspace, &manifest, local_base.as_ref(), "cloud_api");
    write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_gdrive"), &manifest, local_base.as_ref(), &downloaded_or_matched);
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本")
    } else {
        String::new()
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从 Google Drive 专用目录 ({ws_remote_root}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）"
        ),
        remote_updates_available: 0,
    })
}

// ============================================================================
// Cloudflare R2 / S3-Compatible Object Storage (Pure-Rust AWS Signature V4)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
struct R2Credentials {
    /// Either a full URL (`https://<account_id>.r2.cloudflarestorage.com`) or a Cloudflare Account ID.
    endpoint: String,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    #[serde(default)]
    region: String,
}

impl R2Credentials {
    fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let mut creds: R2Credentials = serde_json::from_str(trimmed).map_err(|_| {
            "请填写完整的 Cloudflare R2 / S3 配置（Endpoint 或 Account ID、Bucket、Access Key ID、Secret Access Key）".to_string()
        })?;
        creds.endpoint = creds.endpoint.trim().trim_end_matches('/').to_string();
        creds.bucket = creds.bucket.trim().trim_matches('/').to_string();
        creds.access_key_id = creds.access_key_id.trim().to_string();
        creds.secret_access_key = creds.secret_access_key.trim().to_string();
        if creds.endpoint.is_empty()
            || creds.bucket.is_empty()
            || creds.access_key_id.is_empty()
            || creds.secret_access_key.is_empty()
        {
            return Err("Cloudflare R2 的 Endpoint / Bucket / Access Key ID / Secret Access Key 均不能为空".into());
        }
        if !creds.endpoint.starts_with("http://") && !creds.endpoint.starts_with("https://") {
            if creds.endpoint.contains('.') {
                creds.endpoint = format!("https://{}", creds.endpoint);
            } else {
                // Treat bare string as Cloudflare Account ID
                creds.endpoint = format!("https://{}.r2.cloudflarestorage.com", creds.endpoint);
            }
        }
        if creds.region.trim().is_empty() {
            creds.region = "auto".to_string();
        }
        Ok(creds)
    }

    fn host(&self) -> String {
        let without_scheme = self
            .endpoint
            .strip_prefix("https://")
            .or_else(|| self.endpoint.strip_prefix("http://"))
            .unwrap_or(&self.endpoint);
        without_scheme
            .split('/')
            .next()
            .unwrap_or(without_scheme)
            .to_string()
    }
}

/// RFC 2104 HMAC-SHA256 implemented directly on top of `sha2::Sha256`.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let digest = Sha256::digest(key);
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut res = [0u8; 32];
    res.copy_from_slice(&out);
    res
}

/// Format Unix timestamp into `(YYYYMMDD, YYYYMMDDTHHMMSSZ)` in UTC for AWS Signature V4.
fn format_amz_date(unix_secs: u64) -> (String, String) {
    let days = (unix_secs / 86400) as i64;
    let secs_of_day = (unix_secs % 86400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    let date_stamp = format!("{year:04}{m:02}{d:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{minute:02}{second:02}Z");
    (date_stamp, amz_date)
}

fn build_s3_sigv4_headers_with_query(
    creds: &R2Credentials,
    method: &str,
    canonical_uri: &str,
    canonical_query: &str,
    payload: &[u8],
) -> (String, String, String) {
    let (date_stamp, amz_date) = format_amz_date(now_unix_secs().max(0) as u64);
    let payload_hash = sha256_hex(payload);
    let host = creds.host();

    let canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", creds.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_secret = format!("AWS4{}", creds.secret_access_key);
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, creds.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let sig_bytes = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    let signature: String = sig_bytes.iter().map(|b| format!("{b:02x}")).collect();

    let auth_header = format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        creds.access_key_id
    );
    (auth_header, amz_date, payload_hash)
}

fn build_s3_sigv4_headers(
    creds: &R2Credentials,
    method: &str,
    canonical_uri: &str,
    payload: &[u8],
) -> (String, String, String) {
    build_s3_sigv4_headers_with_query(creds, method, canonical_uri, "", payload)
}

async fn r2_put_object(
    client: &reqwest::Client,
    creds: &R2Credentials,
    object_key: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = format!(
        "/{}/{}",
        percent_encode_segment(&creds.bucket),
        encode_rel_segments(clean_key)
    );
    let url = format!("{}{}", creds.endpoint, canonical_uri);
    let (auth, amz_date, payload_hash) =
        build_s3_sigv4_headers(creds, "PUT", &canonical_uri, &bytes);

    let resp = client
        .put(&url)
        .header("Authorization", auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", payload_hash)
        .header("Content-Type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("Cloudflare R2 上传 {clean_key} 失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Cloudflare R2 上传 {clean_key} 返回 HTTP {status}: {text}"));
    }
    Ok(())
}

async fn r2_get_object(
    client: &reqwest::Client,
    creds: &R2Credentials,
    object_key: &str,
) -> Result<Option<Vec<u8>>, String> {
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = format!(
        "/{}/{}",
        percent_encode_segment(&creds.bucket),
        encode_rel_segments(clean_key)
    );
    let url = format!("{}{}", creds.endpoint, canonical_uri);
    let (auth, amz_date, payload_hash) = build_s3_sigv4_headers(creds, "GET", &canonical_uri, b"");

    let resp = client
        .get(&url)
        .header("Authorization", auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", payload_hash)
        .send()
        .await
        .map_err(|e| format!("Cloudflare R2 下载 {clean_key} 失败: {e}"))?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Cloudflare R2 下载 {clean_key} 返回 HTTP {status}: {text}"));
    }
    let b = resp
        .bytes()
        .await
        .map_err(|e| format!("读取 Cloudflare R2 响应失败: {e}"))?;
    Ok(Some(b.to_vec()))
}

async fn r2_object_exists(
    client: &reqwest::Client,
    creds: &R2Credentials,
    object_key: &str,
) -> bool {
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = format!(
        "/{}/{}",
        percent_encode_segment(&creds.bucket),
        encode_rel_segments(clean_key)
    );
    let url = format!("{}{}", creds.endpoint, canonical_uri);
    let (auth, amz_date, payload_hash) = build_s3_sigv4_headers(creds, "HEAD", &canonical_uri, b"");
    match client
        .head(&url)
        .header("Authorization", auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", payload_hash)
        .send()
        .await
    {
        Ok(r) => r.status().is_success(),
        Err(_) => true,
    }
}

async fn r2_upload_bundle(
    client: &reqwest::Client,
    raw_creds: &str,
    remote_dir: &str,
    bundle: Vec<u8>,
) -> Result<(), String> {
    let creds = R2Credentials::parse(raw_creds)?;
    let key = format!("{}/{}", remote_dir.trim_matches('/'), BUNDLE_FILENAME);
    r2_put_object(client, &creds, &key, bundle).await
}

async fn r2_download_bundle(
    client: &reqwest::Client,
    raw_creds: &str,
    remote_dir: &str,
) -> Result<Vec<u8>, String> {
    let creds = R2Credentials::parse(raw_creds)?;
    let key = format!("{}/{}", remote_dir.trim_matches('/'), BUNDLE_FILENAME);
    r2_get_object(client, &creds, &key)
        .await?
        .ok_or_else(|| format!("Cloudflare R2 存储桶中未找到加密备份包 {key}"))
}

/// #757 (v5.5) — Delete a single object from Cloudflare R2 / S3.
async fn r2_delete_object(
    client: &reqwest::Client,
    creds: &R2Credentials,
    object_key: &str,
) {
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = format!(
        "/{}/{}",
        percent_encode_segment(&creds.bucket),
        encode_rel_segments(clean_key)
    );
    let url = format!("{}{}", creds.endpoint, canonical_uri);
    let (auth, amz_date, payload_hash) = build_s3_sigv4_headers(creds, "DELETE", &canonical_uri, b"");
    let _ = client
        .delete(&url)
        .header("Authorization", auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", payload_hash)
        .send()
        .await;
}

/// #757 (v5.5) — Parse S3 ListObjectsV2 `<Key>...</Key>` tags from XML response.
fn parse_s3_list_keys(xml: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<Key>") {
        let after = &rest[start + 5..];
        let Some(end) = after.find("</Key>") else {
            break;
        };
        let raw = &after[..end];
        let unescaped = raw
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'");
        if !unescaped.is_empty() {
            keys.push(unescaped);
        }
        rest = &after[end + 6..];
    }
    keys
}

/// #757 (v5.5) — Fetch & merge Cloudflare R2 `.solomd-sync/manifest.json` + all `manifest_<id>.json`
/// shards via S3 ListObjectsV2 and opportunistically delete stale shards (>5 total & >30 days old).
async fn r2_fetch_merged_manifest(
    client: &reqwest::Client,
    creds: &R2Credentials,
    prefix: &str,
    own_client_id: &str,
) -> Option<SyncFolderManifest> {
    let clean_prefix = prefix.trim_matches('/');
    let meta_prefix = if clean_prefix.is_empty() {
        format!("{SYNC_META_DIR}/manifest")
    } else {
        format!("{clean_prefix}/{SYNC_META_DIR}/manifest")
    };
    let canonical_uri = format!("/{}", percent_encode_segment(&creds.bucket));
    // AWS SigV4 requires query params sorted lexicographically by name (`list-type` < `prefix`).
    let canonical_query = format!("list-type=2&prefix={}", percent_encode_segment(&meta_prefix));
    let url = format!("{}{}?{}", creds.endpoint, canonical_uri, canonical_query);
    let (auth, amz_date, payload_hash) = build_s3_sigv4_headers_with_query(
        creds,
        "GET",
        &canonical_uri,
        &canonical_query,
        b"",
    );

    let mut keys: Vec<(String, String)> = Vec::new();
    if let Ok(resp) = send_idempotent_with_retry(client, 3, 400, |c| {
        c.get(&url)
            .header("Authorization", &auth)
            .header("x-amz-date", &amz_date)
            .header("x-amz-content-sha256", &payload_hash)
    })
    .await
    {
        if resp.status().is_success() {
            if let Ok(xml) = resp.text().await {
                for key in parse_s3_list_keys(&xml) {
                    let fname = key.rsplit('/').next().unwrap_or("");
                    if fname == "manifest.json" || is_shard_manifest_name(fname) {
                        keys.push((fname.to_string(), key));
                    }
                }
            }
        }
    }
    if keys.is_empty() {
        let fallback_key = if clean_prefix.is_empty() {
            SYNC_MANIFEST_REL.to_string()
        } else {
            format!("{clean_prefix}/{SYNC_MANIFEST_REL}")
        };
        keys.push(("manifest.json".to_string(), fallback_key));
    }

    let mut loaded: Vec<SyncFolderManifest> = Vec::new();
    let mut shard_ages: Vec<(String, i64)> = Vec::new();
    let mut name_to_key: BTreeMap<String, String> = BTreeMap::new();
    for (fname, key) in keys {
        name_to_key.insert(fname.clone(), key.clone());
        if let Ok(Some(bytes)) = r2_get_object(client, creds, &key).await {
            if let Ok(m) = serde_json::from_slice::<SyncFolderManifest>(&bytes) {
                if is_shard_manifest_name(&fname) {
                    shard_ages.push((fname, m.updated_at));
                }
                loaded.push(m);
            }
        }
    }

    let own_shard = shard_manifest_filename(own_client_id);
    if shard_ages.len() > SHARD_MANIFEST_MAX_KEEP {
        for fname in select_stale_shard_manifests(
            &shard_ages,
            &own_shard,
            now_unix_secs(),
            SHARD_MANIFEST_MAX_KEEP,
            SHARD_MANIFEST_STALE_SECS,
        ) {
            if let Some(key) = name_to_key.get(&fname) {
                r2_delete_object(client, creds, key).await;
            }
        }
    }

    if loaded.is_empty() {
        None
    } else if loaded.len() == 1 {
        loaded.into_iter().next()
    } else {
        let report = merge_sharded_manifests_detailed(&loaded);
        if !report.concurrent_forks.is_empty() {
            append_sync_log(
                "cloud_api",
                "pull",
                &format!(
                    "⚡ Cloudflare R2 分片合并检测到 {} 处同文件并发分叉: {}",
                    report.concurrent_forks.len(),
                    report.concurrent_forks.keys().cloned().collect::<Vec<_>>().join(", ")
                ),
            );
        }
        Some(report.manifest)
    }
}

async fn r2_push_folder(
    client: &reqwest::Client,
    raw_creds: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    categorize_files: bool,
    max_versions: usize,
    repair_missing: bool,
) -> Result<WebdavSyncResult, String> {
    let creds = R2Credentials::parse(raw_creds)?;
    let ws_remote_root =
        resolve_remote_workspace_dir("r2", remote_dir, workspace, auto_workspace_subdir);
    let prefix = ws_remote_root.trim_matches('/');
    let manifest_key = format!("{prefix}/{SYNC_MANIFEST_REL}");
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let mut manifest: SyncFolderManifest = match r2_fetch_merged_manifest(
        client,
        &creds,
        prefix,
        &this_client_id,
    )
    .await
    {
        Some(m) => m,
        None => SyncFolderManifest {
            version: 2,
            workspace_name: workspace_folder_name(workspace),
            updated_at: now_unix_secs(),
            encrypted,
            vault_crypto: None,
            files: BTreeMap::new(),
            dirs: Vec::new(),
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: Some(this_client_id.clone()),
        },
    };

    let enc_key: Option<[u8; 32]> = if encrypted {
        if let Some(ref vc) = manifest.vault_crypto {
            Some(unlock_vault_manifest(vc, passphrase)?)
        } else {
            let (vc, k) = create_vault_manifest(passphrase)?;
            manifest.vault_crypto = Some(vc);
            Some(k)
        }
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_r2");
    let remote_had_manifest = !manifest.files.is_empty()
        || !manifest.dirs.is_empty()
        || !manifest.tombstones.is_empty()
        || !manifest.dir_tombstones.is_empty();
    if repair_missing && remote_had_manifest {
        let check = detect_unpulled_remote_updates(Some(&manifest), local_base.as_ref(), &this_client_id);
        if !check.is_empty() {
            let err = format_repair_upload_blocked_error(&check);
            emit_sync_progress("cloud_api", "push", 100, 100, &err);
            return Err(err);
        }
    }
    snapshot_workspace_tree_order_for_push(workspace);
    let mut local_files = Vec::new();
    collect_local_files(workspace, workspace, &mut local_files);
    let total_files = local_files.len();
    let mut uploaded = 0usize;
    let mut repaired = 0usize;
    let mut skipped = 0usize;
    let mut remote_updates_available = 0usize;
    let mut conflict_blocked: Vec<String> = Vec::new();
    let mut uploaded_rels: HashSet<String> = HashSet::new();
    let mut new_files_map = BTreeMap::new();

    for (idx, (rel, full_path)) in local_files.into_iter().enumerate() {
        let plain_bytes = std::fs::read(&full_path).map_err(|e| format!("读取 {rel} 失败: {e}"))?;
        let sha = sha256_hex(&plain_bytes);
        let cat_rel = map_categorized_rel_path(&rel, categorize_files);
        let remote_rel = if encrypted { format!("{cat_rel}.enc") } else { cat_rel };

        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(&rel))
            .map(|e| e.sha256.as_str());

        let missing_on_cloud_repair = if repair_missing {
            let object_key = format!("{prefix}/{remote_rel}");
            !r2_object_exists(client, &creds, &object_key).await
        } else {
            false
        };

        if missing_on_cloud_repair {
            repaired += 1;
            append_sync_log("cloud_api", "push", &format!("🔧 修复性上传：检测到 Cloudflare R2 缺失文件，正在补齐: {rel}"));
        } else if let Some(prev) = manifest.files.get(&rel) {
            if prev.sha256 == sha && prev.remote_rel == remote_rel && prev.encrypted == encrypted {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                continue;
            }
            if prev.remote_rel == remote_rel
                && prev.encrypted == encrypted
                && base_sha == Some(sha.as_str())
            {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                remote_updates_available += 1;
                continue;
            }
            if is_concurrent_remote_conflict(prev, &remote_rel, encrypted, base_sha, local_base.is_some(), &this_client_id) {
                new_files_map.insert(rel.clone(), prev.clone());
                skipped += 1;
                if is_sync_tree_meta(Path::new(&rel)) {
                    remote_updates_available += 1;
                } else {
                    conflict_blocked.push(rel.clone());
                }
                continue;
            }
            let _ = save_local_version_snapshot(
                workspace,
                &rel,
                &plain_bytes,
                "Cloudflare R2 同步快照",
                max_versions,
            );
        } else {
            match classify_absent_from_remote_on_push_with_tombstone(
                remote_had_manifest,
                &rel,
                &sha,
                base_sha,
                manifest.tombstones.get(&rel),
                &this_client_id,
            ) {
                AbsentFromRemoteDisposition::SkipRemotelyRemoved => {
                    skipped += 1;
                    remote_updates_available += 1;
                    continue;
                }
                AbsentFromRemoteDisposition::ConflictRemotelyRemoved => {
                    skipped += 1;
                    conflict_blocked.push(rel.clone());
                    append_sync_log("cloud_api", "push", &format!("🛡️ 云端已由其他设备删除或移动，已阻止重新上传本地修改: {rel}"));
                    continue;
                }
                AbsentFromRemoteDisposition::UploadNew => {}
            }
        }

        let upload_bytes = if let Some(ref key) = enc_key {
            super::crypto::encrypt_bytes(key, &rel, &plain_bytes)?
        } else {
            plain_bytes.clone()
        };

        let obj_key = format!("{prefix}/{remote_rel}");
        r2_put_object(client, &creds, &obj_key, upload_bytes).await?;

        let (next_rev, prev_sha256) = next_entry_revision(
            manifest.files.get(&rel),
            local_base.as_ref().and_then(|b| b.files.get(&rel)),
            manifest.tombstones.get(&rel),
            local_base.as_ref().and_then(|b| b.tombstones.get(&rel)),
        );
        new_files_map.insert(
            rel.clone(),
            SyncFileManifestEntry {
                local_rel: rel.clone(),
                remote_rel,
                sha256: sha,
                size: plain_bytes.len() as u64,
                updated_at: now_unix_secs(),
                encrypted,
                client_id: Some(this_client_id.clone()),
                rev: next_rev,
                prev_sha256,
                crypto_aad_rel: None,
            },
        );
        uploaded_rels.insert(rel.clone());
        uploaded += 1;
        emit_sync_progress(
            "cloud_api",
            "push",
            idx + 1,
            total_files.max(1),
            format!("[{}/{}] 已上传: {rel}", idx + 1, total_files),
        );
    }

    remote_updates_available += merge_missing_remote_entries_for_push(
        &manifest.files,
        &mut new_files_map,
        local_base.as_ref(),
        &this_client_id,
        &mut conflict_blocked,
        "cloud_api",
    );

    let mut local_dirs = Vec::new();
    collect_local_dirs(workspace, workspace, &mut local_dirs);
    record_safe_delete_tombstones(&manifest.files, &new_files_map, &mut manifest.tombstones, &this_client_id);
    let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
        &local_dirs,
        &new_files_map,
        &manifest.dirs,
        &manifest.dir_tombstones,
        remote_had_manifest,
        local_base.as_ref(),
    );
    reconcile_dir_tombstones_for_push(&mut manifest.dir_tombstones, &merged_dirs, &deleted_dirs);
    let rename_conflicts = analyze_push_rename_conflicts(
        &conflict_blocked,
        &manifest,
        local_base.as_ref(),
        &BTreeMap::new(),
    );
    let next_renames = record_push_renames(local_base.as_ref(), &new_files_map, &manifest.renames);
    manifest.version = 2;
    manifest.updated_at = now_unix_secs();
    manifest.encrypted = encrypted;
    manifest.files = new_files_map;
    manifest.dirs = merged_dirs;
    manifest.renames = next_renames;
    manifest.writer_client_id = Some(this_client_id.clone());
    if let Ok(m_bytes) = serde_json::to_vec_pretty(&manifest) {
        let shard_key = format!("{prefix}/{}", shard_manifest_rel(&this_client_id));
        let _ = r2_put_object(client, &creds, &shard_key, m_bytes.clone()).await;
        let _ = r2_put_object(client, &creds, &manifest_key, m_bytes).await;
    }
    write_local_base_manifest_after_push_for_backend(workspace, Some("cloud_api_r2"), &manifest, local_base.as_ref(), &uploaded_rels);

    if !conflict_blocked.is_empty() {
        let err_msg = format_push_conflict_error_detailed(&conflict_blocked, &rename_conflicts, uploaded);
        emit_sync_progress("cloud_api", "push", 100, 100, &err_msg);
        return Err(err_msg);
    }

    let msg = if repair_missing {
        format!(
            "Cloudflare R2 修复性上传完成：补齐云端缺失文件 {repaired} 个，共上传 {uploaded} 个，跳过 {skipped} 个 ({}/{prefix})",
            creds.bucket
        )
    } else {
        format!(
            "Cloudflare R2 分类目录同步完成：上传 {uploaded} 个文件，跳过 {skipped} 个未改动文件 ({}/{prefix})",
            creds.bucket
        )
    };
    Ok(WebdavSyncResult {
        uploaded,
        downloaded: 0,
        message: msg,
        remote_updates_available,
    })
}

async fn r2_pull_folder(
    client: &reqwest::Client,
    raw_creds: &str,
    workspace: &Path,
    remote_dir: &str,
    encrypted: bool,
    passphrase: &str,
    auto_workspace_subdir: bool,
    _categorize_files: bool,
    max_versions: usize,
) -> Result<WebdavSyncResult, String> {
    let creds = R2Credentials::parse(raw_creds)?;
    let ws_remote_root =
        resolve_remote_workspace_dir("r2", remote_dir, workspace, auto_workspace_subdir);
    let prefix = ws_remote_root.trim_matches('/');
    let this_client_id = get_or_create_workspace_client_id(workspace);

    let manifest: SyncFolderManifest = r2_fetch_merged_manifest(
        client,
        &creds,
        prefix,
        &this_client_id,
    )
    .await
    .ok_or_else(|| format!("Cloudflare R2 存储桶 ({}/{prefix}) 下未找到同步清单 manifest.json", creds.bucket))?;

    let dec_key: Option<[u8; 32]> = if manifest.encrypted || encrypted {
        let vc = manifest
            .vault_crypto
            .as_ref()
            .ok_or("云端文件已开启加密，但清单缺少加密元数据")?;
        Some(unlock_vault_manifest(vc, passphrase)?)
    } else {
        None
    };

    let local_base = read_local_base_manifest_for_backend(workspace, "cloud_api_r2");
    let mut downloaded_or_matched: HashSet<String> = HashSet::new();
    let mut downloaded = 0usize;
    let mut skipped = 0usize;
    let mut conflicts = 0usize;

    for (local_rel, entry) in &manifest.files {
        let target_local = workspace.join(local_rel);
        let base_sha = local_base
            .as_ref()
            .and_then(|m| m.files.get(local_rel))
            .map(|e| e.sha256.as_str());

        if should_skip_pull_for_local_delete(
            workspace,
            &target_local,
            local_rel,
            Some(entry.sha256.as_str()),
            local_base.as_ref(),
        ) {
            skipped += 1;
            continue;
        }
        if target_local.is_file() {
            if let Ok(existing) = std::fs::read(&target_local) {
                let local_sha = sha256_hex(&existing);
                if local_sha == entry.sha256 {
                    downloaded_or_matched.insert(local_rel.clone());
                    skipped += 1;
                    continue;
                }
                if base_sha == Some(entry.sha256.as_str()) {
                    skipped += 1;
                    continue;
                }
                let _ = save_local_version_snapshot(
                    workspace,
                    local_rel,
                    &existing,
                    "Cloudflare R2 拉取前本地快照",
                    max_versions,
                );
                let is_conflict = match base_sha {
                    Some(b_sha) => local_sha != b_sha && entry.sha256 != b_sha,
                    None => true,
                };
                if is_conflict
                    && !is_sync_tree_meta(Path::new(local_rel))
                    && write_conflict_copy_file(workspace, local_rel, &existing, "本地修改").is_some()
                {
                    conflicts += 1;
                }
            }
        }

        let obj_key = format!("{prefix}/{}", entry.remote_rel);
        let Some(raw_bytes) = r2_get_object(client, &creds, &obj_key).await? else {
            continue;
        };
        let plain_bytes = if entry.encrypted {
            let key = dec_key.as_ref().ok_or("需要加密口令以解密 Cloudflare R2 文件")?;
            super::crypto::decrypt_bytes(key, local_rel, &raw_bytes)?
        } else {
            raw_bytes
        };
        let write_bytes = resolve_pull_tree_order_bytes(
            workspace,
            local_rel,
            &target_local,
            plain_bytes.clone(),
            &manifest,
        );
        if !verify_and_write_pulled_file(
            local_rel,
            &target_local,
            &plain_bytes,
            &write_bytes,
            Some(entry.sha256.as_str()),
            "cloud_api",
        )? {
            skipped += 1;
            continue;
        }
        let plain_bytes = write_bytes;
        let _ = save_local_version_snapshot(
            workspace,
            local_rel,
            &plain_bytes,
            "从 Cloudflare R2 同步版本",
            max_versions,
        );
        downloaded_or_matched.insert(local_rel.clone());
        downloaded += 1;
        emit_sync_progress(
            "cloud_api",
            "pull",
            downloaded + skipped,
            manifest.files.len().max(1),
            format!("已下载还原: {local_rel}"),
        );
    }

    let (_removed_stale, rename_conflicts) = reconcile_remotely_deleted_local_files(
        workspace,
        &manifest,
        local_base.as_ref(),
        max_versions,
        "cloud_api",
    );
    conflicts += rename_conflicts;
    let _ = sync_local_dirs_from_manifest(workspace, &manifest, local_base.as_ref(), "cloud_api");
    write_local_base_manifest_after_pull_for_backend(workspace, Some("cloud_api_r2"), &manifest, local_base.as_ref(), &downloaded_or_matched);
    let conflict_note = if conflicts > 0 {
        format!("，检测到 {conflicts} 处多端并发修改并已生成冲突副本")
    } else {
        String::new()
    };
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded,
        message: format!(
            "已从 Cloudflare R2 ({}/{prefix}) 同步更新 {downloaded} 个文件（跳过未改动 {skipped} 个{conflict_note}）",
            creds.bucket
        ),
        remote_updates_available: 0,
    })
}

#[tauri::command]
pub async fn cloud_api_push_workspace(
    app: tauri::AppHandle,
    workspace: String,
    provider: String,
    access_token: String,
    remote_path: String,
    passphrase: String,
    sync_mode: Option<String>,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    repair_missing: Option<bool>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    let base_key = canonical_base_backend_key("cloud_api", Some(&provider));
    if let Ok(ws) = validate_workspace_dir(&workspace, "") {
        mark_pending_local_push_for_backend(&ws, &base_key, trigger_reason.as_deref());
    }
    let ws_copy = workspace.clone();
    let res = cloud_api_push_workspace_inner(
        workspace,
        provider,
        access_token,
        remote_path,
        passphrase,
        sync_mode,
        encrypted,
        auto_workspace_subdir,
        categorize_files,
        max_versions,
        repair_missing,
        trigger_reason,
    )
    .await;
    if res.is_ok() {
        if let Ok(ws) = validate_workspace_dir(&ws_copy, "") {
            clear_pending_local_push_for_backend(&ws, &base_key);
        }
    }
    finalize_sync_command_result("cloud_api", "push", res)
}

async fn cloud_api_push_workspace_inner(
    workspace: String,
    provider: String,
    access_token: String,
    remote_path: String,
    passphrase: String,
    sync_mode: Option<String>,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    repair_missing: Option<bool>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    let prov = provider.trim().to_ascii_lowercase();
    let token = if prov == "r2" {
        access_token.trim().to_string()
    } else {
        extract_access_token(&access_token)
    };
    if token.is_empty() {
        return Err("请先授权或填入网盘 Access Token / R2 密钥".into());
    }
    let ws = validate_workspace_dir(&workspace, "请先打开一个笔记文件夹 (Open a workspace folder first)")?;
    let ws_lock = workspace_sync_mutex(&ws);
    let _sync_guard = ws_lock.lock().await;
    log_sync_trigger_reason("cloud_api", "push", trigger_reason.as_deref());
    emit_sync_progress(
        "cloud_api",
        "push",
        2,
        100,
        format!("正在连接 {} 开放平台，准备扫描并上传文件…", prov),
    );
    let client = build_client()?;
    let mode = sync_mode.unwrap_or_else(|| "folder".to_string());
    let use_enc = encrypted.unwrap_or(false);
    let auto_sub = auto_workspace_subdir.unwrap_or(true);
    let cat_files = categorize_files.unwrap_or(true);
    let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);
    let repair_mode = repair_missing.unwrap_or(false);

    if mode != "bundle" {
        let res = match prov.as_str() {
            "baidu" => {
                baidu_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            "alipan" => {
                alipan_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            "onedrive" => {
                onedrive_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            "dropbox" => {
                dropbox_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            "gdrive" => {
                gdrive_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            "r2" => {
                r2_push_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                    repair_mode,
                )
                .await
            }
            other => Err(format!("不支持的网盘开放平台类型: {other}")),
        }?;
        emit_sync_progress("cloud_api", "push", 100, 100, &res.message);
        return Ok(res);
    }

    emit_sync_progress("cloud_api", "push", 25, 100, "正在打包并加密工作区文件…");
    let pass = passphrase.clone();
    let (bundle, count) =
        tauri::async_runtime::spawn_blocking(move || pack_encrypted_vault_bundle(&ws, &pass))
            .await
            .map_err(|e| format!("join: {e}"))??;

    emit_sync_progress(
        "cloud_api",
        "push",
        60,
        100,
        format!("正在上传加密归档包 ({count} 个文件)…"),
    );
    let target_remote = resolve_remote_workspace_dir(&prov, &remote_path, Path::new(workspace.trim()), auto_sub);
    match prov.as_str() {
        "baidu" => baidu_upload_bundle(&client, &token, &target_remote, bundle).await?,
        "alipan" => alipan_upload_bundle(&client, &token, &target_remote, bundle).await?,
        "onedrive" => onedrive_upload_bundle(&client, &token, &target_remote, bundle).await?,
        "dropbox" => dropbox_upload_bundle(&client, &token, &target_remote, bundle).await?,
        "gdrive" => gdrive_upload_bundle(&client, &token, &target_remote, bundle).await?,
        "r2" => r2_upload_bundle(&client, &token, &target_remote, bundle).await?,
        other => return Err(format!("不支持的网盘开放平台类型: {other}")),
    }

    let final_msg = format!(
        "已将 {count} 个文件打包并端到端加密上传到 {} ({target_remote}/{BUNDLE_FILENAME})",
        match prov.as_str() {
            "baidu" => "百度网盘",
            "alipan" => "阿里云盘",
            "onedrive" => "OneDrive",
            "dropbox" => "Dropbox",
            "gdrive" => "Google Drive",
            "r2" => "Cloudflare R2",
            _ => &prov,
        }
    );
    emit_sync_progress("cloud_api", "push", 100, 100, &final_msg);
    Ok(WebdavSyncResult {
        uploaded: count,
        downloaded: 0,
        message: final_msg,
        remote_updates_available: 0,
    })
}

#[tauri::command]
pub async fn cloud_api_pull_workspace(
    app: tauri::AppHandle,
    workspace: String,
    provider: String,
    access_token: String,
    remote_path: String,
    passphrase: String,
    sync_mode: Option<String>,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    set_sync_app_handle(&app);
    let res = cloud_api_pull_workspace_inner(
        workspace,
        provider,
        access_token,
        remote_path,
        passphrase,
        sync_mode,
        encrypted,
        auto_workspace_subdir,
        categorize_files,
        max_versions,
        trigger_reason,
    )
    .await;
    finalize_sync_command_result("cloud_api", "pull", res)
}

async fn cloud_api_pull_workspace_inner(
    workspace: String,
    provider: String,
    access_token: String,
    remote_path: String,
    passphrase: String,
    sync_mode: Option<String>,
    encrypted: Option<bool>,
    auto_workspace_subdir: Option<bool>,
    categorize_files: Option<bool>,
    max_versions: Option<usize>,
    trigger_reason: Option<String>,
) -> Result<WebdavSyncResult, String> {
    let prov = provider.trim().to_ascii_lowercase();
    let token = if prov == "r2" {
        access_token.trim().to_string()
    } else {
        extract_access_token(&access_token)
    };
    if token.is_empty() {
        return Err("请先授权或填入网盘 Access Token / R2 密钥".into());
    }
    let ws = validate_workspace_dir(&workspace, "请先打开一个笔记文件夹 (Open a workspace folder first)")?;
    let ws_lock = workspace_sync_mutex(&ws);
    let _sync_guard = ws_lock.lock().await;
    log_sync_trigger_reason("cloud_api", "pull", trigger_reason.as_deref());
    emit_sync_progress(
        "cloud_api",
        "pull",
        5,
        100,
        format!("正在连接 {} 开放平台，读取远程同步清单…", prov),
    );
    let client = build_client()?;
    let mode = sync_mode.unwrap_or_else(|| "folder".to_string());
    let use_enc = encrypted.unwrap_or(false);
    let auto_sub = auto_workspace_subdir.unwrap_or(true);
    let cat_files = categorize_files.unwrap_or(true);
    let max_v = max_versions.unwrap_or(DEFAULT_MAX_VERSIONS);

    if mode != "bundle" {
        let res = match prov.as_str() {
            "baidu" => {
                baidu_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            "alipan" => {
                alipan_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            "onedrive" => {
                onedrive_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            "dropbox" => {
                dropbox_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            "gdrive" => {
                gdrive_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            "r2" => {
                r2_pull_folder(
                    &client,
                    &token,
                    &ws,
                    &remote_path,
                    use_enc,
                    &passphrase,
                    auto_sub,
                    cat_files,
                    max_v,
                )
                .await
            }
            other => Err(format!("不支持的网盘开放平台类型: {other}")),
        }?;
        emit_sync_progress("cloud_api", "pull", 100, 100, &res.message);
        return Ok(res);
    }

    let target_remote = resolve_remote_workspace_dir(&prov, &remote_path, &ws, auto_sub);
    emit_sync_progress("cloud_api", "pull", 40, 100, "正在下载远程加密归档包…");
    let bundle = match prov.as_str() {
        "baidu" => baidu_download_bundle(&client, &token, &target_remote).await?,
        "alipan" => alipan_download_bundle(&client, &token, &target_remote).await?,
        "onedrive" => onedrive_download_bundle(&client, &token, &target_remote).await?,
        "dropbox" => dropbox_download_bundle(&client, &token, &target_remote).await?,
        "gdrive" => gdrive_download_bundle(&client, &token, &target_remote).await?,
        "r2" => r2_download_bundle(&client, &token, &target_remote).await?,
        other => return Err(format!("不支持的网盘开放平台类型: {other}")),
    };

    emit_sync_progress("cloud_api", "pull", 80, 100, "正在解密并解包还原本地文件…");
    let pass = passphrase.clone();
    let extracted = tauri::async_runtime::spawn_blocking(move || {
        unpack_encrypted_vault_bundle(&ws, &bundle, &pass)
    })
    .await
    .map_err(|e| format!("join: {e}"))??;

    let final_msg = format!(
        "已从 {} 下载加密包并解密还原 {extracted} 个文件",
        match prov.as_str() {
            "baidu" => "百度网盘",
            "alipan" => "阿里云盘",
            "onedrive" => "OneDrive",
            "dropbox" => "Dropbox",
            "gdrive" => "Google Drive",
            "r2" => "Cloudflare R2",
            _ => &prov,
        }
    );
    emit_sync_progress("cloud_api", "pull", 100, 100, &final_msg);
    Ok(WebdavSyncResult {
        uploaded: 0,
        downloaded: extracted,
        message: final_msg,
        remote_updates_available: 0,
    })
}

/// #903 — Result of checking whether a local file/folder has unsynced edits
/// compared to `.solomd-sync/manifest.json` before allowing an online rename.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LocalUnsyncedCheckResult {
    pub has_unsynced: bool,
    pub unsynced_files: Vec<String>,
    pub has_pending_push: bool,
}

/// #903 — Lightweight local pre-rename check comparing local files under
/// `target_path` against `.solomd-sync/manifest.json`. Returns unsynced file
/// paths so online rename can ask the user to sync first before moving a folder.
#[tauri::command]
pub fn sync_check_local_unsynced_under_path(
    workspace: String,
    target_path: String,
    is_dir: bool,
    backends: Option<Vec<String>>,
) -> Result<LocalUnsyncedCheckResult, String> {
    let ws = validate_workspace_dir(&workspace, "Workspace not found")?;
    let has_pending_push = has_pending_local_push(&ws);
    let local_bases: Vec<SyncFolderManifest> = match backends.as_ref().filter(|v| !v.is_empty()) {
        Some(keys) => keys
            .iter()
            .filter_map(|k| {
                let canon = canonical_base_backend_key(k, None);
                if canon.is_empty() {
                    None
                } else {
                    read_local_base_manifest_for_backend(&ws, &canon)
                }
            })
            .collect(),
        None => read_latest_local_base_manifest(&ws).into_iter().collect(),
    };
    if local_bases.is_empty() {
        return Ok(LocalUnsyncedCheckResult {
            has_unsynced: false,
            unsynced_files: Vec::new(),
            has_pending_push,
        });
    }

    let target_trimmed = target_path.trim().trim_end_matches(['/', '\\']);
    let target_p = Path::new(target_trimmed);
    let rel_path = match target_p.strip_prefix(&ws) {
        Ok(r) => r
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/"),
        Err(_) => {
            // Component-wise case-insensitive prefix strip (safe for all Unicode chars,
            // never slices a UTF-8 string using lowercase byte lengths).
            let ws_segs: Vec<String> = workspace
                .trim()
                .replace('\\', "/")
                .trim_end_matches('/')
                .split('/')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect();
            let t_segs: Vec<String> = target_trimmed
                .replace('\\', "/")
                .split('/')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect();
            if t_segs.len() > ws_segs.len()
                && ws_segs
                    .iter()
                    .zip(t_segs.iter())
                    .all(|(a, b)| a.to_lowercase() == b.to_lowercase())
            {
                t_segs[ws_segs.len()..].join("/")
            } else {
                return Ok(LocalUnsyncedCheckResult {
                    has_unsynced: false,
                    unsynced_files: Vec::new(),
                    has_pending_push,
                });
            }
        }
    };
    let rel_path = rel_path.trim_matches('/').to_string();
    if rel_path.is_empty() {
        return Ok(LocalUnsyncedCheckResult {
            has_unsynced: false,
            unsynced_files: Vec::new(),
            has_pending_push,
        });
    }

    fn lookup_base<'a>(
        local_base: &'a SyncFolderManifest,
        rel: &str,
    ) -> Option<&'a SyncFileManifestEntry> {
        if let Some(e) = local_base.files.get(rel) {
            return Some(e);
        }
        if cfg!(windows) {
            let low = rel.to_lowercase();
            return local_base
                .files
                .iter()
                .find(|(k, _)| k.to_lowercase() == low)
                .map(|(_, v)| v);
        }
        None
    }

    let mut unsynced: Vec<String> = Vec::new();
    let dir_prefix = format!("{rel_path}/");
    let dir_prefix_low = dir_prefix.to_lowercase();
    let under_dir = |rel: &str| -> bool {
        if cfg!(windows) {
            rel.to_lowercase().starts_with(&dir_prefix_low)
        } else {
            rel.starts_with(&dir_prefix)
        }
    };

    if is_dir {
        let mut all_local = Vec::new();
        collect_local_files(&ws, &ws, &mut all_local);
        let mut seen_local: HashSet<String> = HashSet::new();
        for (rel, full_path) in all_local {
            if !under_dir(&rel) || is_sync_tree_meta(Path::new(&rel)) {
                continue;
            }
            seen_local.insert(if cfg!(windows) { rel.to_lowercase() } else { rel.clone() });
            let meta_len = std::fs::metadata(&full_path).map(|m| m.len()).unwrap_or(u64::MAX);
            let mut cached_sha: Option<String> = None;
            for local_base in &local_bases {
                match lookup_base(local_base, &rel) {
                    None => {
                        unsynced.push(rel.clone());
                        break;
                    }
                    Some(base_entry) => {
                        if meta_len != base_entry.size {
                            unsynced.push(rel.clone());
                            break;
                        }
                        let sha = cached_sha.get_or_insert_with(|| {
                            std::fs::read(&full_path)
                                .map(|b| sha256_hex(&b))
                                .unwrap_or_default()
                        });
                        if !sha.is_empty() && *sha != base_entry.sha256 {
                            unsynced.push(rel.clone());
                            break;
                        }
                    }
                }
            }
        }
        // Files tracked under this folder in any active local_base that were deleted locally without syncing.
        for local_base in &local_bases {
            for base_rel in local_base.files.keys() {
                let key = if cfg!(windows) {
                    base_rel.to_lowercase()
                } else {
                    base_rel.clone()
                };
                if under_dir(base_rel)
                    && !is_sync_tree_meta(Path::new(base_rel))
                    && !seen_local.contains(&key)
                {
                    unsynced.push(base_rel.clone());
                }
            }
        }
    } else if !is_sync_tree_meta(Path::new(&rel_path))
        && target_p.is_file()
        && should_sync_file(Path::new(&rel_path))
    {
        let meta_len = std::fs::metadata(target_p).map(|m| m.len()).unwrap_or(u64::MAX);
        let mut cached_sha: Option<String> = None;
        for local_base in &local_bases {
            match lookup_base(local_base, &rel_path) {
                None => {
                    unsynced.push(rel_path.clone());
                    break;
                }
                Some(base_entry) => {
                    if meta_len != base_entry.size {
                        unsynced.push(rel_path.clone());
                        break;
                    }
                    let sha = cached_sha.get_or_insert_with(|| {
                        std::fs::read(target_p)
                            .map(|b| sha256_hex(&b))
                            .unwrap_or_default()
                    });
                    if !sha.is_empty() && *sha != base_entry.sha256 {
                        unsynced.push(rel_path.clone());
                        break;
                    }
                }
            }
        }
    }

    unsynced.sort();
    unsynced.dedup();
    Ok(LocalUnsyncedCheckResult {
        has_unsynced: !unsynced.is_empty(),
        unsynced_files: unsynced,
        has_pending_push,
    })
}

/// #786 / #787 — Lightweight pre-rename cloud freshness check called by FileTree
/// before committing a file or directory rename. Fetches only the active backend's
/// `manifest.json` and checks whether another device has modified/added/renamed any
/// file at or under `target_path`.
#[tauri::command]
pub async fn sync_check_remote_updates_for_path(
    workspace: String,
    target_path: String,
    is_dir: bool,
    backend: String,
    provider: Option<String>,
    access_token: Option<String>,
    remote_path: Option<String>,
    auto_workspace_subdir: Option<bool>,
    url: Option<String>,
    username: Option<String>,
    password: Option<String>,
    vault_dir: Option<String>,
) -> Result<RemotePathFreshnessResult, String> {
    let ws = validate_workspace_dir(&workspace, "Workspace not found")?;
    let base_key = canonical_base_backend_key(&backend, provider.as_deref());
    let Some(local_base) = read_local_base_manifest_for_backend(&ws, &base_key) else {
        return Ok(RemotePathFreshnessResult::default());
    };
    let target_p = Path::new(target_path.trim());
    let rel_path = match target_p.strip_prefix(&ws) {
        Ok(r) => r
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/"),
        Err(_) => {
            let ws_norm = workspace.replace('\\', "/").trim_end_matches('/').to_string();
            let t_norm = target_path.replace('\\', "/");
            if let Some(stripped) = t_norm
                .to_lowercase()
                .strip_prefix(&(ws_norm.to_lowercase() + "/"))
            {
                t_norm[t_norm.len() - stripped.len()..].to_string()
            } else {
                return Ok(RemotePathFreshnessResult::default());
            }
        }
    };
    if rel_path.is_empty() {
        return Ok(RemotePathFreshnessResult::default());
    }

    let this_client_id = get_or_create_workspace_client_id(&ws);
    let auto_sub = auto_workspace_subdir.unwrap_or(true);
    let remote_dir = remote_path.unwrap_or_else(|| "/SoloMD".to_string());
    let b = backend.trim().to_ascii_lowercase();
    let target_kind_zh = if is_dir { "文件夹" } else { "文件" };
    let log_channel = if b.is_empty() { "cloud_api" } else { b.as_str() };
    append_sync_log(
        log_channel,
        "",
        &format!("{target_kind_zh}改名冲突查询：{rel_path}"),
    );

    // Cap total pre-rename network check to 4 seconds so a slow/offline network
    // or expired token never stalls local file/folder renaming (push-time conflict
    // protection still acts as the hard backstop).
    let remote_manifest: Option<SyncFolderManifest> = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        async {
            match b.as_str() {
                "cloud_vault" => {
                    let vd_str = vault_dir.unwrap_or_default();
                    let vd = Path::new(vd_str.trim());
                    if vd.as_os_str().is_empty() {
                        None
                    } else {
                        let target_root = if auto_sub {
                            let ws_name = workspace_folder_name(&ws);
                            if vd.file_name().and_then(|n| n.to_str()) == Some(ws_name.as_str()) {
                                vd.to_path_buf()
                            } else {
                                vd.join(ws_name)
                            }
                        } else {
                            vd.to_path_buf()
                        };
                        read_merged_local_vault_manifest(&target_root)
                    }
                }
                "webdav" => {
                    let u = url.unwrap_or_default();
                    if u.trim().is_empty() {
                        None
                    } else {
                        let client = build_client().ok()?;
                        let target_remote =
                            resolve_remote_workspace_dir("webdav", &remote_dir, &ws, auto_sub);
                        let user = username.unwrap_or_default();
                        let pass = password.unwrap_or_default();
                        webdav_fetch_merged_manifest(
                            &client,
                            &u,
                            &target_remote,
                            user.trim(),
                            &pass,
                            &this_client_id,
                            "pull",
                        )
                        .await
                    }
                }
                "cloud_api" => {
                    let prov = provider.unwrap_or_default().trim().to_ascii_lowercase();
                    let raw_tok = access_token.unwrap_or_default();
                    let token = if prov == "r2" {
                        raw_tok.trim().to_string()
                    } else {
                        extract_access_token(&raw_tok)
                    };
                    if token.is_empty() {
                        None
                    } else {
                        let client = build_client().ok()?;
                        match prov.as_str() {
                            "baidu" => {
                                let ws_remote_root = resolve_remote_workspace_dir(
                                    "baidu",
                                    &remote_dir,
                                    &ws,
                                    auto_sub,
                                );
                                let meta_remote_dir = format!("{ws_remote_root}/{SYNC_META_DIR}");
                                baidu_fetch_manifest_smart(
                                    &client,
                                    &token,
                                    &ws,
                                    &meta_remote_dir,
                                    None,
                                    None,
                                )
                                .await
                                .ok()
                                .and_then(|r| r.manifest)
                            }
                            "onedrive" => {
                                let ws_remote_root = resolve_remote_workspace_dir(
                                    "onedrive",
                                    &remote_dir,
                                    &ws,
                                    auto_sub,
                                );
                                onedrive_fetch_merged_manifest(
                                    &client,
                                    &token,
                                    &ws_remote_root,
                                    &this_client_id,
                                )
                                .await
                            }
                            "dropbox" => {
                                let ws_remote_root = resolve_remote_workspace_dir(
                                    "dropbox",
                                    &remote_dir,
                                    &ws,
                                    auto_sub,
                                );
                                dropbox_fetch_merged_manifest(
                                    &client,
                                    &token,
                                    &ws_remote_root,
                                    &this_client_id,
                                )
                                .await
                            }
                            "alipan" => {
                                let ws_remote_root = resolve_remote_workspace_dir(
                                    "alipan",
                                    &remote_dir,
                                    &ws,
                                    auto_sub,
                                );
                                if let Ok(drive_id) = alipan_get_drive_id(&client, &token).await {
                                    let meta_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
                                    if let Ok(meta_id) =
                                        alipan_ensure_folder(&client, &token, &drive_id, &meta_path)
                                            .await
                                    {
                                        alipan_fetch_merged_manifest(
                                            &client,
                                            &token,
                                            &drive_id,
                                            &meta_id,
                                            &this_client_id,
                                        )
                                        .await
                                    } else {
                                        None
                                    }
                                } else {
                                    None
                                }
                            }
                            "gdrive" => {
                                let ws_remote_root = resolve_remote_workspace_dir(
                                    "gdrive",
                                    &remote_dir,
                                    &ws,
                                    auto_sub,
                                );
                                let meta_path = format!("{ws_remote_root}/{SYNC_META_DIR}");
                                if let Ok(meta_id) =
                                    gdrive_ensure_folder_path(&client, &token, &meta_path).await
                                {
                                    gdrive_fetch_merged_manifest(
                                        &client,
                                        &token,
                                        &meta_id,
                                        &this_client_id,
                                    )
                                    .await
                                } else {
                                    None
                                }
                            }
                            "r2" => {
                                if let Ok(creds) = R2Credentials::parse(&token) {
                                    let ws_remote_root = resolve_remote_workspace_dir(
                                        "r2",
                                        &remote_dir,
                                        &ws,
                                        auto_sub,
                                    );
                                    let prefix = ws_remote_root.trim_matches('/');
                                    r2_fetch_merged_manifest(
                                        &client,
                                        &creds,
                                        prefix,
                                        &this_client_id,
                                    )
                                    .await
                                } else {
                                    None
                                }
                            }
                            _ => None,
                        }
                    }
                }
                _ => None,
            }
        },
    )
    .await
    .ok()
    .flatten();

    let Some(remote) = remote_manifest else {
        append_sync_log(
            log_channel,
            "",
            &format!("{target_kind_zh}改名冲突查询跳过：{rel_path}（未获取到远端清单或查询超时）"),
        );
        return Ok(RemotePathFreshnessResult::default());
    };
    // #821 — Filter out stale `local_base` entries that no longer exist on local disk
    // before running the pre-rename freshness check so previously deleted files never
    // trigger a false "already removed/moved on another device" rename block.
    let mut live_local_base = local_base;
    live_local_base
        .files
        .retain(|rel, _| ws.join(rel).is_file());
    let res = check_remote_updates_under_path(
        &remote,
        &live_local_base,
        &rel_path,
        is_dir,
        &this_client_id,
    );
    if res.has_remote_updates || res.remote_removed_or_renamed {
        let reason_tag = if res.remote_removed_or_renamed {
            if is_dir {
                "文件夹已删除或已移动"
            } else {
                "文件已删除或已移动"
            }
        } else if is_dir {
            "文件夹内文件已更新或新增"
        } else {
            "文件已更新"
        };
        let detail = if res.message.is_empty() {
            reason_tag.to_string()
        } else {
            format!("{reason_tag}（{}）", res.message)
        };
        append_sync_log(log_channel, "", &format!("冲突原因：{detail}"));
    } else {
        append_sync_log(
            log_channel,
            "",
            &format!("{target_kind_zh}改名冲突查询通过：{rel_path}（无远端冲突）"),
        );
    }
    Ok(res)
}

// ---------------------------------------------------------------------------
// #674 — Multi-device sync journal & overwrite / deletion guard
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncJournalOp {
    pub kind: String, // "ADD" | "MOD" | "RMV"
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncJournalEntry {
    pub timestamp: u64,
    pub device_id: String,
    pub ops: Vec<SyncJournalOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncJournalConflict {
    pub has_conflict: bool,
    pub other_devices: Vec<String>,
    pub conflicting_files: Vec<String>,
    pub latest_remote_ts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncRemovalBatch {
    pub timestamp: u64,
    pub device_id: String,
    pub paths: Vec<String>,
}

pub fn parse_sync_journal(content: &str) -> Vec<SyncJournalEntry> {
    let mut entries: Vec<SyncJournalEntry> = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            if let Some(close_idx) = line.find(']') {
                let kind = line[1..close_idx].trim().to_string();
                let path = line[close_idx + 1..].trim().to_string();
                if matches!(kind.as_str(), "ADD" | "MOD" | "RMV") && !path.is_empty() {
                    if let Some(last) = entries.last_mut() {
                        last.ops.push(SyncJournalOp { kind, path });
                    }
                }
            }
            continue;
        }
        if let Some((ts_str, dev_str)) = line.split_once(':') {
            if let Ok(timestamp) = ts_str.trim().parse::<u64>() {
                let device_id = dev_str.trim().to_string();
                if !device_id.is_empty() {
                    entries.push(SyncJournalEntry {
                        timestamp,
                        device_id,
                        ops: Vec::new(),
                    });
                }
            }
        }
    }
    entries
}

pub fn format_sync_journal_entry(
    timestamp: u64,
    device_id: &str,
    ops: &[SyncJournalOp],
) -> String {
    let mut out = format!("{timestamp}: {device_id}\n");
    for op in ops {
        out.push_str(&format!("[{}]{}\n", op.kind, op.path));
    }
    out
}

fn journal_paths_overlap(a: &str, b: &str) -> bool {
    let na = a.replace('\\', "/");
    let na = na.trim_matches('/');
    let nb = b.replace('\\', "/");
    let nb = nb.trim_matches('/');
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if na == nb {
        return true;
    }
    (na.len() > nb.len() && na.starts_with(nb) && na.as_bytes()[nb.len()] == b'/')
        || (nb.len() > na.len() && nb.starts_with(na) && nb.as_bytes()[na.len()] == b'/')
}

pub fn check_journal_conflict_inner(
    local_journal: &str,
    remote_journal: &str,
    my_device_id: &str,
    pending_paths: &[String],
) -> SyncJournalConflict {
    let local_entries = parse_sync_journal(local_journal);
    let remote_entries = parse_sync_journal(remote_journal);
    let local_last_ts = local_entries.last().map(|e| e.timestamp).unwrap_or(0);
    let latest_remote_ts = remote_entries.last().map(|e| e.timestamp).unwrap_or(0);

    let mut other_devices: Vec<String> = Vec::new();
    let mut conflicting_files: Vec<String> = Vec::new();

    // #743 — Detect unseen entries from other devices BOTH by timestamp AND by
    // set-difference against `local_entries`, so multi-PC clock skew (e.g. PC A
    // running 1 minute ahead of PC B) can never hide PC B's recent edits.
    // #769 — Also match folder prefixes (e.g. pending rename of `同步目录2` vs
    // remote edit of `同步目录2/note.md`).
    for entry in remote_entries.iter().filter(|e| {
        e.device_id != my_device_id
            && (e.timestamp > local_last_ts || !local_entries.contains(e))
    }) {
        if !other_devices.contains(&entry.device_id) {
            other_devices.push(entry.device_id.clone());
        }
        for op in &entry.ops {
            let matches_pending = pending_paths.is_empty()
                || pending_paths
                    .iter()
                    .any(|p| journal_paths_overlap(p, &op.path));
            if matches_pending && !conflicting_files.contains(&op.path) {
                conflicting_files.push(op.path.clone());
            }
        }
    }

    let has_conflict = !other_devices.is_empty()
        && (pending_paths.is_empty() || !conflicting_files.is_empty());

    SyncJournalConflict {
        has_conflict,
        other_devices,
        conflicting_files,
        latest_remote_ts,
    }
}

pub fn extract_remote_removals_inner(
    local_journal: &str,
    remote_journal: &str,
    my_device_id: &str,
) -> Vec<SyncRemovalBatch> {
    let local_entries = parse_sync_journal(local_journal);
    let remote_entries = parse_sync_journal(remote_journal);
    let local_last_ts = local_entries.last().map(|e| e.timestamp).unwrap_or(0);

    // #743 — Use set-difference in addition to timestamp comparison so clock skew
    // never drops remote deletion entries from another device.
    remote_entries
        .into_iter()
        .filter(|e| {
            e.device_id != my_device_id
                && (e.timestamp > local_last_ts || !local_entries.contains(e))
        })
        .filter_map(|e| {
            let paths: Vec<String> = e
                .ops
                .into_iter()
                .filter(|op| op.kind == "RMV")
                .map(|op| op.path)
                .collect();
            if paths.is_empty() {
                None
            } else {
                Some(SyncRemovalBatch {
                    timestamp: e.timestamp,
                    device_id: e.device_id,
                    paths,
                })
            }
        })
        .collect()
}

#[tauri::command]
pub async fn sync_check_journal_conflict(
    local_journal: String,
    remote_journal: String,
    my_device_id: String,
    pending_paths: Vec<String>,
) -> Result<SyncJournalConflict, String> {
    Ok(check_journal_conflict_inner(
        &local_journal,
        &remote_journal,
        &my_device_id,
        &pending_paths,
    ))
}

#[tauri::command]
pub async fn sync_append_journal(
    workspace: String,
    device_id: String,
    ops: Vec<SyncJournalOp>,
) -> Result<String, String> {
    let meta_dir = PathBuf::from(&workspace).join(".solomd");
    std::fs::create_dir_all(&meta_dir).map_err(|e| e.to_string())?;
    let journal_path = meta_dir.join("sync-journal.log");
    let mut existing = std::fs::read_to_string(&journal_path).unwrap_or_default();
    // #743 — Use network-calibrated monotonic clock + Lamport monotonicity so
    // journal timestamps never go backward across clock-skewed devices.
    let last_ts = parse_sync_journal(&existing)
        .last()
        .map(|e| e.timestamp)
        .unwrap_or(0);
    let calibrated_now = now_unix_secs().max(0) as u64;
    let ts = calibrated_now.max(last_ts.saturating_add(1));
    if !existing.is_empty() && !existing.ends_with('\n') {
        existing.push('\n');
    }
    existing.push_str(&format_sync_journal_entry(ts, &device_id, &ops));
    // Keep last 500 lines so the journal stays tiny and fast.
    let lines: Vec<&str> = existing.lines().collect();
    let trimmed = if lines.len() > 500 {
        format!("{}\n", lines[lines.len() - 500..].join("\n"))
    } else {
        existing
    };
    std::fs::write(&journal_path, &trimmed).map_err(|e| e.to_string())?;
    Ok(trimmed)
}

#[tauri::command]
pub async fn sync_extract_remote_removals(
    local_journal: String,
    remote_journal: String,
    my_device_id: String,
) -> Result<Vec<SyncRemovalBatch>, String> {
    Ok(extract_remote_removals_inner(
        &local_journal,
        &remote_journal,
        &my_device_id,
    ))
}

#[cfg(test)]
mod v540_sync_tests {
    use super::*;

    #[test]
    fn tree_order_and_sort_meta_are_syncable_while_other_dot_solomd_files_are_skipped() {
        assert!(should_sync_file(Path::new("/vault/.solomd/order.json")));
        assert!(should_sync_file(Path::new("/vault/.solomd/sort.json")));
        assert!(should_sync_file(Path::new("/vault/.solomd/sync-journal.log")));
        assert!(!should_sync_file(Path::new("/vault/.solomd/session.abc.json")));
        assert!(!should_sync_file(Path::new("/vault/.solomd/agent-runs/1.md")));
        assert!(!should_skip_dir(".solomd"));
        assert!(should_skip_dir(".git"));
    }

    #[test]
    fn sync_journal_detects_other_device_conflict_and_groups_removals() {
        let local = "1700000100: dev-A\n[MOD]notes/a.md\n";
        let remote = concat!(
            "1700000100: dev-A\n[MOD]notes/a.md\n",
            "1700000200: dev-B\n[MOD]notes/a.md\n[RMV]notes/old.md\n",
            "1700000300: dev-B\n[ADD]notes/new.md\n[RMV]notes/trash.md\n",
        );

        let conflict = check_journal_conflict_inner(
            local,
            remote,
            "dev-A",
            &["notes/a.md".to_string()],
        );
        assert!(conflict.has_conflict);
        assert_eq!(conflict.other_devices, vec!["dev-B".to_string()]);
        assert_eq!(conflict.conflicting_files, vec!["notes/a.md".to_string()]);

        let no_conflict = check_journal_conflict_inner(
            local,
            remote,
            "dev-A",
            &["notes/untouched.md".to_string()],
        );
        assert!(!no_conflict.has_conflict);

        let removals = extract_remote_removals_inner(local, remote, "dev-A");
        assert_eq!(removals.len(), 2);
        assert_eq!(removals[0].timestamp, 1700000200);
        assert_eq!(removals[0].paths, vec!["notes/old.md".to_string()]);
        assert_eq!(removals[1].timestamp, 1700000300);
        assert_eq!(removals[1].paths, vec!["notes/trash.md".to_string()]);
    }

    #[test]
    fn resolve_workspace_path_maps_android_saf_paths() {
        assert_eq!(
            resolve_workspace_path("saf:primary:Documents/SoloMD"),
            PathBuf::from("/storage/emulated/0/Documents/SoloMD")
        );
        assert_eq!(
            resolve_workspace_path("saf:primary%3ADocuments%2FNotes"),
            PathBuf::from("/storage/emulated/0/Documents/Notes")
        );
        assert_eq!(
            resolve_workspace_path("saf:primary:"),
            PathBuf::from("/storage/emulated/0")
        );
        assert_eq!(
            resolve_workspace_path("saf:raw:/storage/emulated/0/Vault"),
            PathBuf::from("/storage/emulated/0/Vault")
        );
        assert_eq!(
            resolve_workspace_path("saf:1234-5678:Notes"),
            PathBuf::from("/storage/1234-5678/Notes")
        );
        assert_eq!(
            resolve_workspace_path("/Users/alex/notes"),
            PathBuf::from("/Users/alex/notes")
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_vault_encrypted_round_trip_and_wrong_passphrase_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let dev_a = tmp.path().join("device_a");
        let cloud_drive = tmp.path().join("baidu_netdisk_sync_vault");
        let dev_b = tmp.path().join("device_b");

        std::fs::create_dir_all(dev_a.join(" subfolder")).unwrap();
        std::fs::create_dir_all(&dev_b).unwrap();
        std::fs::write(dev_a.join("hello.md"), "# 太阳雨赞助加密网盘同步\n正文内容").unwrap();
        std::fs::write(dev_a.join(" subfolder/nested.md"), "子目录笔记 123").unwrap();

        // 1. Device A pushes encrypted backup to cloud drive folder
        let push_res = cloud_vault_push_inner(&dev_a, &cloud_drive, "solar-rain-secret").unwrap();
        assert_eq!(push_res.uploaded, 2);
        assert!(cloud_drive.join("solomd-vault.json").exists());
        assert!(cloud_drive.join("hello.md.enc").exists());
        assert!(cloud_drive.join(" subfolder/nested.md.enc").exists());

        // Verify ciphertext on cloud drive does NOT contain plaintext
        let ct = std::fs::read(cloud_drive.join("hello.md.enc")).unwrap();
        assert_eq!(&ct[..4], b"SLMD");
        assert!(!String::from_utf8_lossy(&ct).contains("太阳雨"));

        // 2. Wrong passphrase on Device B must be rejected
        let bad_pull = cloud_vault_pull_inner(&dev_b, &cloud_drive, "wrong-passphrase");
        assert!(bad_pull.is_err());

        // 3. Correct passphrase on Device B decrypts and restores all files
        let pull_res = cloud_vault_pull_inner(&dev_b, &cloud_drive, "solar-rain-secret").unwrap();
        assert_eq!(pull_res.downloaded, 2);
        assert_eq!(
            std::fs::read_to_string(dev_b.join("hello.md")).unwrap(),
            "# 太阳雨赞助加密网盘同步\n正文内容"
        );
        assert_eq!(
            std::fs::read_to_string(dev_b.join(" subfolder/nested.md")).unwrap(),
            "子目录笔记 123"
        );
    }

    #[test]
    fn encrypted_bundle_pack_unpack_round_trip_and_wrong_passphrase_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let dev_a = tmp.path().join("dev_a");
        let dev_b = tmp.path().join("dev_b");

        std::fs::create_dir_all(dev_a.join("notes")).unwrap();
        std::fs::create_dir_all(&dev_b).unwrap();
        std::fs::write(dev_a.join("index.md"), "# 开放平台直连加密包").unwrap();
        std::fs::write(dev_a.join("notes/secret.md"), "高度机密笔记内容").unwrap();

        let (bundle, count) = pack_encrypted_vault_bundle(&dev_a, "tyysoft-pass-300").unwrap();
        assert_eq!(count, 2);
        assert_eq!(&bundle[..5], b"SLMB\x01");
        // Neither filenames nor plaintext should appear in the encrypted bundle
        let lossy = String::from_utf8_lossy(&bundle);
        assert!(!lossy.contains("高度机密笔记内容"));
        assert!(!lossy.contains("secret.md"));

        assert!(unpack_encrypted_vault_bundle(&dev_b, &bundle, "wrong-pass").is_err());

        let extracted = unpack_encrypted_vault_bundle(&dev_b, &bundle, "tyysoft-pass-300").unwrap();
        assert_eq!(extracted, 2);
        assert_eq!(
            std::fs::read_to_string(dev_b.join("index.md")).unwrap(),
            "# 开放平台直连加密包"
        );
        assert_eq!(
            std::fs::read_to_string(dev_b.join("notes/secret.md")).unwrap(),
            "高度机密笔记内容"
        );
    }

    #[test]
    fn extract_access_token_from_url_json_and_raw() {
        assert_eq!(
            extract_access_token("https://openapi.baidu.com/oauth/2.0/login_success#expires_in=2592000&access_token=24.9a8b7c.2592000.123-456&session_secret=zzz"),
            "24.9a8b7c.2592000.123-456"
        );
        assert_eq!(
            extract_access_token(r#"{"access_token": "24.json_tok_123", "expires_in": 3600}"#),
            "24.json_tok_123"
        );
        assert_eq!(extract_access_token("  24.plain_token_xyz  "), "24.plain_token_xyz");
    }

    #[test]
    fn dedicated_workspace_dir_and_categorized_folder_sync_with_versioning() {
        let tmp = tempfile::tempdir().unwrap();
        let ws_a = tmp.path().join("dev_a").join("MyKnowledgeBase");
        let cloud_root = tmp.path().join("BaiduNetdisk");
        let ws_b = tmp.path().join("dev_b").join("MyKnowledgeBase");

        std::fs::create_dir_all(ws_a.join("后端架构")).unwrap();
        std::fs::create_dir_all(&ws_b).unwrap();
        std::fs::write(ws_a.join("loose.md"), "# 根目录笔记 v1").unwrap();
        std::fs::write(ws_a.join("cover.png"), b"\x89PNG-fake-image").unwrap();
        std::fs::write(ws_a.join("后端架构/微服务.md"), "# 微服务设计 v1").unwrap();

        // Push with dedicated workspace subdir (`BaiduNetdisk/MyKnowledgeBase`), plaintext mode, and loose file categorization
        let res1 = cloud_vault_push_options_inner(&ws_a, &cloud_root, "", false, true, true, 5).unwrap();
        assert_eq!(res1.uploaded, 3);
        let dedicated = cloud_root.join("MyKnowledgeBase");
        assert!(dedicated.join("笔记文档/loose.md").exists());
        assert!(dedicated.join("图片素材/cover.png").exists());
        assert!(dedicated.join("后端架构/微服务.md").exists());

        // Modify file and push again -> creates version snapshot
        std::fs::write(ws_a.join("loose.md"), "# 根目录笔记 v2\n新增第二行").unwrap();
        cloud_vault_push_options_inner(&ws_a, &cloud_root, "", false, true, true, 5).unwrap();

        let versions = list_local_version_snapshots(&ws_a, "loose.md").unwrap();
        assert_eq!(versions.len(), 2);

        // Diff between v1 snapshot and current v2 working copy
        let v1_bytes = read_local_version_snapshots_for_test(&ws_a, "loose.md", &versions[1].id);
        let diff = compute_snapshot_diff(
            &String::from_utf8_lossy(&v1_bytes),
            "# 根目录笔记 v2\n新增第二行",
            &versions[1].id,
        );
        assert!(diff.unified.contains("-# 根目录笔记 v1"));
        assert!(diff.unified.contains("+# 根目录笔记 v2"));

        // Pull into ws_b -> restores original paths (`loose.md` at root, `后端架构/微服务.md` in subfolder)
        let pull_res = cloud_vault_pull_options_inner(&ws_b, &cloud_root, "", false, true, true, 5).unwrap();
        assert_eq!(pull_res.downloaded, 3);
        assert_eq!(
            std::fs::read_to_string(ws_b.join("loose.md")).unwrap(),
            "# 根目录笔记 v2\n新增第二行"
        );
        assert_eq!(
            std::fs::read_to_string(ws_b.join("后端架构/微服务.md")).unwrap(),
            "# 微服务设计 v1"
        );
        // Version snapshots also synced to ws_b!
        let versions_b = list_local_version_snapshots(&ws_b, "loose.md").unwrap();
        assert_eq!(versions_b.len(), 2);
    }

    #[test]
    fn multi_device_concurrent_edits_never_lose_data_or_version_history() {
        let tmp = tempfile::tempdir().unwrap();
        let dev_a = tmp.path().join("dev_a").join("Notes");
        let dev_b = tmp.path().join("dev_b").join("Notes");
        let cloud = tmp.path().join("CloudVault");

        std::fs::create_dir_all(&dev_a).unwrap();
        std::fs::create_dir_all(&dev_b).unwrap();

        // 1. Initial baseline v1 on Device A -> Push to Cloud -> Pull on Device B
        std::fs::write(dev_a.join("shared.md"), "# 共享笔记 v1 (基线)").unwrap();
        std::fs::write(dev_a.join("only_a_updates.md"), "A 文件 v1").unwrap();
        std::fs::write(dev_a.join("only_b_updates.md"), "B 文件 v1").unwrap();
        cloud_vault_push_options_inner(&dev_a, &cloud, "", false, true, true, 10).unwrap();
        cloud_vault_pull_options_inner(&dev_b, &cloud, "", false, true, true, 10).unwrap();

        // 2. Device A updates `only_a_updates.md` -> v2 and `shared.md` -> v2_from_A, then pushes to Cloud
        std::fs::write(dev_a.join("only_a_updates.md"), "A 文件 v2 (设备A已更新)").unwrap();
        std::fs::write(dev_a.join("shared.md"), "# 共享笔记 v2_from_A (设备A修改)").unwrap();
        cloud_vault_push_options_inner(&dev_a, &cloud, "", false, true, true, 10).unwrap();

        // 3. Meanwhile, Device B (without pulling first!):
        //    - did NOT touch `only_a_updates.md` (still v1)
        //    - edited `only_b_updates.md` -> v2 (which A did NOT touch on Cloud!)
        //    - concurrently edited `shared.md` -> v2_from_B!
        std::fs::write(dev_b.join("only_b_updates.md"), "B 文件 v2 (设备B本地未同步修改)").unwrap();
        std::fs::write(dev_b.join("shared.md"), "# 共享笔记 v2_from_B (设备B并发修改)").unwrap();

        // When Device B pulls from Cloud:
        // - `only_a_updates.md` was untouched on B (matches B's base_sha), so it fast-forwards cleanly to v2 without conflict copy.
        // - `only_b_updates.md` was untouched on Cloud (matches B's base_sha), so B's newer local edit is preserved untouched!
        // - `shared.md` was modified on BOTH A and B since base v1 -> creates a side-by-side conflict copy for B's edit
        //   AND records B's edit in `.solomd-sync/versions/` before updating `shared.md` to A's cloud version!
        cloud_vault_pull_options_inner(&dev_b, &cloud, "", false, true, true, 10).unwrap();

        assert_eq!(
            std::fs::read_to_string(dev_b.join("only_a_updates.md")).unwrap(),
            "A 文件 v2 (设备A已更新)"
        );
        assert_eq!(
            std::fs::read_to_string(dev_b.join("only_b_updates.md")).unwrap(),
            "B 文件 v2 (设备B本地未同步修改)"
        );
        assert_eq!(
            std::fs::read_to_string(dev_b.join("shared.md")).unwrap(),
            "# 共享笔记 v2_from_A (设备A修改)"
        );

        // Verify a side-by-side conflict copy file `shared (冲突副本 ...).md` was created on Device B with B's content!
        let conflict_files: Vec<_> = std::fs::read_dir(&dev_b)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("shared (冲突副本 ")
            })
            .collect();
        assert_eq!(conflict_files.len(), 1);
        assert_eq!(
            std::fs::read_to_string(conflict_files[0].path()).unwrap(),
            "# 共享笔记 v2_from_B (设备B并发修改)"
        );

        // Verify `.solomd-sync/versions/` on Device B contains ALL 3 versions (v1, v2_from_A, v2_from_B)
        // with union-merged `index.json`!
        let versions_on_b = list_local_version_snapshots(&dev_b, "shared.md").unwrap();
        assert_eq!(versions_on_b.len(), 3);
    }

    fn read_local_version_snapshots_for_test(ws: &Path, rel: &str, id: &str) -> Vec<u8> {
        read_local_version_snapshot(ws, rel, id).unwrap()
    }

    #[test]
    fn cloudflare_r2_credentials_and_sigv4_signing_work() {
        // 1. Bare Cloudflare Account ID expands to `https://<account_id>.r2.cloudflarestorage.com`
        let creds = R2Credentials::parse(
            r#"{
                "endpoint": "acc1234567890abcdef",
                "bucket": "solomd-notes",
                "access_key_id": "AKIAIOSFODNN7EXAMPLE",
                "secret_access_key": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
            }"#,
        )
        .unwrap();
        assert_eq!(creds.endpoint, "https://acc1234567890abcdef.r2.cloudflarestorage.com");
        assert_eq!(creds.host(), "acc1234567890abcdef.r2.cloudflarestorage.com");
        assert_eq!(creds.bucket, "solomd-notes");
        assert_eq!(creds.region, "auto");

        // 2. RFC 4231 Test Case 2 for HMAC-SHA256 ("Jefe", "what do ya want for nothing?")
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let mac_hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            mac_hex,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // 3. Civil UTC date formatting for AWS SigV4 (2023-05-24T00:00:00Z = 1684886400)
        let (date_stamp, amz_date) = format_amz_date(1_684_886_400);
        assert_eq!(date_stamp, "20230524");
        assert_eq!(amz_date, "20230524T000000Z");

        // 4. SigV4 Authorization header format
        let (auth, _, payload_hash) =
            build_s3_sigv4_headers(&creds, "PUT", "/solomd-notes/Notes/hello.md", b"# Hello R2");
        assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/"));
        assert!(auth.contains("/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature="));
        assert_eq!(payload_hash.len(), 64);
    }

    #[test]
    fn keyless_quick_auth_urls_built_for_all_oauth_providers() {
        for (prov, expected_host) in [
            ("baidu", "openapi.baidu.com"),
            ("alipan", "openapi.alipan.com"),
            ("onedrive", "login.microsoftonline.com"),
            ("dropbox", "www.dropbox.com"),
            ("gdrive", "accounts.google.com"),
        ] {
            let info = cloud_api_build_quick_auth_url(prov.to_string(), None).unwrap();
            assert!(
                info.auth_url.contains(expected_host),
                "provider {prov} url: {}",
                info.auth_url
            );
        }
    }

    #[test]
    fn toggling_encryption_and_deleting_remote_workspace_dir_reuploads_encrypted_files() {
        // RFC 1321 MD5 test vectors for Baidu xpan block_list
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");

        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("MyNotes");
        let cloud_root = tmp.path().join("apps").join("SoloMD");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&cloud_root).unwrap();
        std::fs::write(ws.join("secret.md"), "# 机密笔记\n不可明文外泄").unwrap();

        // 1. Initial sync without encryption -> writes plaintext `笔记文档/secret.md`
        let res_plain = cloud_vault_push_options_inner(&ws, &cloud_root, "", false, true, true, 5).unwrap();
        assert_eq!(res_plain.uploaded, 1);
        let ws_cloud = cloud_root.join("MyNotes");
        assert!(ws_cloud.join("笔记文档/secret.md").is_file());

        // 2. Enable encryption WITHOUT modifying local file -> MUST re-upload as `.md.enc` and remove plaintext `.md`!
        let res_enc = cloud_vault_push_options_inner(&ws, &cloud_root, "my-strong-pass", true, true, true, 5).unwrap();
        assert_eq!(res_enc.uploaded, 1);
        assert!(ws_cloud.join("笔记文档/secret.md.enc").is_file());
        assert!(!ws_cloud.join("笔记文档/secret.md").exists());

        // 3. User deletes the workspace folder on cloud drive (`apps/SoloMD/MyNotes`), keeping `apps/SoloMD`,
        //    and re-syncs with encryption enabled -> MUST recreate folder and upload `.md.enc` cleanly!
        std::fs::remove_dir_all(&ws_cloud).unwrap();
        assert!(cloud_root.is_dir());
        let res_resync = cloud_vault_push_options_inner(&ws, &cloud_root, "my-strong-pass", true, true, true, 5).unwrap();
        assert_eq!(res_resync.uploaded, 1);
        assert!(ws_cloud.join("笔记文档/secret.md.enc").is_file());
        let ct = std::fs::read(ws_cloud.join("笔记文档/secret.md.enc")).unwrap();
        assert_eq!(&ct[..4], b"SLMD");
    }

    #[test]
    fn sync_diff_conflict_counts_removed_and_added_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        std::fs::write(ws.join("note.md"), "line1\nremoved_line_a\nremoved_line_b\n").unwrap();
        std::fs::write(
            ws.join("note (冲突副本 dev 100_abc123).md"),
            "line1\nadded_line_x\n",
        )
        .unwrap();

        let res = tauri::async_runtime::block_on(sync_diff_conflict(
            ws.to_string_lossy().to_string(),
            "note.md".to_string(),
            "note (冲突副本 dev 100_abc123).md".to_string(),
        ))
        .unwrap();
        assert_eq!(res.added_lines, 1);
        assert_eq!(res.removed_lines, 2);
    }

    #[test]
    fn issue_700_push_after_remote_edit_does_not_poison_local_base_and_subsequent_pull_downloads_update() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_b = tmp.path().join("pc_b").join("MyVault");
        std::fs::create_dir_all(&pc_b).unwrap();

        // Initial synced state on PC-B: both `shared.md` (v1) and `other.md` (v1) are on disk.
        std::fs::write(pc_b.join("shared.md"), "v1 from A").unwrap();
        std::fs::write(pc_b.join("other.md"), "other v2 from B").unwrap();

        let sha_shared_v1 = sha256_hex(b"v1 from A");
        let sha_shared_v2 = sha256_hex(b"v2 updated on A");
        let sha_other_v1 = sha256_hex(b"other v1");
        let sha_other_v2 = sha256_hex(b"other v2 from B");
        let sha_only_a = sha256_hex(b"brand new on A");

        let make_entry = |rel: &str, sha: &str| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: format!("笔记文档/{rel}.enc"),
            sha256: sha.to_string(),
            size: 16,
            updated_at: 100,
            encrypted: true,
            client_id: None,
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // PC-B's previous local_base before pushing:
        let mut local_base = SyncFolderManifest::default();
        local_base.files.insert("shared.md".into(), make_entry("shared.md", &sha_shared_v1));
        local_base.files.insert("other.md".into(), make_entry("other.md", &sha_other_v1));

        // Remote manifest after PC-B pushes `other.md` (v2) while preserving PC-A's newer `shared.md` (v2)
        // and PC-A's newly created `only_on_a.md`:
        let mut remote_manifest = SyncFolderManifest::default();
        remote_manifest.files.insert("shared.md".into(), make_entry("shared.md", &sha_shared_v2));
        remote_manifest.files.insert("other.md".into(), make_entry("other.md", &sha_other_v2));
        remote_manifest.files.insert("only_on_a.md".into(), make_entry("only_on_a.md", &sha_only_a));

        let mut uploaded_rels = HashSet::new();
        uploaded_rels.insert("other.md".into());
        write_local_base_manifest_after_push(&pc_b, &remote_manifest, Some(&local_base), &uploaded_rels);

        let updated_base = read_local_base_manifest(&pc_b).unwrap();
        // 1. `other.md` was uploaded from PC-B and matches disk -> promoted to v2.
        assert_eq!(
            updated_base.files.get("other.md").map(|e| e.sha256.as_str()),
            Some(sha_other_v2.as_str())
        );
        // 2. `shared.md` on disk is still v1 while remote is v2 -> MUST stay v1 in local_base
        //    so the subsequent pull sees `base_sha (v1) != remote_sha (v2)` and downloads v2! (#700)
        assert_eq!(
            updated_base.files.get("shared.md").map(|e| e.sha256.as_str()),
            Some(sha_shared_v1.as_str())
        );
        // 3. `only_on_a.md` does not exist on PC-B yet -> MUST NOT be added to local_base
        //    so a future push on PC-B won't misclassify it as "deleted locally".
        assert!(!updated_base.files.contains_key("only_on_a.md"));
    }

    #[test]
    fn issue_706_and_707_conflict_error_and_uuid_log_pruning() {
        let msg = format_push_conflict_error(&["a.md".into(), "b.md".into()], 1);
        assert!(msg.contains("a.md、b.md"));
        assert!(msg.contains("已阻止覆盖云端较新版本"));
        assert!(msg.contains("其余 1 个无冲突文件已正常上传"));

        let tmp = tempfile::tempdir().unwrap();
        let old_new_fmt = tmp.path().join("solomd(12345678)_sync_2025-01-01.log");
        let fresh_new_fmt = tmp.path().join("solomd(12345678)_sync_2026-11-25.log");
        let old_unified_fmt = tmp.path().join("solomd(12345678)_2025-01-01.log");
        let fresh_unified_fmt = tmp.path().join("solomd(12345678)_2026-11-25.log");
        let old_legacy = tmp.path().join("sync-2025-01-01.log");
        std::fs::write(&old_new_fmt, "old").unwrap();
        std::fs::write(&fresh_new_fmt, "fresh").unwrap();
        std::fs::write(&old_unified_fmt, "old").unwrap();
        std::fs::write(&fresh_unified_fmt, "fresh").unwrap();
        std::fs::write(&old_legacy, "old").unwrap();

        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 26).unwrap();
        prune_old_sync_logs(tmp.path(), today);
        assert!(!old_new_fmt.exists());
        assert!(!old_unified_fmt.exists());
        assert!(!old_legacy.exists());
        assert!(fresh_new_fmt.exists());
        assert!(fresh_unified_fmt.exists());

        // #824 — Unified log filename omits `_sync_` and formats local vs sync tags cleanly
        assert_eq!(
            format_daily_log_filename("a9469acd", "2026-12-08"),
            "solomd(a9469acd)_2026-12-08.log"
        );
        assert_eq!(
            format_app_log_line("2026-12-08 08:02:00", "a9469acd", "local", "", "SoloMD开始启动"),
            "[2026-12-08 08:02:00] [a9469acd] [local] SoloMD开始启动"
        );
        assert_eq!(
            format_app_log_line("2026-12-08 08:02:02", "a9469acd", "cloud_api", "push", "开始同步"),
            "[2026-12-08 08:02:02] [a9469acd] [cloud_api/push] 开始同步"
        );
    }

    #[test]
    fn issue_731_parse_propfind_xml_nutstore_and_nextcloud() {
        // Nutstore (坚果云) emits `<d:response>` without attributes — the old
        // parser matched `response>` inside the opening tag and returned empty!
        let nutstore_xml = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/SoloMD/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>/dav/SoloMD/hello.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
  <d:response><d:href>/dav/SoloMD/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop></d:propstat></d:response>
</d:multistatus>"#;
        let entries = parse_propfind_xml(nutstore_xml);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0], ("/dav/SoloMD/".into(), true));
        assert_eq!(entries[1], ("/dav/SoloMD/hello.md".into(), false));
        assert_eq!(entries[2], ("/dav/SoloMD/sub/".into(), true));

        // Nextcloud / Apache style with attributes and uppercase `D:` prefix
        let nextcloud_xml = r#"<D:multistatus xmlns:D="DAV:">
  <D:response xmlns:lp1="DAV:"><D:href>/remote.php/dav/files/u/SoloMD/a.md</D:href><D:propstat><D:prop><lp1:resourcetype/></D:prop></D:propstat></D:response>
</D:multistatus>"#;
        let nc = parse_propfind_xml(nextcloud_xml);
        assert_eq!(nc, vec![("/remote.php/dav/files/u/SoloMD/a.md".into(), false)]);
    }

    #[test]
    fn issue_744_pull_cleans_unmodified_remotely_moved_files_and_preserves_local_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let dir_old = ws.join("01 测试文件夹");
        let dir_new = dir_old.join("06 杂项测试");
        std::fs::create_dir_all(&dir_new).unwrap();

        let moved_bytes = b"# Moved note\n";
        let edited_bytes_v1 = b"# Originally synced\n";
        let edited_bytes_v2 = b"# Locally edited on PC-B!\n";
        std::fs::write(dir_old.join("moved.md"), moved_bytes).unwrap();
        std::fs::write(dir_new.join("moved.md"), moved_bytes).unwrap();
        std::fs::write(dir_old.join("edited_locally.md"), edited_bytes_v2).unwrap();

        let mut base = SyncFolderManifest::default();
        base.files.insert(
            "01 测试文件夹/moved.md".into(),
            SyncFileManifestEntry {
                local_rel: "01 测试文件夹/moved.md".into(),
                remote_rel: "01 测试文件夹/moved.md".into(),
                sha256: sha256_hex(moved_bytes),
                size: moved_bytes.len() as u64,
                updated_at: 100,
                encrypted: false,
                client_id: None,
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        base.files.insert(
            "01 测试文件夹/edited_locally.md".into(),
            SyncFileManifestEntry {
                local_rel: "01 测试文件夹/edited_locally.md".into(),
                remote_rel: "01 测试文件夹/edited_locally.md".into(),
                sha256: sha256_hex(edited_bytes_v1),
                size: edited_bytes_v1.len() as u64,
                updated_at: 100,
                encrypted: false,
                client_id: None,
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        // Remote manifest after PC-A moved `moved.md` into `06 杂项测试/` and deleted `edited_locally.md`
        let mut remote = SyncFolderManifest::default();
        remote.files.insert(
            "01 测试文件夹/06 杂项测试/moved.md".into(),
            SyncFileManifestEntry {
                local_rel: "01 测试文件夹/06 杂项测试/moved.md".into(),
                remote_rel: "01 测试文件夹/06 杂项测试/moved.md".into(),
                sha256: sha256_hex(moved_bytes),
                size: moved_bytes.len() as u64,
                updated_at: 200,
                encrypted: false,
                client_id: None,
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        let removed = cleanup_remotely_deleted_local_files(ws, &remote, Some(&base), 5, "cloud_api");
        assert_eq!(removed, 1, "unmodified stale file at old path must be removed");
        assert!(!dir_old.join("moved.md").exists(), "old moved.md must be deleted");
        assert!(dir_new.join("moved.md").exists(), "new moved.md must remain");
        assert!(
            dir_old.join("edited_locally.md").exists(),
            "locally modified file must NOT be deleted silently"
        );

        let mut matched = HashSet::new();
        matched.insert("01 测试文件夹/06 杂项测试/moved.md".into());
        write_local_base_manifest_after_pull(ws, &remote, Some(&base), &matched);
        let next_base = read_local_base_manifest(ws).unwrap();
        assert!(!next_base.files.contains_key("01 测试文件夹/moved.md"));
        assert!(next_base.files.contains_key("01 测试文件夹/06 杂项测试/moved.md"));
    }

    #[test]
    fn issue_743_http_date_calibration_and_clock_skew_journal_conflict_detection() {
        // RFC 7231 HTTP Date header parsing
        let unix = parse_http_date_to_unix_secs("Sun, 29 Nov 2026 07:05:54 GMT").unwrap();
        assert!(unix > 1_790_000_000 && unix < 1_800_000_000);
        assert!(parse_http_date_to_unix_secs("not-a-date").is_none());

        // PC-A's clock is 60s ahead of PC-B:
        // PC-A wrote at ts=1060, then PC-B modified `note.md` 30s later at ts=1030 (< 1060!).
        // Set-difference conflict check MUST still catch PC-B's unseen entry!
        let local_journal = "1060: device-A\n[MOD]note.md\n";
        let remote_journal = "1060: device-A\n[MOD]note.md\n1030: device-B\n[MOD]note.md\n";
        let conflict = check_journal_conflict_inner(
            local_journal,
            remote_journal,
            "device-A",
            &["note.md".into()],
        );
        assert!(conflict.has_conflict, "clock-skewed edit from device-B must be detected");
        assert_eq!(conflict.other_devices, vec!["device-B"]);
        assert_eq!(conflict.conflicting_files, vec!["note.md"]);

        // Same for clock-skewed remote removals
        let remote_rmv = "1060: device-A\n[MOD]note.md\n1030: device-B\n[RMV]old.md\n";
        let removals = extract_remote_removals_inner(local_journal, remote_rmv, "device-A");
        assert_eq!(removals.len(), 1);
        assert_eq!(removals[0].paths, vec!["old.md"]);
    }

    #[test]
    fn issue_752_rapid_save_during_push_updates_local_base_and_same_replica_never_self_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        // Reproduce #752:
        // Push #1 uploaded V8 of `note.md`. Before Push #1 finished writing `manifest.json`,
        // the user edited & saved V9 on disk.
        let sha_v7 = sha256_hex(b"version 7");
        let sha_v8 = sha256_hex(b"version 8");
        std::fs::write(ws.join("note.md"), b"version 9").unwrap();

        let cid_a = get_or_create_workspace_client_id(ws);
        assert_eq!(cid_a, get_or_create_workspace_client_id(ws), "client_id must persist");

        let mut old_base = SyncFolderManifest::default();
        old_base.files.insert(
            "note.md".into(),
            SyncFileManifestEntry {
                local_rel: "note.md".into(),
                remote_rel: "note.md.enc".into(),
                sha256: sha_v7.clone(),
                size: 9,
                updated_at: 100,
                encrypted: true,
                client_id: Some(cid_a.clone()),
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        let remote_v8_entry = SyncFileManifestEntry {
            local_rel: "note.md".into(),
            remote_rel: "note.md.enc".into(),
            sha256: sha_v8.clone(),
            size: 9,
            updated_at: 200,
            encrypted: true,
            client_id: Some(cid_a.clone()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };
        let mut remote_manifest = SyncFolderManifest::default();
        remote_manifest.files.insert("note.md".into(), remote_v8_entry.clone());

        let mut uploaded_rels = HashSet::new();
        uploaded_rels.insert("note.md".into());
        write_local_base_manifest_after_push(ws, &remote_manifest, Some(&old_base), &uploaded_rels);

        // 1. Even though disk already holds V9, `local_base` MUST advance to V8 because
        //    Push #1 itself uploaded V8!
        let new_base = read_local_base_manifest(ws).unwrap();
        assert_eq!(
            new_base.files.get("note.md").map(|e| e.sha256.as_str()),
            Some(sha_v8.as_str())
        );

        // 2. Even if `local_base` were somehow still V7 (e.g. stale CDN manifest),
        //    same replica (`cid_a`) must NOT self-conflict, whereas another replica (`ws_other`) MUST conflict!
        assert!(
            !is_concurrent_remote_conflict(&remote_v8_entry, "note.md.enc", true, Some(&sha_v7), true, &cid_a),
            "same workspace replica must never self-conflict"
        );
        assert!(
            is_concurrent_remote_conflict(&remote_v8_entry, "note.md.enc", true, Some(&sha_v7), true, "ws_other_pc"),
            "different workspace replica must still trigger overwrite protection"
        );
    }

    #[test]
    fn issue_792_dual_create_same_name_conflict_protection() {
        let remote_by_a = SyncFileManifestEntry {
            local_rel: "02 同步目录2/同步测试文件_2-5.md".into(),
            remote_rel: "02 同步目录2/同步测试文件_2-5.md".into(),
            sha256: sha256_hex(b"created on PC A"),
            size: 15,
            updated_at: 1_796_374_546,
            encrypted: false,
            client_id: Some("ws_computer_a".into()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // 1. PC B already has a local baseline (lacking this new file -> base_sha = None)
        //    and independently created the same path (even with skewed local clock): MUST conflict!
        assert!(
            is_concurrent_remote_conflict(
                &remote_by_a,
                "02 同步目录2/同步测试文件_2-5.md",
                false,
                None,
                true,
                "ws_computer_b",
            ),
            "add/add conflict on established replica must block push (#792)"
        );

        // 2. Brand-new PC B (no local baseline yet, has_local_base = false) colliding with
        //    PC A's tagged remote file: MUST also conflict!
        assert!(
            is_concurrent_remote_conflict(
                &remote_by_a,
                "02 同步目录2/同步测试文件_2-5.md",
                false,
                None,
                false,
                "ws_computer_b",
            ),
            "add/add conflict on new replica against another client's remote file must block push (#792)"
        );

        // 3. Same PC A re-pushing after losing local_base: must NOT self-conflict.
        assert!(
            !is_concurrent_remote_conflict(
                &remote_by_a,
                "02 同步目录2/同步测试文件_2-5.md",
                false,
                None,
                true,
                "ws_computer_a",
            ),
            "same workspace replica must never self-conflict on add/add check"
        );

        // 4. Legacy single-device upgrade (no local baseline AND no remote client_id): must NOT false-block.
        let legacy_remote = SyncFileManifestEntry {
            client_id: None,
            ..remote_by_a.clone()
        };
        assert!(
            !is_concurrent_remote_conflict(
                &legacy_remote,
                "02 同步目录2/同步测试文件_2-5.md",
                false,
                None,
                false,
                "ws_computer_a",
            ),
            "legacy single-device manifest without client_id or baseline should still allow migration push"
        );
        // However, if this PC ALREADY has a local baseline lacking the file, even an untagged
        // remote file was created by another device and MUST conflict!
        assert!(
            is_concurrent_remote_conflict(
                &legacy_remote,
                "02 同步目录2/同步测试文件_2-5.md",
                false,
                None,
                true,
                "ws_computer_b",
            ),
            "established baseline lacking file must block overwrite even against untagged remote entry"
        );
    }

    #[test]
    fn issue_750_baidu_manifest_metadata_cache_and_timing_breakdown_log() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        let meta_v1 = BaiduRemoteFileMeta {
            remote_path: "/apps/SoloMD/Vault/.solomd-sync/manifest.json".into(),
            fs_id: 123456,
            md5: "abc123md5".into(),
            size: 176_585,
            server_mtime: 1_795_999_675,
        };
        let mut manifest = SyncFolderManifest::default();
        manifest.files.insert(
            "a.md".into(),
            SyncFileManifestEntry {
                local_rel: "a.md".into(),
                remote_rel: "a.md.enc".into(),
                sha256: sha256_hex(b"hello"),
                size: 5,
                updated_at: 100,
                encrypted: true,
                client_id: None,
                rev: 0,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        // Cache hit on exact metadata match, cache miss if md5 or mtime changes
        write_baidu_manifest_cache(ws, meta_v1.clone(), &manifest);
        assert!(read_baidu_manifest_cache(ws, &meta_v1).is_some());

        let mut meta_v2 = meta_v1.clone();
        meta_v2.md5 = "def456md5".into();
        assert!(read_baidu_manifest_cache(ws, &meta_v2).is_none());

        // Timing log includes download vs parse breakdown
        let miss_report = BaiduManifestFetchReport {
            manifest: Some(manifest.clone()),
            list_ms: 0,
            filemetas_ms: 420,
            download_ms: 1180,
            parse_ms: 12,
            bytes_len: 176_585,
            cache_hit: false,
        };
        let miss_line = format_baidu_manifest_timing_log("[2/4]", &miss_report, 1612);
        assert!(miss_line.contains("查元信息 0ms"));
        assert!(miss_line.contains("取直链 420ms"));
        assert!(miss_line.contains("下载 172KB 1180ms"));
        assert!(miss_line.contains("解析 12ms"));

        let hit_report = BaiduManifestFetchReport {
            manifest: Some(manifest),
            list_ms: 0,
            filemetas_ms: 0,
            download_ms: 0,
            parse_ms: 1,
            bytes_len: 176_585,
            cache_hit: true,
        };
        let hit_line = format_baidu_manifest_timing_log("[2/4]", &hit_report, 1);
        assert!(hit_line.contains("命中元数据缓存"));

        invalidate_baidu_manifest_cache(ws);
        assert!(read_baidu_manifest_cache(ws, &meta_v1).is_none());
    }

    #[test]
    fn issue_760_remote_pull_allows_solomd_tree_meta_and_syncs_recursive_dirs() {
        // 1. `.solomd/order.json` & `.solomd/sort.json` (plain or `.enc`) must NOT be skipped on pull
        assert!(!should_skip_remote_file_rel(".solomd/order.json", "order.json"));
        assert!(!should_skip_remote_file_rel(".solomd/order.json.enc", "order.json.enc"));
        assert!(!should_skip_remote_file_rel(".solomd/sort.json", "sort.json"));
        assert!(!should_skip_remote_file_rel(".solomd/sort.json.enc", "sort.json.enc"));
        assert!(!should_skip_remote_file_rel(".solomd/sync-journal.log.enc", "sync-journal.log.enc"));
        assert!(!should_skip_remote_file_rel("01 笔记/子目录/test.md.enc", "test.md.enc"));

        // Arbitrary hidden files, `.solomd-sync/`, `.git/`, and non-allowlisted `.solomd/` files stay skipped
        assert!(should_skip_remote_file_rel(".solomd/local-only.json", "local-only.json"));
        assert!(should_skip_remote_file_rel(".solomd-sync/manifest.json", "manifest.json"));
        assert!(should_skip_remote_file_rel(".git/config", "config"));
        assert!(should_skip_remote_file_rel(".DS_Store", ".DS_Store"));

        // 2. Full recursive directory tree sync (1st-level + nested empty subdirectories + deletions)
        let tmp_a = tempfile::tempdir().unwrap();
        let tmp_b = tempfile::tempdir().unwrap();
        let pc_a = tmp_a.path();
        let pc_b = tmp_b.path();

        std::fs::create_dir_all(pc_a.join("01 一级目录/01-1 空子目录/深层子目录")).unwrap();
        std::fs::create_dir_all(pc_a.join("02 空一级目录")).unwrap();
        std::fs::create_dir_all(pc_a.join(".solomd")).unwrap();
        std::fs::create_dir_all(pc_a.join(".git")).unwrap();
        std::fs::write(pc_a.join("01 一级目录/note.md"), b"# hi").unwrap();

        let mut dirs_a = Vec::new();
        collect_local_dirs(pc_a, pc_a, &mut dirs_a);
        let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
            &dirs_a,
            &BTreeMap::new(),
            &[],
            &BTreeMap::new(),
            false,
            None,
        );
        assert!(deleted_dirs.is_empty());
        assert!(merged_dirs.contains(&"01 一级目录".to_string()));
        assert!(merged_dirs.contains(&"01 一级目录/01-1 空子目录".to_string()));
        assert!(merged_dirs.contains(&"01 一级目录/01-1 空子目录/深层子目录".to_string()));
        assert!(merged_dirs.contains(&"02 空一级目录".to_string()));
        assert!(!merged_dirs.iter().any(|d| d.starts_with('.')));

        let remote_m1 = SyncFolderManifest {
            version: 1,
            workspace_name: "Vault".into(),
            updated_at: 100,
            encrypted: false,
            vault_crypto: None,
            files: BTreeMap::new(),
            dirs: merged_dirs.clone(),
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: None,
        };
        let (created, removed) = sync_local_dirs_from_manifest(pc_b, &remote_m1, None, "cloud_api");
        assert!(created >= 2);
        assert_eq!(removed, 0);
        assert!(pc_b.join("01 一级目录/01-1 空子目录/深层子目录").is_dir());
        assert!(pc_b.join("02 空一级目录").is_dir());

        // PC A deletes `02 空一级目录` and pushes; PC B pulls and prunes the now-deleted empty dir
        let dirs_a2: Vec<String> = merged_dirs
            .iter()
            .filter(|d| d.as_str() != "02 空一级目录")
            .cloned()
            .collect();
        let (merged_dirs2, deleted_dirs2) = merge_synced_dirs_for_push(
            &dirs_a2,
            &BTreeMap::new(),
            &remote_m1.dirs,
            &remote_m1.dir_tombstones,
            true,
            Some(&remote_m1),
        );
        assert_eq!(deleted_dirs2, vec!["02 空一级目录".to_string()]);
        assert!(!merged_dirs2.contains(&"02 空一级目录".to_string()));

        let remote_m2 = SyncFolderManifest {
            dirs: merged_dirs2,
            ..remote_m1.clone()
        };
        let (_, removed2) = sync_local_dirs_from_manifest(pc_b, &remote_m2, Some(&remote_m1), "cloud_api");
        assert_eq!(removed2, 1);
        assert!(!pc_b.join("02 空一级目录").exists());
        assert!(pc_b.join("01 一级目录/01-1 空子目录/深层子目录").is_dir());
    }

    #[test]
    fn issue_758_761_local_hash_cache_and_upload_timing_breakdown() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let file = ws.join("note.md");
        std::fs::write(&file, b"initial content").unwrap();

        let mut cache = LocalHashCache::default();
        let (sha1, size1, hit1, bytes1) = compute_file_sha256_cached("note.md", &file, &mut cache).unwrap();
        assert!(!hit1);
        assert_eq!(size1, 15);
        assert!(bytes1.is_some());

        // Second lookup with unchanged file hits stat cache without reading bytes
        let (sha2, size2, hit2, bytes2) = compute_file_sha256_cached("note.md", &file, &mut cache).unwrap();
        assert!(hit2);
        assert_eq!(sha1, sha2);
        assert_eq!(size2, 15);
        assert!(bytes2.is_none());

        // Modifying size invalidates stat cache and recomputes hash
        std::fs::write(&file, b"updated content with more bytes").unwrap();
        let (sha3, size3, hit3, bytes3) = compute_file_sha256_cached("note.md", &file, &mut cache).unwrap();
        assert!(!hit3);
        assert_ne!(sha1, sha3);
        assert_eq!(size3, 31);
        assert!(bytes3.is_some());

        // Upload timing breakdown formatting
        let normal = BaiduUploadTiming {
            precreate_ms: 180,
            upload_ms: 260,
            create_ms: 210,
            rapid_upload: false,
            fallback_pcs: false,
            remote_meta: None,
        };
        assert_eq!(normal.total_ms(), 650);
        assert_eq!(normal.format_breakdown(), "precreate 180ms + 分片 260ms + create 210ms");

        let rapid = BaiduUploadTiming {
            precreate_ms: 150,
            upload_ms: 0,
            create_ms: 120,
            rapid_upload: true,
            fallback_pcs: false,
            remote_meta: None,
        };
        assert!(rapid.format_breakdown().contains("秒传"));
    }

    #[test]
    fn issue_765_snapshot_tree_order_captures_recursive_subfolders_and_files() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        // Non-manual vault (no order.json / sort.json): snapshot is a no-op
        std::fs::create_dir_all(ws.join("01 测试文件夹/04 笔记同步测试/01 同步目录1")).unwrap();
        std::fs::create_dir_all(ws.join("常用软件功能问题跟踪/00 SoloMD")).unwrap();
        std::fs::create_dir_all(ws.join("常用软件功能问题跟踪/02 VNote")).unwrap();
        std::fs::write(ws.join("01 测试文件夹/04 笔记同步测试/01 同步目录1/a.md"), b"a").unwrap();
        std::fs::write(ws.join("01 测试文件夹/04 笔记同步测试/01 同步目录1/b.md"), b"b").unwrap();
        assert!(!snapshot_workspace_tree_order_for_push(ws));
        assert!(!ws.join(".solomd/order.json").exists());

        // User drags only 1st-level folders in manual mode -> order.json initially only has ""
        std::fs::create_dir_all(ws.join(".solomd")).unwrap();
        std::fs::write(
            ws.join(".solomd/order.json"),
            r#"{ "": ["常用软件功能问题跟踪", "01 测试文件夹"] }"#,
        )
        .unwrap();
        std::fs::write(ws.join(".solomd/sort.json"), r#"{ "mode": "manual" }"#).unwrap();

        assert!(snapshot_workspace_tree_order_for_push(ws));
        let raw = std::fs::read_to_string(ws.join(".solomd/order.json")).unwrap();
        let map: BTreeMap<String, Vec<String>> = serde_json::from_str(&raw).unwrap();

        // 1st-level manual order preserved
        assert_eq!(
            map.get("").unwrap(),
            &vec!["常用软件功能问题跟踪".to_string(), "01 测试文件夹".to_string()]
        );
        // 2nd-level & 3rd-level folders + files are now explicitly captured!
        assert_eq!(
            map.get("常用软件功能问题跟踪").unwrap().len(),
            2
        );
        assert!(map.contains_key("01 测试文件夹"));
        assert!(map.contains_key("01 测试文件夹/04 笔记同步测试"));
        assert_eq!(
            map.get("01 测试文件夹/04 笔记同步测试/01 同步目录1").unwrap().len(),
            2
        );

        // Second push with no changes is a clean no-op
        assert!(!snapshot_workspace_tree_order_for_push(ws));
    }

    #[test]
    fn issue_916_snapshot_keeps_manual_rank_of_dir_deleted_then_recreated() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        for d in ["z", "b", "a"] {
            std::fs::create_dir_all(ws.join(d)).unwrap();
        }
        std::fs::create_dir_all(ws.join(".solomd")).unwrap();
        std::fs::write(ws.join(".solomd/sort.json"), r#"{ "mode": "manual" }"#).unwrap();
        std::fs::write(ws.join(".solomd/order.json"), r#"{ "": ["z", "b", "a"] }"#).unwrap();
        snapshot_workspace_tree_order_for_push(ws);

        // Delete `b`, a push happens mid-way, then it is recreated.
        std::fs::remove_dir_all(ws.join("b")).unwrap();
        snapshot_workspace_tree_order_for_push(ws);
        std::fs::create_dir_all(ws.join("b")).unwrap();
        snapshot_workspace_tree_order_for_push(ws);

        let raw = std::fs::read_to_string(ws.join(".solomd/order.json")).unwrap();
        let map: BTreeMap<String, Vec<String>> = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            map.get("").unwrap(),
            &vec!["z".to_string(), "b".to_string(), "a".to_string()],
            "recreated dir must keep its manual position"
        );
    }

    #[test]
    fn issue_916_unranked_folder_sorts_by_natural_name_and_emptied_folder_keeps_order() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let manual_parent = ws.join("03 技术总结/02 手册写作/EverEdit_V5_API_参考手册");
        std::fs::create_dir_all(&manual_parent).unwrap();
        std::fs::create_dir_all(ws.join(".solomd")).unwrap();
        std::fs::write(ws.join(".solomd/sort.json"), r#"{ "mode": "manual" }"#).unwrap();
        // Root has manual order, but `EverEdit_V5_API_参考手册` has NO entry yet.
        std::fs::write(ws.join(".solomd/order.json"), r#"{ "": ["03 技术总结"] }"#).unwrap();

        // Create subfolders in scrambled creation-time order (like Workbuddy / Explorer copy)
        for name in ["04_应用对象", "06_网络与界面对象", "05_文档对象", "03_全局对象", "01_入门及总览"] {
            std::fs::create_dir_all(manual_parent.join(name)).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(12));
        }

        // Push 1: unranked folder MUST match FileTree.vue `byManual([])` -> natural name order!
        snapshot_workspace_tree_order_for_push(ws);
        let read_order = || -> BTreeMap<String, Vec<String>> {
            let raw = std::fs::read_to_string(ws.join(".solomd/order.json")).unwrap();
            serde_json::from_str(&raw).unwrap()
        };
        let key = "03 技术总结/02 手册写作/EverEdit_V5_API_参考手册";
        assert_eq!(
            read_order().get(key).unwrap(),
            &vec![
                "01_入门及总览".to_string(),
                "03_全局对象".to_string(),
                "04_应用对象".to_string(),
                "05_文档对象".to_string(),
                "06_网络与界面对象".to_string(),
            ],
            "unranked folder must snapshot in natural name order, never scrambled created_ms order"
        );

        // Push 2: user deletes ALL subfolders (folder becomes temporarily empty) and pushes mid-way!
        for name in ["01_入门及总览", "03_全局对象", "04_应用对象", "05_文档对象", "06_网络与界面对象"] {
            std::fs::remove_dir_all(manual_parent.join(name)).unwrap();
        }
        snapshot_workspace_tree_order_for_push(ws);
        assert_eq!(
            read_order().get(key).unwrap(),
            &vec![
                "01_入门及总览".to_string(),
                "03_全局对象".to_string(),
                "04_应用对象".to_string(),
                "05_文档对象".to_string(),
                "06_网络与界面对象".to_string(),
            ],
            "temporarily emptying a folder must preserve its ghost order key"
        );

        // Push 3: user pastes them back in scrambled order + adds 07 & 08
        for name in ["04_应用对象", "06_网络与界面对象", "05_文档对象", "03_全局对象", "01_入门及总览", "07_数据与配置", "08_工程与杂项"] {
            std::fs::create_dir_all(manual_parent.join(name)).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        snapshot_workspace_tree_order_for_push(ws);
        assert_eq!(
            read_order().get(key).unwrap(),
            &vec![
                "01_入门及总览".to_string(),
                "03_全局对象".to_string(),
                "04_应用对象".to_string(),
                "05_文档对象".to_string(),
                "06_网络与界面对象".to_string(),
                "07_数据与配置".to_string(),
                "08_工程与杂项".to_string(),
            ],
            "re-pasted subfolders must stay in exact original order 01..08"
        );
        // Push 4: ghost-only rank (all children replaced with brand-new names)
        // must STILL sort new names by natural name, not scrambled created_ms!
        for name in ["01_入门及总览", "03_全局对象", "04_应用对象", "05_文档对象", "06_网络与界面对象", "07_数据与配置", "08_工程与杂项"] {
            std::fs::remove_dir_all(manual_parent.join(name)).unwrap();
        }
        snapshot_workspace_tree_order_for_push(ws);
        for name in ["B_第二章", "A_第一章", "C_第三章"] {
            std::fs::create_dir_all(manual_parent.join(name)).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        snapshot_workspace_tree_order_for_push(ws);
        let after_replace = read_order().remove(key).unwrap();
        let live_names: Vec<String> = after_replace
            .into_iter()
            .filter(|n| n == "A_第一章" || n == "B_第二章" || n == "C_第三章")
            .collect();
        assert_eq!(
            live_names,
            vec!["A_第一章".to_string(), "B_第二章".to_string(), "C_第三章".to_string()],
            "ghost-only rank must fall back to natural name order for brand-new subfolders"
        );
    }

    #[test]
    fn issue_916_pull_merge_keeps_remote_ghost_order_and_drops_tombstoned_local_entries() {
        let tmp_b = tempfile::tempdir().unwrap();
        let ws_b = tmp_b.path();
        std::fs::create_dir_all(ws_b.join(".solomd")).unwrap();
        // Nested subfolder under tombstoned parent `manual/04_old` must NOT resurrect `04_old`!
        std::fs::create_dir_all(ws_b.join("manual/04_old/nested_sub")).unwrap();
        std::fs::write(ws_b.join("manual/04_old/nested_sub/b.md"), b"nested").unwrap();
        std::fs::write(ws_b.join("manual/04_old/a.md"), b"old").unwrap();
        std::fs::create_dir_all(ws_b.join("manual/01_live")).unwrap();
        std::fs::write(ws_b.join("manual/01_live/a.md"), b"live").unwrap();
        std::fs::write(
            ws_b.join(".solomd/order.json"),
            r#"{ "manual": ["04_old", "01_live"] }"#,
        )
        .unwrap();

        // Remote (PC A) deleted 04_old (tombstoned), deleted 02_ghost (kept as ghost rank),
        // and has 01_live + 03_live in order ["01_live", "02_ghost", "03_live"].
        let mut remote_manifest = SyncFolderManifest {
            version: 1,
            workspace_name: "ws".into(),
            updated_at: 2000,
            encrypted: false,
            vault_crypto: None,
            files: BTreeMap::new(),
            dirs: vec!["manual".into(), "manual/01_live".into(), "manual/03_live".into()],
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: Some("ws_A".into()),
        };
        remote_manifest.tombstones.insert(
            "manual/04_old/a.md".into(),
            ManifestTombstone {
                deleted_at: 2000,
                deleted_sha256: "sha_old".into(),
                deleted_rev: 2,
                client_id: Some("ws_A".into()),
            },
        );
        remote_manifest.dir_tombstones.insert("manual/04_old".into(), 2000);

        let remote_order = br#"{ "manual": ["01_live", "02_ghost", "03_live"] }"#.to_vec();
        let resolved = resolve_pull_tree_order_bytes(
            ws_b,
            ".solomd/order.json",
            &ws_b.join(".solomd/order.json"),
            remote_order,
            &remote_manifest,
        );
        let parsed: BTreeMap<String, Vec<String>> = serde_json::from_slice(&resolved).unwrap();
        assert_eq!(
            parsed.get("manual").unwrap(),
            &vec!["01_live".to_string(), "02_ghost".to_string(), "03_live".to_string()],
            "pull must keep remote's ghost rank and must not resurrect tombstoned local 04_old"
        );
    }

    #[test]
    fn issue_916_two_pc_encrypted_delete_recreate_sync_keeps_identical_order() {
        let tmp = tempfile::tempdir().unwrap();
        let dev_a = tmp.path().join("pc_a");
        let dev_b = tmp.path().join("pc_b");
        let cloud = tmp.path().join("cloud_vault");
        let rel_manual = "03 技术总结/02 手册写作/EverEdit_V5_API_参考手册";
        let manual_a = dev_a.join(rel_manual);
        let manual_b = dev_b.join(rel_manual);
        std::fs::create_dir_all(&manual_a).unwrap();
        std::fs::create_dir_all(&dev_b).unwrap();
        std::fs::create_dir_all(dev_a.join(".solomd")).unwrap();
        std::fs::write(dev_a.join(".solomd/sort.json"), "{\n  \"mode\": \"manual\"\n}\n").unwrap();
        std::fs::write(dev_a.join(".solomd/order.json"), "{\n  \"\": [\"03 技术总结\"]\n}\n").unwrap();

        let expected = vec![
            "01_入门及总览".to_string(),
            "03_全局对象".to_string(),
            "04_应用对象".to_string(),
            "05_文档对象".to_string(),
            "06_网络与界面对象".to_string(),
            "07_数据与配置".to_string(),
            "08_工程与杂项".to_string(),
        ];
        let write_dirs = |root: &Path, names: &[&str]| {
            for name in names {
                let d = root.join(name);
                std::fs::create_dir_all(&d).unwrap();
                std::fs::write(d.join("note.md"), format!("# {name}\ncontent\n")).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(8));
            }
        };
        let read_folder_order = |ws: &Path| -> Vec<String> {
            let raw = std::fs::read_to_string(ws.join(".solomd/order.json")).unwrap();
            let map: BTreeMap<String, Vec<String>> = serde_json::from_str(&raw).unwrap();
            map.get(rel_manual).cloned().unwrap_or_default()
        };

        // Round 1: PC A pastes 7 subfolders in scrambled creation order -> push -> PC B pulls
        write_dirs(
            &manual_a,
            &[
                "04_应用对象",
                "06_网络与界面对象",
                "05_文档对象",
                "03_全局对象",
                "01_入门及总览",
                "07_数据与配置",
                "08_工程与杂项",
            ],
        );
        cloud_vault_push_inner(&dev_a, &cloud, "pass-916").unwrap();
        cloud_vault_pull_inner(&dev_b, &cloud, "pass-916").unwrap();
        assert_eq!(read_folder_order(&dev_a), expected, "Round 1 PC A order");
        assert_eq!(read_folder_order(&dev_b), expected, "Round 1 PC B order");

        // Round 2: PC A deletes ALL 7 subfolders (empties EverEdit_V5_API_参考手册) -> push -> PC B pulls mid-way
        for name in &expected {
            std::fs::remove_dir_all(manual_a.join(name)).unwrap();
        }
        cloud_vault_push_inner(&dev_a, &cloud, "pass-916").unwrap();
        cloud_vault_pull_inner(&dev_b, &cloud, "pass-916").unwrap();
        assert_eq!(read_folder_order(&dev_a), expected, "Round 2 PC A ghost order");
        assert_eq!(read_folder_order(&dev_b), expected, "Round 2 PC B ghost order");

        // Round 3: PC A pastes 5 folders in scrambled order -> push -> deletes 4 -> push -> pastes 6 back in scrambled order -> push
        write_dirs(
            &manual_a,
            &["04_应用对象", "06_网络与界面对象", "05_文档对象", "03_全局对象", "01_入门及总览"],
        );
        cloud_vault_push_inner(&dev_a, &cloud, "pass-916").unwrap();
        for name in ["03_全局对象", "01_入门及总览", "04_应用对象", "05_文档对象"] {
            std::fs::remove_dir_all(manual_a.join(name)).unwrap();
        }
        cloud_vault_push_inner(&dev_a, &cloud, "pass-916").unwrap();
        write_dirs(
            &manual_a,
            &["08_工程与杂项", "04_应用对象", "05_文档对象", "03_全局对象", "07_数据与配置", "01_入门及总览"],
        );
        cloud_vault_push_inner(&dev_a, &cloud, "pass-916").unwrap();

        // Round 4: PC B pulls -> both PCs' order.json AND live directories must be 100% identical!
        cloud_vault_pull_inner(&dev_b, &cloud, "pass-916").unwrap();
        assert_eq!(read_folder_order(&dev_a), expected, "Round 4 PC A order");
        assert_eq!(read_folder_order(&dev_b), expected, "Round 4 PC B order");

        // Verify live OS directory listing (`list_dir_with`) sorted by `order.json` matches on both PCs
        let visible_dirs = |ws: &Path, manual_dir: &Path| -> Vec<String> {
            let order = read_folder_order(ws);
            let rank: HashMap<&str, usize> = order.iter().enumerate().map(|(i, n)| (n.as_str(), i)).collect();
            let mut dirs: Vec<_> = super::super::commands::list_dir_with(
                manual_dir.to_string_lossy().to_string(),
                false,
                true,
            )
            .unwrap()
            .into_iter()
            .filter(|e| e.is_dir)
            .collect();
            dirs.sort_by(|a, b| {
                let ra = rank.get(a.name.as_str());
                let rb = rank.get(b.name.as_str());
                match (ra, rb) {
                    (Some(x), Some(y)) => x.cmp(y),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => a.created.cmp(&b.created).then_with(|| natural_cmp_name(&a.name, &b.name)),
                }
            });
            dirs.into_iter().map(|e| e.name).collect()
        };
        assert_eq!(visible_dirs(&dev_a, &manual_a), expected, "PC A visible tree order");
        assert_eq!(visible_dirs(&dev_b, &manual_b), expected, "PC B visible tree order");
    }

    #[test]
    fn issue_769_folder_rename_preserves_remote_modified_files_on_push() {
        let make = |rel: &str, sha: &str, client: Option<&str>| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: rel.to_string(),
            sha256: sha.to_string(),
            size: 128,
            updated_at: 1000,
            encrypted: false,
            client_id: client.map(|s| s.to_string()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // Initial synced baseline on PC A
        let mut base_files = BTreeMap::new();
        base_files.insert("同步目录2/note.md".into(), make("同步目录2/note.md", "sha_v1", Some("ws_A")));
        base_files.insert("同步目录2/unmodified.md".into(), make("同步目录2/unmodified.md", "sha_u1", Some("ws_A")));
        base_files.insert("同步目录2/own_edit.md".into(), make("同步目录2/own_edit.md", "sha_own1", Some("ws_A")));
        let local_base = SyncFolderManifest {
            version: 1,
            workspace_name: "Vault".into(),
            updated_at: 1000,
            encrypted: false,
            vault_crypto: None,
            files: base_files,
            dirs: vec!["同步目录2".into()],
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: None,
        };

        // Cloud manifest after PC B modified `同步目录2/note.md` and added `同步目录2/new_from_b.md`
        let mut remote_files = BTreeMap::new();
        remote_files.insert("同步目录2/note.md".into(), make("同步目录2/note.md", "sha_v2_from_b", Some("ws_B")));
        remote_files.insert("同步目录2/unmodified.md".into(), make("同步目录2/unmodified.md", "sha_u1", Some("ws_A")));
        remote_files.insert("同步目录2/own_edit.md".into(), make("同步目录2/own_edit.md", "sha_own2", Some("ws_A")));
        remote_files.insert("同步目录2/new_from_b.md".into(), make("同步目录2/new_from_b.md", "sha_new_b", Some("ws_B")));

        // PC A renamed `同步目录2` -> `同步目录-2`, so local push only contains `同步目录-2/...`
        let mut new_files_map = BTreeMap::new();
        new_files_map.insert("同步目录-2/note.md".into(), make("同步目录-2/note.md", "sha_v1", Some("ws_A")));
        new_files_map.insert("同步目录-2/unmodified.md".into(), make("同步目录-2/unmodified.md", "sha_u1", Some("ws_A")));

        assert_eq!(
            classify_missing_local_on_push(
                Some(&local_base),
                "同步目录2/note.md",
                &remote_files["同步目录2/note.md"],
                "ws_A"
            ),
            MissingLocalDisposition::PreserveRemoteModified
        );
        assert_eq!(
            classify_missing_local_on_push(
                Some(&local_base),
                "同步目录2/new_from_b.md",
                &remote_files["同步目录2/new_from_b.md"],
                "ws_A"
            ),
            MissingLocalDisposition::KeepRemoteNew
        );
        assert_eq!(
            classify_missing_local_on_push(
                Some(&local_base),
                "同步目录2/unmodified.md",
                &remote_files["同步目录2/unmodified.md"],
                "ws_A"
            ),
            MissingLocalDisposition::SafeDelete
        );
        // Same workspace client_id does not false-positive
        assert_eq!(
            classify_missing_local_on_push(
                Some(&local_base),
                "同步目录2/own_edit.md",
                &remote_files["同步目录2/own_edit.md"],
                "ws_A"
            ),
            MissingLocalDisposition::SafeDelete
        );

        let mut conflict_blocked = Vec::new();
        merge_missing_remote_entries_for_push(
            &remote_files,
            &mut new_files_map,
            Some(&local_base),
            "ws_A",
            &mut conflict_blocked,
            "cloud_api",
        );

        // PC B's modified note AND newly created note are BOTH preserved in cloud manifest!
        assert_eq!(
            new_files_map.get("同步目录2/note.md").map(|e| e.sha256.as_str()),
            Some("sha_v2_from_b")
        );
        assert!(new_files_map.contains_key("同步目录2/new_from_b.md"));
        // Unmodified file from renamed folder is cleanly removed from old path
        assert!(!new_files_map.contains_key("同步目录2/unmodified.md"));
        // Only the modified-vs-deleted file triggers conflict warning
        assert_eq!(conflict_blocked, vec!["同步目录2/note.md".to_string()]);

        // Directory merge keeps `同步目录2` alive because preserved files still reside in it
        let (merged_dirs, deleted_dirs) = merge_synced_dirs_for_push(
            &["同步目录-2".into()],
            &new_files_map,
            &["同步目录2".into()],
            &BTreeMap::new(),
            true,
            Some(&local_base),
        );
        assert!(merged_dirs.contains(&"同步目录2".to_string()));
        assert!(merged_dirs.contains(&"同步目录-2".to_string()));
        assert!(deleted_dirs.is_empty());
    }

    #[test]
    fn issue_769_journal_conflict_matches_renamed_folder_prefix() {
        let local_journal = "1700000100: pc-a\n[ADD]同步目录2/note.md\n";
        let remote_journal = concat!(
            "1700000100: pc-a\n[ADD]同步目录2/note.md\n",
            "1700000200: pc-b\n[MOD]同步目录2/note.md\n",
        );
        let conflict = check_journal_conflict_inner(
            local_journal,
            remote_journal,
            "pc-a",
            &["同步目录2".into()],
        );
        assert!(conflict.has_conflict);
        assert_eq!(conflict.conflicting_files, vec!["同步目录2/note.md".to_string()]);

        // Non-overlapping sibling directory does not false-trigger
        let unrelated = check_journal_conflict_inner(
            local_journal,
            remote_journal,
            "pc-a",
            &["同步目录20".into()],
        );
        assert!(!unrelated.has_conflict);
    }

    #[test]
    fn issue_775_absent_from_remote_prevents_resurrection_and_flags_delete_modify_conflict() {
        // Brand-new file never in local_base -> UploadNew
        assert_eq!(
            classify_absent_from_remote_on_push(true, "brand_new.md", "sha_new", None),
            AbsentFromRemoteDisposition::UploadNew
        );
        // Remote manifest doesn't exist yet (fresh cloud folder) -> UploadNew even if base_sha existed
        assert_eq!(
            classify_absent_from_remote_on_push(false, "note.md", "sha_v1", Some("sha_v1")),
            AbsentFromRemoteDisposition::UploadNew
        );
        // PC A deleted/moved note.md; PC B did NOT edit note.md -> SkipRemotelyRemoved (no resurrection!)
        assert_eq!(
            classify_absent_from_remote_on_push(true, "dirA/note.md", "sha_v1", Some("sha_v1")),
            AbsentFromRemoteDisposition::SkipRemotelyRemoved
        );
        // PC A deleted/moved note.md; PC B DID edit note.md -> ConflictRemotelyRemoved (block & prompt!)
        assert_eq!(
            classify_absent_from_remote_on_push(true, "dirA/note.md", "sha_v2_local", Some("sha_v1")),
            AbsentFromRemoteDisposition::ConflictRemotelyRemoved
        );
        // Tree metadata files never trigger delete/modify conflict
        assert_eq!(
            classify_absent_from_remote_on_push(true, ".solomd/order.json", "sha_v2", Some("sha_v1")),
            AbsentFromRemoteDisposition::UploadNew
        );
    }

    #[test]
    fn issue_776_tree_order_json_merges_concurrent_new_files_without_conflict_and_prunes_deleted() {
        let local_order = r#"{
            "": ["01 笔记", "note_b.md", "deleted_on_a.md"],
            "01 笔记": ["b1.md", "shared.md"]
        }"#
        .as_bytes();
        let remote_order = r#"{
            "": ["01 笔记", "note_a.md"],
            "01 笔记": ["shared.md", "a1.md"]
        }"#
        .as_bytes();
        let live = collect_live_children_by_dir(
            vec![
                "note_a.md".into(),
                "note_b.md".into(),
                "01 笔记/shared.md".into(),
                "01 笔记/a1.md".into(),
                "01 笔记/b1.md".into(),
            ],
            vec!["01 笔记".into()],
        );
        let merged_bytes = merge_tree_order_json(local_order, remote_order, Some(&live)).unwrap();
        let merged: BTreeMap<String, Vec<String>> = serde_json::from_slice(&merged_bytes).unwrap();

        // Root preserves remote order, appends PC B's new `note_b.md`, and prunes deleted `deleted_on_a.md`
        assert_eq!(
            merged.get("").unwrap(),
            &vec!["01 笔记".to_string(), "note_a.md".to_string(), "note_b.md".to_string()]
        );
        // Subfolder merges both `a1.md` and `b1.md` cleanly with no duplicate `shared.md`
        assert_eq!(
            merged.get("01 笔记").unwrap(),
            &vec!["shared.md".to_string(), "a1.md".to_string(), "b1.md".to_string()]
        );
    }

    #[test]
    fn issue_777_push_reports_remote_updates_available_for_auto_pull() {
        let make = |rel: &str, sha: &str, client: Option<&str>| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: rel.to_string(),
            sha256: sha.to_string(),
            size: 64,
            updated_at: 2000,
            encrypted: false,
            client_id: client.map(|s| s.to_string()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        let mut remote_files = BTreeMap::new();
        remote_files.insert("from_pc_b_1.md".into(), make("from_pc_b_1.md", "sha_b1", Some("ws_B")));
        remote_files.insert("from_pc_b_2.md".into(), make("from_pc_b_2.md", "sha_b2", Some("ws_B")));

        let mut new_files_map = BTreeMap::new();
        new_files_map.insert("local_edit.md".into(), make("local_edit.md", "sha_a1", Some("ws_A")));

        let mut conflict_blocked = Vec::new();
        let remote_new = merge_missing_remote_entries_for_push(
            &remote_files,
            &mut new_files_map,
            None,
            "ws_A",
            &mut conflict_blocked,
            "cloud_api",
        );
        assert_eq!(remote_new, 2);
        assert!(conflict_blocked.is_empty());
        assert!(new_files_map.contains_key("from_pc_b_1.md"));
        assert!(new_files_map.contains_key("from_pc_b_2.md"));
    }

    #[test]
    fn issue_782_repair_upload_restores_cloud_deleted_files_and_blocks_on_remote_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("MyNotes");
        let vault = tmp.path().join("CloudDrive");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&vault).unwrap();
        std::fs::write(ws.join("keep.md"), "# Keep").unwrap();
        std::fs::write(ws.join("deleted_on_cloud.md"), "# Important Note").unwrap();

        // 1. Initial sync to cloud vault
        let res1 = cloud_vault_push_full_options_inner(&ws, &vault, "", false, true, false, 5, false)
            .expect("initial push");
        assert_eq!(res1.uploaded, 2);
        let cloud_deleted = vault.join("MyNotes").join("deleted_on_cloud.md");
        assert!(cloud_deleted.is_file());

        // 2. Simulate user manually deleting a file directly on the cloud drive (manifest still lists it)
        std::fs::remove_file(&cloud_deleted).unwrap();
        assert!(!cloud_deleted.exists());

        // 3. Repair Upload checks manifest (no remote updates) and restores missing file!
        let res2 = cloud_vault_push_full_options_inner(&ws, &vault, "", false, true, false, 5, true)
            .expect("repair push");
        assert!(res2.message.contains("修复性上传完成"));
        assert!(cloud_deleted.is_file(), "missing cloud file must be restored");
        assert_eq!(
            std::fs::read_to_string(&cloud_deleted).unwrap(),
            "# Important Note"
        );

        // 4. Simulate another device updating `keep.md` in remote manifest -> repair upload MUST abort!
        let manifest_path = vault.join("MyNotes").join(SYNC_MANIFEST_REL);
        let mut remote_m: SyncFolderManifest =
            serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
        if let Some(entry) = remote_m.files.get_mut("keep.md") {
            entry.sha256 = "other_device_newer_sha".into();
            entry.client_id = Some("other-device-B".into());
        }
        std::fs::write(&manifest_path, serde_json::to_string_pretty(&remote_m).unwrap()).unwrap();

        let err = cloud_vault_push_full_options_inner(&ws, &vault, "", false, true, false, 5, true)
            .expect_err("repair upload must abort when remote has newer updates");
        assert!(err.contains("修复性上传已终止"));
        assert!(err.contains("keep.md"));
    }

    #[test]
    fn issue_786_file_rename_conflict_detection_and_zero_dual_live_reconciliation() {
        let tmp = tempfile::tempdir().unwrap();
        let ws_b = tmp.path().join("PC_B");
        std::fs::create_dir_all(&ws_b).unwrap();

        let base_bytes = b"# Original v1";
        let base_sha = sha256_hex(base_bytes);
        let make = |rel: &str, sha: &str, client: &str| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: rel.to_string(),
            sha256: sha.to_string(),
            size: 64,
            updated_at: 2000,
            encrypted: false,
            client_id: Some(client.to_string()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // Scenario 1: PC A renamed `文件12.md -> 文件11.md`, PC B edited `文件12.md`
        let mut base_files = BTreeMap::new();
        base_files.insert("文件12.md".into(), make("文件12.md", &base_sha, "ws_A"));
        let local_base = SyncFolderManifest {
            version: 1,
            workspace_name: "Vault".into(),
            updated_at: 1000,
            encrypted: false,
            vault_crypto: None,
            files: base_files,
            dirs: Vec::new(),
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: None,
        };

        let mut remote_files = BTreeMap::new();
        remote_files.insert("文件11.md".into(), make("文件11.md", &base_sha, "ws_A"));
        let mut renames = BTreeMap::new();
        renames.insert("文件12.md".into(), "文件11.md".into());
        let remote_manifest = SyncFolderManifest {
            files: remote_files,
            renames,
            ..local_base.clone()
        };

        // Push conflict message must report file_rename with old & new names
        let infos = analyze_push_rename_conflicts(
            &["文件12.md".into()],
            &remote_manifest,
            Some(&local_base),
            &BTreeMap::new(),
        );
        assert_eq!(infos.len(), 1);
        assert_eq!(infos[0].kind, "file_rename");
        assert_eq!(infos[0].old_path, "文件12.md");
        assert_eq!(infos[0].new_path, "文件11.md");
        let err_msg = format_push_conflict_error_detailed(&["文件12.md".into()], &infos, 0);
        assert!(err_msg.contains("冲突类型：文件名修改"));
        assert!(err_msg.contains("文件12.md"));
        assert!(err_msg.contains("文件11.md"));

        // Pull reconciliation: `文件11.md` downloaded, PC B has modified `文件12.md` ->
        // conflict copy created for `文件11.md`, old `文件12.md` removed (ZERO dual-live!)
        std::fs::write(ws_b.join("文件11.md"), base_bytes).unwrap();
        std::fs::write(ws_b.join("文件12.md"), b"# PC B local edits").unwrap();
        let (removed, rename_conflicts) = reconcile_remotely_deleted_local_files(
            &ws_b,
            &remote_manifest,
            Some(&local_base),
            5,
            "cloud_api",
        );
        assert_eq!(removed, 1);
        assert_eq!(rename_conflicts, 1);
        assert!(!ws_b.join("文件12.md").exists(), "old renamed file must NOT stay as dual-live");
        assert!(ws_b.join("文件11.md").is_file());
        let has_conflict_copy = std::fs::read_dir(&ws_b)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains("文件11 (冲突副本"));
        assert!(has_conflict_copy, "PC B edits must be preserved as a conflict copy of 文件11.md");
        // Conflict copies are local reconciliation artifacts and must NEVER be synced to cloud drives
        assert!(
            !should_sync_file(Path::new("文件11 (冲突副本 原-文件12.md 20261204_abcdef).md")),
            "conflict copies must never be uploaded to cloud"
        );

        // Scenario 2: PC B updated `文件11.md` -> PC A pre-rename check MUST block renaming `文件11.md`
        let mut base_s2 = local_base.clone();
        base_s2.files.clear();
        base_s2.files.insert("文件11.md".into(), make("文件11.md", &base_sha, "ws_A"));
        let mut remote_s2 = base_s2.clone();
        remote_s2.files.insert("文件11.md".into(), make("文件11.md", "sha_from_b_v2", "ws_B"));
        let freshness = check_remote_updates_under_path(&remote_s2, &base_s2, "文件11.md", false, "ws_A");
        assert!(freshness.has_remote_updates);
        assert!(freshness.message.contains("无法直接改名"));

        // Offline rename fallback: PC A renamed `文件11.md -> 文件13.md` offline -> push blocks uploading `文件13.md`
        let mut new_shas = HashMap::new();
        new_shas.insert("文件13.md".into(), base_sha.clone());
        let blocked_new = find_local_renamed_paths_for_protected_remote(
            &["文件11.md".into()],
            Some(&base_s2),
            &new_shas,
        );
        assert_eq!(blocked_new.get("文件13.md").map(|s| s.as_str()), Some("文件11.md"));
    }

    #[test]
    fn issue_787_folder_rename_conflict_detection_and_zero_dual_live_reconciliation() {
        let tmp = tempfile::tempdir().unwrap();
        let ws_b = tmp.path().join("PC_B");
        std::fs::create_dir_all(ws_b.join("目录2")).unwrap();
        std::fs::create_dir_all(ws_b.join("目录-2")).unwrap();

        let base_bytes = b"# File 1 in Dir 2";
        let base_sha = sha256_hex(base_bytes);
        let make = |rel: &str, sha: &str, client: &str| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: rel.to_string(),
            sha256: sha.to_string(),
            size: 64,
            updated_at: 2000,
            encrypted: false,
            client_id: Some(client.to_string()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // Scenario 1: PC A renamed `目录2 -> 目录-2`, PC B edited `目录2/文件1.md`
        let mut base_files = BTreeMap::new();
        base_files.insert("目录2/文件1.md".into(), make("目录2/文件1.md", &base_sha, "ws_A"));
        let local_base = SyncFolderManifest {
            version: 1,
            workspace_name: "Vault".into(),
            updated_at: 1000,
            encrypted: false,
            vault_crypto: None,
            files: base_files,
            dirs: vec!["目录2".into()],
            renames: BTreeMap::new(),
            tombstones: BTreeMap::new(),
            dir_tombstones: BTreeMap::new(),
            writer_client_id: None,
        };

        let mut remote_files = BTreeMap::new();
        remote_files.insert("目录-2/文件1.md".into(), make("目录-2/文件1.md", &base_sha, "ws_A"));
        let remote_manifest = SyncFolderManifest {
            files: remote_files,
            dirs: vec!["目录-2".into()],
            ..local_base.clone()
        };

        let infos = analyze_push_rename_conflicts(
            &["目录2/文件1.md".into()],
            &remote_manifest,
            Some(&local_base),
            &BTreeMap::new(),
        );
        assert_eq!(infos.len(), 1);
        assert_eq!(infos[0].kind, "dir_rename");
        assert_eq!(infos[0].old_path, "目录2");
        assert_eq!(infos[0].new_path, "目录-2");
        let err_msg = format_push_conflict_error_detailed(&["目录2/文件1.md".into()], &infos, 0);
        assert!(err_msg.contains("冲突类型：目录更名"));
        assert!(err_msg.contains("目录2"));
        assert!(err_msg.contains("目录-2"));

        // Pull reconciliation moves PC B's edits into `目录-2/文件1 (冲突副本 ...).md` and prunes empty `目录2/`
        std::fs::write(ws_b.join("目录-2/文件1.md"), base_bytes).unwrap();
        std::fs::write(ws_b.join("目录2/文件1.md"), b"# PC B edited inside old dir").unwrap();
        let (removed, rename_conflicts) = reconcile_remotely_deleted_local_files(
            &ws_b,
            &remote_manifest,
            Some(&local_base),
            5,
            "cloud_api",
        );
        assert_eq!(removed, 1);
        assert_eq!(rename_conflicts, 1);
        assert!(!ws_b.join("目录2").exists(), "old empty directory 目录2 must be pruned to avoid dual-live folders");
        assert!(ws_b.join("目录-2/文件1.md").is_file());
        let has_conflict_copy = std::fs::read_dir(ws_b.join("目录-2"))
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains("文件1 (冲突副本"));
        assert!(has_conflict_copy);

        // Scenario 2: PC B updated `目录2/文件1.md` -> PC A pre-rename check on folder `目录2` MUST block!
        let mut remote_s2 = local_base.clone();
        remote_s2
            .files
            .insert("目录2/文件1.md".into(), make("目录2/文件1.md", "sha_b_edited", "ws_B"));
        let freshness = check_remote_updates_under_path(&remote_s2, &local_base, "目录2", true, "ws_A");
        assert!(freshness.has_remote_updates);
        assert!(freshness.message.contains("目录「目录2」"));
        assert!(freshness.message.contains("无法直接改名"));

        // Offline folder rename fallback: blocks uploading `目录-2/文件1.md`
        let mut new_shas = HashMap::new();
        new_shas.insert("目录-2/文件1.md".into(), base_sha);
        let blocked_new = find_local_renamed_paths_for_protected_remote(
            &["目录2/文件1.md".into()],
            Some(&local_base),
            &new_shas,
        );
        assert_eq!(
            blocked_new.get("目录-2/文件1.md").map(|s| s.as_str()),
            Some("目录2/文件1.md")
        );
    }

    #[test]
    fn issue_757_sharded_manifests_merge_concurrent_devices_and_prune_stale_shards() {
        let make = |rel: &str, sha: &str, ts: i64, cid: &str| SyncFileManifestEntry {
            local_rel: rel.into(),
            remote_rel: rel.into(),
            sha256: sha.into(),
            size: 100,
            updated_at: ts,
            encrypted: false,
            client_id: Some(cid.into()),
            rev: 0,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // PC A edits Chapter1 and explicitly deletes Obsolete.md (tombstone)
        let mut shard_a = SyncFolderManifest {
            version: 1,
            workspace_name: "TeamBook".into(),
            updated_at: 2000,
            writer_client_id: Some("ws_device_a".into()),
            ..Default::default()
        };
        shard_a.files.insert("chapter1.md".into(), make("chapter1.md", "sha_ch1_a", 2000, "ws_device_a"));
        shard_a.tombstones.insert(
            "obsolete.md".into(),
            ManifestTombstone {
                deleted_at: 2000,
                deleted_sha256: "sha_old".into(),
                deleted_rev: 0,
                client_id: Some("ws_device_a".into()),
            },
        );

        // PC B concurrently edits Chapter2 while its stale shard still has Obsolete.md (sha_old, ts 1000)
        let mut shard_b = SyncFolderManifest {
            version: 1,
            workspace_name: "TeamBook".into(),
            updated_at: 2001,
            writer_client_id: Some("ws_device_b".into()),
            ..Default::default()
        };
        shard_b.files.insert("chapter2.md".into(), make("chapter2.md", "sha_ch2_b", 2001, "ws_device_b"));
        shard_b.files.insert("obsolete.md".into(), make("obsolete.md", "sha_old", 1000, "ws_device_b"));

        let merged = merge_sharded_manifests(&[shard_a, shard_b]);
        assert_eq!(merged.files.get("chapter1.md").map(|e| e.sha256.as_str()), Some("sha_ch1_a"));
        assert_eq!(merged.files.get("chapter2.md").map(|e| e.sha256.as_str()), Some("sha_ch2_b"));
        assert!(!merged.files.contains_key("obsolete.md"), "tombstone must prevent stale shard resurrection");

        // Stale shard garbage collection (> 5 shards & > 30 days old): never deletes newest or own shard
        let now = 100_000_000i64;
        let old_ts = now - 40 * 86_400;
        let shards = vec![
            ("manifest_ws_own.json".into(), old_ts),
            ("manifest_ws_old1.json".into(), old_ts - 10),
            ("manifest_ws_old2.json".into(), old_ts - 20),
            ("manifest_ws_recent1.json".into(), now - 100),
            ("manifest_ws_recent2.json".into(), now - 50),
            ("manifest_ws_newest.json".into(), now - 10),
        ];
        let stale = select_stale_shard_manifests(&shards, "manifest_ws_own.json", now, 5, 30 * 86_400);
        assert_eq!(stale, vec!["manifest_ws_old1.json", "manifest_ws_old2.json"]);

        // Even if ALL 6 shards are > 30 days old, the newest shard MUST still be preserved!
        let all_old = vec![
            ("manifest_a.json".into(), old_ts - 5),
            ("manifest_b.json".into(), old_ts - 4),
            ("manifest_c.json".into(), old_ts - 3),
            ("manifest_d.json".into(), old_ts - 2),
            ("manifest_e.json".into(), old_ts - 1),
            ("manifest_f.json".into(), old_ts),
        ];
        let stale_all = select_stale_shard_manifests(&all_old, "manifest_other.json", now, 5, 30 * 86_400);
        assert!(!stale_all.contains(&"manifest_f.json".to_string()), "must never delete the newest shard");
        assert_eq!(stale_all.len(), 5);
    }

    #[test]
    fn issue_757_v55_clock_skew_rev_fast_forward_forks_dir_tombstones_and_v54_compat() {
        let make_rev = |rel: &str, sha: &str, ts: i64, cid: &str, rev: u64, prev: Option<&str>| {
            SyncFileManifestEntry {
                local_rel: rel.into(),
                remote_rel: rel.into(),
                sha256: sha.into(),
                size: 120,
                updated_at: ts,
                encrypted: false,
                client_id: Some(cid.into()),
                rev,
                prev_sha256: prev.map(|s| s.to_string()),
                crypto_aad_rel: None,
            }
        };

        // 1) Clock skew immunity: PC A is 3 hours BEHIND PC B (ts 1000 vs 11800),
        //    but PC A's edit has rev=2 extending PC B's rev=1 (prev_sha256 == sha_v1).
        //    PC A MUST win and MUST NOT be flagged as a concurrent fork.
        let mut shard_b = SyncFolderManifest {
            version: 2,
            workspace_name: "Book".into(),
            updated_at: 11800,
            writer_client_id: Some("ws_b".into()),
            dirs: vec!["chapters".into(), "drafts/old".into()],
            ..Default::default()
        };
        shard_b
            .files
            .insert("ch1.md".into(), make_rev("ch1.md", "sha_v1", 11800, "ws_b", 1, None));
        shard_b.files.insert(
            "shared.md".into(),
            make_rev("shared.md", "sha_shared_b", 11800, "ws_b", 2, Some("sha_base")),
        );

        let mut shard_a = SyncFolderManifest {
            version: 2,
            workspace_name: "Book".into(),
            updated_at: 1000, // 3 hours behind PC B!
            writer_client_id: Some("ws_a".into()),
            dirs: vec!["chapters".into()],
            ..Default::default()
        };
        shard_a.files.insert(
            "ch1.md".into(),
            make_rev("ch1.md", "sha_v2_from_slow_clock", 1000, "ws_a", 2, Some("sha_v1")),
        );
        // 2) True concurrent fork on `shared.md`: both PC A and PC B produced rev=2 from sha_base
        shard_a.files.insert(
            "shared.md".into(),
            make_rev("shared.md", "sha_shared_a", 1000, "ws_a", 2, Some("sha_base")),
        );
        // 3) Directory tombstone: PC A deleted `drafts/old` at ts 12000 (> PC B's shard ts 11800)
        shard_a.dir_tombstones.insert("drafts/old".into(), 12000);

        let report = merge_sharded_manifests_detailed(&[shard_b, shard_a]);
        assert_eq!(
            report.manifest.files.get("ch1.md").map(|e| e.sha256.as_str()),
            Some("sha_v2_from_slow_clock"),
            "higher logical rev must win even when writer clock is 3 hours behind"
        );
        assert_eq!(report.manifest.files.get("ch1.md").map(|e| e.rev), Some(2));
        assert!(
            !report.concurrent_forks.contains_key("ch1.md"),
            "fast-forward rev=2 on top of rev=1 must not be flagged as concurrent fork"
        );
        assert!(
            report.concurrent_forks.contains_key("shared.md"),
            "same-rev divergent edits from two devices must be recorded in concurrent_forks"
        );
        assert_eq!(report.concurrent_forks.get("shared.md").map(|v| v.len()), Some(2));
        assert!(
            !report.manifest.dirs.contains(&"drafts/old".to_string()),
            "dir_tombstones must prevent older shard from resurrecting deleted folder"
        );
        assert!(report.manifest.dirs.contains(&"chapters".to_string()));

        // 4) Backward compatibility: legacy v5.4 manifest JSON (no rev/prev_sha256/tombstones/dir_tombstones)
        let legacy_json = r#"{
            "version": 1,
            "workspace_name": "Legacy",
            "updated_at": 5000,
            "encrypted": false,
            "files": {
                "legacy.md": {
                    "local_rel": "legacy.md",
                    "remote_rel": "legacy.md",
                    "sha256": "sha_legacy",
                    "size": 42,
                    "updated_at": 5000,
                    "encrypted": false,
                    "client_id": "ws_old"
                }
            },
            "dirs": ["notes"]
        }"#;
        let legacy: SyncFolderManifest = serde_json::from_str(legacy_json).expect("v5.4 manifest must deserialize");
        assert_eq!(legacy.files["legacy.md"].rev, 0);
        assert_eq!(legacy.files["legacy.md"].prev_sha256, None);
        assert!(legacy.tombstones.is_empty());
        assert!(legacy.dir_tombstones.is_empty());

        // 5) R2 S3 ListObjectsV2 XML key parser
        let s3_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <ListBucketResult>
            <Contents><Key>SoloMD/Book/.solomd-sync/manifest.json</Key></Contents>
            <Contents><Key>SoloMD/Book/.solomd-sync/manifest_ws_a.json</Key></Contents>
            <Contents><Key>SoloMD/Book/.solomd-sync/manifest_ws_b.json</Key></Contents>
        </ListBucketResult>"#;
        let parsed_keys = parse_s3_list_keys(s3_xml);
        assert_eq!(
            parsed_keys,
            vec![
                "SoloMD/Book/.solomd-sync/manifest.json",
                "SoloMD/Book/.solomd-sync/manifest_ws_a.json",
                "SoloMD/Book/.solomd-sync/manifest_ws_b.json",
            ]
        );
    }

    #[test]
    fn issue_757_v55_cloud_vault_end_to_end_concurrent_two_device_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("SharedCloudVault");
        let pc_a = tmp.path().join("PC_A");
        let pc_b = tmp.path().join("PC_B");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&pc_a).unwrap();
        std::fs::create_dir_all(&pc_b).unwrap();

        // Seed initial workspace on PC A and push to shared vault
        std::fs::write(pc_a.join("shared.md"), "# Shared Base\n").unwrap();
        std::fs::write(pc_a.join("ch1.md"), "# Chapter 1 v1\n").unwrap();
        std::fs::write(pc_a.join("ch2.md"), "# Chapter 2 v1\n").unwrap();

        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();

        let cid_a = get_or_create_workspace_client_id(&pc_a);
        assert!(vault_dir.join(SYNC_MANIFEST_REL).is_file(), "compat manifest.json must exist");
        assert!(
            vault_dir.join(shard_manifest_rel(&cid_a)).is_file(),
            "PC A isolated shard manifest must exist"
        );
        let initial_merged = read_merged_local_vault_manifest(&vault_dir).unwrap();
        assert_eq!(initial_merged.version, 2);
        assert_eq!(initial_merged.files["ch1.md"].rev, 1);

        // PC B pulls initial workspace
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert_eq!(std::fs::read_to_string(pc_b.join("ch1.md")).unwrap(), "# Chapter 1 v1\n");
        assert_eq!(std::fs::read_to_string(pc_b.join("ch2.md")).unwrap(), "# Chapter 2 v1\n");

        // Concurrent edits without pulling first:
        // PC A edits ch1.md, PC B edits ch2.md
        std::fs::write(pc_a.join("ch1.md"), "# Chapter 1 edited by PC A\n").unwrap();
        std::fs::write(pc_b.join("ch2.md"), "# Chapter 2 edited by PC B\n").unwrap();

        // Simulate PC A push, then simulate a cloud-drive overwrite race where manifest.json
        // briefly reverts to pre-A state right before PC B pushes (only PC A's shard survives!)
        let pre_race_manifest = std::fs::read(vault_dir.join(SYNC_MANIFEST_REL)).unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        // Overwrite shared manifest.json with stale copy to simulate cloud-drive last-writer-wins clobber!
        std::fs::write(vault_dir.join(SYNC_MANIFEST_REL), pre_race_manifest).unwrap();

        // PC B pushes: because read_merged_local_vault_manifest reads PC A's shard too,
        // PC A's ch1.md edit is NOT lost!
        cloud_vault_push_full_options_inner(&pc_b, &vault_dir, "", false, false, false, 5, false).unwrap();

        let cid_b = get_or_create_workspace_client_id(&pc_b);
        assert!(vault_dir.join(shard_manifest_rel(&cid_b)).is_file(), "PC B shard must exist");

        let merged = read_merged_local_vault_manifest(&vault_dir).unwrap();
        assert_eq!(
            merged.files["ch1.md"].sha256,
            sha256_hex(b"# Chapter 1 edited by PC A\n"),
            "PC A's edit to ch1.md must survive manifest.json race via its isolated shard"
        );
        assert_eq!(
            merged.files["ch2.md"].sha256,
            sha256_hex(b"# Chapter 2 edited by PC B\n"),
            "PC B's edit to ch2.md must be present"
        );
        assert_eq!(merged.files["ch1.md"].rev, 2);
        assert_eq!(merged.files["ch2.md"].rev, 2);

        // Both PCs pull and converge cleanly with zero conflicts and zero data loss
        cloud_vault_pull_options_inner(&pc_a, &vault_dir, "", false, false, false, 5).unwrap();
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();

        assert_eq!(std::fs::read_to_string(pc_a.join("ch1.md")).unwrap(), "# Chapter 1 edited by PC A\n");
        assert_eq!(std::fs::read_to_string(pc_a.join("ch2.md")).unwrap(), "# Chapter 2 edited by PC B\n");
        assert_eq!(std::fs::read_to_string(pc_b.join("ch1.md")).unwrap(), "# Chapter 1 edited by PC A\n");
        assert_eq!(std::fs::read_to_string(pc_b.join("ch2.md")).unwrap(), "# Chapter 2 edited by PC B\n");

        // Verify observability command returns v2 protocol info and tracked file count
        let info = sync_get_workspace_shard_info(pc_a.to_string_lossy().into_owned()).unwrap();
        assert_eq!(info.protocol_version, 2);
        assert!(info.has_local_base);
        assert!(info.local_base_files >= 3);
        assert_eq!(info.shard_filename, shard_manifest_filename(&cid_a));
    }

    #[test]
    fn issue_797_same_name_create_conflict_formats_explicit_reason() {
        let mut remote = SyncFolderManifest::default();
        remote.files.insert(
            "文件5.md".into(),
            SyncFileManifestEntry {
                local_rel: "文件5.md".into(),
                remote_rel: "文件5.md".into(),
                sha256: sha256_hex(b"created on PC A"),
                size: 15,
                updated_at: 2000,
                encrypted: false,
                client_id: Some("ws_pc_a".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        let local_base = SyncFolderManifest::default(); // does not contain 文件5.md
        let infos = analyze_push_rename_conflicts(
            &["文件5.md".into()],
            &remote,
            Some(&local_base),
            &BTreeMap::new(),
        );
        assert_eq!(infos.len(), 1);
        assert_eq!(infos[0].kind, "same_name_create");
        let msg = format_push_conflict_error_detailed(&["文件5.md".into()], &infos, 0);
        assert!(msg.contains("检测到多端并发修改"), "must trigger blocking conflict confirm dialog");
        assert!(msg.contains("同名文件冲突"));
        assert!(msg.contains("文件5.md"));
    }

    #[test]
    fn issue_807_deleting_files_while_push_is_in_flight_never_resurrects_on_next_push() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_a = tmp.path().join("pc_a");
        let pc_b = tmp.path().join("pc_b");
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(pc_a.join("notes")).unwrap();
        std::fs::create_dir_all(&pc_b).unwrap();
        std::fs::create_dir_all(&vault_dir).unwrap();

        // Seed 6 synced files + 1 synced empty folder on both PC A and PC B
        for i in 1..=6 {
            std::fs::write(pc_a.join(format!("notes/doc_{i}.md")), format!("# Doc {i}\n")).unwrap();
        }
        std::fs::create_dir_all(pc_a.join("empty_dir")).unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        for i in 1..=6 {
            assert!(pc_b.join(format!("notes/doc_{i}.md")).is_file());
        }

        // Simulate Push #1 finishing AFTER the user already deleted doc_4, doc_5, doc_6 & empty_dir
        // while Push #1 was uploading manifest (Push #1's remote_manifest still contains doc_4..doc_6).
        let remote_after_push1 = read_merged_local_vault_manifest(&vault_dir).unwrap();
        let prev_base = read_local_base_manifest_for_backend(&pc_a, "local_vault").unwrap();
        std::fs::remove_file(pc_a.join("notes/doc_4.md")).unwrap();
        std::fs::remove_file(pc_a.join("notes/doc_5.md")).unwrap();
        std::fs::remove_file(pc_a.join("notes/doc_6.md")).unwrap();
        std::fs::remove_dir(pc_a.join("empty_dir")).unwrap();

        write_local_base_manifest_after_push_for_backend(
            &pc_a,
            Some("local_vault"),
            &remote_after_push1,
            Some(&prev_base),
            &HashSet::new(),
        );

        let base_after_push1 = read_local_base_manifest_for_backend(&pc_a, "local_vault").unwrap();
        assert!(base_after_push1.files.contains_key("notes/doc_4.md"), "in-flight deleted doc_4 must stay in local_base");
        assert!(base_after_push1.files.contains_key("notes/doc_5.md"), "in-flight deleted doc_5 must stay in local_base");
        assert!(base_after_push1.files.contains_key("notes/doc_6.md"), "in-flight deleted doc_6 must stay in local_base");
        assert!(base_after_push1.dirs.iter().any(|d| d == "empty_dir"), "in-flight deleted dir must stay in local_base");

        // Now Push #2 runs on PC A: MUST classify doc_4..doc_6 as SafeDelete (NOT KeepRemoteNew!),
        // delete them from cloud vault, and report remote_updates_available == 0 (no resurrection pull!)
        let push2 = cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        assert_eq!(push2.remote_updates_available, 0, "deleted files must never look like KeepRemoteNew");

        // Post-push pull on PC A must NOT resurrect doc_4..doc_6
        cloud_vault_pull_options_inner(&pc_a, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pc_a.join("notes/doc_1.md").is_file());
        assert!(!pc_a.join("notes/doc_4.md").exists(), "doc_4 must stay deleted on PC A");
        assert!(!pc_a.join("notes/doc_5.md").exists(), "doc_5 must stay deleted on PC A");
        assert!(!pc_a.join("notes/doc_6.md").exists(), "doc_6 must stay deleted on PC A");
        assert!(!pc_a.join("empty_dir").exists(), "empty_dir must stay deleted on PC A");

        // Pull on PC B cleanly removes doc_4..doc_6 & empty_dir so both devices converge identically
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pc_b.join("notes/doc_1.md").is_file());
        assert!(!pc_b.join("notes/doc_4.md").exists(), "doc_4 must be deleted on PC B");
        assert!(!pc_b.join("notes/doc_5.md").exists(), "doc_5 must be deleted on PC B");
        assert!(!pc_b.join("notes/doc_6.md").exists(), "doc_6 must be deleted on PC B");
        assert!(!pc_b.join("empty_dir").exists(), "empty_dir must be deleted on PC B");
    }

    #[test]
    fn issue_808_rename_on_a_edit_on_b_blocked_push_then_manual_pull_creates_conflict_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_a = tmp.path().join("pc_a");
        let pc_b = tmp.path().join("pc_b");
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&pc_a).unwrap();
        std::fs::create_dir_all(&pc_b).unwrap();
        std::fs::create_dir_all(&vault_dir).unwrap();

        // 1. Both PC A and PC B are synced with `同步测试文件_2-2.md`
        std::fs::write(pc_a.join("同步测试文件_2-2.md"), "# 初始正文\n").unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pc_b.join("同步测试文件_2-2.md").is_file());

        // 2. PC A renames `同步测试文件_2-2.md` -> `同步测试文件_2_2.md` and syncs to cloud
        std::fs::rename(pc_a.join("同步测试文件_2-2.md"), pc_a.join("同步测试文件_2_2.md")).unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();

        // 3. PC B modifies old `同步测试文件_2-2.md` and saves -> push detects conflict & does NOT upload old path
        std::fs::write(pc_b.join("同步测试文件_2-2.md"), "# 初始正文\n电脑B离线编辑内容\n").unwrap();
        let push_res = cloud_vault_push_full_options_inner(&pc_b, &vault_dir, "", false, false, false, 5, false).unwrap();
        assert_eq!(push_res.uploaded, 0, "PC B push must NOT re-upload old renamed file");
        assert!(
            push_res.message.contains("多端并发修改"),
            "PC B push must report concurrent modification, got: {}",
            push_res.message
        );

        // Critical invariant (#808): PC B's local_base MUST still remember `同步测试文件_2-2.md`
        // after the blocked push so "稍后处理" + manual Pull still reconciles the rename conflict!
        let base_after_blocked_push =
            read_local_base_manifest_for_backend(&pc_b, "local_vault").unwrap();
        assert!(
            base_after_blocked_push.files.contains_key("同步测试文件_2-2.md"),
            "blocked push must NOT wipe locally-existing remotely-renamed file from local_base"
        );

        // 4. User chooses "稍后处理", then later runs manual Pull on PC B
        let pull_res = cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(
            pull_res.message.contains("冲突"),
            "manual pull MUST report conflict so frontend opens SyncConflictModal, got: {}",
            pull_res.message
        );
        assert!(pc_b.join("同步测试文件_2_2.md").is_file(), "renamed file must be downloaded");
        assert!(
            !pc_b.join("同步测试文件_2-2.md").exists(),
            "old filename MUST be removed after converting to conflict copy (ZERO dual-live!)"
        );

        // 5. Verify conflict copy exists on disk with PC B's edits and is paired to `同步测试文件_2_2.md`
        let conflict_files: Vec<PathBuf> = std::fs::read_dir(&pc_b)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.contains("同步测试文件_2_2") && n.contains("冲突副本"))
            })
            .collect();
        assert_eq!(conflict_files.len(), 1, "expected exactly 1 conflict copy, got: {conflict_files:?}");
        let conflict_content = std::fs::read_to_string(&conflict_files[0]).unwrap();
        assert!(conflict_content.contains("电脑B离线编辑内容"));
    }

    #[test]
    fn issue_810_conflict_resolve_invalidates_hash_cache_and_pushes_merged_copy_to_pc_b() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_a = tmp.path().join("pc_a");
        let pc_b = tmp.path().join("pc_b");
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&pc_a).unwrap();
        std::fs::create_dir_all(&pc_b).unwrap();
        std::fs::create_dir_all(&vault_dir).unwrap();

        // 1. Both devices start synced on `note.md`
        std::fs::write(pc_a.join("note.md"), "line-1\nbase\n").unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();

        // 2. Concurrent edits: PC B edits & pushes; PC A edits locally and pulls -> conflict copy created on PC A
        std::fs::write(pc_b.join("note.md"), "line-1\nedit-B\n").unwrap();
        cloud_vault_push_full_options_inner(&pc_b, &vault_dir, "", false, false, false, 5, false).unwrap();

        std::fs::write(pc_a.join("note.md"), "line-1\nedit-A\n").unwrap();
        let pull_a = cloud_vault_pull_options_inner(&pc_a, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pull_a.message.contains("冲突"), "expected conflict on PC A pull: {}", pull_a.message);

        let conflicts = tauri::async_runtime::block_on(sync_list_conflicts(
            pc_a.to_string_lossy().to_string(),
        ))
        .unwrap();
        assert_eq!(conflicts.len(), 1);
        let entry = &conflicts[0];

        // Prime hash cache with current working copy entry to verify invalidation works
        let mut cache = read_local_hash_cache(&pc_a);
        let _ = compute_file_sha256_cached(&entry.base_rel, &pc_a.join(&entry.base_rel), &mut cache).unwrap();
        write_local_hash_cache(&pc_a, &cache);
        assert!(read_local_hash_cache(&pc_a).entries.contains_key(&entry.base_rel));

        // 3. PC A resolves conflict via manual_merge
        let merged = "line-1\nedit-B\nedit-A\n".to_string();
        tauri::async_runtime::block_on(sync_resolve_conflict(
            pc_a.to_string_lossy().to_string(),
            entry.base_rel.clone(),
            entry.conflict_rel.clone(),
            "manual_merge".to_string(),
            Some(merged.clone()),
        ))
        .unwrap();

        // Hash cache entry for the resolved working copy must be invalidated
        assert!(
            !read_local_hash_cache(&pc_a).entries.contains_key(&entry.base_rel),
            "sync_resolve_conflict must invalidate cached hash for resolved working copy"
        );

        // 4. Follow-up push on PC A uploads the repaired working copy cleanly
        let push_a = cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        assert!(
            push_a.uploaded >= 1,
            "PC A follow-up push after conflict resolution must upload repaired copy, got: {push_a:?}"
        );

        // 5. PC B pulls and receives the merged content without any new conflict
        let pull_b = cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pull_b.downloaded >= 1, "PC B must download repaired working copy, got: {pull_b:?}");
        assert!(!pull_b.message.contains("冲突"), "PC B pull must be conflict-free: {}", pull_b.message);
        assert_eq!(std::fs::read_to_string(pc_b.join("note.md")).unwrap(), merged);
    }

    #[test]
    fn issue_817_cross_dir_move_with_same_sha_or_edit_triggers_conflict_and_zero_dual_live() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_a = tmp.path().join("pc_a");
        let pc_b = tmp.path().join("pc_b");
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(pc_a.join("02 同步目录-2")).unwrap();
        std::fs::create_dir_all(pc_a.join("02 同步目录2")).unwrap();
        std::fs::create_dir_all(&pc_b).unwrap();
        std::fs::create_dir_all(&vault_dir).unwrap();

        // Both 9.md and 10.md start with IDENTICAL template content (same SHA-256!)
        std::fs::write(pc_a.join("02 同步目录-2/同步测试文件_2-9.md"), "# 模板\n").unwrap();
        std::fs::write(pc_a.join("02 同步目录-2/同步测试文件_2-10.md"), "# 模板\n").unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();
        cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();

        // PC A moves BOTH 9.md and 10.md to `02 同步目录2` and pushes
        std::fs::rename(
            pc_a.join("02 同步目录-2/同步测试文件_2-9.md"),
            pc_a.join("02 同步目录2/同步测试文件_2-9.md"),
        )
        .unwrap();
        std::fs::rename(
            pc_a.join("02 同步目录-2/同步测试文件_2-10.md"),
            pc_a.join("02 同步目录2/同步测试文件_2-10.md"),
        )
        .unwrap();
        cloud_vault_push_full_options_inner(&pc_a, &vault_dir, "", false, false, false, 5, false).unwrap();

        // Verify `record_push_renames` mapped 9->9 and 10->10 without colliding on the same target!
        let m = read_merged_local_vault_manifest(&vault_dir).unwrap();
        assert_eq!(
            m.renames.get("02 同步目录-2/同步测试文件_2-9.md").map(String::as_str),
            Some("02 同步目录2/同步测试文件_2-9.md")
        );
        assert_eq!(
            m.renames.get("02 同步目录-2/同步测试文件_2-10.md").map(String::as_str),
            Some("02 同步目录2/同步测试文件_2-10.md")
        );

        // PC B modifies old `02 同步目录-2/同步测试文件_2-9.md` and saves -> push blocks -> pull reconciles!
        std::fs::write(
            pc_b.join("02 同步目录-2/同步测试文件_2-9.md"),
            "# 模板\n电脑B在旧目录编辑的内容\n",
        )
        .unwrap();
        let push_b = cloud_vault_push_full_options_inner(&pc_b, &vault_dir, "", false, false, false, 5, false).unwrap();
        assert_eq!(push_b.uploaded, 0);
        assert!(push_b.message.contains("多端并发修改"));

        let pull_b = cloud_vault_pull_options_inner(&pc_b, &vault_dir, "", false, false, false, 5).unwrap();
        assert!(pull_b.message.contains("冲突"), "pull must report conflict to open SyncConflictModal: {}", pull_b.message);
        assert!(pc_b.join("02 同步目录2/同步测试文件_2-9.md").is_file());
        assert!(!pc_b.join("02 同步目录-2/同步测试文件_2-9.md").exists(), "old moved file must be removed (zero dual-live)");

        let conflicts = tauri::async_runtime::block_on(sync_list_conflicts(
            pc_b.to_string_lossy().to_string(),
        ))
        .unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].base_rel, "02 同步目录2/同步测试文件_2-9.md");
    }

    #[test]
    fn issue_821_live_directory_with_prior_deleted_child_is_not_falsely_blocked_from_rename() {
        let mut remote = SyncFolderManifest::default();
        remote.dirs.push("02 同步目录-2".to_string());
        remote.files.insert(
            "02 同步目录-2/keep.md".to_string(),
            SyncFileManifestEntry {
                local_rel: "02 同步目录-2/keep.md".to_string(),
                remote_rel: "02 同步目录-2/keep.md".to_string(),
                sha256: "sha_keep".to_string(),
                size: 10,
                updated_at: 100,
                encrypted: false,
                client_id: Some("ws_A".to_string()),
                rev: 2,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        // A prior child was deleted by ws_A itself (or disappeared) while the directory is still live
        remote.tombstones.insert(
            "02 同步目录-2/old.md".to_string(),
            ManifestTombstone {
                deleted_at: 101,
                deleted_sha256: "sha_old".to_string(),
                deleted_rev: 2,
                client_id: Some("ws_A".to_string()),
            },
        );

        let mut base = SyncFolderManifest::default();
        base.dirs.push("02 同步目录-2".to_string());
        base.files.insert(
            "02 同步目录-2/keep.md".to_string(),
            remote.files.get("02 同步目录-2/keep.md").unwrap().clone(),
        );
        base.files.insert(
            "02 同步目录-2/old.md".to_string(),
            SyncFileManifestEntry {
                local_rel: "02 同步目录-2/old.md".to_string(),
                remote_rel: "02 同步目录-2/old.md".to_string(),
                sha256: "sha_old".to_string(),
                size: 5,
                updated_at: 90,
                encrypted: false,
                client_id: Some("ws_A".to_string()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        let res = check_remote_updates_under_path(&remote, &base, "02 同步目录-2", true, "ws_A");
        assert!(
            !res.remote_removed_or_renamed && !res.has_remote_updates,
            "live directory must NOT be falsely flagged as removed/moved: {res:?}"
        );
    }

    #[test]
    fn issue_827_tombstoned_orphans_are_skipped_and_deleted_folder_residue_is_cleaned() {
        let tmp = tempfile::tempdir().unwrap();
        let pc_b = tmp.path();
        let dir_rel = "01 测试文件夹/04 笔记同步测试/02 同步目录-2";
        let dir_abs = pc_b.join(dir_rel);
        std::fs::create_dir_all(&dir_abs).unwrap();

        let body_1 = b"note 2-1 content";
        let body_7 = b"note 2-7 content";
        let body_mod = b"note 2-8 locally modified by PC B";
        let body_8_orig = b"note 2-8 original content";

        let rel_1 = format!("{dir_rel}/同步测试文件_2-1.md");
        let rel_7 = format!("{dir_rel}/同步测试文件_2-7.md");
        let rel_8 = format!("{dir_rel}/同步测试文件_2-8.md");
        std::fs::write(pc_b.join(&rel_1), body_1).unwrap();
        std::fs::write(pc_b.join(&rel_7), body_7).unwrap();
        std::fs::write(pc_b.join(&rel_8), body_mod).unwrap();

        // Simulate PC B's local_base only tracking 2-7 (2-1 and 2-8 were missing
        // from base.files after earlier multi-device renames / orphan downloads).
        let mut base = SyncFolderManifest::default();
        base.dirs.push(dir_rel.to_string());
        base.files.insert(
            rel_7.clone(),
            SyncFileManifestEntry {
                local_rel: rel_7.clone(),
                remote_rel: format!("{rel_7}.enc"),
                sha256: sha256_hex(body_7),
                size: body_7.len() as u64,
                updated_at: 100,
                encrypted: true,
                client_id: Some("ws_A".to_string()),
                rev: 2,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        // PC A deleted the entire folder and pushed manifest with tombstones & dir_tombstone.
        let mut remote = SyncFolderManifest::default();
        remote.tombstones.insert(
            rel_1.clone(),
            ManifestTombstone {
                deleted_at: 200,
                deleted_sha256: sha256_hex(body_1),
                deleted_rev: 3,
                client_id: Some("ws_A".to_string()),
            },
        );
        remote.tombstones.insert(
            rel_7.clone(),
            ManifestTombstone {
                deleted_at: 200,
                deleted_sha256: sha256_hex(body_7),
                deleted_rev: 3,
                client_id: Some("ws_A".to_string()),
            },
        );
        remote.tombstones.insert(
            rel_8.clone(),
            ManifestTombstone {
                deleted_at: 200,
                deleted_sha256: sha256_hex(body_8_orig),
                deleted_rev: 3,
                client_id: Some("ws_A".to_string()),
            },
        );
        remote.dir_tombstones.insert(dir_rel.to_string(), 200);

        // 1. Stale cloud objects under tombstoned file or tombstoned dir must be skipped on pull.
        assert!(is_tombstoned_orphan_in_manifest(&remote, &rel_1));
        assert!(is_tombstoned_orphan_in_manifest(
            &remote,
            &format!("{dir_rel}/never-tracked-orphan.md")
        ));
        assert!(!is_tombstoned_orphan_in_manifest(&remote, "other/active.md"));

        // 2. Reconcile cleans both base-tracked 2-7 AND tombstone-matched 2-1,
        //    while preserving locally modified 2-8.
        let (removed, conflicts) =
            reconcile_remotely_deleted_local_files(pc_b, &remote, Some(&base), 10, "cloud_api");
        assert_eq!(removed, 2);
        assert_eq!(conflicts, 0);
        assert!(!pc_b.join(&rel_1).exists(), "tombstone-matched 2-1 must be deleted");
        assert!(!pc_b.join(&rel_7).exists(), "base-tracked 2-7 must be deleted");
        assert!(pc_b.join(&rel_8).exists(), "locally modified 2-8 must be preserved");
        assert!(dir_abs.is_dir(), "non-empty dir must remain while modified file exists");

        // 3. Once no modified file remains, sync_local_dirs_from_manifest removes the
        //    empty tombstoned directory even when local_base is None.
        std::fs::remove_file(pc_b.join(&rel_8)).unwrap();
        let (_, removed_dirs) = sync_local_dirs_from_manifest(pc_b, &remote, None, "cloud_api");
        assert_eq!(removed_dirs, 1);
        assert!(!dir_abs.exists(), "empty tombstoned folder must be removed");
    }

    #[test]
    fn issue_831_conflict_error_lists_every_conflicting_file_without_truncation() {
        let blocked: Vec<String> = (1..=10).map(|i| format!("dir/note_{i}.md")).collect();
        let msg = format_push_conflict_error(&blocked, 0);
        for f in &blocked {
            assert!(msg.contains(f), "expected full list to contain {f}, got: {msg}");
        }
        assert!(msg.contains("共 10 个文件"));

        let rename_conflicts: Vec<RenameConflictInfo> = (1..=6)
            .map(|i| RenameConflictInfo {
                kind: "same_name_create".to_string(),
                old_path: format!("dir/same_{i}.md"),
                new_path: format!("dir/same_{i}.md"),
                affected_file: String::new(),
            })
            .collect();
        let extra = vec!["dir/same_1.md".to_string(), "dir/extra_newer.md".to_string()];
        let msg2 = format_push_conflict_error_detailed(&extra, &rename_conflicts, 0);
        for i in 1..=6 {
            assert!(msg2.contains(&format!("dir/same_{i}.md")));
        }
        assert!(msg2.contains("dir/extra_newer.md"));
    }

    #[test]
    fn issue_833_partial_push_before_pull_must_not_resurrect_remotely_deleted_folder() {
        // Reproduce #833:
        // 1. Both PC A and PC B start synced with `01/02 同步目录2/2-3.md` and
        //    `01/02 同步目录-2/2-9.md`.
        // 2. PC A deletes `01/02 同步目录-2` (and `2-9.md`) and pushes shard A + manifest.json
        //    with `dir_tombstones["01/02 同步目录-2"] = 1000`.
        // 3. Before pulling, PC B modifies `2-3.md` and partially pushes (while `02 同步目录-2`
        //    still exists locally on PC B's disk!).
        // 4. PC B's push MUST NOT resurrect `01/02 同步目录-2` in `merged_dirs` or clear its
        //    tombstone; when PC B subsequently pulls, `2-9.md` and empty `02 同步目录-2` are
        //    cleanly removed and never recreated.
        let tmp = tempfile::tempdir().unwrap();
        let pc_b = tmp.path();
        let dir_keep = "01/02 同步目录2";
        let dir_del = "01/02 同步目录-2";
        let rel_keep = format!("{dir_keep}/2-3.md");
        let rel_del = format!("{dir_del}/2-9.md");
        std::fs::create_dir_all(pc_b.join(dir_keep)).unwrap();
        std::fs::create_dir_all(pc_b.join(dir_del)).unwrap();
        std::fs::write(pc_b.join(&rel_keep), b"v2 from B").unwrap();
        std::fs::write(pc_b.join(&rel_del), b"v1").unwrap();
        let sha_del = sha256_hex(b"v1");
        let sha_keep_v1 = sha256_hex(b"v1");
        let sha_keep_v2 = sha256_hex(b"v2 from B");

        let make_entry = |rel: &str, sha: &str, rev: u64, ts: i64, cid: &str| SyncFileManifestEntry {
            local_rel: rel.to_string(),
            remote_rel: rel.to_string(),
            sha256: sha.to_string(),
            size: 2,
            updated_at: ts,
            encrypted: false,
            client_id: Some(cid.to_string()),
            rev,
            prev_sha256: None,
            crypto_aad_rel: None,
        };

        // Shared initial baseline on PC B before PC A deleted `02 同步目录-2`
        let mut local_base = SyncFolderManifest::default();
        local_base.version = 2;
        local_base.updated_at = 900;
        local_base.dirs = vec!["01".into(), dir_keep.into(), dir_del.into()];
        local_base.files.insert(rel_keep.clone(), make_entry(&rel_keep, &sha_keep_v1, 1, 900, "ws_a"));
        local_base.files.insert(rel_del.clone(), make_entry(&rel_del, &sha_del, 1, 900, "ws_a"));

        // PC A deleted `01/02 同步目录-2` and pushed at t=1000
        let mut shard_a = SyncFolderManifest::default();
        shard_a.version = 2;
        shard_a.updated_at = 1000;
        shard_a.writer_client_id = Some("ws_a".into());
        shard_a.dirs = vec!["01".into(), dir_keep.into()];
        shard_a.files.insert(rel_keep.clone(), make_entry(&rel_keep, &sha_keep_v1, 1, 900, "ws_a"));
        shard_a.tombstones.insert(
            rel_del.clone(),
            ManifestTombstone {
                deleted_at: 1000,
                deleted_sha256: sha_del.clone(),
                deleted_rev: 2,
                client_id: Some("ws_a".into()),
            },
        );
        shard_a.dir_tombstones.insert(dir_del.into(), 1000);

        // PC B pushes `2-3.md` at t=1100 while stale `01/02 同步目录-2` is still on PC B's disk
        let mut local_dirs_b = Vec::new();
        collect_local_dirs(pc_b, pc_b, &mut local_dirs_b);
        assert!(local_dirs_b.contains(&dir_del.to_string()));

        let mut new_files_map_b = BTreeMap::new();
        new_files_map_b.insert(rel_keep.clone(), make_entry(&rel_keep, &sha_keep_v2, 2, 1100, "ws_b"));

        let mut shard_b = shard_a.clone();
        let (merged_dirs_b, locally_deleted_b) = merge_synced_dirs_for_push(
            &local_dirs_b,
            &new_files_map_b,
            &shard_a.dirs,
            &shard_a.dir_tombstones,
            true,
            Some(&local_base),
        );
        assert!(locally_deleted_b.is_empty());
        assert!(
            !merged_dirs_b.contains(&dir_del.to_string()),
            "stale remotely-deleted folder must NOT be resurrected into merged_dirs: {:?}",
            merged_dirs_b
        );
        assert!(merged_dirs_b.contains(&dir_keep.to_string()));

        reconcile_dir_tombstones_for_push(&mut shard_b.dir_tombstones, &merged_dirs_b, &locally_deleted_b);
        assert_eq!(
            shard_b.dir_tombstones.get(dir_del),
            Some(&1000),
            "remote dir_tombstone must remain intact after PC B's partial push"
        );
        shard_b.updated_at = 1100;
        shard_b.writer_client_id = Some("ws_b".into());
        shard_b.files = new_files_map_b;
        shard_b.dirs = merged_dirs_b;

        // Merging shard A + shard B on subsequent Pull keeps `02 同步目录-2` deleted
        let merged_cloud = merge_sharded_manifests(&[shard_a.clone(), shard_b.clone()]);
        assert!(!merged_cloud.dirs.contains(&dir_del.to_string()));
        assert_eq!(merged_cloud.dir_tombstones.get(dir_del), Some(&1000));

        // PC B pulls: removes `2-9.md` and prunes `02 同步目录-2`, and sync_local_dirs does NOT recreate it
        let (removed_files, conflicts) =
            reconcile_remotely_deleted_local_files(pc_b, &merged_cloud, Some(&local_base), 10, "cloud_api");
        assert_eq!(removed_files, 1);
        assert_eq!(conflicts, 0);
        let (created_dirs, _removed_dirs) =
            sync_local_dirs_from_manifest(pc_b, &merged_cloud, Some(&local_base), "cloud_api");
        assert_eq!(created_dirs, 0, "deleted folder must NOT be recreated by sync_local_dirs_from_manifest");
        assert!(!pc_b.join(dir_del).exists(), "deleted folder must be completely gone on PC B");
        assert!(pc_b.join(&rel_keep).is_file(), "kept folder and updated file must remain intact");

        // Edge case: AFTER PC B has synced the deletion (so `dir_del` is no longer in `local_base`),
        // intentionally recreating an empty folder with the same name IS synced and clears the tombstone.
        let mut post_pull_base = merged_cloud.clone();
        post_pull_base.dirs = vec!["01".into(), dir_keep.into()];
        let recreated_local_dirs = vec!["01".into(), dir_keep.into(), dir_del.into()];
        let (merged_after_recreate, _) = merge_synced_dirs_for_push(
            &recreated_local_dirs,
            &shard_b.files,
            &merged_cloud.dirs,
            &merged_cloud.dir_tombstones,
            true,
            Some(&post_pull_base),
        );
        assert!(
            merged_after_recreate.contains(&dir_del.to_string()),
            "intentionally recreating a previously deleted folder after pull must sync cleanly"
        );
        let mut next_tombstones = merged_cloud.dir_tombstones.clone();
        reconcile_dir_tombstones_for_push(&mut next_tombstones, &merged_after_recreate, &[]);
        assert!(!next_tombstones.contains_key(dir_del));
    }

    #[test]
    fn issue_835_baidu_auth_error_detection_and_terminal_failure_logging() {
        // errno=-6 (Invalid Bduss), 110, 111 must map to clear re-auth guidance
        let m6 = baidu_auth_error_message(-6, "Invalid Bduss").expect("-6 must be treated as auth error");
        assert!(m6.contains("errno=-6 Invalid Bduss"));
        assert!(m6.contains("重新授权登录百度网盘"));
        assert!(baidu_auth_error_message(110, "").is_some());
        assert!(baidu_auth_error_message(111, "Access token expired").is_some());
        // -9 (dir not found) and 0 (success) must NOT be treated as auth errors
        assert!(baidu_auth_error_message(-9, "file not exist").is_none());
        assert!(baidu_auth_error_message(0, "").is_none());

        // finalize_sync_command_result preserves Err while emitting terminal failure log/progress
        let res = finalize_sync_command_result("cloud_api", "pull", Err(m6.clone()));
        assert_eq!(res.unwrap_err(), m6);
    }

    #[test]
    fn issue_839_and_845_monotonic_rev_and_tombstone_prune_on_folder_rename_back() {
        let p_a = "01 测试文件夹/04 笔记同步测试/02 同步目录2/同步测试文件_2-3.md";
        let p_b = "01 测试文件夹/04 笔记同步测试/02 同步目录-2/同步测试文件_2-3.md";

        // Historical state: `02 同步目录2/2-3.md` was previously renamed away with deleted_rev = 3
        let mut stale_shard_b = SyncFolderManifest {
            version: 2,
            updated_at: 1_796_872_965,
            ..Default::default()
        };
        stale_shard_b.tombstones.insert(
            p_a.into(),
            ManifestTombstone {
                deleted_at: 1_796_872_301,
                deleted_sha256: "sha-2-3".into(),
                deleted_rev: 3,
                client_id: Some("ws_a954e".into()),
            },
        );
        stale_shard_b.files.insert(
            p_b.into(),
            SyncFileManifestEntry {
                local_rel: p_b.into(),
                remote_rel: p_b.into(),
                sha256: "sha-2-3".into(),
                size: 120,
                updated_at: 1_796_872_304,
                encrypted: false,
                client_id: Some("ws_a954e".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        // PC A renames `02 同步目录-2` back to `02 同步目录2`:
        // 1) next_entry_revision MUST exceed `deleted_rev = 3` -> rev = 4
        let (next_rev, _) = next_entry_revision(
            stale_shard_b.files.get(p_a),
            None,
            stale_shard_b.tombstones.get(p_a),
            None,
        );
        assert_eq!(next_rev, 4, "resurrected file rev must strictly exceed old tombstone deleted_rev");

        let mut new_files = BTreeMap::new();
        new_files.insert(
            p_a.into(),
            SyncFileManifestEntry {
                local_rel: p_a.into(),
                remote_rel: p_a.into(),
                sha256: "sha-2-3".into(),
                size: 120,
                updated_at: 1_796_878_319,
                encrypted: false,
                client_id: Some("ws_a954e".into()),
                rev: next_rev,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );

        // 2) record_safe_delete_tombstones clears the stale tombstone for live `p_a`
        //    and records a monotonic tombstone for `p_b`
        let mut next_tombstones = stale_shard_b.tombstones.clone();
        record_safe_delete_tombstones(&stale_shard_b.files, &new_files, &mut next_tombstones, "ws_a954e");
        assert!(
            !next_tombstones.contains_key(p_a),
            "pushed manifest must not retain stale tombstone for live resurrected path"
        );
        assert_eq!(next_tombstones.get(p_b).map(|t| t.deleted_rev), Some(2));

        let shard_a = SyncFolderManifest {
            version: 2,
            updated_at: 1_796_878_323,
            files: new_files,
            tombstones: next_tombstones,
            ..Default::default()
        };

        // 3) Merging PC A's new shard with PC B's stale shard (which still has deleted_rev = 3)
        //    MUST keep `p_a` alive and prune the stale tombstone so PC B downloads all files
        //    (#845) and PC A's subsequent edits never delete untouched siblings (#839)!
        let merged = merge_sharded_manifests_detailed(&[shard_a, stale_shard_b]).manifest;
        assert!(
            merged.files.contains_key(p_a),
            "resurrected file under renamed-back directory must survive shard merge"
        );
        assert!(!merged.tombstones.contains_key(p_a));
        assert!(!merged.files.contains_key(p_b));
    }

    #[test]
    fn issue_845_backwards_heal_same_client_legacy_tombstone() {
        // Legacy v5.5.4 cloud manifest where same client_id wrote rev=1 after its own deleted_rev=2
        let entry = SyncFileManifestEntry {
            local_rel: "dir/a.md".into(),
            remote_rel: "dir/a.md".into(),
            sha256: "same-sha".into(),
            size: 100,
            updated_at: 1_796_878_318,
            encrypted: false,
            client_id: Some("ws_a954e".into()),
            rev: 1,
            prev_sha256: None,
            crypto_aad_rel: None,
        };
        let older_same_client_tomb = ManifestTombstone {
            deleted_at: 1_796_878_242,
            deleted_sha256: "same-sha".into(),
            deleted_rev: 2,
            client_id: Some("ws_a954e".into()),
        };
        assert!(
            !tombstone_suppresses_entry(&older_same_client_tomb, &entry),
            "same-client older tombstone must not suppress a newer resurrection from the same device"
        );

        // A genuinely newer deletion from the same client MUST still suppress the older entry
        let newer_same_client_tomb = ManifestTombstone {
            deleted_at: 1_796_878_500,
            deleted_sha256: "same-sha".into(),
            deleted_rev: 2,
            client_id: Some("ws_a954e".into()),
        };
        assert!(tombstone_suppresses_entry(&newer_same_client_tomb, &entry));
    }

    #[test]
    fn issue_843_all_edited_files_in_renamed_dir_report_dir_rename() {
        let old1 = "01/02 同步目录2/同步测试文件_2-1.md";
        let old2 = "01/02 同步目录2/同步测试文件_2-2.md";
        let new1 = "01/02 同步目录-2/同步测试文件_2-1.md";
        let new2 = "01/02 同步目录-2/同步测试文件_2-2.md";

        let mut base = SyncFolderManifest::default();
        for (rel, sha) in [(old1, "sha1"), (old2, "sha2")] {
            base.files.insert(
                rel.into(),
                SyncFileManifestEntry {
                    local_rel: rel.into(),
                    remote_rel: rel.into(),
                    sha256: sha.into(),
                    size: 50,
                    updated_at: 100,
                    encrypted: false,
                    client_id: Some("ws_a".into()),
                    rev: 1,
                    prev_sha256: None,
                    crypto_aad_rel: None,
                },
            );
        }

        let mut remote = SyncFolderManifest::default();
        for (rel, sha) in [(new1, "sha1"), (new2, "sha2")] {
            remote.files.insert(
                rel.into(),
                SyncFileManifestEntry {
                    local_rel: rel.into(),
                    remote_rel: rel.into(),
                    sha256: sha.into(),
                    size: 50,
                    updated_at: 200,
                    encrypted: false,
                    client_id: Some("ws_a".into()),
                    rev: 1,
                    prev_sha256: None,
                    crypto_aad_rel: None,
                },
            );
        }

        let blocked = vec![old1.to_string(), old2.to_string()];
        let infos = analyze_push_rename_conflicts(&blocked, &remote, Some(&base), &BTreeMap::new());
        assert_eq!(infos.len(), 2, "both edited files under the renamed dir must be classified");
        assert!(infos.iter().all(|i| i.kind == "dir_rename"));

        let err = format_push_conflict_error_detailed(&blocked, &infos, 0);
        assert_eq!(
            err.matches("冲突类型：目录更名").count(),
            2,
            "both 2-1.md and 2-2.md must report 目录更名, got:\n{err}"
        );
        assert!(
            !err.contains("冲突类型：云端版本较新"),
            "second file must NOT fall through to 云端版本较新, got:\n{err}"
        );
    }

    #[test]
    fn issue_865_interrupted_dir_rename_preserves_local_rename_and_rejects_corrupt_pull() {
        let dir_a = tempfile::tempdir().unwrap();
        let pc_a = dir_a.path();

        let old_dir = "01 测试文件夹/04 笔记同步测试/02 同步目录-2";
        let new_dir = "01 测试文件夹/04 笔记同步测试/02 同步目录2";
        let old_rel = format!("{old_dir}/同步测试文件_2-1.md");
        let new_rel = format!("{new_dir}/同步测试文件_2-1.md");
        let content = b"# Sync test 2-1\n";
        let sha = sha256_hex(content);

        // Simulate baseline where `02 同步目录2` was previously renamed to `02 同步目录-2`
        // (so `new_rel` and `new_dir` exist in historical tombstones of BOTH `local_base` and `remote`).
        let mut local_base = SyncFolderManifest::default();
        local_base.dirs.push(old_dir.to_string());
        local_base.files.insert(
            old_rel.clone(),
            SyncFileManifestEntry {
                local_rel: old_rel.clone(),
                remote_rel: old_rel.clone(),
                sha256: sha.clone(),
                size: content.len() as u64,
                updated_at: 1000,
                encrypted: false,
                client_id: Some("ws_a".into()),
                rev: 2,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        local_base.tombstones.insert(
            new_rel.clone(),
            ManifestTombstone {
                deleted_at: 900,
                deleted_sha256: sha.clone(),
                deleted_rev: 2,
                client_id: Some("ws_a".into()),
            },
        );
        local_base.dir_tombstones.insert(new_dir.to_string(), 900);
        let remote_manifest = local_base.clone();

        // Now PC A renames `02 同步目录-2` -> `02 同步目录2` locally, marks pending push,
        // and network disconnects before push finishes!
        std::fs::create_dir_all(pc_a.join(new_dir)).unwrap();
        std::fs::write(pc_a.join(&new_rel), content).unwrap();
        mark_pending_local_push(pc_a, Some("文件夹改名触发自动上传"));
        assert!(has_pending_local_push(pc_a));

        // Even if a pull runs BEFORE the pending push resumes:
        // 1) `should_skip_pull_for_local_delete` must skip re-downloading `old_rel` because
        //    `remote_sha == local_base.sha` and `pending-push` is active.
        assert!(should_skip_pull_for_local_delete(
            pc_a,
            &pc_a.join(&old_rel),
            &old_rel,
            Some(sha.as_str()),
            Some(&local_base),
        ));
        //    Whereas if PC B genuinely modified `old_rel` on cloud (`sha_b != sha`), it MUST NOT skip!
        assert!(!should_skip_pull_for_local_delete(
            pc_a,
            &pc_a.join(&old_rel),
            &old_rel,
            Some("newer_remote_sha_from_pc_b"),
            Some(&local_base),
        ));

        // 2) `reconcile_remotely_deleted_local_files` MUST NOT delete `new_rel` due to the
        //    already-synced historical tombstone in `local_base.tombstones`!
        let (removed_files, conflicts) =
            reconcile_remotely_deleted_local_files(pc_a, &remote_manifest, Some(&local_base), 5, "cloud_api");
        assert_eq!(removed_files, 0, "locally renamed folder files must NOT be wiped by historical tombstone");
        assert_eq!(conflicts, 0);
        assert!(pc_a.join(&new_rel).is_file());

        // 3) `sync_local_dirs_from_manifest` MUST NOT recreate empty `old_dir` while push is pending!
        let (created_dirs, removed_dirs) =
            sync_local_dirs_from_manifest(pc_a, &remote_manifest, Some(&local_base), "cloud_api");
        assert_eq!(created_dirs, 0, "locally renamed-away old_dir must NOT be resurrected during pending push");
        assert_eq!(removed_dirs, 0);
        assert!(!pc_a.join(old_dir).exists());

        // 4) Incomplete / corrupt remote download MUST be rejected without overwriting intact local copy!
        let intact_path = pc_a.join(&new_rel);
        let corrupt_bytes = b"# Sync te"; // truncated mid-transfer
        let wrote = verify_and_write_pulled_file(
            &new_rel,
            &intact_path,
            corrupt_bytes,
            corrupt_bytes,
            Some(sha.as_str()),
            "cloud_api",
        )
        .unwrap();
        assert!(!wrote, "truncated/corrupt download must be rejected");
        assert_eq!(std::fs::read(&intact_path).unwrap(), content, "local copy must stay intact");

        // Once push completes cleanly, `clear_pending_local_push` clears the marker.
        clear_pending_local_push(pc_a);
        assert!(!has_pending_local_push(pc_a));
    }

    #[test]
    fn issue_893_baidu_batch_filemetas_chunks_and_parses_dlinks() {
        let ids: Vec<u64> = (1..=250).collect();
        let chunks = baidu_dlink_batch_chunks(&ids);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].len(), 100);
        assert_eq!(chunks[1].len(), 100);
        assert_eq!(chunks[2].len(), 50);
        assert_eq!(chunks[2][0], 201);
        assert!(baidu_dlink_batch_chunks(&[]).is_empty());

        let json = serde_json::json!({
            "errno": 0,
            "list": [
                {"fs_id": 11, "dlink": "https://d.pcs.baidu.com/file/aaa?fid=1"},
                {"fs_id": 12},
                {"dlink": "https://d.pcs.baidu.com/file/bbb?fid=2"},
                {"fs_id": 13, "dlink": ""},
                {"fs_id": 14, "dlink": "https://d.pcs.baidu.com/file/ccc?fid=3"}
            ]
        });
        let map = extract_baidu_dlinks_from_filemetas(&json);
        assert_eq!(map.len(), 2);
        assert_eq!(
            map.get(&11).map(String::as_str),
            Some("https://d.pcs.baidu.com/file/aaa?fid=1")
        );
        assert_eq!(
            map.get(&14).map(String::as_str),
            Some("https://d.pcs.baidu.com/file/ccc?fid=3")
        );
        assert!(!map.contains_key(&12));
        assert!(!map.contains_key(&13));

        // Non-zero errno / missing list yields no links (caller falls back per-file).
        assert!(extract_baidu_dlinks_from_filemetas(&serde_json::json!({"errno": 31034})).is_empty());
        assert!(extract_baidu_dlinks_from_filemetas(&serde_json::json!({"errno": 0, "list": []})).is_empty());
    }

    #[test]
    fn issue_893_pull_reuses_locally_renamed_files_by_sha_without_download() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        let content = b"# moved note\nsame bytes";
        let sha = sha256_hex(content);
        std::fs::create_dir_all(ws.join("old_dir")).unwrap();
        std::fs::create_dir_all(ws.join("new_dir")).unwrap();
        std::fs::write(ws.join("old_dir/note.md"), content).unwrap();
        // Same recorded sha/size in the baseline, but the local bytes were modified:
        // the content verification must refuse to reuse it.
        std::fs::write(ws.join("old_dir/corrupt.md"), b"different").unwrap();

        let mut base = SyncFolderManifest::default();
        base.files.insert(
            "old_dir/note.md".into(),
            SyncFileManifestEntry {
                local_rel: "old_dir/note.md".into(),
                remote_rel: "old_dir/note.md".into(),
                sha256: sha.clone(),
                size: content.len() as u64,
                ..Default::default()
            },
        );
        base.files.insert(
            "old_dir/corrupt.md".into(),
            SyncFileManifestEntry {
                local_rel: "old_dir/corrupt.md".into(),
                remote_rel: "old_dir/corrupt.md".into(),
                sha256: sha.clone(),
                size: content.len() as u64,
                ..Default::default()
            },
        );
        base.files.insert(
            "old_dir/stale_index.md".into(),
            SyncFileManifestEntry {
                local_rel: "old_dir/stale_index.md".into(),
                // Its remote path is still live (e.g. local copy deleted on this device):
                // it must never be moved away as a rename source.
                remote_rel: "live.md".into(),
                sha256: sha.clone(),
                size: content.len() as u64,
                ..Default::default()
            },
        );

        let new_entry = SyncFileManifestEntry {
            local_rel: "new_dir/note.md".into(),
            remote_rel: "new_dir/note.md".into(),
            sha256: sha.clone(),
            size: content.len() as u64,
            ..Default::default()
        };
        let live_entry = SyncFileManifestEntry {
            local_rel: "live.md".into(),
            remote_rel: "live.md".into(),
            sha256: sha.clone(),
            size: content.len() as u64,
            ..Default::default()
        };
        let mut new_manifest = SyncFolderManifest::default();
        new_manifest.files.insert("new_dir/note.md".into(), new_entry.clone());
        new_manifest.files.insert("live.md".into(), live_entry.clone());
        let mut remote_to_entry = BTreeMap::new();
        remote_to_entry.insert("new_dir/note.md".to_string(), new_entry);
        remote_to_entry.insert("live.md".to_string(), live_entry);

        let sources = build_reusable_local_sources(Some(&base), &new_manifest, &remote_to_entry);
        let candidates = sources.get(&sha).expect("sha bucket");
        assert!(!candidates.iter().any(|rel| rel == "live.md"));
        assert!(!candidates.iter().any(|rel| rel == "old_dir/stale_index.md"));

        let claimed = HashSet::new();
        let picked =
            find_reusable_local_source(ws, candidates, &sha, content.len() as u64, &claimed);
        assert_eq!(picked.as_deref(), Some("old_dir/note.md"));

        // A different expected size must not reuse the file.
        assert_eq!(
            find_reusable_local_source(ws, candidates, &sha, content.len() as u64 + 1, &claimed),
            None
        );
        // Once claimed, the source is no longer offered.
        let mut claimed = HashSet::new();
        claimed.insert("old_dir/note.md".to_string());
        assert_eq!(
            find_reusable_local_source(ws, candidates, &sha, content.len() as u64, &claimed),
            None
        );
        // After the local move, the candidate path no longer exists on disk.
        std::fs::rename(ws.join("old_dir/note.md"), ws.join("new_dir/note.md")).unwrap();
        assert_eq!(
            find_reusable_local_source(
                ws,
                candidates,
                &sha,
                content.len() as u64,
                &HashSet::new()
            ),
            None
        );
    }

    #[test]
    fn issue_903_plan_webdav_push_moves_detects_folder_and_file_renames_safely() {
        let sha_a = sha256_hex(b"unchanged A");
        let sha_b = sha256_hex(b"unchanged B");
        let sha_mod_old = sha256_hex(b"old C");
        let sha_mod_new = sha256_hex(b"edited C");
        let sha_del = sha256_hex(b"deleted D");
        let sha_solo = sha256_hex(b"solo note");

        let mut manifest = SyncFolderManifest::default();
        for (rel, sha) in [
            ("docs/a.md", &sha_a),
            ("docs/sub/b.md", &sha_b),
            ("docs/c.md", &sha_mod_old),
            ("docs/d.md", &sha_del),
            ("old_solo.md", &sha_solo),
        ] {
            manifest.files.insert(
                rel.into(),
                SyncFileManifestEntry {
                    local_rel: rel.into(),
                    remote_rel: rel.into(),
                    sha256: sha.clone(),
                    size: 16,
                    ..Default::default()
                },
            );
        }
        let base = manifest.clone();

        // Offline: renamed docs/ -> archive/, edited c.md, deleted d.md, renamed old_solo.md -> new_solo.md
        let local_entries = vec![
            ("archive/a.md".to_string(), sha_a.clone()),
            ("archive/sub/b.md".to_string(), sha_b.clone()),
            ("archive/c.md".to_string(), sha_mod_new.clone()),
            ("new_solo.md".to_string(), sha_solo.clone()),
        ];

        let plan = plan_webdav_push_moves(
            &local_entries,
            &manifest,
            Some(&base),
            &BTreeMap::new(),
            false,
            false,
            "client-a",
        );

        assert_eq!(plan.dir_moves.len(), 1);
        assert_eq!(plan.dir_moves[0].old_dir, "docs");
        assert_eq!(plan.dir_moves[0].new_dir, "archive");
        assert_eq!(
            plan.dir_moves[0].unchanged_files,
            vec![
                ("docs/a.md".to_string(), "archive/a.md".to_string()),
                ("docs/sub/b.md".to_string(), "archive/sub/b.md".to_string()),
            ]
        );
        assert_eq!(plan.dir_moves[0].deleted_inside, vec!["docs/d.md".to_string()]);
        assert_eq!(plan.file_moves.len(), 1);
        assert_eq!(plan.file_moves[0].old_rel, "old_solo.md");
        assert_eq!(plan.file_moves[0].new_rel, "new_solo.md");

        // Encrypted mode must return an empty plan (AEAD binds local_rel as AAD).
        let enc_plan = plan_webdav_push_moves(
            &local_entries,
            &manifest,
            Some(&base),
            &BTreeMap::new(),
            false,
            true,
            "client-a",
        );
        assert!(enc_plan.dir_moves.is_empty());
        assert!(enc_plan.file_moves.is_empty());

        // Must NOT issue folder MOVE if another device updated a file inside old_dir.
        let mut remote_modified = manifest.clone();
        remote_modified.files.get_mut("docs/a.md").unwrap().sha256 = sha256_hex(b"peer edit");
        remote_modified.files.get_mut("docs/a.md").unwrap().client_id = Some("client-b".into());
        let blocked_plan = plan_webdav_push_moves(
            &local_entries,
            &remote_modified,
            Some(&base),
            &BTreeMap::new(),
            false,
            false,
            "client-a",
        );
        assert!(blocked_plan.dir_moves.is_empty());
    }

    #[test]
    fn issue_903_sync_check_local_unsynced_under_path_reports_dirty_added_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("folder")).unwrap();
        std::fs::write(ws.join("folder/a.md"), b"hello").unwrap();
        std::fs::write(ws.join("folder/b.md"), b"world").unwrap();

        let mut base = SyncFolderManifest::default();
        base.files.insert(
            "folder/a.md".into(),
            SyncFileManifestEntry {
                local_rel: "folder/a.md".into(),
                remote_rel: "folder/a.md".into(),
                sha256: sha256_hex(b"hello"),
                size: 5,
                ..Default::default()
            },
        );
        base.files.insert(
            "folder/b.md".into(),
            SyncFileManifestEntry {
                local_rel: "folder/b.md".into(),
                remote_rel: "folder/b.md".into(),
                sha256: sha256_hex(b"world"),
                size: 5,
                ..Default::default()
            },
        );
        write_local_base_manifest(ws, &base);

        // Clean state: nothing unsynced.
        let clean = sync_check_local_unsynced_under_path(
            ws.to_string_lossy().into_owned(),
            ws.join("folder").to_string_lossy().into_owned(),
            true,
            None,
        )
        .unwrap();
        assert!(!clean.has_unsynced);
        assert!(clean.unsynced_files.is_empty());

        // Modify a.md and add c.md -> both reported as unsynced.
        std::fs::write(ws.join("folder/a.md"), b"hello edited").unwrap();
        std::fs::write(ws.join("folder/c.md"), b"new file").unwrap();
        let dirty = sync_check_local_unsynced_under_path(
            ws.to_string_lossy().into_owned(),
            ws.join("folder").to_string_lossy().into_owned(),
            true,
            None,
        )
        .unwrap();
        assert!(dirty.has_unsynced);
        assert_eq!(
            dirty.unsynced_files,
            vec!["folder/a.md".to_string(), "folder/c.md".to_string()]
        );
    }

    #[tokio::test]
    async fn issue_903_webdav_folder_rename_uses_http_move_and_skips_unchanged_puts() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        #[derive(Default)]
        struct MockDavState {
            files: HashMap<String, Vec<u8>>,
            requests: Vec<(String, String)>,
            reject_move_405: bool,
        }

        async fn spawn_mock_webdav(
            state: std::sync::Arc<std::sync::Mutex<MockDavState>>,
        ) -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let state = state.clone();
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        let header_end;
                        loop {
                            let Ok(n) = stream.read(&mut tmp).await else {
                                return;
                            };
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = pos + 4;
                                break;
                            }
                        }
                        let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
                        let mut lines = header_str.lines();
                        let req_line = lines.next().unwrap_or("");
                        let mut parts = req_line.split_whitespace();
                        let method = parts.next().unwrap_or("GET").to_string();
                        let path = parts.next().unwrap_or("/").to_string();
                        let mut content_len = 0usize;
                        let mut destination: Option<String> = None;
                        for line in lines {
                            if let Some((k, v)) = line.split_once(':') {
                                let kl = k.trim().to_ascii_lowercase();
                                if kl == "content-length" {
                                    content_len = v.trim().parse().unwrap_or(0);
                                } else if kl == "destination" {
                                    destination = Some(v.trim().to_string());
                                }
                            }
                        }
                        while buf.len() < header_end + content_len {
                            let Ok(n) = stream.read(&mut tmp).await else {
                                break;
                            };
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&tmp[..n]);
                        }
                        let body = buf[header_end..(header_end + content_len).min(buf.len())].to_vec();

                        let (status, resp_body) = {
                            let mut st = state.lock().unwrap();
                            st.requests.push((method.clone(), path.clone()));
                            match method.as_str() {
                                "MKCOL" => ("201 Created", Vec::new()),
                                "PUT" => {
                                    st.files.insert(path.clone(), body);
                                    ("201 Created", Vec::new())
                                }
                                "GET" => {
                                    if let Some(b) = st.files.get(&path) {
                                        ("200 OK", b.clone())
                                    } else {
                                        ("404 Not Found", Vec::new())
                                    }
                                }
                                "DELETE" => {
                                    st.files.remove(&path);
                                    ("204 No Content", Vec::new())
                                }
                                "PROPFIND" => {
                                    // Minimal multistatus listing files under `path`
                                    let prefix = if path.ends_with('/') {
                                        path.clone()
                                    } else {
                                        format!("{path}/")
                                    };
                                    let mut xml = String::from(
                                        r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">"#,
                                    );
                                    for k in st.files.keys() {
                                        if k.starts_with(&prefix) {
                                            xml.push_str(&format!(
                                                "<d:response><d:href>{k}</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                                            ));
                                        }
                                    }
                                    xml.push_str("</d:multistatus>");
                                    ("207 Multi-Status", xml.into_bytes())
                                }
                                "MOVE" => {
                                    if st.reject_move_405 {
                                        ("405 Method Not Allowed", Vec::new())
                                    } else if let Some(dest) = destination {
                                        let dst_path = dest
                                            .splitn(4, '/')
                                            .nth(3)
                                            .map(|p| format!("/{p}"))
                                            .unwrap_or(dest);
                                        let src_clean = path.trim_end_matches('/').to_string();
                                        let dst_clean = dst_path.trim_end_matches('/').to_string();
                                        let moved: Vec<(String, Vec<u8>)> = st
                                            .files
                                            .iter()
                                            .filter(|(k, _)| {
                                                *k == &src_clean
                                                    || k.starts_with(&format!("{src_clean}/"))
                                            })
                                            .map(|(k, v)| (k.clone(), v.clone()))
                                            .collect();
                                        for (k, _) in &moved {
                                            st.files.remove(k);
                                        }
                                        for (k, v) in moved {
                                            let suffix = &k[src_clean.len()..];
                                            st.files.insert(format!("{dst_clean}{suffix}"), v);
                                        }
                                        ("201 Created", Vec::new())
                                    } else {
                                        ("400 Bad Request", Vec::new())
                                    }
                                }
                                _ => ("405 Method Not Allowed", Vec::new()),
                            }
                        };

                        let response = format!(
                            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            resp_body.len()
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        let _ = stream.write_all(&resp_body).await;
                        let _ = stream.shutdown().await;
                    });
                }
            });
            format!("http://127.0.0.1:{}", addr.port())
        }

        // Scenario 1: Initial push -> rename folder + edit 1 file -> second push uses MOVE & skips unchanged PUTs.
        let state = std::sync::Arc::new(std::sync::Mutex::new(MockDavState::default()));
        let base_url = spawn_mock_webdav(state.clone()).await;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("notes")).unwrap();
        std::fs::write(ws.join("notes/keep1.md"), b"unchanged content 1").unwrap();
        std::fs::write(ws.join("notes/keep2.md"), b"unchanged content 2").unwrap();
        std::fs::write(ws.join("notes/editme.md"), b"version 1").unwrap();
        std::fs::write(ws.join("notes/removeme.md"), b"gone offline").unwrap();

        let r1 = webdav_push_workspace_inner(
            ws.to_string_lossy().into_owned(),
            base_url.clone(),
            "u".into(),
            "p".into(),
            "/SoloMD".into(),
            Some(false),
            None,
            Some(false),
            Some(false),
            Some(5),
            Some(false),
            None,
        )
        .await
        .unwrap();
        assert_eq!(r1.uploaded, 4);

        // Simulate offline folder rename + 1 edit + 1 delete.
        std::fs::rename(ws.join("notes"), ws.join("renamed_notes")).unwrap();
        std::fs::write(ws.join("renamed_notes/editme.md"), b"version 2 edited").unwrap();
        std::fs::remove_file(ws.join("renamed_notes/removeme.md")).unwrap();
        state.lock().unwrap().requests.clear();

        let r2 = webdav_push_workspace_inner(
            ws.to_string_lossy().into_owned(),
            base_url.clone(),
            "u".into(),
            "p".into(),
            "/SoloMD".into(),
            Some(false),
            None,
            Some(false),
            Some(false),
            Some(5),
            Some(false),
            None,
        )
        .await
        .unwrap();

        // Only `renamed_notes/editme.md` should have been PUT; `keep1.md` & `keep2.md` moved via MOVE!
        assert_eq!(r2.uploaded, 1, "only modified file inside renamed folder should upload");
        let st = state.lock().unwrap();
        assert!(
            st.requests
                .iter()
                .any(|(m, p)| m == "MOVE" && p.ends_with("/SoloMD/notes/")),
            "expected WebDAV MOVE on /SoloMD/notes/, got: {:?}",
            st.requests
        );
        assert!(
            !st.requests
                .iter()
                .any(|(m, p)| m == "PUT" && (p.contains("keep1.md") || p.contains("keep2.md"))),
            "unchanged files inside renamed folder must NOT be PUT: {:?}",
            st.requests
        );
        assert!(
            st.files.contains_key("/SoloMD/renamed_notes/keep1.md")
                && st.files.contains_key("/SoloMD/renamed_notes/keep2.md")
                && st.files.get("/SoloMD/renamed_notes/editme.md").map(|v| v.as_slice())
                    == Some(b"version 2 edited".as_slice())
                && !st.files.contains_key("/SoloMD/renamed_notes/removeme.md"),
            "remote files after MOVE + delta PUT + orphan DELETE should match local state"
        );
        drop(st);

        // Scenario 2: Server returning 405 on MOVE gracefully falls back to PUT without failing.
        state.lock().unwrap().reject_move_405 = true;
        std::fs::rename(ws.join("renamed_notes"), ws.join("fallback_notes")).unwrap();
        let r3 = webdav_push_workspace_inner(
            ws.to_string_lossy().into_owned(),
            base_url,
            "u".into(),
            "p".into(),
            "/SoloMD".into(),
            Some(false),
            None,
            Some(false),
            Some(false),
            Some(5),
            Some(false),
            None,
        )
        .await
        .unwrap();
        assert_eq!(r3.uploaded, 3, "405 MOVE fallback must upload all 3 files cleanly");
    }

    #[test]
    fn issue_903_baidu_move_request_selects_rename_vs_move() {
        // Same-parent folder rename uses `opera=rename`
        assert_eq!(
            build_baidu_move_request("/apps/SoloMD/MyVault", "notes", "archive"),
            Some(BaiduMoveOp::Rename {
                old_full: "/apps/SoloMD/MyVault/notes".into(),
                new_name: "archive".into(),
            })
        );
        // Same-parent nested file rename uses `opera=rename`
        assert_eq!(
            build_baidu_move_request("/apps/SoloMD/MyVault/", "docs/old.md", "docs/new.md"),
            Some(BaiduMoveOp::Rename {
                old_full: "/apps/SoloMD/MyVault/docs/old.md".into(),
                new_name: "new.md".into(),
            })
        );
        // Cross-directory move/rename uses `opera=move` with `dest_dir`
        assert_eq!(
            build_baidu_move_request("/apps/SoloMD/MyVault", "a/old.md", "b/sub/new.md"),
            Some(BaiduMoveOp::Move {
                old_full: "/apps/SoloMD/MyVault/a/old.md".into(),
                dest_dir: "/apps/SoloMD/MyVault/b/sub".into(),
                new_name: "new.md".into(),
            })
        );
        // Identical or empty paths are rejected safely
        assert_eq!(
            build_baidu_move_request("/apps/SoloMD/MyVault", "notes", "notes"),
            None
        );
        assert_eq!(
            build_baidu_move_request("/apps/SoloMD/MyVault", "", "notes"),
            None
        );
    }

    #[test]
    fn issue_903_baidu_filemanager_move_response_parsing() {
        // Clean success
        let ok = serde_json::json!({
            "errno": 0,
            "info": [{ "errno": 0, "path": "/apps/SoloMD/MyVault/notes" }]
        });
        assert_eq!(parse_baidu_filemanager_move_response(&ok), Ok(true));

        // Top-level errno=0 but per-item conflict (-8 target exists) -> safe fallback Ok(false)
        let item_conflict = serde_json::json!({
            "errno": 0,
            "info": [{ "errno": -8, "path": "/apps/SoloMD/MyVault/notes" }]
        });
        assert_eq!(
            parse_baidu_filemanager_move_response(&item_conflict),
            Ok(false)
        );

        // Top-level non-auth error (e.g. 12 batch failure) -> safe fallback Ok(false)
        let batch_err = serde_json::json!({ "errno": 12, "errmsg": "batch failed" });
        assert_eq!(parse_baidu_filemanager_move_response(&batch_err), Ok(false));

        // Auth error (-6 invalid token) -> propagate Err so sync stops cleanly
        let auth_err = serde_json::json!({ "errno": -6, "errmsg": "invalid access token" });
        assert!(parse_baidu_filemanager_move_response(&auth_err).is_err());
    }

    #[test]
    fn issue_903_baidu_move_transport_error_redacts_access_token() {
        let raw = "error sending request for url (https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&opera=rename&access_token=SECRET_LIVE_TOKEN_12345): operation timed out";
        let safe = sanitize_sync_error_message(raw);
        assert!(
            !safe.contains("SECRET_LIVE_TOKEN_12345"),
            "access_token must never leak into sync logs: {safe}"
        );
    }

    #[test]
    fn issue_925_self_deleted_then_recreated_files_are_not_skipped_or_reverse_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();

        // Simulate PC A deleting `01/a.md` during a delete-push, AND copying `01/a.md`
        // back onto disk BEFORE `write_local_base_manifest_after_push` runs.
        std::fs::create_dir_all(ws.join("01")).unwrap();
        std::fs::write(ws.join("01/a.md"), b"same content").unwrap();
        let sha = sha256_hex(b"same content");

        let mut prev_base = SyncFolderManifest::default();
        prev_base.files.insert(
            "01/a.md".into(),
            SyncFileManifestEntry {
                local_rel: "01/a.md".into(),
                remote_rel: "notes/01/a.md.enc".into(),
                sha256: sha.clone(),
                size: 12,
                updated_at: 100,
                encrypted: true,
                client_id: Some("ws_A".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        prev_base.dirs.push("01".into());

        // Remote manifest written by PC A's delete-push: `01/a.md` removed, tombstoned by ws_A.
        let mut remote_after_del = SyncFolderManifest::default();
        remote_after_del.writer_client_id = Some("ws_A".into());
        remote_after_del.tombstones.insert(
            "01/a.md".into(),
            ManifestTombstone {
                deleted_at: 200,
                deleted_sha256: sha.clone(),
                deleted_rev: 2,
                client_id: Some("ws_A".into()),
            },
        );

        write_local_base_manifest_after_push(ws, &remote_after_del, Some(&prev_base), &HashSet::new());
        let saved_base = read_local_base_manifest(ws).unwrap();
        assert!(
            !saved_base.files.contains_key("01/a.md"),
            "#925: self-deleted file recreated on disk mid-push must NOT remain in local_base"
        );
        assert!(
            !saved_base.dirs.iter().any(|d| d == "01"),
            "#925: self-deleted dir recreated on disk mid-push must NOT remain in local_base.dirs"
        );

        // Defense-in-depth: even if a stale base entry existed, a self-authored tombstone
        // must classify the recreated file as UploadNew on PC A, while still SkipRemotelyRemoved on PC B!
        let self_tomb = remote_after_del.tombstones.get("01/a.md");
        assert_eq!(
            classify_absent_from_remote_on_push_with_tombstone(
                true,
                "01/a.md",
                &sha,
                Some(&sha),
                self_tomb,
                "ws_A",
            ),
            AbsentFromRemoteDisposition::UploadNew,
            "PC A recreating its own deleted file must upload it"
        );
        assert_eq!(
            classify_absent_from_remote_on_push_with_tombstone(
                true,
                "01/a.md",
                &sha,
                Some(&sha),
                self_tomb,
                "ws_B",
            ),
            AbsentFromRemoteDisposition::SkipRemotelyRemoved,
            "PC B must still respect PC A's remote deletion"
        );
    }

    #[test]
    fn issue_924_baidu_encrypted_categorized_folder_rename_plans_server_moves_and_preserves_aad() {
        let mut remote = SyncFolderManifest::default();
        let old_cat = map_categorized_rel_path("old_dir/note1.md", true);
        let new_cat = map_categorized_rel_path("new_dir/note1.md", true);
        remote.files.insert(
            "old_dir/note1.md".into(),
            SyncFileManifestEntry {
                local_rel: "old_dir/note1.md".into(),
                remote_rel: format!("{old_cat}.enc"),
                sha256: "sha_note1".into(),
                size: 100,
                updated_at: 10,
                encrypted: true,
                client_id: Some("ws_A".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        let local_base = remote.clone();
        let local_entries = vec![("new_dir/note1.md".to_string(), "sha_note1".to_string())];

        // Baidu (allow_encrypted = true, cat_files = true, encrypted = true):
        // #934 — whole-folder rename now promotes to a single server-side dir_move
        // (1 Baidu `opera=rename` call instead of N per-file moves).
        let plan = plan_cloud_push_moves(
            &local_entries,
            &remote,
            Some(&local_base),
            &BTreeMap::new(),
            true,
            true,
            "ws_A",
            true,
        );
        assert_eq!(plan.dir_moves.len(), 1);
        assert_eq!(plan.dir_moves[0].old_dir, "old_dir");
        assert_eq!(plan.dir_moves[0].new_dir, "new_dir");
        assert_eq!(plan.file_moves.len(), 0);

        // Verify ciphertext encrypted under original AAD decrypts cleanly across
        // single rename (`old_dir -> new_dir`), chained rename (`new_dir -> final_dir`),
        // and fresh edit re-upload (clearing `crypto_aad_rel: None`).
        let old_entry = remote.files.get("old_dir/note1.md").unwrap();
        let aad_after_first = resolve_moved_crypto_aad(old_entry, true);
        assert_eq!(aad_after_first.as_deref(), Some("old_dir/note1.md"));

        let moved_once = SyncFileManifestEntry {
            local_rel: "new_dir/note1.md".into(),
            remote_rel: format!("{new_cat}.enc"),
            crypto_aad_rel: aad_after_first,
            ..old_entry.clone()
        };
        let aad_after_second = resolve_moved_crypto_aad(&moved_once, true);
        assert_eq!(
            aad_after_second.as_deref(),
            Some("old_dir/note1.md"),
            "chained rename must preserve the original pre-rename AEAD AAD"
        );
        assert_eq!(resolve_moved_crypto_aad(&moved_once, false), None);

        let key = [0x42u8; 32];
        let ct = super::super::crypto::encrypt_bytes(&key, "old_dir/note1.md", b"secret note").unwrap();
        let final_cat = map_categorized_rel_path("final_dir/note1.md", true);
        let pt = decrypt_cloud_enc_bytes(
            &key,
            "final_dir/note1.md",
            &format!("{final_cat}.enc"),
            aad_after_second.as_deref(),
            &ct,
        )
        .unwrap();
        assert_eq!(pt, b"secret note");

        // Wrong AAD without manifest_aad fails cleanly instead of silently corrupting
        assert!(
            decrypt_cloud_enc_bytes(
                &key,
                "final_dir/note1.md",
                &format!("{final_cat}.enc"),
                None,
                &ct,
            )
            .is_err()
        );
    }

    #[test]
    fn issue_934_baidu_categorized_folder_rename_uses_single_dir_move_and_protects_category_roots() {
        let mut remote = SyncFolderManifest::default();
        let mut local_entries: Vec<(String, String)> = Vec::new();
        for idx in 1..=10 {
            let old_rel = format!("01 测试文件夹/04 笔记同步测试/02 同步目录2/同步测试文件_2-{idx}.md");
            let new_rel = format!("01 测试文件夹/04 笔记同步测试/02 同步目录-2/同步测试文件_2-{idx}.md");
            let sha = format!("sha_file_{idx}");
            let old_cat = map_categorized_rel_path(&old_rel, true);
            remote.files.insert(
                old_rel.clone(),
                SyncFileManifestEntry {
                    local_rel: old_rel,
                    remote_rel: format!("{old_cat}.enc"),
                    sha256: sha.clone(),
                    size: 120,
                    updated_at: 100,
                    encrypted: true,
                    client_id: Some("ws_A".into()),
                    rev: 1,
                    prev_sha256: None,
                    crypto_aad_rel: None,
                },
            );
            local_entries.push((new_rel, sha));
        }
        let local_base = remote.clone();

        let plan = plan_cloud_push_moves(
            &local_entries,
            &remote,
            Some(&local_base),
            &BTreeMap::new(),
            true,
            true,
            "ws_A",
            true,
        );
        assert_eq!(plan.dir_moves.len(), 1, "10-file renamed folder must emit 1 dir_move");
        assert_eq!(plan.file_moves.len(), 0, "no redundant per-file moves when dir_move covers folder");
        assert_eq!(plan.dir_moves[0].old_dir, "01 测试文件夹/04 笔记同步测试/02 同步目录2");
        assert_eq!(plan.dir_moves[0].new_dir, "01 测试文件夹/04 笔记同步测试/02 同步目录-2");
        assert_eq!(plan.dir_moves[0].unchanged_files.len(), 10);

        // Guard: reserved virtual root category directories must never be dir-moved in categorized mode.
        let mut cat_remote = SyncFolderManifest::default();
        cat_remote.files.insert(
            "笔记文档/a.md".into(),
            SyncFileManifestEntry {
                local_rel: "笔记文档/a.md".into(),
                remote_rel: "笔记文档/a.md.enc".into(),
                sha256: "sha_a".into(),
                size: 50,
                updated_at: 100,
                encrypted: true,
                client_id: Some("ws_A".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        let cat_base = cat_remote.clone();
        let cat_plan = plan_cloud_push_moves(
            &[("归档/a.md".into(), "sha_a".into())],
            &cat_remote,
            Some(&cat_base),
            &BTreeMap::new(),
            true,
            true,
            "ws_A",
            true,
        );
        assert_eq!(cat_plan.dir_moves.len(), 0, "reserved category root must not be dir-moved");
        assert_eq!(cat_plan.file_moves.len(), 1, "falls back cleanly to per-file move");
    }

    #[test]
    fn issue_979_per_backend_local_base_isolation_prevents_new_file_loss() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let vault_root = tmp.path().join("onedrive_parent").join("SoloMD");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(vault_root.parent().unwrap()).unwrap();

        // 1. Existing synced note previously pushed to Baidu (isolated baseline)
        let old_path = ws.join("old.md");
        std::fs::write(&old_path, "old content").unwrap();
        let old_sha = sha256_hex(b"old content");
        let mut baidu_remote = SyncFolderManifest::default();
        baidu_remote.files.insert(
            "old.md".into(),
            SyncFileManifestEntry {
                local_rel: "old.md".into(),
                remote_rel: "old.md".into(),
                sha256: old_sha.clone(),
                size: 11,
                updated_at: 100,
                encrypted: false,
                client_id: Some("ws_A".into()),
                rev: 1,
                prev_sha256: None,
                crypto_aad_rel: None,
            },
        );
        // Simulate legacy manifest.json existing before upgrade, then Baidu migrating first
        write_local_base_manifest(&ws, &baidu_remote);
        write_local_base_manifest_for_backend(&ws, "cloud_api_baidu", &baidu_remote);
        assert!(
            !ws.join(SYNC_MANIFEST_REL).exists(),
            "legacy manifest.json should be archived once scoped baselines are active"
        );
        assert!(
            read_local_base_manifest_for_backend(&ws, "cloud_api_r2").is_none(),
            "newly added backend must start with None baseline instead of inheriting legacy manifest"
        );

        // 2. User creates a brand-new empty note locally (NOT yet pushed to Baidu)
        let new_path = ws.join("new_empty.md");
        std::fs::write(&new_path, "").unwrap();
        let new_sha = sha256_hex(b"");

        // 3. Another backend (local_vault) pushes all files (including new_empty.md)
        let res = cloud_vault_push_options_inner(&ws, &vault_root, "", false, true, false, 5).unwrap();
        assert!(res.uploaded >= 2);

        // 4. Baidu (`cloud_api_baidu`) reads ITS OWN isolated local_base -> MUST NOT contain new_empty.md!
        let baidu_base = read_local_base_manifest_for_backend(&ws, "cloud_api_baidu").unwrap();
        assert!(baidu_base.files.contains_key("old.md"));
        assert!(
            !baidu_base.files.contains_key("new_empty.md"),
            "local_vault push must NEVER poison cloud_api_baidu's local baseline"
        );
        let disp = classify_absent_from_remote_on_push_with_tombstone(
            true,
            "new_empty.md",
            &new_sha,
            baidu_base.files.get("new_empty.md").map(|e| e.sha256.as_str()),
            None,
            "ws_A",
        );
        assert_eq!(
            disp,
            AbsentFromRemoteDisposition::UploadNew,
            "newly created file must be uploaded to Baidu, NEVER classified as remotely deleted"
        );

        // 5. Per-backend pre-rename unsynced check detects new_empty.md for cloud_api_baidu
        //    even though local_vault has a newer mtime baseline that already contains it!
        let unsynced_baidu = sync_check_local_unsynced_under_path(
            ws.to_string_lossy().into_owned(),
            new_path.to_string_lossy().into_owned(),
            false,
            Some(vec!["cloud_api_baidu".to_string()]),
        )
        .unwrap();
        assert!(
            unsynced_baidu.has_unsynced,
            "baidu active backend must still see new_empty.md as unsynced"
        );
        let unsynced_vault = sync_check_local_unsynced_under_path(
            ws.to_string_lossy().into_owned(),
            new_path.to_string_lossy().into_owned(),
            false,
            Some(vec!["local_vault".to_string()]),
        )
        .unwrap();
        assert!(
            !unsynced_vault.has_unsynced,
            "local_vault already pushed new_empty.md"
        );

        // 6. Per-backend pending-push guard: clearing local_vault does NOT clear cloud_api_baidu
        mark_pending_local_push(&ws, Some("local delete"));
        clear_pending_local_push_for_backend(&ws, "local_vault");
        assert!(
            has_pending_local_push(&ws),
            "cloud_api_baidu still has pending push protection after local_vault clears"
        );
        clear_pending_local_push_for_backend(&ws, "cloud_api_baidu");
        assert!(!has_pending_local_push(&ws));

        // 7. #980 — Pushing to a missing parent (`uninstalled_onedrive/SoloMD`) OR a missing
        //    uninstalled root (`OneDrive` under an existing home dir) both fail cleanly.
        let ghost_nested = tmp.path().join("uninstalled_onedrive").join("SoloMD");
        let ghost_err = cloud_vault_push_options_inner(&ws, &ghost_nested, "", false, true, false, 5);
        assert!(ghost_err.is_err(), "must not recreate uninstalled cloud drive parent dir");
        assert!(!ghost_nested.exists());

        let ghost_root = tmp.path().join("OneDrive");
        let root_err = cloud_vault_push_options_inner(&ws, &ghost_root, "", false, true, false, 5);
        assert!(root_err.is_err(), "must not recreate uninstalled cloud drive root dir");
        assert!(!ghost_root.exists());

        // 8. canonical_base_backend_key trims & lowercases inputs
        assert_eq!(canonical_base_backend_key(" Cloud_Vault ", None), "local_vault");
        assert_eq!(canonical_base_backend_key(" WebDAV ", None), "webdav");
        assert_eq!(
            canonical_base_backend_key(" CLOUD_API ", Some(" Baidu ")),
            "cloud_api_baidu"
        );
    }

    #[test]
    fn issue_999_redact_url_userinfo_and_format_error_chain() {
        assert_eq!(
            redact_url_userinfo("https://alice:s3cr3t@dav.internal.local:8443/remote.php/dav"),
            "https://[REDACTED]@dav.internal.local:8443/remote.php/dav"
        );
        assert_eq!(
            redact_url_userinfo("https://dav.internal.local/remote.php/dav?email=a@b.com"),
            "https://dav.internal.local/remote.php/dav?email=a@b.com"
        );
        assert_eq!(redact_url_userinfo("/relative/path"), "/relative/path");

        #[derive(Debug)]
        struct ChainErr {
            msg: &'static str,
            src: Option<Box<ChainErr>>,
        }
        impl std::fmt::Display for ChainErr {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.msg)
            }
        }
        impl std::error::Error for ChainErr {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.src.as_deref().map(|s| s as &(dyn std::error::Error + 'static))
            }
        }

        let err = ChainErr {
            msg: "error sending request for url (https://dav.internal.local/)",
            src: Some(Box::new(ChainErr {
                msg: "client error (Connect)",
                src: Some(Box::new(ChainErr {
                    msg: "invalid peer certificate: UnknownIssuer",
                    src: None,
                })),
            })),
        };
        assert_eq!(
            format_error_chain(&err),
            "error sending request for url (https://dav.internal.local/): client error (Connect): invalid peer certificate: UnknownIssuer"
        );

        let leaked = "error sending request for url (https://alice:s3cr3t@dav.internal.local/remote.php/dav?access_token=TOK1&next=https://bob:pw2@other.local/?access_token=TOK2): UnknownIssuer";
        let safe = sanitize_sync_error_message(leaked);
        assert!(!safe.contains("s3cr3t"), "password leaked: {safe}");
        assert!(!safe.contains("pw2"), "second password leaked: {safe}");
        assert!(!safe.contains("TOK1"), "first token leaked: {safe}");
        assert!(!safe.contains("TOK2"), "second token leaked: {safe}");
        assert!(safe.contains("https://[REDACTED]@dav.internal.local/remote.php/dav?access_token=[REDACTED]"));
        assert!(safe.contains("https://[REDACTED]@other.local/?access_token=[REDACTED]"));
        assert_eq!(
            sanitize_sync_error_message("https://dav.internal.local/?email=a@b.com"),
            "https://dav.internal.local/?email=a@b.com"
        );
    }

    #[test]
    fn batch_issue_455ae87c_android_secondary_user_workspace_resolution() {
        let user10 = Path::new("/storage/emulated/10");
        assert_eq!(resolve_workspace_path_with_primary_root("saf:primary:Documents/SoloMD", user10), PathBuf::from("/storage/emulated/10/Documents/SoloMD"));
        assert_eq!(resolve_workspace_path_with_primary_root("saf:primary%3ADocuments%2FNotes", user10), PathBuf::from("/storage/emulated/10/Documents/Notes"));
        assert_eq!(resolve_workspace_path_with_primary_root("saf:home:Vault", user10), PathBuf::from("/storage/emulated/10/Documents/Vault"));
        assert_eq!(resolve_workspace_path_with_primary_root("saf:downloads/Notes", user10), PathBuf::from("/storage/emulated/10/Download/Notes"));

        let fake_root = tempfile::tempdir().unwrap();
        let vault = fake_root.path().join("Documents").join("Notes");
        std::fs::create_dir_all(&vault).unwrap();
        assert_eq!(validate_workspace_dir_with_primary_root("saf:primary:Documents/Notes", "missing", fake_root.path()).unwrap(), vault);
        assert_eq!(validate_workspace_dir_with_primary_root("saf:raw:/storage/emulated/0/Documents/Notes", "missing", fake_root.path()).unwrap(), vault);
    }

    #[tokio::test]
    async fn batch_issue_555d4d3f_sleep_wake_retry_recovers_from_dropped_socket_and_503() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        let server = tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let n = hits_bg.fetch_add(1, Ordering::SeqCst) + 1;
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                let resp = match n {
                    1 | 6 => { drop(s); continue; }
                    2 => "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                    3 => {
                        let body = r#"{"errno":0,"list":[{"server_filename":"note.md"}]}"#;
                        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)
                    }
                    4 => {
                        let body = r#"{"errno":111,"errmsg":"expired"}"#;
                        format!("HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)
                    }
                    5 => "HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found".to_string(),
                    _ => "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{\"broken\":".to_string(),
                };
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });

        let client = build_fresh_client().unwrap();
        let url = format!("http://{addr}/list");
        let (st, json) = send_json_with_retry(&client, 3, 10, |c| c.get(&url)).await.unwrap();
        assert_eq!(st, reqwest::StatusCode::OK);
        assert_eq!(json["errno"].as_i64(), Some(0));
        assert_eq!(hits.load(Ordering::SeqCst), 3);

        let (st401, body401) = send_json_with_retry(&client, 3, 10, |c| c.get(&url)).await.unwrap();
        assert_eq!(st401, reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(body401["errno"].as_i64(), Some(111));
        assert_eq!(hits.load(Ordering::SeqCst), 4);

        let secret_url = format!("http://{addr}/list?access_token=SUPER_SECRET_TOK");
        let err = send_json_with_retry(&client, 3, 10, |c| c.get(&secret_url)).await.unwrap_err();
        assert_eq!(hits.load(Ordering::SeqCst), 5, "404 must not retry");
        assert!(!err.contains("SUPER_SECRET_TOK"), "access_token leaked: {err}");

        // Combined transport drop + 2xx truncated JSON must stay capped at max_attempts (3).
        let _ = send_json_with_retry(&client, 3, 10, |c| c.get(&url)).await.unwrap_err();
        assert_eq!(hits.load(Ordering::SeqCst), 8, "total attempts must not exceed max_attempts");
        let _ = server.await;
    }

    #[test]
    fn batch_issue_7ca4e992_note_attachments_sync_across_devices() {
        for ok in [
            "report.docx",
            "_assets/budget.xlsx",
            "_assets/archive.zip",
            "_assets/demo.mp4",
            "_assets/blueprint.dwg",
            "./_assets/blueprint.dwg",
            "note.assets/capture.pcap",
            "sub/附件/model.step",
        ] {
            assert!(should_sync_file(Path::new(ok)), "expected synced: {ok}");
        }
        for non_rel in [
            "/Users/alice/assets/vault/tool.exe",
            r"\Users\alice\assets\vault\tool.exe",
            r"\Users\alice/assets/vault/tool.exe",
            r"C:\Users\alice\assets\vault\tool.exe",
            "C:/Users/alice/assets/vault/tool.exe",
            "./C:/Users/alice/assets/vault/tool.exe",
            "C:assets/vault/tool.exe",
            "./C:assets/vault/tool.exe",
            "//server/assets/vault/tool.exe",
            r"\\server\assets\vault\tool.exe",
            r"\\server\share/assets/tool.exe",
            "../assets/tool.exe",
            "_assets/../tool.exe",
        ] {
            assert!(!is_workspace_relative_path(Path::new(non_rel)), "expected non-relative: {non_rel}");
            assert!(!should_sync_file(Path::new(non_rel)), "expected excluded: {non_rel}");
        }
        for bad in [
            "tool.exe",
            "_assets/a.lnk",
            "_assets/a.crdownload",
            "_assets/a.tmp",
            "_assets/~$a.docx",
            "_assets/a.md~",
            "_assets/a.db-journal",
            "_assets/report (冲突副本 20261204_abcdef).docx",
            ".solomd/session.abc.json",
        ] {
            assert!(!should_sync_file(Path::new(bad)), "expected excluded: {bad}");
        }

        let (pc_a, cloud, pc_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(pc_a.path().join("note.md"), "# Note\n[Spec](_assets/spec.docx)\n").unwrap();
        std::fs::create_dir_all(pc_a.path().join("_assets")).unwrap();
        std::fs::create_dir_all(pc_a.path().join("note.assets")).unwrap();
        std::fs::write(pc_a.path().join("_assets/spec.docx"), b"PK-DOCX").unwrap();
        std::fs::write(pc_a.path().join("_assets/pack.zip"), b"PK-ZIP").unwrap();
        std::fs::write(pc_a.path().join("note.assets/blueprint.dwg"), b"DWG").unwrap();
        std::fs::write(pc_a.path().join("_assets/ignore.tmp"), b"TMP").unwrap();

        let push = cloud_vault_push_options_inner(pc_a.path(), cloud.path(), "", false, false, false, DEFAULT_MAX_VERSIONS).unwrap();
        assert!(push.uploaded >= 4);
        let pull = cloud_vault_pull_options_inner(pc_b.path(), cloud.path(), "", false, false, false, DEFAULT_MAX_VERSIONS).unwrap();
        assert!(pull.downloaded >= 4);
        assert_eq!(std::fs::read(pc_b.path().join("_assets/spec.docx")).unwrap(), b"PK-DOCX");
        assert_eq!(std::fs::read(pc_b.path().join("_assets/pack.zip")).unwrap(), b"PK-ZIP");
        assert_eq!(std::fs::read(pc_b.path().join("note.assets/blueprint.dwg")).unwrap(), b"DWG");
        assert!(!pc_b.path().join("_assets/ignore.tmp").exists());
    }
}
