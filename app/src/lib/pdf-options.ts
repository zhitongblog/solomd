/**
 * v2.5 F3 — resolve effective PDF / print export options from
 * Settings → PDF defaults plus optional per-document YAML front matter.
 *
 * Per-document override is opt-in via a `pdf:` block, e.g.
 *
 * ```yaml
 * ---
 * pdf:
 *   pageSize: A4
 *   margin: 15mm
 *   font: 'PingFang SC'
 *   fontSize: 11
 *   footer: true
 * ---
 * ```
 *
 * When a `pdf:` block is present, individual keys win over Settings; keys
 * the user *didn't* set still come from Settings. When the user has not
 * touched Settings either, we return a "blank" preset that callers can
 * detect (`isBlankPreset`) and fall back to webview / jsPDF defaults —
 * preserving the pre-v2.5 behavior so we don't break anything for users
 * who never opened the new section.
 */
import type { PdfDefaults } from '../stores/settings';
import { defaultPdfDefaults } from '../stores/settings';

export interface ResolvedPdfOptions {
  /**
   * Effective page size in mm. `null` means "use the renderer's default" —
   * happens when the user has never touched Settings AND the doc has no
   * `pdf:` block. Callers should fall back to the engine's native default.
   */
  pageSizeMm: { width: number; height: number } | null;
  /** Human-readable preset label (`A4`, `Letter`, `Custom`, …) for telemetry / footer text. */
  pageSizeLabel: string;
  /** Effective margins in mm (top / right / bottom / left). */
  marginMm: { top: number; right: number; bottom: number; left: number } | null;
  /** Effective body font family. Empty string = let the stylesheet decide. */
  fontFamily: string;
  /** Effective body font size in pt. */
  fontSizePt: number;
  /** Whether to render the page-number footer. */
  footer: boolean;
  /** Code-block syntax theme override. */
  codeTheme: 'preview' | 'light' | 'dark';
  /** #347 — open the text PDF with a generated table-of-contents page. */
  toc: boolean;
}

const PAGE_SIZES_MM: Record<string, { width: number; height: number }> = {
  A4: { width: 210, height: 297 },
  A5: { width: 148, height: 210 },
  Letter: { width: 215.9, height: 279.4 },
  Legal: { width: 215.9, height: 355.6 },
};

const MARGIN_PRESETS_MM: Record<string, number> = {
  Narrow: 10,
  Normal: 15,
  Wide: 25,
};

/** Clamp a numeric mm value into [min, max]. NaN becomes `fallback`. */
function clampMm(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.max(min, Math.min(max, v));
}

/**
 * Read the YAML `pdf:` block from a markdown body. Lightweight regex parse
 * (no YAML dep) — only handles the exact shape documented above. Unknown
 * keys are silently ignored.
 */
export function parsePdfFrontMatter(body: string): Partial<{
  pageSize: string;
  pageWidthMm: number;
  pageHeightMm: number;
  margin: string;
  marginTopMm: number;
  marginRightMm: number;
  marginBottomMm: number;
  marginLeftMm: number;
  fontFamily: string;
  fontSizePt: number;
  footer: boolean;
  toc: boolean;
}> {
  const fmMatch = body.replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return {};
  const yaml = fmMatch[1];
  // Find the `pdf:` block — either a single-line flow-style or a nested
  // mapping. We grab from `pdf:` to the next top-level key (column 0
  // non-whitespace ending in `:`) or end-of-yaml.
  const pdfHeader = yaml.match(/^pdf\s*:(.*)$/m);
  if (!pdfHeader) return {};

  const idx = yaml.indexOf(pdfHeader[0]);
  const after = yaml.slice(idx + pdfHeader[0].length);
  // Lines up until the next top-level key (no leading whitespace) or EOF.
  const blockLines: string[] = [];
  for (const line of after.split('\n')) {
    if (line === '') {
      blockLines.push(line);
      continue;
    }
    if (/^\S/.test(line)) {
      // Top-level key — break.
      break;
    }
    blockLines.push(line);
  }
  // Inline form (e.g. `pdf: { pageSize: A4 }`).
  const inline = pdfHeader[1].trim();
  const inlineMatch = inline.match(/^\{([\s\S]*)\}$/);
  if (inlineMatch) {
    return parsePdfBody(splitInline(inlineMatch[1]));
  }

  return parsePdfBody(blockLines.map((l) => l.replace(/^\s{2}|^\t/, '')));
}

