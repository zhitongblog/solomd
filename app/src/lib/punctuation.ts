/**
 * Chinese ↔ English punctuation conversion used by the "auto-convert
 * punctuation when pasting" setting and the convert-selection shortcut.
 *
 * Code fences, inline code, math blocks, YAML front matter, Markdown links /
 * checkboxes, URLs, HTML tags, emails and decimals are left untouched so
 * pasting never corrupts Markdown structure or code.
 */

export type PunctuationTarget = 'zh' | 'en';

const TO_ZH: Record<string, string> = {
  ',': '，',
  '.': '。',
  ';': '；',
  ':': '：',
  '?': '？',
  '!': '！',
  '(': '（',
  ')': '）',
  '[': '【',
  ']': '】',
};

const TO_EN: Record<string, string> = {
  '，': ',',
  '。': '.',
  '、': ',',
  '；': ';',
  '：': ':',
  '？': '?',
  '！': '!',
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
};

function isAsciiAlnum(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9]/.test(ch);
}

function isDigit(ch: string | undefined): boolean {
  return !!ch && ch >= '0' && ch <= '9';
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('-')) return false;
  if (!/[|:]/.test(line)) return false;
  return /^[ \t|:-]+$/.test(line);
}

/** Length of a fenced code block starting at `start` (which is at a line
 *  start), including its closing fence line; 0 when this is not a fence. */
function fencedBlockLength(src: string, start: number): number {
  const rest = src.slice(start);
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(rest);
  if (!open) return 0;
  const fence = open[1];
  const ch = fence[0];
  const minLen = fence.length;
  let pos = rest.indexOf('\n');
  if (pos < 0) return rest.length;
  let lineStart = pos + 1;
  while (lineStart <= rest.length) {
    const nl = rest.indexOf('\n', lineStart);
    const lineEnd = nl < 0 ? rest.length : nl;
    const line = rest.slice(lineStart, lineEnd);
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1][0] === ch && close[1].length >= minLen) {
      return nl < 0 ? rest.length : nl + 1;
    }
    if (nl < 0) break;
    lineStart = nl + 1;
  }
  return rest.length;
}

function frontMatterLength(src: string): number {
  if (!/^---[ \t]*\r?\n/.test(src)) return 0;
  const m = /\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src.slice(3));
  if (!m) return 0;
  return 3 + (m.index ?? 0) + m[0].length;
}

