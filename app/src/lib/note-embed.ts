/**
 * #837 — Obsidian-style Markdown note & block embeds:
 *   - `![[Note]]`                  → embed whole note (YAML frontmatter stripped)
 *   - `![[Note#Heading]]`          → embed section under Heading until next same/higher heading
 *   - `![[Note#^block-id]]`        → embed specific block carrying `^block-id`
 *   - `![[E:/path/to/Note.md]]`    → embed standalone absolute local Markdown file
 *   - `![[#Heading]]` / `![[#^id]]`→ embed heading/block from the current note itself
 *   - `![[Note|Custom Title]]`     → custom header label for the embedded card
 *
 * Image embeds (`![[pic.png]]`, `![[pic.webp|300]]`, etc.) are excluded so they
 * continue flowing through `image_extended` / `ImageWidget`.
 */

import {
  findBlockIdLine,
  isAbsoluteLocalPath,
  normalizeAbsoluteLocalPath,
  parseWikilinkTarget,
  type ParsedWikilink,
} from './obsidian-wikilinks';

const EMBED_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?|heic)$/i;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const BLOCK_ID_TRAILING_RE = /(?:^|\s)\^[a-zA-Z0-9_-]+\s*$/;

export interface ParsedNoteEmbed extends ParsedWikilink {
  raw: string;
  display: string;
}

export interface EmbedIndexEntry {
  path: string;
  stem?: string;
  title?: string | null;
  frontmatter?: Record<string, unknown> | null;
}

export interface ResolvedNoteEmbed {
  status: 'ok' | 'missing' | 'cycle' | 'section-missing';
  resolvedPath: string | null;
  markdown: string;
  display: string;
}

/**
 * True when an `![[...]]` inner target refers to a Markdown note / block embed
 * rather than an image attachment (`![[photo.png]]`).
 */
export function isNoteEmbedTarget(rawInner: string): boolean {
  const parsed = parseWikilinkTarget(rawInner);
  if (!parsed.target && !parsed.heading) return false;
  if (parsed.target && EMBED_IMAGE_EXT_RE.test(parsed.target.trim())) {
    return false;
  }
  return true;
}

export function parseNoteEmbed(rawInner: string): ParsedNoteEmbed | null {
  if (!isNoteEmbedTarget(rawInner)) return null;
  const parsed = parseWikilinkTarget(rawInner);
  const display =
    parsed.alias ||
    (parsed.heading
      ? parsed.target
        ? `${leafDisplayName(parsed.target)} › ${parsed.heading}`
        : parsed.heading
      : leafDisplayName(parsed.target));
  return {
    ...parsed,
    raw: rawInner.trim(),
    display,
  };
}

function leafDisplayName(target: string): string {
  const clean = (target || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const seg = clean.split('/').pop() || clean;
  return seg.replace(/\.md$/i, '') || clean;
}

export function normalizeEmbedPathKey(path: string): string {
  return (path || '')
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** Strip leading YAML frontmatter (`---\n...\n---`) from an embedded whole note. */
export function stripYamlFrontmatter(markdown: string): string {
  if (!markdown) return '';
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
}

function headingSlug(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\w\-\u4e00-\u9fff]/g, '');
}

/**
 * Extract the section beginning at ATX heading `headingQuery` up to (not
 * including) the next heading of equal or higher rank.
 */
