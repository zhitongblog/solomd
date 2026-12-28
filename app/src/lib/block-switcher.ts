/**
 * #851 — Left-margin paragraph / heading block indicator (`H1`–`H6`, `¶`, …)
 * and one-click block-type conversion helper (inspired by quiet-md / Notion / Typora).
 */

export type DetectedBlockKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'bullet'
  | 'numbered'
  | 'todo'
  | 'quote'
  | 'callout_note'
  | 'callout_tip'
  | 'callout_important'
  | 'callout_warning'
  | 'callout_caution'
  | 'code'
  | 'table'
  | 'divider';

export type BlockConvertTarget =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'bullet'
  | 'numbered'
  | 'todo'
  | 'quote'
  | 'callout_tip'
  | 'callout_note'
  | 'callout_warning'
  | 'code'
  | 'divider';

export interface LineBlockInfo {
  line: number;
  kind: DetectedBlockKind;
  badge: string;
  isHeading: boolean;
  lineFrom: number;
  lineTo: number;
}

export interface BlockConvertEdit {
  from: number;
  to: number;
  insert: string;
  cursorOffset: number;
}

export function classifyProseLineText(
  lineText: string,
  lineNum: number,
  lineFrom: number,
  lineTo: number,
): LineBlockInfo {
  const hMatch = /^\s*(#{1,6})\s+/.exec(lineText);
  if (hMatch) {
    const lvl = hMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
    return {
      line: lineNum,
      kind: `h${lvl}` as DetectedBlockKind,
      badge: `H${lvl}`,
      isHeading: true,
      lineFrom,
      lineTo,
    };
  }
  if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lineText)) {
    return { line: lineNum, kind: 'divider', badge: '—', isHeading: false, lineFrom, lineTo };
  }
  const calloutMatch = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.exec(lineText);
  if (calloutMatch) {
    const tag = calloutMatch[1].toLowerCase() as
      | 'note'
      | 'tip'
      | 'important'
      | 'warning'
      | 'caution';
    return {
      line: lineNum,
      kind: `callout_${tag}` as DetectedBlockKind,
      badge: '!',
      isHeading: false,
      lineFrom,
      lineTo,
    };
  }
  if (/^\s*>\s?/.test(lineText)) {
    return { line: lineNum, kind: 'quote', badge: '❝', isHeading: false, lineFrom, lineTo };
  }
  if (/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(lineText)) {
    return { line: lineNum, kind: 'todo', badge: '☐', isHeading: false, lineFrom, lineTo };
  }
  if (/^\s*[-*+]\s+/.test(lineText)) {
    return { line: lineNum, kind: 'bullet', badge: '•', isHeading: false, lineFrom, lineTo };
  }
  if (/^\s*\d+[.)]\s+/.test(lineText)) {
    return { line: lineNum, kind: 'numbered', badge: '1.', isHeading: false, lineFrom, lineTo };
  }
  if (/^\s*\|.+\|\s*$/.test(lineText)) {
    return { line: lineNum, kind: 'table', badge: '⊞', isHeading: false, lineFrom, lineTo };
  }
  return { line: lineNum, kind: 'paragraph', badge: '¶', isHeading: false, lineFrom, lineTo };
}

/**
 * Inspect `lineOneBased` in `doc` and return its block classification & badge
 * label (`H1`..`H6`, `¶`, `•`, `1.`, `☐`, `❝`, `!`, `</>`). Returns `null` inside
 * YAML frontmatter or inside the body of a fenced code block so raw code lines
 * are never treated as prose blocks.
 */
export function detectLineBlockInfo(doc: string, lineOneBased: number): LineBlockInfo | null {
  if (!doc && lineOneBased !== 1) return null;
  const lines = (doc || '').split('\n');
  if (lineOneBased < 1 || lineOneBased > lines.length) return null;

  let offset = 0;
  let inFrontmatter = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineText = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineNum = idx + 1;
    const lineFrom = offset;
    const lineTo = offset + lineText.length;

    if (idx === 0 && lineText.trim() === '---') {
      inFrontmatter = true;
      if (lineNum === lineOneBased) return null;
      offset += rawLine.length + 1;
      continue;
    }
    if (inFrontmatter) {
      if (lineText.trim() === '---' || lineText.trim() === '...') {
        inFrontmatter = false;
      }
      if (lineNum === lineOneBased) return null;
      offset += rawLine.length + 1;
      continue;
    }

    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(lineText);
    if (fenceMatch) {
      const run = fenceMatch[1];
      const rest = fenceMatch[2];
      if (!fenceChar) {
        if (run[0] !== '`' || !rest.includes('`')) {
          if (lineNum === lineOneBased) {
            return {
              line: lineNum,
              kind: 'code',
              badge: '</>',
              isHeading: false,
              lineFrom,
              lineTo,
            };
          }
          fenceChar = run[0];
          fenceLen = run.length;
          offset += rawLine.length + 1;
          continue;
        }
      } else if (run[0] === fenceChar && run.length >= fenceLen && /^\s*$/.test(rest)) {
        fenceChar = '';
        fenceLen = 0;
        if (lineNum === lineOneBased) return null;
        offset += rawLine.length + 1;
        continue;
      }
    }

    if (fenceChar) {
      if (lineNum === lineOneBased) return null;
      offset += rawLine.length + 1;
      continue;
    }

    if (lineNum === lineOneBased) {
      return classifyProseLineText(lineText, lineNum, lineFrom, lineTo);
    }

    offset += rawLine.length + 1;
  }

  return null;
}

