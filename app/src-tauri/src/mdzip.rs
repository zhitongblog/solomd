//! #798 — MDZip (`.mdz`) single-file Markdown container support.
//!
//! Conforms to the MDZip specification (https://mdzip.org / mdzip-project/mdzip-spec):
//! - Entry-point discovery (§5.5): `manifest.json.entryPoint` -> `index.md` -> sole non-support
//!   root `.md`/`.markdown` file (ignoring ASCII case-insensitive README/AGENTS/LICENSE/CHANGELOG/CONTRIBUTING)
//!   -> sole root `.md`/`.markdown` file.
//! - Conforming in-place producer (§14.1): saving updates the edited entry point, newly added/changed
//!   assets, and `manifest.json` while preserving every untouched archive file and every unrecognized
//!   `manifest.json` field (e.g. `x-other-app`, `author`, `created`).
//! - Security hardening (§13): refuses ZIP bombs (forged uncompressed sizes, high compression ratio,
//!   overlapping ZIP entries, single/total byte caps), unsupported compression methods, path traversal,
//!   and never creates or follows symbolic links.

use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MDZIP_SPEC_VERSION: &str = "1.2.0";
const MAX_ENTRY_COUNT: usize = 10_000;
const MAX_SINGLE_ENTRY_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
const RATIO_CHECK_MIN_BYTES: u64 = 1024 * 1024; // 1 MiB
const MAX_COMPRESSION_RATIO: u64 = 100;

const SUPPORT_STEMS: &[&str] = &["readme", "agents", "license", "changelog", "contributing"];

#[derive(Debug, Clone, Serialize)]
pub struct MdzExtractResult {
    pub md_path: String,
    pub entry_point: String,
    pub title: Option<String>,
    pub symlink_count: usize,
    /// Every regular file entry in the archive (archive-relative paths).
    pub files: Vec<String>,
    /// Raw `manifest.json` text when the archive carries one.
    pub manifest: Option<String>,
}

/// Format current UTC timestamp as RFC 3339 (`YYYY-MM-DDTHH:MM:SSZ`) without extra crates.
fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = (secs % 86_400) as u32;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn is_md_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

fn is_support_root_file(path: &str) -> bool {
    if path.contains('/') {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    let stem = lower
        .strip_suffix(".markdown")
        .or_else(|| lower.strip_suffix(".md"));
    match stem {
        Some(s) => SUPPORT_STEMS.contains(&s),
        None => false,
    }
}

/// Validate a relative MDZip archive path (§5.4).
fn validate_archive_rel_path(raw: &str, allow_trailing_slash: bool) -> Result<String, String> {
    if raw.is_empty() {
        return Err("ERR_PATH_INVALID: empty archive path".into());
    }
    if raw.contains('\0') || raw.contains('\\') {
        return Err(format!("ERR_PATH_INVALID: disallowed character in path: {raw}"));
    }
    if raw.starts_with('/') {
        return Err(format!("ERR_PATH_INVALID: absolute path not allowed: {raw}"));
    }
    let trimmed = if allow_trailing_slash {
        raw.trim_end_matches('/')
    } else {
        if raw.ends_with('/') {
            return Err(format!("ERR_PATH_INVALID: directory path where file expected: {raw}"));
        }
        raw
    };
    if trimmed.is_empty() {
        return Err("ERR_PATH_INVALID: empty path".into());
    }
    // Reject Windows drive prefix like `C:...`
    if trimmed.len() >= 2 && trimmed.as_bytes()[0].is_ascii_alphabetic() && trimmed.as_bytes()[1] == b':' {
        return Err(format!("ERR_PATH_INVALID: drive-prefixed path not allowed: {raw}"));
    }
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("ERR_PATH_INVALID: invalid path segment in {raw}"));
        }
    }
    Ok(trimmed.to_string())
}

fn is_unix_symlink(unix_mode: Option<u32>) -> bool {
    // ZIP stores Unix mode in the upper 16 bits of external_attributes; `zip` crate's
    // `unix_mode()` already shifts it into the low 16 bits (e.g. 0o120777).
    unix_mode.is_some_and(|m| (m & 0o170000) == 0o120000)
}

fn is_supported_compression(method: CompressionMethod) -> bool {
    matches!(method, CompressionMethod::Stored | CompressionMethod::Deflated)
}

