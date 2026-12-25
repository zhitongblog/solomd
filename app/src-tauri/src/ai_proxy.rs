//! AI proxy for v2.0 F4 — inline AI rewrite (BYOK).
//!
//! Three providers: OpenAI, Anthropic, Ollama. The user picks one in
//! settings, supplies a model + (optional) base URL + an API key. Keys are
//! stored in the OS-native credential store (macOS keychain, Windows credential
//! manager, libsecret on Linux) via the `keyring` crate — never in
//! localStorage and never logged.
//!
//! The `ai_rewrite` command kicks off a streaming chat completion request to
//! the chosen provider. Chunks are forwarded to the frontend via the
//! `solomd://ai-chunk` event, with `solomd://ai-done` terminating a clean
//! stream and `solomd://ai-error` surfacing any failure. Each request gets a
//! unique `request_id` (returned synchronously) so the overlay can match
//! events to its own pending stream and cancel via `ai_cancel`.
//!
//! Cancellation is cooperative: a per-request `Arc<AtomicBool>` flag is
//! checked on every parsed chunk; setting it makes the streaming task exit on
//! the next iteration and emit `solomd://ai-error` with `"cancelled"`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

// Use `super::` paths so this module compiles under both the lib mount
// (`pub mod ai_proxy` in lib.rs) and the bin mount (`#[path = "ai_proxy.rs"]
// mod ai_proxy` in runner.rs). Both put our siblings one scope up.
use super::agent_run::{RunHandle, RunKind, TraceStep};
use super::agent_tools;
use super::ai_keystore;
use super::ollama as ollama_addr;
use super::pricing;

// ---------------------------------------------------------------------------
// Provider aliases
// ---------------------------------------------------------------------------

/// Resolve a provider id to its canonical form. `local` → `ollama` was the
/// first alias, introduced for v4.0 Recipes (P2): YAML files written by
/// hand often say `provider: local`, which is more intuitive than the brand
/// name. v4.11.18 adds the runtime names people actually type for a
/// self-hosted OpenAI-compatible server. Both ai-providers.ts and the
/// Recipe loader call this helper so the aliasing lives in one place.
pub fn resolve_provider(id: &str) -> &str {
    match id {
        "local" => "ollama",
        "llama" | "llama-cpp" | "llamacpp" | "llama.cpp" | "lmstudio" | "lm-studio" | "vllm"
        | "custom" | "openai-compatible" => "openai-compat",
        other => other,
    }
}

/// Providers with no account behind them: a local Ollama, or a self-hosted
/// OpenAI-compatible server (llama.cpp's `llama-server`, LM Studio, vLLM,
/// Ollama's own `/v1` shim …). A key is still *allowed* — people do put a
/// reverse proxy with a token in front — but never required, and we don't
/// send an `Authorization` header when there isn't one.
pub fn is_keyless_provider(provider: &str) -> bool {
    matches!(resolve_provider(provider), "ollama" | "openai-compat")
}

/// The wire protocol for a provider/format id. `openai-compat` is a
/// *provider*, not a protocol — it speaks plain OpenAI Chat Completions —
/// so callers that omit `api_format` still reach the right runner.
fn wire_format(format: &str) -> String {
    match resolve_provider(format) {
        "openai-compat" => "openai".to_string(),
        other => other.to_string(),
    }
}

/// Attach `Authorization: Bearer …` only when we actually have a key.
/// llama-server rejects nothing, but some servers 401 on an empty bearer
/// rather than ignoring it, so sending `Bearer ` was worse than nothing.
fn with_optional_bearer(rb: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    if key.trim().is_empty() {
        rb
    } else {
        rb.bearer_auth(key)
    }
}

/// #659 — Attach provider-specific required headers (e.g. OpenCode Go requires
/// `x-opencode-session` and a non-empty `User-Agent` or returns 400 MissingSessionID).
fn with_provider_headers(
    rb: reqwest::RequestBuilder,
    provider: &str,
    base: &str,
    session_id: &str,
) -> reqwest::RequestBuilder {
    let is_opencode_go = provider.eq_ignore_ascii_case("opencode-go")
        || base.to_ascii_lowercase().contains("opencode.ai/zen/go");
    if is_opencode_go {
        let sid = if session_id.trim().is_empty() {
            "ses_solomd_default".to_string()
        } else {
            format!("ses_solomd_{}", session_id.trim())
        };
        rb.header("x-opencode-session", sid)
            .header("user-agent", format!("opencode/1.0 SoloMD/{}", env!("CARGO_PKG_VERSION")))
    } else {
        rb
    }
}

/// Clean up a user-typed OpenAI-compatible base URL.
///
/// The convention (same as the OpenAI SDK) is that the base already carries
/// the version path — `/v1`, `/api/v3`, `/v1beta/openai` — and we append
/// `/chat/completions`. That convention silently 404s for the one address
/// people paste most often: the bare `http://192.168.1.20:8080` that
/// llama.cpp / LM Studio / vLLM print on startup. So:
///
///   * empty / whitespace-only → `None` (caller falls back to its default)
///   * no scheme → `http://` for a host:port / IP / localhost, else `https://`
///   * trailing `/` → dropped
///   * no path at all → `/v1` appended (an existing path is left alone, so
///     `/api/v3` and `/v1beta/openai` still work)
pub fn normalize_openai_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let has_scheme = trimmed.contains("://");
    let after_scheme = if has_scheme {
        trimmed.splitn(2, "://").nth(1).unwrap_or("")
    } else {
        trimmed
    };
    let host = after_scheme.split('/').next().unwrap_or("");
    let host_only = host.rsplit('@').next().unwrap_or(host);
    let hostname = if let Some(rest) = host_only.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_only.split(':').next().unwrap_or("")
    };
    let looks_local = hostname == "localhost"
        || hostname.ends_with(".local")
        || hostname.parse::<std::net::IpAddr>().is_ok();
    let with_scheme = if has_scheme {
        trimmed.to_string()
    } else if looks_local || host_only.contains(':') {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    // Does anything follow the host? If not, the server is expecting the
    // version prefix we'd otherwise skip.
    let path = with_scheme
        .splitn(2, "://")
        .nth(1)
        .and_then(|rest| rest.split_once('/'))
        .map(|(_, p)| p.trim_matches('/').to_string())
        .unwrap_or_default();
    let out = if path.is_empty() {
        format!("{}/v1", with_scheme.trim_end_matches('/'))
    } else {
        with_scheme.trim_end_matches('/').to_string()
    };
    Some(out)
}

/// The OpenAI-compatible base URL to use: the caller's, normalized, or
/// OpenAI's own endpoint.
fn openai_base(base_url: Option<&str>) -> String {
    base_url
        .and_then(normalize_openai_base)
        .unwrap_or_else(|| "https://api.openai.com/v1".to_string())
}

// ---------------------------------------------------------------------------
// Public request/event types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct RewriteRequest {
    /// Stable id used for keychain key storage (e.g. "openai", "deepseek",
    /// "qwen"). Each provider gets its own key slot in the OS keychain so
    /// users can keep multiple keys at once.
    pub provider: String,
    /// API wire format. Maps to the streaming implementation used:
    ///   - "openai"     — OpenAI Chat Completions (also DeepSeek, Qwen,
    ///                    GLM, Kimi, Doubao, xAI, Mistral, Groq, Gemini's
    ///                    OpenAI-compat endpoint, etc.)
    ///   - "anthropic"  — Anthropic Messages API
    ///   - "ollama"     — local Ollama (no API key required)
    /// Defaults to `provider` when missing for backwards compatibility.
    #[serde(default)]
    pub api_format: Option<String>,
    /// Model id, e.g. "gpt-4.1-mini", "deepseek-chat", "qwen-plus".
    pub model: String,
    /// System prompt — describes the assistant's role.
    pub system: String,
    /// User instruction (e.g. "Rewrite this in fewer words"). The selection
    /// is appended below as `Text:\n<selection>`.
    pub user: String,
    /// The text the user highlighted in the editor.
    pub selection: String,
    /// Optional override (e.g. self-hosted OpenAI-compatible endpoint, or a
    /// non-default Ollama port). Empty / missing = provider default.
    #[serde(default)]
    pub base_url: Option<String>,
    /// Optional caller-provided request id. When present, the backend uses
    /// this instead of `make_request_id()` so the frontend can wire its
    /// event listeners BEFORE invoking the command — closes a race where
    /// a fast failure (e.g. ollama 404 on a missing model) emits
    /// `ai-error` while the JS listener still has `requestId === null`
    /// and silently drops the error, leaving the inline rewrite overlay
    /// stuck on "Rewriting…" with no visible feedback.
    #[serde(default)]
    pub request_id: Option<String>,
    /// #849 — Optional custom keychain slot for multi-profile configurations.
    #[serde(default)]
    pub key_slot: Option<String>,
    /// #849 — Optional reasoning effort (`"default"` | `"low"` | `"medium"` | `"high"`).
    #[serde(default)]
    pub thinking_effort: Option<String>,
}

/// v4.0 pillar 1 — Inline Agent Panel chat message.
///
/// Roles follow the OpenAI chat convention: `system` / `user` / `assistant`.
/// `tool` is added in the v4.0 tool-call loop — the message body for a
/// `tool` role is the tool result string, paired with `tool_call_id`.
#[derive(Debug, Clone, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    /// Set on `tool` role messages — the id of the tool_call this is
    /// answering. Frontend doesn't have to populate this on user messages;
    /// the tool-call loop fills it in for results it appends.
    #[serde(default)]
    pub tool_call_id: Option<String>,
}

/// Multi-turn chat request. Same provider/model/base_url plumbing as
/// `RewriteRequest` but takes a full `messages` array — the caller is
/// responsible for assembling history + system prompt.
///
/// v4.0 fields per C3.2:
/// - `tools`: which tool names to enable (None = all read-only).
/// - `allow_write`: gates write_note / append_to_note. Default false.
/// - `run_id`: existing run id to attach to. If absent, ai_chat mints one.
/// - `workspace`: absolute path. Required if run_id is absent (so we know
///   where to write the run dir). Optional if run_id is supplied (the run
///   dir is already created and we resolve back to its workspace).
/// - `tool_loop_cap`: max number of tool-use iterations. Default 8.
#[derive(Debug, Clone, Deserialize)]
pub struct ChatRequest {
    pub provider: String,
    #[serde(default)]
    pub api_format: Option<String>,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub tools: Option<Vec<String>>,
    #[serde(default)]
    pub allow_write: Option<bool>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub tool_loop_cap: Option<u32>,
    /// Optional caller-provided request id. When present, the backend uses
    /// this instead of `make_request_id()` so the frontend can wire its
    /// event listeners BEFORE invoking the command — closes a race where
    /// a fast failure (e.g. ollama 404 on a missing model) emits
    /// `ai-error` while the JS listener still has `currentRunId === null`
    /// and silently drops the error, leaving the panel stuck on
    /// "streaming…" with no visible feedback.
    #[serde(default)]
    pub request_id: Option<String>,
    /// #849 — Optional custom keychain slot for multi-profile configurations.
    #[serde(default)]
    pub key_slot: Option<String>,
    /// #849 — Optional reasoning effort (`"default"` | `"low"` | `"medium"` | `"high"`).
    #[serde(default)]
    pub thinking_effort: Option<String>,
}

fn normalize_thinking_effort(raw: Option<&str>) -> Option<&'static str> {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("low") => Some("low"),
        Some("medium") => Some("medium"),
        Some("high") => Some("high"),
        _ => None,
    }
}

fn anthropic_thinking_budget(raw: Option<&str>) -> Option<(u64, u64)> {
    match normalize_thinking_effort(raw) {
        Some("low") => Some((1024, 5120)),
        Some("medium") => Some((4096, 8192)),
        Some("high") => Some((12000, 16384)),
        _ => None,
    }
}

fn resolve_request_api_key(
    format: &str,
    provider: &str,
    key_slot: Option<&str>,
) -> Result<String, String> {
    if format == "ollama" {
        return Ok(String::new());
    }
    if let Some(slot) = key_slot.map(str::trim).filter(|s| !s.is_empty() && *s != provider) {
        if let Ok(k) = read_key(slot) {
            if !k.is_empty() {
                return Ok(k);
            }
        }
    }
    if is_keyless_provider(provider) {
        Ok(read_key(provider).unwrap_or_default())
    } else {
        read_key(provider)
    }
}

#[derive(Debug, Clone, Serialize)]
struct ChunkEvent {
    request_id: String,
    chunk: String,
}

#[derive(Debug, Clone, Serialize)]
struct DoneEvent {
    request_id: String,
    full_text: String,
}

#[derive(Debug, Clone, Serialize)]
struct ErrorEvent {
    request_id: String,
    error: String,
}

/// v4.0 — emitted before each tool dispatch so the frontend can show a
/// pending tool-call card. Matches C3.2 step 1.
#[derive(Debug, Clone, Serialize)]
struct ToolCallEvent {
    request_id: String,
    run_id: String,
    tool_call_id: String,
    tool: String,
    args: Value,
}

/// v4.0 — emitted after the in-process tool returns. Matches C3.2 step 3.
#[derive(Debug, Clone, Serialize)]
struct ToolResultEvent {
    request_id: String,
    run_id: String,
    tool_call_id: String,
    result: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Emitted alongside `solomd://ai-done` — gives the frontend the run_id so
/// it can stash a "view trace" pointer per assistant message. The legacy
/// `DoneEvent` keeps shipping for backwards compat with the existing UI.
#[derive(Debug, Clone, Serialize)]
struct RunStartedEvent {
    request_id: String,
    run_id: String,
}

// ---------------------------------------------------------------------------
// Cancellation registry
// ---------------------------------------------------------------------------

static CANCEL_FLAGS: Lazy<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Bug O: per-(provider, base_url) memo of OpenAI-compat servers that
/// reject `stream_options.include_usage` with a 400. Some older self-hosted
/// vLLM forks and a couple of SiliconFlow tiers don't recognise the field
/// and respond `{"error": "unknown body param: stream_options"}`. The
/// streaming path retries once without the field on first 400 and caches
/// the key here so subsequent requests skip directly to the no-options
/// body. Keyed as `"<provider>|<base_url>"`. In-memory only — re-checks
/// once per process restart, no persistence.
static STREAM_OPTIONS_UNSUPPORTED: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

fn stream_options_cache_key(provider: &str, base_url: &str) -> String {
    format!("{provider}|{base_url}")
}

fn stream_options_unsupported(key: &str) -> bool {
    STREAM_OPTIONS_UNSUPPORTED
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()))
        .lock()
        .map(|s| s.contains(key))
        .unwrap_or(false)
}

fn mark_stream_options_unsupported(key: &str) {
    if let Ok(mut s) = STREAM_OPTIONS_UNSUPPORTED
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()))
        .lock()
    {
        s.insert(key.to_string());
    }
}

/// #959 — Models (such as OpenAI `gpt-6.2-sol`, `gpt-6.3-astra`) that reject
/// function tools on `/v1/chat/completions` even with `"reasoning_effort": "none"`
/// and require the `/v1/responses` endpoint. Cached per `(provider, base_url, model)`
/// so multi-turn Agent loops skip the failing `/chat/completions` probe on later turns.
static RESPONSES_API_PREFERRED: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

fn responses_api_cache_key(provider: &str, base_url: &str, model: &str) -> String {
    format!("{provider}|{base_url}|{model}")
}

fn uses_responses_api(key: &str) -> bool {
    RESPONSES_API_PREFERRED
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()))
        .lock()
        .map(|s| s.contains(key))
        .unwrap_or(false)
}

fn mark_uses_responses_api(key: &str) {
    if let Ok(mut s) = RESPONSES_API_PREFERRED
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()))
        .lock()
    {
        s.insert(key.to_string());
    }
}

