#[cfg(target_os = "windows")]
const LEGACY_UNINSTALL_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Uninstall\SoloMD";
#[cfg(target_os = "windows")]
const LEGACY_PRODUCT_KEY: &str = r"Software\zhitong\SoloMD";

#[cfg(any(target_os = "windows", test))]
fn normalize_windows_path(value: &str) -> String {
    value
        .trim()
        .trim_matches('"')
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

#[cfg(any(target_os = "windows", test))]
fn is_expected_install_layout(
    current_exe: &str,
    program_files: &str,
    legacy_location: &str,
    local_app_data: &str,
) -> bool {
    let current_exe = normalize_windows_path(current_exe);
    let expected_current = format!(
        r"{}\solomd\solomd.exe",
        normalize_windows_path(program_files)
    );
    let legacy_location = normalize_windows_path(legacy_location);
    let expected_legacy = format!(r"{}\solomd", normalize_windows_path(local_app_data));

    current_exe == expected_current && legacy_location == expected_legacy
}

#[cfg(target_os = "windows")]
pub fn migrate_legacy_nsis_install() {
    use std::{env, path::PathBuf, process::Command};
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    let Ok(current_exe) = env::current_exe() else {
        return;
    };
    let (Ok(program_files), Ok(local_app_data)) =
        (env::var("ProgramFiles"), env::var("LOCALAPPDATA"))
    else {
        return;
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(uninstall_key) = hkcu.open_subkey(LEGACY_UNINSTALL_KEY) else {
        return;
    };
    let Ok(install_location) = uninstall_key.get_value::<String, _>("InstallLocation") else {
        return;
    };
    let Ok(product_key) = hkcu.open_subkey(LEGACY_PRODUCT_KEY) else {
        return;
    };
    let Ok(product_location) = product_key.get_value::<String, _>("") else {
        return;
    };

    let current_exe_text = current_exe.to_string_lossy();
    if !is_expected_install_layout(
        &current_exe_text,
        &program_files,
        &install_location,
        &local_app_data,
    ) || normalize_windows_path(&product_location) != normalize_windows_path(&install_location)
    {
        return;
    }

    let legacy_dir = PathBuf::from(install_location.trim().trim_matches('"'));
    let legacy_uninstaller = legacy_dir.join("uninstall.exe");
    let legacy_executable = legacy_dir.join("SoloMD.exe");
    if !legacy_uninstaller.is_file() || !legacy_executable.is_file() {
        return;
    }

    // Let the original NSIS uninstaller remove only the installation it owns:
    // its files, HKCU uninstall entry, file associations, shortcuts and stale
    // taskbar pin. User settings live separately under %APPDATA%\app.solomd.
    let Ok(status) = Command::new(legacy_uninstaller).arg("/S").status() else {
        return;
    };
    if status.success() {
        unsafe {
            windows_sys::Win32::UI::Shell::SHChangeNotify(
                windows_sys::Win32::UI::Shell::SHCNE_ASSOCCHANGED as i32,
                windows_sys::Win32::UI::Shell::SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn migrate_legacy_nsis_install() {}

/// True when the raw bytes of a `.lnk` reference the retired
/// `%LOCALAPPDATA%\SoloMD\SoloMD.exe` install. Shortcut files store the
/// target both as an ANSI/UTF-8 local base path and as a UTF-16 string;
/// match either, case-insensitively, so we don't depend on which fields
/// the shell happened to write.
#[cfg(any(target_os = "windows", test))]
fn lnk_references_legacy_install(bytes: &[u8]) -> bool {
    const NEEDLE: &str = r"appdata\local\solomd\solomd.exe";
    let hay: Vec<u8> = bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
    let narrow = NEEDLE.as_bytes();
    if hay.windows(narrow.len()).any(|w| w == narrow) {
        return true;
    }
    let wide: Vec<u8> = NEEDLE
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    hay.windows(wide.len()).any(|w| w == wide.as_slice())
}

/// The taskbar-pin gap behind "任务栏图标空白": the NSIS uninstaller that
/// `migrate_legacy_nsis_install` runs removes files and Start-Menu
/// shortcuts, but Windows offers it no way to remove a taskbar pin. A pin
/// created against the retired `%LOCALAPPDATA%` install therefore survives
/// pointing at a deleted exe — a dead, blank-icon taskbar button. Delete
/// any pin that still references the legacy path. Runs on every launch
/// (one small directory scan) so machines that migrated before this fix
/// get cleaned up too; pins for the MSI install never match and are kept.
#[cfg(target_os = "windows")]
pub fn remove_stale_taskbar_pins() {
    use std::path::PathBuf;

    let Some(app_data) = std::env::var_os("APPDATA") else {
        return;
    };
    let pin_dir = PathBuf::from(app_data)
        .join("Microsoft")
        .join("Internet Explorer")
        .join("Quick Launch")
        .join("User Pinned")
        .join("TaskBar");
    let Ok(entries) = std::fs::read_dir(&pin_dir) else {
        return;
    };
    let mut removed_any = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_lnk = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lnk"))
            == Some(true);
        if !is_lnk {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if lnk_references_legacy_install(&bytes) && std::fs::remove_file(&path).is_ok() {
            removed_any = true;
        }
    }
    if removed_any {
        unsafe {
            windows_sys::Win32::UI::Shell::SHChangeNotify(
                windows_sys::Win32::UI::Shell::SHCNE_ASSOCCHANGED as i32,
                windows_sys::Win32::UI::Shell::SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn remove_stale_taskbar_pins() {}

/// Extract the icon file path from a Windows `DefaultIcon` registry value such
/// as `"C:\Program Files\SoloMD\icons\file_icon.ico",0` or
/// `C:\Program Files\SoloMD\SoloMD.exe,0`.
#[cfg(any(target_os = "windows", test))]
fn parse_default_icon_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_part = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next().unwrap_or("")
    } else if let Some((head, tail)) = trimmed.rsplit_once(',') {
        if tail.trim().parse::<i32>().is_ok() {
            head
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let clean = path_part.trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}

/// Extract the executable path from a Windows `shell\open\command` value such
/// as `"C:\Program Files\SoloMD\SoloMD.exe" "%1"`.
#[cfg(any(target_os = "windows", test))]
fn parse_open_command_exe_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let exe_part = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next().unwrap_or("")
    } else {
        trimmed.split_whitespace().next().unwrap_or("")
    };
    let clean = exe_part.trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}

#[cfg(any(target_os = "windows", test))]
fn path_is_solomd_exe(path: &str) -> bool {
    let norm = normalize_windows_path(path);
    norm == "solomd.exe" || norm.ends_with(r"\solomd.exe")
}

/// True when an existing `HKCU\Software\Classes\SoloMD.*\DefaultIcon` value is
/// broken or legacy and should be repaired to the current install's document
/// icon. Deliberate user customizations pointing to another existing `.ico`
/// file — or unexpanded `%ENVVAR%` system/user icon paths that do not belong to
/// SoloMD — are preserved untouched.
#[cfg(any(target_os = "windows", test))]
fn should_repair_default_icon(
    current_raw: &str,
    expected_is_file_icon: bool,
    current_path_exists: bool,
) -> bool {
    let Some(parsed) = parse_default_icon_path(current_raw) else {
        return true;
    };
    let lower = parsed.to_ascii_lowercase();
    if parsed.contains('%') && !lower.contains("solomd") {
        return false;
    }
    if !current_path_exists {
        return true;
    }
    expected_is_file_icon && path_is_solomd_exe(&parsed)
}

#[cfg(any(target_os = "windows", test))]
fn progid_is_owned_by_solomd(default_icon: &str, open_command: &str) -> bool {
    default_icon.to_ascii_lowercase().contains("solomd")
        || open_command.to_ascii_lowercase().contains("solomd")
}

#[cfg(target_os = "windows")]
const LAST_ICON_NOTIFY_VERSION_VALUE: &str = "LastIconNotifyVersion";

/// Heal broken/legacy per-user (`HKCU`) SoloMD file-association icons and
/// trigger a one-time `SHChangeNotify(SHCNE_ASSOCCHANGED)` per app version so
/// Windows Explorer refreshes `.md` icons immediately after MSI upgrades.
///
/// Only runs for installed MSI builds that bundle `icons\file_icon.ico`;
/// portable / dev binaries exit early so launching a transient portable `.exe`
/// never hijacks existing `HKCU` file associations into a temporary folder.
#[cfg(target_os = "windows")]
pub fn repair_stale_file_icon_associations() {
    use std::{env, path::Path};
    use winreg::{enums::*, RegKey};

    let Ok(exe_path) = env::current_exe() else {
        return;
    };
    let bundled_icon = exe_path
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join("icons")
        .join("file_icon.ico");
    if !bundled_icon.is_file() {
        return;
    }
    let expected_icon_value = format!("\"{}\",0", bundled_icon.to_string_lossy());
    let expected_command_value = format!("\"{}\" \"%1\"", exe_path.to_string_lossy());

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let mut changed = false;

    const SOLOMD_PROGIDS: &[&str] = &[
        r"Software\Classes\SoloMD.md",
        r"Software\Classes\SoloMD.markdown",
        r"Software\Classes\SoloMD.mdown",
        r"Software\Classes\SoloMD.mkd",
        r"Software\Classes\SoloMD.mdz",
        r"Software\Classes\SoloMD.txt",
        r"Software\Classes\Applications\SoloMD.exe",
    ];

    let repair_progid_key = |prog_key: &RegKey| -> bool {
        let mut local_changed = false;
        // 1. Repair missing, broken, or legacy SoloMD.exe DefaultIcon under HKCU.
        match prog_key.open_subkey_with_flags("DefaultIcon", KEY_READ | KEY_WRITE) {
            Ok(icon_key) => {
                let current_raw = icon_key.get_value::<String, _>("").unwrap_or_default();
                let current_exists = parse_default_icon_path(&current_raw)
                    .map(|p| Path::new(&p).is_file())
                    .unwrap_or(false);
                if should_repair_default_icon(&current_raw, true, current_exists)
                    && current_raw != expected_icon_value
                    && icon_key.set_value("", &expected_icon_value).is_ok()
                {
                    local_changed = true;
                }
            }
            Err(_) => {
                if let Ok((icon_key, _)) = prog_key.create_subkey("DefaultIcon") {
                    if icon_key.set_value("", &expected_icon_value).is_ok() {
                        local_changed = true;
                    }
                }
            }
        }

        // 2. Repair stale shell\open\command pointing to a deleted SoloMD.exe
        //    and remove any stray advertised "command" value.
        if let Ok(cmd_key) =
            prog_key.open_subkey_with_flags(r"shell\open\command", KEY_READ | KEY_WRITE)
        {
            if cmd_key.delete_value("command").is_ok() {
                local_changed = true;
            }
            if let Ok(current_cmd) = cmd_key.get_value::<String, _>("") {
                if let Some(cmd_exe) = parse_open_command_exe_path(&current_cmd) {
                    if path_is_solomd_exe(&cmd_exe)
                        && !Path::new(&cmd_exe).is_file()
                        && cmd_key.set_value("", &expected_command_value).is_ok()
                    {
                        local_changed = true;
                    }
                }
            }
        }
        local_changed
    };

    for progid in SOLOMD_PROGIDS {
        if let Ok(prog_key) = hkcu.open_subkey_with_flags(progid, KEY_READ | KEY_WRITE) {
            if repair_progid_key(&prog_key) {
                changed = true;
            }
        }
    }

    // Also heal legacy NSIS "Markdown Document" ProgId ONLY when owned by SoloMD
    // (either DefaultIcon or shell\open\command mentions SoloMD).
    if let Ok(md_doc_key) =
        hkcu.open_subkey_with_flags(r"Software\Classes\Markdown Document", KEY_READ | KEY_WRITE)
    {
        let existing_icon = md_doc_key
            .open_subkey("DefaultIcon")
            .and_then(|k| k.get_value::<String, _>(""))
            .unwrap_or_default();
        let existing_cmd = md_doc_key
            .open_subkey(r"shell\open\command")
            .and_then(|k| k.get_value::<String, _>(""))
            .unwrap_or_default();
        if progid_is_owned_by_solomd(&existing_icon, &existing_cmd)
            && repair_progid_key(&md_doc_key)
        {
            changed = true;
        }
    }

    // Refresh Explorer's icon cache once after each MSI version upgrade so
    // newly written HKLM DefaultIcon entries take effect immediately without
    // requiring a reboot or manual "Set as default".
    let mut need_version_notify = false;
    let current_ver = env!("CARGO_PKG_VERSION");
    if let Ok((prod_key, _)) = hkcu.create_subkey(LEGACY_PRODUCT_KEY) {
        let last_ver = prod_key
            .get_value::<String, _>(LAST_ICON_NOTIFY_VERSION_VALUE)
            .unwrap_or_default();
        if last_ver != current_ver {
            let _ = prod_key.set_value(LAST_ICON_NOTIFY_VERSION_VALUE, &current_ver);
            need_version_notify = true;
        }
    }

    if changed || need_version_notify {
        unsafe {
            windows_sys::Win32::UI::Shell::SHChangeNotify(
                windows_sys::Win32::UI::Shell::SHCNE_ASSOCCHANGED as i32,
                windows_sys::Win32::UI::Shell::SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn repair_stale_file_icon_associations() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_default_icon_path_handles_quoted_unquoted_and_negative_index() {
        assert_eq!(
            parse_default_icon_path(r#""C:\Program Files\SoloMD\icons\file_icon.ico",0"#).as_deref(),
            Some(r"C:\Program Files\SoloMD\icons\file_icon.ico")
        );
        assert_eq!(
            parse_default_icon_path(r"C:\Program Files\SoloMD\SoloMD.exe,0").as_deref(),
            Some(r"C:\Program Files\SoloMD\SoloMD.exe")
        );
        assert_eq!(
            parse_default_icon_path(r"C:\Program Files\SoloMD\icons\file_icon.ico,-101").as_deref(),
            Some(r"C:\Program Files\SoloMD\icons\file_icon.ico")
        );
        assert_eq!(
            parse_default_icon_path(r#""C:\Users\Alex, Jr\SoloMD\file_icon.ico",0"#).as_deref(),
            Some(r"C:\Users\Alex, Jr\SoloMD\file_icon.ico")
        );
        assert_eq!(parse_default_icon_path("   "), None);
    }

    #[test]
    fn should_repair_default_icon_heals_missing_and_legacy_exe_but_keeps_custom() {
        // Missing icon on disk (e.g. retired %LOCALAPPDATA%\SoloMD\icons\file_icon.ico) -> repair
        assert!(should_repair_default_icon(
            r#""C:\Users\Alex\AppData\Local\SoloMD\icons\file_icon.ico",0"#,
            true,
            false
        ));
        // Empty value -> repair
        assert!(should_repair_default_icon("", true, false));
        // Legacy v4.13 SoloMD.exe,0 while file_icon.ico is available -> upgrade to document icon
        assert!(should_repair_default_icon(
            r"C:\Program Files\SoloMD\SoloMD.exe,0",
            true,
            true
        ));
        // Existing valid file_icon.ico -> keep untouched
        assert!(!should_repair_default_icon(
            r#""C:\Program Files\SoloMD\icons\file_icon.ico",0"#,
            true,
            true
        ));
        // Deliberate custom icon on disk -> keep untouched
        assert!(!should_repair_default_icon(
            r"D:\CustomIcons\my-markdown.ico,0",
            true,
            true
        ));
        // Unexpanded %ENVVAR% custom icon (not SoloMD) -> preserve even if Path::is_file() is false
        assert!(!should_repair_default_icon(
            r"%SystemRoot%\System32\imageres.dll,-102",
            true,
            false
        ));
        assert!(!should_repair_default_icon(
            r"%USERPROFILE%\icons\markdown.ico,0",
            true,
            false
        ));
        // Unexpanded %LOCALAPPDATA%\SoloMD\... belongs to SoloMD -> repair
        assert!(should_repair_default_icon(
            r"%LOCALAPPDATA%\SoloMD\icons\file_icon.ico,0",
            true,
            false
        ));
        // When running without bundled file_icon.ico, do not churn valid SoloMD.exe,0
        assert!(!should_repair_default_icon(
            r"C:\Program Files\SoloMD\SoloMD.exe,0",
            false,
            true
        ));
    }

    #[test]
    fn progid_ownership_check_protects_third_party_markdown_document() {
        assert!(progid_is_owned_by_solomd(
            r#""C:\Users\Alex\AppData\Local\SoloMD\icons\file_icon.ico",0"#,
            ""
        ));
        assert!(progid_is_owned_by_solomd(
            "",
            r#""C:\Users\Alex\AppData\Local\SoloMD\SoloMD.exe" "%1""#
        ));
        assert!(!progid_is_owned_by_solomd(
            r#""C:\Program Files\Typora\resources\assets\file.ico",0"#,
            r#""C:\Program Files\Typora\Typora.exe" "%1""#
        ));
    }

    #[test]
    fn parse_open_command_exe_path_extracts_quoted_and_bare_paths() {
        assert_eq!(
            parse_open_command_exe_path(r#""C:\Program Files\SoloMD\SoloMD.exe" "%1""#).as_deref(),
            Some(r"C:\Program Files\SoloMD\SoloMD.exe")
        );
        assert_eq!(
            parse_open_command_exe_path(r"C:\Tools\SoloMD.exe %1").as_deref(),
            Some(r"C:\Tools\SoloMD.exe")
        );
        assert!(path_is_solomd_exe(r"C:\Users\Alex\AppData\Local\SoloMD\SoloMD.exe"));
        assert!(!path_is_solomd_exe(r"C:\Windows\System32\notepad.exe"));
    }

    #[test]
    fn lnk_matcher_finds_legacy_path_in_both_encodings() {
        let narrow = b"garbage C:\\Users\\alex\\AppData\\Local\\SoloMD\\SoloMD.exe tail".to_vec();
        assert!(lnk_references_legacy_install(&narrow));
        let wide: Vec<u8> = "C:\\Users\\Alex\\APPDATA\\Local\\SoloMD\\SoloMD.exe"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        assert!(lnk_references_legacy_install(&wide));
    }

    #[test]
    fn lnk_matcher_keeps_msi_and_unrelated_pins() {
        assert!(!lnk_references_legacy_install(
            b"C:\\Program Files\\SoloMD\\SoloMD.exe"
        ));
        assert!(!lnk_references_legacy_install(b"C:\\Tools\\Other\\App.exe"));
    }

    #[test]
    fn accepts_only_the_official_msi_and_legacy_nsis_paths() {
        assert!(is_expected_install_layout(
            r"C:\Program Files\SoloMD\SoloMD.exe",
            r"C:\Program Files",
            r#""C:\Users\alex\AppData\Local\SoloMD""#,
            r"C:\Users\alex\AppData\Local",
        ));
    }

    #[test]
    fn rejects_portable_or_unrelated_directories() {
        assert!(!is_expected_install_layout(
            r"D:\Portable\SoloMD.exe",
            r"C:\Program Files",
            r"C:\Users\alex\AppData\Local\SoloMD",
            r"C:\Users\alex\AppData\Local",
        ));
        assert!(!is_expected_install_layout(
            r"C:\Program Files\SoloMD\SoloMD.exe",
            r"C:\Program Files",
            r"C:\Users\alex\AppData\Local\OtherApp",
            r"C:\Users\alex\AppData\Local",
        ));
    }
}
