/**
 * #825 — Obsidian-style wikilink target parsing (`[[note#^blockid]]`,
 * `[[note#heading]]`, `[[C:/.../note.md#^blockid]]`, `[[/Users/.../note.md]]`)
 * and `^blockid` anchor scanning for workspace and standalone local `.md` files.
 */

export interface ParsedWikilink {
  /** Note name, relative path, or absolute local path (empty for same-file `[[#...]]`). */
  target: string;
  /** Optional fragment after `#` (either a heading text or `^blockid`). */
  heading?: string;
  /** Extracted block ID (without leading `^`) when `heading` starts with `^`. */
  blockId?: string;
  /** Optional display alias after `|`. */
  alias?: string;
  /** True when `target` is a Windows drive, UNC, or POSIX absolute filesystem path. */
  isAbsolutePath: boolean;
}

export interface BlockAnchor {
  id: string;
  line: number; // 1-based
  preview: string;
}

const BLOCK_ID_LINE_RE = /^(.*?)(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * True when `raw` looks like a local absolute filesystem path:
 *   - Windows drive path: `C:/...` or `C:\...`
 *   - Windows UNC path: `\\server\share\...`
 *   - POSIX absolute path: `/Users/...`, `/home/...`, `/tmp/...`
 *   - `file:///...` URI
 */
export function isAbsoluteLocalPath(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^\\\\[^\\]/.test(s)) return true;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  return false;
}

/**
 * Normalize a local absolute path written inside a wikilink (stripping optional
 * `file://` prefix and decoding URI escapes).
 */
export function normalizeAbsoluteLocalPath(raw: string): string {
  let s = (raw || '').trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:(?:\/\/(?:localhost)?)?/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      /* keep raw */
    }
    if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
      s = s.slice(1);
    }
  }
  return s;
}

/**
 * Parse the inner text of `[[...]]` into target, `#heading` / `#^blockid`,
 * `|alias`, and absolute-path classification.
 */
export function parseWikilinkTarget(rawInner: string): ParsedWikilink {
  let rest = (rawInner || '').trim();
  let alias: string | undefined;
  let heading: string | undefined;

  const pipeIdx = rest.indexOf('|');
  if (pipeIdx >= 0) {
    alias = rest.slice(pipeIdx + 1).trim() || undefined;
    rest = rest.slice(0, pipeIdx).trim();
  }

  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    heading = rest.slice(hashIdx + 1).trim() || undefined;
    rest = rest.slice(0, hashIdx).trim();
  }

  const blockId =
    heading && heading.startsWith('^') && heading.length > 1
      ? heading.slice(1).trim() || undefined
      : undefined;

  const isAbs = isAbsoluteLocalPath(rest);
  const target = isAbs ? normalizeAbsoluteLocalPath(rest) : rest;

  return {
    target,
    heading,
    blockId,
    alias,
    isAbsolutePath: isAbs,
  };
}

/**
 * Extract all Obsidian `^blockid` anchors in a Markdown document (ignoring
 * fenced code blocks). Returns 1-based line numbers.
 */
export function extractBlockIds(markdown: string): BlockAnchor[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const out: BlockAnchor[] = [];
  let inFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = marker[0];
      } else if (marker[0] === inFence) {
        inFence = null;
      }
      continue;
    }
    if (inFence) continue;

    const m = BLOCK_ID_LINE_RE.exec(line);
    if (m) {
      const id = m[2];
      const preview = m[1].trim();
      out.push({ id, line: i + 1, preview });
    }
  }
  return out;
}

/**
 * Find the 1-based line number of an Obsidian `^blockid` anchor in `markdown`.
 * Exact case matches win first; falls back to case-insensitive matching.
 */
export function findBlockIdLine(markdown: string, rawBlockId: string): number | null {
  const clean = (rawBlockId || '').trim().replace(/^\^/, '');
  if (!clean) return null;
  const anchors = extractBlockIds(markdown);
  const exact = anchors.find((a) => a.id === clean);
  if (exact) return exact.line;
  const lc = clean.toLowerCase();
  const folded = anchors.find((a) => a.id.toLowerCase() === lc);
  return folded ? folded.line : null;
}
