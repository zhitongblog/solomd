/**
 * Markdown formatting commands (#296, #274) — bold, italic, headings, lists…
 *
 * Pure text in, one edit out. SoloMD is three editors (CodeMirror, the plain
 * block editor, the plain flat editor — see `onTransformCase` in Editor.vue),
 * and a formatting command written against any one of them is dead in the
 * other two. So *what* changes is decided here, from a string and a
 * selection, and each editor only applies the result.
 *
 * Every command is a toggle: run it on text that already has the format and
 * the format comes off. That is what makes one shortcut enough.
 */

import { enclosingListContentIndent } from './list-continuation';
import { applyChanges, mapPos, renumberChanges } from './list-renumber.ts';
import { SAFE_CSS_COLOR_RE } from './html-live-render.ts';

export type FormatKind =
  | 'bold'
  | 'underline'
  | 'italic'
  | 'strike'
  | 'highlight'
  | 'textColor'
  | 'code'
  | 'link'
  | 'subscript'
  | 'superscript'
  | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  | 'quote'
  | 'ul'
  | 'ol'
  | 'task'
  | 'codeblock';

export const FORMAT_KINDS: FormatKind[] = [
  'bold', 'italic', 'underline', 'strike', 'highlight', 'textColor', 'code', 'link',
  'subscript', 'superscript',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'quote', 'ul', 'ol', 'task', 'codeblock',
];

export interface FormatEdit {
  /** Replace `doc[from, to)` with `insert`… */
  from: number;
  to: number;
  insert: string;
  /** …then select this range (offsets in the *new* document). */
  selFrom: number;
  selTo: number;
}

const WORD = /[\p{L}\p{N}_]/u;
// Chinese, Japanese and Korean do not put spaces between words, so "the word
// under the caret" would be the whole clause. There a bare caret just opens
// an empty pair of markers to type into.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const isWordChar = (ch: string) => WORD.test(ch) && !UNSPACED.test(ch);

/** Selection, or the word under a bare caret — so ⌘B on a word just works. */
function targetRange(doc: string, from: number, to: number): [number, number] {
  if (from !== to) return [from, to];
  let s = from;
  let e = from;
  while (s > 0 && isWordChar(doc[s - 1])) s--;
  while (e < doc.length && isWordChar(doc[e])) e++;
  return [s, e];
}

function runBefore(doc: string, pos: number, ch: string): number {
  let n = 0;
  while (pos - n - 1 >= 0 && doc[pos - n - 1] === ch) n++;
  return n;
}
function runAfter(doc: string, pos: number, ch: string): number {
  let n = 0;
  while (pos + n < doc.length && doc[pos + n] === ch) n++;
  return n;
}

/**
 * Bold and italic share a character, so "is this italic?" cannot be answered
 * by looking for one `*`: `**word**` has one on each side too. Count the run
 * instead — 2 is bold, 1 is italic, 3 is both — and add or remove exactly the
 * asterisks this command owns.
 */
function toggleStars(doc: string, from: number, to: number, width: 1 | 2): FormatEdit {
  let [s, e] = targetRange(doc, from, to);
  // A selection that *includes* its markers ("**word**") counts as formatted
  // too: pull the markers out of the range and let the run count see them.
  while (s < e && doc[s] === '*' && doc[e - 1] === '*' && e - s >= 2) { s++; e--; }
  const n = Math.min(runBefore(doc, s, '*'), runAfter(doc, e, '*'), 3);
  const has = width === 2 ? n >= 2 : n % 2 === 1;
  const inner = doc.slice(s, e);
  if (has) {
    return { from: s - width, to: e + width, insert: inner, selFrom: s - width, selTo: e - width };
  }
  // A bare caret inside an existing span the word rule cannot see — CJK,
  // where the "word" is empty (这是**粗|体**文字), or a Latin span of several
  // words — takes that span's markers off instead of nesting a new pair.
  if (from === to) {
    const span = enclosingStarSpan(doc, from, width);
    if (span) {
      const [openEnd, closeStart] = span;
      return {
        from: openEnd - width,
        to: closeStart + width,
        insert: doc.slice(openEnd, closeStart),
        selFrom: from - width,
        selTo: from - width,
      };
    }
  }
  const m = '*'.repeat(width);
  return { from: s, to: e, insert: m + inner + m, selFrom: s + width, selTo: e + width };
}

/**
 * The `**…**` (width 2) or `*…*` (width 1) span on the caret's line that
 * contains `pos`, as [end of the opening run, start of the closing run].
 * Runs pair up left to right — the second run of a kind closes the first —
 * so a caret *between* two spans is in neither. A run of 3 counts for both.
 */
function enclosingStarSpan(doc: string, pos: number, width: 1 | 2): [number, number] | null {
  const ls = pos > 0 ? doc.lastIndexOf('\n', pos - 1) + 1 : 0;
  let le = doc.indexOf('\n', pos);
  if (le < 0) le = doc.length;
  const runs: [number, number][] = [];
  for (let i = ls; i < le; ) {
    if (doc[i] !== '*') { i++; continue; }
    let j = i;
    while (j < le && doc[j] === '*') j++;
    const n = j - i;
    if (width === 2 ? n >= 2 : n % 2 === 1) runs.push([i, j]);
    i = j;
  }
  for (let k = 0; k + 1 < runs.length; k += 2) {
    const openEnd = runs[k][1];
    const closeStart = runs[k + 1][0];
    if (closeStart > openEnd && pos >= openEnd && pos <= closeStart) return [openEnd, closeStart];
  }
  return null;
}

function toggleWrap(doc: string, from: number, to: number, marker: string): FormatEdit {
  let [s, e] = targetRange(doc, from, to);
  const w = marker.length;
  if (e - s >= 2 * w && doc.slice(s, s + w) === marker && doc.slice(e - w, e) === marker) {
    s += w;
    e -= w;
  }
  const inner = doc.slice(s, e);
  if (doc.slice(s - w, s) === marker && doc.slice(e, e + w) === marker) {
    return { from: s - w, to: e + w, insert: inner, selFrom: s - w, selTo: e - w };
  }
  if (from === to && w >= 2) {
    const ls = from > 0 ? doc.lastIndexOf('\n', from - 1) + 1 : 0;
    let le = doc.indexOf('\n', from);
    if (le < 0) le = doc.length;
    const line = doc.slice(ls, le);
    let idx = 0;
    while (idx < line.length) {
      const o = line.indexOf(marker, idx);
      if (o < 0) break;
      const c = line.indexOf(marker, o + w);
      if (c < 0) break;
      const openEnd = ls + o + w;
      const closeStart = ls + c;
      if (closeStart > openEnd && from >= openEnd && from <= closeStart) {
        return {
          from: ls + o,
          to: closeStart + w,
          insert: doc.slice(openEnd, closeStart),
          selFrom: from - w,
          selTo: from - w,
        };
      }
      idx = c + w;
    }
  }
  return { from: s, to: e, insert: marker + inner + marker, selFrom: s + w, selTo: e + w };
}

/**
 * `targetRange`'s word rule is happy to hand back `u>foo` for a caret inside
 * `<u>foo</u>` — a tag name is made of word characters too. A bare caret's
 * range is trimmed back to the text between the tags, so the span `toggleTag`
 * looks at is the content and the tags around it stay visible.
 */
function textRun(doc: string, from: number, to: number): [number, number] {
  let [s, e] = targetRange(doc, from, to);
  const gt = doc.lastIndexOf('>', e - 1);
  if (gt >= s) s = gt + 1;
  const lt = doc.indexOf('<', s);
  if (lt >= 0 && lt < e) e = lt;
  return [s, e];
}

/**
 * Underline, subscript and superscript — the three formats Markdown has no
 * syntax of its own for. The renderer runs with `html: true` and the
 * sanitizer passes inline HTML (`<sub>` is one of the tags it names), so
 * these are written as the tags themselves and render everywhere the note
 * goes. Still a toggle: run it with the caret inside the span and the tags
 * come off, exactly like bold.
 */
