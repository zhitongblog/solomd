/**
 * The DOM the text PDF ("导出为 PDF（文字）") prints from.
 *
 * `exportPdfPrint` mounts a print-only overlay next to `#app`, flips the body
 * into print mode and asks the native print sheet to snapshot the page. The
 * mounting lives here, free of Tauri and the stores, so `print-harness.html`
 * can build exactly the same DOM and print it through a real Chromium — the
 * engine WebView2 uses — to count pages (#337).
 */

import { buildExportCustomCss, getActiveCustomCss } from './custom-theme';

export type PrintTheme = 'light' | 'dark' | 'follow';

export interface MountedPrintOverlay {
  overlay: HTMLDivElement;
  /** The `.solomd-print-content` div holding the rendered markdown. */
  content: HTMLElement;
  /** Remove every trace of print mode. Safe to call more than once. */
  cleanup(): void;
}

const PRINT_CODE_NUMBER_CSS = `
.solomd-print-content.cb-wrap-on pre {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  overflow-x: visible;
}
.solomd-print-content.cb-numbered-on pre.cb-numbered {
  counter-reset: cb-line;
  padding-left: 0;
}
.solomd-print-content.cb-numbered-on pre.cb-numbered code {
  display: block;
  white-space: normal;
}
.solomd-print-content.cb-numbered-on pre.cb-numbered code .cb-line {
  counter-increment: cb-line;
  display: block;
  padding-left: 3.4em;
  position: relative;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
}
.solomd-print-content.cb-numbered-on pre.cb-numbered code .cb-line::before {
  content: counter(cb-line);
  position: absolute;
  left: 0;
  width: 2.6em;
  padding-right: 0.6em;
  text-align: right;
  color: var(--text-faint, #6e7781);
  border-right: 1px solid var(--border, #d0d7de);
  user-select: none;
  -webkit-user-select: none;
}
`;

export interface PrintOverlayOptions {
  codeBlockLineNumbers?: boolean;
  codeBlockWrap?: boolean;
}

export interface PrintIdElementLike {
  id: string;
  closest?(selector: string): unknown;
}

export interface PrintLinkElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  closest?(selector: string): unknown;
}

export interface PrintAnchorRoot {
  querySelectorAll(selector: '[id]'): Iterable<PrintIdElementLike> | ArrayLike<PrintIdElementLike>;
  querySelectorAll(selector: 'a[href]'): Iterable<PrintLinkElementLike> | ArrayLike<PrintLinkElementLike>;
}

function normalizeAnchorLookupKey(s: string): string {
  return s.toLowerCase().trim().replace(/[\s\u3000]+/g, '-');
}

/**
 * #852 — Scope every HTML anchor `id` and matching internal `<a href="#…">`
 * inside `.solomd-print-content` to unique ASCII IDs (`solomd-print-anchor-N`).
 *
 * Without this, `#app` (hidden via `@media print { display: none }`, sitting
 * *before* `#solomd-print-overlay` in `document.body`) still holds the live
 * editor / preview DOM with the exact same heading `id`s (e.g. `id="项目一"`).
 * During `PrintToPdf`, Chromium/WebView2 (`Skia/PDF`) and WebKit resolve
 * `<a href="#...">` via `document.getElementById(id)`, hit the `display: none`
 * node inside `#app` (`LayoutObject == null`), and omit the destination from
 * the PDF `/Dests` dictionary — leaving `[TOC]` and `#anchor` links unclickable.
 */
export function isolatePrintOverlayAnchors(root: PrintAnchorRoot): void {
  const idMap = new Map<string, string>();
  const normalizedMap = new Map<string, string>();
  let seq = 0;

  for (const el of Array.from(root.querySelectorAll('[id]'))) {
    if (el.closest?.('svg')) continue;
    const origId = (el.id || '').trim();
    if (!origId) continue;
    const scopedId = `solomd-print-anchor-${++seq}`;
    el.id = scopedId;
    if (!idMap.has(origId)) {
      idMap.set(origId, scopedId);
    }
    const norm = normalizeAnchorLookupKey(origId);
    if (norm && !normalizedMap.has(norm)) {
      normalizedMap.set(norm, scopedId);
    }
  }

  if (seq === 0) return;

  for (const link of Array.from(root.querySelectorAll('a[href]'))) {
    if (link.closest?.('svg')) continue;
    const rawHref = (link.getAttribute('href') || '').trim();
    if (!rawHref.startsWith('#') || rawHref.length <= 1) continue;
    const rawFrag = rawHref.slice(1);
    let decodedFrag = rawFrag;
    try {
      decodedFrag = decodeURIComponent(rawFrag);
    } catch {
      // Keep rawFrag if malformed percent-encoding.
    }
    const mapped =
      idMap.get(decodedFrag) ??
      idMap.get(rawFrag) ??
      normalizedMap.get(normalizeAnchorLookupKey(decodedFrag));
    if (mapped) {
      link.setAttribute('href', `#${mapped}`);
    }
  }
}

