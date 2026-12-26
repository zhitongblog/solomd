//! SoloMD Plugin System v2 — Rust Host Runtime & Security Boundary.
//!
//! Responsibilities:
//! - Manage user-installed v2 plugin packages under `<app_config_dir>/plugins/<id>/`
//!   and locally linked developer plugin directories (`plugins-dev-links.json`).
//! - Extract `.solomd-plugin` (ZIP) archives with SHA-256 verification,
//!   path-traversal / symlink rejection, atomic swap with rollback, and size caps.
//! - Persist non-secret plugin config in `<app_config_dir>/plugin-configs/<id>.json`
//!   and secret config fields (`type: "secret"`) in `ai_keystore` (OS Keychain
//!   with XChaCha20-Poly1305 encrypted-file fallback).
//! - Proxy outbound HTTP requests (`plugin_http_request`) with strict
//!   manifest-backed `allowedDomains` checks, DNS-resolution + IP pinning SSRF
//!   defense (incl. IPv6-mapped IPv4 & `0.0.0.0/8`), no redirects, media-only
//!   upload validation, and host-side `${secret.<key>}` / `${secret.<key>:xml}`
//!   injection with error redaction so plaintext credentials NEVER leak to JS.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

const MAX_ARCHIVE_BYTES: usize = 20 * 1024 * 1024; // 20 MiB compressed/uncompressed cap
const MAX_SINGLE_FILE_BYTES: usize = 5 * 1024 * 1024; // 5 MiB per extracted file
const MAX_ARCHIVE_ENTRIES: usize = 512;
const MAX_HTTP_RESPONSE_BYTES: usize = 8 * 1024 * 1024; // 8 MiB response cap
const MAX_UPLOAD_ASSET_BYTES: u64 = 25 * 1024 * 1024; // 25 MiB per uploaded media file

const ALLOWED_MEDIA_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "avif"];

// ---------------------------------------------------------------------------
// Data models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPermissions {
    #[serde(default)]
    pub allowed_domains: Vec<String>,
    #[serde(default)]
    pub allowed_unzoo_plugins: Vec<String>,
}