function toggleTag(doc: string, from: number, to: number, tag: 'u' | 'sub' | 'sup'): FormatEdit {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let [s, e] = from === to ? textRun(doc, from, to) : targetRange(doc, from, to);
  // A selection that includes its own tags counts as formatted too.
  if (e - s >= open.length + close.length && doc.startsWith(open, s) && doc.endsWith(close, e)) {
    s += open.length;
    e -= close.length;
  }
  const inner = doc.slice(s, e);
  const wraps =
    s >= open.length &&
    e + close.length <= doc.length &&
    doc.slice(s - open.length, s) === open &&
    doc.slice(e, e + close.length) === close;
  if (wraps) {
    return {
      from: s - open.length,
      to: e + close.length,
      insert: inner,
      selFrom: s - open.length,
      selTo: e - open.length,
    };
  }
  const ls = from > 0 ? doc.lastIndexOf('\n', from - 1) + 1 : 0;
  let le = doc.indexOf('\n', to);
  if (le < 0) le = doc.length;
  if (doc.indexOf('\n', from) < 0 || doc.indexOf('\n', from) >= to) {
    const line = doc.slice(ls, le);
    let idx = 0;
    while (idx < line.length) {
      const o = line.indexOf(open, idx);
      if (o < 0) break;
      const c = line.indexOf(close, o + open.length);
      if (c < 0) break;
      const openEnd = ls + o + open.length;
      const closeStart = ls + c;
      if (closeStart > openEnd && from >= openEnd && to <= closeStart) {
        return {
          from: ls + o,
          to: closeStart + close.length,
          insert: doc.slice(openEnd, closeStart),
          selFrom: from - open.length,
          selTo: to - open.length,
        };
      }
      idx = c + close.length;
    }
  }
  return { from: s, to: e, insert: open + inner + close, selFrom: s + open.length, selTo: e + open.length };
}

export interface HighlightSwatch {
  id: string;
  color: string;
  labelZh: string;
  labelEn: string;
}

export const HIGHLIGHT_COLOR_SWATCHES: HighlightSwatch[] = [
  { id: 'yellow', color: '#fde047', labelZh: '明黄', labelEn: 'Yellow' },
  { id: 'orange', color: '#fdba74', labelZh: '暖橙', labelEn: 'Orange' },
  { id: 'green', color: '#86efac', labelZh: '翠绿', labelEn: 'Green' },
  { id: 'blue', color: '#93c5fd', labelZh: '天蓝', labelEn: 'Blue' },
  { id: 'purple', color: '#d8b4fe', labelZh: '浅紫', labelEn: 'Purple' },
  { id: 'pink', color: '#fda4af', labelZh: '珊瑚粉', labelEn: 'Pink' },
];

export const TEXT_COLOR_SWATCHES: HighlightSwatch[] = [
  { id: 'red', color: '#e03131', labelZh: '赤红', labelEn: 'Red' },
  { id: 'orange', color: '#e8590c', labelZh: '橙色', labelEn: 'Orange' },
  { id: 'amber', color: '#d97706', labelZh: '琥珀', labelEn: 'Amber' },
  { id: 'green', color: '#2b8a3e', labelZh: '森绿', labelEn: 'Green' },
  { id: 'teal', color: '#0c8599', labelZh: '青蓝', labelEn: 'Teal' },
  { id: 'blue', color: '#1971c2', labelZh: '深蓝', labelEn: 'Blue' },
  { id: 'purple', color: '#7048e8', labelZh: '紫罗兰', labelEn: 'Purple' },
  { id: 'gray', color: '#64748b', labelZh: '石板灰', labelEn: 'Gray' },
];

export const TEXT_COLOR_SWATCHES_DARK: HighlightSwatch[] = [
  { id: 'red', color: '#ff6b6b', labelZh: '亮红', labelEn: 'Red' },
  { id: 'orange', color: '#ff922b', labelZh: '亮橙', labelEn: 'Orange' },
  { id: 'amber', color: '#fcc419', labelZh: '金黄', labelEn: 'Amber' },
  { id: 'green', color: '#51cf66', labelZh: '翠绿', labelEn: 'Green' },
  { id: 'teal', color: '#22b8cf', labelZh: '青蓝', labelEn: 'Teal' },
  { id: 'blue', color: '#4dabf7', labelZh: '天蓝', labelEn: 'Blue' },
  { id: 'purple', color: '#b197fc', labelZh: '浅紫', labelEn: 'Purple' },
  { id: 'gray', color: '#adb5bd', labelZh: '浅灰', labelEn: 'Gray' },
];

interface StyleDecl {
  prop: string;
  val: string;
  raw: string;
}

function parseStyleDecls(styleVal: string): StyleDecl[] {
  const out: StyleDecl[] = [];
  for (const part of styleVal.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    const val = trimmed.slice(colon + 1).trim();
    out.push({ prop, val, raw: trimmed });
  }
  return out;
}

function inspectColorTagAttrs(tagName: string, attrs: string): {
  prevColor: string | null;
  remainingDecls: StyleDecl[];
  otherAttrs: string;
} {
  const styleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
  const styleMatch = styleRe.exec(attrs);
  const decls = styleMatch ? parseStyleDecls(styleMatch[1] ?? styleMatch[2] ?? '') : [];
  const colorDecl = decls.find((d) => d.prop === 'color');
  const remainingDecls = decls.filter((d) => d.prop !== 'color');

  let fontColor: string | null = null;
  let stripped = attrs.replace(styleRe, '');
  if (tagName === 'font') {
    const fontColorRe = /\bcolor\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
    const fm = fontColorRe.exec(stripped);
    if (fm) {
      fontColor = (fm[1] ?? fm[2] ?? fm[3] ?? '').trim() || null;
      stripped = stripped.replace(fontColorRe, '');
    }
  }
  const otherAttrs = stripped.replace(/\s+/g, ' ').trim();
  const prevColor = colorDecl?.val ?? fontColor;
  return { prevColor, remainingDecls, otherAttrs };
}

function rewriteColorTagWrapper(
  tagName: string,
  remainingDecls: StyleDecl[],
  otherAttrs: string,
  nextColor: string,
): { open: string; close: string } | null {
  if (!nextColor) {
    if (remainingDecls.length === 0 && !otherAttrs) return null;
    const stylePart = remainingDecls.length
      ? ` style="${remainingDecls.map((d) => d.raw).join('; ')}"`
      : '';
    const attrPart = otherAttrs ? ` ${otherAttrs}` : '';
    return { open: `<${tagName}${attrPart}${stylePart}>`, close: `</${tagName}>` };
  }
  if (remainingDecls.length === 0 && !otherAttrs) {
    return { open: `<span style="color: ${nextColor}">`, close: '</span>' };
  }
  const nextStyle = [...remainingDecls.map((d) => d.raw), `color: ${nextColor}`].join('; ');
  const attrPart = otherAttrs ? ` ${otherAttrs}` : '';
  return { open: `<${tagName}${attrPart} style="${nextStyle}">`, close: `</${tagName}>` };
}

/**
 * Apply, switch, or clear text foreground color via `<span style="color: ...">...</span>`.
 * - Rejects unsafe CSS color values via `SAFE_CSS_COLOR_RE`.
 * - Preserves sibling CSS declarations (e.g. `background-color`) when editing or clearing `color`.
 * - Supports nested `<span>` elements and multiline selections (preserving `LINE_PREFIX`).
 */
