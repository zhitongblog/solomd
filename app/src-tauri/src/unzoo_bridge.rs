//! Unzoo Browser Bridge — Local Gateway Integration (`127.0.0.1:9399`).
//!
//! Security & Reliability Invariants:
//! - Always builds `reqwest::Client` with `.no_proxy()` and `.redirect(Policy::none())`.
//! - Status probes enforce a hard 4-second timeout.
//! - `unzoo_run_plugin` and `unzoo_run_flow` require a valid installed `plugin_id`,
//!   verify `unzoo:invoke`, `allowedUnzooPlugins`, and validate `flow.publish_url`
//!   + every `navigate` step URL against `manifest.permissions.allowed_domains`.
//! - Strict validation of `element_type` prevents JS injection; media uploads are
//!   restricted to verified regular image files via `validate_upload_media_path`.
//! - Total flow execution is bounded (max 64 steps, 240s deadline).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const DEFAULT_UNZOO_ENDPOINT: &str = "http://127.0.0.1:9399";
const UNZOO_CLIENT_SLUG: &str = "solomd";
const STATUS_TIMEOUT_SECS: u64 = 4;
const MAX_UPLOAD_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FLOW_STEPS: usize = 64;
const MAX_FLOW_DEADLINE_SECS: u64 = 240;

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooProfileInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooPluginInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooStatus {
    pub connected: bool,
    pub version: Option<String>,
    pub endpoint: String,
    pub installed_path: Option<String>,
    pub app_store_restricted: bool,
    pub profiles: Vec<UnzooProfileInfo>,
    pub plugins: Vec<UnzooPluginInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooFlowLoginCheck {
    #[serde(default = "default_login_method")]
    pub method: String,
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default = "default_login_wait_secs")]
    pub wait_seconds: u64,
}

fn default_login_method() -> String {
    "url_contains".to_string()
}

fn default_login_wait_secs() -> u64 {
    120
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooFlowStep {
    pub name: String,
    pub action: String,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub fallback_selectors: Vec<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub fallback_texts: Vec<String>,
    #[serde(default)]
    pub exclude_text: Vec<String>,
    #[serde(default)]
    pub element_type: Option<String>,
    #[serde(default)]
    pub field: Option<String>,
    #[serde(default)]
    pub max_length: Option<usize>,
    #[serde(default)]
    pub format: Option<String>, // "text" | "html" | "html_paragraphs"
    #[serde(default)]
    pub use_real_click: bool,
    #[serde(default)]
    pub wait_after: u64,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub optional: bool,
    #[serde(default)]
    pub confirm: bool,
    #[serde(default)]
    pub draft_only: bool,
    #[serde(default)]
    pub switch_to_new_tab: bool,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooFlowSuccessCheck {
    #[serde(default = "default_success_method")]
    pub method: String,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default = "default_max_wait_secs")]
    pub max_wait_seconds: u64,
    #[serde(default)]
    pub message: Option<String>,
}

fn default_success_method() -> String {
    "url_changed".to_string()
}

fn default_max_wait_secs() -> u64 {
    8
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooFlowSpec {
    pub name: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub publish_url: String,
    /// Optional plugin config key whose non-empty string value overrides `publish_url`
    /// (still validated against `manifest.permissions.allowed_domains`).
    #[serde(default)]
    pub publish_url_config_key: Option<String>,
    #[serde(default)]
    pub login_check: Option<UnzooFlowLoginCheck>,
    #[serde(default)]
    pub steps: Vec<UnzooFlowStep>,
    #[serde(default)]
    pub success_check: Option<UnzooFlowSuccessCheck>,
    #[serde(default)]
    pub image_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooPublishPayload {
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub plain_text: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub cover_image: Option<String>,
    #[serde(default = "default_publish_mode")]
    pub publish_mode: String,
    #[serde(default)]
    pub profile_path: Option<String>,
    /// Publisher declares platform-side image upload support (#1011). Flows
    /// with rich HTML bodies can insert local images through the editor's own
    /// upload control instead of leaving local `<img src>` paths in the HTML.
    #[serde(default)]
    pub supports_platform_image_upload: bool,
    #[serde(default)]
    pub extra: HashMap<String, serde_json::Value>,
}

fn default_publish_mode() -> String {
    "draft".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooStepOutcome {
    pub step: String,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnzooRunResult {
    pub success: bool,
    pub status: String,
    pub message: String,
    pub url: Option<String>,
    pub steps: Vec<UnzooStepOutcome>,
    pub raw_data: Option<serde_json::Value>,
}

// ---------------------------------------------------------------------------
// Endpoint, client & helper utilities
// ---------------------------------------------------------------------------

pub fn normalize_unzoo_endpoint(endpoint: Option<&str>) -> Result<String, String> {
    let raw = endpoint
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_UNZOO_ENDPOINT)
        .trim_end_matches('/');
    let parsed = reqwest::Url::parse(raw).map_err(|e| format!("invalid Unzoo endpoint: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Unzoo endpoint must use http or https".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let is_local = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]";
    if !is_local && parsed.scheme() != "https" {
        return Err("non-localhost Unzoo endpoints must use HTTPS".into());
    }
    Ok(raw.to_string())
}

fn build_unzoo_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("unzoo http client: {e}"))
}

fn unzoo_api_key() -> Option<String> {
    if let Ok(v) = std::env::var("UNZOO_API_KEY") {
        if !v.trim().is_empty() {
            return Some(v);
        }
    }
    super::ai_keystore::read_key("unzoo-api-key")
        .ok()
        .filter(|v| !v.trim().is_empty())
}

async fn unzoo_api_get(
    client: &reqwest::Client,
    base: &str,
    path: &str,
) -> Result<serde_json::Value, String> {
    let mut req = client
        .get(format!("{base}{path}"))
        .header("X-Unzoo-Client", UNZOO_CLIENT_SLUG);
    if let Some(key) = unzoo_api_key() {
        req = req
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
            .header("X-API-Key", key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Unzoo GET {path} failed: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("Unzoo GET {path} HTTP {}", resp.status()));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| format!("Unzoo GET {path} invalid JSON: {e}"))
}

async fn unzoo_api_post(
    client: &reqwest::Client,
    base: &str,
    path: &str,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut req = client
        .post(format!("{base}{path}"))
        .header("X-Unzoo-Client", UNZOO_CLIENT_SLUG)
        .json(&body);
    if let Some(key) = unzoo_api_key() {
        req = req
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
            .header("X-API-Key", key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Unzoo POST {path} failed: {}", e.without_url()))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Unzoo POST {path} HTTP {status}: {text}"));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| format!("Unzoo POST {path} invalid JSON: {e}"))
}

async fn unzoo_mcp_tool_call(
    client: &reqwest::Client,
    base: &str,
    name: &str,
    arguments: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "name": name, "arguments": arguments });
    let resp = unzoo_api_post(client, base, "/api/v1/mcp/tools/call", body).await?;
    if resp.get("isError").and_then(|v| v.as_bool()) == Some(true) {
        return Err(extract_mcp_error_text(&resp)
            .unwrap_or_else(|| format!("MCP tool '{name}' failed")));
    }
    if let Some(err) = mcp_nested_error(&resp) {
        return Err(err);
    }
    Ok(resp)
}

fn extract_mcp_error_text(resp: &serde_json::Value) -> Option<String> {
    if let Some(arr) = resp.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    resp.get("error")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn mcp_nested_error(resp: &serde_json::Value) -> Option<String> {
    let mut candidates = Vec::new();
    if let Some(arr) = resp.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(text) {
                    candidates.push(parsed);
                }
            }
        }
    }
    candidates.push(resp.clone());
    for val in candidates {
        let failed = val.get("success").and_then(|v| v.as_bool()) == Some(false)
            || val.get("ok").and_then(|v| v.as_bool()) == Some(false)
            || val.get("isError").and_then(|v| v.as_bool()) == Some(true);
        if failed {
            let msg = val
                .get("error")
                .or_else(|| val.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("MCP tool returned failure");
            return Some(msg.to_string());
        }
    }
    None
}

fn is_mcp_tool_unavailable(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("http 404")
        || lower.contains("http 405")
        || lower.contains("unknown tool")
        || lower.contains("tool not found")
        || lower.contains("not implemented")
        || lower.contains("unsupported")
}

fn build_trusted_upload_args(
    selector: &str,
    paths: &[PathBuf],
    tab_id: Option<i64>,
) -> serde_json::Value {
    let mut args = serde_json::json!({ "selector": selector });
    if paths.len() == 1 {
        args["file_path"] = serde_json::json!(paths[0].to_string_lossy().to_string());
    } else {
        args["file_paths"] = serde_json::json!(paths
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>());
    }
    if let Some(tid) = tab_id {
        args["tab_id"] = serde_json::json!(tid.to_string());
    }
    args
}

async fn upload_files_trusted(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    selector: &str,
    paths: &[PathBuf],
) -> Result<(), String> {
    let args = build_trusted_upload_args(selector, paths, tab_id);
    unzoo_mcp_tool_call(client, base, "browser_upload_trusted", args).await?;
    Ok(())
}

/// Attach already-validated image files to a file input. Prefer Unzoo's
/// trusted Blink upload (`isTrusted=true`), which ByteDance/Toutiao uploaders
/// require; only fall back to scripted `DataTransfer` injection when the local
/// Unzoo build does not expose the MCP tool.
async fn attach_validated_files(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    selector: &str,
    paths: &[PathBuf],
) -> Result<(), String> {
    match upload_files_trusted(client, base, tab_id, selector, paths).await {
        Ok(()) => Ok(()),
        Err(err) if is_mcp_tool_unavailable(&err) => {
            inject_files_via_datatransfer(client, base, tab_id, selector, paths).await
        }
        Err(err) => Err(err),
    }
}