fn clear_uses_responses_api(key: &str) {
    if let Ok(mut s) = RESPONSES_API_PREFERRED
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()))
        .lock()
    {
        s.remove(key);
    }
}

/// Monotonic suffix so two requests created in the same millisecond don't
/// collide on `request_id`.
static REQ_COUNTER: AtomicU64 = AtomicU64::new(0);

fn make_request_id() -> String {
    let n = REQ_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("req-{ts}-{n}")
}

fn register_cancel_flag(id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = CANCEL_FLAGS.lock() {
        map.insert(id.to_string(), flag.clone());
    }
    flag
}

fn drop_cancel_flag(id: &str) {
    if let Ok(mut map) = CANCEL_FLAGS.lock() {
        map.remove(id);
    }
}

// ---------------------------------------------------------------------------
// Key storage commands
// ---------------------------------------------------------------------------
//
// #102 — key storage is abstracted behind `ai_keystore`: the OS keyring on
// macOS / Windows / Linux, an encrypted file in `app_config_dir` on Android
// (where keyring has no backend and silently dropped keys on restart). The
// command wrappers below just prime the config dir (so the file backend can
// resolve its path) and delegate.

/// One-token chat completion, used to verify an OpenAI-compatible endpoint
/// that doesn't serve `GET /models` (#261). Returns the endpoint's own error
/// text on failure so the UI can show it verbatim.
async fn openai_chat_ping(
    client: &reqwest::Client,
    provider: &str,
    base: &str,
    key: &str,
    model: Option<&str>,
) -> Result<String, String> {
    let model = model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| "no /models list and no model name configured to test with".to_string())?;
    let url = format!("{base}/chat/completions");
    let body = serde_json::json!({
        "model": model,
        "max_tokens": 1,
        "messages": [{"role": "user", "content": "ping"}]
    });
    let res = with_provider_headers(with_optional_bearer(client.post(&url), key), provider, base, "verify")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("network: {e}"))?;
    let status = res.status();
    if status.is_success() {
        Ok(format!("OK · {model} responded (endpoint has no /models list)"))
    } else {
        let txt = res.text().await.unwrap_or_default();
        Err(format!("chat ping HTTP {status}: {}", truncate(&txt, 200)))
    }
}

/// Make a minimal call to the provider to confirm the key + base_url work.
/// Returns Ok with a short message (e.g. model count) on success, Err with
/// a human-readable reason on failure. Used by AISettings to show a green
/// "Verified ✓" / red "Invalid key" pill right after the user clicks Save.
#[tauri::command]
pub async fn ai_verify_key(
    provider: String,
    key: Option<String>,
    api_format: Option<String>,
    base_url: Option<String>,
    // Model for the chat-ping fallback when the endpoint has no
    // `GET /models`. Optional — callers that don't know one yet just get
    // the original error back.
    model: Option<String>,
) -> Result<String, String> {
    let format = wire_format(&api_format.unwrap_or_else(|| provider.clone()));
    let key_str = match key {
        Some(k) if !k.trim().is_empty() => k,
        // A keyless provider (local Ollama / self-hosted OpenAI-compatible
        // server) verifies fine with no key at all — don't fail the probe
        // just because the keychain has nothing for it.
        _ if is_keyless_provider(&provider) => read_key(&provider).unwrap_or_default(),
        _ => match read_key(&provider) {
            Ok(k) => k,
            Err(e) => return Err(e),
        },
    };
    let client = ai_http_client(Duration::from_secs(15)).map_err(|e| e.to_string())?;
    match format.as_str() {
        "openai" => {
            let base = openai_base(base_url.as_deref());
            let url = format!("{base}/models");
            let res = with_provider_headers(with_optional_bearer(client.get(&url), &key_str), &provider, &base, "verify")
                .send()
                .await
                .map_err(|e| format!("network: {e}"))?;
            let status = res.status();
            if status.is_success() {
                let body: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
                let n = body
                    .get("data")
                    .and_then(|d| d.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                return Ok(format!("OK · {n} models available"));
            }
            let txt = res.text().await.unwrap_or_default();
            // 401/403 is the endpoint telling us the key is wrong. That IS
            // a verification failure — don't paper over it with a ping that
            // would fail the same way.
            if status == reqwest::StatusCode::UNAUTHORIZED
                || status == reqwest::StatusCode::FORBIDDEN
            {
                return Err(format!("HTTP {status}: {}", truncate(&txt, 200)));
            }
            // #261 — `GET /models` is optional in practice. Corporate
            // gateways and some self-hosted runtimes 404 it while chat
            // completions work fine, and refusing to verify left those
            // users unable to finish setup. Ask the endpoint the question
            // that actually matters instead.
            match openai_chat_ping(&client, &provider, &base, &key_str, model.as_deref()).await {
                Ok(msg) => Ok(msg),
                Err(ping_err) => Err(format!(
                    "HTTP {status}: {} · {ping_err}",
                    truncate(&txt, 200)
                )),
            }
        }
        "anthropic" => {
            // Anthropic doesn't have a free /models endpoint — send a 1-token ping.
            let url = "https://api.anthropic.com/v1/messages";
            let body = serde_json::json!({
                "model": "claude-haiku-4-5",
                "max_tokens": 1,
                "messages": [{"role":"user","content":"ping"}]
            });
            let res = client
                .post(url)
                .header("x-api-key", &key_str)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("network: {e}"))?;
            let status = res.status();
            if status.is_success() {
                Ok("OK · key accepted".to_string())
            } else {
                let txt = res.text().await.unwrap_or_default();
                Err(format!("HTTP {status}: {}", truncate(&txt, 200)))
            }
        }
        "ollama" => {
            // Same normalization the detect probe uses, so a LAN address
            // typed without a scheme ("192.168.1.20:11434") verifies too.
            let base = ollama_addr::base_url(base_url.as_deref());
            let url = format!("{base}/api/tags");
            let res = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("network: {e} (is Ollama running?)"))?;
            if res.status().is_success() {
                let body: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
                let n = body
                    .get("models")
                    .and_then(|d| d.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                Ok(format!("OK · {n} local models"))
            } else {
                Err(format!("HTTP {}: ollama not reachable", res.status()))
            }
        }
        other => Err(format!("unknown api_format: {other}")),
    }
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(n).collect();
        out.push('…');
        out
    }
}

/// Result of probing an OpenAI-compatible server's `/models` endpoint.
///
/// Mirrors `ollama::Detection` so AI Settings can render one status pill for
/// both local runtimes. Unlike `ai_verify_key` this never returns `Err` —
/// the failure text rides along in `error` so the panel can show *why*
/// ("HTTP 404", "connection refused") instead of a bare red dot. That
/// message is the whole point: a self-hosted server that "似乎不成功" is
/// almost always a wrong path or a wrong port, and the user can't tell
/// which without seeing the server's own answer.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ModelProbe {
    pub ok: bool,
    pub models: Vec<String>,
    /// The address actually probed, after normalization — so the user can
    /// see that `192.168.1.20:8080` became `http://192.168.1.20:8080/v1`.
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Drops a trailing version segment (`https://host/v1` → `https://host`) so a
/// root-level probe can be tried as a fallback.
fn strip_version_segment(base: &str) -> Option<String> {
    let trimmed = base.trim_end_matches('/');
    let (head, last) = trimmed.rsplit_once('/')?;
    let last_l = last.to_ascii_lowercase();
    let is_version = last_l.is_ascii()
        && last_l.starts_with('v')
        && last_l.len() <= 8
        && last_l[1..].starts_with(|c: char| c.is_ascii_digit());
    if is_version && !head.is_empty() {
        Some(head.to_string())
    } else {
        None
    }
}

/// Addresses to try when asking for the model list. Gateways disagree here:
/// most accept `{base}/models`; some only expose `/models` at the root (a
/// base that already ends in `/v1` then 404s); host-root bases may expose
/// `{base}/v1/models`; others use `{base}/model/list` or `{base}/models/list`.
/// Every candidate is tried instead of betting on a single path.
fn model_probe_candidates(base: &str) -> Vec<String> {
    let b = base.trim_end_matches('/').to_string();
    let mut out = vec![format!("{b}/models")];
    if let Some(root) = strip_version_segment(&b) {
        out.push(format!("{root}/models"));
        out.push(format!("{root}/v1/models"));
    } else {
        out.push(format!("{b}/v1/models"));
    }
    out.push(format!("{b}/model/list"));
    out.push(format!("{b}/models/list"));
    let mut seen = std::collections::HashSet::new();
    out.retain(|u| seen.insert(u.clone()));
    out
}

/// Pulls model ids out of the many JSON shapes gateways actually return:
/// `{data:[{id}]}` (OpenAI), a bare array, `{models:[{name}]}`,
/// `{result:[...]}`, `{data:{models:[...]}}` … Items may be plain strings or
/// objects carrying `id` / `name` / `model` / `model_id`.
fn extract_model_ids(v: &Value) -> Vec<String> {
    fn ids_of(arr: &[Value]) -> Vec<String> {
        arr.iter()
            .filter_map(|m| {
                m.get("id")
                    .or_else(|| m.get("name"))
                    .or_else(|| m.get("model"))
                    .or_else(|| m.get("model_id"))
                    .and_then(|x| x.as_str())
                    .or_else(|| m.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .collect()
    }
    fn looks_like_models(arr: &[Value]) -> bool {
        arr.is_empty() || arr.iter().all(|m| m.is_object() || m.is_string())
    }
    fn walk(v: &Value, depth: usize, out: &mut Vec<String>) -> bool {
        if depth > 4 {
            return false;
        }
        if let Some(arr) = v.as_array() {
            if !arr.is_empty() && looks_like_models(arr) {
                let ids = ids_of(arr);
                if !ids.is_empty() {
                    out.extend(ids);
                    return true;
                }
            }
            for item in arr {
                if walk(item, depth + 1, out) {
                    return true;
                }
            }
            return false;
        }
        if v.is_object() {
            for key in [
                "data",
                "models",
                "result",
                "list",
                "items",
                "model_list",
                "modelList",
            ] {
                if let Some(child) = v.get(key) {
                    if walk(child, depth + 1, out) {
                        return true;
                    }
                }
            }
        }
        false
    }
    let mut out = Vec::new();
    walk(v, 0, &mut out);
    // De-duplicate, keeping the gateway's order.
    let mut seen = std::collections::HashSet::new();
    out.retain(|m| seen.insert(m.clone()));
    out
}

/// Probes several `{base}/models`-style addresses and accepts the JSON shapes
/// gateways actually return. The previous implementation only hit
/// `{base}/models` and required `data[].id`, so relay / gateway services
/// (corporate proxies, agnes, llm-all.pro …) failed with "no models" or
/// "bad JSON" and the UI only showed a bare "verification failed".
#[tauri::command]
pub async fn ai_list_models(provider: String, base_url: Option<String>) -> ModelProbe {
    let base = openai_base(base_url.as_deref());
    let key = read_key(&provider).unwrap_or_default();

    let client = match ai_http_client(Duration::from_secs(6)) {
        Ok(c) => c,
        Err(e) => {
            return ModelProbe {
                url: format!("{base}/models"),
                error: Some(e),
                ..Default::default()
            }
        }
    };

    let mut attempts: Vec<String> = Vec::new();
    let mut empty_success: Option<String> = None;

    for url in model_probe_candidates(&base) {
        let resp = with_provider_headers(
            with_optional_bearer(client.get(&url), &key),
            &provider,
            &base,
            "models",
        )
        .send()
        .await;
        let resp = match resp {
            Ok(r) => r,
            Err(e) => {
                attempts.push(format!("{url} → network error: {e}"));
                continue;
            }
        };
        let status = resp.status();
        if !status.is_success() {
            let txt = resp.text().await.unwrap_or_default();
            attempts.push(format!(
                "{url} → HTTP {status}: {}",
                truncate(txt.trim(), 100)
            ));
            continue;
        }
        let body = resp.text().await.unwrap_or_default();
        let json: Value = match serde_json::from_str(&body) {
            Ok(v) => v,
            Err(_) => {
                // Several gateways answer an unknown path with their HTML
                // landing page and a 200; this used to be reported as
                // "bad JSON", which told the user nothing actionable.
                attempts.push(format!(
                    "{url} → not JSON (likely the HTML landing page): {}",
                    truncate(body.trim(), 60)
                ));
                continue;
            }
        };
        let models = extract_model_ids(&json);
        if !models.is_empty() {
            return ModelProbe {
                ok: true,
                models,
                url,
                error: None,
            };
        }
        attempts.push(format!("{url} → 200 but no model ids parsed"));
        if empty_success.is_none() {
            empty_success = Some(url);
        }
    }

    // A reachable endpoint that lists zero models is still a valid answer —
    // keep it `ok` so the panel reports "0 models" instead of a failure.
    if let Some(url) = empty_success {
        return ModelProbe {
            ok: true,
            models: Vec::new(),
            url,
            error: None,
        };
    }

    ModelProbe {
        url: format!("{base}/models"),
        error: Some(format!(
            "no model list found — tried {}",
            attempts.join(" | ")
        )),
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// #286 — Open Provider Registry (OPR) & Local AI Runner Auto-Discovery
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredOprProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub models: Vec<String>,
    /// Discovery source: "opr-manifest" | "opr-http" | "local-port"
    pub source: String,
}

fn parse_opr_manifest_json(val: &Value, fallback_id: &str, source: &str) -> Option<DiscoveredOprProvider> {
    let raw_url = val
        .get("base_url")
        .or_else(|| val.get("baseUrl"))
        .or_else(|| val.get("endpoint"))
        .or_else(|| val.get("url"))
        .and_then(|v| v.as_str())?;
    let base_url = normalize_openai_base(raw_url)?;
    let id = val
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback_id)
        .to_string();
    let name = val
        .get("name")
        .or_else(|| val.get("display_name"))
        .or_else(|| val.get("displayName"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&id)
        .to_string();
    let mut models = Vec::new();
    if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    models.push(s.trim().to_string());
                }
            } else if let Some(s) = item.get("id").or_else(|| item.get("name")).and_then(|v| v.as_str()) {
                if !s.trim().is_empty() {
                    models.push(s.trim().to_string());
                }
            }
        }
    }
    Some(DiscoveredOprProvider {
        id,
        name,
        base_url,
        models,
        source: source.to_string(),
    })
}

fn scan_opr_manifest_dirs() -> Vec<DiscoveredOprProvider> {
    let mut dirs_to_scan: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("OPR_DIR") {
        let p = PathBuf::from(env_dir.trim());
        if !p.as_os_str().is_empty() {
            dirs_to_scan.push(p.clone());
            dirs_to_scan.push(p.join("providers"));
        }
    }
    if let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    {
        dirs_to_scan.push(home.join(".config").join("opr").join("providers"));
        dirs_to_scan.push(home.join(".opr").join("providers"));
        dirs_to_scan.push(
            home.join("Library")
                .join("Application Support")
                .join("opr")
                .join("providers"),
        );
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from) {
        dirs_to_scan.push(xdg.join("opr").join("providers"));
    }
    if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
        dirs_to_scan.push(appdata.join("opr").join("providers"));
    }

    let mut out: Vec<DiscoveredOprProvider> = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();

    for dir in dirs_to_scan {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !seen_paths.insert(path.clone()) {
                continue;
            }
            let fname = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !fname.ends_with(".json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(json) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let stem = fname
                .trim_end_matches(".opr.json")
                .trim_end_matches(".json");
            if let Some(p) = parse_opr_manifest_json(&json, stem, "opr-manifest") {
                out.push(p);
            }
        }
    }
    out
}

