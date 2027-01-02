#!/usr/bin/env node
/**
 * solomd-export — Headless export tool for SoloMD markdown files.
 *
 * Used by `solomd export <file>` (the bash CLI wrapper) and by the MCP
 * server's `export_note` tool. This is the path that finally closes the
 * v4.0.2-surfaced gap where docx export was untestable from CI / headless.
 *
 * Lives inside app/ so it has direct access to app/node_modules — no
 * extra build step, just `cd app && node scripts/solomd-export.mjs ...`.
 *
 * Usage:
 *   node scripts/solomd-export.mjs <input.md> [--format html|md|txt|docx] [--output <path>]
 *
 * Default format is `html`. Default output is the input filename with the
 * format-appropriate extension, written next to the input.
 *
 * Engine parity with the in-app GUI export: same markdown-it config, same
 * `docx` library, same blockquote / table / list handling. Local images are
 * embedded the same way too — only the I/O backend differs (Node `fs` here,
 * Tauri `invoke('read_binary_file')` in the GUI). Remote `https://…` images
 * become a `[image: alt] (url)` placeholder in both paths.
 *
 * Like the GUI, html / txt / docx drop the YAML front matter (md keeps the
 * file byte-for-byte). HTML with math carries KaTeX's stylesheet and fonts
 * inline, and DOCX keeps display math as its LaTeX source.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import MarkdownIt from 'markdown-it';
// @ts-ignore — no types
import katex from '@vscode/markdown-it-katex';
// @ts-ignore — no types
import footnote from 'markdown-it-footnote';
// @ts-ignore — no types
import mark from 'markdown-it-mark';
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ImageRun,
  HeadingLevel,
  AlignmentType,
  ShadingType,
  BorderStyle,
  Table,
  TableRow,
  TableCell,
  WidthType,
  ExternalHyperlink,
} from 'docx';

// ---------------------------------------------------------------------------
// Argument parsing — small + dep-free (no commander)
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { input: null, format: 'html', output: null, toc: false, embedAttachments: true, workspace: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--format' || a === '-f') {
      args.format = argv[++i];
    } else if (a === '--output' || a === '-o') {
      args.output = argv[++i];
    } else if (a === '--workspace') {
      args.workspace = argv[++i];
    } else if (a === '--number-headings') {
      args.numberHeadings = true;
    } else if (a === '--toc') {
      args.toc = true;
    } else if (a === '--no-toc') {
      args.toc = false;
    } else if (a === '--embed-attachments') {
      args.embedAttachments = true;
    } else if (a === '--no-embed-attachments') {
      args.embedAttachments = false;
    } else if (a === '--help' || a === '-h') {
      args.help = true;
    } else if (!args.input && !a.startsWith('-')) {
      args.input = a;
    }
  }
  return args;
}

function printHelp() {
  console.error(`solomd-export — convert .md to html / md / txt / docx / epub / odt / latex / rtf

Usage:
  solomd-export <input.md> [--format html|md|txt|docx|epub|odt|latex|rtf] [--output <path>] [--toc] [--no-embed-attachments]

Options:
  -f, --format <fmt>          Output format (default: html)
  -o, --output <path>         Output file (default: <input>.<fmt> next to input)
      --toc                   Include Table of Contents at the start of the document
      --embed-attachments     Embed local linked attachments as Base64 in HTML (default)
      --no-embed-attachments  Keep local attachment links as-is in HTML
      --number-headings       Promote numbered sections (6.2, 6.2.1) to headings
  -h, --help                  Show this help

Notes:
  - Reads the same markdown-it config as the SoloMD app
    (html: true, linkify, typographer, mark, footnote, katex).
  - DOCX export uses the same 'docx' npm library as the app. Local images
    (relative to the note, or to an imageRoot front-matter key) are
    embedded; remote images become a text placeholder.
  - YAML front matter is left out of html / txt / docx.
  - HTML output embeds KaTeX's stylesheet when the note has math; DOCX
    keeps display math as LaTeX source text.
`);
}

// ---------------------------------------------------------------------------
// Markdown rendering — must match app/src/lib/markdown.ts config
// ---------------------------------------------------------------------------

const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: false,
}).use(katex.default ?? katex, { throwOnError: false }).use(footnote).use(mark);

// #1025 — Mirror app/src/lib/markdown.ts: keep `@vscode/markdown-it-katex`'s
// `blockMath` from swallowing the rest of the document on `$$math$$ extra`,
// `$$math$$   ` (trailing whitespace), `$$$$`, or `$$$`.
{
  const findUnescapedDoubleDollars = (text) => {
    const out = [];
    for (let i = 0; i < text.length - 1; i++) {
      if (text.charCodeAt(i) === 0x5c) {
        i++;
        continue;
      }
      if (text.charCodeAt(i) === 0x24 && text.charCodeAt(i + 1) === 0x24) {
        out.push(i);
        i++;
      }
    }
    return out;
  };
  const mathBlockRule = md.block.ruler.__rules__?.find((r) => r.name === 'math_block');
  if (mathBlockRule) {
    const origMathBlockRule = mathBlockRule.fn;
    md.block.ruler.at(
      'math_block',
      (state, startLine, endLine, silent) => {
        const pos = state.bMarks[startLine] + state.tShift[startLine];
        const max = state.eMarks[startLine];
        if (pos + 2 <= max && state.src.slice(pos, pos + 2) === '$$') {
          const trimmed = state.src.slice(pos, max).trim();
          if (trimmed.charCodeAt(2) === 0x24) return false;
          const rest = trimmed.slice(2);
          const closes = findUnescapedDoubleDollars(rest);
          if (closes.length > 0) {
            const single =
              closes.length === 1 &&
              closes[0] === rest.length - 2 &&
              rest.slice(0, -2).trim().length > 0;
            if (!single) return false;
            if (silent) return true;
            state.line = startLine + 1;
            const token = state.push('math_block', 'math', 0);
            token.block = true;
            token.content = rest.slice(0, -2).trim();
            token.map = [startLine, state.line];
            token.markup = '$$';
            return true;
          }
          // Multi-line opener: scan with backslash-aware `findUnescapedDoubleDollars`
          // so escaped `\$$` on line 1 never causes stock `blockMath` to bail out.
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
            if (linePos < lineMax && state.tShift[next] < state.blkIndent) break;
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
        return origMathBlockRule(state, startLine, endLine, silent);
      },
      { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
    );
    md.block.ruler.__cache__ = null;
  }
  const mathInlineBlockRule = md.inline.ruler.__rules__?.find((r) => r.name === 'math_inline_block');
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
    md.inline.ruler.__cache__ = null;
  }
  const defaultMathBlock = md.renderer.rules.math_block;
  if (defaultMathBlock) {
    md.renderer.rules.math_block = function (tokens, idx, options, env, self) {
      const html = defaultMathBlock(tokens, idx, options, env, self);
      if (!tokens[idx].map) {
        return html.replace(/^<p(\b[^>]*)>([\s\S]*)<\/p>\s*$/, '<span$1>$2</span>');
      }
      return html;
    };
  }
}

// ---------------------------------------------------------------------------
// Leniency preprocessors — MUST mirror app/src/lib/markdown.ts preprocessMarkdown
// (inline-HTML-block unwrapping #71, malformed table-delimiter repair, list
// re-indent #132). This headless script keeps its own copy on purpose (no TS
// build step); keep it in sync with markdown.ts. Covered by the self-test in
// markdown-tables.test.ts's sibling checks.
// ---------------------------------------------------------------------------
const HTML_BLOCK_PASSTHROUGH_TAGS = [
  'table', 'div', 'details', 'figure', 'iframe', 'blockquote', 'pre',
  'section', 'article', 'aside',
];
const HTML_BLOCK_RE = new RegExp(
  `^([ \\t]*)(<(?:${HTML_BLOCK_PASSTHROUGH_TAGS.join('|')})\\b[\\s\\S]*?</(?:${HTML_BLOCK_PASSTHROUGH_TAGS.join('|')})>)[ \\t]*$`,
  'gmi',
);
function unwrapInlineHtmlBlocks(source) {
  const FENCE_RE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g;
  const segments = [];
  let lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(source)) !== null) {
    if (m.index > lastIndex) segments.push({ text: source.slice(lastIndex, m.index), isFence: false });
    segments.push({ text: m[0], isFence: true });
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < source.length) segments.push({ text: source.slice(lastIndex), isFence: false });
  return segments
    .map((seg) => (seg.isFence ? seg.text : seg.text.replace(HTML_BLOCK_RE, (_x, _i, html) => `\n\n${html}\n\n`)))
    .join('');
}

const TABLE_DELIM_CELL_RE = /^\s*:?-+:?\s*$/;
function splitTableRow(line) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) { cur += c + line[i + 1]; i++; continue; }
    if (c === '|') { cells.push(cur); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur);
  return cells;
}
function tableRowCells(line) {
  const cells = splitTableRow(line.trim());
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells;
}
function isTableDelimiterRow(line) {
  const cells = tableRowCells(line);
  if (cells.length === 0) return false;
  let hasRealCell = false;
  for (const c of cells) {
    if (c.trim() === '') continue;
    if (!TABLE_DELIM_CELL_RE.test(c)) return false;
    hasRealCell = true;
  }
  return hasRealCell;
}
function normalizeDelimiterCell(raw) {
  const t = (raw ?? '').trim();
  const left = t.startsWith(':');
  const right = t.endsWith(':');
  if (left && right) return ':---:';
  if (right) return '---:';
  if (left) return ':---';
  return '---';
}
function normalizeTableDelimiters(source) {
  const lines = source.split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) { inFence = true; fenceChar = fm[2][0]; out.push(line); continue; }
      if (fm[2][0] === fenceChar) { inFence = false; out.push(line); continue; }
    }
    if (inFence) { out.push(line); continue; }
    const next = lines[i + 1];
    const headerLooksTabular = line.includes('|') && line.trim() !== '';
    if (headerLooksTabular && next !== undefined && next.includes('|') && isTableDelimiterRow(next)) {
      const headerCells = tableRowCells(line);
      const delimCells = tableRowCells(next);
      const needsRepair =
        delimCells.length !== headerCells.length || delimCells.some((c) => c.trim() === '');
      if (headerCells.length >= 1 && needsRepair) {
        const fixed = [];
        for (let k = 0; k < headerCells.length; k++) fixed.push(normalizeDelimiterCell(delimCells[k]));
        const indent = (next.match(/^\s*/) || [''])[0];
        out.push(line);
        out.push(`${indent}| ${fixed.join(' | ')} |`);
        i++;
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

