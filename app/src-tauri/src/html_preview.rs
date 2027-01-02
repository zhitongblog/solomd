//! #859 — Isolated `solomd-html` protocol for standalone HTML previews.
//!
//! The main window's CSP intentionally does not allow CDN `<script src>`; the
//! sandboxed `srcdoc` preview inherits that policy, so KaTeX/Chart.js pages
//! render unstyled. Instead of widening the app CSP, this module serves the
//! preview document from its own scheme: the iframe gets an isolated origin
//! whose response carries a dedicated CSP (allowlist for CDN assets, scripts
//! only when the user opted in).
//!
//! The registry only ever holds in-memory HTML registered by the frontend for
//! a random token; the protocol never reads arbitrary files from disk.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tauri::http::{Response, StatusCode};

const MAX_ENTRIES: usize = 16;
const MAX_HTML_BYTES: usize = 16 * 1024 * 1024;

const CSP_NO_SCRIPTS: &str = "default-src 'none'; img-src data: https: blob:; \
style-src 'unsafe-inline' https:; font-src https: data:; media-src https: data:; \
script-src 'none'; connect-src 'none'";
const CSP_SCRIPTS_HEAD: &str = "default-src 'none'; img-src data: https: blob:; \
style-src 'unsafe-inline' https:; font-src https: data:; media-src https: data:; \
script-src 'unsafe-inline' https: blob:; connect-src ";
/// #1029 — Trusted per-document opt-in: allow HTTP/WebSocket to local services.
const LOCAL_CONNECT_SRC: &str =
    "http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*";
/// #981 — Strict isolated CSP for the Plugin v2 Worker sandbox iframe served
/// on `solomd-html://localhost/__plugin-sandbox` (`http://solomd-html.localhost/__plugin-sandbox`
/// on Windows). Because this response comes from our custom protocol rather than
/// Tauri's asset handler, Tauri never appends `'sha256-...'` hashes that would
/// disable `'unsafe-inline'` in Chromium/WebView2, while locking `connect-src 'none'`.
const CSP_PLUGIN_SANDBOX: &str = "default-src 'none'; script-src 'unsafe-inline' blob:; \
worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; \
frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const PLUGIN_SANDBOX_JS: &str = include_str!("../../public/plugin-sandbox.js");

struct Entry {
    html: String,
    csp: String,
}

struct Registry {
    entries: HashMap<String, Entry>,
    /// Insertion order, oldest first — used for LRU-style eviction.
    order: Vec<String>,
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        Mutex::new(Registry {
            entries: HashMap::new(),
            order: Vec::new(),
        })
    })
}

fn random_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// #1029 — Accept only `scheme://host[:port]` with a network scheme. Anything
/// that could inject CSP syntax (spaces, `;`, quotes, paths, queries) is dropped.
fn normalize_connect_origin(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    let (scheme, rest) = s.split_once("://")?;
    if !matches!(scheme, "http" | "https" | "ws" | "wss") || rest.is_empty() {
        return None;
    }
    let (host, port) = if let Some(stripped) = rest.strip_prefix('[') {
        let (h, tail) = stripped.split_once(']')?;
        let port = match tail.strip_prefix(':') {
            Some(p) => Some(p),
            None if tail.is_empty() => None,
            None => return None,
        };
        (format!("[{h}]"), port)
    } else {
        match rest.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (rest.to_string(), None),
        }
    };
    let host_ok = if host.starts_with('[') {
        host.trim_matches(|c| c == '[' || c == ']')
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
    } else {
        !host.is_empty()
            && host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    };
    if !host_ok {
        return None;
    }
    if let Some(p) = port {
        if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let n: u32 = p.parse().ok()?;
        if n == 0 || n > 65535 {
            return None;
        }
    }
    match port {
        Some(p) => Some(format!("{scheme}://{host}:{p}")),
        None => Some(format!("{scheme}://{host}")),
    }
}