/// Auto-discover local AI runners via Open Provider Registry (`*.opr.json`
/// manifests, localhost OPR aggregator `127.0.0.1:49152/opr/v1/providers`,
/// and standard local OpenAI-compatible ports such as LM Studio `:1234`,
/// llama.cpp `:8080`, vLLM `:8000`, Jan `:1337`).
#[tauri::command]
pub async fn ai_discover_opr_providers() -> Vec<DiscoveredOprProvider> {
    let mut discovered = tauri::async_runtime::spawn_blocking(scan_opr_manifest_dirs)
        .await
        .unwrap_or_default();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(650))
        .connect_timeout(Duration::from_millis(450))
        .build()
        .ok();

    if let Some(client) = client {
        // 1. Query local OPR HTTP aggregator if running
        if let Ok(resp) = client
            .get("http://127.0.0.1:49152/opr/v1/providers")
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<Value>().await {
                    let arr = json
                        .get("providers")
                        .or_else(|| json.get("data"))
                        .and_then(|v| v.as_array())
                        .or_else(|| json.as_array())
                        .cloned()
                        .unwrap_or_default();
                    for (idx, item) in arr.iter().enumerate() {
                        let fallback = format!("opr-{}", idx + 1);
                        if let Some(p) = parse_opr_manifest_json(item, &fallback, "opr-http") {
                            discovered.push(p);
                        }
                    }
                }
            }
        }

        // 2. Probe well-known local OpenAI-compatible ports concurrently
        let candidates = [
            ("lm-studio", "LM Studio", "http://127.0.0.1:1234/v1"),
            ("llama-cpp", "llama.cpp", "http://127.0.0.1:8080/v1"),
            ("vllm", "vLLM", "http://127.0.0.1:8000/v1"),
            ("jan", "Jan Local API", "http://127.0.0.1:1337/v1"),
        ];
        let mut tasks = Vec::new();
        for (id, name, base) in candidates {
            let c = client.clone();
            tasks.push(async move {
                let url = format!("{base}/models");
                let resp = c.get(&url).send().await.ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let json: Value = resp.json().await.ok()?;
                let arr = json
                    .get("data")
                    .and_then(|d| d.as_array())
                    .or_else(|| json.as_array())
                    .cloned()
                    .unwrap_or_default();
                let models: Vec<String> = arr
                    .iter()
                    .filter_map(|m| {
                        m.get("id")
                            .and_then(|v| v.as_str())
                            .or_else(|| m.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect();
                Some(DiscoveredOprProvider {
                    id: id.to_string(),
                    name: name.to_string(),
                    base_url: base.to_string(),
                    models,
                    source: "local-port".to_string(),
                })
            });
        }
        let port_results = futures_util::future::join_all(tasks).await;
        for item in port_results.into_iter().flatten() {
            discovered.push(item);
        }
    }

    // Deduplicate by normalized base_url, merging models if needed
    let mut deduped: Vec<DiscoveredOprProvider> = Vec::new();
    for item in discovered {
        if let Some(existing) = deduped.iter_mut().find(|d| d.base_url == item.base_url) {
            for m in item.models {
                if !existing.models.contains(&m) {
                    existing.models.push(m);
                }
            }
        } else {
            deduped.push(item);
        }
    }
    deduped
}

// Keychain commands are `async` + `spawn_blocking` on purpose. A plain
// `#[tauri::command] fn` runs on the main thread, and a keychain read can
// block there for as long as macOS shows its "allow access" prompt — which
// it does after any change to the app's signature (an update, a dev build).
// The whole window froze until the prompt was answered, and the prompt is
// easy to lose behind other windows (found 2026-10-07 opening Settings,
// which asks `ai_has_key` straight away).
#[tauri::command]
pub async fn ai_set_key(app: AppHandle, provider: String, key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        ai_keystore::prime_config_dir(&app);
        ai_keystore::set_key(&provider, &key)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ai_has_key(
    app: AppHandle,
    provider: String,
    key_slot: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ai_keystore::prime_config_dir(&app);
        if let Some(slot) = key_slot
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if ai_keystore::has_key(slot).unwrap_or(false) {
                return Ok(true);
            }
        }
        ai_keystore::has_key(&provider)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ai_clear_key(app: AppHandle, provider: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        ai_keystore::prime_config_dir(&app);
        ai_keystore::clear_key(&provider)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_key(provider: &str) -> Result<String, String> {
    ai_keystore::read_key(provider)
}

/// Public counterpart of `read_key`. The recipe runner (and any future
/// outside-of-`ai_chat` caller that wants to drive `run_chat_*_loop`) needs
/// this to fetch the per-provider key the same way the streaming
/// entrypoint does. No new logic — just delegates to the keystore.
pub fn get_api_key(provider: &str) -> Result<String, String> {
    read_key(provider)
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn ai_cancel(request_id: String) -> Result<(), String> {
    if let Ok(map) = CANCEL_FLAGS.lock() {
        if let Some(flag) = map.get(&request_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Streaming entrypoint
// ---------------------------------------------------------------------------

/// v4.0 pillar 1 — multi-turn chat streaming entrypoint with tool-call loop.
///
/// Returns a request id; events are emitted on:
///   - `solomd://ai-chunk` — streaming text deltas
///   - `solomd://ai-tool-call` — about to dispatch a tool (C3.2 step 1)
///   - `solomd://ai-tool-result` — tool returned (C3.2 step 3)
///   - `solomd://ai-done` — final assistant turn ended cleanly
///   - `solomd://ai-error` — any failure
///   - `solomd://ai-run-started` — emitted right after run dir is created;
///                                 carries the run_id for trace replay UI
///
/// Workspace persistence: when `run_id` is absent and `workspace` is
/// provided, ai_chat mints a new run dir under
/// `<workspace>/.solomd/agent-runs/<run-id>/` and persists the conversation
/// + every tool call to `trace.jsonl` + `run.md` per C1 / C2.
///
/// Ollama path stays single-turn — we don't wire tools because the open
/// models we ship don't reliably emit tool_use blocks. Degrades gracefully:
/// if the user has tools enabled but selects Ollama, the chat just runs
/// without tool calls.
#[tauri::command]
pub async fn ai_chat(app: AppHandle, request: ChatRequest) -> Result<String, String> {
    // #102 — prime the config dir so the Android encrypted-file key backend
    // can resolve its path before `read_key` runs below.
    ai_keystore::prime_config_dir(&app);
    let request_id = request
        .request_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(make_request_id);
    let cancel = register_cancel_flag(&request_id);

    let format = wire_format(
        &request
            .api_format
            .clone()
            .unwrap_or_else(|| request.provider.clone()),
    );

    // Ollama and self-hosted OpenAI-compatible servers have no account
    // behind them: an absent key is the normal case, not a failure.
    let api_key = match resolve_request_api_key(&format, &request.provider, request.key_slot.as_deref()) {
        Ok(k) => k,
        Err(e) => {
            drop_cancel_flag(&request_id);
            return Err(e);
        }
    };

    // Set up the run handle if a workspace was supplied. We can't fail the
    // command outright if the dir creation hits a permission error — the
    // chat should still happen, just without on-disk persistence. In that
    // case `run_handle` stays None and trace writes silently no-op.
    let run_handle: Option<Arc<RunHandle>> = match (&request.run_id, &request.workspace) {
        (Some(_run_id), Some(_ws)) => {
            // P3 will land "attach to existing run". For v4.0, panel chats
            // always start a fresh run; this branch is a placeholder.
            None
        }
        (None, Some(ws)) if !ws.is_empty() => {
            let path = std::path::Path::new(ws);
            match RunHandle::start(
                path,
                RunKind::Panel,
                &request.provider,
                &request.model,
                None,
            ) {
                Ok(h) => {
                    let h = Arc::new(h);
                    let _ = app.emit(
                        "solomd://ai-run-started",
                        RunStartedEvent {
                            request_id: request_id.clone(),
                            run_id: h.run_id.clone(),
                        },
                    );
                    Some(h)
                }
                Err(_e) => None,
            }
        }
        _ => None,
    };

    // Persist the user prompt(s) into run.md / trace.jsonl up front so
    // partial runs are inspectable.
    if let Some(rh) = &run_handle {
        for m in &request.messages {
            if m.role == "system" {
                let _ = rh.append_trace(TraceStep {
                    kind: "prompt".to_string(),
                    role: Some("system".to_string()),
                    content: Some(m.content.clone()),
                    ..Default::default()
                });
            }
        }
        if let Some(last_user) = request
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "user")
            .cloned()
        {
            let _ = rh.append_trace(TraceStep {
                kind: "prompt".to_string(),
                role: Some("user".to_string()),
                content: Some(last_user.content.clone()),
                ..Default::default()
            });
            let _ = rh.append_run_md(&format!("## User\n\n{}\n\n", last_user.content));
        }
    }

    let id_for_task = request_id.clone();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        // Each provider runner now returns `(full_text, tokens_in_total,
        // tokens_out_total)` so the panel can persist real numbers into
        // meta.json + the run_ended trace step. The cost is computed
        // here with the shared pricing table — provider+model aware,
        // 0 for unknown pairs.
        let result: Result<(String, u64, u64), String> = match format.as_str() {
            "openai" => {
                run_chat_openai_loop(
                    &app_clone,
                    &id_for_task,
                    &request,
                    &api_key,
                    cancel.clone(),
                    run_handle.clone(),
                )
                .await
            }
            "anthropic" => {
                run_chat_anthropic_loop(
                    &app_clone,
                    &id_for_task,
                    &request,
                    &api_key,
                    cancel.clone(),
                    run_handle.clone(),
                )
                .await
            }
            "ollama" => {
                run_chat_ollama(&app_clone, &id_for_task, &request, cancel.clone()).await
            }
            other => Err(format!("unknown api_format: {other}")),
        };

        match &result {
            Ok((full_text, tokens_in, tokens_out)) => {
                let cost = pricing::estimate_cost_usd(
                    &request.provider,
                    &request.model,
                    *tokens_in,
                    *tokens_out,
                );
                if let Some(rh) = &run_handle {
                    let _ = rh.append_run_md(&format!("## Assistant\n\n{}\n\n", full_text));
                    let _ = rh.finish("ok", *tokens_in, *tokens_out, cost, None);
                }
                let _ = app_clone.emit(
                    "solomd://ai-done",
                    DoneEvent {
                        request_id: id_for_task.clone(),
                        full_text: full_text.clone(),
                    },
                );
            }
            Err(err) => {
                if let Some(rh) = &run_handle {
                    let status = if err == "cancelled" { "cancelled" } else { "error" };
                    // We don't have per-turn totals on the error path —
                    // the runner returned early. Persist 0/0 + 0 cost and
                    // let the user see the "error" status; partial token
                    // counts can be read from any model_done lines in the
                    // trace.jsonl if needed.
                    let _ = rh.finish(status, 0, 0, 0.0, Some(err.clone()));
                }
                let _ = app_clone.emit(
                    "solomd://ai-error",
                    ErrorEvent {
                        request_id: id_for_task.clone(),
                        error: err.clone(),
                    },
                );
            }
        }
        drop_cancel_flag(&id_for_task);
    });

    Ok(request_id)
}

/// Kicks off a streaming AI rewrite. Returns the synthetic request id; the
/// caller listens for `solomd://ai-chunk`, `solomd://ai-done`, and
/// `solomd://ai-error` events filtered by that id.
#[tauri::command]
pub async fn ai_rewrite(app: AppHandle, request: RewriteRequest) -> Result<String, String> {
    // #102 — prime the config dir so the Android encrypted-file key backend
    // can resolve its path before `read_key` runs below.
    ai_keystore::prime_config_dir(&app);
    let request_id = request
        .request_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(make_request_id);
    let cancel = register_cancel_flag(&request_id);

    // Resolve which wire format to use: explicit `api_format` from the
    // frontend, or the legacy `provider` value as a fallback. Apply the
    // `local` → `ollama` alias here too so Recipes (v4.0 P2) that say
    // `provider: local` work without a separate code path.
    let format = wire_format(
        &request
            .api_format
            .clone()
            .unwrap_or_else(|| request.provider.clone()),
    );

    // Ollama and self-hosted OpenAI-compatible servers don't need a key —
    // every hosted provider does.
    let api_key = match resolve_request_api_key(&format, &request.provider, request.key_slot.as_deref()) {
        Ok(k) => k,
        Err(e) => {
            drop_cancel_flag(&request_id);
            return Err(e);
        }
    };

    let id_for_task = request_id.clone();
    tauri::async_runtime::spawn(async move {
        let result = match format.as_str() {
            "openai" => run_openai(&app, &id_for_task, &request, &api_key, cancel.clone()).await,
            "anthropic" => {
                run_anthropic(&app, &id_for_task, &request, &api_key, cancel.clone()).await
            }
            "ollama" => run_ollama(&app, &id_for_task, &request, cancel.clone()).await,
            other => Err(format!("unknown api_format: {other}")),
        };

        match result {
            Ok(full_text) => {
                let _ = app.emit(
                    "solomd://ai-done",
                    DoneEvent {
                        request_id: id_for_task.clone(),
                        full_text,
                    },
                );
            }
            Err(err) => {
                let _ = app.emit(
                    "solomd://ai-error",
                    ErrorEvent {
                        request_id: id_for_task.clone(),
                        error: err,
                    },
                );
            }
        }
        drop_cancel_flag(&id_for_task);
    });

    Ok(request_id)
}

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

fn build_user_message(req: &RewriteRequest) -> String {
    format!("{}\n\nText:\n{}", req.user, req.selection)
}

/// Reads the Windows system proxy from the registry
/// (`HKCU\...\Internet Settings`, the same values the "Proxy settings" page
/// writes). reqwest only honours `HTTP(S)_PROXY` / `ALL_PROXY` environment
/// variables, so users who turn the proxy on from Windows Settings (Clash,
/// v2ray, corporate gateways) get **no** proxy here — every request goes
/// direct and remote endpoints time out, which surfaces in the UI as
/// "verification failed" / "no models".
#[cfg(windows)]
fn windows_system_proxy() -> Option<(String, Option<String>)> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    let server = server.trim().to_string();
    if server.is_empty() {
        return None;
    }
    // ProxyServer is either "host:port" or
    // "http=host:port;https=host:port;ftp=..."
    let pick = |scheme: &str| -> Option<String> {
        server.split(';').find_map(|part| {
            part.trim()
                .strip_prefix(&format!("{scheme}="))
                .map(|rest| rest.trim().to_string())
        })
    };
    let raw = pick("https")
        .or_else(|| pick("http"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            server
                .split(';')
                .map(|p| p.trim())
                .find(|p| !p.is_empty() && !p.contains('='))
                .unwrap_or("")
                .to_string()
        });
    if raw.is_empty() {
        return None;
    }
    let url = if raw.contains("://") {
        raw
    } else {
        format!("http://{raw}")
    };
    let bypass: Option<String> = key.get_value("ProxyOverride").ok();
    Some((url, bypass))
}

/// Cached HTTP clients keyed by `(timeout_secs, chosen_proxy, bypass)` so
/// macOS doesn't pay a ~3-4s Keychain root-cert scan on every AI request when
/// `rustls-tls-native-roots` is enabled (#866), while still picking up any
/// runtime proxy change immediately.
static AI_HTTP_CLIENT_CACHE: Lazy<
    Mutex<HashMap<(u64, Option<String>, Option<String>), reqwest::Client>>,
> = Lazy::new(|| Mutex::new(HashMap::new()));

/// HTTP client that honours the environment proxies and, on Windows, the
/// system proxy as well. Environment variables win; localhost always stays
/// direct, and the system bypass list is merged into the no-proxy set.
fn ai_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    let mut env_proxy: Option<String> = None;
    for var in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(v) = std::env::var(var) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                env_proxy = Some(v);
                break;
            }
        }
    }
    #[cfg(windows)]
    let sys = windows_system_proxy();
    #[cfg(not(windows))]
    let sys: Option<(String, Option<String>)> = None;

    let chosen = env_proxy.or_else(|| sys.as_ref().map(|(u, _)| u.clone()));
    let bypass = sys.as_ref().and_then(|(_, b)| b.clone());
    let cache_key = (timeout.as_secs(), chosen.clone(), bypass.clone());
    if let Ok(guard) = AI_HTTP_CLIENT_CACHE.lock() {
        if let Some(cached) = guard.get(&cache_key) {
            return Ok(cached.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(20))
        // Disable reqwest's implicit env-proxy so it is added exactly once
        // below (otherwise env + explicit proxy stack into two hops).
        .no_proxy();

    if let Some(p) = chosen {
        let mut proxy = reqwest::Proxy::all(&p).map_err(|e| format!("bad proxy {p}: {e}"))?;
        let mut no = String::from("localhost,127.0.0.1,[::1],0.0.0.0");
        if let Some(bypass_str) = bypass.as_ref() {
            for item in bypass_str.split(';') {
                let item = item.trim();
                if item.is_empty() || item == "<local>" {
                    continue;
                }
                no.push(',');
                no.push_str(item);
            }
        }
        if let Some(np) = reqwest::NoProxy::from_string(&no) {
            proxy = proxy.no_proxy(Some(np));
        }
        builder = builder.proxy(proxy);
    }
    let client = builder
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;
    if let Ok(mut guard) = AI_HTTP_CLIENT_CACHE.lock() {
        guard.insert(cache_key, client.clone());
    }
    Ok(client)
}

fn http_client() -> Result<reqwest::Client, String> {
    // Generous timeout per request; streaming connections can be long.
    ai_http_client(Duration::from_secs(180))
}

fn cancelled() -> String {
    "cancelled".to_string()
}

fn emit_chunk(app: &AppHandle, request_id: &str, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let _ = app.emit(
        "solomd://ai-chunk",
        ChunkEvent {
            request_id: request_id.to_string(),
            chunk: chunk.to_string(),
        },
    );
}

// --- OpenAI -----------------------------------------------------------------

async fn run_openai(
    app: &AppHandle,
    request_id: &str,
    req: &RewriteRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    let base = openai_base(req.base_url.as_deref());
    // Convention: base URL already includes the version path (`/v1`,
    // `/api/v3`, `/v1beta/openai`, etc.) — same as the OpenAI SDK default.
    // The Rust side just appends `/chat/completions`.
    let url = format!("{base}/chat/completions");

    let effort = normalize_thinking_effort(req.thinking_effort.as_deref());
    let build_rewrite_body = |with_effort: bool| -> Value {
        let mut b = serde_json::json!({
            "model": req.model,
            "stream": true,
            "messages": [
                {"role": "system", "content": req.system},
                {"role": "user", "content": build_user_message(req)},
            ],
        });
        if with_effort {
            if let Some(eff) = effort {
                b["reasoning_effort"] = Value::String(eff.to_string());
            }
        }
        b
    };

    let client = http_client()?;
    let mut resp = with_provider_headers(with_optional_bearer(client.post(&url), api_key), &req.provider, &base, request_id)
        .header("content-type", "application/json")
        .json(&build_rewrite_body(effort.is_some()))
        .send()
        .await
        .map_err(|e| format!("openai request failed: {e}"))?;

    if !resp.status().is_success() && effort.is_some() {
        let status = resp.status();
        if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
            resp = with_provider_headers(with_optional_bearer(client.post(&url), api_key), &req.provider, &base, request_id)
                .header("content-type", "application/json")
                .json(&build_rewrite_body(false))
                .send()
                .await
                .map_err(|e| format!("openai request failed: {e}"))?;
        }
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("openai {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("openai stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        // Process complete SSE events terminated by blank line.
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            // Drop the boundary (\n\n or \r\n\r\n).
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                if payload == "[DONE]" {
                    return Ok(full);
                }
                let json: serde_json::Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if let Some(content) = json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("delta"))
                    .and_then(|d| d.get("content"))
                    .and_then(|s| s.as_str())
                {
                    if !content.is_empty() {
                        full.push_str(content);
                        emit_chunk(app, request_id, content);
                    }
                }
            }
        }
    }
    Ok(full)
}

