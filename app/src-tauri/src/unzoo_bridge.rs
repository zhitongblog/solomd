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

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const DEFAULT_UNZOO_ENDPOINT: &str = "http://127.0.0.1:9399";
const UNZOO_CLIENT_SLUG: &str = "solomd";
const STATUS_TIMEOUT_SECS: u64 = 4;
const UNZOO_LAUNCH_COOLDOWN_SECS: u64 = 10;
const MAX_UPLOAD_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FLOW_STEPS: usize = 64;
const MAX_FLOW_DEADLINE_SECS: u64 = 240;

#[derive(Debug, Clone)]
struct LastActiveProfileEntry {
    aliases: HashSet<String>,
    instance_fingerprint: Option<String>,
}

static UNZOO_LAUNCH_GUARD: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
static UNZOO_LAST_ACTIVE_PROFILE: OnceLock<Mutex<HashMap<String, LastActiveProfileEntry>>> =
    OnceLock::new();
static UNZOO_ENDPOINT_LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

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
    Ok(parsed.as_str().trim_end_matches('/').to_string())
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
            clear_last_active_profile(&base);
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
    let connected = is_unzoo_status_connected(&status_val);
    if !connected {
        clear_last_active_profile(&base);
    } else {
        reconcile_last_active_profile_with_status(&base, Some(data));
    }

    let (profiles_res, plugins_res) = tokio::join!(
        unzoo_api_get(&client, &base, "/api/v1/profiles"),
        unzoo_api_get(&client, &base, "/api/v1/plugins"),
    );

    let mut profiles = Vec::new();
    if let Ok(pv) = profiles_res {
        for item in extract_profiles_array(&pv) {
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
pub async fn unzoo_launch(app: AppHandle, endpoint: Option<String>) -> Result<String, String> {
    if super::app_build::IS_APP_STORE {
        return super::app_build::app_store_disabled();
    }
    super::ai_keystore::prime_config_dir(&app);
    let base = normalize_unzoo_endpoint(endpoint.as_deref())?;
    let exe = detect_unzoo_executable()
        .ok_or_else(|| "Unzoo Browser is not installed on this machine".to_string())?;

    // Reuse an already-running Unzoo Browser instance instead of spawning a duplicate
    // OS process / taskbar window (#1012).
    if let Ok(client) = build_unzoo_client(STATUS_TIMEOUT_SECS) {
        if let Ok(status_val) = unzoo_api_get(&client, &base, "/api/v1/status").await {
            if is_unzoo_status_connected(&status_val) {
                let data = status_val.get("data").unwrap_or(&status_val);
                reconcile_last_active_profile_with_status(&base, Some(data));
                return Ok(exe);
            }
        }
    }

    // Previous browser instance is not connected — clear any cached profile from a
    // prior session before launching a fresh Unzoo Browser process (default profile).
    clear_last_active_profile(&base);

    // Debounce concurrent / rapid duplicate launches while Unzoo is cold-starting.
    if !acquire_launch_cooldown(&base, Duration::from_secs(UNZOO_LAUNCH_COOLDOWN_SECS)) {
        return Ok(exe);
    }

    let spawn_res = {
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg("-a")
                .arg(&exe)
                .spawn()
        }
        #[cfg(not(target_os = "macos"))]
        {
            std::process::Command::new(&exe).spawn()
        }
    };
    if let Err(e) = spawn_res {
        release_launch_cooldown(&base);
        return Err(format!("failed to launch Unzoo Browser: {e}"));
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
    mut input: serde_json::Value,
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

    // #1012 — Serialize profile reuse / tab switch + plugin execution per endpoint so
    // concurrent plugin/flow publishes cannot hijack each other's focused account window
    // or spawn duplicate profile windows.
    let endpoint_guard = acquire_unzoo_endpoint_lock(&base).await;
    let requested_profile = input
        .get("profile_path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let mut launched_profile_for_cache: Option<(String, Vec<serde_json::Value>, Option<String>)> =
        None;
    if let Some(ref req_profile) = requested_profile {
        let prep = prepare_unzoo_profile_reuse_locked(
            &client,
            &base,
            req_profile,
            false,
            &endpoint_guard,
        )
        .await;
        if !prep.plan.should_launch_profile {
            if let Some(obj) = input.as_object_mut() {
                obj.insert(
                    "profile_path".into(),
                    serde_json::Value::String(String::new()),
                );
            }
        } else {
            launched_profile_for_cache = Some((
                req_profile.clone(),
                prep.profiles,
                prep.instance_fingerprint,
            ));
        }
    }

    let resp = match unzoo_api_post(
        &client,
        &base,
        &format!("/api/v1/plugins/{unzoo_plugin_id}/run"),
        serde_json::json!({ "input": input }),
    )
    .await
    {
        Ok(v) => v,
        Err(err) => {
            clear_last_active_profile(&base);
            return Err(err);
        }
    };

    let ok = resp
        .get("success")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let data = resp.get("data").cloned();
    let plugin_opened_page = data
        .as_ref()
        .and_then(|d| d.get("url").or_else(|| d.get("draft_url")))
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if ok || plugin_opened_page {
        if let Some((ref req_profile, ref profiles_vec, ref pre_fp)) = launched_profile_for_cache {
            let post_fp = probe_status_instance_fingerprint(&base)
                .await
                .or_else(|| pre_fp.clone());
            set_last_active_profile(&base, req_profile, profiles_vec, post_fp.as_deref());
        }
    }
    drop(endpoint_guard);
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

    // 1 & 2. Serialize profile preparation + tab creation per endpoint so concurrent
    // publishes neither launch duplicate profile windows nor interleave tab switches
    // across accounts (#1012).
    let tab_resp = {
        let endpoint_guard = acquire_unzoo_endpoint_lock(&base).await;
        if let Some(ref profile_path) = payload.profile_path {
            let trimmed = profile_path.trim();
            if !trimmed.is_empty() {
                let prep = prepare_unzoo_profile_reuse_locked(
                    &client,
                    &base,
                    trimmed,
                    true,
                    &endpoint_guard,
                )
                .await;
                if let Some(err) = prep.launch_error {
                    return Err(err);
                }
                if prep.launched_now {
                    tokio::time::sleep(Duration::from_millis(800)).await;
                }
            }
        }

        // Open a fresh tab at the platform publish URL inside the single Unzoo instance.
        unzoo_api_post(
            &client,
            &base,
            "/api/v1/tabs/create",
            serde_json::json!({ "url": effective_publish_url }),
        )
        .await
    };
    let tab_resp = match tab_resp {
        Ok(v) => {
            if v.get("success").and_then(|b| b.as_bool()) == Some(false) {
                clear_last_active_profile(&base);
            }
            v
        }
        Err(err) => {
            clear_last_active_profile(&base);
            return Err(err);
        }
    };
    let mut tab_id = tab_resp
        .get("data")
        .and_then(extract_tab_id)
        .or_else(|| extract_tab_id(&tab_resp));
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
            let sel = find_first_selector(client, base, tab_id, step)
                .await?
                .ok_or_else(|| "file input selector not found".to_string())?;

            unzoo_eval(client, base, tab_id, "window.__solomd_dt = new DataTransfer();").await?;
            let upload_res: Result<Option<String>, String> = async {
                let mut count = 0usize;
                for img_path in &payload.images {
                    let canonical = super::plugin_host::validate_upload_media_path(
                        Path::new(img_path),
                        MAX_UPLOAD_IMAGE_BYTES,
                    )?;
                    let bytes = std::fs::read(&canonical)
                        .map_err(|e| format!("read image '{img_path}': {e}"))?;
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
                    if unzoo_eval(client, base, tab_id, &add_js).await?.as_deref() == Some("ok") {
                        count += 1;
                    }
                }
                let assign_js = format!(
                    "(function(){{var inp=document.querySelector('{}');if(!inp)return null;inp.files=window.__solomd_dt.files;inp.dispatchEvent(new Event('change',{{bubbles:true}}));var n=inp.files.length;delete window.__solomd_dt;return 'ok:'+n;}})()",
                    escape_js_single(&sel)
                );
                let out = unzoo_eval(client, base, tab_id, &assign_js).await?;
                if out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
                    Ok(Some(format!("uploaded {count} image(s)")))
                } else {
                    Err("failed to attach files to input".into())
                }
            }
            .await;
            if upload_res.is_err() {
                let _ = unzoo_eval(client, base, tab_id, "delete window.__solomd_dt;").await;
            }
            upload_res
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
            let html = format_contenteditable_html(&val, fmt);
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
            if out.as_deref().map(|s| s.starts_with("ok:")).unwrap_or(false) {
                Ok(out)
            } else {
                Err(format!("failed to fill editor '{sel}'"))
            }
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

fn is_unzoo_status_connected(status_val: &serde_json::Value) -> bool {
    if status_val.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return false;
    }
    let data = status_val.get("data").unwrap_or(status_val);
    data.get("browser_connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

fn extract_profiles_array(pv: &serde_json::Value) -> Vec<serde_json::Value> {
    pv.get("data")
        .and_then(|d| {
            d.as_array()
                .or_else(|| d.get("profiles").and_then(|x| x.as_array()))
        })
        .or_else(|| pv.get("profiles").and_then(|x| x.as_array()))
        .or_else(|| pv.as_array())
        .cloned()
        .unwrap_or_default()
}

fn try_acquire_launch_slot(
    guard_map: &mut HashMap<String, Instant>,
    key: &str,
    now: Instant,
    cooldown: Duration,
) -> bool {
    if let Some(prev) = guard_map.get(key) {
        if now.saturating_duration_since(*prev) < cooldown {
            return false;
        }
    }
    guard_map.insert(key.to_string(), now);
    true
}

fn acquire_launch_cooldown(endpoint: &str, cooldown: Duration) -> bool {
    let lock = UNZOO_LAUNCH_GUARD.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut map) = lock.lock() else {
        return true;
    };
    try_acquire_launch_slot(&mut map, endpoint, Instant::now(), cooldown)
}

fn release_launch_cooldown(endpoint: &str) {
    let lock = UNZOO_LAUNCH_GUARD.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut map) = lock.lock() {
        map.remove(endpoint);
    }
}

fn normalize_profile_key(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    let stripped = replaced.strip_prefix("//?/").unwrap_or(&replaced);
    let mut collapsed = String::with_capacity(stripped.len());
    let mut prev_slash = false;
    for ch in stripped.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    collapsed.trim_end_matches('/').to_ascii_lowercase()
}

fn collect_profile_aliases(
    requested: &str,
    profiles: &[serde_json::Value],
) -> (HashSet<String>, Option<usize>) {
    let mut aliases = HashSet::new();
    let req_norm = normalize_profile_key(requested);
    if req_norm.is_empty() {
        return (aliases, None);
    }
    aliases.insert(req_norm.clone());

    let mut matched_idx = None;
    for (idx, item) in profiles.iter().enumerate() {
        let candidates = [
            item.get("path"),
            item.get("profile_path"),
            item.get("profile_id"),
            item.get("id"),
            item.get("name"),
            item.get("display_name"),
        ];
        let mut item_keys = Vec::new();
        for val in candidates.into_iter().flatten() {
            if let Some(s) = val.as_str() {
                let norm = normalize_profile_key(s);
                if !norm.is_empty() {
                    item_keys.push(norm);
                }
            }
        }
        if item_keys.iter().any(|k| k == &req_norm) {
            matched_idx = Some(idx);
            for k in item_keys {
                aliases.insert(k);
            }
            break;
        }
    }
    (aliases, matched_idx)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProfileRunningState {
    Running,
    Stopped,
    Unknown,
}

fn detect_profile_running_state(entry: &serde_json::Value) -> ProfileRunningState {
    for key in ["running", "is_running"] {
        if let Some(b) = entry.get(key).and_then(|v| v.as_bool()) {
            return if b {
                ProfileRunningState::Running
            } else {
                ProfileRunningState::Stopped
            };
        }
    }
    for key in ["status", "state"] {
        if let Some(s) = entry.get(key).and_then(|v| v.as_str()) {
            let lower = s.trim().to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "running" | "open" | "opened" | "connected" | "launched"
            ) {
                return ProfileRunningState::Running;
            }
            if matches!(
                lower.as_str(),
                "stopped" | "closed" | "idle" | "inactive" | "offline"
            ) {
                return ProfileRunningState::Stopped;
            }
        }
    }
    for key in [
        "pid",
        "browser_pid",
        "window_count",
        "tab_count",
        "open_tabs",
    ] {
        if let Some(n) = entry.get(key).and_then(|v| v.as_i64()) {
            return if n > 0 {
                ProfileRunningState::Running
            } else {
                ProfileRunningState::Stopped
            };
        }
    }
    ProfileRunningState::Unknown
}

fn extract_window_key(tab: &serde_json::Value) -> Option<String> {
    for key in ["window_id", "windowId"] {
        if let Some(v) = tab.get(key) {
            if let Some(n) = v.as_i64() {
                return Some(n.to_string());
            }
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn push_profile_value_keys(val: &serde_json::Value, out: &mut Vec<String>) {
    if let Some(s) = val.as_str() {
        let norm = normalize_profile_key(s);
        if !norm.is_empty() {
            out.push(norm);
        }
    } else if let Some(obj) = val.as_object() {
        for sub in ["path", "profile_path", "profile_id", "id", "name"] {
            if let Some(s) = obj.get(sub).and_then(|v| v.as_str()) {
                let norm = normalize_profile_key(s);
                if !norm.is_empty() {
                    out.push(norm);
                }
            }
        }
    }
}

fn extract_tab_profile_keys(tab: &serde_json::Value) -> Vec<String> {
    let mut out = Vec::new();
    for key in ["profile_path", "profile_id", "profile"] {
        if let Some(val) = tab.get(key) {
            push_profile_value_keys(val, &mut out);
        }
    }
    out
}

fn extract_status_profile_keys(status_data: Option<&serde_json::Value>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(data) = status_data else {
        return out;
    };
    if !data
        .get("browser_connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
    {
        return out;
    }
    for key in [
        "profile_path",
        "profile_id",
        "active_profile",
        "current_profile",
        "active_profile_path",
        "active_profile_id",
    ] {
        if let Some(val) = data.get(key) {
            push_profile_value_keys(val, &mut out);
        }
    }
    out
}

fn extract_status_instance_fingerprint(status_data: Option<&serde_json::Value>) -> Option<String> {
    let data = status_data?;
    let mut parts = Vec::new();
    for key in [
        "instance_id",
        "session_id",
        "browser_pid",
        "pid",
        "started_at",
        "start_time",
        "launch_time",
    ] {
        if let Some(v) = data.get(key) {
            if let Some(n) = v.as_i64() {
                parts.push(format!("{key}={n}"));
            } else if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(format!("{key}={s}"));
            }
        }
    }
    (!parts.is_empty()).then(|| parts.join(";"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProfileReusePlan {
    should_launch_profile: bool,
    focus_tab_id: Option<i64>,
    needs_tab_switch: bool,
}

impl ProfileReusePlan {
    const fn reuse(focus_tab_id: Option<i64>, needs_tab_switch: bool) -> Self {
        Self {
            should_launch_profile: false,
            focus_tab_id,
            needs_tab_switch,
        }
    }
    const fn launch() -> Self {
        Self {
            should_launch_profile: true,
            focus_tab_id: None,
            needs_tab_switch: false,
        }
    }
}

fn decide_profile_reuse(
    requested_profile: Option<&str>,
    tabs_opt: Option<&[serde_json::Value]>,
    profiles: &[serde_json::Value],
    status_data: Option<&serde_json::Value>,
    last_active_profile: &HashSet<String>,
) -> ProfileReusePlan {
    let Some(requested) = requested_profile.map(str::trim).filter(|s| !s.is_empty()) else {
        return ProfileReusePlan::reuse(None, false);
    };

    let (aliases, matched_profile_idx) = collect_profile_aliases(requested, profiles);
    let tabs = tabs_opt.unwrap_or(&[]);
    let matched_state = matched_profile_idx
        .and_then(|i| profiles.get(i))
        .map(detect_profile_running_state)
        .unwrap_or(ProfileRunningState::Unknown);
    let other_profile_running = profiles.iter().enumerate().any(|(i, p)| {
        Some(i) != matched_profile_idx
            && detect_profile_running_state(p) == ProfileRunningState::Running
    });

    // 1. Check live open tabs for a direct profile match.
    let mut matched_tab: Option<&serde_json::Value> = None;
    let mut any_tab_has_profile_meta = false;
    let mut any_other_profile_tab = false;
    let mut any_untagged_tab = false;
    let mut distinct_windows: HashSet<String> = HashSet::new();

    for tab in tabs {
        if let Some(wk) = extract_window_key(tab) {
            distinct_windows.insert(wk);
        }
        let tab_keys = extract_tab_profile_keys(tab);
        if !tab_keys.is_empty() {
            any_tab_has_profile_meta = true;
            if tab_keys.iter().any(|k| aliases.contains(k)) {
                let is_active = tab.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
                let has_tid = extract_tab_id(tab).is_some();
                let should_replace = match matched_tab {
                    None => true,
                    Some(prev) => {
                        let prev_has_tid = extract_tab_id(prev).is_some();
                        let prev_active = prev
                            .get("active")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        (has_tid && !prev_has_tid)
                            || (has_tid == prev_has_tid && is_active && !prev_active)
                    }
                };
                if should_replace {
                    matched_tab = Some(tab);
                }
            } else {
                any_other_profile_tab = true;
            }
        } else {
            any_untagged_tab = true;
        }
    }

    if let Some(tab) = matched_tab {
        let tid = extract_tab_id(tab);
        let needs_isolation_switch = distinct_windows.len() > 1
            || any_other_profile_tab
            || any_untagged_tab
            || other_profile_running;
        if needs_isolation_switch {
            // Multiple windows/profiles are open: require an integer tab_id to focus
            // the target profile window; otherwise fall back to launching/targeting it.
            return if tid.is_some() {
                ProfileReusePlan::reuse(tid, true)
            } else {
                ProfileReusePlan::launch()
            };
        }
        return ProfileReusePlan::reuse(tid, false);
    }

    // 2. Respect explicit `Stopped` state from `/api/v1/profiles` before consulting
    // `/api/v1/status` or caches.
    if matched_state == ProfileRunningState::Stopped {
        return ProfileReusePlan::launch();
    }

    let browser_has_live_instance = match tabs_opt {
        Some(t) => !t.is_empty(),
        None => status_data
            .map(|d| {
                d.get("browser_connected")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true)
            })
            .unwrap_or(false),
    };

    let status_profile_keys = extract_status_profile_keys(status_data);
    let status_matches_target = status_profile_keys.iter().any(|k| aliases.contains(k));
    let status_reports_other_profile = !status_profile_keys.is_empty() && !status_matches_target;
    let matches_last_active =
        !status_reports_other_profile && aliases.iter().any(|a| last_active_profile.contains(a));
    let single_window_context = !other_profile_running && distinct_windows.len() <= 1;

    // 3. `/api/v1/status` profile match — only when tabs did not prove another profile
    // is active, the browser has a live instance, and multi-profile isolation is not at risk.
    if status_matches_target
        && browser_has_live_instance
        && !any_tab_has_profile_meta
        && (single_window_context || matches_last_active)
    {
        return ProfileReusePlan::reuse(None, false);
    }

    // 4. Explicit `Running` state from `/api/v1/profiles` when tabs do not contradict it.
    let tabs_not_explicitly_empty = tabs_opt.map(|t| !t.is_empty()).unwrap_or(true);
    if matched_state == ProfileRunningState::Running
        && tabs_not_explicitly_empty
        && !any_tab_has_profile_meta
        && !status_reports_other_profile
        && (single_window_context || matches_last_active)
    {
        return ProfileReusePlan::reuse(None, false);
    }

    // 5. Fallback for minimal Unzoo API (tabs lack profile metadata): reuse existing
    // instance when this is the sole configured profile or the verified last active one.
    if browser_has_live_instance
        && !any_tab_has_profile_meta
        && !status_reports_other_profile
        && ((profiles.len() == 1 && matched_profile_idx.is_some()) || matches_last_active)
    {
        return ProfileReusePlan::reuse(None, false);
    }

    ProfileReusePlan::launch()
}

async fn acquire_unzoo_endpoint_lock(endpoint: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let endpoint_lock = {
        let map_lock = UNZOO_ENDPOINT_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
        match map_lock.lock() {
            Ok(mut map) => map
                .entry(endpoint.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone(),
            Err(_) => Arc::new(tokio::sync::Mutex::new(())),
        }
    };
    endpoint_lock.lock_owned().await
}

fn get_last_active_profile(endpoint: &str) -> HashSet<String> {
    UNZOO_LAST_ACTIVE_PROFILE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|map| map.get(endpoint).map(|e| e.aliases.clone()))
        .unwrap_or_default()
}

fn clear_last_active_profile(endpoint: &str) {
    if let Ok(mut map) = UNZOO_LAST_ACTIVE_PROFILE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    {
        map.remove(endpoint);
    }
}

fn set_last_active_profile(
    endpoint: &str,
    requested: &str,
    profiles: &[serde_json::Value],
    instance_fingerprint: Option<&str>,
) {
    let (aliases, _) = collect_profile_aliases(requested, profiles);
    if aliases.is_empty() {
        return;
    }
    if let Ok(mut map) = UNZOO_LAST_ACTIVE_PROFILE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    {
        map.insert(
            endpoint.to_string(),
            LastActiveProfileEntry {
                aliases,
                instance_fingerprint: instance_fingerprint.map(|s| s.to_string()),
            },
        );
    }
}

fn reconcile_last_active_profile_with_status(
    endpoint: &str,
    status_data: Option<&serde_json::Value>,
) {
    let current_fp = extract_status_instance_fingerprint(status_data);
    let status_keys = extract_status_profile_keys(status_data);
    let Ok(mut map) = UNZOO_LAST_ACTIVE_PROFILE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    else {
        return;
    };
    let should_remove = map.get(endpoint).is_some_and(|entry| {
        let fp_mismatch = current_fp
            .as_deref()
            .is_some_and(|cur| entry.instance_fingerprint.as_deref() != Some(cur));
        let profile_mismatch =
            !status_keys.is_empty() && !status_keys.iter().any(|k| entry.aliases.contains(k));
        fp_mismatch || profile_mismatch
    });
    if should_remove {
        map.remove(endpoint);
    }
}

async fn probe_status_instance_fingerprint(base: &str) -> Option<String> {
    let client = build_unzoo_client(STATUS_TIMEOUT_SECS).ok()?;
    let status_val = unzoo_api_get(&client, base, "/api/v1/status").await.ok()?;
    if !is_unzoo_status_connected(&status_val) {
        return None;
    }
    extract_status_instance_fingerprint(Some(status_val.get("data").unwrap_or(&status_val)))
}

struct PreparedProfileReuse {
    plan: ProfileReusePlan,
    profiles: Vec<serde_json::Value>,
    launched_now: bool,
    instance_fingerprint: Option<String>,
    launch_error: Option<String>,
}

async fn fetch_unzoo_profiles(
    client: &reqwest::Client,
    base: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let pv = unzoo_api_get(client, base, "/api/v1/profiles").await?;
    Ok(extract_profiles_array(&pv))
}

#[cfg(test)]
async fn prepare_unzoo_profile_reuse(
    launch_client: &reqwest::Client,
    base: &str,
    requested_profile: &str,
    launch_if_needed: bool,
) -> PreparedProfileReuse {
    let endpoint_guard = acquire_unzoo_endpoint_lock(base).await;
    prepare_unzoo_profile_reuse_locked(
        launch_client,
        base,
        requested_profile,
        launch_if_needed,
        &endpoint_guard,
    )
    .await
}

async fn prepare_unzoo_profile_reuse_locked(
    launch_client: &reqwest::Client,
    base: &str,
    requested_profile: &str,
    launch_if_needed: bool,
    _endpoint_guard: &tokio::sync::OwnedMutexGuard<()>,
) -> PreparedProfileReuse {
    let Ok(probe_client) = build_unzoo_client(STATUS_TIMEOUT_SECS) else {
        clear_last_active_profile(base);
        return PreparedProfileReuse {
            plan: ProfileReusePlan::launch(),
            profiles: Vec::new(),
            launched_now: false,
            instance_fingerprint: None,
            launch_error: None,
        };
    };

    let (tabs_res, profiles_res, status_res) = tokio::join!(
        fetch_unzoo_tabs(&probe_client, base),
        fetch_unzoo_profiles(&probe_client, base),
        unzoo_api_get(&probe_client, base, "/api/v1/status"),
    );

    let status_explicitly_disconnected = status_res
        .as_ref()
        .ok()
        .is_some_and(|v| !is_unzoo_status_connected(v));
    let status_connected = status_res
        .as_ref()
        .ok()
        .is_some_and(is_unzoo_status_connected);
    let status_data = status_res
        .as_ref()
        .ok()
        .filter(|v| is_unzoo_status_connected(v))
        .map(|v| v.get("data").unwrap_or(v));
    let instance_fingerprint = extract_status_instance_fingerprint(status_data);

    let tabs_empty_or_failed = tabs_res.as_ref().map(|t| t.is_empty()).unwrap_or(true);
    if !status_connected || tabs_empty_or_failed {
        clear_last_active_profile(base);
    } else {
        reconcile_last_active_profile_with_status(base, status_data);
    }

    let tabs_opt = tabs_res.as_deref().ok();
    let profiles = profiles_res.unwrap_or_default();
    let last_active = get_last_active_profile(base);

    let mut plan = if status_explicitly_disconnected {
        ProfileReusePlan::launch()
    } else {
        decide_profile_reuse(
            Some(requested_profile),
            tabs_opt,
            &profiles,
            status_data,
            &last_active,
        )
    };

    // Verify `/api/v1/tabs/switch` succeeded; on error or `success == false`, fall back
    // to launching/targeting the requested profile to preserve multi-account isolation.
    if !plan.should_launch_profile && plan.needs_tab_switch {
        let switched = match plan.focus_tab_id {
            Some(focus_tid) => match unzoo_api_post(
                &probe_client,
                base,
                "/api/v1/tabs/switch",
                serde_json::json!({ "tab_id": focus_tid }),
            )
            .await
            {
                Ok(resp) => resp.get("success").and_then(|v| v.as_bool()) != Some(false),
                Err(_) => false,
            },
            None => false,
        };
        if !switched {
            plan = ProfileReusePlan::launch();
        }
    }

    let mut launched_now = false;
    let mut launch_error = None;
    if plan.should_launch_profile {
        // Clear any prior cached account before launching/switching profiles so a partial
        // or failed switch never leaves the previous account cached as active.
        clear_last_active_profile(base);
        if launch_if_needed {
            match unzoo_api_post(
                launch_client,
                base,
                "/api/v1/profiles/launch",
                serde_json::json!({ "profile_path": requested_profile }),
            )
            .await
            {
                Ok(resp) if resp.get("success").and_then(|v| v.as_bool()) != Some(false) => {
                    let post_fp = probe_status_instance_fingerprint(base)
                        .await
                        .or_else(|| instance_fingerprint.clone());
                    set_last_active_profile(base, requested_profile, &profiles, post_fp.as_deref());
                    launched_now = true;
                }
                Ok(resp) => {
                    let msg = resp
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unzoo rejected profile launch");
                    launch_error = Some(format!(
                        "failed to launch Unzoo profile '{requested_profile}': {msg}"
                    ));
                }
                Err(err) => {
                    launch_error = Some(format!(
                        "failed to launch Unzoo profile '{requested_profile}': {err}"
                    ));
                }
            }
        }
    } else if status_connected {
        set_last_active_profile(
            base,
            requested_profile,
            &profiles,
            instance_fingerprint.as_deref(),
        );
    }

    PreparedProfileReuse {
        plan,
        profiles,
        launched_now,
        instance_fingerprint,
        launch_error,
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
        .and_then(|d| {
            d.get("tabs")
                .and_then(|t| t.as_array())
                .or_else(|| d.as_array())
        })
        .or_else(|| resp.get("tabs").and_then(|t| t.as_array()))
        .or_else(|| resp.as_array())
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
    fn issue_1012_decide_profile_reuse_reuses_single_instance_and_opens_tabs_instead_of_relaunching(
    ) {
        use serde_json::json;
        let empty = HashSet::new();
        let win_def = r"C:\Users\Alice\AppData\Local\Unzoo\Default";
        let single = vec![json!({ "profile_id": "default", "name": "Default", "path": win_def })];
        let two = vec![
            json!({ "profile_id": "acctA", "path": "/p/acctA" }),
            json!({ "profile_id": "acctB", "path": "/p/acctB" }),
        ];
        let min_tabs = vec![json!({ "tab_id": 7, "url": "https://zhihu.com" })];
        let only_a = vec![json!({
            "tab_id": 10, "window_id": 1, "active": true, "profile_id": "acctA"
        })];
        let mut cached_b = HashSet::new();
        cached_b.insert(normalize_profile_key("/p/acctB"));
        let plan = |r, t, p, s, c| decide_profile_reuse(r, t, p, s, c);
        let launch = |r, t, p, s, c| decide_profile_reuse(r, t, p, s, c).should_launch_profile;

        // 1. Default (no explicit profile) never launches; Windows path normalizes & matches open tab.
        assert!(!launch(None, Some(&[]), &single, None, &empty));
        let win_tabs = vec![json!({
            "tab_id": 42, "window_id": 1, "active": true,
            "profile_path": "c:/users/alice/appdata/local/unzoo/default/"
        })];
        assert_eq!(
            plan(Some(win_def), Some(&win_tabs), &single, None, &empty),
            ProfileReusePlan::reuse(Some(42), false)
        );

        // 2. Multi-window focuses target profile tab; missing target profile launches once.
        let multi = vec![
            json!({ "tab_id": 10, "window_id": 1, "active": true, "profile_id": "acctA" }),
            json!({ "tab_id": 20, "window_id": 2, "active": true, "profile_id": "acctB" }),
        ];
        assert_eq!(
            plan(Some("/p/acctB"), Some(&multi), &two, None, &empty),
            ProfileReusePlan::reuse(Some(20), true)
        );
        assert!(launch(Some("/p/acctB"), Some(&only_a), &two, None, &empty));

        // 3. Minimal API (untagged tabs): single profile reuses; 2 profiles launch once then reuse via cache.
        assert!(!launch(
            Some(win_def),
            Some(&min_tabs),
            &single,
            None,
            &empty
        ));
        assert!(launch(
            Some("/p/acctB"),
            Some(&min_tabs),
            &two,
            None,
            &empty
        ));
        assert!(!launch(
            Some("acctB"),
            Some(&min_tabs),
            &two,
            None,
            &cached_b
        ));

        // 4. Stopped overrides cache & status default path; running reuses when tabs unavailable.
        let stopped = vec![json!({
            "profile_id": "acctB", "path": "/p/acctB", "running": false
        })];
        let running = vec![json!({
            "profile_id": "acctB", "path": "/p/acctB", "status": "running"
        })];
        let st_b = json!({ "browser_connected": true, "profile_path": "/p/acctB" });
        assert!(launch(
            Some("/p/acctB"),
            Some(&min_tabs),
            &stopped,
            Some(&st_b),
            &cached_b
        ));
        assert!(!launch(Some("/p/acctB"), None, &running, None, &empty));

        // 5. Multi-account isolation: both running + untagged tabs, even with default status path, must target acctA.
        let both = vec![
            json!({ "profile_id": "acctA", "path": "/p/acctA", "running": true }),
            json!({ "profile_id": "acctB", "path": "/p/acctB", "running": true }),
        ];
        let st_a = json!({ "browser_connected": true, "profile_path": "/p/acctA" });
        assert!(launch(
            Some("/p/acctA"),
            Some(&min_tabs),
            &both,
            Some(&st_a),
            &cached_b
        ));

        // 6. Empty /profiles or unlisted custom profile must not be treated as sole running profile.
        assert!(launch(Some("/p/acctB"), Some(&min_tabs), &[], None, &empty));
        assert!(launch(
            Some("/p/unlisted"),
            Some(&min_tabs),
            &single,
            None,
            &empty
        ));

        // 7. Verbatim \\?\ prefix & no window_id triggers tab switch; missing integer tab_id falls back to launch.
        let no_wid = vec![
            json!({ "tab_id": 10, "active": true, "profile": { "id": "acctA" } }),
            json!({ "tab_id": 20, "active": true, "profile_path": r"\\?\C:\Users\Alice\AppData\Local\Unzoo\Default" }),
        ];
        assert_eq!(
            plan(Some(win_def), Some(&no_wid), &single, None, &empty),
            ProfileReusePlan::reuse(Some(20), true)
        );
        let no_tid = vec![
            json!({ "tab_id": 10, "window_id": 1, "active": true, "profile_id": "acctA" }),
            json!({ "window_id": 2, "active": true, "profile_id": "acctB" }),
        ];
        assert_eq!(
            plan(Some("/p/acctB"), Some(&no_tid), &two, None, &empty),
            ProfileReusePlan::launch()
        );

        // 8. /status match does not override other-profile tabs, empty tabs, or conflicting active_profile.
        assert!(launch(
            Some("/p/acctB"),
            Some(&only_a),
            &two,
            Some(&st_b),
            &cached_b
        ));
        assert!(launch(
            Some("/p/acctB"),
            Some(&[]),
            &two,
            Some(&st_b),
            &cached_b
        ));
        let st_other = json!({ "browser_connected": true, "active_profile": "/p/acctA" });
        assert!(launch(
            Some("/p/acctB"),
            Some(&min_tabs),
            &two,
            Some(&st_other),
            &cached_b
        ));

        // 9. Status {"success": false} reports disconnected; endpoint normalizes casing.
        assert!(!is_unzoo_status_connected(
            &json!({ "success": false, "error": "down" })
        ));
        assert!(is_unzoo_status_connected(&json!({
            "success": true, "data": { "browser_connected": true }
        })));
        let norm = normalize_unzoo_endpoint(Some("HTTP://LOCALHOST:9399/")).unwrap();
        assert_eq!(norm, "http://localhost:9399");
    }

    #[test]
    fn issue_1012_launch_cooldown_prevents_duplicate_process_spawns() {
        let mut g = HashMap::new();
        let (t0, cd, ep) = (
            Instant::now(),
            Duration::from_secs(5),
            "http://127.0.0.1:9399",
        );
        assert!(try_acquire_launch_slot(&mut g, ep, t0, cd));
        assert!(!try_acquire_launch_slot(
            &mut g,
            ep,
            t0 + Duration::from_secs(2),
            cd
        ));
        assert!(try_acquire_launch_slot(
            &mut g,
            ep,
            t0 + Duration::from_secs(6),
            cd
        ));
    }

    async fn spawn_mock_unzoo_server<F>(handler: F) -> String
    where
        F: Fn(&str, &str) -> (u16, serde_json::Value) + Send + Sync + 'static,
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let mut parts = req.lines().next().unwrap_or("").split_whitespace();
                    let method = parts.next().unwrap_or("GET");
                    let path = parts.next().unwrap_or("/");
                    let (status, body) = handler(method, path);
                    let b = body.to_string();
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                        b.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[tokio::test]
    async fn issue_1012_tab_switch_and_launch_failure_preserve_isolation_and_clear_cache() {
        use serde_json::json;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let launch_calls = Arc::new(AtomicUsize::new(0));
        let switch_500 = Arc::new(AtomicBool::new(false));
        let launch_fail = Arc::new(AtomicBool::new(false));
        let lc = Arc::clone(&launch_calls);
        let s5 = Arc::clone(&switch_500);
        let lf = Arc::clone(&launch_fail);

        let base = spawn_mock_unzoo_server(move |method, path| match (method, path) {
            ("GET", "/api/v1/tabs") => (
                200,
                json!({ "success": true, "data": [
                    { "tab_id": 10, "window_id": 1, "active": true, "profile_id": "acctA" },
                    { "tab_id": 20, "window_id": 2, "active": true, "profile_id": "acctB" }
                ]}),
            ),
            ("GET", "/api/v1/profiles") => (
                200,
                json!({ "success": true, "data": [
                    { "profile_id": "acctA", "path": "/p/acctA" },
                    { "profile_id": "acctB", "path": "/p/acctB" }
                ]}),
            ),
            ("GET", "/api/v1/status") => (
                200,
                json!({ "success": true, "data": { "browser_connected": true } }),
            ),
            ("POST", "/api/v1/tabs/switch") => {
                if s5.load(Ordering::SeqCst) {
                    (500, json!({ "error": "switch failed" }))
                } else {
                    (200, json!({ "success": false, "error": "tab not found" }))
                }
            }
            ("POST", "/api/v1/profiles/launch") => {
                lc.fetch_add(1, Ordering::SeqCst);
                if lf.load(Ordering::SeqCst) {
                    (200, json!({ "success": false, "error": "denied" }))
                } else {
                    (200, json!({ "success": true }))
                }
            }
            _ => (404, json!({ "success": false })),
        })
        .await;

        let client = build_unzoo_client(5).expect("client");
        set_last_active_profile(&base, "/p/acctA", &[], None);

        // Plugin mode + switch {"success": false}: falls back to launch & clears prior acctA cache.
        let p_plugin = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", false).await;
        assert!(p_plugin.plan.should_launch_profile);
        assert!(get_last_active_profile(&base).is_empty());
        assert_eq!(launch_calls.load(Ordering::SeqCst), 0);

        // Flow mode + switch HTTP 500 + launch rejected: propagates launch_error & keeps cache empty.
        switch_500.store(true, Ordering::SeqCst);
        launch_fail.store(true, Ordering::SeqCst);
        let p_err = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", true).await;
        assert!(p_err.launch_error.is_some());
        assert!(!p_err.launched_now);
        assert!(get_last_active_profile(&base).is_empty());

        // Flow mode + launch succeeds: falls back to launch cleanly.
        launch_fail.store(false, Ordering::SeqCst);
        let p_ok = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", true).await;
        assert!(
            p_ok.plan.should_launch_profile && p_ok.launched_now && p_ok.launch_error.is_none()
        );
        assert_eq!(launch_calls.load(Ordering::SeqCst), 2);
        clear_last_active_profile(&base);
    }

    #[tokio::test]
    async fn issue_1012_stale_cache_clears_on_disconnect_restart_and_captures_post_launch_pid() {
        use serde_json::json;
        use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
        let connected = Arc::new(AtomicBool::new(false));
        let tabs_fail = Arc::new(AtomicBool::new(true));
        let stale_running = Arc::new(AtomicBool::new(true));
        let pid = Arc::new(AtomicI64::new(0));
        let c = Arc::clone(&connected);
        let tf = Arc::clone(&tabs_fail);
        let sr = Arc::clone(&stale_running);
        let p = Arc::clone(&pid);

        let base = spawn_mock_unzoo_server(move |method, path| match (method, path) {
            ("GET", "/api/v1/tabs") => {
                if tf.load(Ordering::SeqCst) {
                    (500, json!({ "error": "tabs down" }))
                } else {
                    (
                        200,
                        json!({ "success": true, "data": [{ "tab_id": 1, "url": "https://example.com" }] }),
                    )
                }
            }
            ("GET", "/api/v1/profiles") => {
                let mut b = json!({ "profile_id": "acctB", "path": "/p/acctB" });
                if sr.load(Ordering::SeqCst) {
                    b["running"] = json!(true);
                }
                (
                    200,
                    json!({ "success": true, "data": [{ "profile_id": "acctA", "path": "/p/acctA" }, b] }),
                )
            }
            ("GET", "/api/v1/status") => {
                let cur_pid = p.load(Ordering::SeqCst);
                let mut data = json!({ "browser_connected": c.load(Ordering::SeqCst) });
                if cur_pid > 0 {
                    data["pid"] = json!(cur_pid);
                }
                (200, json!({ "success": true, "data": data }))
            }
            ("POST", "/api/v1/profiles/launch") => {
                c.store(true, Ordering::SeqCst);
                tf.store(false, Ordering::SeqCst);
                p.store(1500, Ordering::SeqCst);
                (200, json!({ "success": true }))
            }
            _ => (404, json!({ "success": false })),
        })
        .await;

        let client = build_unzoo_client(5).expect("client");
        clear_last_active_profile(&base);

        // Explicit browser_connected=false + failed /tabs + stale running=true must NOT reuse or cache.
        let p_disc = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", false).await;
        assert!(p_disc.plan.should_launch_profile && get_last_active_profile(&base).is_empty());

        // Cold launch (minimal profiles API) captures post-launch pid=1500 -> reuses without relaunch.
        stale_running.store(false, Ordering::SeqCst);
        let p1 = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", true).await;
        assert!(p1.launched_now);
        let p2 = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", true).await;
        assert!(!p2.plan.should_launch_profile && !p2.launched_now);

        // External restart changes pid to 2002 -> invalidates stale acctB cache and relaunches.
        pid.store(2002, Ordering::SeqCst);
        let p3 = prepare_unzoo_profile_reuse(&client, &base, "/p/acctB", false).await;
        assert!(p3.plan.should_launch_profile && get_last_active_profile(&base).is_empty());
        clear_last_active_profile(&base);
    }

    #[tokio::test]
    async fn issue_1012_concurrent_profile_launches_are_serialized_and_deduplicated() {
        use serde_json::json;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let launch_calls = Arc::new(AtomicUsize::new(0));
        let launched = Arc::new(AtomicBool::new(false));
        let lc = Arc::clone(&launch_calls);
        let lf = Arc::clone(&launched);

        let base = spawn_mock_unzoo_server(move |method, path| match (method, path) {
            ("GET", "/api/v1/tabs") => {
                if lf.load(Ordering::SeqCst) {
                    (
                        200,
                        json!({ "success": true, "data": [{
                            "tab_id": 55, "window_id": 1, "active": true, "profile_id": "acctB"
                        }] }),
                    )
                } else {
                    (200, json!({ "success": true, "data": [] }))
                }
            }
            ("GET", "/api/v1/profiles") => (
                200,
                json!({ "success": true, "data": [
                    { "profile_id": "acctA", "path": "/p/acctA" },
                    { "profile_id": "acctB", "path": "/p/acctB" }
                ]}),
            ),
            ("GET", "/api/v1/status") => (
                200,
                json!({ "success": true, "data": { "browser_connected": true } }),
            ),
            ("POST", "/api/v1/profiles/launch") => {
                lc.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(80));
                lf.store(true, Ordering::SeqCst);
                (200, json!({ "success": true }))
            }
            _ => (404, json!({ "success": false })),
        })
        .await;

        let c1 = build_unzoo_client(5).expect("c1");
        let c2 = build_unzoo_client(5).expect("c2");
        clear_last_active_profile(&base);
        let (r1, r2) = tokio::join!(
            prepare_unzoo_profile_reuse(&c1, &base, "/p/acctB", true),
            prepare_unzoo_profile_reuse(&c2, &base, "/p/acctB", true),
        );
        assert_eq!(launch_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            usize::from(r1.launched_now) + usize::from(r2.launched_now),
            1
        );
        assert!(r1.plan.should_launch_profile != r2.plan.should_launch_profile);
        clear_last_active_profile(&base);
    }
}
