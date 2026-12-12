//! Image-bed (图床) upload backend for the SoloMD editor.
//!
//! Exposes a single async Tauri command, [`upload_image`], that takes a
//! tagged [`UploaderConfig`] (chosen + filled out in Settings → Image Bed on
//! the JS side) plus an absolute path to a local image file, uploads the file
//! to the selected backend, and returns the resulting public URL.
//!
//! Five backends are supported:
//!   * **Picgo**  — POST to a running PicGo app's HTTP server.
//!   * **Command** — shell out to an arbitrary CLI uploader (PicGo-Core, uPic…)
//!     and scrape the URL from stdout.
//!   * **Smms**   — sm.ms v2 multipart upload API.
//!   * **S3**     — any S3-compatible object store (AWS / R2 / MinIO …) via a
//!     hand-rolled AWS Signature V4 PUT (no aws-sdk dependency).
//!   * **Github** — GitHub contents API PUT, served back over raw or jsDelivr.
//!
//! All network / IO / signing errors are flattened into human-readable
//! `String`s so the frontend can surface them directly to the user.

use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::path::Path;

type HmacSha256 = Hmac<Sha256>;

/// User-Agent sent on outbound requests. sm.ms and GitHub both reject requests
/// without a sane UA, so we always set one.
const USER_AGENT: &str = "SoloMD/1.0";

/// The image-bed backend selected by the user, deserialized from the JS
/// `config` object. Internally tagged on `kind` (`picgo` / `command` /
/// `smms` / `s3` / `github`); struct fields arrive in camelCase.
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum UploaderConfig {
    /// A running PicGo desktop app exposing its localhost upload server.
    #[serde(rename_all = "camelCase")]
    Picgo {
        /// e.g. `http://127.0.0.1:36677/upload`.
        endpoint: String,
    },
    /// An uploader command template containing a `{path}` placeholder. It is
    /// split into arguments and run directly, never through a shell.
    #[serde(rename_all = "camelCase")]
    Command {
        /// e.g. `picgo upload {path}`.
        command: String,
    },
    /// The sm.ms hosted image bed.
    #[serde(rename_all = "camelCase")]
    Smms {
        /// API token; empty string = anonymous upload.
        token: String,
    },
    /// Any S3-compatible object store (AWS S3, Cloudflare R2, MinIO…).
    #[serde(rename_all = "camelCase")]
    S3 {
        /// e.g. `https://s3.amazonaws.com` or `https://xxx.r2.cloudflarestorage.com`.
        endpoint: String,
        /// e.g. `us-east-1`; R2 uses `auto`.
        region: String,
        bucket: String,
        access_key_id: String,
        secret_access_key: String,
        /// Full object key (the frontend already joined prefix + filename).
        key: String,
        /// Optional CDN/custom domain for the returned URL; empty = use the
        /// upload URL itself.
        custom_domain: String,
        /// `true` = path-style (R2 / MinIO), `false` = virtual-host (AWS).
        use_path_style: bool,
    },
    /// A GitHub repository served over raw.githubusercontent.com or jsDelivr.
    #[serde(rename_all = "camelCase")]
    Github {
        /// `owner/repo`.
        repo: String,
        /// e.g. `main`.
        branch: String,
        /// GitHub personal access token.
        token: String,
        /// Full path inside the repo (frontend already built it).
        key: String,
        /// `raw` or `jsdelivr`.
        cdn: String,
    },
}

/// Upload a local image file to the configured image bed and return its public
/// URL. `path` is the absolute path of the local file to upload. See the module
/// docs for per-backend behavior.
///
/// Active SVGs are refused before any backend is contacted — see
/// [`reject_active_svg`] for why.
#[tauri::command]
pub async fn upload_image(config: UploaderConfig, path: String) -> Result<String, String> {
    reject_active_svg(&path)?;
    match config {
        UploaderConfig::Picgo { endpoint } => upload_picgo(&endpoint, &path).await,
        UploaderConfig::Command { command } => {
            // Shelling out is blocking; keep it off the async IPC thread.
            tauri::async_runtime::spawn_blocking(move || upload_command(&command, &path))
                .await
                .map_err(|e| format!("join: {e}"))?
        }
        UploaderConfig::Smms { token } => upload_smms(&token, &path).await,
        UploaderConfig::S3 {
            endpoint,
            region,
            bucket,
            access_key_id,
            secret_access_key,
            key,
            custom_domain,
            use_path_style,
        } => {
            upload_s3(S3Params {
                endpoint: &endpoint,
                region: &region,
                bucket: &bucket,
                access_key_id: &access_key_id,
                secret_access_key: &secret_access_key,
                key: &key,
                custom_domain: &custom_domain,
                use_path_style,
                path: &path,
            })
            .await
        }
        UploaderConfig::Github {
            repo,
            branch,
            token,
            key,
            cdn,
        } => upload_github(&repo, &branch, &token, &key, &cdn, &path).await,
    }
}

