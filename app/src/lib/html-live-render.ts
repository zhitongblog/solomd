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
] as const;

const BLOCK_START_RE = new RegExp(
  `^\\s*<(${LIVE_HTML_BLOCK_TAGS.join('|')})\\b[^>]*>`,
  'i',
);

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
  const start = BLOCK_START_RE.exec(first);
  if (!start) return null;

  const tag = start[1].toLowerCase();
  const tokenRe = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  let depth = 0;
  for (let i = startIndex; i < lines.length; i += 1) {
    tokenRe.lastIndex = 0;
    for (const match of lines[i].matchAll(tokenRe)) {
      const token = match[0];
      if (/^<\//.test(token)) depth -= 1;
      else if (!/\/\s*>$/.test(token)) depth += 1;
    }
    if (depth === 0) return i;
  }

  // Fallback for CommonMark Type-6 unclosed HTML blocks (e.g. `<div style='...'>`
  // with `<dt>`/`<b>` children terminated by a blank line, #836).
  let contiguousEnd = startIndex;
  let hasChildHtml = false;
  const openSameTagRe = new RegExp(`^\\s*<${tag}\\b[^>]*>`, 'i');
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '') break;
    if (openSameTagRe.test(lines[i])) break;
    contiguousEnd = i;
    if (/<\/?[a-z][a-z0-9]*\b[^>]*>/i.test(lines[i])) {
      hasChildHtml = true;
    }
  }
  const openingHasAttr = /^<[a-z][a-z0-9]*\s+[a-z][a-z0-9:-]*\s*=/i.test(start[0].trim());
  if (openingHasAttr || hasChildHtml) {
    return contiguousEnd;
  }
  return null;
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