/// Legacy single-turn OpenAI chat — retained for the off chance that v3.x
/// callers still hit it. v4.0's panel goes through `run_chat_openai_loop`.
#[allow(dead_code)]
async fn run_chat_openai(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    let base = openai_base(req.base_url.as_deref());
    let url = format!("{base}/chat/completions");

    let messages_json: Vec<serde_json::Value> = req
        .messages
        .iter()
        .map(|m| serde_json::json!({"role": m.role, "content": m.content}))
        .collect();

    let body = serde_json::json!({
        "model": req.model,
        "stream": true,
        "messages": messages_json,
    });

    let client = http_client()?;
    let resp = with_provider_headers(with_optional_bearer(client.post(&url), api_key), &req.provider, &base, request_id)
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("openai request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("openai {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("openai stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                if payload == "[DONE]" {
                    return Ok(full);
                }
                let json: serde_json::Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if let Some(content) = json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("delta"))
                    .and_then(|d| d.get("content"))
                    .and_then(|s| s.as_str())
                {
                    if !content.is_empty() {
                        full.push_str(content);
                        emit_chunk(app, request_id, content);
                    }
                }
            }
        }
    }
    Ok(full)
}

// --- Anthropic --------------------------------------------------------------

async fn run_anthropic(
    app: &AppHandle,
    request_id: &str,
    req: &RewriteRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    let base = req
        .base_url
        .as_ref()
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://api.anthropic.com".to_string());
    let url = format!("{base}/v1/messages");

    let thinking_cfg = anthropic_thinking_budget(req.thinking_effort.as_deref());
    let build_anth_body = |with_thinking: bool| -> Value {
        let mut b = serde_json::json!({
            "model": req.model,
            "system": req.system,
            "messages": [
                {"role": "user", "content": build_user_message(req)},
            ],
            "stream": true,
            "max_tokens": 4096,
        });
        if with_thinking {
            if let Some((budget, max_tok)) = thinking_cfg {
                b["max_tokens"] = serde_json::json!(max_tok);
                b["thinking"] = serde_json::json!({
                    "type": "enabled",
                    "budget_tokens": budget,
                });
            }
        }
        b
    };

    let client = http_client()?;
    let mut resp = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&build_anth_body(thinking_cfg.is_some()))
        .send()
        .await
        .map_err(|e| format!("anthropic request failed: {e}"))?;

    if !resp.status().is_success() && thinking_cfg.is_some() {
        let status = resp.status();
        if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
            resp = client
                .post(&url)
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01")
                .header("content-type", "application/json")
                .json(&build_anth_body(false))
                .send()
                .await
                .map_err(|e| format!("anthropic request failed: {e}"))?;
        }
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("anthropic {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("anthropic stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            // Anthropic SSE: `event: <type>\ndata: <json>`. We only need the
            // `data:` line; type is encoded in the JSON's `type` field too.
            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                let json: serde_json::Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let kind = json.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match kind {
                    "content_block_delta" => {
                        if let Some(text) = json
                            .get("delta")
                            .and_then(|d| d.get("text"))
                            .and_then(|s| s.as_str())
                        {
                            if !text.is_empty() {
                                full.push_str(text);
                                emit_chunk(app, request_id, text);
                            }
                        }
                    }
                    "message_stop" => {
                        return Ok(full);
                    }
                    "error" => {
                        let msg = json
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("anthropic stream error");
                        return Err(msg.to_string());
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(full)
}

/// Legacy single-turn Anthropic chat — retained for callers still routed
/// outside the tool-call loop. Panel goes through `run_chat_anthropic_loop`.
#[allow(dead_code)]
async fn run_chat_anthropic(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    let base = req
        .base_url
        .as_ref()
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://api.anthropic.com".to_string());
    let url = format!("{base}/v1/messages");

    // Anthropic separates `system` from `messages`. Pull every system-role
    // message out of the chat history into a single concatenated system
    // string; everything else stays in `messages`. (Adjacent user / assistant
    // alternation is the caller's responsibility.)
    let system_str = req
        .messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.clone())
        .collect::<Vec<_>>()
        .join("\n\n");
    let chat_msgs: Vec<serde_json::Value> = req
        .messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| serde_json::json!({"role": m.role, "content": m.content}))
        .collect();

    let body = serde_json::json!({
        "model": req.model,
        "system": system_str,
        "messages": chat_msgs,
        "stream": true,
        "max_tokens": 4096,
    });

    let client = http_client()?;
    let resp = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("anthropic request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("anthropic {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("anthropic stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                let json: serde_json::Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let kind = json.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match kind {
                    "content_block_delta" => {
                        if let Some(text) = json
                            .get("delta")
                            .and_then(|d| d.get("text"))
                            .and_then(|s| s.as_str())
                        {
                            if !text.is_empty() {
                                full.push_str(text);
                                emit_chunk(app, request_id, text);
                            }
                        }
                    }
                    "message_stop" => {
                        // This legacy single-turn path is the rewrite
                        // overlay's Anthropic runner — usage capture not
                        // wired (rewrite UI doesn't surface a cost
                        // footer); the v4.0 panel goes through
                        // run_chat_anthropic_loop above.
                        return Ok(full);
                    }
                    "error" => {
                        let msg = json
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("anthropic stream error");
                        return Err(msg.to_string());
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(full)
}

// --- Ollama -----------------------------------------------------------------

async fn run_ollama(
    app: &AppHandle,
    request_id: &str,
    req: &RewriteRequest,
    cancel: Arc<AtomicBool>,
) -> Result<String, String> {
    let base = ollama_addr::base_url(req.base_url.as_deref());
    let url = format!("{base}/api/chat");

    let body = serde_json::json!({
        "model": req.model,
        "stream": true,
        "messages": [
            {"role": "system", "content": req.system},
            {"role": "user", "content": build_user_message(req)},
        ],
    });

    let client = http_client()?;
    let resp = client
        .post(&url)
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("ollama request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("ollama {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("ollama stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        // Ollama emits one JSON object per line.
        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].trim().to_string();
            buf = buf[nl + 1..].to_string();
            if line.is_empty() {
                continue;
            }
            let json: serde_json::Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Some(content) = json
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|s| s.as_str())
            {
                if !content.is_empty() {
                    full.push_str(content);
                    emit_chunk(app, request_id, content);
                }
            }
            if json.get("done").and_then(|b| b.as_bool()).unwrap_or(false) {
                return Ok(full);
            }
            if let Some(err) = json.get("error").and_then(|s| s.as_str()) {
                return Err(format!("ollama: {err}"));
            }
        }
    }
    Ok(full)
}

pub async fn run_chat_ollama(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    cancel: Arc<AtomicBool>,
) -> Result<(String, u64, u64), String> {
    let base = ollama_addr::base_url(req.base_url.as_deref());
    let url = format!("{base}/api/chat");

    let messages_json: Vec<serde_json::Value> = req
        .messages
        .iter()
        .map(|m| serde_json::json!({"role": m.role, "content": m.content}))
        .collect();

    let body = serde_json::json!({
        "model": req.model,
        "stream": true,
        "messages": messages_json,
    });

    let client = http_client()?;
    let resp = client
        .post(&url)
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("ollama request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("ollama {status}: {txt}"));
    }

    let mut full = String::new();
    let mut buf = String::new();
    // Ollama's final `done: true` chunk carries `prompt_eval_count` (input
    // tokens consumed by the prompt + system) and `eval_count` (output
    // tokens generated). Cost lookup is 0 for ollama anyway, but we still
    // surface the counts for the trace footer + Recent Runs list.
    let mut tokens_in: u64 = 0;
    let mut tokens_out: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("ollama stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].trim().to_string();
            buf = buf[nl + 1..].to_string();
            if line.is_empty() {
                continue;
            }
            let json: serde_json::Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Some(content) = json
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|s| s.as_str())
            {
                if !content.is_empty() {
                    full.push_str(content);
                    emit_chunk(app, request_id, content);
                }
            }
            // `prompt_eval_count` / `eval_count` are typically only present
            // on the final `done: true` chunk, but read them every chunk
            // and keep the latest non-zero values just in case a build
            // backports them earlier.
            if let Some(n) = json.get("prompt_eval_count").and_then(|v| v.as_u64()) {
                if n > tokens_in {
                    tokens_in = n;
                }
            }
            if let Some(n) = json.get("eval_count").and_then(|v| v.as_u64()) {
                if n > tokens_out {
                    tokens_out = n;
                }
            }
            if json.get("done").and_then(|b| b.as_bool()).unwrap_or(false) {
                return Ok((full, tokens_in, tokens_out));
            }
            if let Some(err) = json.get("error").and_then(|s| s.as_str()) {
                return Err(format!("ollama: {err}"));
            }
        }
    }
    Ok((full, tokens_in, tokens_out))
}

// ---------------------------------------------------------------------------
// v4.0 — tool-call loops (Anthropic + OpenAI)
// ---------------------------------------------------------------------------

/// Single LLM turn that may emit either text-only or tool_use blocks.
/// Returned to the loop so it can decide whether to dispatch tools and
/// re-iterate.
#[derive(Debug, Default, Clone)]
struct TurnOutcome {
    text: String,
    /// MiniMax Flash returns thinking separately; replay it on tool continuations.
    reasoning_content: String,
    /// `tool_use` blocks parsed from the stream. Empty when the model
    /// finished with text-only. Each entry: (tool_call_id, name, args_json).
    tool_uses: Vec<(String, String, Value)>,
    /// `stop_reason` (Anthropic) / `finish_reason` (OpenAI) verbatim.
    finish_reason: String,
    /// Provider-specific passthrough fields on the tool_call object that
    /// must be echoed back verbatim on the next turn. Today this captures
    /// Gemini's `extra_content.google.thought_signature` (its OpenAI-compat
    /// layer 400s on the next request without it). Keyed by tool_call_id;
    /// only populated by the OpenAI-format streaming parser.
    tool_extras: std::collections::HashMap<String, Value>,
    /// Usage extracted from this turn's stream end. Sum across loop
    /// iterations to get the run-level totals. Stays at 0 when the
    /// provider didn't emit a `usage` block (some self-hosted
    /// OpenAI-compat servers and older models skip it).
    tokens_in: u64,
    tokens_out: u64,
}

/// Build the Anthropic-flavored `tools: [...]` array from the requested
/// tool list. Strips write-tools when `allow_write` is false.
fn build_anthropic_tools(req: &ChatRequest) -> Value {
    let allow_write = req.allow_write.unwrap_or(false);
    // #247 — the default set has to follow `allow_write`. It used to be
    // READ_TOOLS unconditionally, and the filter below can only *remove*
    // entries, never add one — so `write_note` / `append_to_note` were never
    // offered to the model no matter what the Agent-panel toggle said. The
    // chat panel sends `tools: null`, which is exactly this branch; recipes
    // pass an explicit list and so were unaffected, which is why writing
    // worked there and only there.
    let names: Vec<String> = match &req.tools {
        Some(v) => v.clone(),
        None if allow_write => agent_tools::all_tools().iter().map(|s| s.to_string()).collect(),
        None => agent_tools::READ_TOOLS.iter().map(|s| s.to_string()).collect(),
    };
    let arr: Vec<Value> = names
        .iter()
        .filter(|n| allow_write || !agent_tools::is_write_tool(n))
        .filter_map(|n| {
            agent_tools::tool_descriptor(n).map(|(desc, schema)| {
                serde_json::json!({
                    "name": n,
                    "description": desc,
                    "input_schema": schema,
                })
            })
        })
        .collect();
    Value::Array(arr)
}

/// OpenAI-flavored tool array — wraps the same schema as
/// `{"type":"function","function":{...}}`.
fn build_openai_tools(req: &ChatRequest) -> Value {
    let allow_write = req.allow_write.unwrap_or(false);
    // #247 — the default set has to follow `allow_write`. It used to be
    // READ_TOOLS unconditionally, and the filter below can only *remove*
    // entries, never add one — so `write_note` / `append_to_note` were never
    // offered to the model no matter what the Agent-panel toggle said. The
    // chat panel sends `tools: null`, which is exactly this branch; recipes
    // pass an explicit list and so were unaffected, which is why writing
    // worked there and only there.
    let names: Vec<String> = match &req.tools {
        Some(v) => v.clone(),
        None if allow_write => agent_tools::all_tools().iter().map(|s| s.to_string()).collect(),
        None => agent_tools::READ_TOOLS.iter().map(|s| s.to_string()).collect(),
    };
    let arr: Vec<Value> = names
        .iter()
        .filter(|n| allow_write || !agent_tools::is_write_tool(n))
        .filter_map(|n| {
            agent_tools::tool_descriptor(n).map(|(desc, schema)| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": n,
                        "description": desc,
                        "parameters": schema,
                    }
                })
            })
        })
        .collect();
    Value::Array(arr)
}