// ---------------------------------------------------------------------------
// SVG upload guard (#304)
// ---------------------------------------------------------------------------

/// Markers of *active* content inside an SVG document. All lowercase; the
/// haystack is lowercased before matching.
const SVG_ACTIVE_MARKERS: &[&str] = &[
    "<script",
    "<foreignobject",
    "<iframe",
    "<embed",
    "<object",
    "<handler",
    "javascript:",
    "vbscript:",
    "data:text/html",
];

/// Refuse to upload an SVG that carries script, event handlers or embedded
/// documents.
///
/// WHY: an image bed is a *stored-XSS delivery service* when it happily serves
/// `image/svg+xml`. An SVG is not a picture — it is an XML document, and when a
/// browser navigates to it (not `<img src>`, but the plain URL the image bed
/// hands back, which is exactly what users click and paste) it renders as a
/// document: `<script>` runs, `onload=` fires, `javascript:` links work, all in
/// the origin of the image host. That origin is shared with every other note,
/// user and site on the same bucket/CDN — reading its cookies, its localStorage
/// and its same-origin pages. sm.ms / GitHub raw / S3+CDN all replay whatever
/// bytes and Content-Type they were given, so a poisoned SVG uploaded from this
/// editor becomes a permanent, linkable XSS payload hosted under the user's own
/// account. This is exactly the case reported in issue #304 (`poc.svg` with
/// `<svg onload=alert(2)>` came back as `200 image/svg+xml`).
///
/// We reject rather than rewrite on purpose: silently mutating a user's vector
/// artwork (stripping the animation they meant to keep) is worse than telling
/// them the file is unsafe and letting them decide. Static SVG — paths, shapes,
/// gradients, text — uploads untouched.
fn reject_active_svg(path: &str) -> Result<(), String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    // `.svgz` is a gzipped SVG. We can't inspect it without decompressing, and
    // an image bed will still serve it as image/svg+xml, so it never passes.
    if ext == "svgz" {
        return Err(
            "Refusing to upload a compressed SVG (.svgz): its contents can't be \
             inspected for scripts. Export a plain .svg (or a PNG) instead."
                .to_string(),
        );
    }

    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        // Not readable here? Let the backend produce the real IO error.
        Err(_) => return Ok(()),
    };

    // Sniff rather than trust the extension: `poc.png` whose bytes are an SVG
    // document is still served as SVG by hosts that content-sniff.
    if !(ext == "svg" || looks_like_svg(&bytes)) {
        return Ok(());
    }

    let text = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
    let mut hit: Option<&str> = SVG_ACTIVE_MARKERS
        .iter()
        .find(|m| text.contains(**m))
        .copied();
    if hit.is_none() && has_event_handler_attr(&text) {
        hit = Some("on… event handler");
    }
    // `<animate attributeName="href" to="javascript:…">` / the same trick with
    // `<set>`: animation that rewrites a link target. Plain animated artwork
    // (animating `opacity`, `transform`, …) is fine and stays uploadable.
    if hit.is_none() && animates_href(&text) {
        hit = Some("<animate>/<set> retargeting href");
    }

    match hit {
        None => Ok(()),
        Some(marker) => Err(format!(
            "Refusing to upload this SVG: it contains active content ({marker}). \
             An image host serves .svg as a real document, so scripts inside it \
             would run on the host's origin for anyone who opens the link. \
             Remove the script/event handlers, or upload a PNG/JPEG instead."
        )),
    }
}

