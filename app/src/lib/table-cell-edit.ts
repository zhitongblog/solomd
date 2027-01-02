/**
 * Editing one table cell in place, inside the rendered (Live mode) table.
 *
 * The live table widget renders Markdown through markdown-it, so what sits in
 * the DOM is formatted HTML — not something you can write back as Markdown
 * without a full HTML→Markdown conversion, which would quietly drop or mangle
 * whatever the cell held (`**bold**`, a link, inline code, an escaped pipe).
 *
 * So editing works the other way round: while a cell has focus its formatted
 * content is swapped for the cell's *Markdown source*, and on commit that text
 * goes back through the table model. Nothing is ever parsed back out of HTML.
 *
 * The pure half lives here — the widget only owns focus, the caret and the
 * write-back transaction — which keeps the fiddly part testable under
 * `node --test` without a DOM.
 */
import {
  emptyTable,
  insertRow,
  isDelimiterRow,
  parseTable,
  serializeTable,
  setCell,
  type TableAlign,
  type TableModel,
} from './markdown-table.ts';
import { insideFence } from './list-continuation.ts';

/** Standard GFM Markdown line-break marker inside a single-line table cell. */
export const TABLE_CELL_LINE_BREAK = '<br>';

/** Row index used for the header line, matching `setCell`'s convention. */
export const HEADER_ROW = -1;

/** The Markdown source of one cell, or '' when the coordinates are outside. */
export function cellText(model: TableModel, row: number, col: number): string {
  if (col < 0 || col >= model.header.length) return '';
  if (row === HEADER_ROW) return model.header[col] ?? '';
  return model.rows[row]?.[col] ?? '';
}

/**
 * A cell is one line of Markdown: a newline would end the row and split the
 * table in two, so pasted line breaks collapse to spaces.
 */
export function normalizeCellInput(raw: string): string {
  return raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Leading whitespace shared by every non-empty line.
 *
 * A table is often indented — nested under a list item, for instance. The
 * serialiser writes `| a | b |` flush left, so the indent has to be taken off
 * before and put back after, or committing a cell would yank the table out of
 * the list it lives in.
 */
export function commonIndent(source: string): string {
  let indent: string | null = null;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)?.[0] ?? '';
    if (indent === null) {
      indent = lead;
      continue;
    }
    let i = 0;
    while (i < indent.length && i < lead.length && indent[i] === lead[i]) i++;
    indent = indent.slice(0, i);
  }
  return indent ?? '';
}

/**
 * Apply a cell edit to the table source.
 *
 * Returns the new table Markdown, or null when nothing changed — the caller
 * uses that to skip the transaction, so clicking into a cell and back out
 * without typing does not push an empty undo step.
 */
const LIST_TABLE_LINE0_RE = /^([ \t]*(?:[-+*]\s+|\d+[.)]\s+))(\|.*)$/;

/**
 * #911 — Extract a leading list marker prefix on line 0 of a table nested
 * inside a list item (`  - | a | b |`), returning clean table source for
 * `parseTable()` plus the prefixes needed to re-wrap serialized output cleanly.
 */
export function extractListTablePrefix(source: string): {
  cleanSource: string;
  firstLinePrefix: string;
  continuationIndent: string;
} {
  const lines = source.split('\n');
  if (lines.length === 0) {
    return { cleanSource: source, firstLinePrefix: '', continuationIndent: '' };
  }
  const m = LIST_TABLE_LINE0_RE.exec(lines[0]);
  if (!m) {
    const indent = commonIndent(source);
    return { cleanSource: source, firstLinePrefix: indent, continuationIndent: indent };
  }
  const firstLinePrefix = m[1];
  const continuationIndent =
    lines.length > 1
      ? (/^[ \t]*/.exec(lines[1])?.[0] ?? ' '.repeat(firstLinePrefix.length))
      : ' '.repeat(firstLinePrefix.length);
  const cleanLines = lines.map((line, idx) => {
    if (idx === 0) return m[2];
    if (continuationIndent && line.startsWith(continuationIndent)) {
      return line.slice(continuationIndent.length);
    }
    return line.trimStart();
  });
  return {
    cleanSource: cleanLines.join('\n'),
    firstLinePrefix,
    continuationIndent,
  };
}