function normalizeListIndent(source) {
  const expand = (ws) => {
    let n = 0;
    for (const c of ws) n += c === '\t' ? 4 - (n % 4) : 1;
    return n;
  };
  const lines = source.split('\n');
  const out = [];
  const stack = [];
  let inFence = false;
  let fenceChar = '';
  let curDelta = 0;
  let curOrig = -1;
  const markRe = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (const line of lines) {
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) { inFence = true; fenceChar = fm[2][0]; out.push(line); continue; }
      if (fm[2][0] === fenceChar) { inFence = false; out.push(line); continue; }
    }
    if (inFence) { out.push(line); continue; }
    const m = markRe.exec(line);
    if (m) {
      const orig = expand(m[1]);
      while (stack.length && orig < stack[stack.length - 1].orig) stack.pop();
      const top = stack[stack.length - 1];
      let norm;
      if (top && orig === top.orig) {
        norm = top.norm;
      } else if (top && orig > top.orig) {
        norm = top.norm + 2;
        stack.push({ orig, norm });
      } else {
        norm = 0;
        stack.length = 0;
        stack.push({ orig, norm });
      }
      curDelta = norm - orig;
      curOrig = orig;
      out.push(' '.repeat(norm) + m[2] + m[3] + m[4]);
    } else if (line.trim() === '') {
      out.push(line);
    } else {
      const leadWs = (line.match(/^\s*/) || [''])[0];
      const lead = expand(leadWs);
      if (stack.length && curOrig >= 0 && lead >= curOrig) {
        out.push(' '.repeat(Math.max(0, lead + curDelta)) + line.slice(leadWs.length));
      } else {
        stack.length = 0;
        curDelta = 0;
        curOrig = -1;
        out.push(line);
      }
    }
  }
  return out.join('\n');
}

