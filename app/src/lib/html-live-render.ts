/**
 * Small HTML recognizers shared by the two live-edit renderers.
 *
 * The full preview delegates HTML parsing to markdown-it/the browser. Live
 * edit cannot do that for the whole document because CodeMirror must retain
 * editable source positions, so it only recognizes safe-to-collapse block
 * containers and paired, single-line formatting tags.
 */

export const LIVE_HTML_BLOCK_TAGS = [
  'table',
  'div',
  'details',
  'figure',
  'iframe',
  'blockquote',
  'pre',
  'section',
  'article',
  'aside',
  'svg',
] as const;

const BLOCK_OPEN_NAME_RE = new RegExp(`^\\s*<(${LIVE_HTML_BLOCK_TAGS.join('|')})(?=[\\s/>]|$)`, 'i');

function scanOpeningTagEnd(
  lines: readonly string[],
  startIndex: number,
  startCol?: number,
): { line: number; col: number; selfClosing: boolean; openTagText: string } | null {
  const ltCol = startCol ?? (lines[startIndex]?.indexOf('<') ?? -1);
  if (ltCol < 0) return null;
  let quote: '"' | "'" | null = null;
  let openTagText = '';
  const maxLine = Math.min(lines.length, startIndex + 24);
  for (let i = startIndex; i < maxLine; i += 1) {
    const line = lines[i];
    for (let c = i === startIndex ? ltCol : 0; c < line.length; c += 1) {
      const ch = line[c];
      openTagText += ch;
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') return { line: i, col: c + 1, selfClosing: openTagText.slice(0, -1).trimEnd().endsWith('/'), openTagText };
    }
    openTagText += '\n';
  }
  return null;
}

function findSvgBlockEnd(lines: readonly string[], openInfo: { line: number; col: number; selfClosing: boolean }): number | null {
  if (openInfo.selfClosing) return lines[openInfo.line].slice(openInfo.col).trim() === '' ? openInfo.line : null;
  let depth = 1;
  let i = openInfo.line;
  let c = openInfo.col;
  while (i < lines.length) {
    const line = lines[i];
    const lt = line.indexOf('<', c);
    if (lt < 0) { i += 1; c = 0; continue; }
    const tail = line.slice(lt);
    const closeM = /^<\/svg\s*>/i.exec(tail);
    if (closeM) {
      depth -= 1;
      c = lt + closeM[0].length;
      if (depth === 0) return line.slice(c).trim() === '' ? i : null;
    } else if (/^<svg(?=[\s/>]|$)/i.test(tail)) {
      const nested = scanOpeningTagEnd(lines, i, lt);
      if (!nested) return null;
      if (!nested.selfClosing) depth += 1;
      i = nested.line;
      c = nested.col;
    } else {
      c = lt + 1;
    }
  }
  return null;
}

/**
 * Return the zero-based line containing the matching close tag for a raw HTML
 * block, or null when `startIndex` is not a supported/complete block. Nested
 * containers of the same tag are counted.
 *
 * #836 — CommonMark Type-6 HTML blocks (such as Typora's unclosed
 * `<div style='...'>\n <dt ...>Readme</dt>\n ...` banners terminated by a blank
 * line) omit the closing `</div>`. When no matching `</tag>` exists anywhere
 * later in the document, still recognize a contiguous non-blank HTML block
 * whenever the opening tag carries attributes (e.g. `style=`/`class=`) or its
 * body contains child HTML tags, while keeping bare incomplete stubs like
 * `['<div>', 'missing close']` returning `null`.
 */
