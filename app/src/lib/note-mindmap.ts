/**
 * #909 — Lossless Whole-Note Mindmap parser, layout adapter, and in-place
 * Markdown editor.
 *
 * Unlike ```markmap``` code fences (where the entire fence body is serialized
 * from a pure tree), a whole Markdown note contains YAML frontmatter, prose
 * paragraphs, fenced code blocks, tables, images, LaTeX, and callouts under
 * its headings. Every mutation here operates strictly on the exact source line
 * ranges of headings and list items so non-outline body content is NEVER lost.
 */

import {
  buildMarkmapEdgePath,
  contrastTextForHex,
  markmapThemeById,
  type MarkmapLayout,
  type MarkmapLayoutMode,
  type MarkmapLayoutNode,
  type MarkmapThemeId,
} from './markmap-render';

export type NoteMindmapNodeKind = 'root' | 'heading' | 'list';

export interface NoteMindmapNode {
  /** Stable identifier (`'root'` or `L<1-based line>`). */
  id: string;
  kind: NoteMindmapNodeKind;
  /** Cleaned display label (inline markdown syntax stripped). */
  label: string;
  /** Raw editable text on the source line (after `# ` or `- [x] `). */
  rawText: string;
  /** Exact source prefix before `rawText` (e.g. `'## '` or `'  - [x] '`). */
  prefix: string;
  /** 1-based line number in the document (`0` for a virtual document root). */
  line: number;
  /** 1-based inclusive last non-blank line owned by this node's subtree. */
  contentEndLine: number;
  /** 1-based inclusive end line of this node's full section (including trailing blanks before next sibling/parent boundary). */
  sectionEndLine: number;
  /** Heading level 1..6 for `'heading'`, else 0. */
  headingLevel: number;
  /** Expanded leading spaces for `'list'`, else -1. */
  listIndent: number;
  /** Bullet/number marker for `'list'` (`'-'`, `'*'`, `'+'`, `'1.'`, etc.). */
  listMarker?: string;
  /** For task list items: `true` (`[x]`), `false` (`[ ]`), or `null` if not a task. */
  checked?: boolean | null;
  /** True when the section contains non-outline body lines (prose, code, tables, etc.). */
  hasBody: boolean;
  children: NoteMindmapNode[];
}

export interface NoteMindmapTree {
  root: NoteMindmapNode;
  /** True when `root` is a synthetic document root (no single H1 covers the whole doc). */
  isVirtualRoot: boolean;
  /** 1-based first line after YAML frontmatter (where new top-level headings insert). */
  bodyStartLine: number;
  /** Total lines in the parsed document. */
  lineCount: number;
}

export interface NoteMindmapLayoutItem {
  node: NoteMindmapNode;
  layout: MarkmapLayoutNode;
  path: number[];
  key: string;
  /** Number of direct + nested descendants hidden when this node is collapsed. */
  hiddenCount: number;
}

export interface NoteMindmapMutationResult {
  markdown: string;
  /** 1-based line number of the newly created / edited / moved node to focus. */
  targetLine: number;
}

const HEADING_RE = /^(#{1,6})([ \t]+)(.+?)(?:[ \t]+#+[ \t]*)?$/;
const LIST_RE = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(?:\[([ xX])\]([ \t]+))?(.+)$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})/;

function stripInlineMarkdown(raw: string): string {
  return raw
    .trim()
    .replace(/<\/?(?:span|font|mark|u|sub|sup|b|strong|i|em|s|del|kbd)\b[^>]*>/gi, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/\$([^$\n]+)\$/g, '$1')
    .replace(/\\\(([^)\n]+)\\\)/g, '$1')
    .trim();
}

function cleanSingleLineLabel(raw: string): string {
  return raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function expandIndent(ws: string): number {
  let n = 0;
  for (const ch of ws) n += ch === '\t' ? 2 : 1;
  return n;
}

function normalizeDoc(markdown: string): { lines: string[]; eol: string; hadTrailingNewline: boolean } {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const normalized = eol === '\r\n' ? markdown.replace(/\r\n/g, '\n') : markdown;
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  return { lines, eol, hadTrailingNewline };
}

function joinDoc(lines: string[], eol: string): string {
  const joined = lines.join('\n');
  return eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
}

/**
 * Scan YAML frontmatter at the top of `lines` (0-based) and extract an
 * optional `title:` field plus the 0-based index of the first body line.
 */
function scanFrontmatter(lines: string[]): { bodyStartIdx: number; title: string | null } {
  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) {
    return { bodyStartIdx: 0, title: null };
  }
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return { bodyStartIdx: 0, title: null };
  let title: string | null = null;
  for (let i = 1; i < closeIdx; i += 1) {
    const m = /^[ \t]*title[ \t]*:[ \t]*(.+?)[ \t]*$/i.exec(lines[i]);
    if (m) {
      title = m[1].replace(/^['"]|['"]$/g, '').trim() || null;
      break;
    }
  }
  return { bodyStartIdx: closeIdx + 1, title };
}

/**
 * Build a mask where `inertBlockIndent[i] >= 0` when 0-based line `i` lies inside
 * a fenced code block (``` or ~~~, including indented fences inside lists) or a
 * multi-line `$$` block, storing the opening line's expanded indent so list
 * boundary scanning can distinguish list-nested blocks from top-level blocks.
 */
function computeInertLineIndent(lines: string[], startIdx: number): number[] {
  const indentMask = new Array<number>(lines.length).fill(-1);
  let fenceChar = '';
  let fenceLen = 0;
  let fenceIndent = -1;
  let inDisplayMath = false;
  let mathIndent = -1;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (fenceChar) {
      indentMask[i] = fenceIndent;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = '';
        fenceLen = 0;
        fenceIndent = -1;
      }
      continue;
    }
    if (inDisplayMath) {
      indentMask[i] = mathIndent;
      if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
        inDisplayMath = false;
        mathIndent = -1;
      }
      continue;
    }
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[2];
      const ch = marker[0];
      const rest = line.slice(fm[0].length);
      // CommonMark: backtick info strings cannot contain backticks.
      if (ch === '`' && rest.includes('`')) continue;
      fenceChar = ch;
      fenceLen = marker.length;
      fenceIndent = expandIndent(fm[1]);
      indentMask[i] = fenceIndent;
      continue;
    }
    const dm = /^([ \t]*)\$\$[ \t]*$/.exec(line);
    if (dm) {
      inDisplayMath = true;
      mathIndent = expandIndent(dm[1]);
      indentMask[i] = mathIndent;
    }
  }
  return indentMask;
}

