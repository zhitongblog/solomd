/**
 * #804 — WinMerge / Beyond Compare-style side-by-side line & inline diff engine
 * for SyncConflictModal.
 *
 * Pure, dependency-free TypeScript kernel:
 *  - Aligns working copy (left) and conflict copy (right) into synchronized rows
 *    with 1-based line numbers on both sides.
 *  - Pairs adjacent deletions + additions into `modify` rows and computes
 *    character/word-level inline highlight spans (CJK-aware tokenization so
 *    Chinese prose diffs cleanly character-by-character while Latin identifiers
 *    and numbers stay grouped as words).
 *  - Tracks contiguous diff hunks for Prev/Next diff navigation and per-hunk
 *    resolution ("Use Working", "Use Conflict", "Keep Both").
 */

export interface InlineDiffSpan {
  kind: 'equal' | 'del' | 'add';
  text: string;
}

export interface SideBySideRow {
  kind: 'equal' | 'modify' | 'del' | 'add';
  /** 0-based hunk index for changed rows, or -1 for equal context rows. */
  hunkIndex: number;
  leftLineNo: number | null;
  leftText: string;
  leftSpans?: InlineDiffSpan[];
  rightLineNo: number | null;
  rightText: string;
  rightSpans?: InlineDiffSpan[];
}

export interface SideBySideHunk {
  index: number;
  rowStart: number;
  rowEnd: number;
  leftLines: string[];
  rightLines: string[];
}

export interface SideBySideDiffResult {
  rows: SideBySideRow[];
  hunks: SideBySideHunk[];
  addedLines: number;
  removedLines: number;
  modifiedLines: number;
}

/**
 * Tokenize a single line for inline diff:
 * - ASCII alphanumeric words stay intact (`foo_bar`, `123`)
 * - Whitespace runs stay grouped
 * - CJK characters & punctuation become individual tokens for pinpoint highlighting
 */
function tokenizeInline(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (/[A-Za-z0-9_]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_]/.test(line[j])) j++;
      out.push(line.slice(i, j));
      i = j;
    } else if (ch === ' ' || ch === '\t') {
      let j = i + 1;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      out.push(line.slice(i, j));
      i = j;
    } else {
      // Handle surrogate pairs cleanly
      const cp = line.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      out.push(line.slice(i, i + step));
      i += step;
    }
  }
  return out;
}

function mergeSpans(spans: InlineDiffSpan[]): InlineDiffSpan[] {
  const merged: InlineDiffSpan[] = [];
  for (const s of spans) {
    if (!s.text) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind === s.kind) {
      last.text += s.text;
    } else {
      merged.push({ kind: s.kind, text: s.text });
    }
  }
  return merged;
}

/** Compute inline word/character diff spans for a paired modified line. */
export function computeInlineDiff(
  leftLine: string,
  rightLine: string,
): { leftSpans: InlineDiffSpan[]; rightSpans: InlineDiffSpan[] } {
  if (leftLine === rightLine) {
    return {
      leftSpans: [{ kind: 'equal', text: leftLine }],
      rightSpans: [{ kind: 'equal', text: rightLine }],
    };
  }
  const a = tokenizeInline(leftLine);
  const b = tokenizeInline(rightLine);
  // Trim common prefix & suffix first for speed
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const leftSpans: InlineDiffSpan[] = [];
  const rightSpans: InlineDiffSpan[] = [];

  if (prefix > 0) {
    const pre = a.slice(0, prefix).join('');
    leftSpans.push({ kind: 'equal', text: pre });
    rightSpans.push({ kind: 'equal', text: pre });
  }

  // Guard quadratic DP on unusually long single lines (e.g. minified blobs)
  if (midA.length * midB.length > 40_000) {
    if (midA.length > 0) leftSpans.push({ kind: 'del', text: midA.join('') });
    if (midB.length > 0) rightSpans.push({ kind: 'add', text: midB.join('') });
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        leftSpans.push({ kind: 'equal', text: midA[i] });
        rightSpans.push({ kind: 'equal', text: midB[j] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        leftSpans.push({ kind: 'del', text: midA[i] });
        i++;
      } else {
        rightSpans.push({ kind: 'add', text: midB[j] });
        j++;
      }
    }
    while (i < m) leftSpans.push({ kind: 'del', text: midA[i++] });
    while (j < n) rightSpans.push({ kind: 'add', text: midB[j++] });
  }

  if (suffix > 0) {
    const suf = a.slice(a.length - suffix).join('');
    leftSpans.push({ kind: 'equal', text: suf });
    rightSpans.push({ kind: 'equal', text: suf });
  }

  return {
    leftSpans: mergeSpans(leftSpans),
    rightSpans: mergeSpans(rightSpans),
  };
}

type LineOp = { kind: 'equal'; aIdx: number; bIdx: number } | { kind: 'del'; aIdx: number } | { kind: 'add'; bIdx: number };

