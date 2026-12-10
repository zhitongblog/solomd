/**
 * plain-code-fence.ts — Typora-style fenced code block parsing and live
 * highlight.js mirror rendering for the Windows plain-block live editor (#774).
 *
 * Keeps the editable <textarea> scoped strictly to the code body (hiding raw
 * opening/closing ``` fences while editing in Live Edit mode when
 * `alwaysShowMarkers` is off) and renders a same-metrics `hljs` backdrop so
 * SQL/JS/Python/etc. stay syntax-highlighted on every keystroke without
 * breaking Windows CJK IME composition.
 */
import type { HLJSApi } from 'highlight.js';
import { escapePlainHtml } from './plain-markers.ts';

export interface ParsedCodeFence {
  /** Leading indentation before the opening fence (e.g. '' or '  '). */
  indent: string;
  /** Opening fence characters (e.g. '```' or '~~~'). */
  openMarker: string;
  /** Full opening fence line verbatim (e.g. '```sql'). */
  openLine: string;
  /** Trimmed info string / language tag (e.g. 'sql', 'SQL', 'python', ''). */
  lang: string;
  /** Editable code body between opening and closing fences. */
  body: string;
  /** Full closing fence line verbatim (e.g. '```'). */
  closeLine: string;
  /** Offset of `body` start relative to block.text (`openLine.length + 1`). */
  bodyStart: number;
  /** Offset of `body` end relative to block.text (`bodyStart + body.length`). */
  bodyEnd: number;
  /** True when the source originally had only 2 lines (` ```sql\n``` `) with no body line yet. */
  compactTwoLine: boolean;
}

/** Special visual fences rendered as diagrams/boards rather than code editors. */
const NON_CODE_FENCE_LANGS = new Set([
  'mermaid',
  'plantuml',
  'puml',
  'markmap',
  'mm',
  'excalidraw',
  'tldraw',
]);

/** Common language aliases mapped to highlight.js registered grammar names. */
const PLAIN_CODE_HLJS_ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  py3: 'python',
  rb: 'ruby',
  rs: 'rust',
  cs: 'csharp',
  'c#': 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  kt: 'kotlin',
  kts: 'kotlin',
  sh: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ksh: 'bash',
  shell: 'bash',
  console: 'shell',
  terminal: 'shell',
  ps1: 'bash',
  powershell: 'bash',
  pwsh: 'bash',
  bat: 'bash',
  cmd: 'bash',
  yml: 'yaml',
  toml: 'ini',
  conf: 'ini',
  cfg: 'ini',
  env: 'ini',
  dotenv: 'ini',
  properties: 'ini',
  md: 'markdown',
  markdown: 'markdown',
  html: 'xml',
  htm: 'xml',
  xhtml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  mysql: 'sql',
  pgsql: 'sql',
  postgresql: 'sql',
  postgres: 'sql',
  sqlite: 'sql',
  plsql: 'sql',
  tsql: 'sql',
  mssql: 'sql',
  oracle: 'sql',
  hive: 'sql',
  ddl: 'sql',
  dml: 'sql',
  golang: 'go',
  objc: 'objectivec',
  'obj-c': 'objectivec',
  pl: 'perl',
  make: 'makefile',
  mk: 'makefile',
  dockerfile: 'bash',
  docker: 'bash',
  patch: 'diff',
  gql: 'graphql',
  ahk: 'autohotkey',
  gawk: 'awk',
  mawk: 'awk',
  nawk: 'awk',
  vb: 'vbnet',
  jsonc: 'json',
  json5: 'json',
  txt: 'plaintext',
  text: 'plaintext',
  plain: 'plaintext',
};

/**
 * Parse a closed Markdown fenced code block (` ```lang\n...\n``` ` or ` ~~~ `)
 * into its opening fence, editable body, and closing fence.
 *
 * Returns `null` for unclosed fences (e.g. while the user is still typing
 * ` ```sql ` before pressing Enter), non-fence blocks, and special diagram
 * fences (`mermaid`, `plantuml`, `tldraw`, `excalidraw`, `markmap`).
 */