fn is_valid_semver(s: &str) -> bool {
    let core = s.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

struct ValidatedZipSummary {
    file_indices: HashMap<String, usize>,
    ordered_files: Vec<(String, usize)>,
    symlink_indices: Vec<usize>,
}

/// Inspect archive headers for ZIP bombs, overlapping entries, unsupported compression,
/// path traversal, duplicates, and file/dir conflicts BEFORE reading/extracting data.
fn validate_archive_structure<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<ValidatedZipSummary, String> {
    let count = archive.len();
    if count > MAX_ENTRY_COUNT {
        return Err(format!(
            "ERR_LIMIT_EXCEEDED: archive contains {count} entries (max {MAX_ENTRY_COUNT})"
        ));
    }

    let mut data_spans: Vec<(u64, u64, String)> = Vec::new();
    let mut file_indices: HashMap<String, usize> = HashMap::new();
    let mut ordered_files: Vec<(String, usize)> = Vec::new();
    let mut symlink_indices: Vec<usize> = Vec::new();
    let mut dir_paths: HashSet<String> = HashSet::new();
    let mut declared_total: u64 = 0;

    for idx in 0..count {
        let raw = archive
            .by_index_raw(idx)
            .map_err(|e| format!("ERR_ARCHIVE_CORRUPT: cannot inspect entry {idx}: {e}"))?;

        let raw_name = raw.name().to_string();
        let is_dir = raw.is_dir() || raw_name.ends_with('/');
        let comp = raw.compression();
        let unix_mode = raw.unix_mode();
        let is_symlink = raw.is_symlink() || is_unix_symlink(unix_mode);
        let compressed_size = raw.compressed_size();
        let declared_size = raw.size();
        let data_start = raw.data_start();
        drop(raw);

        // Skip OS Finder metadata folders
        if raw_name.starts_with("__MACOSX/") || raw_name == "__MACOSX" {
            continue;
        }

        // Security: skip symbolic links during extraction without following or creating
        // them on disk, but validate compression/data-span overlap and remember their
        // indices so in-place saves preserve them (#822).
        if is_symlink {
            if !is_supported_compression(comp) {
                return Err(format!(
                    "ERR_UNSUPPORTED_COMPRESSION: symlink entry '{raw_name}' uses unsupported compression method {comp:?}"
                ));
            }
            if compressed_size > 0 {
                let data_end = data_start.saturating_add(compressed_size);
                data_spans.push((data_start, data_end, raw_name));
            }
            symlink_indices.push(idx);
            continue;
        }

        if !is_dir && !is_supported_compression(comp) {
            return Err(format!(
                "ERR_UNSUPPORTED_COMPRESSION: entry '{raw_name}' uses unsupported compression method {comp:?}"
            ));
        }

        let norm = validate_archive_rel_path(&raw_name, is_dir)?;

        if compressed_size > 0 {
            let data_end = data_start.saturating_add(compressed_size);
            data_spans.push((data_start, data_end, norm.clone()));
        }

        if is_dir {
            dir_paths.insert(norm);
            continue;
        }

        // Check declared size & ratio limits up front
        if declared_size > MAX_SINGLE_ENTRY_BYTES {
            return Err(format!(
                "ERR_LIMIT_EXCEEDED: entry '{norm}' exceeds maximum size ({declared_size} bytes)"
            ));
        }
        declared_total = declared_total.saturating_add(declared_size);
        if declared_total > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(format!(
                "ERR_LIMIT_EXCEEDED: archive uncompressed total exceeds limit ({declared_total} bytes)"
            ));
        }
        if declared_size >= RATIO_CHECK_MIN_BYTES
            && (compressed_size == 0 || declared_size / compressed_size > MAX_COMPRESSION_RATIO)
        {
            return Err(format!(
                "ERR_HIGH_COMPRESSION_RATIO: entry '{norm}' has suspicious compression ratio ({declared_size}/{compressed_size})"
            ));
        }

        // Record implicit parent directories for file-vs-dir conflict detection
        let mut cur = norm.as_str();
        while let Some(slash) = cur.rfind('/') {
            let parent = &cur[..slash];
            dir_paths.insert(parent.to_string());
            cur = parent;
        }

        // Manifest duplicate members: spec §6.4 says last wins; reject duplicate non-manifest paths
        if file_indices.contains_key(&norm) && norm != "manifest.json" {
            return Err(format!("ERR_DUPLICATE_PATH: duplicate archive entry '{norm}'"));
        }
        if norm == "manifest.json" {
            ordered_files.retain(|(p, _)| p != "manifest.json");
        }
        file_indices.insert(norm.clone(), idx);
        ordered_files.push((norm, idx));
    }

    // Check file-vs-directory conflicts (§5.4 / §13.1)
    for path in file_indices.keys() {
        if dir_paths.contains(path) {
            return Err(format!(
                "ERR_PATH_CONFLICT: '{path}' is both a file and a directory"
            ));
        }
    }

    // Check overlapping compressed data spans (ZIP bomb defense)
    data_spans.sort_by_key(|(start, end, _)| (*start, *end));
    for win in data_spans.windows(2) {
        let (_, prev_end, ref prev_name) = win[0];
        let (cur_start, _, ref cur_name) = win[1];
        if cur_start < prev_end {
            return Err(format!(
                "ERR_OVERLAPPING_ENTRIES: ZIP entries '{prev_name}' and '{cur_name}' overlap"
            ));
        }
    }

    Ok(ValidatedZipSummary {
        file_indices,
        ordered_files,
        symlink_indices,
    })
}

/// Read an archive entry with strict streaming bounds against forged uncompressed sizes
/// and high compression ratios.
fn read_entry_bounded<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    idx: usize,
    name: &str,
    total_read: &mut u64,
) -> Result<Vec<u8>, String> {
    let mut entry = archive
        .by_index(idx)
        .map_err(|e| format!("ERR_ARCHIVE_READ: failed to open '{name}': {e}"))?;
    let declared_size = entry.size();
    let compressed_size = entry.compressed_size();

    let mut out = Vec::with_capacity(declared_size.min(1024 * 1024) as usize);
    let mut buf = [0u8; 32 * 1024];
    let mut actual_size: u64 = 0;

    loop {
        let n = entry
            .read(&mut buf)
            .map_err(|e| format!("ERR_ARCHIVE_READ: failed reading '{name}': {e}"))?;
        if n == 0 {
            break;
        }
        actual_size = actual_size.saturating_add(n as u64);
        *total_read = total_read.saturating_add(n as u64);

        if actual_size > MAX_SINGLE_ENTRY_BYTES || *total_read > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(format!(
                "ERR_LIMIT_EXCEEDED: decompressed size exceeded limit while reading '{name}'"
            ));
        }
        if actual_size >= RATIO_CHECK_MIN_BYTES
            && (compressed_size == 0 || actual_size / compressed_size > MAX_COMPRESSION_RATIO)
        {
            return Err(format!(
                "ERR_HIGH_COMPRESSION_RATIO: entry '{name}' exceeded maximum compression ratio"
            ));
        }
        if actual_size > declared_size {
            return Err(format!(
                "ERR_FORGED_SIZE: entry '{name}' decompressed past declared size ({declared_size})"
            ));
        }
        out.extend_from_slice(&buf[..n]);
    }

    if actual_size != declared_size {
        return Err(format!(
            "ERR_FORGED_SIZE: entry '{name}' declared {declared_size} bytes but decompressed {actual_size} bytes"
        ));
    }

    Ok(out)
}

