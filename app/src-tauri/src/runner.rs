#[path = "commands.rs"]
mod commands;

#[path = "mdzip.rs"]
mod mdzip;

// #859 — isolated `solomd-html` protocol for standalone HTML previews.
#[path = "html_preview.rs"]
mod html_preview;

// Plugin System v2 host & Unzoo Browser local gateway bridge.
#[path = "plugin_host.rs"]
mod plugin_host;

#[path = "unzoo_bridge.rs"]
mod unzoo_bridge;

#[path = "image_upload.rs"]
mod image_upload;

#[path = "search.rs"]
mod search;

#[path = "set_default.rs"]
mod set_default;

#[path = "convert.rs"]
mod convert;

#[path = "workspace_index.rs"]
mod workspace_index;

#[path = "spellcheck.rs"]
mod spellcheck;
// LanguageTool grammar / style checking — local server, Premium or public API.
#[path = "languagetool.rs"]
mod languagetool;

// #102 — AI key storage abstraction; declared before ai_proxy which uses it.
#[path = "ai_keystore.rs"]
mod ai_keystore;

#[path = "ai_proxy.rs"]
mod ai_proxy;

#[path = "pandoc.rs"]
mod pandoc;

#[path = "git_history.rs"]
mod git_history;

// v2.4 inbound HTTP capture endpoint — production-grade, opt-in via Settings.
#[path = "capture_endpoint.rs"]
mod capture_endpoint;

// Quick capture — global hotkey → mini window → Inbox note. Writes through
// capture_endpoint's note builder, so it must be declared alongside it here
// (the binary's real invoke handler lives in this file, not lib.rs).
#[path = "quick_capture.rs"]
mod quick_capture;

#[path = "window_labels.rs"]
mod window_labels;

#[cfg(target_os = "macos")]
#[path = "mac_chrome.rs"]
mod mac_chrome;

// v4.0 — public REST API mirroring the agent_tools surface for non-MCP
// clients. Declared in both lib.rs and runner.rs so the binary's compile
// root resolves `crate::rest_api` the same way the lib does.
#[path = "rest_api.rs"]
mod rest_api;
// v4.0 — BYOK cost meter. Same dual-declaration as rest_api: agent_run
// references `crate::cost_meter::record`, which must resolve in both
// the lib (for tests) and the bin (for live recipe + chat finishes).
#[path = "cost_meter.rs"]
mod cost_meter;

// v2.5 community theme marketplace — see app/src-tauri/src/themes.rs.
#[path = "themes.rs"]
mod themes;

// v2.5 CJK proofread — flags common Chinese typos with one-click fixes.
#[path = "cjk_proofread.rs"]
mod cjk_proofread;

// v2.6 GitHub-backed sync — push/pull a workspace to a user-owned GitHub repo.
#[path = "github_sync.rs"]
mod github_sync;

// v2.6.1 cloud-folder detection + cross-device session restore.
#[path = "cloud_folder.rs"]
mod cloud_folder;

// #458 / #501 / #510 — WebDAV, local cloud vault, and cloud drive API sync.
#[path = "webdav_sync.rs"]
mod webdav_sync;

// v2.6.3 workspace-level E2EE.
#[path = "crypto.rs"]
mod crypto;

// v2.3 dev WebDriver bridge — debug builds only. Module file itself is
// `#[cfg(debug_assertions)]`-gated, so this `mod` line is too.
#[cfg(debug_assertions)]
#[path = "dev_bridge.rs"]
mod dev_bridge;

#[path = "watcher.rs"]
mod watcher;

// v4.0 Pillar 1 — agent tool registry + run-dir persistence.
#[path = "agent_run.rs"]
mod agent_run;
#[path = "agent_tools.rs"]
mod agent_tools;
// v4.0 — provider pricing table for cost estimates.
#[path = "pricing.rs"]
mod pricing;
// v4.0 Pillar 3 — canonical trace emitter + reader + Tauri wrappers.
#[path = "trace.rs"]
mod trace;
#[path = "agent_trace.rs"]
mod agent_trace;
// v4.0 Pillar 5 — Ollama polish (detect / pull / install-page).
#[path = "ollama.rs"]
mod ollama;
// v4.0 Pillar 4 — MCP federation profile storage.
#[path = "mcp_profiles.rs"]
mod mcp_profiles;
// v4.0 Pillar 2 — Agent Recipes. Declared here in addition to lib.rs so
// the desktop binary (driven from `main.rs` → `runner.rs`) picks them
// up. `commands.rs` and `git_history.rs` reference
// `crate::recipe_runner::*`, which must resolve in both compilation
// roots (the lib AND the bin).
#[path = "recipes.rs"]
mod recipes;
#[path = "recipe_runner.rs"]
mod recipe_runner;
// v4.0 — bundled recipe cookbook (10+ ready-to-edit YAML templates).
#[path = "cookbook.rs"]
mod cookbook;

// v2.4 — integrations panel (CLI status, MCP path, AI-client config
// discovery) + v4.4.5 MCP auto-install (detect_ai_clients / inject_mcp /
// remove_mcp). Was historically only declared in lib.rs (the mobile entry
// point), so the desktop binary's frontend couldn't reach any of the
// commands. Adding the path here too is the same dual-declaration trick
// recipe_runner and rest_api use to live in both compilation roots.
#[path = "integrations.rs"]
mod integrations;

// v2.3 RAG / semantic search. Same dual-declaration pattern — surfaced
// as bug #94 ("Command rag_reindex not found"): the rag::* commands
// were only in lib.rs, so the desktop Settings → Integrations →
// "Re-index now" button always hit a "command not found" wall.
#[path = "rag.rs"]
mod rag;

// v4.1 — About-dialog build-info command. Same dual-declaration gap as
// rag — registered in lib.rs only, missing from the desktop runner,
// so the About panel's build details fell back silently on desktop.
#[path = "app_build.rs"]
mod app_build;
// App Store builds ask for a rating with Apple's own sheet.
#[path = "store_review.rs"]
mod store_review;
#[path = "iap.rs"]
mod iap;
#[path = "ios_folder.rs"]
mod ios_folder;
// #295 — Windows portable mode (`data` folder next to the exe).
#[path = "portable.rs"]
mod portable;

// Windows frameless chrome: WM_NCHITTEST → HTMAXBUTTON for Snap Layouts.
#[cfg(target_os = "windows")]
#[path = "win_chrome.rs"]
mod win_chrome;
#[cfg(target_os = "windows")]
#[path = "win_memory.rs"]
mod win_memory;

#[path = "menu_spec.rs"]
mod menu_spec;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager, RunEvent};

/// Tell macOS AppKit to use the given language for native dialogs
/// (NSSavePanel/NSOpenPanel). Reads from a small preference file so the
/// setting survives across launches without needing Tauri state.
#[cfg(target_os = "macos")]
fn apply_macos_language(lang: &str) {
    use objc2::rc::autoreleasepool;
    use objc2_foundation::{NSArray, NSString, NSUserDefaults};

    let apple_lang = if lang == "zh" { "zh-Hans" } else { "en" };
    autoreleasepool(|_| unsafe {
        let defaults = NSUserDefaults::standardUserDefaults();
        let code = NSString::from_str(apple_lang);
        let arr = NSArray::from_vec(vec![code]);
        defaults.setObject_forKey(Some(&*arr), &*NSString::from_str("AppleLanguages"));
    });
}

#[cfg(not(target_os = "macos"))]
fn apply_macos_language(_lang: &str) {}

fn read_saved_language() -> String {
    // Frontend writes this file whenever the user changes Settings → Language.
    // Read at startup so system dialogs can use the right locale.
    let path = dirs_path();
    std::fs::read_to_string(&path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s == "en" || s == "zh")
        .unwrap_or_else(|| "en".to_string())
}

fn dirs_path() -> std::path::PathBuf {
    let mut p = dirs_home().unwrap_or_else(std::env::temp_dir);
    p.push(".solomd-language");
    p
}

fn dirs_home() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(std::path::PathBuf::from))
}

#[tauri::command]
fn save_language_preference(lang: String) -> Result<(), String> {
    let path = dirs_path();
    std::fs::write(&path, lang.trim()).map_err(|e| e.to_string())
}

fn window_restore_mode_path() -> std::path::PathBuf {
    let mut p = dirs_home().unwrap_or_else(std::env::temp_dir);
    p.push(".solomd-window-restore");
    p
}