function diffLineOps(a: string[], b: string[]): LineOp[] {
  // Trim common head & tail lines so edits in huge files stay O(changed^2)
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }

  const ops: LineOp[] = [];
  for (let k = 0; k < head; k++) ops.push({ kind: 'equal', aIdx: k, bIdx: k });

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const m = midA.length;
  const n = midB.length;

  if (m * n > 4_000_000) {
    // Fallback for extreme files: show all removed then all added in the changed slice
    for (let i = 0; i < m; i++) ops.push({ kind: 'del', aIdx: head + i });
    for (let j = 0; j < n; j++) ops.push({ kind: 'add', bIdx: head + j });
  } else {
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: 'equal', aIdx: head + i, bIdx: head + j });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: 'del', aIdx: head + i });
        i++;
      } else {
        ops.push({ kind: 'add', bIdx: head + j });
        j++;
      }
    }
    while (i < m) ops.push({ kind: 'del', aIdx: head + i++ });
    while (j < n) ops.push({ kind: 'add', bIdx: head + j++ });
  }

  const tailStartA = a.length - tail;
  const tailStartB = b.length - tail;
  for (let k = 0; k < tail; k++) {
    ops.push({ kind: 'equal', aIdx: tailStartA + k, bIdx: tailStartB + k });
  }
  return ops;
}

/**
 * Build aligned WinMerge / Beyond Compare-style side-by-side rows and hunks.
 */
export function buildSideBySideDiff(
  baseText: string,
  conflictText: string,
): SideBySideDiffResult {
  const normBase = baseText.replace(/\r\n/g, '\n');
  const normConflict = conflictText.replace(/\r\n/g, '\n');
  const a = normBase === '' ? [] : normBase.split('\n');
  const b = normConflict === '' ? [] : normConflict.split('\n');

  const ops = diffLineOps(a, b);
  const rows: SideBySideRow[] = [];
  const hunks: SideBySideHunk[] = [];
  let addedLines = 0;
  let removedLines = 0;
  let modifiedLines = 0;

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx];
    if (op.kind === 'equal') {
      rows.push({
        kind: 'equal',
        hunkIndex: -1,
        leftLineNo: op.aIdx + 1,
        leftText: a[op.aIdx],
        rightLineNo: op.bIdx + 1,
        rightText: b[op.bIdx],
      });
      idx++;
      continue;
    }

    // Collect contiguous non-equal block (del + add) into one hunk
    const dels: number[] = [];
    const adds: number[] = [];
    while (idx < ops.length && ops[idx].kind !== 'equal') {
      const cur = ops[idx];
      if (cur.kind === 'del') dels.push(cur.aIdx);
      else if (cur.kind === 'add') adds.push(cur.bIdx);
      idx++;
    }

    const hunkIndex = hunks.length;
    const rowStart = rows.length;
    const paired = Math.min(dels.length, adds.length);

    for (let k = 0; k < paired; k++) {
      const lt = a[dels[k]];
      const rt = b[adds[k]];
      const { leftSpans, rightSpans } = computeInlineDiff(lt, rt);
      rows.push({
        kind: 'modify',
        hunkIndex,
        leftLineNo: dels[k] + 1,
        leftText: lt,
        leftSpans,
        rightLineNo: adds[k] + 1,
        rightText: rt,
        rightSpans,
      });
      modifiedLines++;
    }
    for (let k = paired; k < dels.length; k++) {
      rows.push({
        kind: 'del',
        hunkIndex,
        leftLineNo: dels[k] + 1,
        leftText: a[dels[k]],
        rightLineNo: null,
        rightText: '',
      });
      removedLines++;
    }
    for (let k = paired; k < adds.length; k++) {
      rows.push({
        kind: 'add',
        hunkIndex,
        leftLineNo: null,
        leftText: '',
        rightLineNo: adds[k] + 1,
        rightText: b[adds[k]],
      });
      addedLines++;
    }

    hunks.push({
      index: hunkIndex,
      rowStart,
      rowEnd: rows.length - 1,
      leftLines: dels.map((d) => a[d]),
      rightLines: adds.map((ad) => b[ad]),
    });
  }

  return { rows, hunks, addedLines, removedLines, modifiedLines };
}

/**
 * Reconstruct merged document text from side-by-side diff + per-hunk choices
 * (`'left'` = working copy, `'right'` = conflict copy, `'both'` = working then conflict).
 */
export function applyHunkChoices(
  diff: SideBySideDiffResult,
  choices: Record<number, 'left' | 'right' | 'both'>,
): string {
  const out: string[] = [];
  let rowIdx = 0;
  while (rowIdx < diff.rows.length) {
    const row = diff.rows[rowIdx];
    if (row.hunkIndex < 0) {
      out.push(row.leftText);
      rowIdx++;
      continue;
    }
    const hunk = diff.hunks[row.hunkIndex];
    const choice = choices[hunk.index] ?? 'left';
    if (choice === 'left') {
      out.push(...hunk.leftLines);
    } else if (choice === 'right') {
      out.push(...hunk.rightLines);
    } else {
      out.push(...hunk.leftLines, ...hunk.rightLines);
    }
    rowIdx = hunk.rowEnd + 1;
  }
  return out.join('\n');
}