async fn inject_files_via_datatransfer(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    selector: &str,
    paths: &[PathBuf],
) -> Result<(), String> {
    unzoo_eval(
        client,
        base,
        tab_id,
        "window.__solomd_dt = new DataTransfer();",
    )
    .await?;
    let res: Result<(), String> = async {
        for canonical in paths {
            let bytes = std::fs::read(canonical)
                .map_err(|e| format!("read image '{}': {e}", canonical.display()))?;
            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
            let fname = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("image.png");
            let ext = canonical
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("png")
                .to_ascii_lowercase();
            let mime = match ext.as_str() {
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                "svg" => "image/svg+xml",
                _ => "image/png",
            };
            let add_js = format!(
                "(function(){{var raw=atob('{b64}');var arr=new Uint8Array(raw.length);for(var i=0;i<raw.length;i++)arr[i]=raw.charCodeAt(i);var f=new File([new Blob([arr],{{type:'{mime}'}})],'{}',{{type:'{mime}',lastModified:Date.now()}});window.__solomd_dt.items.add(f);return 'ok';}})()",
                escape_js_single(fname)
            );
            unzoo_eval(client, base, tab_id, &add_js).await?;
        }
        let assign_js = format!(
            "(function(){{var inp=document.querySelector('{}');if(!inp)return null;inp.files=window.__solomd_dt.files;inp.dispatchEvent(new Event('change',{{bubbles:true}}));var n=inp.files.length;delete window.__solomd_dt;return 'ok:'+n;}})()",
            escape_js_single(selector)
        );
        let out = unzoo_eval(client, base, tab_id, &assign_js).await?;
        if out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
            Ok(())
        } else {
            Err("failed to attach files to input".into())
        }
    }
    .await;
    if res.is_err() {
        let _ = unzoo_eval(client, base, tab_id, "delete window.__solomd_dt;").await;
    }
    res
}

fn validate_upload_image_paths(images: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::with_capacity(images.len());
    for img_path in images {
        let canonical = super::plugin_host::validate_upload_media_path(
            Path::new(img_path),
            MAX_UPLOAD_IMAGE_BYTES,
        )?;
        paths.push(canonical);
    }
    Ok(paths)
}