export function extractHeadingSection(markdown: string, headingQuery: string): string | null {
  const target = (headingQuery || '').trim();
  if (!target || !markdown) return null;
  const targetLc = target.toLowerCase();
  const targetSlug = headingSlug(target);
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');

  let fenceChar = '';
  let fenceLen = 0;
  const headings: Array<{ lineIdx: number; level: number; text: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[1];
      const rest = fm[2];
      if (!fenceChar) {
        if (marker[0] !== '`' || !rest.includes('`')) {
          fenceChar = marker[0];
          fenceLen = marker.length;
          continue;
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(rest)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const cleanText = hm[2].replace(BLOCK_ID_TRAILING_RE, '').trim();
      headings.push({ lineIdx: i, level: hm[1].length, text: cleanText });
    }
  }

  let matchedIdx = headings.findIndex((h) => h.text === target);
  if (matchedIdx < 0) {
    matchedIdx = headings.findIndex((h) => h.text.toLowerCase() === targetLc);
  }
  if (matchedIdx < 0 && targetSlug) {
    matchedIdx = headings.findIndex((h) => headingSlug(h.text) === targetSlug);
  }
  if (matchedIdx < 0) return null;

  const matched = headings[matchedIdx];
  let endLine = lines.length;
  for (let j = matchedIdx + 1; j < headings.length; j++) {
    if (headings[j].level <= matched.level) {
      endLine = headings[j].lineIdx;
      break;
    }
  }
  return lines.slice(matched.lineIdx, endLine).join('\n').trim();
}

/**
 * Extract the Markdown block carrying Obsidian `^blockId` (paragraph, heading,
 * list item, blockquote, table, or code block immediately preceding a
 * standalone `^blockId` line) with the trailing `^blockId` marker stripped.
 */
export function extractBlockSlice(markdown: string, rawBlockId: string): string | null {
  const lineNo = findBlockIdLine(markdown, rawBlockId);
  if (!lineNo) return null;
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const idx = lineNo - 1;
  if (idx < 0 || idx >= lines.length) return null;

  const anchorLine = lines[idx];
  const strippedAnchor = anchorLine.replace(BLOCK_ID_TRAILING_RE, '');

  // Case 1: Standalone `^block-id` on its own line immediately following a block
  // (e.g. a table, code fence, callout, or paragraph). Capture that preceding block.
  if (strippedAnchor.trim() === '') {
    let end = idx - 1;
    while (end >= 0 && lines[end].trim() === '') end--;
    if (end < 0) return null;
    // Preceding fenced code block
    if (/^\s{0,3}(`{3,}|~{3,})\s*$/.test(lines[end])) {
      const fenceCh = lines[end].trim()[0];
      let start = end - 1;
      while (start >= 0 && !new RegExp(`^\\s{0,3}${fenceCh}{3,}`).test(lines[start])) {
        start--;
      }
      return lines.slice(Math.max(0, start), end + 1).join('\n').trim();
    }
    let start = end;
    while (start > 0 && lines[start - 1].trim() !== '') start--;
    return lines.slice(start, end + 1).join('\n').trim();
  }

  // Case 2: ATX heading carrying `^block-id` → return the heading section
  if (/^#{1,6}\s+/.test(strippedAnchor)) {
    const cleanHeading = strippedAnchor.replace(/^#{1,6}\s+/, '').replace(/\s*#*\s*$/, '').trim();
    return extractHeadingSection(markdown, cleanHeading) ?? strippedAnchor.trim();
  }

  // Case 3: List item line carrying `^block-id` → return that item and any indented children
  const listMatch = /^(\s*)(?:[-+*]|\d+[.)])\s+/.exec(anchorLine);
  if (listMatch) {
    const baseIndent = listMatch[1].length;
    const out = [strippedAnchor];
    for (let j = idx + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') break;
      const ind = /^(\s*)/.exec(lines[j])?.[1].length ?? 0;
      if (ind <= baseIndent && /^(?:\s*)(?:[-+*]|\d+[.)])\s+/.test(lines[j])) break;
      out.push(lines[j]);
    }
    return out.join('\n').trim();
  }

  // Case 4: Paragraph / blockquote / table block containing `^block-id` at its end
  let start = idx;
  while (start > 0 && lines[start - 1].trim() !== '' && !/^#{1,6}\s+/.test(lines[start - 1])) {
    start--;
  }
  const slice = lines.slice(start, idx + 1);
  slice[slice.length - 1] = strippedAnchor;
  return slice.join('\n').trim();
}

export function extractEmbeddedMarkdown(
  markdown: string,
  opts: { heading?: string; blockId?: string },
): string | null {
  if (opts.blockId) {
    return extractBlockSlice(markdown, opts.blockId);
  }
  if (opts.heading) {
    return extractHeadingSection(markdown, opts.heading);
  }
  return stripYamlFrontmatter(markdown).trim();
}

function dirOfPath(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? norm.slice(0, slash) : '';
}

function joinRelativePath(baseDir: string, rel: string): string {
  const cleanBase = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleanBase ? cleanBase.split('/') : [];
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 1 || (parts.length === 1 && !/^[a-zA-Z]:$/.test(parts[0]))) {
        parts.pop();
      }
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

/**
 * Synchronously resolve a wikilink note target against the workspace index,
 * relative paths, or explicit absolute local paths.
 */
export function resolveEmbedCandidatePaths(
  target: string,
  currentFilePath?: string | null,
  entries: readonly EmbedIndexEntry[] = [],
): string[] {
  const clean = (target || '').trim();
  if (!clean) {
    return currentFilePath ? [currentFilePath] : [];
  }

  // 1. Explicit absolute filesystem path (`E:/.../note.md`, `/Users/.../note.md`, `file:///...`)
  if (isAbsoluteLocalPath(clean)) {
    const normalized = normalizeAbsoluteLocalPath(clean);
    const out = [normalized];
    if (!/\.md$/i.test(normalized)) out.push(`${normalized}.md`);
    return out;
  }

  const norm = clean.replace(/\\/g, '/');
  const noExt = norm.replace(/\.md$/i, '');
  const lc = noExt.toLowerCase();
  const candidates: string[] = [];
  const pushUnique = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  // 2. Workspace index matching (exact stem → title → frontmatter alias → path suffix)
  if (entries.length > 0) {
    for (const e of entries) {
      const stem = (e.stem || e.path.replace(/\\/g, '/').split('/').pop()?.replace(/\.md$/i, '') || '').toLowerCase();
      if (stem === lc) pushUnique(e.path);
    }
    for (const e of entries) {
      if (e.title && e.title.trim().toLowerCase() === lc) pushUnique(e.path);
    }
    for (const e of entries) {
      const fm = e.frontmatter;
      if (!fm) continue;
      const raw = fm['aliases'] ?? fm['alias'];
      if (typeof raw === 'string' && raw.trim().toLowerCase() === lc) pushUnique(e.path);
      else if (Array.isArray(raw)) {
        for (const v of raw) {
          if (typeof v === 'string' && v.trim().toLowerCase() === lc) pushUnique(e.path);
        }
      }
    }
    const normLc = norm.toLowerCase();
    for (const e of entries) {
      const p = e.path.replace(/\\/g, '/').toLowerCase();
      if (p.endsWith(`/${normLc}`) || p.endsWith(`/${lc}`) || p.endsWith(`/${lc}.md`)) {
        pushUnique(e.path);
      }
    }
  }

  // 3. Relative to the current document's directory (works for standalone files outside a workspace too!)
  if (currentFilePath) {
    const baseDir = dirOfPath(currentFilePath);
    if (baseDir) {
      const rel = joinRelativePath(baseDir, norm);
      pushUnique(rel);
      if (!/\.md$/i.test(rel)) pushUnique(`${rel}.md`);
    }
  }

  return candidates;
}

export type NoteFileReader = (path: string) => Promise<string | null>;

async function defaultTauriNoteReader(path: string): Promise<string | null> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return null;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<string | { content?: string }>('read_file', { path });
    if (typeof res === 'string') return res;
    if (res && typeof res.content === 'string') return res.content;
    return null;
  } catch {
    return null;
  }
}

/**
 * Load and extract the embedded Markdown for `rawInner` (`![[rawInner]]`).
 * Supports cycle detection via `visited` and optional custom `readFile` (for tests).
 */
export async function loadNoteEmbed(
  rawInner: string,
  opts: {
    currentFilePath?: string | null;
    currentContent?: string;
    entries?: readonly EmbedIndexEntry[];
    readFile?: NoteFileReader;
    visited?: ReadonlySet<string>;
  } = {},
): Promise<ResolvedNoteEmbed> {
  const parsed = parseNoteEmbed(rawInner);
  if (!parsed) {
    return { status: 'missing', resolvedPath: null, markdown: '', display: rawInner };
  }

  const visited = opts.visited ?? new Set<string>();
  const reader = opts.readFile ?? defaultTauriNoteReader;

  // Same-file embed (`![[#Heading]]` or `![[#^blockid]]`)
  if (!parsed.target) {
    let source = opts.currentContent;
    if (source === undefined && opts.currentFilePath) {
      source = (await reader(opts.currentFilePath)) ?? undefined;
    }
    if (source === undefined) {
      return { status: 'missing', resolvedPath: opts.currentFilePath ?? null, markdown: '', display: parsed.display };
    }
    const extracted = extractEmbeddedMarkdown(source, {
      heading: parsed.heading,
      blockId: parsed.blockId,
    });
    if (extracted === null) {
      return { status: 'section-missing', resolvedPath: opts.currentFilePath ?? null, markdown: '', display: parsed.display };
    }
    return { status: 'ok', resolvedPath: opts.currentFilePath ?? null, markdown: extracted, display: parsed.display };
  }

  const candidates = resolveEmbedCandidatePaths(parsed.target, opts.currentFilePath, opts.entries);

  // Also try Rust workspace_index_resolve when running inside Tauri and local index didn't match
  if (
    candidates.length === 0 &&
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window
  ) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const resolved = await invoke<string | null>('workspace_index_resolve', { target: parsed.target });
      if (resolved) candidates.push(resolved);
    } catch {
      /* ignore */
    }
  }

  for (const candidate of candidates) {
    const key = normalizeEmbedPathKey(candidate);
    if (visited.has(key)) {
      return { status: 'cycle', resolvedPath: candidate, markdown: '', display: parsed.display };
    }
    const content = await reader(candidate);
    if (content === null) continue;
    const extracted = extractEmbeddedMarkdown(content, {
      heading: parsed.heading,
      blockId: parsed.blockId,
    });
    if (extracted === null) {
      return { status: 'section-missing', resolvedPath: candidate, markdown: '', display: parsed.display };
    }
    return { status: 'ok', resolvedPath: candidate, markdown: extracted, display: parsed.display };
  }

  return { status: 'missing', resolvedPath: null, markdown: '', display: parsed.display };
}

