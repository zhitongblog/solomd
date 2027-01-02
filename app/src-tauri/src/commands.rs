use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{Encoding, UTF_8};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FileReadResult {
    pub content: String,
    pub encoding: String,
    pub language: String,
    pub had_bom: bool,
}

/// Read a file from disk, auto-detecting its text encoding (UTF-8/16, GBK, etc.)
/// and returning UTF-8 content along with the original encoding label so we can
/// re-save in the same encoding later.
///
/// Async wrapper to keep file I/O off the IPC thread — see the audit note in
/// `feedback_tauri_sync_command_audit.md`. The inner is exposed for tests.
#[tauri::command]
pub async fn read_file(path: String) -> Result<FileReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || read_file_inner(path))
        .await
        .map_err(|e| format!("join: {e}"))?
}

pub fn read_file_inner(path: String) -> Result<FileReadResult, String> {
    // #139 — iOS delivers a Files-app open as a copy in the app's volatile
    // `tmp/<bundleid>-Inbox/` dir. That copy can lag behind the open event or
    // be reclaimed by the system, so a single `fs::read` intermittently hit
    // ENOENT ("looked successful sometimes"). Retry briefly on NotFound to win
    // the race; if it still fails, attach the parent-dir listing so the cause
    // (empty dir = gone, other name = mismatch, missing dir = bad path) is
    // visible in the diagnostic. iOS-only: on desktop a missing file is just
    // missing (stale recent, moved in Finder) and should fail fast, not stall
    // a spawn_blocking slot for 800ms. Non-NotFound errors return immediately.
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        #[cfg(target_os = "ios")]
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Keep the LAST error, not the initial NotFound: if the file shows
            // up mid-retry but with a transient permission/IO error, that is
            // the truthful cause to report.
            let mut last_err = e;
            let mut recovered: Option<Vec<u8>> = None;
            for _ in 0..8 {
                std::thread::sleep(std::time::Duration::from_millis(100));
                match fs::read(&path) {
                    Ok(b) => {
                        recovered = Some(b);
                        break;
                    }
                    Err(re) => last_err = re,
                }
            }
            match recovered {
                Some(b) => b,
                None => {
                    let listing = match Path::new(&path).parent() {
                        Some(dir) => match fs::read_dir(dir) {
                            Ok(rd) => {
                                let names: Vec<String> = rd
                                    .filter_map(|e| e.ok())
                                    .map(|e| e.file_name().to_string_lossy().into_owned())
                                    .collect();
                                format!("dir {} => [{}]", dir.display(), names.join(", "))
                            }
                            Err(de) => format!("dir {} unreadable: {de}", dir.display()),
                        },
                        None => "no parent dir".to_string(),
                    };
                    return Err(format!("read failed: {last_err} | {listing}"));
                }
            }
        }
        Err(e) => return Err(format!("read failed: {e}")),
    };

    // Try BOM first.
    let (encoding, had_bom, body) = if let Some((enc, bom_len)) = sniff_bom(&bytes) {
        (enc, true, &bytes[bom_len..])
    } else {
        // chardetng for everything else.
        let mut detector = EncodingDetector::new(Iso2022JpDetection::Allow);
        detector.feed(&bytes, true);
        let enc = detector.guess(None, Utf8Detection::Allow);
        (enc, false, bytes.as_slice())
    };

    let (cow, _used_enc, had_errors) = encoding.decode_without_bom_handling_and_without_replacement(body)
        .map(|c| (c, encoding, false))
        .unwrap_or_else(|| {
            let (c, used, errs) = encoding.decode(body);
            (c, used, errs)
        });

    if had_errors {
        // Fall back to lossy UTF-8 so the user sees something rather than an error.
        let lossy = String::from_utf8_lossy(body).into_owned();
        return Ok(FileReadResult {
            content: lossy,
            encoding: encoding.name().to_string(),
            language: detect_language(&path),
            had_bom,
        });
    }

    Ok(FileReadResult {
        content: cow.into_owned(),
        encoding: encoding.name().to_string(),
        language: detect_language(&path),
        had_bom,
    })
}

/// Write a UTF-8 string back to disk in the requested encoding.
/// `encoding` should be a label like "UTF-8", "GBK", "UTF-16LE".
///
/// v4.0 Pillar 2 — also fires the `on-save` / `on-tag-add` recipe
/// triggers if the saved file lives inside the active workspace. The
/// dispatch is async + best-effort so a save never blocks on a recipe.
/// `workspace` is optional; when absent, no recipe dispatch happens
/// (this keeps callers that save scratch files outside any workspace
/// from accidentally triggering recipes against the wrong vault).
#[tauri::command]
pub async fn write_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    encoding: String,
    workspace: Option<String>,
) -> Result<(), String> {
    let path_for_dispatch = path.clone();
    let content_for_dispatch = content.clone();
    let app_for_write = app.clone();
    tauri::async_runtime::spawn_blocking({
        let path = path.clone();
        let content = content.clone();
        move || {
            #[cfg(target_os = "android")]
            if path.starts_with("content://") {
                let bytes = encode_for_disk(&content, &encoding)?;
                return write_android_content_uri(&app_for_write, &path, &bytes);
            }
            #[cfg(not(target_os = "android"))]
            let _ = &app_for_write;
            write_file_inner(path, content, encoding)
        }
    })
    .await
    .map_err(|e| format!("join: {e}"))??;

    // #621 — Immediately refresh the workspace index for the saved file so
    // removed/edited tags disappear from the Tags panel & sidebar right away.
    #[cfg(not(target_os = "android"))]
    super::workspace_index::reindex_path(&app, std::path::Path::new(&path_for_dispatch));

    // After a successful save, fire the on-save / on-tag-add triggers
    // for the active workspace. We re-extract tags from the *content*
    // we just wrote (rather than re-reading from disk) so the trigger
    // sees the same bytes the user just saved.
    #[cfg(not(target_os = "android"))]
    if let Some(ws) = workspace {
        let ws_path = std::path::PathBuf::from(&ws);
        let new_tags = extract_tags_for_dispatch(&content_for_dispatch);
        // Detached — we don't want the save IPC call to wait on a
        // recipe firing.
        tauri::async_runtime::spawn(async move {
            super::recipe_runner::dispatch_on_save(app, ws_path, path_for_dispatch, new_tags).await;
        });
    }
    #[cfg(target_os = "android")]
    {
        let _ = (workspace, content_for_dispatch, path_for_dispatch, app);
    }

    Ok(())
}

/// Quick-and-dirty tag extraction used by the on-tag-add trigger. We
/// reuse the same scanner shape as `mcp-server/src/workspace.rs` —
/// duplicated here because P4 (Federation) hasn't merged yet and we
/// don't want to depend on the mcp-server crate from inside the Tauri
/// app. After P4 lands, swap this for the canonical helper.
///
/// Android disables the recipe-runner / on-save trigger surface (AutoGit
/// and the whole desktop-class workflow), so this helper is unused on
/// that target. cfg-gating the definition silences the dead_code
/// warning that started showing up after v4.0 Android port landed.
#[cfg(not(target_os = "android"))]
fn extract_tags_for_dispatch(body: &str) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            let preceded_ok = i == 0 || chars[i - 1].is_whitespace();
            if c == '#' && preceded_ok {
                if i + 1 < chars.len() && chars[i + 1].is_alphanumeric() {
                    let mut j = i + 1;
                    while j < chars.len()
                        && (chars[j].is_alphanumeric()
                            || chars[j] == '_'
                            || chars[j] == '/'
                            || chars[j] == '-')
                    {
                        j += 1;
                    }
                    tags.push(chars[i + 1..j].iter().collect());
                    i = j;
                    continue;
                }
            }
            i += 1;
        }
    }
    tags.sort();
    tags.dedup();
    tags
}

/// Encode `content` into the bytes that go on disk for `encoding`.
///
/// encoding_rs's `Encoding::encode` never produces UTF-16: per the WHATWG
/// spec the *output encoding* of UTF-16LE/BE is UTF-8, so a UTF-16 file
/// used to be silently rewritten as UTF-8. UTF-16 is therefore encoded by
/// hand, always with a BOM — the reader only recognises UTF-16 by its BOM
/// (chardetng never guesses UTF-16), so a BOM-less write would not reopen
/// as UTF-16.
pub fn encode_for_disk(content: &str, encoding: &str) -> Result<Vec<u8>, String> {
    let enc = Encoding::for_label(encoding.as_bytes()).unwrap_or(UTF_8);
    if enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE {
        let le = enc == encoding_rs::UTF_16LE;
        let mut out = Vec::with_capacity(2 + content.len() * 2);
        out.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
        for unit in content.encode_utf16() {
            out.extend_from_slice(&if le {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        return Ok(out);
    }
    let (cow, _, had_errors) = enc.encode(content);
    if had_errors {
        return Err(format!(
            "Some characters cannot be represented in {}",
            enc.name()
        ));
    }
    Ok(cow.into_owned())
}

static ATOMIC_SAVE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn is_lnk_path(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("lnk"))
        == Some(true)
}

fn is_transient_windows_lock(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

/// Atomically write `bytes` to `path` via a sibling temporary file + `sync_all` + rename.
///
/// Feedback 2026-12-03 #2: plain `std::fs::write` opens the destination with
/// `TRUNCATE_EXISTING` first, so any transient sharing violation (cloud sync,
/// antivirus, Windows Search / shortcut shell handler) or I/O error mid-write
/// leaves the original document truncated to 0 bytes while reporting a save
/// failure. Writing to a sibling temp file first and swapping via `fs::rename`
/// guarantees the original file is never truncated or emptied on failure.
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;

    if is_lnk_path(path) && path.exists() {
        return Err(
            "Refusing to overwrite a Windows shortcut (.lnk) file directly; open the target document instead."
                .to_string(),
        );
    }

    // Preserve symlinks by targeting the canonical file behind the symlink.
    let real_target = if fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };

    if is_lnk_path(&real_target) && real_target.exists() {
        return Err(
            "Refusing to overwrite a Windows shortcut (.lnk) file directly; open the target document instead."
                .to_string(),
        );
    }

    // Fail fast before creating any temp file if the destination is explicitly read-only.
    let existing_meta = fs::metadata(&real_target).ok();
    if let Some(ref meta) = existing_meta {
        if meta.permissions().readonly() {
            return Err("write failed: target file is read-only".to_string());
        }
    }

    let parent = real_target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let pid = std::process::id();

    let mut tmp_path = None;
    let mut tmp_file = None;
    let mut create_err: Option<std::io::Error> = None;
    for _ in 0..8 {
        let seq = ATOMIC_SAVE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let candidate = parent.join(format!(".solomd-save-{pid}-{seq}.tmp"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(f) => {
                tmp_path = Some(candidate);
                tmp_file = Some(f);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                create_err = Some(e);
                break;
            }
        }
    }

    let (tmp_path, mut tmp_file) = match (tmp_path, tmp_file) {
        (Some(p), Some(f)) => (p, f),
        _ => {
            // #943 — Under macOS App Sandbox (Mac App Store), opening a single
            // file via NSOpenPanel (or saving a new file via NSSavePanel) grants
            // write access to that exact file URL, NOT to create arbitrary
            // sibling `.solomd-save-*.tmp` files in its parent folder (which
            // fails with EPERM / PermissionDenied). Also covers Unix directories
            // where the folder is non-writable (0o555) but the target file itself
            // is writable. Fall back to writing directly to `real_target` without
            // pre-truncating on open so an unsuccessful open leaves the original
            // file untouched.
            if create_err
                .as_ref()
                .map(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
                .unwrap_or(false)
            {
                let direct_open = if existing_meta.is_some() {
                    fs::OpenOptions::new().write(true).open(&real_target)
                } else {
                    fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&real_target)
                };
                match direct_open {
                    Ok(mut f) => {
                        return f
                            .write_all(bytes)
                            .and_then(|_| f.set_len(bytes.len() as u64))
                            .and_then(|_| f.sync_all())
                            .map_err(|e| format!("write failed: {e}"));
                    }
                    Err(e) => return Err(format!("write failed: {e}")),
                }
            }
            let reason = create_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "could not allocate temporary save file".to_string());
            return Err(format!("write failed: {reason}"));
        }
    };

    if let Err(e) = tmp_file.write_all(bytes).and_then(|_| tmp_file.sync_all()) {
        drop(tmp_file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("write failed: {e}"));
    }

    // Preserve existing permissions on Unix (e.g. executable or group-writable notes).
    #[cfg(unix)]
    if let Some(ref meta) = existing_meta {
        let _ = tmp_file.set_permissions(meta.permissions());
    }

    // Drop handle before renaming (mandatory on Windows).
    drop(tmp_file);

    // Atomically swap temp file over target, retrying briefly on transient Windows locks.
    let retry_delays_ms: [u64; 5] = [30, 60, 120, 200, 300];
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..=retry_delays_ms.len() {
        match fs::rename(&tmp_path, &real_target) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) if attempt < retry_delays_ms.len() && is_transient_windows_lock(&e) => {
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(retry_delays_ms[attempt]));
            }
            Err(e) => {
                last_err = Some(e);
                break;
            }
        }
    }

    if let Some(e) = last_err {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("write failed: {e}"));
    }

    Ok(())
}

fn is_internal_log_noise_path(path: &str) -> bool {
    let norm = path.replace('\\', "/").to_ascii_lowercase();
    norm.contains("/.solomd-sync/")
        || norm.contains("/.solomd-versions/")
        || norm.contains("/.solomd/session")
        || norm.contains("/.solomd-save-")
        || norm.contains("/solomd-textpack/")
}

pub fn write_file_inner(path: String, content: String, encoding: String) -> Result<(), String> {
    let bytes = encode_for_disk(&content, &encoding)?;
    atomic_write_bytes(Path::new(&path), &bytes)?;

    super::watcher::mark_self_write(&path);
    if !is_internal_log_noise_path(&path) {
        super::webdav_sync::append_local_log(&format!("文件保存：{path}"));
    }

    Ok(())
}

/// Resolve a Windows `.lnk` shell shortcut to its real target path so opening a
/// shortcut to a Markdown note edits/saves the underlying `.md` file rather than
/// reading raw `.lnk` binary data. On non-Windows platforms returns `path` as-is.
#[tauri::command]
pub async fn resolve_shortcut_path(path: String) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        if !is_lnk_path(Path::new(&path)) {
            return Ok(path);
        }
        tauri::async_runtime::spawn_blocking(move || resolve_windows_lnk_target(&path))
            .await
            .map_err(|e| format!("join: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(path)
    }
}

#[cfg(target_os = "windows")]
pub fn resolve_windows_lnk_target(path: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    if !is_lnk_path(Path::new(path)) {
        return Ok(path.to_string());
    }
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
             $s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:SOLOMD_LNK_PATH); \
             if ($s.TargetPath) { [Console]::Write($s.TargetPath) }",
        ])
        .env("SOLOMD_LNK_PATH", path)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("shortcut resolve failed: {e}"))?;

    if !output.status.success() {
        return Err(format!(
            "shortcut resolve failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let target = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if target.is_empty() {
        return Err("shortcut has no target path".to_string());
    }
    Ok(target)
}

/// Read raw bytes from disk. v3.5: counterpart to `write_binary_file` —
/// the export pipeline (PDF / DOCX / PNG) needs to embed local images
/// into the output document, which means it has to read those image
/// bytes regardless of the webview's CSP. Returns a `Vec<u8>`; on the
/// JS side this lands as `number[]` so the caller can construct a Blob
/// or base64-encode for the renderer. Async + spawn_blocking like its
/// siblings so a slow disk doesn't queue parallel IPC calls.
#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs::read(&path).map_err(|e| format!("read failed: {e}"))
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// #735 — Raw binary counterpart to `read_binary_file` using Tauri 2's zero-JSON
/// `ipc::Response`. Avoids expanding large images into 4x–12x JSON `number[]`
/// arrays during multi-hundred-MB DOCX/PDF exports. Optional `max_bytes` checks
/// file metadata before reading so oversized attachments are skipped safely.
#[tauri::command]
pub async fn read_binary_file_raw(
    path: String,
    max_bytes: Option<u64>,
    allowed_root: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    if path.trim().is_empty() {
        return Err("path must not be empty".to_string());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        let src_path = Path::new(&path);
        if let Some(root_str) = allowed_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            verify_path_within_root(src_path, Path::new(root_str))?;
        }
        let meta = fs::metadata(src_path).map_err(|e| format!("stat failed: {e}"))?;
        if !meta.is_file() {
            return Err("not a regular file".to_string());
        }
        if let Some(limit) = max_bytes {
            if meta.len() > limit {
                return Err(format!("file exceeds size limit ({} > {limit})", meta.len()));
            }
            let file = fs::File::open(src_path).map_err(|e| format!("open failed: {e}"))?;
            let cap = meta.len().min(limit).min(16 * 1024 * 1024) as usize;
            let mut buf = Vec::with_capacity(cap);
            file.take(limit.saturating_add(1))
                .read_to_end(&mut buf)
                .map_err(|e| format!("read failed: {e}"))?;
            if (buf.len() as u64) > limit {
                return Err(format!("file exceeds size limit (> {limit})"));
            }
            return Ok(buf);
        }
        fs::read(src_path).map_err(|e| format!("read failed: {e}"))
    })
    .await
    .map_err(|e| format!("join: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn verify_path_within_root(path: &Path, allowed_root: &Path) -> Result<(), String> {
    let canon_root = fs::canonicalize(allowed_root)
        .map_err(|e| format!("canonicalize allowed_root failed: {e}"))?;
    let canon_path =
        fs::canonicalize(path).map_err(|e| format!("canonicalize path failed: {e}"))?;
    if !canon_path.starts_with(&canon_root) {
        return Err("path is outside allowed workspace root".to_string());
    }
    Ok(())
}

/// Upper bound for `fetch_image_bytes`: an image bigger than this is not
/// something anyone means to paste into a forum post, and it keeps a bad URL
/// from streaming an arbitrary amount of data into memory.
const FETCH_IMAGE_MAX_BYTES: usize = 50 * 1024 * 1024;

/// #362 — fetch a remote (http/https) image's bytes for "Copy image".
///
/// The webview can display a remote `<img>` but can't read its pixels: a
/// cross-origin image without CORS headers taints the canvas, and `fetch()`
/// from the page is blocked by the same rule. Fetching from Rust has no such
/// restriction. Only http(s) URLs are accepted; the body is capped at
/// `FETCH_IMAGE_MAX_BYTES`.
#[tauri::command]
pub async fn fetch_image_bytes(url: String) -> Result<Vec<u8>, String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("only http(s) URLs can be fetched".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .user_agent(concat!("SoloMD/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("client: {e}"))?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > FETCH_IMAGE_MAX_BYTES {
            return Err("image is too large".into());
        }
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    if bytes.len() > FETCH_IMAGE_MAX_BYTES {
        return Err("image is too large".into());
    }
    Ok(bytes.to_vec())
}

/// Write raw bytes to disk. Used for binary export targets like DOCX/PDF.
#[tauri::command]
pub async fn write_binary_file(
    app: tauri::AppHandle,
    path: String,
    data: Vec<u8>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        if path.starts_with("content://") {
            return write_android_content_uri(&app, &path, &data);
        }
        #[cfg(not(target_os = "android"))]
        let _ = &app;
        write_binary_file_inner(path, data)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

fn percent_decode_header(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| "invalid percent-encoding".to_string())?;
            let val = u8::from_str_radix(hex, 16)
                .map_err(|_| "invalid hex in header".to_string())?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "invalid utf-8 in path header".to_string())
}

/// #735 — Streamed raw-binary chunk writer for large exports (e.g. 289MB+ DOCX
/// with many embedded images). Receives raw `Uint8Array` body without JSON
/// serialization (`Array.from` on a 289MB buffer explodes V8/WebView2 memory and
/// exceeds IPC limits).
#[tauri::command]
pub async fn write_binary_file_chunk_raw(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let raw_path = request
        .headers()
        .get("x-solomd-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing x-solomd-path header".to_string())?;
    let path = percent_decode_header(raw_path)?;
    let append = request
        .headers()
        .get("x-solomd-append")
        .and_then(|v| v.to_str().ok())
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("write_binary_file_chunk_raw requires a raw binary body".into())
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        if path.starts_with("content://") {
            if append {
                return Err("chunked append not supported on Android content:// URIs".into());
            }
            return write_android_content_uri(&app, &path, &data);
        }
        #[cfg(not(target_os = "android"))]
        let _ = &app;
        write_binary_file_chunk_inner(&path, &data, append)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

pub fn write_binary_file_chunk_inner(path: &str, data: &[u8], append: bool) -> Result<(), String> {
    use std::io::Write;
    if !append {
        if let Some(parent) = Path::new(path).parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir failed: {e}"))?;
            }
        }
    }
    let mut opts = fs::OpenOptions::new();
    opts.create(true).write(true);
    if append {
        opts.append(true);
    } else {
        opts.truncate(true);
    }
    let mut file = opts
        .open(path)
        .map_err(|e| format!("open failed: {e}"))?;
    file.write_all(data)
        .map_err(|e| format!("write failed: {e}"))?;
    super::watcher::mark_self_write(path);
    Ok(())
}

/// #148 / Android export fix — `saveDialog` on Android launches SAF's
/// `Intent.ACTION_CREATE_DOCUMENT` and returns a `content://` URI, which
/// `std::fs::write` / `std::fs::create_dir_all` cannot open (attempting to
/// `mkdir("content:/...")` on Android's read-only `/` rootfs fails with
/// `EROFS` / `ENOENT` and leaves a 0-byte file). Write through ContentResolver
/// via `tauri_plugin_fs::FsExt`, falling back to `MainActivity.writeContentUriBase64`
/// for providers that reject `"wt"` on `openAssetFileDescriptor`.
#[cfg(target_os = "android")]
fn write_android_content_uri(
    app: &tauri::AppHandle,
    uri: &str,
    data: &[u8],
) -> Result<(), String> {
    use std::io::Write;
    use std::str::FromStr;
    use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

    let Ok(fp) = FilePath::from_str(uri);
    let mut opts = OpenOptions::new();
    opts.read(false).write(true).create(true).truncate(true);
    if let Ok(mut file) = app.fs().open(fp, opts) {
        if file.write_all(data).and_then(|()| file.flush()).is_ok() {
            return Ok(());
        }
    }
    super::saf_android::write_content_uri_bytes(uri, data)
}

pub fn write_binary_file_inner(path: String, data: Vec<u8>) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir failed: {e}"))?;
        }
    }
    fs::write(&path, &data).map_err(|e| format!("write failed: {e}"))?;
    // #148 follow-up — binary writes (content:// imports, pasted images) are
    // our own writes too; without the mark, a late watcher event for them
    // pops the "File Changed on Disk" dialog on the file the user just opened.
    super::watcher::mark_self_write(&path);
    Ok(())
}

/// #724 — Return the OS temporary directory so `.textpack` archives can unpack
/// into a clean temp folder instead of polluting the user's working directory.
#[tauri::command]
pub fn get_temp_dir() -> String {
    std::env::temp_dir().to_string_lossy().to_string()
}

static OS_VERSION_CACHE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// #890 — OS version string for the `${winver}` snippet variable. Windows
/// mirrors `Get-CimInstance Win32_OperatingSystem | Select Caption,Version,
/// BuildNumber` joined as `Caption(Version)` (e.g.
/// `Microsoft Windows 10 专业版(10.0.19045)`), falling back to the registry
/// when PowerShell/CIM is unavailable. Cached for the process lifetime.
pub fn os_version_string() -> String {
    OS_VERSION_CACHE
        .get_or_init(detect_os_version_string)
        .clone()
}

#[cfg(target_os = "windows")]
fn detect_os_version_string() -> String {
    if let Some(v) = windows_os_version_cim() {
        return v;
    }
    if let Some(v) = windows_os_version_registry_fallback() {
        return v;
    }
    "Windows".to_string()
}

#[cfg(target_os = "windows")]
fn windows_os_version_cim() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = "$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
                  $o = Get-CimInstance Win32_OperatingSystem; \
                  Write-Output ($o.Caption + '(' + $o.Version + ')')";
    let out = std::process::Command::new(windows_powershell_exe())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() || !s.contains('(') || !s.ends_with(')') {
        return None;
    }
    Some(s)
}

#[cfg(target_os = "windows")]
fn windows_os_version_registry_fallback() -> Option<String> {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm
        .open_subkey_with_flags(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", KEY_READ)
        .ok()?;
    let caption: String = key.get_value("ProductName").ok()?;
    let build: String = key
        .get_value("CurrentBuildNumber")
        .ok()
        .or_else(|| key.get_value("CurrentBuild").ok())?;
    let major: u32 = key
        .get_value("CurrentMajorVersionNumber")
        .unwrap_or(10);
    let minor: u32 = key
        .get_value("CurrentMinorVersionNumber")
        .unwrap_or(0);
    Some(format!("{caption}({major}.{minor}.{build})"))
}

#[cfg(target_os = "macos")]
fn detect_os_version_string() -> String {
    let ver = std::process::Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    match ver {
        Some(v) => format!("macOS {v}"),
        None => "macOS".to_string(),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn detect_os_version_string() -> String {
    if let Ok(text) = std::fs::read_to_string("/etc/os-release") {
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("PRETTY_NAME=") {
                let name = rest.trim().trim_matches('"');
                if !name.is_empty() {
                    return name.to_string();
                }
            }
        }
    }
    let mut os = std::env::consts::OS.to_string();
    if let Some(first) = os.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    os
}

#[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
fn detect_os_version_string() -> String {
    std::env::consts::OS.to_string()
}

#[tauri::command]
pub async fn get_os_version() -> String {
    tauri::async_runtime::spawn_blocking(os_version_string)
        .await
        .unwrap_or_else(|_| "".to_string())
}

/// #724 — Permanently remove an unpacked `.textpack` working folder under
/// `<OS temp>/solomd-textpack` without sending temporary files to the OS
/// Recycle Bin / Trash (unlike `fs_delete`). Refuses paths outside that root.
pub fn cleanup_temp_dir_inner(path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.exists() {
        return Ok(());
    }
    let allowed_root = std::env::temp_dir().join("solomd-textpack");
    if !allowed_root.exists() {
        return Err("refusing to remove path outside solomd-textpack temp root".into());
    }
    let root_canon = fs::canonicalize(&allowed_root)
        .map_err(|e| format!("canonicalize temp root failed: {e}"))?;
    let target_canon = fs::canonicalize(target)
        .map_err(|e| format!("canonicalize target failed: {e}"))?;
    if target_canon == root_canon || !target_canon.starts_with(&root_canon) {
        return Err("refusing to remove path outside solomd-textpack temp root".into());
    }
    if target_canon.is_dir() {
        fs::remove_dir_all(&target_canon).map_err(|e| format!("cleanup temp dir failed: {e}"))
    } else {
        fs::remove_file(&target_canon).map_err(|e| format!("cleanup temp file failed: {e}"))
    }
}

#[tauri::command]
pub fn cleanup_temp_dir(
    watcher: tauri::State<'_, super::watcher::WatcherState>,
    path: String,
) -> Result<(), String> {
    super::watcher::unwatch_under_path(&watcher, Path::new(&path));
    cleanup_temp_dir_inner(path)
}

pub fn repack_textpack_inner(
    output_path: &str,
    markdown: &str,
    assets: &[(String, String)],
) -> Result<(), String> {
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;

    let out = Path::new(output_path);
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(
        ".{}.solomd-tmp-{}-{}",
        out.file_name().and_then(|n| n.to_str()).unwrap_or("bundle.textpack"),
        std::process::id(),
        stamp
    );
    let tmp_path = out
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| std::path::PathBuf::from(&tmp_name));

    let write_res: Result<(), String> = (|| {
        let file = fs::File::create(&tmp_path)
            .map_err(|e| format!("create temp textpack failed: {e}"))?;
        let mut zip = zip::ZipWriter::new(file);

        let opts_deflated =
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let opts_stored =
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let info_json = "{\n  \"version\": 2,\n  \"type\": \"net.daringfireball.markdown\",\n  \"creatorIdentifier\": \"app.solomd.editor\"\n}\n";
        zip.start_file("info.json", opts_deflated)
            .map_err(|e| format!("zip info.json failed: {e}"))?;
        zip.write_all(info_json.as_bytes())
            .map_err(|e| format!("write info.json failed: {e}"))?;

        zip.start_file("text.markdown", opts_deflated)
            .map_err(|e| format!("zip text.markdown failed: {e}"))?;
        zip.write_all(markdown.as_bytes())
            .map_err(|e| format!("write text.markdown failed: {e}"))?;

        let mut seen = std::collections::HashSet::new();
        for (bundle_name, abs_src) in assets {
            if bundle_name.is_empty() || !seen.insert(bundle_name.clone()) {
                continue;
            }
            if let Ok(mut src_file) = fs::File::open(abs_src) {
                let entry_name = format!("assets/{bundle_name}");
                zip.start_file(&entry_name, opts_stored)
                    .map_err(|e| format!("zip asset {bundle_name} failed: {e}"))?;
                std::io::copy(&mut src_file, &mut zip)
                    .map_err(|e| format!("copy asset {bundle_name} failed: {e}"))?;
            }
        }

        let out_file = zip.finish().map_err(|e| format!("zip finish failed: {e}"))?;
        let _ = out_file.sync_all();
        drop(out_file);
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    // Replace target archive atomically where supported; fall back to copy+remove on Windows if needed.
    if let Err(_) = fs::rename(&tmp_path, out) {
        if let Err(e) = fs::copy(&tmp_path, out) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("replace textpack failed: {e}"));
        }
        let _ = fs::remove_file(&tmp_path);
    }
    super::watcher::mark_self_write(output_path);
    Ok(())
}

/// #724 — Stream-repack a `.textpack` ZIP archive natively in Rust on a
/// blocking thread so notes with 30–200+ pasted images never freeze WebView2
/// or blow up IPC JSON limits (`Array.from(zipBuf)`).
#[tauri::command]
pub async fn repack_textpack(
    output_path: String,
    markdown: String,
    assets: Vec<(String, String)>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        repack_textpack_inner(&output_path, &markdown, &assets)
    })
    .await
    .map_err(|e| format!("repack_textpack join error: {e}"))?
}