/**
 * Parse a complete Markdown note into a lossless `NoteMindmapTree`.
 */
export function parseNoteMindmap(markdown: string, fallbackTitle = 'Untitled'): NoteMindmapTree {
  const { lines } = normalizeDoc(markdown);
  const { bodyStartIdx, title: fmTitle } = scanFrontmatter(lines);
  const inertIndent = computeInertLineIndent(lines, bodyStartIdx);
  const isInert = (idx: number) => inertIndent[idx] >= 0;

  const rootTitle = (fmTitle || fallbackTitle || 'Untitled').replace(/\.md$/i, '').trim() || 'Untitled';
  const virtualRoot: NoteMindmapNode = {
    id: 'root',
    kind: 'root',
    label: rootTitle,
    rawText: rootTitle,
    prefix: '',
    line: 0,
    contentEndLine: Math.max(1, lines.length),
    sectionEndLine: Math.max(1, lines.length),
    headingLevel: 0,
    listIndent: -1,
    checked: null,
    hasBody: false,
    children: [],
  };

  interface StackEntry {
    node: NoteMindmapNode;
    rank: number; // root=0, heading=1..6, list=100+indent
  }
  const stack: StackEntry[] = [{ node: virtualRoot, rank: 0 }];
  const allNodes: NoteMindmapNode[] = [];

  for (let i = bodyStartIdx; i < lines.length; i += 1) {
    if (isInert(i)) continue;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const hm = HEADING_RE.exec(rawLine);
    if (hm) {
      const level = hm[1].length;
      const prefix = hm[1] + hm[2];
      const rawText = hm[3].trim();
      const label = stripInlineMarkdown(rawText) || rawText;
      const node: NoteMindmapNode = {
        id: `L${i + 1}`,
        kind: 'heading',
        label,
        rawText,
        prefix,
        line: i + 1,
        contentEndLine: i + 1,
        sectionEndLine: i + 1,
        headingLevel: level,
        listIndent: -1,
        checked: null,
        hasBody: false,
        children: [],
      };
      while (stack.length > 1 && stack[stack.length - 1].rank >= level) {
        stack.pop();
      }
      stack[stack.length - 1].node.children.push(node);
      stack.push({ node, rank: level });
      allNodes.push(node);
      continue;
    }

    const lm = LIST_RE.exec(rawLine);
    if (lm) {
      const indentWs = lm[1];
      const marker = lm[2];
      const afterMarker = lm[3];
      const checkChar = lm[4];
      const afterCheck = lm[5] ?? '';
      const rawText = lm[6].trim();
      // Skip list-nested GFM tables (`- | a | b |`) so table rows aren't split into mindmap nodes.
      if (rawText.startsWith('|')) continue;
      const label = stripInlineMarkdown(rawText) || rawText;
      const indent = expandIndent(indentWs);
      const checked = checkChar === undefined ? null : checkChar.toLowerCase() === 'x';
      const prefix =
        checkChar === undefined
          ? `${indentWs}${marker}${afterMarker}`
          : `${indentWs}${marker}${afterMarker}[${checkChar}]${afterCheck}`;
      const rank = 100 + indent;
      const node: NoteMindmapNode = {
        id: `L${i + 1}`,
        kind: 'list',
        label,
        rawText,
        prefix,
        line: i + 1,
        contentEndLine: i + 1,
        sectionEndLine: i + 1,
        headingLevel: 0,
        listIndent: indent,
        listMarker: marker,
        checked,
        hasBody: false,
        children: [],
      };
      while (stack.length > 1 && stack[stack.length - 1].rank >= rank) {
        stack.pop();
      }
      stack[stack.length - 1].node.children.push(node);
      stack.push({ node, rank });
      allNodes.push(node);
    }
  }

  // Compute exact sectionEndLine, contentEndLine, and hasBody for every node.
  const outlineLineSet = new Set<number>(allNodes.map((n) => n.line));
  for (const node of allNodes) {
    const startIdx = node.line - 1;
    let endIdx = lines.length - 1;
    if (node.kind === 'heading') {
      for (let i = startIdx + 1; i < lines.length; i += 1) {
        if (isInert(i)) continue;
        const hm = HEADING_RE.exec(lines[i]);
        if (hm && hm[1].length <= node.headingLevel) {
          endIdx = i - 1;
          break;
        }
      }
    } else if (node.kind === 'list') {
      endIdx = startIdx;
      let i = startIdx + 1;
      while (i < lines.length) {
        if (isInert(i)) {
          // Only absorb code/math blocks indented deeper than this list item;
          // unindented blocks after a list belong to the enclosing section, not this item.
          if (inertIndent[i] > node.listIndent) {
            endIdx = i;
            i += 1;
            continue;
          }
          break;
        }
        const line = lines[i];
        if (!line.trim()) {
          // Look ahead past blank lines to see if indented continuation (including indented code fence) follows.
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j += 1;
          if (j < lines.length) {
            if (isInert(j)) {
              if (inertIndent[j] > node.listIndent) {
                endIdx = j;
                i = j + 1;
                continue;
              }
            } else {
              const nextLine = lines[j];
              if (!HEADING_RE.test(nextLine)) {
                const nextIndent = expandIndent(/^[ \t]*/.exec(nextLine)?.[0] ?? '');
                if (nextIndent > node.listIndent) {
                  endIdx = j;
                  i = j + 1;
                  continue;
                }
              }
            }
          }
          break;
        }
        if (HEADING_RE.test(line)) break;
        const curIndent = expandIndent(/^[ \t]*/.exec(line)?.[0] ?? '');
        if (curIndent > node.listIndent) {
          endIdx = i;
          i += 1;
          continue;
        }
        break;
      }
    }

    node.sectionEndLine = Math.max(node.line, endIdx + 1);
    let contentEnd = endIdx;
    while (contentEnd > startIdx && !lines[contentEnd].trim()) {
      contentEnd -= 1;
    }
    node.contentEndLine = Math.max(node.line, contentEnd + 1);

    // Check if there are any non-blank non-outline body lines within this node's own range.
    for (let i = startIdx + 1; i <= contentEnd; i += 1) {
      if (lines[i].trim() && !outlineLineSet.has(i + 1)) {
        node.hasBody = true;
        break;
      }
    }
  }

  // If a single top-level H1 covers the document (no leading outline siblings),
  // unwrap it as the direct visual root just like Markmap / Obsidian Mind Map.
  const isSingleH1 =
    virtualRoot.children.length === 1 &&
    virtualRoot.children[0].kind === 'heading' &&
    virtualRoot.children[0].headingLevel === 1;

  if (isSingleH1) {
    return {
      root: virtualRoot.children[0],
      isVirtualRoot: false,
      bodyStartLine: bodyStartIdx + 1,
      lineCount: lines.length,
    };
  }

  let rootContentEnd = lines.length - 1;
  while (rootContentEnd > bodyStartIdx && !lines[rootContentEnd].trim()) {
    rootContentEnd -= 1;
  }
  virtualRoot.contentEndLine = Math.max(bodyStartIdx + 1, rootContentEnd + 1);
  virtualRoot.sectionEndLine = Math.max(1, lines.length);

  return {
    root: virtualRoot,
    isVirtualRoot: true,
    bodyStartLine: bodyStartIdx + 1,
    lineCount: lines.length,
  };
}