/// #671 — User preference for restoring a window whose saved position falls
/// partially outside the monitor work area:
/// - `"clamp"` (default): recenter on monitor BEFORE showing (no visible jump)
/// - `"keep"`: preserve exact last position (only recenter if completely off-screen)
/// - `"center"`: always center on current monitor before showing
fn read_window_restore_mode() -> String {
    let path = window_restore_mode_path();
    std::fs::read_to_string(&path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| matches!(s.as_str(), "clamp" | "keep" | "center"))
        .unwrap_or_else(|| "clamp".to_string())
}

#[tauri::command]
fn save_window_restore_mode(mode: String) -> Result<(), String> {
    let m = mode.trim();
    if !matches!(m, "clamp" | "keep" | "center") {
        return Err(format!("invalid window restore mode: {m}"));
    }
    let path = window_restore_mode_path();
    std::fs::write(&path, m).map_err(|e| e.to_string())
}

/// Pages that belong to the app itself: the bundled frontend (served from
/// `tauri.localhost` on Windows), the dev server, and the internal schemes.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" | "ipc" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some("tauri.localhost" | "asset.localhost" | "ipc.localhost" | "localhost" | "127.0.0.1")
        ),
        _ => false,
    }
}

/// Labels whose frontend has finished its close handling (unsaved buffers
/// persisted, or the user answered the unsaved-changes prompt) — their next
/// CloseRequested goes through. Per label: a single global flag let one
/// window's confirmation wave through every other window's close, and stayed
/// set for a main window re-created after a single-instance relaunch.
static CLOSE_CONFIRMED: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// #910 — Per-window timestamp of the last intercepted `CloseRequested`.
/// If a window's frontend IPC becomes unresponsive (so `force_close_window`
/// never arrives), a second close attempt within 3 seconds bypasses
/// `api.prevent_close()` so the user is never forced to use Task Manager.
static LAST_CLOSE_REQUEST: std::sync::OnceLock<
    Mutex<std::collections::HashMap<String, std::time::Instant>>,
> = std::sync::OnceLock::new();

/// #966 — Single Rust-side coordinator for slideshow window teardown across
/// Esc, HUD Exit, Cmd+W, and native close button. Prevents duplicate
/// `set_fullscreen(false)` toggles and macOS 13 mid-transition zombie windows.
static SLIDESHOW_EXITING: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

fn mark_slideshow_exiting(label: &str) -> bool {
    let set = SLIDESHOW_EXITING.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if let Ok(mut guard) = set.lock() {
        return guard.insert(label.to_string());
    }
    false
}

fn clear_slideshow_exiting(label: &str) {
    if let Some(set) = SLIDESHOW_EXITING.get() {
        if let Ok(mut guard) = set.lock() {
            guard.remove(label);
        }
    }
}

struct SlideshowExitGuard(String);
impl Drop for SlideshowExitGuard {
    fn drop(&mut self) {
        clear_slideshow_exiting(&self.0);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SlideshowExitStep {
    Wait,
    RetryNativeExit,
    ReadyToDestroy { skip_hide: bool },
}

/// #966 — Pure state machine controlling macOS slideshow fullscreen teardown.
/// Distinguishes `tao_fs` (cached Rust flag, cleared synchronously on
/// `set_fullscreen(false)`) from `native_fs` (`Option<bool>` live AppKit
/// `NSWindowStyleMaskFullScreen` bit, `None` on main-thread timeout) so we
/// never call `hide()`/`destroy()` mid-transition on macOS 13 Ventura and never
/// bounce an in-flight exit animation back into fullscreen.
#[derive(Debug, Clone)]
struct SlideshowExitTracker {
    ever_fullscreen: bool,
    saw_native_fullscreen: bool,
    consecutive_not_fs: u8,
    retried_exit: bool,
}

impl SlideshowExitTracker {
    const ENTER_GRACE_MS: u128 = 650;
    const RETRY_MS: u128 = 2400;
    const DEADLINE_MS: u128 = 4500;
    const REQUIRED_CLEAR_POLLS: u8 = 2;

    fn new(initial_tao_fs: bool, initial_native_fs: Option<bool>) -> Self {
        let ever = initial_tao_fs || initial_native_fs == Some(true);
        Self {
            ever_fullscreen: ever,
            saw_native_fullscreen: initial_native_fs == Some(true),
            consecutive_not_fs: 0,
            retried_exit: false,
        }
    }

    fn step(
        &mut self,
        tao_fs: bool,
        native_fs: Option<bool>,
        elapsed_ms: u128,
        use_native_probe: bool,
    ) -> SlideshowExitStep {
        if tao_fs || native_fs == Some(true) {
            self.ever_fullscreen = true;
        }
        if native_fs == Some(true) {
            self.saw_native_fullscreen = true;
        }
        if !self.ever_fullscreen {
            return SlideshowExitStep::ReadyToDestroy { skip_hide: false };
        }
        if elapsed_ms >= Self::DEADLINE_MS {
            return SlideshowExitStep::ReadyToDestroy { skip_hide: true };
        }

        // On macOS, a timed-out main-thread probe (`None`) is unknown — never
        // collapse it to `tao_fs` (`false`), which would destroy mid-animation.
        if use_native_probe && native_fs.is_none() {
            self.consecutive_not_fs = 0;
            return SlideshowExitStep::Wait;
        }

        let active_fs = if use_native_probe {
            native_fs == Some(true)
        } else {
            tao_fs
        };
        if !active_fs {
            // If `tao` already knew we were entering fullscreen while AppKit
            // hadn't flipped `styleMask` yet, hold through the enter grace window
            // so we catch the transition instead of destroying mid-animation.
            let waiting_for_enter =
                use_native_probe && !self.saw_native_fullscreen && elapsed_ms < Self::ENTER_GRACE_MS;
            if waiting_for_enter {
                self.consecutive_not_fs = 0;
                return SlideshowExitStep::Wait;
            }
            self.consecutive_not_fs = self.consecutive_not_fs.saturating_add(1);
            if self.consecutive_not_fs >= Self::REQUIRED_CLEAR_POLLS {
                return SlideshowExitStep::ReadyToDestroy {
                    skip_hide: use_native_probe,
                };
            }
            return SlideshowExitStep::Wait;
        }
        self.consecutive_not_fs = 0;
        // Only issue a single last-resort native toggle if AppKit is still stuck
        // fullscreen well past a normal Ventura/external-display animation while
        // `tao` already believes it exited. Never re-toggle during an in-flight exit.
        if !self.retried_exit && elapsed_ms >= Self::RETRY_MS && use_native_probe && !tao_fs {
            self.retried_exit = true;
            return SlideshowExitStep::RetryNativeExit;
        }
        SlideshowExitStep::Wait
    }
}

fn last_close_request_map(
) -> &'static Mutex<std::collections::HashMap<String, std::time::Instant>> {
    LAST_CLOSE_REQUEST.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn should_force_close_on_repeat(label: &str) -> bool {
    let Ok(mut map) = last_close_request_map().lock() else {
        return false;
    };
    let now = std::time::Instant::now();
    if let Some(prev) = map.get(label) {
        if now.duration_since(*prev) <= std::time::Duration::from_secs(3) {
            map.remove(label);
            return true;
        }
    }
    map.insert(label.to_string(), now);
    false
}

fn clear_last_close_request(label: &str) {
    if let Ok(mut map) = last_close_request_map().lock() {
        map.remove(label);
    }
}

/// #799 — Shared StateFlags for `tauri-plugin-window-state`:
/// - Excludes `DECORATIONS` so frameless Windows builds never resurrect a native titlebar.
/// - Excludes `VISIBLE` so startup fits/restores geometry cleanly before revealing.
#[cfg(desktop)]
fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all()
        - tauri_plugin_window_state::StateFlags::DECORATIONS
        - tauri_plugin_window_state::StateFlags::VISIBLE
}

/// #799 — Check whether `.window-state.json` on disk already has a valid saved
/// geometry for `"main"`, distinguishing first-launch defaults from user-saved state.
#[cfg(desktop)]
fn has_saved_main_window_state(app: &tauri::AppHandle) -> bool {
    use tauri_plugin_window_state::AppHandleExt;
    let Ok(dir) = app.path().app_config_dir() else {
        return false;
    };
    let path = dir.join(app.filename());
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    window_labels::has_saved_main_window_state_in_json(&raw)
}

/// Frontend calls this immediately upon receiving `solomd://close-requested`
/// to prove its IPC bridge is alive. Clearing `LAST_CLOSE_REQUEST` ensures the
/// 3-second repeat-close safety valve ONLY bypasses `UnsavedDialog` when the
/// webview/IPC is genuinely hung or dead.
#[tauri::command]
fn ack_close_requested(window: tauri::Window) {
    clear_last_close_request(window.label());
}

/// Frontend calls this once its close handling is done.
#[tauri::command]
fn force_close_window(window: tauri::Window) {
    // #799 — Explicitly flush window geometry to disk while the window is still
    // visible & mapped. Relying solely on `RunEvent::Exit` can lose the user's
    // resized geometry on Linux/GTK/Wayland (e.g. deepin 25) once the window is
    // already torn down.
    #[cfg(desktop)]
    {
        use tauri_plugin_window_state::AppHandleExt;
        let _ = window.app_handle().save_window_state(window_state_flags());
    }
    if let Ok(mut confirmed) = CLOSE_CONFIRMED.lock() {
        confirmed.push(window.label().to_string());
    }
    clear_last_close_request(window.label());
    window.close().ok();
}

/// #423 — Open the webview inspector (DevTools) so theme authors can inspect
/// DOM structure and CSS variables when writing custom themes.
#[tauri::command]
fn open_devtools_window(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        window
            .with_webview(|platform| unsafe {
                let Ok(core) = platform.controller().CoreWebView2() else { return };
                if let Ok(settings) = core.Settings() {
                    let _ = settings.SetAreDevToolsEnabled(true);
                }
                let _ = core.OpenDevToolsWindow();
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        if !app_build::IS_APP_STORE {
            let _ = window.with_webview(|platform| unsafe {
                use objc2::msg_send;
                use objc2::runtime::{AnyClass, AnyObject, Bool};
                let wv = platform.inner() as *mut AnyObject;
                if wv.is_null() {
                    return;
                }
                let cfg: *mut AnyObject = msg_send![wv, configuration];
                if !cfg.is_null() {
                    let prefs: *mut AnyObject = msg_send![cfg, preferences];
                    if !prefs.is_null() {
                        if let Some(ns_num_cls) = AnyClass::get("NSNumber") {
                            let yes: *mut AnyObject =
                                msg_send![ns_num_cls, numberWithBool: Bool::YES];
                            let key =
                                objc2_foundation::NSString::from_str("developerExtrasEnabled");
                            let _: () = msg_send![prefs, setValue: yes, forKey: &*key];
                        }
                    }
                }
                let inspector: *mut AnyObject = msg_send![wv, _inspector];
                if !inspector.is_null() {
                    let _: () = msg_send![inspector, show: wv];
                }
            });
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = window;
    }
    Ok(())
}

/// True (and consumed) when `label`'s frontend already confirmed this close.
fn take_close_confirmation(label: &str) -> bool {
    let Ok(mut confirmed) = CLOSE_CONFIRMED.lock() else { return false };
    match confirmed.iter().position(|l| l == label) {
        Some(i) => {
            confirmed.remove(i);
            true
        }
        None => false,
    }
}

/// The main window, re-created from tauri.conf.json if it is gone.
///
/// Closing the main window used to leave the process running whenever another
/// window survived it (the hidden quick-capture box, a second editor window
/// whose close the user cancelled). A relaunch then reached that process
/// through single-instance, which only knew how to re-show `main` — so nothing
/// appeared and the app was unreachable until killed.
#[cfg(desktop)]
fn ensure_main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(win) = app.get_webview_window(window_labels::MAIN_LABEL) {
        return Some(win);
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == window_labels::MAIN_LABEL)?
        .clone();
    let win = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|b| b.build())
        .map_err(|e| eprintln!("[single-instance] could not re-create the main window: {e}"))
        .ok()?;
    #[cfg(target_os = "windows")]
    win_chrome::install(&win, app);
    Some(win)
}

/// bug/C1 — rebuild the native menu from the frontend's spec
/// (`lib/app-menu.ts`): the same seven menus the Windows title-bar menubar
/// renders, labels in the UI language, accelerators = the bindings in effect.
/// Windows has no native menu bar (frameless unified title bar), so it is a
/// no-op there.
#[tauri::command]
fn set_menu_spec(app: tauri::AppHandle, menus: Vec<menu_spec::TopMenu>) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let menu = menu_spec::build_menu(&app, &menus).map_err(|e| e.to_string())?;
        app.set_menu(menu).map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    let _ = (app, menus);
    Ok(())
}