impl Default for PluginPermissions {
    fn default() -> Self {
        Self {
            allowed_domains: Vec::new(),
            allowed_unzoo_plugins: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginConfigField {
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub field_type: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub default: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginConfigSchema {
    #[serde(default)]
    pub fields: Vec<PluginConfigField>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifestV2 {
    #[serde(default = "default_manifest_version")]
    pub manifest_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub homepage: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub min_app_version: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub requires_unzoo: bool,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub permissions: PluginPermissions,
    #[serde(default)]
    pub config: PluginConfigSchema,
    #[serde(default)]
    pub publishers: Vec<serde_json::Value>,
    #[serde(default)]
    pub slash_commands: Vec<serde_json::Value>,
    #[serde(default)]
    pub transforms: Vec<serde_json::Value>,
    #[serde(default)]
    pub commands: Vec<serde_json::Value>,
}

fn default_manifest_version() -> u32 {
    2
}

fn default_version() -> String {
    "1.0.0".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginV2Info {
    pub manifest: PluginManifestV2,
    pub source: String, // "installed" | "dev-link"
    pub root_dir: String,
    pub config_values: BTreeMap<String, serde_json::Value>,
    pub configured_secrets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMultipartFile {
    pub field: String,
    pub local_path: String,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest {
    pub plugin_id: String,
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    /// Optional local media file path whose raw bytes are sent as the HTTP request body.
    #[serde(default)]
    pub body_file_path: Option<String>,
    /// Optional multipart form fields (non-file text parts).
    #[serde(default)]
    pub multipart_fields: HashMap<String, String>,
    /// Optional multipart media file attachments.
    #[serde(default)]
    pub multipart_files: Vec<PluginMultipartFile>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

fn default_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse {
    pub status: u16,
    pub ok: bool,
    pub headers: HashMap<String, String>,
    pub body: String,
}

// ---------------------------------------------------------------------------
// Path & validation helpers
// ---------------------------------------------------------------------------

pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 96 {
        return Err("invalid plugin id (length must be 1..96)".into());
    }
    if id.contains("..") || id.starts_with('.') || id.ends_with('.') {
        return Err("invalid plugin id (must not contain '..' or leading/trailing '.')".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("invalid plugin id (allowed: a-z A-Z 0-9 . - _)".into());
    }
    Ok(())
}

pub fn validate_secret_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > 64 {
        return Err("invalid secret key (length must be 1..64)".into());
    }
    if !key
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid secret key (allowed: a-z A-Z 0-9 - _)".into());
    }
    Ok(())
}

/// Verify that a local file path is a regular, non-symlink, non-`.lnk` media file within size limit.
pub fn validate_upload_media_path(path: &Path, max_bytes: u64) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("media path must not be empty".into());
    }
    let sym = std::fs::symlink_metadata(path)
        .map_err(|e| format!("stat media file '{}': {e}", path.display()))?;
    if sym.file_type().is_symlink() {
        return Err("refusing to read symlink media file".into());
    }
    if !sym.is_file() {
        return Err("media path is not a regular file".into());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "lnk" || !ALLOWED_MEDIA_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "disallowed media file extension '.{ext}' (allowed: {})",
            ALLOWED_MEDIA_EXTS.join(", ")
        ));
    }
    if sym.len() > max_bytes {
        return Err(format!(
            "media file exceeds {} MiB limit",
            max_bytes / (1024 * 1024)
        ));
    }
    std::fs::canonicalize(path).map_err(|e| format!("canonicalize media file: {e}"))
}

fn plugins_root_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = super::portable::app_config_dir(app.path())
        .map_err(|e| format!("app_config_dir: {e}"))?;
    let dir = base.join("plugins");
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    Ok(dir)
}

fn plugin_configs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = super::portable::app_config_dir(app.path())
        .map_err(|e| format!("app_config_dir: {e}"))?;
    let dir = base.join("plugin-configs");
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    Ok(dir)
}

fn dev_links_file(app: &AppHandle) -> Result<PathBuf, String> {
    let base = super::portable::app_config_dir(app.path())
        .map_err(|e| format!("app_config_dir: {e}"))?;
    if !base.exists() {
        std::fs::create_dir_all(&base)
            .map_err(|e| format!("mkdir {}: {e}", base.display()))?;
    }
    Ok(base.join("plugins-dev-links.json"))
}

fn read_dev_links(app: &AppHandle) -> Vec<String> {
    let Ok(path) = dev_links_file(app) else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()
}

fn write_dev_links(app: &AppHandle, links: &[String]) -> Result<(), String> {
    let path = dev_links_file(app)?;
    let json = serde_json::to_string_pretty(links).map_err(|e| format!("serialize: {e}"))?;
    super::commands::atomic_write_bytes(&path, json.as_bytes())
}

fn secret_store_key(plugin_id: &str, key: &str) -> String {
    format!("plugin:{plugin_id}:{key}")
}

fn load_plugin_config_values(
    app: &AppHandle,
    plugin_id: &str,
) -> BTreeMap<String, serde_json::Value> {
    let Ok(dir) = plugin_configs_dir(app) else {
        return BTreeMap::new();
    };
    let path = dir.join(format!("{plugin_id}.json"));
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn list_configured_secrets(manifest: &PluginManifestV2) -> Vec<String> {
    let mut out = Vec::new();
    for f in &manifest.config.fields {
        if f.field_type == "secret" && validate_secret_key(&f.key).is_ok() {
            if super::ai_keystore::has_key(&secret_store_key(&manifest.id, &f.key)).unwrap_or(false)
            {
                out.push(f.key.clone());
            }
        }
    }
    out
}

fn read_manifest_from_dir(dir: &Path) -> Result<PluginManifestV2, String> {
    let manifest_path = dir.join("manifest.json");
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("read {}: {e}", manifest_path.display()))?;
    let manifest: PluginManifestV2 = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid manifest.json in {}: {e}", dir.display()))?;
    validate_plugin_id(&manifest.id)?;
    if manifest.name.trim().is_empty() {
        return Err("manifest.json: name must not be empty".into());
    }
    Ok(manifest)
}

/// Resolve the on-disk root directory and manifest for an installed or dev-linked plugin.
pub fn resolve_plugin_root_and_manifest(
    app: &AppHandle,
    plugin_id: &str,
) -> Result<(PathBuf, PluginManifestV2), String> {
    validate_plugin_id(plugin_id)?;
    for link in read_dev_links(app) {
        let p = PathBuf::from(&link);
        if let Ok(m) = read_manifest_from_dir(&p) {
            if m.id == plugin_id {
                return Ok((p, m));
            }
        }
    }
    let dir = plugins_root_dir(app)?.join(plugin_id);
    if !dir.is_dir() {
        return Err(format!("plugin '{plugin_id}' is not installed"));
    }
    let manifest = read_manifest_from_dir(&dir)?;
    if manifest.id != plugin_id {
        return Err(format!(
            "plugin directory '{plugin_id}' manifest id mismatch: '{}'",
            manifest.id
        ));
    }
    Ok((dir, manifest))
}

fn resolve_safe_relative_entry(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.contains('\0') {
        return Err("invalid relative path".into());
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err("entry path must be relative".into());
    }
    for comp in rel_path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("path traversal is not allowed in plugin entry path".into());
            }
        }
    }
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|e| format!("canonicalize plugin root: {e}"))?;
    let target = std::fs::canonicalize(root.join(rel_path))
        .map_err(|e| format!("entry '{rel}' not found: {e}"))?;
    if !target.starts_with(&canonical_root) {
        return Err("plugin entry escapes plugin root directory".into());
    }
    if !target.is_file() {
        return Err(format!("entry '{rel}' is not a regular file"));
    }
    Ok(target)
}

// ---------------------------------------------------------------------------
// Domain allowlist, DNS-pinned SSRF guard & host-side secret injection
// ---------------------------------------------------------------------------

pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.octets()[0] == 0 // 0.0.0.0/8 routes to localhost on macOS/Linux
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_documentation()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64) // CGNAT 100.64.0.0/10
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(v4));
            }
            if let Some(v4) = v6.to_ipv4() {
                return is_blocked_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

pub fn domain_matches_rule(host: &str, rule: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let r = rule.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() || r.is_empty() {
        return false;
    }
    if let Some(suffix) = r.strip_prefix("*.") {
        if !suffix.contains('.') || suffix.starts_with('.') {
            return false;
        }
        h.ends_with(&format!(".{suffix}")) && h.len() > suffix.len() + 1
    } else {
        h == r
    }
}

pub fn validate_http_target(
    url_str: &str,
    allowed_domains: &[String],
) -> Result<reqwest::Url, String> {
    if allowed_domains.is_empty() {
        return Err("plugin manifest declares no allowedDomains for http:request".into());
    }
    let parsed = reqwest::Url::parse(url_str).map_err(|e| format!("invalid URL: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(format!("disallowed URL scheme '{scheme}' (only http/https)"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("credentials in URL are not allowed; use Authorization header".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?
        .to_ascii_lowercase();

    if host.contains("${secret.") {
        return Err("secret placeholders are not permitted in URL host".into());
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == "metadata.google.internal"
    {
        return Err(format!("blocked private/local host '{host}'"));
    }
    if let Ok(ip) = host.trim_matches(|c| c == '[' || c == ']').parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(format!("blocked private/loopback IP '{host}'"));
        }
    }

    let allowed = allowed_domains
        .iter()
        .any(|rule| domain_matches_rule(&host, rule));
    if !allowed {
        return Err(format!(
            "domain '{host}' is not in plugin allowedDomains ({})",
            allowed_domains.join(", ")
        ));
    }
    Ok(parsed)
}

fn remaining_deadline_timeout(
    deadline: tokio::time::Instant,
    now: tokio::time::Instant,
) -> Result<Duration, String> {
    if now >= deadline {
        return Err("HTTP request timed out during DNS resolution".into());
    }
    Ok(deadline.duration_since(now))
}

/// Resolve host via system DNS (bounded by `dns_timeout`), reject if ANY returned
/// IP is private/loopback/metadata, and return the validated SocketAddrs so reqwest
/// can pin them (preventing DNS rebinding).
async fn resolve_and_validate_host(
    url: &reqwest::Url,
    dns_timeout: Duration,
) -> Result<(String, Vec<SocketAddr>), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "URL has no known port".to_string())?;
    let lookup_result = tokio::time::timeout(
        dns_timeout,
        tokio::net::lookup_host((host.as_str(), port)),
    )
    .await
    .map_err(|_| {
        format!(
            "DNS resolution timed out after {}s for '{host}'",
            dns_timeout.as_secs().max(1)
        )
    })?;
    let addrs: Vec<SocketAddr> = lookup_result
        .map_err(|e| format!("DNS resolution failed for '{host}': {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("DNS returned no addresses for '{host}'"));
    }
    for addr in &addrs {
        if is_blocked_ip(addr.ip()) {
            return Err(format!(
                "blocked private/loopback resolved IP for host '{host}'"
            ));
        }
    }
    Ok((host, addrs))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Replace `${secret.<key>}` or `${secret.<key>:xml}` placeholders using `lookup(key)`.
/// Returns `(resolved_string, used_any_secret)`.
pub fn inject_secret_placeholders<F>(input: &str, mut lookup: F) -> Result<(String, bool), String>
where
    F: FnMut(&str) -> Result<String, String>,
{
    const PREFIX: &str = "${secret.";
    if !input.contains(PREFIX) {
        return Ok((input.to_string(), false));
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut used = false;
    while let Some(start) = rest.find(PREFIX) {
        out.push_str(&rest[..start]);
        let after = &rest[start + PREFIX.len()..];
        let Some(end) = after.find('}') else {
            return Err("unclosed ${secret.<key>} placeholder".into());
        };
        let token = &after[..end];
        let (key, modifier) = match token.split_once(':') {
            Some((k, m)) => (k, Some(m)),
            None => (token, None),
        };
        validate_secret_key(key)?;
        let raw_val = lookup(key)?;
        let formatted = match modifier {
            None => raw_val,
            Some("xml") => xml_escape(&raw_val),
            Some(other) => return Err(format!("unsupported secret modifier ':{other}'")),
        };
        out.push_str(&formatted);
        used = true;
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok((out, used))
}

/// Validate that a URL contains no `${secret.*}` inside its scheme or authority (host/port/userinfo).
pub fn ensure_no_secret_in_url_authority(raw_url: &str) -> Result<(), String> {
    let Some(scheme_sep) = raw_url.find("://") else {
        return Err("invalid URL: missing scheme".into());
    };
    let scheme = &raw_url[..scheme_sep];
    if scheme.contains("${secret.") {
        return Err("secret placeholders are not permitted in URL scheme".into());
    }
    let after_scheme = &raw_url[scheme_sep + 3..];
    let authority_end = after_scheme
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.contains("${secret.") {
        return Err("secret placeholders are not permitted in URL host or authority".into());
    }
    Ok(())
}

/// Stream a reqwest response body up to `max_bytes`, aborting early to prevent OOM DoS.
async fn read_response_capped(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!(
                "response exceeds {} MiB limit",
                max_bytes / (1024 * 1024)
            ));
        }
    }
    let mut out = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("read response stream: {}", e.without_url()))?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "response exceeds {} MiB limit",
                max_bytes / (1024 * 1024)
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Safe ZIP archive extraction (`.solomd-plugin`) with atomic rollback
// ---------------------------------------------------------------------------

pub fn extract_plugin_archive_bytes(
    archive_bytes: &[u8],
    dest_plugins_root: &Path,
    expected_sha256: Option<&str>,
) -> Result<(PluginManifestV2, PathBuf), String> {
    if archive_bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(format!(
            "plugin archive exceeds {} MiB limit",
            MAX_ARCHIVE_BYTES / (1024 * 1024)
        ));
    }
    if let Some(expected) = expected_sha256.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let mut hasher = Sha256::new();
        hasher.update(archive_bytes);
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "SHA-256 checksum mismatch: expected {expected}, got {actual}"
            ));
        }
    }

    let cursor = std::io::Cursor::new(archive_bytes);
    let mut zip = zip::ZipArchive::new(cursor).map_err(|e| format!("invalid zip archive: {e}"))?;
    if zip.len() == 0 || zip.len() > MAX_ARCHIVE_ENTRIES {
        return Err(format!("invalid plugin archive entry count: {}", zip.len()));
    }

    let mut top_prefixes: Vec<String> = Vec::new();
    let mut all_have_prefix = true;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|e| format!("zip entry: {e}"))?;
        let name = entry.name().replace('\\', "/");
        if name.starts_with("__MACOSX/") || name == "__MACOSX" {
            continue;
        }
        let mut parts = name.split('/').filter(|s| !s.is_empty());
        let first = parts.next();
        let second = parts.next();
        if let Some(f) = first {
            if second.is_none() && !entry.is_dir() {
                all_have_prefix = false;
                break;
            }
            if !top_prefixes.contains(&f.to_string()) {
                top_prefixes.push(f.to_string());
            }
        }
    }
    let strip_prefix = if all_have_prefix && top_prefixes.len() == 1 {
        Some(format!("{}/", top_prefixes[0]))
    } else {
        None
    };

    static STAGE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = STAGE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let pid = std::process::id();
    let stage_path = dest_plugins_root.join(format!(".plugin-stage-{pid}-{seq}"));
    if stage_path.exists() {
        let _ = std::fs::remove_dir_all(&stage_path);
    }
    std::fs::create_dir_all(&stage_path).map_err(|e| format!("create staging dir: {e}"))?;

    struct StageGuard(PathBuf, bool);
    impl Drop for StageGuard {
        fn drop(&mut self) {
            if !self.1 {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }
    let mut stage_guard = StageGuard(stage_path.clone(), false);
    let mut total_bytes: usize = 0;

    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| format!("zip entry: {e}"))?;
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err("symlinks are not permitted inside .solomd-plugin archives".into());
            }
        }
        let raw_name = entry.name().replace('\\', "/");
        if raw_name.starts_with("__MACOSX/") || raw_name == "__MACOSX" {
            continue;
        }
        let trimmed = match &strip_prefix {
            Some(pre) => raw_name.strip_prefix(pre).unwrap_or(&raw_name),
            None => raw_name.as_str(),
        };
        if trimmed.is_empty() {
            continue;
        }

        let rel = Path::new(trimmed);
        if rel.is_absolute() {
            return Err(format!("absolute path in archive: {trimmed}"));
        }
        for comp in rel.components() {
            match comp {
                Component::Normal(_) | Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("path traversal in archive: {trimmed}"));
                }
            }
        }

        let out_path = stage_path.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| format!("mkdir {}: {e}", out_path.display()))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        let mut buf = Vec::new();
        let mut limited = (&mut entry).take((MAX_SINGLE_FILE_BYTES + 1) as u64);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| format!("read zip entry '{trimmed}': {e}"))?;
        if buf.len() > MAX_SINGLE_FILE_BYTES {
            return Err(format!("archive file '{trimmed}' exceeds 5 MiB limit"));
        }
        total_bytes = total_bytes.saturating_add(buf.len());
        if total_bytes > MAX_ARCHIVE_BYTES {
            return Err("extracted plugin size exceeds 20 MiB limit".into());
        }
        std::fs::write(&out_path, &buf)
            .map_err(|e| format!("write {}: {e}", out_path.display()))?;
    }

    let manifest = read_manifest_from_dir(&stage_path)?;
    let final_dir = dest_plugins_root.join(&manifest.id);
    let backup_dir = dest_plugins_root.join(format!(".plugin-backup-{pid}-{seq}"));
    let had_existing = final_dir.exists();
    if had_existing {
        if backup_dir.exists() {
            let _ = std::fs::remove_dir_all(&backup_dir);
        }
        std::fs::rename(&final_dir, &backup_dir)
            .map_err(|e| format!("backup existing plugin {}: {e}", final_dir.display()))?;
    }
    match std::fs::rename(&stage_path, &final_dir) {
        Ok(()) => {
            stage_guard.1 = true;
            if had_existing {
                let _ = std::fs::remove_dir_all(&backup_dir);
            }
            Ok((manifest, final_dir))
        }
        Err(e) => {
            if had_existing {
                let _ = std::fs::rename(&backup_dir, &final_dir);
            }
            Err(format!("commit extracted plugin: {e}"))
        }
    }
}

