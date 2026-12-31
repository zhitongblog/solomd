/**
 * Shared display-math delimiter helpers used across Preview (`markdown.ts`),
 * CodeMirror Live Edit (`cm-live-blocks.ts`, `cm-live-render.ts`, `cm-inline-math.ts`),
 * Windows Plain-Block Editor (`plain-blocks.ts`), equation numbering (`equations.ts`),
 * and PDF pagination (`pdf-page-breaks.ts`).
 *
 * Centralizing line classification prevents drift where one surface treats
 * `$$math$$ extra` or `\[label\](url)` as an unclosed multi-line math block
 * and swallows the rest of the document.
 */

/**
 * Return start indices of unescaped `$$` pairs inside `text`.
 * Backslash escapes are consumed in pairs (`\\` is a literal backslash, `\$`
 * is an escaped dollar), so `\\$$` matches the `$$` while `\$$` does not.
 */
export function findUnescapedDoubleDollars(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (text.charCodeAt(i) === 0x5c /* \ */) {
      i++;
      continue;
    }
    if (text.charCodeAt(i) === 0x24 /* $ */ && text.charCodeAt(i + 1) === 0x24) {
      out.push(i);
      i++;
    }
  }
  return out;
}

/**
 * Return start indices of unescaped `\]` sequences inside `text`.
 * Handles arbitrary preceding backslash counts (`\\]` has 2 backslashes and
 * is NOT `\]`; `\\\]` has 3 backslashes so the trailing `\]` IS matched).
 */
export function findUnescapedCloseBrackets(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (text.charCodeAt(i) === 0x5c /* \ */) {
      if (text.charCodeAt(i + 1) === 0x5d /* ] */) {
        out.push(i);
      }
      i++;
    }
  }
  return out;
}

/**
 * Classify a trimmed line as a standalone single-line display-math block
 * (`'single'`), a multi-line display-math opener (`'open'`), or neither (`null`).
 *
 * - Rejects 3+ leading `$` (`$$$`, `$$$$ extra`).
 * - Rejects lines where a closing `$$` / `\]` is followed by trailing text
 *   (e.g. `$$math$$ extra`, `\[label\](https://example.com)`) or where multiple
 *   closing delimiters appear on the same line (`$$x$$ and $$y$$`).
 * - Rejects empty single-line pairs (`$$$$`, `$$   $$`, `\[\]`).
 */
export function classifyDisplayMathLine(
  trimmed: string,
  allowBracket = true,
): 'single' | 'open' | null {
  if (trimmed.startsWith('$$')) {
    if (trimmed.charCodeAt(2) === 0x24 /* $ */) return null;
    const rest = trimmed.slice(2);
    const closes = findUnescapedDoubleDollars(rest);
    if (closes.length === 0) return 'open';
    if (
      closes.length === 1 &&
      closes[0] === rest.length - 2 &&
      rest.slice(0, -2).trim().length > 0
    ) {
      return 'single';
    }
    return null;
  }
  if (allowBracket && trimmed.startsWith('\\[')) {
    const rest = trimmed.slice(2);
    const closes = findUnescapedCloseBrackets(rest);
    if (closes.length === 0) return 'open';
    if (
      closes.length === 1 &&
      closes[0] === rest.length - 2 &&
      rest.slice(0, -2).trim().length > 0
    ) {
      return 'single';
    }
    return null;
  }
  return null;
}

/**
 * Return whether a trimmed line ends with an unescaped `$$` sequence (and NOT
 * a 3+ `$` run like `$$$` / `$$$$` or an escaped `\$$`).
 */
export function endsWithUnescapedDoubleDollars(trimmed: string): boolean {
  const closes = findUnescapedDoubleDollars(trimmed);
  if (closes.length === 0) return false;
  const last = closes[closes.length - 1];
  if (last !== trimmed.length - 2) return false;
  if (last > 0 && trimmed.charCodeAt(last - 1) === 0x24 /* $ */) {
    let bs = 0;
    let k = last - 2;
    while (k >= 0 && trimmed.charCodeAt(k) === 0x5c /* \ */) {
      bs++;
      k--;
    }
    if (bs % 2 === 0) return false;
  }
  return true;
}

/**
 * Return whether a trimmed line ends with an unescaped `\]` sequence.
 */
export function endsWithUnescapedCloseBracket(trimmed: string): boolean {
  const closes = findUnescapedCloseBrackets(trimmed);
  return closes.length > 0 && closes[closes.length - 1] === trimmed.length - 2;
}

/**
 * Detect whether a closing `\]` is immediately followed by `(...)` on the same
 * line (escaped Markdown link syntax like `\[label\](https://example.com)` or
 * `\[text\](path)`), which is escaped non-math text rather than display math.
 */
export function isEscapedLinkContinuation(text: string, afterCloseIdx: number): boolean {
  if (afterCloseIdx >= text.length || text.charCodeAt(afterCloseIdx) !== 0x28 /* ( */) {
    return false;
  }
  const nl = text.indexOf('\n', afterCloseIdx);
  const closeParen = text.indexOf(')', afterCloseIdx + 1);
  return closeParen >= 0 && (nl < 0 || closeParen < nl);
}
