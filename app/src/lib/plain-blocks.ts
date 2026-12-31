import { findHtmlBlockEnd } from './html-live-render';
import {
  classifyDisplayMathLine,
  endsWithUnescapedCloseBracket,
  endsWithUnescapedDoubleDollars,
} from './math-delimiters';

/**
 * One editable unit of the Windows plain-block editor: the source span of the
 * block plus the exact text its `<textarea>` holds.
 */
export interface PlainBlockRange {
  start: number;
  end: number;
  /**
   * The block's Markdown without the separating trailing newline — the value
   * the editable `<textarea>` carries (`start`/`end` still cover the whole
   * range so the separator is reconstructed when the block is written back).
   */
  text: string;
  hasTrailingNewline: boolean;
}

/**
 * Split a document into the blocks the plain-block live editor renders one at a
 * time. Each block is rendered in isolation, so the split has to keep every
 * construct that only renders as a whole together: fenced code, `$$` math,
 * tables, lists, quotes, and raw block HTML containers.
 */
export function splitPlainMarkdownBlocks(src: string): PlainBlockRange[] {
  if (!src) return [{ start: 0, end: 0, text: '', hasTrailingNewline: false }];

  const lines: Array<{ start: number; end: number; text: string; raw: string }> = [];
  let pos = 0;
  while (pos < src.length) {
    const nl = src.indexOf('\n', pos);
    const end = nl >= 0 ? nl + 1 : src.length;
    const raw = src.slice(pos, end);
    lines.push({
      start: pos,
      end,
      raw,
      text: raw.replace(/\r?\n$/, ''),
    });
    pos = end;
  }

  const blocks: PlainBlockRange[] = [];
  const pushRange = (start: number, end: number) => {
    if (end < start) return;
    // The editable text must NOT carry the block-separating trailing newline.
    // Keeping it created a phantom empty last line in the active <textarea>:
    // the caret could land after it and typed/IME-committed text dropped onto a
    // fresh line ("每输入一个换一行"). start/end still cover the full range so the
    // separator is reconstructed in updatePlainBlock.
    const raw = src.slice(start, end);
    const hasTrailingNewline = raw.endsWith('\n');
    blocks.push({
      start,
      end,
      text: (hasTrailingNewline ? raw.slice(0, -1) : raw).replace(/\r\n?/g, '\n'),
      hasTrailingNewline,
    });
  };
  const kindFor = (line: { text: string }) => {
    const text = line.text;
    const trimmed = text.replace(/^[ \t]+|[ \t]+$/g, '');
    if (trimmed === '') return 'blank';
    if (/^(```|~~~)/.test(trimmed)) return 'fence';
    if (/^:{3,}\s*(?:alert-)?(?:info|note|tip|success|important|warning|danger|caution)\b/i.test(trimmed)) {
      return 'calloutfence';
    }
    // #250 — a `$$` block is one block, like a code fence. Without this the
    // splitter walked into it line by line and any line indented 4+ spaces
    // (routine inside `aligned`) became its own indented-code block, so the
    // formula rendered as three pieces with a grey slab in the middle.
    // `$$E=mc^2$$` / `\[E=mc^2\]` closes on its own line: keep it as its own
    // standalone block so pressing Enter and typing on the next line never
    // merges back into the math block and unmounts the active `<textarea>`.
    const mathKind = classifyDisplayMathLine(trimmed, true);
    if (mathKind === 'single') return 'mathsingle';
    if (mathKind === 'open') return 'mathfence';
    if (/^#{1,6}[ \t\u3000]+/.test(trimmed)) return 'heading';
    if (/^(---|\*\*\*|___)[ \t]*$/.test(trimmed)) return 'thematic';
    if (/^[ \t]{0,3}>[ \t]?/.test(text)) return 'quote';
    if (/^[ \t]{0,3}([-+*]|\d+[.)])[ \t\u3000]+/.test(text)) return 'list';
    if (/^[ \t]{0,3}([-*])[ \t]+\[[ xX]\][ \t\u3000]+/.test(text)) return 'list';
    if (/^[ \t]{0,3}\|.*\|[ \t]*$/.test(text)) return 'table';
    // #546 — Only ASCII spaces (4+) or tabs form an indented code block.
    // Full-width ideographic spaces (`\u3000`, `　　　　李玲：...`) are CJK
    // paragraph/script indentation and must remain in the paragraph block.
    if (/^(?: {4,}|\t+)\S/.test(text)) return 'indented';
    return 'paragraph';
  };

  // Raw block HTML (`<details>`, `<div>`, HTML tables, …) is ONE block, like a
  // code fence — the same rule the CodeMirror live editor applies
  // (cm-live-blocks.ts). Splitting at the blank lines inside a container left
  // the opening tag alone in its own block, where markdown-it handed the
  // fragment to innerHTML and the browser auto-closed it: `<details>` then
  // rendered a disclosure triangle with nothing inside, and its content showed
  // up as sibling blocks that no click could ever fold.
  const lineTexts = lines.map((line) => line.text);

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    // Keep leading YAML front-matter (`---\n...\n---`) as a single block instead
    // of splitting the opening `---` into a standalone `<hr>` thematic block
    // (which caused `inbox: true\n---` to be separated from its opening fence).
    if (i === 0 && line.text.replace(/^\uFEFF/, '').trim() === '---') {
      let closeIdx = -1;
      const maxFmLine = Math.min(lines.length, 100);
      for (let k = 1; k < maxFmLine; k++) {
        const kt = lines[k].text.trim();
        if (kt === '---' || kt === '...') {
          closeIdx = k;
          break;
        }
      }
      if (closeIdx > 0) {
        pushRange(line.start, lines[closeIdx].end);
        i = closeIdx + 1;
        continue;
      }
    }
    const htmlEnd = findHtmlBlockEnd(lineTexts, i);
    if (htmlEnd !== null) {
      pushRange(line.start, lines[htmlEnd].end);
      i = htmlEnd + 1;
      continue;
    }
    const kind = kindFor(line);

    if (
      kind === 'blank' ||
      kind === 'heading' ||
      kind === 'thematic' ||
      kind === 'mathsingle'
    ) {
      pushRange(line.start, line.end);
      i++;
      continue;
    }

    if (kind === 'mathfence') {
      // Consume through the closing `$$` or `\]`; an unclosed block runs to the
      // end of the document, matching the code-fence branch below.
      const isBracket = line.text.trim().startsWith('\\[');
      let j = i + 1;
      while (j < lines.length) {
        const t = lines[j].text.trim();
        j++;
        if (isBracket ? endsWithUnescapedCloseBracket(t) : endsWithUnescapedDoubleDollars(t)) {
          break;
        }
      }
      pushRange(line.start, lines[j - 1]?.end ?? line.end);
      i = j;
      continue;
    }

    if (kind === 'calloutfence') {
      // #904 — Keep `:::alert-xxx` / `:::xxx` ... `:::` containers as one atomic
      // block on Windows Plain-Block Live Edit (skipping inner code fences so a
      // `:::` example inside a fenced code block never closes the callout early).
      const openMatch = /^[ \t]*(:{3,})/.exec(line.text);
      const openLen = openMatch ? openMatch[1].length : 3;
      const closeRe = new RegExp(`^[ \\t]*:{${openLen},}[ \\t]*$`);
      let closeIdx = -1;
      let innerChar = '';
      let innerLen = 0;
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].text;
        const fm = /^[ \t]*(`{3,}|~{3,})/.exec(t);
        if (!innerChar && fm) {
          innerChar = fm[1][0];
          innerLen = fm[1].length;
          continue;
        }
        if (innerChar) {
          const fc = new RegExp(`^[ \\t]*\\${innerChar}{${innerLen},}[ \\t]*$`);
          if (fc.test(t)) {
            innerChar = '';
            innerLen = 0;
          }
          continue;
        }
        if (closeRe.test(t)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i) {
        pushRange(line.start, lines[closeIdx].end);
        i = closeIdx + 1;
        continue;
      }
      pushRange(line.start, line.end);
      i++;
      continue;
    }

    if (kind === 'fence') {
      const openMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line.text);
      const openChar = openMatch ? openMatch[1][0] : '`';
      const openLen = openMatch ? openMatch[1].length : 3;
      const isClosingFenceLine = (t: string): boolean => {
        const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(t);
        return Boolean(m && m[1][0] === openChar && m[1].length >= openLen);
      };
      let j = i + 1;
      while (j < lines.length) {
        if (isClosingFenceLine(lines[j].text)) {
          j++;
          break;
        }
        j++;
      }
      pushRange(line.start, lines[j - 1]?.end ?? line.end);
      i = j;
      continue;
    }

    const isTableSepLine = (t: string) =>
      /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(t) ||
      /^\s*\|\s*:?-+:?\s*\|\s*$/.test(t);
    const isTableStartAt = (idx: number) =>
      idx + 1 < lines.length &&
      lines[idx].text.includes('|') &&
      !isTableSepLine(lines[idx].text) &&
      isTableSepLine(lines[idx + 1].text);

    if (isTableStartAt(i) || kind === 'table') {
      let j = i + 1;
      while (
        j < lines.length &&
        (kindFor(lines[j]) === 'table' ||
          isTableSepLine(lines[j].text) ||
          ((kindFor(lines[j]) === 'paragraph' || kindFor(lines[j]) === 'indented') &&
            lines[j].text.includes('|')))
      ) {
        if (isTableStartAt(j)) break;
        j++;
      }
      pushRange(line.start, lines[j - 1]?.end ?? line.end);
      i = j;
      continue;
    }

    if (kind === 'list') {
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        const nextKind = kindFor(nextLine);
        const isIndentedContinuation = /^(?:[ ]{2,}|\t+)/.test(nextLine.text);
        if (isTableStartAt(j) && !isIndentedContinuation) break;
        if ((nextKind === 'fence' || nextKind === 'mathfence') && isIndentedContinuation) {
          const trimmedNext = nextLine.text.trim();
          const closeMarker = nextKind === 'fence'
            ? (trimmedNext.startsWith('~~~') ? '~~~' : '```')
            : (trimmedNext.startsWith('\\[') ? '\\]' : '$$');
          j++;
          while (j < lines.length) {
            const t = lines[j].text.trim();
            j++;
            if (nextKind === 'fence' ? t.startsWith(closeMarker) : t.endsWith(closeMarker)) break;
          }
          continue;
        }
        if (nextKind === 'list' || isIndentedContinuation) {
          j++;
          continue;
        }
        if (nextKind === 'blank' && j + 1 < lines.length) {
          const afterBlank = lines[j + 1];
          const afterIndented = /^(?:[ ]{2,}|\t+)/.test(afterBlank.text);
          if (isTableStartAt(j + 1) && !afterIndented) break;
          if (kindFor(afterBlank) === 'list' || /^[ \t]{2,}\S/.test(afterBlank.text)) {
            j++;
            continue;
          }
        }
        break;
      }
      pushRange(line.start, lines[j - 1]?.end ?? line.end);
      i = j;
      continue;
    }

    if (kind === 'quote' || kind === 'indented') {
      let j = i + 1;
      while (j < lines.length) {
        const nextKind = kindFor(lines[j]);
        if (nextKind !== kind && nextKind !== 'blank') break;
        if (nextKind === 'blank' && j + 1 < lines.length && kindFor(lines[j + 1]) !== kind) break;
        j++;
      }
      pushRange(line.start, lines[j - 1]?.end ?? line.end);
      i = j;
      continue;
    }

    let j = i + 1;
    while (j < lines.length && kindFor(lines[j]) === 'paragraph' && !isTableStartAt(j)) j++;
    pushRange(line.start, lines[j - 1]?.end ?? line.end);
    i = j;
  }

  if (blocks.length === 0) {
    const hasTrailingNewline = src.endsWith('\n');
    return [
      {
        start: 0,
        end: src.length,
        text: hasTrailingNewline ? src.slice(0, -1) : src,
        hasTrailingNewline,
      },
    ];
  }
  // A document that ends with a newline has an empty final line. Represent it as
  // its own (zero-width) block so the caret has somewhere to land when the user
  // presses Enter at the end of the last line — otherwise the newline is absorbed
  // as a separator with no following block and the caret appears not to move.
  if (src.endsWith('\n')) {
    blocks.push({ start: src.length, end: src.length, text: '', hasTrailingNewline: false });
  }
  return blocks;
}