/// Resolve the workspace path the loop should pass to `dispatch_tool`. We
/// need it for every tool. If the request didn't carry one, tools that
/// require workspace access fail loudly — better than silently using $CWD.
fn workspace_from_req(req: &ChatRequest) -> Option<PathBuf> {
    req.workspace
        .as_ref()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Trim a result Value to a string preview suitable for the trace's
/// truncated `result` field. Keeps the full JSON in memory only briefly.
fn json_preview(v: &Value) -> String {
    match serde_json::to_string(v) {
        Ok(s) => s,
        Err(_) => v.to_string(),
    }
}

// ---- Anthropic tool-call loop --------------------------------------------

pub async fn run_chat_anthropic_loop(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
    run_handle: Option<Arc<RunHandle>>,
) -> Result<(String, u64, u64), String> {
    let cap = req.tool_loop_cap.unwrap_or(8).max(1).min(20);
    let workspace = workspace_from_req(req);
    // Accumulate run-level token totals across each turn. Anthropic
    // resets `usage` per request, so summing per-turn is the right move.
    let mut tokens_in_total: u64 = 0;
    let mut tokens_out_total: u64 = 0;

    // Anthropic uses a separate `system` field. Pull system messages out.
    let system_str = req
        .messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.clone())
        .collect::<Vec<_>>()
        .join("\n\n");
    // Build initial chat history. Each item is a serde_json `Value` so we
    // can append assistant tool_use blocks + tool_result blocks across turns
    // without re-typing structs.
    let mut history: Vec<Value> = req
        .messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            // Tool messages are special — Anthropic represents them as a
            // user message with a `tool_result` content block. The frontend
            // doesn't usually pre-fill these (the loop generates them).
            if m.role == "tool" {
                serde_json::json!({
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": m.tool_call_id.clone().unwrap_or_default(),
                        "content": m.content.clone(),
                    }]
                })
            } else {
                serde_json::json!({"role": m.role, "content": m.content})
            }
        })
        .collect();

    let tools = build_anthropic_tools(req);
    let tools_n = tools.as_array().map(|a| a.len() as u64).unwrap_or(0);
    let mut last_text = String::new();

    for iter in 0..cap {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        if let Some(rh) = &run_handle {
            let _ = rh.append_trace(TraceStep {
                kind: "model_call".to_string(),
                provider: Some("anthropic".to_string()),
                model: Some(req.model.clone()),
                messages_n: Some(history.len() as u64),
                tools_n: Some(tools_n),
                ..Default::default()
            });
        }
        let outcome = anthropic_one_turn(
            app,
            request_id,
            req,
            api_key,
            &system_str,
            &history,
            &tools,
            cancel.clone(),
        )
        .await?;
        // Sum per-turn usage into the run-level totals. Anthropic returns
        // fresh numbers each turn (not cumulative) so plain addition works.
        tokens_in_total = tokens_in_total.saturating_add(outcome.tokens_in);
        tokens_out_total = tokens_out_total.saturating_add(outcome.tokens_out);
        if let Some(rh) = &run_handle {
            let _ = rh.append_trace(TraceStep {
                kind: "model_done".to_string(),
                provider: Some("anthropic".to_string()),
                model: Some(req.model.clone()),
                text: Some(outcome.text.clone()),
                finish_reason: Some(outcome.finish_reason.clone()),
                tokens_in: Some(outcome.tokens_in),
                tokens_out: Some(outcome.tokens_out),
                ..Default::default()
            });
        }
        last_text = outcome.text.clone();

        // No tool_use blocks → done.
        if outcome.tool_uses.is_empty() {
            return Ok((last_text, tokens_in_total, tokens_out_total));
        }

        // Hit cap on the *previous* iteration check — safe since cap >= 1.
        if iter + 1 >= cap {
            // Treat as final turn even though the model wanted to call a tool.
            return Ok((last_text, tokens_in_total, tokens_out_total));
        }

        // Append the assistant message verbatim (text + tool_use blocks).
        let mut assistant_blocks: Vec<Value> = Vec::new();
        if !outcome.text.is_empty() {
            assistant_blocks.push(serde_json::json!({"type":"text","text": outcome.text}));
        }
        for (id, name, args) in &outcome.tool_uses {
            assistant_blocks.push(serde_json::json!({
                "type": "tool_use",
                "id": id,
                "name": name,
                "input": args,
            }));
        }
        history.push(serde_json::json!({
            "role": "assistant",
            "content": assistant_blocks,
        }));

        // Dispatch each tool, append a single user message containing all
        // tool_result blocks (Anthropic's expected pairing).
        let mut result_blocks: Vec<Value> = Vec::new();
        for (id, name, args) in outcome.tool_uses.iter() {
            // Emit tool-call event.
            let _ = app.emit(
                "solomd://ai-tool-call",
                ToolCallEvent {
                    request_id: request_id.to_string(),
                    run_id: run_handle
                        .as_ref()
                        .map(|h| h.run_id.clone())
                        .unwrap_or_default(),
                    tool_call_id: id.clone(),
                    tool: name.clone(),
                    args: args.clone(),
                },
            );
            if let Some(rh) = &run_handle {
                let _ = rh.append_trace(TraceStep {
                    kind: "tool_call".to_string(),
                    tool: Some(name.clone()),
                    args: Some(args.clone()),
                    tool_call_id: Some(id.clone()),
                    ..Default::default()
                });
                let _ = rh.append_run_md(&format!(
                    "### Tool: {} {}\n\n",
                    name,
                    serde_json::to_string(args).unwrap_or_default()
                ));
            }

            let (result_value, error_str) = match &workspace {
                Some(ws) => match agent_tools::dispatch_tool(app, ws, name, args.clone()).await {
                    Ok(v) => (v, None),
                    Err(e) => (Value::String(e.clone()), Some(e)),
                },
                None => {
                    let err = "no workspace provided".to_string();
                    (Value::String(err.clone()), Some(err))
                }
            };
            let preview = json_preview(&result_value);
            // Emit tool-result event.
            let _ = app.emit(
                "solomd://ai-tool-result",
                ToolResultEvent {
                    request_id: request_id.to_string(),
                    run_id: run_handle
                        .as_ref()
                        .map(|h| h.run_id.clone())
                        .unwrap_or_default(),
                    tool_call_id: id.clone(),
                    result: result_value.clone(),
                    error: error_str.clone(),
                },
            );
            if let Some(rh) = &run_handle {
                let _ = rh.append_trace(TraceStep {
                    kind: "tool_result".to_string(),
                    tool_call_id: Some(id.clone()),
                    result: Some(preview.clone()),
                    error: error_str.clone(),
                    ..Default::default()
                });
                let body_preview: String = preview.chars().take(2048).collect();
                let _ = rh.append_run_md(&format!("```\n{}\n```\n\n", body_preview));
            }
            result_blocks.push(serde_json::json!({
                "type": "tool_result",
                "tool_use_id": id,
                "content": preview,
                "is_error": error_str.is_some(),
            }));
        }
        history.push(serde_json::json!({"role": "user", "content": result_blocks}));
    }

    // Loop exited via cap. last_text is the final assistant text we got.
    Ok((last_text, tokens_in_total, tokens_out_total))
}

async fn anthropic_one_turn(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    system_str: &str,
    history: &[Value],
    tools: &Value,
    cancel: Arc<AtomicBool>,
) -> Result<TurnOutcome, String> {
    let base = req
        .base_url
        .as_ref()
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://api.anthropic.com".to_string());
    let url = format!("{base}/v1/messages");

    let thinking_cfg = anthropic_thinking_budget(req.thinking_effort.as_deref());
    let build_turn_body = |with_thinking: bool| -> Value {
        let mut b = serde_json::json!({
            "model": req.model,
            "system": system_str,
            "messages": history,
            "stream": true,
            "max_tokens": 4096,
        });
        if tools.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
            b["tools"] = tools.clone();
        }
        if with_thinking {
            if let Some((budget, max_tok)) = thinking_cfg {
                b["max_tokens"] = serde_json::json!(max_tok);
                b["thinking"] = serde_json::json!({
                    "type": "enabled",
                    "budget_tokens": budget,
                });
            }
        }
        b
    };

    let client = http_client()?;
    let mut resp = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&build_turn_body(thinking_cfg.is_some()))
        .send()
        .await
        .map_err(|e| format!("anthropic request failed: {e}"))?;

    if !resp.status().is_success() && thinking_cfg.is_some() {
        let status = resp.status();
        if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
            resp = client
                .post(&url)
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01")
                .header("content-type", "application/json")
                .json(&build_turn_body(false))
                .send()
                .await
                .map_err(|e| format!("anthropic request failed: {e}"))?;
        }
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("anthropic {status}: {txt}"));
    }

    // Block accumulators keyed by `index` from `content_block_start`.
    // Anthropic streams: content_block_start (type=text|tool_use) →
    //   content_block_delta (text_delta or input_json_delta) →
    //   content_block_stop. Final message_delta gives `stop_reason`.
    use std::collections::BTreeMap;
    #[derive(Default)]
    struct Block {
        kind: String,         // "text" or "tool_use"
        text: String,
        tool_id: String,
        tool_name: String,
        partial_json: String, // accumulator for tool_use input_json_delta
    }
    let mut blocks: BTreeMap<u64, Block> = BTreeMap::new();
    let mut stop_reason = String::new();
    // Anthropic splits usage across two events:
    //   - `message_start` carries `usage.input_tokens` (and any cache_*
    //     fields). Output_tokens here is "1" as a placeholder.
    //   - `message_delta` near the end carries the final `usage.output_tokens`.
    // We capture both. cache_read_input_tokens is folded into tokens_in if
    // present (the user paid for it on the route either way).
    let mut tokens_in: u64 = 0;
    let mut tokens_out: u64 = 0;

    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("anthropic stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                let json: Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let kind = json.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match kind {
                    "message_start" => {
                        // `message_start` payload shape:
                        //   { "type": "message_start",
                        //     "message": { ..., "usage": { "input_tokens": N,
                        //                                  "cache_read_input_tokens": K,
                        //                                  "cache_creation_input_tokens": C,
                        //                                  "output_tokens": 1 } } }
                        if let Some(usage) = json.pointer("/message/usage") {
                            let inp = usage
                                .get("input_tokens")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let cache_read = usage
                                .get("cache_read_input_tokens")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let cache_create = usage
                                .get("cache_creation_input_tokens")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            // Anthropic bills cache_creation_input_tokens at
                            // a premium and cache_read_input_tokens at a
                            // discount, but the user's pricing table is
                            // per-token regardless — sum everything into
                            // tokens_in so downstream cost math doesn't
                            // under-count cached prefixes.
                            tokens_in = inp.saturating_add(cache_read).saturating_add(cache_create);
                        }
                    }
                    "content_block_start" => {
                        let i = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                        let block_v = json.get("content_block").cloned().unwrap_or(Value::Null);
                        let btype = block_v.get("type").and_then(|t| t.as_str()).unwrap_or("");
                        let mut b = Block::default();
                        b.kind = btype.to_string();
                        if btype == "tool_use" {
                            b.tool_id = block_v
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            b.tool_name = block_v
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                        }
                        blocks.insert(i, b);
                    }
                    "content_block_delta" => {
                        let i = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                        let delta = json.get("delta").cloned().unwrap_or(Value::Null);
                        let dtype = delta.get("type").and_then(|t| t.as_str()).unwrap_or("");
                        let entry = blocks.entry(i).or_insert_with(Block::default);
                        if dtype == "text_delta" {
                            if let Some(t) =
                                delta.get("text").and_then(|s| s.as_str())
                            {
                                if !t.is_empty() {
                                    entry.text.push_str(t);
                                    emit_chunk(app, request_id, t);
                                }
                            }
                        } else if dtype == "input_json_delta" {
                            if let Some(p) =
                                delta.get("partial_json").and_then(|s| s.as_str())
                            {
                                entry.partial_json.push_str(p);
                            }
                        }
                    }
                    "message_delta" => {
                        if let Some(d) = json.get("delta") {
                            if let Some(reason) = d.get("stop_reason").and_then(|s| s.as_str()) {
                                stop_reason = reason.to_string();
                            }
                        }
                        // `message_delta` is where Anthropic finalises
                        // output_tokens (sibling of `delta`, not nested
                        // inside it).
                        if let Some(usage) = json.get("usage") {
                            if let Some(n) = usage.get("output_tokens").and_then(|v| v.as_u64()) {
                                if n > tokens_out {
                                    tokens_out = n;
                                }
                            }
                        }
                    }
                    "message_stop" => {
                        // Drain into TurnOutcome below.
                        let mut outcome = TurnOutcome::default();
                        outcome.finish_reason = stop_reason.clone();
                        outcome.tokens_in = tokens_in;
                        outcome.tokens_out = tokens_out;
                        for (_, b) in blocks {
                            match b.kind.as_str() {
                                "text" => outcome.text.push_str(&b.text),
                                "tool_use" => {
                                    let args: Value = if b.partial_json.trim().is_empty() {
                                        Value::Object(Default::default())
                                    } else {
                                        serde_json::from_str(&b.partial_json)
                                            .unwrap_or(Value::String(b.partial_json.clone()))
                                    };
                                    outcome.tool_uses.push((b.tool_id, b.tool_name, args));
                                }
                                _ => {}
                            }
                        }
                        return Ok(outcome);
                    }
                    "error" => {
                        let msg = json
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("anthropic stream error");
                        return Err(msg.to_string());
                    }
                    _ => {}
                }
            }
        }
    }

    // Stream ended without a `message_stop` — flush whatever we got.
    let mut outcome = TurnOutcome::default();
    outcome.finish_reason = stop_reason;
    outcome.tokens_in = tokens_in;
    outcome.tokens_out = tokens_out;
    for (_, b) in blocks {
        match b.kind.as_str() {
            "text" => outcome.text.push_str(&b.text),
            "tool_use" => {
                let args: Value = if b.partial_json.trim().is_empty() {
                    Value::Object(Default::default())
                } else {
                    serde_json::from_str(&b.partial_json)
                        .unwrap_or(Value::String(b.partial_json.clone()))
                };
                outcome.tool_uses.push((b.tool_id, b.tool_name, args));
            }
            _ => {}
        }
    }
    Ok(outcome)
}

// ---- OpenAI tool-call loop -----------------------------------------------