/// #735 — Stream-extract a `.textpack` ZIP archive natively in Rust on a
/// blocking thread so opening 170MB–300MB+ `.textpack` bundles never loads the
/// whole archive into WebView2 JS memory or crashes IPC with giant JSON arrays.
/// Returns the extracted `<output_dir>/<stem>.md` path.
pub fn extract_textpack_inner(
    archive_path: &str,
    output_dir: &str,
    stem: &str,
) -> Result<String, String> {
    use std::io::Read;

    let zip_file =
        fs::File::open(archive_path).map_err(|e| format!("open textpack failed: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(zip_file).map_err(|e| format!("invalid textpack archive: {e}"))?;

    let out_dir = Path::new(output_dir);
    fs::create_dir_all(out_dir).map_err(|e| format!("mkdir work dir failed: {e}"))?;
    let assets_dir = out_dir.join("assets");

    let mut primary_md_idx: Option<usize> = None;
    let mut fallback_md_idx: Option<usize> = None;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("read zip entry {idx} failed: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        if raw_name.contains("__MACOSX") || raw_name.ends_with('/') {
            continue;
        }
        let lower = raw_name.to_ascii_lowercase();

        // Check for bundled asset (`assets/<name>` or `<bundle>/assets/<name>`)
        if let Some(pos) = lower.find("assets/") {
            let is_boundary = pos == 0 || lower.as_bytes()[pos - 1] == b'/';
            if is_boundary {
                let tail = &raw_name[pos + "assets/".len()..];
                let base_name = tail.rsplit('/').next().unwrap_or(tail);
                if !base_name.is_empty()
                    && base_name != "."
                    && base_name != ".."
                    && !base_name.contains('/')
                    && !base_name.contains('\\')
                {
                    fs::create_dir_all(&assets_dir)
                        .map_err(|e| format!("mkdir assets dir failed: {e}"))?;
                    let dest = assets_dir.join(base_name);
                    let mut out_f = fs::File::create(&dest)
                        .map_err(|e| format!("create asset {base_name} failed: {e}"))?;
                    std::io::copy(&mut entry, &mut out_f)
                        .map_err(|e| format!("extract asset {base_name} failed: {e}"))?;
                }
                continue;
            }
        }

        let file_base = lower.rsplit('/').next().unwrap_or(&lower);
        if matches!(file_base, "text.markdown" | "text.md" | "text.txt") {
            if primary_md_idx.is_none() {
                primary_md_idx = Some(idx);
            }
        } else if (file_base.ends_with(".markdown") || file_base.ends_with(".md"))
            && fallback_md_idx.is_none()
        {
            fallback_md_idx = Some(idx);
        }
    }

    let mut markdown = String::new();
    if let Some(md_idx) = primary_md_idx.or(fallback_md_idx) {
        let mut md_entry = archive
            .by_index(md_idx)
            .map_err(|e| format!("read markdown entry failed: {e}"))?;
        md_entry
            .read_to_string(&mut markdown)
            .map_err(|e| format!("decode markdown entry failed: {e}"))?;
    }

    // Normalize `./assets/` references to `assets/` so relative paths resolve inside `output_dir`.
    let normalized_md = markdown.replace("(./assets/", "(assets/").replace("\"./assets/", "\"assets/").replace("'./assets/", "'assets/");
    let safe_stem = stem
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect::<String>();
    let safe_stem = if safe_stem.trim().is_empty() {
        "Bundle".to_string()
    } else {
        safe_stem
    };
    let md_path = out_dir.join(format!("{safe_stem}.md"));
    fs::write(&md_path, normalized_md.as_bytes())
        .map_err(|e| format!("write extracted markdown failed: {e}"))?;

    Ok(md_path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn extract_textpack(
    archive_path: String,
    output_dir: String,
    stem: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        extract_textpack_inner(&archive_path, &output_dir, &stem)
    })
    .await
    .map_err(|e| format!("extract_textpack join error: {e}"))?
}

/// Trigger the OS native print dialog for the given webview window. The
/// frontend should first mount a print-friendly overlay so only the rendered
/// markdown (not the editor UI) is included in the print.
///
/// Why here instead of `window.print()` in JS? WKWebView on macOS silently
/// no-ops `window.print()`, so the native call is the only way.
///
/// iOS / Android: `WebviewWindow::print()` doesn't exist on mobile in Tauri 2
/// (no system print dialog), so we expose a no-op there to keep `tauri::generate_handler!`
/// happy. The JS side never invokes this on mobile anyway — Print is gated behind
/// the macOS / Windows / Linux toolbar entry.
#[cfg(desktop)]
#[tauri::command]
pub fn print_webview(window: tauri::WebviewWindow) -> Result<(), String> {
    window.print().map_err(|e| format!("print failed: {e}"))
}

/// macOS "Export PDF (text)": write the print layout straight to `path`.
///
/// `print_webview` opens the system print sheet, and on a Mac with no printer
/// set up that sheet asks the user to add one before it shows "Save as PDF"
/// — people read that as "exporting a PDF needs a printer". This runs the
/// same WKWebView print operation (same @media print layout, real selectable
/// text) as a save job: NSPrintSaveJob + NSPrintJobSavingURL, with the print
/// and progress panels off, so no printer is ever involved.
///
/// `paper` / `margins` are in points (1/72 in) when the user chose a page
/// size (Settings → PDF or `pdf:` front matter); otherwise the system default
/// paper is used, as the print sheet would.
#[cfg(target_os = "macos")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn print_webview_to_pdf(
    window: tauri::WebviewWindow,
    path: String,
    paper: Option<(f64, f64)>,
    margins: Option<(f64, f64, f64, f64)>,
    outlines: Option<Vec<(u8, String, usize, f64)>>,
    title: Option<String>,
    attachments: Option<Vec<PdfAttachmentInput>>,
    allowed_root: Option<String>,
) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::{NSPoint, NSSize, NSString, NSURL};

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        static NSPrintSaveJob: &'static NSString;
        static NSPrintJobSavingURL: &'static NSString;
    }

    #[link(name = "PDFKit", kind = "framework")]
    extern "C" {}

    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let _ = std::fs::remove_file(&path);
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let target = path.clone();
    window
        .with_webview(move |wv| unsafe {
            let webview = wv.inner() as *mut AnyObject;
            if webview.is_null() {
                let _ = tx.send(Err("no webview".into()));
                return;
            }
            let shared: *mut AnyObject = msg_send![class!(NSPrintInfo), sharedPrintInfo];
            let info: *mut AnyObject = msg_send![shared, copy];
            let _: () = msg_send![info, setJobDisposition: NSPrintSaveJob];
            let url = NSURL::fileURLWithPath(&NSString::from_str(&target));
            let dict: *mut AnyObject = msg_send![info, dictionary];
            let _: () = msg_send![dict, setObject: &*url, forKey: NSPrintJobSavingURL];
            if let Some((w, h)) = paper {
                let _: () = msg_send![info, setPaperSize: NSSize::new(w, h)];
            }
            // Same as Tauri's own print (wry's print_with_options): margins
            // default to 0 and the @page / overlay CSS does the spacing, so
            // the file matches what the print sheet produced.
            let (top, right, bottom, left) = margins.unwrap_or((0.0, 0.0, 0.0, 0.0));
            let _: () = msg_send![info, setTopMargin: top];
            let _: () = msg_send![info, setRightMargin: right];
            let _: () = msg_send![info, setBottomMargin: bottom];
            let _: () = msg_send![info, setLeftMargin: left];
            let op: *mut AnyObject = msg_send![webview, printOperationWithPrintInfo: info];
            let _: () = msg_send![info, release];
            if op.is_null() {
                let _ = tx.send(Err("WKWebView returned no print operation".into()));
                return;
            }
            let _: () = msg_send![op, setShowsPrintPanel: false];
            let _: () = msg_send![op, setShowsProgressPanel: false];
            let _: () = msg_send![op, setCanSpawnSeparateThread: true];
            // Window-modal, like wry. (A synchronous `runOperation` on a
            // WKWebView print operation never finishes paginating: it kept
            // appending pages until the file passed 400 MB.) It returns at
            // once; completion is detected from the file below.
            let nswindow: *mut AnyObject = msg_send![webview, window];
            let nil: *mut AnyObject = std::ptr::null_mut();
            let _: () = msg_send![
                op,
                runOperationModalForWindow: nswindow,
                delegate: nil,
                didRunSelector: None::<objc2::runtime::Sel>,
                contextInfo: std::ptr::null_mut::<std::ffi::c_void>()
            ];
            let _ = tx.send(Ok(()));
        })
        .map_err(|e| format!("with_webview: {e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| "could not start the print operation".to_string())??;
    // Done when the file is a complete PDF (ends with %%EOF) and has stopped
    // growing. Bounded in time and size so a runaway job can't fill the disk.
    let path2 = path.clone();
    let title2 = title.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        use std::io::{Read, Seek, SeekFrom};
        const MAX_BYTES: u64 = 200 * 1024 * 1024;
        let start = std::time::Instant::now();
        let mut last = 0u64;
        let mut stable = 0u32;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(250));
            if start.elapsed() > std::time::Duration::from_secs(120) {
                return Err("PDF export timed out".into());
            }
            let Ok(meta) = std::fs::metadata(&path2) else { continue };
            let len = meta.len();
            if len > MAX_BYTES {
                return Err("PDF export stopped: the file grew past 200 MB".into());
            }
            if len == 0 || len != last {
                last = len;
                stable = 0;
                continue;
            }
            stable += 1;
            if stable < 2 {
                continue;
            }
            let mut f = std::fs::File::open(&path2).map_err(|e| e.to_string())?;
            let tail = len.min(1024);
            f.seek(SeekFrom::End(-(tail as i64))).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            if buf.windows(5).any(|w| w == b"%%EOF") {
                if let Some(items) = outlines.as_ref().filter(|v| !v.is_empty()) {
                    unsafe {
                        let url = NSURL::fileURLWithPath(&NSString::from_str(&path2));
                        let doc_alloc: *mut AnyObject = msg_send![class!(PDFDocument), alloc];
                        let doc: *mut AnyObject = msg_send![doc_alloc, initWithURL: &*url];
                        if !doc.is_null() {
                            let page_count: usize = msg_send![doc, pageCount];
                            if page_count > 0 {
                                let page_h = paper.map(|(_, h)| h).unwrap_or(841.89);
                                let (top_m, bottom_m) = margins
                                    .map(|(t, _, b, _)| (t, b))
                                    .unwrap_or((42.52, 42.52));
                                let printable_h = (page_h - top_m - bottom_m).max(1.0);
                                let root: *mut AnyObject = msg_send![class!(PDFOutline), new];
                                let mut stack: Vec<(u8, *mut AnyObject)> = Vec::new();
                                for (level, label, page_num, y_ratio) in items {
                                    let idx = page_num.saturating_sub(1).min(page_count - 1);
                                    let page: *mut AnyObject = msg_send![doc, pageAtIndex: idx];
                                    if page.is_null() {
                                        continue;
                                    }
                                    let child: *mut AnyObject = msg_send![class!(PDFOutline), new];
                                    let label_ns = NSString::from_str(label);
                                    let _: () = msg_send![child, setLabel: &*label_ns];
                                    let dest_alloc: *mut AnyObject =
                                        msg_send![class!(PDFDestination), alloc];
                                    let clamped_ratio = y_ratio.clamp(0.0, 1.0);
                                    let target_y = (page_h - top_m - clamped_ratio * printable_h + 12.0)
                                        .clamp(0.0, page_h);
                                    let dest: *mut AnyObject = msg_send![
                                        dest_alloc,
                                        initWithPage: page,
                                        atPoint: NSPoint::new(0.0, target_y)
                                    ];
                                    if !dest.is_null() {
                                        let _: () = msg_send![child, setDestination: dest];
                                        let _: () = msg_send![dest, release];
                                    }
                                    while stack.last().is_some_and(|(l, _)| *l >= *level) {
                                        stack.pop();
                                    }
                                    let parent = stack.last().map_or(root, |(_, node)| *node);
                                    let n_children: usize = msg_send![parent, numberOfChildren];
                                    let _: () =
                                        msg_send![parent, insertChild: child, atIndex: n_children];
                                    let _: () = msg_send![child, release];
                                    stack.push((*level, child));
                                }
                                let _: () = msg_send![doc, setOutlineRoot: root];
                                let _: bool = msg_send![doc, writeToURL: &*url];
                                let _: () = msg_send![root, release];
                            }
                            let _: () = msg_send![doc, release];
                        }
                    }
                }
                if let Some(t) = title2.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                    if let Err(e) = set_pdf_title_lopdf(&path2, t) {
                        eprintln!("[pdf] title injection warning: {e}");
                    }
                }
                if let Some(atts) = attachments.as_ref().filter(|v| !v.is_empty()) {
                    inject_pdf_attachments_opt(&path2, atts, allowed_root.as_deref())?;
                }
                return Ok(());
            }
        }
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// Metadata for a local linked attachment to embed into an exported PDF.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfAttachmentInput {
    pub index: usize,
    pub name: String,
    pub path: String,
    pub mime: String,
    #[serde(default)]
    pub fallback_url: Option<String>,
}

const PDF_ATTACHMENT_SENTINEL_PREFIX: &str = "https://solomd-attachment.invalid/";
const PDF_MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;
const PDF_MAX_TOTAL_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
const PDF_MAX_ATTACHMENT_COUNT: usize = 512;

fn sanitize_pdf_mime(raw: &str) -> &str {
    let t = raw.trim();
    let ok = |s: &str| {
        !s.is_empty() && s.len() <= 127 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
    };
    match t.split_once('/') {
        Some((a, b)) if ok(a) && ok(b) => t,
        _ => "application/octet-stream",
    }
}

fn is_safe_pdf_fallback_url(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("file://") || l.starts_with("http://") || l.starts_with("https://")
}

fn pdf_utf16be_bom_bytes(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + s.len() * 2);
    out.extend_from_slice(&[0xFE, 0xFF]);
    for u in s.encode_utf16() { out.extend_from_slice(&u.to_be_bytes()); }
    out
}

fn pdf_utf16be_hex(s: &str) -> lopdf::Object {
    lopdf::Object::String(pdf_utf16be_bom_bytes(s), lopdf::StringFormat::Hexadecimal)
}

fn sanitize_pdf_attachment_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | '\0'..='\x1f' | '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let t = cleaned.trim();
    if t.is_empty() { "attachment".to_string() } else { t.to_string() }
}

fn unique_pdf_attachment_name(base: &str, used: &mut std::collections::HashSet<String>) -> String {
    if used.insert(base.to_lowercase()) { return base.to_string(); }
    let (stem, ext) = match base.rfind('.') { Some(pos) if pos > 0 => (&base[..pos], &base[pos..]), _ => (base, "") };
    for n in 2usize.. {
        let candidate = format!("{stem} ({n}){ext}");
        if used.insert(candidate.to_lowercase()) { return candidate; }
    }
    base.to_string()
}

fn inject_pdf_attachments_opt(pdf_path: &str, atts: &[PdfAttachmentInput], allowed_root: Option<&str>) -> Result<usize, String> {
    let root = allowed_root.map(str::trim).filter(|s| !s.is_empty()).map(Path::new);
    inject_pdf_attachments_lopdf_with_limits(pdf_path, atts, PDF_MAX_ATTACHMENT_BYTES, PDF_MAX_TOTAL_ATTACHMENT_BYTES, root)
}

/// Embed local linked attachments into a PDF's `/Catalog /Names /EmbeddedFiles`
/// name tree + `/AF` array and convert matching sentinel `/Link` annotations
/// into clickable `/FileAttachment` annotations with transparent `/AP` streams.
fn inject_pdf_attachments_lopdf_with_limits(
    pdf_path: &str,
    attachments: &[PdfAttachmentInput],
    max_file_bytes: u64,
    max_total_bytes: u64,
    allowed_root: Option<&Path>,
) -> Result<usize, String> {
    use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};
    use std::collections::{HashMap, HashSet};
    if attachments.is_empty() { return Ok(0); }
    let mut doc = Document::load(pdf_path).map_err(|e| format!("load pdf for attachments: {e}"))?;

    fn deref_dict<'a>(d: &'a Document, o: &'a Object) -> Option<&'a Dictionary> {
        match o { Object::Dictionary(m) => Some(m), Object::Reference(r) => d.get_object(*r).ok()?.as_dict().ok(), _ => None }
    }
    fn deref_array<'a>(d: &'a Document, o: &'a Object) -> Option<&'a Vec<Object>> {
        match o { Object::Array(a) => Some(a), Object::Reference(r) => d.get_object(*r).ok()?.as_array().ok(), _ => None }
    }
    fn decode_key(b: &[u8]) -> String {
        if b.len() >= 2 && b[0] == 0xFE && b[1] == 0xFF {
            let u: Vec<u16> = b[2..].as_chunks::<2>().0.iter().copied().map(u16::from_be_bytes).collect();
            String::from_utf16_lossy(&u)
        } else {
            String::from_utf8_lossy(b).into_owned()
        }
    }
    fn sentinel_idx(doc: &Document, dict: &Dictionary) -> Option<usize> {
        if dict.get(b"Subtype").ok()?.as_name().ok()? != b"Link" { return None; }
        let action = deref_dict(doc, dict.get(b"A").ok()?)?;
        if action.get(b"S").ok()?.as_name().ok()? != b"URI" { return None; }
        let uri_bytes = match action.get(b"URI").ok()? {
            Object::String(b, _) => b.as_slice(),
            Object::Reference(r) => match doc.get_object(*r).ok()? { Object::String(b, _) => b.as_slice(), _ => return None },
            _ => return None,
        };
        String::from_utf8_lossy(uri_bytes).strip_prefix(PDF_ATTACHMENT_SENTINEL_PREFIX)?.split(['/', '?', '#']).next()?.parse::<usize>().ok()
    }
    fn rect_dims(doc: &Document, dict: &Dictionary) -> (f32, f32) {
        let num = |o: &Object| match o { Object::Integer(v) => Some(*v as f32), Object::Real(v) => Some(*v), _ => None };
        if let Some(a) = dict.get(b"Rect").ok().and_then(|o| deref_array(doc, o)) {
            if a.len() >= 4 {
                if let (Some(x1), Some(y1), Some(x2), Some(y2)) = (num(&a[0]), num(&a[1]), num(&a[2]), num(&a[3])) {
                    return ((x2 - x1).abs().max(1.0), (y2 - y1).abs().max(1.0));
                }
            }
        }
        (12.0, 12.0)
    }

    let mut names_dict = doc.catalog().ok().and_then(|c| c.get(b"Names").ok()).and_then(|o| deref_dict(&doc, o)).cloned().unwrap_or_default();
    let mut pairs: Vec<(Vec<u8>, Object)> = Vec::new();
    let mut used_names: HashSet<String> = HashSet::new();
    if let Some(arr) = names_dict.get(b"EmbeddedFiles").ok().and_then(|o| deref_dict(&doc, o)).and_then(|t| t.get(b"Names").ok()).and_then(|o| deref_array(&doc, o)) {
        for chunk in arr.chunks(2) {
            if let [Object::String(k, _), v] = chunk {
                used_names.insert(decode_key(k).to_lowercase());
                pairs.push((k.clone(), v.clone()));
            }
        }
    }

    let mut embedded_by_idx: HashMap<usize, (ObjectId, String)> = HashMap::new();
    let mut fallback_by_idx: HashMap<usize, String> = HashMap::new();
    let mut new_af_refs: Vec<ObjectId> = Vec::new();
    let mut total_bytes: u64 = 0;

    for att in attachments {
        if let Some(fb) = att.fallback_url.as_deref().map(str::trim).filter(|s| !s.is_empty() && is_safe_pdf_fallback_url(s)) {
            fallback_by_idx.insert(att.index, fb.to_string());
        }
    }
    for att in attachments.iter().take(PDF_MAX_ATTACHMENT_COUNT) {
        let src_path = Path::new(&att.path);
        if allowed_root.is_some_and(|root| verify_path_within_root(src_path, root).is_err()) { continue; }
        let Ok(meta) = fs::metadata(src_path) else { continue };
        let allowed = max_file_bytes.min(max_total_bytes.saturating_sub(total_bytes));
        if !meta.is_file() || meta.len() > allowed { continue; }
        let Ok(file) = fs::File::open(src_path) else { continue };
        let mut raw_bytes = Vec::with_capacity(meta.len().min(allowed).min(16 * 1024 * 1024) as usize);
        if std::io::Read::read_to_end(&mut std::io::Read::take(file, allowed.saturating_add(1)), &mut raw_bytes).is_err() { continue; }
        let actual_len = raw_bytes.len() as u64;
        if actual_len > allowed { continue; }
        total_bytes = total_bytes.saturating_add(actual_len);

        let unique_name = unique_pdf_attachment_name(&sanitize_pdf_attachment_name(&att.name), &mut used_names);
        let ascii_raw: String = unique_name.chars().map(|c| if c.is_ascii() && !c.is_ascii_control() { c } else { '_' }).collect();
        let ascii_name = if ascii_raw.trim_matches('_').is_empty() { "attachment".to_string() } else { ascii_raw };
        let mut ef_stream = Stream::new(dictionary! {
            "Type" => "EmbeddedFile",
            "Subtype" => Object::Name(sanitize_pdf_mime(&att.mime).as_bytes().to_vec()),
            "Params" => dictionary! { "Size" => actual_len as i64 },
        }, raw_bytes);
        let _ = ef_stream.compress();
        let ef_id = doc.add_object(Object::Stream(ef_stream));
        let filespec_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Filespec",
            "F" => Object::String(ascii_name.into_bytes(), StringFormat::Literal),
            "UF" => pdf_utf16be_hex(&unique_name),
            "Desc" => pdf_utf16be_hex(&unique_name),
            "EF" => dictionary! { "F" => ef_id, "UF" => ef_id },
            "AFRelationship" => "Supplement",
        }));
        let key_bytes = if unique_name.is_ascii() { unique_name.as_bytes().to_vec() } else { pdf_utf16be_bom_bytes(&unique_name) };
        embedded_by_idx.insert(att.index, (filespec_id, unique_name));
        pairs.push((key_bytes, Object::Reference(filespec_id)));
        new_af_refs.push(filespec_id);
    }

    struct SentinelTarget { page_id: ObjectId, indirect_id: Option<ObjectId>, owner_arr_id: Option<ObjectId>, pos: usize, idx: usize }
    let mut mutated_pdf = !new_af_refs.is_empty();
    let mut targets: Vec<SentinelTarget> = Vec::new();
    for page_id in doc.get_pages().values().copied().collect::<Vec<_>>() {
        let Some(annots_obj) = doc.get_object(page_id).ok().and_then(|o| o.as_dict().ok()).and_then(|d| d.get(b"Annots").ok()).cloned() else { continue };
        let (owner_arr_id, items) = match annots_obj {
            Object::Array(a) => (None, a),
            Object::Reference(r) => match doc.get_object(r).ok().and_then(|o| o.as_array().ok()).cloned() { Some(a) => (Some(r), a), None => continue },
            _ => continue,
        };
        for (pos, item) in items.iter().enumerate() {
            match item {
                Object::Reference(aid) => if let Some(idx) = doc.get_object(*aid).ok().and_then(|o| o.as_dict().ok()).and_then(|d| sentinel_idx(&doc, d)) {
                    targets.push(SentinelTarget { page_id, indirect_id: Some(*aid), owner_arr_id, pos, idx });
                },
                Object::Dictionary(d) => if let Some(idx) = sentinel_idx(&doc, d) {
                    targets.push(SentinelTarget { page_id, indirect_id: None, owner_arr_id, pos, idx });
                },
                _ => {}
            }
        }
    }

    for SentinelTarget { page_id, indirect_id, owner_arr_id, pos, idx } in targets {
        mutated_pdf = true;
        let orig = if let Some(aid) = indirect_id {
            doc.get_object(aid).ok().and_then(|o| o.as_dict().ok()).cloned()
        } else if let Some(arr_id) = owner_arr_id {
            doc.get_object(arr_id).ok().and_then(|o| o.as_array().ok()).and_then(|a| a.get(pos)).and_then(|o| o.as_dict().ok()).cloned()
        } else {
            doc.get_object(page_id).ok().and_then(|o| o.as_dict().ok()).and_then(|d| d.get(b"Annots").ok()).and_then(|o| o.as_array().ok()).and_then(|a| a.get(pos)).and_then(|o| o.as_dict().ok()).cloned()
        };
        let Some(mut dict) = orig else { continue };
        if let Some((filespec_id, display_name)) = embedded_by_idx.get(&idx) {
            let (w, h) = rect_dims(&doc, &dict);
            let ap_id = doc.add_object(Object::Stream(Stream::new(dictionary! {
                "Type" => "XObject", "Subtype" => "Form", "FormType" => 1, "Resources" => Dictionary::new(),
                "BBox" => vec![Object::Real(0.0), Object::Real(0.0), Object::Real(w), Object::Real(h)],
            }, Vec::new())));
            for k in [b"A".as_slice(), b"Dest", b"H", b"QuadPoints", b"BS"] { dict.remove(k); }
            dict.set("Type", "Annot"); dict.set("Subtype", "FileAttachment"); dict.set("P", page_id);
            dict.set("FS", *filespec_id); dict.set("T", pdf_utf16be_hex(display_name)); dict.set("Contents", pdf_utf16be_hex(display_name));
            dict.set("Name", "Paperclip"); dict.set("F", 4);
            dict.set("Border", vec![Object::Integer(0), Object::Integer(0), Object::Integer(0)]);
            dict.set("AP", dictionary! { "N" => ap_id });
        } else if let Some(fb) = fallback_by_idx.get(&idx) {
            dict.set("A", dictionary! { "S" => "URI", "URI" => Object::String(fb.as_bytes().to_vec(), StringFormat::Literal) });
        } else {
            dict.remove(b"A");
        }
        if let Some(aid) = indirect_id {
            doc.objects.insert(aid, Object::Dictionary(dict));
        } else {
            let promoted = Object::Reference(doc.add_object(Object::Dictionary(dict)));
            if let Some(arr_id) = owner_arr_id {
                if let Some(Object::Array(arr)) = doc.objects.get_mut(&arr_id) { if let Some(slot) = arr.get_mut(pos) { *slot = promoted; } }
            } else if let Some(Object::Dictionary(pdict)) = doc.objects.get_mut(&page_id) {
                if let Ok(Object::Array(arr)) = pdict.get_mut(b"Annots") { if let Some(slot) = arr.get_mut(pos) { *slot = promoted; } }
            }
        }
    }

    if !new_af_refs.is_empty() {
        pairs.sort_by(|a, b| a.0.cmp(&b.0));
        let mut flat_names = Vec::with_capacity(pairs.len() * 2);
        for (k, v) in pairs {
            let fmt = if k.starts_with(&[0xFE, 0xFF]) { StringFormat::Hexadecimal } else { StringFormat::Literal };
            flat_names.push(Object::String(k, fmt)); flat_names.push(v);
        }
        let ef_tree_id = doc.add_object(Object::Dictionary(dictionary! { "Names" => flat_names }));
        names_dict.set("EmbeddedFiles", ef_tree_id);
        let names_id = doc.add_object(Object::Dictionary(names_dict));
        let mut af_array = doc.catalog().ok().and_then(|c| c.get(b"AF").ok()).and_then(|o| deref_array(&doc, o)).cloned().unwrap_or_default();
        af_array.extend(new_af_refs.into_iter().map(Object::Reference));
        if let Ok(catalog) = doc.catalog_mut() { catalog.set("Names", names_id); catalog.set("AF", Object::Array(af_array)); }
    }
    if mutated_pdf { doc.save(pdf_path).map_err(|e| format!("save pdf attachments: {e}"))?; }
    Ok(embedded_by_idx.len())
}

#[tauri::command]
pub async fn embed_pdf_attachments(path: String, attachments: Vec<PdfAttachmentInput>, allowed_root: Option<String>) -> Result<usize, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() || !trimmed.to_ascii_lowercase().ends_with(".pdf") { return Err("target path must be a .pdf file".to_string()); }
    if !Path::new(&trimmed).is_file() { return Err(format!("target PDF file does not exist: {trimmed}")); }
    if attachments.is_empty() { return Ok(0); }
    if attachments.len() > 4096 { return Err("too many attachment entries (max 4096)".to_string()); }
    tauri::async_runtime::spawn_blocking(move || inject_pdf_attachments_opt(&trimmed, &attachments, allowed_root.as_deref()))
        .await.map_err(|e| format!("join: {e}"))?
}

/// #876 — Set the PDF `/Info` dictionary `/Title` (UTF-16BE with BOM so CJK
/// titles survive) on a generated vector PDF. Uses `lopdf` on every desktop
/// platform so the document-properties title is independent of the print
/// engine's own metadata.
#[allow(dead_code)]
fn set_pdf_title_lopdf(path: &str, title: &str) -> Result<(), String> {
    use lopdf::{Dictionary, Document, Object, StringFormat};

    let title = title.trim();
    if title.is_empty() {
        return Ok(());
    }
    let mut doc = Document::load(path).map_err(|e| format!("load pdf for title: {e}"))?;
    let mut encoded = Vec::with_capacity(2 + title.len() * 2);
    encoded.push(0xFE);
    encoded.push(0xFF);
    for unit in title.encode_utf16() {
        encoded.extend_from_slice(&unit.to_be_bytes());
    }
    let make_obj = || Object::String(encoded.clone(), StringFormat::Hexadecimal);

    match doc.trailer.get(b"Info").cloned() {
        Ok(Object::Reference(info_id)) => match doc.objects.get_mut(&info_id) {
            Some(Object::Dictionary(dict)) => {
                dict.set("Title", make_obj());
            }
            _ => {
                let mut dict = Dictionary::new();
                dict.set("Title", make_obj());
                doc.objects.insert(info_id, Object::Dictionary(dict));
            }
        },
        Ok(Object::Dictionary(mut dict)) => {
            dict.set("Title", make_obj());
            doc.trailer.set("Info", Object::Dictionary(dict));
        }
        _ => {
            let mut dict = Dictionary::new();
            dict.set("Title", make_obj());
            let info_id = doc.add_object(dict);
            doc.trailer.set("Info", Object::Reference(info_id));
        }
    }
    doc.save(path).map_err(|e| format!("save pdf title: {e}"))?;
    Ok(())
}

/// #607 / #552 / #625 — Inject hierarchical UTF-16BE BOM PDF outlines (bookmarks)
/// into a generated vector PDF file using `lopdf` (used on Windows & Linux where
/// macOS PDFKit is not available), with explicit `/XYZ` Y-coordinates so PDF
/// viewers scroll directly to each heading instead of leaving vertical scroll stuck.
#[allow(dead_code)]
fn inject_pdf_outlines_lopdf(
    path: &str,
    items: &[(u8, String, usize, f64)],
    margins: Option<(f64, f64, f64, f64)>,
) -> Result<(), String> {
    use lopdf::{Dictionary, Document, Object, ObjectId, StringFormat};

    if items.is_empty() {
        return Ok(());
    }
    let mut doc = Document::load(path).map_err(|e| format!("load pdf for outlines: {e}"))?;
    let pages = doc.get_pages();
    if pages.is_empty() {
        return Ok(());
    }
    let page_ids: Vec<ObjectId> = pages.values().copied().collect();
    let page_count = page_ids.len();

    fn media_box_height(doc: &Document, mut obj_id: ObjectId) -> Option<f64> {
        for _ in 0..8 {
            let dict = doc.get_object(obj_id).ok()?.as_dict().ok()?;
            if let Ok(mb) = dict.get(b"MediaBox") {
                let arr = match mb {
                    Object::Array(a) => Some(a),
                    Object::Reference(r) => doc.get_object(*r).ok().and_then(|o| o.as_array().ok()),
                    _ => None,
                };
                if let Some(a) = arr {
                    if a.len() >= 4 {
                        let y1 = match &a[1] {
                            Object::Integer(v) => *v as f64,
                            Object::Real(v) => *v as f64,
                            _ => 0.0,
                        };
                        let y2 = match &a[3] {
                            Object::Integer(v) => *v as f64,
                            Object::Real(v) => *v as f64,
                            _ => 841.89,
                        };
                        let h = (y2 - y1).abs();
                        if h > 1.0 {
                            return Some(h);
                        }
                    }
                }
            }
            obj_id = dict.get(b"Parent").ok()?.as_reference().ok()?;
        }
        None
    }

    let (top_m, bottom_m) = margins.map(|(t, _, b, _)| (t, b)).unwrap_or((42.52, 42.52));

    struct Node {
        title: String,
        page_obj: ObjectId,
        target_y: f32,
        children: Vec<usize>,
        obj_id: ObjectId,
    }

    let root_id = doc.new_object_id();
    let mut nodes: Vec<Node> = Vec::with_capacity(items.len());
    let mut top_indices: Vec<usize> = Vec::new();
    let mut stack: Vec<(u8, usize)> = Vec::new();

    for (level, label, page_num, y_ratio) in items {
        let idx = page_num.saturating_sub(1).min(page_count - 1);
        let page_obj = page_ids[idx];
        let page_h = media_box_height(&doc, page_obj).unwrap_or(841.89);
        let printable_h = (page_h - top_m - bottom_m).max(1.0);
        let clamped_ratio = y_ratio.clamp(0.0, 1.0);
        let target_y = (page_h - top_m - clamped_ratio * printable_h + 12.0).clamp(0.0, page_h) as f32;
        let node_idx = nodes.len();
        let obj_id = doc.new_object_id();
        nodes.push(Node {
            title: label.clone(),
            page_obj,
            target_y,
            children: Vec::new(),
            obj_id,
        });
        while stack.last().is_some_and(|(l, _)| *l >= *level) {
            stack.pop();
        }
        if let Some((_, parent_idx)) = stack.last() {
            nodes[*parent_idx].children.push(node_idx);
        } else {
            top_indices.push(node_idx);
        }
        stack.push((*level, node_idx));
    }

    fn utf16be_bom_bytes(s: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(2 + s.len() * 2);
        out.push(0xFE);
        out.push(0xFF);
        for u in s.encode_utf16() {
            out.extend_from_slice(&u.to_be_bytes());
        }
        out
    }

    fn count_descendants(nodes: &[Node], indices: &[usize]) -> i64 {
        let mut total = indices.len() as i64;
        for &idx in indices {
            total += count_descendants(nodes, &nodes[idx].children);
        }
        total
    }

    fn populate_siblings(
        doc: &mut Document,
        nodes: &[Node],
        siblings: &[usize],
        parent_id: ObjectId,
    ) {
        for (pos, &node_idx) in siblings.iter().enumerate() {
            let node = &nodes[node_idx];
            let mut dict = Dictionary::new();
            dict.set(
                "Title",
                Object::String(utf16be_bom_bytes(&node.title), StringFormat::Hexadecimal),
            );
            dict.set("Parent", parent_id);
            dict.set(
                "Dest",
                Object::Array(vec![
                    node.page_obj.into(),
                    Object::Name(b"XYZ".to_vec()),
                    Object::Real(0.0),
                    Object::Real(node.target_y),
                    Object::Null,
                ]),
            );
            if pos > 0 {
                dict.set("Prev", nodes[siblings[pos - 1]].obj_id);
            }
            if pos + 1 < siblings.len() {
                dict.set("Next", nodes[siblings[pos + 1]].obj_id);
            }
            if !node.children.is_empty() {
                dict.set("First", nodes[node.children[0]].obj_id);
                dict.set("Last", nodes[*node.children.last().unwrap()].obj_id);
                dict.set(
                    "Count",
                    Object::Integer(count_descendants(nodes, &node.children)),
                );
                populate_siblings(doc, nodes, &node.children, node.obj_id);
            }
            doc.objects.insert(node.obj_id, Object::Dictionary(dict));
        }
    }

    populate_siblings(&mut doc, &nodes, &top_indices, root_id);

    let mut root_dict = Dictionary::new();
    root_dict.set("Type", Object::Name(b"Outlines".to_vec()));
    if !top_indices.is_empty() {
        root_dict.set("First", nodes[top_indices[0]].obj_id);
        root_dict.set("Last", nodes[*top_indices.last().unwrap()].obj_id);
        root_dict.set(
            "Count",
            Object::Integer(count_descendants(&nodes, &top_indices)),
        );
    }
    doc.objects.insert(root_id, Object::Dictionary(root_dict));

    if let Ok(catalog) = doc.catalog_mut() {
        catalog.set("Outlines", root_id);
        // #773 — Ask PDF viewers (Adobe Acrobat, Edge, Chrome, Preview, WPS, etc.)
        // to open the left-hand bookmark/outline panel automatically on load.
        if !top_indices.is_empty() {
            catalog.set("PageMode", Object::Name(b"UseOutlines".to_vec()));
        }
    }
    doc.save(path).map_err(|e| format!("save pdf outlines: {e}"))?;
    Ok(())
}