/// #1029 — CSP for a preview document. `connect-src` stays `'none'` unless
/// scripts AND the per-document local-access opt-in are both enabled.
pub(crate) fn preview_csp(
    allow_scripts: bool,
    allow_local_access: bool,
    extra_origins: &[String],
) -> String {
    if !allow_scripts {
        return CSP_NO_SCRIPTS.to_string();
    }
    if !allow_local_access {
        return format!("{CSP_SCRIPTS_HEAD}'none'");
    }
    let mut connect = LOCAL_CONNECT_SRC.to_string();
    for origin in extra_origins
        .iter()
        .filter_map(|o| normalize_connect_origin(o))
    {
        connect.push(' ');
        connect.push_str(&origin);
    }
    format!("{CSP_SCRIPTS_HEAD}{connect}")
}

fn register_html(
    html: String,
    allow_scripts: bool,
    allow_local_access: bool,
    extra_origins: Option<Vec<String>>,
) -> Result<String, String> {
    if html.len() > MAX_HTML_BYTES {
        return Err(format!(
            "HTML 预览内容过大（{} 字节，上限 {} 字节）",
            html.len(),
            MAX_HTML_BYTES
        ));
    }
    let token = random_token();
    let mut reg = registry().lock().unwrap_or_else(|e| e.into_inner());
    while reg.entries.len() >= MAX_ENTRIES {
        let Some(oldest) = reg.order.first().cloned() else {
            break;
        };
        reg.order.remove(0);
        reg.entries.remove(&oldest);
    }
    let csp = preview_csp(
        allow_scripts,
        allow_local_access,
        extra_origins.as_deref().unwrap_or(&[]),
    );
    reg.entries.insert(token.clone(), Entry { html, csp });
    reg.order.push(token.clone());
    Ok(token)
}

fn release_html(token: &str) {
    let mut reg = registry().lock().unwrap_or_else(|e| e.into_inner());
    if reg.entries.remove(token).is_some() {
        reg.order.retain(|t| t != token);
    }
}

fn token_from_path(path: &str) -> Option<&str> {
    path.split('/')
        .find(|seg| !seg.is_empty())
        .filter(|seg| seg.len() <= 64)
}

/// Build the HTTP response for a protocol request. `path` is the request URI
/// path (e.g. `/3f9a...`); anything that is not a registered token is a 404.
pub(crate) fn respond(path: &str) -> Response<Vec<u8>> {
    let Some(token) = token_from_path(path) else {
        return not_found();
    };
    if token == "__plugin-sandbox" {
        let html = format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><script>{PLUGIN_SANDBOX_JS}</script></body></html>"
        );
        return Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Security-Policy", CSP_PLUGIN_SANDBOX)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(html.into_bytes())
            .unwrap_or_else(|_| not_found());
    }
    let reg = registry().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = reg.entries.get(token) else {
        return not_found();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", entry.csp.as_str())
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(entry.html.clone().into_bytes())
        .unwrap_or_else(|_| not_found())
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"Not found".to_vec())
        .expect("static 404 response")
}

#[tauri::command]
pub fn html_preview_register(
    html: String,
    allow_scripts: bool,
    allow_local_access: Option<bool>,
    extra_origins: Option<Vec<String>>,
) -> Result<String, String> {
    register_html(
        html,
        allow_scripts,
        allow_scripts && allow_local_access.unwrap_or(false),
        if allow_scripts { extra_origins } else { None },
    )
}

#[tauri::command]
pub fn html_preview_release(token: String) {
    release_html(&token);
}

#[cfg(test)]
mod tests {
    use super::*;