function splitInline(body: string): string[] {
  // `pageSize: A4, margin: 15mm` → ["pageSize: A4", "margin: 15mm"]
  return body.split(',').map((s) => s.trim()).filter(Boolean);
}

function parsePdfBody(lines: string[]): Partial<{
  pageSize: string;
  pageWidthMm: number;
  pageHeightMm: number;
  margin: string;
  marginTopMm: number;
  marginRightMm: number;
  marginBottomMm: number;
  marginLeftMm: number;
  fontFamily: string;
  fontSizePt: number;
  footer: boolean;
  toc: boolean;
}> {
  const out: Record<string, unknown> = {};
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const val = stripYaml(m[2]);
    switch (key) {
      case 'pageSize':
      case 'page_size':
        out.pageSize = val;
        break;
      case 'pageWidth':
      case 'page_width':
        out.pageWidthMm = parseMmNumber(val);
        break;
      case 'pageHeight':
      case 'page_height':
        out.pageHeightMm = parseMmNumber(val);
        break;
      case 'margin':
        out.margin = val;
        break;
      case 'marginTop':
      case 'margin_top':
        out.marginTopMm = parseMmNumber(val);
        break;
      case 'marginRight':
      case 'margin_right':
        out.marginRightMm = parseMmNumber(val);
        break;
      case 'marginBottom':
      case 'margin_bottom':
        out.marginBottomMm = parseMmNumber(val);
        break;
      case 'marginLeft':
      case 'margin_left':
        out.marginLeftMm = parseMmNumber(val);
        break;
      case 'font':
      case 'fontFamily':
      case 'font_family':
        out.fontFamily = val;
        break;
      case 'fontSize':
      case 'font_size':
        out.fontSizePt = parseFloat(val);
        break;
      case 'footer':
        if (/^(true|yes|on|1)$/i.test(val)) out.footer = true;
        else if (/^(false|no|off|0)$/i.test(val)) out.footer = false;
        break;
      case 'toc':
        if (/^(true|yes|on|1)$/i.test(val)) out.toc = true;
        else if (/^(false|no|off|0)$/i.test(val)) out.toc = false;
        break;
      default:
        break;
    }
  }
  return out as Partial<{
    pageSize: string;
    pageWidthMm: number;
    pageHeightMm: number;
    margin: string;
    marginTopMm: number;
    marginRightMm: number;
    marginBottomMm: number;
    marginLeftMm: number;
    fontFamily: string;
    fontSizePt: number;
    footer: boolean;
    toc: boolean;
  }>;
}