export function applyTextColor(doc: string, from: number, to: number, color: string): FormatEdit {
  const a = Math.max(0, Math.min(from, to, doc.length));
  const b = Math.max(0, Math.min(Math.max(from, to), doc.length));
  const trimmedColor = color.trim();
  if (trimmedColor && !SAFE_CSS_COLOR_RE.test(trimmedColor)) {
    return { from: a, to: b, insert: doc.slice(a, b), selFrom: a, selTo: b };
  }

  // Multiline selection: wrap/replace/clear each non-empty line independently,
  // preserving list/heading/blockquote prefixes just like `toggleTagLines`.
  if (doc.slice(a, b).includes('\n')) {
    const segs = doc.slice(a, b).split('\n');
    const atLineStart = a === 0 || doc[a - 1] === '\n';
    const parts = segs.map((seg, i) => {
      const lineStart = i > 0 || atLineStart;
      const pre = lineStart ? seg.match(LINE_PREFIX)?.[0] ?? '' : '';
      const rest = seg.slice(pre.length);
      const core = rest.replace(/\s+$/, '');
      return { pre, core, post: rest.slice(core.length) };
    });
    const filled = parts.filter((p) => p.core);
    const fullColorSpanRe = /^<(span|font)\b([^>]*)>([\s\S]*)<\/\1\s*>$/i;
    const allHaveSameColor =
      trimmedColor !== '' &&
      filled.length > 0 &&
      filled.every((p) => {
        const m = fullColorSpanRe.exec(p.core);
        if (!m) return false;
        const inner = m[3];
        if (new RegExp(`<${m[1]}\\b`, 'i').test(inner)) return false;
        const { prevColor } = inspectColorTagAttrs(m[1].toLowerCase(), m[2] ?? '');
        return prevColor !== null && prevColor.toLowerCase() === trimmedColor.toLowerCase();
      });
    const targetColor = allHaveSameColor ? '' : trimmedColor;
    const insert = parts
      .map(({ pre, core, post }) => {
        if (!core) return pre + post;
        const lineEdit = applyTextColor(core, 0, core.length, targetColor);
        const nextCore = core.slice(0, lineEdit.from) + lineEdit.insert + core.slice(lineEdit.to);
        return pre + nextCore + post;
      })
      .join('\n');
    return { from: a, to: b, insert, selFrom: a, selTo: a + insert.length };
  }

  const ls = a > 0 ? doc.lastIndexOf('\n', a - 1) + 1 : 0;
  let le = doc.indexOf('\n', b);
  if (le < 0) le = doc.length;
  const line = doc.slice(ls, le);
  const colorSpanRe = /<(span|font)\b([^>]*)>(.*?)<\/\1\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = colorSpanRe.exec(line)) !== null) {
    const tagName = m[1].toLowerCase();
    const attrs = m[2] ?? '';
    const openLen = m[0].indexOf('>') + 1;
    const closeLen = m[0].length - m[0].toLowerCase().lastIndexOf('</');
    const innerRaw = m[0].slice(openLen, m[0].length - closeLen);
    // If this match crosses a nested opening tag of the same name, advance to the inner tag.
    const nestedOpen = new RegExp(`<${tagName}\\b`, 'i').exec(innerRaw);
    if (nestedOpen) {
      colorSpanRe.lastIndex = m.index + openLen + nestedOpen.index;
      continue;
    }
    const { prevColor, remainingDecls, otherAttrs } = inspectColorTagAttrs(tagName, attrs);
    if (!prevColor) continue;
    const spanStart = ls + m.index;
    const spanEnd = spanStart + m[0].length;
    const contentStart = spanStart + openLen;
    const contentEnd = spanEnd - closeLen;
    if (
      (a >= contentStart && b <= contentEnd) ||
      (a === spanStart && b === spanEnd)
    ) {
      const inner = doc.slice(contentStart, contentEnd);
      const nextColor =
        !trimmedColor || prevColor.toLowerCase() === trimmedColor.toLowerCase() ? '' : trimmedColor;
      const wrapped = rewriteColorTagWrapper(tagName, remainingDecls, otherAttrs, nextColor);
      if (!wrapped) {
        return {
          from: spanStart,
          to: spanEnd,
          insert: inner,
          selFrom: spanStart,
          selTo: spanStart + inner.length,
        };
      }
      const nextInsert = `${wrapped.open}${inner}${wrapped.close}`;
      return {
        from: spanStart,
        to: spanEnd,
        insert: nextInsert,
        selFrom: spanStart + wrapped.open.length,
        selTo: spanStart + wrapped.open.length + inner.length,
      };
    }
  }

  if (!trimmedColor) {
    return { from: a, to: b, insert: doc.slice(a, b), selFrom: a, selTo: b };
  }

  const [s, e] = a === b ? textRun(doc, a, b) : targetRange(doc, a, b);
  const inner = doc.slice(s, e);
  const open = `<span style="color: ${trimmedColor}">`;
  const close = '</span>';
  return {
    from: s,
    to: e,
    insert: `${open}${inner}${close}`,
    selFrom: s + open.length,
    selTo: s + open.length + inner.length,
  };
}

/**
 * Apply or toggle a colored `<mark style="background-color: ...">` or standard
 * `==...==` highlight on `[from, to]`.
 * - When `color` is `''`, toggles `==...==` (or unwraps an enclosing `<mark...>`).
 * - When `color` is non-empty, wraps with `<mark style="background-color: ${color}">...</mark>`
 *   (or unwraps if already wrapped in the exact same color, or replaces an
 *   existing `<mark...>` / `==...==` wrapper).
 */
export function applyHighlightColor(doc: string, from: number, to: number, color: string): FormatEdit {
  const a = Math.max(0, Math.min(from, to, doc.length));
  const b = Math.max(0, Math.min(Math.max(from, to), doc.length));
  const trimmedColor = color.trim();

  // Check if the selection (or caret) is inside a single-line `<mark ...>...</mark>` span
  const ls = a > 0 ? doc.lastIndexOf('\n', a - 1) + 1 : 0;
  let le = doc.indexOf('\n', b);
  if (le < 0) le = doc.length;
  const line = doc.slice(ls, le);
  const markRe = /<mark\b[^>]*>(.*?)<\/mark\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = markRe.exec(line)) !== null) {
    const spanStart = ls + m.index;
    const spanEnd = spanStart + m[0].length;
    const openLen = m[0].indexOf('>') + 1;
    const closeLen = m[0].length - m[0].toLowerCase().lastIndexOf('</');
    const contentStart = spanStart + openLen;
    const contentEnd = spanEnd - closeLen;
    if (
      (a >= contentStart && b <= contentEnd) ||
      (a === spanStart && b === spanEnd)
    ) {
      const inner = doc.slice(contentStart, contentEnd);
      const openTag = m[0].slice(0, openLen);
      if (!trimmedColor) {
        return {
          from: spanStart,
          to: spanEnd,
          insert: inner,
          selFrom: spanStart,
          selTo: spanStart + inner.length,
        };
      }
      const nextOpen = `<mark style="background-color: ${trimmedColor}">`;
      const nextClose = '</mark>';
      if (openTag.toLowerCase() === nextOpen.toLowerCase()) {
        return {
          from: spanStart,
          to: spanEnd,
          insert: inner,
          selFrom: spanStart,
          selTo: spanStart + inner.length,
        };
      }
      const nextInsert = `${nextOpen}${inner}${nextClose}`;
      return {
        from: spanStart,
        to: spanEnd,
        insert: nextInsert,
        selFrom: spanStart + nextOpen.length,
        selTo: spanStart + nextOpen.length + inner.length,
      };
    }
  }

  if (!trimmedColor) {
    return applyFormat(doc, a, b, 'highlight');
  }

  let [s, e] = a === b ? textRun(doc, a, b) : targetRange(doc, a, b);
  if (e - s >= 4 && doc.slice(s, s + 2) === '==' && doc.slice(e - 2, e) === '==') {
    s += 2;
    e -= 2;
  }
  const hasEqWrap = s >= 2 && e + 2 <= doc.length && doc.slice(s - 2, s) === '==' && doc.slice(e, e + 2) === '==';
  const inner = doc.slice(s, e);
  const open = `<mark style="background-color: ${trimmedColor}">`;
  const close = '</mark>';
  const replaceFrom = hasEqWrap ? s - 2 : s;
  const replaceTo = hasEqWrap ? e + 2 : e;
  return {
    from: replaceFrom,
    to: replaceTo,
    insert: `${open}${inner}${close}`,
    selFrom: replaceFrom + open.length,
    selTo: replaceFrom + open.length + inner.length,
  };
}