#[cfg(target_os = "windows")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn print_webview_to_pdf(
    window: tauri::WebviewWindow,
    path: String,
    paper: Option<(f64, f64)>,
    margins: Option<(f64, f64, f64, f64)>,
    outlines: Option<Vec<(u8, String, usize, f64)>>,
    title: Option<String>,
    attachments: Option<Vec<PdfAttachmentInput>>,
    allowed_root: Option<String>,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_2, ICoreWebView2_7,
        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, PCWSTR};

    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let _ = std::fs::remove_file(&path);

    let (start_tx, start_rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let target = path.clone();

    window
        .with_webview(move |platform| unsafe {
            let run = || -> Result<(), String> {
                let core = platform
                    .controller()
                    .CoreWebView2()
                    .map_err(|e| format!("CoreWebView2: {e}"))?;
                let core7 = core
                    .cast::<ICoreWebView2_7>()
                    .map_err(|e| format!("ICoreWebView2_7 (PrintToPdf requires WebView2 91+): {e}"))?;
                let core2 = core
                    .cast::<ICoreWebView2_2>()
                    .map_err(|e| format!("ICoreWebView2_2: {e}"))?;
                let env = core2
                    .Environment()
                    .map_err(|e| format!("WebView2 Environment: {e}"))?;
                let env6 = env
                    .cast::<ICoreWebView2Environment6>()
                    .map_err(|e| format!("ICoreWebView2Environment6: {e}"))?;
                let ps = env6
                    .CreatePrintSettings()
                    .map_err(|e| format!("CreatePrintSettings: {e}"))?;

                if let Some((w_pt, h_pt)) = paper {
                    if w_pt > h_pt {
                        let _ = ps.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE);
                        let _ = ps.SetPageWidth(h_pt / 72.0);
                        let _ = ps.SetPageHeight(w_pt / 72.0);
                    } else {
                        let _ = ps.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT);
                        let _ = ps.SetPageWidth(w_pt / 72.0);
                        let _ = ps.SetPageHeight(h_pt / 72.0);
                    }
                }
                let (top, right, bottom, left) =
                    margins.unwrap_or((42.52, 42.52, 42.52, 42.52));
                let _ = ps.SetMarginTop(top / 72.0);
                let _ = ps.SetMarginRight(right / 72.0);
                let _ = ps.SetMarginBottom(bottom / 72.0);
                let _ = ps.SetMarginLeft(left / 72.0);
                let _ = ps.SetShouldPrintBackgrounds(true);
                let _ = ps.SetShouldPrintHeaderAndFooter(false);

                let wide_path: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
                let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, is_success| {
                    let outcome = match hr {
                        Ok(()) if is_success => Ok(()),
                        Ok(()) => Err("WebView2 PrintToPdf failed to write PDF".to_string()),
                        Err(e) => Err(format!("WebView2 PrintToPdf error: {e}")),
                    };
                    let _ = done_tx.send(outcome);
                    Ok(())
                }));

                core7
                    .PrintToPdf(PCWSTR::from_raw(wide_path.as_ptr()), &ps, &handler)
                    .map_err(|e| format!("PrintToPdf start: {e}"))?;
                Ok(())
            };
            let _ = start_tx.send(run());
        })
        .map_err(|e| format!("with_webview: {e}"))?;

    start_rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| "Timed out starting WebView2 PrintToPdf".to_string())??;

    tokio::time::timeout(std::time::Duration::from_secs(120), done_rx)
        .await
        .map_err(|_| "PDF export timed out".to_string())?
        .map_err(|_| "WebView2 PrintToPdf channel closed unexpectedly".to_string())??;

    let has_outlines = outlines.as_ref().is_some_and(|v| !v.is_empty());
    let has_title = title.as_deref().is_some_and(|t| !t.trim().is_empty());
    let has_attachments = attachments.as_ref().is_some_and(|v| !v.is_empty());
    if has_outlines || has_title || has_attachments {
        let path2 = path.clone();
        let margins2 = margins;
        let items = outlines.unwrap_or_default();
        let title2 = title;
        let atts2 = attachments.unwrap_or_default();
        let allowed_root2 = allowed_root;
        let res = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            if !items.is_empty() {
                if let Err(e) = inject_pdf_outlines_lopdf(&path2, &items, margins2) {
                    eprintln!("[pdf] outline injection warning: {e}");
                }
            }
            if let Some(t) = title2.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                if let Err(e) = set_pdf_title_lopdf(&path2, t) {
                    eprintln!("[pdf] title injection warning: {e}");
                }
            }
            if !atts2.is_empty() {
                inject_pdf_attachments_opt(&path2, &atts2, allowed_root2.as_deref())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("join: {e}"))?;
        res?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn print_webview_to_pdf(
    window: tauri::WebviewWindow,
    path: String,
    paper: Option<(f64, f64)>,
    margins: Option<(f64, f64, f64, f64)>,
    outlines: Option<Vec<(u8, String, usize, f64)>>,
    title: Option<String>,
    attachments: Option<Vec<PdfAttachmentInput>>,
    allowed_root: Option<String>,
) -> Result<(), String> {
    use gio::prelude::*;
    use std::sync::{Arc, Mutex};
    use webkit2gtk::{PrintOperation, PrintOperationExt};

    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let _ = std::fs::remove_file(&path);

    let (start_tx, start_rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));
    let target = path.clone();

    window
        .with_webview(move |wv| {
            let webview = wv.inner();
            let op = PrintOperation::new(&webview);

            let ps = gtk::PrintSettings::new();
            ps.set_printer("Print to File");
            ps.set("output-file-format", Some("pdf"));
            let file_uri = gio::File::for_path(&target).uri();
            ps.set(gtk::PRINT_SETTINGS_OUTPUT_URI.as_str(), Some(file_uri.as_str()));
            ps.set_print_pages(gtk::PrintPages::All);

            let page_setup = gtk::PageSetup::new();
            if let Some((w_pt, h_pt)) = paper {
                let paper_size = gtk::PaperSize::new_custom(
                    "solomd-paper",
                    "SoloMD Paper",
                    w_pt,
                    h_pt,
                    gtk::Unit::Points,
                );
                page_setup.set_paper_size(&paper_size);
            }
            let (top, right, bottom, left) = margins.unwrap_or((42.52, 42.52, 42.52, 42.52));
            page_setup.set_top_margin(top, gtk::Unit::Points);
            page_setup.set_right_margin(right, gtk::Unit::Points);
            page_setup.set_bottom_margin(bottom, gtk::Unit::Points);
            page_setup.set_left_margin(left, gtk::Unit::Points);

            op.set_print_settings(&ps);
            op.set_page_setup(&page_setup);

            let tx_ok = Arc::clone(&done_tx);
            op.connect_finished(move |_| {
                if let Some(tx) = tx_ok.lock().unwrap().take() {
                    let _ = tx.send(Ok(()));
                }
            });
            let tx_err = Arc::clone(&done_tx);
            op.connect_failed(move |_, err| {
                if let Some(tx) = tx_err.lock().unwrap().take() {
                    let _ = tx.send(Err(err.to_string()));
                }
            });

            op.print();
            let _ = start_tx.send(Ok(()));
        })
        .map_err(|e| format!("with_webview: {e}"))?;

    start_rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| "Timed out starting WebKitGTK print operation".to_string())??;

    tokio::time::timeout(std::time::Duration::from_secs(120), done_rx)
        .await
        .map_err(|_| "PDF export timed out".to_string())?
        .map_err(|_| "WebKitGTK print channel closed unexpectedly".to_string())??;

    let has_outlines = outlines.as_ref().is_some_and(|v| !v.is_empty());
    let has_title = title.as_deref().is_some_and(|t| !t.trim().is_empty());
    let has_attachments = attachments.as_ref().is_some_and(|v| !v.is_empty());
    if has_outlines || has_title || has_attachments {
        let path2 = path.clone();
        let margins2 = margins;
        let items = outlines.unwrap_or_default();
        let title2 = title;
        let atts2 = attachments.unwrap_or_default();
        let allowed_root2 = allowed_root;
        let res = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            if !items.is_empty() {
                if let Err(e) = inject_pdf_outlines_lopdf(&path2, &items, margins2) {
                    eprintln!("[pdf] outline injection warning: {e}");
                }
            }
            if let Some(t) = title2.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                if let Err(e) = set_pdf_title_lopdf(&path2, t) {
                    eprintln!("[pdf] title injection warning: {e}");
                }
            }
            if !atts2.is_empty() {
                inject_pdf_attachments_opt(&path2, &atts2, allowed_root2.as_deref())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("join: {e}"))?;
        res?;
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn print_webview_to_pdf(
    _window: tauri::WebviewWindow,
    _path: String,
    _paper: Option<(f64, f64)>,
    _margins: Option<(f64, f64, f64, f64)>,
    _outlines: Option<Vec<(u8, String, usize, f64)>>,
    _title: Option<String>,
    _attachments: Option<Vec<PdfAttachmentInput>>,
    _allowed_root: Option<String>,
) -> Result<(), String> {
    Err("direct PDF export is desktop-only; use print_webview".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn print_webview(_window: tauri::WebviewWindow) -> Result<(), String> {
    super::saf_android::android_print_webview("SoloMD")?;
    tauri::async_runtime::spawn_blocking(|| {
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(300) {
            std::thread::sleep(std::time::Duration::from_millis(200));
            if super::saf_android::android_poll_print_finished().unwrap_or(false) {
                return Ok(());
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[cfg(target_os = "ios")]
mod ios_print {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject};
    use objc2::{declare_class, msg_send, msg_send_id, mutability, ClassType, DeclaredClass};
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[link(name = "UIKit", kind = "framework")]
    extern "C" {}

    pub static PRINT_DONE: AtomicBool = AtomicBool::new(false);
    static DELEGATE: AtomicUsize = AtomicUsize::new(0);

    declare_class!(
        struct PrintDelegate;

        unsafe impl ClassType for PrintDelegate {
            type Super = NSObject;
            type Mutability = mutability::InteriorMutable;
            const NAME: &'static str = "SoloMDPrintDelegate";
        }

        impl DeclaredClass for PrintDelegate {}

        unsafe impl PrintDelegate {
            #[method(printInteractionControllerDidDismissPrinterOptions:)]
            fn did_dismiss(&self, _controller: *mut AnyObject) {
                PRINT_DONE.store(true, Ordering::SeqCst);
            }

            #[method(printInteractionControllerDidFinishJob:)]
            fn did_finish(&self, _controller: *mut AnyObject) {
                PRINT_DONE.store(true, Ordering::SeqCst);
            }
        }
    );

    impl PrintDelegate {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            unsafe { msg_send_id![super(this), init] }
        }
    }

    pub unsafe fn present(webview: *mut AnyObject) -> Result<(), String> {
        if webview.is_null() {
            return Err("no webview".into());
        }
        let Some(pic_cls) = AnyClass::get("UIPrintInteractionController") else {
            return Err("UIPrintInteractionController unavailable".into());
        };
        let pic: *mut AnyObject = msg_send![pic_cls, sharedPrintController];
        if pic.is_null() {
            return Err("sharedPrintController returned null".into());
        }
        if let Some(info_cls) = AnyClass::get("UIPrintInfo") {
            let info: *mut AnyObject = msg_send![info_cls, printInfo];
            if !info.is_null() {
                // UIPrintInfoOutputGeneral = 0
                let _: () = msg_send![info, setOutputType: 0isize];
                let _: () = msg_send![pic, setPrintInfo: info];
            }
        }
        let formatter: *mut AnyObject = msg_send![webview, viewPrintFormatter];
        if formatter.is_null() {
            return Err("WKWebView returned no viewPrintFormatter".into());
        }
        let _: () = msg_send![pic, setPrintFormatter: formatter];

        let mut delegate = DELEGATE.load(Ordering::SeqCst) as *mut AnyObject;
        if delegate.is_null() {
            delegate = Retained::into_raw(PrintDelegate::new()) as *mut AnyObject;
            DELEGATE.store(delegate as usize, Ordering::SeqCst);
        }
        let _: () = msg_send![pic, setDelegate: delegate];
        PRINT_DONE.store(false, Ordering::SeqCst);

        let ok: Bool = msg_send![
            pic,
            presentAnimated: Bool::YES,
            completionHandler: null_mut::<AnyObject>()
        ];
        if !ok.as_bool() {
            return Err("failed to present UIPrintInteractionController".into());
        }
        Ok(())
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn print_webview(window: tauri::WebviewWindow) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |wv| unsafe {
            let res = ios_print::present(wv.inner() as *mut objc2::runtime::AnyObject);
            let _ = tx.send(res);
        })
        .map_err(|e| format!("with_webview: {e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| "could not start the print operation".to_string())??;
    tauri::async_runtime::spawn_blocking(|| {
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(300) {
            std::thread::sleep(std::time::Duration::from_millis(200));
            if ios_print::PRINT_DONE.swap(false, Ordering::SeqCst) {
                return Ok(());
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// Copy a file from `src` to `dst`, creating parent dirs as needed.
/// Used by image drag-drop to bring an OS file into the document's
/// `_assets/` folder without round-tripping bytes through JavaScript.
#[tauri::command]
pub async fn copy_file(src: String, dst: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || copy_file_inner(src, dst))
        .await
        .map_err(|e| format!("join: {e}"))?
}

pub fn copy_file_inner(src: String, dst: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&dst).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir failed: {e}"))?;
        }
    }
    fs::copy(&src, &dst).map_err(|e| format!("copy failed: {e}"))?;
    Ok(())
}

/// v3.0 file-tree edit ops — backing the New File / New Folder / Rename /
/// Delete buttons in the left sidebar. Refuse to clobber existing files
/// so the UI can show "already exists" without us silently overwriting.
#[tauri::command]
pub fn fs_create_file(path: String, content: Option<String>) -> Result<(), String> {
    let p = Path::new(&path);
    if p.exists() {
        return Err(format!("already exists: {path}"));
    }
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
    }
    fs::write(p, content.unwrap_or_default().as_bytes())
        .map_err(|e| format!("create failed: {e}"))
}

#[tauri::command]
pub fn fs_create_dir(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.exists() {
        return Err(format!("already exists: {path}"));
    }
    fs::create_dir_all(p).map_err(|e| format!("mkdir failed: {e}"))
}

#[tauri::command]
pub fn fs_delete(
    watcher: tauri::State<'_, super::watcher::WatcherState>,
    path: String,
) -> Result<(), String> {
    super::watcher::unwatch_under_path(&watcher, Path::new(&path));
    fs_delete_inner(path)
}

pub fn fs_delete_inner(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Ok(()); // idempotent — already gone is fine
    }
    let is_dir = p.is_dir();
    let dir_name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    // #824 — Snapshot child files before deleting a folder so the unified log
    // records every cascaded file deletion alongside the folder delete event.
    let mut cascaded_files: Vec<String> = Vec::new();
    let mut cascaded_overflow: usize = 0;
    const MAX_LOGGED_CASCADE: usize = 200;
    if is_dir && !is_internal_log_noise_path(&path) {
        for entry in walkdir::WalkDir::new(p)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                if e.file_type().is_dir() {
                    let n = e.file_name().to_string_lossy();
                    if matches!(n.as_ref(), ".git" | ".solomd" | ".solomd-sync" | ".solomd-versions") {
                        return false;
                    }
                }
                true
            })
            .flatten()
        {
            if entry.file_type().is_file() {
                if let Ok(rel) = entry.path().strip_prefix(p) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if cascaded_files.len() < MAX_LOGGED_CASCADE {
                        cascaded_files.push(format!("{dir_name}/{rel_str}"));
                    } else {
                        cascaded_overflow += 1;
                    }
                }
            }
        }
        cascaded_files.sort();
    }

    // #112 — on desktop, deleting moves to the OS trash (Finder 废纸篓 /
    // Windows recycle bin / XDG trash) so a mis-click is recoverable; a user
    // permanently lost a file to the old unlink behavior. Fall back to the
    // permanent path only if the trash service errors (e.g. a filesystem
    // without trash support), so delete still works everywhere.
    let deleted_ok = {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            trash::delete(p).is_ok()
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            false
        }
    };
    if !deleted_ok {
        let res = if is_dir {
            fs::remove_dir_all(p).map_err(|e| format!("delete dir failed: {e}"))
        } else {
            fs::remove_file(p).map_err(|e| format!("delete file failed: {e}"))
        };
        if let Err(err) = res {
            if !is_internal_log_noise_path(&path) {
                let kind = if is_dir { "文件夹" } else { "文件" };
                super::webdav_sync::append_local_log(&format!("删除{kind}失败：{path}（{err}）"));
            }
            return Err(err);
        }
    }

    if !is_internal_log_noise_path(&path) {
        if is_dir {
            super::webdav_sync::append_local_log(&format!("删除文件夹：{path}"));
            for child in &cascaded_files {
                super::webdav_sync::append_local_log(&format!("文件夹连带删除文件：{child}"));
            }
            if cascaded_overflow > 0 {
                super::webdav_sync::append_local_log(&format!(
                    "文件夹连带删除文件：… 其余 {cascaded_overflow} 个文件"
                ));
            }
        } else {
            super::webdav_sync::append_local_log(&format!("删除文件：{path}"));
        }
    }
    Ok(())
}

/// Does this path exist and is it a directory?
///
/// The file tree needs to tell "the folder is empty" from "the folder is not
/// there any more" — a moved or deleted workspace otherwise renders as an
/// empty tree under its own name, which reads as "my notes are gone".
/// Matching on `read_dir`'s error string would be a guess: it is localized on
/// Windows.
/// Version of the system webview (WebView2 on Windows, e.g. "154.0.4258.48").
/// The frontend picks the Windows editor engine from it: CodeMirror's
/// input-method problems were WebView2-side and are gone from 154 on.
#[tauri::command]
pub fn webview_runtime_version() -> Option<String> {
    tauri::webview_version().ok()
}

/// #541 — Fallback clipboard text reader for Linux Wayland (e.g. Ubuntu 26.04 /
/// GNOME 50 + GSConnect), where WebKitGTK's `ClipboardEvent.clipboardData` can
/// arrive empty and `arboard` X11/wlr-data-control cannot read GNOME Shell's
/// Wayland selection offer while `wl-paste` (or `xclip` / `xsel`) succeeds.
#[tauri::command]
pub async fn clipboard_read_text_fallback() -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        return tokio::task::spawn_blocking(|| {
            let candidates: &[(&str, &[&str])] = &[
                ("wl-paste", &["--no-newline"]),
                ("wl-paste", &["--no-newline", "--type", "text/plain;charset=utf-8"]),
                ("wl-paste", &["--no-newline", "--type", "text/plain"]),
                ("wl-paste", &["--no-newline", "--type", "UTF8_STRING"]),
                ("xclip", &["-o", "-selection", "clipboard"]),
                ("xsel", &["-ob"]),
            ];
            for (bin, args) in candidates {
                if let Ok(out) = std::process::Command::new(bin).args(*args).output() {
                    if out.status.success() && !out.stdout.is_empty() {
                        let text = String::from_utf8_lossy(&out.stdout).into_owned();
                        if !text.is_empty() {
                            return Ok(text);
                        }
                    }
                }
            }
            Ok(String::new())
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(String::new())
    }
}

/// #492 — Automatically switch the OS input method to an ASCII layout when
/// leaving Vim Insert mode (`mode == "normal"`), and restore the user's
/// previous input method when re-entering Insert mode (`mode == "insert"`).
#[tauri::command]
pub fn vim_switch_input_method(app: tauri::AppHandle, mode: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::c_void;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[link(name = "Carbon", kind = "framework")]
        extern "C" {
            fn TISCopyCurrentKeyboardInputSource() -> *mut c_void;
            fn TISCopyCurrentASCIICapableKeyboardInputSource() -> *mut c_void;
            fn TISSelectInputSource(source: *mut c_void) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFRelease(cf: *const c_void);
        }

        static SAVED_INPUT_SOURCE: AtomicUsize = AtomicUsize::new(0);

        let is_insert = mode == "insert";
        let _ = app.run_on_main_thread(move || unsafe {
            if is_insert {
                let prev = SAVED_INPUT_SOURCE.swap(0, Ordering::SeqCst) as *mut c_void;
                if !prev.is_null() {
                    let _ = TISSelectInputSource(prev);
                    CFRelease(prev);
                }
            } else {
                let current = TISCopyCurrentKeyboardInputSource();
                let ascii = TISCopyCurrentASCIICapableKeyboardInputSource();
                if !current.is_null() && !ascii.is_null() {
                    if current != ascii {
                        let old = SAVED_INPUT_SOURCE.swap(current as usize, Ordering::SeqCst)
                            as *mut c_void;
                        if !old.is_null() {
                            CFRelease(old);
                        }
                        let _ = TISSelectInputSource(ascii);
                    } else {
                        CFRelease(current);
                    }
                } else if !current.is_null() {
                    CFRelease(current);
                }
                if !ascii.is_null() {
                    CFRelease(ascii);
                }
            }
        });
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static SAVED_FCITX_ACTIVE: AtomicBool = AtomicBool::new(false);
        let _ = &app;
        let is_insert = mode == "insert";
        std::thread::spawn(move || {
            for bin in ["fcitx5-remote", "fcitx-remote"] {
                if is_insert {
                    if SAVED_FCITX_ACTIVE.swap(false, Ordering::SeqCst) {
                        let _ = std::process::Command::new(bin).arg("-o").output();
                    }
                    break;
                } else if let Ok(out) = std::process::Command::new(bin).output() {
                    if out.status.success() {
                        let state = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if state == "2" {
                            SAVED_FCITX_ACTIVE.store(true, Ordering::SeqCst);
                            let _ = std::process::Command::new(bin).arg("-c").output();
                        }
                        break;
                    }
                }
            }
        });
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
        use tauri::Manager;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SendMessageW};

        #[link(name = "imm32")]
        extern "system" {
            fn ImmGetDefaultIMEWnd(hwnd: isize) -> isize;
        }

        const WM_IME_CONTROL: u32 = 0x0283;
        const IMC_GETCONVERSIONMODE: usize = 0x0001;
        const IMC_SETCONVERSIONMODE: usize = 0x0002;
        const IMC_GETOPENSTATUS: usize = 0x0005;
        const IMC_SETOPENSTATUS: usize = 0x0006;
        const IME_CMODE_NATIVE: isize = 0x0001;

        static SAVED_IME_ACTIVE: AtomicBool = AtomicBool::new(false);
        static SAVED_IME_CONV: AtomicIsize = AtomicIsize::new(IME_CMODE_NATIVE);

        let is_insert = mode == "insert";
        let main_hwnd = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);

        unsafe {
            let fg = GetForegroundWindow() as isize;
            let target_hwnd = if fg != 0 { fg } else { main_hwnd };
            if target_hwnd == 0 {
                return Ok(());
            }
            let ime_wnd = ImmGetDefaultIMEWnd(target_hwnd);
            if ime_wnd == 0 {
                return Ok(());
            }
            if is_insert {
                if SAVED_IME_ACTIVE.swap(false, Ordering::SeqCst) {
                    let conv = SAVED_IME_CONV.load(Ordering::SeqCst);
                    SendMessageW(ime_wnd as _, WM_IME_CONTROL, IMC_SETOPENSTATUS, 1);
                    SendMessageW(
                        ime_wnd as _,
                        WM_IME_CONTROL,
                        IMC_SETCONVERSIONMODE,
                        conv | IME_CMODE_NATIVE,
                    );
                }
            } else {
                let open = SendMessageW(ime_wnd as _, WM_IME_CONTROL, IMC_GETOPENSTATUS, 0);
                let conv = SendMessageW(ime_wnd as _, WM_IME_CONTROL, IMC_GETCONVERSIONMODE, 0);
                if open != 0 && (conv & IME_CMODE_NATIVE) != 0 {
                    SAVED_IME_CONV.store(conv, Ordering::SeqCst);
                    SAVED_IME_ACTIVE.store(true, Ordering::SeqCst);
                    SendMessageW(
                        ime_wnd as _,
                        WM_IME_CONTROL,
                        IMC_SETCONVERSIONMODE,
                        conv & !IME_CMODE_NATIVE,
                    );
                }
            }
        }
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (&app, mode);
        Ok(())
    }
}

#[tauri::command]
pub fn fs_dir_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

#[tauri::command]
pub fn fs_files_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).is_file()).collect()
}

#[tauri::command]
pub fn fs_file_exists(path: String) -> bool {
    Path::new(&path).is_file()
}

#[tauri::command]
pub async fn fs_rename(
    watcher: tauri::State<'_, super::watcher::WatcherState>,
    from: String,
    to: String,
    workspace_root: Option<String>,
    update_links: Option<bool>,
) -> Result<Vec<String>, String> {
    // Release any OS-level directory watches covering `from` or its children
    // before renaming. On Windows, `ReadDirectoryChangesW` holds an open
    // directory handle that causes `fs::rename` to fail with os error 5/32.
    super::watcher::unwatch_under_path(&watcher, Path::new(&from));
    tauri::async_runtime::spawn_blocking(move || {
        fs_rename_with_workspace(from, to, workspace_root, update_links.unwrap_or(true))
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

fn display_rel_for_log(p: &Path, workspace_root: Option<&str>) -> String {
    let p_norm = p.to_string_lossy().replace('\\', "/");
    if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let ws_norm = ws.replace('\\', "/").trim_end_matches('/').to_string();
        if !ws_norm.is_empty() {
            let prefix = format!("{ws_norm}/");
            #[cfg(target_os = "windows")]
            let matches_prefix = p_norm
                .to_ascii_lowercase()
                .starts_with(&prefix.to_ascii_lowercase());
            #[cfg(not(target_os = "windows"))]
            let matches_prefix = p_norm.starts_with(&prefix);
            if matches_prefix {
                return p_norm[prefix.len()..].to_string();
            }
            #[cfg(target_os = "windows")]
            let exact_ws = p_norm.eq_ignore_ascii_case(&ws_norm);
            #[cfg(not(target_os = "windows"))]
            let exact_ws = p_norm == ws_norm;
            if exact_ws {
                return String::new();
            }
        }
    }
    p_norm
}

fn same_parent_dir(a: &Path, b: &Path) -> bool {
    let pa = a
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_string())
        .unwrap_or_default();
    let pb = b
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_string())
        .unwrap_or_default();
    #[cfg(target_os = "windows")]
    {
        pa.eq_ignore_ascii_case(&pb)
    }
    #[cfg(not(target_os = "windows"))]
    {
        pa == pb
    }
}

pub fn fs_rename_with_workspace(
    from: String,
    to: String,
    workspace_root: Option<String>,
    update_links: bool,
) -> Result<Vec<String>, String> {
    let from_p = Path::new(&from);
    let to_p = Path::new(&to);
    let is_dir = from_p.is_dir();
    let kind_zh = if is_dir { "文件夹" } else { "文件" };
    let same_parent = same_parent_dir(from_p, to_p);
    let from_disp = display_rel_for_log(from_p, workspace_root.as_deref());
    let to_disp = display_rel_for_log(to_p, workspace_root.as_deref());
    let log_rename_err = |err: &str| {
        if !is_internal_log_noise_path(&from) {
            let op_zh = if same_parent { "改名" } else { "移动" };
            super::webdav_sync::append_local_log(&format!(
                "{kind_zh}{op_zh}失败：{from_disp} ➜ {to_disp}（{err}）"
            ));
        }
    };

    if !from_p.exists() {
        let err = format!("source missing: {from}");
        log_rename_err(&err);
        return Err(err);
    }
    let case_only_rename = from_p != to_p
        && from_p
            .to_string_lossy()
            .eq_ignore_ascii_case(&to_p.to_string_lossy());
    if to_p.exists() && !case_only_rename {
        let err = format!("target already exists: {to}");
        log_rename_err(&err);
        return Err(err);
    }

    // v4.3.5 — per-file `.assets/` follow-along. Only applies to markdown files
    // (never directories).
    let is_md_file = from_p.is_file() && is_markdown_path(from_p);
    let from_assets = if is_md_file { sibling_assets_dir(from_p) } else { None };
    let to_assets = if is_md_file { sibling_assets_dir(to_p) } else { None };
    let stems_differ = from_assets
        .as_ref()
        .zip(to_assets.as_ref())
        .map(|(a, b)| {
            a.file_name() != b.file_name()
        })
        .unwrap_or(false);

    if case_only_rename {
        // Two-step rename through a temporary sibling name so case-insensitive
        // filesystems (NTFS / APFS) update the directory entry casing cleanly.
        let parent = from_p.parent().unwrap_or_else(|| Path::new("."));
        let tmp = parent.join(format!(
            ".solomd-rename-tmp-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        if let Err(e) = fs::rename(from_p, &tmp) {
            let err = format!("rename failed: {e}");
            log_rename_err(&err);
            return Err(err);
        }
        if let Err(e) = fs::rename(&tmp, to_p) {
            let _ = fs::rename(&tmp, from_p);
            let err = format!("rename failed: {e}");
            log_rename_err(&err);
            return Err(err);
        }
    } else if let Err(e) = fs::rename(from_p, to_p) {
        let err = format!("rename failed: {e}");
        log_rename_err(&err);
        return Err(err);
    }

    // #824 — Record local rename / move completion in the unified daily log.
    if !is_internal_log_noise_path(&from) {
        if same_parent {
            super::webdav_sync::append_local_log(&format!(
                "{kind_zh}改名成功：{from_disp} ➜ {to_disp}"
            ));
        } else {
            let item_name = from_p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| from_disp.clone());
            let old_parent = from_p
                .parent()
                .map(|p| display_rel_for_log(p, workspace_root.as_deref()))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "根目录".to_string());
            let new_parent = to_p
                .parent()
                .map(|p| display_rel_for_log(p, workspace_root.as_deref()))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "根目录".to_string());
            super::webdav_sync::append_local_log(&format!(
                "{kind_zh}{item_name}移动：`{old_parent}` ➜ `{new_parent}`"
            ));
        }
    }

    let mut extra_pairs: Vec<(Vec<String>, Vec<String>)> = Vec::new();
    if let (Some(fa), Some(ta)) = (from_assets, to_assets) {
        if fa.is_dir() && !ta.exists() {
            if let Err(e) = fs::rename(&fa, &ta) {
                eprintln!("[fs_rename] assets folder rename failed: {e}");
            } else {
                extra_pairs.push((abs_segments(&fa), abs_segments(&ta)));
                if stems_differ && is_markdown_path(to_p) {
                    // Stem changed → relative refs inside the body now point at
                    // a folder that no longer exists. Rewrite them in place.
                    if let Err(e) = rewrite_assets_refs(to_p, &fa, &ta) {
                        eprintln!("[fs_rename] body rewrite failed: {e}");
                    }
                }
            }
        }
    }

    let mut updated = Vec::new();
    if update_links {
        if let Some(ws) = workspace_root.as_deref().filter(|s| !s.is_empty()) {
            updated = relink_inbound_workspace_links(Path::new(ws), from_p, to_p, &extra_pairs);
        }
    }
    Ok(updated)
}

/// Given a path like `/a/b/foo.md`, return `/a/b/foo.assets`. Returns None
/// if the path has no stem (e.g. `/`, an empty string).
fn sibling_assets_dir(p: &Path) -> Option<std::path::PathBuf> {
    let stem = p.file_stem()?.to_string_lossy().to_string();
    if stem.is_empty() {
        return None;
    }
    let parent = p.parent()?;
    Some(parent.join(format!("{stem}.assets")))
}

fn is_markdown_path(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
        Some("md") | Some("markdown") | Some("mdown") | Some("mkd")
    )
}

/// Rewrite `<old_stem>.assets/` references inside the file body to
/// `<new_stem>.assets/`. Reads as UTF-8 (which markdown effectively is for
/// our purposes — link paths are always ASCII-safe), does a literal
/// substring replace, and writes back. Best-effort: if the file isn't
/// readable as UTF-8 or has no matches, the original bytes are preserved.
fn rewrite_assets_refs(file: &Path, old_assets: &Path, new_assets: &Path) -> Result<(), String> {
    let old_name = old_assets
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "old assets name missing".to_string())?;
    let new_name = new_assets
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "new assets name missing".to_string())?;
    let bytes = fs::read(file).map_err(|e| format!("read for rewrite: {e}"))?;
    let body = match std::str::from_utf8(&bytes) {
        Ok(s) => s,
        Err(_) => return Ok(()), // non-UTF-8 body, skip rewrite
    };
    // Match the assets folder followed by `/` so we don't accidentally
    // rewrite occurrences inside prose (`foo.assets` mentioned in text).
    let old_pat = format!("{old_name}/");
    let new_pat = format!("{new_name}/");
    if !body.contains(&old_pat) {
        return Ok(());
    }
    let rewritten = body.replace(&old_pat, &new_pat);
    fs::write(file, rewritten).map_err(|e| format!("write back: {e}"))
}

