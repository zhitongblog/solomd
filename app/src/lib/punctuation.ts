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