function stripBlockPrefix(lineText: string): { indent: string; content: string } {
  const indentMatch = /^([ \t]*)/.exec(lineText);
  const indent = indentMatch ? indentMatch[1] : '';
  let rest = lineText.slice(indent.length);

  if (/^#{1,6}\s+/.test(rest)) {
    rest = rest.replace(/^#{1,6}\s+/, '');
  } else if (/^>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/i.test(rest)) {
    rest = rest.replace(/^>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/i, '');
  } else if (/^>\s?/.test(rest)) {
    rest = rest.replace(/^>\s?/, '');
  } else if (/^(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(rest)) {
    rest = rest.replace(/^(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/, '');
  } else if (/^[-*+]\s+/.test(rest)) {
    rest = rest.replace(/^[-*+]\s+/, '');
  } else if (/^\d+[.)]\s+/.test(rest)) {
    rest = rest.replace(/^\d+[.)]\s+/, '');
  } else if (/^(?:---+|\*\*\*+|___+)\s*$/.test(rest)) {
    rest = '';
  }

  return { indent, content: rest };
}

/**
 * Compute an atomic single-range replacement converting `lineOneBased` in `doc`
 * into `target` block format (`h1`..`h6`, `paragraph`, `bullet`, `numbered`,
 * `todo`, `quote`, `callout_*`, `code`, `divider`).
 */
export function convertLineBlockType(
  doc: string,
  lineOneBased: number,
  target: BlockConvertTarget,
): BlockConvertEdit | null {
  const info = detectLineBlockInfo(doc, lineOneBased);
  if (!info) return null;

  const rawLine = doc.slice(info.lineFrom, info.lineTo);
  const { indent, content } = stripBlockPrefix(rawLine);
  const keepListIndent = target === 'bullet' || target === 'numbered' || target === 'todo';
  const prefixIndent = keepListIndent ? indent : '';

  let insert = '';
  let cursorInInsert = 0;

  switch (target) {
    case 'paragraph':
      insert = content;
      cursorInInsert = insert.length;
      break;
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(target.slice(1));
      const hashes = '#'.repeat(level) + ' ';
      insert = `${hashes}${content}`;
      cursorInInsert = insert.length;
      break;
    }
    case 'bullet':
      insert = `${prefixIndent}- ${content}`;
      cursorInInsert = insert.length;
      break;
    case 'numbered':
      insert = `${prefixIndent}1. ${content}`;
      cursorInInsert = insert.length;
      break;
    case 'todo':
      insert = `${prefixIndent}- [ ] ${content}`;
      cursorInInsert = insert.length;
      break;
    case 'quote':
      insert = `> ${content}`;
      cursorInInsert = insert.length;
      break;
    case 'callout_tip':
    case 'callout_note':
    case 'callout_warning': {
      const tag = target.replace('callout_', '').toUpperCase();
      insert = content ? `> [!${tag}]\n> ${content}` : `> [!${tag}]\n> `;
      cursorInInsert = insert.length;
      break;
    }
    case 'code':
      insert = content ? `\`\`\`\n${content}\n\`\`\`` : '```\n\n```';
      cursorInInsert = content ? 4 + content.length : 4;
      break;
    case 'divider':
      insert = content ? `---\n${content}` : '---';
      cursorInInsert = insert.length;
      break;
  }

  return {
    from: info.lineFrom,
    to: info.lineTo,
    insert,
    cursorOffset: info.lineFrom + cursorInInsert,
  };
}

/**
 * #997 — Whether the hover-only floating block badge (`¶`, `H1`..`H6`, …)
 * should appear for the current pointer/environment. On touch-only devices
 * tapping synthesizes `mousemove` without a matching `mouseleave`, leaving
 * the teleported badge stuck over other views (e.g. the phone note list).
 */
export function shouldAllowHoverBlockBadge(opts: {
  supportsFineHover: boolean;
  firesTouchEvents?: boolean;
  isPhoneNotEditor?: boolean;
}): boolean {
  if (opts.isPhoneNotEditor) return false;
  if (opts.firesTouchEvents) return false;
  return opts.supportsFineHover;
}