export function mountPrintOverlay(
  bodyHtml: string,
  printTheme: PrintTheme,
  styleCss: string,
  customCss?: string,
  opts?: PrintOverlayOptions,
): MountedPrintOverlay {
  let overlay = document.getElementById('solomd-print-overlay') as HTMLDivElement | null;
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'solomd-print-overlay';
    document.body.appendChild(overlay);
  }
  const extraClasses = [
    opts?.codeBlockLineNumbers ? 'cb-numbered-on' : '',
    opts?.codeBlockWrap ? 'cb-wrap-on' : '',
  ]
    .filter(Boolean)
    .join(' ');
  overlay.innerHTML = `<div class="${['solomd-print-content', 'preview-content', extraClasses].filter(Boolean).join(' ')}">${bodyHtml}</div>`;
  // Print palette, independent of the app theme. The overlay sits outside
  // #app but still inherits :root's tokens, so a dark theme used to put a
  // dark code slab on paper. `follow` adds no class and keeps that.
  overlay.classList.remove('print-theme-light', 'print-theme-dark');
  if (printTheme !== 'follow') overlay.classList.add(`print-theme-${printTheme}`);
  document.body.classList.add('solomd-printing');
  document.body.classList.toggle('solomd-printing--dark', printTheme === 'dark');
  document.body.classList.toggle('solomd-printing--light', printTheme === 'light');
  // The shell is `height: 100%; overflow: hidden` all the way up (html, body,
  // #app) so the app never scrolls as a page. Paper is the one place that has
  // to: printed under those rules the document is one page tall and
  // everything past it is clipped — "只能打印 1 页" (#337). The @media print
  // rules in main.css release them while this class is on <html>.
  // #790 — Mirror light/dark print classes on <html> so Chromium/WebView2 paints
  // the @page margin box canvas with `color-scheme: light` and a white background
  // even when the app itself is currently in a dark theme.
  document.documentElement.classList.add('solomd-printing');
  document.documentElement.classList.toggle('solomd-printing--dark', printTheme === 'dark');
  document.documentElement.classList.toggle('solomd-printing--light', printTheme === 'light');

  const activeCustomCss = buildExportCustomCss(
    customCss !== undefined ? customCss : getActiveCustomCss(),
    '#solomd-print-overlay, .solomd-print-content',
  );
  const pageCanvasCss =
    printTheme === 'light'
      ? `@media print { @page { background: #ffffff; } html.solomd-printing, body.solomd-printing { color-scheme: light !important; background: #ffffff !important; background-color: #ffffff !important; } }`
      : printTheme === 'dark'
        ? `@media print { @page { background: #1f1e1b; } html.solomd-printing, body.solomd-printing { color-scheme: dark !important; background: #1f1e1b !important; background-color: #1f1e1b !important; } }`
        : '';
  const combinedCss = [
    opts?.codeBlockLineNumbers || opts?.codeBlockWrap ? PRINT_CODE_NUMBER_CSS : '',
    styleCss,
    activeCustomCss,
    pageCanvasCss,
  ]
    .filter(Boolean)
    .join('\n');

  let styleEl: HTMLStyleElement | null = null;
  if (combinedCss) {
    styleEl = document.createElement('style');
    styleEl.id = 'solomd-print-style';
    styleEl.textContent = combinedCss;
    document.head.appendChild(styleEl);
  }

  const mounted = overlay;
  const content = mounted.querySelector<HTMLElement>('.solomd-print-content')!;
  isolatePrintOverlayAnchors(content);
  return {
    overlay: mounted,
    content,
    cleanup() {
      document.body.classList.remove('solomd-printing', 'solomd-printing--dark', 'solomd-printing--light');
      document.documentElement.classList.remove('solomd-printing', 'solomd-printing--dark', 'solomd-printing--light');
      mounted.remove();
      styleEl?.remove();
    },
  };
}