pub async fn run_chat_openai_loop(
    app: &AppHandle,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
    run_handle: Option<Arc<RunHandle>>,
) -> Result<(String, u64, u64), String> {
    let cap = req.tool_loop_cap.unwrap_or(8).max(1).min(20);
    let workspace = workspace_from_req(req);
    // Run-level token totals — OpenAI Chat Completions resets `usage`
    // per request, so a per-turn sum is the right accounting.
    let mut tokens_in_total: u64 = 0;
    let mut tokens_out_total: u64 = 0;

    // OpenAI Chat Completions wants `messages` as flat objects with optional
    // `tool_calls` / `tool_call_id`. Build the initial array preserving any
    // tool messages from the frontend.
    let mut history: Vec<Value> = req
        .messages
        .iter()
        .map(|m| {
            if m.role == "tool" {
                serde_json::json!({
                    "role": "tool",
                    "content": m.content.clone(),
                    "tool_call_id": m.tool_call_id.clone().unwrap_or_default(),
                })
            } else {
                serde_json::json!({"role": m.role, "content": m.content})
            }
        })
        .collect();

    let tools = build_openai_tools(req);
    let tools_n = tools.as_array().map(|a| a.len() as u64).unwrap_or(0);
    let mut last_text = String::new();

    for iter in 0..cap {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        if let Some(rh) = &run_handle {
            let _ = rh.append_trace(TraceStep {
                kind: "model_call".to_string(),
                provider: Some("openai".to_string()),
                model: Some(req.model.clone()),
                messages_n: Some(history.len() as u64),
                tools_n: Some(tools_n),
                ..Default::default()
            });
        }
        let outcome = openai_one_turn(
            Some(app),
            request_id,
            req,
            api_key,
            &history,
            &tools,
            cancel.clone(),
        )
        .await?;
        // Sum per-turn usage; OpenAI-compat servers reset the counters
        // every request so a plain add is correct.
        tokens_in_total = tokens_in_total.saturating_add(outcome.tokens_in);
        tokens_out_total = tokens_out_total.saturating_add(outcome.tokens_out);
        if let Some(rh) = &run_handle {
            let _ = rh.append_trace(TraceStep {
                kind: "model_done".to_string(),
                provider: Some("openai".to_string()),
                model: Some(req.model.clone()),
                text: Some(outcome.text.clone()),
                finish_reason: Some(outcome.finish_reason.clone()),
                tokens_in: Some(outcome.tokens_in),
                tokens_out: Some(outcome.tokens_out),
                ..Default::default()
            });
        }
        last_text = outcome.text.clone();

        if outcome.tool_uses.is_empty() {
            return Ok((last_text, tokens_in_total, tokens_out_total));
        }
        if iter + 1 >= cap {
            return Ok((last_text, tokens_in_total, tokens_out_total));
        }

        // Append assistant message with tool_calls. content may be empty.
        // Provider-specific extras (e.g. Gemini's `extra_content` with the
        // `thought_signature` token) are merged into each tool_call so the
        // next turn re-sends them — without this, Gemini's OpenAI-compat
        // layer 400s with "Function call is missing a thought_signature".
        let tool_calls_v: Vec<Value> = outcome
            .tool_uses
            .iter()
            .map(|(id, name, args)| {
                let mut tc = serde_json::json!({
                    "id": id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string()),
                    }
                });
                if let Some(extras) = outcome.tool_extras.get(id) {
                    if let (Some(obj), Some(extras_obj)) =
                        (tc.as_object_mut(), extras.as_object())
                    {
                        for (k, v) in extras_obj {
                            obj.insert(k.clone(), v.clone());
                        }
                    }
                }
                tc
            })
            .collect();
        let mut assistant_msg = serde_json::json!({
            "role": "assistant",
            "tool_calls": tool_calls_v,
        });
        if !outcome.text.is_empty() {
            assistant_msg["content"] = Value::String(outcome.text.clone());
        }
        preserve_minimax_reasoning(&req.provider, &req.model, &outcome, &mut assistant_msg);
        history.push(assistant_msg);

        // Dispatch each tool, append one `tool` role message per call.
        for (id, name, args) in outcome.tool_uses.iter() {
            let _ = app.emit(
                "solomd://ai-tool-call",
                ToolCallEvent {
                    request_id: request_id.to_string(),
                    run_id: run_handle
                        .as_ref()
                        .map(|h| h.run_id.clone())
                        .unwrap_or_default(),
                    tool_call_id: id.clone(),
                    tool: name.clone(),
                    args: args.clone(),
                },
            );
            if let Some(rh) = &run_handle {
                let _ = rh.append_trace(TraceStep {
                    kind: "tool_call".to_string(),
                    tool: Some(name.clone()),
                    args: Some(args.clone()),
                    tool_call_id: Some(id.clone()),
                    ..Default::default()
                });
                let _ = rh.append_run_md(&format!(
                    "### Tool: {} {}\n\n",
                    name,
                    serde_json::to_string(args).unwrap_or_default()
                ));
            }

            let (result_value, error_str) = match &workspace {
                Some(ws) => match agent_tools::dispatch_tool(app, ws, name, args.clone()).await {
                    Ok(v) => (v, None),
                    Err(e) => (Value::String(e.clone()), Some(e)),
                },
                None => {
                    let err = "no workspace provided".to_string();
                    (Value::String(err.clone()), Some(err))
                }
            };
            let preview = json_preview(&result_value);
            let _ = app.emit(
                "solomd://ai-tool-result",
                ToolResultEvent {
                    request_id: request_id.to_string(),
                    run_id: run_handle
                        .as_ref()
                        .map(|h| h.run_id.clone())
                        .unwrap_or_default(),
                    tool_call_id: id.clone(),
                    result: result_value.clone(),
                    error: error_str.clone(),
                },
            );
            if let Some(rh) = &run_handle {
                let _ = rh.append_trace(TraceStep {
                    kind: "tool_result".to_string(),
                    tool_call_id: Some(id.clone()),
                    result: Some(preview.clone()),
                    error: error_str.clone(),
                    ..Default::default()
                });
                let body_preview: String = preview.chars().take(2048).collect();
                let _ = rh.append_run_md(&format!("```\n{}\n```\n\n", body_preview));
            }
            history.push(serde_json::json!({
                "role": "tool",
                "tool_call_id": id,
                "content": preview,
            }));
        }
    }

    Ok((last_text, tokens_in_total, tokens_out_total))
}

fn preserve_minimax_reasoning(
    provider: &str,
    model: &str,
    outcome: &TurnOutcome,
    assistant_msg: &mut Value,
) {
    if (provider == "minimax" || model.to_ascii_lowercase().contains("minimax"))
        && !outcome.reasoning_content.is_empty()
    {
        assistant_msg["reasoning_content"] = Value::String(outcome.reasoning_content.clone());
    }
}

async fn openai_one_turn(
    app: Option<&AppHandle>,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    history: &[Value],
    tools: &Value,
    cancel: Arc<AtomicBool>,
) -> Result<TurnOutcome, String> {
    let base = openai_base(req.base_url.as_deref());
    let url = format!("{base}/chat/completions");

    // Bug O + #959: build the body, omitting `stream_options` if a previous
    // request to this (provider, base_url) returned 400 because the server
    // didn't recognise the field, and auto-recovering when newer OpenAI models
    // reject Chat Completions `tools` under their default or requested
    // `reasoning_effort` (requiring `"reasoning_effort": "none"`).
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum EffortMode {
        Requested,
        ExplicitNone,
        Omitted,
    }

    let cache_key = stream_options_cache_key(&req.provider, &base);
    let resp_cache_key = responses_api_cache_key(&req.provider, &base, &req.model);
    let include_stream_options = !stream_options_unsupported(&cache_key);
    let effort = normalize_thinking_effort(req.thinking_effort.as_deref());
    let has_tools = tools.as_array().map(|a| !a.is_empty()).unwrap_or(false);

    // #959 — If a previous turn proved this model requires `/v1/responses` for
    // function tools, go straight to `/v1/responses` without wasting a 400 turn.
    if has_tools && uses_responses_api(&resp_cache_key) {
        match openai_one_turn_responses(
            app,
            request_id,
            req,
            api_key,
            history,
            tools,
            cancel.clone(),
        )
        .await
        {
            Ok(outcome) => return Ok(outcome),
            Err(e) if e.endpoint_missing => {
                // Local proxy or gateway swapped underneath the same base_url —
                // evict stale cache entry and fall through to /chat/completions.
                clear_uses_responses_api(&resp_cache_key);
            }
            Err(e) => return Err(e.message),
        }
    }
    let build_body = |with_options: bool, effort_mode: EffortMode| -> Value {
        let mut b = serde_json::json!({
            "model": req.model,
            "stream": true,
            "messages": history,
        });
        if with_options {
            // OpenAI-compat servers only emit the final `usage` block when
            // the client opts in via `stream_options.include_usage`. The
            // Chat Completions API has accepted this since mid-2024;
            // older self-hosted forks (older vLLM, certain SiliconFlow
            // tiers) reject it with a 400 — handled below.
            b["stream_options"] = serde_json::json!({"include_usage": true});
        }
        if has_tools {
            b["tools"] = tools.clone();
        }
        match effort_mode {
            EffortMode::Requested => {
                if let Some(eff) = effort {
                    b["reasoning_effort"] = Value::String(eff.to_string());
                }
            }
            EffortMode::ExplicitNone => {
                b["reasoning_effort"] = Value::String("none".to_string());
            }
            EffortMode::Omitted => {}
        }
        b
    };

    let client = http_client()?;
    let provider_name = req.provider.clone();
    let base_for_req = base.clone();
    let req_id_for_req = request_id.to_string();
    let send_once = |body: Value| {
        let url = url.clone();
        let api_key = api_key.to_string();
        let client = client.clone();
        let provider_name = provider_name.clone();
        let base_for_req = base_for_req.clone();
        let req_id_for_req = req_id_for_req.clone();
        async move {
            with_provider_headers(
                with_optional_bearer(client.post(&url), &api_key),
                &provider_name,
                &base_for_req,
                &req_id_for_req,
            )
                .header("content-type", "application/json")
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("openai request failed: {e}"))
        }
    };

    let mut cur_with_options = include_stream_options;
    let mut cur_effort_mode = if effort.is_some() {
        EffortMode::Requested
    } else {
        EffortMode::Omitted
    };
    let mut tried_explicit_none = false;
    let mut tried_omitted = cur_effort_mode == EffortMode::Omitted;
    let mut saw_responses_conflict = false;
    let mut first_conflict_err: Option<String> = None;
    let resp = loop {
        let candidate = send_once(build_body(cur_with_options, cur_effort_mode)).await?;
        if candidate.status().is_success() {
            break candidate;
        }
        let status = candidate.status();
        let txt = candidate.text().await.unwrap_or_default();
        let lower = txt.to_lowercase();
        let is_bad_req = status == reqwest::StatusCode::BAD_REQUEST
            || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY;

        // #959 — Some OpenAI models (e.g. o3-pro / gpt-5-pro / codex variants)
        // are Responses-only and reject `/v1/chat/completions` outright without
        // mentioning `reasoning_effort`. Jump straight to `/v1/responses`.
        let is_responses_only_model = is_bad_req
            && (lower.contains("only supported in v1/responses")
                || lower.contains("only supported in /v1/responses")
                || (lower.contains("v1/responses") && lower.contains("not supported")));
        if is_responses_only_model {
            match openai_one_turn_responses(
                app,
                request_id,
                req,
                api_key,
                history,
                tools,
                cancel.clone(),
            )
            .await
            {
                Ok(outcome) => {
                    mark_uses_responses_api(&resp_cache_key);
                    return Ok(outcome);
                }
                Err(resp_err) if resp_err.endpoint_missing => {
                    return Err(format!("openai {status}: {txt}"));
                }
                Err(resp_err) => {
                    return Err(resp_err.message);
                }
            }
        }

        // #959 — Newer OpenAI reasoning models (e.g. gpt-5.6 / gpt-6.2-sol /
        // gpt-6.3-astra) default to reasoning enabled even when `reasoning_effort`
        // is omitted, and reject Chat Completions `tools` with:
        // "On this model, function tools conflict with the default 'reasoning_effort'..."
        // First try `"reasoning_effort": "none"` (fixes gpt-5.6); if the model
        // also rejects `"none"` or still conflicts (e.g. gpt-6.2-sol / gpt-6.3-astra),
        // automatically fall back to OpenAI's `/v1/responses` API.
        let is_tools_reasoning_conflict = is_bad_req
            && has_tools
            && lower.contains("reasoning_effort")
            && (lower.contains("conflict")
                || lower.contains("function tools")
                || lower.contains("default 'reasoning_effort'")
                || lower.contains("/v1/responses"));

        if is_tools_reasoning_conflict {
            saw_responses_conflict = true;
            if first_conflict_err.is_none() {
                first_conflict_err = Some(format!("openai {status}: {txt}"));
            }
            if !tried_explicit_none {
                tried_explicit_none = true;
                cur_effort_mode = EffortMode::ExplicitNone;
                continue;
            }
        }

        if is_bad_req && saw_responses_conflict && tried_explicit_none {
            match openai_one_turn_responses(
                app,
                request_id,
                req,
                api_key,
                history,
                tools,
                cancel.clone(),
            )
            .await
            {
                Ok(outcome) => {
                    mark_uses_responses_api(&resp_cache_key);
                    return Ok(outcome);
                }
                Err(resp_err) if resp_err.endpoint_missing => {
                    return Err(first_conflict_err.unwrap_or_else(|| format!("openai {status}: {txt}")));
                }
                Err(resp_err) => {
                    return Err(resp_err.message);
                }
            }
        }

        if is_bad_req
            && cur_effort_mode != EffortMode::Omitted
            && !tried_omitted
            && (lower.contains("reasoning_effort")
                || lower.contains("reasoning")
                || lower.contains("unknown")
                || lower.contains("unsupported")
                || lower.contains("unrecognized")
                || lower.contains("extra_forbidden"))
        {
            tried_omitted = true;
            cur_effort_mode = EffortMode::Omitted;
            continue;
        }
        if status == reqwest::StatusCode::BAD_REQUEST
            && cur_with_options
            && (lower.contains("stream_options")
                || lower.contains("include_usage")
                || lower.contains("unknown"))
        {
            mark_stream_options_unsupported(&cache_key);
            cur_with_options = false;
            continue;
        }
        return Err(format!("openai {status}: {txt}"));
    };

    // DEBUG (gemini thought_signature hunt): if the env var is set, dump
    // every raw SSE line to that file so we can see what fields Gemini's
    // OpenAI-compat layer puts on tool_call deltas. Set with:
    //   SOLOMD_OPENAI_DEBUG_DUMP=/tmp/openai-stream.log pnpm tauri dev
    let debug_dump_path: Option<std::path::PathBuf> = std::env::var("SOLOMD_OPENAI_DEBUG_DUMP")
        .ok()
        .map(std::path::PathBuf::from);

    // Streamed tool_calls come back as deltas keyed by `index`; we
    // accumulate per-index id/name + a string buffer for `arguments`.
    use std::collections::BTreeMap;
    #[derive(Default)]
    struct ToolAccum {
        id: String,
        name: String,
        arguments: String,
        /// Provider-specific passthrough fields seen on this tool_call delta
        /// (anything outside id / type / function). Gemini's OpenAI-compat
        /// layer puts `extra_content.google.thought_signature` here and
        /// requires it back on the next turn.
        extras: serde_json::Map<String, Value>,
    }
    let mut text = String::new();
    let mut reasoning_content = String::new();
    let mut tools_acc: BTreeMap<u64, ToolAccum> = BTreeMap::new();
    let mut finish_reason = String::new();
    // Most providers send `usage` as a separate top-level field on the
    // last data chunk (the one with empty choices, or a sibling of the
    // `[DONE]` chunk). DeepSeek attaches it to the last choice's chunk
    // instead. Capture both shapes and prefer the larger numbers when
    // they conflict — the totals are monotonic-non-decreasing across the
    // stream so this stays robust.
    let mut tokens_in: u64 = 0;
    let mut tokens_out: u64 = 0;

    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let bytes = chunk.map_err(|e| format!("openai stream error: {e}"))?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                if let Some(dp) = &debug_dump_path {
                    let _ = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(dp)
                        .and_then(|mut f| {
                            use std::io::Write;
                            writeln!(f, "{payload}")
                        });
                }
                if payload == "[DONE]" {
                    let mut outcome = TurnOutcome::default();
                    outcome.text = text;
                    outcome.reasoning_content = reasoning_content;
                    outcome.finish_reason = finish_reason;
                    outcome.tokens_in = tokens_in;
                    outcome.tokens_out = tokens_out;
                    for (_, t) in tools_acc {
                        let args: Value = if t.arguments.trim().is_empty() {
                            Value::Object(Default::default())
                        } else {
                            serde_json::from_str(&t.arguments)
                                .unwrap_or(Value::String(t.arguments.clone()))
                        };
                        if !t.extras.is_empty() {
                            outcome
                                .tool_extras
                                .insert(t.id.clone(), Value::Object(t.extras));
                        }
                        outcome.tool_uses.push((t.id, t.name, args));
                    }
                    return Ok(outcome);
                }
                let json: Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                // `usage` is emitted on the last chunk before [DONE] when
                // include_usage is set. Some providers (DeepSeek) put it on
                // the same chunk as the last delta, so we read it on every
                // payload and keep the latest non-zero numbers.
                if let Some(usage) = json.get("usage") {
                    if let Some(n) = usage.get("prompt_tokens").and_then(|v| v.as_u64()) {
                        if n > tokens_in {
                            tokens_in = n;
                        }
                    }
                    if let Some(n) = usage.get("completion_tokens").and_then(|v| v.as_u64()) {
                        if n > tokens_out {
                            tokens_out = n;
                        }
                    }
                }
                let choice = json.get("choices").and_then(|c| c.get(0));
                if let Some(c) = choice {
                    if let Some(reason) = c.get("finish_reason").and_then(|s| s.as_str()) {
                        if !reason.is_empty() {
                            finish_reason = reason.to_string();
                        }
                    }
                    let delta = c.get("delta").cloned().unwrap_or(Value::Null);
                    if let Some(reasoning) = delta.get("reasoning_content").and_then(Value::as_str) {
                        reasoning_content.push_str(reasoning);
                    }
                    if let Some(content) = delta.get("content").and_then(|s| s.as_str()) {
                        if !content.is_empty() {
                            text.push_str(content);
                            if let Some(app) = app {
                                emit_chunk(app, request_id, content);
                            }
                        }
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tcs {
                            let i = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                            let entry = tools_acc.entry(i).or_default();
                            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                                if !id.is_empty() {
                                    entry.id = id.to_string();
                                }
                            }
                            if let Some(f) = tc.get("function") {
                                if let Some(n) = f.get("name").and_then(|v| v.as_str()) {
                                    if !n.is_empty() {
                                        entry.name = n.to_string();
                                    }
                                }
                                if let Some(a) = f.get("arguments").and_then(|v| v.as_str()) {
                                    entry.arguments.push_str(a);
                                }
                            }
                            // Capture any non-standard fields (Gemini's
                            // extra_content with thought_signature, future
                            // provider quirks). Last-write-wins per delta —
                            // providers tend to send these once at end-of-call.
                            if let Some(obj) = tc.as_object() {
                                for (k, v) in obj {
                                    if !matches!(k.as_str(), "index" | "id" | "type" | "function") {
                                        entry.extras.insert(k.clone(), v.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut outcome = TurnOutcome::default();
    outcome.text = text;
    outcome.reasoning_content = reasoning_content;
    outcome.finish_reason = finish_reason;
    outcome.tokens_in = tokens_in;
    outcome.tokens_out = tokens_out;
    for (_, t) in tools_acc {
        let args: Value = if t.arguments.trim().is_empty() {
            Value::Object(Default::default())
        } else {
            serde_json::from_str(&t.arguments).unwrap_or(Value::String(t.arguments.clone()))
        };
        if !t.extras.is_empty() {
            outcome
                .tool_extras
                .insert(t.id.clone(), Value::Object(t.extras));
        }
        outcome.tool_uses.push((t.id, t.name, args));
    }
    Ok(outcome)
}

struct ResponsesFallbackError {
    message: String,
    endpoint_missing: bool,
}

fn convert_chat_content_to_responses_user_content(content: &Value) -> Value {
    let Some(arr) = content.as_array() else {
        return content.clone();
    };
    let parts: Vec<Value> = arr
        .iter()
        .map(|part| match part.get("type").and_then(|v| v.as_str()) {
            Some("text") => serde_json::json!({
                "type": "input_text",
                "text": part.get("text").and_then(|v| v.as_str()).unwrap_or(""),
            }),
            Some("image_url") => {
                let url = part
                    .get("image_url")
                    .and_then(|u| u.get("url").or(Some(u)))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                serde_json::json!({
                    "type": "input_image",
                    "image_url": url,
                })
            }
            _ => part.clone(),
        })
        .collect();
    Value::Array(parts)
}

fn convert_chat_history_to_responses_input(history: &[Value]) -> Vec<Value> {
    let mut input: Vec<Value> = Vec::new();
    for msg in history {
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
        match role {
            "system" | "developer" => {
                if let Some(content) = msg.get("content") {
                    if !content.is_null() {
                        input.push(serde_json::json!({
                            "role": "developer",
                            "content": content.clone(),
                        }));
                    }
                }
            }
            "user" => {
                let content = msg
                    .get("content")
                    .map(convert_chat_content_to_responses_user_content)
                    .unwrap_or_else(|| Value::String(String::new()));
                input.push(serde_json::json!({
                    "role": "user",
                    "content": content,
                }));
            }
            "assistant" => {
                if let Some(content) = msg.get("content") {
                    let non_empty = content
                        .as_str()
                        .map(|s| !s.is_empty())
                        .unwrap_or(!content.is_null());
                    if non_empty {
                        input.push(serde_json::json!({
                            "role": "assistant",
                            "content": content.clone(),
                        }));
                    }
                }
                if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        let call_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let func = tc.get("function");
                        let name = func
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let args_str = match func.and_then(|f| f.get("arguments")) {
                            Some(Value::String(s)) => s.clone(),
                            Some(v) => serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string()),
                            None => "{}".to_string(),
                        };
                        if !call_id.is_empty() && !name.is_empty() {
                            input.push(serde_json::json!({
                                "type": "function_call",
                                "call_id": call_id,
                                "name": name,
                                "arguments": args_str,
                            }));
                        }
                    }
                }
            }
            "tool" => {
                let call_id = msg
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let output = match msg.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(v) => serde_json::to_string(v).unwrap_or_default(),
                    None => String::new(),
                };
                if !call_id.is_empty() {
                    input.push(serde_json::json!({
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": output,
                    }));
                }
            }
            _ => {}
        }
    }
    input
}

fn convert_chat_tools_to_responses_tools(tools: &Value) -> Vec<Value> {
    let Some(arr) = tools.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|tool| {
            let ty = tool.get("type").and_then(|v| v.as_str()).unwrap_or("function");
            if ty == "function" {
                if let Some(func) = tool.get("function").and_then(|v| v.as_object()) {
                    let mut flat = serde_json::Map::new();
                    flat.insert("type".to_string(), Value::String("function".to_string()));
                    for key in ["name", "description", "parameters", "strict"] {
                        if let Some(val) = func.get(key) {
                            flat.insert(key.to_string(), val.clone());
                        }
                    }
                    // Unlike `/v1/chat/completions`, OpenAI `/v1/responses` defaults
                    // `strict` to `true` when omitted, rejecting schemas without
                    // `additionalProperties: false` or with optional properties.
                    flat.entry("strict".to_string()).or_insert(Value::Bool(false));
                    return Some(Value::Object(flat));
                }
            }
            Some(tool.clone())
        })
        .collect()
}