/// Cross-platform wrapper so the frontend can report the maximize-button
/// rect unconditionally; only Windows does anything with it.
#[tauri::command]
fn set_max_button_rect(x: f64, y: f64, w: f64, h: f64, scale: f64) {
    #[cfg(target_os = "windows")]
    win_chrome::set_max_button_rect(x, y, w, h, scale);
    #[cfg(not(target_os = "windows"))]
    let _ = (x, y, w, h, scale);
}

#[tauri::command]
async fn sync_macos_titlebar(window: tauri::WebviewWindow) -> tauri::Result<Option<f64>> {
    #[cfg(target_os = "macos")]
    if window_labels::is_editor_window(window.label()) {
        let (send, receive) = tokio::sync::oneshot::channel();
        mac_chrome::align(&window, Some(send))?;
        return Ok(receive.await.ok());
    }
    let _ = window;
    Ok(None)
}

pub struct PendingOpen(pub Mutex<Vec<String>>);

/// True once the `"main"` webview has mounted its `solomd://opened-file`
/// listener and called `drain_pending_opens`. Before that point, cold-start
/// file-open events MUST queue into `PendingOpen` instead of `emit_to` (which
/// would fire into an unmounted WKWebView/WebView2 and silently drop the file).
static MAIN_OPENED_READY: AtomicBool = AtomicBool::new(false);

/// Command: returns all paths queued by macOS Apple Events / CLI args
/// and clears the buffer. Called by the frontend on mount — this prevents
/// the race where the "opened" event fires before the JS listener exists.
#[tauri::command]
fn drain_pending_opens(window: tauri::Window, state: tauri::State<PendingOpen>) -> Vec<String> {
    if window.label() != window_labels::MAIN_LABEL {
        return Vec::new();
    }
    MAIN_OPENED_READY.store(true, Ordering::Release);
    let mut guard = state.0.lock().unwrap();
    std::mem::take(&mut *guard)
}

/// One-shot guard so the size/position fit-up only runs once per launch.
/// After the plugin's restore (or the Ready-event fallback) triggers it,
/// further user moves/resizes are left alone.
static MAIN_FIT_DONE: AtomicBool = AtomicBool::new(false);

/// #799 — Size and center the main window proportionally to the active monitor's
/// logical work area on a fresh install (when no saved `.window-state.json` exists).
fn apply_initial_window_size(win: &tauri::WebviewWindow) {
    if win.is_maximized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
        return;
    }
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let mon_scale = monitor.scale_factor().max(0.5);
    let work = monitor.work_area();
    let mon_w = (work.size.width as f64 / mon_scale).round() as i32;
    let mon_h = (work.size.height as f64 / mon_scale).round() as i32;
    let mon_x = (work.position.x as f64 / mon_scale).round() as i32;
    let mon_y = (work.position.y as f64 / mon_scale).round() as i32;
    if mon_w <= 0 || mon_h <= 0 {
        return;
    }
    let (w, h) = window_labels::compute_initial_window_logical_size(mon_w, mon_h);
    let _ = win.set_size(tauri::LogicalSize::new(w, h));
    let new_x = mon_x + (mon_w - w as i32) / 2;
    let new_y = (mon_y + (mon_h - h as i32) / 2).max(mon_y);
    let _ = win.set_position(tauri::LogicalPosition::new(new_x, new_y));
}