const EMBED_TOKEN_RE = /!\[\[([^\[\]\n]+?)\]\]/g;

/**
 * Recursively expand Obsidian note embeds (`![[Note]]`, `![[Note#^id]]`,
 * `![[Note#Heading]]`, `![[E:/.../Note.md]]`) inside a Markdown string while
 * skipping fenced code blocks and preventing cycles (`maxDepth = 5`).
 *
 * Used by Preview hydration (for nested embeds) and Export (PDF / HTML / DOCX)
 * so exported documents include embedded chapters cleanly.
 */
export async function expandNoteEmbedsInMarkdown(
  source: string,
  opts: {
    currentFilePath?: string | null;
    entries?: readonly EmbedIndexEntry[];
    readFile?: NoteFileReader;
    visited?: ReadonlySet<string>;
    maxDepth?: number;
  } = {},
): Promise<string> {
  if (!source || !source.includes('![[')) return source;
  const maxDepth = opts.maxDepth ?? 5;
  if (maxDepth <= 0) return source;

  const baseVisited = new Set<string>(opts.visited ?? []);
  if (opts.currentFilePath) {
    baseVisited.add(normalizeEmbedPathKey(opts.currentFilePath));
  }

  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[1];
      const rest = fm[2];
      if (!fenceChar) {
        if (marker[0] !== '`' || !rest.includes('`')) {
          fenceChar = marker[0];
          fenceLen = marker.length;
          out.push(line);
          continue;
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(rest)) {
        fenceChar = '';
        fenceLen = 0;
        out.push(line);
        continue;
      }
    }
    if (fenceChar || !line.includes('![[')) {
      out.push(line);
      continue;
    }

    // Collect matches outside inline code spans (`...`)
    const masked = line.replace(/`+[^`]*`+/g, (m) => ' '.repeat(m.length));
    EMBED_TOKEN_RE.lastIndex = 0;
    const matches: Array<{ start: number; end: number; inner: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = EMBED_TOKEN_RE.exec(masked)) !== null) {
      const inner = line.slice(m.index + 3, m.index + m[0].length - 2);
      if (isNoteEmbedTarget(inner)) {
        matches.push({ start: m.index, end: m.index + m[0].length, inner });
      }
    }
    if (matches.length === 0) {
      out.push(line);
      continue;
    }

    let rebuilt = '';
    let cursor = 0;
    for (const hit of matches) {
      rebuilt += line.slice(cursor, hit.start);
      cursor = hit.end;
      const loaded = await loadNoteEmbed(hit.inner, {
        currentFilePath: opts.currentFilePath,
        currentContent: source,
        entries: opts.entries,
        readFile: opts.readFile,
        visited: baseVisited,
      });
      if (loaded.status === 'ok') {
        const nextVisited = new Set(baseVisited);
        if (loaded.resolvedPath) nextVisited.add(normalizeEmbedPathKey(loaded.resolvedPath));
        const expandedChild = await expandNoteEmbedsInMarkdown(loaded.markdown, {
          currentFilePath: loaded.resolvedPath ?? opts.currentFilePath,
          entries: opts.entries,
          readFile: opts.readFile,
          visited: nextVisited,
          maxDepth: maxDepth - 1,
        });
        rebuilt += expandedChild;
      } else if (loaded.status === 'cycle') {
        rebuilt += `> ⚠️ 检测到循环嵌入：\`${loaded.display}\``;
      } else if (loaded.status === 'section-missing') {
        rebuilt += `> ⚠️ 未找到嵌入章节/块：\`${loaded.display}\``;
      } else {
        rebuilt += `> ⚠️ 未找到嵌入笔记：\`${loaded.display}\``;
      }
    }
    rebuilt += line.slice(cursor);
    out.push(rebuilt);
  }

  return out.join('\n');
}