function stripYaml(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Parse `15mm` / `15` / `1.5cm` / `0.59in` into mm. */
function parseMmNumber(s: string): number {
  const m = s.match(/^([\d.]+)\s*(mm|cm|in)?$/i);
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  const unit = (m[2] || 'mm').toLowerCase();
  if (unit === 'cm') return n * 10;
  if (unit === 'in') return n * 25.4;
  return n;
}

/**
 * Resolve effective PDF options from settings + frontmatter.
 *
 * `userTouchedDefaults` lets the caller distinguish "user explicitly opted
 * into v2.5 PDF defaults" (in which case we return concrete numbers) from
 * "user has never touched Settings" (return `null` so the renderer falls
 * back to its native defaults — pre-v2.5 behavior).
 */
export function resolvePdfOptions(
  settingsDefaults: PdfDefaults,
  source: string,
  userTouchedDefaults = true,
): ResolvedPdfOptions {
  const fm = parsePdfFrontMatter(source);
  // The TOC switch is independent of page setup: turning it on must not also
  // move a user off the webview's default paper and margins.
  const toc = typeof fm.toc === 'boolean' ? fm.toc : settingsDefaults.toc === true;
  const fmHasAny = Object.keys(fm).some((k) => k !== 'toc');
  const apply = userTouchedDefaults || fmHasAny;

  if (!apply) {
    // Pre-v2.5 path: user never touched the section AND the doc has no
    // pdf: block — return null sentinels so callers know to use engine
    // defaults verbatim.
    return {
      pageSizeMm: null,
      pageSizeLabel: 'Default',
      marginMm: null,
      fontFamily: '',
      fontSizePt: 11,
      footer: false,
      codeTheme: 'preview',
      toc,
    };
  }

  // ---- Page size --------------------------------------------------------
  let pageSizeMm: { width: number; height: number };
  let pageSizeLabel: string;
  if (fm.pageSize) {
    const fmPreset = PAGE_SIZES_MM[fm.pageSize];
    if (fmPreset) {
      pageSizeMm = fmPreset;
      pageSizeLabel = fm.pageSize;
    } else if (fm.pageSize.toLowerCase() === 'custom') {
      pageSizeMm = {
        width: clampMm(fm.pageWidthMm, 50, 500, settingsDefaults.customWidthMm),
        height: clampMm(fm.pageHeightMm, 50, 500, settingsDefaults.customHeightMm),
      };
      pageSizeLabel = 'Custom';
    } else {
      // Unknown preset: fall back to settings.
      pageSizeMm = pageSizeFromSettings(settingsDefaults);
      pageSizeLabel = settingsDefaults.pageSize === 'Auto' ? 'A4' : settingsDefaults.pageSize;
    }
  } else {
    pageSizeMm = pageSizeFromSettings(settingsDefaults);
    pageSizeLabel = settingsDefaults.pageSize === 'Auto' ? 'A4' : settingsDefaults.pageSize;
  }

  // ---- Margins ----------------------------------------------------------
  let marginMm: { top: number; right: number; bottom: number; left: number };
  if (fm.margin || fm.marginTopMm !== undefined) {
    if (typeof fm.margin === 'string') {
      const preset = MARGIN_PRESETS_MM[fm.margin];
      if (preset !== undefined) {
        marginMm = { top: preset, right: preset, bottom: preset, left: preset };
      } else {
        const asMm = parseMmNumber(fm.margin);
        if (Number.isFinite(asMm)) {
          const v = clampMm(asMm, 5, 100, 15);
          marginMm = { top: v, right: v, bottom: v, left: v };
        } else {
          marginMm = marginFromSettings(settingsDefaults);
        }
      }
    } else {
      marginMm = marginFromSettings(settingsDefaults);
    }
    if (
      fm.marginTopMm !== undefined ||
      fm.marginRightMm !== undefined ||
      fm.marginBottomMm !== undefined ||
      fm.marginLeftMm !== undefined
    ) {
      marginMm = {
        top: clampMm(fm.marginTopMm, 5, 100, marginMm.top),
        right: clampMm(fm.marginRightMm, 5, 100, marginMm.right),
        bottom: clampMm(fm.marginBottomMm, 5, 100, marginMm.bottom),
        left: clampMm(fm.marginLeftMm, 5, 100, marginMm.left),
      };
    }
  } else {
    marginMm = marginFromSettings(settingsDefaults);
  }

  const fontFamily =
    typeof fm.fontFamily === 'string' && fm.fontFamily.trim()
      ? fm.fontFamily.trim()
      : settingsDefaults.fontFamily;
  const fontSizePt =
    typeof fm.fontSizePt === 'number' && Number.isFinite(fm.fontSizePt)
      ? Math.max(6, Math.min(36, fm.fontSizePt))
      : settingsDefaults.fontSize;
  const footer = typeof fm.footer === 'boolean' ? fm.footer : settingsDefaults.footer;

  return {
    pageSizeMm,
    pageSizeLabel,
    marginMm,
    fontFamily,
    fontSizePt,
    footer,
    codeTheme: settingsDefaults.codeTheme,
    toc,
  };
}

function pageSizeFromSettings(s: PdfDefaults): { width: number; height: number } {
  if (s.pageSize === 'Custom') {
    return {
      width: clampMm(s.customWidthMm, 50, 500, 210),
      height: clampMm(s.customHeightMm, 50, 500, 297),
    };
  }
  // `Auto` only reaches here when some other PDF setting (margins, font…) or
  // the document's front matter asked for page setup; A4 is what the old
  // default did in that case.
  return PAGE_SIZES_MM[s.pageSize] ?? PAGE_SIZES_MM.A4;
}

function marginFromSettings(s: PdfDefaults): {
  top: number;
  right: number;
  bottom: number;
  left: number;
} {
  if (s.margin === 'Custom') {
    return {
      top: clampMm(s.customMarginTopMm, 5, 100, 15),
      right: clampMm(s.customMarginRightMm, 5, 100, 15),
      bottom: clampMm(s.customMarginBottomMm, 5, 100, 15),
      left: clampMm(s.customMarginLeftMm, 5, 100, 15),
    };
  }
  const v = MARGIN_PRESETS_MM[s.margin] ?? 15;
  return { top: v, right: v, bottom: v, left: v };
}

/**
 * Has the user explicitly opted into v2.5 PDF defaults? Compares against
 * the *factory* `defaultPdfDefaults()` — if every field matches we treat
 * Settings as untouched and let the renderer use its native defaults.
 */
export function userTouchedPdfDefaults(s: PdfDefaults): boolean {
  const d = defaultPdfDefaults();
  return (
    s.pageSize !== d.pageSize ||
    s.customWidthMm !== d.customWidthMm ||
    s.customHeightMm !== d.customHeightMm ||
    s.margin !== d.margin ||
    s.customMarginTopMm !== d.customMarginTopMm ||
    s.customMarginRightMm !== d.customMarginRightMm ||
    s.customMarginBottomMm !== d.customMarginBottomMm ||
    s.customMarginLeftMm !== d.customMarginLeftMm ||
    s.fontFamily !== d.fontFamily ||
    s.fontSize !== d.fontSize ||
    s.footer !== d.footer ||
    s.codeTheme !== d.codeTheme
  );
}

/**
 * Build a `<style>` string suitable for injection before
 * `window.print()` / `WebviewWindow::print()`. When `opts.pageSizeMm` is
 * `null` we emit nothing (preserve pre-v2.5 webview defaults).
 */
export function buildPrintStyle(opts: ResolvedPdfOptions): string {
  if (!opts.pageSizeMm || !opts.marginMm) return '';
  const { pageSizeMm, marginMm, fontFamily, fontSizePt, footer, codeTheme } = opts;
  const margin = `${marginMm.top}mm ${marginMm.right}mm ${marginMm.bottom}mm ${marginMm.left}mm`;
  const size = `${pageSizeMm.width}mm ${pageSizeMm.height}mm`;
  // Quote font family if it contains whitespace and isn't already quoted.
  const fontDecl = fontFamily.trim()
    ? `body, .preview-content, .solomd-print-content { font-family: ${quoteFontFamily(fontFamily)}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important; }`
    : '';
  const fontSizeDecl = `body, .preview-content, .solomd-print-content { font-size: ${fontSizePt}pt !important; }`;
  const codeThemeDecl = codeTheme === 'light'
    ? `pre, code { background: #f6f8fa !important; color: #1f2328 !important; }`
    : codeTheme === 'dark'
    ? `pre, code { background: #1f1d1a !important; color: #eee !important; }`
    : '';
  // Page-number footer via CSS counters. Browsers (Chrome / WebKit) honor
  // @page margin boxes; older WebViews may ignore them silently which is
  // acceptable degradation.
  const footerRule = footer
    ? `@page { @bottom-center { content: counter(page) " / " counter(pages); font-size: 9pt; color: #888; } }`
    : '';
  return `
@page { size: ${size}; margin: ${margin}; }
${footerRule}
@media print {
  ${fontDecl}
  ${fontSizeDecl}
  ${codeThemeDecl}
}
`.trim();
}

function quoteFontFamily(family: string): string {
  const trimmed = family.trim();
  // Already a stack with commas — pass through.
  if (trimmed.includes(',')) return trimmed;
  // Already quoted.
  if (/^["']/.test(trimmed)) return trimmed;
  // Quote if it contains whitespace.
  if (/\s/.test(trimmed)) return `"${trimmed}"`;
  return trimmed;
}

/**
 * #347 — the date / title / URL / page-number lines on a text PDF printed on
 * Windows. Those are Chromium's print headers and footers: WebView2's
 * `window.print()` opens Chromium's print preview with "Headers and footers"
 * ticked, and it draws them inside the page margin. Chromium drops them when
 * the page has no margin to draw in, so on Windows the page margin becomes 0
 * and the same margins are put back as padding on the print overlay,
 * repeated on every page by `box-decoration-break: clone` (Chromium supports
 * it across page breaks). WebKit (macOS / Linux) does not print headers
 * unless asked and does not clone padding across pages, so this is
 * Windows-only.
 *
 * Trade-off: the optional page-number footer (`@page @bottom-center`) needs a
 * bottom margin, so on Windows it is not drawn.
 */
export function buildWindowsPrintFrameStyle(opts: ResolvedPdfOptions): string {
  const m = opts.marginMm ?? { top: 12, right: 12, bottom: 12, left: 12 };
  return `
@page { margin: 0 !important; @bottom-center { content: none; } }
@media print {
  body.solomd-printing #solomd-print-overlay {
    padding: ${m.top}mm ${m.right}mm ${m.bottom}mm ${m.left}mm !important;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }
}
`.trim();
}

const TOC_LINE_RE = /^[ \t]*\[toc\][ \t]*$/im;

/**
 * #823 — Count Markdown headings (ATX `#`..`######` and Setext `===`/`---`)
 * outside fenced code blocks so auto-TOC does not generate an entire blank
 * cover-like TOC page for 0-heading or single-heading short notes.
 */
export function countMarkdownHeadings(source: string): number {
  const lines = source.split(/\r?\n/);
  let count = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let prevTextLine = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    const fenceMatch = raw.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        prevTextLine = false;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        fenceChar = '';
        fenceLen = 0;
        prevTextLine = false;
        continue;
      }
    }
    if (fenceChar) continue;

    if (/^[ \t]{0,3}#{1,6}[ \t]+\S/.test(raw)) {
      count++;
      prevTextLine = false;
      continue;
    }
    if (prevTextLine && /^[ \t]{0,3}(?:={2,}|-{2,})[ \t]*$/.test(raw)) {
      count++;
      prevTextLine = false;
      continue;
    }
    prevTextLine = trimmed.length > 0 && !/^[ \t]{0,3}(?:[-*+]|\d+[.)]|>|<!--)/.test(raw);
  }
  return count;
}