    // The registry is process-global; serialize tests so eviction in one
    // test cannot pull tokens out from under another.
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn preview_protocol_serves_registered_tokens_only() {
        let _guard = TEST_LOCK.lock().unwrap();
        assert_eq!(respond("/missing-token").status(), StatusCode::NOT_FOUND);
        assert_eq!(respond("/").status(), StatusCode::NOT_FOUND);

        let token = register_html("<h1>hi</h1>".into(), false, false, None).expect("register");
        let resp = respond(&format!("/{token}"));
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "text/html; charset=utf-8"
        );
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("script-src 'none'"), "got: {csp}");
        assert!(csp.contains("connect-src 'none'"), "got: {csp}");
        assert_eq!(resp.body().as_slice(), b"<h1>hi</h1>");

        release_html(&token);
        assert_eq!(
            respond(&format!("/{token}")).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn preview_protocol_switches_csp_when_scripts_allowed() {
        let _guard = TEST_LOCK.lock().unwrap();
        let token =
            register_html("<script>1</script>".into(), true, false, None).expect("register");
        let resp = respond(&format!("/{token}"));
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            csp.contains("script-src 'unsafe-inline' https: blob:"),
            "got: {csp}"
        );
        assert!(!csp.contains("script-src 'none'"), "got: {csp}");
        assert!(csp.contains("img-src data: https: blob:"), "got: {csp}");
        release_html(&token);
    }

    #[test]
    fn preview_protocol_evicts_oldest_entries() {
        let _guard = TEST_LOCK.lock().unwrap();
        let mut tokens = Vec::new();
        for i in 0..(MAX_ENTRIES + 2) {
            tokens
                .push(register_html(format!("<p>{i}</p>"), false, false, None).expect("register"));
        }
        assert_eq!(
            respond(&format!("/{}", tokens[0])).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            respond(&format!("/{}", tokens[1])).status(),
            StatusCode::NOT_FOUND
        );
        for token in &tokens[2..] {
            assert_eq!(respond(&format!("/{token}")).status(), StatusCode::OK);
        }
        for token in &tokens {
            release_html(token);
        }
    }

    #[test]
    fn local_access_only_widen_connect_src_with_scripts() {
        let _guard = TEST_LOCK.lock().unwrap();
        // Without scripts, local access must stay locked down.
        let token = register_html("<p>x</p>".into(), false, true, None).expect("register");
        let csp = respond(&format!("/{token}"))
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(csp.contains("script-src 'none'"), "got: {csp}");
        assert!(csp.contains("connect-src 'none'"), "got: {csp}");
        assert!(!csp.contains("localhost"), "got: {csp}");
        release_html(&token);

        let token = register_html("<script>1</script>".into(), true, true, None).expect("register");
        let csp = respond(&format!("/{token}"))
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(
            csp.contains("connect-src http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*"),
            "got: {csp}"
        );
        assert!(!csp.contains("connect-src 'none'"), "got: {csp}");
        release_html(&token);

        let token = register_html(
            "<script>1</script>".into(),
            true,
            true,
            Some(vec![
                "HTTP://Example.COM:8080".into(),
                "https://cdn.example.com".into(),
                "wss://ws.example.com:443".into(),
                "bad origin; script-src *".into(),
                "ftp://example.com".into(),
                "http://example.com:99999".into(),
                "javascript:alert(1)".into(),
            ]),
        )
        .expect("register");
        let csp = respond(&format!("/{token}"))
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(csp.contains("http://example.com:8080"), "got: {csp}");
        assert!(csp.contains("https://cdn.example.com"), "got: {csp}");
        assert!(csp.contains("wss://ws.example.com:443"), "got: {csp}");
        assert!(!csp.contains("bad"), "got: {csp}");
        assert!(!csp.contains("ftp://"), "got: {csp}");
        assert!(!csp.contains("99999"), "got: {csp}");
        assert!(!csp.contains("javascript:"), "got: {csp}");
        release_html(&token);
    }

    #[test]
    fn plugin_sandbox_route_serves_strict_csp_and_script() {
        assert!(
            !PLUGIN_SANDBOX_JS.to_ascii_lowercase().contains("</script"),
            "plugin-sandbox.js must not contain </script so inline embedding stays valid"
        );
        let resp = respond("/__plugin-sandbox");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "text/html; charset=utf-8"
        );
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("default-src 'none'"), "got: {csp}");
        assert!(csp.contains("worker-src blob:"), "got: {csp}");
        assert!(csp.contains("connect-src 'none'"), "got: {csp}");
        assert!(!csp.contains("https:"), "got: {csp}");
        assert!(!csp.contains("unsafe-eval"), "got: {csp}");
        let body = String::from_utf8(resp.body().clone()).expect("utf8 html");
        assert!(body.contains("v2-ready"), "body missing bridge script");
        assert!(body.contains("v2-phase"), "body missing phase telemetry");
    }
}