/// Apply the size + position fit/restore + show + focus exactly once. Subsequent
/// calls are cheap no-ops via the `MAIN_FIT_DONE` flag.
fn fit_main_window_once(win: &tauri::WebviewWindow) {
    if MAIN_FIT_DONE
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    #[cfg(desktop)]
    let has_saved = has_saved_main_window_state(win.app_handle());
    #[cfg(not(desktop))]
    let has_saved = false;

    // #633 — Ensure taskbar / Alt+Tab always receives the window icon.
    if let Some(icon) = win.app_handle().default_window_icon().cloned() {
        let _ = win.set_icon(icon);
    }

    // #799 — On Linux/GTK (e.g. deepin 25 / KWin / Wayland), `set_size` / `restore_state`
    // called while the window is still hidden (`visible: false`) is frequently ignored or
    // reset by the WM on map. Show first so the window is mapped with its true monitor
    // scale factor, then restore saved state (or apply scaled initial defaults), and clamp
    // once the compositor settles.
    #[cfg(target_os = "linux")]
    {
        let _ = win.show();
        let _ = win.unminimize();
        if has_saved {
            use tauri_plugin_window_state::WindowExt;
            let _ = win.restore_state(window_state_flags());
            let app_handle = win.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(150));
                let app_for_main = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    if let Some(w) = app_for_main.get_webview_window(window_labels::MAIN_LABEL) {
                        clamp_window_to_monitor(&w);
                    }
                });
            });
        } else {
            apply_initial_window_size(win);
        }
        let _ = win.set_focus();
    }

    // On Windows & macOS, fit/clamp BEFORE `show()` so there is zero visible jump (#671).
    #[cfg(not(target_os = "linux"))]
    {
        if has_saved {
            clamp_window_to_monitor(win);
        } else {
            apply_initial_window_size(win);
        }
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// #842 — Reliably restore a minimized/hidden main window and raise it to the
/// foreground when a second instance opens a file (e.g. double-clicking a `.md`
/// file in Linux/Deepin/Windows/macOS file managers while SoloMD is minimized).
///
/// `tauri_plugin_single_instance` runs its callback off the GTK main thread on
/// Linux, and X11/Wayland window managers (e.g. Deepin `dde-kwin`, KDE KWin)
/// can ignore off-thread or pre-map `unminimize()` / `set_focus()` calls while
/// the window is still iconified. Running on the main thread with `show()` →
/// `unminimize()` → GTK `deiconify()`/`present()` → `set_focus()` plus a short
/// follow-up pass guarantees the window unminimizes and comes to the front.
fn restore_and_focus_main_window(app: &tauri::AppHandle) {
    fn raise_once(win: &tauri::WebviewWindow) {
        let _ = win.show();
        let _ = win.unminimize();
        #[cfg(target_os = "linux")]
        {
            use gtk::prelude::GtkWindowExt;
            if let Ok(gtk_win) = win.gtk_window() {
                gtk_win.deiconify();
                gtk_win.present();
            }
        }
        let _ = win.set_focus();
    }

    let app_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = app_main.get_webview_window(window_labels::MAIN_LABEL) {
            raise_once(&win);
        }
    });

    let app_delayed = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(90));
        let app_for_main = app_delayed.clone();
        let _ = app_delayed.run_on_main_thread(move || {
            if let Some(win) = app_for_main.get_webview_window(window_labels::MAIN_LABEL) {
                if win.is_minimized().unwrap_or(false) || !win.is_focused().unwrap_or(true) {
                    raise_once(&win);
                }
            }
        });
    });
}

/// Re-fit the main window into its current monitor's work area before show.
///
/// Two failure modes from `tauri-plugin-window-state` we have to defend
/// against on every launch:
/// 1. **Oversize restore** — a saved 2880×1740 from a 5K display, restored
///    on a 1440p laptop, leaves the bottom edge off-screen.
/// 2. **Out-of-bounds position** — saved coordinates from a now-disconnected
///    secondary monitor, or a saved Y that tucks the title bar behind the
///    macOS menu bar.
///
/// Behavior:
/// - If size or position is still valid for the current monitor, the user's
///   chosen layout is preserved (we don't fight intentional positioning).
/// - If anything was out of bounds, the window is clamped to a sensible
///   size and **recentered on the current monitor**. Centering > pinning to
///   an edge: a left-edge-pinned window after a display change reads as
///   "broken layout," whereas centered reads as "fresh start, sane state."
///
/// 40px is reserved at the top of the work area for the macOS menu bar.
fn clamp_window_to_monitor(win: &tauri::WebviewWindow) {
    // A maximized or fullscreen window is already sized to the monitor by the
    // OS — clamping it would call set_size(), which un-maximizes and shrinks
    // it. That's the Windows "restores maximized, then shrinks" bug (#56): the
    // window-state plugin restored the maximized state, then this clamp fired
    // on the restore's Resized event and undid it. Leave such windows alone.
    if win.is_maximized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
        return;
    }

    const MIN_W: i32 = 480;
    const MIN_H: i32 = 360;
    // Windows's invisible resize border makes `outer_size()` / `outer_position()`
    // extend ~7px past the visible frame on each side: a window docked at the
    // left edge of the screen reports `x = -7`, and one touching the taskbar
    // reports a bottom edge a few pixels past `work_area`. Without slack, those
    // legitimate positions fail the bounds check and snap back to screen centre
    // on every launch (#517).
    const EDGE_SLACK: i32 = 8;

    let Ok(Some(monitor)) = win.current_monitor() else { return; };
    let mon_scale = monitor.scale_factor().max(0.5);
    let win_scale = win.scale_factor().unwrap_or(mon_scale).max(0.5);
    // #517 — clamp against `work_area` (screen minus Windows taskbar / macOS
    // dock+menubar), not the raw panel size `monitor.size()`. Against the raw
    // size a tall window whose bottom sat under the taskbar passed the clamp,
    // left its status bar and resize grip unreachable behind the taskbar, and
    // looked as if the app had forgotten the size the user set.
    let work = monitor.work_area();
    let mon_w = (work.size.width as f64 / mon_scale).round() as i32;
    let mon_h = (work.size.height as f64 / mon_scale).round() as i32;
    let mon_x = (work.position.x as f64 / mon_scale).round() as i32;
    let mon_y = (work.position.y as f64 / mon_scale).round() as i32;

    let Ok(outer) = win.outer_size() else { return; };
    // #799 — Never clamp an unmapped/zero-sized window (happens on GTK before show).
    if outer.width == 0 || outer.height == 0 {
        return;
    }
    let cur_w = (outer.width as f64 / win_scale).round() as i32;
    let cur_h = (outer.height as f64 / win_scale).round() as i32;

    let max_w = mon_w.max(MIN_W);
    let max_h = mon_h.max(MIN_H);
    let new_w = cur_w.clamp(MIN_W, max_w);
    let new_h = cur_h.clamp(MIN_H, max_h);
    let size_clamped = new_w != cur_w || new_h != cur_h;

    let Ok(outer_pos) = win.outer_position() else { return; };
    let cur_x = (outer_pos.x as f64 / win_scale).round() as i32;
    let cur_y = (outer_pos.y as f64 / win_scale).round() as i32;

    let restore_mode = read_window_restore_mode();

    // Position check depends on user preference (#671):
    // - "center": always center on current monitor before showing.
    // - "keep": preserve exact last position even if partially off-screen / over
    //   taskbar; only recenter if virtually invisible (< 24px inside monitor).
    // - "clamp" (default): recenter if any edge falls outside the work area.
    let position_invalid = match restore_mode.as_str() {
        "center" => true,
        "keep" => {
            cur_x + new_w <= mon_x + 24
                || cur_x >= mon_x + mon_w - 24
                || cur_y + new_h <= mon_y + 24
                || cur_y >= mon_y + mon_h - 24
        }
        _ => {
            cur_x < mon_x - EDGE_SLACK
                || cur_x + new_w > mon_x + mon_w + EDGE_SLACK
                || cur_y < mon_y - EDGE_SLACK
                || cur_y + new_h > mon_y + mon_h + EDGE_SLACK
        }
    };

    if size_clamped {
        let _ = win.set_size(tauri::LogicalSize::new(new_w as u32, new_h as u32));
    }

    if size_clamped || position_invalid {
        let new_x = mon_x + (mon_w - new_w) / 2;
        let new_y = (mon_y + (mon_h - new_h) / 2).max(mon_y);
        let _ = win.set_position(tauri::LogicalPosition::new(new_x, new_y));
    }
}