// Opt-in numbered-section headings (mirror of markdown.ts; --number-headings).
let autoNumberHeadings = false;
const NUMBERED_HEADING_RE = /^(\d+(?:\.\d+)+)\.?[ \t]+(\S.*?)\s*$/;
const SENTENCE_END_RE = /[。．.！？!?，,；;、]$/;
function numberedSectionHeadings(source) {
  const lines = source.split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  const fenceRe = /^(\s*)(```+|~~~+)/;
  for (const line of lines) {
    const fm = fenceRe.exec(line);
    if (fm) {
      if (!inFence) { inFence = true; fenceChar = fm[2][0]; out.push(line); continue; }
      if (fm[2][0] === fenceChar) { inFence = false; out.push(line); continue; }
    }
    if (inFence) { out.push(line); continue; }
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

function preprocessMarkdown(source) {
  let s = normalizeTableDelimiters(unwrapInlineHtmlBlocks(source || ''));
  if (autoNumberHeadings) s = numberedSectionHeadings(s);
  return normalizeListIndent(s);
}

function renderHtml(source) {
  return md.render(preprocessMarkdown(source ?? ''));
}

// Same pattern the GUI uses before printing (useExport.ts): the metadata
// block is for the app, not for the reader of the exported file.
function stripFrontMatter(source) {
  return (source ?? '').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
}

// ---------------------------------------------------------------------------
// KaTeX stylesheet — mirror of app/src/lib/katex-standalone.ts. Without it
// the browser shows KaTeX's MathML and its HTML rendering side by side, so
// every formula appears twice. The woff2 fonts go in as data: URLs so the
// file still renders offline; nothing points at a CDN.
// ---------------------------------------------------------------------------

function standaloneKatexCss() {
  const require = createRequire(import.meta.url);
  const cssPath = require.resolve('katex/dist/katex.min.css');
  const fontsDir = path.join(path.dirname(cssPath), 'fonts');
  const css = fs.readFileSync(cssPath, 'utf8');
  return css.replace(/src:([^;}]*)/g, (whole, list) => {
    const m = /url\(fonts\/([^)]+\.woff2)\)/.exec(list);
    if (!m) return whole;
    try {
      const data = fs.readFileSync(path.join(fontsDir, m[1])).toString('base64');
      return `src:url(data:font/woff2;base64,${data}) format("woff2")`;
    } catch {
      return whole;
    }
  });
}

function hasKatex(html) {
  return html.includes('class="katex');
}

// ---------------------------------------------------------------------------
// Plain-text strip — match the app's stripMarkdown (useExport.ts)
// ---------------------------------------------------------------------------

function stripMarkdown(src) {
  return (src ?? '')
    .replace(/```[a-zA-Z0-9]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^[-*_]{3,}\s*$/gm, '')
    .trim();
}

// ---------------------------------------------------------------------------
// Image resolution + embedding — Node fs replaces Tauri invoke. Logic
// mirrors app/src/lib/docx-export.ts + image-resolve.ts.
// ---------------------------------------------------------------------------

function imageTypeFromPath(p) {
  const ext = p.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
  if (ext === 'gif') return 'gif';
  if (ext === 'bmp') return 'bmp';
  return 'png';
}