/// Does this byte slice look like an SVG document? Skips a UTF-8 BOM and
/// leading whitespace (so an XML declaration / doctype / comment prologue is
/// fine), then looks for `<svg` anywhere in the first few KB.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let head_len = bytes.len().min(4096);
    let head = String::from_utf8_lossy(&bytes[..head_len]).to_ascii_lowercase();
    let trimmed = head.trim_start_matches('\u{feff}').trim_start();
    (trimmed.starts_with('<') || trimmed.starts_with("<?xml")) && head.contains("<svg")
}

/// An `<animate>` / `<set>` element whose `attributeName` is a link target.
/// Input is already lowercased.
fn animates_href(lower: &str) -> bool {
    if !(lower.contains("<animate") || lower.contains("<set")) {
        return false;
    }
    let Some(pos) = lower.find("attributename") else {
        return false;
    };
    let value = &lower[pos + "attributename".len()..];
    let value = value.trim_start().trim_start_matches('=').trim_start();
    let value = value.trim_start_matches(['"', '\'']);
    value.starts_with("href") || value.starts_with("xlink:href")
}

/// `on<event>=` attribute anywhere in the (already lowercased) document. Kept
/// as a hand-rolled scan so we don't take an XML-parser dependency just to say
/// "no" — and so a malformed document that a parser would reject, but a browser
/// would still render, can't sneak through.
fn has_event_handler_attr(lower: &str) -> bool {
    let b = lower.as_bytes();
    let mut i = 0;
    while i + 3 < b.len() {
        if b[i] == b'o' && b[i + 1] == b'n' {
            // Must start an attribute name: preceded by whitespace, `/` or `"`.
            let ok_prefix = i == 0 || matches!(b[i - 1], b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'"' | b'\'');
            if ok_prefix {
                let mut j = i + 2;
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'-') {
                    j += 1;
                }
                // At least one name char, then optional spaces, then `=`.
                if j > i + 2 {
                    let mut k = j;
                    while k < b.len() && matches!(b[k], b' ' | b'\t' | b'\r' | b'\n') {
                        k += 1;
                    }
                    if k < b.len() && b[k] == b'=' {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// Best-effort MIME type from a file extension, defaulting to
/// `application/octet-stream`.
fn guess_mime(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// The final path component (filename) of a path string.
fn basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("image")
        .to_string()
}

// ---------------------------------------------------------------------------
// Picgo
// ---------------------------------------------------------------------------

/// Upload via a running PicGo desktop app's HTTP server. POSTs
/// `{"list": ["<path>"]}` and reads back `result[0]` from the JSON response.
async fn upload_picgo(endpoint: &str, path: &str) -> Result<String, String> {
    let body = serde_json::json!({ "list": [path] });
    let res = reqwest::Client::new()
        .post(endpoint)
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("PicGo request failed: {e}"))?;

    let status = res.status();
    let text = res
        .text()
        .await
        .map_err(|e| format!("PicGo read response failed: {e}"))?;
    let json: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("PicGo returned non-JSON ({status}): {e}: {text}"))?;

    let success = json.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
    let first = json
        .get("result")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_str());

    if success {
        if let Some(url) = first {
            return Ok(url.to_string());
        }
    }
    let msg = json
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("upload failed (no result URL)");
    Err(format!("PicGo: {msg}"))
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/// Split a command template into argv tokens. Whitespace separates arguments;
/// single and double quotes group text (the quotes themselves are removed) and
/// may appear mid-token (`--file="{path}"`). There is no variable, glob or
/// escape expansion — what the user typed is what the program receives.
fn tokenize_command(template: &str) -> Result<Vec<String>, String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    for ch in template.chars() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else {
                    cur.push(ch);
                }
                in_token = true;
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    in_token = true;
                } else if ch.is_whitespace() {
                    if in_token {
                        tokens.push(std::mem::take(&mut cur));
                        in_token = false;
                    }
                } else {
                    cur.push(ch);
                    in_token = true;
                }
            }
        }
    }
    if let Some(q) = quote {
        return Err(format!("command template has an unclosed {q} quote"));
    }
    if in_token {
        tokens.push(cur);
    }
    Ok(tokens)
}