function toggleTagLines(doc: string, from: number, to: number, openTag: string, closeTag: string): FormatEdit {
  const ow = openTag.length;
  const cw = closeTag.length;
  const segs = doc.slice(from, to).split('\n');
  const atLineStart = from === 0 || doc[from - 1] === '\n';
  const parts = segs.map((seg, i) => {
    const lineStart = i > 0 || atLineStart;
    const pre = lineStart ? seg.match(LINE_PREFIX)?.[0] ?? '' : '';
    const rest = seg.slice(pre.length);
    const core = rest.replace(/\s+$/, '');
    return { pre, core, post: rest.slice(core.length) };
  });
  const has = (c: string) =>
    c.length >= ow + cw &&
    c.slice(0, ow).toLowerCase() === openTag &&
    c.slice(c.length - cw).toLowerCase() === closeTag;
  const filled = parts.filter((p) => p.core);
  const remove = filled.length > 0 && filled.every((p) => has(p.core));
  const insert = parts
    .map(({ pre, core, post }) => {
      if (!core) return pre + post;
      if (remove) return pre + core.slice(ow, core.length - cw) + post;
      return pre + (has(core) ? core : openTag + core + closeTag) + post;
    })
    .join('\n');
  return { from, to, insert, selFrom: from, selTo: from + insert.length };
}

function makeLink(doc: string, from: number, to: number): FormatEdit {
  const [s, e] = targetRange(doc, from, to);
  const inner = doc.slice(s, e);
  // A selected URL is the destination, not the label.
  if (/^(https?:\/\/|www\.)\S+$/i.test(inner)) {
    return { from: s, to: e, insert: `[](${inner})`, selFrom: s + 1, selTo: s + 1 };
  }
  const insert = `[${inner}](url)`;
  const urlAt = s + inner.length + 3;
  // No label yet: put the caret where the label goes.
  if (!inner) return { from: s, to: e, insert, selFrom: s + 1, selTo: s + 1 };
  return { from: s, to: e, insert, selFrom: urlAt, selTo: urlAt + 3 };
}

/** The whole lines the selection touches. */
function lineSpan(doc: string, from: number, to: number): [number, number] {
  // #360 — `lastIndexOf('\n', -1)` searches from index 0, not "nowhere": with
  // the caret at offset 0 of a document that starts with an empty line it
  // found that newline, so the span became [1, 0] and the edit was rejected —
  // Ctrl+1 on an empty first line did nothing.
  const s = from > 0 ? doc.lastIndexOf('\n', from - 1) + 1 : 0;
  // A selection ending right after a newline does not include the next line.
  const endAnchor = to > from && doc[to - 1] === '\n' ? to - 1 : to;
  let e = doc.indexOf('\n', endAnchor);
  if (e < 0) e = doc.length;
  return [s, e];
}