function countDescendants(node: NoteMindmapNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countDescendants(child);
  }
  return total;
}

function estimateNodeCardWidth(node: NoteMindmapNode, depth: number, collapsed: boolean): number {
  const fontSize = depth === 0 ? 14 : depth === 1 ? 13 : 12.5;
  let units = 0;
  for (const ch of node.label) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x2e7f ? 1.06 : 0.62;
  }
  let extraPx = 28; // horizontal padding + border + breathing room
  if (node.checked !== null && node.checked !== undefined) {
    extraPx += 22; // checkbox button + gap
  } else if (node.kind === 'heading') {
    extraPx += 28; // H1..H6 badge + gap
  }
  if (node.hasBody) {
    extraPx += 12; // body indicator dot + gap
  }
  if (collapsed && node.children.length > 0) {
    extraPx += 10;
  }
  return Math.min(440, Math.max(64, Math.ceil(units * fontSize) + extraPx));
}

export interface NoteMindmapLayoutOptions {
  layout?: MarkmapLayoutMode;
  theme?: MarkmapThemeId;
}

/**
 * Compute layout for a `NoteMindmapNode` tree, honoring `collapsedIds` so
 * collapsed branches hide their subtrees and display a hidden-count badge.
 * Supports `right`, `balanced`, and `org` layouts plus all 5 Markmap themes (#935).
 */
