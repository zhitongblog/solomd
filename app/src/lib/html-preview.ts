import type { Tab, ViewMode } from '../types';

/**
 * #785 — Standalone `.html` / `.htm` tab detection and sandboxed preview helpers.
 *
 * Security invariant: standalone HTML previews MUST render inside a sandboxed
 * `<iframe srcdoc="...">` WITHOUT `allow-same-origin` so untrusted local HTML
 * files cannot access the parent Tauri WebView context, IPC bridge, cookies,
 * or localStorage. Scripts are disabled by default (`sandbox=""`) and may only
 * be opted into per-preview (`sandbox="allow-scripts"`, still opaque origin).
 */
export function isHtmlFileName(name?: string | null): boolean {
  if (!name) return false;
  return /\.html?$/i.test(name.trim());
}

export function isHtmlTab(tab?: Pick<Tab, 'filePath' | 'fileName'> | null): boolean {
  if (!tab) return false;
  return isHtmlFileName(tab.filePath || tab.fileName);
}

/**
 * Returns the `sandbox` attribute value for the HTML preview iframe.
 * Never includes `allow-same-origin`, `allow-top-navigation`, or
 * `allow-popups-to-escape-sandbox`.
 */
export function htmlSandboxAttr(allowScripts: boolean): string {
  return allowScripts ? 'allow-scripts' : '';
}

export function shouldShowHtmlEditor(viewMode: ViewMode): boolean {
  return viewMode !== 'preview' && viewMode !== 'reading';
}

/**
 * #1029 — Parses a user-typed comma/whitespace-separated list of allowed
 * origins into the shape persisted per HTML file. Rust re-validates and drops
 * anything that is not `scheme://host[:port]`.
 */
export function parseHtmlExtraOrigins(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^(?:https?|wss?):\/\/[^\s;'"]+$/i.test(s));
}

export function shouldShowHtmlPreview(viewMode: ViewMode): boolean {
  return viewMode !== 'edit';
}

/**
 * #859 — URL of the dedicated `solomd-html` protocol for a registered preview
 * token. Windows WebView2 maps custom schemes to `http://<scheme>.localhost`;
 * macOS / Linux WebViews serve the scheme itself.
 */
export function htmlPreviewSrc(token: string, userAgent?: string): string {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return /Windows/i.test(ua)
    ? `http://solomd-html.localhost/${token}`
    : `solomd-html://localhost/${token}`;
}

/**
 * #859 — The protocol is desktop-only; mobile and plain-browser dev builds
 * keep rendering via `srcdoc` (which stays subject to the main-window CSP).
 */
export function canUseHtmlPreviewProtocol(
  hasTauriShell?: boolean,
  mobile?: boolean,
): boolean {
  const shell =
    hasTauriShell ?? (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);
  const mobileUa =
    mobile ??
    /Android|iPhone|iPad|iPod/i.test(
      typeof navigator !== 'undefined' ? navigator.userAgent : '',
    );
  return shell && !mobileUa;
}