const HEADING = /^(\s{0,3})#{1,6}\s+/;
const QUOTE = /^(\s*)>\s?/;
const QUOTE_PREFIX = /^((?:[ \t]*>[ \t]?)*)/;
const TASK = /^(\s*)(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/;
const UL = /^(\s*)[-*+]\s+(?!\[[ xX]\]\s)/;
const OL = /^(\s*)\d+[.)]\s+(?!\[[ xX]\]\s)/;
const ANY_LIST = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const THEMATIC_BREAK_LINE = /^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/;
const TABLE_ROW_LINE = /^[ \t]*\|.*\|[ \t]*$/;
const MATH_OR_HTML_LINE =
  /^[ \t]*(?:\$\$|\\\[|<\/?(?:address|article|aside|blockquote|details|dialog|div|dl|dt|dd|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|iframe|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)\b|<!--)/i;

function normalizeQuotePrefix(q: string): string {
  if (!q) return '';
  return q.endsWith('>') ? `${q} ` : q;
}

function indentWidth(ws: string): number {
  let w = 0;
  for (const ch of ws) w += ch === '\t' ? 4 - (w % 4) : 1;
  return w;
}

function isBlockStopLine(rest: string): boolean {
  return (
    FENCE_LINE.test(rest) ||
    HEADING.test(rest) ||
    THEMATIC_BREAK_LINE.test(rest) ||
    TABLE_ROW_LINE.test(rest) ||
    MATH_OR_HTML_LINE.test(rest)
  );
}

function mapLines(
  doc: string,
  from: number,
  to: number,
  fn: (lines: string[]) => string[],
): FormatEdit {
  const [s, e] = lineSpan(doc, from, to);
  const insert = fn(doc.slice(s, e).split('\n')).join('\n');
  // A bare caret stays a caret at the end of its line (you are about to type
  // the heading); a selection stays a selection over the rewritten lines.
  if (from === to) return { from: s, to: e, insert, selFrom: s + insert.length, selTo: s + insert.length };
  return { from: s, to: e, insert, selFrom: s, selTo: s + insert.length };
}

function toggleHeading(doc: string, from: number, to: number, level: number): FormatEdit {
  const prefix = '#'.repeat(level) + ' ';
  return mapLines(doc, from, to, (lines) => {
    const live = lines.filter((l) => l.trim() !== '');
    const already = live.length > 0 && live.every((l) => new RegExp(`^\\s{0,3}#{${level}}\\s+`).test(l));
    return lines.map((l) => {
      if (l.trim() === '' && lines.length > 1) return l;
      const bare = l.replace(HEADING, '$1');
      return already ? bare : bare.replace(/^(\s{0,3})/, `$1${prefix}`);
    });
  });
}

function togglePrefix(
  doc: string,
  from: number,
  to: number,
  test: RegExp,
  make: (indent: string, rest: string, index: number) => string,
  strip: RegExp,
  preserveQuote = false,
): FormatEdit {
  return mapLines(doc, from, to, (lines) => {
    const stripQuote = (l: string) => {
      if (!preserveQuote) return { qRaw: '', qNorm: '', rest: l };
      const qRaw = QUOTE_PREFIX.exec(l)![1];
      return { qRaw, qNorm: normalizeQuotePrefix(qRaw), rest: l.slice(qRaw.length) };
    };
    const isBlankLine = (l: string) => {
      if (l.trim() === '') return true;
      if (preserveQuote && lines.length > 1 && stripQuote(l).rest.trim() === '') return true;
      return false;
    };
    const live = lines.filter((l) => !isBlankLine(l));
    const already = live.length > 0 && live.every((l) => test.test(stripQuote(l).rest));
    let i = 0;
    return lines.map((l) => {
      if (isBlankLine(l) && lines.length > 1) return l;
      const { qRaw, qNorm, rest: lineRest } = stripQuote(l);
      if (already) return qRaw + lineRest.replace(test, '$1');
      // Switching list type replaces the old marker rather than stacking
      // "1. - item", and inside a blockquote places the list marker after `> ` (#513).
      const indent = /^[ \t]*/.exec(lineRest)![0];
      const rest = lineRest.replace(strip, '').replace(/^\s*/, '');
      return qNorm + make(indent, rest, i++);
    });
  });
}

function withListRenumber(doc: string, base: FormatEdit): FormatEdit {
  const next = doc.slice(0, base.from) + base.insert + doc.slice(base.to);
  const renum = renumberChanges(next, base.from, base.from + base.insert.length, {
    forceConsecutive: true,
    resetFirstToOne: true,
  });
  if (!renum.length) return base;
  const final = applyChanges(next, renum);
  const selFrom = mapPos(base.selFrom, renum);
  const selTo = mapPos(base.selTo, renum);
  let p = 0;
  while (p < doc.length && p < final.length && doc[p] === final[p]) p++;
  let q = 0;
  while (
    q < doc.length - p &&
    q < final.length - p &&
    doc[doc.length - 1 - q] === final[final.length - 1 - q]
  ) {
    q++;
  }
  return { from: p, to: doc.length - q, insert: final.slice(p, final.length - q), selFrom, selTo };
}

/**
 * When converting a single line (bare caret or single-line selection) to an
 * unordered list (`ul`), convert the entire contiguous list group (when the
 * line is an ordered/task item) or the entire contiguous block of plain lines
 * not separated by blank lines.
 */
function toggleUnorderedList(doc: string, from: number, to: number): FormatEdit {
  const [s, e] = lineSpan(doc, from, to);
  const singleLine = !doc.slice(s, e).includes('\n');
  if (singleLine && !enclosingFence(doc, from, to)) {
    const lines = linesOf(doc);
    const curIdx = lines.findIndex((l) => l.start === s);
    if (curIdx >= 0) {
      const quoteRe = /^((?:[ \t]*>[ \t]?)*)/;
      const splitLine = (text: string) => {
        const q = quoteRe.exec(text)![1];
        const qDepth = (q.match(/>/g) ?? []).length;
        const rest = text.slice(q.length);
        const ind = /^[ \t]*/.exec(rest)![0];
        return { q, qDepth, rest, ind, indW: indentWidth(ind), blank: rest.trim() === '' };
      };
      const cur = splitLine(lines[curIdx].text);
      if (!cur.blank && !isBlockStopLine(cur.rest)) {
        // 1. Contiguous block of plain/UL lines (at the same quote depth & indent),
        //    skipping deeper-indented child lines (e.g. 2nd-level sub-lists or
        //    indented code blocks) so re-enabling UL after toggling off never gets
        //    broken by nested children.
        if (!ANY_LIST.test(cur.rest) || UL.test(cur.rest)) {
          const siblings = new Set<number>([curIdx]);
          let first = curIdx;
          let last = curIdx;
          const isIndentedFenceInPlain = (i: number): 'inside' | 'stop' | 'none' => {
            const fence = enclosingFence(doc, lines[i].start, lines[i].end);
            if (!fence) return 'none';
            const fEnd = doc.indexOf('\n', fence[0]);
            const opener = splitLine(doc.slice(fence[0], fEnd < 0 ? doc.length : fEnd));
            return opener.qDepth === cur.qDepth && opener.indW > cur.indW ? 'inside' : 'stop';
          };
          for (let i = curIdx - 1; i >= 0; i--) {
            const fState = isIndentedFenceInPlain(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest) && !UL.test(info.rest)) break;
            siblings.add(i);
            first = i;
          }
          for (let i = curIdx + 1; i < lines.length; i++) {
            const fState = isIndentedFenceInPlain(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest) && !UL.test(info.rest)) break;
            siblings.add(i);
            last = i;
          }
          const hasPlain = Array.from(siblings).some((i) => !UL.test(splitLine(lines[i].text).rest));
          if (siblings.size > 1 && hasPlain) {
            const rewritten = lines.slice(first, last + 1).map((l, idx) => {
              const lineIdx = first + idx;
              if (!siblings.has(lineIdx)) return l.text;
              const info = splitLine(l.text);
              const body = info.rest.replace(ANY_LIST, '').replace(/^[ \t]*/, '');
              return `${normalizeQuotePrefix(info.q)}${info.ind}- ${body}`;
            });
            const spanStart = lines[first].start;
            const spanEnd = lines[last].end;
            const insert = rewritten.join('\n');
            let caretEnd = spanStart;
            for (let i = first; i <= curIdx; i++) {
              caretEnd += rewritten[i - first].length + (i < curIdx ? 1 : 0);
            }
            const base: FormatEdit =
              from === to
                ? { from: spanStart, to: spanEnd, insert, selFrom: caretEnd, selTo: caretEnd }
                : { from: spanStart, to: spanEnd, insert, selFrom: spanStart, selTo: spanStart + insert.length };
            return withListRenumber(doc, base);
          }
        }
        // 2. Contiguous list group that contains ordered/task items
        if (ANY_LIST.test(cur.rest)) {
          const siblings = new Set<number>([curIdx]);
          let first = curIdx;
          let last = curIdx;
          const isIndentedFenceInList = (i: number): 'inside' | 'stop' | 'none' => {
            const fence = enclosingFence(doc, lines[i].start, lines[i].end);
            if (!fence) return 'none';
            const fEnd = doc.indexOf('\n', fence[0]);
            const opener = splitLine(doc.slice(fence[0], fEnd < 0 ? doc.length : fEnd));
            return opener.qDepth === cur.qDepth && opener.indW > cur.indW ? 'inside' : 'stop';
          };
          for (let i = curIdx - 1; i >= 0; i--) {
            const fState = isIndentedFenceInList(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest)) {
              siblings.add(i);
              first = i;
            } else {
              break;
            }
          }
          for (let i = curIdx + 1; i < lines.length; i++) {
            const fState = isIndentedFenceInList(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest)) {
              siblings.add(i);
              last = i;
            } else {
              break;
            }
          }
          const hasNonUl = Array.from(siblings).some((i) => !UL.test(splitLine(lines[i].text).rest));
          if (siblings.size > 1) {
            const removeAll = UL.test(cur.rest) && !hasNonUl;
            let activeChildDelta = 0;
            const rewritten = lines.slice(first, last + 1).map((l, idx) => {
              const lineIdx = first + idx;
              if (!siblings.has(lineIdx)) {
                if (activeChildDelta !== 0 && !removeAll) {
                  const info = splitLine(l.text);
                  if (!info.blank && info.indW > cur.indW) {
                    if (activeChildDelta < 0) {
                      const trim = Math.min(-activeChildDelta, info.ind.length);
                      if (trim > 0 && /^ +$/.test(info.ind.slice(0, trim))) {
                        return `${info.q}${info.rest.slice(trim)}`;
                      }
                    } else {
                      return `${info.q}${' '.repeat(activeChildDelta)}${info.rest}`;
                    }
                  }
                }
                return l.text;
              }
              const info = splitLine(l.text);
              if (removeAll) {
                activeChildDelta = 0;
                return `${info.q}${info.rest.replace(UL, '$1')}`;
              }
              const oldMarkerMatch = ANY_LIST.exec(info.rest);
              const oldMarkerLen = oldMarkerMatch ? oldMarkerMatch[0].length - info.ind.length : 2;
              activeChildDelta = 2 - oldMarkerLen;
              const body = info.rest.replace(ANY_LIST, '').replace(/^[ \t]*/, '');
              return `${normalizeQuotePrefix(info.q)}${info.ind}- ${body}`;
            });
            const spanStart = lines[first].start;
            const spanEnd = lines[last].end;
            const insert = rewritten.join('\n');
            let caretEnd = spanStart;
            for (let i = first; i <= curIdx; i++) {
              caretEnd += rewritten[i - first].length + (i < curIdx ? 1 : 0);
            }
            const base: FormatEdit =
              from === to
                ? { from: spanStart, to: spanEnd, insert, selFrom: caretEnd, selTo: caretEnd }
                : { from: spanStart, to: spanEnd, insert, selFrom: spanStart, selTo: spanStart + insert.length };
            return withListRenumber(doc, base);
          }
        }
      }
    }
  }
  const base = togglePrefix(doc, from, to, UL, (ind, rest) => `${ind}- ${rest}`, ANY_LIST, true);
  return withListRenumber(doc, base);
}

/**
 * When converting a single line (bare caret or single-line selection) to an
 * ordered list (`ol`), convert the entire contiguous list group (when the
 * line is an unordered/task item) or the entire contiguous block of plain
 * lines not separated by blank lines, and number them consecutively.
 */