export function layoutNoteMindmap(
  root: NoteMindmapNode,
  collapsedIds: ReadonlySet<string> = new Set(),
  opts: NoteMindmapLayoutOptions = {},
): {
  layout: MarkmapLayout;
  items: NoteMindmapLayoutItem[];
  edges: Array<{ d: string; color: string }>;
} {
  const mode: MarkmapLayoutMode = opts.layout ?? 'right';
  const palette = markmapThemeById(opts.theme);
  const colWidths = new Map<number, number>();

  function buildLayout(
    node: NoteMindmapNode,
    depth: number,
    branchIdx: number,
    side: 1 | -1 | 0,
  ): MarkmapLayoutNode {
    const collapsed = collapsedIds.has(node.id);
    const width = estimateNodeCardWidth(node, depth, collapsed);
    const height = depth === 0 ? 34 : 28;
    colWidths.set(depth, Math.max(colWidths.get(depth) ?? 0, width));
    const color =
      depth === 0 ? palette.rootColor : palette.branches[branchIdx % palette.branches.length];
    const children = collapsed
      ? []
      : node.children.map((child, idx) =>
          buildLayout(child, depth + 1, depth === 0 ? idx : branchIdx, side),
        );
    return {
      label: node.label,
      depth,
      x: 0,
      y: 0,
      width,
      height,
      color,
      side,
      children,
    };
  }

  const layoutRoot = buildLayout(root, 0, 0, mode === 'org' ? 0 : 1);

  if (mode === 'org') {
    const H_GAP = 24;
    const V_GAP = 48;
    const subWidth = new Map<MarkmapLayoutNode, number>();
    const measureW = (n: MarkmapLayoutNode): number => {
      if (n.children.length === 0) {
        subWidth.set(n, n.width);
        return n.width;
      }
      const kidsW =
        n.children.reduce((acc, c) => acc + measureW(c), 0) +
        H_GAP * (n.children.length - 1);
      const w = Math.max(n.width, kidsW);
      subWidth.set(n, w);
      return w;
    };
    measureW(layoutRoot);
    const assignOrg = (n: MarkmapLayoutNode, leftX: number, topY: number) => {
      const sw = subWidth.get(n) ?? n.width;
      n.x = Math.round(leftX + (sw - n.width) / 2);
      n.y = topY;
      if (n.children.length === 0) return;
      const kidsTotal =
        n.children.reduce((acc, c) => acc + (subWidth.get(c) ?? c.width), 0) +
        H_GAP * (n.children.length - 1);
      let curX = leftX + (sw - kidsTotal) / 2;
      const nextY = topY + n.height + V_GAP;
      for (const c of n.children) {
        const cw = subWidth.get(c) ?? c.width;
        assignOrg(c, curX, nextY);
        curX += cw + H_GAP;
      }
    };
    assignOrg(layoutRoot, 24, 24);
  } else if (mode === 'balanced') {
    const H_GAP = 58;
    const V_GAP = 14;
    const subHeight = new Map<MarkmapLayoutNode, number>();
    const leafCount = (n: MarkmapLayoutNode): number =>
      n.children.length === 0 ? 1 : n.children.reduce((s, c) => s + leafCount(c), 0);
    const setSideDeep = (n: MarkmapLayoutNode, side: 1 | -1) => {
      n.side = side;
      for (const c of n.children) setSideDeep(c, side);
    };
    const measureH = (n: MarkmapLayoutNode): number => {
      if (n.children.length === 0) {
        subHeight.set(n, n.height);
        return n.height;
      }
      const kidsH =
        n.children.reduce((acc, c) => acc + measureH(c), 0) +
        V_GAP * (n.children.length - 1);
      const h = Math.max(n.height, kidsH);
      subHeight.set(n, h);
      return h;
    };
    const rightKids: MarkmapLayoutNode[] = [];
    const leftKids: MarkmapLayoutNode[] = [];
    let rw = 0;
    let lw = 0;
    for (const c of layoutRoot.children) {
      const w = leafCount(c);
      if (rw <= lw) {
        setSideDeep(c, 1);
        rightKids.push(c);
        rw += w;
      } else {
        setSideDeep(c, -1);
        leftKids.push(c);
        lw += w;
      }
      measureH(c);
    }
    const assignSide = (n: MarkmapLayoutNode, edgeX: number, centerY: number) => {
      const side = n.side === -1 ? -1 : 1;
      n.x = side === 1 ? edgeX : edgeX - n.width;
      n.y = Math.round(centerY - n.height / 2);
      if (n.children.length === 0) return;
      const totalH =
        n.children.reduce((acc, c) => acc + (subHeight.get(c) ?? c.height), 0) +
        V_GAP * (n.children.length - 1);
      let curY = centerY - totalH / 2;
      const nextEdge = side === 1 ? n.x + n.width + H_GAP : n.x - H_GAP;
      for (const c of n.children) {
        const ch = subHeight.get(c) ?? c.height;
        assignSide(c, nextEdge, curY + ch / 2);
        curY += ch + V_GAP;
      }
    };
    layoutRoot.x = 0;
    layoutRoot.y = -Math.round(layoutRoot.height / 2);
    const placeGroup = (kids: MarkmapLayoutNode[], side: 1 | -1) => {
      if (kids.length === 0) return;
      const totalH =
        kids.reduce((acc, c) => acc + (subHeight.get(c) ?? c.height), 0) +
        V_GAP * (kids.length - 1);
      let curY = -totalH / 2;
      const edgeX = side === 1 ? layoutRoot.x + layoutRoot.width + H_GAP : layoutRoot.x - H_GAP;
      for (const c of kids) {
        const ch = subHeight.get(c) ?? c.height;
        assignSide(c, edgeX, curY + ch / 2);
        curY += ch + V_GAP;
      }
    };
    placeGroup(rightKids, 1);
    placeGroup(leftKids, -1);
  } else {
    // Classic unidirectional right layout
    const colX = new Map<number, number>();
    let curX = 24;
    const maxDepth = Math.max(0, ...Array.from(colWidths.keys()));
    for (let d = 0; d <= maxDepth; d += 1) {
      colX.set(d, curX);
      curX += (colWidths.get(d) ?? 90) + 58;
    }

    let nextLeafY = 24;
    const rowGap = 14;
    const assignCoords = (n: MarkmapLayoutNode): void => {
      n.x = colX.get(n.depth) ?? 24;
      if (n.children.length === 0) {
        n.y = nextLeafY;
        nextLeafY += n.height + rowGap;
        return;
      }
      for (const c of n.children) assignCoords(c);
      const first = n.children[0];
      const last = n.children[n.children.length - 1];
      const midY = (first.y + first.height / 2 + (last.y + last.height / 2)) / 2;
      n.y = Math.round(midY - n.height / 2);
    };
    assignCoords(layoutRoot);
  }

  // Normalize coordinates so minX >= 24 and minY >= 20
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  function measureBounds(n: MarkmapLayoutNode): void {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
    for (const c of n.children) measureBounds(c);
  }
  measureBounds(layoutRoot);
  const shiftX = minX < 24 ? 24 - minX : 0;
  const shiftY = minY < 20 ? 20 - minY : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    const shiftAll = (n: MarkmapLayoutNode) => {
      n.x += shiftX;
      n.y += shiftY;
      for (const c of n.children) shiftAll(c);
    };
    shiftAll(layoutRoot);
    maxX += shiftX;
    maxY += shiftY;
  }

  const layout: MarkmapLayout = {
    root: layoutRoot,
    width: Math.max(240, maxX + 36),
    height: Math.max(80, maxY + 24),
    mode,
  };

  const items: NoteMindmapLayoutItem[] = [];
  const edges: Array<{ d: string; color: string }> = [];

  const walk = (node: NoteMindmapNode, ln: MarkmapLayoutNode, path: number[]) => {
    const collapsed = collapsedIds.has(node.id);
    const hiddenCount = collapsed ? countDescendants(node) : 0;
    items.push({
      node,
      layout: ln,
      path,
      key: path.join('.'),
      hiddenCount,
    });
    if (collapsed) return;
    for (let i = 0; i < node.children.length && i < ln.children.length; i += 1) {
      const childLayout = ln.children[i];
      edges.push({
        d: buildMarkmapEdgePath(ln, childLayout, mode),
        color: childLayout.color,
      });
      walk(node.children[i], childLayout, [...path, i]);
    }
  };

  walk(root, layoutRoot, []);
  return { layout, items, edges };
}