pub fn run_with(initial_file: Option<String>) {
    let pending: Vec<String> = initial_file.into_iter().collect();

    // IMPORTANT: must be called BEFORE NSApplication loads (i.e. before
    // `tauri::Builder::default()` below) so AppKit picks up the locale
    // for all system panels.
    let saved_lang = read_saved_language();
    apply_macos_language(&saved_lang);

    // #295 — before any webview exists: with a `data` folder next to
    // SoloMD.exe, WebView2 and our config files live there. No-op elsewhere.
    portable::init();

    let builder = tauri::Builder::default();

    // 张工 4.14.8 report #5 — WebView2 answers its own browser shortcuts when
    // the page doesn't: Ctrl+J opened the Edge downloads page over the editor,
    // F5 / Ctrl+R reload the app and throw away whatever isn't saved yet,
    // Ctrl+H / Ctrl+U / Ctrl+Shift+O open browser pages that make no sense
    // here. AreBrowserAcceleratorKeysEnabled=false turns those off and nothing
    // else: editing keys (copy, paste, undo, select all) and the app's own
    // shortcuts keep working, and zoom is a separate setting. Release builds
    // only, so dev builds keep F5 and the devtools shortcuts.
    #[cfg(all(windows, not(debug_assertions)))]
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() != tauri::webview::PageLoadEvent::Started {
            return;
        }
        let _ = webview.with_webview(|platform| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
            use windows_core::Interface;
            let Ok(core) = platform.controller().CoreWebView2() else { return };
            let Ok(settings) = core.Settings() else { return };
            if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
            }
        });
    });

    // #86/#87(1) — single-instance must register BEFORE any other plugin so
    // its handler hooks into the OS' "another instance launching" signal
    // before the rest of the app starts initialising. The second launch
    // reactivates the existing main window and routes any file argument
    // through the existing `solomd://opened-file` channel that App.vue
    // already listens on (used by the OS file association too).
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        |app: &tauri::AppHandle, argv: Vec<String>, _cwd: String| {
            use tauri::Emitter;
            let files: Vec<String> = argv
                .iter()
                .skip(1)
                .filter(|a| !a.is_empty() && !a.starts_with('-'))
                .cloned()
                .collect();
            if app.get_webview_window(window_labels::MAIN_LABEL).is_some() {
                restore_and_focus_main_window(app);
                // #910 — Target only the main window instead of broadcasting
                // `solomd://opened-file` to every secondary editor window.
                // If main hasn't mounted its JS listener yet (cold start), queue
                // in PendingOpen so files are never dropped.
                if MAIN_OPENED_READY.load(Ordering::Acquire) {
                    for f in files {
                        let _ = app.emit_to(window_labels::MAIN_LABEL, "solomd://opened-file", f);
                    }
                } else if let Some(state) = app.try_state::<PendingOpen>() {
                    state.0.lock().unwrap().extend(files);
                }
                return;
            }
            // No main window: build a fresh one. Its frontend is not listening
            // yet, so file arguments wait in PendingOpen, which it drains on
            // mount. Built off this thread — on Windows the callback runs
            // inside the event loop, which the builder has to wait on.
            if let Some(state) = app.try_state::<PendingOpen>() {
                state.0.lock().unwrap().extend(files);
            }
            let app = app.clone();
            std::thread::spawn(move || {
                if ensure_main_window(&app).is_some() {
                    restore_and_focus_main_window(&app);
                }
            });
        },
    ));

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init());

    // The main webview must never navigate away from the app. A followed link
    // replaced the whole UI with the web page, and since the page that handles
    // close-requested was gone, Esc, Ctrl+W, Alt+F4 and the close button all
    // stopped working — only right-click → Back got out. External URLs go to
    // the system browser instead. Windows only: WebView2 reports main-frame
    // navigations here, whereas WKWebView / WebKitGTK also report iframes, and
    // video embeds in notes are iframes. The frontend intercepts link clicks
    // on every platform; this is the backstop for whatever it misses.
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("nav-guard")
            .on_navigation(|_webview, url| {
                if is_app_url(url) {
                    return true;
                }
                if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
                    use tauri_plugin_opener::OpenerExt;
                    let _ = _webview.app_handle().opener().open_url(url.as_str(), None::<&str>);
                }
                false
            })
            .build(),
    );

    // v4.3.x — issue #56 reopen: the original fix landed in `lib.rs::run`
    // but `main.rs` calls `runner::run_with` instead, so the StateFlags::all()
    // call there was never reached. The plugin's default StateFlags is
    // `POSITION | SIZE` — missing MAXIMIZED + FULLSCREEN + DECORATIONS,
    // which is why Windows users kept seeing the maximized state forgotten
    // on relaunch. Patch this site (the live one) too.
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            // NOT ::all(): DECORATIONS must never be restored from disk — the
            // frameless Windows build (decorations:false, unified title bar)
            // would get the native title bar resurrected by state saved from
            // a pre-4.12 decorated install. Also exclude VISIBLE (#671) so the
            // plugin restores size/position while hidden and `fit_main_window_once`
            // clamps/centers BEFORE calling `win.show()` (no visible jump!).
            .with_state_flags(window_state_flags())
            // The quick-capture box is undecorated, fixed-size and always on
            // top by design; restoring a remembered geometry would hand it a
            // stale position on the next launch.
            .with_denylist(&[quick_capture::CAPTURE_LABEL])
            .build(),
    );

    // Quick capture's system-wide hotkey. Registration itself happens later,
    // from the frontend, because the chord is a user setting.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    // #859 — Isolated origin for HTML previews: serves only in-memory content
    // registered via `html_preview_register`, with its own CSP.
    let builder = builder.register_uri_scheme_protocol("solomd-html", |_app, request| {
        html_preview::respond(request.uri().path())
    });

    let app = builder
        .manage(PendingOpen(Mutex::new(pending)))
        .manage(watcher::WatcherState::new())
        .manage(recipe_runner::RecipesState::new())
        .invoke_handler(tauri::generate_handler![
            commands::read_file,
            commands::resolve_shortcut_path,
            commands::read_binary_file,
            commands::read_binary_file_raw,
            commands::fetch_image_bytes,
            commands::write_file,
            commands::write_binary_file,
            commands::write_binary_file_chunk_raw,
            commands::get_temp_dir,
            commands::get_os_version,
            commands::cleanup_temp_dir,
            commands::extract_textpack,
            commands::repack_textpack,
            mdzip::extract_mdz,
            mdzip::update_mdz_archive,
            mdzip::export_mdz_archive,
            commands::print_webview,
            commands::print_webview_to_pdf,
            commands::embed_pdf_attachments,
            commands::copy_file,
            commands::download_and_install_update,
            commands::cancel_update_download,
            commands::take_update_outcome,
            image_upload::upload_image,
            commands::list_dir,
            commands::fs_create_file,
            commands::fs_create_dir,
            commands::fs_delete,
            commands::fs_dir_exists,
            commands::fs_files_exist,
            commands::fs_file_exists,
            commands::webview_runtime_version,
            commands::clipboard_read_text_fallback,
            commands::vim_switch_input_method,
            commands::fs_rename,
            commands::fs_move,
            commands::fs_list_dirs,
            commands::fs_list_extensions,
            commands::fs_dirs_with_extensions,
            search::search_in_dir,
            drain_pending_opens,
            ack_close_requested,
            force_close_window,
            set_menu_spec,
            set_max_button_rect,
            sync_macos_titlebar,
            save_language_preference,
            set_default::set_as_default_markdown_editor,
            convert::convert_file_to_markdown,
            workspace_index::workspace_index_init,
            workspace_index::workspace_index_files,
            workspace_index::workspace_index_backlinks,
            workspace_index::workspace_index_tags,
            workspace_index::workspace_index_resolve,
            workspace_index::workspace_index_rescan,
            // v4.6 — these were only registered in the dead-code lib.rs::run();
            // the desktop binary uses runner::run_with(), so the F1 property
            // writes + F3 inverse-relationship lookup 404'd at runtime until
            // registered here too. (Same class as the #94 rag::* omission.)
            workspace_index::workspace_index_referenced_by,
            commands::update_frontmatter_property,
            commands::delete_frontmatter_property,
            commands::convert_image_format,
            commands::read_snippets_file,
            commands::write_snippets_file,
            commands::append_script_log,
            html_preview::html_preview_register,
            html_preview::html_preview_release,
            plugin_host::plugin_list_installed,
            plugin_host::plugin_install_from_url,
            plugin_host::plugin_install_from_file,
            plugin_host::plugin_link_dev_dir,
            plugin_host::plugin_unlink_dev_dir,
            plugin_host::plugin_uninstall,
            plugin_host::plugin_read_entry,
            plugin_host::plugin_save_config,
            plugin_host::plugin_set_secret,
            plugin_host::plugin_delete_secret,
            plugin_host::plugin_read_asset_base64,
            plugin_host::plugin_http_request,
            unzoo_bridge::unzoo_status,
            unzoo_bridge::unzoo_launch,
            unzoo_bridge::unzoo_run_plugin,
            unzoo_bridge::unzoo_run_flow,
            spellcheck::spellcheck_init,
            spellcheck::spellcheck_check,
            spellcheck::spellcheck_suggest,
            spellcheck::spellcheck_add_to_dict,
            spellcheck::spellcheck_load_user_dict,
            spellcheck::spellcheck_list_dicts,
            spellcheck::spellcheck_dicts_dir,
            languagetool::languagetool_check,
            languagetool::languagetool_detect,
            languagetool::languagetool_set_api_key,
            languagetool::languagetool_has_api_key,
            languagetool::languagetool_clear_api_key,
            languagetool::languagetool_words_add,
            languagetool::languagetool_words_list,
            ai_proxy::ai_set_key,
            ai_proxy::ai_has_key,
            ai_proxy::ai_clear_key,
            ai_proxy::ai_rewrite,
            ai_proxy::ai_chat,
            ai_proxy::ai_cancel,
            ai_proxy::ai_verify_key,
            ai_proxy::ai_list_models,
            ai_proxy::ai_discover_opr_providers,
            pandoc::pandoc_detect,
            pandoc::pandoc_export,
            git_history::git_workspace_status,
            git_history::git_init_workspace,
            git_history::git_auto_commit,
            git_history::git_stage,
            git_history::git_cli_pull,
            git_history::git_cli_push,
            git_history::git_file_history,
            git_history::git_file_diff,
            git_history::git_file_at_version,
            git_history::git_rollback_file,
            capture_endpoint::capture_get_state,
            capture_endpoint::capture_set_enabled,
            capture_endpoint::capture_regenerate_token,
            capture_endpoint::capture_set_inbox_folder,
            capture_endpoint::capture_set_workspace,
            quick_capture::quick_capture_open,
            quick_capture::quick_capture_close,
            quick_capture::quick_capture_write,
            quick_capture::quick_capture_set_shortcut,
            rest_api::rest_get_state,
            rest_api::rest_set_enabled,
            rest_api::rest_regenerate_token,
            rest_api::rest_set_allow_write,
            rest_api::rest_set_workspace,
            cost_meter::cost_meter_get,
            cost_meter::cost_meter_reset,
            cost_meter::cost_meter_set_enabled,
            themes::theme_install,
            themes::theme_uninstall,
            themes::theme_list_installed,
            themes::theme_get_dir,
            cjk_proofread::cjk_proofread,
            github_sync::github_set_token,
            github_sync::github_clear_token,
            github_sync::github_has_token,
            github_sync::github_user,
            github_sync::github_list_repos,
            github_sync::github_create_vault_repo,
            github_sync::github_link_workspace,
            github_sync::github_set_config,
            github_sync::github_unlink_workspace,
            github_sync::github_enable_encryption,
            github_sync::github_sync_status,
            github_sync::github_push,
            github_sync::github_pull,
            github_sync::github_resolve_conflict,
            github_sync::proxy_get,
            github_sync::proxy_set,
            // Gitea sync commands (v5.0)
            github_sync::gitea_set_token,
            github_sync::gitea_clear_token,
            github_sync::gitea_has_token,
            github_sync::gitea_get_url,
            github_sync::gitea_set_url,
            github_sync::gitea_validate_url,
            github_sync::gitea_user,
            github_sync::gitea_list_repos,
            github_sync::gitea_create_vault_repo,
            github_sync::gitee_set_token,
            github_sync::gitee_clear_token,
            github_sync::gitee_has_token,
            github_sync::gitee_user,
            github_sync::gitee_list_repos,
            github_sync::gitee_create_vault_repo,
            cloud_folder::cloud_folder_detect,
            cloud_folder::device_id_get_or_create,
            cloud_folder::session_save,
            cloud_folder::session_load,
            cloud_folder::session_list_others,
            webdav_sync::webdav_test_connection,
            webdav_sync::webdav_push_workspace,
            webdav_sync::webdav_pull_workspace,
            webdav_sync::cloud_vault_detect_local_dirs,
            webdav_sync::cloud_vault_push_workspace,
            webdav_sync::cloud_vault_pull_workspace,
            webdav_sync::cloud_api_build_quick_auth_url,
            webdav_sync::cloud_api_start_device_auth,
            webdav_sync::cloud_api_poll_device_auth,
            webdav_sync::cloud_api_push_workspace,
            webdav_sync::cloud_api_pull_workspace,
            webdav_sync::sync_check_remote_updates_for_path,
            webdav_sync::sync_check_local_unsynced_under_path,
            webdav_sync::sync_get_workspace_shard_info,
            webdav_sync::sync_mark_pending_push,
            webdav_sync::sync_has_pending_push,
            commands::scan_unused_assets,
            commands::cleanup_unused_assets,
            commands::run_code_block,
            commands::consolidate_note_images,
            webdav_sync::sync_save_file_snapshot,
            webdav_sync::sync_list_file_versions,
            webdav_sync::sync_get_file_version_diff,
            webdav_sync::sync_restore_file_version,
            webdav_sync::sync_prune_file_versions,
            webdav_sync::sync_get_log_dir,
            webdav_sync::append_app_log,
            webdav_sync::sync_export_logs_to_desktop,
            webdav_sync::sync_list_conflicts,
            webdav_sync::sync_diff_conflict,
            webdav_sync::sync_resolve_conflict,
            webdav_sync::sync_check_journal_conflict,
            webdav_sync::sync_append_journal,
            webdav_sync::sync_extract_remote_removals,
            save_window_restore_mode,
            webdav_sync::sync_ensure_snapshot_dir,
            crypto::crypto_status,
            crypto::crypto_set_passphrase,
            crypto::crypto_clear_passphrase,
            crypto::crypto_encrypt_for_push,
            crypto::crypto_decrypt_after_pull,
            watcher::watch_file,
            watcher::unwatch_file,
            agent_tools::agent_tool_list_notes,
            agent_tools::agent_tool_read_note,
            agent_tools::agent_tool_search,
            agent_tools::agent_tool_get_backlinks,
            agent_tools::agent_tool_list_tags,
            agent_tools::agent_tool_get_outline,
            agent_tools::agent_tool_autogit_log,
            agent_tools::agent_tool_autogit_diff,
            agent_tools::agent_tool_write_note,
            agent_tools::agent_tool_append_to_note,
            agent_tools::agent_tool_read_agent_trace,
            agent_tools::agent_list_runs,
            agent_trace::agent_trace_read,
            agent_trace::agent_trace_list,
            agent_trace::agent_trace_replay_from,
            ollama::ollama_detect,
            ollama::ollama_pull,
            ollama::ollama_cancel_pull,
            ollama::open_ollama_install_page,
            mcp_profiles::mcp_profiles_list,
            mcp_profiles::mcp_profiles_save,
            mcp_profiles::mcp_profiles_delete,
            mcp_profiles::mcp_profiles_export_config,
            integrations::cli_status,
            integrations::mcp_path,
            integrations::mcp_claude_desktop_config_path,
            integrations::detect_ai_clients,
            integrations::inject_mcp,
            integrations::remove_mcp,
            // #94 — desktop was missing rag::* (registered only in lib.rs).
            rag::rag_set_enabled,
            rag::rag_index_status,
            rag::rag_reindex,
            rag::rag_search,
            rag::rag_reindex_file,
            // about-dialog build info (was lib.rs-only too).
            app_build::app_build_info,
            store_review::request_store_review,
            iap::iap_get_state,
            iap::iap_fetch_products,
            iap::iap_purchase,
            iap::iap_restore,
            ios_folder::ios_pick_folder,
            ios_folder::macos_bookmark_folder,
            ios_folder::ios_restore_folder,
            ios_folder::ios_set_appearance,
            ios_folder::ios_scoped_files,
            open_devtools_window,
            recipe_runner::recipes_list,
            recipe_runner::recipes_get,
            recipe_runner::recipes_save,
            recipe_runner::recipes_delete,
            recipe_runner::recipes_run_now,
            recipe_runner::recipes_pending_runs,
            recipe_runner::recipes_history,
            recipe_runner::recipes_read_trace,
            recipe_runner::recipes_read_run_md,
            recipe_runner::recipes_run_diff,
            recipe_runner::recipes_accept_run,
            recipe_runner::recipes_reject_run,
            cookbook::cookbook_list,
            cookbook::cookbook_get,
            cookbook::cookbook_install,
        ])
        .on_menu_event(|app_handle, event| {
            // Forward every menu click to the frontend as a single event
            // with the menu item id as payload. App.vue dispatches actions
            // based on this id.
            let id = event.id().0.clone();
            let _ = app_handle.emit("solomd://menu", id);
        })
        .setup(|app| {
            webdav_sync::init_sync_app_handle(
                app.handle(),
                portable::app_data_dir(app.path()).ok(),
            );
            // #428 — Reopen the last bookmarked workspace folder on macOS ahead
            // of the frontend's initial `list_dir` call so `~/Documents` and
            // other user-selected folders keep their security-scoped access.
            #[cfg(target_os = "macos")]
            {
                let _ = ios_folder::ios_restore_folder(app.handle().clone());
            }

            // A minimal startup menu (app menu + Edit) — the frontend sends
            // the full, localized one (`set_menu_spec`) as soon as it mounts.
            // Windows: no native menu — the frameless window renders its own
            // menubar inside the unified toolbar row from the same spec.
            #[cfg(not(target_os = "windows"))]
            {
                let menu = menu_spec::build_menu(app.handle(), &menu_spec::startup_spec())?;
                app.set_menu(menu)?;
            }

            // The window-state plugin's restore_state is dispatched via
            // `run_on_main_thread`, so it doesn't fire until AFTER setup
            // returns AND after the run loop has started processing. Hook
            // the main window's first Resized OR Moved event — that's the
            // restore — and clamp at that moment. A second hook in the
            // run-loop event match (`RunEvent::Ready` + 400ms timer) acts
            // as a fallback when there's no saved state to restore.
            if let Some(win) = app.get_webview_window("main") {
                if let Some(icon) = app.default_window_icon().cloned() {
                    let _ = win.set_icon(icon);
                }
                #[cfg(not(target_os = "linux"))]
                {
                    let win_clone = win.clone();
                    win.on_window_event(move |event| match event {
                        tauri::WindowEvent::Resized(sz) if sz.width > 0 && sz.height > 0 => {
                            fit_main_window_once(&win_clone);
                        }
                        tauri::WindowEvent::Moved(_) => {
                            fit_main_window_once(&win_clone);
                        }
                        _ => {}
                    });
                }
                // Windows frameless chrome: Snap-Layouts hit-testing subclass.
                #[cfg(target_os = "windows")]
                win_chrome::install(&win, app.handle());
            }

            // NOTE: do NOT drain PendingOpen here. The frontend calls
            // `drain_pending_opens` on mount instead, which avoids the
            // race condition where the "opened-file" event fires before
            // the JS listener is ready (happens on macOS cold start).

            // v2.3: in debug builds, start the WebDriver bridge so
            // `solomd-dev-mcp` can drive the live UI from outside.
            // Release builds compile this out entirely.
            #[cfg(debug_assertions)]
            {
                dev_bridge::spawn(app.handle().clone());
            }

            // v4.0 Pillar 2 — start the cron-trigger loop. Sleeps until
            // a `schedule` recipe is due; harmless when no recipes are
            // loaded yet (the loop polls workspace state every minute
            // and recipes are loaded eagerly by `recipes_list`).
            recipe_runner::spawn_cron_loop(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        match &event {
            // ---- Post-restore window setup ----
            // `RunEvent::Ready` fires after the run loop has started, which
            // means after `tauri-plugin-window-state` has had a chance to
            // process its `run_on_main_thread`-queued restore_state call.
            // Two things we do here that we can't reliably do in `setup`:
            //
            // 1. Clamp the restored window to the current monitor (size +
            //    position). The plugin happily restores a saved 2556×1320
            //    @ x=1207 from a previous multi-monitor session onto a
            //    single 2560-wide monitor, leaving the right edge 1.2k px
            //    off-screen. Always recenter when the saved layout is
            //    invalid for the current monitor; preserve when valid.
            //
            // 2. macOS-only: re-issue show + set_focus so SoloMD becomes
            //    frontmost. `set_focus` from `setup` fires before NSApp
            //    has finished `applicationDidFinishLaunching` and gets
            //    silently dropped, leaving SoloMD launched behind the
            //    parent app (Finder / terminal) — the macOS menu bar
            //    keeps showing the previous app's menus until the user
            //    drags SoloMD's window.
            RunEvent::Ready => {
                // #799 — On Linux/GTK, reveal & restore cleanly on the main thread once
                // the run loop is ready (avoids premature pre-map `Moved`/`Resized` races).
                #[cfg(target_os = "linux")]
                {
                    let app_for_main = app_handle.clone();
                    let _ = app_handle.run_on_main_thread(move || {
                        if let Some(win) = app_for_main.get_webview_window(window_labels::MAIN_LABEL) {
                            fit_main_window_once(&win);
                        }
                    });
                }
                // Fallback path on Windows & macOS: when there's no saved window state
                // for the plugin to restore (fresh install, deleted state file), no
                // Resized/Moved event ever fires from the restore — schedule a delayed
                // fit; the AtomicBool guard makes it a no-op if on_window_event beat us.
                #[cfg(not(target_os = "linux"))]
                {
                    let app_handle_clone = app_handle.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(400));
                        if let Some(win) = app_handle_clone.get_webview_window("main") {
                            fit_main_window_once(&win);
                        }
                    });
                }
            }

            // ---- Window close: intercept and ask frontend ----
            // Every window that holds editable documents — main, "New Window"
            // and "open in new window" — hands its close to its own frontend
            // first (App.vue's close-requested listener): main persists its
            // buffers for session restore; a second window asks about unsaved
            // tabs, since nothing restores it. Second windows used to close
            // straight away and silently drop their edits. The payload is the
            // label, so only the window being closed reacts — the event used
            // to be broadcast, and every window force-closed itself with main.
            // Slideshow and quick capture have nothing to lose and close as is.
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                label,
                ..
            } => {
                // #966 — Unified slideshow window teardown coordinator.
                // On macOS (especially Ventura 13.x), `tao::Window::is_fullscreen()`
                // clears its cached flag synchronously on `set_fullscreen(false)`,
                // BEFORE AppKit's Space exit animation even starts. Polling the
                // live `NSWindowStyleMaskFullScreen` bit via `mac_chrome` prevents
                // destroying the NSWindow mid-transition and leaving a zombie window.
                if window_labels::is_slideshow_window(label) {
                    api.prevent_close();
                    if mark_slideshow_exiting(label) {
                        let app_for_close = app_handle.clone();
                        let label_owned = label.clone();
                        tauri::async_runtime::spawn(async move {
                            let _guard = SlideshowExitGuard(label_owned.clone());
                            #[cfg(target_os = "macos")]
                            let probe_timeout = std::time::Duration::from_millis(250);
                            let initial_tao_fs = app_for_close
                                .get_webview_window(&label_owned)
                                .and_then(|w| w.is_fullscreen().ok())
                                .unwrap_or(false);
                            #[cfg(target_os = "macos")]
                            let (use_native_probe, initial_native_fs) =
                                match app_for_close.get_webview_window(&label_owned) {
                                    Some(w) => match mac_chrome::is_native_fullscreen_async(&w, probe_timeout).await {
                                        mac_chrome::NativeFullscreenProbe::Fullscreen => (true, Some(true)),
                                        mac_chrome::NativeFullscreenProbe::Windowed => (true, Some(false)),
                                        mac_chrome::NativeFullscreenProbe::Timeout => (true, None),
                                        mac_chrome::NativeFullscreenProbe::WindowGone => return,
                                    },
                                    None => return,
                                };
                            #[cfg(not(target_os = "macos"))]
                            let (use_native_probe, initial_native_fs) = (false, Some(initial_tao_fs));

                            let mut tracker = SlideshowExitTracker::new(initial_tao_fs, initial_native_fs);
                            if initial_tao_fs {
                                if let Some(w) = app_for_close.get_webview_window(&label_owned) {
                                    let _ = w.set_fullscreen(false);
                                }
                            }
                            // NOTE: When `initial_tao_fs == false` but `initial_native_fs == Some(true)`,
                            // an AppKit exit transition may already be in flight (green button, Ctrl+Cmd+F,
                            // or `document.exitFullscreen()`). Wait cleanly instead of firing a second
                            // `toggleFullScreen:` that could bounce the window back into fullscreen.

                            let start = std::time::Instant::now();
                            let skip_hide = if tracker.ever_fullscreen {
                                loop {
                                    let Some(w) = app_for_close.get_webview_window(&label_owned) else {
                                        break true;
                                    };
                                    let tao_fs = w.is_fullscreen().unwrap_or(false);
                                    #[cfg(target_os = "macos")]
                                    let native_fs = if use_native_probe {
                                        match mac_chrome::is_native_fullscreen_async(&w, probe_timeout).await {
                                            mac_chrome::NativeFullscreenProbe::Fullscreen => Some(true),
                                            mac_chrome::NativeFullscreenProbe::Windowed => Some(false),
                                            mac_chrome::NativeFullscreenProbe::Timeout => None,
                                            mac_chrome::NativeFullscreenProbe::WindowGone => break true,
                                        }
                                    } else {
                                        Some(tao_fs)
                                    };
                                    #[cfg(not(target_os = "macos"))]
                                    let native_fs = Some(tao_fs);

                                    match tracker.step(
                                        tao_fs,
                                        native_fs,
                                        start.elapsed().as_millis(),
                                        use_native_probe,
                                    ) {
                                        SlideshowExitStep::Wait => {
                                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                                        }
                                        SlideshowExitStep::RetryNativeExit => {
                                            #[cfg(target_os = "macos")]
                                            let _ = mac_chrome::exit_native_fullscreen_if_set(&w);
                                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                                        }
                                        SlideshowExitStep::ReadyToDestroy { skip_hide } => {
                                            break skip_hide;
                                        }
                                    }
                                }
                            } else {
                                false
                            };

                            if tracker.ever_fullscreen {
                                tokio::time::sleep(std::time::Duration::from_millis(
                                    if cfg!(target_os = "macos") { 350 } else { 180 },
                                ))
                                .await;
                            }
                            if let Some(w) = app_for_close.get_webview_window(&label_owned) {
                                if !skip_hide {
                                    let _ = w.hide();
                                }
                                let _ = w.destroy();
                            }
                            if let Some(main) =
                                app_for_close.get_webview_window(window_labels::MAIN_LABEL)
                            {
                                let _ = main.show();
                                let _ = main.unminimize();
                                let _ = main.set_focus();
                            }
                        });
                    }
                    return;
                }
                if !window_labels::is_editor_window(label) {
                    return;
                }
                if take_close_confirmation(label) {
                    clear_last_close_request(label);
                    // Frontend confirmed — let the close proceed.
                    return;
                }
                // #910 — Safety valve: if the frontend failed to respond to a
                // close request (broken IPC / hung webview) and the user clicks
                // close again within 3s, allow the OS close instead of trapping
                // the window open indefinitely.
                if should_force_close_on_repeat(label) {
                    return;
                }
                api.prevent_close();
                let _ = app_handle.emit("solomd://close-requested", label.clone());
            }

            // ---- Main window destroyed: the app is quitting ----
            // Closing the main window (✕, Ctrl+Q / Exit) means quit. Windows
            // that only make sense next to it go now — the hidden quick-capture
            // box used to keep the process alive with no way back in. Other
            // editor windows are asked to close through the same unsaved-
            // changes path; one the user keeps open keeps the app running, and
            // a relaunch re-creates the main window (single-instance above).
            // Once nothing is left, Tauri exits on its own.
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed,
                label,
                ..
            } if label == window_labels::MAIN_LABEL => {
                MAIN_OPENED_READY.store(false, Ordering::Release);
                clear_last_close_request(label);
                for (other, win) in app_handle.webview_windows() {
                    if window_labels::closes_with_main(&other) {
                        let _ = win.destroy();
                    } else if window_labels::is_editor_window(&other) {
                        let _ = app_handle.emit("solomd://close-requested", other.clone());
                    }
                }
            }

            // AppKit can relayout the title bar during resize and fullscreen transitions.
            #[cfg(target_os = "macos")]
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(true),
                label,
                ..
            } if window_labels::is_editor_window(label) => {
                if let Some(window) = app_handle.get_webview_window(label) {
                    let _ = mac_chrome::align(&window, None);
                }
            }

            // ---- Minimize: let WebView2 trim the renderer (Windows) ----
            #[cfg(target_os = "windows")]
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::Resized(_),
                label,
                ..
            } => {
                win_memory::on_resized(app_handle, label);
            }

            // ---- Auxiliary window destroyed ----
            // #103 — when an auxiliary window is fully torn down, tell any
            // window still alive so it can reconcile the shared windows
            // registry. The destroyed window's own `onCloseRequested` handler
            // already unregisters it in the normal path; this event is the
            // backstop for teardowns that bypass CloseRequested, keeping the
            // registry from resurrecting a window the user actually closed.
            RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed,
                label,
                ..
            } => {
                clear_last_close_request(label);
                clear_slideshow_exiting(label);
                if window_labels::is_slideshow_window(label) {
                    if let Some(main) = app_handle.get_webview_window(window_labels::MAIN_LABEL) {
                        let _ = main.unminimize();
                        let _ = main.set_focus();
                    }
                }
                if label != "main" {
                    let _ = app_handle.emit("solomd://window-destroyed", label.clone());
                }
            }

            // ---- macOS file open via double-click / Finder ----
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                restore_and_focus_main_window(&app_handle);
                let main_ready = app_handle
                    .get_webview_window(window_labels::MAIN_LABEL)
                    .is_some()
                    && MAIN_OPENED_READY.load(Ordering::Acquire);
                for url in urls {
                    let path = if url.scheme() == "file" {
                        url.to_file_path()
                            .ok()
                            .and_then(|p| p.to_str().map(|s| s.to_string()))
                    } else {
                        Some(url.to_string())
                    };
                    if let Some(p) = path {
                        if main_ready {
                            let _ = app_handle.emit_to(
                                window_labels::MAIN_LABEL,
                                "solomd://opened-file",
                                p,
                            );
                        } else if let Some(state) = app_handle.try_state::<PendingOpen>() {
                            state.0.lock().unwrap().push(p);
                        }
                    }
                }
            }

            _ => {}
        }
    });
}