// ---------------------------------------------------------------------------
// Tauri Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn plugin_list_installed(app: AppHandle) -> Result<Vec<InstalledPluginV2Info>, String> {
    if super::app_build::IS_APP_STORE {
        return Ok(Vec::new());
    }
    super::ai_keystore::prime_config_dir(&app);
    let mut out: Vec<InstalledPluginV2Info> = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();

    for link in read_dev_links(&app) {
        let dir = PathBuf::from(&link);
        if let Ok(manifest) = read_manifest_from_dir(&dir) {
            if seen_ids.insert(manifest.id.clone()) {
                let config_values = load_plugin_config_values(&app, &manifest.id);
                let configured_secrets = list_configured_secrets(&manifest);
                out.push(InstalledPluginV2Info {
                    manifest,
                    source: "dev-link".to_string(),
                    root_dir: dir.to_string_lossy().to_string(),
                    config_values,
                    configured_secrets,
                });
            }
        }
    }

    let root = plugins_root_dir(&app)?;
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            if let Ok(manifest) = read_manifest_from_dir(&dir) {
                if seen_ids.insert(manifest.id.clone()) {
                    let config_values = load_plugin_config_values(&app, &manifest.id);
                    let configured_secrets = list_configured_secrets(&manifest);
                    out.push(InstalledPluginV2Info {
                        manifest,
                        source: "installed".to_string(),
                        root_dir: dir.to_string_lossy().to_string(),
                        config_values,
                        configured_secrets,
                    });
                }
            }
        }
    }

    out.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
    Ok(out)
}