function toggleOrderedList(doc: string, from: number, to: number): FormatEdit {
  const [s, e] = lineSpan(doc, from, to);
  const singleLine = !doc.slice(s, e).includes('\n');
  if (singleLine && !enclosingFence(doc, from, to)) {
    const lines = linesOf(doc);
    const curIdx = lines.findIndex((l) => l.start === s);
    if (curIdx >= 0) {
      const quoteRe = /^((?:[ \t]*>[ \t]?)*)/;
      const splitLine = (text: string) => {
        const q = quoteRe.exec(text)![1];
        const qDepth = (q.match(/>/g) ?? []).length;
        const rest = text.slice(q.length);
        const ind = /^[ \t]*/.exec(rest)![0];
        return { q, qDepth, rest, ind, indW: indentWidth(ind), blank: rest.trim() === '' };
      };
      const cur = splitLine(lines[curIdx].text);
      if (!cur.blank && !isBlockStopLine(cur.rest)) {
        // First check if `cur` is part of a contiguous block of plain/OL lines
        // (at the same quote depth & indent) that has at least one plain line to
        // convert, skipping deeper-indented child lines (e.g. 2nd-level lists)
        // so re-enabling OL after toggling off never gets broken by nested children.
        if (!ANY_LIST.test(cur.rest) || OL.test(cur.rest)) {
          const siblings = new Set<number>([curIdx]);
          let first = curIdx;
          let last = curIdx;
          const isIndentedFenceInPlain = (i: number): 'inside' | 'stop' | 'none' => {
            const fence = enclosingFence(doc, lines[i].start, lines[i].end);
            if (!fence) return 'none';
            const fEnd = doc.indexOf('\n', fence[0]);
            const opener = splitLine(doc.slice(fence[0], fEnd < 0 ? doc.length : fEnd));
            return opener.qDepth === cur.qDepth && opener.indW > cur.indW ? 'inside' : 'stop';
          };
          for (let i = curIdx - 1; i >= 0; i--) {
            const fState = isIndentedFenceInPlain(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest) && !OL.test(info.rest)) break;
            siblings.add(i);
            first = i;
          }
          for (let i = curIdx + 1; i < lines.length; i++) {
            const fState = isIndentedFenceInPlain(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest) && !OL.test(info.rest)) break;
            siblings.add(i);
            last = i;
          }
          const hasPlain = Array.from(siblings).some((i) => !OL.test(splitLine(lines[i].text).rest));
          if (siblings.size > 1 && hasPlain) {
            let num = 1;
            const rewritten = lines.slice(first, last + 1).map((l, idx) => {
              const lineIdx = first + idx;
              if (!siblings.has(lineIdx)) return l.text;
              const info = splitLine(l.text);
              const body = info.rest.replace(ANY_LIST, '').replace(/^[ \t]*/, '');
              return `${normalizeQuotePrefix(info.q)}${info.ind}${num++}. ${body}`;
            });
            const spanStart = lines[first].start;
            const spanEnd = lines[last].end;
            const insert = rewritten.join('\n');
            let caretEnd = spanStart;
            for (let i = first; i <= curIdx; i++) {
              caretEnd += rewritten[i - first].length + (i < curIdx ? 1 : 0);
            }
            const base: FormatEdit =
              from === to
                ? { from: spanStart, to: spanEnd, insert, selFrom: caretEnd, selTo: caretEnd }
                : { from: spanStart, to: spanEnd, insert, selFrom: spanStart, selTo: spanStart + insert.length };
            return withListRenumber(doc, base);
          }
        }
        // Next check if `cur` is a list item in a contiguous list group that
        // contains unordered/task items (or needs renumbering).
        if (ANY_LIST.test(cur.rest)) {
          const siblings = new Set<number>([curIdx]);
          let first = curIdx;
          let last = curIdx;
          const isIndentedFenceInList = (i: number): 'inside' | 'stop' | 'none' => {
            const fence = enclosingFence(doc, lines[i].start, lines[i].end);
            if (!fence) return 'none';
            const fEnd = doc.indexOf('\n', fence[0]);
            const opener = splitLine(doc.slice(fence[0], fEnd < 0 ? doc.length : fEnd));
            return opener.qDepth === cur.qDepth && opener.indW > cur.indW ? 'inside' : 'stop';
          };
          for (let i = curIdx - 1; i >= 0; i--) {
            const fState = isIndentedFenceInList(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest)) {
              siblings.add(i);
              first = i;
            } else {
              break;
            }
          }
          for (let i = curIdx + 1; i < lines.length; i++) {
            const fState = isIndentedFenceInList(i);
            if (fState === 'inside') continue;
            if (fState === 'stop') break;
            const info = splitLine(lines[i].text);
            if (info.blank || info.qDepth !== cur.qDepth) break;
            if (info.indW < cur.indW) break;
            if (info.indW > cur.indW) continue;
            if (isBlockStopLine(info.rest)) break;
            if (ANY_LIST.test(info.rest)) {
              siblings.add(i);
              last = i;
            } else {
              break;
            }
          }
          const hasNonOl = Array.from(siblings).some((i) => !OL.test(splitLine(lines[i].text).rest));
          if (siblings.size > 1) {
            const removeAll = OL.test(cur.rest) && !hasNonOl;
            let num = 1;
            let activeChildDelta = 0;
            const rewritten = lines.slice(first, last + 1).map((l, idx) => {
              const lineIdx = first + idx;
              if (!siblings.has(lineIdx)) {
                if (activeChildDelta !== 0 && !removeAll) {
                  const info = splitLine(l.text);
                  if (!info.blank && info.indW > cur.indW) {
                    if (activeChildDelta > 0) {
                      return `${info.q}${' '.repeat(activeChildDelta)}${info.rest}`;
                    } else {
                      const trim = Math.min(-activeChildDelta, info.ind.length);
                      if (trim > 0 && /^ +$/.test(info.ind.slice(0, trim))) {
                        return `${info.q}${info.rest.slice(trim)}`;
                      }
                    }
                  }
                }
                return l.text;
              }
              const info = splitLine(l.text);
              if (removeAll) {
                activeChildDelta = 0;
                return `${info.q}${info.rest.replace(OL, '$1')}`;
              }
              const marker = `${num++}. `;
              const oldMarkerMatch = ANY_LIST.exec(info.rest);
              const oldMarkerLen = oldMarkerMatch ? oldMarkerMatch[0].length - info.ind.length : marker.length;
              activeChildDelta = marker.length - oldMarkerLen;
              const body = info.rest.replace(ANY_LIST, '').replace(/^[ \t]*/, '');
              return `${normalizeQuotePrefix(info.q)}${info.ind}${marker}${body}`;
            });
            const spanStart = lines[first].start;
            const spanEnd = lines[last].end;
            const insert = rewritten.join('\n');
            let caretEnd = spanStart;
            for (let i = first; i <= curIdx; i++) {
              caretEnd += rewritten[i - first].length + (i < curIdx ? 1 : 0);
            }
            const base: FormatEdit =
              from === to
                ? { from: spanStart, to: spanEnd, insert, selFrom: caretEnd, selTo: caretEnd }
                : { from: spanStart, to: spanEnd, insert, selFrom: spanStart, selTo: spanStart + insert.length };
            return withListRenumber(doc, base);
          }
        }
      }
    }
  }
  const base = togglePrefix(doc, from, to, OL, (ind, rest, i) => `${ind}${i + 1}. ${rest}`, ANY_LIST, true);
  return withListRenumber(doc, base);
}

/**
 * The closed fenced block (``` or ~~~) whose lines contain [from, to], as
 * offsets: opening line start, inner start, inner end, closing line end.
 * Fences are tracked from the top of the document, so a ``` line is known to
 * open or close.
 */