// ---------------------------------------------------------------------------
// Moving files and folders inside the tree (#290 + #267).
//
// `fs_rename` above is already a filesystem move, but it only ever moves
// within ONE directory, so two things a real move breaks never came up:
//
//   1. **Cross-device.** A vault can span a mount point (a symlinked
//      subfolder on an external disk, a network share). `fs::rename` returns
//      EXDEV there and nothing happens. We fall back to copy-then-remove,
//      and only remove once the copy is complete, so a failure halfway
//      leaves the original intact.
//
//   2. **Relative links.** A note carries its body to the new folder, and
//      every relative `](…)` target in that body was written from the OLD
//      folder. `![](_assets/a.png)` resolves to nothing one level down —
//      "I moved a note and all its images broke" is the bug report this
//      exists to prevent. We re-express those targets from the new location.
//
// The link rewrite is deliberately **lexical**: it never hits the disk to
// resolve a target, it only adds or cancels leading `../` segments. So
// percent-encoding (`My%20file.png`), targets whose file doesn't exist,
// and case-insensitive filesystems all survive untouched — we never
// re-spell what the user typed, we only re-anchor it.
//
// Targets that point INSIDE the thing being moved are left alone: their
// relationship to the note didn't change. That set includes the per-file
// `<stem>.assets/` folder, which travels along with the note.
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn fs_move(
    watcher: tauri::State<'_, super::watcher::WatcherState>,
    from: String,
    to: String,
    workspace_root: Option<String>,
    update_links: Option<bool>,
) -> Result<Vec<String>, String> {
    super::watcher::unwatch_under_path(&watcher, Path::new(&from));
    tauri::async_runtime::spawn_blocking(move || {
        fs_move_with_workspace(from, to, workspace_root, update_links.unwrap_or(true))
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[allow(dead_code)]
pub fn fs_move_inner(from: String, to: String) -> Result<(), String> {
    fs_move_with_workspace(from, to, None, true).map(|_| ())
}

pub fn fs_move_with_workspace(
    from: String,
    to: String,
    workspace_root: Option<String>,
    update_links: bool,
) -> Result<Vec<String>, String> {
    let from_p = Path::new(&from);
    let to_p = Path::new(&to);
    let is_dir = from_p.is_dir();
    let kind_zh = if is_dir { "文件夹" } else { "文件" };
    let from_disp = display_rel_for_log(from_p, workspace_root.as_deref());
    let to_disp = display_rel_for_log(to_p, workspace_root.as_deref());
    let log_move_err = |err: &str| {
        if !is_internal_log_noise_path(&from) {
            super::webdav_sync::append_local_log(&format!(
                "{kind_zh}移动失败：{from_disp} ➜ {to_disp}（{err}）"
            ));
        }
    };
    if !from_p.exists() {
        let err = format!("source missing: {from}");
        log_move_err(&err);
        return Err(err);
    }
    let to_parent = match to_p.parent() {
        Some(p) => p,
        None => {
            let err = "destination has no parent folder".to_string();
            log_move_err(&err);
            return Err(err);
        }
    };
    if !to_parent.is_dir() {
        let err = format!("destination folder missing: {}", to_parent.display());
        log_move_err(&err);
        return Err(err);
    }
    if to_p.exists() {
        let err = format!("target already exists: {to}");
        log_move_err(&err);
        return Err(err);
    }
    // Dropping a folder onto itself or onto one of its own descendants would
    // move a directory inside its own subtree. The OS refuses that with a
    // localized errno; catching it here lets the UI say something useful,
    // and lets the tree reject the drop before it ever starts.
    if is_dir && is_self_or_descendant(from_p, to_parent) {
        let err = "a folder cannot be moved inside itself".to_string();
        log_move_err(&err);
        return Err(err);
    }

    // Same per-file `.assets/` follow-along as `fs_rename`. On a move the
    // stem doesn't change, so the folder just travels to the new parent and
    // the `<stem>.assets/…` links inside the body keep resolving.
    let from_assets = sibling_assets_dir(from_p);
    let to_assets = sibling_assets_dir(to_p);

    if let Err(err) = move_tree(from_p, to_p) {
        log_move_err(&err);
        return Err(err);
    }

    // #824 — Record local file/folder move in the unified daily log.
    if !is_internal_log_noise_path(&from) {
        let item_name = from_p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| from_disp.clone());
        let old_parent = from_p
            .parent()
            .map(|p| display_rel_for_log(p, workspace_root.as_deref()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "根目录".to_string());
        let new_parent = display_rel_for_log(to_parent, workspace_root.as_deref());
        let new_parent_disp = if new_parent.is_empty() {
            "根目录".to_string()
        } else {
            new_parent
        };
        super::webdav_sync::append_local_log(&format!(
            "{kind_zh}{item_name}移动：`{old_parent}` ➜ `{new_parent_disp}`"
        ));
    }

    let mut moved_roots: Vec<Vec<String>> = vec![abs_segments(from_p)];
    let mut extra_pairs: Vec<(Vec<String>, Vec<String>)> = Vec::new();
    if let (Some(fa), Some(ta)) = (from_assets, to_assets) {
        if fa.is_dir() && !ta.exists() {
            match move_tree(&fa, &ta) {
                // The assets folder moved too, so links into it must NOT be
                // rewritten — record it as part of the moved set.
                Ok(()) => {
                    moved_roots.push(abs_segments(&fa));
                    extra_pairs.push((abs_segments(&fa), abs_segments(&ta)));
                }
                Err(e) => eprintln!("[fs_move] assets folder move failed: {e}"),
            }
        }
    }

    let mut updated = Vec::new();
    if update_links {
        relink_moved_tree(to_p, from_p, &moved_roots);
        if let Some(ws) = workspace_root.as_deref().filter(|s| !s.is_empty()) {
            updated = relink_inbound_workspace_links(Path::new(ws), from_p, to_p, &extra_pairs);
        }
    }
    Ok(updated)
}

/// True when `inner` is `outer` itself or sits underneath it. `inner` is the
/// destination's *parent* (the destination itself doesn't exist yet), so it
/// canonicalises cleanly; symlinked vault subfolders compare by their real
/// location, which is what the OS will actually do.
fn is_self_or_descendant(outer: &Path, inner: &Path) -> bool {
    let c_outer = fs::canonicalize(outer).unwrap_or_else(|_| outer.to_path_buf());
    let c_inner = fs::canonicalize(inner).unwrap_or_else(|_| inner.to_path_buf());
    c_inner.starts_with(&c_outer)
}

/// `fs::rename`, falling back to copy-then-remove when source and destination
/// live on different filesystems (EXDEV = 18 on unix, ERROR_NOT_SAME_DEVICE =
/// 17 on Windows). Any other error is reported as-is rather than silently
/// retried as a copy — a permission failure should stay a permission failure.
fn move_tree(from: &Path, to: &Path) -> Result<(), String> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) => {
            if !matches!(e.raw_os_error(), Some(18) | Some(17)) {
                return Err(format!("move failed: {e}"));
            }
            copy_tree(from, to).map_err(|e| format!("cross-device copy failed: {e}"))?;
            let removed = if from.is_dir() {
                fs::remove_dir_all(from)
            } else {
                fs::remove_file(from)
            };
            removed.map_err(|e| {
                format!("copied to the new location, but the original could not be removed: {e}")
            })
        }
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(from, to)?;
    }
    Ok(())
}

/// An absolute path reduced to its `Normal` components. Prefix and root
/// components are dropped: every comparison here is between two paths under
/// the same vault, so the shared root contributes nothing, and dropping it
/// makes Windows `C:\a\b` and unix `/a/b` behave identically.
pub fn abs_segments(p: &Path) -> Vec<String> {
    p.components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => Some(s.to_string_lossy().to_string()),
            _ => None,
        })
        .collect()
}

/// Resolve a relative link target against a directory, purely lexically.
/// `None` when the target climbs above the filesystem root — we leave those
/// alone rather than guess.
pub fn lexical_resolve(base: &[String], target: &str) -> Option<Vec<String>> {
    let mut out = base.to_vec();
    for seg in target.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            s => out.push(s.to_string()),
        }
    }
    Some(out)
}

/// Express the absolute `target` relative to the absolute `base` directory.
pub fn lexical_relative(base: &[String], target: &[String]) -> String {
    let common = base
        .iter()
        .zip(target.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let mut segs: Vec<String> = vec!["..".to_string(); base.len() - common];
    segs.extend(target[common..].iter().cloned());
    if segs.is_empty() {
        ".".to_string()
    } else {
        segs.join("/")
    }
}

/// A target we must not touch: an anchor, an absolute path, or anything with
/// a URL scheme. The scheme test also catches a Windows drive letter (`C:\…`).
fn is_external_target(t: &str) -> bool {
    if t.is_empty() || t.starts_with('#') || t.starts_with('/') || t.starts_with('\\') {
        return true;
    }
    match t.find(':') {
        None => false,
        Some(i) => {
            let scheme = &t[..i];
            !scheme.is_empty()
                && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
        }
    }
}

/// Re-anchor one link target. Returns `None` when nothing should change.
fn shift_target(
    t: &str,
    old_dir: &[String],
    new_dir: &[String],
    moved_roots: &[Vec<String>],
) -> Option<String> {
    if is_external_target(t) {
        return None;
    }
    // `file.md#heading` / `file.md?x=1` — only the path part is a location.
    let cut = t.find(['#', '?']).unwrap_or(t.len());
    let (path, suffix) = t.split_at(cut);
    if path.is_empty() {
        return None;
    }
    let resolved = lexical_resolve(old_dir, path)?;
    // Pointing into something that moved along with us: the relationship is
    // unchanged, so the written target is still correct.
    if moved_roots.iter().any(|r| resolved.starts_with(r)) {
        return None;
    }
    let shifted = format!("{}{}", lexical_relative(new_dir, &resolved), suffix);
    if shifted == t {
        None
    } else {
        Some(shifted)
    }
}

fn inline_link_re() -> &'static regex_lite::Regex {
    static RE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex_lite::Regex::new(r"\]\(([^)\n]*)\)").unwrap())
}

fn ref_def_re() -> &'static regex_lite::Regex {
    static RE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex_lite::Regex::new(r"^[ \t]*\[[^\]\n]+\]:[ \t]*(\S+)").unwrap())
}

fn html_attr_re() -> &'static regex_lite::Regex {
    static RE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex_lite::Regex::new(r#"(?:src|href)[ \t]*=[ \t]*"([^"\n]*)""#).unwrap())
}

/// Inside a `](…)` payload, isolate the destination from an optional title
/// (`path "title"`) and an optional `<>` wrapper. Returns its byte range.
fn destination_range(payload: &str) -> Option<(usize, usize)> {
    let lead = payload.len() - payload.trim_start().len();
    let rest = &payload[lead..];
    if let Some(stripped) = rest.strip_prefix('<') {
        let close = stripped.find('>')?;
        return Some((lead + 1, lead + 1 + close));
    }
    let end = rest
        .find(|c: char| c.is_whitespace())
        .unwrap_or(rest.len());
    if end == 0 {
        None
    } else {
        Some((lead, lead + end))
    }
}

/// Rewrite every relative link target on ONE line. Matches inside an inline
/// code span are skipped — an odd number of backticks before the match means
/// we're inside one, and rewriting sample code in prose would be a bug.
fn rewrite_line(
    line: &str,
    old_dir: &[String],
    new_dir: &[String],
    moved_roots: &[Vec<String>],
) -> Option<String> {
    let mut edits: Vec<(usize, usize, String)> = Vec::new();

    let consider = |start: usize, end: usize, edits: &mut Vec<(usize, usize, String)>| {
        if line[..start].matches('`').count() % 2 == 1 {
            return;
        }
        if let Some(next) = shift_target(&line[start..end], old_dir, new_dir, moved_roots) {
            edits.push((start, end, next));
        }
    };

    for c in inline_link_re().captures_iter(line) {
        let payload = c.get(1).unwrap();
        if let Some((s, e)) = destination_range(payload.as_str()) {
            consider(payload.start() + s, payload.start() + e, &mut edits);
        }
    }
    for re in [ref_def_re(), html_attr_re()] {
        for c in re.captures_iter(line) {
            let m = c.get(1).unwrap();
            consider(m.start(), m.end(), &mut edits);
        }
    }
    if edits.is_empty() {
        return None;
    }

    edits.sort_by_key(|(s, _, _)| *s);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;
    for (s, e, replacement) in edits {
        if s < cursor {
            continue; // overlapping match (an href inside a markdown link) — first wins
        }
        out.push_str(&line[cursor..s]);
        out.push_str(&replacement);
        cursor = e;
    }
    out.push_str(&line[cursor..]);
    Some(out)
}

/// Rewrite a whole note body. Fenced code blocks are passed through verbatim.
pub fn rewrite_links_after_move(
    body: &str,
    old_dir: &[String],
    new_dir: &[String],
    moved_roots: &[Vec<String>],
) -> Option<String> {
    let mut out = String::with_capacity(body.len());
    let mut in_fence = false;
    let mut changed = false;
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            out.push_str(line);
            continue;
        }
        if in_fence {
            out.push_str(line);
            continue;
        }
        match rewrite_line(line, old_dir, new_dir, moved_roots) {
            Some(next) => {
                changed = true;
                out.push_str(&next);
            }
            None => out.push_str(line),
        }
    }
    if changed {
        Some(out)
    } else {
        None
    }
}

/// Walk everything that just moved and re-anchor the relative links in each
/// markdown file. Non-UTF-8 bodies are skipped rather than transcoded: a
/// GBK-encoded note round-trips through the editor, not through here.
fn relink_moved_tree(new_root: &Path, old_root: &Path, moved_roots: &[Vec<String>]) {
    let files: Vec<std::path::PathBuf> = if new_root.is_dir() {
        walkdir::WalkDir::new(new_root)
            .into_iter()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().is_file() && is_markdown_path(e.path()))
            .map(|e| e.path().to_path_buf())
            .collect()
    } else if is_markdown_path(new_root) {
        vec![new_root.to_path_buf()]
    } else {
        Vec::new()
    };

    for file in files {
        // Where this exact file used to live. For a single-file move the
        // relative part is empty and the old path is just `old_root`.
        let old_file = match file.strip_prefix(new_root) {
            Ok(rel) if !rel.as_os_str().is_empty() => old_root.join(rel),
            _ => old_root.to_path_buf(),
        };
        let (Some(od), Some(nd)) = (old_file.parent(), file.parent()) else {
            continue;
        };
        let old_dir = abs_segments(od);
        let new_dir = abs_segments(nd);
        if old_dir == new_dir {
            continue;
        }
        let Ok(bytes) = fs::read(&file) else { continue };
        // Every Markdown link `[...](...)`, reference def `[id]: ...`, or wikilink
        // `[[...]]` contains `]` — skip files with no `]` before UTF-8 + line regexes.
        if !bytes.contains(&b']') {
            continue;
        }
        let Ok(body) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if let Some(next) = rewrite_links_after_move(body, &old_dir, &new_dir, moved_roots) {
            if let Err(e) = fs::write(&file, next) {
                eprintln!("[fs_move] link rewrite write-back failed for {}: {e}", file.display());
            }
        }
    }
}

fn wikilink_re() -> &'static regex_lite::Regex {
    static RE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex_lite::Regex::new(r"\[\[([^\[\]\n]+)\]\]").unwrap())
}

fn strip_markdown_ext(s: &str) -> &str {
    for ext in [".md", ".markdown", ".mdown", ".mkd"] {
        if s.len() > ext.len() {
            let start = s.len() - ext.len();
            if s.is_char_boundary(start) && s[start..].eq_ignore_ascii_case(ext) {
                return &s[..start];
            }
        }
    }
    s
}

struct InboundRewriteCtx {
    old_segs: Vec<String>,
    new_segs: Vec<String>,
    old_rel_segs: Vec<String>,
    new_rel_segs: Vec<String>,
    is_dir: bool,
    is_md_file: bool,
    old_stem: String,
    new_stem: String,
    old_name: String,
    new_name: String,
    allow_stem_wikilink: bool,
    extra_dir_pairs: Vec<(Vec<String>, Vec<String>)>,
}

fn shift_inbound_relative_target(
    t: &str,
    in_angle: bool,
    doc_dir_segs: &[String],
    ctx: &InboundRewriteCtx,
) -> Option<String> {
    if is_external_target(t) {
        return None;
    }
    let cut = t.find(['#', '?']).unwrap_or(t.len());
    let (raw_path, suffix) = t.split_at(cut);
    if raw_path.is_empty() {
        return None;
    }
    let decoded_path = raw_path.replace("%20", " ");
    let resolved = lexical_resolve(doc_dir_segs, &decoded_path)?;

    let mut mapped_target: Option<Vec<String>> = None;
    if ctx.is_dir {
        if resolved.len() > ctx.old_segs.len() && resolved.starts_with(&ctx.old_segs) {
            let mut next = ctx.new_segs.clone();
            next.extend_from_slice(&resolved[ctx.old_segs.len()..]);
            mapped_target = Some(next);
        }
    } else if resolved == ctx.old_segs {
        mapped_target = Some(ctx.new_segs.clone());
    }
    if mapped_target.is_none() {
        for (old_dir, new_dir) in &ctx.extra_dir_pairs {
            if resolved.len() > old_dir.len() && resolved.starts_with(old_dir) {
                let mut next = new_dir.clone();
                next.extend_from_slice(&resolved[old_dir.len()..]);
                mapped_target = Some(next);
                break;
            }
        }
    }

    let new_target = mapped_target?;
    let mut rel = lexical_relative(doc_dir_segs, &new_target);
    if raw_path.starts_with("./") && !rel.starts_with('.') {
        rel = format!("./{rel}");
    }
    if !in_angle && (rel.contains(' ') || raw_path.contains("%20")) {
        rel = rel.replace(' ', "%20");
    }
    let out = format!("{rel}{suffix}");
    if out == t {
        None
    } else {
        Some(out)
    }
}

fn shift_inbound_wikilink_inner(inner: &str, ctx: &InboundRewriteCtx) -> Option<String> {
    let (before_pipe, pipe_suffix) = match inner.find('|') {
        Some(i) => (&inner[..i], &inner[i..]),
        None => (inner, ""),
    };
    let (raw_target, hash_suffix) = match before_pipe.find('#') {
        Some(i) => (&before_pipe[..i], &before_pipe[i..]),
        None => (before_pipe, ""),
    };
    let lead_len = raw_target.len() - raw_target.trim_start().len();
    let trail_len = raw_target.len() - raw_target.trim_end().len();
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lead_ws = &raw_target[..lead_len];
    let trail_ws = &raw_target[raw_target.len() - trail_len..];

    let new_target: Option<String> = if trimmed.contains('/') || trimmed.contains('\\') {
        let segs: Vec<&str> = trimmed.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
        if ctx.is_dir {
            if segs.len() > ctx.old_rel_segs.len()
                && segs[..ctx.old_rel_segs.len()]
                    .iter()
                    .zip(&ctx.old_rel_segs)
                    .all(|(a, b)| a.to_lowercase() == b.to_lowercase())
            {
                let mut out_segs = ctx.new_rel_segs.clone();
                out_segs.extend(segs[ctx.old_rel_segs.len()..].iter().map(|s| (*s).to_string()));
                Some(out_segs.join("/"))
            } else {
                None
            }
        } else if segs.len() == ctx.old_rel_segs.len() {
            let dir_matches = segs[..segs.len() - 1]
                .iter()
                .zip(&ctx.old_rel_segs[..ctx.old_rel_segs.len() - 1])
                .all(|(a, b)| a.to_lowercase() == b.to_lowercase());
            if !dir_matches {
                None
            } else {
                let last = segs[segs.len() - 1];
                let last_lc = last.to_lowercase();
                if ctx.is_md_file {
                    if last_lc == ctx.old_stem.to_lowercase() {
                        let mut out_segs = ctx.new_rel_segs[..ctx.new_rel_segs.len() - 1].to_vec();
                        out_segs.push(ctx.new_stem.clone());
                        Some(out_segs.join("/"))
                    } else if last_lc == ctx.old_name.to_lowercase() {
                        Some(ctx.new_rel_segs.join("/"))
                    } else {
                        None
                    }
                } else if last_lc == ctx.old_name.to_lowercase() {
                    Some(ctx.new_rel_segs.join("/"))
                } else {
                    None
                }
            }
        } else {
            None
        }
    } else if !ctx.is_dir && ctx.allow_stem_wikilink && ctx.old_name != ctx.new_name {
        let trimmed_lc = trimmed.to_lowercase();
        if ctx.is_md_file {
            if trimmed_lc == ctx.old_stem.to_lowercase() {
                Some(ctx.new_stem.clone())
            } else if trimmed_lc == ctx.old_name.to_lowercase() {
                Some(ctx.new_name.clone())
            } else {
                None
            }
        } else if trimmed_lc == ctx.old_name.to_lowercase() {
            Some(ctx.new_name.clone())
        } else {
            None
        }
    } else {
        None
    };

    let replaced = new_target?;
    let rebuilt = format!("{lead_ws}{replaced}{trail_ws}{hash_suffix}{pipe_suffix}");
    if rebuilt == inner {
        None
    } else {
        Some(rebuilt)
    }
}

fn rewrite_inbound_line(
    line: &str,
    doc_dir_segs: &[String],
    rewrite_relative: bool,
    ctx: &InboundRewriteCtx,
) -> Option<String> {
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    let in_inline_code = |pos: usize| line[..pos].matches('`').count() % 2 == 1;

    for c in wikilink_re().captures_iter(line) {
        let full = c.get(0).unwrap();
        if in_inline_code(full.start()) {
            continue;
        }
        let inner = c.get(1).unwrap();
        if let Some(next_inner) = shift_inbound_wikilink_inner(inner.as_str(), ctx) {
            edits.push((inner.start(), inner.end(), next_inner));
        }
    }

    if rewrite_relative {
        for c in inline_link_re().captures_iter(line) {
            let payload = c.get(1).unwrap();
            if let Some((s, e)) = destination_range(payload.as_str()) {
                let abs_s = payload.start() + s;
                let abs_e = payload.start() + e;
                if in_inline_code(abs_s) {
                    continue;
                }
                let in_angle = abs_s > payload.start() && line.as_bytes().get(abs_s - 1) == Some(&b'<');
                if let Some(next) = shift_inbound_relative_target(&line[abs_s..abs_e], in_angle, doc_dir_segs, ctx) {
                    edits.push((abs_s, abs_e, next));
                }
            }
        }
        for re in [ref_def_re(), html_attr_re()] {
            for c in re.captures_iter(line) {
                let m = c.get(1).unwrap();
                if in_inline_code(m.start()) {
                    continue;
                }
                if let Some(next) = shift_inbound_relative_target(m.as_str(), false, doc_dir_segs, ctx) {
                    edits.push((m.start(), m.end(), next));
                }
            }
        }
    }

    if edits.is_empty() {
        return None;
    }
    edits.sort_by_key(|(s, _, _)| *s);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;
    for (s, e, replacement) in edits {
        if s < cursor {
            continue;
        }
        out.push_str(&line[cursor..s]);
        out.push_str(&replacement);
        cursor = e;
    }
    out.push_str(&line[cursor..]);
    Some(out)
}

fn rewrite_inbound_body(
    body: &str,
    doc_dir_segs: &[String],
    rewrite_relative: bool,
    ctx: &InboundRewriteCtx,
) -> Option<String> {
    let mut out = String::with_capacity(body.len());
    let mut in_fence = false;
    let mut changed = false;
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            out.push_str(line);
            continue;
        }
        if in_fence {
            out.push_str(line);
            continue;
        }
        match rewrite_inbound_line(line, doc_dir_segs, rewrite_relative, ctx) {
            Some(next) => {
                changed = true;
                out.push_str(&next);
            }
            None => out.push_str(line),
        }
    }
    if changed {
        Some(out)
    } else {
        None
    }
}

/// #571 — Walk all Markdown files in `ws_root` and update inbound wikilinks
/// (`[[Note]]`, `[[folder/Note#Heading|Alias]]`, `![[img.png|300]]`) and
/// relative Markdown / HTML / reference links pointing at `old_root` so they
/// point at `new_root`. Returns the list of modified `.md` file paths on disk.
fn relink_inbound_workspace_links(
    ws_root: &Path,
    old_root: &Path,
    new_root: &Path,
    extra_dir_pairs: &[(Vec<String>, Vec<String>)],
) -> Vec<String> {
    if !ws_root.is_dir() {
        return Vec::new();
    }
    let ws_segs = abs_segments(ws_root);
    let old_segs = abs_segments(old_root);
    let new_segs = abs_segments(new_root);
    if ws_segs.is_empty()
        || !old_segs.starts_with(&ws_segs)
        || !new_segs.starts_with(&ws_segs)
        || old_segs == new_segs
    {
        return Vec::new();
    }
    let old_rel_segs = old_segs[ws_segs.len()..].to_vec();
    let new_rel_segs = new_segs[ws_segs.len()..].to_vec();
    if old_rel_segs.is_empty() || new_rel_segs.is_empty() {
        return Vec::new();
    }

    let is_dir = new_root.is_dir();
    let is_md_file = !is_dir && is_markdown_path(new_root);
    let old_name = old_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let new_name = new_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let old_stem = strip_markdown_ext(&old_name).to_string();
    let new_stem = strip_markdown_ext(&new_name).to_string();

    const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "dist"];
    let old_name_lc = old_name.to_lowercase();
    let mut md_files: Vec<std::path::PathBuf> = Vec::new();
    let mut has_duplicate_non_md_name = false;
    for entry in walkdir::WalkDir::new(ws_root)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                return !SKIP_DIRS.iter().any(|s| *s == name);
            }
            true
        })
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if is_markdown_path(path) {
            md_files.push(path.to_path_buf());
        } else if !is_dir
            && !is_md_file
            && !has_duplicate_non_md_name
            && path != new_root
            && entry.file_name().to_string_lossy().to_lowercase() == old_name_lc
        {
            has_duplicate_non_md_name = true;
        }
    }

    // Only rewrite stem-only `[[OldStem]]` when no OTHER file in the workspace
    // still carries that stem/filename (avoids clobbering ambiguous stems like
    // multiple `README.md` notes in different folders).
    let allow_stem_wikilink = !is_dir && old_name != new_name && {
        if is_md_file {
            let old_stem_lc = old_stem.to_lowercase();
            !md_files.iter().any(|p| {
                p != new_root
                    && p.file_stem()
                        .map(|s| s.to_string_lossy().to_lowercase() == old_stem_lc)
                        .unwrap_or(false)
            })
        } else {
            !has_duplicate_non_md_name
        }
    };

    let ctx = InboundRewriteCtx {
        old_segs: old_segs.clone(),
        new_segs: new_segs.clone(),
        old_rel_segs,
        new_rel_segs,
        is_dir,
        is_md_file,
        old_stem,
        new_stem,
        old_name,
        new_name,
        allow_stem_wikilink,
        extra_dir_pairs: extra_dir_pairs.to_vec(),
    };

    let old_parent_segs = &old_segs[..old_segs.len().saturating_sub(1)];
    let new_parent_segs = &new_segs[..new_segs.len().saturating_sub(1)];

    let mut updated_paths: Vec<String> = Vec::new();
    for file in md_files {
        let Some(doc_parent) = file.parent() else {
            continue;
        };
        let doc_segs = abs_segments(&file);
        let doc_dir_segs = abs_segments(doc_parent);
        // Inside a moved directory, relative links to sibling notes in the same
        // moved subtree did not change, and outbound links were already shifted
        // by `relink_moved_tree`. Same for a single note moved to a new parent.
        let moved_across_dirs = (is_dir && doc_segs.starts_with(&new_segs))
            || (!is_dir && doc_segs == new_segs && old_parent_segs != new_parent_segs);
        let rewrite_relative = !moved_across_dirs;

        let Ok(bytes) = fs::read(&file) else { continue };
        // Every Markdown link `[...](...)`, reference def `[id]: ...`, or wikilink
        // `[[...]]` contains `]` — skip files with no `]` before UTF-8 + line regexes.
        if !bytes.contains(&b']') {
            continue;
        }
        let Ok(body) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if let Some(next) = rewrite_inbound_body(body, &doc_dir_segs, rewrite_relative, &ctx) {
            if let Err(e) = fs::write(&file, next) {
                eprintln!("[relink_inbound] write-back failed for {}: {e}", file.display());
            } else {
                updated_paths.push(file.to_string_lossy().to_string());
            }
        }
    }
    updated_paths
}

/// Every folder under `root`, as vault-relative slash-separated paths, for the
/// "Move to…" picker.
///
/// The tree itself only knows about folders the user has expanded, and a
/// picker limited to those is useless for the case it exists to serve: filing
/// a note into a folder you haven't visited today. Build junk and attachment
/// folders are pruned along with their subtrees — nobody files a note into
/// `_assets`. Hidden folders follow the Explorer's own "show hidden files"
/// setting, except `.git`, which is always pruned: walking an entire object
/// store to fill a picker is pure cost, and a note filed in there would be
/// invisible to the app anyway.
#[tauri::command]
pub async fn fs_list_dirs(root: String, show_hidden: Option<bool>) -> Result<Vec<String>, String> {
    let show_hidden = show_hidden.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fs_list_dirs_inner(root, show_hidden))
        .await
        .map_err(|e| format!("join: {e}"))?
}

pub fn fs_list_dirs_inner(root: String, show_hidden: bool) -> Result<Vec<String>, String> {
    const CAP: usize = 20_000;
    const SKIP: &[&str] = &["node_modules", "target", "dist", "_assets", ".git"];
    let root_p = Path::new(&root);
    if !root_p.is_dir() {
        return Err(format!("not a folder: {root}"));
    }
    let mut out: Vec<String> = Vec::new();
    for entry in walkdir::WalkDir::new(root_p)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy().to_string();
            (show_hidden || !name.starts_with('.'))
                && !SKIP.contains(&name.as_str())
                && !name.ends_with(".assets")
        })
        .filter_map(|e| e.ok())
    {
        if entry.depth() == 0 || !entry.file_type().is_dir() {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root_p) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
        if out.len() >= CAP {
            break;
        }
    }
    out.sort();
    Ok(out)
}

/// One extension present in the vault, with how many files carry it.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ExtensionCount {
    /// Lower-cased, no leading dot. Empty string = files with no extension.
    pub ext: String,
    pub count: usize,
}

/// Every file extension in the vault, most common first (#282 — "只想显示该
/// 文件夹下面的 txt 或者是 md 文档").
///
/// The picker offers what the vault actually contains rather than a canned
/// list: a vault of `.md` + `.canvas` and one of `.txt` + `.org` should not
/// both be shown the same twenty checkboxes.
#[tauri::command]
pub async fn fs_list_extensions(
    root: String,
    show_hidden: Option<bool>,
) -> Result<Vec<ExtensionCount>, String> {
    let show_hidden = show_hidden.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fs_list_extensions_inner(root, show_hidden))
        .await
        .map_err(|e| format!("join: {e}"))?
}

pub fn fs_list_extensions_inner(
    root: String,
    show_hidden: bool,
) -> Result<Vec<ExtensionCount>, String> {
    let root_p = Path::new(&root);
    if !root_p.is_dir() {
        return Err(format!("not a folder: {root}"));
    }
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for entry in filtered_walk(root_p, show_hidden) {
        if !entry.file_type().is_file() {
            continue;
        }
        *counts.entry(entry_extension(entry.path())).or_insert(0) += 1;
    }
    let mut out: Vec<ExtensionCount> = counts
        .into_iter()
        .map(|(ext, count)| ExtensionCount { ext, count })
        .collect();
    // Most common first, alphabetical within a tie — a stable order matters
    // more than the exact one, because the list is a checkbox column.
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.ext.cmp(&b.ext)));
    Ok(out)
}