#[tauri::command]
pub async fn plugin_install_from_url(
    app: AppHandle,
    url: String,
    expected_sha256: Option<String>,
) -> Result<InstalledPluginV2Info, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("invalid URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("plugin downloads must use HTTPS".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == "metadata.google.internal"
    {
        return Err("cannot install remote plugin from local host; use Dev Link instead".into());
    }
    if let Ok(ip) = host.trim_matches(|c| c == '[' || c == ']').parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err("cannot install remote plugin from private IP".into());
        }
    }
    let download_deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let (resolved_host, addrs) =
        resolve_and_validate_host(&parsed, Duration::from_secs(10)).await?;
    let remaining_timeout =
        remaining_deadline_timeout(download_deadline, tokio::time::Instant::now())?;

    let client = reqwest::Client::builder()
        .timeout(remaining_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(&resolved_host, &addrs)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let resp = client
        .get(parsed)
        .header(reqwest::header::USER_AGENT, "SoloMD-PluginInstaller/2.0")
        .send()
        .await
        .map_err(|e| format!("download plugin failed: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("download plugin HTTP {}", resp.status()));
    }
    let bytes = read_response_capped(resp, MAX_ARCHIVE_BYTES).await?;

    let root = plugins_root_dir(&app)?;
    let (manifest, final_dir) =
        extract_plugin_archive_bytes(&bytes, &root, expected_sha256.as_deref())?;
    let config_values = load_plugin_config_values(&app, &manifest.id);
    let configured_secrets = list_configured_secrets(&manifest);
    Ok(InstalledPluginV2Info {
        manifest,
        source: "installed".to_string(),
        root_dir: final_dir.to_string_lossy().to_string(),
        config_values,
        configured_secrets,
    })
}

#[tauri::command]
pub fn plugin_install_from_file(
    app: AppHandle,
    archive_path: String,
    expected_sha256: Option<String>,
) -> Result<InstalledPluginV2Info, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let meta = std::fs::metadata(&archive_path).map_err(|e| format!("stat archive: {e}"))?;
    if !meta.is_file() {
        return Err("selected path is not a file".into());
    }
    if meta.len() > MAX_ARCHIVE_BYTES as u64 {
        return Err("plugin archive exceeds 20 MiB limit".into());
    }
    let bytes = std::fs::read(&archive_path).map_err(|e| format!("read archive: {e}"))?;
    let root = plugins_root_dir(&app)?;
    let (manifest, final_dir) =
        extract_plugin_archive_bytes(&bytes, &root, expected_sha256.as_deref())?;
    let config_values = load_plugin_config_values(&app, &manifest.id);
    let configured_secrets = list_configured_secrets(&manifest);
    Ok(InstalledPluginV2Info {
        manifest,
        source: "installed".to_string(),
        root_dir: final_dir.to_string_lossy().to_string(),
        config_values,
        configured_secrets,
    })
}

#[tauri::command]
pub fn plugin_link_dev_dir(app: AppHandle, dir_path: String) -> Result<InstalledPluginV2Info, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let dir = PathBuf::from(&dir_path);
    if !dir.is_dir() {
        return Err(format!("not a directory: {dir_path}"));
    }
    let canonical = std::fs::canonicalize(&dir).map_err(|e| format!("canonicalize: {e}"))?;
    let manifest = read_manifest_from_dir(&canonical)?;
    let canon_str = canonical.to_string_lossy().to_string();
    let mut links = read_dev_links(&app);
    if !links.contains(&canon_str) {
        links.push(canon_str.clone());
        write_dev_links(&app, &links)?;
    }
    let config_values = load_plugin_config_values(&app, &manifest.id);
    let configured_secrets = list_configured_secrets(&manifest);
    Ok(InstalledPluginV2Info {
        manifest,
        source: "dev-link".to_string(),
        root_dir: canon_str,
        config_values,
        configured_secrets,
    })
}

#[tauri::command]
pub fn plugin_unlink_dev_dir(app: AppHandle, dir_path: String) -> Result<(), String> {
    let target = std::fs::canonicalize(&dir_path)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(dir_path);
    let links: Vec<String> = read_dev_links(&app)
        .into_iter()
        .filter(|l| l != &target)
        .collect();
    write_dev_links(&app, &links)
}

