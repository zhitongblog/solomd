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

export function shouldShowHtmlPreview(viewMode: ViewMode): boolean {
  return viewMode !== 'edit';
}