/** Convert the punctuation of `text` to the chosen style. */
export function convertPunctuation(text: string, target: PunctuationTarget): string {
  const src = String(text ?? '');
  if (!src) return '';
  const mode: PunctuationTarget = target === 'en' ? 'en' : 'zh';
  if (mode === 'en' && !/[，。、；：？！（）【】“”‘’]/.test(src)) return src;

  const out: string[] = [];
  let i = 0;
  let doubleOpen = true;
  let singleOpen = true;

  const pushRaw = (end: number) => {
    out.push(src.slice(i, end));
    i = end;
  };

  while (i < src.length) {
    const ch = src[i];

    // Line-start blocks: front matter, fenced code, table separators.
    if (i === 0 || src[i - 1] === '\n') {
      if (i === 0) {
        const fm = frontMatterLength(src);
        if (fm > 0) {
          pushRaw(fm);
          continue;
        }
      }
      if (ch === '`' || ch === '~' || ch === ' ') {
        const fenceLen = fencedBlockLength(src, i);
        if (fenceLen > 0) {
          pushRaw(i + fenceLen);
          continue;
        }
      }
      const nl = src.indexOf('\n', i);
      const line = src.slice(i, nl < 0 ? src.length : nl);
      if (isTableSeparatorLine(line) && line.trim().length > 2) {
        pushRaw(nl < 0 ? src.length : nl);
        continue;
      }
      // Task list checkbox: `- [ ]` / `- [x]`.
      const task = /^([ \t]*(?:>[ \t]*)*[-*+][ \t]+\[[ xX]\])/.exec(src.slice(i));
      if (task) {
        pushRaw(i + task[1].length);
        continue;
      }
    }

    // Inline code: a run of backticks through the matching closing run.
    if (ch === '`') {
      let runLen = 1;
      while (src[i + runLen] === '`') runLen++;
      const run = '`'.repeat(runLen);
      const close = src.indexOf(run, i + runLen);
      if (close >= 0) {
        let end = close + runLen;
        while (src[end] === '`' && runLen === 1) end++;
        out.push(src.slice(i, end));
        i = end;
        continue;
      }
      out.push(src.slice(i, i + runLen));
      i += runLen;
      continue;
    }

    // Math: $$…$$, \[…\], or $…$.
    if (ch === '$' && src[i + 1] === '$') {
      const close = src.indexOf('$$', i + 2);
      if (close >= 0) {
        out.push(src.slice(i, close + 2));
        i = close + 2;
        continue;
      }
    }
    if (ch === '$' && src[i + 1] !== '$' && src[i + 1] && !/\s/.test(src[i + 1])) {
      const nl = src.indexOf('\n', i);
      const limit = nl < 0 ? src.length : nl;
      const close = src.indexOf('$', i + 1);
      if (close > i + 1 && close < limit && !/\s/.test(src[close - 1])) {
        out.push(src.slice(i, close + 1));
        i = close + 1;
        continue;
      }
    }
    if (ch === '\\' && (src[i + 1] === '[' || src[i + 1] === '(')) {
      const closeToken = src[i + 1] === '[' ? '\\]' : '\\)';
      const close = src.indexOf(closeToken, i + 2);
      if (close >= 0) {
        out.push(src.slice(i, close + closeToken.length));
        i = close + closeToken.length;
        continue;
      }
    }

    // Markdown links / images / wikilinks / reference links.
    if (ch === '!' || ch === '[') {
      const rest = src.slice(i);
      const link = /^!?\[[^\]\n]*\]\([^)\n]*\)/.exec(rest)
        || /^!?\[[^\]\n]*\]\[[^\]\n]*\]/.exec(rest)
        || /^!?\[\[[^\]\n]+\]\]/.exec(rest);
      if (link) {
        out.push(link[0]);
        i += link[0].length;
        continue;
      }
    }

    // HTML tags.
    if (ch === '<') {
      const tag = /^<\/?[A-Za-z][^>\n]*>/.exec(src.slice(i));
      if (tag) {
        out.push(tag[0]);
        i += tag[0].length;
        continue;
      }
    }

    // URLs / emails.
    if (ch === 'h' || ch === 'H' || ch === 'f' || ch === 'F' || ch === 'w' || ch === 'W') {
      const url = /^(?:(?:https?|ftp|file):\/\/|www\.)[^\s<>"'`]+/i.exec(src.slice(i));
      if (url) {
        out.push(url[0]);
        i += url[0].length;
        continue;
      }
    }
    if (isAsciiAlnum(ch) || ch === '_') {
      const prevChar = src[i - 1];
      if (prevChar !== '@') {
        const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(src.slice(i));
        if (email) {
          out.push(email[0]);
          i += email[0].length;
          continue;
        }
      }
    }

    if (mode === 'en') {
      const mapped = TO_EN[ch];
      out.push(mapped !== undefined ? mapped : ch);
      i++;
      continue;
    }

    // mode === 'zh'
    const prev = i > 0 ? src[i - 1] : undefined;
    const next = i + 1 < src.length ? src[i + 1] : undefined;

    if (ch === '"') {
      out.push(doubleOpen ? '“' : '”');
      doubleOpen = !doubleOpen;
      i++;
      continue;
    }
    if (ch === "'") {
      if (isAsciiAlnum(prev) && isAsciiAlnum(next)) {
        out.push(ch);
      } else {
        out.push(singleOpen ? '‘' : '’');
        singleOpen = !singleOpen;
      }
      i++;
      continue;
    }
    if (ch === '.') {
      const protectedDot =
        isDigit(prev) ||
        isDigit(next) ||
        prev === '.' ||
        next === '.' ||
        (isAsciiAlnum(prev) && isAsciiAlnum(next));
      out.push(protectedDot ? '.' : '。');
      i++;
      continue;
    }
    if (ch === ',') {
      out.push(isDigit(prev) && isDigit(next) ? ',' : '，');
      i++;
      continue;
    }
    if (ch === ':') {
      const protectedColon =
        (isDigit(prev) && isDigit(next)) ||
        (isAsciiAlnum(prev) && isAsciiAlnum(next)) ||
        next === '/' ||
        next === '\\';
      out.push(protectedColon ? ':' : '：');
      i++;
      continue;
    }
    const mapped = TO_ZH[ch];
    out.push(mapped !== undefined ? mapped : ch);
    i++;
  }

  return out.join('');
}

const PAIRED_EN_MAP: Record<string, string> = {
  '（）': '()',
  '【】': '[]',
  '“”': '""',
  '‘’': "''",
};

const PAIRED_ZH_MAP: Record<string, string> = {
  '()': '（）',
  '[]': '【】',
  '""': '“”',
  "''": '‘’',
};

/**
 * Determine whether `pos` in `doc` lies inside an inert Markdown region
 * (YAML frontmatter, fenced code block, display math, inline code, inline math,
 * HTML tag, or URL/email) where punctuation must NOT be auto-converted while typing.
 */