pub fn detect_unzoo_executable() -> Option<String> {
    if let Ok(env_exe) = std::env::var("UNZOO_EXE") {
        let p = Path::new(&env_exe);
        if p.exists() {
            return Some(env_exe);
        }
    }
    #[cfg(target_os = "macos")]
    {
        for candidate in ["/Applications/Unzoo Browser.app", "/Applications/Unzoo.app"] {
            if Path::new(candidate).exists() {
                return Some(candidate.to_string());
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let user_app = Path::new(&home).join("Applications/Unzoo Browser.app");
            if user_app.exists() {
                return Some(user_app.to_string_lossy().to_string());
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let mut candidates = vec![
            r"C:\Program Files\Unzoo Browser\unzoo.exe".to_string(),
            r"C:\Program Files (x86)\Unzoo Browser\unzoo.exe".to_string(),
        ];
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(format!(r"{local}\Unzoo Browser\unzoo.exe"));
            candidates.push(format!(r"{local}\Programs\Unzoo Browser\unzoo.exe"));
        }
        for c in candidates {
            if Path::new(&c).exists() {
                return Some(c);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for candidate in ["/usr/bin/unzoo", "/usr/local/bin/unzoo", "/opt/unzoo/unzoo"] {
            if Path::new(candidate).exists() {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

pub fn validate_element_type(tag: &str) -> Result<String, String> {
    let trimmed = tag.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("invalid elementType".into());
    }
    let mut chars = trimmed.chars();
    let first = chars.next().ok_or_else(|| "empty elementType".to_string())?;
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(format!("invalid elementType '{trimmed}'"));
    }
    Ok(trimmed.to_ascii_uppercase())
}

pub fn escape_js_single(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn escape_html_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn format_contenteditable_html(value: &str, format: &str) -> String {
    match format {
        "html" => value.to_string(),
        "html_paragraphs" => value
            .split('\n')
            .map(|line| {
                if line.is_empty() {
                    "<p><br></p>".to_string()
                } else {
                    format!("<p>{}</p>", escape_html_text(line))
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => escape_html_text(value).replace('\n', "<br>"),
    }
}

fn is_remote_image_src(src: &str) -> bool {
    let s = src.trim().to_ascii_lowercase();
    s.starts_with("http://")
        || s.starts_with("https://")
        || s.starts_with("data:")
        || s.starts_with("blob:")
}

fn html_tag_attr(src: &str, name: &str) -> Option<String> {
    let lower = src.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if !(b.is_ascii_whitespace() || b == b'<' || b == b'/') {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < bytes.len()
            && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'-' || bytes[end] == b'_')
        {
            end += 1;
        }
        if &lower[start..end] != name {
            i = if end > i { end } else { i + 1 };
            continue;
        }
        let mut j = end;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b'=' {
            i = end;
            continue;
        }
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() {
            return None;
        }
        let quote = bytes[j];
        if quote == b'"' || quote == b'\'' {
            let rest = &src[j + 1..];
            let close = rest.find(quote as char)?;
            return Some(rest[..close].trim().to_string());
        }
        let rest = &src[j..];
        let end = rest
            .find(|c: char| c.is_ascii_whitespace() || c == '>')
            .unwrap_or(rest.len());
        return Some(rest[..end].trim().to_string());
    }
    None
}

/// Remove local `<img>` tags from rich HTML before filling an editor that
/// strips local image paths and only accepts platform-uploaded images (#1011).
/// Remote/data images and all other markup are preserved.
pub fn strip_local_img_tags(html: &str) -> (String, usize) {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut removed = 0usize;
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("<img") {
        let start = cursor + rel;
        let after = start + 4;
        let boundary_ok = after >= lower.len()
            || matches!(
                lower.as_bytes()[after],
                b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>'
            );
        if !boundary_ok {
            out.push_str(&html[cursor..after]);
            cursor = after;
            continue;
        }
        let Some(close_rel) = lower[after..].find('>') else {
            out.push_str(&html[cursor..]);
            cursor = lower.len();
            break;
        };
        let end = after + close_rel + 1;
        let tag = &html[start..end];
        let is_local = html_tag_attr(tag, "src")
            .map(|src| !src.is_empty() && !is_remote_image_src(&src))
            .unwrap_or(false);
        out.push_str(&html[cursor..start]);
        if !is_local {
            out.push_str(tag);
        } else {
            removed += 1;
        }
        cursor = end;
    }
    out.push_str(&html[cursor..]);
    (out, removed)
}

const EDITOR_IMAGE_COUNT_JS: &str = "document.querySelectorAll('.ProseMirror img, div[contenteditable=\"true\"] img, .editor-content img').length";
const TOOLBAR_IMAGE_BUTTON_JS: &str = r#"(function(){var sels=['.syl-toolbar-tool.image',"[aria-label*='图片']","[title*='图片']","[data-tooltip*='图片']","[class*='toolbar'] [class*='image']","[class*='toolbar'] [class*='pic']","[class*='editor'] [class*='image']"];for(var i=0;i<sels.length;i++){var el=document.querySelector(sels[i]);if(el&&el.offsetHeight>0){var t=(typeof el.click==='function')?el:(el.closest&&el.closest('button,[role="button"]'));if(t&&typeof t.click==='function'){t.click();}else{el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));}return 'clicked:'+sels[i];}}return null;})()"#;
const MARK_DIRECT_UPLOAD_INPUT_JS: &str = r#"(function(){document.querySelectorAll('[data-solomd-upload-input]').forEach(function(n){n.removeAttribute('data-solomd-upload-input');});var inp=document.querySelector('.ProseMirror input[type="file"], div[contenteditable="true"] input[type="file"], .editor-content input[type="file"]');if(!inp)return null;inp.setAttribute('data-solomd-upload-input','1');return 'marked';})()"#;
const MARK_PANEL_UPLOAD_INPUT_JS: &str = r#"(function(){document.querySelectorAll('[data-solomd-upload-input]').forEach(function(n){n.removeAttribute('data-solomd-upload-input');});var pool=Array.from(document.querySelectorAll('input[type="file"]')).filter(function(i){return !(i.closest&&i.closest("[class*='cover'],[class*='Cover'],[class*='poster'],[class*='封面']"));});var inp=pool.find(function(i){var r=i.getBoundingClientRect();var s=window.getComputedStyle(i);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';})||pool[0];if(!inp)return null;inp.setAttribute('data-solomd-upload-input','1');return 'marked';})()"#;
const MARK_UPLOAD_CONFIRM_JS: &str = r#"(function(){document.querySelectorAll('[data-solomd-upload-confirm]').forEach(function(n){n.removeAttribute('data-solomd-upload-confirm');});var btns=Array.from(document.querySelectorAll('button,.byte-btn,[role="button"]'));var b=btns.find(function(el){return el.offsetHeight>0&&el.textContent&&el.textContent.trim()==='确定';})||btns.find(function(el){return el.offsetHeight>0&&el.textContent&&el.textContent.trim()==='确认';});if(!b)return null;b.setAttribute('data-solomd-upload-confirm','1');return 'marked';})()"#;
const UPLOAD_THUMB_SELECTOR: &str = "ul.image-list img, .pic-select-image-item img";

async fn eval_u64(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    js: &str,
) -> Option<u64> {
    unzoo_eval(client, base, tab_id, js)
        .await
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u64>().ok())
}

async fn wait_for_editor_img_count(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    before: u64,
    timeout: Duration,
    deadline: Instant,
) -> bool {
    let until = (Instant::now() + timeout).min(deadline);
    while Instant::now() < until {
        if eval_u64(client, base, tab_id, EDITOR_IMAGE_COUNT_JS)
            .await
            .unwrap_or(0)
            > before
        {
            tokio::time::sleep(Duration::from_millis(500)).await;
            return true;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    false
}

async fn mark_upload_input(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    timeout: Duration,
    deadline: Instant,
) -> bool {
    let until = (Instant::now() + timeout).min(deadline);
    loop {
        if unzoo_eval(client, base, tab_id, MARK_PANEL_UPLOAD_INPUT_JS)
            .await
            .ok()
            .flatten()
            .as_deref()
            == Some("marked")
        {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn click_upload_confirm(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
) -> bool {
    if unzoo_eval(client, base, tab_id, MARK_UPLOAD_CONFIRM_JS)
        .await
        .ok()
        .flatten()
        .as_deref()
        != Some("marked")
    {
        return false;
    }
    let mut body = serde_json::json!({ "selector": "[data-solomd-upload-confirm='1']" });
    if let Some(tid) = tab_id {
        body["tab_id"] = serde_json::json!(tid);
    }
    if let Ok(resp) = unzoo_api_post(client, base, "/api/v1/click", body).await {
        if resp.get("success").and_then(|v| v.as_bool()) != Some(false) {
            return true;
        }
    }
    let fallback = "(function(){var b=document.querySelector('[data-solomd-upload-confirm=\"1\"]');if(!b)return null;if(typeof b.click==='function'){b.click();}else{b.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));}return 'clicked';})()";
    unzoo_eval(client, base, tab_id, fallback)
        .await
        .ok()
        .flatten()
        .as_deref()
        == Some("clicked")
}

async fn insert_image_via_editor_control(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    editor_sel: &str,
    paths: &[PathBuf],
    deadline: Instant,
) -> Result<usize, String> {
    let mut inserted = 0usize;
    for path in paths {
        if Instant::now() >= deadline {
            return Err("publish flow exceeded time limit while uploading images".into());
        }
        let before = eval_u64(client, base, tab_id, EDITOR_IMAGE_COUNT_JS)
            .await
            .unwrap_or(0);
        let focus_js = format!(
            "(function(){{var el=document.querySelector('{}');if(!el)return null;el.focus();var r=document.createRange();r.selectNodeContents(el);r.collapse(false);var s=window.getSelection();if(s){{s.removeAllRanges();s.addRange(r);}}return 'ok';}})()",
            escape_js_single(editor_sel)
        );
        let _ = unzoo_eval(client, base, tab_id, &focus_js).await;

        let direct_marked = unzoo_eval(client, base, tab_id, MARK_DIRECT_UPLOAD_INPUT_JS)
            .await
            .ok()
            .flatten()
            .as_deref()
            == Some("marked");
        let mut used_panel = false;
        let input_ready = direct_marked
            && unzoo_eval(
                client,
                base,
                tab_id,
                "document.querySelector('[data-solomd-upload-input=\"1\"]') ? 'found' : null",
            )
            .await
            .ok()
            .flatten()
            .as_deref()
            == Some("found");
        if !input_ready {
            // Direct editor input is absent in the DOM; open the toolbar image panel and use its visible file input.
            let clicked = unzoo_eval(client, base, tab_id, TOOLBAR_IMAGE_BUTTON_JS)
                .await
                .ok()
                .flatten()
                .map(|s| s.starts_with("clicked:"))
                .unwrap_or(false);
            if !clicked {
                return Err("editor image upload control not found".into());
            }
            used_panel = true;
            tokio::time::sleep(Duration::from_millis(700)).await;
            if !mark_upload_input(client, base, tab_id, Duration::from_millis(2500), deadline).await
            {
                return Err("image upload panel file input not found".into());
            }
        }
        attach_validated_files(
            client,
            base,
            tab_id,
            "[data-solomd-upload-input='1']",
            std::slice::from_ref(path),
        )
        .await
        .map_err(|e| format!("upload image '{}': {e}", path.display()))?;

        if used_panel {
            let thumb_js = format!(
                "document.querySelector('{}') ? 'found' : null",
                escape_js_single(UPLOAD_THUMB_SELECTOR)
            );
            let thumb_until = (Instant::now() + Duration::from_secs(20)).min(deadline);
            let mut uploaded = false;
            while Instant::now() < thumb_until {
                if unzoo_eval(client, base, tab_id, &thumb_js)
                    .await
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some("found")
                {
                    uploaded = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            if !uploaded {
                return Err("timed out waiting for uploaded image thumbnail".into());
            }
            if !click_upload_confirm(client, base, tab_id).await {
                return Err("image upload confirm button not found".into());
            }
        }
        if !wait_for_editor_img_count(
            client,
            base,
            tab_id,
            before,
            Duration::from_secs(15),
            deadline,
        )
        .await
        {
            return Err(format!(
                "image '{}' did not appear in the editor after upload",
                path.display()
            ));
        }
        inserted += 1;
    }
    Ok(inserted)
}

pub fn should_execute_step(step: &UnzooFlowStep, publish_mode: &str) -> bool {
    let is_draft = publish_mode != "publish";
    if is_draft && step.confirm {
        return false;
    }
    if !is_draft && step.draft_only {
        return false;
    }
    true
}

fn resolve_payload_field(payload: &UnzooPublishPayload, field: &str) -> String {
    match field {
        "title" => payload.title.clone(),
        "summary" => payload.summary.clone(),
        "markdown" => payload.markdown.clone(),
        "html" => payload.html.clone(),
        "content" | "plainText" | "plain_text" => {
            if !payload.plain_text.is_empty() {
                payload.plain_text.clone()
            } else {
                payload.markdown.clone()
            }
        }
        "tags" => payload.tags.join(", "),
        other => match payload.extra.get(other) {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(serde_json::Value::Null) | None => String::new(),
            Some(v) => v.to_string(),
        },
    }
}

fn extract_eval_string(resp: &serde_json::Value) -> Option<String> {
    let val = resp
        .get("data")
        .and_then(|d| d.get("result"))
        .or_else(|| resp.get("result"))?;
    match val {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Null => None,
        other => Some(other.to_string()),
    }
}

async fn unzoo_eval(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    js: &str,
) -> Result<Option<String>, String> {
    let mut body = serde_json::json!({ "expression": js });
    if let Some(tid) = tab_id {
        body["tab_id"] = serde_json::json!(tid);
    }
    let resp = unzoo_api_post(client, base, "/api/v1/evaluate", body).await?;
    Ok(extract_eval_string(&resp))
}

/// Read-only `/api/v1/evaluate` wrapper that retries transient local transport
/// errors (e.g. post-login page redirect or renderer swap on Unzoo Browser),
/// bounded by the flow's overall `deadline`.
async fn unzoo_eval_resilient(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    js: &str,
    deadline: Instant,
) -> Result<Option<String>, String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        if Instant::now() >= deadline {
            return Err(if last_err.is_empty() {
                "Publish flow deadline exceeded".into()
            } else {
                last_err
            });
        }
        match unzoo_eval(client, base, tab_id, js).await {
            Ok(v) => return Ok(v),
            Err(e) => {
                last_err = e;
                if attempt < 2 && Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
            }
        }
    }
    Err(last_err)
}

/// #989 — Returns true when the tab landed on a different page after login
/// (e.g. creator dashboard/home instead of the article publish URL, or missing
/// the target hash route / composer query flag) and should be navigated back
/// to `publish_url` before waiting for the editor.
fn should_renavigate_after_login(current_url: &str, publish_url: &str) -> bool {
    let cur_trimmed = current_url.trim();
    if cur_trimmed.is_empty() {
        return true;
    }
    let (Ok(cur), Ok(target)) = (
        reqwest::Url::parse(cur_trimmed),
        reqwest::Url::parse(publish_url.trim()),
    ) else {
        return false;
    };
    let cur_host = cur.host_str().unwrap_or("").to_ascii_lowercase();
    let target_host = target.host_str().unwrap_or("").to_ascii_lowercase();
    if cur_host != target_host {
        return true;
    }
    let cur_path = cur.path().trim_end_matches('/');
    let target_path = target.path().trim_end_matches('/');
    if !target_path.is_empty()
        && cur_path != target_path
        && !cur_path.starts_with(&format!("{target_path}/"))
    {
        return true;
    }
    // SPA hash routes (e.g. Ghost `/ghost/#/editor/post` vs `/ghost/#/dashboard`).
    if let Some(target_frag) = target.fragment().map(|f| f.trim_end_matches('/')).filter(|f| !f.is_empty()) {
        let cur_frag = cur.fragment().unwrap_or("").trim_end_matches('/');
        if cur_frag != target_frag && !cur_frag.starts_with(&format!("{target_frag}/")) {
            return true;
        }
    }
    // Required composer query parameters (e.g. LinkedIn `/feed/?shareActive=true`).
    let target_query: Vec<(String, String)> = target
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if !target_query.is_empty() {
        let cur_query: Vec<(String, String)> = cur
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        for (tk, tv) in &target_query {
            if !cur_query.iter().any(|(ck, cv)| ck == tk && cv == tv) {
                return true;
            }
        }
    }
    false
}

async fn find_first_selector(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    step: &UnzooFlowStep,
) -> Result<Option<String>, String> {
    let mut candidates = Vec::new();
    if let Some(ref s) = step.selector {
        if !s.is_empty() {
            candidates.push(s.clone());
        }
    }
    candidates.extend(step.fallback_selectors.iter().cloned());
    for sel in candidates {
        let js = format!(
            "document.querySelector('{}') ? 'found' : null",
            escape_js_single(&sel)
        );
        if unzoo_eval(client, base, tab_id, &js).await?.as_deref() == Some("found") {
            return Ok(Some(sel));
        }
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Tauri Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn unzoo_status(
    app: AppHandle,
    endpoint: Option<String>,
) -> Result<UnzooStatus, String> {
    super::ai_keystore::prime_config_dir(&app);
    let base = normalize_unzoo_endpoint(endpoint.as_deref())?;
    let installed_path = detect_unzoo_executable();

    if super::app_build::IS_APP_STORE {
        return Ok(UnzooStatus {
            connected: false,
            version: None,
            endpoint: base,
            installed_path: None,
            app_store_restricted: true,
            profiles: Vec::new(),
            plugins: Vec::new(),
            error: Some(
                "Unzoo local browser integration is unavailable in the App Store sandboxed edition."
                    .into(),
            ),
        });
    }

    let client = build_unzoo_client(STATUS_TIMEOUT_SECS)?;
    let status_val = match unzoo_api_get(&client, &base, "/api/v1/status").await {
        Ok(v) => v,
        Err(err) => {
            return Ok(UnzooStatus {
                connected: false,
                version: None,
                endpoint: base,
                installed_path,
                app_store_restricted: false,
                profiles: Vec::new(),
                plugins: Vec::new(),
                error: Some(err),
            });
        }
    };

    let data = status_val.get("data").unwrap_or(&status_val);
    let version = data
        .get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let connected = data
        .get("browser_connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let (profiles_res, plugins_res) = tokio::join!(
        unzoo_api_get(&client, &base, "/api/v1/profiles"),
        unzoo_api_get(&client, &base, "/api/v1/plugins"),
    );

    let mut profiles = Vec::new();
    if let Ok(pv) = profiles_res {
        let arr = pv
            .get("data")
            .and_then(|d| {
                d.as_array()
                    .or_else(|| d.get("profiles").and_then(|x| x.as_array()))
            })
            .or_else(|| pv.as_array());
        if let Some(items) = arr {
            for item in items {
                let id = item
                    .get("profile_id")
                    .or_else(|| item.get("id"))
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string();
                let name = item
                    .get("name")
                    .or_else(|| item.get("display_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&id)
                    .to_string();
                let path = item
                    .get("path")
                    .or_else(|| item.get("profile_path"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                profiles.push(UnzooProfileInfo { id, name, path });
            }
        }
    }

    let mut plugins = Vec::new();
    if let Ok(plv) = plugins_res {
        let arr = plv
            .get("data")
            .and_then(|d| {
                d.as_array()
                    .or_else(|| d.get("plugins").and_then(|x| x.as_array()))
            })
            .or_else(|| plv.as_array());
        if let Some(items) = arr {
            for item in items {
                let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
                    continue;
                };
                let name = item
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(id)
                    .to_string();
                let version = item
                    .get("version")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let description = item
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let enabled = item
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| {
                        item.get("state")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case("enabled"))
                            .unwrap_or(true)
                    });
                plugins.push(UnzooPluginInfo {
                    id: id.to_string(),
                    name,
                    version,
                    description,
                    enabled,
                });
            }
        }
    }

    Ok(UnzooStatus {
        connected,
        version,
        endpoint: base,
        installed_path,
        app_store_restricted: false,
        profiles,
        plugins,
        error: None,
    })
}

#[tauri::command]
pub fn unzoo_launch() -> Result<String, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    let exe = detect_unzoo_executable()
        .ok_or_else(|| "Unzoo Browser is not installed on this machine".to_string())?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-a")
            .arg(&exe)
            .spawn()
            .map_err(|e| format!("failed to launch Unzoo Browser: {e}"))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::process::Command::new(&exe)
            .spawn()
            .map_err(|e| format!("failed to launch Unzoo Browser: {e}"))?;
    }
    Ok(exe)
}

/// Mode B1: Delegate publishing directly to an installed Unzoo native plugin,
/// verifying `unzoo:invoke` and `allowedUnzooPlugins` from the SoloMD plugin manifest on disk.
#[tauri::command]
pub async fn unzoo_run_plugin(
    app: AppHandle,
    endpoint: Option<String>,
    solomd_plugin_id: String,
    unzoo_plugin_id: String,
    input: serde_json::Value,
) -> Result<UnzooRunResult, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let (_root, manifest) =
        super::plugin_host::resolve_plugin_root_and_manifest(&app, &solomd_plugin_id)?;
    if !manifest.capabilities.iter().any(|c| c == "unzoo:invoke") {
        return Err(format!(
            "capability denied: plugin '{}' does not declare 'unzoo:invoke'",
            manifest.id
        ));
    }
    super::plugin_host::validate_plugin_id(&unzoo_plugin_id)?;
    if !manifest
        .permissions
        .allowed_unzoo_plugins
        .iter()
        .any(|p| p == &unzoo_plugin_id)
    {
        return Err(format!(
            "permission denied: Unzoo plugin '{}' is not in allowedUnzooPlugins",
            unzoo_plugin_id
        ));
    }

    let base = normalize_unzoo_endpoint(endpoint.as_deref())?;
    let client = build_unzoo_client(180)?;

    let resp = unzoo_api_post(
        &client,
        &base,
        &format!("/api/v1/plugins/{unzoo_plugin_id}/run"),
        serde_json::json!({ "input": input }),
    )
    .await?;

    let ok = resp
        .get("success")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let data = resp.get("data").cloned();
    let msg = resp
        .get("error")
        .or_else(|| data.as_ref().and_then(|d| d.get("message")))
        .and_then(|v| v.as_str())
        .unwrap_or(if ok {
            "Unzoo plugin completed"
        } else {
            "Unzoo plugin returned an error"
        })
        .to_string();
    let url = data
        .as_ref()
        .and_then(|d| d.get("url").or_else(|| d.get("draft_url")))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let wanted_publish = input
        .get("publish_mode")
        .and_then(|v| v.as_str())
        .map(|s| s == "立即发布" || s == "publish")
        .unwrap_or(false);

    Ok(UnzooRunResult {
        success: ok,
        status: if !ok {
            "failed".into()
        } else if wanted_publish {
            "published".into()
        } else {
            "draft_ready".into()
        },
        message: msg,
        url,
        steps: vec![UnzooStepOutcome {
            step: format!("unzoo-plugin:{unzoo_plugin_id}"),
            status: if ok { "ok".into() } else { "failed".into() },
            detail: None,
        }],
        raw_data: data,
    })
}

/// Mode B2: Execute a declarative JSON publish flow over Unzoo Browser's REST API,
/// enforcing `unzoo:invoke`, `allowedDomains` on every URL, step caps, and overall deadline.
#[tauri::command]
pub async fn unzoo_run_flow(
    app: AppHandle,
    endpoint: Option<String>,
    solomd_plugin_id: String,
    flow: UnzooFlowSpec,
    payload: UnzooPublishPayload,
) -> Result<UnzooRunResult, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let (_root, manifest) =
        super::plugin_host::resolve_plugin_root_and_manifest(&app, &solomd_plugin_id)?;
    if !manifest.capabilities.iter().any(|c| c == "unzoo:invoke") {
        return Err(format!(
            "capability denied: plugin '{}' does not declare 'unzoo:invoke'",
            manifest.id
        ));
    }
    if flow.steps.len() > MAX_FLOW_STEPS {
        return Err(format!("flow exceeds maximum of {MAX_FLOW_STEPS} steps"));
    }

    // Resolve optional config override for publish_url (e.g. Fanqie writerUrl).
    let effective_publish_url = flow
        .publish_url_config_key
        .as_deref()
        .and_then(|k| payload.extra.get(k))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(&flow.publish_url)
        .to_string();

    // Enforce manifest allowedDomains on publish_url AND every navigate step URL!
    super::plugin_host::validate_http_target(
        &effective_publish_url,
        &manifest.permissions.allowed_domains,
    )?;
    for step in &flow.steps {
        if step.action == "navigate" {
            let step_url = step
                .url
                .as_deref()
                .ok_or_else(|| format!("navigate step '{}' missing url", step.name))?;
            super::plugin_host::validate_http_target(
                step_url,
                &manifest.permissions.allowed_domains,
            )?;
        }
        if let Some(ref et) = step.element_type {
            if !et.trim().is_empty() {
                validate_element_type(et)?;
            }
        }
    }

    let base = normalize_unzoo_endpoint(endpoint.as_deref())?;
    let client = build_unzoo_client(30)?;
    let deadline = Instant::now() + Duration::from_secs(MAX_FLOW_DEADLINE_SECS);
    let mut outcomes: Vec<UnzooStepOutcome> = Vec::new();

    if flow.image_required && payload.images.is_empty() {
        return Ok(UnzooRunResult {
            success: false,
            status: "failed".into(),
            message: format!(
                "{} requires at least one image attached to the note.",
                flow.display_name.as_deref().unwrap_or(&flow.name)
            ),
            url: None,
            steps: outcomes,
            raw_data: None,
        });
    }

    // 1. Optional profile launch (multi-account isolation).
    if let Some(ref profile_path) = payload.profile_path {
        if !profile_path.trim().is_empty() {
            let _ = unzoo_api_post(
                &client,
                &base,
                "/api/v1/profiles/launch",
                serde_json::json!({ "profile_path": profile_path }),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
    }

    // 2. Open a fresh tab at the platform publish URL.
    let tab_resp = unzoo_api_post(
        &client,
        &base,
        "/api/v1/tabs/create",
        serde_json::json!({ "url": effective_publish_url }),
    )
    .await?;
    let mut tab_id = tab_resp
        .get("data")
        .and_then(|d| d.get("tab_id"))
        .and_then(|v| v.as_i64());
    outcomes.push(UnzooStepOutcome {
        step: "navigate".into(),
        status: "ok".into(),
        detail: Some(effective_publish_url.clone()),
    });
    tokio::time::sleep(Duration::from_millis(2000)).await;

    // 3. Login check with interactive user-banner wait & post-login return to publish URL (#989).
    let platform_label = flow
        .display_name
        .as_deref()
        .unwrap_or(&flow.name)
        .to_string();
    let initial_wait_step = flow
        .steps
        .iter()
        .find(|s| s.action == "wait_for_selector" && should_execute_step(s, &payload.publish_mode));
    let mut login_wait_completed = false;
    if let Some(ref lc) = flow.login_check {
        match ensure_logged_in_and_on_publish_page(
            &app,
            &solomd_plugin_id,
            &platform_label,
            &client,
            &base,
            tab_id,
            lc,
            &effective_publish_url,
            &manifest.permissions.allowed_domains,
            initial_wait_step,
            deadline,
        )
        .await
        {
            Ok(LoginWaitOutcome::AlreadyLoggedIn) => {
                outcomes.push(UnzooStepOutcome {
                    step: "login_check".into(),
                    status: "ok".into(),
                    detail: None,
                });
            }
            Ok(LoginWaitOutcome::AuthenticatedAfterWait) => {
                login_wait_completed = true;
                outcomes.push(UnzooStepOutcome {
                    step: "login_check".into(),
                    status: "ok".into(),
                    detail: Some("authenticated after login wait".into()),
                });
            }
            Ok(LoginWaitOutcome::NeedLogin(notice)) => {
                outcomes.push(UnzooStepOutcome {
                    step: "login_check".into(),
                    status: "failed".into(),
                    detail: Some(notice.clone()),
                });
                return Ok(UnzooRunResult {
                    success: false,
                    status: "need_login".into(),
                    message: notice,
                    url: Some(effective_publish_url),
                    steps: outcomes,
                    raw_data: None,
                });
            }
            Err(err) => {
                return Err(err);
            }
        }
    }

    // 4. Execute configured steps sequentially within overall deadline.
    let mut pre_url = unzoo_eval_resilient(&client, &base, tab_id, "document.location.href", deadline)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| effective_publish_url.clone());
    let mut has_mutated_or_switched = false;

    for step in &flow.steps {
        if Instant::now() >= deadline {
            return Ok(UnzooRunResult {
                success: false,
                status: "failed".into(),
                message: "Publish flow exceeded maximum time limit (240s).".into(),
                url: Some(pre_url),
                steps: outcomes,
                raw_data: None,
            });
        }
        if !should_execute_step(step, &payload.publish_mode) {
            outcomes.push(UnzooStepOutcome {
                step: step.name.clone(),
                status: "skipped".into(),
                detail: Some(format!("publish_mode={}", payload.publish_mode)),
            });
            continue;
        }

        let pre_tab_snapshot = if step.switch_to_new_tab {
            match fetch_unzoo_tabs(&client, &base).await {
                Ok(tabs) => Some(tabs),
                Err(err) => {
                    if step.optional {
                        outcomes.push(UnzooStepOutcome {
                            step: step.name.clone(),
                            status: "skipped".into(),
                            detail: Some(format!("optional step skipped (tabs snapshot failed): {err}")),
                        });
                        continue;
                    }
                    outcomes.push(UnzooStepOutcome {
                        step: step.name.clone(),
                        status: "failed".into(),
                        detail: Some(format!("failed to snapshot Unzoo tabs before click: {err}")),
                    });
                    return Ok(UnzooRunResult {
                        success: false,
                        status: "failed".into(),
                        message: format!("Step '{}' failed: unable to snapshot Unzoo tabs ({err})", step.name),
                        url: Some(pre_url),
                        steps: outcomes,
                        raw_data: None,
                    });
                }
            }
        } else {
            None
        };

        let mut res =
            execute_single_flow_step(&client, &base, tab_id, step, &payload, deadline).await;
        // #989 — If an entry `wait_for_selector` (before any mutating step or
        // tab switch) failed because the platform performed a late JS redirect
        // to its login page after the initial 2s check, enter interactive login
        // wait now, re-navigate to `effective_publish_url` if needed, refresh
        // `pre_url`, and retry this step once.
        if res.is_err()
            && !has_mutated_or_switched
            && step.action == "wait_for_selector"
            && !login_wait_completed
            && Instant::now() < deadline
        {
            if let Some(ref lc) = flow.login_check {
                if matches!(
                    check_logged_in(
                        &client,
                        &base,
                        tab_id,
                        lc,
                        &manifest.permissions.allowed_domains,
                        deadline,
                    )
                    .await,
                    Ok(false)
                ) {
                    login_wait_completed = true;
                    match ensure_logged_in_and_on_publish_page(
                        &app,
                        &solomd_plugin_id,
                        &platform_label,
                        &client,
                        &base,
                        tab_id,
                        lc,
                        &effective_publish_url,
                        &manifest.permissions.allowed_domains,
                        Some(step),
                        deadline,
                    )
                    .await
                    {
                        Ok(LoginWaitOutcome::AlreadyLoggedIn)
                        | Ok(LoginWaitOutcome::AuthenticatedAfterWait) => {
                            outcomes.push(UnzooStepOutcome {
                                step: "login_check_retry".into(),
                                status: "ok".into(),
                                detail: Some("authenticated after late login redirect".into()),
                            });
                            if let Ok(Some(fresh_url)) = unzoo_eval_resilient(
                                &client,
                                &base,
                                tab_id,
                                "document.location.href",
                                deadline,
                            )
                            .await
                            {
                                if !fresh_url.trim().is_empty() {
                                    pre_url = fresh_url;
                                }
                            }
                            if Instant::now() < deadline {
                                res = execute_single_flow_step(
                                    &client, &base, tab_id, step, &payload, deadline,
                                )
                                .await;
                            }
                        }
                        Ok(LoginWaitOutcome::NeedLogin(notice)) => {
                            outcomes.push(UnzooStepOutcome {
                                step: "login_check".into(),
                                status: "failed".into(),
                                detail: Some(notice.clone()),
                            });
                            return Ok(UnzooRunResult {
                                success: false,
                                status: "need_login".into(),
                                message: notice,
                                url: Some(effective_publish_url),
                                steps: outcomes,
                                raw_data: None,
                            });
                        }
                        Err(err) => {
                            return Err(err);
                        }
                    }
                }
            }
        }
        if step.action != "wait_for_selector" || step.switch_to_new_tab {
            has_mutated_or_switched = true;
        }
        let mut step_skipped = false;
        match res {
            Ok(mut detail) => {
                if detail
                    .as_deref()
                    .map(|d| d.starts_with("__skipped__:"))
                    .unwrap_or(false)
                {
                    step_skipped = true;
                    outcomes.push(UnzooStepOutcome {
                        step: step.name.clone(),
                        status: "skipped".into(),
                        detail: detail.map(|d| d.trim_start_matches("__skipped__:").to_string()),
                    });
                } else {
                    if let Some(ref pre_tabs) = pre_tab_snapshot {
                        let mut existing_ids: Vec<i64> = pre_tabs
                            .iter()
                            .filter_map(extract_tab_id)
                            .collect();
                        if let Some(cur_tid) = tab_id {
                            if !existing_ids.contains(&cur_tid) {
                                existing_ids.push(cur_tid);
                            }
                        }
                        let (origin_window_id, origin_profile_path) =
                            extract_origin_tab_context(pre_tabs, tab_id);
                        match wait_for_new_allowed_tab(
                            &client,
                            &base,
                            &existing_ids,
                            tab_id,
                            origin_window_id,
                            origin_profile_path.as_deref(),
                            &manifest.permissions.allowed_domains,
                            10_000,
                            deadline,
                        )
                        .await
                        {
                            Some((new_tid, new_url)) => {
                                tab_id = Some(new_tid);
                                pre_url = new_url.clone();
                                let _ = unzoo_api_post(
                                    &client,
                                    &base,
                                    "/api/v1/tabs/switch",
                                    serde_json::json!({ "tab_id": new_tid }),
                                )
                                .await;
                                let _ = unzoo_eval(&client, &base, tab_id, "window.focus(); 'ok'").await;
                                detail = Some(match detail {
                                    Some(d) => format!("{d} -> switched to tab {new_tid} ({new_url})"),
                                    None => format!("switched to tab {new_tid} ({new_url})"),
                                });
                            }
                            None => {
                                if step.optional {
                                    step_skipped = true;
                                    outcomes.push(UnzooStepOutcome {
                                        step: step.name.clone(),
                                        status: "skipped".into(),
                                        detail: Some("optional switchToNewTab timed out waiting for allowed new tab".into()),
                                    });
                                } else {
                                    let msg = "timed out waiting for new allowed tab after click".to_string();
                                    outcomes.push(UnzooStepOutcome {
                                        step: step.name.clone(),
                                        status: "failed".into(),
                                        detail: Some(msg.clone()),
                                    });
                                    return Ok(UnzooRunResult {
                                        success: false,
                                        status: "failed".into(),
                                        message: format!("Step '{}' failed: {msg}", step.name),
                                        url: Some(pre_url),
                                        steps: outcomes,
                                        raw_data: None,
                                    });
                                }
                            }
                        }
                    }
                    if !step_skipped {
                        outcomes.push(UnzooStepOutcome {
                            step: step.name.clone(),
                            status: "ok".into(),
                            detail,
                        });
                    }
                }
            }
            Err(err) => {
                if step.optional {
                    step_skipped = true;
                    outcomes.push(UnzooStepOutcome {
                        step: step.name.clone(),
                        status: "skipped".into(),
                        detail: Some(format!("optional step skipped: {err}")),
                    });
                } else {
                    outcomes.push(UnzooStepOutcome {
                        step: step.name.clone(),
                        status: "failed".into(),
                        detail: Some(err.clone()),
                    });
                    return Ok(UnzooRunResult {
                        success: false,
                        status: "failed".into(),
                        message: format!("Step '{}' failed: {err}", step.name),
                        url: Some(pre_url),
                        steps: outcomes,
                        raw_data: None,
                    });
                }
            }
        }

        if !step_skipped && step.wait_after > 0 {
            tokio::time::sleep(Duration::from_millis(step.wait_after.min(15_000))).await;
        }
    }

    // 5. Final URL & optional success verification in `publish` mode.
    let mut final_url = unzoo_eval_resilient(&client, &base, tab_id, "document.location.href", deadline)
        .await
        .ok()
        .flatten()
        .unwrap_or(pre_url.clone());

    if payload.publish_mode == "publish" {
        if let Some(ref sc) = flow.success_check {
            let max_wait = sc.max_wait_seconds.min(30);
            let mut verified = false;
            for _ in 0..max_wait {
                if Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                let cur = unzoo_eval(&client, &base, tab_id, "document.location.href")
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                if !cur.is_empty() {
                    final_url = cur.clone();
                }
                match sc.method.as_str() {
                    "url_changed" if !cur.is_empty() && cur != pre_url => {
                        verified = true;
                        break;
                    }
                    "url_contains" => {
                        if let Some(ref pat) = sc.pattern {
                            if cur.contains(pat.as_str()) {
                                verified = true;
                                break;
                            }
                        }
                    }
                    "element_exists" => {
                        if let Some(ref sel) = sc.selector {
                            let js = format!(
                                "document.querySelector('{}') ? 'found' : null",
                                escape_js_single(sel)
                            );
                            if unzoo_eval(&client, &base, tab_id, &js)
                                .await
                                .ok()
                                .flatten()
                                .as_deref()
                                == Some("found")
                            {
                                verified = true;
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
            if !verified {
                return Ok(UnzooRunResult {
                    success: false,
                    status: "failed".into(),
                    message: "Publish verification timed out; please check the Unzoo tab.".into(),
                    url: Some(final_url),
                    steps: outcomes,
                    raw_data: None,
                });
            }
        }
        return Ok(UnzooRunResult {
            success: true,
            status: "published".into(),
            message: flow
                .success_check
                .as_ref()
                .and_then(|s| s.message.clone())
                .unwrap_or_else(|| "Published via Unzoo Browser".into()),
            url: Some(final_url),
            steps: outcomes,
            raw_data: None,
        });
    }

    Ok(UnzooRunResult {
        success: true,
        status: "draft_ready".into(),
        message: "Content filled in Unzoo Browser (draft mode). Review and publish in Unzoo."
            .into(),
        url: Some(final_url),
        steps: outcomes,
        raw_data: None,
    })
}

enum LoginWaitOutcome {
    AlreadyLoggedIn,
    AuthenticatedAfterWait,
    NeedLogin(String),
}

struct LoginStateBannerGuard<'a> {
    app: &'a AppHandle,
    plugin_id: &'a str,
    platform: &'a str,
    active: bool,
}

impl<'a> LoginStateBannerGuard<'a> {
    fn start(
        app: &'a AppHandle,
        plugin_id: &'a str,
        platform: &'a str,
        message: &str,
        url: &str,
    ) -> Self {
        let _ = app.emit(
            "solomd://publish-login-state",
            serde_json::json!({
                "state": "waiting",
                "pluginId": plugin_id,
                "platform": platform,
                "message": message,
                "url": url,
            }),
        );
        Self {
            app,
            plugin_id,
            platform,
            active: true,
        }
    }
}

impl<'a> Drop for LoginStateBannerGuard<'a> {
    fn drop(&mut self) {
        if self.active {
            let _ = self.app.emit(
                "solomd://publish-login-state",
                serde_json::json!({
                    "state": "done",
                    "pluginId": self.plugin_id,
                    "platform": self.platform,
                }),
            );
        }
    }
}

/// #989 — Universal Unzoo login wait & post-login recovery across all publishers:
/// - Detects unauthenticated state (including blank/loading frames and third-party
///   OAuth/SSO redirects so QR/OAuth sign-in is never prematurely aborted).
/// - Emits `solomd://publish-login-state` so SoloMD's Publish Modal displays a
///   clear real-time sign-in notice alongside the in-browser guidance banner.
/// - Fails fast after 5 consecutive transport errors (e.g. user closed Unzoo).
/// - After sign-in, skips reload if the editor selector is already mounted (protects
///   Juejin/Zhihu/Medium/Substack draft URLs), otherwise navigates back to
///   `effective_publish_url` and re-verifies auth before proceeding.
async fn ensure_logged_in_and_on_publish_page(
    app: &AppHandle,
    plugin_id: &str,
    platform: &str,
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    lc: &UnzooFlowLoginCheck,
    effective_publish_url: &str,
    allowed_domains: &[String],
    initial_wait_step: Option<&UnzooFlowStep>,
    deadline: Instant,
) -> Result<LoginWaitOutcome, String> {
    if check_logged_in(client, base, tab_id, lc, allowed_domains, deadline).await? {
        return Ok(LoginWaitOutcome::AlreadyLoggedIn);
    }

    let notice = lc
        .message
        .as_deref()
        .unwrap_or("SoloMD + Unzoo: 请先在当前页面登录账号，登录成功后将自动继续填充草稿...");
    let _banner_guard =
        LoginStateBannerGuard::start(app, plugin_id, platform, notice, effective_publish_url);
    let banner_js = format!(
        "(function(){{if(document.getElementById('solomd-unzoo-login-banner'))return 'shown';var d=document.createElement('div');d.id='solomd-unzoo-login-banner';d.style.cssText='position:fixed;top:0;left:0;right:0;background:linear-gradient(135deg,#2563eb,#7c3aed);color:#fff;text-align:center;padding:12px 16px;font-size:14px;font-weight:600;z-index:2147483647;font-family:system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,0.2)';d.textContent='{}';document.body&&document.body.prepend(d);return 'shown';}})()",
        escape_js_single(notice)
    );
    let _ = unzoo_eval_resilient(client, base, tab_id, &banner_js, deadline).await;

    let max_wait = lc.wait_seconds.min(180);
    let wait_deadline = (Instant::now() + Duration::from_secs(max_wait)).min(deadline);
    let mut consecutive_errors: u32 = 0;

    while Instant::now() < wait_deadline {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if Instant::now() >= wait_deadline {
            break;
        }
        match check_logged_in(client, base, tab_id, lc, allowed_domains, deadline).await {
            Ok(true) => {
                consecutive_errors = 0;
                // Give the platform's post-login redirect time to settle.
                tokio::time::sleep(Duration::from_millis(2000)).await;
                // If the editor selector is already present (e.g. Juejin/Zhihu/Medium/Substack
                // redirected directly to a fresh draft URL), do NOT re-navigate!
                if let Some(wait_step) = initial_wait_step {
                    if matches!(
                        find_first_selector(client, base, tab_id, wait_step).await,
                        Ok(Some(_))
                    ) {
                        return Ok(LoginWaitOutcome::AuthenticatedAfterWait);
                    }
                }
                let cur_url =
                    unzoo_eval_resilient(client, base, tab_id, "document.location.href", deadline)
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                if should_renavigate_after_login(&cur_url, effective_publish_url) {
                    let mut nav_body = serde_json::json!({ "url": effective_publish_url });
                    if let Some(tid) = tab_id {
                        nav_body["tab_id"] = serde_json::json!(tid);
                    }
                    unzoo_api_post(client, base, "/api/v1/navigate", nav_body).await?;
                    tokio::time::sleep(Duration::from_millis(2500)).await;
                    // Re-verify login after returning to publish URL (cookie may not have stuck).
                    if !check_logged_in(client, base, tab_id, lc, allowed_domains, deadline)
                        .await
                        .unwrap_or(false)
                    {
                        let _ = unzoo_eval(client, base, tab_id, &banner_js).await;
                        continue;
                    }
                }
                return Ok(LoginWaitOutcome::AuthenticatedAfterWait);
            }
            Ok(false) => {
                consecutive_errors = 0;
                // Keep the guidance banner visible if the login page re-rendered/redirected.
                let _ = unzoo_eval(client, base, tab_id, &banner_js).await;
            }
            Err(err) => {
                consecutive_errors += 1;
                if consecutive_errors >= 5 {
                    return Err(format!(
                        "Unzoo Browser became unreachable while waiting for login: {err}"
                    ));
                }
            }
        }
    }

    Ok(LoginWaitOutcome::NeedLogin(notice.to_string()))
}

async fn check_logged_in(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    lc: &UnzooFlowLoginCheck,
    allowed_domains: &[String],
    deadline: Instant,
) -> Result<bool, String> {
    match lc.method.as_str() {
        "selector_exists" => {
            let sel = lc.selector.as_deref().unwrap_or(&lc.pattern);
            let js = format!(
                "(document.readyState==='loading'||!document.body||document.body.children.length===0)?'loading':(document.querySelector('{}')?'yes':'no')",
                escape_js_single(sel)
            );
            // Only an explicit "no" on a populated document confirms logged-in;
            // loading frames, "yes", or None keep waiting safely.
            Ok(unzoo_eval_resilient(client, base, tab_id, &js, deadline)
                .await?
                .as_deref()
                == Some("no"))
        }
        _ => {
            let cur = unzoo_eval_resilient(client, base, tab_id, "document.location.href", deadline)
                .await?
                .unwrap_or_default();
            if cur.trim().is_empty() || cur.contains(&lc.pattern) {
                return Ok(false);
            }
            // If the user is currently on a third-party OAuth/SSO host (e.g.
            // open.weixin.qq.com / accounts.google.com) outside `allowed_domains`,
            // they are still completing sign-in — keep waiting instead of aborting!
            if !allowed_domains.is_empty()
                && super::plugin_host::validate_http_target(&cur, allowed_domains).is_err()
            {
                return Ok(false);
            }
            Ok(true)
        }
    }
}

async fn execute_single_flow_step(
    client: &reqwest::Client,
    base: &str,
    tab_id: Option<i64>,
    step: &UnzooFlowStep,
    payload: &UnzooPublishPayload,
    deadline: Instant,
) -> Result<Option<String>, String> {
    match step.action.as_str() {
        "navigate" => {
            let url = step
                .url
                .as_deref()
                .ok_or_else(|| "navigate step missing url".to_string())?;
            let mut body = serde_json::json!({ "url": url });
            if let Some(tid) = tab_id {
                body["tab_id"] = serde_json::json!(tid);
            }
            unzoo_api_post(client, base, "/api/v1/navigate", body).await?;
            Ok(Some(url.to_string()))
        }
        "wait_for_selector" => {
            let timeout = step.timeout_ms.unwrap_or(10_000).min(30_000);
            let step_deadline = (Instant::now() + Duration::from_millis(timeout)).min(deadline);
            let mut last_err: Option<String>;
            loop {
                match find_first_selector(client, base, tab_id, step).await {
                    Ok(Some(sel)) => return Ok(Some(sel)),
                    Ok(None) => {
                        last_err = None;
                    }
                    Err(e) => {
                        // #989 — Page may be mid-redirect or swapping renderer
                        // after login; keep polling until deadline instead of
                        // aborting the entire publish flow on the first blip.
                        last_err = Some(e);
                    }
                }
                if Instant::now() >= step_deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            if let Some(err) = last_err {
                Err(format!("timed out waiting for selector (last error: {err})"))
            } else {
                Err("timed out waiting for selector".into())
            }
        }
        "click_text" => {
            let primary_text = step
                .text
                .as_deref()
                .ok_or_else(|| "click_text step missing text".to_string())?;
            let mut candidates: Vec<&str> = vec![primary_text];
            for ft in &step.fallback_texts {
                if !ft.trim().is_empty() {
                    candidates.push(ft.as_str());
                }
            }
            let tag_filter = match step.element_type.as_deref().map(|s| s.trim()) {
                Some(t) if !t.is_empty() => {
                    let safe_tag = validate_element_type(t)?;
                    format!("el.tagName === '{}' && ", escape_js_single(&safe_tag))
                }
                _ => String::new(),
            };
            let exclude_js = if step.exclude_text.is_empty() {
                String::new()
            } else {
                let conds: Vec<String> = step
                    .exclude_text
                    .iter()
                    .map(|ex| format!("!el.textContent.includes('{}')", escape_js_single(ex)))
                    .collect();
                format!(" && {}", conds.join(" && "))
            };
            let scope_root_js = match step.selector.as_deref().map(|s| s.trim()) {
                Some(s) if !s.is_empty() => {
                    format!("(document.querySelector('{}') || null)", escape_js_single(s))
                }
                _ => "document".to_string(),
            };
            let has_filters = !step.exclude_text.is_empty()
                || step.element_type.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
                || step.selector.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
                || !step.fallback_texts.is_empty();

            for cand_text in &candidates {
                let escaped_text = escape_js_single(cand_text);
                if step.use_real_click && !has_filters {
                    let mut body = serde_json::json!({ "text": cand_text });
                    if let Some(tid) = tab_id {
                        body["tab_id"] = serde_json::json!(tid);
                    }
                    if let Ok(resp) = unzoo_api_post(client, base, "/api/v1/click", body).await {
                        if resp.get("success").and_then(|v| v.as_bool()) != Some(false) {
                            return Ok(Some(format!("human-click '{cand_text}'")));
                        }
                    }
                }

                // Resolve exact innermost clickable target (respecting scope selector, elementType, excludeText).
                let tag_js = format!(
                    "(function(){{document.querySelectorAll('[data-solomd-click-target]').forEach(function(n){{n.removeAttribute('data-solomd-click-target');}});var root={scope_root_js};if(!root)return null;var els=Array.from(root.querySelectorAll('a,button,div,span')).filter(function(el){{return {tag_filter}el.textContent&&el.textContent.trim()==='{escaped_text}'&&el.offsetHeight>0{exclude_js};}});var target=els.find(function(el){{return !els.some(function(other){{return other!==el&&el.contains(other);}});}})||els[0];if(!target)return null;var clickable=(typeof target.click==='function'&&(target.tagName==='BUTTON'||target.tagName==='A'||target.getAttribute('role')==='button'))?target:(target.closest&&target.closest('button,a,[role=\"button\"]'))||target;clickable.setAttribute('data-solomd-click-target','1');return 'tagged';}})()"
                );
                if unzoo_eval(client, base, tab_id, &tag_js).await?.as_deref() != Some("tagged") {
                    continue;
                }

                let mut clicked = false;
                if step.use_real_click {
                    let mut body = serde_json::json!({ "selector": "[data-solomd-click-target='1']" });
                    if let Some(tid) = tab_id {
                        body["tab_id"] = serde_json::json!(tid);
                    }
                    if let Ok(resp) = unzoo_api_post(client, base, "/api/v1/click", body).await {
                        if resp.get("success").and_then(|v| v.as_bool()) != Some(false) {
                            clicked = true;
                        }
                    }
                }
                if !clicked {
                    let click_js = "(function(){var el=document.querySelector('[data-solomd-click-target=\"1\"]');if(!el)return null;if(typeof el.click==='function'){el.click();}else{el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));}return 'clicked';})()";
                    if unzoo_eval(client, base, tab_id, click_js).await?.as_deref() == Some("clicked") {
                        clicked = true;
                    }
                }
                let _ = unzoo_eval(
                    client,
                    base,
                    tab_id,
                    "document.querySelectorAll('[data-solomd-click-target]').forEach(function(n){n.removeAttribute('data-solomd-click-target');});'ok'",
                )
                .await;
                if clicked {
                    return Ok(Some(format!("clicked '{cand_text}'")));
                }
            }
            Err(format!("button/text '{}' not found", candidates.join("' / '")))
        }
        "click_selector" => {
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "selector not found".to_string())?;
            if step.use_real_click {
                let mut body = serde_json::json!({ "selector": sel });
                if let Some(tid) = tab_id {
                    body["tab_id"] = serde_json::json!(tid);
                }
                let resp = unzoo_api_post(client, base, "/api/v1/click", body).await?;
                if resp.get("success").and_then(|v| v.as_bool()) == Some(false) {
                    let err_msg = resp
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unzoo click returned success=false");
                    return Err(format!("human-click '{sel}' failed: {err_msg}"));
                }
                return Ok(Some(format!("human-click {sel}")));
            }
            let js = format!(
                "(function(){{var el=document.querySelector('{}');if(!el)return null;var target=(typeof el.click==='function')?el:(el.closest&&el.closest('a,button,[role=\"button\"]'));if(target&&typeof target.click==='function'){{target.click();}}else{{el.dispatchEvent(new MouseEvent('click',{{bubbles:true,cancelable:true}}));}}return 'clicked';}})()",
                escape_js_single(&sel)
            );
            if unzoo_eval(client, base, tab_id, &js).await?.as_deref() == Some("clicked") {
                Ok(Some(sel))
            } else {
                Err(format!("failed to click '{sel}'"))
            }
        }
        "upload_file" => {
            if payload.images.is_empty() {
                return Ok(Some("no local images to upload".into()));
            }
            let paths = validate_upload_image_paths(&payload.images)?;
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "file input selector not found".to_string())?;
            attach_validated_files(client, base, tab_id, &sel, &paths).await?;
            Ok(Some(format!("uploaded {} image(s)", paths.len())))
        }
        "set_input_value" => {
            let field_name = step.field.as_deref().unwrap_or("title");
            let mut val = resolve_payload_field(payload, field_name);
            if step.optional && val.trim().is_empty() {
                return Ok(Some(format!("__skipped__:optional field '{field_name}' empty")));
            }
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "input selector not found".to_string())?;
            if let Some(max_len) = step.max_length {
                val = val.chars().take(max_len).collect();
            }
            let js = format!(
                "(function(){{var el=document.querySelector('{}');if(!el)return null;var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;var setter=Object.getOwnPropertyDescriptor(proto,'value').set;el.focus();setter.call(el,'{}');el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));return 'ok:'+el.value.length;}})()",
                escape_js_single(&sel),
                escape_js_single(&val)
            );
            let out = unzoo_eval(client, base, tab_id, &js).await?;
            if out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
                Ok(out)
            } else {
                Err(format!("failed to set input '{sel}'"))
            }
        }
        "set_contenteditable" => {
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "contenteditable editor not found".to_string())?;
            let field_name = step.field.as_deref().unwrap_or("content");
            let mut val = resolve_payload_field(payload, field_name);
            if let Some(max_len) = step.max_length {
                val = val.chars().take(max_len).collect();
            }
            let fmt = step.format.as_deref().unwrap_or("html_paragraphs");
            let mut html = format_contenteditable_html(&val, fmt);
            let has_platform_images = payload.supports_platform_image_upload
                && fmt == "html"
                && !payload.images.is_empty();
            if has_platform_images {
                // #1011 — Editors like Toutiao's ProseMirror strip local `<img src>`
                // paths, so never send local image tags to the platform. Insert the
                // validated local images through the editor's own upload control
                // after the text body is filled.
                let (stripped, _) = strip_local_img_tags(&html);
                html = stripped;
            }
            let plain_fallback = if field_name == "html" && !payload.plain_text.is_empty() {
                if let Some(max_len) = step.max_length {
                    payload.plain_text.chars().take(max_len).collect::<String>()
                } else {
                    payload.plain_text.clone()
                }
            } else {
                val.clone()
            };
            // Handles:
            // (1) Plain <textarea>/<input> via native value setter
            // (2) StackEdit/cledit <pre class="editor__inner"> (CSDN MD) via raw `\n` insertText / plain paste
            // (3) Draft.js & Meta Lexical (X/Instagram/Threads/Ghost) via selection collapse + synthetic paste
            // (4) ProseMirror/Tiptap/Quill via innerHTML + InputEvent
            let js = format!(
                "(function(){{var el=document.querySelector('{}');if(!el)return null;el.focus();if(el.tagName==='TEXTAREA'||el.tagName==='INPUT'){{var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;var setter=Object.getOwnPropertyDescriptor(proto,'value').set;setter.call(el,'{}');el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));return 'ok:'+el.value.length;}}if(el.tagName==='PRE'||(el.classList&&el.classList.contains('editor__inner'))){{var r=document.createRange();r.selectNodeContents(el);var s=window.getSelection();if(s){{s.removeAllRanges();s.addRange(r);}}if(document.execCommand&&document.execCommand('insertText',false,'{}')){{return 'ok:pre:'+el.textContent.length;}}var pdt=new DataTransfer();pdt.setData('text/plain','{}');el.dispatchEvent(new ClipboardEvent('paste',{{clipboardData:pdt,bubbles:true,cancelable:true}}));return 'ok:pre-paste:'+el.textContent.length;}}var isLexical=el.getAttribute('data-lexical-editor')==='true'||Boolean(el.closest&&el.closest('[data-lexical-editor=\"true\"]'));if((el.classList&&el.classList.contains('public-DraftEditor-content'))||isLexical){{var r2=document.createRange();r2.selectNodeContents(el);r2.collapse(false);var s2=window.getSelection();if(s2){{s2.removeAllRanges();s2.addRange(r2);}}var dt=new DataTransfer();dt.setData('text/html','{}');dt.setData('text/plain','{}');el.dispatchEvent(new ClipboardEvent('paste',{{clipboardData:dt,bubbles:true,cancelable:true}}));return isLexical?'ok:lexical':'ok:draftjs';}}el.innerHTML='{}';el.dispatchEvent(new Event('input',{{bubbles:true}}));return 'ok:'+el.textContent.length;}})()",
                escape_js_single(&sel),
                escape_js_single(&val),
                escape_js_single(&val),
                escape_js_single(&val),
                escape_js_single(&html),
                escape_js_single(&plain_fallback),
                escape_js_single(&html),
            );
            let out = unzoo_eval(client, base, tab_id, &js).await?;
            if !out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
                return Err(format!("failed to fill editor '{sel}'"));
            }
            if has_platform_images {
                let paths = validate_upload_image_paths(&payload.images)?;
                let inserted =
                    insert_image_via_editor_control(client, base, tab_id, &sel, &paths, deadline)
                        .await?;
                return Ok(Some(format!(
                    "filled editor and inserted {inserted} image(s)"
                )));
            }
            Ok(out)
        }
        "set_codemirror_value" => {
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "CodeMirror container not found".to_string())?;
            let field_name = step.field.as_deref().unwrap_or("markdown");
            let mut val = resolve_payload_field(payload, field_name);
            if let Some(max_len) = step.max_length {
                val = val.chars().take(max_len).collect();
            }
            let js = format!(
                "(function(){{var el=document.querySelector('{}');if(!el)return null;var cm=el.CodeMirror||(el.closest&&el.closest('.CodeMirror')&&el.closest('.CodeMirror').CodeMirror);if(cm&&typeof cm.setValue==='function'){{cm.setValue('{}');return 'ok:cm5:'+cm.getValue().length;}}if(el.tagName==='TEXTAREA'){{var setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;el.focus();setter.call(el,'{}');el.dispatchEvent(new Event('input',{{bubbles:true}}));return 'ok:ta:'+el.value.length;}}return null;}})()",
                escape_js_single(&sel),
                escape_js_single(&val),
                escape_js_single(&val),
            );
            let out = unzoo_eval(client, base, tab_id, &js).await?;
            if out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
                Ok(out)
            } else {
                Err(format!("failed to set CodeMirror value on '{sel}'"))
            }
        }
        other => Err(format!("unsupported flow action '{other}'")),
    }
}

fn extract_tab_id(item: &serde_json::Value) -> Option<i64> {
    item.get("tab_id")
        .or_else(|| item.get("id"))
        .and_then(|v| v.as_i64())
}

fn extract_origin_tab_context(
    tabs: &[serde_json::Value],
    origin_tab_id: Option<i64>,
) -> (Option<i64>, Option<String>) {
    let Some(tid) = origin_tab_id else {
        return (None, None);
    };
    let Some(entry) = tabs.iter().find(|t| extract_tab_id(t) == Some(tid)) else {
        return (None, None);
    };
    let win_id = entry.get("window_id").and_then(|v| v.as_i64());
    let profile_path = entry
        .get("profile_path")
        .or_else(|| entry.get("profile_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    (win_id, profile_path)
}

async fn fetch_unzoo_tabs(
    client: &reqwest::Client,
    base: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let resp = unzoo_api_get(client, base, "/api/v1/tabs").await?;
    let arr = resp
        .get("data")
        .and_then(|d| d.get("tabs").and_then(|t| t.as_array()).or_else(|| d.as_array()))
        .ok_or_else(|| "Unzoo /api/v1/tabs returned unexpected payload".to_string())?;
    Ok(arr.clone())
}

fn select_new_allowed_tab(
    tabs: &[serde_json::Value],
    existing_ids: &[i64],
    origin_tab_id: Option<i64>,
    origin_window_id: Option<i64>,
    origin_profile_path: Option<&str>,
    allowed_domains: &[String],
) -> Option<(i64, String)> {
    let mut fallback: Option<(i64, String)> = None;
    for item in tabs.iter().rev() {
        let Some(tid) = extract_tab_id(item) else {
            continue;
        };
        if existing_ids.contains(&tid) || origin_tab_id == Some(tid) {
            continue;
        }
        if let Some(orig_win) = origin_window_id {
            if let Some(tab_win) = item.get("window_id").and_then(|v| v.as_i64()) {
                if tab_win != orig_win {
                    continue;
                }
            }
        }
        if let Some(orig_prof) = origin_profile_path {
            if let Some(tab_prof) = item
                .get("profile_path")
                .or_else(|| item.get("profile_id"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                if tab_prof != orig_prof {
                    continue;
                }
            }
        }
        let url = item
            .get("url")
            .and_then(|u| u.as_str())
            .unwrap_or("")
            .trim();
        if url.is_empty() {
            continue;
        }
        if super::plugin_host::validate_http_target(url, allowed_domains).is_err() {
            continue;
        }
        let is_direct_child = origin_tab_id.is_some()
            && item.get("opener_tab_id").and_then(|v| v.as_i64()) == origin_tab_id;
        if is_direct_child {
            return Some((tid, url.to_string()));
        }
        if fallback.is_none() {
            fallback = Some((tid, url.to_string()));
        }
    }
    fallback
}

async fn wait_for_new_allowed_tab(
    client: &reqwest::Client,
    base: &str,
    existing_ids: &[i64],
    origin_tab_id: Option<i64>,
    origin_window_id: Option<i64>,
    origin_profile_path: Option<&str>,
    allowed_domains: &[String],
    timeout_ms: u64,
    deadline: Instant,
) -> Option<(i64, String)> {
    let wait_until = (Instant::now() + Duration::from_millis(timeout_ms)).min(deadline);
    while Instant::now() < wait_until {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if Instant::now() >= wait_until {
            break;
        }
        if let Ok(tabs) = fetch_unzoo_tabs(client, base).await {
            if let Some(found) = select_new_allowed_tab(
                &tabs,
                existing_ids,
                origin_tab_id,
                origin_window_id,
                origin_profile_path,
                allowed_domains,
            ) {
                return Some(found);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_normalization_allows_localhost_and_requires_https_remotely() {
        assert_eq!(
            normalize_unzoo_endpoint(None).unwrap(),
            "http://127.0.0.1:9399"
        );
        assert_eq!(
            normalize_unzoo_endpoint(Some("http://127.0.0.1:9399/")).unwrap(),
            "http://127.0.0.1:9399"
        );
        assert!(normalize_unzoo_endpoint(Some("http://192.168.1.10:9399")).is_err());
        assert!(normalize_unzoo_endpoint(Some("https://unzoo.internal.example")).is_ok());
        assert!(normalize_unzoo_endpoint(Some("file:///etc/passwd")).is_err());
    }

    #[test]
    fn element_type_validator_blocks_js_injection() {
        assert_eq!(validate_element_type("button").unwrap(), "BUTTON");
        assert_eq!(validate_element_type("custom-btn").unwrap(), "CUSTOM-BTN");
        assert!(validate_element_type("' || alert(1) || '").is_err());
        assert!(validate_element_type("123").is_err());
        assert!(validate_element_type("").is_err());
    }

    #[test]
    fn draft_mode_skips_confirm_publish_steps_and_runs_draft_only_steps() {
        let publish_step = UnzooFlowStep {
            name: "publish".into(),
            action: "click_text".into(),
            selector: None,
            fallback_selectors: vec![],
            text: Some("发布".into()),
            fallback_texts: vec![],
            exclude_text: vec![],
            element_type: Some("button".into()),
            field: None,
            max_length: None,
            format: None,
            use_real_click: true,
            wait_after: 2000,
            timeout_ms: None,
            optional: false,
            confirm: true,
            draft_only: false,
            switch_to_new_tab: false,
            url: None,
        };
        let draft_step = UnzooFlowStep {
            name: "save_draft".into(),
            confirm: false,
            draft_only: true,
            ..publish_step.clone()
        };
        assert!(!should_execute_step(&publish_step, "draft"));
        assert!(should_execute_step(&draft_step, "draft"));
        assert!(should_execute_step(&publish_step, "publish"));
        assert!(!should_execute_step(&draft_step, "publish"));
    }

    #[test]
    fn html_paragraphs_and_js_escaping_handle_newlines_and_quotes() {
        let html = format_contenteditable_html("a & b\n\n<script>", "html_paragraphs");
        assert_eq!(html, "<p>a &amp; b</p><p><br></p><p>&lt;script&gt;</p>");
        let esc = escape_js_single("it's \"ok\"\nline2");
        assert_eq!(esc, "it\\'s \\\"ok\\\"\\nline2");
    }

    #[test]
    fn select_new_allowed_tab_enforces_domain_profile_and_window_isolation() {
        let tabs = vec![
            serde_json::json!({ "tab_id": 10, "window_id": 1, "profile_path": "/p/acctA", "url": "https://mp.weixin.qq.com/cgi-bin/home" }),
            serde_json::json!({ "tab_id": 11, "window_id": 1, "profile_path": "/p/acctA", "url": "https://evil.example.com/phish" }),
            serde_json::json!({ "tab_id": 12, "window_id": 2, "profile_path": "/p/acctB", "url": "https://mp.weixin.qq.com/cgi-bin/appmsg?t=other_acct" }),
            serde_json::json!({ "tab_id": 13, "window_id": 1, "profile_path": "/p/acctA", "opener_tab_id": 10, "url": "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2" }),
        ];
        let allowed = vec!["mp.weixin.qq.com".to_string()];
        // Picks same-profile, same-window child tab 13; ignores evil tab 11 & other-account tab 12.
        let picked = select_new_allowed_tab(&tabs, &[10], Some(10), Some(1), Some("/p/acctA"), &allowed);
        assert_eq!(
            picked,
            Some((
                13,
                "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2".into()
            ))
        );
        // Rejects other-profile tab 12 and evil tab 11 when tab 13 is not present.
        let blocked = select_new_allowed_tab(&tabs[..3], &[10], Some(10), Some(1), Some("/p/acctA"), &allowed);
        assert_eq!(blocked, None);
    }

    #[test]
    fn issue_989_post_login_renavigate_detects_dashboard_hash_query_and_keeps_publish_page() {
        let publish_url = "https://mp.toutiao.com/profile_v4/graphic/publish";
        // Redirected to creator home/dashboard after signing in -> must re-navigate.
        assert!(should_renavigate_after_login(
            "https://mp.toutiao.com/profile_v4/index",
            publish_url
        ));
        // Redirected to SSO/other host or empty URL -> must re-navigate.
        assert!(should_renavigate_after_login(
            "https://www.toutiao.com/",
            publish_url
        ));
        assert!(should_renavigate_after_login("", publish_url));
        // Already landed on the publish page (with or without query/trailing slash) -> no reload.
        assert!(!should_renavigate_after_login(
            "https://mp.toutiao.com/profile_v4/graphic/publish?from=login",
            publish_url
        ));
        assert!(!should_renavigate_after_login(
            "https://mp.toutiao.com/profile_v4/graphic/publish/",
            publish_url
        ));
        // Ghost SPA hash route: dashboard != editor -> must re-navigate; matching hash -> keep.
        let ghost_publish = "https://demo.ghost.io/ghost/#/editor/post";
        assert!(should_renavigate_after_login(
            "https://demo.ghost.io/ghost/#/dashboard",
            ghost_publish
        ));
        assert!(!should_renavigate_after_login(
            "https://demo.ghost.io/ghost/#/editor/post/123",
            ghost_publish
        ));
        // LinkedIn composer query param: missing shareActive -> must re-navigate; present -> keep.
        let li_publish = "https://www.linkedin.com/feed/?shareActive=true";
        assert!(should_renavigate_after_login(
            "https://www.linkedin.com/feed/",
            li_publish
        ));
        assert!(!should_renavigate_after_login(
            "https://www.linkedin.com/feed/?shareActive=true&trk=nav",
            li_publish
        ));
    }

    #[test]
    fn issue_1011_strips_local_img_tags_and_uses_trusted_upload_for_toutiao_images() {
        // Toutiao ProseMirror drops local `<img src>` paths; only remote/data
        // images stay in the HTML body, while local images are uploaded via
        // the editor's image control with a trusted Blink file injection.
        let html = r#"<h1>Title</h1><p>a</p><img alt="local" src="./assets/photo.png"><p>b</p><img src="https://cdn.example.com/ok.png"><img src='data:image/png;base64,AAA'><p>c</p><img src="C:\notes\Chinese 图.jpg">"#;
        let (stripped, removed) = strip_local_img_tags(html);
        assert_eq!(removed, 2, "local img tags should be stripped: {stripped}");
        assert!(!stripped.contains("./assets/photo.png"));
        assert!(!stripped.contains("Chinese"));
        assert!(stripped.contains("https://cdn.example.com/ok.png"));
        assert!(stripped.contains("data:image/png;base64,AAA"));
        assert!(stripped.contains("<p>c</p>"));
        // A tag containing `img` as a prefix must not be treated as `<img>`.
        let (other, removed_other) =
            strip_local_img_tags(r#"<image href="x"/><imgx src="local.png">"#);
        assert_eq!(removed_other, 0);
        assert_eq!(other, r#"<image href="x"/><imgx src="local.png">"#);
        assert!(
            html_tag_attr(r#"<img alt="x" src="./a.png" />"#, "src").as_deref()
                == Some("./a.png")
        );

        // Trusted upload payload shape: single image uses file_path, multiple use
        // file_paths, and tab_id is passed as a string for Unzoo MCP tools.
        let one = build_trusted_upload_args(
            "input[type='file']",
            &[PathBuf::from("/tmp/a.png")],
            Some(7),
        );
        assert_eq!(one["selector"], "input[type='file']");
        assert_eq!(one["file_path"], "/tmp/a.png");
        assert_eq!(one["tab_id"], "7");
        assert!(one.get("file_paths").is_none());
        let many = build_trusted_upload_args(
            "input[type='file']",
            &[PathBuf::from("/tmp/a.png"), PathBuf::from("/tmp/b.png")],
            None,
        );
        assert_eq!(
            many["file_paths"],
            serde_json::json!(["/tmp/a.png", "/tmp/b.png"])
        );
        assert!(many.get("file_path").is_none());
    }
}
