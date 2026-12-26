/**
 * Simplified/Traditional conversion and pinyin — the parts of the Chinese
 * toolkit that carry dictionaries.
 *
 * Split out of `chinese.ts` because opencc-js and pinyin-pro together are
 * megabytes of dictionary data, and `chinese.ts` is imported by the status
 * bar, the pomodoro store and the writing-goals composable — i.e. by the
 * startup path. Word counting needs no dictionary; these three do, and they
 * only ever run from a command the user invokes.
 */
// opencc-js exports are synchronous: `Converter({ from, to })` returns a
// plain `(s: string) => string`. The library does a bit of dictionary
// parsing on construction though, so we cache instances per direction.
// @ts-ignore — opencc-js ships no TypeScript declarations
import * as OpenCC from 'opencc-js';
import { pinyin as pinyinFn } from 'pinyin-pro';

type OpenCCConverter = (s: string) => string;

let s2tConverter: OpenCCConverter | null = null;
let t2sConverter: OpenCCConverter | null = null;

function getS2T(): OpenCCConverter {
  if (!s2tConverter) {
    // cn -> tw gives a fuller Traditional conversion (incl. phrase-level
    // substitutions) than hk or plain `t`.
    s2tConverter = (OpenCC as any).Converter({ from: 'cn', to: 'tw' }) as OpenCCConverter;
  }
  return s2tConverter;
}

function getT2S(): OpenCCConverter {
  if (!t2sConverter) {
    t2sConverter = (OpenCC as any).Converter({ from: 'tw', to: 'cn' }) as OpenCCConverter;
  }
  return t2sConverter;
}

/**
 * #910 — Convert Chinese characters across Markdown while preserving resource
 * paths, filenames, and code spans so `.mdz` / local images whose filenames
 * contain Traditional/Simplified Chinese characters never break after
 * Traditional↔Simplified conversion.
 *
 * Protected regions:
 *  - Leading YAML frontmatter (`--- ... ---`)
 *  - Fenced code blocks (` ``` ` / `~~~`) and inline code spans (`` `...` ``)
 *  - Markdown image & link destinations `![alt](url "title")` / `[text](url "title")`
 *    (alt/text and optional title are converted; the URL/path stays verbatim)
 *  - Reference link definitions `[label]: url`
 *  - Obsidian wiki embeds/links `![[target|alias]]` / `[[target|alias]]`
 *    (file target stays verbatim; optional alias after `|` is converted)
 *  - HTML media/link path attributes (`src=`, `href=`, `poster=`, `data-src=`, `srcset=`)
 */
