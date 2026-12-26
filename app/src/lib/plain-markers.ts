/**
 * plain-markers.ts — marker-aware source renders for the Windows plain-block
 * live editor.
 *
 * The plain editor keeps every block's Markdown source in a <textarea>; the
 * rendered view beside it is a <div> with the same box metrics so swapping
 * between them never moves the page. Two flavors exist:
 *
 * - `renderPlainVisibleMarkers` — the "always show markers" mode: the source is
 *   emitted verbatim and each marker token gets a `plain-md-marker` span so CSS
 *   can dim it.
 * - `renderPlainMirror` — the "pure WYSIWYG" editing surface (#698): same
 *   source-metric layout, but every marker token (and whole marker lines such
 *   as code fences, `$$`/`$$`, `:::` containers and setext underlines) sits
 *   inside a `plain-md-marker` span so `visibility: hidden` removes it from
 *   view while preserving its position. That keeps the transparent-textarea
 *   overlay's caret and selection aligned with the visible text.
 */

import { SAFE_CSS_COLOR_RE } from './html-live-render.ts';

export function escapePlainHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapePlainAttr(s: string): string {
  return escapePlainHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function isSafeTableLinkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  // Strip control characters and whitespace tricks before inspecting scheme
  const compact = trimmed.replace(/[\u0000-\u0020]+/g, '');
  if (/^(?:https?:|mailto:|#)/i.test(compact)) return true;
  if (/^(?:\/|\.\.?\/)/.test(compact)) return !compact.startsWith('//');
  // Allow relative paths without a scheme (no ':' before first '/', '?', or '#')
  const firstDelim = compact.search(/[/?#]/);
  const head = firstDelim >= 0 ? compact.slice(0, firstDelim) : compact;
  return !head.includes(':');
}

const TABLE_CELL_UNSUPPORTED_RE = /!\[|\$|\\\(|\\\[|<[a-zA-Z/!]|\]\[/;
const TABLE_CELL_ESCAPED_PUNCT_RE = /\\[*_~=`[\]()\\]/;
const TABLE_CELL_RAW_MARK_RE = /\*\*|__|~~|==|\*/;
const TABLE_CELL_INLINE_TOKEN_RE =
  /(\*\*)([^\n*]+?)\1|(\b__)([^\n_]+?)__\b|(~~)([^\n~]+?)\5|(==)([^\n=]+?)\7|(\*)([^\n*]+?)\9/g;

/**
 * #978 — Render inline Markdown inside a table cell with visible muted markers
 * (matching `alwaysShowMarkers` outside the table) so entering a cell to edit
 * does not shift/jump the layout. Returns `null` when the cell contains no
 * supported inline syntax or contains rich/ambiguous syntax (images, math, raw
 * HTML, ref-links, escapes, link titles, nested/overlapping markers) that must
 * keep `renderMarkdown`'s full HTML output untouched.
 */
export function formatTableCellWithMarkers(raw: string): string | null {
  if (!raw || raw.includes('\u0000') || TABLE_CELL_ESCAPED_PUNCT_RE.test(raw)) return null;

  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000PH${idx}\u0000`;
  };

  let matched = false;
  // 1. Protect code spans first so `<tag>` or `$x$` inside backticks still show markers.
  let work = raw.replace(/(`+)([^`\n]+?)\1/g, (_m, ticks: string, inner: string) => {
    matched = true;
    const t = escapePlainHtml(ticks);
    return stash(
      `<span class="plain-md-marker">${t}</span><code>${escapePlainHtml(inner)}</code><span class="plain-md-marker">${t}</span>`,
    );
  });

  // Skip rich/unsupported cells outside code spans so math, images, HTML & ref-links stay exact.
  if (TABLE_CELL_UNSUPPORTED_RE.test(work)) return null;

  // 2. Protect links and wikilinks so URLs are never mangled by emphasis regexes.
  //    Bail out on optional link titles / spaces or nested parens inside `(...)`
  //    so `renderMarkdown`'s CommonMark parser stays authoritative.
  let ambiguousLink = false;
  work = work.replace(/\[\[([^\]\n]+)\]\]/g, (_m, target: string) => {
    matched = true;
    const safe = escapePlainAttr(target);
    return stash(
      `<span class="plain-md-marker">[[</span><a class="md-wikilink" data-wikilink="${safe}">${escapePlainHtml(target)}</a><span class="plain-md-marker">]]</span>`,
    );
  });
  work = work.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (full, label: string, url: string) => {
    // Reject optional link titles (`"..."` / `'...'`), internal whitespace, or nested `(`.
    if (/\s|\(/.test(url.trim())) {
      ambiguousLink = true;
      return full;
    }
    if (!isSafeTableLinkUrl(url)) return full;
    // Also skip nested formatted link labels (`[**bold**](url)`) so output matches GFM.
    if (TABLE_CELL_RAW_MARK_RE.test(label) || label.includes('\u0000')) {
      ambiguousLink = true;
      return full;
    }
    matched = true;
    const safeUrlAttr = escapePlainAttr(url.trim());
    const safeUrlText = escapePlainHtml(url);
    return stash(
      `<span class="plain-md-marker">[</span><a href="${safeUrlAttr}">${escapePlainHtml(label)}</a><span class="plain-md-marker">](</span><span class="plain-md-url">${safeUrlText}</span><span class="plain-md-marker">)</span>`,
    );
  });
  if (ambiguousLink) return null;

  // 3. Bail out on triple-star/underscore runs (`***x***`, `___x___`) and
  //    tokenize non-overlapping inline markers in a single left-to-right pass
  //    so HTML tags can never be misnested (`~~a *b~~ c*`).
  if (/\*{3,}|_{3,}/.test(work)) return null;

  const escaped = escapePlainHtml(work);
  let cursor = 0;
  let out = '';
  let overlapping = false;
  TABLE_CELL_INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TABLE_CELL_INLINE_TOKEN_RE.exec(escaped)) !== null) {
    const start = match.index;
    const between = escaped.slice(cursor, start);
    if (TABLE_CELL_RAW_MARK_RE.test(between)) {
      overlapping = true;
      break;
    }
    let marker = '';
    let tag = '';
    let inner = '';
    if (match[1]) {
      marker = '**';
      tag = 'strong';
      inner = match[2];
    } else if (match[3]) {
      // Guard intraword `__` (`foo__bar__baz`, `__init__` inside identifiers)
      const prevCh = start > 0 ? escaped[start - 1] : '';
      const nextIdx = start + match[0].length;
      const nextCh = nextIdx < escaped.length ? escaped[nextIdx] : '';
      if (/[A-Za-z0-9_]/.test(prevCh) || /[A-Za-z0-9_]/.test(nextCh)) {
        out += escaped.slice(cursor, nextIdx);
        cursor = nextIdx;
        continue;
      }
      marker = '__';
      tag = 'strong';
      inner = match[4];
    } else if (match[5]) {
      marker = '~~';
      tag = 'del';
      inner = match[6];
    } else if (match[7]) {
      marker = '==';
      tag = 'mark';
      inner = match[8];
    } else if (match[9]) {
      marker = '*';
      tag = 'em';
      inner = match[10];
    }
    if (TABLE_CELL_RAW_MARK_RE.test(inner)) {
      overlapping = true;
      break;
    }
    matched = true;
    out += between;
    out += `<span class="plain-md-marker">${marker}</span><${tag}>${inner}</${tag}><span class="plain-md-marker">${marker}</span>`;
    cursor = start + match[0].length;
  }
  if (overlapping) return null;
  const tail = escaped.slice(cursor);
  // Any unmatched leftover emphasis delimiter indicates nested/overlapping syntax — keep renderMarkdown output.
  if (TABLE_CELL_RAW_MARK_RE.test(tail)) return null;
  out += tail;

  if (!matched) return null;
  return out.replace(/\u0000PH(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)] ?? '');
}

/**
 * #978 — Apply muted inline Markdown markers to rendered table cells inside `root`
 * using the parsed table model so cell content matches the editing state in
 * non-WYSIWYG "always show markers" mode.
 */
export function applyTableCellMarkers(
  root: ParentNode,
  model: { header: string[]; rows: string[][] } | null,
): void {
  if (!model) return;
  const table = root.querySelector('table');
  if (!table) return;
  const headRow = table.querySelector('thead > tr');
  if (headRow) {
    const ths = Array.from(headRow.children).filter((el) => el.tagName === 'TH');
    for (let c = 0; c < Math.min(ths.length, model.header.length); c++) {
      const html = formatTableCellWithMarkers(model.header[c] ?? '');
      if (html !== null) ths[c].innerHTML = html;
    }
  }
  const tbody = table.querySelector('tbody');
  if (!tbody) return;
  const trs = Array.from(tbody.children).filter((el) => el.tagName === 'TR');
  for (let r = 0; r < Math.min(trs.length, model.rows.length); r++) {
    const tds = Array.from(trs[r].children).filter((el) => el.tagName === 'TD');
    const rowCells = model.rows[r] ?? [];
    for (let c = 0; c < Math.min(tds.length, rowCells.length); c++) {
      const html = formatTableCellWithMarkers(rowCells[c] ?? '');
      if (html !== null) tds[c].innerHTML = html;
    }
  }
}

export function formatPlainInlineWithMarkers(raw: string, decorateUrl = false): string {
  const codeSpans: string[] = [];
  const withCodePlaceholders = raw.replace(/(`+)([^`\n]+?)\1/g, (_m, ticks: string, inner: string) => {
    const idx = codeSpans.length;
    codeSpans.push(
      `<span class="plain-md-marker">${escapePlainHtml(ticks)}</span><code>${escapePlainHtml(inner)}</code><span class="plain-md-marker">${escapePlainHtml(ticks)}</span>`,
    );
    return `\u0000CODE${idx}\u0000`;
  });
  let out = escapePlainHtml(withCodePlaceholders);
  out = out.replace(
    /\[\[([^\]\n]+)\]\]/g,
    '<span class="plain-md-marker">[[</span><a class="md-wikilink" data-wikilink="$1">$1</a><span class="plain-md-marker">]]</span>',
  );
  out = out.replace(
    /(!?)\[([^\]\n]+)\]\(([^)\n]+)\)/g,
    (_m, bang: string, label: string, url: string) =>
      // #897 — in the always-show-markers view the link destination stays
      // visible; tag it `plain-md-url` so it can pick up `--md-url`.
      decorateUrl
        ? `<span class="plain-md-marker">${bang}[</span><a href="${url}">${label}</a><span class="plain-md-marker">](</span><span class="plain-md-url">${url}</span><span class="plain-md-marker">)</span>`
        : `<span class="plain-md-marker">${bang}[</span><a href="${url}">${label}</a><span class="plain-md-marker">](${url})</span>`,
  );
  out = out.replace(
    /(\*\*|__)([^\n]+?)\1/g,
    '<span class="plain-md-marker">$1</span><strong>$2</strong><span class="plain-md-marker">$1</span>',
  );
  out = out.replace(
    /(~~)([^\n]+?)\1/g,
    '<span class="plain-md-marker">$1</span><del>$2</del><span class="plain-md-marker">$1</span>',
  );
  out = out.replace(
    /(==)([^\n]+?)\1/g,
    '<span class="plain-md-marker">$1</span><mark>$2</mark><span class="plain-md-marker">$1</span>',
  );
  out = out.replace(
    /(^|[^*])(\*)([^*\n]+?)\2(?!\*)/g,
    '$1<span class="plain-md-marker">$2</span><em>$3</em><span class="plain-md-marker">$2</span>',
  );
  // Render safe colored `<span style="color: ...">` / `<font color="...">` inline wrappers
  // in Windows plain-block live/mirror mode with hidden/dimmed tag markers.
  out = out.replace(
    /(&lt;(span|font)\b([^<>]*)&gt;)((?:(?!&lt;\2\b)[^\n])*?)(&lt;\/\2\s*&gt;)/gi,
    (full, openEsc: string, tagName: string, attrs: string, inner: string, closeEsc: string) => {
      let textColor = '';
      let bgColor = '';
      const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const styleVal = (styleMatch?.[1] ?? styleMatch?.[2] ?? '').trim();
      if (styleVal) {
        for (const decl of styleVal.split(';')) {
          const colon = decl.indexOf(':');
          if (colon < 0) continue;
          const prop = decl.slice(0, colon).trim().toLowerCase();
          const val = decl.slice(colon + 1).trim();
          if (!SAFE_CSS_COLOR_RE.test(val)) continue;
          if (prop === 'color') textColor = val;
          else if (prop === 'background-color' || prop === 'background') bgColor = val;
        }
      }
      if (!textColor && tagName.toLowerCase() === 'font') {
        const cm = /\bcolor\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s&]+))/i.exec(attrs);
        const val = (cm?.[1] ?? cm?.[2] ?? cm?.[3] ?? '').trim();
        if (val && SAFE_CSS_COLOR_RE.test(val)) textColor = val;
      }
      if (!textColor && !bgColor) return full;
      const parts: string[] = [];
      if (textColor) parts.push(`color:${textColor}`);
      if (bgColor) parts.push(`background-color:${bgColor}`);
      return `<span class="plain-md-marker">${openEsc}</span><span style="${parts.join(';')}">${inner}</span><span class="plain-md-marker">${closeEsc}</span>`;
    },
  );
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? '');
  return out;
}

