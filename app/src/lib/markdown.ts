import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
// @ts-ignore — types are loose
import katex from '@vscode/markdown-it-katex';
// @ts-ignore — no types shipped
import footnote from 'markdown-it-footnote';
// @ts-ignore — no types shipped
import frontMatter from 'markdown-it-front-matter';
// @ts-ignore — no types shipped
import mark from 'markdown-it-mark';
import cjkFriendly from 'markdown-it-cjk-friendly';
import yaml from 'js-yaml';
import { numberEquations } from './equations';
import {
  classifyDisplayMathLine,
  endsWithUnescapedCloseBracket,
  findUnescapedCloseBrackets,
  findUnescapedDoubleDollars,
  isEscapedLinkContinuation,
} from './math-delimiters';
import { findMarkdownImagesInLine, parseImageAltSize } from './md-image-url';
import { sanitizeRenderedHtml } from './sanitize-html';
import { renderMarkmapSvg } from './markmap-render';
import { renderExcalidrawSvg } from './excalidraw';
import { getHljs, getKatex } from './render-deps';
import {
  findHtmlBlockEnd,
  parseOutlineSegments,
  stripOutlineFormatting,
  type OutlineSegment,
} from './html-live-render';
import { parseNoteEmbed } from './note-embed';

export { parseOutlineSegments, stripOutlineFormatting, type OutlineSegment };

// NOTE: `@hedgedoc/markdown-it-task-lists` is installed but unusable here —
// its compiled ESM entry does `import Token from 'markdown-it/lib/token.js'`
// which markdown-it@14 no longer exposes as a subpath, so Rollup can't
// resolve it. We implement the same behaviour inline below as a core rule,
// which also lets us attach `data-line` in the same pass.

const katexPlugin: any = (katex as any).default ?? katex;

// The plugin's parse rules are always on; only the typesetting is deferred
// (render-deps.ts). It takes its KaTeX from `options.katex`, so it gets this
// stand-in: the real `renderToString` once the chunk is in, the source text
// until then — the preview and both editors re-render on load. (vite.config
// stubs the plugin's own `require('katex')`, which would otherwise drag KaTeX
// back into the entry chunk.)
const escapeMathSource = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const lazyKatex = {
  renderToString(tex: string, options?: { displayMode?: boolean }): string {
    const k = getKatex();
    if (k) return k.renderToString(tex, options as any);
    return options?.displayMode
      ? `<span class="math-pending math-pending--display">$$${escapeMathSource(tex)}$$</span>`
      : `<span class="math-pending">$${escapeMathSource(tex)}$</span>`;
  },
};

// CJK-friendly emphasis (#262 / Gitee IKA1A0). `**限制：**硬链接` renders as
// literal asterisks under stock CommonMark, and that shape is everywhere in
// Chinese writing: a bold run ending in a full-width colon, immediately
// followed by a Han character — no space, because CJK doesn't use one. The
// closing `**` is preceded by punctuation and followed by a letter, so it
// isn't right-flanking and can't close.
//
// `markdown-it-cjk-friendly` implements the CommonMark CJK amendment
// (commonmark/commonmark-spec#650), which reads those clauses as *non-CJK*
// punctuation. ASCII text keeps stock CommonMark behaviour — `**limit:**hard`
// stays literal — because nothing CJK is adjacent.


// Per-render front-matter capture. markdown-it is synchronous so a
// module-level variable is safe for sequential calls, but this is NOT
// concurrent-safe across interleaved renders.
let lastFrontMatterRaw: string | null = null;

// `html: true` lets users embed inline HTML like
// `<img src=… style="zoom:50%;">`, `<details>`, `<sub>`, or table HTML for
// edge cases markdown can't express (issue #54) — that stays on, because
// breaking it would break real documents.
//
// #304 corrects the assumption the old comment made here ("this app only ever
// renders the user's own files — no untrusted input"): notes travel. Shared
// vaults, downloaded .md files, Git-synced folders and AI output all end up in
// this renderer, and `html: true` means `<img src=x onerror=…>` in any of them
// used to execute inside the webview — where `__TAURI_INTERNALS__.invoke`
// exposes the app's own file-read/write commands. So `renderMarkdown()` now
// runs its output through `sanitizeRenderedHtml()` (DOMPurify, configured in
// ./sanitize-html.ts to keep KaTeX MathML, inline SVG, highlight.js spans and
// our data-* plumbing), and tauri.conf.json carries a CSP that blocks inline
// script even if the sanitizer is bypassed.
const PLAIN_CODE_LANGS = new Set([
  'mermaid',
  'markmap',
  'mm',
  'excalidraw',
  'tldraw',
  'plantuml',
  'puml',
  'text',
  'plaintext',
  'plain',
  'txt',
  'none',
  'log',
  'csv',
  'tsv',
  'raw',
]);
const HLJS_AUTO_DETECT_MAX_CHARS = 2_000;
const HLJS_CACHE_MAX = 256;
const HLJS_CACHE_MAX_CODE_CHARS = 32_000;
const hljsHtmlCache = new Map<string, string>();

function cachedHighlightCode(
  hl: NonNullable<ReturnType<typeof getHljs>>,
  code: string,
  lang: string,
): string {
  const normLang = (lang || '').trim().toLowerCase();
  if (normLang && PLAIN_CODE_LANGS.has(normLang)) return '';
  const hasExplicitLang = Boolean(normLang && hl.getLanguage(normLang));
  if (!hasExplicitLang) {
    // Only auto-detect short code blocks; running 35+ hljs grammars over large
    // untagged/unknown logs or dumps burns hundreds of milliseconds per render.
    if (code.length > HLJS_AUTO_DETECT_MAX_CHARS) return '';
  }
  const cacheable = code.length <= HLJS_CACHE_MAX_CODE_CHARS;
  const cacheKey = cacheable ? `${hasExplicitLang ? normLang : ''}\0${code}` : '';
  if (cacheable) {
    const hit = hljsHtmlCache.get(cacheKey);
    if (hit !== undefined) {
      hljsHtmlCache.delete(cacheKey);
      hljsHtmlCache.set(cacheKey, hit);
      return hit;
    }
  }
  let out = '';
  try {
    out = hasExplicitLang
      ? hl.highlight(code, { language: normLang, ignoreIllegals: true }).value
      : hl.highlightAuto(code).value;
  } catch {
    return '';
  }
  if (cacheable) {
    if (hljsHtmlCache.size >= HLJS_CACHE_MAX) {
      const oldest = hljsHtmlCache.keys().next().value;
      if (oldest !== undefined) hljsHtmlCache.delete(oldest);
    }
    hljsHtmlCache.set(cacheKey, out);
  }
  return out;
}

export const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  // #141 — `breaks` is user-controlled (settings.markdownHardBreaks, default
  // ON = Typora-like: a single newline renders as a line break). This initial
  // value matches that default; the live value is synced from the settings
  // store via setMarkdownHardBreaks() (App.vue watchEffect) on hydration and
  // on toggle. Before 4.8.10 preview/exports used `false` while the Windows
  // live editor hardcoded `true` — the app disagreed with itself (#141).
  breaks: true,
  highlight: (code: string, lang: string): string => {
    // Mermaid and diagram/plain blocks fall through to markdown-it's default
    // HTML-escape path so their `language-*` class stays intact.
    if (lang === 'mermaid') return '';
    // Not loaded yet (render-deps.ts): plain escaped code now, colours on the
    // re-render that follows the load.
    const hl = getHljs();
    if (!hl) return '';
    return cachedHighlightCode(hl, code, lang);
  },
})
  // front-matter must run first so it's stripped from the body before
  // any other plugin/rule sees it.
  .use(frontMatter, (fm: string) => {
    lastFrontMatterRaw = fm;
  })
  .use(anchor, { permalink: false, slugify: (s: string) => slugify(s) })
  .use(katexPlugin, { throwOnError: false, strict: 'ignore', katex: lazyKatex })
  .use(footnote)
  .use(mark)
  .use(cjkFriendly);

// #504 — Disable schemeless fuzzy domain auto-linking so stock ticker codes
// like `00700.HK`, `600519.SH`, `000001.SZ`, or filenames like `README.md` are
// not falsely turned into `http://00700.HK` links just because `.hk`/`.sh`/`.sz`/`.md`
// happen to be valid country TLDs. Explicit `http(s)://...` URLs and `<...>`
// autolinks continue to linkify as expected.
md.linkify.set({ fuzzyLink: false });

// #897 — tag bare URLs and `<...>` autolinks so themes can colour them with
// `--md-url` independently from `--md-link` (`[label](url)` keeps its label).
const defaultLinkOpenRenderer = md.renderer.rules.link_open;
md.renderer.rules.link_open = function (tokens, idx, options, env, self) {
  const token = tokens[idx];
  const markup = token.markup || '';
  if (markup === 'autolink' || markup === 'linkify') {
    token.attrJoin('class', 'md-url');
  }
  if (defaultLinkOpenRenderer) {
    return defaultLinkOpenRenderer(tokens, idx, options, env, self);
  }
  return self.renderToken(tokens, idx, options);
};

// #380 — allow `file:` link / image destinations
const stockValidateLink = md.validateLink.bind(md);
md.validateLink = (url: string): boolean => {
  const str = String(url ?? '').trim().toLowerCase();
  if (!str) return false;
  if (str.startsWith('file:')) return true;
  return stockValidateLink(url);
};