function readImageDimensions(data) {
  if (data[0] === 0x89 && data[1] === 0x50) {
    const w = (data[16] << 24) | (data[17] << 16) | (data[18] << 8) | data[19];
    const h = (data[20] << 24) | (data[21] << 16) | (data[22] << 8) | data[23];
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (data[0] === 0xFF && data[1] === 0xD8) {
    let i = 2;
    while (i < data.length - 8) {
      if (data[i] !== 0xFF) break;
      const marker = data[i + 1];
      if (marker === 0xC0 || marker === 0xC2) {
        const h = (data[i + 5] << 8) | data[i + 6];
        const w = (data[i + 7] << 8) | data[i + 8];
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      const segLen = ((data[i + 2] << 8) | data[i + 3]) + 2;
      if (segLen < 3) break;
      i += segLen;
    }
  }
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    const w = data[6] | (data[7] << 8);
    const h = data[8] | (data[9] << 8);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (data[0] === 0x42 && data[1] === 0x4D) {
    const w = data[18] | (data[19] << 8) | (data[20] << 16) | (data[21] << 24);
    const h = Math.abs(data[22] | (data[23] << 8) | (data[24] << 16) | (data[25] << 24));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return null;
}

const MAX_IMG_WIDTH = 580;
function scaleDimensions(w, h) {
  if (w > MAX_IMG_WIDTH) {
    const ratio = MAX_IMG_WIDTH / w;
    return { width: MAX_IMG_WIDTH, height: Math.round(h * ratio) };
  }
  return { width: w, height: h };
}

const imageCache = new Map();
function fetchImageBytes(absPath) {
  const cached = imageCache.get(absPath);
  if (cached) return cached;
  try {
    const data = new Uint8Array(fs.readFileSync(absPath));
    const dim = readImageDimensions(data) ?? { width: 400, height: 300 };
    const result = { data, ...dim, type: imageTypeFromPath(absPath) };
    imageCache.set(absPath, result);
    return result;
  } catch {
    return null;
  }
}

function normalizePath(p) {
  if (!p) return p;
  let s = p.replace(/\\/g, '/');
  const drive = s.match(/^([a-zA-Z]):\/(.*)$/);
  let prefix = '', body = s;
  if (drive) { prefix = drive[1].toUpperCase() + ':/'; body = drive[2]; }
  else if (s.startsWith('/')) { prefix = '/'; body = s.slice(1); }
  const out = [];
  for (const seg of body.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length > 0) out.pop(); continue; }
    out.push(seg);
  }
  return prefix + out.join('/');
}

function resolveLocalImagePath(src, imageRoot, filePath) {
  if (!src || /^(https?|data|blob|asset|tauri):/i.test(src)) return null;
  let p = src;
  if (/^file:\/\//i.test(p)) {
    p = p.slice(7);
    if (p.startsWith('/') && /^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
  }
  const isAbsolute = p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p);
  if (!isAbsolute) {
    let base = null;
    if (imageRoot) {
      const rootAbs = imageRoot.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(imageRoot);
      if (rootAbs) base = imageRoot;
      else if (filePath) {
        const dir = filePath.replace(/[\\/][^\\/]*$/, '');
        base = dir + '/' + imageRoot;
      }
    }
    if (!base && filePath) base = filePath.replace(/[\\/][^\\/]*$/, '');
    if (base) p = base + '/' + p;
  }
  return normalizePath(p);
}

function extractImageRoot(source) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source ?? '');
  if (!m) return null;
  const im = /^(?:imageRoot|image_root|typora-root-url)\s*:\s*(.+?)\s*$/m.exec(m[1]);
  if (!im) return null;
  return im[1].replace(/^["']|["']$/g, '').trim() || null;
}

// ---------------------------------------------------------------------------
// DOCX — port of app/src/lib/docx-export.ts to plain ESM JS for headless
// use. Engine-parity (same markdown-it config, same `docx` lib, same
// blockquote / table / list / image embedding logic).
// ---------------------------------------------------------------------------

const HEADING_LEVELS = {
  h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3,
  h4: HeadingLevel.HEADING_4, h5: HeadingLevel.HEADING_5, h6: HeadingLevel.HEADING_6,
};
const HEADING_SPACING = {
  h1: { before: 360, after: 180 }, h2: { before: 320, after: 160 },
  h3: { before: 280, after: 140 }, h4: { before: 240, after: 120 },
  h5: { before: 200, after: 100 }, h6: { before: 200, after: 100 },
};

function toRunOpts(s) {
  const o = {};
  if (s.bold) o.bold = true;
  if (s.italic) o.italics = true;
  if (s.strike) o.strike = true;
  if (s.code) {
    o.font = 'JetBrains Mono';
    o.color = '8A4A00';
    o.shading = { type: ShadingType.SOLID, color: 'F3EFE7', fill: 'F3EFE7' };
  }
  return o;
}

function buildRuns(inlineToken, baseStyle = {}) {
  const out = [];
  if (!inlineToken.children) {
    if (inlineToken.content) out.push(new TextRun({ text: inlineToken.content, ...toRunOpts(baseStyle) }));
    return out;
  }
  const stack = [{ ...baseStyle }];
  let pendingLink = null;
  const cur = () => stack[stack.length - 1];
  const push = (run) => { (pendingLink ? pendingLink.runs : out).push(run); };
  for (const tok of inlineToken.children) {
    switch (tok.type) {
      case 'text':
        if (tok.content) push(new TextRun({ text: tok.content, ...toRunOpts(cur()) }));
        break;
      case 'softbreak':
      case 'hardbreak':
        push(new TextRun({ text: ' ', ...toRunOpts(cur()) }));
        break;
      case 'strong_open': stack.push({ ...cur(), bold: true }); break;
      case 'strong_close': stack.pop(); break;
      case 'em_open': stack.push({ ...cur(), italic: true }); break;
      case 'em_close': stack.pop(); break;
      case 's_open': stack.push({ ...cur(), strike: true }); break;
      case 's_close': stack.pop(); break;
      case 'code_inline':
        push(new TextRun({ text: tok.content, ...toRunOpts({ ...cur(), code: true }) }));
        break;
      case 'math_inline':
      case 'math_block':
        push(new TextRun({ text: tok.content, ...toRunOpts(cur()), font: 'Cambria Math' }));
        break;
      case 'link_open': {
        const href = tok.attrGet ? tok.attrGet('href') : (tok.attrs?.find(a => a[0] === 'href')?.[1] ?? '');
        pendingLink = { href, runs: [] };
        break;
      }
      case 'link_close':
        if (pendingLink) {
          out.push(new ExternalHyperlink({ link: pendingLink.href, children: pendingLink.runs }));
          pendingLink = null;
        }
        break;
      case 'image': {
        // Inline images get a textual placeholder — block-level (image-only
        // paragraph) handling embeds the actual image; see buildBody.
        const alt = tok.content || (tok.attrGet ? tok.attrGet('alt') : '') || '';
        const src = tok.attrGet ? tok.attrGet('src') : '';
        push(new TextRun({
          text: src ? `[image: ${alt}] (${src})` : `[image: ${alt}]`,
          italics: true,
          color: '888888',
        }));
        break;
      }
      default:
        if (tok.content) push(new TextRun({ text: tok.content, ...toRunOpts(cur()) }));
    }
  }
  return out;
}

function findMatchingClose(tokens, start, openType, closeType) {
  let depth = 0;
  for (let j = start; j < tokens.length; j++) {
    if (tokens[j].type === openType) depth++;
    else if (tokens[j].type === closeType) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return tokens.length - 1;
}

function isImageOnlyParagraph(inline) {
  if (!inline.children) return false;
  const non = inline.children.filter(c =>
    !(c.type === 'text' && !c.content?.trim()) && c.type !== 'softbreak'
  );
  if (non.length === 1 && non[0].type === 'image') return true;
  if (non.length === 3 && non[0].type === 'link_open' && non[1].type === 'image' && non[2].type === 'link_close') return true;
  return false;
}

function buildBody(tokens, imageRoot, filePath) {
  const out = [];
  const listStack = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    switch (t.type) {
      case 'heading_open': {
        const level = t.tag;
        const inline = tokens[i + 1];
        i += 3;
        out.push(new Paragraph({
          heading: HEADING_LEVELS[level],
          children: buildRuns(inline),
          spacing: HEADING_SPACING[level] ?? { before: 240, after: 120 },
          keepNext: true,
        }));
        break;
      }
      case 'paragraph_open': {
        const inline = tokens[i + 1];
        i += 3;
        const inList = listStack.length > 0;

        // Image-only paragraph → embed the image directly (mirrors GUI export).
        if (inline && isImageOnlyParagraph(inline)) {
          const imgTok = inline.children.find(c => c.type === 'image');
          const src = imgTok.attrGet('src') || '';
          const alt = imgTok.content || imgTok.attrGet('alt') || '';
          const absPath = resolveLocalImagePath(src, imageRoot, filePath);
          if (absPath) {
            const img = fetchImageBytes(absPath);
            if (img) {
              const dim = scaleDimensions(img.width, img.height);
              out.push(new Paragraph({
                children: [new ImageRun({
                  type: img.type,
                  data: img.data,
                  transformation: { width: dim.width, height: dim.height },
                  altText: { name: alt, description: alt },
                })],
                alignment: AlignmentType.CENTER,
                spacing: { before: 160, after: 160 },
              }));
              break;
            }
          }
          // Remote / unreadable → placeholder
          out.push(new Paragraph({
            children: [new TextRun({
              text: src ? `[image: ${alt}] (${src})` : `[image: ${alt}]`,
              italics: true, color: '888888',
            })],
            alignment: AlignmentType.CENTER,
            spacing: { before: 160, after: 160 },
          }));
          break;
        }

        out.push(new Paragraph({
          children: buildRuns(inline),
          spacing: inList ? { before: 60, after: 60 } : { before: 120, after: 120 },
          ...(inList && {
            numbering: listStack[listStack.length - 1].type === 'ordered'
              ? { reference: 'ordered-list', level: Math.min(listStack.length - 1, 8) } : undefined,
            bullet: listStack[listStack.length - 1].type === 'bullet'
              ? { level: Math.min(listStack.length - 1, 8) } : undefined,
          }),
        }));
        break;
      }
      case 'fence':
      case 'code_block': {
        const lines = (t.content || '').replace(/\n$/, '').split('\n');
        const last = lines.length - 1;
        lines.forEach((line, idx) => {
          out.push(new Paragraph({
            children: [new TextRun({ text: line || ' ', font: 'JetBrains Mono', size: 20, color: '1F1D1A' })],
            shading: { type: ShadingType.SOLID, color: 'F3EFE7', fill: 'F3EFE7' },
            spacing: { before: idx === 0 ? 160 : 0, after: idx === last ? 160 : 0 },
            border: { left: { style: BorderStyle.SINGLE, size: 18, color: 'FF9F40', space: 6 } },
          }));
        });
        i += 1;
        break;
      }
      case 'math_block':
      case 'math_block_eqno': {
        // Word has no KaTeX: keep display math as its LaTeX source, one
        // centred monospace line per source line, rather than dropping it.
        const lines = (t.content || '').trim().split('\n');
        out.push(new Paragraph({
          children: lines.flatMap((line, idx) => [
            ...(idx > 0 ? [new TextRun({ break: 1 })] : []),
            new TextRun({ text: line, font: 'Cambria Math' }),
          ]),
          alignment: AlignmentType.CENTER,
          spacing: { before: 160, after: 160 },
        }));
        i += 1;
        break;
      }
      case 'hr':
        out.push(new Paragraph({ text: '', spacing: { before: 240, after: 240 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'CCCCCC' } } }));
        i += 1;
        break;
      case 'blockquote_open': {
        // Mirrors v4.0.2's docx-export.ts fix — walk inner tokens directly,
        // build runs from each paragraph_open's inline token. Do NOT round-trip
        // through buildBody → Paragraph and try to re-extract `.options.children`
        // (the docx library doesn't expose that publicly; old code produced
        // empty bordered paragraphs).
        const end = findMatchingClose(tokens, i, 'blockquote_open', 'blockquote_close');
        const inner = tokens.slice(i + 1, end);
        let j = 0;
        while (j < inner.length) {
          const ti = inner[j];
          if (ti.type === 'paragraph_open') {
            const inlineTok = inner[j + 1];
            const runs = inlineTok && inlineTok.type === 'inline' ? buildRuns(inlineTok) : [];
            out.push(new Paragraph({
              children: runs.length > 0 ? runs : [new TextRun({ text: ' ' })],
              alignment: AlignmentType.LEFT,
              indent: { left: 360 },
              spacing: { before: 80, after: 80 },
              border: { left: { style: BorderStyle.SINGLE, size: 18, color: 'FF9F40', space: 8 } },
            }));
            j += 3;
          } else {
            // Non-paragraph (nested list/code/heading) — recurse
            const sliceEnd = ti.type.endsWith('_open')
              ? findMatchingClose(inner, j, ti.type, ti.type.replace(/_open$/, '_close')) + 1
              : j + 1;
            const nested = buildBody(inner.slice(j, sliceEnd), imageRoot, filePath);
            for (const b of nested) out.push(b);
            j = sliceEnd;
          }
        }
        i = end + 1;
        break;
      }
      case 'table_open': {
        const end = findMatchingClose(tokens, i, 'table_open', 'table_close');
        const tbl = buildTable(tokens.slice(i + 1, end));
        if (tbl) out.push(tbl);
        out.push(new Paragraph({ text: '', spacing: { before: 0, after: 120 } }));
        i = end + 1;
        break;
      }
      case 'bullet_list_open': listStack.push({ type: 'bullet', index: 0 }); i += 1; break;
      case 'ordered_list_open': listStack.push({ type: 'ordered', index: 0 }); i += 1; break;
      case 'bullet_list_close':
      case 'ordered_list_close': listStack.pop(); i += 1; break;
      case 'list_item_open':
      case 'list_item_close': i += 1; break;
      default: i += 1;
    }
  }
  return out;
}