export function getNoteMindmapNodeAtPath(
  root: NoteMindmapNode,
  path: readonly number[],
): NoteMindmapNode | null {
  let cur: NoteMindmapNode = root;
  for (const idx of path) {
    if (idx < 0 || idx >= cur.children.length) return null;
    cur = cur.children[idx];
  }
  return cur;
}

export function findNoteMindmapPathByLine(
  root: NoteMindmapNode,
  targetLine: number,
): number[] | null {
  if (root.line === targetLine) return [];
  const dfs = (node: NoteMindmapNode, path: number[]): number[] | null => {
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      const nextPath = [...path, i];
      if (child.line === targetLine) return nextPath;
      const sub = dfs(child, nextPath);
      if (sub) return sub;
    }
    return null;
  };
  return dfs(root, []);
}

export function navigateNoteMindmapPath(
  root: NoteMindmapNode,
  path: readonly number[],
  dir: 'up' | 'down' | 'left' | 'right',
  collapsedIds: ReadonlySet<string> = new Set(),
): number[] {
  const cur = getNoteMindmapNodeAtPath(root, path);
  if (!cur) return [];
  if (dir === 'left') {
    return path.length > 0 ? path.slice(0, -1) : [];
  }
  if (dir === 'right') {
    if (cur.children.length > 0 && !collapsedIds.has(cur.id)) {
      return [...path, 0];
    }
    return [...path];
  }
  if (path.length === 0) return [];
  const parent = getNoteMindmapNodeAtPath(root, path.slice(0, -1));
  if (!parent) return [...path];
  const idx = path[path.length - 1];
  const nextIdx = dir === 'up' ? idx - 1 : idx + 1;
  if (nextIdx >= 0 && nextIdx < parent.children.length) {
    return [...path.slice(0, -1), nextIdx];
  }
  return [...path];
}

/**
 * Rename a node in place without modifying any surrounding body content.
 */
export function renameNoteMindmapNode(
  markdown: string,
  node: NoteMindmapNode,
  rawLabel: string,
  tree?: NoteMindmapTree,
): NoteMindmapMutationResult | null {
  const clean = cleanSingleLineLabel(rawLabel);
  if (!clean) return null;
  const { lines, eol } = normalizeDoc(markdown);

  if (node.kind === 'root' || node.line <= 0) {
    const insertIdx = Math.max(0, (tree?.bodyStartLine ?? 1) - 1);
    const nextLines = [...lines];
    const insertBlock = [`# ${clean}`];
    if (insertIdx < nextLines.length && nextLines[insertIdx].trim() !== '') {
      insertBlock.push('');
    }
    nextLines.splice(insertIdx, 0, ...insertBlock);
    return { markdown: joinDoc(nextLines, eol), targetLine: insertIdx + 1 };
  }

  const idx = node.line - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const nextLine = `${node.prefix}${clean}`;
  if (lines[idx] === nextLine) return null;
  const nextLines = [...lines];
  nextLines[idx] = nextLine;
  return { markdown: joinDoc(nextLines, eol), targetLine: node.line };
}