// #464 / #793 — Allow GFM tables to interrupt blockquotes and lists without
// requiring a blank line, matching CodeMirror's GFM parser in Live mode
// (`> quote\n| a | b |`, `- item\n| a | b |`, `10. item\n| a | b |`).
// Stock markdown-it's `table` rule rejects `state.sCount[nextLine] < state.blkIndent`
// even during `silent` terminator checks, so a column-0 table directly below a
// list item (where `blkIndent >= 2`) never interrupted the list item's lazy
// paragraph and collapsed into literal `| ... |` text in Split/Preview.
const tableBlockRule = (md.block.ruler as any).__rules__?.find((r: any) => r.name === 'table');
if (tableBlockRule) {
  const origTableRule = tableBlockRule.fn;
  md.block.ruler.at(
    'table',
    (state, startLine, endLine, silent) => {
      if (
        silent &&
        (state.parentType as string) !== 'table' &&
        state.sCount[startLine] < state.blkIndent
      ) {
        const savedBlkIndent = state.blkIndent;
        state.blkIndent = Math.max(0, state.sCount[startLine]);
        try {
          return origTableRule(state, startLine, endLine, silent);
        } finally {
          state.blkIndent = savedBlkIndent;
        }
      }
      return origTableRule(state, startLine, endLine, silent);
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
}

// #546 — Preserve full-width ideographic spaces (`\u3000`, `　`) at the start
// and end of paragraphs. Stock markdown-it calls `.trim()` on paragraph content,
// which in JavaScript strips all Unicode whitespace including `U+3000`, eating
// CJK first-line / dialogue indentation (`　　　　李玲：...`). CommonMark §2.1
// only trims ASCII spaces/tabs (`U+0020` / `U+0009`).
const origParagraphRule = (md.block.ruler as any).__rules__?.find((r: any) => r.name === 'paragraph')?.fn;
if (origParagraphRule) {
  md.block.ruler.at('paragraph', (state, startLine, endLine, silent) => {
    const blkIndent = state.blkIndent;
    const ok = origParagraphRule(state, startLine, endLine, silent);
    if (ok && !silent) {
      const tok = state.tokens[state.tokens.length - 2];
      if (tok && tok.type === 'inline') {
        tok.content = state
          .getLines(startLine, state.line, blkIndent, false)
          .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
      }
    }
    return ok;
  });
}
// #1025 — Guard `@vscode/markdown-it-katex`'s `blockMath` rule when a line
// starts with `$$` and closes on the same line with trailing non-whitespace
// text (e.g. `$$math$$ extra`), multiple `$$` pairs, empty `$$$$`, or `$$$`.
// Stock `blockMath` only recognizes a same-line closing `$$` when it sits at
// the exact end of the raw line (`index === firstLine.length - 2`), so
// `$$math$$ extra` (and even `$$math$$   ` with trailing spaces) left
// `found = false` and swallowed the entire rest of the document into one
// broken `math_block` until the next `$$` or EOF.
const mathBlockRule = (md.block.ruler as any).__rules__?.find((r: any) => r.name === 'math_block');
if (mathBlockRule) {
  const origMathBlockRule = mathBlockRule.fn;
  md.block.ruler.at(
    'math_block',
    (state, startLine, endLine, silent) => {
      if (state.sCount[startLine] - state.blkIndent >= 4) {
        return false;
      }
      const pos = state.bMarks[startLine] + state.tShift[startLine];
      const max = state.eMarks[startLine];
      if (pos + 2 <= max && state.src.slice(pos, pos + 2) === '$$') {
        const trimmed = state.src.slice(pos, max).trim();
        const kind = classifyDisplayMathLine(trimmed, false);
        if (kind === null) {
          // Not a standalone single-line block or multi-line opener; fall back
          // to paragraph + inline math (`inlineMathBlock`) or literal text.
          return false;
        }
        if (kind === 'single') {
          if (silent) return true;
          state.line = startLine + 1;
          const token = state.push('math_block', 'math', 0);
          token.block = true;
          token.content = trimmed.slice(2, -2).trim();
          token.map = [startLine, state.line];
          token.markup = '$$';
          return true;
        }
        // Multi-line opener (`kind === 'open'`): handle the scan directly using
        // backslash-aware `findUnescapedDoubleDollars` instead of delegating to
        // stock `blockMath` (whose raw `matchAll(/\$\$/g)` ignores `\$` escapes
        // on line 1 and breaks on lines like `$$a + \$$`).
        if (silent) return true;
        const firstLine = state.src.slice(pos + 2, max);
        let lastLine = '';
        let next = startLine;
        let found = false;
        while (!found) {
          next++;
          if (next >= endLine) break;
          const linePos = state.bMarks[next] + state.tShift[next];
          const lineMax = state.eMarks[next];
          if (linePos < lineMax && state.sCount[next] < state.blkIndent) {
            break;
          }
          const lineText = state.src.slice(linePos, lineMax);
          const lineCloses = findUnescapedDoubleDollars(lineText);
          if (lineCloses.length > 0) {
            const lineTrimmedEnd = lineText.trimEnd();
            const lastClose = lineCloses[lineCloses.length - 1];
            const closeIdx =
              lastClose === lineTrimmedEnd.length - 2 ? lastClose : lineCloses[0];
            lastLine = lineText.slice(0, closeIdx);
            found = true;
          }
        }
        state.line = found ? next + 1 : next;
        const token = state.push('math_block', 'math', 0);
        token.block = true;
        token.content =
          (firstLine && firstLine.trim() ? `${firstLine}\n` : '') +
          state.getLines(startLine + 1, next, state.tShift[startLine], true) +
          (lastLine && lastLine.trim() ? lastLine : '');
        token.map = [startLine, state.line];
        token.markup = '$$';
        return true;
      }
      const scanEnv = state.env as
        | {
            solomdBracketMathScan?: 'single' | 'full';
            solomdNextCloseBracket?: Int32Array;
            solomdNextBarrier?: Int32Array;
            solomdRejectedOpens?: Uint8Array;
            solomdFailedOutdentStop?: number;
            solomdFailedOutdentIndent?: number;
            solomdFailedOutdentTarget?: number;
          }
        | null
        | undefined;
      if (
        scanEnv?.solomdBracketMathScan &&
        pos + 2 <= max &&
        state.src.slice(pos, pos + 2) === '\\['
      ) {
        const rawLine = state.src.slice(pos, max);
        const trimmed = rawLine.trim();
        const isSingle = rawLine.includes('`')
          ? classifyDisplayMathLine(replaceInlineLatexOnLine(rawLine).trim(), false) === 'single'
          : classifyDisplayMathLine(trimmed, true) === 'single';
        if (isSingle) {
          if (silent) return true;
          state.line = startLine + 1;
          const token = state.push('math_block', 'math', 0);
          token.block = true;
          token.map = [startLine, state.line];
          token.markup = '\\[';
          return true;
        }
        if (scanEnv.solomdBracketMathScan !== 'full') {
          return false;
        }
        const rawLineStart = pos > 0 ? state.src.lastIndexOf('\n', pos - 1) + 1 : 0;
        if (
          !rawLine.includes('`') &&
          classifyDisplayMathLine(trimmed, true) === 'open' &&
          /^[ \t]*$/.test(state.src.slice(rawLineStart, pos))
        ) {
          const isOutdentedSilentProbe =
            silent && state.sCount[startLine] >= 0 && state.sCount[startLine] < state.blkIndent;
          const effectiveBlkIndent = isOutdentedSilentProbe ? 0 : state.blkIndent;
          const effectiveEndLine = isOutdentedSilentProbe ? state.lineMax : endLine;
          const closeTarget = scanEnv.solomdNextCloseBracket?.[startLine] ?? -1;
          if (
            closeTarget <= startLine ||
            closeTarget >= effectiveEndLine ||
            (scanEnv.solomdNextBarrier && scanEnv.solomdNextBarrier[startLine] <= closeTarget)
          ) {
            if (!isOutdentedSilentProbe && scanEnv.solomdRejectedOpens) {
              scanEnv.solomdRejectedOpens[startLine] = 1;
            }
            return false;
          }
          if (
            effectiveBlkIndent > 0 &&
            startLine < (scanEnv.solomdFailedOutdentStop ?? -1) &&
            closeTarget === scanEnv.solomdFailedOutdentTarget &&
            effectiveBlkIndent >= (scanEnv.solomdFailedOutdentIndent ?? Number.MAX_SAFE_INTEGER)
          ) {
            if (scanEnv.solomdRejectedOpens) {
              scanEnv.solomdRejectedOpens[startLine] = 1;
            }
            return false;
          }
          let outdentedAt = -1;
          for (let next = startLine + 1; next <= closeTarget; next++) {
            const linePos = state.bMarks[next] + state.tShift[next];
            const lineMax = state.eMarks[next];
            if (linePos < lineMax && state.sCount[next] < effectiveBlkIndent) {
              outdentedAt = next;
              break;
            }
          }
          if (outdentedAt >= 0) {
            if (effectiveBlkIndent > 0) {
              scanEnv.solomdFailedOutdentStop = outdentedAt;
              scanEnv.solomdFailedOutdentIndent = effectiveBlkIndent;
              scanEnv.solomdFailedOutdentTarget = closeTarget;
            }
            if (!isOutdentedSilentProbe && scanEnv.solomdRejectedOpens) {
              scanEnv.solomdRejectedOpens[startLine] = 1;
            }
            return false;
          }
          if (silent) return true;
          state.line = closeTarget + 1;
          const token = state.push('math_block', 'math', 0);
          token.block = true;
          token.map = [startLine, state.line];
          token.markup = '\\[';
          return true;
        }
      }
      return origMathBlockRule(state, startLine, endLine, silent);
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
}
(md.block.ruler as any).__cache__ = null;

// #1025 — Guard `@vscode/markdown-it-katex`'s `inlineMathBlock` rule so
// backslash escapes before a closing `$$` (`$$a + \$$$ extra`, `$$a + \\$$ extra`)
// close accurately instead of skipping over the real `$$` (`match += 2`) or
// rejecting even backslash counts, and so 3+ `$` runs (`$$a$$$`, `$$$$`) and
// empty `$$   $$` consume cleanly without breaking following `$$...$$` spans.
const mathInlineBlockRule = (md.inline.ruler as any).__rules__?.find(
  (r: any) => r.name === 'math_inline_block',
);
if (mathInlineBlockRule) {
  md.inline.ruler.at('math_inline_block', (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    const max = state.posMax;
    if (pos + 2 > max || src.charCodeAt(pos) !== 0x24 || src.charCodeAt(pos + 1) !== 0x24) {
      return false;
    }
    if (pos > 0 && src.charCodeAt(pos - 1) === 0x24) {
      if (!silent) state.pending += '$$';
      state.pos += 2;
      return true;
    }
    let leadBs = 0;
    for (let k = pos - 1; k >= 0 && src.charCodeAt(k) === 0x5c; k--) leadBs++;
    if (leadBs % 2 === 1) {
      if (!silent) state.pending += '$$';
      state.pos += 2;
      return true;
    }
    if (pos + 2 < max && src.charCodeAt(pos + 2) === 0x24) {
      let runEnd = pos + 2;
      while (runEnd < max && src.charCodeAt(runEnd) === 0x24) runEnd++;
      if (!silent) state.pending += src.slice(pos, runEnd);
      state.pos = runEnd;
      return true;
    }
    const start = pos + 2;
    let j = start;
    let close = -1;
    while (j < max - 1) {
      if (src.charCodeAt(j) === 0x5c) {
        j += 2;
        continue;
      }
      if (src.charCodeAt(j) === 0x24 && src.charCodeAt(j + 1) === 0x24) {
        if (j + 2 < max && src.charCodeAt(j + 2) === 0x24) {
          break;
        }
        close = j;
        break;
      }
      j++;
    }
    if (close < 0) {
      if (!silent) state.pending += '$$';
      state.pos = start;
      return true;
    }
    const inner = src.slice(start, close);
    if (!inner.trim()) {
      if (!silent) state.pending += src.slice(pos, close + 2);
      state.pos = close + 2;
      return true;
    }
    if (!silent) {
      const token = state.push('math_block', 'math', 0);
      token.block = true;
      token.markup = '$$';
      token.content = inner;
    }
    state.pos = close + 2;
    return true;
  });
  (md.inline.ruler as any).__cache__ = null;
}

// ---- Definition List (`Term\n: Definition`, #285) ---------------------------
// Supports Pandoc / PHP Markdown Extra definition lists (`<dl><dt><dd>`).
md.block.ruler.before(
  'paragraph',
  'deflist',
  (state, startLine, endLine, silent) => {
    const getLine = (lineNo: number): string => {
      const pos = state.bMarks[lineNo] + state.tShift[lineNo];
      const max = state.eMarks[lineNo];
      return state.src.slice(pos, max);
    };
    const isDefMarkerLine = (lineNo: number): boolean => {
      if (lineNo < 0 || lineNo >= endLine || state.isEmpty(lineNo)) return false;
      if (state.sCount[lineNo] - state.blkIndent >= 4) return false;
      return /^[:~][ \t]+/.test(getLine(lineNo));
    };
    const isTermCandidateLine = (lineNo: number): boolean => {
      if (lineNo < 0 || lineNo >= endLine || state.isEmpty(lineNo)) return false;
      if (state.sCount[lineNo] - state.blkIndent >= 4) return false;
      const text = getLine(lineNo);
      if (/^(?:#{1,6}[ \t]|`{3,}|~{3,}|>|[-*+][ \t]|\d+[.)][ \t]|[:~][ \t]|\||<(?:!--|[a-zA-Z/]))/.test(text)) {
        return false;
      }
      if (/^(?:[-*_][ \t]*){3,}$/.test(text)) return false;
      return true;
    };
    const matchTermGroupAt = (
      fromLine: number,
    ): { termEnd: number; ddStart: number } | null => {
      if (!isTermCandidateLine(fromLine)) return null;
      let tEnd = fromLine + 1;
      while (tEnd < endLine && isTermCandidateLine(tEnd)) {
        // Stop if `tEnd` itself is the last term directly above a `: def`
        tEnd++;
      }
      let dd = tEnd;
      if (dd < endLine && state.isEmpty(dd)) dd++;
      if (!isDefMarkerLine(dd)) return null;
      return { termEnd: tEnd, ddStart: dd };
    };

    const firstGroup = matchTermGroupAt(startLine);
    if (!firstGroup) return false;
    if (silent) return true;

    const dlOpen = state.push('dl_open', 'dl', 1);
    dlOpen.map = [startLine, 0];

    let curLine = startLine;
    while (curLine < endLine) {
      const group = matchTermGroupAt(curLine);
      if (!group) break;

      for (let tl = curLine; tl < group.termEnd; tl++) {
        const dtOpen = state.push('dt_open', 'dt', 1);
        dtOpen.map = [tl, tl + 1];
        const inlineTok = state.push('inline', '', 0);
        inlineTok.content = getLine(tl).trim();
        inlineTok.map = [tl, tl + 1];
        inlineTok.children = [];
        state.push('dt_close', 'dt', -1);
      }

      curLine = group.ddStart;
      while (curLine < endLine) {
        if (state.isEmpty(curLine)) {
          if (curLine + 1 < endLine && isDefMarkerLine(curLine + 1)) {
            curLine++;
          } else {
            break;
          }
        }
        if (!isDefMarkerLine(curLine)) break;
        const ddStartLine = curLine;
        const firstMatch = getLine(curLine).match(/^[:~][ \t]+(.*)$/);
        const ddLines: string[] = [firstMatch ? firstMatch[1] : ''];
        curLine++;
        while (
          curLine < endLine &&
          !state.isEmpty(curLine) &&
          !isDefMarkerLine(curLine)
        ) {
          if (matchTermGroupAt(curLine)) break;
          ddLines.push(getLine(curLine).trim());
          curLine++;
        }
        const ddOpen = state.push('dd_open', 'dd', 1);
        ddOpen.map = [ddStartLine, curLine];
        const ddInline = state.push('inline', '', 0);
        ddInline.content = ddLines.join('\n');
        ddInline.map = [ddStartLine, curLine];
        ddInline.children = [];
        state.push('dd_close', 'dd', -1);
      }

      if (
        curLine < endLine &&
        state.isEmpty(curLine) &&
        curLine + 1 < endLine &&
        matchTermGroupAt(curLine + 1)
      ) {
        curLine++;
      }
    }

    dlOpen.map = [startLine, curLine];
    state.push('dl_close', 'dl', -1);
    state.line = curLine;
    return true;
  },
  { alt: ['paragraph', 'reference', 'blockquote'] },
);

// ---- Wikilink rule (`[[X]]`, `[[X|alias]]`, `[[X#heading]]`) ---------------
// Used by F1 (v2.0). Renders into <a class="md-wikilink" data-wikilink-target="X">…</a>.
// Preview.vue intercepts clicks and resolves through the workspace index.
md.inline.ruler.before('link', 'wikilink', (state, silent) => {
  const start = state.pos;
  const src = state.src;
  if (src.charCodeAt(start) !== 0x5b /* [ */) return false;
  if (src.charCodeAt(start + 1) !== 0x5b) return false;
  // Find closing `]]` on the same line. Disallow nested `[`.
  const max = state.posMax;
  let i = start + 2;
  while (i < max - 1) {
    const ch = src.charCodeAt(i);
    if (ch === 0x0a) return false; // newline
    if (ch === 0x5b) return false; // nested [
    if (ch === 0x5d && src.charCodeAt(i + 1) === 0x5d) {
      // Found closing ]]
      const inner = src.slice(start + 2, i).trim();
      if (!inner) return false;
      if (silent) {
        state.pos = i + 2;
        return true;
      }
      // Parse target / heading / alias
      let target = inner;
      let alias: string | null = null;
      let heading: string | null = null;
      const pipe = target.indexOf('|');
      if (pipe >= 0) {
        alias = target.slice(pipe + 1).trim() || null;
        target = target.slice(0, pipe).trim();
      }
      const hash = target.indexOf('#');
      if (hash >= 0) {
        heading = target.slice(hash + 1).trim() || null;
        target = target.slice(0, hash).trim();
      }
      const display = alias || (heading ? (target ? `${target}#${heading}` : `#${heading}`) : target);
      if (!target && !heading) return false;
      const tokOpen = state.push('wikilink_open', 'a', 1);
      tokOpen.attrSet('class', 'md-wikilink');
      tokOpen.attrSet('href', '#');
      tokOpen.attrSet('data-wikilink-target', target);
      if (heading) tokOpen.attrSet('data-wikilink-heading', heading);
      const tokText = state.push('text', '', 0);
      tokText.content = display;
      state.push('wikilink_close', 'a', -1);
      state.pos = i + 2;
      return true;
    }
    i++;
  }
  return false;
});

// ---- Obsidian block IDs `^block-id` at end of line (#825) ------------------
// Recognizes trailing `^my-id` (preceded by start-of-line or whitespace, with
// only optional trailing whitespace until end-of-line/paragraph) so it renders
// as a clean anchor span (`id="block-my-id" data-block-id="my-id"`) without
// interfering with inline `^sup^` superscripts.
md.inline.ruler.before('emphasis', 'obsidian_block_id', (state, silent) => {
  const start = state.pos;
  const max = state.posMax;
  const src = state.src;
  if (src.charCodeAt(start) !== 0x5e /* ^ */) return false;
  if (start > 0) {
    const prev = src.charCodeAt(start - 1);
    if (prev !== 0x20 && prev !== 0x09 && prev !== 0x0a) return false;
  }
  const rest = src.slice(start + 1, max);
  const m = /^([a-zA-Z0-9_-]+)[ \t]*(?=\r?\n|$)/.exec(rest);
  if (!m) return false;
  // Never steal `^sup^` if another `^` immediately follows the token.
  const id = m[1];
  const consumed = 1 + m[0].length;
  if (start + consumed < max && src.charCodeAt(start + consumed) === 0x5e) {
    return false;
  }
  if (!silent) {
    const open = state.push('block_id_open', 'span', 1);
    open.attrSet('class', 'md-block-id');
    open.attrSet('id', `block-${id}`);
    open.attrSet('data-block-id', id);
    const txt = state.push('text', '', 0);
    txt.content = `^${id}`;
    state.push('block_id_close', 'span', -1);
  }
  state.pos = start + consumed;
  return true;
});

// ---- Superscript `^sup^` and Subscript `~sub~` (#284) -----------------------
// Standard markdown-it-sup / markdown-it-sub rules:
// - `^sup^` renders `<sup>sup</sup>` (ignoring `[^footnote]` and `^^`).
// - `~sub~` renders `<sub>sub</sub>` (ignoring `~~strikethrough~~`).
// - Unescaped spaces or newlines are disallowed inside the markers so prose like
//   `~50 to ~60` is never misinterpreted as subscript.
const UNESCAPE_RE = /\\([ \\!"#$%&'()*+,./:;<=>?@[\]^_`{|}~-])/g;

md.inline.ruler.after('strikethrough', 'superscript', (state, silent) => {
  const max = state.posMax;
  const start = state.pos;
  const src = state.src;
  if (src.charCodeAt(start) !== 0x5e /* ^ */) return false;
  if (silent) return false;
  // Never steal footnote references `[^1]` or double carets `^^`.
  if (start > 0 && (src.charCodeAt(start - 1) === 0x5b /* [ */ || src.charCodeAt(start - 1) === 0x5e)) {
    return false;
  }
  if (start + 2 >= max) return false;
  if (src.charCodeAt(start + 1) === 0x5e) return false;

  state.pos = start + 1;
  let found = false;
  while (state.pos < max) {
    const ch = src.charCodeAt(state.pos);
    if (ch === 0x5e /* ^ */) {
      if (state.pos + 1 < max && src.charCodeAt(state.pos + 1) === 0x5e) {
        state.pos = start;
        return false;
      }
      found = true;
      break;
    }
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      state.pos = start;
      return false;
    }
    if (ch === 0x5c /* \ */ && state.pos + 1 < max) {
      state.pos += 2;
      continue;
    }
    state.pos++;
  }
  if (!found || start + 1 === state.pos) {
    state.pos = start;
    return false;
  }
  const content = src.slice(start + 1, state.pos);
  state.posMax = state.pos;
  state.pos = start + 1;
  state.push('sup_open', 'sup', 1);
  const textTok = state.push('text', '', 0);
  textTok.content = content.replace(UNESCAPE_RE, '$1');
  state.push('sup_close', 'sup', -1);
  state.pos = state.posMax + 1;
  state.posMax = max;
  return true;
});

md.inline.ruler.after('strikethrough', 'subscript', (state, silent) => {
  const max = state.posMax;
  const start = state.pos;
  const src = state.src;
  if (src.charCodeAt(start) !== 0x7e /* ~ */) return false;
  if (silent) return false;
  // Never interfere with `~~strikethrough~~`.
  if (start > 0 && src.charCodeAt(start - 1) === 0x7e) return false;
  if (start + 2 >= max) return false;
  if (src.charCodeAt(start + 1) === 0x7e) return false;

  state.pos = start + 1;
  let found = false;
  while (state.pos < max) {
    const ch = src.charCodeAt(state.pos);
    if (ch === 0x7e /* ~ */) {
      if (state.pos + 1 < max && src.charCodeAt(state.pos + 1) === 0x7e) {
        state.pos = start;
        return false;
      }
      found = true;
      break;
    }
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      state.pos = start;
      return false;
    }
    if (ch === 0x5c /* \ */ && state.pos + 1 < max) {
      state.pos += 2;
      continue;
    }
    state.pos++;
  }
  if (!found || start + 1 === state.pos) {
    state.pos = start;
    return false;
  }
  const content = src.slice(start + 1, state.pos);
  state.posMax = state.pos;
  state.pos = start + 1;
  state.push('sub_open', 'sub', 1);
  const textTok = state.push('text', '', 0);
  textTok.content = content.replace(UNESCAPE_RE, '$1');
  state.push('sub_close', 'sub', -1);
  state.pos = state.posMax + 1;
  state.posMax = max;
  return true;
});

// ---- Image with a space in its path (#345) -----------------------------------
// CommonMark doesn't allow a space in a bare link destination, so
// `![](D:/Program Files/a.png)` renders as literal text. SoloMD used to write
// exactly that when pasting into an image folder whose path had a space (it
// now percent-encodes, see md-image-url.ts), so notes in the wild still carry
// such links. Accept them as images — but only when the destination is a
// single line, has no quotes, parentheses or angle brackets, and ends in an
// image extension. Under the standard grammar that text can only ever render
// as the raw characters, so nothing that works today changes meaning.
// #345 / #379 — Extended image syntax:
// 1. Unencoded spaces in image paths (`![](_assets/my pic.png)`),
// 2. Destination `=WxH` / `=Wx` / `=xH` / `=W` size suffix (`![](_assets/1.png =300x200)`),
// 3. Obsidian-style wikilink image embeds (`![[pic.png]]`, `![[pic.png|300]]`, `![[pic.png|caption|300x200]]`).
// Runs before `wikilink` and `image` so `![[pic.png|300]]` becomes a real `<img>`
// token rather than `!<a class="md-wikilink">`. Plain CommonMark images with no
// spaces, no `=WxH` suffix, and no `![[...]]` fall through to markdown-it's stock rule.
md.inline.ruler.before('wikilink', 'image_extended', (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x21 /* ! */) return false;
  const nextCh = state.src.charCodeAt(state.pos + 1);
  if (nextCh !== 0x5b /* [ */) return false;
  const lineEndIdx = state.src.indexOf('\n', state.pos);
  const sliceEnd = lineEndIdx >= 0 && lineEndIdx < state.posMax ? lineEndIdx : state.posMax;
  const lineSlice = state.src.slice(state.pos, sliceEnd);
  const spans = findMarkdownImagesInLine(lineSlice);
  if (spans.length === 0 || spans[0].start !== 0 || spans[0].href) return false;
  const span = spans[0];
  const rawSegment = lineSlice.slice(0, span.end);
  const needsExtendedRule =
    Boolean(span.isWikilink) ||
    Boolean(span.width) ||
    Boolean(span.height) ||
    /\s/.test(span.src);
  if (!needsExtendedRule) return false;

  const href = state.md.normalizeLink(span.src);
  if (!state.md.validateLink(href)) return false;
  if (!silent) {
    const children: typeof state.tokens = [];
    state.md.inline.parse(span.alt, state.md, state.env, children);
    const token = state.push('image', 'img', 0);
    const attrs: [string, string][] = [['src', href], ['alt', '']];
    if (span.title !== undefined) {
      attrs.push(['title', span.title]);
    }
    token.attrs = attrs;
    token.children = children;
    token.content = span.alt;
    if (span.width || span.height) {
      token.meta = { ...(token.meta || {}), eqWidth: span.width ?? null, eqHeight: span.height ?? null };
    }
  }
  state.pos += rawSegment.length;
  return true;
});

// ---- Obsidian note & block embeds (`![[Note]]`, `![[Note#^id]]`, `![[Note#Heading]]`, `![[E:/.../Note.md]]`) (#837) ----
// Runs right after `image_extended` (which claims `![[pic.png]]` images) and before
// `wikilink` so Markdown transclusions become `.md-note-embed` placeholders hydrated
// by Preview.vue / NoteEmbedWidget / Export instead of rendering a literal `!` + link.
md.inline.ruler.after('image_extended', 'note_embed', (state, silent) => {
  const start = state.pos;
  const src = state.src;
  if (
    src.charCodeAt(start) !== 0x21 /* ! */ ||
    src.charCodeAt(start + 1) !== 0x5b /* [ */ ||
    src.charCodeAt(start + 2) !== 0x5b /* [ */
  ) {
    return false;
  }
  const max = state.posMax;
  let i = start + 3;
  while (i < max - 1) {
    const ch = src.charCodeAt(i);
    if (ch === 0x0a) return false;
    if (ch === 0x5b) return false;
    if (ch === 0x5d && src.charCodeAt(i + 1) === 0x5d) {
      const inner = src.slice(start + 3, i).trim();
      const parsed = parseNoteEmbed(inner);
      if (!parsed) return false;
      if (silent) {
        state.pos = i + 2;
        return true;
      }
      const wrapOpen = state.push('note_embed_open', 'span', 1);
      wrapOpen.attrSet('class', 'md-note-embed');
      wrapOpen.attrSet('data-embed-raw', parsed.raw);
      wrapOpen.attrSet('data-embed-target', parsed.target);
      if (parsed.heading) wrapOpen.attrSet('data-embed-heading', parsed.heading);
      if (parsed.blockId) wrapOpen.attrSet('data-embed-block-id', parsed.blockId);
      if (parsed.alias) wrapOpen.attrSet('data-embed-alias', parsed.alias);

      const linkOpen = state.push('wikilink_open', 'a', 1);
      linkOpen.attrSet('class', 'md-wikilink md-note-embed__link');
      linkOpen.attrSet('href', '#');
      linkOpen.attrSet('data-wikilink-target', parsed.target);
      if (parsed.heading) linkOpen.attrSet('data-wikilink-heading', parsed.heading);
      const textTok = state.push('text', '', 0);
      textTok.content = parsed.display;
      state.push('wikilink_close', 'a', -1);

      state.push('note_embed_close', 'span', -1);
      state.pos = i + 2;
      return true;
    }
    i++;
  }
  return false;
});

// ---- Image size syntax (`![alt|50%](url)` / `![alt|300](url)` / `![](url =300x200)`) (#446, #379) -------
const defaultImageRenderer = md.renderer.rules.image;
md.renderer.rules.image = function (tokens, idx, options, env, self) {
  const token = tokens[idx];
  if (!token.attrGet('referrerpolicy')) {
    token.attrSet('referrerpolicy', 'no-referrer');
  }
  const rawAlt = token.children
    ? self.renderInlineAsText(token.children, options, env)
    : (token.content || token.attrGet('alt') || '');
  const parsed = parseImageAltSize(rawAlt);
  const meta = (token.meta || {}) as { eqWidth?: string | null; eqHeight?: string | null };
  const finalWidth = meta.eqWidth || parsed.width;
  const finalHeight = meta.eqHeight || parsed.height;
  if (finalWidth || finalHeight) {
    const existingStyle = token.attrGet('style');
    const sizeStyle = [
      finalWidth ? `width: ${finalWidth};` : '',
      finalHeight ? `height: ${finalHeight};` : '',
    ]
      .filter(Boolean)
      .join(' ');
    token.attrSet('style', existingStyle ? `${existingStyle}; ${sizeStyle}` : sizeStyle);
    if (finalWidth?.endsWith('px')) {
      token.attrSet('width', finalWidth.slice(0, -2));
    }
    if (finalHeight?.endsWith('px')) {
      token.attrSet('height', finalHeight.slice(0, -2));
    }
  }
  const html = defaultImageRenderer
    ? defaultImageRenderer(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
  if (parsed.width || parsed.height) {
    return html.replace(/\balt="[^"]*"/, `alt="${escapeHtml(parsed.alt)}"`);
  }
  return html;
};

// ---- Source line mapping for split-pane scroll sync ----
function resolveTokenSourceLine(
  map: [number, number] | null | undefined,
  env?: unknown,
  lineOffset = 0,
): number {
  if (!map || map.length < 1) return 0;
  const zeroLine = map[0] + lineOffset;
  const lm = (env as { solomdLineMap?: number[] } | null | undefined)?.solomdLineMap;
  if (lm && zeroLine >= 0 && zeroLine < lm.length) {
    return lm[zeroLine];
  }
  return zeroLine + 1;
}
// the 1-indexed source line. App.vue's split-scroll uses these attributes
// to map editor viewport lines to preview elements for accurate alignment.
const BLOCK_OPEN_TYPES = new Set([
  'paragraph_open',
  'heading_open',
  'blockquote_open',
  'list_item_open',
  'bullet_list_open',
  'ordered_list_open',
  'dl_open',
  'dt_open',
  'dd_open',
  'table_open',
  'fence',
  'code_block',
  'hr',
  'html_block',
  'math_block',
]);
// v4.3.0 issue #65: wrap each line of a rendered fence in a <span
// class="cb-line"> so a CSS counter can display line numbers when the
// `codeBlockLineNumbers` setting is on. The CSS is gated by a
// `cb-numbered` class added to <pre> here and `cb-numbered-on` on the
// `.preview-content` root — so flipping the setting is a pure-CSS swap,
// no re-render needed.
const defaultFenceRenderer = md.renderer.rules.fence;
function isValidFenceInfoString(rawInfo: string): boolean {
  const trimmed = rawInfo.trim();
  if (!trimmed) return true;
  const firstWord = trimmed.split(/\s+/)[0].toLowerCase();
  if (
    firstWord === 'mermaid' ||
    firstWord === 'markmap' ||
    firstWord === 'tldraw' ||
    firstWord === 'excalidraw' ||
    firstWord === 'plantuml' ||
    firstWord === 'puml'
  ) {
    return true;
  }
  if (/^[a-zA-Z0-9_+#.-]+(?:\s+\{[^{}\n]*\})?$/.test(trimmed)) return true;
  if (/^\{[a-zA-Z0-9_+#.,=\s-]+\}$/.test(trimmed)) return true;
  return false;
}
md.renderer.rules.fence = function (tokens, idx, options, env, self) {
  const tok = tokens[idx];
  const origInfo = tok.info || '';
  const origContent = tok.content || '';
  // #537 — If the user typed non-language content directly after the opening
  // ``` on line 1 (e.g. ```{内容写在这里} or ```第一行代码), treat it as the
  // first line of the code block rather than swallowing it as an unknown
  // language info string.
  const treatInfoAsCodeLine = origInfo.trim().length > 0 && !isValidFenceInfoString(origInfo);
  if (treatInfoAsCodeLine) {
    tok.info = '';
    tok.content = `${origInfo.trim()}\n${origContent}`;
  }
  const html = defaultFenceRenderer
    ? defaultFenceRenderer(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
  if (treatInfoAsCodeLine) {
    tok.info = origInfo;
    tok.content = origContent;
  }
  // Skip mermaid — Preview.vue replaces these blocks with rendered SVGs.
  // Skip tldraw (F7) the same way — Preview.vue swaps the ```tldraw fence for
  // a static board SVG thumbnail (the language class survives so the
  // post-processor can find it).
  const info = (tok.info || '').trim().toLowerCase();
  const lang = info.split(/\s+/)[0];
  if (!treatInfoAsCodeLine && (lang === 'markmap' || lang === 'mm')) {
    const line = resolveTokenSourceLine(tok.map, env);
    const lineAttr = line ? ` data-source-line="${line}"` : '';
    // #887 — keep the fence body on the wrapper so the Preview pane can open
    // the graphical mindmap editor and splice edits back into this fence.
    return `<div class="markmap-block"${lineAttr} data-markmap-source="${encodeURIComponent(origContent)}">${renderMarkmapSvg(origContent)}</div>\n`;
  }
  if (!treatInfoAsCodeLine && lang === 'excalidraw') {
    const line = resolveTokenSourceLine(tok.map, env);
    const lineAttr = line ? ` data-source-line="${line}"` : '';
    return `<div class="excalidraw-block"${lineAttr}>${renderExcalidrawSvg(origContent)}</div>\n`;
  }
  if (!treatInfoAsCodeLine && (lang === 'mermaid' || lang === 'tldraw')) return html;
  // Inject .cb-line wrappers on each line. We do this on the rendered HTML
  // because the highlight has already produced <span class="hljs-..."> spans
  // that may straddle multiple lines (a few hljs grammars emit multi-line
  // comment/string spans). A naive split on '\n' leaves those spans
  // unbalanced, and the browser then NESTS every later line inside line 1
  // (#164 — the whole block collapsed into the first numbered row). So we
  // tokenize: at each newline, close the currently-open spans, emit the line,
  // and reopen them on the next one — every .cb-line is self-contained.
  return html.replace(/<code([^>]*)>([\s\S]*?)<\/code>/, (_m, codeAttrs, inner) => {
    // Strip the trailing newline if any so we don't render an empty
    // line-numbered row at the end.
    // The newline can sit *inside* a highlight span that runs to the end of
    // the block ("…\n</span>"), so look past closing tags for it.
    const trimmed = inner.replace(/\n((?:<\/span>)*)$/, '$1');
    const openSpans: string[] = [];
    let out = '';
    let line = '';
    const flush = () => {
      // #190 — a blank line inside a multi-line highlight span is not an empty
      // string, it is `<span class="hljs-code"></span>`: no text, so no line
      // box, and its number landed on top of the next one. Judge emptiness by
      // the text, not the markup.
      const blank = line.replace(/<[^>]*>/g, '') === '';
      out += `<span class="cb-line">${blank ? `${line} ` : line}</span>`;
      line = '';
    };
    for (const tok of trimmed.match(/<span\b[^>]*>|<\/span>|\n|[^<\n]+|</g) ?? []) {
      if (tok === '\n') {
        line += '</span>'.repeat(openSpans.length);
        flush();
        out += '\n';
        line = openSpans.join('');
      } else if (tok.startsWith('<span')) {
        openSpans.push(tok);
        line += tok;
      } else if (tok === '</span>') {
        openSpans.pop();
        line += tok;
      } else {
        line += tok;
      }
    }
    flush();
    return `<code${codeAttrs}>${out}</code>`;
  })
    // Add cb-numbered class on the <pre> so CSS can scope the counter.
    .replace(/<pre>/, '<pre class="cb-numbered">');
};

// v4.6 — editable display math. Wrap every `$$…$$` block in a container that
// carries its 1-indexed source line, so Preview.vue can map a double-clicked
// formula back to its source range and open an inline LaTeX editor (like
// Tolaria's "editable math source panel"). The default markdown-it-katex
// math_block renderer doesn't propagate token attrs, so we wrap explicitly.
const defaultMathBlock = md.renderer.rules.math_block;
md.renderer.rules.math_block = function (tokens, idx, options, env, self) {
  const html = defaultMathBlock
    ? defaultMathBlock(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
  const tok = tokens[idx];
  if (!tok.map) {
    // Inline `$$...$$` (`inlineMathBlock`) produces a `math_block` token inside
    // an inline token (with `tok.map == null`). Replace the plugin's outer `<p>`
    // with `<span>` so it never prematurely closes an enclosing `<p>`, `<li>`,
    // `<td>`, or heading in HTML5 parsers.
    return html.replace(/^<p(\b[^>]*)>([\s\S]*)<\/p>\s*$/, '<span$1>$2</span>');
  }
  const line = resolveTokenSourceLine(tok.map, env);
  if (!line) return html;
  return `<div class="md-math-block" data-source-line="${line}">${html}</div>`;
};

md.core.ruler.push('source_line_map', (state) => {
  for (const tok of state.tokens) {
    if (!BLOCK_OPEN_TYPES.has(tok.type)) continue;
    if (!tok.map || tok.map.length < 1) continue;
    const line = resolveTokenSourceLine(tok.map, state.env); // 1-indexed
    tok.attrJoin('data-source-line', String(line));
  }
});

// ---- Document table of contents (`[TOC]`) ---------------------------------
// Expand a standalone, case-insensitive `[TOC]` paragraph at token level. Doing
// this after markdown-it-anchor has assigned heading ids keeps the links and
// duplicate-heading suffixes identical to the rendered headings. It also keeps
// the original source line map intact; expanding the source text itself would
// shift every heading after a large TOC and break split-pane scroll sync.
const TOC_MARKER_RE = /^\[toc\]$/i;

interface TocHeading {
  level: number;
  text: string;
  id: string;
}

function tocHeadingText(inline: any): string {
  const children = inline?.children ?? [];
  let text = '';
  for (const child of children) {
    if (child.type === 'softbreak' || child.type === 'hardbreak') {
      text += ' ';
    } else if (child.type === 'html_inline') {
      text += String(child.content || '').replace(/<[^>]*>/g, '');
    } else if (
      child.type === 'text' ||
      child.type === 'code_inline' ||
      child.type === 'math_inline' ||
      child.type === 'math_block' ||
      child.type === 'image' ||
      child.type === 'footnote_ref'
    ) {
      text += child.content || '';
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function tocHeadingsFromTokens(tokens: any[]): TocHeading[] {
  const raw: Array<TocHeading & { tokenIndex: number; isFolder: boolean }> = [];
  let blockquoteDepth = 0;
  for (let i = 0; i < tokens.length - 1; i++) {
    const open = tokens[i];
    if (open.type === 'blockquote_open') {
      blockquoteDepth += 1;
      continue;
    }
    if (open.type === 'blockquote_close') {
      blockquoteDepth = Math.max(0, blockquoteDepth - 1);
      continue;
    }
    const inline = tokens[i + 1];
    if (blockquoteDepth > 0) continue;
    if (open.type !== 'heading_open' || inline?.type !== 'inline') continue;
    const customLevel = Number.parseInt(String(open.attrGet('data-toc-level') || ''), 10);
    const tagLevel = Number.parseInt(String(open.tag || '').slice(1), 10);
    const level = Number.isFinite(customLevel) && customLevel >= 1 ? customLevel : tagLevel;
    if (!Number.isFinite(level) || level < 1) continue;
    const isFolder =
      open.attrGet('data-toc-folder') === '1' ||
      (inline.content || '').includes('<!-- solomd-toc-folder -->');
    const text = (tocHeadingText(inline) || inline.content.trim())
      .replace(/\s*<!--\s*solomd-toc-(?:level:\d+|folder)\s*-->/g, '')
      .trim();
    const id = open.attrGet('id') || slugify(text);
    if (text && id) raw.push({ level, text, id, tokenIndex: i, isFolder });
  }
  // #575 — Each folder-mapped heading keeps its own anchor `id` so clicking a
  // folder node in the TOC / bookmarks jumps directly to that folder's heading
  // (rather than skipping ahead to the first note heading under it).
  return raw.map(({ level, text, id }) => ({ level, text, id }));
}

function escapeTocLinkLabel(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function tocListMarkdown(headings: TocHeading[]): string {
  const levelStack: number[] = [];
  const lines: string[] = [];
  for (const heading of headings) {
    while (levelStack.length && levelStack[levelStack.length - 1] >= heading.level) {
      levelStack.pop();
    }
    const depth = levelStack.length;
    levelStack.push(heading.level);
    lines.push(
      `${'  '.repeat(depth)}- [${escapeTocLinkLabel(heading.text)}](#${heading.id})`,
    );
  }
  return lines.join('\n');
}

function parseForToc(state: any, source: string): any[] {
  // The front-matter plugin writes through a module-level capture used by the
  // outer render. A nested parse for a live-edit fragment must not replace that
  // capture with the full document's front matter.
  const savedFrontMatter = lastFrontMatterRaw;
  try {
    return state.md.parse(source, { solomdTocScan: true });
  } finally {
    lastFrontMatterRaw = savedFrontMatter;
  }
}

function tocListTokens(state: any, headings: TocHeading[]): any[] {
  const tokens = parseForToc(state, tocListMarkdown(headings));
  for (const token of tokens) {
    // These maps describe the generated list, not the user's document. Leaving
    // them attached would create bogus data-source-line values in the preview.
    token.map = null;
    const sourceLineAttr = token.attrIndex('data-source-line');
    if (sourceLineAttr >= 0) token.attrs?.splice(sourceLineAttr, 1);
    if (token.type === 'bullet_list_open') token.attrJoin('class', 'md-toc__list');
    if (token.type === 'list_item_open') token.attrJoin('class', 'md-toc__item');
    // Inline children are not present in the top-level token array; decorate
    // their link_open tokens explicitly so TOC links can be styled in every
    // renderer that consumes the shared markdown-it instance.
    for (const child of token.children ?? []) {
      if (child.type === 'link_open') child.attrJoin('class', 'md-toc__link');
    }
  }
  return tokens;
}

md.core.ruler.before('source_line_map', 'solomd_toc_level_attr', (state) => {
  for (let i = 0; i < state.tokens.length; i++) {
    const tok = state.tokens[i];
    // #574 / #615 — Convert `<!-- solomd-page-break -->` before `<hr>` into a
    // sanitizer-safe `data-solomd-page-break="1"` attribute on the `<hr>` and
    // drop the consumed `html_block` token so `source_line_map` does not emit
    // an empty `<div data-source-line="..."></div>` wrapper before `<hr>`.
    if (
      tok.type === 'html_block' &&
      /^\s*<!--\s*solomd-page-break\s*-->\s*$/.test(tok.content || '')
    ) {
      if (state.tokens[i + 1]?.type === 'hr') {
        state.tokens[i + 1].attrSet('data-solomd-page-break', '1');
      }
      state.tokens.splice(i, 1);
      i--;
      continue;
    }
    if (i >= state.tokens.length - 1) continue;
    const open = tok;
    const inline = state.tokens[i + 1];
    if (open.type !== 'heading_open' || inline?.type !== 'inline') continue;
    const rawContent = inline.content || '';
    const levelMatch = /<!--\s*solomd-toc-level:(\d+)\s*-->/.exec(rawContent);
    const hasFolderTag = /<!--\s*solomd-toc-folder\s*-->/.test(rawContent);
    const hasBookRootTag = /<!--\s*solomd-book-root\s*-->/.test(rawContent);
    if (!levelMatch && !hasFolderTag && !hasBookRootTag) continue;
    if (levelMatch) open.attrSet('data-toc-level', levelMatch[1]);
    if (hasFolderTag) open.attrSet('data-toc-folder', '1');
    if (hasBookRootTag) open.attrSet('data-book-root', '1');
    inline.content = rawContent
      .replace(/\s*<!--\s*solomd-(?:toc-(?:level:\d+|folder)|book-root)\s*-->/g, '')
      .trimEnd();
    if (Array.isArray(inline.children)) {
      while (inline.children.length > 0) {
        const last = inline.children[inline.children.length - 1];
        if (
          last.type === 'html_inline' &&
          /^<!--\s*solomd-(?:toc-(?:level:\d+|folder)|book-root)\s*-->$/.test((last.content || '').trim())
        ) {
          inline.children.pop();
          if (inline.children.length > 0 && inline.children[inline.children.length - 1].type === 'text') {
            inline.children[inline.children.length - 1].content =
              inline.children[inline.children.length - 1].content.trimEnd();
          }
          continue;
        }
        break;
      }
    }
  }
});

md.core.ruler.before('source_line_map', 'table_of_contents', (state) => {
  const env = (state.env || {}) as Record<string, unknown>;
  if (env.solomdTocScan === true) return;

  const sourceLines = state.src.split('\n');
  const markers: number[] = [];
  for (let i = 0; i < state.tokens.length - 2; i++) {
    const open = state.tokens[i];
    const inline = state.tokens[i + 1];
    const close = state.tokens[i + 2];
    if (
      open.type !== 'paragraph_open' ||
      inline?.type !== 'inline' ||
      close?.type !== 'paragraph_close' ||
      !TOC_MARKER_RE.test(inline.content.trim()) ||
      !open.map ||
      open.map[1] !== open.map[0] + 1 ||
      !/^[ \t]*\[toc\][ \t]*\r?$/i.test(sourceLines[open.map[0]] ?? '')
    ) {
      continue;
    }
    markers.push(i);
  }
  if (!markers.length) return;

  const externalSource = env.solomdTocSource;
  const headingTokens =
    typeof externalSource === 'string' ? parseForToc(state, externalSource) : state.tokens;
  const headings = tocHeadingsFromTokens(headingTokens);

  // Work backwards so splicing one marker never invalidates a later index.
  for (let m = markers.length - 1; m >= 0; m--) {
    const markerIndex = markers[m];
    const marker = state.tokens[markerIndex];
    if (!headings.length) {
      state.tokens.splice(markerIndex, 3);
      continue;
    }
    const navOpen = new state.Token('toc_open', 'nav', 1);
    navOpen.block = true;
    navOpen.map = marker.map;
    navOpen.attrSet('class', 'md-toc');
    navOpen.attrSet('aria-label', 'Table of contents');
    navOpen.attrSet('data-source-line', String(resolveTokenSourceLine(marker.map, state.env) || 1));
    const navClose = new state.Token('toc_close', 'nav', -1);
    navClose.block = true;
    state.tokens.splice(
      markerIndex,
      3,
      navOpen,
      ...tocListTokens(state, headings),
      navClose,
    );
  }
});

// Raw HTML blocks render their content verbatim — attrJoin above never reaches
// the output, so documents built around `<div>…<img>…</div>` containers had no
// sync anchors at all and the split panes drifted apart across those regions
// (#203 双栏错位). Wrap the raw block in a neutral div carrying the line.
const HTML_CONTAINER_TAG_RE = /<(\/?)(details|div|section|article|aside|figure|blockquote)\b[^>]*>/gi;
function collectUnclosedContainerTags(html: string): { unclosed: string[]; hasStrayClose: boolean } {
  const stack: string[] = [];
  let hasStrayClose = false;
  HTML_CONTAINER_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_CONTAINER_TAG_RE.exec(html)) !== null) {
    const tag = m[2].toLowerCase();
    if (m[1] === '/') {
      const pos = stack.lastIndexOf(tag);
      if (pos >= 0) {
        stack.splice(pos, 1);
      } else {
        hasStrayClose = true;
      }
    } else if (!/\/\s*>$/.test(m[0])) {
      stack.push(tag);
    }
  }
  return { unclosed: stack, hasStrayClose };
}

function hasLaterClosingContainerTag(
  tokens: readonly { type: string; content: string; children?: readonly { type: string; content: string }[] | null }[],
  fromIdx: number,
  tag: string,
): boolean {
  const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
  for (let j = fromIdx; j < tokens.length; j += 1) {
    const t = tokens[j];
    if ((t.type === 'html_block' || t.type === 'html_inline') && closeRe.test(t.content)) {
      return true;
    }
    if (t.children) {
      for (const ch of t.children) {
        if (ch.type === 'html_inline' && closeRe.test(ch.content)) return true;
      }
    }
  }
  return false;
}

const defaultHtmlBlock = md.renderer.rules.html_block;
md.renderer.rules.html_block = function (tokens, idx, options, env, self) {
  const html = defaultHtmlBlock
    ? defaultHtmlBlock(tokens, idx, options, env, self)
    : tokens[idx].content;
  const tok = tokens[idx];
  const line = resolveTokenSourceLine(tok.map, env);
  const { unclosed, hasStrayClose } = collectUnclosedContainerTags(html);

  // #864 — Tag inner block-level tags inside multi-line raw HTML blocks with
  // their exact 1-indexed `data-source-line` so Edit <-> Preview mode switching
  // and Split scroll sync align accurately even in HTML-heavy notes.
  const annotateInnerHtmlLines = (rawHtml: string, baseLine: number): string => {
    if (!baseLine || !rawHtml.includes('\n')) return rawHtml;
    if (/^\s*<(?:pre|script|style|textarea)\b/i.test(rawHtml) || /^\s*<!--/.test(rawHtml)) {
      return rawHtml;
    }
    return rawHtml
      .split('\n')
      .map((ln, offset) => {
        if (offset === 0) return ln;
        if (/\bdata-source-line=/.test(ln)) return ln;
        const mappedLine = tok.map ? resolveTokenSourceLine(tok.map, env, offset) : baseLine + offset;
        return ln.replace(
          /^(\s*<(?:div|p|li|ul|ol|dl|dt|dd|table|thead|tbody|tr|section|article|blockquote|figure|figcaption|h[1-6])\b)/i,
          `$1 data-source-line="${mappedLine}"`,
        );
      })
      .join('\n');
  };

  // #836 — Typora / CommonMark Type-6 blocks like `<div style='...'>\n <dt>...</dt>`
  // often omit `</div>` and rely on the blank line to end the block. If NO matching
  // closing tag exists anywhere later in the token stream, auto-close those orphaned
  // container tags right here so they cannot swallow and re-style the rest of the document!
  // Conversely, when a matching closing tag DOES exist later (e.g. `<details>...\n\n| tbl |\n\n</details>`,
  // #500 T09-4), leave it unwrapped so the inner Markdown remains inside the container.
  if (unclosed.length > 0 && !hasStrayClose) {
    const anyPairedLater = unclosed.some((t) => hasLaterClosingContainerTag(tokens, idx + 1, t));
    if (!anyPairedLater) {
      const closingTags = [...unclosed]
        .reverse()
        .map((t) => `</${t}>`)
        .join('');
      const closedHtml = annotateInnerHtmlLines(`${html}${closingTags}`, line);
      return line ? `<div data-source-line="${line}">${closedHtml}</div>` : closedHtml;
    }
  }

  if (!line) return html;
  const annotatedHtml = annotateInnerHtmlLines(html, line);
  if (unclosed.length > 0 || hasStrayClose) {
    if (/^\s*<\//.test(annotatedHtml)) return annotatedHtml;
    return annotatedHtml.replace(/^(\s*<[a-zA-Z][\w:-]*)/, `$1 data-source-line="${line}"`);
  }
  return `<div data-source-line="${line}">${annotatedHtml}</div>`;
};

md.block.ruler.before('html_block', 'svg_html_block', (state, startLine, endLine, silent) => {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const first = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
  if (!/^<svg(?=[\s/>]|$)/i.test(first)) return false;
  const slice: string[] = [];
  for (let ln = startLine; ln < endLine; ln += 1) {
    slice.push(state.src.slice(state.bMarks[ln] + Math.min(state.tShift[ln], state.blkIndent), state.eMarks[ln]));
  }
  const relEnd = findHtmlBlockEnd(slice, 0);
  if (relEnd === null) return false;
  if (silent) return true;
  const nextLine = startLine + relEnd + 1;
  const tok = state.push('html_block', '', 0);
  tok.map = [startLine, nextLine];
  tok.content = `${slice.slice(0, relEnd + 1).join('\n')}\n`;
  state.line = nextLine;
  return true;
}, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

// Terminate a GFM pipe table when a subsequent line contains no pipe (`|`)
// character (#500 T08-9: prose line immediately following a table without an
// intervening blank line should render as a `<p>` paragraph, not be swallowed
// into `<tbody>`).
md.block.ruler.before(
  'table',
  'table_no_pipe_terminator',
  (state, startLine, _endLine, silent) => {
    if (!silent || (state.parentType as string) !== 'table') return false;
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    const lineText = state.src.slice(pos, max);
    return !lineText.includes('|');
  },
  { alt: ['blockquote'] },
);

// Custom core rule: detect GitHub-style task list items (a leading
// `[ ]` / `[x]` in the first inline child of a list item) and:
//   1. add a `task-list-item` class to the <li>
//   2. replace the `[ ] ` / `[x] ` text prefix with an <input type="checkbox">
//   3. attach `data-line="N"` (1-indexed source line) to the <li>
// We also tag the enclosing <ul>/<ol> with `contains-task-list` so
// integrators can strip bullet markers.
// #271 — short table cells don't wrap. The browser's table layout promises a
// column only its min-content width, which for Chinese is ONE character, so a
// short label beside a long column was squeezed until it read top to bottom
// ("定/时/任/务…"). A cell whose text is short — up to ~12 CJK characters or
// ~24 Latin ones — is kept on one line; longer cells wrap as before, so a
// wide table still fits its page.
const SHORT_CELL_WIDTH = 24;
function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += /[\u2E80-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
  return w;
}
md.core.ruler.after('inline', 'table_short_cells', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    if (tok.type !== 'td_open' && tok.type !== 'th_open') continue;
    const inline = tokens[i + 1];
    if (inline.type !== 'inline') continue;
    // Measure what is shown, not the markup: `**x**` is one character wide.
    const shown = (inline.children ?? [])
      .map((c) => (c.type === 'text' || c.type === 'code_inline' ? c.content : ''))
      .join('');
    if (shown && displayWidth(shown) <= SHORT_CELL_WIDTH) tok.attrJoin('class', 'cell-nowrap');
  }
});

md.core.ruler.after('inline', 'task_lists', (state) => {
  const tokens = state.tokens;
  const TASK_RE = /^\[([ xX])\][ \u00A0]/;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'list_item_open') continue;

    // The first content of a list item is typically:
    //   list_item_open -> paragraph_open -> inline -> paragraph_close -> ...
    // We want the `inline` token's first child to be a text token
    // starting with `[ ] ` or `[x] `.
    const paragraphOpen = tokens[i + 1];
    const inlineTok = tokens[i + 2];
    if (
      !paragraphOpen ||
      paragraphOpen.type !== 'paragraph_open' ||
      !inlineTok ||
      inlineTok.type !== 'inline' ||
      !inlineTok.children ||
      inlineTok.children.length === 0
    ) {
      continue;
    }
    const firstChild = inlineTok.children[0];
    if (firstChild.type !== 'text') continue;
    const m = TASK_RE.exec(firstChild.content);
    if (!m) continue;

    const checked = m[1] !== ' ';
    // Strip the `[ ] ` / `[x] ` prefix from the text token.
    firstChild.content = firstChild.content.slice(m[0].length);

    // Insert an html_inline checkbox at the start of the inline children.
    const checkboxToken = new state.Token('html_inline', '', 0);
    checkboxToken.content = `<input class="task-list-item-checkbox" type="checkbox"${
      checked ? ' checked=""' : ''
    } disabled=""> `;
    inlineTok.children.unshift(checkboxToken);

    // Tag the <li>.
    const existingClass = tok.attrGet('class');
    tok.attrSet(
      'class',
      existingClass ? `${existingClass} task-list-item` : 'task-list-item',
    );
    const line = resolveTokenSourceLine(tok.map, state.env);
    tok.attrSet('data-line', String(line));

    // Walk back to find the enclosing list token and tag it.
    for (let k = i - 1; k >= 0; k--) {
      const p = tokens[k];
      if (p.type === 'bullet_list_open' || p.type === 'ordered_list_open') {
        const cls = p.attrGet('class');
        if (!cls || !/\bcontains-task-list\b/.test(cls)) {
          p.attrSet(
            'class',
            cls ? `${cls} contains-task-list` : 'contains-task-list',
          );
        }
        break;
      }
      if (p.type === 'bullet_list_close' || p.type === 'ordered_list_close') {
        break;
      }
    }
  }
  return false;
});

// #653 — Fenced alert / callout container syntax (`:::alert-info [Title]`,
// `:::alert-warning`, `:::alert-danger`, `:::alert-success`, `:::note`,
// `:::tip`, `:::info`, `:::warning`, `:::danger`, `:::caution`, `:::important`).
// Renders using the same `.md-callout` classes as GitHub callouts so preview,
// live edit, and HTML/PDF export all style them consistently.
md.block.ruler.before('fence', 'alert_container', (state, startLine, endLine, silent) => {
  const startPos = state.bMarks[startLine] + state.tShift[startLine];
  const maxPos = state.eMarks[startLine];
  if (startPos + 3 > maxPos) return false;
  const firstLine = state.src.slice(startPos, maxPos).trim();
  const openMatch = /^:{3,}\s*(?:alert-)?(info|note|tip|success|important|warning|danger|caution)\b(.*)$/i.exec(
    firstLine,
  );
  if (!openMatch) return false;
  const fenceLen = /^(:{3,})/.exec(firstLine)![1].length;
  const rawKind = openMatch[1].toLowerCase();
  const customTitle = openMatch[2].trim();
  const kindMap: Record<string, string> = {
    info: 'note',
    note: 'note',
    tip: 'tip',
    success: 'tip',
    important: 'important',
    warning: 'warning',
    danger: 'caution',
    caution: 'caution',
  };
  const kind = kindMap[rawKind] || 'note';

  let nextLine = startLine + 1;
  let foundClose = false;
  const closeRe = new RegExp(`^:{${fenceLen},}\\s*$`);
  while (nextLine < endLine) {
    const pos = state.bMarks[nextLine] + state.tShift[nextLine];
    const max = state.eMarks[nextLine];
    if (closeRe.test(state.src.slice(pos, max).trim())) {
      foundClose = true;
      break;
    }
    nextLine += 1;
  }
  if (!foundClose) return false;
  if (silent) return true;

  const oldParent = state.parentType;
  const oldLineMax = state.lineMax;
  state.parentType = 'blockquote';
  state.lineMax = nextLine;

  const openToken = state.push('blockquote_open', 'blockquote', 1);
  openToken.markup = ':'.repeat(fenceLen);
  openToken.block = true;
  openToken.map = [startLine, nextLine + 1];
  openToken.attrJoin('class', `md-callout md-callout--${kind}`);
  openToken.attrSet('data-alert-kind', rawKind);

  if (customTitle) {
    openToken.attrJoin('class', 'md-callout--has-custom-title');
    const titleOpen = state.push('paragraph_open', 'p', 1);
    titleOpen.attrJoin('class', 'md-callout__custom-title');
    const titleInline = state.push('inline', '', 0);
    titleInline.content = customTitle;
    titleInline.children = [];
    state.push('paragraph_close', 'p', -1);
  }

  state.md.block.tokenize(state, startLine + 1, nextLine);

  const closeToken = state.push('blockquote_close', 'blockquote', -1);
  closeToken.markup = ':'.repeat(fenceLen);
  closeToken.block = true;

  state.parentType = oldParent;
  state.lineMax = oldLineMax;
  state.line = nextLine + 1;
  return true;
});

// GitHub-style callouts: a blockquote whose first line is `[!NOTE]` (or TIP /
// IMPORTANT / WARNING / CAUTION) renders as a tinted callout card with a
// label row — the syntax GitHub and Obsidian users expect to just work. The
// marker line is stripped; the label/icon comes from CSS (`.md-callout`) so
// every consumer of the rendered HTML (preview, live blocks, print overlay)
// styles it without extra plumbing. Unknown `[!TYPES]` are left as plain
// blockquote text on purpose.
md.core.ruler.after('inline', 'github_callouts', (state) => {
  const tokens = state.tokens;
  const CALLOUT_RE = /^\[!(NOTE|INFO|TIP|SUCCESS|IMPORTANT|WARNING|DANGER|CAUTION)\][ \t]*/i;
  const CALLOUT_KIND_MAP: Record<string, string> = {
    note: 'note',
    info: 'note',
    tip: 'tip',
    success: 'tip',
    important: 'important',
    warning: 'warning',
    danger: 'caution',
    caution: 'caution',
  };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'blockquote_open') continue;
    const pOpen = tokens[i + 1];
    const inline = tokens[i + 2];
    if (
      !pOpen ||
      pOpen.type !== 'paragraph_open' ||
      !inline ||
      inline.type !== 'inline' ||
      !inline.children ||
      inline.children.length === 0
    ) {
      continue;
    }
    const first = inline.children[0];
    if (first.type !== 'text') continue;
    const m = CALLOUT_RE.exec(first.content);
    if (!m) continue;
    const kind = CALLOUT_KIND_MAP[m[1].toLowerCase()] || 'note';
    tokens[i].attrJoin('class', `md-callout md-callout--${kind}`);
    first.content = first.content.slice(m[0].length);
    if (first.content === '') {
      // Marker sat alone on its line — drop the empty text node and the
      // line break that followed it so the body starts flush.
      const next = inline.children[1];
      inline.children.splice(0, next && (next.type === 'softbreak' || next.type === 'hardbreak') ? 2 : 1);
      // #836 — When a blank `>` line follows `> [!tip]`, stripping the marker leaves an
      // empty `<p></p>` before the real body paragraph. Drop that empty paragraph trio.
      const pClose = tokens[i + 3];
      if (
        inline.children.length === 0 &&
        pClose &&
        pClose.type === 'paragraph_close'
      ) {
        tokens.splice(i + 1, 3);
      }
    }
  }
});

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\w\-\u4e00-\u9fff]/g, '');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatFrontMatterDate(d: Date): string {
  if (Number.isNaN(d.getTime())) return String(d);
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('T', ' ').slice(0, 19);
}

function renderFrontMatterValueHtml(v: unknown): string {
  if (v === null || v === undefined) return '<span class="md-frontmatter-empty">—</span>';
  if (v instanceof Date) {
    return `<span class="md-frontmatter-date">${escapeHtml(formatFrontMatterDate(v))}</span>`;
  }
  if (typeof v === 'boolean') {
    return `<span class="md-frontmatter-bool md-frontmatter-bool--${v ? 'true' : 'false'}">${v ? '✓ true' : '✕ false'}</span>`;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return '<span class="md-frontmatter-empty">[]</span>';
    const chips = v
      .map((item) => {
        const text =
          item instanceof Date
            ? formatFrontMatterDate(item)
            : typeof item === 'object' && item !== null
              ? JSON.stringify(item)
              : String(item ?? '');
        return `<span class="md-frontmatter-chip">${escapeHtml(text)}</span>`;
      })
      .join('');
    return `<span class="md-frontmatter-chips">${chips}</span>`;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const safe = escapeHtml(trimmed);
      return `<a class="md-frontmatter-link" href="${safe}" target="_blank" rel="noopener noreferrer">${safe}</a>`;
    }
    return escapeHtml(v);
  }
  if (typeof v === 'object') {
    return `<code>${escapeHtml(JSON.stringify(v))}</code>`;
  }
  return escapeHtml(String(v));
}

function renderFrontMatterHtml(raw: string): string {
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch {
    return `<pre class="md-frontmatter md-frontmatter--raw">${escapeHtml(
      raw,
    )}</pre>`;
  }
  if (
    parsed === null ||
    parsed === undefined ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  ) {
    // Not a key/value map — fall back to raw display.
    return `<pre class="md-frontmatter md-frontmatter--raw">${escapeHtml(
      raw,
    )}</pre>`;
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    return `<pre class="md-frontmatter md-frontmatter--raw">${escapeHtml(
      raw,
    )}</pre>`;
  }
  const rows = entries
    .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${renderFrontMatterValueHtml(v)}</dd>`)
    .join('');
  return `<details class="md-frontmatter" open><summary class="md-frontmatter__summary">YAML <span class="md-frontmatter__count">${entries.length}</span></summary><dl>${rows}</dl></details>`;
}

// Tags that markdown-it will treat as HTML blocks when they start at column 0
// AND are surrounded by blank lines. mineru / many AI-PDF-to-Markdown tools
// emit `<table>...</table>` indented 4 spaces or wedged between text lines
// without blank-line separators, which makes markdown-it treat the chunk as
// a code block (4-space indent) or escape it as inline HTML inside a
// paragraph. The preprocessor pulls these tags back to column 0 and inserts
// blank lines around them so the HTML-block rule fires. See issue #71.
const HTML_BLOCK_PASSTHROUGH_TAGS = [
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
];
const HTML_BLOCK_RE = new RegExp(
  `^([ \\t]*)(<(?:${HTML_BLOCK_PASSTHROUGH_TAGS.join('|')})\\b[\\s\\S]*?</(?:${HTML_BLOCK_PASSTHROUGH_TAGS.join('|')})>)[ \\t]*$`,
  'gmi',
);

/** Preprocess: ensure block-level HTML elements (like `<table>` emitted by
 *  mineru) are at column 0 with blank lines around them so markdown-it parses
 *  them as HTML blocks rather than indented code or inline HTML inside a
 *  paragraph. Skipped inside fenced code blocks so we don't mangle code
 *  examples.
 */
function unwrapInlineHtmlBlocksWithMap(
  source: string,
  inMap: number[],
): { text: string; lineMap: number[] } {
  const FENCE_RE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g;
  const segments: { text: string; startIdx: number; isFence: boolean }[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FENCE_RE.exec(source)) !== null) {
    if (m.index > lastIndex) {
      segments.push({ text: source.slice(lastIndex, m.index), startIdx: lastIndex, isFence: false });
    }
    segments.push({ text: m[0], startIdx: m.index, isFence: true });
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < source.length) {
    segments.push({ text: source.slice(lastIndex), startIdx: lastIndex, isFence: false });
  }

  // Precompute 0-based line number at every newline boundary of `source`.
  const lineStarts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const origLineIndexAt = (charOffset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= charOffset) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };
  const mappedLine = (origIdx: number): number =>
    inMap[Math.max(0, Math.min(origIdx, inMap.length - 1))] ?? origIdx + 1;

  let outText = '';
  const outMap: number[] = [mappedLine(0)];
  const appendChunk = (chunk: string, mapForLine: (lineOffsetInChunk: number) => number) => {
    if (!chunk) return;
    let lineOffset = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk.charCodeAt(i) === 10) {
        lineOffset += 1;
        outMap.push(mapForLine(lineOffset));
      }
    }
    outText += chunk;
  };

  for (const seg of segments) {
    if (seg.isFence) {
      const baseLine = origLineIndexAt(seg.startIdx);
      appendChunk(seg.text, (off) => mappedLine(baseLine + off));
      continue;
    }
    let cursor = 0;
    HTML_BLOCK_RE.lastIndex = 0;
    let hm: RegExpExecArray | null;
    while ((hm = HTML_BLOCK_RE.exec(seg.text)) !== null) {
      if (hm.index > cursor) {
        const chunk = seg.text.slice(cursor, hm.index);
        const baseLine = origLineIndexAt(seg.startIdx + cursor);
        appendChunk(chunk, (off) => mappedLine(baseLine + off));
      }
      const matchGlobalStart = seg.startIdx + hm.index;
      const matchStartLine = origLineIndexAt(matchGlobalStart);
      const htmlRaw: string = hm[2];
      const htmlLines = htmlRaw.split('\n');
      const matchEndLine = matchStartLine + htmlLines.length - 1;

      // #864 — Only insert a synthetic blank line before/after when one is NOT
      // already present, and keep `outMap` pinned to the true original line numbers!
      const beforeInSource = source.slice(0, matchGlobalStart);
      const afterInSource = source.slice(matchGlobalStart + hm[0].length);
      const hasBlankBefore =
        beforeInSource.length === 0 || /(?:^|\n)[ \t]*\n$/.test(beforeInSource);
      const hasBlankAfter =
        afterInSource.length === 0 || /^\n[ \t]*(?:\n|$)/.test(afterInSource);

      if (!hasBlankBefore) {
        const needsTwo = !beforeInSource.endsWith('\n');
        appendChunk(needsTwo ? '\n\n' : '\n', () => mappedLine(matchStartLine));
      }

      if (/^<details\b/i.test(htmlRaw)) {
        // Preserve per-line mapping even if `<details>` inserts blank lines around an inner pipe table.
        const expandedLines: string[] = [];
        const expandedMap: number[] = [];
        for (let k = 0; k < htmlLines.length; k++) {
          const curLn = htmlLines[k];
          const nextLn = k + 1 < htmlLines.length ? htmlLines[k + 1] : '';
          const nextNextLn = k + 2 < htmlLines.length ? htmlLines[k + 2] : '';
          const origLnNum = mappedLine(matchStartLine + k);
          expandedLines.push(curLn);
          expandedMap.push(origLnNum);
          if (
            /<\/summary>[ \t]*$/i.test(curLn) &&
            /^[ \t]*\|/.test(nextLn) &&
            /^[ \t]*\|?[\s:|-]+\|/.test(nextNextLn)
          ) {
            expandedLines.push('');
            expandedMap.push(origLnNum);
          } else if (/^[ \t]*\|/.test(curLn) && /^[ \t]*<\/details>/i.test(nextLn)) {
            expandedLines.push('');
            expandedMap.push(origLnNum);
          }
        }
        outMap[outMap.length - 1] = expandedMap[0];
        appendChunk(expandedLines.join('\n'), (off) => expandedMap[Math.min(off, expandedMap.length - 1)]);
      } else {
        outMap[outMap.length - 1] = mappedLine(matchStartLine);
        appendChunk(htmlRaw, (off) => mappedLine(matchStartLine + off));
      }

      if (!hasBlankAfter) {
        const needsTwo = !afterInSource.startsWith('\n');
        appendChunk(needsTwo ? '\n\n' : '\n', () => mappedLine(matchEndLine));
      }

      cursor = hm.index + hm[0].length;
    }
    if (cursor < seg.text.length) {
      const tail = seg.text.slice(cursor);
      const baseLine = origLineIndexAt(seg.startIdx + cursor);
      outMap[outMap.length - 1] = mappedLine(baseLine);
      appendChunk(tail, (off) => mappedLine(baseLine + off));
    }
  }

  return { text: outText, lineMap: outMap };
}

export function unwrapInlineHtmlBlocks(source: string): string {
  const lineCount = source.split('\n').length;
  const identity = Array.from({ length: lineCount }, (_, idx) => idx + 1);
  return unwrapInlineHtmlBlocksWithMap(source, identity).text;
}

// ---- Malformed table-delimiter normalization ------------------------------
// GFM (and markdown-it) require the delimiter row (the `|---|---|` line under
// the header) to have EXACTLY the same number of cells as the header row. If
// it doesn't — one cell too many or too few — markdown-it rejects the *entire*
// block and renders it as a plain paragraph, so the whole table collapses into
// literal `| … |` text in the preview. AI/LLM exports and PDF-to-Markdown tools
// frequently emit a stray extra `|---|` cell in the delimiter row (e.g. a
// 3-column header with a 4-cell delimiter), which silently breaks the table.
// Typora/Obsidian tolerate this; we do too — same philosophy as the list-indent
// and inline-HTML-block fixups above.
const TABLE_DELIM_CELL_RE = /^\s*:?-+:?\s*$/;

/** Split a table row on unescaped `|` (a `\|` is a literal pipe in a cell). */
function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) {
      cur += c + line[i + 1];
      i++;
      continue;
    }
    if (c === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur);
  return cells;
}

/** Cell count as markdown-it sees it: split on `|`, drop the empty leading /
 *  trailing cells produced by an outer `| … |` border. Also strips leading
 *  `>` blockquote markers and list item markers (`- `, `* `, `+ `, `1. `) so
 *  tables inside blockquotes or nested lists (#911) are normalized properly. */
function tableRowCells(line: string): string[] {
  const stripped = line
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '')
    .trim();
  const cells = splitTableRow(stripped);
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells;
}

function isTableDelimiterRow(line: string): boolean {
  const cells = tableRowCells(line);
  if (cells.length === 0) return false;
  // Tolerate empty cells (AI exports emit `| --- |  | --- |`); markdown-it
  // rejects those outright, but as long as there's at least one real `---`
  // cell and no cell holds actual content, it's a mangled delimiter row we
  // can repair. Requiring ≥1 real cell keeps an all-empty `|  |  |` — which
  // is a data row, not a delimiter — from being misclassified.
  let hasRealCell = false;
  for (const c of cells) {
    if (c.trim() === '') continue;
    if (!TABLE_DELIM_CELL_RE.test(c)) return false;
    hasRealCell = true;
  }
  return hasRealCell;
}

/** Rebuild one delimiter cell, preserving its alignment colons. */
function normalizeDelimiterCell(raw: string | undefined): string {
  const t = (raw ?? '').trim();
  const left = t.startsWith(':');
  const right = t.endsWith(':');
  if (left && right) return ':---:';
  if (right) return '---:';
  if (left) return ':---';
  return '---';
}

/** When a delimiter row is malformed — its cell count differs from the header,
 *  or it contains an empty cell markdown-it rejects — rewrite it to exactly the
 *  header's column count, padding missing cells with `---`, dropping surplus
 *  ones, and keeping each surviving cell's alignment. Fenced code is skipped so
 *  `| a | b |` samples inside ``` blocks are left untouched. */
function normalizeTableDelimiters(source: string): string {
  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  const fenceRe = /^(\s*(?:>\s*)*)(```+|~~~+)/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceChar = fm[2][0];
        out.push(line);
        continue;
      }
      if (fm[2][0] === fenceChar) {
        inFence = false;
        out.push(line);
        continue;
      }
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const next = lines[i + 1];
    const headerLooksTabular = line.includes('|') && line.trim() !== '';
    if (
      headerLooksTabular &&
      next !== undefined &&
      next.includes('|') &&
      isTableDelimiterRow(next)
    ) {
      const headerCells = tableRowCells(line);
      const delimCells = tableRowCells(next);
      // Repair when the delimiter's column count differs from the header, OR
      // when it has an empty cell markdown-it would choke on. A count-matched,
      // fully-valid delimiter is left byte-for-byte untouched.
      const needsRepair =
        delimCells.length !== headerCells.length ||
        delimCells.some((c) => c.trim() === '');
      if (headerCells.length >= 1 && needsRepair) {
        const fixed: string[] = [];
        for (let k = 0; k < headerCells.length; k++) {
          fixed.push(normalizeDelimiterCell(delimCells[k]));
        }
        const prefix = (next.match(/^\s*(?:>\s*)*/) as RegExpMatchArray)[0];
        out.push(line); // header unchanged
        out.push(`${prefix}| ${fixed.join(' | ')} |`); // corrected delimiter
        i++; // skip the original malformed delimiter
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * #132 — re-indent nested list items to consistent 2-space steps.
 *
 * CommonMark turns content indented ≥4 spaces past its list item's content
 * column into an *indented code block*. So a sub-list a user typed with a Tab
 * (8 columns) under a 2-space parent silently renders as a code block with the
 * `*`/`**` markers shown literally. Typora / Obsidian re-indent instead of
 * punishing the typo; we do the same before parsing. We walk the document,
 * derive each marker's nesting depth from the sequence of indents seen so far,
 * and rewrite its leading whitespace to depth*2 spaces; continuation lines of
 * an item shift by the same delta. Fenced code and genuine top-level indented
 * code blocks (no enclosing list) are left untouched.
 */
function normalizeListIndent(source: string): string {
  const expand = (ws: string): number => {
    let n = 0;
    for (const c of ws) n += c === '\t' ? 4 - (n % 4) : 1;
    return n;
  };
  const lines = source.split('\n');
  const out: string[] = [];
  // #213 — track each level's `markerWidth` (marker glyph + trailing spaces)
  // so a nested item re-indents under its PARENT's content column instead of a
  // fixed 2-space step. Ordered markers are 3+ chars wide (`1. `, `10. `), and
  // CommonMark only nests a child when it's indented by at least the parent
  // marker width — the old flat +2 left ordered sublists under-indented, so
  // markdown-it flattened them into siblings.
  const stack: { orig: number; norm: number; markerWidth: number }[] = [];
  let inFence = false;
  let fenceChar = '';
  let curDelta = 0;
  let curOrig = -1;
  let sawBlankLine = false;
  const markRe = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
  const noSpaceOrderedRe = /^([ \t]*)(\d{1,3}[.)])([^\s\d.)].*)$/;
  const cjkLeadRe = /^[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef“”‘’（【《「『]/;
  const fenceRe = /^([ \t]*)(```+|~~~+)/;
  const blockBreakRe = /^(?:#{1,6}(?:[ \t]|$)|>|(?:[-*_][ \t]*){3,}$)/;
  const hasAdjacentListLine = (idx: number): boolean => {
    for (let j = idx + 1; j < lines.length; j++) {
      const next = lines[j];
      if (fenceRe.test(next)) return false;
      if (next.trim() === '') continue;
      return markRe.test(next) || noSpaceOrderedRe.test(next);
    }
    return false;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceChar = fm[2][0];
        out.push(line);
        continue;
      }
      if (fm[2][0] === fenceChar) {
        inFence = false;
        out.push(line);
        continue;
      }
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    let m = markRe.exec(line);
    if (!m) {
      const ns = noSpaceOrderedRe.exec(line);
      if (
        ns &&
        !line.includes('|') &&
        (cjkLeadRe.test(ns[3]) || stack.length > 0 || hasAdjacentListLine(i))
      ) {
        m = [line, ns[1], ns[2], ' ', ns[3]] as unknown as RegExpExecArray;
      }
    }
    if (m) {
      const orig = expand(m[1]);
      // Content column = marker glyph + its trailing spaces. A child list must
      // clear this to nest (CommonMark), so we re-indent children to exactly it.
      const markerWidth = m[2].length + m[3].length;
      while (stack.length && orig < stack[stack.length - 1].orig) stack.pop();
      const top = stack[stack.length - 1];
      let norm: number;
      if (top && orig === top.orig) {
        norm = top.norm;
        // Siblings can differ in marker width (`9.` → `10.`); keep this item's
        // width for ITS children.
        top.markerWidth = markerWidth;
      } else if (top && orig > top.orig) {
        norm = top.norm + top.markerWidth;
        stack.push({ orig, norm, markerWidth });
      } else {
        norm = 0;
        stack.length = 0;
        stack.push({ orig, norm, markerWidth });
      }
      curDelta = norm - orig;
      curOrig = orig;
      sawBlankLine = false;
      out.push(' '.repeat(norm) + m[2] + m[3] + m[4]);
    } else if (line.replace(/^[ \t]+|[ \t]+$/g, '') === '') {
      sawBlankLine = true;
      out.push(line);
    } else {
      const leadWs = (line.match(/^[ \t]*/) as RegExpMatchArray)[0];
      const lead = expand(leadWs);
      const trimmed = line.slice(leadWs.length);
      const isBlockBreak = blockBreakRe.test(trimmed);
      const next = lines[i + 1];
      const isTableStart =
        line.includes('|') &&
        !isTableDelimiterRow(line) &&
        next !== undefined &&
        next.includes('|') &&
        isTableDelimiterRow(next);
      // #793 — A blank line followed by a line at or left of a list marker's
      // column (e.g. a top-level heading, paragraph, or column-0 table after a
      // `10. ...` ordered list) terminates that list level; otherwise
      // `top.norm + top.markerWidth` (4+ spaces for `10. `) would re-indent a
      // top-level table into an indented code block in Split/Preview mode.
      // Same for block-level breakers (headings, HRs, blockquotes) or a
      // column-0 table sitting at `lead <= curOrig`.
      if (sawBlankLine || isBlockBreak || isTableStart) {
        while (stack.length && lead <= stack[stack.length - 1].orig) {
          stack.pop();
        }
        if (stack.length) {
          const top = stack[stack.length - 1];
          curOrig = top.orig;
          curDelta = top.norm - top.orig;
        } else {
          curOrig = -1;
          curDelta = 0;
        }
      }
      sawBlankLine = false;
      if (stack.length && curOrig >= 0 && lead >= curOrig) {
        const top = stack[stack.length - 1];
        if (top && isTableStart && lead > curOrig) {
          const tableIndent = ' '.repeat(top.norm + top.markerWidth);
          while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
            out.push(tableIndent + lines[i].trimStart());
            i++;
          }
          i--;
          continue;
        }
        out.push(' '.repeat(Math.max(0, lead + curDelta)) + trimmed);
      } else {
        stack.length = 0;
        curDelta = 0;
        curOrig = -1;
        if (lead >= 4 && isTableStart) {
          while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
            out.push(lines[i].trimStart());
            i++;
          }
          i--;
          continue;
        }
        out.push(line);
      }
    }
  }
  return out.join('\n');
}

/** #141 — flip the global soft-newline behavior (preview, exports, live
 *  editor all share the `md` singleton). Called by the settings store sync. */
export function setMarkdownHardBreaks(on: boolean): void {
  md.set({ breaks: on });
}

// #216 — `typographer: true` also enables markdown-it's `smartquotes` rule,
// which rewrites straight quotes to curly ones (' → U+2019). Fonts that
// resolve U+2019 through a CJK fallback draw it fullwidth, so "test's"
// renders as "test'　s" — reported as "extra space after the apostrophe",
// and the preview stops matching the typed source. Curly quotes are opt-in
// now (settings.smartQuotes); the rest of typographer ((c) → ©, --- → —,
// ellipsis) is unaffected.
md.disable('smartquotes');

/** #216 — toggle curly-quote substitution; synced from the settings store. */
export function setMarkdownSmartQuotes(on: boolean): void {
  if (on) md.enable('smartquotes');
  else md.disable('smartquotes');
}

// ---- Numbered-section auto-headings (opt-in setting) ----------------------
// Chinese reports / 公文 often write section numbers as plain text —
// `6.2 出口许可证管理目录` — with no `#`, so neither markdown-it nor Typora
// treat them as headings (a heading needs `#` + space; a bare number is just
// text). When the `markdownAutoNumberHeadings` setting is on we promote such
// lines to headings whose level tracks the numbering depth (`6.2` → h2,
// `6.2.1` → h3). Default OFF because auto-promotion is inherently heuristic
// (a line like `3.14 是圆周率` starts with a decimal too), so the user opts in.
let autoNumberHeadings = false;

/** Sync the numbered-heading toggle from the settings store. */
export function setMarkdownAutoNumberHeadings(on: boolean): void {
  autoNumberHeadings = on;
}

// Require ≥2 dot-joined numeric segments (`6.2`, `6.2.1`) so single-number
// sentences ("6 个要点") and ordered-list markers (`1.`) are never touched.
const NUMBERED_HEADING_RE = /^(\d+(?:\.\d+)+)\.?[ \t]+(\S.*?)\s*$/;
// Lines whose text ends in sentence punctuation are prose that merely opens
// with a decimal, not a section title — leave them alone.
const SENTENCE_END_RE = /[。．.！？!?，,；;、]$/;

function numberedSectionHeadings(source: string): string {
  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (const line of lines) {
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceChar = fm[2][0];
        out.push(line);
        continue;
      }
      if (fm[2][0] === fenceChar) {
        inFence = false;
        out.push(line);
        continue;
      }
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const m = NUMBERED_HEADING_RE.exec(line);
    if (m && !SENTENCE_END_RE.test(m[2])) {
      const depth = Math.min(6, m[1].split('.').length);
      out.push(`${'#'.repeat(depth)} ${m[1]} ${m[2]}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * #433 — DeepSeek / ChatGPT and standard LaTeX documents often delimit display
 * math with `\[ ... \]` and inline math with `\( ... \)`. `@vscode/markdown-it-katex`
 * only parses `$$ ... $$` and `$ ... $`, and markdown-it's escape rule otherwise
 * strips `\[` / `\(` down to literal `[` / `(`, leaving raw LaTeX source on
 * screen. Normalize `\[ ... \]` → `$$ ... $$` and `\( ... \)` → `$ ... $`
 * outside fenced code blocks, indented code blocks, and inline code backtick
 * spans, before equation numbering (`numberEquations`) and markdown-it rendering.
 */
function replaceInlineLatexOnLine(line: string): string {
  if (!line.includes('\\(') && !line.includes('\\[') && !line.includes('$')) return line;
  const n = line.length;
  const code = new Array<boolean>(n).fill(false);
  for (let p = 0; p < n; ) {
    if (line[p] === '`') {
      let len = 1;
      while (p + len < n && line[p + len] === '`') len++;
      let q = p + len;
      let closed = -1;
      while (q < n) {
        if (line[q] === '`') {
          let len2 = 1;
          while (q + len2 < n && line[q + len2] === '`') len2++;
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
        for (let k = p; k < closed; k++) code[k] = true;
        p = closed;
      } else {
        p += len;
      }
    } else {
      p++;
    }
  }

  // Mask out inline code, URLs, Markdown link/image destinations, and HTML tags
  // so `$` inside URLs (`?$select=id&$top=10`), image paths (`foo$1$bar.png`),
  // or HTML attributes never gets `\u200B` injected.
  const maskSpan = (from: number, to: number) => {
    for (let k = Math.max(0, from); k < Math.min(n, to); k++) code[k] = true;
  };
  for (const m of line.matchAll(/https?:\/\/[^\s<>()]+/gi)) {
    if (m.index !== undefined) maskSpan(m.index, m.index + m[0].length);
  }
  for (const m of line.matchAll(/\]\(\s*(?:<[^>\r\n]+>|(?:[^()\r\n]|\([^()\r\n]*\))+?)\s*\)/g)) {
    if (m.index !== undefined) maskSpan(m.index, m.index + m[0].length);
  }
  for (const m of line.matchAll(/<[a-zA-Z/!][^>\r\n]*>/g)) {
    if (m.index !== undefined) maskSpan(m.index, m.index + m[0].length);
  }

  let out = '';
  let i = 0;
  while (i < n) {
    // Consume non-math backslash escape pairs (`\\`, `\$`, etc.) so `\\$x$` and
    // `\\\[x\]` are recognized as unescaped openers while `\$` stays escaped.
    if (!code[i] && line[i] === '\\' && line[i + 1] !== '(' && line[i + 1] !== '[') {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (
      !code[i] &&
      line[i] === '\\' &&
      (line[i + 1] === '(' || line[i + 1] === '[')
    ) {
      const isDisplay = line[i + 1] === '[';
      const closeChar = isDisplay ? ']' : ')';
      let j = i + 2;
      let close = -1;
      while (j < n - 1) {
        if (!code[j] && line[j] === '\\' && line[j + 1] === closeChar) {
          // Ensure the backslash isn't itself escaped (`\\)`).
          let bs = 0;
          let k = j;
          while (k >= i + 2 && line[k] === '\\') {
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
        // #1025 — Escaped Markdown link syntax `\[label\](url)` is non-math
        // escaped text, not LaTeX display math `\[...\]`. Leave it verbatim so
        // markdown-it unescapes it as `[label](url)` instead of converting to
        // `$$label$$(url)`.
        if (isDisplay && isEscapedLinkContinuation(line, close + 2)) {
          out += line.slice(i, close + 2);
          i = close + 2;
          continue;
        }
        const inner = line.slice(i + 2, close).trim();
        if (inner) {
          const delim = isDisplay ? '$$' : '$';
          const prevChar = out.length > 0 ? out[out.length - 1] : '';
          const nextChar = close + 2 < n ? line[close + 2] : '';
          const leadSpace = !isDisplay && prevChar && /[\w\d]/.test(prevChar) ? '\u200B' : '';
          const trailSpace = !isDisplay && nextChar && /[\w\d]/.test(nextChar) ? '\u200B' : '';
          out += `${leadSpace}${delim}${inner}${delim}${trailSpace}`;
          i = close + 2;
          continue;
        }
      }
    }
    // Skip `$$` (and 3+ `$`) runs completely so neither the 2nd nor 3rd `$` is
    // mis-paired with the opening `$` of a subsequent inline formula.
    if (!code[i] && line[i] === '$' && line[i + 1] === '$') {
      while (i < n && !code[i] && line[i] === '$') {
        out += '$';
        i++;
      }
      continue;
    }
    // Native inline `$...$` immediately adjacent to an ASCII word/digit char
    // (e.g. `4.1.1$n$次方根`, `第1$k$项`): `@vscode/markdown-it-katex` rejects
    // `$` when `prevChar` or `nextChar` matches `[\w\d]`. Insert a zero-width
    // space boundary (`\u200B`) only around genuine non-space-padded math spans,
    // and always consume the full `$...$` span so its closing `$` never pairs
    // with the next formula's opening `$`.
    if (!code[i] && line[i] === '$' && line[i + 1] !== '$') {
      let j = i + 1;
      let close = -1;
      while (j < n) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === '$' && !code[j]) {
          close = j;
          break;
        }
        j++;
      }
      if (close > i + 1) {
        const inner = line.slice(i + 1, close);
        const trimmed = inner.trim();
        const hasEdgeSpace = /^\s|\s$/.test(inner);
        const looksCurrency = /^\d[\d,.]*(?:\s|$)/.test(trimmed) && !/[=<>+\-*/^_\\{}]/.test(trimmed);
        const prevChar = out.length > 0 ? out[out.length - 1] : '';
        const nextChar = close + 1 < n ? line[close + 1] : '';
        if (
          trimmed &&
          !hasEdgeSpace &&
          !looksCurrency &&
          !(nextChar && /\d/.test(nextChar) && /^\d/.test(trimmed))
        ) {
          const lead = prevChar && /[\w\d]/.test(prevChar) ? '\u200B' : '';
          const trail = nextChar && /[\w\d]/.test(nextChar) ? '\u200B' : '';
          out += `${lead}$${inner}$${trail}`;
          i = close + 1;
          continue;
        }
      }
    }
    out += line[i];
    i++;
  }
  return out;
}

function hasUnescapedOpenBracket(text: string): boolean {
  for (let i = 0; i < text.length - 1; i++) {
    if (text.charCodeAt(i) === 0x5c /* \ */) {
      if (text.charCodeAt(i + 1) === 0x5b /* [ */) {
        return true;
      }
      i++;
    }
  }
  return false;
}

function hasUnescapedDollar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x5c /* \ */) {
      i++;
      continue;
    }
    if (text.charCodeAt(i) === 0x24 /* $ */) {
      return true;
    }
  }
  return false;
}

/**
 * Use markdown-it's own block parser (no inline parsing, no KaTeX, no hljs) to
 * identify every line belonging to a fenced code block, indented code block,
 * YAML front matter, or `$$` display-math block so `normalizeLatexDelimitersWithMap`
 * matches markdown-it's exact CommonMark container rules (lists, blockquotes,
 * footnotes, tables, setext headings, reference definitions, HTML blocks, etc.).
 */
export const CODE_LINE_NONE = 0;
export const CODE_LINE_FENCE_OPEN = 1;
export const CODE_LINE_FENCE_BODY = 2;
export const CODE_LINE_INDENTED = 3;

function parseLatexBlockTokens(
  source: string,
  lines: string[],
): {
  tokens: any[];
  nextCloseBracket: Int32Array;
  nextBarrier: Int32Array;
  rejectedBlockOpens: Uint8Array;
} {
  const lineCount = lines.length;
  const nextCloseBracket = new Int32Array(lineCount);
  const nextBarrier = new Int32Array(lineCount);
  const rejectedBlockOpens = new Uint8Array(lineCount);
  nextCloseBracket.fill(-1);
  nextBarrier.fill(lineCount);

  const hasOpenBracket = source.includes('\\[');
  let hasMultiOpenCandidate = false;
  let hasCloseCandidate = false;
  if (hasOpenBracket && source.includes('\\]')) {
    for (let k = 0; k < lineCount; k++) {
      const raw = lines[k];
      if (!hasMultiOpenCandidate && raw.includes('\\[') && !raw.includes('`')) {
        if (classifyDisplayMathLine(raw.trim(), true) === 'open') {
          hasMultiOpenCandidate = true;
        }
      }
      if (!hasCloseCandidate && raw.includes('\\]') && !hasUnescapedOpenBracket(raw)) {
        if (endsWithUnescapedCloseBracket(raw.trim())) {
          hasCloseCandidate = true;
        }
      }
      if (hasMultiOpenCandidate && hasCloseCandidate) break;
    }
  }

  const scanSrc = source.includes('\r\n') ? source.replace(/\r\n/g, '\n') : source;
  const savedFrontMatter = lastFrontMatterRaw;
  let tokens: any[] = [];
  try {
    // Pass 1: parse CommonMark block structure with single-line `\[...\]`
    // recognized as `math_block`, without speculative multi-line `\[...\]`
    // spanning. This accurately identifies every indented code block, fenced
    // code block (including inside blockquotes and lists), YAML front matter,
    // HTML block, callout/footnote/container boundary, and display-math block
    // before deciding where multi-line `\[` blocks may close.
    md.block.parse(
      scanSrc,
      md,
      hasOpenBracket ? { solomdBracketMathScan: 'single' } : {},
      tokens,
    );

    if (hasMultiOpenCandidate && hasCloseCandidate) {
      const noCloseLines = new Uint8Array(lineCount);
      const barrierLines = new Uint8Array(lineCount);
      let markNextFootnote = false;
      for (const tok of tokens) {
        if (tok.type === 'footnote_reference_open') {
          markNextFootnote = true;
          continue;
        }
        if (!tok.map) continue;
        const from = Math.max(0, tok.map[0]);
        const to = Math.min(lineCount, tok.map[1]);
        if (markNextFootnote) {
          markNextFootnote = false;
          let fnLine = from;
          if (!/^[ \t]{0,3}\[\^/.test(lines[fnLine])) {
            let probe = from - 1;
            while (probe > 0 && lines[probe].trim() === '') probe--;
            if (probe >= 0 && /^[ \t]{0,3}\[\^/.test(lines[probe])) {
              fnLine = probe;
            }
          }
          if (/^[ \t]{0,3}\[\^/.test(lines[fnLine])) {
            barrierLines[fnLine] = 1;
            noCloseLines[fnLine] = 1;
          }
        }
        if (tok.type === 'code_block') {
          for (let ln = from; ln < to; ln++) {
            noCloseLines[ln] = 1;
            const raw = lines[ln];
            if (
              raw.includes('\\(') ||
              (raw.includes('$') && hasUnescapedDollar(raw)) ||
              (raw.includes('\\]') && findUnescapedCloseBrackets(raw).length > 0)
            ) {
              barrierLines[ln] = 1;
            }
          }
          continue;
        }
        if (
          tok.type === 'fence' ||
          tok.type === 'front_matter' ||
          tok.type === 'math_block' ||
          tok.type === 'html_block'
        ) {
          for (let ln = from; ln < to; ln++) {
            noCloseLines[ln] = 1;
            barrierLines[ln] = 1;
          }
          continue;
        }
        if (tok.type === 'blockquote_open' && tok.markup.startsWith(':::')) {
          barrierLines[from] = 1;
          noCloseLines[from] = 1;
          if (to - 1 > from) {
            barrierLines[to - 1] = 1;
            noCloseLines[to - 1] = 1;
          }
          continue;
        }
        if (
          (tok.type === 'blockquote_open' && tok.markup === '>') ||
          tok.type === 'bullet_list_open' ||
          tok.type === 'ordered_list_open' ||
          tok.type === 'list_item_open'
        ) {
          if (from > 0 && lines[from - 1].trim() === '') {
            barrierLines[from] = 1;
            noCloseLines[from] = 1;
          }
        }
      }

      let lastClose = -1;
      let lastBarrier = lineCount;
      let hasPairedMultiOpen = false;
      for (let k = lineCount - 1; k >= 0; k--) {
        nextCloseBracket[k] = lastClose;
        nextBarrier[k] = lastBarrier;
        if (barrierLines[k]) {
          lastBarrier = k;
          continue;
        }
        const raw = lines[k];
        if (raw.includes('\\[') && hasUnescapedOpenBracket(raw)) {
          if (
            !noCloseLines[k] &&
            !hasPairedMultiOpen &&
            !raw.includes('`') &&
            lastClose > k &&
            lastBarrier > lastClose &&
            classifyDisplayMathLine(raw.trim(), true) === 'open'
          ) {
            hasPairedMultiOpen = true;
          }
          lastBarrier = k;
          continue;
        }
        if (noCloseLines[k]) {
          continue;
        }
        if (
          raw.includes('\\]') &&
          endsWithUnescapedCloseBracket(raw.trim()) &&
          !/^[ \t]*>(?:[ \t]*>)*[ \t]*\\\]\s*$/.test(raw)
        ) {
          lastClose = k;
        }
      }

      if (hasPairedMultiOpen) {
        tokens = [];
        md.block.parse(
          scanSrc,
          md,
          {
            solomdBracketMathScan: 'full',
            solomdNextCloseBracket: nextCloseBracket,
            solomdNextBarrier: nextBarrier,
            solomdRejectedOpens: rejectedBlockOpens,
            solomdFailedOutdentStop: -1,
            solomdFailedOutdentIndent: -1,
            solomdFailedOutdentTarget: -1,
          },
          tokens,
        );
      }
    }
  } finally {
    lastFrontMatterRaw = savedFrontMatter;
  }
  return { tokens, nextCloseBracket, nextBarrier, rejectedBlockOpens };
}

const NON_TABLE_PREFIX_RE = /^[ \t]*(?:>|[-+*][ \t]|\d+[.)][ \t]|#{1,6}[ \t]|`{3,}|~{3,})/;

function isIndentedTableHeader(
  lines: readonly string[],
  ln: number,
  limit: number,
): boolean {
  if (ln + 1 >= limit) return false;
  const lineText = lines[ln];
  const nextText = lines[ln + 1];
  return (
    !NON_TABLE_PREFIX_RE.test(lineText) &&
    lineText.includes('|') &&
    !isTableDelimiterRow(lineText) &&
    nextText.includes('|') &&
    isTableDelimiterRow(nextText)
  );
}

/**
 * #1023 — Per-line code-block classification powered by markdown-it's CommonMark
 * block parser (no inline parsing, no KaTeX, no hljs), matching Preview mode's
 * exact container rules (lists, blockquotes, paragraphs, footnotes, frontmatter,
 * display math, and SoloMD's 4-space indented pipe-table exception #793):
 *   - `CODE_LINE_NONE` (0): normal Markdown line
 *   - `CODE_LINE_FENCE_OPEN` (1): opening line of a fenced code block
 *   - `CODE_LINE_FENCE_BODY` (2): body / closing line of a fenced code block
 *   - `CODE_LINE_INDENTED` (3): line inside an indented code block (all lines)
 */
export function scanMarkdownCodeLines(source: string): Uint8Array {
  const scanSrc = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  const lines = scanSrc.split('\n');
  const lineCount = lines.length;
  const out = new Uint8Array(lineCount);
  if (
    !scanSrc ||
    (!scanSrc.includes('```') &&
      !scanSrc.includes('~~~') &&
      !scanSrc.includes('    ') &&
      !scanSrc.includes('\t'))
  ) {
    return out;
  }
  const { tokens } = parseLatexBlockTokens(scanSrc, lines);
  for (const tok of tokens) {
    if (!tok.map) continue;
    const from = Math.max(0, tok.map[0]);
    const to = Math.min(lineCount, tok.map[1]);
    if (tok.type === 'fence') {
      if (from < to) {
        out[from] = CODE_LINE_FENCE_OPEN;
        for (let ln = from + 1; ln < to; ln++) {
          out[ln] = CODE_LINE_FENCE_BODY;
        }
      }
      continue;
    }
    if (tok.type === 'code_block') {
      let ln = from;
      let prevWasCode = false;
      while (ln < to) {
        if (lines[ln].trim() === '') {
          const blankStart = ln;
          while (ln < to && lines[ln].trim() === '') ln++;
          const nextStartsTable = ln < to && isIndentedTableHeader(lines, ln, to);
          if (prevWasCode && ln < to && !nextStartsTable) {
            for (let b = blankStart; b < ln; b++) out[b] = CODE_LINE_INDENTED;
          }
          continue;
        }
        const atChunkStart = ln === from || lines[ln - 1].trim() === '';
        if (atChunkStart && isIndentedTableHeader(lines, ln, to)) {
          while (ln < to && lines[ln].includes('|') && lines[ln].trim() !== '') {
            ln++;
          }
          prevWasCode = false;
          continue;
        }
        out[ln] = CODE_LINE_INDENTED;
        prevWasCode = true;
        ln++;
      }
    }
  }
  return out;
}

function scanLatexBlockStructure(
  source: string,
  lines: string[],
): {
  skipLines: Uint8Array;
  inBlockquote: Uint8Array;
  bracketBlocks: Map<number, number>;
  inlineEnds: Int32Array;
  nextCloseBracket: Int32Array;
  nextBarrier: Int32Array;
  rejectedBlockOpens: Uint8Array;
} {
  const lineCount = lines.length;
  const skipLines = new Uint8Array(lineCount);
  const inBlockquote = new Uint8Array(lineCount);
  const bracketBlocks = new Map<number, number>();
  const inlineEnds = new Int32Array(lineCount);
  const { tokens, nextCloseBracket, nextBarrier, rejectedBlockOpens } =
    parseLatexBlockTokens(source, lines);
  let bqCoveredTo = 0;
  for (const tok of tokens) {
    if (!tok.map) continue;
    if (tok.type === 'blockquote_open' && tok.markup === '>') {
      const from = Math.max(bqCoveredTo, tok.map[0]);
      const to = Math.min(lineCount, tok.map[1]);
      for (let ln = from; ln < to; ln++) {
        inBlockquote[ln] = 1;
      }
      if (to > bqCoveredTo) bqCoveredTo = to;
      continue;
    }
    if (tok.type === 'math_block' && tok.markup === '\\[' && tok.map[1] - tok.map[0] > 1) {
      bracketBlocks.set(tok.map[0], tok.map[1] - 1);
      continue;
    }
    if (tok.type === 'inline') {
      const from = Math.max(0, tok.map[0]);
      const to = Math.min(lineCount, tok.map[1]);
      for (let ln = from; ln < to; ln++) {
        inlineEnds[ln] = to;
      }
      continue;
    }
    const shouldSkip =
      tok.type === 'code_block' ||
      tok.type === 'fence' ||
      tok.type === 'front_matter' ||
      (tok.type === 'math_block' && tok.markup === '$$');
    if (!shouldSkip) continue;
    const from = Math.max(0, tok.map[0]);
    const to = Math.min(lineCount, tok.map[1]);
    for (let ln = from; ln < to; ln++) {
      skipLines[ln] = 1;
    }
  }
  return {
    skipLines,
    inBlockquote,
    bracketBlocks,
    inlineEnds,
    nextCloseBracket,
    nextBarrier,
    rejectedBlockOpens,
  };
}

function normalizeLatexDelimitersWithMap(
  source: string,
  inMap: number[],
): { text: string; lineMap: number[] } {
  if (!source || (!source.includes('\\[') && !source.includes('\\(') && !source.includes('$'))) {
    return { text: source, lineMap: inMap };
  }
  const lines = source.split('\n');
  const {
    skipLines,
    inBlockquote,
    bracketBlocks,
    inlineEnds,
    nextCloseBracket,
    nextBarrier,
    rejectedBlockOpens,
  } = scanLatexBlockStructure(source, lines);
  const out: string[] = [];
  const outMap: number[] = [];
  const mapAt = (idx: number) => inMap[Math.max(0, Math.min(idx, inMap.length - 1))] ?? idx + 1;
  let fallbackBlockedUntil = -1;
  let fallbackBlockedInBq = -1;
  let fallbackBlockedTarget = -1;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (skipLines[i]) {
      out.push(line);
      outMap.push(mapAt(i));
      i++;
      continue;
    }

    if (!line.includes('`') && classifyDisplayMathLine(line.trim(), true) === 'single') {
      const singleBlock = /^(\s*)\\\[([\s\S]+)\\\]\s*$/.exec(line);
      if (singleBlock) {
        const indent = singleBlock[1];
        const inner = singleBlock[2].trim();
        if (inner) {
          const cr = line.endsWith('\r') ? '\r' : '';
          out.push(`${indent}$$${inner}$$${cr}`);
          outMap.push(mapAt(i));
          i++;
          continue;
        }
      }
    }

    const openBlock = /^(\s*)\\\[\s*([^\r\n]*)\r?$/.exec(line);
    if (openBlock && !line.includes('`') && classifyDisplayMathLine(line.trim(), true) === 'open') {
      let closeIdx = bracketBlocks.get(i) ?? -1;
      if (closeIdx < 0 && !rejectedBlockOpens[i]) {
        // Fallback for non-block multi-line `\[...\]` inside a single inline
        // block (e.g., 4+ space paragraph continuations or `\u3000`-indented
        // paragraphs) without crossing blank lines, code blocks, or containers.
        const scanEnd = inlineEnds[i];
        const candidate = nextCloseBracket[i];
        if (
          candidate > i &&
          candidate < scanEnd &&
          nextBarrier[i] > candidate &&
          !(
            i < fallbackBlockedUntil &&
            candidate === fallbackBlockedTarget &&
            inBlockquote[i] === fallbackBlockedInBq
          )
        ) {
          let blockedAt = -1;
          for (let j = i + 1; j <= candidate; j++) {
            if (skipLines[j] || (inBlockquote[i] && /^[ \t]*>/.test(lines[j]))) {
              blockedAt = j;
              break;
            }
          }
          if (blockedAt < 0) {
            closeIdx = candidate;
          } else {
            fallbackBlockedUntil = blockedAt;
            fallbackBlockedInBq = inBlockquote[i];
            fallbackBlockedTarget = candidate;
          }
        }
      }
      if (closeIdx > i) {
        const indent = openBlock[1];
        const cr = line.endsWith('\r') ? '\r' : '';
        const firstRest = openBlock[2];
        out.push(`${indent}$$${cr}`);
        outMap.push(mapAt(i));
        if (firstRest.trim()) {
          out.push(`${indent}${firstRest}${cr}`);
          outMap.push(mapAt(i));
        }
        for (let k = i + 1; k < closeIdx; k++) {
          out.push(lines[k]);
          outMap.push(mapAt(k));
        }
        const closeLine = lines[closeIdx];
        const closeCr = closeLine.endsWith('\r') ? '\r' : '';
        const closeMatch = /^(\s*)([\s\S]*)\\\]\s*$/.exec(closeLine);
        if (closeMatch) {
          if (closeMatch[2].trim()) {
            out.push(`${closeMatch[1]}${closeMatch[2]}${closeCr || cr}`);
            outMap.push(mapAt(closeIdx));
          }
          out.push(`${indent}$$${closeCr}`);
          outMap.push(mapAt(closeIdx));
        } else {
          out.push(`${indent}$$${closeCr}`);
          outMap.push(mapAt(closeIdx));
        }
        i = closeIdx + 1;
        continue;
      }
    }

    out.push(replaceInlineLatexOnLine(line));
    outMap.push(mapAt(i));
    i++;
  }

  return { text: out.join('\n'), lineMap: outMap };
}

export function normalizeLatexDelimiters(source: string): string {
  const lineCount = (source || '').split('\n').length;
  const identity = Array.from({ length: lineCount }, (_, idx) => idx + 1);
  return normalizeLatexDelimitersWithMap(source, identity).text;
}

/**
 * Run the source through every leniency preprocessor (inline-HTML-block
 * unwrapping #71, malformed table-delimiter repair, list re-indent #132) that
 * makes AI/PDF-exported Markdown render like Typora/Obsidian. Both the HTML
 * render path (`renderMarkdown`) and the DOCX token path (`markdownToDocxBlob`
 * via `md.parse`) must apply this identically, so it lives here as the single
 * source of truth. The numbered-section step is gated behind its opt-in
 * setting.
 */
// Converts backslashes to forward slashes in markdown image destinations
// so that Windows paths like `![x](E:\photos\a.png)` survive markdown-it's
// CommonMark escape processing (which strips `\p` → `p`, `\i` → `i`, etc.).
// LiveEdit mode reads the raw source and is unaffected; only the preview /
// split / PDF / DOCX pipelines go through markdown-it and need this.
function normalizeImageBackslashPaths(source: string): string {
  if (!source.includes('\\')) return source;
  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceChar = fm[2][0];
        out.push(line);
        continue;
      }
      if (fm[2][0] === fenceChar && fm[2].length >= 3) {
        inFence = false;
        fenceChar = '';
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // Match ![alt](path) where path contains backslashes.
    // The path is everything between ( and ) that is not ) or whitespace at the end.
    out.push(
      line.replace(
        /(!\[[^\]]*\]\()([^)\n]+?)(\s*\))/g,
        (_match, prefix: string, path: string, suffix: string) =>
          prefix + path.replace(/\\/g, '/') + suffix,
      ),
    );
  }
  return out.join('\n');
}

function normalizeFullwidthEscapes(source: string): string {
  if (!source.includes('\\')) return source;
  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (const line of lines) {
    const m = fenceRe.exec(line);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceMarker = m[2][0];
      } else if (m[2][0] === fenceMarker && line.trim() === m[2]) {
        inFence = false;
        fenceMarker = '';
      }
      out.push(line);
      continue;
    }
    if (inFence || !line.includes('\\')) {
      out.push(line);
      continue;
    }
    // Preserve inline code spans while unescaping `\` before fullwidth CJK punctuation
    const parts = line.split(/(`+[^`]*`+)/g);
    out.push(
      parts
        .map((seg, i) =>
          i % 2 === 1
            ? seg
            : seg.replace(/\\([＃＊＿～｀［］（）｛｝｜！＞＋－．、【】《》“”‘’：；，。？])/g, '$1'),
        )
        .join(''),
    );
  }
  return out.join('\n');
}

export function preprocessMarkdownWithLineMap(source: string): {
  text: string;
  lineMap: number[];
} {
  const clean = (source || '').replace(/\r\n?/g, '\n');
  const initialCount = clean.split('\n').length;
  const initialMap = Array.from({ length: initialCount }, (_, idx) => idx + 1);
  const unwrapped = unwrapInlineHtmlBlocksWithMap(clean, initialMap);
  let s = normalizeTableDelimiters(unwrapped.text);
  s = normalizeListIndent(s);
  const latexRes = normalizeLatexDelimitersWithMap(s, unwrapped.lineMap);
  s = latexRes.text;
  let lineMap = latexRes.lineMap;
  s = normalizeImageBackslashPaths(s);
  s = normalizeFullwidthEscapes(s);
  if (autoNumberHeadings) s = numberedSectionHeadings(s);
  const beforeEqLines = s.split('\n');
  const hasEqDirective =
    s.includes('\\label') || s.includes('\\eqref') || s.includes('\\ref');
  const eqRes = hasEqDirective
    ? numberEquations(s, scanMarkdownCodeLines(s)).text
    : s;
  if (eqRes !== s) {
    const afterEqLines = eqRes.split('\n');
    if (afterEqLines.length !== beforeEqLines.length) {
      const remapped: number[] = [];
      let srcIdx = 0;
      for (let k = 0; k < afterEqLines.length; k++) {
        if (
          /^<a id="eq-[^"]+"><\/a>$/.test(afterEqLines[k].trim()) ||
          (k > 0 &&
            afterEqLines[k].trim() === '' &&
            /^<a id="eq-[^"]+"><\/a>$/.test(afterEqLines[k - 1].trim()))
        ) {
          remapped.push(lineMap[Math.min(srcIdx, lineMap.length - 1)] ?? srcIdx + 1);
        } else {
          remapped.push(lineMap[Math.min(srcIdx, lineMap.length - 1)] ?? srcIdx + 1);
          srcIdx += 1;
        }
      }
      lineMap = remapped;
    }
    s = eqRes;
  }
  return { text: s, lineMap };
}

export function preprocessMarkdown(source: string): string {
  return preprocessMarkdownWithLineMap(source).text;
}

export function renderMarkdown(
  source: string,
  options?: { breaks?: boolean; tocSource?: string },
): string {
  lastFrontMatterRaw = null;
  const { text: normalized, lineMap } = preprocessMarkdownWithLineMap(source);
  const env: Record<string, unknown> = { solomdLineMap: lineMap };
  if (options?.tocSource !== undefined) {
    env.solomdTocSource = preprocessMarkdown(options.tocSource);
  }
  const prevBreaks = md.options.breaks;
  if (options?.breaks !== undefined) md.set({ breaks: options.breaks });
  let body = '';
  try {
    body = md.render(normalized, env);
  } finally {
    if (options?.breaks !== undefined) md.set({ breaks: prevBreaks });
  }
  if (lastFrontMatterRaw !== null) {
    const fmHtml = renderFrontMatterHtml(lastFrontMatterRaw);
    lastFrontMatterRaw = null;
    body = fmHtml + body;
  }
  // #304 — single choke point. Every consumer of rendered markdown (preview,
  // the live-block editor, slideshow, PDF/image/HTML export) goes through
  // here, so sanitizing the return value covers all of them at once.
  return sanitizeRenderedHtml(body);
}

/**
 * Extract the `imageRoot` field from a document's YAML front matter.
 * Supports aliases `image_root` and (Typora) `typora-root-url`.
 * Returns null if no front matter or no such field.
 *
 * Parsing is a minimal regex — we don't want a full YAML dep just for this.
 * Good enough for single-line string values like:
 *   imageRoot: ./images
 *   imageRoot: "D:\\blog\\assets"
 *   imageRoot: '/Users/foo/blog/assets'
 */
export function extractImageRoot(source: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!m) return null;
  const fm = m[1];
  const im = /^(?:imageRoot|image_root|typora-root-url)\s*:\s*(.+?)\s*$/m.exec(fm);
  if (!im) return null;
  return im[1].replace(/^["']|["']$/g, '').trim() || null;
}

export interface OutlineItem {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export function extractOutline(source: string): OutlineItem[] {
  const lines = (source || '').replace(/\r\n?/g, '\n').split('\n');
  const items: OutlineItem[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const run = fenceMatch[1];
      const rest = fenceMatch[2];
      if (!fenceChar) {
        if (run[0] !== '`' || !rest.includes('`')) {
          fenceChar = run[0];
          fenceLen = run.length;
          continue;
        }
      } else if (run[0] === fenceChar && run.length >= fenceLen && /^\s*$/.test(rest)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      const level = m[1].length;
      const text = m[2];
      items.push({ level, text, slug: slugify(text), line: i + 1 });
    }
  }
  return items;
}

/**
 * #418 — Reorder a Markdown heading section (from `sourceHeadingLine` up to the
 * next heading of equal or higher rank) before or after `targetHeadingLine`'s
 * section.
 */
export function reorderMarkdownHeadingSection(
  source: string,
  sourceHeadingLine: number,
  targetHeadingLine: number,
  position: 'before' | 'after' = 'before',
): string {
  if (!source || sourceHeadingLine === targetHeadingLine) return source;
  const outline = extractOutline(source);
  const srcIdx = outline.findIndex((h) => h.line === sourceHeadingLine);
  const dstIdx = outline.findIndex((h) => h.line === targetHeadingLine);
  if (srcIdx < 0 || dstIdx < 0) return source;

  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const sectionRange = (idx: number): [number, number] => {
    const h = outline[idx];
    const start = h.line - 1;
    let end = lines.length;
    for (let j = idx + 1; j < outline.length; j++) {
      if (outline[j].level <= h.level) {
        end = outline[j].line - 1;
        break;
      }
    }
    return [start, end];
  };

  const [srcStart, srcEnd] = sectionRange(srcIdx);
  const [dstStart, dstEnd] = sectionRange(dstIdx);
  const insertAt = position === 'before' ? dstStart : dstEnd;
  if (insertAt >= srcStart && insertAt <= srcEnd) {
    return source;
  }

  const moved = lines.slice(srcStart, srcEnd);
  const remaining = [...lines.slice(0, srcStart), ...lines.slice(srcEnd)];
  const adjustedInsert = insertAt > srcStart ? insertAt - (srcEnd - srcStart) : insertAt;
  remaining.splice(adjustedInsert, 0, ...moved);
  return remaining.join('\n');
}