/// Validate `manifest.json` critical fields (§6.4) and resolve the archive's entry point (§5.5).
fn resolve_entry_point_and_title(
    manifest_opt: Option<&Value>,
    file_indices: &HashMap<String, usize>,
) -> Result<(String, Option<String>), String> {
    let mut title: Option<String> = None;

    if let Some(m) = manifest_opt {
        let obj = m
            .as_object()
            .ok_or_else(|| "ERR_MANIFEST_INVALID: manifest.json root must be a JSON object".to_string())?;

        // Critical field: `spec` / `spec.version`
        if let Some(spec) = obj.get("spec") {
            let spec_obj = spec
                .as_object()
                .ok_or_else(|| "ERR_MANIFEST_INVALID: manifest.spec must be an object".to_string())?;
            if let Some(ver) = spec_obj.get("version") {
                let ver_s = ver.as_str().ok_or_else(|| {
                    "ERR_MANIFEST_INVALID: manifest.spec.version must be a string".to_string()
                })?;
                if !is_valid_semver(ver_s) {
                    return Err(format!(
                        "ERR_MANIFEST_INVALID: manifest.spec.version '{ver_s}' is not valid SemVer"
                    ));
                }
            }
        }

        // Critical field: `mode`
        if let Some(mode) = obj.get("mode") {
            let mode_s = mode
                .as_str()
                .ok_or_else(|| "ERR_MANIFEST_INVALID: manifest.mode must be a string".to_string())?;
            if mode_s != "document" && mode_s != "project" {
                return Err(format!(
                    "ERR_MANIFEST_INVALID: unrecognized manifest.mode '{mode_s}'"
                ));
            }
        }

        // Descriptive field: `title`
        if let Some(t) = obj.get("title").and_then(|v| v.as_str()) {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                title = Some(trimmed.to_string());
            }
        }

        // Critical field: `entryPoint` (§5.5 rule 1 — never silently fall back if declared!)
        if let Some(ep_val) = obj.get("entryPoint") {
            let ep_raw = ep_val.as_str().ok_or_else(|| {
                "ERR_ENTRYPOINT_INVALID: manifest.entryPoint must be a string".to_string()
            })?;
            let ep_norm = validate_archive_rel_path(ep_raw, false)
                .map_err(|_| format!("ERR_ENTRYPOINT_INVALID: invalid entryPoint '{ep_raw}'"))?;
            if !is_md_extension(&ep_norm) {
                return Err(format!(
                    "ERR_ENTRYPOINT_INVALID: entryPoint '{ep_norm}' is not a Markdown file"
                ));
            }
            if !file_indices.contains_key(&ep_norm) {
                return Err(format!(
                    "ERR_ENTRYPOINT_MISSING: declared entryPoint '{ep_norm}' not found in archive"
                ));
            }
            return Ok((ep_norm, title));
        }
    }

    // §5.5 Rule 2: `index.md` at archive root
    if file_indices.contains_key("index.md") {
        return Ok(("index.md".to_string(), title));
    }

    // §5.5 Rule 3: sole non-support Markdown file at archive root
    let mut root_mds: Vec<&String> = file_indices
        .keys()
        .filter(|p| !p.contains('/') && is_md_extension(p))
        .collect();
    root_mds.sort();

    let non_support: Vec<&String> = root_mds
        .iter()
        .copied()
        .filter(|p| !is_support_root_file(p))
        .collect();
    if non_support.len() == 1 {
        return Ok((non_support[0].clone(), title));
    }

    // §5.5 Rule 4: sole root Markdown file overall (e.g., archive containing only `README.md`)
    if non_support.is_empty() && root_mds.len() == 1 {
        return Ok((root_mds[0].clone(), title));
    }

    Err("ERR_ENTRYPOINT_MISSING: could not determine primary Markdown entry point in .mdz archive".into())
}