/// Build the argv for a template. `{path}` is substituted literally inside
/// whichever token contains it; when the template has no placeholder the path
/// becomes the final argument. The path is never re-parsed by a shell.
fn command_argv(template: &str, path: &str) -> Result<Vec<String>, String> {
    let mut argv = tokenize_command(template)?;
    if argv.is_empty() {
        return Err("command template is empty".into());
    }
    let mut substituted = false;
    for arg in &mut argv {
        if arg.contains("{path}") {
            *arg = arg.replace("{path}", path);
            substituted = true;
        }
    }
    if !substituted {
        argv.push(path.to_string());
    }
    Ok(argv)
}

/// Run a user-supplied uploader command and scrape the resulting URL from
/// stdout. Arguments are executed directly (no shell), so a filename containing
/// `$(...)`, backticks, `&`, `|` or quotes is passed through as literal text.
fn upload_command(template: &str, path: &str) -> Result<String, String> {
    if path.contains('\0') {
        return Err("image path contains a NUL byte".into());
    }
    let argv = command_argv(template, path)?;
    let output = std::process::Command::new(&argv[0])
        .args(&argv[1..])
        .output()
        .map_err(|e| format!("failed to spawn command: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if !output.status.success() {
        return Err(format!(
            "command exited with {}: {}",
            output.status,
            stderr.trim()
        ));
    }

    match extract_last_url(&stdout) {
        Some(url) => Ok(url),
        None => Err(format!(
            "no http(s) URL found in command output. stdout: {} stderr: {}",
            stdout.trim(),
            stderr.trim()
        )),
    }
}

/// Find every `https?://…` token in `text` and return the last one with
/// trailing punctuation trimmed. Tools like PicGo-Core / uPic print the final
/// URL on the last line.
fn extract_last_url(text: &str) -> Option<String> {
    let mut last: Option<String> = None;
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        if rest.starts_with("http://") || rest.starts_with("https://") {
            // Consume until whitespace.
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            let url = rest[..end].trim_end_matches(|c: char| {
                matches!(c, '.' | ',' | ')' | ']' | '}' | '"' | '\'' | '>' | ';' | ':')
            });
            if !url.is_empty() {
                last = Some(url.to_string());
            }
            i += end.max(1);
        } else {
            // Advance by one char boundary.
            i += rest.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        }
    }
    last
}

// ---------------------------------------------------------------------------
// sm.ms
// ---------------------------------------------------------------------------

/// Upload to sm.ms via its v2 multipart API. Handles the `image_repeated`
/// response (an already-uploaded duplicate) as a success.
async fn upload_smms(token: &str, path: &str) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read file failed: {e}"))?;
    let filename = basename(path);
    let mime = guess_mime(path);

    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(filename)
        .mime_str(mime)
        .map_err(|e| format!("mime error: {e}"))?;
    let form = reqwest::multipart::Form::new().part("smfile", part);

    let mut req = reqwest::Client::new()
        .post("https://sm.ms/api/v2/upload")
        .header("User-Agent", USER_AGENT)
        .multipart(form);
    if !token.is_empty() {
        req = req.header("Authorization", token);
    }

    let res = req
        .send()
        .await
        .map_err(|e| format!("sm.ms request failed: {e}"))?;
    let status = res.status();
    let text = res
        .text()
        .await
        .map_err(|e| format!("sm.ms read response failed: {e}"))?;
    let json: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("sm.ms returned non-JSON ({status}): {e}: {text}"))?;

    let success = json.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
    if success {
        if let Some(url) = json
            .get("data")
            .and_then(|d| d.get("url"))
            .and_then(|v| v.as_str())
        {
            return Ok(url.to_string());
        }
        return Err("sm.ms: success but no data.url in response".into());
    }

    // Duplicate upload: sm.ms returns the existing URL in `images`.
    let code = json.get("code").and_then(|v| v.as_str()).unwrap_or("");
    if code == "image_repeated" {
        if let Some(url) = json.get("images").and_then(|v| v.as_str()) {
            if !url.is_empty() {
                return Ok(url.to_string());
            }
        }
    }

    let msg = json
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("upload failed");
    Err(format!("sm.ms: {msg}"))
}

// ---------------------------------------------------------------------------
// S3 (AWS Signature V4)
// ---------------------------------------------------------------------------