/**
 * #536 — When `alwaysShowMarkers` is on in the Windows plain-block live editor,
 * render text/heading/list/quote blocks with their exact Markdown markers preserved
 * and matching `.plain-block__textarea` box metrics so clicking any line never
 * causes layout shift or page jumping.
 */
export function renderPlainVisibleMarkers(src: string): string {
  const singleHeading = /^(\s*(#{1,6})\s+)(.*)$/.exec(src);
  if (singleHeading && !src.includes('\n')) {
    const level = singleHeading[2].length;
    return `<h${level} class="plain-block__markers"><span class="plain-md-marker">${escapePlainHtml(singleHeading[1])}</span>${formatPlainInlineWithMarkers(singleHeading[3], true)}</h${level}>`;
  }
  const lines = src.split('\n').map((line) => {
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      return `<span class="plain-md-marker plain-md-hr-marker">${escapePlainHtml(line)}</span>`;
    }
    const prefixMatch = /^(\s*(?:[-+*]\s+\[[ xX]\]\s+|(?:[-+*]|\d+[.)])\s+|(?:>\s?)+|#{1,6}\s+))(.*)$/.exec(
      line,
    );
    if (prefixMatch) {
      // #897 — list markers keep `--md-list` even while "always show markers" is on.
      const listPrefix = /^\s*(?:[-+*]\s+\[[ xX]\]\s+|(?:[-+*]|\d+[.)])\s+)/.test(prefixMatch[1]);
      const cls = listPrefix ? 'plain-md-marker plain-md-list-marker' : 'plain-md-marker';
      return `<span class="${cls}">${escapePlainHtml(prefixMatch[1])}</span>${formatPlainInlineWithMarkers(prefixMatch[2], true)}`;
    }
    return formatPlainInlineWithMarkers(line, true);
  });
  return `<div class="plain-block__markers">${lines.join('\n')}</div>`;
}