function isInertPositionForTyping(doc: string, pos: number): boolean {
  const clamped = Math.max(0, Math.min(pos, doc.length));
  // 1. YAML frontmatter
  const fmLen = frontMatterLength(doc);
  if (fmLen > 0 && clamped < fmLen) return true;

  // 2. Scan lines up to `clamped` for open code fences or $$ display math blocks
  let fenceChar = '';
  let fenceLen = 0;
  let inDisplayMath = false;
  let lineStart = 0;
  while (lineStart <= clamped) {
    const nl = doc.indexOf('\n', lineStart);
    const lineEnd = nl < 0 ? doc.length : nl;
    if (lineEnd >= clamped) {
      // `clamped` is on this line
      if (fenceChar || inDisplayMath) return true;
      break;
    }
    const line = doc.slice(lineStart, lineEnd);
    if (fenceChar) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
    } else if (inDisplayMath) {
      if (/^[ \t]*\$\$[ \t]*$/.test(line)) inDisplayMath = false;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
      } else if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
        inDisplayMath = true;
      }
    }
    if (nl < 0) break;
    lineStart = nl + 1;
  }

  // 3. Inline contexts on the current line before `clamped`
  const before = doc.slice(lineStart, clamped);
  // Inside inline code (`...`)
  let backticks = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '\\') {
      i++;
      continue;
    }
    if (before[i] === '`') backticks++;
  }
  if (backticks % 2 === 1) return true;

  // Inside inline math ($...$)
  let dollars = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '\\') {
      i++;
      continue;
    }
    if (before[i] === '$') {
      if (before[i + 1] === '$') {
        i++;
        continue;
      }
      dollars++;
    }
  }
  if (dollars % 2 === 1) return true;

  // Inside an unclosed HTML tag (`<a href=...`)
  const lastLt = before.lastIndexOf('<');
  const lastGt = before.lastIndexOf('>');
  if (lastLt > lastGt && /^<\/?[A-Za-z]/.test(before.slice(lastLt))) return true;

  // Immediately inside a URL or email token
  if (/(?:https?|ftp|file):\/\/[^\s<>"'`]*$/i.test(before)) return true;
  if (/(?:^|\s)www\.[^\s<>"'`]*$/i.test(before)) return true;
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]*$/.test(before)) return true;

  return false;
}

/**
 * Convert a single punctuation character (or paired punctuation commit from an
 * IME) just typed at `pos` in `doc` according to `target` (`'zh' | 'en'`).
 *
 * Returns the converted string, or `null` when no conversion should happen
 * (either not a convertible punctuation mark, or `pos` is in a protected
 * Markdown/code/math/URL/number context).
 */
export function convertTypedPunctuationChar(
  doc: string,
  pos: number,
  typed: string,
  target: PunctuationTarget,
): string | null {
  if (!typed || typed.length > 2) return null;
  const mode: PunctuationTarget = target === 'en' ? 'en' : 'zh';

  // Fast exit before scanning document when the typed char isn't convertible.
  if (typed.length === 2) {
    const pair = mode === 'en' ? PAIRED_EN_MAP[typed] : PAIRED_ZH_MAP[typed];
    if (!pair) return null;
  } else {
    const ch = typed[0];
    if (mode === 'en') {
      if (TO_EN[ch] === undefined) return null;
    } else if (TO_ZH[ch] === undefined && ch !== '"' && ch !== "'") {
      return null;
    }
  }

  if (isInertPositionForTyping(doc, pos)) return null;

  const lineStart = doc.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
  const before = doc.slice(lineStart, pos);
  const prev = pos > 0 ? doc[pos - 1] : undefined;
  const next = pos < doc.length ? doc[pos] : undefined;

  // Protect backslash-escaped characters (`\,`, `\.`, `\(`, etc.)
  if (prev === '\\') return null;

  if (mode === 'en') {
    if (typed.length === 2) return PAIRED_EN_MAP[typed] ?? null;
    return TO_EN[typed] ?? null;
  }

  // mode === 'zh'
  if (typed.length === 2) {
    // Protect Markdown link/image/task/wikilink brackets when typing `[]` / `()`
    if (typed === '()' && prev === ']') return null;
    if (typed === '[]' && (prev === '!' || prev === '[' || /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+$/.test(before))) {
      return null;
    }
    return PAIRED_ZH_MAP[typed] ?? null;
  }

  const ch = typed;
  // Protect Markdown structural syntax: links `![alt](url)`, wikilinks `[[...]]`,
  // task checkboxes `- [ ]`, callouts `:::`, ordered lists `1.`, decimals `3.14`, times `12:30`.
  if (ch === '[' && (prev === '!' || prev === '[' || /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+$/.test(before))) {
    return null;
  }
  if (ch === ']' && (/\[[^\]\n]*$/.test(before) || prev === ']')) {
    return null;
  }
  if (ch === '(' && prev === ']') return null;
  if (ch === ')' && /\]\([^)\n]*$/.test(before)) return null;
  if (ch === '!' && (before.trim() === '' || next === '[')) return null;
  if (ch === '.') {
    if (isDigit(prev) || isDigit(next) || prev === '.' || next === '.' || isAsciiAlnum(prev)) {
      return null;
    }
    return '。';
  }
  if (ch === ':') {
    if (
      isDigit(prev) ||
      prev === ':' ||
      /(?:https?|ftp|file)$/i.test(before) ||
      /^[ \t]*::?$/.test(before)
    ) {
      return null;
    }
    return '：';
  }
  if (ch === '"') {
    const opens = (before.match(/“/g) || []).length;
    const closes = (before.match(/”/g) || []).length;
    return opens > closes ? '”' : '“';
  }
  if (ch === "'") {
    if (isAsciiAlnum(prev)) return null; // apostrophe like don't / it's
    const opens = (before.match(/‘/g) || []).length;
    const closes = (before.match(/’/g) || []).length;
    return opens > closes ? '’' : '‘';
  }
  return TO_ZH[ch] ?? null;
}