/// Extract a `.mdz` archive safely into `output_dir`, preserving internal directory structure
/// and validating ZIP bomb limits, compression methods, symlinks, and entry point rules.
pub fn extract_mdz_inner(archive_path: &str, output_dir: &str) -> Result<MdzExtractResult, String> {
    let zip_file = fs::File::open(archive_path).map_err(|e| format!("open .mdz failed: {e}"))?;
    let mut archive =
        ZipArchive::new(zip_file).map_err(|e| format!("invalid .mdz archive: {e}"))?;

    let summary = validate_archive_structure(&mut archive)?;
    let mut total_read: u64 = 0;

    // Parse manifest.json first if present
    let mut manifest_raw: Option<String> = None;
    let manifest_val: Option<Value> = if let Some(&m_idx) = summary.file_indices.get("manifest.json") {
        let bytes = read_entry_bounded(&mut archive, m_idx, "manifest.json", &mut total_read)?;
        manifest_raw = Some(String::from_utf8_lossy(&bytes).into_owned());
        let parsed: Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("ERR_MANIFEST_INVALID: invalid manifest.json: {e}"))?;
        Some(parsed)
    } else {
        None
    };

    let (entry_point, title) = resolve_entry_point_and_title(manifest_val.as_ref(), &summary.file_indices)?;

    let out_dir = Path::new(output_dir);
    fs::create_dir_all(out_dir).map_err(|e| format!("mkdir work dir failed: {e}"))?;
    let out_canon = fs::canonicalize(out_dir).unwrap_or_else(|_| out_dir.to_path_buf());

    let extract_res: Result<(), String> = (|| {
        for (rel_path, idx) in &summary.ordered_files {
            if rel_path == "manifest.json" {
                continue;
            }
            let bytes = read_entry_bounded(&mut archive, *idx, rel_path, &mut total_read)?;
            let target = out_canon.join(rel_path);
            if !target.starts_with(&out_canon) {
                return Err(format!("ERR_PATH_INVALID: target escapes work dir: {rel_path}"));
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir parent for {rel_path} failed: {e}"))?;
            }
            fs::write(&target, &bytes)
                .map_err(|e| format!("write extracted {rel_path} failed: {e}"))?;
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(out_dir);
        return Err(err);
    }

    let md_path = out_dir.join(&entry_point);
    if !md_path.is_file() {
        let _ = fs::remove_dir_all(out_dir);
        return Err(format!(
            "ERR_ENTRYPOINT_MISSING: extracted entry point '{}' not found",
            entry_point
        ));
    }

    Ok(MdzExtractResult {
        md_path: md_path.to_string_lossy().into_owned(),
        entry_point,
        title,
        symlink_count: summary.symlink_indices.len(),
        files: summary
            .ordered_files
            .iter()
            .map(|(p, _)| p.clone())
            .collect(),
        manifest: manifest_raw,
    })
}

fn build_updated_manifest(
    existing: Option<Value>,
    entry_point: &str,
    title_hint: Option<&str>,
    is_new_archive: bool,
) -> Value {
    let now = now_rfc3339_utc();
    let mut root: Map<String, Value> = match existing {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };

    // Preserve existing `spec` fields while ensuring `spec.version` is valid SemVer
    let mut spec_map = root
        .remove("spec")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if spec_map
        .get("version")
        .and_then(|v| v.as_str())
        .is_none_or(|v| !is_valid_semver(v))
    {
        spec_map.insert("version".into(), Value::String(MDZIP_SPEC_VERSION.into()));
    }
    root.insert("spec".into(), Value::Object(spec_map));

    // Preserve existing valid `mode`, defaulting to `"document"`
    let has_valid_mode = root
        .get("mode")
        .and_then(|v| v.as_str())
        .is_some_and(|m| m == "document" || m == "project");
    if !has_valid_mode {
        root.insert("mode".into(), Value::String("document".into()));
    }

    // Always write canonical `entryPoint`
    root.insert("entryPoint".into(), Value::String(entry_point.to_string()));

    // Set `title` only if absent and a non-empty hint was provided
    if !root.contains_key("title") {
        if let Some(t) = title_hint.map(str::trim).filter(|s| !s.is_empty()) {
            root.insert("title".into(), Value::String(t.to_string()));
        }
    }

    // Set `created` only on newly created archives (preserve existing `created` verbatim!)
    if is_new_archive && !root.contains_key("created") {
        let mut created = Map::new();
        created.insert("when".into(), Value::String(now.clone()));
        root.insert("created".into(), Value::Object(created));
    }

    // Update `modified.when`, preserving `modified.by` if existing was an object
    let mut modified_map = root
        .remove("modified")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    modified_map.insert("when".into(), Value::String(now));
    root.insert("modified".into(), Value::Object(modified_map));

    // Update `producer.application`, preserving any other keys under `producer`
    // (e.g. `core`) AND any unknown fields inside `producer.application`
    // (e.g. `x-build`, `type`) per MDZip spec §14.1 / P-004 (#822).
    let mut producer_map = root
        .remove("producer")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut app_map = producer_map
        .remove("application")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    app_map.insert("name".into(), Value::String("SoloMD".into()));
    app_map.insert("version".into(), Value::String(env!("CARGO_PKG_VERSION").into()));
    app_map.insert("url".into(), Value::String("https://solomd.app".into()));
    producer_map.insert("application".into(), Value::Object(app_map));
    root.insert("producer".into(), Value::Object(producer_map));

    Value::Object(root)
}

fn write_zip_atomically<F>(output_path: &str, write_fn: F) -> Result<(), String>
where
    F: FnOnce(&mut ZipWriter<fs::File>) -> Result<(), String>,
{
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
        out.file_name().and_then(|n| n.to_str()).unwrap_or("doc.mdz"),
        std::process::id(),
        stamp
    );
    let tmp_path = out
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| PathBuf::from(&tmp_name));

    let res: Result<(), String> = (|| {
        let file = fs::File::create(&tmp_path)
            .map_err(|e| format!("create temp .mdz failed: {e}"))?;
        let mut zip = ZipWriter::new(file);
        write_fn(&mut zip)?;
        let out_file = zip.finish().map_err(|e| format!("zip finish failed: {e}"))?;
        let _ = out_file.sync_all();
        drop(out_file);
        Ok(())
    })();

    if let Err(err) = res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if fs::rename(&tmp_path, out).is_err() {
        if let Err(e) = fs::copy(&tmp_path, out) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("replace .mdz failed: {e}"));
        }
        let _ = fs::remove_file(&tmp_path);
    }
    super::watcher::mark_self_write(output_path);
    Ok(())
}