/** A whole line that is itself marker syntax — hidden end to end in the mirror. */
const MIRROR_MARKER_LINE = /^\s*(?:`{3,}.*|~{3,}.*|\$\$|\\\[|\\\]|\.{3}|={3,}|-{3,}|\*{3,}|_{3,}|:{3,}.*)$/;
/** Opening/closing math fence carrying a LaTeX environment on the same line (`$$\begin{align*}`, `\end{align*}$$`). */
const MIRROR_MATH_FENCE_EDGE = /^(\s*\$\$)(.+)$|^(.+?)(\$\$\s*)$/;
/** One-line math block (`$$E=mc^2$$`, `\[x\]`), own block in the splitter. */
const MIRROR_MATH_SINGLE = /^(\s*(?:\$\$|\\\[))(.*?)(\$\$|\\\])(\s*)$/;
const MIRROR_LINE_PREFIX =
  /^(\s*(?:[-+*]\s+\[[ xX]\]\s+|(?:[-+*]|\d+[.)])\s+|(?:>\s?)+|#{1,6}\s+))(.*)$/;

/**
 * #698 — the mirror render for pure WYSIWYG on the Windows plain-block live
 * editor. Same structure as `renderPlainVisibleMarkers`, additionally wrapping
 * the whole marker lines a plain paragraph tokenizer would leave visible:
 * fenced-code backtick/tilde lines, `$$` / `\[` / `\]` math fences, `:::`
 * container fences, `...` front-matter closers and setext underlines. With the
 * marker spans hidden, only content remains, at the exact positions the source
 * text occupies in the transparent editing <textarea> stacked on top.
 */
export function renderPlainMirror(src: string): string {
  const singleHeading = /^(\s*(#{1,6})\s+)(.*)$/.exec(src);
  if (singleHeading && !src.includes('\n')) {
    const level = singleHeading[2].length;
    return `<h${level} class="plain-block__markers"><span class="plain-md-marker">${escapePlainHtml(singleHeading[1])}</span>${formatPlainInlineWithMarkers(singleHeading[3])}</h${level}>`;
  }
  const lines = src.split('\n').map((line) => {
    if (MIRROR_MARKER_LINE.test(line)) {
      return `<span class="plain-md-marker">${escapePlainHtml(line)}</span>`;
    }
    const mathSingle = MIRROR_MATH_SINGLE.exec(line);
    if (mathSingle) {
      return `<span class="plain-md-marker">${escapePlainHtml(mathSingle[1])}</span>${formatPlainInlineWithMarkers(mathSingle[2])}<span class="plain-md-marker">${escapePlainHtml(mathSingle[3] + mathSingle[4])}</span>`;
    }
    const mathEdge = MIRROR_MATH_FENCE_EDGE.exec(line);
    if (mathEdge) {
      if (mathEdge[1]) {
        return `<span class="plain-md-marker">${escapePlainHtml(mathEdge[1])}</span>${formatPlainInlineWithMarkers(mathEdge[2])}`;
      }
      return `${formatPlainInlineWithMarkers(mathEdge[3])}<span class="plain-md-marker">${escapePlainHtml(mathEdge[4])}</span>`;
    }
    const prefixMatch = MIRROR_LINE_PREFIX.exec(line);
    if (prefixMatch) {
      return `<span class="plain-md-marker">${escapePlainHtml(prefixMatch[1])}</span>${formatPlainInlineWithMarkers(prefixMatch[2])}`;
    }
    return formatPlainInlineWithMarkers(line);
  });
  return `<div class="plain-block__markers">${lines.join('\n')}</div>`;
}