export function convertMarkdownChinese(text: string, conv: OpenCCConverter): string {
  if (!text) return '';

  // 1. Protect leading YAML frontmatter verbatim.
  let prefix = '';
  let body = text;
  const fmMatch = /^(\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$))/.exec(text);
  if (fmMatch) {
    prefix = fmMatch[1];
    body = text.slice(prefix.length);
  }

  // 2. Replace protected regions with unique sentinel tokens, convert prose, then restore.
  const slots: string[] = [];
  const hold = (raw: string): string => {
    const idx = slots.push(raw) - 1;
    return `\uE000SOLOMD_CN_${idx}\uE001`;
  };

  // 2a. Fenced code blocks (``` or ~~~; CommonMark forbids backticks in backtick fence info)
  const lines = body.split('\n');
  const afterFences: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceBuf: string[] = [];
  const fenceRe = /^\s*(?:>\s*)*((`{3,})[^`]*$|(~{3,}).*$)/;
  for (const line of lines) {
    if (!inFence) {
      const m = fenceRe.exec(line);
      if (m) {
        const ticks = m[2] || m[3] || '';
        inFence = true;
        fenceChar = ticks[0];
        fenceLen = ticks.length;
        fenceBuf = [line];
        continue;
      }
      afterFences.push(line);
      continue;
    }
    fenceBuf.push(line);
    const closeRe = new RegExp(`^\\s*(?:>\\s*)*\\${fenceChar}{${fenceLen},}\\s*$`);
    if (closeRe.test(line)) {
      afterFences.push(hold(fenceBuf.join('\n')));
      fenceBuf = [];
      inFence = false;
    }
  }
  if (inFence && fenceBuf.length > 0) {
    afterFences.push(hold(fenceBuf.join('\n')));
  }
  let work = afterFences.join('\n');

  // 2b. Inline code spans (matched backtick runs bounded by blank lines)
  {
    let out = '';
    const len = work.length;
    for (let i = 0; i < len; ) {
      if (work[i] === '`') {
        let ticks = 1;
        while (i + ticks < len && work[i + ticks] === '`') ticks++;
        let j = i + ticks;
        let close = -1;
        while (j < len) {
          if (work[j] === '\n' && work[j + 1] === '\n') break;
          if (work[j] === '`') {
            let t2 = 1;
            while (j + t2 < len && work[j + t2] === '`') t2++;
            if (t2 === ticks) {
              close = j + t2;
              break;
            }
            j += t2;
            continue;
          }
          j++;
        }
        if (close >= 0) {
          out += hold(work.slice(i, close));
          i = close;
          continue;
        }
        out += work.slice(i, i + ticks);
        i += ticks;
        continue;
      }
      out += work[i];
      i++;
    }
    work = out;
  }

  // 2c. Obsidian wiki embeds & links: keep target before `|` verbatim, convert alias.
  work = work.replace(/(!?\[\[)([^\]|\r\n]+)(\|[^\]\r\n]*)?(\]\])/g, (_m, open, target, alias, close) => {
    const keptTarget = hold(target);
    return `${open}${keptTarget}${alias ?? ''}${close}`;
  });

  // 2d. Markdown reference definitions: `[label]: <url>` or `[label]: url`
  work = work.replace(
    /^([ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)(<[^>\r\n]+>|[^\s\r\n]+)/gm,
    (_m, head, url) => `${head}${hold(url)}`,
  );

  // 2e. Inline Markdown image/link destinations `](dest ...)` (supports <angle>,
  // 1-level nested parens, and unencoded spaces in local image paths before optional title)
  work = work.replace(
    /(\]\([ \t]*)(<[^>\r\n]+>|(?:[^()\r\n]|\([^()\r\n]*\))+?)([ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*')?[ \t]*\)|[ \t]*\))/g,
    (_m, open, dest, tail) => `${open}${hold(dest)}${tail}`,
  );

  // 2f. HTML src / href / poster / data-src / srcset attribute values
  work = work.replace(
    /(\b(?:src|href|poster|data-src|srcset)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (m, attr, dq, sq, bare) => {
      if (dq !== undefined) return `${attr}"${hold(dq)}"`;
      if (sq !== undefined) return `${attr}'${hold(sq)}'`;
      if (bare !== undefined) return `${attr}${hold(bare)}`;
      return m;
    },
  );

  let converted = conv(work);
  // Restore sentinels iteratively so nested slots (e.g. inline code / wikilink
  // inside an HTML attribute) are completely unwrapped.
  const sentinelRe = /\uE000SOLOMD_CN_(\d+)\uE001/g;
  for (let pass = 0; pass < 6 && sentinelRe.test(converted); pass += 1) {
    sentinelRe.lastIndex = 0;
    converted = converted.replace(sentinelRe, (_m, idx) => slots[Number(idx)] ?? '');
  }
  return prefix + converted;
}

/** Convert Simplified Chinese text to Traditional while preserving Markdown/MDZ asset paths. */
export function simplifiedToTraditional(text: string): string {
  if (!text) return '';
  return convertMarkdownChinese(text, getS2T());
}

/** Convert Traditional Chinese text to Simplified while preserving Markdown/MDZ asset paths. */
export function traditionalToSimplified(text: string): string {
  if (!text) return '';
  return convertMarkdownChinese(text, getT2S());
}

/**
 * Convert Hanzi in `text` to pinyin. Non-Chinese characters pass through.
 *
 * Defaults: no tone marks, lowercase, space-separated.
 */
export function pinyin(
  text: string,
  opts: { tone?: boolean; separator?: string } = {}
): string {
  if (!text) return '';
  const { tone = false, separator = ' ' } = opts;
  const result = pinyinFn(text, {
    toneType: tone ? 'symbol' : 'none',
    type: 'string',
    separator,
  });
  return typeof result === 'string' ? result.toLowerCase() : String(result).toLowerCase();
}

