/**
 * #992 — Inline math protection for the CodeMirror @lezer/markdown grammar.
 *
 * Without a grammar-level InlineMath rule, `@lezer/markdown` parses LaTeX
 * subscripts (`_x`, `_{\mathrm{b}}`), brackets (`[c_x, c_y, c_z]`), and
 * escapes (`\,`) inside `$...$` / `\(...\)` / `\[...\]` as Markdown `Emphasis`,
 * `Link`, and `Escape` nodes. That causes:
 *   1. `[...]` inside math to highlight as orange underlined Markdown links;
 *   2. Unpaired `_` across consecutive lines in the same paragraph to wrap
 *      intervening prose in italic `Emphasis` (e.g. `$\mathbf{Q}_{\mathrm{b}}...$`
 *      followed by prose and `$... \mathbf{Q}_{\mathrm{b}}...$`).
 *
 * By recognizing single-line math spans as atomic `InlineMath` elements before
 * `Escape`/`Emphasis`/`Link`, Lezer protects math contents in Source mode,
 * Live Edit (both on and off the caret line), Live Preview, and `alwaysShowMarkers`.
 * Matches `inlineMathSpans()` in `cm-live-blocks.ts` so AST and KaTeX widgets agree.
 */
import type { MarkdownExtension } from '@lezer/markdown';

const DOLLAR = 36;
const BACKSLASH = 92;

function buildCodeMask(line: string): Uint8Array {
  const n = line.length;
  const mask = new Uint8Array(n);
  for (let p = 0; p < n; ) {
    if (line.charCodeAt(p) === 96) {
      let len = 1;
      while (p + len < n && line.charCodeAt(p + len) === 96) len++;
      let q = p + len;
      let closed = -1;
      while (q < n) {
        if (line.charCodeAt(q) === 96) {
          let len2 = 1;
          while (q + len2 < n && line.charCodeAt(q + len2) === 96) len2++;
          if (len2 === len) {
            closed = q + len2;
            break;
          }
          q += len2;
        } else {
          q++;
        }
      }
      if (closed >= 0) {
        for (let k = p; k < closed; k++) mask[k] = 1;
        p = closed;
      } else {
        p += len;
      }
    } else {
      p++;
    }
  }
  return mask;
}

function precedingBackslashes(line: string, idx: number): number {
  let count = 0;
  let k = idx - 1;
  while (k >= 0 && line.charCodeAt(k) === BACKSLASH) {
    count++;
    k--;
  }
  return count;
}

// 1-entry line cache so long lines with backticks & many `$` run in O(N), not O(N²).
let cachedSrcText = '';
let cachedLineStart = -1;
let cachedLine = '';
let cachedCodeMask: Uint8Array | null | undefined = undefined;

function getCachedCodeMask(line: string, precomputed?: Uint8Array | null): Uint8Array | null {
  if (precomputed !== undefined) return precomputed;
  return line.includes('`') ? buildCodeMask(line) : null;
}

/**
 * If a valid single-line inline math token starts at `start` within `line`,
 * returns its exclusive end index in `line`; otherwise returns `-1`.
 */