#[cfg(test)]
mod nav_guard_tests {
    use super::is_app_url;

    fn ok(u: &str) -> bool {
        is_app_url(&tauri::Url::parse(u).unwrap())
    }

    #[test]
    fn app_pages_stay_in_the_webview() {
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("https://tauri.localhost/#heading"));
        assert!(ok("http://localhost:1420/?quickCapture=1"));
        assert!(ok("tauri://localhost/"));
        assert!(ok("about:blank"));
    }

    #[test]
    fn everything_else_is_refused() {
        assert!(!ok("https://example.com/"));
        assert!(!ok("http://tauri.localhost.evil.com/"));
        assert!(!ok("mailto:a@b.c"));
        assert!(!ok("file:///C:/Windows/notepad.exe"));
    }

    #[test]
    fn issue_966_slideshow_exit_waits_for_native_fullscreen_even_when_tao_clears_early() {
        use super::{SlideshowExitStep, SlideshowExitTracker};

        // macOS 13 regression: tao reports is_fullscreen() == false immediately
        // after set_fullscreen(false), while AppKit styleMask still has bit 14 set.
        let mut t = SlideshowExitTracker::new(true, Some(true));
        assert_eq!(t.step(false, Some(true), 60, true), SlideshowExitStep::Wait);
        assert_eq!(t.step(false, Some(true), 1250, true), SlideshowExitStep::Wait);

        // Once stuck well past RETRY_MS (2400ms) with desynced tao state, retry via native toggleFullScreen: once.
        assert_eq!(
            t.step(false, Some(true), 2450, true),
            SlideshowExitStep::RetryNativeExit
        );
        assert_eq!(t.step(false, Some(true), 2700, true), SlideshowExitStep::Wait);

        // A timed-out probe (`None`) must reset clear count and keep waiting instead of collapsing to tao_fs (`false`).
        assert_eq!(t.step(false, Some(false), 2800, true), SlideshowExitStep::Wait);
        assert_eq!(t.step(false, None, 3050, true), SlideshowExitStep::Wait);
        assert_eq!(t.step(false, Some(false), 3150, true), SlideshowExitStep::Wait);
        assert_eq!(
            t.step(false, Some(false), 3200, true),
            SlideshowExitStep::ReadyToDestroy { skip_hide: true }
        );
    }

    #[test]
    fn issue_966_slideshow_exit_catches_in_flight_enter_transition() {
        use super::{SlideshowExitStep, SlideshowExitTracker};

        // User pressed Esc right after setFullscreen(true): tao is true, AppKit styleMask not flipped yet.
        let mut t = SlideshowExitTracker::new(true, Some(false));
        assert_eq!(t.step(false, Some(false), 100, true), SlideshowExitStep::Wait);
        assert_eq!(t.step(false, Some(false), 300, true), SlideshowExitStep::Wait);

        // Enter animation flips AppKit styleMask on at 400ms; must keep waiting until it clears.
        assert_eq!(t.step(false, Some(true), 400, true), SlideshowExitStep::Wait);
        assert_eq!(t.step(false, Some(true), 700, true), SlideshowExitStep::Wait);

        // Clears at 900ms; needs 2 consecutive clear polls.
        assert_eq!(t.step(false, Some(false), 900, true), SlideshowExitStep::Wait);
        assert_eq!(
            t.step(false, Some(false), 950, true),
            SlideshowExitStep::ReadyToDestroy { skip_hide: true }
        );
    }

    #[test]
    fn issue_966_slideshow_exit_timeout_skips_hide_and_non_fs_closes_immediately() {
        use super::{SlideshowExitStep, SlideshowExitTracker};

        // While tao still tracks fullscreen, never double-toggle mid-exit; wait until deadline.
        let mut stuck = SlideshowExitTracker::new(true, Some(true));
        assert_eq!(stuck.step(true, Some(true), 2450, true), SlideshowExitStep::Wait);
        assert_eq!(
            stuck.step(true, Some(true), 4500, true),
            SlideshowExitStep::ReadyToDestroy { skip_hide: true }
        );

        let mut non_fs = SlideshowExitTracker::new(false, Some(false));
        assert_eq!(
            non_fs.step(false, Some(false), 0, true),
            SlideshowExitStep::ReadyToDestroy { skip_hide: false }
        );
    }
}