export function findHtmlBlockEnd(
  lines: readonly string[],
  startIndex: number,
): number | null {
  const first = lines[startIndex];
  if (first == null) return null;
  const start = BLOCK_OPEN_NAME_RE.exec(first);
  if (!start) return null;

  const openInfo = scanOpeningTagEnd(lines, startIndex);
  if (!openInfo) return null;

  const tag = start[1].toLowerCase();
  // `<svg>` blocks must be explicitly closed (`</svg>` or `/>`) with no
  // trailing inline text on the closing line, and nested `<svg>` tags are
  // scanned with quote/multi-line awareness.
  if (tag === 'svg') return findSvgBlockEnd(lines, openInfo);
  const tokenRe = new RegExp(`<\\/?${tag}(?=[\\s/>]|$)[^>]*>`, 'gi');
  let depth = openInfo.selfClosing ? 0 : 1;
  for (let i = openInfo.line; i < lines.length; i += 1) {
    const slice = i === openInfo.line ? lines[i].slice(openInfo.col) : lines[i];
    tokenRe.lastIndex = 0;
    for (const match of slice.matchAll(tokenRe)) {
      const token = match[0];
      if (/^<\//.test(token)) depth -= 1;
      else if (!/\/\s*>$/.test(token)) depth += 1;
    }
    if (depth === 0) return i;
  }

  // Fallback for CommonMark Type-6 unclosed HTML blocks (e.g. `<div style='...'>`
  // with `<dt>`/`<b>` children terminated by a blank line, #836).
  let contiguousEnd = openInfo.line;
  let hasChildHtml = false;
  const openSameTagRe = new RegExp(`^\\s*<${tag}\\b[^>]*>`, 'i');
  for (let i = openInfo.line + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '') break;
    if (openSameTagRe.test(lines[i])) break;
    contiguousEnd = i;
    if (/<\/?[a-z][a-z0-9]*\b[^>]*>/i.test(lines[i])) {
      hasChildHtml = true;
    }
  }
  const openingHasAttr = /^<[a-z][a-z0-9]*\s+[a-z][a-z0-9:-]*\s*=/i.test(openInfo.openTagText.trim());
  if (openingHasAttr || hasChildHtml) {
    return contiguousEnd;
  }
  return null;
}

export interface LiveInlineSvgSpan { from: number; to: number; source: string; }

/** Find complete inline `<svg ...>...</svg>` (or `<svg .../>`) spans on one line (code-masked). */
export function findInlineSvgSpans(line: string): LiveInlineSvgSpan[] {
  if (!line || !/<svg(?=[\s/>]|$)/i.test(line)) return [];
  const spans: LiveInlineSvgSpan[] = [];
  const one = [line];
  let i = 0;
  while (i < line.length) {
    const lt = line.indexOf('<', i);
    if (lt < 0) break;
    if (!/^<svg(?=[\s/>]|$)/i.test(line.slice(lt))) { i = lt + 1; continue; }
    const open = scanOpeningTagEnd(one, 0, lt);
    if (!open) break;
    if (open.selfClosing) { spans.push({ from: lt, to: open.col, source: line.slice(lt, open.col) }); i = open.col; continue; }
    let depth = 1;
    let scan = open.col;
    let closedAt = -1;
    while (scan < line.length && depth > 0) {
      const nextLt = line.indexOf('<', scan);
      if (nextLt < 0) break;
      const tail = line.slice(nextLt);
      const closeM = /^<\/svg\s*>/i.exec(tail);
      if (closeM) { depth -= 1; scan = nextLt + closeM[0].length; if (depth === 0) closedAt = scan; }
      else if (/^<svg(?=[\s/>]|$)/i.test(tail)) {
        const nested = scanOpeningTagEnd(one, 0, nextLt);
        if (!nested) break;
        if (!nested.selfClosing) depth += 1;
        scan = nested.col;
      } else scan = nextLt + 1;
    }
    if (closedAt > lt) { spans.push({ from: lt, to: closedAt, source: line.slice(lt, closedAt) }); i = closedAt; }
    else i = open.col;
  }
  return spans;
}

/**
 * Replace inline-code spans with spaces (indices preserved) so the inline
 * scanners never match tags/marks inside `` `code` ``.
 */