/// Vault-relative paths of every directory whose SUBTREE holds at least one
/// file with one of `exts`.
///
/// This exists because the tree is lazy: a folder the user hasn't expanded has
/// no loaded children, so the frontend cannot tell whether hiding it would
/// hide a match. Filtering to `.txt` and still being shown every folder until
/// you open it is the difference between a filter and a suggestion. One walk
/// per filter change answers it for the whole vault.
#[tauri::command]
pub async fn fs_dirs_with_extensions(
    root: String,
    exts: Vec<String>,
    show_hidden: Option<bool>,
) -> Result<Vec<String>, String> {
    let show_hidden = show_hidden.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        fs_dirs_with_extensions_inner(root, exts, show_hidden)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

pub fn fs_dirs_with_extensions_inner(
    root: String,
    exts: Vec<String>,
    show_hidden: bool,
) -> Result<Vec<String>, String> {
    let root_p = Path::new(&root);
    if !root_p.is_dir() {
        return Err(format!("not a folder: {root}"));
    }
    let wanted: std::collections::HashSet<String> =
        exts.into_iter().map(|e| e.trim_start_matches('.').to_ascii_lowercase()).collect();
    let mut hits: std::collections::HashSet<String> = std::collections::HashSet::new();
    for entry in filtered_walk(root_p, show_hidden) {
        if !entry.file_type().is_file() || !wanted.contains(&entry_extension(entry.path())) {
            continue;
        }
        // Every ancestor up to (but not including) the root now has a match.
        let mut dir = entry.path().parent();
        while let Some(d) = dir {
            if d == root_p {
                break;
            }
            match d.strip_prefix(root_p) {
                Ok(rel) => {
                    let key = rel.to_string_lossy().replace('\\', "/");
                    // Already recorded: so are all of its ancestors.
                    if !hits.insert(key) {
                        break;
                    }
                }
                Err(_) => break,
            }
            dir = d.parent();
        }
    }
    let mut out: Vec<String> = hits.into_iter().collect();
    out.sort();
    Ok(out)
}

/// Shared walk for the two commands above: skips build junk, attachment
/// folders and `.git`, and honours the Explorer's hidden-files setting.
fn filtered_walk(root: &Path, show_hidden: bool) -> impl Iterator<Item = walkdir::DirEntry> {
    const SKIP: &[&str] = &["node_modules", "target", "dist", ".git"];
    walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(move |e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy().to_string();
            (show_hidden || !name.starts_with('.')) && !SKIP.contains(&name.as_str())
        })
        .filter_map(|e| e.ok())
        .take(200_000)
}

/// A path's extension, lower-cased and without the dot. Files with no
/// extension collapse to the empty string, which the picker shows as its own
/// bucket — `Makefile` and `LICENSE` are real vault contents.
fn entry_extension(p: &Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn sniff_bom(bytes: &[u8]) -> Option<(&'static Encoding, usize)> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        Some((encoding_rs::UTF_8, 3))
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        Some((encoding_rs::UTF_16LE, 2))
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        Some((encoding_rs::UTF_16BE, 2))
    } else {
        None
    }
}

fn detect_language(path: &str) -> String {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" | "mdown" | "mkd" => "markdown".to_string(),
        _ => "plaintext".to_string(),
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    /// Milliseconds since the Unix epoch. Only filled when the caller asks for
    /// times (the file tree sorted by date, #342); omitted otherwise so the
    /// default listing stays the stat-free scan described below.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub modified: Option<u64>,
    /// Creation (birth) time in ms since the epoch, where the platform and
    /// filesystem record one; otherwise the modification time, so "newest
    /// first" still orders sensibly on filesystems without birth times.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub created: Option<u64>,
}

fn epoch_ms(t: std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

/// (modified, created) for one entry. `created` falls back to `modified`
/// when the platform has no birth time (older Linux kernels / filesystems).
pub fn entry_times(meta: &fs::Metadata) -> (Option<u64>, Option<u64>) {
    let modified = epoch_ms(meta.modified());
    let created = epoch_ms(meta.created()).or(modified);
    (modified, created)
}

/// List immediate children of a directory. Sorted: dirs first, then files,
/// both alphabetical.
///
/// Entries starting with `.` are filtered out unless `show_hidden` is set.
/// They were unconditionally skipped until a user pointed out that a vault
/// full of `.config`-style notes (or anyone wanting to see `.gitignore`) had
/// no way to reach them from inside the app at all.
///
/// Whether each child is a directory comes from `e.file_type()`, NOT
/// `e.metadata()`. On Windows the difference is enormous: `file_type()`
/// uses the cached info from the directory scan (one bulk
/// `FindFirstFile`/`FindNextFile` traversal), while `metadata()` triggers
/// a separate `GetFileInformationByHandle` syscall **per entry**. On a
/// folder with a few thousand notes that's the difference between
/// "instant" and "10 seconds with the antivirus also doing on-access
/// scanning". Reported by user 2026-04-26 as "Win 下打开一个文件比较多
/// 的目录还是有些卡顿".
#[allow(dead_code)]
pub fn list_dir_inner(path: String, show_hidden: bool) -> Result<Vec<DirEntry>, String> {
    list_dir_with(path, show_hidden, false)
}

/// `with_times` stats every entry for its modified/created time. It is off
/// for the normal listing (see above for why metadata() is avoided) and on
/// only when the tree is sorted by date (#342).
pub fn list_dir_with(path: String, show_hidden: bool, with_times: bool) -> Result<Vec<DirEntry>, String> {
    let read = fs::read_dir(&path).map_err(|e| format!("read_dir failed: {e}"))?;
    const HARD_CAP: usize = 10_000;
    let mut entries: Vec<DirEntry> = Vec::new();
    let mut truncated = false;
    for e in read.flatten() {
        if entries.len() >= HARD_CAP {
            truncated = true;
            break;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        // file_type() uses the dir-scan's cached entry type — no extra
        // syscall. metadata() on Windows would re-stat each entry. Falls
        // back gracefully for symlinks/reparse points whose type can't
        // be determined cheaply: skip them rather than block.
        let is_dir = match e.file_type() {
            Ok(t) => t.is_dir(),
            Err(_) => continue,
        };
        let (modified, created) = if with_times {
            match e.metadata() {
                Ok(m) => entry_times(&m),
                Err(_) => (None, None),
            }
        } else {
            (None, None)
        };
        entries.push(DirEntry {
            name,
            path: e.path().to_string_lossy().to_string(),
            is_dir,
            modified,
            created,
        });
    }
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    if truncated {
        // Surface truncation as a sentinel last entry so the UI can show
        // a "+N more, refine your folder layout" hint without needing a
        // second IPC call. The frontend filters this entry by its
        // distinctive name + is_dir=false signature.
        entries.push(DirEntry {
            name: "__solomd_truncated__".into(),
            path: String::new(),
            is_dir: false,
            modified: None,
            created: None,
        });
    }
    Ok(entries)
}

/// Async wrapper. `fs::read_dir` + per-entry `metadata()` can take seconds on
/// Windows (network drives, OneDrive placeholders, antivirus scanning) and
/// the previous *synchronous* `#[tauri::command]` blocked the main thread —
/// long enough for Win11 to flag the app as unresponsive and kill it
/// (reproduced as "toggle file tree → app crashes" on Win11). Same fix as
/// git_history: hand off to the blocking pool.
#[tauri::command]
pub async fn list_dir(
    path: String,
    show_hidden: Option<bool>,
    with_times: Option<bool>,
) -> Result<Vec<DirEntry>, String> {
    let show_hidden = show_hidden.unwrap_or(false);
    let with_times = with_times.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || list_dir_with(path, show_hidden, with_times))
        .await
        .map_err(|e| format!("join: {e}"))?
}

// ---------------------------------------------------------------------------
// Frontmatter property editing (v4.6 F1 — Properties inspector).
//
// The YAML frontmatter block at the top of a note is the ONLY source of truth
// for the Properties inspector. These two commands perform a *line-surgical*
// edit: instead of re-serializing the whole `---`…`---` block (which would
// reflow inline arrays into block style, drop comments, and renormalize quote
// styles on UNTOUCHED keys), we map the block into logical entries — each one
// owning the exact source lines of a top-level key, including any indented /
// sequence continuation lines — then mutate ONLY the lines of the single key
// being changed/added/removed. Every other line in the block is preserved
// byte-for-byte, as is the note BODY (everything after the closing `---`). Only
// the value we actually write is rendered through `serde_yaml`, so quoting /
// typing of that one scalar is correct while neighbors keep their original
// spelling (inline arrays, comments, quote style) and git diffs stay to a
// single key.
//
// A note with NO prior frontmatter that gains its first key gets a block
// synthesized at the very top, ahead of any leading `# H1`, with no spurious
// blank line. Deleting the last key drops the block entirely.
// ---------------------------------------------------------------------------

/// The line layout of a parsed frontmatter block, split so we can do
/// line-surgical edits while preserving every untouched byte.
struct BlockLayout {
    /// `\r\n` if the file used CRLF in the block, else `\n`.
    nl: &'static str,
    /// `true` when the source actually had a `---`…`---` block.
    had_block: bool,
    /// The exact bytes of the open fence line incl. its newline (e.g. "---\n").
    open: String,
    /// The exact bytes of the close fence line incl. its newline.
    close: String,
    /// The inner YAML lines (between the fences), each WITHOUT its trailing
    /// newline. Reassembled with `nl`.
    inner_lines: Vec<String>,
    /// Everything after the closing fence line, byte-for-byte. When there was
    /// no block this holds the entire original file.
    body: String,
}

/// One logical top-level key's footprint inside the block: the inclusive line
/// range it occupies (the `key:` line plus indented/sequence continuations).
struct KeySpan {
    key: String,
    /// First inner-line index (the `key:` line).
    start: usize,
    /// One-past-last inner-line index (covers continuation lines).
    end: usize,
}

/// A top-level YAML key line looks like `key:` or `key: value` at column 0
/// (no leading whitespace, not a comment, not a sequence item). Quoted keys
/// (`"a: b": x`) are handled by scanning for the first unquoted `:` followed by
/// space/EOL. Returns the raw key token (still quoted if quoted in source) or
/// None for non-key lines (comments, blanks, indented continuations, sequence
/// items).
fn top_level_key_of(line: &str) -> Option<String> {
    if line.is_empty() || line.starts_with([' ', '\t', '#', '-']) {
        return None;
    }
    let bytes = line.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b':' if !in_single && !in_double => {
                let next = bytes.get(i + 1);
                if next.is_none() || next == Some(&b' ') || next == Some(&b'\t') {
                    return Some(line[..i].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

/// Unquote a raw YAML key token into its logical string (so `"a: b"` → `a: b`).
/// Falls back to the trimmed raw token for plain scalars.
fn unquote_key(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"'))
            || (t.starts_with('\'') && t.ends_with('\'')))
    {
        if let Ok(serde_yaml::Value::Mapping(m)) =
            serde_yaml::from_str::<serde_yaml::Value>(&format!("{t}: 0"))
        {
            if let Some((serde_yaml::Value::String(k), _)) = m.into_iter().next() {
                return k;
            }
        }
    }
    t.to_string()
}

/// Split the raw file into a line-preserving block layout.
fn split_block(raw: &str) -> Result<BlockLayout, String> {
    let starts_lf = raw.starts_with("---\n");
    let starts_crlf = raw.starts_with("---\r\n");
    if !starts_lf && !starts_crlf {
        return Ok(BlockLayout {
            nl: if raw.contains("\r\n") { "\r\n" } else { "\n" },
            had_block: false,
            open: String::new(),
            close: String::new(),
            inner_lines: Vec::new(),
            body: raw.to_string(),
        });
    }
    let nl: &'static str = if starts_crlf { "\r\n" } else { "\n" };
    let open_len = if starts_crlf { 5 } else { 4 };
    let rest = &raw[open_len..];

    // Locate the closing fence line (`---` or `...`).
    let mut offset = 0usize;
    let mut close_start: Option<usize> = None;
    let mut close_len = 0usize;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed == "---" || trimmed == "..." {
            close_start = Some(offset);
            close_len = line.len();
            break;
        }
        offset += line.len();
    }
    let Some(close_start) = close_start else {
        // Unterminated — don't risk destroying content we can't bound.
        return Ok(BlockLayout {
            nl,
            had_block: false,
            open: String::new(),
            close: String::new(),
            inner_lines: Vec::new(),
            body: raw.to_string(),
        });
    };
    let yaml_src = &rest[..close_start];
    let close = rest[close_start..close_start + close_len].to_string();
    let body = rest[close_start + close_len..].to_string();

    // Validate the YAML up front so we reject malformed blocks rather than
    // silently corrupting them (matches the old surface-the-error behavior).
    if !yaml_src.trim().is_empty() {
        match serde_yaml::from_str::<serde_yaml::Value>(yaml_src) {
            Ok(_) => {}
            Err(e) => return Err(format!("invalid frontmatter YAML: {e}")),
        }
    }

    // Split the inner region into lines without their trailing newline. We
    // split on '\n' and strip a trailing '\r' so CRLF survives via `nl`.
    let inner_lines: Vec<String> = if yaml_src.is_empty() {
        Vec::new()
    } else {
        yaml_src
            .strip_suffix('\n')
            .unwrap_or(yaml_src)
            .split('\n')
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect()
    };

    Ok(BlockLayout {
        nl,
        had_block: true,
        open: raw[..open_len].to_string(),
        close,
        inner_lines,
        body,
    })
}

/// Compute the line spans of each top-level key in the inner lines. A key's
/// span runs from its `key:` line up to (but excluding) the next top-level key
/// line; indented lines and `- ` sequence items in between are continuations.
fn key_spans(inner: &[String]) -> Vec<KeySpan> {
    let mut spans: Vec<KeySpan> = Vec::new();
    let mut i = 0;
    while i < inner.len() {
        if let Some(raw_key) = top_level_key_of(&inner[i]) {
            let start = i;
            let mut end = i + 1;
            while end < inner.len() {
                let l = &inner[end];
                let is_continuation = l.is_empty()
                    || l.starts_with([' ', '\t'])
                    || l.starts_with('-'); // top-level sequence item
                // A blank line is only a continuation if a real continuation
                // follows it; otherwise it's a separator and the key ends here.
                if l.is_empty() {
                    let next_real = inner[end + 1..]
                        .iter()
                        .find(|x| !x.is_empty());
                    let follows = next_real
                        .map(|x| x.starts_with([' ', '\t', '-']))
                        .unwrap_or(false);
                    if !follows {
                        break;
                    }
                    end += 1;
                } else if is_continuation {
                    end += 1;
                } else {
                    break;
                }
            }
            spans.push(KeySpan {
                key: unquote_key(&raw_key),
                start,
                end,
            });
            i = end;
        } else {
            i += 1;
        }
    }
    spans
}

/// Render a single `key: value` (or multi-line) entry through serde_yaml,
/// returning the lines WITHOUT trailing newlines. Only used for the one key
/// being written, so neighbor formatting is never disturbed.
fn render_entry(key: &str, value: &serde_json::Value) -> Result<Vec<String>, String> {
    let mut m = serde_yaml::Mapping::new();
    m.insert(
        serde_yaml::Value::String(key.to_string()),
        json_to_yaml(value),
    );
    let yaml = serde_yaml::to_string(&serde_yaml::Value::Mapping(m))
        .map_err(|e| format!("serialize frontmatter: {e}"))?;
    Ok(yaml
        .trim_end_matches('\n')
        .split('\n')
        .map(|l| l.to_string())
        .collect())
}

/// Reassemble a block layout into a full file.
fn rebuild_block(layout: &BlockLayout) -> String {
    // Empty block (no keys/lines left) → drop the frontmatter, keep body.
    if layout.had_block && layout.inner_lines.is_empty() {
        return layout.body.clone();
    }
    let mut out = String::new();
    if layout.had_block {
        out.push_str(&layout.open);
        out.push_str(&layout.inner_lines.join(layout.nl));
        out.push_str(layout.nl);
        out.push_str(&layout.close);
        out.push_str(&layout.body);
        return out;
    }
    // Synthesizing a brand-new block at the very top. No spurious blank line
    // ahead of a leading `# H1`: the closing fence's newline already separates
    // the block from the body. Trim leading newlines the body carried.
    out.push_str("---");
    out.push_str(layout.nl);
    out.push_str(&layout.inner_lines.join(layout.nl));
    out.push_str(layout.nl);
    out.push_str("---");
    out.push_str(layout.nl);
    if !layout.body.is_empty() {
        out.push_str(layout.body.trim_start_matches(['\n', '\r']));
    }
    out
}

/// Convert an incoming JSON value (from the JS side, where typing survives) to
/// a YAML value so quoting/typing is decided by serde_yaml's emitter:
/// numbers stay bare, booleans stay bare, strings get quoted only if needed,
/// arrays become sequences per serde_yaml defaults.
fn json_to_yaml(v: &serde_json::Value) -> serde_yaml::Value {
    match v {
        serde_json::Value::Null => serde_yaml::Value::Null,
        serde_json::Value::Bool(b) => serde_yaml::Value::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                serde_yaml::Value::Number(i.into())
            } else if let Some(u) = n.as_u64() {
                serde_yaml::Value::Number(u.into())
            } else if let Some(f) = n.as_f64() {
                serde_yaml::Value::Number(f.into())
            } else {
                serde_yaml::Value::String(n.to_string())
            }
        }
        serde_json::Value::String(s) => serde_yaml::Value::String(s.clone()),
        serde_json::Value::Array(a) => {
            serde_yaml::Value::Sequence(a.iter().map(json_to_yaml).collect())
        }
        serde_json::Value::Object(o) => {
            let mut m = serde_yaml::Mapping::new();
            for (k, val) in o {
                m.insert(serde_yaml::Value::String(k.clone()), json_to_yaml(val));
            }
            serde_yaml::Value::Mapping(m)
        }
    }
}

/// Set (insert or update) a single frontmatter key with a *line-surgical* edit:
/// only the target key's lines are rewritten (in place on update, appended on
/// insert). Every other line — comments, inline arrays, quote styles of other
/// keys — and the note body are preserved byte-for-byte. Returns the full
/// rewritten file content. Pure function over strings so it's unit-testable
/// without Tauri/IO — see `tests/frontmatter_edit_test.rs`.
pub fn set_frontmatter_property_str(
    raw: &str,
    key: &str,
    value: &serde_json::Value,
) -> Result<String, String> {
    if key.trim().is_empty() {
        return Err("frontmatter key must not be empty".into());
    }
    let mut layout = split_block(raw)?;
    let entry = render_entry(key, value)?;
    let spans = key_spans(&layout.inner_lines);

    if let Some(span) = spans.iter().find(|s| s.key == key) {
        // Update in place: replace exactly the lines this key occupied with the
        // freshly rendered single-key entry. Neighboring keys and their inline
        // formatting / comments are untouched.
        layout
            .inner_lines
            .splice(span.start..span.end, entry.into_iter());
    } else {
        // Append at the end of the block (after the last existing line).
        layout.inner_lines.extend(entry);
    }
    Ok(rebuild_block(&layout))
}

/// Delete a single frontmatter key with a line-surgical edit: only that key's
/// lines are removed; all other lines and the note body are preserved
/// byte-for-byte. A missing key is a no-op. Deleting the last key drops the
/// whole frontmatter block. Returns the full rewritten file content.
pub fn delete_frontmatter_property_str(raw: &str, key: &str) -> Result<String, String> {
    let mut layout = split_block(raw)?;
    let spans = key_spans(&layout.inner_lines);
    if let Some(span) = spans.iter().find(|s| s.key == key) {
        layout.inner_lines.drain(span.start..span.end);
        // If only blank lines / comments remain (no real keys left), treat the
        // block as empty so `rebuild_block` drops the frontmatter entirely.
        if key_spans(&layout.inner_lines).is_empty() {
            layout.inner_lines.clear();
        }
    }
    Ok(rebuild_block(&layout))
}

/// Tauri command: surgically set a frontmatter property on `path` and persist
/// it to disk, returning the rewritten file content so the caller can reflow
/// the open editor without a re-read. Body bytes + key order are preserved.
#[tauri::command]
pub async fn update_frontmatter_property(
    app: tauri::AppHandle,
    path: String,
    key: String,
    value: serde_json::Value,
) -> Result<String, String> {
    let path_for_index = path.clone();
    let next = tauri::async_runtime::spawn_blocking(move || {
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let next = set_frontmatter_property_str(&raw, &key, &value)?;
        super::watcher::mark_self_write(&path);
        fs::write(&path, &next).map_err(|e| e.to_string())?;
        Ok::<String, String>(next)
    })
    .await
    .map_err(|e| format!("join: {e}"))??;
    #[cfg(not(target_os = "android"))]
    super::workspace_index::reindex_path(&app, Path::new(&path_for_index));
    #[cfg(target_os = "android")]
    let _ = (&app, &path_for_index);
    Ok(next)
}

/// Tauri command: surgically delete a frontmatter property on `path` and
/// persist it, returning the rewritten file content. Body bytes + key order
/// of the remaining keys are preserved.
#[tauri::command]
pub async fn delete_frontmatter_property(
    app: tauri::AppHandle,
    path: String,
    key: String,
) -> Result<String, String> {
    let path_for_index = path.clone();
    let next = tauri::async_runtime::spawn_blocking(move || {
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let next = delete_frontmatter_property_str(&raw, &key)?;
        super::watcher::mark_self_write(&path);
        fs::write(&path, &next).map_err(|e| e.to_string())?;
        Ok::<String, String>(next)
    })
    .await
    .map_err(|e| format!("join: {e}"))??;
    #[cfg(not(target_os = "android"))]
    super::workspace_index::reindex_path(&app, Path::new(&path_for_index));
    #[cfg(target_os = "android")]
    let _ = (&app, &path_for_index);
    Ok(next)
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct UpdateProgressPayload {
    pub version: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub source: String,
}

/// #740 / custom-path MSI fix — Detect whether the current Windows executable is
/// running as a portable build rather than an MSI/NSIS system install, Scoop
/// install, or cargo dev binary.
///
/// Positive portable markers ONLY (`data/` folder beside `SoloMD.exe`, or the
/// portable `README.txt` shipped inside official `-portable.zip` builds when the
/// folder is not a registered MSI/NSIS install). Never default to `true` merely
/// because the user installed the MSI to a custom drive/folder (e.g.
/// `D:\软件\solomd\已安装\SoloMD.exe`).
#[cfg(any(target_os = "windows", test))]
pub fn is_windows_portable_install_with_registry(
    exe_path: &Path,
    program_files: Option<&str>,
    program_files_x86: Option<&str>,
    local_app_data: Option<&str>,
    registered_install_dirs: &[String],
) -> bool {
    let Some(exe_dir) = exe_path.parent() else {
        return false;
    };
    // Explicit portable data folder beside SoloMD.exe always wins (#295).
    if exe_dir.join("data").is_dir() {
        return true;
    }
    // NSIS uninstaller beside exe means installed build.
    if exe_dir.join("uninstall.exe").is_file() {
        return false;
    }
    let norm = |s: &str| {
        let trimmed = s.trim().trim_matches('"').replace('/', "\\");
        let no_verbatim = trimmed.strip_prefix(r"\\?\").unwrap_or(&trimmed);
        no_verbatim.trim_end_matches('\\').to_ascii_lowercase()
    };
    // On POSIX test hosts, `Path::new(r"C:\Program Files\SoloMD\SoloMD.exe").parent()`
    // returns `Some("")` because `\` is not a POSIX separator. Fall back to splitting
    // the normalized backslash path so unit tests behave identically on all OSes.
    let dir_norm = {
        let p = norm(&exe_dir.to_string_lossy());
        if p.is_empty() {
            let full = norm(&exe_path.to_string_lossy());
            match full.rfind('\\') {
                Some(idx) => full[..idx].to_string(),
                None => full,
            }
        } else {
            p
        }
    };
    if dir_norm.contains("\\scoop\\apps\\")
        || dir_norm.contains("\\target\\debug")
        || dir_norm.contains("\\target\\release")
    {
        return false;
    }
    for sys_root in [program_files, program_files_x86].into_iter().flatten() {
        let root_norm = norm(sys_root);
        if !root_norm.is_empty()
            && (dir_norm == root_norm || dir_norm.starts_with(&format!("{root_norm}\\")))
        {
            return false;
        }
    }
    if let Some(local) = local_app_data {
        let legacy_nsis = format!("{}\\solomd", norm(local));
        if dir_norm == legacy_nsis || dir_norm.starts_with(&format!("{legacy_nsis}\\")) {
            return false;
        }
    }
    // MSI bundle resources (`icons/file_icon.ico`, `resources/dicts/`) are only
    // installed by the MSI package and never exist in the portable ZIP, so they
    // always win over a stray README.txt.
    if exe_dir.join("icons").join("file_icon.ico").is_file()
        || exe_dir.join("resources").join("dicts").is_dir()
    {
        return false;
    }
    // #896 — Portable README marker from release.yml wins over a stale
    // `InstallDir` registry entry left behind by an older MSI install. Users
    // who unpacked the portable ZIP over/next to an old MSI-managed folder
    // carry both markers; MSI bundle resources above still identify genuine
    // MSI directories, so a README dropped into a real MSI install cannot flip
    // it to portable.
    if let Ok(readme) = fs::read_to_string(exe_dir.join("README.txt")) {
        if readme.to_ascii_lowercase().contains("portable build") {
            return true;
        }
    }
    // Registered Windows MSI / NSIS install directory without portable markers
    // (including custom paths like `D:\软件\solomd\已安装`) is not portable.
    for reg_dir in registered_install_dirs {
        let reg_norm = norm(reg_dir);
        if !reg_norm.is_empty() && dir_norm == reg_norm {
            return false;
        }
    }
    // Without an explicit portable marker (`data/` or portable `README.txt`),
    // assume an installed MSI build rather than hijacking custom install paths.
    false
}

#[cfg(any(target_os = "windows", test))]
#[allow(dead_code)]
pub fn is_windows_portable_install(
    exe_path: &Path,
    program_files: Option<&str>,
    program_files_x86: Option<&str>,
    local_app_data: Option<&str>,
) -> bool {
    is_windows_portable_install_with_registry(
        exe_path,
        program_files,
        program_files_x86,
        local_app_data,
        &[],
    )
}

#[cfg(target_os = "windows")]
fn windows_registered_install_dirs() -> Vec<String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let mut dirs = Vec::new();
    let mut push_val = |val: Result<String, _>| {
        if let Ok(s) = val {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                dirs.push(trimmed.to_string());
            }
        }
    };

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    if let Ok(key) = hklm.open_subkey(r"Software\zhitong\SoloMD") {
        push_val(key.get_value::<String, _>("InstallDir"));
        push_val(key.get_value::<String, _>(""));
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(r"Software\zhitong\SoloMD") {
        push_val(key.get_value::<String, _>("InstallDir"));
        push_val(key.get_value::<String, _>(""));
    }
    if let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\SoloMD")
    {
        push_val(key.get_value::<String, _>("InstallLocation"));
    }

    dirs
}

#[cfg(target_os = "windows")]
fn running_as_windows_portable() -> bool {
    if super::portable::root().is_some() {
        return true;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let pf = std::env::var("ProgramFiles").ok();
    let pf86 = std::env::var("ProgramFiles(x86)").ok();
    let local = std::env::var("LOCALAPPDATA").ok();
    let reg_dirs = windows_registered_install_dirs();
    is_windows_portable_install_with_registry(
        &exe,
        pf.as_deref(),
        pf86.as_deref(),
        local.as_deref(),
        &reg_dirs,
    )
}

#[cfg(not(target_os = "windows"))]
fn running_as_windows_portable() -> bool {
    false
}

/// #740 — Extract a downloaded Windows portable ZIP into `stage_dir`, flattening
/// an optional single top-level directory, and verify `SoloMD.exe` is present.
#[cfg(any(target_os = "windows", test))]
pub fn extract_portable_zip_to_stage(
    zip_path: &Path,
    stage_dir: &Path,
) -> Result<std::path::PathBuf, String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("open portable zip failed: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("invalid portable zip: {e}"))?;
    if stage_dir.exists() {
        let _ = fs::remove_dir_all(stage_dir);
    }
    fs::create_dir_all(stage_dir).map_err(|e| format!("create portable stage dir failed: {e}"))?;

    let mut extracted_exe: Option<std::path::PathBuf> = None;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("read portable zip entry failed: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        let segs: Vec<&str> = raw_name
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        if segs.is_empty() || segs.iter().any(|s| *s == "..") {
            continue;
        }
        // Only take the leaf filename (portable zip ships SoloMD.exe, solomd-mcp.exe, README.txt).
        // Never overwrite or touch any `data/` directory!
        let leaf = *segs.last().unwrap();
        if segs.iter().any(|s| s.eq_ignore_ascii_case("data")) {
            continue;
        }
        let allowed = leaf.eq_ignore_ascii_case("SoloMD.exe")
            || leaf.eq_ignore_ascii_case("solomd-mcp.exe")
            || leaf.eq_ignore_ascii_case("README.txt");
        if !allowed {
            continue;
        }
        let target = stage_dir.join(leaf);
        let mut out = fs::File::create(&target)
            .map_err(|e| format!("create staged file {leaf} failed: {e}"))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|e| format!("extract staged file {leaf} failed: {e}"))?;
        if leaf.eq_ignore_ascii_case("SoloMD.exe") {
            extracted_exe = Some(target);
        }
    }
    extracted_exe.ok_or_else(|| "portable zip does not contain SoloMD.exe".to_string())
}

/// #789 — Linux package installation format so auto-updates download the matching
/// package format (`.deb` / `.rpm` / `.flatpak` / `.AppImage`) instead of always
/// hardcoding `.AppImage`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum LinuxPackageKind {
    AppImage,
    Deb,
    Rpm,
    Flatpak,
}

#[allow(dead_code)]
fn linux_installer_asset_name(clean_ver: &str, is_arm64: bool, kind: LinuxPackageKind) -> String {
    match (kind, is_arm64) {
        (LinuxPackageKind::Deb, true) => format!("SoloMD_{clean_ver}_arm64.deb"),
        (LinuxPackageKind::Deb, false) => format!("SoloMD_{clean_ver}_amd64.deb"),
        (LinuxPackageKind::Rpm, true) => format!("SoloMD-{clean_ver}-1.aarch64.rpm"),
        (LinuxPackageKind::Rpm, false) => format!("SoloMD-{clean_ver}-1.x86_64.rpm"),
        (LinuxPackageKind::Flatpak, true) => format!("SoloMD_{clean_ver}_aarch64.flatpak"),
        (LinuxPackageKind::Flatpak, false) => format!("SoloMD_{clean_ver}_x86_64.flatpak"),
        (LinuxPackageKind::AppImage, true) => format!("SoloMD_{clean_ver}_aarch64.AppImage"),
        (LinuxPackageKind::AppImage, false) => format!("SoloMD_{clean_ver}_amd64.AppImage"),
    }
}

#[cfg(target_os = "linux")]
fn detect_linux_package_kind() -> LinuxPackageKind {
    if std::env::var_os("APPIMAGE").is_some() || std::env::var_os("APPDIR").is_some() {
        return LinuxPackageKind::AppImage;
    }
    if std::env::var_os("FLATPAK_ID").is_some() || Path::new("/.flatpak-info").exists() {
        return LinuxPackageKind::Flatpak;
    }
    let exe_candidates: Vec<String> = {
        let mut v = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            v.push(exe.to_string_lossy().into_owned());
            if let Ok(canon) = fs::canonicalize(&exe) {
                let c_str = canon.to_string_lossy().into_owned();
                if !v.contains(&c_str) {
                    v.push(c_str);
                }
            }
        }
        v
    };
    for exe_path in &exe_candidates {
        if let Ok(out) = std::process::Command::new("dpkg").args(["-S", exe_path]).output() {
            if out.status.success() {
                return LinuxPackageKind::Deb;
            }
        }
    }
    for exe_path in &exe_candidates {
        if let Ok(out) = std::process::Command::new("rpm").args(["-qf", exe_path]).output() {
            if out.status.success() {
                return LinuxPackageKind::Rpm;
            }
        }
    }
    // Fallback for system-installed binaries where symlink paths didn't match dpkg/rpm -S/-qf
    if exe_candidates
        .iter()
        .any(|p| p.starts_with("/usr/bin/") || p.starts_with("/usr/local/bin/"))
    {
        for pkg in ["solomd", "SoloMD"] {
            if let Ok(out) = std::process::Command::new("dpkg-query")
                .args(["-W", "-f=${Status}", pkg])
                .output()
            {
                if out.status.success()
                    && String::from_utf8_lossy(&out.stdout).contains("install ok installed")
                {
                    return LinuxPackageKind::Deb;
                }
            }
        }
        for pkg in ["solomd", "SoloMD"] {
            if let Ok(out) = std::process::Command::new("rpm").args(["-q", pkg]).output() {
                if out.status.success() {
                    return LinuxPackageKind::Rpm;
                }
            }
        }
    }
    LinuxPackageKind::AppImage
}

fn installer_asset_name(clean_ver: &str, portable_win: bool) -> Option<String> {
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        if portable_win {
            return Some(format!("SoloMD_{clean_ver}_arm64-portable.zip"));
        }
        return Some(format!("SoloMD_{clean_ver}_arm64_en-US.msi"));
    }
    #[cfg(all(target_os = "windows", not(target_arch = "aarch64")))]
    {
        if portable_win {
            return Some(format!("SoloMD_{clean_ver}_x64-portable.zip"));
        }
        return Some(format!("SoloMD_{clean_ver}_x64_en-US.msi"));
    }
    #[cfg(target_os = "macos")]
    {
        let _ = portable_win;
        return Some(format!("SoloMD_{clean_ver}_universal.dmg"));
    }
    #[cfg(target_os = "linux")]
    {
        let _ = portable_win;
        let kind = detect_linux_package_kind();
        return Some(linux_installer_asset_name(
            clean_ver,
            cfg!(target_arch = "aarch64"),
            kind,
        ));
    }
    #[cfg(target_os = "android")]
    {
        let _ = portable_win;
        return Some(format!("SoloMD_{clean_ver}_arm64-v8a.apk"));
    }
    #[allow(unreachable_code)]
    None
}