function buildTable(inner) {
  const rows = [];
  let cur = null;
  let inHeader = false;
  for (let k = 0; k < inner.length; k++) {
    const t = inner[k];
    switch (t.type) {
      case 'thead_open': inHeader = true; break;
      case 'thead_close': inHeader = false; break;
      case 'tr_open': cur = { cells: [], isHeader: inHeader }; break;
      case 'tr_close': if (cur) rows.push(cur); cur = null; break;
      case 'th_open':
      case 'td_open': {
        const inlineTok = inner[k + 1];
        const runs = inlineTok ? buildRuns(inlineTok) : [];
        if (cur) cur.cells.push(runs);
        break;
      }
    }
  }
  if (rows.length === 0) return null;
  const cols = Math.max(...rows.map(r => r.cells.length));
  return new Table({
    rows: rows.map(row => new TableRow({
      tableHeader: row.isHeader,
      children: Array.from({ length: cols }, (_, c) => {
        const runs = row.cells[c] ?? [];
        return new TableCell({
          children: runs.length > 0
            ? [new Paragraph({ children: runs, spacing: { before: 40, after: 40 } })]
            : [new Paragraph({ text: '' })],
          shading: row.isHeader ? { type: ShadingType.SOLID, color: 'FFE7CC', fill: 'FFE7CC' } : undefined,
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
        });
      }),
    })),
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
      right: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'E6E2D8' },
    },
  });
}