function reapplyTablePrefix(
  markdown: string,
  firstLinePrefix: string,
  continuationIndent: string,
): string {
  if (!firstLinePrefix && !continuationIndent) return markdown;
  return markdown
    .split('\n')
    .map((line, idx) => (idx === 0 ? firstLinePrefix + line : continuationIndent + line))
    .join('\n');
}

export function applyCellEdit(
  source: string,
  row: number,
  col: number,
  raw: string,
): string | null {
  const { cleanSource, firstLinePrefix, continuationIndent } = extractListTablePrefix(source);
  const model = parseTable(cleanSource);
  if (!model) return null;
  if (col < 0 || col >= model.header.length) return null;
  if (row !== HEADER_ROW && (row < 0 || row >= model.rows.length)) return null;

  const next = normalizeCellInput(raw);
  if (next === normalizeCellInput(cellText(model, row, col))) return null;

  const markdown = serializeTable(setCell(model, row, col, next));
  return reapplyTablePrefix(markdown, firstLinePrefix, continuationIndent);
}

/**
 * Apply an optional cell edit on (row, col) and append a new empty row at the
 * bottom of the table — used when pressing Tab on the last cell of the last
 * row (Excel / Typora / NoteGen style).
 */
export function applyCellEditAndAppendRow(
  source: string,
  row: number,
  col: number,
  raw: string,
): { markdown: string; nextRow: number; nextCol: number } | null {
  const { cleanSource, firstLinePrefix, continuationIndent } = extractListTablePrefix(source);
  const model = parseTable(cleanSource);
  if (!model) return null;
  const nextText = normalizeCellInput(raw);
  const updated =
    col >= 0 &&
    col < model.header.length &&
    (row === HEADER_ROW || (row >= 0 && row < model.rows.length))
      ? setCell(model, row, col, nextText)
      : model;
  const nextRow = updated.rows.length;
  const withRow = insertRow(updated, nextRow);
  const markdown = serializeTable(withRow);
  return {
    markdown: reapplyTablePrefix(markdown, firstLinePrefix, continuationIndent),
    nextRow,
    nextCol: 0,
  };
}

/**
 * Where Tab / Shift+Tab land: reading order, header cells first, then body
 * rows. Returns null past either end — the caller leaves the table instead of
 * wrapping around, which would trap the keyboard inside the widget.
 */
export function stepCell(
  model: TableModel,
  row: number,
  col: number,
  delta: 1 | -1,
): { row: number; col: number } | null {
  const cols = model.header.length;
  if (cols === 0) return null;
  // Header is row -1, so the flat index is (row + 1).
  const flat = (row + 1) * cols + col + delta;
  const total = (model.rows.length + 1) * cols;
  if (flat < 0 || flat >= total) return null;
  return { row: Math.floor(flat / cols) - 1, col: flat % cols };
}

/**
 * Where ArrowUp / ArrowDown / Enter land within the same column.
 * Header row is -1, body rows are 0..rows.length-1. Returns null when stepping
 * above the header or below the last body row.
 */
export function stepCellVertical(
  model: TableModel,
  row: number,
  col: number,
  delta: 1 | -1,
): { row: number; col: number } | null {
  const cols = model.header.length;
  if (cols === 0 || col < 0 || col >= cols) return null;
  const nextRow = row + delta;
  if (nextRow < HEADER_ROW || nextRow >= model.rows.length) return null;
  return { row: nextRow, col };
}

/**
 * Insert a `<br>` line break at `[from, to]` inside a single table cell's
 * Markdown source (used by Shift+Enter in live cells and the grid dialog).
 */