async fn probe_is_china_network(client: &reqwest::Client) -> bool {
    for trace_url in [
        "https://solomd.app/cdn-cgi/trace",
        "https://www.cloudflare.com/cdn-cgi/trace",
    ] {
        if let Ok(resp) = client
            .get(trace_url)
            .timeout(std::time::Duration::from_millis(2500))
            .send()
            .await
        {
            if let Ok(text) = resp.text().await {
                if text.lines().any(|line| line.trim() == "loc=CN") {
                    return true;
                }
                if text.lines().any(|line| line.starts_with("loc=")) {
                    return false;
                }
            }
        }
    }
    false
}

async fn resolve_gitee_asset_url(
    client: &reqwest::Client,
    tag: &str,
    asset_name: &str,
) -> Option<String> {
    let api_url = format!("https://gitee.com/api/v5/repos/zhitong45/solomd/releases/tags/{tag}");
    let resp = client
        .get(&api_url)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let json: serde_json::Value = resp.json().await.ok()?;
    let assets = json.get("assets")?.as_array()?;
    for asset in assets {
        let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if name == asset_name {
            if let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) {
                if !url.is_empty() {
                    return Some(url.to_string());
                }
            }
        }
    }
    None
}

/// Set by `cancel_update_download` while a download is in flight. Reset at the
/// start of every download, so a cancelled run never poisons the next one.
static UPDATE_CANCELLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Stop the in-flight installer download. The partial file is discarded and
/// `download_and_install_update` resolves with an `Err("cancelled")` the
/// frontend recognises instead of falling back to the release page.
#[tauri::command]
pub fn cancel_update_download() {
    UPDATE_CANCELLED.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[allow(dead_code)]
fn ps_string_expr(s: &str) -> String {
    // Windows PowerShell 5.1 treats Unicode curly apostrophes as single-quote
    // delimiters inside `'...'`. Fall back to UTF-8 Base64 decoding when curly
    // quotes or control characters are present; otherwise emit a clean
    // single-quoted literal (which never expands `$`, `%`, backticks, `&`, or `\`).
    let needs_b64 = s.chars().any(|c| {
        matches!(
            c,
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\r' | '\n' | '\0'
        )
    });
    if needs_b64 {
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(s.as_bytes());
        format!(
            "[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{b64}'))"
        )
    } else {
        format!("'{}'", s.replace('\'', "''"))
    }
}

#[allow(dead_code)]
fn encode_windows_powershell_script(script: &str) -> String {
    use base64::Engine as _;
    let utf16_le: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(utf16_le)
}

#[cfg(target_os = "windows")]
fn clean_windows_path_for_script(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('"', "");
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

#[cfg(target_os = "windows")]
fn windows_powershell_exe() -> std::path::PathBuf {
    if let Some(sys_root) = std::env::var_os("SystemRoot") {
        let full = std::path::PathBuf::from(sys_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if full.is_file() {
            return full;
        }
    }
    std::path::PathBuf::from("powershell.exe")
}

#[cfg(target_os = "windows")]
fn spawn_windows_powershell_helper(script: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    let encoded = encode_windows_powershell_script(script);
    let ps_exe = windows_powershell_exe();
    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        &encoded,
    ];
    // #826 — Detach into its own process group (and break away from any parent
    // Job Object when permitted) so calling `app.exit(0)` right after spawning
    // can never terminate the update/relaunch helper mid-flight.
    std::process::Command::new(&ps_exe)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| {
            std::process::Command::new(&ps_exe)
                .args(args)
                .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
                .spawn()
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Discussion #816 / #826 / Unicode-path fix — Build a PowerShell helper script
/// (launched via `-EncodedCommand` UTF-16LE so Chinese/non-ASCII paths in both
/// the install directory and `%TEMP%` are never mangled by `cmd.exe`'s OEM/GBK
/// codepage) that swaps a portable installation in place after `pid` exits and
/// optionally relaunches `SoloMD.exe`.
#[allow(dead_code)]
fn build_windows_portable_update_script(
    pid: u32,
    stage_str: &str,
    exe_dir_str: &str,
    target_exe_str: &str,
    zip_str: &str,
    auto_relaunch: bool,
) -> String {
    let stage_expr = ps_string_expr(stage_str);
    let exe_dir_expr = ps_string_expr(exe_dir_str);
    let target_exe_expr = ps_string_expr(target_exe_str);
    let zip_expr = ps_string_expr(zip_str);
    let relaunch_block = if auto_relaunch {
        "if (Test-Path -LiteralPath $targetExe -PathType Leaf) {\n\
         \x20 Start-Process -FilePath $targetExe -WorkingDirectory $exeDir\n\
         \x20 Start-Sleep -Milliseconds 1500\n\
         \x20 if (-not (Get-Process -Name 'SoloMD' -ErrorAction SilentlyContinue)) {\n\
         \x20   Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $targetExe + '\"')\n\
         \x20 }\n\
         }\n"
    } else {
        ""
    };
    format!(
        "$ErrorActionPreference = 'SilentlyContinue'\n\
         $stage = {stage_expr}\n\
         $exeDir = {exe_dir_expr}\n\
         $targetExe = {target_exe_expr}\n\
         $zip = {zip_expr}\n\
         $log = Join-Path ([System.IO.Path]::GetTempPath()) 'solomd-update.log'\n\
         function Write-UpdateLog([string]$msg) {{\n\
         \x20 try {{ Add-Content -LiteralPath $log -Value (('[{{0}}] {{1}}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)) -Encoding UTF8 -ErrorAction SilentlyContinue }} catch {{}}\n\
         }}\n\
         Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue\n\
         $srcExe = Join-Path $stage 'SoloMD.exe'\n\
         $copyOk = $false\n\
         for ($r = 0; $r -lt 10; $r++) {{\n\
         \x20 try {{\n\
         \x20   Copy-Item -LiteralPath $srcExe -Destination $targetExe -Force -ErrorAction Stop\n\
         \x20   $copyOk = $true\n\
         \x20   break\n\
         \x20 }} catch {{\n\
         \x20   Start-Sleep -Seconds 1\n\
         \x20 }}\n\
         }}\n\
         foreach ($extra in @('solomd-mcp.exe', 'README.txt')) {{\n\
         \x20 $src = Join-Path $stage $extra\n\
         \x20 if (Test-Path -LiteralPath $src -PathType Leaf) {{\n\
         \x20   Copy-Item -LiteralPath $src -Destination (Join-Path $exeDir $extra) -Force -ErrorAction SilentlyContinue\n\
         \x20 }}\n\
         }}\n\
         Write-UpdateLog ('result=' + $(if ($copyOk) {{ 0 }} else {{ 1 }}))\n\
         {relaunch_block}\
         Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue\n\
         Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue\n"
    )
}

/// #896 — Location of the update helper's outcome log in `%TEMP%`.
fn windows_update_log_file() -> PathBuf {
    std::env::temp_dir().join("solomd-update.log")
}

/// #896 — Result written by the Windows update helper after `msiexec` (or the
/// portable copy) finishes. Read once on the next app start so failure and
/// cancellation are surfaced instead of looking like a silent self-close.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UpdateOutcome {
    pub status: String,
    pub exit_code: i32,
    pub version: Option<String>,
    pub detail: Option<String>,
}

fn update_outcome_version(line: &str) -> Option<String> {
    let after = line.split("msi=").nth(1)?;
    let filename = after
        .trim()
        .trim_end_matches(')')
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("");
    let rest = filename.strip_prefix("SoloMD_")?;
    let ver = rest.split('_').next()?.trim();
    if !ver.is_empty() && ver.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        Some(ver.to_string())
    } else {
        None
    }
}

fn parse_update_outcome(log_text: &str) -> Option<UpdateOutcome> {
    let mut exit_code: Option<i32> = None;
    let mut version: Option<String> = None;
    let mut detail: Option<String> = None;
    for raw in log_text.lines() {
        let line = raw.trim();
        let msg = line
            .rsplit_once("] ")
            .map(|(_, m)| m.trim())
            .unwrap_or(line);
        if let Some(code) = msg
            .strip_prefix("result=")
            .and_then(|s| s.trim().parse::<i32>().ok())
        {
            exit_code = Some(code);
        }
        if let Some(ver) = update_outcome_version(msg) {
            version = Some(ver);
        }
        if msg.starts_with("msiexec launch failed") || msg.starts_with("msiexec finished") {
            detail = Some(msg.to_string());
        }
    }
    let exit_code = exit_code?;
    let status = match exit_code {
        0 | 3010 => "success",
        1223 | 1602 => "cancelled",
        _ => "failed",
    };
    Some(UpdateOutcome {
        status: status.to_string(),
        exit_code,
        version,
        detail,
    })
}

fn take_update_outcome_at(path: &Path) -> Option<UpdateOutcome> {
    let text = fs::read_to_string(path).ok()?;
    let outcome = parse_update_outcome(&text)?;
    let _ = fs::remove_file(path);
    Some(outcome)
}

/// #896 — Consume the last Windows update helper result, if any. Returns `None`
/// when no update helper ran or the helper never reached a final result.
#[tauri::command]
pub fn take_update_outcome() -> Option<UpdateOutcome> {
    take_update_outcome_at(&windows_update_log_file())
}

/// #896 — The helper writes a ready file before waiting on the app PID, and
/// the app only exits after it shows up (instead of unconditionally exiting
/// after 800 ms, which previously hid a helper that never started).
#[allow(dead_code)]
fn windows_update_ready_file(pid: u32) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("solomd-update-ready-{pid}.txt"))
}

#[cfg(any(target_os = "windows", test))]
#[allow(dead_code)]
fn wait_for_windows_update_ready(path: &Path, timeout: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if path.is_file() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// #896 / Discussion #816 / #826 / Unicode-path fix — Build a PowerShell helper
/// script (launched via `-EncodedCommand` UTF-16LE so Chinese/non-ASCII paths in
/// both the install directory and `%TEMP%` are never mangled by `cmd.exe`'s
/// OEM/GBK codepage) that waits for `pid` to exit, runs `msiexec.exe /i` with
/// elevation (`-Verb RunAs`, `/passive`, `/L*v` log), records the exit code in
/// `%TEMP%\solomd-update.log`, and relaunches `SoloMD.exe` whether the install
/// succeeded (0 / 3010), was cancelled (1223 / 1602) or failed (1603) so the
/// user is never stranded after the app exits.
#[allow(dead_code)]
fn build_windows_msi_update_script(
    pid: u32,
    msi_str: &str,
    target_exe_str: &str,
    auto_relaunch: bool,
) -> String {
    let msi_expr = ps_string_expr(msi_str);
    let target_exe_expr = ps_string_expr(target_exe_str);
    let ready_expr = ps_string_expr(&windows_update_ready_file(pid).to_string_lossy());
    let relaunch_fn = if auto_relaunch {
        "function Start-SoloMD {\n\
         \x20 Start-Sleep -Milliseconds 1200\n\
         \x20 if (Get-Process -Name 'SoloMD' -ErrorAction SilentlyContinue) { return }\n\
         \x20 $candidates = @()\n\
         \x20 foreach ($regPath in @('HKLM:\\Software\\zhitong\\SoloMD', 'HKCU:\\Software\\zhitong\\SoloMD')) {\n\
         \x20   $regDir = (Get-ItemProperty -Path $regPath -Name 'InstallDir' -ErrorAction SilentlyContinue).InstallDir\n\
         \x20   if (-not [string]::IsNullOrWhiteSpace($regDir)) {\n\
         \x20     $candidates += (Join-Path $regDir.Trim('\"') 'SoloMD.exe')\n\
         \x20   }\n\
         \x20 }\n\
         \x20 if (-not [string]::IsNullOrWhiteSpace($targetExe)) { $candidates += $targetExe }\n\
         \x20 if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'SoloMD\\SoloMD.exe') }\n\
         \x20 if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'SoloMD\\SoloMD.exe') }\n\
         \x20 if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'SoloMD\\SoloMD.exe') }\n\
         \x20 foreach ($cand in $candidates) {\n\
         \x20   if (Test-Path -LiteralPath $cand -PathType Leaf) {\n\
         \x20     $candDir = Split-Path -Parent $cand\n\
         \x20     Start-Process -FilePath $cand -WorkingDirectory $candDir\n\
         \x20     Start-Sleep -Milliseconds 1500\n\
         \x20     if (-not (Get-Process -Name 'SoloMD' -ErrorAction SilentlyContinue)) {\n\
         \x20       Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $cand + '\"')\n\
         \x20     }\n\
         \x20     break\n\
         \x20   }\n\
         \x20 }\n\
         }\n"
    } else {
        ""
    };
    let relaunch_call = if auto_relaunch {
        "Start-SoloMD\n"
    } else {
        ""
    };
    format!(
        "$ErrorActionPreference = 'Stop'\n\
         $msi = {msi_expr}\n\
         $targetExe = {target_exe_expr}\n\
         $ready = {ready_expr}\n\
         $log = Join-Path ([System.IO.Path]::GetTempPath()) 'solomd-update.log'\n\
         function Write-UpdateLog([string]$msg) {{\n\
         \x20 try {{ Add-Content -LiteralPath $log -Value (('[{{0}}] {{1}}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)) -Encoding UTF8 -ErrorAction SilentlyContinue }} catch {{}}\n\
         }}\n\
         {relaunch_fn}\
         Write-UpdateLog ('update helper started (pid=' + $PID + ', msi=' + $msi + ')')\n\
         try {{ Set-Content -LiteralPath $ready -Value 'ready' -Encoding ASCII -ErrorAction SilentlyContinue }} catch {{}}\n\
         Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue\n\
         $msiLog = Join-Path ([System.IO.Path]::GetTempPath()) ('solomd-msi-' + (Get-Date -Format 'yyyyMMddHHmmss') + '.log')\n\
         $exitCode = -1\n\
         try {{\n\
         \x20 $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList ('/i \"' + $msi + '\" /passive /L*v \"' + $msiLog + '\"') -Verb RunAs -Wait -PassThru\n\
         \x20 if ($p) {{ $exitCode = $p.ExitCode }}\n\
         \x20 Write-UpdateLog ('msiexec finished with exit code ' + $exitCode + ' (log: ' + $msiLog + ')')\n\
         }} catch {{\n\
         \x20 $exitCode = 1223\n\
         \x20 Write-UpdateLog ('msiexec launch failed: ' + $_.Exception.Message)\n\
         }}\n\
         Write-UpdateLog ('result=' + $exitCode)\n\
         {relaunch_call}\
         Remove-Item -LiteralPath $ready -Force -ErrorAction SilentlyContinue\n"
    )
}

/// Download the platform installer for `version` (switching to Gitee automatically
/// when the visitor is in China, with cross-mirror fallback between Gitee and GitHub)
/// and launch the installer directly.
#[tauri::command]
pub async fn download_and_install_update(
    version: String,
    prefer_cn: bool,
    auto_relaunch: Option<bool>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    use futures_util::StreamExt;
    use std::io::Write;
    use std::sync::atomic::Ordering;
    use tauri::Emitter;

    UPDATE_CANCELLED.store(false, Ordering::SeqCst);

    let clean_ver = version.trim().trim_start_matches('v').to_string();
    if clean_ver.is_empty() {
        return Err("empty version".to_string());
    }
    let tag = format!("v{clean_ver}");
    let is_portable_win = running_as_windows_portable();
    let asset_name = installer_asset_name(&clean_ver, is_portable_win)
        .ok_or_else(|| "direct update installer not supported on this platform".to_string())?;

    let client = reqwest::Client::builder()
        .user_agent(format!("SoloMD-Updater/{clean_ver}"))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("http client build failed: {e}"))?;

    let is_cn = if prefer_cn {
        true
    } else {
        probe_is_china_network(&client).await
    };

    let mut candidates: Vec<(&'static str, String)> = Vec::new();
    let github_url = format!(
        "https://github.com/zhitongblog/solomd/releases/download/{tag}/{asset_name}"
    );
    let gitee_direct_url = format!(
        "https://gitee.com/zhitong45/solomd/releases/download/{tag}/{asset_name}"
    );

    if is_cn {
        if let Some(api_dl) = resolve_gitee_asset_url(&client, &tag, &asset_name).await {
            candidates.push(("Gitee", api_dl));
        }
        candidates.push(("Gitee", gitee_direct_url));
        candidates.push(("GitHub", github_url));
    } else {
        candidates.push(("GitHub", github_url));
        if let Some(api_dl) = resolve_gitee_asset_url(&client, &tag, &asset_name).await {
            candidates.push(("Gitee", api_dl));
        }
        candidates.push(("Gitee", gitee_direct_url));
    }
    candidates.dedup_by(|a, b| a.1 == b.1);

    let dest_dir = std::env::temp_dir();
    let part_path = dest_dir.join(format!("{asset_name}.part"));
    let dest_path = dest_dir.join(&asset_name);

    let mut last_err = String::from("no download candidates succeeded");
    let mut downloaded_ok = false;

    for (source, url) in candidates {
        if UPDATE_CANCELLED.load(Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }
        let resp = match client.get(&url).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("{source} request failed: {e}");
                continue;
            }
        };
        if !resp.status().is_success() {
            last_err = format!("{source} returned HTTP {}", resp.status());
            continue;
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type.contains("text/html") {
            last_err = format!("{source} returned HTML instead of binary installer");
            continue;
        }

        let total = resp.content_length();
        let mut file = match fs::File::create(&part_path) {
            Ok(f) => f,
            Err(e) => return Err(format!("create temp installer failed: {e}")),
        };

        let mut downloaded: u64 = 0;
        let mut last_emit = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(1))
            .unwrap_or_else(std::time::Instant::now);
        let mut stream = resp.bytes_stream();
        let mut stream_err: Option<String> = None;
        let mut cancelled_here = false;

        while let Some(chunk_res) = stream.next().await {
            if UPDATE_CANCELLED.load(Ordering::SeqCst) {
                cancelled_here = true;
                break;
            }
            match chunk_res {
                Ok(chunk) => {
                    if let Err(e) = file.write_all(&chunk) {
                        stream_err = Some(format!("write temp installer failed: {e}"));
                        break;
                    }
                    downloaded += chunk.len() as u64;
                    if last_emit.elapsed() >= std::time::Duration::from_millis(150) {
                        last_emit = std::time::Instant::now();
                        let percent = total.and_then(|t| {
                            if t > 0 {
                                Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
                            } else {
                                None
                            }
                        });
                        let _ = app.emit(
                            "solomd://update-progress",
                            UpdateProgressPayload {
                                version: clean_ver.clone(),
                                downloaded,
                                total,
                                percent,
                                source: source.to_string(),
                            },
                        );
                    }
                }
                Err(e) => {
                    stream_err = Some(format!("{source} stream interrupted: {e}"));
                    break;
                }
            }
        }

        if cancelled_here {
            let _ = fs::remove_file(&part_path);
            return Err("cancelled".to_string());
        }

        if let Some(err) = stream_err {
            let _ = fs::remove_file(&part_path);
            last_err = err;
            continue;
        }

        if downloaded < 100_000 {
            let _ = fs::remove_file(&part_path);
            last_err = format!("{source} file too small ({downloaded} bytes)");
            continue;
        }

        let _ = file.flush();
        drop(file);
        if dest_path.exists() {
            let _ = fs::remove_file(&dest_path);
        }
        fs::rename(&part_path, &dest_path)
            .map_err(|e| format!("finalize installer file failed: {e}"))?;

        let _ = app.emit(
            "solomd://update-progress",
            UpdateProgressPayload {
                version: clean_ver.clone(),
                downloaded,
                total: Some(downloaded),
                percent: Some(100),
                source: source.to_string(),
            },
        );
        downloaded_ok = true;
        break;
    }

    if !downloaded_ok {
        return Err(last_err);
    }

    let should_relaunch = auto_relaunch.unwrap_or(true);

    #[cfg(target_os = "windows")]
    {
        let pid = std::process::id();
        if is_portable_win {
            // #740 / Discussion #816 — Windows portable in-place update: extract
            // the downloaded portable zip to a temp staging directory, spawn a
            // detached UTF-16LE PowerShell helper that waits for this PID to
            // exit, replaces SoloMD.exe (and solomd-mcp.exe / README.txt) in
            // place without touching `data/`, cleans up temp files, and
            // relaunches if enabled.
            let current_exe = std::env::current_exe()
                .map_err(|e| format!("locate current portable exe failed: {e}"))?;
            let exe_dir = current_exe
                .parent()
                .ok_or_else(|| "current portable exe has no parent directory".to_string())?;
            let stage_dir = std::env::temp_dir().join(format!("solomd-portable-stage-{pid}"));
            let _ = extract_portable_zip_to_stage(&dest_path, &stage_dir)?;

            let exe_dir_str = clean_windows_path_for_script(exe_dir);
            let stage_str = clean_windows_path_for_script(&stage_dir);
            let zip_str = clean_windows_path_for_script(&dest_path);
            let target_exe_str = clean_windows_path_for_script(&current_exe);
            let _ = std::fs::remove_file(windows_update_log_file());
            let script = build_windows_portable_update_script(
                pid,
                &stage_str,
                &exe_dir_str,
                &target_exe_str,
                &zip_str,
                should_relaunch,
            );
            spawn_windows_powershell_helper(&script)
                .map_err(|e| format!("launch portable update helper failed: {e}"))?;

            let app_for_exit = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(800));
                app_for_exit.exit(0);
            });
            return Ok(format!("portable:{}", target_exe_str));
        }

        // #896 — Always go through the elevated PowerShell helper (it logs
        // msiexec's exit code and relaunches SoloMD on failure/cancel), and
        // only exit once the helper confirmed it is running via its ready file.
        // Previously we exited unconditionally after 800 ms, so a helper that
        // died on startup looked like a silent self-close. Remove any stale
        // outcome log first so the next launch only reports this attempt.
        let _ = std::fs::remove_file(windows_update_log_file());
        let target_exe_str = std::env::current_exe()
            .ok()
            .map(|p| clean_windows_path_for_script(&p))
            .unwrap_or_default();
        let msi_str = clean_windows_path_for_script(&dest_path);
        let ready_path = windows_update_ready_file(pid);
        let _ = std::fs::remove_file(&ready_path);
        let script = build_windows_msi_update_script(pid, &msi_str, &target_exe_str, should_relaunch);
        spawn_windows_powershell_helper(&script)
            .map_err(|e| format!("failed to launch MSI update helper: {e}"))?;
        if !wait_for_windows_update_ready(&ready_path, std::time::Duration::from_secs(4)) {
            return Err(
                "MSI update helper did not start; the installer was not launched".to_string(),
            );
        }
        let app_for_exit = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(800));
            app_for_exit.exit(0);
        });
    }
    let _ = should_relaunch;

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dest_path)
            .spawn()
            .map_err(|e| format!("failed to open DMG installer: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        #[cfg(unix)]
        if asset_name.ends_with(".AppImage") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dest_path, fs::Permissions::from_mode(0o755));
        }
        let parent = dest_path.parent().unwrap_or(std::path::Path::new("/tmp"));
        let _ = std::process::Command::new("xdg-open").arg(parent).spawn();
    }

    #[cfg(target_os = "android")]
    {
        return Err("android_use_browser_fallback".to_string());
    }

    Ok(dest_path.to_string_lossy().to_string())
}

/// #606 — Convert pasted image bytes between PNG, WebP, and JPEG (with white
/// background compositing for RGBA -> JPEG). Used as a reliable cross-platform
/// fallback when WKWebView's `<canvas>.toBlob('image/webp')` silently emits PNG.
#[tauri::command]
pub async fn convert_image_format(
    data: Vec<u8>,
    format: String,
    quality: Option<u8>,
) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || convert_image_format_inner(&data, &format, quality))
        .await
        .map_err(|e| format!("join: {e}"))?
}

pub fn convert_image_format_inner(
    data: &[u8],
    format: &str,
    quality: Option<u8>,
) -> Result<Vec<u8>, String> {
    let decoded = image::load_from_memory(data)
        .map_err(|e| format!("failed to decode pasted image: {e}"))?;
    let mut out = Vec::new();
    match format.trim().to_ascii_lowercase().as_str() {
        "webp" => {
            decoded
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::WebP)
                .map_err(|e| format!("failed to encode WebP: {e}"))?;
        }
        "jpg" | "jpeg" => {
            let rgba = decoded.to_rgba8();
            let (w, h) = rgba.dimensions();
            let mut rgb = image::RgbImage::new(w, h);
            for (x, y, px) in rgba.enumerate_pixels() {
                let a = px[3] as u16;
                let inv = 255 - a;
                let r = ((px[0] as u16 * a + 255 * inv + 127) / 255) as u8;
                let g = ((px[1] as u16 * a + 255 * inv + 127) / 255) as u8;
                let b = ((px[2] as u16 * a + 255 * inv + 127) / 255) as u8;
                rgb.put_pixel(x, y, image::Rgb([r, g, b]));
            }
            let q = quality.unwrap_or(86).clamp(1, 100);
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, q);
            enc.encode_image(&rgb)
                .map_err(|e| format!("failed to encode JPEG: {e}"))?;
        }
        "png" => {
            decoded
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .map_err(|e| format!("failed to encode PNG: {e}"))?;
        }
        other => return Err(format!("unsupported target image format: {other}")),
    }
    Ok(out)
}

// ============================================================================
// #759 (upgraded) — Unused workspace assets scanner & recycle-bin cleanup
// Supports SoloMD `_assets/`, `*.assets/`, user-configured attachment folders,
// common Obsidian/Typora attachment dirs, and optional loose workspace images.
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedAssetEntry {
    pub rel_path: String,
    pub name: String,
    pub size: u64,
    pub modified_ms: u64,
    pub is_image: bool,
    pub bucket: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedAssetsScanResult {
    pub scanned_assets: usize,
    pub scanned_notes: usize,
    pub unused: Vec<UnusedAssetEntry>,
    pub total_unused_bytes: u64,
    pub scanned_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupAssetsResult {
    pub deleted: Vec<String>,
    pub failed: Vec<String>,
    pub freed_bytes: u64,
}

fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_skipped_workspace_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".solomd"
            | ".solomd-sync"
            | ".solomd-versions"
            | "node_modules"
            | ".obsidian"
            | ".trash"
            | "target"
            | "dist"
            | "build"
    )
}

fn is_image_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif" | "ico" | "tif" | "tiff")
    )
}

fn is_common_attachment_ext(path: &Path) -> bool {
    if is_image_ext(path) {
        return true;
    }
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some(
            "pdf"
                | "mp3"
                | "wav"
                | "m4a"
                | "ogg"
                | "flac"
                | "mp4"
                | "webm"
                | "mov"
                | "mkv"
                | "zip"
                | "rar"
                | "7z"
                | "docx"
                | "xlsx"
                | "pptx"
                | "epub"
        )
    )
}

fn is_note_like_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some(
            "md"
                | "markdown"
                | "mdx"
                | "txt"
                | "html"
                | "htm"
                | "canvas"
                | "base"
                | "yml"
                | "yaml"
                | "css"
        )
    )
}

fn normalize_extra_asset_dirs(extra_asset_dirs: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in extra_asset_dirs {
        let cleaned = raw
            .trim()
            .replace('\\', "/")
            .trim_start_matches("./")
            .trim_matches('/')
            .to_string();
        if cleaned.is_empty() {
            continue;
        }
        // Extract static directory segments from custom templates such as `./images/${filename}/`.
        for seg in cleaned.split('/') {
            let s = seg.trim();
            if s.is_empty() || s == "." || s == ".." || s.contains("${") || s.contains(':') {
                continue;
            }
            let lower = s.to_lowercase();
            if !out.iter().any(|x| x == &lower) {
                out.push(lower);
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AssetLocationMatch {
    /// Dedicated SoloMD / Typora / user-configured attachment dir (`_assets`, `*.assets`, or extra_asset_dirs)
    Dedicated(String),
    /// Common Obsidian / Markdown attachment dir (`assets`, `attachments`, `images`, `img`, `media`, `附件`, `图片`...)
    Common(String),
}

fn match_asset_dir_component(rel: &Path, extra_dirs_lower: &[String]) -> Option<AssetLocationMatch> {
    let parent = rel.parent()?;
    for comp in parent.components() {
        let std::path::Component::Normal(os) = comp else {
            continue;
        };
        let seg = os.to_string_lossy();
        let seg_lower = seg.to_lowercase();
        if seg_lower == "_assets"
            || (seg_lower.ends_with(".assets") && seg_lower.len() > ".assets".len())
            || extra_dirs_lower.iter().any(|d| d == &seg_lower)
        {
            return Some(AssetLocationMatch::Dedicated(seg.into_owned()));
        }
        if matches!(
            seg_lower.as_str(),
            "assets"
                | "attachments"
                | "attachment"
                | "images"
                | "img"
                | "media"
                | "pics"
                | "pictures"
                | "附件"
                | "图片"
        ) {
            return Some(AssetLocationMatch::Common(seg.into_owned()));
        }
    }
    None
}

fn classify_asset_candidate(
    rel: &Path,
    extra_dirs_lower: &[String],
    include_workspace_images: bool,
) -> Option<String> {
    if is_note_like_ext(rel) {
        return None;
    }
    match match_asset_dir_component(rel, extra_dirs_lower) {
        Some(AssetLocationMatch::Dedicated(dir_name)) => Some(dir_name),
        Some(AssetLocationMatch::Common(dir_name)) => {
            if is_common_attachment_ext(rel) {
                Some(dir_name)
            } else {
                None
            }
        }
        None => {
            if include_workspace_images && is_image_ext(rel) {
                Some(".".to_string())
            } else {
                None
            }
        }
    }
}

pub fn scan_unused_assets_with_options(
    workspace: &str,
    extra_asset_dirs: &[String],
    include_workspace_images: bool,
) -> Result<UnusedAssetsScanResult, String> {
    let ws = PathBuf::from(workspace.trim());
    if !ws.is_dir() {
        return Err("工作区目录不存在".into());
    }
    let ws_canon = fs::canonicalize(&ws).unwrap_or(ws);
    let extra_dirs_lower = normalize_extra_asset_dirs(extra_asset_dirs);

    let mut asset_candidates: Vec<UnusedAssetEntry> = Vec::new();
    let mut note_paths: Vec<PathBuf> = Vec::new();
    let mut scanned_dirs_set: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();

    for entry in walkdir::WalkDir::new(&ws_canon)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                if is_skipped_workspace_dir(&name) {
                    return false;
                }
            }
            true
        })
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(&ws_canon) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if is_note_like_ext(entry.path()) {
            note_paths.push(entry.path().to_path_buf());
            continue;
        }
        if let Some(bucket) =
            classify_asset_candidate(rel, &extra_dirs_lower, include_workspace_images)
        {
            scanned_dirs_set.insert(bucket.clone());
            let meta = entry.metadata().ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            asset_candidates.push(UnusedAssetEntry {
                rel_path: rel_str,
                name,
                size,
                modified_ms,
                is_image: is_image_ext(entry.path()),
                bucket,
            });
        }
    }

    let scanned_assets = asset_candidates.len();
    let scanned_notes = note_paths.len();
    let scanned_dirs: Vec<String> = scanned_dirs_set.into_iter().collect();
    if asset_candidates.is_empty() {
        return Ok(UnusedAssetsScanResult {
            scanned_assets: 0,
            scanned_notes,
            unused: Vec::new(),
            total_unused_bytes: 0,
            scanned_dirs,
        });
    }

    // Build a single lowercase reference corpus from both raw and percent-decoded note contents
    // (with `\` normalized to `/`) so `![alt](_assets/foo%20bar.png)`, `![alt](assets\foo.png)`,
    // `![[foo bar.png]]`, frontmatter covers, and HTML `<img src="...">` are all recognized.
    let mut corpus = String::new();
    for np in &note_paths {
        if let Ok(bytes) = fs::read(np) {
            let text = String::from_utf8_lossy(&bytes);
            let lower_raw = text.to_lowercase().replace('\\', "/");
            corpus.push_str(&lower_raw);
            corpus.push('\n');
            if lower_raw.contains('%') {
                corpus.push_str(&percent_decode_lossy(&lower_raw).to_lowercase());
                corpus.push('\n');
            }
        }
    }

    let mut unused: Vec<UnusedAssetEntry> = asset_candidates
        .into_iter()
        .filter(|asset| {
            let name_lower = asset.name.to_lowercase();
            let rel_lower = asset.rel_path.to_lowercase();
            !corpus.contains(&name_lower) && !corpus.contains(&rel_lower)
        })
        .collect();

    unused.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    let total_unused_bytes: u64 = unused.iter().map(|u| u.size).sum();

    Ok(UnusedAssetsScanResult {
        scanned_assets,
        scanned_notes,
        unused,
        total_unused_bytes,
        scanned_dirs,
    })
}

#[allow(dead_code)]
pub fn scan_unused_assets_inner(workspace: &str) -> Result<UnusedAssetsScanResult, String> {
    scan_unused_assets_with_options(workspace, &[], false)
}