export function parseClosedCodeFence(blockText: string): ParsedCodeFence | null {
  if (!blockText || !blockText.includes('\n')) return null;

  const firstNl = blockText.indexOf('\n');
  const openLine = blockText.slice(0, firstNl);
  const openMatch = /^([ \t]*)(`{3,}|~{3,})([^\r\n]*)$/.exec(openLine);
  if (!openMatch) return null;

  const indent = openMatch[1];
  const openMarker = openMatch[2];
  const fenceChar = openMarker[0];
  const rawInfo = openMatch[3];
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (fenceChar === '`' && rawInfo.includes('`')) return null;

  const lang = rawInfo.trim();
  const primaryToken = lang.split(/\s+/)[0]?.toLowerCase() ?? '';
  if (primaryToken && NON_CODE_FENCE_LANGS.has(primaryToken)) return null;

  const lastNl = blockText.lastIndexOf('\n');
  const closeLine = blockText.slice(lastNl + 1);
  const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(closeLine);
  if (!closeMatch) return null;
  const closeMarker = closeMatch[1];
  if (closeMarker[0] !== fenceChar || closeMarker.length < openMarker.length) return null;

  const compactTwoLine = lastNl === firstNl;
  const bodyStart = firstNl + 1;
  const body = compactTwoLine ? '' : blockText.slice(bodyStart, lastNl);
  const bodyEnd = bodyStart + body.length;

  return {
    indent,
    openMarker,
    openLine,
    lang,
    body,
    closeLine,
    bodyStart,
    bodyEnd,
    compactTwoLine,
  };
}

/** Reassemble a closed code fence block after editing its code body. */
export function rebuildCodeFenceBody(parsed: ParsedCodeFence, nextBody: string): string {
  return `${parsed.openLine}\n${nextBody}\n${parsed.closeLine}`;
}

/** Reassemble a closed code fence block after changing its language tag. */
export function rebuildCodeFenceLang(parsed: ParsedCodeFence, nextLang: string): string {
  // Strip newlines and backticks (forbidden in CommonMark backtick info strings).
  let cleaned = nextLang.replace(/[\r\n]/g, '').trim();
  if (parsed.openMarker[0] === '`') {
    cleaned = cleaned.replace(/`/g, '');
  }
  const nextOpenLine = `${parsed.indent}${parsed.openMarker}${cleaned}`;
  if (parsed.compactTwoLine && parsed.body === '') {
    return `${nextOpenLine}\n\n${parsed.closeLine}`;
  }
  return `${nextOpenLine}\n${parsed.body}\n${parsed.closeLine}`;
}

/** Map a fence info string (e.g. `SQL`, `py`, `ts title="a.ts"`) to an hljs language name. */
export function resolvePlainCodeHljsLang(rawLang: string): string {
  const token = rawLang.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!token) return '';
  return PLAIN_CODE_HLJS_ALIASES[token] ?? token;
}

const MAX_MIRROR_HIGHLIGHT_CHARS = 48_000;
const MIRROR_CACHE_MAX = 200;
const mirrorCache = new Map<string, string>();

/**
 * Render syntax-highlighted inner HTML for the `<code class="hljs">` backdrop
 * stacked beneath the transparent `<textarea>` of an active fenced code block.
 *
 * Preserves exact line count & trailing empty lines so the mirror's box metrics
 * stay pixel-aligned with the `<textarea>`.
 */
export function renderPlainCodeMirror(
  code: string,
  rawLang: string,
  hljs: Pick<HLJSApi, 'getLanguage' | 'highlight'> | null,
): string {
  // Trailing newline (or empty body) needs a trailing `\n` inside `<pre><code>`
  // so HTML doesn't collapse the final empty line that `<textarea>` renders.
  const suffix = code === '' || code.endsWith('\n') ? '\n' : '';
  if (code === '') return suffix;

  const mapped = resolvePlainCodeHljsLang(rawLang);
  if (!hljs || !mapped || mapped === 'plaintext' || code.length > MAX_MIRROR_HIGHLIGHT_CHARS) {
    return escapePlainHtml(code) + suffix;
  }

  const cacheKey = `${mapped}\0${code}`;
  const hit = mirrorCache.get(cacheKey);
  if (hit !== undefined) {
    mirrorCache.delete(cacheKey);
    mirrorCache.set(cacheKey, hit);
    return hit;
  }

  let highlighted: string;
  try {
    if (hljs.getLanguage(mapped)) {
      highlighted = hljs.highlight(code, { language: mapped, ignoreIllegals: true }).value;
    } else {
      highlighted = escapePlainHtml(code);
    }
  } catch {
    highlighted = escapePlainHtml(code);
  }

  const out = highlighted + suffix;
  if (mirrorCache.size >= MIRROR_CACHE_MAX) {
    const oldest = mirrorCache.keys().next().value;
    if (oldest !== undefined) mirrorCache.delete(oldest);
  }
  mirrorCache.set(cacheKey, out);
  return out;
}