#[tauri::command]
pub fn plugin_uninstall(app: AppHandle, plugin_id: String) -> Result<(), String> {
    super::ai_keystore::prime_config_dir(&app);
    validate_plugin_id(&plugin_id)?;

    let mut remaining_links = Vec::new();
    let mut unlinked = false;
    for link in read_dev_links(&app) {
        if let Ok(m) = read_manifest_from_dir(Path::new(&link)) {
            if m.id == plugin_id {
                for f in &m.config.fields {
                    if f.field_type == "secret" {
                        let _ =
                            super::ai_keystore::clear_key(&secret_store_key(&plugin_id, &f.key));
                    }
                }
                unlinked = true;
                continue;
            }
        }
        remaining_links.push(link);
    }
    if unlinked {
        write_dev_links(&app, &remaining_links)?;
    }

    let dir = plugins_root_dir(&app)?.join(&plugin_id);
    if dir.is_dir() {
        if let Ok(m) = read_manifest_from_dir(&dir) {
            for f in &m.config.fields {
                if f.field_type == "secret" {
                    let _ = super::ai_keystore::clear_key(&secret_store_key(&plugin_id, &f.key));
                }
            }
        }
        std::fs::remove_dir_all(&dir).map_err(|e| format!("remove plugin dir: {e}"))?;
    }

    let cfg = plugin_configs_dir(&app)?.join(format!("{plugin_id}.json"));
    if cfg.exists() {
        let _ = std::fs::remove_file(&cfg);
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_read_entry(
    app: AppHandle,
    plugin_id: String,
    relative_path: String,
) -> Result<String, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    let (root, _) = resolve_plugin_root_and_manifest(&app, &plugin_id)?;
    let target = resolve_safe_relative_entry(&root, &relative_path)?;
    let meta = std::fs::metadata(&target).map_err(|e| format!("stat entry: {e}"))?;
    if meta.len() > MAX_SINGLE_FILE_BYTES as u64 {
        return Err("plugin entry file exceeds 5 MiB limit".into());
    }
    std::fs::read_to_string(&target).map_err(|e| format!("read entry '{relative_path}': {e}"))
}

#[tauri::command]
pub fn plugin_save_config(
    app: AppHandle,
    plugin_id: String,
    values: BTreeMap<String, serde_json::Value>,
) -> Result<(), String> {
    let (_root, manifest) = resolve_plugin_root_and_manifest(&app, &plugin_id)?;
    let secret_keys: std::collections::HashSet<&str> = manifest
        .config
        .fields
        .iter()
        .filter(|f| f.field_type == "secret")
        .map(|f| f.key.as_str())
        .collect();
    let filtered: BTreeMap<String, serde_json::Value> = values
        .into_iter()
        .filter(|(k, _)| !secret_keys.contains(k.as_str()))
        .collect();
    let cfg_path = plugin_configs_dir(&app)?.join(format!("{plugin_id}.json"));
    let json = serde_json::to_string_pretty(&filtered).map_err(|e| format!("serialize: {e}"))?;
    super::commands::atomic_write_bytes(&cfg_path, json.as_bytes())
}

#[tauri::command]
pub fn plugin_set_secret(
    app: AppHandle,
    plugin_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    super::ai_keystore::prime_config_dir(&app);
    validate_plugin_id(&plugin_id)?;
    validate_secret_key(&key)?;
    if value.trim().is_empty() {
        return super::ai_keystore::clear_key(&secret_store_key(&plugin_id, &key));
    }
    super::ai_keystore::set_key(&secret_store_key(&plugin_id, &key), &value)
}

#[tauri::command]
pub fn plugin_delete_secret(app: AppHandle, plugin_id: String, key: String) -> Result<(), String> {
    super::ai_keystore::prime_config_dir(&app);
    validate_plugin_id(&plugin_id)?;
    validate_secret_key(&key)?;
    super::ai_keystore::clear_key(&secret_store_key(&plugin_id, &key))
}

#[tauri::command]
pub fn plugin_read_asset_base64(path: String) -> Result<String, String> {
    let canonical = validate_upload_media_path(Path::new(&path), MAX_UPLOAD_ASSET_BYTES)?;
    let bytes = std::fs::read(&canonical).map_err(|e| format!("read asset: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Capability-checked, domain-allowlisted, DNS-pinned HTTP proxy with host-side
/// `${secret.<key>}` injection (never echoed in errors, HTTPS-only when secrets are injected).
#[tauri::command]
pub async fn plugin_http_request(
    app: AppHandle,
    req: PluginHttpRequest,
) -> Result<PluginHttpResponse, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let (_root, manifest) = resolve_plugin_root_and_manifest(&app, &req.plugin_id)?;
    if !manifest.capabilities.iter().any(|c| c == "http:request") {
        return Err(format!(
            "capability denied: plugin '{}' does not declare 'http:request'",
            manifest.id
        ));
    }
    let has_file_upload = req.body_file_path.is_some() || !req.multipart_files.is_empty();
    if has_file_upload && !manifest.capabilities.iter().any(|c| c == "assets:read") {
        return Err(format!(
            "capability denied: plugin '{}' requires 'assets:read' for file uploads",
            manifest.id
        ));
    }

    let can_inject_secret = manifest.capabilities.iter().any(|c| c == "secrets:inject");
    let declared_secrets: std::collections::HashSet<&str> = manifest
        .config
        .fields
        .iter()
        .filter(|f| f.field_type == "secret")
        .map(|f| f.key.as_str())
        .collect();

    // Validate URL authority BEFORE secret injection so secrets can NEVER be reflected via host/domain errors.
    ensure_no_secret_in_url_authority(&req.url)?;
    let pre_validated = validate_http_target(&req.url, &manifest.permissions.allowed_domains)?;

    let mut used_secrets: Vec<String> = Vec::new();
    let mut lookup_secret = |key: &str| -> Result<String, String> {
        if !can_inject_secret {
            return Err("capability denied: plugin requires 'secrets:inject'".into());
        }
        if !declared_secrets.contains(key) {
            return Err(format!(
                "secret '{key}' is not declared as type 'secret' in plugin manifest"
            ));
        }
        let val = super::ai_keystore::read_key(&secret_store_key(&manifest.id, key))
            .map_err(|_| format!("secret '{key}' is not configured for plugin '{}'", manifest.id))?;
        used_secrets.push(val.clone());
        Ok(val)
    };

    let (resolved_url_str, url_used_secret) =
        inject_secret_placeholders(&req.url, &mut lookup_secret)?;
    let parsed_url =
        reqwest::Url::parse(&resolved_url_str).map_err(|_| "invalid resolved URL".to_string())?;
    if parsed_url.host_str() != pre_validated.host_str()
        || parsed_url.scheme() != pre_validated.scheme()
    {
        return Err("secret injection must not alter URL scheme or host".into());
    }

    let mut any_secret_used = url_used_secret;
    let mut resolved_headers: Vec<(String, String)> = Vec::with_capacity(req.headers.len());
    for (k, v) in &req.headers {
        let (injected, used) = inject_secret_placeholders(v, &mut lookup_secret)?;
        any_secret_used |= used;
        resolved_headers.push((k.clone(), injected));
    }
    let mut resolved_mp_fields: Vec<(String, String)> =
        Vec::with_capacity(req.multipart_fields.len());
    for (k, v) in &req.multipart_fields {
        let (injected, used) = inject_secret_placeholders(v, &mut lookup_secret)?;
        any_secret_used |= used;
        resolved_mp_fields.push((k.clone(), injected));
    }
    let resolved_body = match &req.body {
        Some(b) => {
            let (injected, used) = inject_secret_placeholders(b, &mut lookup_secret)?;
            any_secret_used |= used;
            Some(injected)
        }
        None => None,
    };

    if any_secret_used && parsed_url.scheme() != "https" {
        return Err("secret injection requires HTTPS".into());
    }

    let method = reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|_| format!("unsupported HTTP method '{}'", req.method))?;
    if !matches!(
        method,
        reqwest::Method::GET
            | reqwest::Method::POST
            | reqwest::Method::PUT
            | reqwest::Method::PATCH
            | reqwest::Method::DELETE
    ) {
        return Err(format!("disallowed HTTP method '{}'", req.method));
    }

    // Share one deadline across DNS resolution + HTTP request so slow DNS on
    // Windows cannot stall silently past reqwest's timeout.
    let timeout_ms = req.timeout_ms.unwrap_or(30_000).clamp(1_000, 60_000);
    let total_timeout = Duration::from_millis(timeout_ms);
    let deadline = tokio::time::Instant::now() + total_timeout;
    let dns_timeout = total_timeout.min(Duration::from_secs(10));
    let (resolved_host, addrs) = resolve_and_validate_host(&parsed_url, dns_timeout).await?;
    let remaining_timeout = remaining_deadline_timeout(deadline, tokio::time::Instant::now())?;

    let client = reqwest::Client::builder()
        .timeout(remaining_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(&resolved_host, &addrs)
        .build()
        .map_err(|e| format!("http client: {e}"))?;

    let mut builder = client.request(method, parsed_url);
    for (k, v) in resolved_headers {
        builder = builder.header(k.as_str(), v);
    }

    if !req.multipart_files.is_empty() || !resolved_mp_fields.is_empty() {
        let mut form = reqwest::multipart::Form::new();
        for (k, v) in resolved_mp_fields {
            form = form.text(k, v);
        }
        for mf in &req.multipart_files {
            let canonical = validate_upload_media_path(Path::new(&mf.local_path), MAX_UPLOAD_ASSET_BYTES)?;
            let bytes = std::fs::read(&canonical)
                .map_err(|e| format!("read upload file '{}': {e}", mf.local_path))?;
            let fname = mf.file_name.clone().unwrap_or_else(|| {
                canonical
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("asset.png")
                    .to_string()
            });
            let mut part = reqwest::multipart::Part::bytes(bytes).file_name(fname);
            if let Some(mime) = &mf.mime_type {
                part = part
                    .mime_str(mime)
                    .map_err(|e| format!("invalid mime '{mime}': {e}"))?;
            }
            form = form.part(mf.field.clone(), part);
        }
        builder = builder.multipart(form);
    } else if let Some(ref body_path) = req.body_file_path {
        let canonical = validate_upload_media_path(Path::new(body_path), MAX_UPLOAD_ASSET_BYTES)?;
        let bytes = std::fs::read(&canonical).map_err(|e| format!("read body file: {e}"))?;
        builder = builder.body(bytes);
    } else if let Some(body) = resolved_body {
        builder = builder.body(body);
    }

    let scrub = |msg: String| -> String {
        let mut out = msg;
        for s in &used_secrets {
            if !s.is_empty() {
                out = out.replace(s, "[REDACTED]");
                let escaped = xml_escape(s);
                if escaped != *s {
                    out = out.replace(&escaped, "[REDACTED]");
                }
            }
        }
        out
    };

    let resp = builder
        .send()
        .await
        .map_err(|e| scrub(format!("plugin http request failed: {}", e.without_url())))?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    let mut headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(s) = v.to_str() {
            headers.insert(k.as_str().to_ascii_lowercase(), s.to_string());
        }
    }
    let bytes = read_response_capped(resp, MAX_HTTP_RESPONSE_BYTES)
        .await
        .map_err(scrub)?;
    let body = scrub(String::from_utf8_lossy(&bytes).into_owned());
    Ok(PluginHttpResponse {
        status,
        ok,
        headers,
        body,
    })
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn plugin_id_validation_rejects_traversal_and_special_chars() {
        assert!(validate_plugin_id("solomd.publisher.cnblogs").is_ok());
        assert!(validate_plugin_id("publisher-xiaohongshu_v2").is_ok());
        assert!(validate_plugin_id("../escape").is_err());
        assert!(validate_plugin_id("a/b").is_err());
        assert!(validate_plugin_id(".hidden").is_err());
        assert!(validate_plugin_id("").is_err());
    }

    #[test]
    fn domain_allowlist_and_ssrf_guard_block_ipv6_mapped_and_zero_net() {
        let allowed = vec![
            "rpc.cnblogs.com".to_string(),
            "*.weixin.qq.com".to_string(),
            "*.com".to_string(),
        ];
        assert!(validate_http_target("https://rpc.cnblogs.com/metaweblog/demo", &allowed).is_ok());
        assert!(validate_http_target("https://api.weixin.qq.com/cgi-bin/token", &allowed).is_ok());
        assert!(validate_http_target("https://evil.com/steal", &allowed).is_err());
        assert!(validate_http_target("https://weixin.qq.com/root", &allowed).is_err());
        assert!(validate_http_target("http://169.254.169.254/latest/meta-data", &["169.254.169.254".into()]).is_err());
        assert!(validate_http_target("http://127.0.0.1:9399/api/v1/status", &["127.0.0.1".into()]).is_err());
        assert!(validate_http_target("http://localhost:8080/", &["localhost".into()]).is_err());
        assert!(validate_http_target("https://user:pass@rpc.cnblogs.com/", &allowed).is_err());

        // IPv6-mapped IPv4 & 0.0.0.0/8 must be blocked
        assert!(is_blocked_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:169.254.169.254".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:10.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("0.0.0.1".parse().unwrap()));
        assert!(!is_blocked_ip("1.1.1.1".parse().unwrap()));
    }

    #[test]
    fn secret_placeholder_injection_blocks_authority_oracle_and_supports_xml_escape() {
        assert!(ensure_no_secret_in_url_authority("https://${secret.token}.evil.com/").is_err());
        assert!(ensure_no_secret_in_url_authority("https://api.weixin.qq.com/token?secret=${secret.appSecret}").is_ok());

        let (out, used) = inject_secret_placeholders(
            "<token>${secret.token:xml}</token> ${secret.app_secret}",
            |k| match k {
                "token" => Ok("a&b<c>\"'".into()),
                "app_secret" => Ok("SEC456".into()),
                _ => Err("missing".into()),
            },
        )
        .unwrap();
        assert!(used);
        assert_eq!(out, "<token>a&amp;b&lt;c&gt;&quot;&apos;</token> SEC456");

        assert!(inject_secret_placeholders("bad ${secret.unclosed", |_| Ok("x".into())).is_err());
        assert!(inject_secret_placeholders("bad ${secret.../etc}", |_| Ok("x".into())).is_err());
    }

    #[test]
    fn remaining_deadline_timeout_rejects_expired_dns_budget() {
        let now = tokio::time::Instant::now();
        let future = now + Duration::from_secs(5);
        assert_eq!(remaining_deadline_timeout(future, now).unwrap(), Duration::from_secs(5));
        assert!(remaining_deadline_timeout(now, now).is_err());
        assert!(remaining_deadline_timeout(now, future).is_err());
    }

    #[test]
    fn upload_media_validator_rejects_non_image_files() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_key = dir.path().join("id_rsa");
        std::fs::write(&ssh_key, b"PRIVATE KEY").unwrap();
        assert!(validate_upload_media_path(&ssh_key, MAX_UPLOAD_ASSET_BYTES).is_err());

        let png = dir.path().join("cover.png");
        std::fs::write(&png, b"\x89PNG\r\n").unwrap();
        assert!(validate_upload_media_path(&png, MAX_UPLOAD_ASSET_BYTES).is_ok());
    }

    #[test]
    fn extract_plugin_archive_validates_sha256_and_blocks_traversal() {
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("demo-plugin/manifest.json", opts).unwrap();
            w.write_all(br#"{"manifestVersion":2,"id":"demo.plugin","name":"Demo","version":"1.0.0"}"#)
                .unwrap();
            w.start_file("demo-plugin/main.js", opts).unwrap();
            w.write_all(b"export default {};").unwrap();
            w.finish().unwrap();
        }
        let mut hasher = Sha256::new();
        hasher.update(&buf);
        let good_sha = hex::encode(hasher.finalize());

        let dest = tempfile::tempdir().unwrap();
        assert!(extract_plugin_archive_bytes(&buf, dest.path(), Some("0000")).is_err());
        let (manifest, dir) =
            extract_plugin_archive_bytes(&buf, dest.path(), Some(&good_sha)).unwrap();
        assert_eq!(manifest.id, "demo.plugin");
        assert!(dir.join("manifest.json").is_file());
        assert!(dir.join("main.js").is_file());

        let mut evil = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut evil));
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("../pwned.txt", opts).unwrap();
            w.write_all(b"boom").unwrap();
            w.finish().unwrap();
        }
        assert!(extract_plugin_archive_bytes(&evil, dest.path(), None).is_err());
        assert!(!dest.path().join("pwned.txt").exists());
    }
}
