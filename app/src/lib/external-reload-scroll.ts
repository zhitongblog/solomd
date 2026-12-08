/**
 * #820 — Minimal-diff & reading-anchor helpers for external/AI document reloads.
 *
 * When an AI tool (Agent panel / MCP / external CLI) modifies the currently open
 * Markdown document on disk, blindly replacing `0..doc.length` or swapping `v-html`
 * tears down block layout and jumps the viewport back to the top. These helpers
 * compute the minimal changed slice (so untouched regions & caret positions survive)
 * and locate the closest matching reading anchor line after content shifts.
 */

export interface MinimalTextChange {
  from: number;
  to: number;
  insert: string;
}

/**
 * Compute the single minimal `{ from, to, insert }` slice transforming `prevText`
 * into `nextText` using longest common prefix and non-overlapping longest common
 * suffix. Returns `null` when both strings are identical.
 */
export function computeMinimalTextChange(
  prevText: string,
  nextText: string,
): MinimalTextChange | null {
  if (prevText === nextText) return null;
  const prevLen = prevText.length;
  const nextLen = nextText.length;
  const minLen = Math.min(prevLen, nextLen);

  let prefix = 0;
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(prevLen - 1 - suffix) === nextText.charCodeAt(nextLen - 1 - suffix)
  ) {
    suffix += 1;
  }

  return {
    from: prefix,
    to: prevLen - suffix,
    insert: nextText.slice(prefix, nextLen - suffix),
  };
}

function normalizeAnchorSnippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Given the 1-based line number the user was viewing at the top of the viewport
 * and its non-empty text snippet, find the nearest matching 1-based line in
 * `newLines` after an external/AI edit. Falls back to the clamped target line
 * (never jumping to line 1) when the paragraph itself was heavily rewritten.
 */
export function findNearestAnchorLine(
  newLines: readonly string[],
  targetLine1Based: number,
  anchorText: string,
  searchWindow = 80,
): number {
  const total = newLines.length;
  if (total === 0) return 1;
  const clamped = Math.max(1, Math.min(targetLine1Based, total));
  const needle = normalizeAnchorSnippet(anchorText);
  if (!needle) return clamped;

  const lineNorm = (line1: number) => normalizeAnchorSnippet(newLines[line1 - 1] ?? '');

  // 1. Exact match at the expected mapped line.
  if (lineNorm(clamped) === needle) return clamped;

  // 2. Outward search for exact trimmed match (handles insertions/deletions above).
  for (let delta = 1; delta <= searchWindow; delta += 1) {
    const down = clamped + delta;
    if (down <= total && lineNorm(down) === needle) return down;
    const up = clamped - delta;
    if (up >= 1 && lineNorm(up) === needle) return up;
  }

  // 3. Outward search for prefix/substring match (handles light in-place edits).
  const shortNeedle = needle.slice(0, Math.min(needle.length, 32));
  if (shortNeedle.length >= 6) {
    for (let delta = 0; delta <= searchWindow; delta += 1) {
      const candidates = delta === 0 ? [clamped] : [clamped + delta, clamped - delta];
      for (const c of candidates) {
        if (c < 1 || c > total) continue;
        const norm = lineNorm(c);
        if (norm.includes(shortNeedle) || (norm.length >= 6 && needle.includes(norm))) {
          return c;
        }
      }
    }
  }

  return clamped;
}