/// Conforming in-place update of an `.mdz` archive (§14.1):
/// - If `output_path` already exists (or `source_archive_path` is provided), copies EVERY
///   untouched entry verbatim and preserves EVERY unrecognized field in `manifest.json`.
/// - Updates `entry_point` (the archive-relative target Markdown path, which may be any
///   Markdown file in the archive, not only the declared entry point) with `markdown`,
///   and writes/replaces any `(archive_rel, abs_disk_path)` entries in `extra_files`
///   (e.g. newly pasted images under `assets/`).
/// - Atomic write: on failure, leaves the existing `.mdz` completely untouched.
pub fn update_mdz_inner(
    output_path: &str,
    source_archive_path: Option<&str>,
    entry_point: &str,
    markdown: &str,
    extra_files: &[(String, String)],
    title_hint: Option<&str>,
) -> Result<(), String> {
    let ep_norm = validate_archive_rel_path(entry_point, false)?;
    if !is_md_extension(&ep_norm) {
        return Err(format!("ERR_ENTRYPOINT_INVALID: '{ep_norm}' is not a Markdown file"));
    }

    let src_path = source_archive_path.unwrap_or(output_path);
    let has_existing = Path::new(src_path).is_file();

    // Load untouched entries, symlink entries & existing manifest from the source `.mdz` archive (if present)
    let mut existing_manifest: Option<Value> = None;
    let mut existing_entry_point: Option<String> = None;
    let mut preserved_entries: Vec<(String, Vec<u8>, CompressionMethod)> = Vec::new();
    let mut preserved_symlinks: Vec<(String, String)> = Vec::new();

    // Normalize extra_files map: archive_rel -> abs_disk_path
    let mut extra_map: HashMap<String, String> = HashMap::new();
    let mut extra_order: Vec<String> = Vec::new();
    for (rel, abs) in extra_files {
        if rel.is_empty() || abs.is_empty() || !Path::new(abs).is_file() {
            continue;
        }
        let norm = validate_archive_rel_path(rel, false)?;
        if norm == "manifest.json" || norm == ep_norm {
            continue;
        }
        if !extra_map.contains_key(&norm) {
            extra_order.push(norm.clone());
        }
        extra_map.insert(norm, abs.clone());
    }

    if has_existing {
        let f = fs::File::open(src_path)
            .map_err(|e| format!("open existing .mdz failed: {e}"))?;
        let mut archive =
            ZipArchive::new(f).map_err(|e| format!("invalid existing .mdz archive: {e}"))?;
        let summary = validate_archive_structure(&mut archive)?;
        let mut total_read: u64 = 0;

        for (rel_path, idx) in &summary.ordered_files {
            if rel_path == "manifest.json" {
                let bytes = read_entry_bounded(&mut archive, *idx, rel_path, &mut total_read)?;
                if let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) {
                    existing_manifest = Some(parsed);
                }
                continue;
            }
            if rel_path == &ep_norm || extra_map.contains_key(rel_path) {
                continue;
            }
            let comp = archive
                .by_index_raw(*idx)
                .map(|r| r.compression())
                .unwrap_or(CompressionMethod::Deflated);
            let bytes = read_entry_bounded(&mut archive, *idx, rel_path, &mut total_read)?;
            preserved_entries.push((rel_path.clone(), bytes, comp));
        }

        // #822 — Preserve symbolic link entries as links without ever following or
        // extracting them on disk (MDZip spec §14.1, check P-008).
        for idx in &summary.symlink_indices {
            let mut entry = archive
                .by_index(*idx)
                .map_err(|e| format!("read symlink entry failed: {e}"))?;
            let name = entry.name().to_string();
            let mut target = String::new();
            (&mut entry)
                .take(4096)
                .read_to_string(&mut target)
                .map_err(|e| format!("read symlink target failed: {e}"))?;
            if name != "manifest.json" && name != ep_norm && !extra_map.contains_key(&name) {
                preserved_symlinks.push((name, target));
            }
        }

        // #942 — Saving a non-entry Markdown file must keep the archive's existing
        // entry point: the manifest's declared `entryPoint`, or §5.5 discovery when
        // the archive had no manifest.
        existing_entry_point = existing_manifest
            .as_ref()
            .and_then(|m| m.get("entryPoint"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .or_else(|| {
                resolve_entry_point_and_title(existing_manifest.as_ref(), &summary.file_indices)
                    .ok()
                    .map(|(ep, _)| ep)
            });
    }

    let manifest_entry_point = existing_entry_point.as_deref().unwrap_or(&ep_norm);
    let manifest_val = build_updated_manifest(existing_manifest, manifest_entry_point, title_hint, !has_existing);
    let manifest_bytes = serde_json::to_vec_pretty(&manifest_val)
        .map_err(|e| format!("serialize manifest.json failed: {e}"))?;

    write_zip_atomically(output_path, |zip| {
        let opts_deflated =
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let opts_stored =
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        // 1. manifest.json
        zip.start_file("manifest.json", opts_deflated)
            .map_err(|e| format!("zip manifest.json failed: {e}"))?;
        zip.write_all(&manifest_bytes)
            .map_err(|e| format!("write manifest.json failed: {e}"))?;
        zip.write_all(b"\n")
            .map_err(|e| format!("write manifest.json newline failed: {e}"))?;

        // 2. Updated target Markdown (entry point or another archive Markdown file)
        zip.start_file(&ep_norm, opts_deflated)
            .map_err(|e| format!("zip {ep_norm} failed: {e}"))?;
        zip.write_all(markdown.as_bytes())
            .map_err(|e| format!("write {ep_norm} failed: {e}"))?;

        // 3. Preserved untouched entries from original archive
        for (rel, bytes, comp) in &preserved_entries {
            let opts = if *comp == CompressionMethod::Stored {
                opts_stored
            } else {
                opts_deflated
            };
            zip.start_file(rel, opts)
                .map_err(|e| format!("zip preserved {rel} failed: {e}"))?;
            zip.write_all(bytes)
                .map_err(|e| format!("write preserved {rel} failed: {e}"))?;
        }

        // 3b. Preserved symbolic link entries written back as links (#822)
        for (name, target) in &preserved_symlinks {
            zip.add_symlink(name, target, SimpleFileOptions::default())
                .map_err(|e| format!("copy symlink entry {name} failed: {e}"))?;
        }

        // 4. New or updated extra files (e.g. pasted images under `assets/`)
        for rel in &extra_order {
            if let Some(abs) = extra_map.get(rel) {
                if let Ok(mut src_file) = fs::File::open(abs) {
                    let is_compressible = rel.to_ascii_lowercase().ends_with(".svg")
                        || rel.to_ascii_lowercase().ends_with(".md")
                        || rel.to_ascii_lowercase().ends_with(".json")
                        || rel.to_ascii_lowercase().ends_with(".txt");
                    let opts = if is_compressible { opts_deflated } else { opts_stored };
                    zip.start_file(rel, opts)
                        .map_err(|e| format!("zip extra file {rel} failed: {e}"))?;
                    std::io::copy(&mut src_file, zip)
                        .map_err(|e| format!("copy extra file {rel} failed: {e}"))?;
                }
            }
        }

        Ok(())
    })
}

/// Export a standalone note + its local assets (`(bundle_file_name, abs_src_path)`)
/// as a fresh conforming `.mdz` archive with `entryPoint: "index.md"` and `assets/<name>`.
pub fn export_mdz_inner(
    output_path: &str,
    markdown: &str,
    assets: &[(String, String)],
    title: Option<&str>,
) -> Result<(), String> {
    let extra_files: Vec<(String, String)> = assets
        .iter()
        .filter(|(name, abs)| !name.is_empty() && !abs.is_empty())
        .map(|(name, abs)| (format!("assets/{name}"), abs.clone()))
        .collect();
    // Fresh export always creates a clean archive (pass source_archive_path = None and
    // write via a fresh builder so exporting over an existing file builds a clean export).
    let manifest_val = build_updated_manifest(None, "index.md", title, true);
    let manifest_bytes = serde_json::to_vec_pretty(&manifest_val)
        .map_err(|e| format!("serialize manifest.json failed: {e}"))?;

    write_zip_atomically(output_path, |zip| {
        let opts_deflated =
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let opts_stored =
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        zip.start_file("manifest.json", opts_deflated)
            .map_err(|e| format!("zip manifest.json failed: {e}"))?;
        zip.write_all(&manifest_bytes)
            .map_err(|e| format!("write manifest.json failed: {e}"))?;
        zip.write_all(b"\n")
            .map_err(|e| format!("write manifest.json newline failed: {e}"))?;

        zip.start_file("index.md", opts_deflated)
            .map_err(|e| format!("zip index.md failed: {e}"))?;
        zip.write_all(markdown.as_bytes())
            .map_err(|e| format!("write index.md failed: {e}"))?;

        let mut seen = HashSet::new();
        for (rel, abs) in &extra_files {
            if !seen.insert(rel.clone()) {
                continue;
            }
            if let Ok(mut src_file) = fs::File::open(abs) {
                let is_svg = rel.to_ascii_lowercase().ends_with(".svg");
                let opts = if is_svg { opts_deflated } else { opts_stored };
                zip.start_file(rel, opts)
                    .map_err(|e| format!("zip asset {rel} failed: {e}"))?;
                std::io::copy(&mut src_file, zip)
                    .map_err(|e| format!("copy asset {rel} failed: {e}"))?;
            }
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn extract_mdz(
    archive_path: String,
    output_dir: String,
) -> Result<MdzExtractResult, String> {
    tauri::async_runtime::spawn_blocking(move || extract_mdz_inner(&archive_path, &output_dir))
        .await
        .map_err(|e| format!("extract_mdz join error: {e}"))?
}

#[tauri::command]
pub async fn update_mdz_archive(
    output_path: String,
    source_archive_path: Option<String>,
    entry_point: String,
    markdown: String,
    extra_files: Vec<(String, String)>,
    title_hint: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        update_mdz_inner(
            &output_path,
            source_archive_path.as_deref(),
            &entry_point,
            &markdown,
            &extra_files,
            title_hint.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("update_mdz_archive join error: {e}"))?
}

#[tauri::command]
pub async fn export_mdz_archive(
    output_path: String,
    markdown: String,
    assets: Vec<(String, String)>,
    title: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_mdz_inner(&output_path, &markdown, &assets, title.as_deref())
    })
    .await
    .map_err(|e| format!("export_mdz_archive join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_zip(path: &Path, entries: &[(&str, &[u8], Option<u32>, CompressionMethod)]) {
        let file = fs::File::create(path).unwrap();
        let mut zip = ZipWriter::new(file);
        for (name, bytes, mode, method) in entries {
            let mut opts = SimpleFileOptions::default().compression_method(*method);
            if let Some(m) = mode {
                opts = opts.unix_permissions(*m);
            }
            zip.start_file(*name, opts).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn issue_798_entry_point_discovery_follows_mdzip_spec_section_5_5() {
        let dir = tempfile::tempdir().unwrap();

        // 1. Minimal package without manifest -> opens index.md
        let minimal = dir.path().join("minimal.mdz");
        create_zip(&minimal, &[("index.md", b"# Minimal", None, CompressionMethod::Deflated)]);
        let w1 = dir.path().join("w1");
        let r1 = extract_mdz_inner(&minimal.to_string_lossy(), &w1.to_string_lossy()).unwrap();
        assert_eq!(r1.entry_point, "index.md");
        assert_eq!(fs::read_to_string(&r1.md_path).unwrap(), "# Minimal");

        // 2. Support file (LICENSE.md, README.md) set aside in favor of notes.md
        let support = dir.path().join("support.mdz");
        create_zip(
            &support,
            &[
                ("README.md", b"# Repo Readme", None, CompressionMethod::Deflated),
                ("LICENSE.md", b"MIT", None, CompressionMethod::Deflated),
                ("notes.md", b"# Real Note", None, CompressionMethod::Deflated),
            ],
        );
        let w2 = dir.path().join("w2");
        let r2 = extract_mdz_inner(&support.to_string_lossy(), &w2.to_string_lossy()).unwrap();
        assert_eq!(r2.entry_point, "notes.md");

        // 3. Declared manifest.entryPoint missing -> MUST reject (never silently open README.md or index.md!)
        let missing_ep = dir.path().join("missing-ep.mdz");
        create_zip(
            &missing_ep,
            &[
                ("manifest.json", br#"{"spec":{"version":"1.2.0"},"entryPoint":"missing.md"}"#, None, CompressionMethod::Deflated),
                ("index.md", b"# Fallback should not open", None, CompressionMethod::Deflated),
            ],
        );
        let w3 = dir.path().join("w3");
        let err = extract_mdz_inner(&missing_ep.to_string_lossy(), &w3.to_string_lossy()).unwrap_err();
        assert!(err.contains("ERR_ENTRYPOINT_MISSING"), "got: {err}");
    }

    #[test]
    fn issue_798_keep_on_save_preserves_untouched_files_and_unknown_manifest_fields() {
        let dir = tempfile::tempdir().unwrap();
        let mdz_path = dir.path().join("keep-on-save.mdz");
        let manifest_in = serde_json::json!({
            "spec": { "version": "1.2.0" },
            "mode": "document",
            "entryPoint": "chapters/main.md",
            "title": "Original Title",
            "author": { "name": "Kyle", "url": "https://mdzip.org" },
            "created": { "when": "2026-01-01T00:00:00Z" },
            "x-other-app": { "theme": "solarized", "pinned": true }
        });
        create_zip(
            &mdz_path,
            &[
                ("manifest.json", serde_json::to_vec(&manifest_in).unwrap().as_slice(), None, CompressionMethod::Deflated),
                ("chapters/main.md", b"# Chapter 1\n", None, CompressionMethod::Deflated),
                ("chapters/part2.md", b"# Chapter 2 untouched\n", None, CompressionMethod::Deflated),
                ("README.md", b"# Companion Readme\n", None, CompressionMethod::Deflated),
                ("assets/old.png", b"old-png-data", None, CompressionMethod::Stored),
            ],
        );

        let new_img = dir.path().join("pasted-1.png");
        fs::write(&new_img, b"new-pasted-png").unwrap();

        // Update in place with edited entryPoint and a newly pasted image
        update_mdz_inner(
            &mdz_path.to_string_lossy(),
            None,
            "chapters/main.md",
            "# Chapter 1 Updated\n\n![pic](../assets/pasted-1.png)\n",
            &[("assets/pasted-1.png".into(), new_img.to_string_lossy().into_owned())],
            Some("Ignored Hint Because Title Exists"),
        )
        .unwrap();

        // Verify every untouched file + new file + manifest custom fields survived!
        let f = fs::File::open(&mdz_path).unwrap();
        let mut z = ZipArchive::new(f).unwrap();
        let mut m_str = String::new();
        z.by_name("manifest.json").unwrap().read_to_string(&mut m_str).unwrap();
        let m_out: Value = serde_json::from_str(&m_str).unwrap();
        assert_eq!(m_out["title"], "Original Title");
        assert_eq!(m_out["author"]["name"], "Kyle");
        assert_eq!(m_out["created"]["when"], "2026-01-01T00:00:00Z");
        assert_eq!(m_out["x-other-app"]["theme"], "solarized");
        assert_eq!(m_out["x-other-app"]["pinned"], true);
        assert_eq!(m_out["entryPoint"], "chapters/main.md");
        assert_eq!(m_out["producer"]["application"]["name"], "SoloMD");
        assert!(m_out["modified"]["when"].as_str().unwrap().ends_with('Z'));

        let mut p2 = String::new();
        z.by_name("chapters/part2.md").unwrap().read_to_string(&mut p2).unwrap();
        assert_eq!(p2, "# Chapter 2 untouched\n");

        let mut readme = String::new();
        z.by_name("README.md").unwrap().read_to_string(&mut readme).unwrap();
        assert_eq!(readme, "# Companion Readme\n");

        let mut old_png = Vec::new();
        z.by_name("assets/old.png").unwrap().read_to_end(&mut old_png).unwrap();
        assert_eq!(old_png, b"old-png-data");

        let mut new_png = Vec::new();
        z.by_name("assets/pasted-1.png").unwrap().read_to_end(&mut new_png).unwrap();
        assert_eq!(new_png, b"new-pasted-png");
    }

    #[test]
    fn issue_798_security_refuses_traversal_high_ratio_and_skips_symlinks() {
        let dir = tempfile::tempdir().unwrap();

        // 1. Symlink entry is skipped without creating symlink or failing valid entry
        let sym = dir.path().join("symlink-entries.mdz");
        {
            let file = fs::File::create(&sym).unwrap();
            let mut zip = ZipWriter::new(file);
            zip.start_file("index.md", SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)).unwrap();
            zip.write_all(b"# Safe Doc").unwrap();
            zip.add_symlink("assets/evil-link.png", "/etc/passwd", SimpleFileOptions::default()).unwrap();
            zip.finish().unwrap();
        }
        let w1 = dir.path().join("w-sym");
        let r1 = extract_mdz_inner(&sym.to_string_lossy(), &w1.to_string_lossy()).unwrap();
        assert!(Path::new(&r1.md_path).is_file());
        assert!(!w1.join("assets/evil-link.png").exists(), "symlink must never be created");

        // 1b. Path traversal entry (`../escape.md`) is refused cleanly
        let trav = dir.path().join("traversal.mdz");
        create_zip(
            &trav,
            &[
                ("index.md", b"# Safe", None, CompressionMethod::Deflated),
                ("../escape.md", b"evil", None, CompressionMethod::Deflated),
            ],
        );
        let w_trav = dir.path().join("w-trav");
        let err_trav = extract_mdz_inner(&trav.to_string_lossy(), &w_trav.to_string_lossy()).unwrap_err();
        assert!(err_trav.contains("ERR_PATH_INVALID"), "got: {err_trav}");
        assert!(!w_trav.exists());

        // 2. High compression ratio ZIP bomb (>1MB of zeroes compressed to a few KB) is refused
        let bomb = dir.path().join("limit-high-ratio.mdz");
        let zeros = vec![0u8; 2 * 1024 * 1024]; // 2 MiB of zeroes compresses > 500:1
        create_zip(
            &bomb,
            &[
                ("index.md", b"# Bomb", None, CompressionMethod::Deflated),
                ("assets/bomb.bin", &zeros, None, CompressionMethod::Deflated),
            ],
        );
        let w2 = dir.path().join("w-bomb");
        let err = extract_mdz_inner(&bomb.to_string_lossy(), &w2.to_string_lossy()).unwrap_err();
        assert!(err.contains("ERR_HIGH_COMPRESSION_RATIO"), "got: {err}");
        assert!(!w2.exists(), "work dir must be cleaned up on security rejection");

        // 3. Export produces a valid conforming .mdz with manifest.json, index.md, and assets/
        let exported = dir.path().join("exported.mdz");
        let src_img = dir.path().join("diagram.png");
        fs::write(&src_img, b"png-bytes").unwrap();
        export_mdz_inner(
            &exported.to_string_lossy(),
            "# Exported\n\n![d](assets/diagram.png)\n",
            &[("diagram.png".into(), src_img.to_string_lossy().into_owned())],
            Some("Exported Note"),
        )
        .unwrap();
        let w3 = dir.path().join("w-export");
        let r3 = extract_mdz_inner(&exported.to_string_lossy(), &w3.to_string_lossy()).unwrap();
        assert_eq!(r3.entry_point, "index.md");
        assert_eq!(r3.title.as_deref(), Some("Exported Note"));
        assert_eq!(fs::read(w3.join("assets/diagram.png")).unwrap(), b"png-bytes");
    }

    #[test]
    fn issue_822_preserves_producer_application_fields_and_symlink_entries_on_round_trip() {
        let dir = tempfile::tempdir().unwrap();

        // 1. P-004: Unknown fields inside `producer.application` (`x-build`, `type`) survive save
        let rt_path = dir.path().join("round-trip.mdz");
        let orig_manifest = serde_json::json!({
            "spec": { "version": "1.2.0" },
            "mode": "document",
            "entryPoint": "index.md",
            "producer": {
                "core": { "name": "mdz-cli", "version": "1.0.0" },
                "application": {
                    "name": "OtherApp",
                    "version": "2.0.0",
                    "type": "google-voice-exporter",
                    "x-build": { "channel": "test", "number": 42 }
                }
            }
        });
        create_zip(
            &rt_path,
            &[
                ("manifest.json", orig_manifest.to_string().as_bytes(), None, CompressionMethod::Deflated),
                ("index.md", b"# Hello\n", None, CompressionMethod::Deflated),
            ],
        );
        update_mdz_inner(
            &rt_path.to_string_lossy(),
            None,
            "index.md",
            "# Hello\n\nEdited in SoloMD.\n",
            &[],
            None,
        )
        .unwrap();

        let saved_file = fs::File::open(&rt_path).unwrap();
        let mut saved_zip = ZipArchive::new(saved_file).unwrap();
        let mut m_text = String::new();
        saved_zip.by_name("manifest.json").unwrap().read_to_string(&mut m_text).unwrap();
        let saved_manifest: Value = serde_json::from_str(&m_text).unwrap();
        assert_eq!(saved_manifest["producer"]["application"]["name"], "SoloMD");
        assert_eq!(saved_manifest["producer"]["application"]["url"], "https://solomd.app");
        assert_eq!(saved_manifest["producer"]["application"]["type"], "google-voice-exporter");
        assert_eq!(saved_manifest["producer"]["application"]["x-build"]["channel"], "test");
        assert_eq!(saved_manifest["producer"]["application"]["x-build"]["number"], 42);
        assert_eq!(saved_manifest["producer"]["core"]["name"], "mdz-cli");

        // 2. P-008: Symlink entries are never extracted on open, reported in symlink_count,
        //    and preserved back as real symlink ZIP entries with identical targets on save
        let sym_path = dir.path().join("symlink-entries.mdz");
        {
            let f = fs::File::create(&sym_path).unwrap();
            let mut z = ZipWriter::new(f);
            z.start_file("index.md", SimpleFileOptions::default().compression_method(CompressionMethod::Deflated))
                .unwrap();
            z.write_all(b"# Doc with links\n").unwrap();
            z.add_symlink("shortcut.md", "index.md", SimpleFileOptions::default()).unwrap();
            z.add_symlink("linked", "assets/img.png", SimpleFileOptions::default()).unwrap();
            z.add_symlink("escape.md", "../../etc/passwd", SimpleFileOptions::default()).unwrap();
            z.finish().unwrap();
        }

        let work = dir.path().join("work-sym");
        let extracted = extract_mdz_inner(&sym_path.to_string_lossy(), &work.to_string_lossy()).unwrap();
        assert_eq!(extracted.symlink_count, 3);
        assert!(!work.join("shortcut.md").exists());
        assert!(!work.join("linked").exists());
        assert!(!work.join("escape.md").exists());

        update_mdz_inner(
            &sym_path.to_string_lossy(),
            None,
            "index.md",
            "# Doc with links\n\nUpdated line.\n",
            &[],
            None,
        )
        .unwrap();

        let reopened_file = fs::File::open(&sym_path).unwrap();
        let mut reopened_zip = ZipArchive::new(reopened_file).unwrap();
        for (name, expected_target) in [
            ("shortcut.md", "index.md"),
            ("linked", "assets/img.png"),
            ("escape.md", "../../etc/passwd"),
        ] {
            let mut entry = reopened_zip.by_name(name).expect("symlink entry must be preserved");
            assert!(
                entry.is_symlink() || is_unix_symlink(entry.unix_mode()),
                "entry '{name}' must remain a symlink, not a regular file"
            );
            let mut actual_target = String::new();
            entry.read_to_string(&mut actual_target).unwrap();
            assert_eq!(actual_target, expected_target);
        }
    }

    #[test]
    fn issue_942_extracts_file_list_and_saves_other_archive_markdown() {
        let dir = tempfile::tempdir().unwrap();
        let mdz_path = dir.path().join("trip-plan.mdz");
        let manifest = serde_json::json!({
            "spec": { "version": "1.2.0" },
            "mode": "document",
            "entryPoint": "index.md",
            "title": "Trip Plan"
        });
        create_zip(
            &mdz_path,
            &[
                ("manifest.json", serde_json::to_vec(&manifest).unwrap().as_slice(), None, CompressionMethod::Deflated),
                ("index.md", b"# Trip\n\n[campsite notes](notes.md)\n", None, CompressionMethod::Deflated),
                ("notes.md", b"# Notes original\n", None, CompressionMethod::Deflated),
                ("AGENTS.md", b"# Agent notes\n", None, CompressionMethod::Deflated),
                ("images/route.svg", b"<svg/>", None, CompressionMethod::Deflated),
            ],
        );

        let work = dir.path().join("work");
        let extracted = extract_mdz_inner(&mdz_path.to_string_lossy(), &work.to_string_lossy()).unwrap();
        assert_eq!(extracted.entry_point, "index.md");
        assert_eq!(
            extracted.files,
            vec!["manifest.json", "index.md", "notes.md", "AGENTS.md", "images/route.svg"]
        );
        assert!(extracted.manifest.as_deref().unwrap().contains("\"entryPoint\""));

        // Edit notes.md (not the entry point) and save back into the archive
        update_mdz_inner(
            &mdz_path.to_string_lossy(),
            None,
            "notes.md",
            "# Notes edited\n",
            &[],
            None,
        )
        .unwrap();

        let f = fs::File::open(&mdz_path).unwrap();
        let mut z = ZipArchive::new(f).unwrap();
        let mut notes = String::new();
        z.by_name("notes.md").unwrap().read_to_string(&mut notes).unwrap();
        assert_eq!(notes, "# Notes edited\n");

        let mut index = String::new();
        z.by_name("index.md").unwrap().read_to_string(&mut index).unwrap();
        assert_eq!(index, "# Trip\n\n[campsite notes](notes.md)\n");

        let mut m_str = String::new();
        z.by_name("manifest.json").unwrap().read_to_string(&mut m_str).unwrap();
        let m_out: Value = serde_json::from_str(&m_str).unwrap();
        assert_eq!(m_out["entryPoint"], "index.md", "entry point must not be overwritten by a non-entry save");

        // Untouched files still present
        let mut agents = String::new();
        z.by_name("AGENTS.md").unwrap().read_to_string(&mut agents).unwrap();
        assert_eq!(agents, "# Agent notes\n");
        let mut svg = Vec::new();
        z.by_name("images/route.svg").unwrap().read_to_end(&mut svg).unwrap();
        assert_eq!(svg, b"<svg/>");
    }
}