function enclosingFence(doc: string, from: number, to: number): [number, number, number, number] | null {
  let open: { start: number; end: number; ch: string; len: number } | null = null;
  let at = 0;
  while (at <= doc.length) {
    let end = doc.indexOf('\n', at);
    if (end < 0) end = doc.length;
    const line = doc.slice(at, end);
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (m) {
      if (!open) {
        if (m[1][0] === '~' || !m[2].includes('`')) open = { start: at, end, ch: m[1][0], len: m[1].length };
      } else if (m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') {
        if (from >= open.start && to <= end) {
          const innerStart = Math.min(open.end + 1, at);
          return [open.start, innerStart, Math.max(innerStart, at - 1), end];
        }
        open = null;
      }
    }
    if (open === null && at > to) return null;
    at = end + 1;
  }
  return null;
}

function toggleCodeBlock(doc: string, from: number, to: number): FormatEdit {
  // Inside a block — the caret on either fence line too, which is where the
  // wrap below leaves it — the command takes the fences off.
  const fence = enclosingFence(doc, from, to);
  if (fence) {
    const [blockStart, innerStart, innerEnd, blockEnd] = fence;
    const inner = doc.slice(innerStart, innerEnd);
    const map = (p: number) => Math.max(blockStart, Math.min(blockStart + inner.length, p - (innerStart - blockStart)));
    return from === to
      ? { from: blockStart, to: blockEnd, insert: inner, selFrom: map(from), selTo: map(from) }
      : { from: blockStart, to: blockEnd, insert: inner, selFrom: blockStart, selTo: blockStart + inner.length };
  }
  const [s, e] = lineSpan(doc, from, to);
  const body = doc.slice(s, e);
  const lines = body.split('\n');
  if (lines.length >= 2 && /^\s*```/.test(lines[0]) && /^\s*```\s*$/.test(lines[lines.length - 1])) {
    const inner = lines.slice(1, -1).join('\n');
    return { from: s, to: e, insert: inner, selFrom: s, selTo: s + inner.length };
  }
  let indent = /^[ \t]*/.exec(lines[0])![0];
  const listIndent = enclosingListContentIndent(doc, s);
  if (listIndent && (indent.length > 0 || body.trim() === '') && indent.length < listIndent.length) {
    indent = listIndent;
  }
  const indentedBody =
    indent.length === 0
      ? body
      : body.trim() === ''
        ? indent
        : lines
            .map((l) => (l.trim() === '' ? indent : l.startsWith(indent) ? l : indent + l.replace(/^[ \t]*/, '')))
            .join('\n');
  const insert = `${indent}\`\`\`\n${indentedBody}\n${indent}\`\`\``;
  // Caret on the code-block body line so the user can start typing code immediately.
  const caretPos = s + indent.length + 4 + indentedBody.length;
  return { from: s, to: e, insert, selFrom: caretPos, selTo: caretPos };
}

const INLINE_MARKERS: Partial<Record<FormatKind, string>> = {
  bold: '**',
  italic: '*',
  strike: '~~',
  highlight: '==',
  code: '`',
};
// What a line may start with that is structure, not content: indent, quote
// markers, then a heading, bullet, number or task box.
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*(?:#{1,6}[ \t]+|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;

/**
 * Bold / italic / strike / code over a selection spanning lines. Emphasis
 * cannot cross a line break in Markdown, so one pair around the whole range
 * renders as literal asterisks — each line's content is wrapped on its own,
 * as Typora does. Blank lines and line prefixes (`- `, `## `, `> `) stay
 * outside the markers. Still a toggle: when every line already has the
 * format it comes off all of them.
 */
function toggleInlineLines(doc: string, from: number, to: number, marker: string): FormatEdit {
  const w = marker.length;
  const segs = doc.slice(from, to).split('\n');
  const atLineStart = from === 0 || doc[from - 1] === '\n';
  const parts = segs.map((seg, i) => {
    const lineStart = i > 0 || atLineStart;
    const pre = lineStart ? seg.match(LINE_PREFIX)?.[0] ?? '' : '';
    const rest = seg.slice(pre.length);
    const core = rest.replace(/\s+$/, '');
    return { pre, core, post: rest.slice(core.length) };
  });
  const has = (c: string) =>
    c.length >= 2 * w && c.startsWith(marker) && c.endsWith(marker) &&
    // `**x**` is bold, not italic: a single-star check must not match a double.
    (w !== 1 || !(c.startsWith('**') && c.endsWith('**')) || (c.startsWith('***') && c.endsWith('***')));
  const filled = parts.filter((p) => p.core);
  const remove = filled.length > 0 && filled.every((p) => has(p.core));
  const insert = parts
    .map(({ pre, core, post }) => {
      if (!core) return pre + post;
      if (remove) return pre + core.slice(w, core.length - w) + post;
      return pre + (has(core) ? core : marker + core + marker) + post;
    })
    .join('\n');
  return { from, to, insert, selFrom: from, selTo: from + insert.length };
}

/** The edit that applies (or removes) `kind` at the given selection. */
export function applyFormat(doc: string, from: number, to: number, kind: FormatKind): FormatEdit {
  const a = Math.max(0, Math.min(from, to, doc.length));
  const b = Math.max(0, Math.min(Math.max(from, to), doc.length));
  const inline = INLINE_MARKERS[kind];
  if (inline && doc.slice(a, b).includes('\n')) return toggleInlineLines(doc, a, b, inline);
  if (kind === 'underline' && doc.slice(a, b).includes('\n')) return toggleTagLines(doc, a, b, '<u>', '</u>');
  switch (kind) {
    case 'bold': return toggleStars(doc, a, b, 2);
    case 'italic': return toggleStars(doc, a, b, 1);
    case 'strike': return toggleWrap(doc, a, b, '~~');
    case 'highlight': return toggleWrap(doc, a, b, '==');
    case 'textColor': return applyTextColor(doc, a, b, TEXT_COLOR_SWATCHES[0].color);
    case 'code': return toggleWrap(doc, a, b, '`');
    case 'link': return makeLink(doc, a, b);
    case 'underline': return toggleTag(doc, a, b, 'u');
    case 'subscript': return toggleTag(doc, a, b, 'sub');
    case 'superscript': return toggleTag(doc, a, b, 'sup');
    case 'quote':
      return togglePrefix(doc, a, b, QUOTE, (ind, rest) => `${ind}> ${rest}`, /^(\s*)(?=\S)/);
    case 'ul':
      return toggleUnorderedList(doc, a, b);
    case 'ol':
      return toggleOrderedList(doc, a, b);
    case 'task':
      return withListRenumber(doc, togglePrefix(doc, a, b, TASK, (ind, rest) => `${ind}- [ ] ${rest}`, ANY_LIST, true));
    case 'codeblock': return toggleCodeBlock(doc, a, b);
    default:
      return toggleHeading(doc, a, b, Number(kind.slice(1)));
  }
}

// ---- Tab / Shift+Tab on list items ----

/** indent, marker (`-`, `2.`, `10)`), the spaces after it. */
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;
const ORDERED_NUM = /^( *)(\d{1,9})([.)])/;

interface DocLine {
  start: number;
  end: number;
  text: string;
}

function linesOf(doc: string): DocLine[] {
  const out: DocLine[] = [];
  let at = 0;
  for (;;) {
    const nl = doc.indexOf('\n', at);
    const end = nl < 0 ? doc.length : nl;
    out.push({ start: at, end, text: doc.slice(at, end) });
    if (nl < 0) return out;
    at = nl + 1;
  }
}

const leadingSpaces = (t: string) => /^ */.exec(t)![0].length;

/**
 * Tab / Shift+Tab with the caret (or selection) on list items: nest the
 * items under the one above, or lift them back out — or null when the first
 * line is not a list item (or there is nothing to nest under), so the editor
 * indents as it always did.
 *
 * Markdown only nests an item indented to its parent's *content* column:
 * two spaces under `- `, but three under `2. ` and four under `10. `. A flat
 * two-space indent under a number is a lazy continuation line, so Tab on
 * "2. two" turned it into a second line of "1. one" (5.0 regression run,
 * F-7). Ordered numbers follow on both levels: the nested item starts a new
 * list at 1 (or continues the one it joins) and the outer list closes the
 * gap; Shift+Tab does the reverse.
 */
