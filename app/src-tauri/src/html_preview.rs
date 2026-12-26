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
const CSP_SCRIPTS: &str = "default-src 'none'; img-src data: https: blob:; \
style-src 'unsafe-inline' https:; font-src https: data:; media-src https: data:; \
script-src 'unsafe-inline' https: blob:; connect-src 'none'";

struct Entry {
    html: String,
    allow_scripts: bool,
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

pub(crate) fn preview_csp(allow_scripts: bool) -> &'static str {
    if allow_scripts {
        CSP_SCRIPTS
    } else {
        CSP_NO_SCRIPTS
    }
}

fn register_html(html: String, allow_scripts: bool) -> Result<String, String> {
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
    reg.entries.insert(
        token.clone(),
        Entry {
            html,
            allow_scripts,
        },
    );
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
    let reg = registry().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = reg.entries.get(token) else {
        return not_found();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", preview_csp(entry.allow_scripts))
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
pub fn html_preview_register(html: String, allow_scripts: bool) -> Result<String, String> {
    register_html(html, allow_scripts)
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

        let token = register_html("<h1>hi</h1>".into(), false).expect("register");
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
        assert_eq!(respond(&format!("/{token}")).status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn preview_protocol_switches_csp_when_scripts_allowed() {
        let _guard = TEST_LOCK.lock().unwrap();
        let token = register_html("<script>1</script>".into(), true).expect("register");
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
            tokens.push(register_html(format!("<p>{i}</p>"), false).expect("register"));
        }
        assert_eq!(respond(&format!("/{}", tokens[0])).status(), StatusCode::NOT_FOUND);
        assert_eq!(respond(&format!("/{}", tokens[1])).status(), StatusCode::NOT_FOUND);
        for token in &tokens[2..] {
            assert_eq!(respond(&format!("/{token}")).status(), StatusCode::OK);
        }
        for token in &tokens {
            release_html(token);
        }
    }
}