export function maskInlineCode(line: string): string {
  return line.replace(/`+[^`]*`+/g, (m) => ' '.repeat(m.length));
}

export interface LiveMarkSpan {
  openFrom: number;
  openTo: number;
  contentFrom: number;
  contentTo: number;
  closeFrom: number;
  closeTo: number;
}

// markdown-it-mark's `==highlight==`: content must not start/end with
// whitespace or `=`. The preview has always rendered it via the plugin; live
// edit hides the markers and styles the span the same way (#199).
const MARK_SPAN_RE = /==([^\s=](?:[^=\n]*?[^\s=])?)==(?!=)/g;

/** Find `==highlight==` spans that begin and end on one line. */
export function findMarkSpans(line: string): LiveMarkSpan[] {
  const spans: LiveMarkSpan[] = [];
  MARK_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARK_SPAN_RE.exec(line)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    spans.push({
      openFrom: start,
      openTo: start + 2,
      contentFrom: start + 2,
      contentTo: end - 2,
      closeFrom: end - 2,
      closeTo: end,
    });
  }
  return spans;
}

export type LiveInlineHtmlKind =
  | 'strong'
  | 'em'
  | 'underline'
  | 'strike'
  | 'mark'
  | 'span'
  | 'sub'
  | 'sup'
  | 'code'
  | 'kbd';

export interface LiveInlineHtmlSpan {
  kind: LiveInlineHtmlKind;
  openFrom: number;
  openTo: number;
  contentFrom: number;
  contentTo: number;
  closeFrom: number;
  closeTo: number;
  bgColor?: string;
  textColor?: string;
}

export const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s/]+\)|hsla?\([0-9.,%\s/a-zA-Z]+\)|var\(--[a-zA-Z0-9_-]+\)|[a-zA-Z]{3,20})$/;

function extractInlineMarkColors(openTag: string): { bgColor?: string; textColor?: string } {
  let bgColor: string | undefined;
  let textColor: string | undefined;
  const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTag);
  const styleVal = (styleMatch?.[1] ?? styleMatch?.[2] ?? '').trim();
  if (styleVal) {
    for (const decl of styleVal.split(';')) {
      const colon = decl.indexOf(':');
      if (colon < 0) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (!SAFE_CSS_COLOR_RE.test(val)) continue;
      if (prop === 'background-color' || prop === 'background') bgColor = val;
      else if (prop === 'color') textColor = val;
    }
  }
  if (!textColor && /^<font\b/i.test(openTag)) {
    const colorAttr = /\bcolor\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(openTag);
    const val = (colorAttr?.[1] ?? colorAttr?.[2] ?? colorAttr?.[3] ?? '').trim();
    if (val && SAFE_CSS_COLOR_RE.test(val)) textColor = val;
  }
  return { ...(bgColor ? { bgColor } : {}), ...(textColor ? { textColor } : {}) };
}

const INLINE_TAG_KIND: Record<string, LiveInlineHtmlKind> = {
  strong: 'strong',
  b: 'strong',
  em: 'em',
  i: 'em',
  u: 'underline',
  s: 'strike',
  del: 'strike',
  mark: 'mark',
  span: 'span',
  font: 'span',
  sub: 'sub',
  sup: 'sup',
  code: 'code',
  kbd: 'kbd',
};

const INLINE_PAIR_RE =
  /<(strong|b|em|i|u|s|del|mark|span|font|sub|sup|code|kbd)\b[^>]*>(.*?)<\/\1\s*>/gi;

/** Find paired inline HTML formatting tags that begin and end on one line. */
export function findInlineHtmlSpans(line: string): LiveInlineHtmlSpan[] {
  const spans: LiveInlineHtmlSpan[] = [];
  INLINE_PAIR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_PAIR_RE.exec(line)) !== null) {
    const whole = match[0];
    const tagLower = match[1].toLowerCase();
    const openToInMatch = whole.indexOf('>') + 1;
    const closeFromInMatch = whole.toLowerCase().lastIndexOf('</');
    const openFrom = match.index;
    const openTo = openFrom + openToInMatch;
    const closeFrom = openFrom + closeFromInMatch;
    // If an outer tag (e.g. `<span class="badge">outer <span style="color:...">inner</span></span>`)
    // contains a nested opening tag of the same name before this closing tag, jump to the inner
    // opening tag so the inner colored span is matched instead of being swallowed.
    const innerContent = whole.slice(openToInMatch, closeFromInMatch);
    const nestedOpen = new RegExp(`<${tagLower}\\b`, 'i').exec(innerContent);
    if (nestedOpen) {
      INLINE_PAIR_RE.lastIndex = openTo + nestedOpen.index;
      continue;
    }
    const kind = INLINE_TAG_KIND[tagLower];
    const colors =
      kind === 'mark' || kind === 'span'
        ? extractInlineMarkColors(whole.slice(0, openToInMatch))
        : {};
    // Only collapse `<span>` / `<font>` in Live Edit when it actually carries a safe color style
    // so structural or custom class spans stay untouched.
    if (kind === 'span' && !colors.textColor && !colors.bgColor) continue;
    spans.push({
      kind,
      openFrom,
      openTo,
      contentFrom: openTo,
      contentTo: closeFrom,
      closeFrom,
      closeTo: openFrom + whole.length,
      ...colors,
    });
  }
  return spans;
}

const SUP_SPAN_RE = /\^([^\s^~\\](?:[^^\s\n]*?[^\s^~\\])?)\^(?!\^)/g;
const SUB_SPAN_RE = /~([^\s~\\](?:[^~\s\n]*?[^\s~\\])?)~(?!~)/g;

/**
 * Find Markdown superscript `^sup^` and subscript `~sub~` spans (#284) on a
 * single line (already masked for inline code), ignoring LaTeX math `$...$`,
 * footnote refs `[^1]`, and link URLs.
 */
export function findSupSubSpans(line: string): LiveInlineHtmlSpan[] {
  const masked = line
    .replace(/\$\$[^$\n]+\$\$|\$(?!\s)[^$\n]*?[^\s$]\$/g, (m) => ' '.repeat(m.length))
    .replace(/\[\^[^\]\n]+\]/g, (m) => ' '.repeat(m.length))
    .replace(/\]\([^)\n]*\)/g, (m) => ' '.repeat(m.length))
    .replace(/https?:\/\/\S+/g, (m) => ' '.repeat(m.length));

  const spans: LiveInlineHtmlSpan[] = [];
  SUP_SPAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SUP_SPAN_RE.exec(masked)) !== null) {
    const start = m.index;
    const prev = start > 0 ? masked[start - 1] : '';
    if (prev && (prev === '\\' || prev === '[' || prev === ']' || prev === '^')) continue;
    const end = start + m[0].length;
    spans.push({
      kind: 'sup',
      openFrom: start,
      openTo: start + 1,
      contentFrom: start + 1,
      contentTo: end - 1,
      closeFrom: end - 1,
      closeTo: end,
    });
  }
  SUB_SPAN_RE.lastIndex = 0;
  while ((m = SUB_SPAN_RE.exec(masked)) !== null) {
    const start = m.index;
    const prev = start > 0 ? masked[start - 1] : '';
    if (prev === '\\' || prev === '~') continue;
    const end = start + m[0].length;
    spans.push({
      kind: 'sub',
      openFrom: start,
      openTo: start + 1,
      contentFrom: start + 1,
      contentTo: end - 1,
      closeFrom: end - 1,
      closeTo: end,
    });
  }
  return spans.sort((a, b) => a.openFrom - b.openFrom);
}

export interface OutlineSegment {
  text: string;
  mark: boolean;
}

/**
 * Split an outline heading into plain and highlighted (`==...==` or
 * `<mark>...</mark>`) segments while keeping inline-code spans untouched.
 */
export function parseOutlineSegments(text: string): OutlineSegment[] {
  if (!text) return [];
  const masked = maskInlineCode(text);
  const spans: Array<{ openFrom: number; contentFrom: number; contentTo: number; closeTo: number }> = [
    ...findMarkSpans(masked),
    ...findInlineHtmlSpans(masked).filter((s) => s.kind === 'mark'),
  ].sort((a, b) => a.openFrom - b.openFrom);

  if (spans.length === 0) {
    return [{ text, mark: false }];
  }

  const out: OutlineSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.openFrom < cursor) continue;
    if (span.openFrom > cursor) {
      out.push({ text: text.slice(cursor, span.openFrom), mark: false });
    }
    const inner = text.slice(span.contentFrom, span.contentTo);
    if (inner) {
      out.push({ text: inner, mark: true });
    }
    cursor = span.closeTo;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), mark: false });
  }
  return out;
}

/** Plain-text label for outline tooltips (`==高亮==` / `<mark>高亮</mark>` → `高亮`,
 *  `$n$` / `\(a+b\)` → `n` / `a+b`). */
export function stripOutlineFormatting(text: string): string {
  const plain = parseOutlineSegments(text)
    .map((s) => s.text)
    .join('');
  return plain
    .replace(/\\\((.+?)\\\)/g, '$1')
    .replace(/(^|[^\\])\$(?!\s)([^$\n]*?[^\s\\])\$(?!\d)/g, (_m, pre: string, inner: string) => {
      // Avoid stripping currency pairs like `$50 and $100`
      if (/^\d[\d,.]*\s+/.test(inner)) return _m;
      return `${pre}${inner}`;
    });
}