export function listIndentEdit(doc: string, from: number, to: number, outdent: boolean): FormatEdit | null {
  const lines = linesOf(doc);
  const a = Math.max(0, Math.min(from, to, doc.length));
  const b = Math.max(0, Math.min(Math.max(from, to), doc.length));
  const first = lines.findIndex((l) => a <= l.end);
  let last = lines.findIndex((l) => b <= l.end);
  // A selection ending right after a newline does not include the next line.
  if (b > a && last > first && b === lines[last].start) last--;
  const head = LIST_ITEM.exec(lines[first].text);
  if (!head || /^[ ]*\t/.test(lines[first].text)) {
    // Allow Tab / Shift+Tab on the opening fence line (or empty body line) of a
    // fenced code block under a list item to indent/outdent the entire fenced
    // block to the list item's content column.
    const fence = enclosingFence(doc, a, b);
    const fenceFirst = fence ? lines.findIndex((l) => l.start === fence[0]) : -1;
    if (
      !fence ||
      fenceFirst < 0 ||
      (first !== fenceFirst && !(a === b && lines[first].start === fence[1] && lines[first].text.trim() === ''))
    ) {
      // #110 / #159 — Tab / Shift+Tab on an empty or whitespace-only line
      // directly under a list item indents to (or outdents from) the parent
      // list item's content column so typing `- sub` or `1. sub` after Tab
      // forms a valid CommonMark nested list.
      if (!fence && first === last && /^[ ]*$/.test(lines[first].text)) {
        const listIndent = enclosingListContentIndent(doc, lines[first].start);
        if (listIndent) {
          const curInd = lines[first].text.length;
          if (!outdent && curInd < listIndent.length) {
            const wantInd = listIndent.length;
            return {
              from: lines[first].start,
              to: lines[first].end,
              insert: ' '.repeat(wantInd),
              selFrom: lines[first].start + wantInd,
              selTo: lines[first].start + wantInd,
            };
          }
          if (outdent && curInd > 0) {
            const wantInd = curInd <= listIndent.length ? 0 : Math.max(0, curInd - 4);
            return {
              from: lines[first].start,
              to: lines[first].end,
              insert: ' '.repeat(wantInd),
              selFrom: lines[first].start + wantInd,
              selTo: lines[first].start + wantInd,
            };
          }
        }
      }
      return null;
    }
    const fenceLast = lines.findIndex((l) => fence[3] <= l.end);
    if (fenceLast < fenceFirst) return null;
    const fenceInd = leadingSpaces(lines[fenceFirst].text);
    const listIndent = enclosingListContentIndent(doc, lines[fenceFirst].start);
    if (!listIndent) return null;
    const wantInd = outdent ? 0 : listIndent.length;
    const fDelta = wantInd - fenceInd;
    if (fDelta === 0 || (!outdent && fDelta < 0) || (outdent && fDelta > 0)) return null;
    const movedFence = lines.slice(fenceFirst, fenceLast + 1).map((l) => {
      if (fDelta > 0) {
        if (l.text.trim() === '') return ' '.repeat(wantInd);
        return ' '.repeat(fDelta) + l.text;
      }
      return l.text.slice(Math.min(leadingSpaces(l.text), -fDelta));
    });
    const fSpanStart = lines[fenceFirst].start;
    const fSpanEnd = lines[fenceLast].end;
    const fInsert = movedFence.join('\n');
    const linesBeforeCaret = first - fenceFirst + 1;
    const shiftPos = (p: number) => Math.max(fSpanStart, p + fDelta * linesBeforeCaret);
    return {
      from: fSpanStart,
      to: fSpanEnd,
      insert: fInsert,
      selFrom: shiftPos(a),
      selTo: shiftPos(b),
    };
  }
  const indent = head[1].length;

  // Tab nests under the nearest item above at the same indent; Shift+Tab
  // lifts out to the nearest item above at a smaller one.
  let target = -1;
  let parent = -1;
  for (let i = first - 1; i >= 0; i--) {
    const t = lines[i].text;
    if (t.trim() === '') continue;
    const m = LIST_ITEM.exec(t);
    const ind = leadingSpaces(t);
    if (!outdent && m && ind === indent) {
      target = indent + m[2].length + Math.max(1, m[3].length);
      parent = i;
      break;
    }
    if (outdent && m && ind < indent) {
      target = ind;
      parent = i;
      break;
    }
    // Shallower text ends the list; so does same-level text that is no item.
    if (ind < indent || (!outdent && ind === indent && !m)) break;
  }
  if (target < 0) return null;
  const delta = target - indent;

  // Every touched line moves by the same amount, so a selected sub-list
  // keeps its shape.
  const touched = lines.slice(first, last + 1).map((l) => {
    if (l.text.trim() === '') return l.text;
    if (delta > 0) return ' '.repeat(delta) + l.text;
    return l.text.slice(Math.min(leadingSpaces(l.text), -delta));
  });

  // The moved item's number at its new level: one past the sibling it now
  // follows, or 1 when it starts a list there.
  const num = ORDERED_NUM.exec(touched[0]);
  if (num) {
    let want = 1;
    if (outdent) {
      const pm = ORDERED_NUM.exec(lines[parent].text);
      if (pm) want = Number(pm[2]) + 1;
    } else {
      for (let i = first - 1; i > parent; i--) {
        const t = lines[i].text;
        if (t.trim() === '') continue;
        const ind = leadingSpaces(t);
        if (ind < target) break;
        const sm = ORDERED_NUM.exec(t);
        if (ind === target && sm) {
          want = Number(sm[2]) + 1;
          break;
        }
      }
    }
    touched[0] = num[1] + want + num[3] + touched[0].slice(num[0].length);
  }

  const spanStart = lines[first].start;
  const body = touched.join('\n');
  let next = doc.slice(0, spanStart) + body + doc.slice(lines[last].end);
  const spanEnd = spanStart + body.length;

  // Lifting an item out of a nested list leaves the items after it as a list
  // of their own under it, which starts at 1 again.
  let renumberTo = spanEnd;
  if (outdent) {
    const after = linesOf(next).find((l) => l.start > spanEnd && l.text.trim() !== '');
    const am = after && ORDERED_NUM.exec(after.text);
    if (after && am && am[1].length === indent && am[2] !== '1') {
      const numFrom = after.start + am[1].length;
      next = next.slice(0, numFrom) + '1' + next.slice(numFrom + am[2].length);
      renumberTo = after.end - (am[2].length - 1);
    }
  }
  const renum = renumberChanges(next, spanStart, renumberTo);
  const final = applyChanges(next, renum);

  // The selection keeps its place in the text of each line.
  const map = (p: number) => {
    let lineStart = spanStart;
    for (let i = first; i <= last; i++) {
      const grow = touched[i - first].length - lines[i].text.length;
      if (p <= lines[i].end) return lineStart + Math.max(0, p - lines[i].start + grow);
      lineStart += touched[i - first].length + 1;
    }
    return p;
  };
  const after = (p: number) => {
    for (const c of renum) if (c.to <= p) p += c.insert.length - (c.to - c.from);
    return p;
  };
  const selFrom = after(map(a));
  const selTo = after(map(b));
  // One edit over the part that changed, so every editor applies it the same way.
  let p = 0;
  while (p < doc.length && p < final.length && doc[p] === final[p]) p++;
  let q = 0;
  while (q < doc.length - p && q < final.length - p && doc[doc.length - 1 - q] === final[final.length - 1 - q]) q++;
  return { from: p, to: doc.length - q, insert: final.slice(p, final.length - q), selFrom, selTo };
}