function buildInheritedListLine(
  template: NoteMindmapNode,
  indent: number,
  cleanLabel: string,
  orderedMode: 'next' | 'reset',
): string {
  const pad = ' '.repeat(Math.max(0, indent));
  const isTask = template.checked !== null && template.checked !== undefined;
  const ordMatch = template.listMarker ? /^(\d+)([.)])$/.exec(template.listMarker) : null;
  if (ordMatch) {
    const nextNum = orderedMode === 'next' ? Number(ordMatch[1]) + 1 : 1;
    const delim = ordMatch[2];
    return `${pad}${nextNum}${delim}${isTask ? ' [ ]' : ''} ${cleanLabel}`;
  }
  const bullet = template.listMarker && /^[-*+]$/.test(template.listMarker) ? template.listMarker : '-';
  return `${pad}${bullet}${isTask ? ' [ ]' : ''} ${cleanLabel}`;
}

/**
 * Add a child node under `parentNode` while preserving all existing paragraphs,
 * code blocks, tables, and sibling sections.
 * #963 — Inherits task list (`- [ ]`) and ordered list (`1.`) syntax from the
 * parent node (or existing list children).
 */
export function addChildNoteMindmapNode(
  markdown: string,
  parentNode: NoteMindmapNode,
  rawLabel: string,
  tree?: NoteMindmapTree,
): NoteMindmapMutationResult | null {
  const clean = cleanSingleLineLabel(rawLabel);
  if (!clean) return null;
  const { lines, eol } = normalizeDoc(markdown);
  const nextLines = [...lines];

  // Decide child line syntax.
  let childLine = '';
  let wantBlankBefore = false;
  let attachAfterLine: number | null = null;

  if (parentNode.kind === 'root') {
    const headingChildren = parentNode.children.filter((c) => c.kind === 'heading');
    const level =
      headingChildren.length > 0
        ? Math.min(...headingChildren.map((c) => c.headingLevel))
        : 2;
    childLine = `${'#'.repeat(Math.max(1, Math.min(6, level)))} ${clean}`;
    wantBlankBefore = true;
  } else if (parentNode.kind === 'heading') {
    const onlyListChildren =
      parentNode.children.length > 0 && parentNode.children.every((c) => c.kind === 'list');
    if (onlyListChildren) {
      const lastChild = parentNode.children[parentNode.children.length - 1];
      childLine = buildInheritedListLine(lastChild, lastChild.listIndent, clean, 'next');
      attachAfterLine = lastChild.contentEndLine;
      wantBlankBefore = false;
    } else if (parentNode.headingLevel < 6) {
      const firstHeadingChild = parentNode.children.find((c) => c.kind === 'heading');
      const level = firstHeadingChild
        ? firstHeadingChild.headingLevel
        : Math.min(6, parentNode.headingLevel + 1);
      childLine = `${'#'.repeat(level)} ${clean}`;
      wantBlankBefore = true;
    } else {
      childLine = `- ${clean}`;
      wantBlankBefore = false;
    }
  } else {
    // Child under a list item: nested list item (CommonMark §5.2 indent >= marker.length + 1),
    // inheriting task/ordered traits (#963).
    const existingListChildren = parentNode.children.filter((c) => c.kind === 'list');
    if (existingListChildren.length > 0) {
      const lastChild = existingListChildren[existingListChildren.length - 1];
      childLine = buildInheritedListLine(lastChild, lastChild.listIndent, clean, 'next');
    } else {
      const indentStep = parentNode.listMarker
        ? Math.max(2, parentNode.listMarker.length + 1)
        : 2;
      childLine = buildInheritedListLine(
        parentNode,
        Math.max(0, parentNode.listIndent) + indentStep,
        clean,
        'reset',
      );
    }
    wantBlankBefore = false;
  }

  let insertIdx: number;
  if (parentNode.kind === 'root' && parentNode.children.length === 0) {
    // Empty or heading-less note: append after existing content (or bodyStartLine).
    let lastNonBlank = nextLines.length - 1;
    const minIdx = Math.max(0, (tree?.bodyStartLine ?? 1) - 1);
    while (lastNonBlank >= minIdx && !nextLines[lastNonBlank].trim()) {
      lastNonBlank -= 1;
    }
    insertIdx = lastNonBlank < minIdx ? minIdx : lastNonBlank + 1;
  } else if (attachAfterLine !== null) {
    insertIdx = Math.min(nextLines.length, Math.max(0, attachAfterLine));
  } else {
    insertIdx = Math.min(nextLines.length, Math.max(0, parentNode.contentEndLine));
  }

  const toInsert: string[] = [];
  if (wantBlankBefore && insertIdx > 0 && nextLines[insertIdx - 1]?.trim() !== '') {
    toInsert.push('');
  }
  const targetLine = insertIdx + toInsert.length + 1;
  toInsert.push(childLine);
  if (wantBlankBefore && insertIdx < nextLines.length && nextLines[insertIdx]?.trim() !== '') {
    toInsert.push('');
  }

  nextLines.splice(insertIdx, 0, ...toInsert);
  return { markdown: joinDoc(nextLines, eol), targetLine };
}

/**
 * Add a sibling node immediately after `node`'s full section/subtree.
 * #963 — Inherits task list (`- [ ]`) and ordered list (`N+1.`) traits.
 */