export function matchInlineMathInLine(
  line: string,
  start: number,
  precomputedCodeMask?: Uint8Array | null,
): number {
  const n = line.length;
  if (start < 0 || start >= n) return -1;
  if (precedingBackslashes(line, start) % 2 === 1) return -1;

  const ch = line.charCodeAt(start);

  // `\(...\)` or `\[...\]`
  if (ch === BACKSLASH) {
    const nextChar = line[start + 1];
    if (nextChar !== '(' && nextChar !== '[') return -1;
    const closeChar = nextChar === '[' ? ']' : ')';
    const code = getCachedCodeMask(line, precomputedCodeMask);
    if (code && code[start]) return -1;
    let j = start + 2;
    while (j < n - 1) {
      if ((!code || !code[j]) && line.charCodeAt(j) === BACKSLASH && line[j + 1] === closeChar) {
        let bs = 0;
        let k = j;
        while (k >= start + 2 && line.charCodeAt(k) === BACKSLASH) {
          bs++;
          k--;
        }
        if (bs % 2 === 1) {
          const content = line.slice(start + 2, j).trim();
          return content ? j + 2 : -1;
        }
      }
      j++;
    }
    return -1;
  }

  if (ch !== DOLLAR) return -1;
  // Never match starting on the 2nd `$` of an unclosed `$$` or `$$$` run.
  if (start > 0 && line.charCodeAt(start - 1) === DOLLAR) return -1;

  const code = getCachedCodeMask(line, precomputedCodeMask);
  if (code && code[start]) return -1;

  // Single-line display math `$$...$$` (multi-line `$$` fences have nothing
  // after the opening `$$` on the line and return -1, leaving block math intact).
  if (line.charCodeAt(start + 1) === DOLLAR) {
    if (line.charCodeAt(start + 2) === DOLLAR) return -1;
    let j = start + 2;
    while (j < n - 1) {
      if (line.charCodeAt(j) === BACKSLASH) {
        j += 2;
        continue;
      }
      if (
        (!code || !code[j]) &&
        line.charCodeAt(j) === DOLLAR &&
        line.charCodeAt(j + 1) === DOLLAR
      ) {
        const content = line.slice(start + 2, j).trim();
        return content ? j + 2 : -1;
      }
      j++;
    }
    return -1;
  }

  // Inline `$...$` (rules mirror `inlineMathSpans()` in `cm-live-blocks.ts`)
  if (start + 1 >= n) return -1;
  let j = start + 1;
  let close = -1;
  while (j < n) {
    if (line.charCodeAt(j) === BACKSLASH) {
      j += 2;
      continue;
    }
    if (line.charCodeAt(j) === DOLLAR && (!code || !code[j])) {
      close = j;
      break;
    }
    j++;
  }
  if (close < 0) return -1;

  const content = line.slice(start + 1, close);
  const trimmed = content.trim();
  if (!trimmed) return -1;

  const startsWithSpace = /^\s/.test(content);
  const endsWithSpace = /\s$/.test(content);
  if (startsWithSpace || endsWithSpace) {
    const looksLikeProse = /\b[a-zA-Z]{2,}\s+[a-zA-Z]{2,}\b/.test(trimmed);
    const hasStrongMath =
      /\\[a-zA-Z]+|[=^_{}]/.test(trimmed) || /^\([^()\s]+,[^()\s]+\)$/.test(trimmed);
    if (looksLikeProse || !hasStrongMath) return -1;
  }
  if (close + 1 < n && /\d/.test(line[close + 1])) return -1;

  return close + 1;
}

export const inlineMathSyntax: MarkdownExtension = {
  defineNodes: ['InlineMath'],
  parseInline: [
    {
      name: 'InlineMath',
      before: 'Escape',
      parse(cx, next, pos) {
        if (next !== DOLLAR && next !== BACKSLASH) return -1;
        if (next === BACKSLASH) {
          const ch2 = cx.char(pos + 1);
          if (ch2 !== 40 /* ( */ && ch2 !== 91 /* [ */) return -1;
        }
        const text = cx.text;
        const local = pos - cx.offset;
        const lineStart = local > 0 ? text.lastIndexOf('\n', local - 1) + 1 : 0;
        let line: string;
        let codeMask: Uint8Array | null;
        if (text === cachedSrcText && lineStart === cachedLineStart) {
          line = cachedLine;
          if (cachedCodeMask === undefined) {
            cachedCodeMask = line.includes('`') ? buildCodeMask(line) : null;
          }
          codeMask = cachedCodeMask;
        } else {
          const nl = text.indexOf('\n', local);
          const lineEnd = nl < 0 ? text.length : nl;
          line = text.slice(lineStart, lineEnd);
          cachedSrcText = text;
          cachedLineStart = lineStart;
          cachedLine = line;
          cachedCodeMask = line.includes('`') ? buildCodeMask(line) : null;
          codeMask = cachedCodeMask;
        }
        const startInLine = local - lineStart;
        const endInLine = matchInlineMathInLine(line, startInLine, codeMask);
        if (endInLine <= startInLine) return -1;
        return cx.addElement(cx.elt('InlineMath', pos, pos + (endInLine - startInLine)));
      },
    },
  ],
};
