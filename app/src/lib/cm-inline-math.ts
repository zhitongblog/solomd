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
import { isEscapedLinkContinuation } from './math-delimiters';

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
let cachedSpans: Map<number, number> | null = null;

function getCachedCodeMask(line: string, precomputed?: Uint8Array | null): Uint8Array | null {
  if (precomputed !== undefined) return precomputed;
  return line.includes('`') ? buildCodeMask(line) : null;
}

/**
 * Scan `line` left-to-right for all valid single-line inline math spans
 * (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`), mirroring `inlineMathSpans()` in
 * `cm-live-blocks.ts`. Scanning left-to-right ensures empty pairs like
 * `$$   $$` consume their closing delimiter instead of letting it re-open and
 * pair with a later `$$x$$`, and aborts cleanly on 3+ `$` runs (`$$a$$$`).
 */
function scanInlineMathSpansInLine(
  line: string,
  precomputedCodeMask?: Uint8Array | null,
): Map<number, number> {
  const spans = new Map<number, number>();
  const n = line.length;
  const code = getCachedCodeMask(line, precomputedCodeMask);

  let i = 0;
  while (i < n) {
    if (code && code[i]) {
      i++;
      continue;
    }

    const ch = line.charCodeAt(i);

    // `\(...\)` or `\[...\]` (plus backslash escapes like `\$` and `\\`)
    if (ch === BACKSLASH) {
      const nextChar = line[i + 1];
      if (nextChar === '(' || nextChar === '[') {
        const closeChar = nextChar === '[' ? ']' : ')';
        let j = i + 2;
        let close = -1;
        while (j < n - 1) {
          if (
            (!code || !code[j]) &&
            line.charCodeAt(j) === BACKSLASH &&
            line[j + 1] === closeChar
          ) {
            let bs = 0;
            let k = j;
            while (k >= i + 2 && line.charCodeAt(k) === BACKSLASH) {
              bs++;
              k--;
            }
            if (bs % 2 === 1) {
              close = j;
              break;
            }
          }
          j++;
        }
        if (close >= 0) {
          if (nextChar === '[' && isEscapedLinkContinuation(line, close + 2)) {
            i = close + 2;
            continue;
          }
          const content = line.slice(i + 2, close).trim();
          if (content) {
            spans.set(i, close + 2);
          }
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (ch !== DOLLAR) {
      i++;
      continue;
    }

    // Single-line display math `$$...$$` (multi-line `$$` fences have nothing
    // after the opening `$$` on the line and produce no span, leaving block math intact).
    if (line.charCodeAt(i + 1) === DOLLAR) {
      if (line.charCodeAt(i + 2) === DOLLAR) {
        while (i < n && line.charCodeAt(i) === DOLLAR) i++;
        continue;
      }
      let j = i + 2;
      let close = -1;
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
          if (line.charCodeAt(j + 2) === DOLLAR) {
            break;
          }
          close = j;
          break;
        }
        j++;
      }
      if (close > i + 2) {
        const content = line.slice(i + 2, close).trim();
        if (content) {
          spans.set(i, close + 2);
        }
        i = close + 2;
        continue;
      }
      i += 2;
      continue;
    }

    // Inline `$...$` (rules mirror `inlineMathSpans()` in `cm-live-blocks.ts`)
    if (i + 1 >= n) {
      i++;
      continue;
    }
    let j = i + 1;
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
    if (close < 0) {
      i++;
      continue;
    }

    const content = line.slice(i + 1, close);
    const trimmed = content.trim();
    if (!trimmed) {
      i = close + 1;
      continue;
    }

    const startsWithSpace = /^\s/.test(content);
    const endsWithSpace = /\s$/.test(content);
    if (startsWithSpace || endsWithSpace) {
      const looksLikeProse = /\b[a-zA-Z]{2,}\s+[a-zA-Z]{2,}\b/.test(trimmed);
      const hasStrongMath =
        /\\[a-zA-Z]+|[=^_{}]/.test(trimmed) || /^\([^()\s]+,[^()\s]+\)$/.test(trimmed);
      if (looksLikeProse || !hasStrongMath) {
        i++;
        continue;
      }
    }
    if (close + 1 < n && /\d/.test(line[close + 1])) {
      i = close + 1;
      continue;
    }

    spans.set(i, close + 1);
    i = close + 1;
  }

  return spans;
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
  if (ch !== DOLLAR && ch !== BACKSLASH) return -1;
  const spans = scanInlineMathSpansInLine(line, precomputedCodeMask);
  return spans.get(start) ?? -1;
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
        let spans: Map<number, number>;
        if (text === cachedSrcText && lineStart === cachedLineStart && cachedSpans) {
          spans = cachedSpans;
        } else {
          const nl = text.indexOf('\n', local);
          const lineEnd = nl < 0 ? text.length : nl;
          const line = text.slice(lineStart, lineEnd);
          cachedSrcText = text;
          cachedLineStart = lineStart;
          const codeMask = line.includes('`') ? buildCodeMask(line) : null;
          cachedSpans = scanInlineMathSpansInLine(line, codeMask);
          spans = cachedSpans;
        }
        const startInLine = local - lineStart;
        const endInLine = spans.get(startInLine) ?? -1;
        if (endInLine <= startInLine) return -1;
        return cx.addElement(cx.elt('InlineMath', pos, pos + (endInLine - startInLine)));
      },
    },
  ],
};