export function addSiblingNoteMindmapNode(
  markdown: string,
  node: NoteMindmapNode,
  rawLabel: string,
  tree?: NoteMindmapTree,
): NoteMindmapMutationResult | null {
  if (node.kind === 'root') {
    return addChildNoteMindmapNode(markdown, node, rawLabel, tree);
  }
  const clean = cleanSingleLineLabel(rawLabel);
  if (!clean) return null;
  const { lines, eol } = normalizeDoc(markdown);
  const nextLines = [...lines];

  let siblingLine = '';
  let wantBlankBefore = false;
  if (node.kind === 'heading') {
    siblingLine = `${'#'.repeat(Math.max(1, Math.min(6, node.headingLevel)))} ${clean}`;
    wantBlankBefore = true;
  } else {
    siblingLine = buildInheritedListLine(node, node.listIndent, clean, 'next');
    wantBlankBefore = false;
  }

  const insertIdx = Math.min(nextLines.length, Math.max(0, node.contentEndLine));
  const toInsert: string[] = [];
  if (wantBlankBefore && insertIdx > 0 && nextLines[insertIdx - 1]?.trim() !== '') {
    toInsert.push('');
  }
  const targetLine = insertIdx + toInsert.length + 1;
  toInsert.push(siblingLine);
  if (wantBlankBefore && insertIdx < nextLines.length && nextLines[insertIdx]?.trim() !== '') {
    toInsert.push('');
  }
  nextLines.splice(insertIdx, 0, ...toInsert);
  return { markdown: joinDoc(nextLines, eol), targetLine };
}

/**
 * Delete one or more selected nodes (along with their subtrees). Root node
 * (whether virtual or unwrapped single-H1) cannot be deleted so pressing
 * Backspace/Delete on mount can never wipe the entire document.
 */
export function deleteNoteMindmapNodes(
  markdown: string,
  nodes: readonly NoteMindmapNode[],
  rootNode?: NoteMindmapNode,
): NoteMindmapMutationResult | null {
  const valid = nodes.filter(
    (n) => n.kind !== 'root' && n.line > 0 && (!rootNode || n !== rootNode),
  );
  if (valid.length === 0) return null;

  // Prune nodes whose line range is already contained inside another selected node.
  const pruned = valid.filter(
    (cand) =>
      !valid.some(
        (other) =>
          other !== cand &&
          other.line <= cand.line &&
          other.sectionEndLine >= cand.sectionEndLine,
      ),
  );
  if (pruned.length === 0) return null;

  // Delete bottom-up so earlier line indices remain stable.
  pruned.sort((a, b) => b.line - a.line);
  const { lines, eol } = normalizeDoc(markdown);
  const nextLines = [...lines];

  let focusLine = 1;
  for (const node of pruned) {
    const startIdx = Math.max(0, node.line - 1);
    const endIdx = Math.min(nextLines.length - 1, node.sectionEndLine - 1);
    if (startIdx > endIdx) continue;
    nextLines.splice(startIdx, endIdx - startIdx + 1);
    // Collapse only duplicate blank lines directly at the splice seam —
    // never touch blank lines inside code blocks, math blocks, or frontmatter.
    while (
      startIdx > 0 &&
      startIdx < nextLines.length &&
      !nextLines[startIdx - 1].trim() &&
      !nextLines[startIdx].trim()
    ) {
      nextLines.splice(startIdx, 1);
    }
    focusLine = Math.max(1, startIdx);
  }
  return { markdown: joinDoc(nextLines, eol), targetLine: focusLine };
}

/**
 * Swap a node with its previous (`delta = -1`) or next (`delta = +1`) sibling,
 * moving each sibling's ENTIRE source section (prose, code, tables, children)
 * intact.
 */
export function moveNoteMindmapSibling(
  markdown: string,
  parentNode: NoteMindmapNode,
  childIndex: number,
  delta: -1 | 1,
): NoteMindmapMutationResult | null {
  const targetIndex = childIndex + delta;
  if (
    childIndex < 0 ||
    childIndex >= parentNode.children.length ||
    targetIndex < 0 ||
    targetIndex >= parentNode.children.length
  ) {
    return null;
  }

  const firstIdx = Math.min(childIndex, targetIndex);
  const secondIdx = Math.max(childIndex, targetIndex);
  const first = parentNode.children[firstIdx];
  const second = parentNode.children[secondIdx];
  // Require identical kind AND heading level / list indent so swapping never
  // silently reparents a deeper sibling under a shallower sibling.
  if (
    first.kind !== second.kind ||
    first.headingLevel !== second.headingLevel ||
    first.listIndent !== second.listIndent ||
    first.line <= 0 ||
    second.line <= 0
  ) {
    return null;
  }

  const { lines, eol } = normalizeDoc(markdown);
  const aStart = first.line - 1;
  const aEnd = first.contentEndLine - 1;
  const bStart = second.line - 1;
  const bEnd = second.contentEndLine - 1;
  if (aStart < 0 || bEnd >= lines.length || aEnd >= bStart) return null;

  // Only swap if lines strictly between aEnd and bStart are blank separators
  // (guarantees no foreign prose/node sits between the two siblings).
  for (let i = aEnd + 1; i < bStart; i += 1) {
    if (lines[i].trim()) return null;
  }

  const sliceA = lines.slice(aStart, aEnd + 1);
  const sep = lines.slice(aEnd + 1, bStart);
  const sliceB = lines.slice(bStart, bEnd + 1);

  const nextLines = [...lines];
  nextLines.splice(aStart, bEnd - aStart + 1, ...sliceB, ...sep, ...sliceA);

  // Compute the moved node's new 1-based start line.
  const movedLine =
    delta < 0
      ? aStart + 1 // moved up into `first`'s original position
      : aStart + sliceB.length + sep.length + 1; // moved down after `second`
  return { markdown: joinDoc(nextLines, eol), targetLine: movedLine };
}

/**
 * Promote (`delta = -1`) or demote (`delta = +1`) a heading subtree or list
 * item subtree in place, skipping fenced code blocks.
 */