async function markdownToDocxBuffer(source, title = 'Document', filePath) {
  imageCache.clear();
  // imageRoot lives in the front matter, so read it before stripping.
  const imageRoot = extractImageRoot(source);
  const tokens = md.parse(preprocessMarkdown(stripFrontMatter(source)), {});
  const blocks = buildBody(tokens, imageRoot, filePath);
  if (blocks.length === 0) blocks.push(new Paragraph({ text: '' }));
  const doc = new Document({
    creator: 'SoloMD',
    title,
    description: 'Exported from SoloMD CLI',
    numbering: {
      config: [{
        reference: 'ordered-list',
        levels: [
          { level: 0, format: 'decimal', text: '%1.', alignment: AlignmentType.START },
          { level: 1, format: 'lowerLetter', text: '%2.', alignment: AlignmentType.START },
          { level: 2, format: 'lowerRoman', text: '%3.', alignment: AlignmentType.START },
        ],
      }],
    },
    sections: [{ properties: {}, children: blocks }],
  });
  return Packer.toBuffer(doc);
}

// ---------------------------------------------------------------------------
// HTML wrapper — matches app/src/lib/html-export.ts HTML_TEMPLATE
// (slimmed styles; KaTeX CSS is passed in only when the note has math)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Local linked-attachment embedding for standalone HTML — mirrors
// app/src/lib/export-attachments.ts so CLI & MCP `export_note` have parity.
// ---------------------------------------------------------------------------

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const INLINE_DATA_URI_THRESHOLD = 1 * 1024 * 1024;
const ACTIVE_WEB_MIMES = new Set(['text/html', 'image/svg+xml', 'application/xml', 'text/xml', 'text/javascript']);
const ANY_URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;
const HTML_ANCHOR_TOKEN_RE = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<a\b([^>]*?)>/gi;
const ATTACHMENT_MIME_BY_EXT = {
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip',
  tar: 'application/x-tar', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', txt: 'text/plain', log: 'text/plain', json: 'application/json', xml: 'application/xml',
  yaml: 'text/yaml', yml: 'text/yaml', html: 'text/html', htm: 'text/html', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', epub: 'application/epub+zip',
  rtf: 'application/rtf', odt: 'application/vnd.oasis.opendocument.text',
};
const ATTACHMENT_LINK_CSS = `
  a.solomd-embedded-attachment { text-decoration: none; border-bottom: 1px dashed #0b5cad; padding-inline: 2px; border-radius: 3px; cursor: pointer; }
  a.solomd-embedded-attachment::after { content: " \\2193"; font-size: 0.85em; opacity: 0.72; margin-inline-start: 2px; }
  @media print { a.solomd-embedded-attachment::after { content: none; } }`;
const ATTACHMENT_DOWNLOAD_SCRIPT = `<script>
(function(){var sc=null;function gs(){if(sc!==null)return sc;var e=document.getElementById('solomd-attachments-data');try{sc=e?(JSON.parse(e.textContent||'{}')||{}):{};}catch(_){sc={};}return sc;}
document.addEventListener('click',function(e){var l=e.target&&e.target.closest?e.target.closest('a[data-solomd-attachment]'):null;if(!l)return;var m=l.getAttribute('data-solomd-attachment')||'',fn=l.getAttribute('data-solomd-filename')||l.getAttribute('download')||'attachment',mt=l.getAttribute('data-solomd-mime')||'application/octet-stream',b64='',ok=false;
if(m==='inline'){var h=l.getAttribute('href')||'',c=h.indexOf(',');if(h.indexOf('data:')===0&&c>0){b64=h.slice(c+1);ok=true;}}else{var it=gs()[m];if(it&&typeof it.b64==='string'){b64=it.b64;if(it.mime)mt=it.mime;if(it.name)fn=it.name;ok=true;}}
if(!ok)return;try{e.preventDefault();e.stopPropagation();var bin=atob(b64),arr=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);var u=URL.createObjectURL(new Blob([arr],{type:mt})),a=document.createElement('a');a.href=u;a.download=fn;a.style.display='none';document.body.appendChild(a);a.click();document.body.removeChild(a);setTimeout(function(){try{URL.revokeObjectURL(u);}catch(_){}},60000);}catch(_){}});})();
</script>`;

function isInsideWorkspace(candidatePath, workspaceRealRoot) {
  if (!workspaceRealRoot) return true;
  try {
    const rel = path.relative(workspaceRealRoot, fs.realpathSync(candidatePath));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  } catch { return false; }
}