/**
 * #347 / #823 — the source the text/raster PDF renders when a table of contents
 * was asked for: a `[TOC]` marker (rendered by markdown.ts as `<nav class="md-toc">`)
 * at the top, unless the note already places one itself.
 *
 * When auto-inserting (no explicit `[TOC]` in the document), skip documents
 * with fewer than 2 headings so a short single-heading note does not get an
 * almost-empty standalone TOC page before its body.
 */
export function withPdfToc(source: string): string {
  if (TOC_LINE_RE.test(source)) return source;
  if (countMarkdownHeadings(source) < 2) return source;
  return `[TOC]\n\n${source}`;
}

function decodeBase64Prefix(b64: string, maxBytes: number): Uint8Array | null {
  const clean = b64.replace(/\s+/g, '');
  const neededChars = Math.min(clean.length, Math.ceil(maxBytes / 3) * 4);
  const slice = clean.slice(0, neededChars - (neededChars % 4));
  if (!slice) return null;
  try {
    if (typeof atob === 'function') {
      const bin = atob(slice);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(slice, 'base64'));
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * #823 — Inspect a PNG's `IHDR` + `pHYs` chunk and return its logical CSS
 * pixel width when the PNG carries a Retina/HiDPI physical resolution
 * (e.g. macOS 144 DPI = 2x, 216 DPI = 3x; Windows 192 DPI = 2x).
 * Returns `null` for standard 72/96 DPI images or non-PNG inputs.
 */
export function parsePngLogicalWidth(input: string | Uint8Array): number | null {
  let bytes: Uint8Array | null = null;
  if (typeof input === 'string') {
    const prefix = 'data:image/png;base64,';
    if (input.length <= prefix.length || input.slice(0, prefix.length).toLowerCase() !== prefix) {
      return null;
    }
    // Slice only the leading base64 prefix (~64 KB decoded) without regex-copying
    // multi-megabyte image payloads; covers even large embedded macOS ICC profiles before `pHYs`.
    bytes = decodeBase64Prefix(input.slice(prefix.length, prefix.length + 90_000), 65_536);
  } else {
    bytes = input;
  }
  if (!bytes || bytes.length < 33) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const readU32 = (off: number) =>
    ((bytes![off] << 24) | (bytes![off + 1] << 16) | (bytes![off + 2] << 8) | bytes![off + 3]) >>> 0;
  // IHDR must be the first chunk at offset 8
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const pixelWidth = readU32(16);
  if (!pixelWidth) return null;

  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = readU32(off);
    const t0 = bytes[off + 4];
    const t1 = bytes[off + 5];
    const t2 = bytes[off + 6];
    const t3 = bytes[off + 7];
    // `pHYs` = 0x70 0x48 0x59 0x73
    if (t0 === 0x70 && t1 === 0x48 && t2 === 0x59 && t3 === 0x73 && len === 9 && off + 17 <= bytes.length) {
      const ppuX = readU32(off + 8);
      const unit = bytes[off + 16];
      if (unit === 1 && ppuX > 0) {
        const dpi = ppuX / 39.37007874;
        let scale = 1;
        if (dpi >= 140 && dpi <= 148) scale = 2; // macOS 2x Retina (144 DPI)
        else if (dpi >= 188 && dpi <= 196) scale = 2; // Windows 200% HiDPI (192 DPI)
        else if (dpi >= 212 && dpi <= 220) scale = 3; // macOS/iOS 3x Retina (216 DPI)
        else if (dpi >= 284 && dpi <= 292) scale = 3; // 3x HiDPI (288 DPI)
        if (scale > 1) {
          return Math.max(1, Math.round(pixelWidth / scale));
        }
      }
      return null;
    }
    // Stop at `IDAT` (0x49 0x44 0x41 0x54) or `IEND` (0x49 0x45 0x4E 0x44)
    if (
      (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) ||
      (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44)
    ) {
      break;
    }
    off += 12 + len;
  }
  return null;
}

/**
 * #823 — Scale HiDPI/Retina inlined PNG images in PDF/print containers to their
 * logical CSS pixel width (matching Typora / macOS Preview) unless the author
 * already specified an explicit `width`/`height` attribute or inline style.
 */
export function applyRetinaPdfImageSizing(root: ParentNode): number {
  let scaled = 0;
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  for (const img of imgs) {
    if (
      img.hasAttribute('width') ||
      img.hasAttribute('height') ||
      img.style.width ||
      img.style.height
    ) {
      continue;
    }
    const src = img.getAttribute('src') || '';
    const logicalWidth = parsePngLogicalWidth(src);
    if (logicalWidth && logicalWidth > 0) {
      img.style.width = `${logicalWidth}px`;
      img.style.height = 'auto';
      img.style.maxWidth = '100%';
      scaled++;
    }
  }
  return scaled;
}