export function relevelNoteMindmapNode(
  markdown: string,
  node: NoteMindmapNode,
  delta: -1 | 1,
): NoteMindmapMutationResult | null {
  if (node.kind === 'root' || node.line <= 0) return null;
  const { lines, eol } = normalizeDoc(markdown);
  const { bodyStartIdx } = scanFrontmatter(lines);
  const inertIndent = computeInertLineIndent(lines, bodyStartIdx);
  const startIdx = node.line - 1;
  const endIdx = Math.min(lines.length - 1, node.contentEndLine - 1);
  if (startIdx < 0 || startIdx > endIdx) return null;

  const nextLines = [...lines];
  let changed = false;

  if (node.kind === 'heading') {
    const nextRootLevel = node.headingLevel + delta;
    if (nextRootLevel < 1 || nextRootLevel > 6) return null;
    // Refuse demote if any descendant heading would exceed H6 (would flatten hierarchy).
    if (delta > 0) {
      for (let i = startIdx; i <= endIdx; i += 1) {
        if (inertIndent[i] >= 0) continue;
        const hm = HEADING_RE.exec(nextLines[i]);
        if (hm && hm[1].length + delta > 6) return null;
      }
    }
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (inertIndent[i] >= 0) continue;
      const hm = HEADING_RE.exec(nextLines[i]);
      if (!hm) continue;
      const lv = Math.max(1, Math.min(6, hm[1].length + delta));
      if (lv !== hm[1].length) {
        nextLines[i] = `${'#'.repeat(lv)}${nextLines[i].slice(hm[1].length)}`;
        changed = true;
      }
    }
  } else if (node.kind === 'list') {
    if (delta < 0 && node.listIndent < 1) return null;
    const dedentCols = delta < 0 ? Math.min(2, node.listIndent) : 0;
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (!nextLines[i].trim()) continue;
      if (delta > 0) {
        nextLines[i] = `  ${nextLines[i]}`;
        changed = true;
      } else {
        let removed = 0;
        let pos = 0;
        const l = nextLines[i];
        while (pos < l.length && removed < dedentCols) {
          if (l[pos] === ' ') {
            removed += 1;
            pos += 1;
          } else if (l[pos] === '\t') {
            removed += 2;
            pos += 1;
          } else {
            break;
          }
        }
        if (pos > 0) {
          nextLines[i] = l.slice(pos);
          changed = true;
        }
      }
    }
  }

  if (!changed) return null;
  return { markdown: joinDoc(nextLines, eol), targetLine: node.line };
}

/**
 * Toggle a Markdown task list checkbox (`- [ ]` <-> `- [x]`) on `node.line`.
 */
export function toggleNoteMindmapTask(
  markdown: string,
  node: NoteMindmapNode,
): NoteMindmapMutationResult | null {
  if (node.kind !== 'list' || node.checked === null || node.checked === undefined || node.line <= 0) {
    return null;
  }
  const { lines, eol } = normalizeDoc(markdown);
  const idx = node.line - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const line = lines[idx];
  const toggled = node.checked
    ? line.replace(/\[[xX]\]/, '[ ]')
    : line.replace(/\[ \]/, '[x]');
  if (toggled === line) return null;
  const nextLines = [...lines];
  nextLines[idx] = toggled;
  return { markdown: joinDoc(nextLines, eol), targetLine: node.line };
}

/**
 * Render a standalone SVG string from a `NoteMindmapNode` tree (for Export SVG / PNG).
 */
export function renderNoteMindmapSvg(
  root: NoteMindmapNode,
  collapsedIds: ReadonlySet<string> = new Set(),
  opts: { dark?: boolean; layout?: MarkmapLayoutMode; theme?: MarkmapThemeId } = {},
): string {
  const { layout, items, edges } = layoutNoteMindmap(root, collapsedIds, {
    layout: opts.layout,
    theme: opts.theme,
  });
  const palette = markmapThemeById(opts.theme);
  const isSolid = Boolean(palette.solid);
  const fg = opts.dark ? '#e5e7eb' : '#1f2937';
  const bg = opts.dark ? '#1e1e1e' : '#ffffff';
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const edgeMarkup = edges
    .map(
      (e) =>
        `<path d="${e.d}" fill="none" stroke="${e.color}" stroke-width="2" stroke-linecap="round" opacity="0.85"/>`,
    )
    .join('\n  ');

  const nodeMarkup = items
    .map(({ layout: n }) => {
      const rx = n.depth === 0 ? 8 : 6;
      const fillOpacity = isSolid ? '1' : n.depth === 0 ? '0.18' : '0.10';
      const textFill = isSolid ? contrastTextForHex(n.color) : fg;
      const fontWeight = n.depth === 0 ? '600' : '500';
      const fontSize = n.depth === 0 ? 14 : n.depth === 1 ? 13 : 12;
      const textY = Math.round(n.y + n.height / 2 + fontSize * 0.35);
      return [
        `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${n.color}" fill-opacity="${fillOpacity}" stroke="${n.color}" stroke-width="${n.depth === 0 ? 1.8 : 1.3}"/>`,
        `<text x="${n.x + 12}" y="${textY}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif" font-size="${fontSize}" font-weight="${fontWeight}" fill="${textFill}">${esc(n.label)}</text>`,
      ].join('');
    })
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" style="color:${fg};background:${bg}">\n  ${edgeMarkup}\n  ${nodeMarkup}\n</svg>`;
}
