//! What kind of window a label names, for the window-lifecycle code in
//! `runner.rs` (close interception, quitting, single-instance relaunch).
//!
//! Compiled twice, like `quick_capture.rs`: as a lib module (so `cargo test
//! --lib` covers it) and through `#[path]` inside the binary's `runner`.

/// The window tauri.conf.json creates at startup.
pub const MAIN_LABEL: &str = "main";

/// Kept in step with `quick_capture::CAPTURE_LABEL`; spelled out here so this
/// module has no dependencies (a test below pins the two together).
const QUICK_CAPTURE_LABEL: &str = "solomd-quick-capture";

/// Slideshow windows: `solomd-slideshow-<ts>` (useCommands.ts).
const SLIDESHOW_PREFIX: &str = "solomd-slideshow-";

/// True when `label` names a fullscreen slideshow presentation window.
#[allow(dead_code)]
pub fn is_slideshow_window(label: &str) -> bool {
    label.starts_with(SLIDESHOW_PREFIX)
}

/// Windows that hold documents the user can edit: the main window, "New
/// Window" (`solomd-<ts>`, lib/new-window.ts) and "open in new window"
/// (`solomd-window-<N>`, stores/windows.ts). Each runs the full editor, so
/// closing one must give its frontend the chance to keep unsaved edits.
///
/// The quick-capture box and slideshows are views with nothing to lose; they
/// close straight away.
pub fn is_editor_window(label: &str) -> bool {
    if label == MAIN_LABEL {
        return true;
    }
    label.starts_with("solomd-")
        && label != QUICK_CAPTURE_LABEL
        && !label.starts_with(SLIDESHOW_PREFIX)
}

/// Windows that only exist alongside the main one and must not outlive it.
/// A hidden quick-capture box kept the process alive after the main window
/// was closed, and a relaunch then handed off (single-instance) to a process
/// with no window to show.
pub fn closes_with_main(label: &str) -> bool {
    label == QUICK_CAPTURE_LABEL || label.starts_with(SLIDESHOW_PREFIX)
}

/// #799 — Compute a comfortable initial logical window size for a fresh install
/// (when no saved `.window-state.json` exists yet), proportional to the active
/// monitor's logical work area so it looks right across 100%/125%/150%/200% scaling.
#[allow(dead_code)]
pub fn compute_initial_window_logical_size(work_w: i32, work_h: i32) -> (u32, u32) {
    const MIN_W: i32 = 480;
    const MIN_H: i32 = 360;
    let usable_w = (work_w - 40).max(MIN_W);
    let usable_h = (work_h - 40).max(MIN_H);
    let target_w = ((work_w as f64) * 0.78).round() as i32;
    let target_h = ((work_h as f64) * 0.82).round() as i32;
    let w = target_w.clamp(960, 1440).min(usable_w).max(MIN_W);
    let h = target_h.clamp(640, 960).min(usable_h).max(MIN_H);
    (w as u32, h as u32)
}

/// #799 — True when a `.window-state.json` payload already records a valid
/// non-zero size (or maximized/fullscreen flag) for the `"main"` window.
#[allow(dead_code)]
pub fn has_saved_main_window_state_in_json(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    let Some(main) = val.get(MAIN_LABEL).and_then(|v| v.as_object()) else {
        return false;
    };
    let maximized = main.get("maximized").and_then(|v| v.as_bool()).unwrap_or(false);
    let fullscreen = main.get("fullscreen").and_then(|v| v.as_bool()).unwrap_or(false);
    if maximized || fullscreen {
        return true;
    }
    let w = main.get("width").and_then(|v| v.as_u64()).unwrap_or(0);
    let h = main.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
    w >= 200 && h >= 200
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_windows_are_main_and_both_kinds_of_second_window() {
        assert!(is_editor_window("main"));
        assert!(is_editor_window("solomd-1791460394123"));
        assert!(is_editor_window("solomd-window-3"));
    }

    #[test]
    fn capture_and_slideshow_are_not_editor_windows() {
        assert!(!is_editor_window(QUICK_CAPTURE_LABEL));
        assert!(!is_editor_window("solomd-slideshow-1791460394123"));
        assert!(!is_editor_window("something-else"));
        assert!(is_slideshow_window("solomd-slideshow-1791460394123"));
        assert!(!is_slideshow_window(MAIN_LABEL));
        assert!(!is_slideshow_window(QUICK_CAPTURE_LABEL));
    }

    #[test]
    fn capture_and_slideshow_close_with_main() {
        assert!(closes_with_main(QUICK_CAPTURE_LABEL));
        assert!(closes_with_main("solomd-slideshow-1"));
        assert!(!closes_with_main("main"));
        assert!(!closes_with_main("solomd-window-1"));
        assert!(!closes_with_main("solomd-123"));
    }

    #[test]
    fn capture_label_matches_the_quick_capture_module() {
        // `super::super`, not `crate::`: in the binary this module sits inside
        // `runner`, next to its own `quick_capture`.
        assert_eq!(QUICK_CAPTURE_LABEL, super::super::quick_capture::CAPTURE_LABEL);
    }

    #[test]
    fn issue_799_initial_window_size_scales_with_work_area_and_detects_saved_state() {
        // 1080p @ 100% -> 1440 x 853
        assert_eq!(compute_initial_window_logical_size(1920, 1040), (1440, 853));
        // 1080p @ 125% (1536 x 832) -> 1198 x 682
        assert_eq!(compute_initial_window_logical_size(1536, 832), (1198, 682));
        // 1080p @ 150% (1280 x 693) -> 998 x 640 (fits cleanly inside 693px logical work area)
        let (w150, h150) = compute_initial_window_logical_size(1280, 693);
        assert!(w150 >= 960 && w150 <= 1240, "got w={w150}");
        assert!(h150 >= 640 && h150 <= 653, "got h={h150}");
        // 1440p @ 150% (1707 x 933) -> 1331 x 765
        assert_eq!(compute_initial_window_logical_size(1707, 933), (1331, 765));
        // Small display (800 x 600) never overflows usable area
        assert_eq!(compute_initial_window_logical_size(800, 600), (760, 560));

        // Saved window state detection
        assert!(!has_saved_main_window_state_in_json(""));
        assert!(!has_saved_main_window_state_in_json("{}"));
        assert!(!has_saved_main_window_state_in_json(r#"{"main":{"width":0,"height":0}}"#));
        assert!(has_saved_main_window_state_in_json(r#"{"main":{"width":1400,"height":900}}"#));
        assert!(has_saved_main_window_state_in_json(r#"{"main":{"width":0,"height":0,"maximized":true}}"#));
    }
}