/// #959 — OpenAI Responses API (`/v1/responses`) single-turn streaming runner.
/// Used automatically when newer OpenAI reasoning models (e.g. `gpt-6.2-sol`,
/// `gpt-6.3-astra`) reject function tools on `/v1/chat/completions`.
async fn openai_one_turn_responses(
    app: Option<&AppHandle>,
    request_id: &str,
    req: &ChatRequest,
    api_key: &str,
    history: &[Value],
    tools: &Value,
    cancel: Arc<AtomicBool>,
) -> Result<TurnOutcome, ResponsesFallbackError> {
    let base = openai_base(req.base_url.as_deref());
    let url = format!("{base}/responses");
    let effort = normalize_thinking_effort(req.thinking_effort.as_deref());
    let input = convert_chat_history_to_responses_input(history);
    let flat_tools = convert_chat_tools_to_responses_tools(tools);

    let build_body = |with_reasoning: bool| -> Value {
        let mut b = serde_json::json!({
            "model": req.model,
            "stream": true,
            "store": false,
            "input": input,
        });
        if !flat_tools.is_empty() {
            b["tools"] = Value::Array(flat_tools.clone());
        }
        if with_reasoning {
            if let Some(eff) = effort {
                b["reasoning"] = serde_json::json!({ "effort": eff });
            }
        }
        b
    };

    let client = http_client().map_err(|message| ResponsesFallbackError {
        message,
        endpoint_missing: false,
    })?;
    let send_once = |body: Value| {
        let url = url.clone();
        let api_key = api_key.to_string();
        let client = client.clone();
        let provider_name = req.provider.clone();
        let base_for_req = base.clone();
        let req_id_for_req = request_id.to_string();
        async move {
            with_provider_headers(
                with_optional_bearer(client.post(&url), &api_key),
                &provider_name,
                &base_for_req,
                &req_id_for_req,
            )
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| ResponsesFallbackError {
                message: format!("openai responses request failed: {e}"),
                endpoint_missing: false,
            })
        }
    };

    let mut with_reasoning = effort.is_some();
    let resp = loop {
        let candidate = send_once(build_body(with_reasoning)).await?;
        if candidate.status().is_success() {
            break candidate;
        }
        let status = candidate.status();
        let txt = candidate.text().await.unwrap_or_default();
        let lower = txt.to_lowercase();
        let is_bad_req = status == reqwest::StatusCode::BAD_REQUEST
            || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY;
        if is_bad_req
            && with_reasoning
            && (lower.contains("reasoning") || lower.contains("effort") || lower.contains("unsupported"))
        {
            with_reasoning = false;
            continue;
        }
        let endpoint_missing = status == reqwest::StatusCode::NOT_FOUND
            || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
            || status == reqwest::StatusCode::NOT_IMPLEMENTED;
        return Err(ResponsesFallbackError {
            message: format!("openai {status}: {txt}"),
            endpoint_missing,
        });
    };

    use std::collections::{BTreeMap, HashMap};
    #[derive(Default)]
    struct RespToolAccum {
        call_id: String,
        name: String,
        arguments: String,
    }

    let mut text = String::new();
    let mut reasoning_content = String::new();
    let mut tools_acc: BTreeMap<u64, RespToolAccum> = BTreeMap::new();
    let mut item_id_to_index: HashMap<String, u64> = HashMap::new();
    let mut next_fallback_idx: u64 = 10_000;
    let mut finish_reason = String::new();
    let mut tokens_in: u64 = 0;
    let mut tokens_out: u64 = 0;

    let process_event = |event: &str,
                         text: &mut String,
                         reasoning_content: &mut String,
                         tools_acc: &mut BTreeMap<u64, RespToolAccum>,
                         item_id_to_index: &mut HashMap<String, u64>,
                         next_fallback_idx: &mut u64,
                         finish_reason: &mut String,
                         tokens_in: &mut u64,
                         tokens_out: &mut u64|
     -> Result<bool, ResponsesFallbackError> {
        let mut data_lines: Vec<&str> = Vec::new();
        for line in event.lines() {
            let line = line.trim_start();
            if let Some(p) = line.strip_prefix("data:") {
                data_lines.push(p.trim());
            }
        }
        if data_lines.is_empty() {
            return Ok(false);
        }
        let payload = data_lines.join("\n");
        if payload == "[DONE]" {
            return Ok(true);
        }
        let json: Value = match serde_json::from_str(&payload) {
            Ok(v) => v,
            Err(_) => return Ok(false),
        };
        let ev_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match ev_type {
            "response.output_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    if !delta.is_empty() {
                        text.push_str(delta);
                        if let Some(app) = app {
                            emit_chunk(app, request_id, delta);
                        }
                    }
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    reasoning_content.push_str(delta);
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                let Some(item) = json.get("item") else {
                    return Ok(false);
                };
                let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if item_type == "function_call" {
                    let item_id = item
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty());
                    let out_idx = json
                        .get("output_index")
                        .and_then(|v| v.as_u64())
                        .or_else(|| item_id.and_then(|id| item_id_to_index.get(id).copied()))
                        .unwrap_or_else(|| {
                            let i = *next_fallback_idx;
                            *next_fallback_idx += 1;
                            i
                        });
                    if let Some(id) = item_id {
                        item_id_to_index.insert(id.to_string(), out_idx);
                    }
                    let entry = tools_acc.entry(out_idx).or_default();
                    if let Some(cid) = item
                        .get("call_id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .or_else(|| item.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                    {
                        entry.call_id = cid.to_string();
                    }
                    if let Some(name) = item.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        entry.name = name.to_string();
                    }
                    if let Some(args) = item.get("arguments").and_then(|v| v.as_str()) {
                        if ev_type == "response.output_item.done" && !args.is_empty() {
                            entry.arguments = args.to_string();
                        } else if entry.arguments.is_empty() && !args.is_empty() {
                            entry.arguments = args.to_string();
                        }
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let idx = json
                    .get("output_index")
                    .and_then(|v| v.as_u64())
                    .or_else(|| {
                        json.get("item_id")
                            .and_then(|v| v.as_str())
                            .and_then(|id| item_id_to_index.get(id).copied())
                    })
                    .unwrap_or(0);
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    tools_acc.entry(idx).or_default().arguments.push_str(delta);
                }
            }
            "response.function_call_arguments.done" => {
                let idx = json
                    .get("output_index")
                    .and_then(|v| v.as_u64())
                    .or_else(|| {
                        json.get("item_id")
                            .and_then(|v| v.as_str())
                            .and_then(|id| item_id_to_index.get(id).copied())
                    })
                    .unwrap_or(0);
                let entry = tools_acc.entry(idx).or_default();
                if let Some(name) = json.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    entry.name = name.to_string();
                }
                if let Some(args) = json.get("arguments").and_then(|v| v.as_str()) {
                    if !args.is_empty() {
                        entry.arguments = args.to_string();
                    }
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(resp_obj) = json.get("response") {
                    if let Some(usage) = resp_obj.get("usage") {
                        if let Some(n) = usage.get("input_tokens").and_then(|v| v.as_u64()) {
                            if n > *tokens_in {
                                *tokens_in = n;
                            }
                        }
                        if let Some(n) = usage.get("output_tokens").and_then(|v| v.as_u64()) {
                            if n > *tokens_out {
                                *tokens_out = n;
                            }
                        }
                    }
                    if let Some(status) = resp_obj.get("status").and_then(|v| v.as_str()) {
                        *finish_reason = if status == "completed" {
                            "stop".to_string()
                        } else {
                            status.to_string()
                        };
                    }
                    // Fallback: capture output items if the server skipped incremental deltas.
                    // Snapshot emptiness flags before iterating so 2+ parallel tool calls or
                    // multiple message blocks are all preserved.
                    if let Some(output) = resp_obj.get("output").and_then(|v| v.as_array()) {
                        let need_tools_fallback = tools_acc.is_empty();
                        let need_text_fallback = text.is_empty();
                        for (i, item) in output.iter().enumerate() {
                            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            if item_type == "function_call" && need_tools_fallback {
                                let cid = item
                                    .get("call_id")
                                    .and_then(|v| v.as_str())
                                    .or_else(|| item.get("id").and_then(|v| v.as_str()))
                                    .unwrap_or("");
                                let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                let args = item.get("arguments").and_then(|v| v.as_str()).unwrap_or("");
                                if !cid.is_empty() && !name.is_empty() {
                                    tools_acc.insert(
                                        i as u64,
                                        RespToolAccum {
                                            call_id: cid.to_string(),
                                            name: name.to_string(),
                                            arguments: args.to_string(),
                                        },
                                    );
                                }
                            } else if item_type == "message" && need_text_fallback {
                                if let Some(contents) = item.get("content").and_then(|v| v.as_array()) {
                                    for c in contents {
                                        if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
                                            if !t.is_empty() {
                                                text.push_str(t);
                                                if let Some(app) = app {
                                                    emit_chunk(app, request_id, t);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return Ok(true);
            }
            "response.failed" | "error" => {
                let err_msg = json
                    .pointer("/response/error/message")
                    .or_else(|| json.pointer("/error/message"))
                    .or_else(|| json.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("openai responses stream error");
                return Err(ResponsesFallbackError {
                    message: format!("openai responses error: {err_msg}"),
                    endpoint_missing: false,
                });
            }
            _ => {}
        }
        Ok(false)
    };

    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    let mut finished = false;
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(ResponsesFallbackError {
                message: cancelled(),
                endpoint_missing: false,
            });
        }
        let bytes = chunk.map_err(|e| ResponsesFallbackError {
            message: format!("openai responses stream error: {e}"),
            endpoint_missing: false,
        })?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();
            if process_event(
                &event,
                &mut text,
                &mut reasoning_content,
                &mut tools_acc,
                &mut item_id_to_index,
                &mut next_fallback_idx,
                &mut finish_reason,
                &mut tokens_in,
                &mut tokens_out,
            )? {
                finished = true;
                break;
            }
        }
        if finished {
            break;
        }
    }
    if !finished && !buf.trim().is_empty() {
        let _ = process_event(
            &buf,
            &mut text,
            &mut reasoning_content,
            &mut tools_acc,
            &mut item_id_to_index,
            &mut next_fallback_idx,
            &mut finish_reason,
            &mut tokens_in,
            &mut tokens_out,
        )?;
    }

    let mut outcome = TurnOutcome::default();
    outcome.text = text;
    outcome.reasoning_content = reasoning_content;
    outcome.tokens_in = tokens_in;
    outcome.tokens_out = tokens_out;
    for (idx, t) in tools_acc {
        if t.name.is_empty() {
            continue;
        }
        let call_id = if t.call_id.is_empty() {
            format!("call_resp_{idx}")
        } else {
            t.call_id
        };
        let args: Value = if t.arguments.trim().is_empty() {
            Value::Object(Default::default())
        } else {
            serde_json::from_str(&t.arguments).unwrap_or(Value::String(t.arguments.clone()))
        };
        outcome.tool_uses.push((call_id, t.name, args));
    }
    outcome.finish_reason = if !outcome.tool_uses.is_empty() {
        "tool_calls".to_string()
    } else if !finish_reason.is_empty() {
        finish_reason
    } else {
        "stop".to_string()
    };
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

/// Returns the byte index of the start of the blank-line separator that
/// terminates an SSE event, or None if no complete event is buffered yet.
/// Handles both `\n\n` and `\r\n\r\n` separators.
fn find_event_boundary(buf: &str) -> Option<usize> {
    // Prefer CRLF if both happen to appear; the trim in the caller skips it.
    if let Some(i) = buf.find("\r\n\r\n") {
        return Some(i);
    }
    buf.find("\n\n")
}

#[cfg(test)]
#[path = "ai_proxy_minimax_tests.rs"]
mod minimax_tests;

#[cfg(test)]
mod tests {
    /// #247 — the Agent panel sends `tools: null` and relies on `allow_write`
    /// to decide the default set. It used to always start from READ_TOOLS,
    /// and the filter can only remove, so the write tools were unreachable
    /// from the chat panel however the toggle was set.
    fn req_with(allow_write: Option<bool>, tools: Option<Vec<String>>) -> super::ChatRequest {
        super::ChatRequest {
            provider: "openai".into(),
            api_format: None,
            model: "m".into(),
            messages: vec![],
            base_url: None,
            tools,
            allow_write,
            run_id: None,
            workspace: None,
            tool_loop_cap: None,
            request_id: None,
            key_slot: None,
            thinking_effort: None,
        }
    }

    #[test]
    fn normalize_openai_base_appends_the_version_path_only_when_missing() {
        // The address llama.cpp / LM Studio / vLLM print on startup.
        assert_eq!(
            super::normalize_openai_base("http://192.168.1.20:8080").as_deref(),
            Some("http://192.168.1.20:8080/v1"),
        );
        assert_eq!(
            super::normalize_openai_base("192.168.1.20:8080").as_deref(),
            Some("http://192.168.1.20:8080/v1"),
        );
        assert_eq!(
            super::normalize_openai_base("localhost:1234/v1/").as_deref(),
            Some("http://localhost:1234/v1"),
        );
        // An explicit path is the caller's business — never rewritten.
        assert_eq!(
            super::normalize_openai_base("https://api.example.com/api/v3").as_deref(),
            Some("https://api.example.com/api/v3"),
        );
        assert_eq!(
            super::normalize_openai_base(
                "https://generativelanguage.googleapis.com/v1beta/openai"
            )
            .as_deref(),
            Some("https://generativelanguage.googleapis.com/v1beta/openai"),
        );
        // A bare public hostname is https; a bare host:port / IP is http.
        assert_eq!(
            super::normalize_openai_base("api.example.com").as_deref(),
            Some("https://api.example.com/v1"),
        );
        assert_eq!(super::normalize_openai_base("   "), None);
    }

    #[test]
    fn openai_compat_is_keyless_and_speaks_the_openai_wire_format() {
        assert!(super::is_keyless_provider("openai-compat"));
        assert!(super::is_keyless_provider("ollama"));
        assert!(super::is_keyless_provider("llama-cpp"));
        assert!(!super::is_keyless_provider("openai"));
        assert!(!super::is_keyless_provider("deepseek"));

        assert_eq!(super::resolve_provider("lmstudio"), "openai-compat");
        assert_eq!(super::resolve_provider("vllm"), "openai-compat");
        assert_eq!(super::resolve_provider("llama.cpp"), "openai-compat");
        // A provider id with no `api_format` still lands on the right runner.
        assert_eq!(super::wire_format("openai-compat"), "openai");
        assert_eq!(super::wire_format("lmstudio"), "openai");
        assert_eq!(super::wire_format("anthropic"), "anthropic");
    }

    fn tool_names(v: &serde_json::Value) -> Vec<String> {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|t| {
                        t.get("function")
                            .and_then(|f| f.get("name"))
                            .or_else(|| t.get("name"))
                            .and_then(|n| n.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn write_tools_are_offered_when_allow_write_is_on() {
        for build in [super::build_openai_tools, super::build_anthropic_tools] {
            let names = tool_names(&build(&req_with(Some(true), None)));
            assert!(
                names.iter().any(|n| n == "write_note"),
                "write_note must be offered when allow_write is true, got {names:?}"
            );
            assert!(
                names.iter().any(|n| n == "read_note"),
                "read tools must still be present, got {names:?}"
            );
        }
    }

    #[test]
    fn write_tools_stay_hidden_when_allow_write_is_off() {
        for build in [super::build_openai_tools, super::build_anthropic_tools] {
            let names = tool_names(&build(&req_with(Some(false), None)));
            assert!(
                !names.iter().any(|n| n == "write_note" || n == "append_to_note"),
                "no write tool may leak when allow_write is false, got {names:?}"
            );
            assert!(!names.is_empty(), "read tools must still be offered");
        }
    }

    #[test]
    fn an_explicit_tool_list_is_still_filtered_by_allow_write() {
        let explicit = Some(vec!["read_note".to_string(), "write_note".to_string()]);
        let names = tool_names(&super::build_openai_tools(&req_with(Some(false), explicit)));
        assert_eq!(names, vec!["read_note".to_string()]);
    }

    use super::*;

    #[test]
    fn local_aliases_to_ollama() {
        assert_eq!(resolve_provider("local"), "ollama");
    }

    #[test]
    fn other_providers_pass_through_unchanged() {
        for id in ["openai", "anthropic", "ollama", "deepseek", "qwen"] {
            assert_eq!(resolve_provider(id), id, "provider {id} should not be rewritten");
        }
    }

    /// Bug C — `ai_rewrite` must reuse a caller-provided `request_id` so
    /// the frontend can wire its event listeners BEFORE invoking the
    /// command. We can't drive the network from a unit test, so we
    /// exercise the same `unwrap_or_else(make_request_id)` selector on a
    /// constructed `RewriteRequest` and confirm the supplied id wins.
    #[test]
    fn rewrite_request_uses_caller_provided_request_id() {
        fn pick(req: &RewriteRequest) -> String {
            req.request_id
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(make_request_id)
        }

        let with_id = RewriteRequest {
            provider: "openai".to_string(),
            api_format: Some("openai".to_string()),
            model: "gpt-4o-mini".to_string(),
            system: "s".to_string(),
            user: "u".to_string(),
            selection: "sel".to_string(),
            base_url: None,
            request_id: Some("xyz".to_string()),
            key_slot: None,
            thinking_effort: None,
        };
        assert_eq!(pick(&with_id), "xyz");

        // Empty string falls through to the generated id (treat empty as
        // "none" — matches the same rule applied to ChatRequest).
        let empty = RewriteRequest {
            request_id: Some(String::new()),
            ..with_id.clone()
        };
        let id = pick(&empty);
        assert!(id.starts_with("req-"), "expected generated id, got {id}");

        // Missing field → generated id.
        let missing = RewriteRequest {
            request_id: None,
            ..with_id
        };
        let id = pick(&missing);
        assert!(id.starts_with("req-"), "expected generated id, got {id}");
    }

    /// Bug O — the per-(provider, base_url) cache flips a server from
    /// "try with stream_options" to "skip it" after a single failure.
    #[test]
    fn stream_options_cache_marks_and_reads_back() {
        let key = stream_options_cache_key("test-provider", "http://localhost:9999");
        // OnceLock-backed sets persist for the test process; pick a key
        // that no other test touches.
        assert!(!stream_options_unsupported(&key));
        mark_stream_options_unsupported(&key);
        assert!(stream_options_unsupported(&key));
    }

    #[test]
    fn issue_849_thinking_effort_mapping() {
        assert_eq!(super::normalize_thinking_effort(None), None);
        assert_eq!(super::normalize_thinking_effort(Some("default")), None);
        assert_eq!(super::normalize_thinking_effort(Some("LOW")), Some("low"));
        assert_eq!(super::normalize_thinking_effort(Some("medium")), Some("medium"));
        assert_eq!(super::normalize_thinking_effort(Some("high")), Some("high"));
        assert_eq!(super::anthropic_thinking_budget(Some("low")), Some((1024, 5120)));
        assert_eq!(super::anthropic_thinking_budget(Some("high")), Some((12000, 16384)));
    }

    // ---- #261: verifying an endpoint with no GET /models -----------------
    //
    // Corporate gateways and some self-hosted runtimes 404 `/models` while
    // chat completions work fine. Verification used to hard-fail there,
    // which left those users unable to finish setup.

    /// Minimal OpenAI-ish endpoint: answers `/models` with `models_status`
    /// and `/chat/completions` with `chat_status`, routing on the path.
    async fn serve_openai_ish(models_status: u16, chat_status: u16) -> std::net::SocketAddr {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = [0u8; 2048];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let is_chat = req.contains("/chat/completions");
                let (status, body) = if is_chat {
                    (
                        chat_status,
                        r#"{"choices":[{"message":{"role":"assistant","content":"pong"}}]}"#,
                    )
                } else {
                    (models_status, r#"{"data":[{"id":"m1"},{"id":"m2"}]}"#)
                };
                let body = if status >= 400 {
                    r#"{"error":{"message":"Resource not found"}}"#
                } else {
                    body
                };
                let resp = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        addr
    }

    async fn verify_against(addr: std::net::SocketAddr, model: Option<&str>) -> Result<String, String> {
        super::ai_verify_key(
            "openai-compat".into(),
            Some("k".into()),
            Some("openai".into()),
            Some(format!("http://{addr}/v1")),
            model.map(|m| m.to_string()),
        )
        .await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn models_list_is_used_when_the_endpoint_serves_one() {
        let addr = serve_openai_ish(200, 200).await;
        let out = verify_against(addr, Some("m1")).await.expect("should verify");
        assert!(out.contains("2 models"), "got {out}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn missing_models_endpoint_falls_back_to_a_chat_ping() {
        let addr = serve_openai_ish(404, 200).await;
        let out = verify_against(addr, Some("my-model")).await.expect("should verify via ping");
        assert!(out.contains("my-model"), "got {out}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bad_key_is_still_a_failure_and_skips_the_ping() {
        let addr = serve_openai_ish(401, 200).await;
        let err = verify_against(addr, Some("m1")).await.expect_err("401 must fail");
        assert!(err.contains("401"), "got {err}");
        // The ping would have succeeded here; a 401 must not be masked by it.
        assert!(!err.contains("responded"), "got {err}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn both_failing_reports_both_errors() {
        let addr = serve_openai_ish(404, 400).await;
        let err = verify_against(addr, Some("m1")).await.expect_err("should fail");
        assert!(err.contains("404") && err.contains("400"), "got {err}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_model_configured_reports_why_it_could_not_ping() {
        let addr = serve_openai_ish(404, 200).await;
        let err = verify_against(addr, None).await.expect_err("should fail");
        assert!(err.contains("no model name"), "got {err}");
    }

    #[test]
    fn opr_manifest_parses_standard_and_compact_shapes() {
        let json = serde_json::json!({
            "id": "lmstudio-local",
            "name": "LM Studio",
            "endpoint": "http://localhost:1234",
            "models": [
                { "id": "qwen2.5-coder-7b" },
                "llama-3.2-3b"
            ]
        });
        let p = super::parse_opr_manifest_json(&json, "fallback", "opr-manifest")
            .expect("should parse OPR manifest");
        assert_eq!(p.id, "lmstudio-local");
        assert_eq!(p.name, "LM Studio");
        assert_eq!(p.base_url, "http://localhost:1234/v1");
        assert_eq!(p.models, vec!["qwen2.5-coder-7b", "llama-3.2-3b"]);
        assert_eq!(p.source, "opr-manifest");
    }

    #[test]
    fn pr_841_model_probe_candidates_and_gateway_shapes() {
        let with_v1 = super::model_probe_candidates("https://gw.example.com/v1");
        assert_eq!(
            with_v1,
            vec![
                "https://gw.example.com/v1/models",
                "https://gw.example.com/models",
                "https://gw.example.com/v1/model/list",
                "https://gw.example.com/v1/models/list",
            ]
        );
        let root_only = super::model_probe_candidates("https://gw.example.com");
        assert!(root_only.contains(&"https://gw.example.com/models".to_string()));
        assert!(root_only.contains(&"https://gw.example.com/v1/models".to_string()));
        assert!(root_only.contains(&"https://gw.example.com/model/list".to_string()));

        let nested = serde_json::json!({
            "data": {
                "models": [
                    { "name": "gpt-4o" },
                    { "model_id": "claude-3-7-sonnet" },
                    { "id": "gpt-4o" }
                ]
            }
        });
        assert_eq!(
            super::extract_model_ids(&nested),
            vec!["gpt-4o", "claude-3-7-sonnet"]
        );
    }
}