pub fn cleanup_unused_assets_with_options(
    workspace: &str,
    rel_paths: &[String],
    extra_asset_dirs: &[String],
    allow_workspace_images: bool,
) -> Result<CleanupAssetsResult, String> {
    let ws = PathBuf::from(workspace.trim());
    if !ws.is_dir() {
        return Err("工作区目录不存在".into());
    }
    let ws_canon = fs::canonicalize(&ws).map_err(|e| format!("无法访问工作区: {e}"))?;
    let extra_dirs_lower = normalize_extra_asset_dirs(extra_asset_dirs);

    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut freed_bytes = 0u64;

    for raw_rel in rel_paths {
        let clean = raw_rel.trim().replace('\\', "/");
        let rel = Path::new(&clean);
        if clean.is_empty()
            || rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            || classify_asset_candidate(rel, &extra_dirs_lower, allow_workspace_images).is_none()
        {
            failed.push(format!("{clean}: 非法附件路径（仅允许清理受保护附件目录内文件或孤立图片）"));
            continue;
        }
        let target = ws_canon.join(rel);
        let Ok(target_canon) = fs::canonicalize(&target) else {
            failed.push(format!("{clean}: 文件不存在"));
            continue;
        };
        if !target_canon.starts_with(&ws_canon) || !target_canon.is_file() {
            failed.push(format!("{clean}: 超出工作区范围或非普通文件"));
            continue;
        }
        let size = fs::metadata(&target_canon).map(|m| m.len()).unwrap_or(0);
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let remove_res = trash::delete(&target_canon)
            .map_err(|e| e.to_string())
            .or_else(|_| fs::remove_file(&target_canon).map_err(|e| e.to_string()));
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let remove_res = fs::remove_file(&target_canon).map_err(|e| e.to_string());

        match remove_res {
            Ok(()) => {
                deleted.push(clean);
                freed_bytes = freed_bytes.saturating_add(size);
            }
            Err(e) => failed.push(format!("{clean}: {e}")),
        }
    }

    Ok(CleanupAssetsResult {
        deleted,
        failed,
        freed_bytes,
    })
}

#[allow(dead_code)]
pub fn cleanup_unused_assets_inner(
    workspace: &str,
    rel_paths: &[String],
) -> Result<CleanupAssetsResult, String> {
    cleanup_unused_assets_with_options(workspace, rel_paths, &[], false)
}

#[tauri::command]
pub async fn scan_unused_assets(
    workspace: String,
    extra_asset_dirs: Option<Vec<String>>,
    include_workspace_images: Option<bool>,
) -> Result<UnusedAssetsScanResult, String> {
    let extra = extra_asset_dirs.unwrap_or_default();
    let include_loose = include_workspace_images.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        scan_unused_assets_with_options(&workspace, &extra, include_loose)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

#[tauri::command]
pub async fn cleanup_unused_assets(
    workspace: String,
    rel_paths: Vec<String>,
    extra_asset_dirs: Option<Vec<String>>,
    allow_workspace_images: Option<bool>,
) -> Result<CleanupAssetsResult, String> {
    let extra = extra_asset_dirs.unwrap_or_default();
    let allow_loose = allow_workspace_images.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        cleanup_unused_assets_with_options(&workspace, &rel_paths, &extra, allow_loose)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

// ============================================================================
// #751 — Opt-in local fenced code block runner (Rust-side process execution)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeRunResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
    pub duration_ms: u64,
    pub runtime: String,
}

fn truncate_output_lines(raw: &str, max_lines: usize) -> (String, bool) {
    let normalized = raw.replace("\r\n", "\n");
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    if lines.len() <= max_lines {
        return (lines.join("\n"), false);
    }
    let kept = lines[..max_lines].join("\n");
    (kept, true)
}

fn read_capped_stream<R: std::io::Read>(mut reader: R, max_bytes: usize) -> (String, bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut capped = false;
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < max_bytes {
                    let take = n.min(max_bytes - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if take < n {
                        capped = true;
                    }
                } else {
                    capped = true;
                }
            }
            Err(_) => break,
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), capped)
}

struct TempScriptGuard(PathBuf);
impl Drop for TempScriptGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn run_code_block_inner(
    language: &str,
    code: &str,
    workspace: Option<&str>,
    timeout_sec: Option<u64>,
    max_lines: Option<usize>,
) -> Result<CodeRunResult, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (language, code, workspace, timeout_sec, max_lines);
        return Err("移动端暂不支持本机运行代码块".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let lang = language.trim().to_ascii_lowercase();
        let timeout = Duration::from_secs(timeout_sec.unwrap_or(10).clamp(1, 60));
        let line_cap = max_lines.unwrap_or(200).clamp(10, 2000);
        const MAX_STREAM_BYTES: usize = 128 * 1024;

        let (ext, candidates): (&str, Vec<(&str, Vec<&str>)>) = match lang.as_str() {
            "python" | "py" | "python3" => {
                #[cfg(target_os = "windows")]
                let c = vec![("python", vec![]), ("py", vec!["-3"]), ("python3", vec![])];
                #[cfg(not(target_os = "windows"))]
                let c = vec![("python3", vec![]), ("python", vec![])];
                ("py", c)
            }
            "javascript" | "js" | "mjs" | "node" => ("mjs", vec![("node", vec![])]),
            "typescript" | "ts" => (
                "ts",
                vec![
                    ("node", vec!["--experimental-strip-types"]),
                    ("tsx", vec![]),
                    ("ts-node", vec![]),
                ],
            ),
            "bash" | "sh" | "shell" | "zsh" => {
                #[cfg(target_os = "windows")]
                let c = vec![("bash", vec![]), ("sh", vec![])];
                #[cfg(not(target_os = "windows"))]
                let c = vec![("bash", vec![]), ("sh", vec![])];
                ("sh", c)
            }
            "powershell" | "ps1" | "pwsh" => (
                "ps1",
                vec![
                    ("pwsh", vec!["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]),
                    ("powershell", vec!["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]),
                ],
            ),
            "cmd" | "bat" => ("bat", vec![("cmd", vec!["/C"])]),
            "ruby" | "rb" => ("rb", vec![("ruby", vec![])]),
            "go" | "golang" => ("go", vec![("go", vec!["run"])]),
            "php" => ("php", vec![("php", vec![])]),
            "lua" => ("lua", vec![("lua", vec![])]),
            other => {
                return Err(format!(
                    "暂不支持运行语言「{other}」（支持：python / javascript / typescript / bash / powershell / cmd / ruby / go / php / lua）"
                ));
            }
        };

        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let script_path = std::env::temp_dir().join(format!(
            "solomd_run_{}_{}.{}",
            std::process::id(),
            nonce,
            ext
        ));
        fs::write(&script_path, code.as_bytes())
            .map_err(|e| format!("写入临时脚本失败: {e}"))?;
        let _guard = TempScriptGuard(script_path.clone());

        let cwd = workspace
            .map(PathBuf::from)
            .filter(|p| p.is_dir());

        let start = Instant::now();
        let mut spawned: Option<(std::process::Child, String)> = None;
        let mut last_err = String::new();
        for (bin, prefix_args) in &candidates {
            let mut cmd = Command::new(bin);
            for arg in prefix_args {
                cmd.arg(arg);
            }
            cmd.arg(&script_path);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(ref dir) = cwd {
                cmd.current_dir(dir);
            }
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            match cmd.spawn() {
                Ok(child) => {
                    spawned = Some((child, (*bin).to_string()));
                    break;
                }
                Err(e) => {
                    last_err = format!("{bin}: {e}");
                }
            }
        }

        let Some((mut child, runtime)) = spawned else {
            let tried: Vec<&str> = candidates.iter().map(|(b, _)| *b).collect();
            return Err(format!(
                "未在系统 PATH 中找到可用运行时（已尝试：{}；错误：{}）",
                tried.join(" / "),
                last_err
            ));
        };

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let out_handle = std::thread::spawn(move || {
            stdout_pipe
                .map(|r| read_capped_stream(r, MAX_STREAM_BYTES))
                .unwrap_or_else(|| (String::new(), false))
        });
        let err_handle = std::thread::spawn(move || {
            stderr_pipe
                .map(|r| read_capped_stream(r, MAX_STREAM_BYTES))
                .unwrap_or_else(|| (String::new(), false))
        });

        let mut timed_out = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {
                    if start.elapsed() >= timeout {
                        timed_out = true;
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break None,
            }
        };

        let (raw_stdout, out_capped) = out_handle.join().unwrap_or_else(|_| (String::new(), false));
        let (raw_stderr, err_capped) = err_handle.join().unwrap_or_else(|_| (String::new(), false));
        let (stdout, out_trunc) = truncate_output_lines(&raw_stdout, line_cap);
        let (stderr, err_trunc) = truncate_output_lines(&raw_stderr, line_cap);

        Ok(CodeRunResult {
            stdout,
            stderr,
            exit_code,
            timed_out,
            truncated: out_capped || err_capped || out_trunc || err_trunc,
            duration_ms: start.elapsed().as_millis() as u64,
            runtime,
        })
    }
}

#[tauri::command]
pub async fn run_code_block(
    language: String,
    code: String,
    workspace: Option<String>,
    timeout_sec: Option<u64>,
    max_lines: Option<usize>,
) -> Result<CodeRunResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_code_block_inner(&language, &code, workspace.as_deref(), timeout_sec, max_lines)
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

/// #794 — Request item for consolidating a note's external or temp-dir images
/// into the note's configured attachments folder.
#[derive(Debug, Clone, Deserialize)]
pub struct ConsolidateImageItem {
    pub source_path: String,
    pub target_dir: String,
    pub preferred_name: String,
    /// When `true` AND `source_path` is inside the OS temp directory, the source
    /// file is removed after a verified copy. Files outside the OS temp dir are
    /// always copied (never deleted) to protect user originals.
    #[serde(default)]
    pub move_source: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsolidateImageResultItem {
    pub source_path: String,
    pub final_name: String,
    pub final_path: String,
    pub moved: bool,
    pub reused: bool,
    pub skipped_missing: bool,
}

fn is_path_inside_os_temp(path: &Path) -> bool {
    let temp_root = std::env::temp_dir();
    let canon_temp = std::fs::canonicalize(&temp_root).unwrap_or(temp_root);
    let canon_path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canon_path.starts_with(&canon_temp)
}

fn sanitize_asset_filename(name: &str) -> String {
    let leaf = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("image.png");
    let cleaned: String = leaf
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "image.png".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn consolidate_note_images_inner(
    items: Vec<ConsolidateImageItem>,
) -> Result<Vec<ConsolidateImageResultItem>, String> {
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        let src = PathBuf::from(item.source_path.trim());
        if !src.is_file() {
            results.push(ConsolidateImageResultItem {
                source_path: item.source_path,
                final_name: String::new(),
                final_path: String::new(),
                moved: false,
                reused: false,
                skipped_missing: true,
            });
            continue;
        }
        let target_dir = PathBuf::from(item.target_dir.trim());
        if target_dir.as_os_str().is_empty() {
            return Err("Target attachments directory is empty".into());
        }
        fs::create_dir_all(&target_dir)
            .map_err(|e| format!("Failed to create attachments dir {}: {e}", target_dir.display()))?;

        let safe_name = sanitize_asset_filename(&item.preferred_name);
        let src_bytes = fs::read(&src)
            .map_err(|e| format!("Failed to read source image {}: {e}", src.display()))?;

        // Check if source is already inside target_dir (same canonical path)
        let canon_src = fs::canonicalize(&src).ok();
        let canon_target_dir = fs::canonicalize(&target_dir).ok();
        if let (Some(cs), Some(ctd)) = (&canon_src, &canon_target_dir) {
            if cs.parent() == Some(ctd.as_path()) {
                let existing_name = cs
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&safe_name)
                    .to_string();
                results.push(ConsolidateImageResultItem {
                    source_path: item.source_path,
                    final_name: existing_name,
                    final_path: cs.to_string_lossy().into_owned(),
                    moved: false,
                    reused: true,
                    skipped_missing: false,
                });
                continue;
            }
        }

        // Deduplicate filename: reuse if identical bytes exist; otherwise suffix `-1`, `-2`, …
        let (stem, ext) = match safe_name.rfind('.') {
            Some(dot) if dot > 0 => (&safe_name[..dot], &safe_name[dot..]),
            _ => (safe_name.as_str(), ""),
        };
        let mut final_name = safe_name.clone();
        let mut dest = target_dir.join(&final_name);
        let mut reused = false;
        let mut counter = 1usize;
        while dest.exists() {
            if let Ok(existing) = fs::read(&dest) {
                if existing == src_bytes {
                    reused = true;
                    break;
                }
            }
            final_name = format!("{stem}-{counter}{ext}");
            dest = target_dir.join(&final_name);
            counter += 1;
            if counter > 9999 {
                return Err(format!("Too many colliding files for {safe_name}"));
            }
        }

        if !reused {
            fs::write(&dest, &src_bytes)
                .map_err(|e| format!("Failed to write consolidated image {}: {e}", dest.display()))?;
        }

        let mut moved = false;
        if item.move_source && is_path_inside_os_temp(&src) {
            let dest_canon = fs::canonicalize(&dest).ok();
            if dest_canon.is_none() || dest_canon != canon_src {
                if fs::remove_file(&src).is_ok() {
                    moved = true;
                }
            }
        }

        results.push(ConsolidateImageResultItem {
            source_path: item.source_path,
            final_name,
            final_path: dest.to_string_lossy().into_owned(),
            moved,
            reused,
            skipped_missing: false,
        });
    }
    Ok(results)
}

#[tauri::command]
pub async fn consolidate_note_images(
    items: Vec<ConsolidateImageItem>,
) -> Result<Vec<ConsolidateImageResultItem>, String> {
    tauri::async_runtime::spawn_blocking(move || consolidate_note_images_inner(items))
        .await
        .map_err(|e| format!("join: {e}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetsFilePayload {
    pub path: String,
    pub content: Option<String>,
}

fn snippets_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = super::portable::app_config_dir(app.path())
        .map_err(|e| format!("resolve app config dir failed: {e}"))?;
    Ok(dir.join("snippets.json"))
}

/// Read the mirrored `snippets.json` from SoloMD's config directory (portable
/// `<exe>/data/config/snippets.json` or OS app config dir) so users can back up
/// or copy snippets directly between machines without touching WebView storage.
#[tauri::command]
pub fn read_snippets_file(app: tauri::AppHandle) -> Result<SnippetsFilePayload, String> {
    let path = snippets_file_path(&app)?;
    let content = match fs::read_to_string(&path) {
        Ok(s) => Some(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("read snippets.json failed: {e}")),
    };
    Ok(SnippetsFilePayload {
        path: path.to_string_lossy().into_owned(),
        content,
    })
}

/// Atomically mirror user snippets to `snippets.json` in SoloMD's config dir.
#[tauri::command]
pub fn write_snippets_file(app: tauri::AppHandle, content: String) -> Result<String, String> {
    let path = snippets_file_path(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create snippets config dir failed: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, content.as_bytes())
        .map_err(|e| format!("write snippets temp file failed: {e}"))?;
    if let Err(rename_err) = fs::rename(&tmp, &path) {
        fs::write(&path, content.as_bytes())
            .map_err(|e| format!("write snippets.json failed ({rename_err}): {e}"))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(path.to_string_lossy().into_owned())
}

fn script_log_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = super::portable::app_config_dir(app.path())
        .map_err(|e| format!("resolve app config dir failed: {e}"))?;
    Ok(dir.join("logs").join("snippet-scripts.log"))
}

fn append_script_log_to(path: &std::path::Path, line: &str) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create script log dir failed: {e}"))?;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("open script log failed: {e}"))?;
    let sanitized = line.replace(['\r', '\n'], " ");
    writeln!(file, "{sanitized}").map_err(|e| format!("append script log failed: {e}"))?;
    Ok(())
}

/// #888 — append one line to `<app_config_dir>/logs/snippet-scripts.log`
/// (backs the script snippet `api.log.file(...)` API).
#[tauri::command]
pub fn append_script_log(app: tauri::AppHandle, line: String) -> Result<String, String> {
    let path = script_log_file_path(&app)?;
    append_script_log_to(&path, &line)?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod script_log_tests {
    use super::*;

    #[test]
    fn appends_lines_and_sanitizes_newlines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("snippet-scripts.log");
        append_script_log_to(&path, "[2026-01-01 00:00:00] [INFO] hello").unwrap();
        append_script_log_to(&path, "multi\nline\r\nentry").unwrap();
        let content = fs::read_to_string(&path).unwrap();
        assert_eq!(
            content,
            "[2026-01-01 00:00:00] [INFO] hello\nmulti line  entry\n"
        );
    }
}

#[cfg(test)]
mod list_dir_times_tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn now_ms() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
    }

    #[test]
    fn times_only_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "a").unwrap();
        let p = dir.path().to_string_lossy().to_string();

        let plain = list_dir_with(p.clone(), false, false).unwrap();
        assert_eq!(plain.len(), 1);
        assert!(plain[0].modified.is_none() && plain[0].created.is_none());

        let timed = list_dir_with(p, false, true).unwrap();
        let m = timed[0].modified.expect("modified");
        let c = timed[0].created.expect("created (or modified fallback)");
        let now = now_ms();
        assert!(m <= now + 1_000 && now - m < 60_000, "modified {m} vs now {now}");
        assert!(c <= now + 1_000 && now - c < 60_000, "created {c} vs now {now}");
    }

    #[test]
    fn modified_tracks_later_writes() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old.md");
        let new = dir.path().join("new.md");
        fs::write(&old, "o").unwrap();
        fs::write(&new, "n").unwrap();
        // Push old.md's mtime back an hour so the order can't be a tie.
        let hour_ago = SystemTime::now() - Duration::from_secs(3600);
        fs::File::options().write(true).open(&old).unwrap().set_modified(hour_ago).unwrap();
        let entries = list_dir_with(dir.path().to_string_lossy().to_string(), false, true).unwrap();
        let get = |n: &str| entries.iter().find(|e| e.name == n).unwrap().modified.unwrap();
        assert!(get("new.md") > get("old.md") + 3_000_000);
    }

    #[test]
    fn serialization_omits_absent_times() {
        let e = DirEntry { name: "x".into(), path: "/x".into(), is_dir: false, modified: None, created: None };
        let json = serde_json::to_string(&e).unwrap();
        assert!(!json.contains("modified") && !json.contains("created"), "{json}");
    }
}

#[cfg(test)]
mod encoding_round_trip_tests {
    use super::*;

    /// Write `original`, open it, save it back unchanged, and return the
    /// first read plus the bytes left on disk.
    fn round_trip(encoding: &str, original: &[u8]) -> (FileReadResult, Vec<u8>) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("f.txt");
        fs::write(&p, original).unwrap();
        let path = p.to_string_lossy().to_string();
        let read = read_file_inner(path.clone()).unwrap();
        assert_eq!(read.encoding, encoding);
        write_file_inner(path.clone(), read.content.clone(), read.encoding.clone()).unwrap();
        let reread = read_file_inner(path).unwrap();
        assert_eq!(reread.encoding, encoding);
        assert_eq!(reread.content, read.content);
        (read, fs::read(&p).unwrap())
    }

    fn utf16(text: &str, le: bool) -> Vec<u8> {
        let mut bytes = if le { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&if le { u.to_le_bytes() } else { u.to_be_bytes() });
        }
        bytes
    }

    #[test]
    fn utf16le_with_bom_round_trips() {
        let text = "UTF-16 文件\nline 2 😀";
        let bytes = utf16(text, true);
        let (read, disk) = round_trip("UTF-16LE", &bytes);
        assert!(read.had_bom);
        assert_eq!(read.content, text);
        assert_eq!(disk, bytes);
    }

    #[test]
    fn utf16be_with_bom_round_trips() {
        let text = "UTF-16 文件\nline 2 😀";
        let bytes = utf16(text, false);
        let (read, disk) = round_trip("UTF-16BE", &bytes);
        assert!(read.had_bom);
        assert_eq!(read.content, text);
        assert_eq!(disk, bytes);
    }

    #[test]
    fn gbk_round_trips() {
        let text = "这是一个中文文件，用来测试 GBK 编码的读取和保存。\n第二行内容也是中文。";
        let (bytes, _, _) = encoding_rs::GBK.encode(text);
        let (read, disk) = round_trip("GBK", &bytes);
        assert_eq!(read.content, text);
        assert_eq!(disk, bytes.as_ref());
    }

    #[test]
    fn big5_round_trips() {
        let text = "這是一個繁體中文檔案，用來測試大五碼的讀取與儲存。\n第二行內容也是繁體中文。";
        let (bytes, _, _) = encoding_rs::BIG5.encode(text);
        let (read, disk) = round_trip("Big5", &bytes);
        assert_eq!(read.content, text);
        assert_eq!(disk, bytes.as_ref());
    }
}

#[cfg(test)]
mod v523_regression_tests {
    use super::*;

    #[test]
    fn convert_image_format_encodes_webp_jpeg_and_png_with_alpha_compositing() {
        let mut rgba = image::RgbaImage::new(16, 16);
        // Top-left 8x8 block is fully transparent -> JPEG composites over white;
        // bottom-right 8x8 block is opaque red (aligned to 8x8 DCT blocks).
        for y in 8..16 {
            for x in 8..16 {
                rgba.put_pixel(x, y, image::Rgba([255, 0, 0, 255]));
            }
        }
        let mut png_src = Vec::new();
        image::DynamicImage::ImageRgba8(rgba)
            .write_to(&mut std::io::Cursor::new(&mut png_src), image::ImageFormat::Png)
            .unwrap();

        let webp = convert_image_format_inner(&png_src, "webp", None).unwrap();
        assert_eq!(&webp[0..4], b"RIFF");
        assert_eq!(&webp[8..12], b"WEBP");

        let jpg = convert_image_format_inner(&png_src, "jpg", Some(95)).unwrap();
        assert_eq!(&jpg[0..2], &[0xFF, 0xD8]);
        let decoded_jpg = image::load_from_memory(&jpg).unwrap().to_rgb8();
        let top_left = decoded_jpg.get_pixel(0, 0);
        assert!(top_left[0] > 245 && top_left[1] > 245 && top_left[2] > 245);
        let bottom_right = decoded_jpg.get_pixel(12, 12);
        assert!(bottom_right[0] > 240 && bottom_right[1] < 20 && bottom_right[2] < 20);

        let png_out = convert_image_format_inner(&png_src, "png", None).unwrap();
        assert_eq!(&png_out[0..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    }

    #[test]
    fn inject_pdf_outlines_lopdf_builds_hierarchical_utf16be_bookmarks() {
        use lopdf::{dictionary, Document, Object};
        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("book.pdf");

        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let page1_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        let page2_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![page1_id.into(), page2_id.into()],
                "Count" => 2,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        doc.save(&pdf_path).unwrap();

        let items = vec![
            (1u8, "1 第一章 概览".to_string(), 1usize, 0.0f64),
            (2u8, "1.1 子节 Architecture".to_string(), 2usize, 0.5f64),
            (1u8, "2 第二章 总结".to_string(), 2usize, 0.8f64),
        ];
        let path_str = pdf_path.to_string_lossy().to_string();
        inject_pdf_outlines_lopdf(&path_str, &items, Some((42.52, 42.52, 42.52, 42.52))).unwrap();

        let reloaded = Document::load(&pdf_path).unwrap();
        let catalog = reloaded.catalog().unwrap();
        let outlines_id = catalog.get(b"Outlines").unwrap().as_reference().unwrap();
        // #773 — Catalog must declare /PageMode /UseOutlines so viewers auto-open bookmarks
        assert_eq!(
            catalog.get(b"PageMode").unwrap().as_name().unwrap(),
            b"UseOutlines"
        );
        let outlines_dict = reloaded.get_dictionary(outlines_id).unwrap();
        assert_eq!(outlines_dict.get(b"Count").unwrap().as_i64().unwrap(), 3);
        let first_id = outlines_dict.get(b"First").unwrap().as_reference().unwrap();
        let first_dict = reloaded.get_dictionary(first_id).unwrap();
        // First chapter has 1 child ("1.1 子节 Architecture")
        assert_eq!(first_dict.get(b"Count").unwrap().as_i64().unwrap(), 1);
        assert!(first_dict.get(b"First").is_ok());
        assert!(first_dict.get(b"Next").is_ok());
        // #625 — Dest must carry an explicit numeric Y coordinate (not Null)
        let dest = first_dict.get(b"Dest").unwrap().as_array().unwrap();
        let top_y = dest[3].as_float().expect("bookmark /XYZ top Y must be numeric");
        assert!(top_y > 700.0 && top_y <= 842.0);
        let child_id = first_dict.get(b"First").unwrap().as_reference().unwrap();
        let child_dest = reloaded.get_dictionary(child_id).unwrap().get(b"Dest").unwrap().as_array().unwrap();
        let child_y = child_dest[3].as_float().expect("child bookmark /XYZ top Y must be numeric");
        assert!(child_y < top_y, "mid-page heading must have lower PDF Y than top-of-page heading");
    }

    #[test]
    fn set_pdf_title_lopdf_writes_utf16be_document_title() {
        use lopdf::{dictionary, Document};

        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("title.pdf");

        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        doc.objects.insert(
            pages_id,
            lopdf::Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![page_id.into()],
                "Count" => 1,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        doc.save(&pdf_path).unwrap();

        let path_str = pdf_path.to_string_lossy().to_string();
        set_pdf_title_lopdf(&path_str, "我的书卷 Title").unwrap();

        let reloaded = Document::load(&pdf_path).unwrap();
        let info_id = reloaded.trailer.get(b"Info").unwrap().as_reference().unwrap();
        let info = reloaded.get_dictionary(info_id).unwrap();
        let raw = info.get(b"Title").unwrap().as_str().unwrap();
        assert_eq!(&raw[..2], &[0xFE, 0xFF]);
        let units: Vec<u16> = raw[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), "我的书卷 Title");
    }

    #[test]
    fn issue_768_textpack_edit_repack_and_reextract_persists_markdown_and_assets() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("0909（实盘验证）_笔记.textpack");
        let src_asset = dir.path().join("chart.png");
        let fake_png = b"\x89PNG\r\n\x1a\nFAKE_IMAGE_DATA_768";
        fs::write(&src_asset, fake_png).unwrap();

        // 1. Initial archive creation
        repack_textpack_inner(
            &archive.to_string_lossy(),
            "# 初始标题\n\n![图1](assets/chart.png)\n",
            &[("chart.png".to_string(), src_asset.to_string_lossy().to_string())],
        )
        .unwrap();

        // 2. Extract to temp workdir (simulating openPath on .textpack)
        let work1 = dir.path().join("work1");
        let md1 = extract_textpack_inner(
            &archive.to_string_lossy(),
            &work1.to_string_lossy(),
            "0909（实盘验证）_笔记",
        )
        .unwrap();
        assert!(fs::read_to_string(&md1).unwrap().contains("初始标题"));
        assert_eq!(fs::read(work1.join("assets/chart.png")).unwrap(), fake_png);

        // 3. Edit & repack back to the SAME .textpack archive
        let updated_md = "# 实盘验证更新\n\n新增记录内容\n\n![图1](assets/chart.png)\n";
        repack_textpack_inner(
            &archive.to_string_lossy(),
            updated_md,
            &[(
                "chart.png".to_string(),
                work1.join("assets/chart.png").to_string_lossy().to_string(),
            )],
        )
        .unwrap();

        // 4. Re-extract into a fresh workdir (simulating close + reopen)
        let work2 = dir.path().join("work2");
        let md2 = extract_textpack_inner(
            &archive.to_string_lossy(),
            &work2.to_string_lossy(),
            "0909（实盘验证）_笔记",
        )
        .unwrap();
        let reopened = fs::read_to_string(&md2).unwrap();
        assert!(reopened.contains("实盘验证更新"));
        assert!(reopened.contains("新增记录内容"));
        assert_eq!(fs::read(work2.join("assets/chart.png")).unwrap(), fake_png);
    }

    #[test]
    fn issue_628_rename_cjk_folder_does_not_panic_on_utf8_boundary() {
        // Exact folder name from issue #628 where s.len() - ".md".len() landed
        // inside the 3-byte UTF-8 character '部' (bytes 28..31).
        assert_eq!(strip_markdown_ext("第8篇：打包、安全与部署"), "第8篇：打包、安全与部署");
        assert_eq!(strip_markdown_ext("笔记.MD"), "笔记");

        let dir = tempfile::tempdir().unwrap();
        let old_folder = dir.path().join("第8篇：打包、安全与部署");
        let new_folder = dir.path().join("第9篇：打包、安全与部署");
        fs::create_dir_all(&old_folder).unwrap();
        fs::write(old_folder.join("note.md"), "# Hello\n").unwrap();
        fs::write(dir.path().join("index.md"), "[link](./第8篇：打包、安全与部署/note.md)\n").unwrap();

        let updated = fs_rename_with_workspace(
            old_folder.to_string_lossy().to_string(),
            new_folder.to_string_lossy().to_string(),
            Some(dir.path().to_string_lossy().to_string()),
            true,
        )
        .expect("renaming CJK folder must succeed without panicking");

        assert!(!old_folder.exists());
        assert!(new_folder.is_dir());
        assert_eq!(updated.len(), 1);
        let index = fs::read_to_string(dir.path().join("index.md")).unwrap();
        assert!(index.contains("第9篇：打包、安全与部署/note.md"));
    }

    #[test]
    fn issue_724_cleanup_temp_dir_scoped_to_solomd_textpack_root() {
        let root = std::env::temp_dir().join("solomd-textpack");
        let work = root.join(format!("unit-test-{}", std::process::id()));
        fs::create_dir_all(work.join("assets")).unwrap();
        fs::write(work.join("note.md"), "# temp\n").unwrap();

        // Refuses the root folder itself and any directory outside it.
        assert!(cleanup_temp_dir_inner(root.to_string_lossy().to_string()).is_err());
        let outside = tempfile::tempdir().unwrap();
        assert!(cleanup_temp_dir_inner(outside.path().to_string_lossy().to_string()).is_err());
        assert!(outside.path().exists());

        // Permanently removes a valid child directory under <temp>/solomd-textpack.
        cleanup_temp_dir_inner(work.to_string_lossy().to_string()).unwrap();
        assert!(!work.exists());
        // Idempotent when already removed.
        cleanup_temp_dir_inner(work.to_string_lossy().to_string()).unwrap();
    }

    #[test]
    fn issue_735_chunked_binary_write_and_header_decode() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("中文目录").join("large export.docx");
        let path_str = target.to_string_lossy().to_string();

        // Percent-decoding UTF-8 header paths (spaces + CJK)
        let encoded = "C%3A%2FUsers%2F%E6%B5%8B%E8%AF%95%2Fdoc%201.docx";
        assert_eq!(
            percent_decode_header(encoded).unwrap(),
            "C:/Users/测试/doc 1.docx"
        );

        // Multi-chunk write: first chunk creates/truncates, subsequent chunks append
        write_binary_file_chunk_inner(&path_str, b"PK\x03\x04chunk1", false).unwrap();
        write_binary_file_chunk_inner(&path_str, b"-chunk2", true).unwrap();
        write_binary_file_chunk_inner(&path_str, b"-chunk3", true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04chunk1-chunk2-chunk3");

        // Re-writing with append=false truncates cleanly
        write_binary_file_chunk_inner(&path_str, b"fresh", false).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"fresh");
    }