function embedLocalAttachmentsInHtml(rawHtml, imageRoot, filePath, workspaceRealRoot = null) {
  const decodeAttr = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const encodeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '>');
  const matches = [...rawHtml.matchAll(HTML_ANCHOR_TOKEN_RE)].filter((m) => m[1] !== undefined);
  if (!matches.length) return { html: rawHtml, embeddedCount: 0, extraScripts: '' };

  const byPath = new Map();
  let totalBytes = 0, nextId = 1;
  const plans = matches.map((match) => {
    const attrs = match[1] ?? '';
    const cm = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (/(?:^|\s)data-(?:solomd-attachment|no-jump)\s*=/i.test(attrs) || /\bmd-(?:toc__link|wikilink)\b/i.test(cm?.[1] ?? cm?.[2] ?? '')) {
      return { match, rec: null };
    }
    const hm = /(?:^|\s)href\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    const rawHref = hm ? decodeAttr(hm[2]).trim() : '';
    const sm = ANY_URI_SCHEME_RE.exec(rawHref);
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('//') || (sm && sm[1].toLowerCase() !== 'file')) return { match, rec: null };
    let decoded = rawHref.split('#')[0].split('?')[0];
    try { decoded = decodeURIComponent(decoded); } catch {}
    if (!decoded || decoded.endsWith('/') || decoded.endsWith('\\') || /\.(?:md|markdown)$/i.test(decoded)) return { match, rec: null };
    const candidatePaths = [
      resolveLocalImagePath(decoded, imageRoot, filePath),
      imageRoot ? resolveLocalImagePath(decoded, null, filePath) : null,
    ].filter((p, idx, arr) => Boolean(p) && arr.indexOf(p) === idx);
    const resolved = candidatePaths.find((p) => isInsideWorkspace(p, workspaceRealRoot) && (() => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    })()) ?? null;
    if (!resolved) return { match, rec: null };
    const key = /^[a-zA-Z]:\//.test(resolved) ? resolved.toLowerCase() : resolved;
    let rec = byPath.get(key) ?? null;
    if (rec) { rec.refCount += 1; } else {
      try {
        const st = fs.statSync(resolved);
        if (st.isFile() && st.size <= MAX_ATTACHMENT_BYTES && totalBytes + st.size <= MAX_TOTAL_ATTACHMENT_BYTES) {
          const buf = fs.readFileSync(resolved);
          totalBytes += buf.length;
          const name = path.basename(resolved).replace(/[\x00-\x1f/\\<>:"|?*]+/g, '_').trim() || 'attachment';
          rec = { id: `att-${nextId++}`, name, mime: ATTACHMENT_MIME_BY_EXT[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream', size: buf.length, b64: buf.toString('base64'), refCount: 1 };
          byPath.set(key, rec);
        }
      } catch {}
    }
    return { match, rec };
  });
  if (byPath.size === 0) return { html: rawHtml, embeddedCount: 0, extraScripts: '' };

  const store = {}, inlineHrefById = new Map();
  for (const rec of byPath.values()) {
    const active = ACTIVE_WEB_MIMES.has(rec.mime);
    if (!active && rec.refCount === 1 && rec.size <= INLINE_DATA_URI_THRESHOLD) {
      inlineHrefById.set(rec.id, `data:${rec.mime};base64,${rec.b64}`);
    } else {
      store[rec.id] = { name: rec.name, mime: active ? 'application/octet-stream' : rec.mime, size: rec.size, b64: rec.b64 };
    }
  }
  const upsert = (s, k, v) => {
    const r = `${k}="${encodeAttr(v)}"`, re = new RegExp(`(^|\\s)${k}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i');
    return re.test(s) ? s.replace(re, (_m, lead) => `${lead}${r}`) : `${s} ${r}`;
  };
  let out = '', cursor = 0;
  for (const { match, rec } of plans) {
    const idx = match.index ?? 0;
    out += rawHtml.slice(cursor, idx); cursor = idx + match[0].length;
    if (!rec) { out += match[0]; continue; }
    const uri = inlineHrefById.get(rec.id);
    let attrs = (match[1] ?? '')
      .replace(/(^|\s)href\s*=\s*(["'])([^"']*)\2/i, (_m, lead) => `${lead}href="${encodeAttr(uri ?? `#solomd-attachment-${rec.id}`)}"`)
      .replace(/(^|\s)target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    attrs = /(^|\s)class\s*=\s*(["'])([^"']*)\2/i.test(attrs)
      ? attrs.replace(/(^|\s)class\s*=\s*(["'])([^"']*)\2/i, (_m, lead, q, c) => `${lead}class=${q}${c.split(/\s+/).includes('solomd-embedded-attachment') ? c : `${c} solomd-embedded-attachment`}${q}`)
      : `${attrs} class="solomd-embedded-attachment"`;
    attrs = upsert(upsert(upsert(upsert(upsert(attrs, 'download', rec.name), 'data-solomd-attachment', uri ? 'inline' : rec.id), 'data-solomd-filename', rec.name), 'data-solomd-mime', ACTIVE_WEB_MIMES.has(rec.mime) ? 'application/octet-stream' : rec.mime), 'data-solomd-size', String(rec.size));
    out += `<a${attrs}>`;
  }
  out += rawHtml.slice(cursor);
  const storeJson = Object.keys(store).length ? JSON.stringify(store).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') : '';
  return { html: out, embeddedCount: byPath.size, extraScripts: [storeJson ? `<script id="solomd-attachments-data" type="application/json">${storeJson}</script>` : '', ATTACHMENT_DOWNLOAD_SCRIPT].filter(Boolean).join('\n') };
}

function htmlDoc(title, body, headCss = '', extraCss = '', extraBodyScripts = '') {
  const esc = (s) => s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
${headCss ? `<style>${headCss}</style>\n` : ''}<style>
  body { max-width: 760px; margin: 56px auto; padding: 0 56px 96px; font: 16px/1.75 system-ui, sans-serif; color: #1f1d1a; }
  h1 { font-size: 2.15em; border-bottom: 2px solid #ff9f40; padding-bottom: .35em; }
  h2 { font-size: 1.55em; border-bottom: 1px solid #e6e2d8; padding-bottom: .25em; }
  blockquote { border-left: 4px solid #ff9f40; margin: 1.4em 0; padding: .5em 1.2em; color: #6a6560; font-style: italic; background: linear-gradient(to right, #ffe7cc 0%, transparent 40%); border-radius: 0 4px 4px 0; }
  code { font-family: monospace; background: #f3efe7; padding: .15em .45em; border-radius: 4px; color: #8a4a00; }
  pre { background: #f3efe7; padding: 16px 20px; border-radius: 8px; overflow-x: auto; }
  table { border-collapse: collapse; margin: 1.4em 0; width: 100%; }
  th, td { border: 1px solid #e6e2d8; padding: 8px 14px; text-align: left; }
  thead th { background: #ffe7cc; font-weight: 700; border-bottom: 2px solid #ff9f40; }${extraCss}
</style>
</head>
<body>
${body}${extraBodyScripts ? `\n${extraBodyScripts}` : ''}
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.input) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const inputPath = path.resolve(args.input);
  if (!fs.existsSync(inputPath)) {
    console.error(`solomd-export: input not found: ${inputPath}`);
    process.exit(2);
  }

  autoNumberHeadings = !!args.numberHeadings;
  const source = fs.readFileSync(inputPath, 'utf8');
  const baseName = path.basename(inputPath).replace(/\.[^.]+$/, '');
  const dir = path.dirname(inputPath);
  const fmt = args.format.toLowerCase();
  const validFormats = ['html', 'md', 'txt', 'docx', 'epub', 'odt', 'latex', 'tex', 'rtf'];
  if (!validFormats.includes(fmt)) {
    console.error(`solomd-export: unknown format: ${fmt} (try ${validFormats.join('|')})`);
    process.exit(2);
  }

  const ext = fmt === 'latex' ? 'tex' : fmt;
  const outPath = args.output ?? path.join(dir, `${baseName}.${ext}`);

  switch (fmt) {
    case 'html': {
      const imageRoot = extractImageRoot(source);
      const workspaceRealRoot = args.workspace
        ? (() => { try { return fs.realpathSync(path.resolve(args.workspace)); } catch { return path.resolve(args.workspace); } })()
        : null;
      let body = renderHtml(stripFrontMatter(source));
      let extraCss = '';
      let extraBodyScripts = '';
      if (args.embedAttachments) {
        const embedded = embedLocalAttachmentsInHtml(body, imageRoot, inputPath, workspaceRealRoot);
        body = embedded.html;
        if (embedded.embeddedCount > 0) {
          extraCss = ATTACHMENT_LINK_CSS;
          extraBodyScripts = embedded.extraScripts;
        }
      }
      if (args.toc) {
        const headings = [];
        body = body.replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/gi, (full, lvl, attrs, inner) => {
          const text = inner.replace(/<[^>]+>/g, '').trim();
          const idMatch = /\bid="([^"]+)"/i.exec(attrs);
          const id = idMatch ? idMatch[1] : `h-${headings.length + 1}`;
          headings.push({ level: Number(lvl), id, text });
          if (idMatch) return full;
          return `<h${lvl}${attrs} id="${id}">${inner}</h${lvl}>`;
        });
        if (headings.length > 0) {
          const items = headings
            .map((h) => `<li style="margin-left:${(h.level - 1) * 16}px"><a href="#${h.id}">${h.text}</a></li>`)
            .join('\n');
          body = `<nav class="md-toc"><h2>Table of Contents</h2><ul>\n${items}\n</ul></nav>\n${body}`;
        }
      }
      const headCss = hasKatex(body) ? standaloneKatexCss() : '';
      fs.writeFileSync(outPath, htmlDoc(baseName, body, headCss, extraCss, extraBodyScripts), 'utf8');
      break;
    }
    case 'md': {
      fs.writeFileSync(outPath, source, 'utf8');
      break;
    }
    case 'txt': {
      fs.writeFileSync(outPath, stripMarkdown(stripFrontMatter(source)), 'utf8');
      break;
    }
    case 'docx': {
      // The file path lets relative image paths resolve against the
      // note's folder; without it every `![x](attachments/x.png)` became
      // a text placeholder.
      const buf = await markdownToDocxBuffer(source, baseName, inputPath);
      fs.writeFileSync(outPath, buf);
      break;
    }
    case 'epub':
    case 'odt':
    case 'latex':
    case 'tex':
    case 'rtf': {
      const { execFileSync } = await import('node:child_process');
      const os = await import('node:os');
      const pandocFmt = fmt === 'tex' ? 'latex' : fmt;
      const pandocArgs = [
        inputPath,
        '--from=markdown+tex_math_dollars+pipe_tables+task_lists+strikeout+footnotes',
        `--to=${pandocFmt}`,
        '--standalone',
        `--resource-path=${dir}`,
        '-o',
        outPath,
      ];
      if (args.toc) pandocArgs.push('--toc');
      let tmpCssPath = '';
      if (pandocFmt === 'epub') {
        const epubCss = `
code { font-family: Menlo, Consolas, monospace; font-size: 0.88em; background-color: #f1f5f9; color: #0f172a; padding: 0.14em 0.38em; border-radius: 4px; border: 1px solid #e2e8f0; }
pre, div.sourceCode { background-color: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; padding: 0.85em 1em; margin: 1em 0; overflow-x: auto; line-height: 1.55; white-space: pre-wrap; word-wrap: break-word; }
div.sourceCode > pre { background-color: transparent !important; border: none !important; padding: 0 !important; margin: 0 !important; }
pre code, div.sourceCode code { background-color: transparent !important; border: none !important; padding: 0 !important; }
table { width: 100%; border-collapse: collapse; margin: 1.2em 0; font-size: 0.94em; border: 1px solid #cbd5e1; }
th, td { border: 1px solid #cbd5e1; padding: 0.52em 0.78em; text-align: left; vertical-align: top; }
thead th, tr.header th, th { background-color: #f1f5f9; color: #0f172a; font-weight: 700; border-bottom: 2px solid #94a3b8; }
tbody tr:nth-child(even) td, tr.even td { background-color: #f8fafc; }
img, svg { max-width: 100%; height: auto; }
`;
        tmpCssPath = path.join(os.tmpdir(), `solomd-cli-epub-${process.pid}-${Date.now()}.css`);
        fs.writeFileSync(tmpCssPath, epubCss, 'utf8');
        pandocArgs.push(`--css=${tmpCssPath}`);
      }
      try {
        execFileSync('pandoc', pandocArgs, { stdio: 'inherit' });
      } finally {
        if (tmpCssPath) {
          try { fs.unlinkSync(tmpCssPath); } catch {}
        }
      }
      break;
    }
  }
  console.log(outPath);
}

main().catch((e) => {
  console.error(`solomd-export: ${e?.stack ?? e}`);
  process.exit(1);
});