/// Percent-encode a path/segment for SigV4 canonicalization. Encodes every
/// byte except the RFC 3986 unreserved set (`A-Za-z0-9-._~`) and `/` (S3 keys
/// keep their slashes unencoded).
fn uri_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let keep =
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/');
        if keep {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

/// Lowercase hex SHA-256 of the given bytes.
fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// HMAC-SHA256(key, msg) → raw bytes.
fn hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(msg);
    mac.finalize().into_bytes().to_vec()
}

/// Bundled arguments for [`upload_s3`] (clippy: too many positional args).
struct S3Params<'a> {
    endpoint: &'a str,
    region: &'a str,
    bucket: &'a str,
    access_key_id: &'a str,
    secret_access_key: &'a str,
    key: &'a str,
    custom_domain: &'a str,
    use_path_style: bool,
    /// Absolute local path of the file to upload.
    path: &'a str,
}

/// Upload a file to an S3-compatible store via a SigV4-signed PUT.
///
/// Signed headers are `host;x-amz-content-sha256;x-amz-date` — we deliberately
/// do NOT send a `Content-Type` header, keeping the signed set minimal so the
/// signature can never mismatch a header the HTTP client adds on its own.
async fn upload_s3(p: S3Params<'_>) -> Result<String, String> {
    let bytes = std::fs::read(p.path).map_err(|e| format!("read file failed: {e}"))?;

    // Derive the host from the endpoint (strip scheme + trailing slash).
    let endpoint_trimmed = p.endpoint.trim_end_matches('/');
    let scheme = if let Some(rest) = endpoint_trimmed.strip_prefix("https://") {
        let _ = rest;
        "https"
    } else if endpoint_trimmed.strip_prefix("http://").is_some() {
        "http"
    } else {
        "https"
    };
    let endpoint_host = endpoint_trimmed
        .trim_start_matches("https://")
        .trim_start_matches("http://");

    // Build host header, canonical URI, and request URL per addressing style.
    let (host, canonical_uri, url) = if p.use_path_style {
        let host = endpoint_host.to_string();
        let canonical_uri = format!("/{}/{}", uri_encode(p.bucket), uri_encode(p.key));
        let url = format!("{scheme}://{host}{canonical_uri}");
        (host, canonical_uri, url)
    } else {
        let host = format!("{}.{}", p.bucket, endpoint_host);
        let canonical_uri = format!("/{}", uri_encode(p.key));
        let url = format!("{scheme}://{host}{canonical_uri}");
        (host, canonical_uri, url)
    };

    // Timestamps.
    let now = chrono::Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();

    let payload_hash = sha256_hex(&bytes);

    // Canonical request. Signed headers: host;x-amz-content-sha256;x-amz-date.
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_headers = format!(
        "host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
    );
    let canonical_query = ""; // no query params
    let canonical_request = format!(
        "PUT\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    // String to sign.
    let scope = format!("{date_stamp}/{}/s3/aws4_request", p.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    // Signing key chain.
    let k_date = hmac_sha256(
        format!("AWS4{}", p.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, p.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        p.access_key_id
    );

    let res = reqwest::Client::new()
        .put(&url)
        .header("Host", &host)
        .header("x-amz-content-sha256", &payload_hash)
        .header("x-amz-date", &amz_date)
        .header("Authorization", authorization)
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("S3 request failed: {e}"))?;

    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("S3 upload failed ({status}): {body}"));
    }

    // Public URL.
    if !p.custom_domain.is_empty() {
        let domain = p.custom_domain.trim_end_matches('/');
        Ok(format!("{domain}/{}", p.key))
    } else {
        Ok(url)
    }
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/// #847 — Append a collision suffix (`-1`, `-2`, …) before the file extension
/// of the final path segment when a target path already exists in the repo.
fn with_collision_suffix(key: &str, attempt: usize) -> String {
    if attempt == 0 {
        return key.to_string();
    }
    let (dir, name) = match key.rsplit_once('/') {
        Some((d, n)) => (Some(d), n),
        None => (None, key),
    };
    let suffixed = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!("{stem}-{attempt}.{ext}")
        }
        _ => format!("{name}-{attempt}"),
    };
    match dir {
        Some(d) if !d.is_empty() => format!("{d}/{suffixed}"),
        _ => suffixed,
    }
}