export function insertTableCellLineBreak(
  text: string,
  from: number,
  to: number = from,
): { text: string; caret: number } {
  const len = text.length;
  const lo = Math.max(0, Math.min(from, to, len));
  const hi = Math.max(lo, Math.min(Math.max(from, to), len));
  return {
    text: text.slice(0, lo) + TABLE_CELL_LINE_BREAK + text.slice(hi),
    caret: lo + TABLE_CELL_LINE_BREAK.length,
  };
}

const RAW_FENCE_LINE_RE = /^[ \t]*(?:>[ \t]?)*(`{3,}|~{3,})/;
const RAW_QUOTE_PREFIX_RE = /^[ \t]*(?:>[ \t]*)*/;
const RAW_LIST_PIPE_PREFIX_RE = /^(?:[-+*]|\d+[.)])[ \t]+(?=\|)/;
const RAW_LIST_ITEM_RE = /^(?:[-+*]|\d+[.)])[ \t]+/;
const RAW_ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;

function blockquoteDepth(line: string): number {
  const prefix = RAW_QUOTE_PREFIX_RE.exec(line)?.[0] ?? '';
  let depth = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === '>') depth++;
  }
  return depth;
}

function stripQuotePrefix(line: string): string {
  return line.replace(RAW_QUOTE_PREFIX_RE, '');
}

function looksLikeRawTableRow(line: string, allowListPipePrefix = false): boolean {
  const t = line.trim();
  if (!t.includes('|') || t === '' || RAW_FENCE_LINE_RE.test(line)) return false;
  const body = stripQuotePrefix(line);
  if (RAW_ATX_HEADING_RE.test(body)) return false;
  if (RAW_LIST_ITEM_RE.test(body)) {
    return allowListPipePrefix && RAW_LIST_PIPE_PREFIX_RE.test(body);
  }
  return true;
}

function isUnescapedPipeAt(line: string, index: number): boolean {
  if (index < 0 || index >= line.length || line[index] !== '|') return false;
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

/**
 * Check whether `[colStart, colEnd)` crosses an unescaped column separator `|`
 * outside inline code spans on `line`.
 */
function selectionCrossesColumnPipe(line: string, colStart: number, colEnd: number): boolean {
  let codeTicks = 0;
  let i = 0;
  while (i < line.length && i < colEnd) {
    if (line[i] === '`') {
      let run = 1;
      while (i + run < line.length && line[i + run] === '`') run++;
      if (codeTicks === 0) {
        // Only open a code span when a matching closing run exists later on the line.
        const closer = '`'.repeat(run);
        let search = i + run;
        let hasClose = false;
        while (search < line.length) {
          const hit = line.indexOf(closer, search);
          if (hit < 0) break;
          const beforeOk = hit === 0 || line[hit - 1] !== '`';
          const afterOk = hit + run >= line.length || line[hit + run] !== '`';
          if (beforeOk && afterOk) {
            hasClose = true;
            break;
          }
          search = hit + 1;
        }
        if (hasClose) codeTicks = run;
      } else if (run === codeTicks) {
        codeTicks = 0;
      }
      i += run;
      continue;
    }
    if (codeTicks === 0 && i >= colStart && isUnescapedPipeAt(line, i)) {
      return true;
    }
    i++;
  }
  return false;
}

/**
 * Shift+Enter inside a raw Markdown table cell (Source / Split / expanded
 * table source): inserts `<br>` instead of a raw newline that would split the
 * table row. Returns `null` outside table cells, on delimiter rows, inside
 * fenced code blocks, across multi-line selections, or across column pipes.
 */