    #[test]
    fn issue_735_extract_textpack_streams_markdown_and_assets_without_traversal() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let dir = tempfile::tempdir().unwrap();
        let archive_path = dir.path().join("big-bundle.textpack");
        {
            let file = fs::File::create(&archive_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zip.start_file("info.json", opts).unwrap();
            zip.write_all(br#"{"version":2,"type":"net.daringfireball.markdown"}"#)
                .unwrap();
            zip.start_file("text.markdown", opts).unwrap();
            zip.write_all(b"# Big Note\n\n![](./assets/photo.png)\n<img src=\"./assets/pic.jpg\" />\n")
                .unwrap();
            zip.start_file("assets/photo.png", opts).unwrap();
            zip.write_all(b"\x89PNG\r\n\x1a\nFAKEPNG").unwrap();
            zip.start_file("assets/pic.jpg", opts).unwrap();
            zip.write_all(b"\xff\xd8\xffFAKEJPG").unwrap();
            zip.finish().unwrap();
        }

        let work_dir = dir.path().join("out");
        let md_path = extract_textpack_inner(
            &archive_path.to_string_lossy(),
            &work_dir.to_string_lossy(),
            "big-bundle",
        )
        .unwrap();
        let md = fs::read_to_string(&md_path).unwrap();
        assert!(md.contains("![](assets/photo.png)"));
        assert!(md.contains("<img src=\"assets/pic.jpg\" />"));
        assert_eq!(
            fs::read(work_dir.join("assets").join("photo.png")).unwrap(),
            b"\x89PNG\r\n\x1a\nFAKEPNG"
        );
        assert_eq!(
            fs::read(work_dir.join("assets").join("pic.jpg")).unwrap(),
            b"\xff\xd8\xffFAKEJPG"
        );
    }

    #[test]
    fn issue_740_windows_portable_detection_and_zip_extraction() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let dir = tempfile::tempdir().unwrap();
        // 1. Portable folder with `data/` directory is always detected as portable
        let portable_dir = dir.path().join("MyPortable");
        fs::create_dir_all(portable_dir.join("data")).unwrap();
        let exe = portable_dir.join("SoloMD.exe");
        fs::write(&exe, b"old").unwrap();
        assert!(is_windows_portable_install(
            &exe,
            Some(r"C:\Program Files"),
            Some(r"C:\Program Files (x86)"),
            Some(r"C:\Users\u\AppData\Local"),
        ));

        // 2. MSI under Program Files & NSIS under LocalAppData\SoloMD are NOT portable
        assert!(!is_windows_portable_install(
            Path::new(r"C:\Program Files\SoloMD\SoloMD.exe"),
            Some(r"C:\Program Files"),
            Some(r"C:\Program Files (x86)"),
            Some(r"C:\Users\u\AppData\Local"),
        ));
        assert!(!is_windows_portable_install(
            Path::new(r"C:\Users\u\AppData\Local\SoloMD\SoloMD.exe"),
            Some(r"C:\Program Files"),
            Some(r"C:\Program Files (x86)"),
            Some(r"C:\Users\u\AppData\Local"),
        ));

        // 3. Asset name switches to -portable.zip when portable_win is true on Windows
        #[cfg(target_os = "windows")]
        {
            let p_name = installer_asset_name("5.4.7", true).unwrap();
            assert!(p_name.ends_with("-portable.zip"), "got {p_name}");
            let m_name = installer_asset_name("5.4.7", false).unwrap();
            assert!(m_name.ends_with(".msi"), "got {m_name}");
        }

        // 4. Zip extraction stages SoloMD.exe & solomd-mcp.exe and ignores any data/ entry
        let zip_path = dir.path().join("SoloMD_5.4.7_x64-portable.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zip.start_file("SoloMD.exe", opts).unwrap();
            zip.write_all(b"NEW_EXE_BYTES").unwrap();
            zip.start_file("solomd-mcp.exe", opts).unwrap();
            zip.write_all(b"NEW_MCP_BYTES").unwrap();
            zip.start_file("data/evil.txt", opts).unwrap();
            zip.write_all(b"SHOULD_NOT_EXTRACT").unwrap();
            zip.finish().unwrap();
        }
        let stage = dir.path().join("stage");
        let staged_exe = extract_portable_zip_to_stage(&zip_path, &stage).unwrap();
        assert_eq!(fs::read(&staged_exe).unwrap(), b"NEW_EXE_BYTES");
        assert_eq!(fs::read(stage.join("solomd-mcp.exe")).unwrap(), b"NEW_MCP_BYTES");
        assert!(!stage.join("data").exists());
    }

    #[test]
    fn atomic_write_preserves_original_on_failure_and_protects_lnk() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        let original = "# Important Note\n\nDo not lose this content.\n";
        write_file_inner(
            note.to_string_lossy().into_owned(),
            original.to_string(),
            "UTF-8".to_string(),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), original);

        // No leftover temp save files after a clean atomic write.
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".solomd-save-"))
            .collect();
        assert!(leftover_tmps.is_empty(), "temp file should be cleaned up");

        // Read-only file: save returns Err and original bytes remain completely intact (never truncated to 0).
        let mut perms = fs::metadata(&note).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&note, perms).unwrap();
        let err = write_file_inner(
            note.to_string_lossy().into_owned(),
            "overwritten".to_string(),
            "UTF-8".to_string(),
        );
        assert!(err.is_err(), "read-only file must fail save");
        assert_eq!(
            fs::read_to_string(&note).unwrap(),
            original,
            "failed save must never truncate or empty original file"
        );
        let mut restore = fs::metadata(&note).unwrap().permissions();
        restore.set_readonly(false);
        fs::set_permissions(&note, restore).unwrap();

        // `.lnk` shortcut file: write_file_inner refuses to overwrite shortcut binary.
        let shortcut = dir.path().join("note.md.lnk");
        let lnk_bytes = b"L\x00\x00\x00fake-shortcut-payload";
        fs::write(&shortcut, lnk_bytes).unwrap();
        let lnk_err = write_file_inner(
            shortcut.to_string_lossy().into_owned(),
            "# oops".to_string(),
            "UTF-8".to_string(),
        );
        assert!(lnk_err.is_err(), "must refuse overwriting .lnk shortcut");
        assert_eq!(fs::read(&shortcut).unwrap(), lnk_bytes);
    }

    #[test]
    fn issue_789_linux_installer_asset_names_match_release_packaging() {
        assert_eq!(
            linux_installer_asset_name("5.4.12", false, LinuxPackageKind::Deb),
            "SoloMD_5.4.12_amd64.deb"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", true, LinuxPackageKind::Deb),
            "SoloMD_5.4.12_arm64.deb"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", false, LinuxPackageKind::Rpm),
            "SoloMD-5.4.12-1.x86_64.rpm"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", true, LinuxPackageKind::Rpm),
            "SoloMD-5.4.12-1.aarch64.rpm"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", false, LinuxPackageKind::Flatpak),
            "SoloMD_5.4.12_x86_64.flatpak"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", true, LinuxPackageKind::Flatpak),
            "SoloMD_5.4.12_aarch64.flatpak"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", false, LinuxPackageKind::AppImage),
            "SoloMD_5.4.12_amd64.AppImage"
        );
        assert_eq!(
            linux_installer_asset_name("5.4.12", true, LinuxPackageKind::AppImage),
            "SoloMD_5.4.12_aarch64.AppImage"
        );
    }

    #[test]
    fn discussion_816_windows_msi_and_portable_update_scripts_support_auto_relaunch_toggle() {
        let msi_on = build_windows_msi_update_script(
            4242,
            r"C:\Users\张三\AppData\Local\Temp\SoloMD_5.5.3_x64.msi",
            r"D:\软件\solomd\已安装\SoloMD.exe",
            true,
        );
        assert!(msi_on.contains("Wait-Process -Id 4242"));
        assert!(msi_on.contains(r"$msi = 'C:\Users\张三\AppData\Local\Temp\SoloMD_5.5.3_x64.msi'"));
        assert!(msi_on.contains(r"$targetExe = 'D:\软件\solomd\已安装\SoloMD.exe'"));
        assert!(msi_on.contains("Start-Process -FilePath 'msiexec.exe'"));
        // #896 — elevated + visible passive UI + verbose log + logged exit code
        assert!(msi_on.contains("-Verb RunAs"));
        assert!(msi_on.contains("/passive"));
        assert!(msi_on.contains("/L*v"));
        assert!(msi_on.contains("$p.ExitCode"));
        assert!(msi_on.contains("solomd-update.log"));
        assert!(msi_on.contains("Write-UpdateLog ('result=' + $exitCode)"));
        assert!(msi_on.contains("Start-SoloMD"));
        assert!(msi_on.contains("solomd-update-ready-4242.txt"));
        assert!(msi_on.contains(r"HKLM:\Software\zhitong\SoloMD"));
        assert!(msi_on.contains(r"SoloMD\SoloMD.exe"));
        assert!(msi_on.contains("Test-Path -LiteralPath $cand -PathType Leaf"));
        assert!(msi_on.contains("Get-Process -Name 'SoloMD'"));
        assert!(msi_on.contains("-WorkingDirectory $candDir"));
        assert!(msi_on.contains("Start-Process -FilePath 'explorer.exe'"));
        // HKLM InstallDir must be prioritized before stale $targetExe (#826)
        assert!(
            msi_on.find(r"HKLM:\Software\zhitong\SoloMD").unwrap()
                < msi_on.find("$candidates += $targetExe").unwrap()
        );

        let wxs = include_str!("../wix/main.wxs");
        assert!(wxs.contains(r#""[WindowsFolder]explorer.exe" "[!Path]""#));
        assert!(wxs.contains("AUTOLAUNCHAPP AND NOT REMOVE"));

        // EncodedCommand round-trips Chinese paths cleanly via UTF-16LE Base64
        let encoded = encode_windows_powershell_script(&msi_on);
        use base64::Engine as _;
        let decoded_bytes = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .unwrap();
        let utf16_units: Vec<u16> = decoded_bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let decoded = String::from_utf16(&utf16_units).unwrap();
        assert_eq!(decoded, msi_on);

        let msi_off = build_windows_msi_update_script(
            4242,
            r"C:\Temp\SoloMD_5.5.3_x64.msi",
            r"D:\软件\solomd\已安装\SoloMD.exe",
            false,
        );
        assert!(!msi_off.contains("Start-SoloMD"));
        assert!(msi_off.contains("Start-Process -FilePath 'msiexec.exe'"));
        assert!(msi_off.contains("-Verb RunAs"));

        let port_on = build_windows_portable_update_script(
            9001,
            r"C:\Users\张三\Temp\stage",
            r"D:\软件\SoloMD 便携版",
            r"D:\软件\SoloMD 便携版\SoloMD.exe",
            r"C:\Users\张三\Temp\SoloMD.zip",
            true,
        );
        assert!(port_on.contains("Wait-Process -Id 9001"));
        assert!(port_on.contains(r"$targetExe = 'D:\软件\SoloMD 便携版\SoloMD.exe'"));
        assert!(port_on.contains("Copy-Item -LiteralPath $srcExe -Destination $targetExe -Force"));
        assert!(port_on.contains("Start-Process -FilePath $targetExe"));

        let port_off = build_windows_portable_update_script(
            9001,
            r"C:\Temp\stage",
            r"D:\SoloMD",
            r"D:\SoloMD\SoloMD.exe",
            r"C:\Temp\SoloMD.zip",
            false,
        );
        assert!(!port_off.contains("Start-Process -FilePath $targetExe"));

        // Regression: generated PowerShell scripts must never contain stray Rust
        // format! double-braces (`{{` / `}}`) — previously `${{env:ProgramFiles(x86)}}`
        // inside the plain `relaunch_fn` string caused a PowerShell parse error on
        // startup so the MSI helper never wrote its ready file and the UI fell back
        // to opening the Gitee/GitHub release webpage after downloading the MSI.
        let msi_on = build_windows_msi_update_script(
            9001,
            r"C:\Users\张三\AppData\Local\Temp\SoloMD_5.6.3_x64_en-US.msi",
            r"C:\Program Files\SoloMD\SoloMD.exe",
            true,
        );
        let msi_off = build_windows_msi_update_script(
            9001,
            r"C:\Temp\SoloMD_5.6.3_x64_en-US.msi",
            r"C:\Program Files\SoloMD\SoloMD.exe",
            false,
        );
        for (label, script) in [
            ("msi_on", &msi_on),
            ("msi_off", &msi_off),
            ("port_on", &port_on),
            ("port_off", &port_off),
        ] {
            assert!(
                !script.contains("{{") && !script.contains("}}"),
                "{label} contains unescaped double braces that break PowerShell parsing:\n{script}"
            );
        }
        assert!(msi_on.contains("${env:ProgramFiles(x86)}"));

        #[cfg(target_os = "windows")]
        {
            // Actually parse every generated script with PowerShell's AST parser
            // so syntax errors are caught deterministically at test time.
            for (label, script) in [
                ("msi_on", &msi_on),
                ("msi_off", &msi_off),
                ("port_on", &port_on),
                ("port_off", &port_off),
            ] {
                let encoded = encode_windows_powershell_script(script);
                let check_cmd = format!(
                    "$src = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('{encoded}')); \
                     $errs = $null; \
                     [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$errs) | Out-Null; \
                     if ($errs.Count -gt 0) {{ $errs | ForEach-Object {{ Write-Error $_.Message }}; exit 1 }}"
                );
                let out = std::process::Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &check_cmd])
                    .output()
                    .expect("powershell.exe should run parser check");
                assert!(
                    out.status.success(),
                    "{label} failed PowerShell AST parse: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
        }

        // #896 — outcome log parsing surfaces failure/cancel/success to the UI.
        let failed = parse_update_outcome(
            "[2026-12-17 10:00:00] update helper started (pid=1, msi=C:\\Users\\张三\\AppData\\Local\\Temp\\SoloMD_5.6.1_x64_en-US.msi)\r\n[2026-12-17 10:00:05] msiexec finished with exit code 1603 (log: C:\\Temp\\msi.log)\r\n[2026-12-17 10:00:05] result=1603\r\n",
        )
        .unwrap();
        assert_eq!(failed.status, "failed");
        assert_eq!(failed.exit_code, 1603);
        assert_eq!(failed.version.as_deref(), Some("5.6.1"));
        assert!(failed.detail.unwrap().contains("exit code 1603"));
        let cancelled = parse_update_outcome("result=1223\n").unwrap();
        assert_eq!(cancelled.status, "cancelled");
        let success = parse_update_outcome("result=3010\n").unwrap();
        assert_eq!(success.status, "success");
        assert!(parse_update_outcome("update helper started\n").is_none());
        let tmp = tempfile::tempdir().unwrap();
        let log_path = tmp.path().join("solomd-update.log");
        std::fs::write(&log_path, "result=1603\n").unwrap();
        assert_eq!(take_update_outcome_at(&log_path).unwrap().status, "failed");
        assert!(!log_path.exists(), "consumed outcome log must be removed");

        // Curly apostrophe in path falls back to Base64 UTF-8 expression safely
        let curly = ps_string_expr("D:\\User\u{2019}s Notes\\SoloMD.exe");
        assert!(curly.contains("FromBase64String"));
    }

    #[test]
    fn custom_directory_windows_msi_is_not_misdetected_as_portable() {
        let dir = tempfile::tempdir().unwrap();

        // 1. Custom Chinese MSI directory without `data/` or portable README -> NOT portable
        let custom_msi = dir.path().join("软件").join("solomd").join("已安装");
        fs::create_dir_all(&custom_msi).unwrap();
        let custom_exe = custom_msi.join("SoloMD.exe");
        fs::write(&custom_exe, b"exe").unwrap();
        assert!(
            !is_windows_portable_install(
                &custom_exe,
                Some(r"C:\Program Files"),
                Some(r"C:\Program Files (x86)"),
                Some(r"C:\Users\u\AppData\Local"),
            ),
            "custom-path MSI install without portable markers must NOT be treated as portable"
        );

        // 2. #896 — A portable README (official portable ZIP unpacked into a
        // folder that still has a stale registered InstallDir from an older
        // MSI) must be classified as portable, so the in-app updater swaps the
        // portable files in place instead of running msiexec.
        let portable_with_stale_registry = dir.path().join("CustomDirWithPortableReadme");
        fs::create_dir_all(&portable_with_stale_registry).unwrap();
        let stale_reg_exe = portable_with_stale_registry.join("SoloMD.exe");
        fs::write(&stale_reg_exe, b"exe").unwrap();
        fs::write(
            portable_with_stale_registry.join("README.txt"),
            "SoloMD 5.5.3 — portable build (x64)",
        )
        .unwrap();
        assert!(
            is_windows_portable_install_with_registry(
                &stale_reg_exe,
                Some(r"C:\Program Files"),
                Some(r"C:\Program Files (x86)"),
                Some(r"C:\Users\u\AppData\Local"),
                &[portable_with_stale_registry.to_string_lossy().into_owned()],
            ),
            "portable README must win over a stale registered InstallDir (#896)"
        );
        // 2b. An installed MSI directory without portable markers stays MSI.
        assert!(
            !is_windows_portable_install_with_registry(
                &custom_exe,
                Some(r"C:\Program Files"),
                Some(r"C:\Program Files (x86)"),
                Some(r"C:\Users\u\AppData\Local"),
                &[custom_msi.to_string_lossy().into_owned()],
            ),
            "registered MSI InstallDir without portable markers must remain non-portable"
        );

        // 3. MSI bundled resources (`resources/dicts` or `icons/file_icon.ico`) override README.txt
        let msi_resources = dir.path().join("CustomMsiWithResources");
        fs::create_dir_all(msi_resources.join("resources").join("dicts")).unwrap();
        let res_exe = msi_resources.join("SoloMD.exe");
        fs::write(&res_exe, b"exe").unwrap();
        fs::write(
            msi_resources.join("README.txt"),
            "SoloMD 5.5.2 — portable build (x64)",
        )
        .unwrap();
        assert!(
            !is_windows_portable_install_with_registry(
                &res_exe,
                Some(r"C:\Program Files"),
                Some(r"C:\Program Files (x86)"),
                Some(r"C:\Users\u\AppData\Local"),
                &[msi_resources.to_string_lossy().into_owned()],
            ),
            "MSI bundled resources must prevent false portable classification"
        );

        // 4. Genuine portable zip (README.txt with "portable build", no MSI resources, not registered) -> portable
        let genuine_portable = dir.path().join("SoloMD_5.5.3_x64-portable");
        fs::create_dir_all(&genuine_portable).unwrap();
        let portable_exe = genuine_portable.join("SoloMD.exe");
        fs::write(&portable_exe, b"exe").unwrap();
        fs::write(
            genuine_portable.join("README.txt"),
            "SoloMD 5.5.3 — portable build (x64)\nJust run SoloMD.exe.",
        )
        .unwrap();
        assert!(
            is_windows_portable_install_with_registry(
                &portable_exe,
                Some(r"C:\Program Files"),
                Some(r"C:\Program Files (x86)"),
                Some(r"C:\Users\u\AppData\Local"),
                &[r"C:\Program Files\SoloMD".to_string()],
            ),
            "genuine portable zip with README.txt must still be detected as portable"
        );
    }

    #[test]
    fn issue_759_scan_and_cleanup_unused_assets_protects_referenced_and_notes() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("_assets")).unwrap();
        fs::create_dir_all(ws.join("sub/_assets")).unwrap();

        fs::write(ws.join("_assets/used_img.png"), b"png1").unwrap();
        fs::write(ws.join("_assets/used space.png"), b"png2").unwrap();
        fs::write(ws.join("_assets/orphan_old.png"), b"old_unused_bytes").unwrap();
        fs::write(ws.join("sub/_assets/wiki_ref.pdf"), b"pdf1").unwrap();
        fs::write(ws.join("sub/_assets/orphan_sub.zip"), b"zip_unused").unwrap();

        fs::write(
            ws.join("note.md"),
            "![a](_assets/used_img.png)\n![b](_assets/used%20space.png)\n![[wiki_ref.pdf]]\n",
        )
        .unwrap();

        let ws_str = ws.to_string_lossy().to_string();
        let scan = scan_unused_assets_inner(&ws_str).unwrap();
        assert_eq!(scan.scanned_assets, 5);
        assert_eq!(scan.scanned_notes, 1);
        let unused_rels: Vec<&str> = scan.unused.iter().map(|u| u.rel_path.as_str()).collect();
        assert_eq!(unused_rels.len(), 2);
        assert!(unused_rels.contains(&"_assets/orphan_old.png"));
        assert!(unused_rels.contains(&"sub/_assets/orphan_sub.zip"));

        // Refuse deleting note files outside `_assets/` or parent traversal paths
        let res = cleanup_unused_assets_inner(
            &ws_str,
            &[
                "note.md".into(),
                "../escape.png".into(),
                "_assets/orphan_old.png".into(),
            ],
        )
        .unwrap();
        assert_eq!(res.deleted, vec!["_assets/orphan_old.png".to_string()]);
        assert_eq!(res.failed.len(), 2);
        assert!(ws.join("note.md").exists(), "notes must never be deleted");
        assert!(!ws.join("_assets/orphan_old.png").exists());
        assert!(ws.join("_assets/used_img.png").exists());
    }

    #[test]
    fn unused_assets_upgraded_scans_per_file_obsidian_custom_and_loose_images_safely() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("guide.assets")).unwrap();
        fs::create_dir_all(ws.join("attachments")).unwrap();
        fs::create_dir_all(ws.join("assets")).unwrap();
        fs::create_dir_all(ws.join("my_uploads/note1")).unwrap();

        // per-file *.assets/
        fs::write(ws.join("guide.assets/used_perfile.png"), b"pf1").unwrap();
        fs::write(ws.join("guide.assets/orphan_perfile.webp"), b"pf2").unwrap();
        // Obsidian common dirs (`attachments/`, `assets/`) — note & code files inside must NEVER be flagged!
        fs::write(ws.join("attachments/win_used.png"), b"att1").unwrap();
        fs::write(ws.join("attachments/orphan_att.jpg"), b"att2").unwrap();
        fs::write(ws.join("assets/keep_note.md"), "# Keep me\n").unwrap();
        fs::write(ws.join("assets/script.js"), "console.log('keep');\n").unwrap();
        // Custom template folder `./my_uploads/${filename}/`
        fs::write(ws.join("my_uploads/note1/orphan_custom.png"), b"cust1").unwrap();
        // Loose images sitting next to markdown notes
        fs::write(ws.join("loose_used.png"), b"l1").unwrap();
        fs::write(ws.join("loose_orphan.png"), b"l2").unwrap();

        fs::write(
            ws.join("guide.md"),
            "![pf](guide.assets/used_perfile.png)\n![w](attachments\\win_used.png)\n![l](./loose_used.png)\n",
        )
        .unwrap();

        let ws_str = ws.to_string_lossy().to_string();
        let extra = vec!["./my_uploads/${filename}/".to_string()];

        // 1) Default mode (include_workspace_images = false): scans *.assets, attachments, custom dir, NOT loose images
        let scan_default = scan_unused_assets_with_options(&ws_str, &extra, false).unwrap();
        let rels_default: Vec<&str> = scan_default
            .unused
            .iter()
            .map(|u| u.rel_path.as_str())
            .collect();
        assert!(rels_default.contains(&"guide.assets/orphan_perfile.webp"));
        assert!(rels_default.contains(&"attachments/orphan_att.jpg"));
        assert!(rels_default.contains(&"my_uploads/note1/orphan_custom.png"));
        assert!(!rels_default.contains(&"loose_orphan.png"));
        assert!(!rels_default.contains(&"assets/keep_note.md"));
        assert!(!rels_default.contains(&"assets/script.js"));
        assert!(!rels_default.contains(&"attachments/win_used.png"));

        // 2) With include_workspace_images = true: also finds loose_orphan.png (but protects loose_used.png & notes)
        let scan_loose = scan_unused_assets_with_options(&ws_str, &extra, true).unwrap();
        let rels_loose: Vec<&str> = scan_loose
            .unused
            .iter()
            .map(|u| u.rel_path.as_str())
            .collect();
        assert!(rels_loose.contains(&"loose_orphan.png"));
        assert!(!rels_loose.contains(&"loose_used.png"));
        assert!(scan_loose.unused.iter().find(|u| u.rel_path == "loose_orphan.png").unwrap().is_image);

        // 3) Cleanup deletes approved orphans across custom/per-file/loose and still refuses notes & code files
        let cleanup = cleanup_unused_assets_with_options(
            &ws_str,
            &[
                "guide.assets/orphan_perfile.webp".into(),
                "my_uploads/note1/orphan_custom.png".into(),
                "loose_orphan.png".into(),
                "assets/keep_note.md".into(),
                "assets/script.js".into(),
            ],
            &extra,
            true,
        )
        .unwrap();
        assert_eq!(cleanup.deleted.len(), 3);
        assert_eq!(cleanup.failed.len(), 2);
        assert!(ws.join("assets/keep_note.md").exists());
        assert!(ws.join("assets/script.js").exists());
        assert!(!ws.join("loose_orphan.png").exists());
    }

    #[test]
    fn issue_751_run_code_block_executes_truncates_and_rejects_unknown_lang() {
        let err = run_code_block_inner("brainfuck", "+++", None, Some(2), Some(20));
        assert!(err.is_err());

        // Use node (always available in dev/CI) to test real execution, stdout/stderr, and truncation
        if let Ok(res) = run_code_block_inner(
            "javascript",
            "for (let i = 1; i <= 15; i++) console.log('line-' + i); console.error('warn-1');",
            None,
            Some(5),
            Some(10),
        ) {
            assert_eq!(res.exit_code, Some(0));
            assert!(!res.timed_out);
            assert!(res.truncated, "15 lines must truncate at max_lines=10");
            assert_eq!(res.stdout.lines().count(), 10);
            assert!(res.stderr.contains("warn-1"));
        }
    }

    #[test]
    fn issue_794_consolidate_note_images_moves_temp_copies_external_and_deduplicates() {
        let work_dir = tempfile::tempdir().unwrap();
        let target_dir = work_dir.path().join("mynote.assets");

        // 1) Temp image inside OS temp dir -> should be MOVED (deleted from temp)
        let temp_sub = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
        let temp_img = temp_sub.path().join("drop.png");
        fs::write(&temp_img, b"temp-png-bytes").unwrap();

        // 2) External non-temp image (simulate in work_dir, pretend move_source=true to verify safety)
        // Note: work_dir itself is inside std::env::temp_dir() when using tempfile::tempdir(),
        // so test move_source=false for external copy preservation and move_source=true for temp move!
        let ext_dir = work_dir.path().join("external");
        fs::create_dir_all(&ext_dir).unwrap();
        let ext_img = ext_dir.join("photo.png");
        fs::write(&ext_img, b"external-png-bytes").unwrap();

        // 3) Pre-existing colliding file with DIFFERENT bytes -> should suffix `-1`
        fs::create_dir_all(&target_dir).unwrap();
        fs::write(target_dir.join("photo.png"), b"other-existing-photo").unwrap();

        let results = consolidate_note_images_inner(vec![
            ConsolidateImageItem {
                source_path: temp_img.to_string_lossy().into_owned(),
                target_dir: target_dir.to_string_lossy().into_owned(),
                preferred_name: "drop.png".into(),
                move_source: true,
            },
            ConsolidateImageItem {
                source_path: ext_img.to_string_lossy().into_owned(),
                target_dir: target_dir.to_string_lossy().into_owned(),
                preferred_name: "photo.png".into(),
                move_source: false,
            },
            ConsolidateImageItem {
                source_path: work_dir.path().join("missing.png").to_string_lossy().into_owned(),
                target_dir: target_dir.to_string_lossy().into_owned(),
                preferred_name: "missing.png".into(),
                move_source: false,
            },
        ])
        .unwrap();

        assert_eq!(results.len(), 3);
        // Temp file moved
        assert_eq!(results[0].final_name, "drop.png");
        assert!(results[0].moved);
        assert!(!temp_img.exists(), "temp image should be removed after verified move");
        assert_eq!(fs::read(target_dir.join("drop.png")).unwrap(), b"temp-png-bytes");

        // External file copied & deduplicated to photo-1.png; original preserved
        assert_eq!(results[1].final_name, "photo-1.png");
        assert!(!results[1].moved);
        assert!(ext_img.exists(), "external original image must never be deleted");
        assert_eq!(fs::read(target_dir.join("photo-1.png")).unwrap(), b"external-png-bytes");

        // Missing file skipped gracefully
        assert!(results[2].skipped_missing);
    }

    #[cfg(unix)]
    #[test]
    fn issue_943_atomic_write_falls_back_when_parent_dir_denies_temp_file_creation() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sandboxed-note.md");
        fs::write(&file, b"original content longer than replacement").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        let before_ino = fs::metadata(&file).unwrap().ino();

        // Simulate macOS App Sandbox single-file grant: parent dir forbids creating
        // new sibling `.solomd-save-*.tmp` files, while the target file itself is writable.
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();

        // Verify the OS actually enforces 0o555 (root/CAP_DAC_OVERRIDE bypasses it).
        let probe = dir.path().join(".probe-ro");
        let dir_is_enforced = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .is_err();
        let _ = fs::remove_file(&probe);

        let write_shorter = atomic_write_bytes(&file, b"updated shorter");
        let mid_bytes = fs::read(&file).unwrap();
        let mid_ino = fs::metadata(&file).unwrap().ino();
        let write_empty = atomic_write_bytes(&file, b"");
        let end_bytes = fs::read(&file).unwrap();

        // Always restore directory permissions so tempfile cleanup succeeds.
        let _ = fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755));

        write_shorter.expect("overwrite must succeed when parent dir denies sibling temp creation");
        assert_eq!(mid_bytes, b"updated shorter");
        if dir_is_enforced {
            assert_eq!(
                before_ino, mid_ino,
                "in-place sandbox fallback must preserve the existing file inode"
            );
        }
        write_empty.expect("empty overwrite must truncate file via set_len(0)");
        assert_eq!(end_bytes, b"");
    }

    #[test]
    fn pdf_attachment_injection_embeds_files_and_converts_sentinel_links() {
        use lopdf::{dictionary, Dictionary, Document, Object, Stream, StringFormat};

        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("sample.pdf");
        let good_file = dir.path().join("中文附件 (1).txt");
        let big_file = dir.path().join("huge.bin");
        let good_bytes = b"Hello SoloMD PDF attachment payload!\n";
        fs::write(&good_file, good_bytes).unwrap();
        fs::write(&big_file, vec![0xABu8; 256]).unwrap();

        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let make_link = |doc: &mut Document, uri: &str, rect: [f32; 4]| {
            doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Annot", "Subtype" => "Link",
                "Rect" => rect.into_iter().map(Object::Real).collect::<Vec<_>>(),
                "A" => dictionary! { "S" => "URI", "URI" => Object::String(uri.as_bytes().to_vec(), StringFormat::Literal) },
            }))
        };
        let a0_id = make_link(&mut doc, "https://solomd-attachment.invalid/0", [72.0, 700.0, 180.0, 714.0]);
        let a1_id = make_link(&mut doc, "https://solomd-attachment.invalid/1", [72.0, 680.0, 180.0, 694.0]);
        let a2_id = make_link(&mut doc, "https://example.com", [72.0, 660.0, 180.0, 674.0]);
        let content_id = doc.add_object(Object::Stream(Stream::new(Dictionary::new(), Vec::new())));
        let page_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
            "Contents" => content_id, "Annots" => vec![a0_id.into(), a1_id.into(), a2_id.into()],
        }));
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 }));
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => pages_id }));
        doc.trailer.set("Root", catalog_id);
        doc.save(&pdf_path).unwrap();

        let outside_dir = tempfile::tempdir().unwrap();
        let outside_secret = outside_dir.path().join("secret.txt");
        fs::write(&outside_secret, b"OUTSIDE_SECRET").unwrap();

        let count = inject_pdf_attachments_lopdf_with_limits(
            &pdf_path.to_string_lossy(),
            &[
                PdfAttachmentInput { index: 0, name: "中文附件 (1).txt".into(), path: good_file.to_string_lossy().into(), mime: "text/plain".into(), fallback_url: Some("file:///tmp/good.txt".into()) },
                PdfAttachmentInput { index: 1, name: "huge.bin".into(), path: big_file.to_string_lossy().into(), mime: "application/octet-stream".into(), fallback_url: Some("file:///tmp/huge.bin".into()) },
                PdfAttachmentInput { index: 99, name: "secret.txt".into(), path: outside_secret.to_string_lossy().into(), mime: "text/plain".into(), fallback_url: Some("javascript:alert(1)".into()) },
            ],
            128,
            512,
            Some(dir.path()),
        )
        .unwrap();
        assert_eq!(count, 1);

        let loaded = Document::load(&pdf_path).unwrap();
        let cat = loaded.catalog().unwrap();
        let names = loaded.get_object(cat.get(b"Names").unwrap().as_reference().unwrap()).unwrap().as_dict().unwrap();
        let ef_tree = loaded.get_object(names.get(b"EmbeddedFiles").unwrap().as_reference().unwrap()).unwrap().as_dict().unwrap();
        let ef_names = ef_tree.get(b"Names").unwrap().as_array().unwrap();
        assert_eq!(ef_names.len(), 2);
        let Object::String(key_bytes, _) = &ef_names[0] else { panic!("expected key string") };
        assert_eq!(&key_bytes[..2], &[0xFE, 0xFF]);
        let filespec_ref = ef_names[1].as_reference().unwrap();
        let filespec = loaded.get_object(filespec_ref).unwrap().as_dict().unwrap();
        assert_eq!(filespec.get(b"Type").unwrap().as_name().unwrap(), b"Filespec");
        let Object::String(uf_bytes, _) = filespec.get(b"UF").unwrap() else { panic!("expected /UF") };
        assert_eq!(&uf_bytes[..2], &[0xFE, 0xFF]);
        let ef_stream_ref = filespec.get(b"EF").unwrap().as_dict().unwrap().get(b"UF").unwrap().as_reference().unwrap();
        let mut ef_stream = loaded.get_object(ef_stream_ref).unwrap().as_stream().unwrap().clone();
        let _ = ef_stream.decompress();
        assert_eq!(ef_stream.content, good_bytes);
        assert_eq!(cat.get(b"AF").unwrap().as_array().unwrap(), &vec![Object::Reference(filespec_ref)]);

        let a0 = loaded.get_object(a0_id).unwrap().as_dict().unwrap();
        assert_eq!(a0.get(b"Subtype").unwrap().as_name().unwrap(), b"FileAttachment");
        assert_eq!(a0.get(b"FS").unwrap().as_reference().unwrap(), filespec_ref);
        assert!(a0.get(b"A").is_err() && a0.get(b"AP").is_ok());
        assert_eq!(loaded.get_object(a1_id).unwrap().as_dict().unwrap().get(b"A").unwrap().as_dict().unwrap().get(b"URI").unwrap().as_str().unwrap(), b"file:///tmp/huge.bin");
        assert_eq!(loaded.get_object(a2_id).unwrap().as_dict().unwrap().get(b"A").unwrap().as_dict().unwrap().get(b"URI").unwrap().as_str().unwrap(), b"https://example.com");
    }
}