/// True when the GitHub Contents API rejected a PUT because a file already
/// exists at the target path (422 missing `sha` / `already exists`, or 409).
fn is_github_path_collision(status: reqwest::StatusCode, body_text: &str) -> bool {
    if status == reqwest::StatusCode::CONFLICT {
        return true;
    }
    if status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
        let extracted = serde_json::from_str::<serde_json::Value>(body_text)
            .ok()
            .and_then(|j| j.get("message").and_then(|v| v.as_str()).map(String::from))
            .unwrap_or_else(|| body_text.to_string());
        let lower = extracted.to_ascii_lowercase();
        return lower.contains("\"sha\"")
            || lower.contains("sha wasn't supplied")
            || lower.contains("already exists");
    }
    false
}

/// Upload a file into a GitHub repo via the contents API, returning the public
/// URL served over raw.githubusercontent.com or jsDelivr.
///
/// #847 — When a custom filename template collides with an existing file in
/// the repo (HTTP 422 missing `sha` / 409), automatically retries with `-1`,
/// `-2`, … appended before the extension instead of overwriting or failing.
async fn upload_github(
    repo: &str,
    branch: &str,
    token: &str,
    key: &str,
    cdn: &str,
    path: &str,
) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read file failed: {e}"))?;
    let content_b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let filename = basename(path);
    let client = reqwest::Client::new();

    const MAX_COLLISION_RETRIES: usize = 20;
    for attempt in 0..=MAX_COLLISION_RETRIES {
        let candidate_key = with_collision_suffix(key, attempt);
        let encoded_key = uri_encode(&candidate_key);
        let body = serde_json::json!({
            "message": format!("Upload {filename} via SoloMD"),
            "content": content_b64,
            "branch": branch,
        });

        let api_url = format!("https://api.github.com/repos/{repo}/contents/{encoded_key}");
        let res = client
            .put(&api_url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "SoloMD")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("GitHub request failed: {e}"))?;

        let status = res.status();
        if status.is_success() {
            if cdn == "jsdelivr" {
                return Ok(format!(
                    "https://cdn.jsdelivr.net/gh/{repo}@{branch}/{encoded_key}"
                ));
            } else {
                return Ok(format!(
                    "https://raw.githubusercontent.com/{repo}/{branch}/{encoded_key}"
                ));
            }
        }

        let text = res.text().await.unwrap_or_default();
        if attempt < MAX_COLLISION_RETRIES && is_github_path_collision(status, &text) {
            continue;
        }
        let msg = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|j| j.get("message").and_then(|v| v.as_str()).map(String::from))
            .unwrap_or(text);
        return Err(format!("GitHub upload failed ({status}): {msg}"));
    }

    Err("GitHub upload failed: exceeded filename collision retry limit".into())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_tmp(name: &str, body: &[u8]) -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("solomd-svg-guard-{}-{name}", std::process::id()));
        let mut f = std::fs::File::create(&p).unwrap();
        f.write_all(body).unwrap();
        p
    }

    #[test]
    fn rejects_the_issue_304_poc() {
        let p = write_tmp("poc.svg", br#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(2)"><rect/></svg>"#);
        let err = reject_active_svg(p.to_str().unwrap()).unwrap_err();
        assert!(err.contains("active content"), "{err}");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn rejects_script_inside_svg() {
        let p = write_tmp("s.svg", b"<svg><script>fetch('//evil')</script></svg>");
        assert!(reject_active_svg(p.to_str().unwrap()).is_err());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn rejects_svg_bytes_hiding_behind_a_png_extension() {
        let p = write_tmp("sneaky.png", b"<?xml version=\"1.0\"?>\n<svg onload=\"x()\"></svg>");
        assert!(reject_active_svg(p.to_str().unwrap()).is_err());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn allows_static_svg() {
        let p = write_tmp("ok.svg", br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0 L10 10" stroke="#333"/><text font-size="2">on the line</text></svg>"##);
        assert!(reject_active_svg(p.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn allows_plain_animation_but_not_href_retargeting() {
        let ok = write_tmp("anim.svg", br#"<svg><rect><animate attributeName="opacity" to="0"/></rect></svg>"#);
        assert!(reject_active_svg(ok.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_file(ok);

        let bad = write_tmp("anim2.svg", br#"<svg><a><animate attributeName="xlink:href" to="data:x"/></a></svg>"#);
        assert!(reject_active_svg(bad.to_str().unwrap()).is_err());
        let _ = std::fs::remove_file(bad);
    }

    #[test]
    fn leaves_real_images_alone() {
        // A PNG header: not SVG, never inspected further.
        let p = write_tmp("a.png", &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
        assert!(reject_active_svg(p.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn refuses_compressed_svg() {
        assert!(reject_active_svg("/nope/whatever.svgz").is_err());
    }

    #[test]
    fn collision_suffix_preserves_directories_and_extensions() {
        assert_eq!(
            with_collision_suffix("images/2026/12/shot.png", 0),
            "images/2026/12/shot.png"
        );
        assert_eq!(
            with_collision_suffix("images/2026/12/shot.png", 1),
            "images/2026/12/shot-1.png"
        );
        assert_eq!(
            with_collision_suffix("images/2026/12/shot.png", 2),
            "images/2026/12/shot-2.png"
        );
        assert_eq!(
            with_collision_suffix("images/v1.0/noext", 1),
            "images/v1.0/noext-1"
        );
        assert_eq!(with_collision_suffix("photo.jpeg", 3), "photo-3.jpeg");
    }

    #[test]
    fn detects_github_collision_responses_only() {
        assert!(is_github_path_collision(
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            r#"{"message":"Invalid request.\n\n\"sha\" wasn't supplied."}"#
        ));
        assert!(is_github_path_collision(
            reqwest::StatusCode::CONFLICT,
            r#"{"message":"conflict"}"#
        ));
        assert!(!is_github_path_collision(
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            r#"{"message":"Branch not found"}"#
        ));
        assert!(!is_github_path_collision(
            reqwest::StatusCode::UNAUTHORIZED,
            r#"{"message":"Bad credentials"}"#
        ));
    }

    #[test]
    fn tokenizes_quotes_and_spaces() {
        assert_eq!(
            tokenize_command(r#"picgo upload "my shot.png""#).unwrap(),
            vec!["picgo", "upload", "my shot.png"]
        );
        assert_eq!(
            tokenize_command("up 'two words' --flag").unwrap(),
            vec!["up", "two words", "--flag"]
        );
        assert_eq!(
            tokenize_command(r#"--file="{path}""#).unwrap(),
            vec!["--file={path}"]
        );
        assert_eq!(tokenize_command("   ").unwrap(), Vec::<String>::new());
        assert!(tokenize_command(r#"picgo upload "unclosed"#).is_err());
    }

    #[test]
    fn substitutes_path_as_one_argv_element() {
        let path = r#"C:\Users\me\My Notes\$(touch pwned) `id` & | ;.png"#;
        let argv = command_argv("picgo upload {path}", path).unwrap();
        assert_eq!(argv, vec!["picgo", "upload", path]);

        // Placeholder inside a larger token stays inside that one argument.
        let argv = command_argv(r#"up --file="{path}" --json"#, path).unwrap();
        assert_eq!(
            argv,
            vec!["up".to_string(), format!("--file={path}"), "--json".to_string()]
        );

        // No placeholder: the path is appended as the final argument.
        let argv = command_argv("up --json", path).unwrap();
        assert_eq!(argv, vec!["up", "--json", path]);
    }

    #[test]
    fn rejects_empty_and_unterminated_templates() {
        assert!(command_argv("", "/tmp/a.png").is_err());
        assert!(command_argv("   ", "/tmp/a.png").is_err());
        assert!(command_argv(r#"up "oops"#, "/tmp/a.png").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn executes_without_a_shell() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("solomd-cmd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("echo-args.sh");
        std::fs::write(&script, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let marker = dir.join("pwned");
        let path = format!("weird $(touch {}) `id` & | ;.png", marker.display());
        let url = format!("https://example.com/{}", "ok.png");
        let template = format!("'{}' {{path}} {url}", script.display());
        let out = upload_command(&template, &path).unwrap();
        assert_eq!(out, url);
        assert!(!marker.exists(), "the path must never be interpreted by a shell");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