export function computeTableSoftBreak(
  text: string,
  selStart: number,
  selEnd: number = selStart,
): { value: string; caret: number } | null {
  const lo = Math.max(0, Math.min(selStart, selEnd, text.length));
  const hi = Math.max(lo, Math.min(Math.max(selStart, selEnd), text.length));

  const lineStart = text.lastIndexOf('\n', lo - 1) + 1;
  const nl = text.indexOf('\n', lo);
  const lineEnd = nl < 0 ? text.length : nl;
  // Never collapse a multi-line selection into one row.
  if (hi > lineEnd) return null;

  const line = text.slice(lineStart, lineEnd);
  if (isDelimiterRow(line)) return null;
  if (insideFence(text, lineStart)) return null;

  const lines = text.split('\n');
  let line0 = 0;
  for (let i = 0; i < lineStart; i++) {
    if (text.charCodeAt(i) === 10) line0++;
  }

  const depth = blockquoteDepth(line);
  let isHeaderRow = false;
  let inTable = false;
  if (
    looksLikeRawTableRow(line, true) &&
    line0 + 1 < lines.length &&
    blockquoteDepth(lines[line0 + 1]) === depth &&
    isDelimiterRow(lines[line0 + 1])
  ) {
    isHeaderRow = true;
    inTable = true;
  } else if (looksLikeRawTableRow(line, false)) {
    for (let i = line0 - 1; i >= 1; i--) {
      if (blockquoteDepth(lines[i]) !== depth) break;
      if (isDelimiterRow(lines[i])) {
        if (
          blockquoteDepth(lines[i - 1]) === depth &&
          !isDelimiterRow(lines[i - 1]) &&
          looksLikeRawTableRow(lines[i - 1], true)
        ) {
          inTable = true;
        }
        break;
      }
      if (!looksLikeRawTableRow(lines[i], false)) break;
    }
  }
  if (!inTable) return null;

  let contentStart = RAW_QUOTE_PREFIX_RE.exec(line)?.[0].length ?? 0;
  if (isHeaderRow) {
    const listMatch = RAW_LIST_PIPE_PREFIX_RE.exec(line.slice(contentStart));
    if (listMatch) contentStart += listMatch[0].length;
  }

  const colStart = lo - lineStart;
  const colEnd = hi - lineStart;
  const hasLeadingPipe = line[contentStart] === '|';
  if (hasLeadingPipe) {
    if (colStart <= contentStart) return null;
  } else if (colStart < contentStart) {
    return null;
  }

  let trimmedEnd = line.length - 1;
  while (
    trimmedEnd >= contentStart &&
    (line[trimmedEnd] === ' ' || line[trimmedEnd] === '\t' || line[trimmedEnd] === '\r')
  ) {
    trimmedEnd--;
  }
  const hasTrailingPipe =
    trimmedEnd > contentStart && isUnescapedPipeAt(line, trimmedEnd);
  if (hasTrailingPipe && colEnd > trimmedEnd) return null;

  if (colEnd > colStart && selectionCrossesColumnPipe(line, colStart, colEnd)) {
    return null;
  }

  const value = text.slice(0, lo) + TABLE_CELL_LINE_BREAK + text.slice(hi);
  return { value, caret: lo + TABLE_CELL_LINE_BREAK.length };
}

/**
 * Build a Markdown table snippet with `totalRows` total rows (1 header row +
 * `max(1, totalRows - 1)` body rows) and `cols` columns, with `$|$` caret
 * marker placed in the first header cell.
 */
export function buildInsertTableSnippet(
  totalRows: number,
  cols: number,
  align: TableAlign = null,
): string {
  const safeCols = Math.max(1, Math.min(20, Math.round(cols) || 3));
  const safeTotalRows = Math.max(2, Math.min(100, Math.round(totalRows) || 3));
  const bodyRows = Math.max(1, safeTotalRows - 1);
  const model = emptyTable(safeCols, bodyRows);
  if (align) {
    model.aligns = new Array(safeCols).fill(align);
  }
  const raw = serializeTable(model);
  // Place the `$|$` caret marker inside the first header cell so both raw and
  // live-rendered editors focus cell (-1, 0) immediately after insertion.
  const firstPipe = raw.indexOf('|');
  if (firstPipe >= 0) {
    return `\n| $|$${raw.slice(firstPipe + 2)}\n`;
  }
  return `\n${raw}\n`;
}
