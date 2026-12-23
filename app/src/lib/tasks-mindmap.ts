/**
 * #917 — Global Tasks Mindmap tree builder & dual-layout engine (`balanced` / `right`).
 *
 * Hierarchy:
 *   Root ("全局任务" / "Global Tasks")
 *     └─ Note filename (in workspace tree order)
 *          └─ Headings H1–H3 only (H4–H6 are intentionally skipped to keep depth compact)
 *               └─ Tasks (`- [ ]` / `- [x]`), with indented sub-tasks nested as children
 */

import { markmapThemeById, type MarkmapThemeId } from './markmap-render';

export type TaskMindmapLayoutMode = 'balanced' | 'right' | 'org';

export interface TaskMindmapNode {
  id: string;
  label: string;
  kind: 'root' | 'file' | 'heading' | 'task';
  done?: boolean;
  path?: string;
  line?: number;
  children: TaskMindmapNode[];
}

export interface TaskMindmapFileInput {
  path: string;
  fileName: string;
  content: string;
  /** Optional 1-based line filter (e.g. matching current TasksPanel filter). */
  allowedLines?: ReadonlySet<number>;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TASK_RE = /^(\s*)(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/;

function stripInlineMarkdown(raw: string): string {
  return raw
    .trim()
    .replace(/<\/?(?:span|font|mark|u|sub|sup|b|strong|i|em|s|del|kbd)\b[^>]*>/gi, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
}

function indentWidth(raw: string): number {
  let w = 0;
  for (const ch of raw) {
    w += ch === '\t' ? 2 : 1;
  }
  return w;
}

/**
 * Extract the H1–H3 + nested task tree for a single note.
 * - Headings H4–H6 are skipped so tasks under them attach to the nearest H1–H3 (or file root).
 * - Indented sub-tasks attach as children of their enclosing parent task.
 * - Empty heading branches (no matching tasks underneath) are pruned.
 */
export function buildNoteTasksSubtree(input: TaskMindmapFileInput): TaskMindmapNode | null {
  const lines = String(input.content ?? '').split(/\r?\n/);
  const fileNode: TaskMindmapNode = {
    id: `file:${input.path}`,
    label: input.fileName.replace(/\.md$/i, '') || input.fileName,
    kind: 'file',
    path: input.path,
    children: [],
  };

  let i = 0;
  // Skip YAML frontmatter
  if (lines[0]?.trim() === '---') {
    for (let j = 1; j < lines.length; j += 1) {
      const t = lines[j].trim();
      if (t === '---' || t === '...') {
        i = j + 1;
        break;
      }
    }
  }

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  interface HeadingFrame {
    level: number;
    node: TaskMindmapNode;
  }
  interface TaskFrame {
    indent: number;
    node: TaskMindmapNode;
  }

  const headingStack: HeadingFrame[] = [];
  let taskStack: TaskFrame[] = [];

  for (; i < lines.length; i += 1) {
    const raw = lines[i];
    const lineNo = i + 1;
    const fenceMatch = FENCE_RE.exec(raw);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && raw.trim() === marker) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const hMatch = HEADING_RE.exec(raw.trim());
    if (hMatch) {
      const level = hMatch[1].length;
      // Reset task nesting on any heading boundary
      taskStack = [];
      if (level <= 3) {
        const label = stripInlineMarkdown(hMatch[2]);
        if (!label) continue;
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        const parent = headingStack.length > 0 ? headingStack[headingStack.length - 1].node : fileNode;
        const hNode: TaskMindmapNode = {
          id: `h:${input.path}:${lineNo}`,
          label,
          kind: 'heading',
          path: input.path,
          line: lineNo,
          children: [],
        };
        parent.children.push(hNode);
        headingStack.push({ level, node: hNode });
      }
      // H4–H6 intentionally ignored per #917
      continue;
    }

    const tMatch = TASK_RE.exec(raw);
    if (tMatch) {
      const indent = indentWidth(tMatch[1]);
      const done = tMatch[2].toLowerCase() === 'x';
      const title = stripInlineMarkdown(tMatch[3]);
      if (!title) continue;

      const allowed = !input.allowedLines || input.allowedLines.has(lineNo);

      while (taskStack.length > 0 && taskStack[taskStack.length - 1].indent >= indent) {
        taskStack.pop();
      }

      if (!allowed) {
        // If a parent task is filtered out, do not attach visible subtasks under it.
        continue;
      }

      const taskNode: TaskMindmapNode = {
        id: `t:${input.path}:${lineNo}`,
        label: title,
        kind: 'task',
        done,
        path: input.path,
        line: lineNo,
        children: [],
      };

      const parent =
        taskStack.length > 0
          ? taskStack[taskStack.length - 1].node
          : headingStack.length > 0
            ? headingStack[headingStack.length - 1].node
            : fileNode;
      parent.children.push(taskNode);
      taskStack.push({ indent, node: taskNode });
      continue;
    }

    // Blank line or non-indented prose breaks task nesting
    if (raw.trim() && !/^\s/.test(raw)) {
      taskStack = [];
    }
  }

  // Prune heading branches that contain no tasks
  function prune(node: TaskMindmapNode): boolean {
    if (node.kind === 'task') return true;
    node.children = node.children.filter((child) => prune(child));
    return node.children.length > 0;
  }

  return prune(fileNode) ? fileNode : null;
}

/**
 * Build the complete global tasks mindmap tree across all workspace files.
 */
export function buildGlobalTasksMindmapTree(
  files: readonly TaskMindmapFileInput[],
  rootLabel = '全局任务',
): TaskMindmapNode {
  const children: TaskMindmapNode[] = [];
  for (const file of files) {
    const sub = buildNoteTasksSubtree(file);
    if (sub) children.push(sub);
  }
  return {
    id: 'root:global-tasks',
    label: rootLabel,
    kind: 'root',
    children,
  };
}

// ---------------------------------------------------------------------------
// Tri-mode mindmap layout (`balanced`, `right`, `org`) — markmap.js.org visual style
// ---------------------------------------------------------------------------

export interface LaidOutTaskNode {
  id: string;
  label: string;
  kind: TaskMindmapNode['kind'];
  done?: boolean;
  path?: string;
  line?: number;
  depth: number;
  side: 1 | -1 | 0;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasChildren: boolean;
  collapsed: boolean;
  childCount: number;
}

export interface LaidOutTaskEdge {
  id: string;
  d: string;
  color: string;
}

export interface LaidOutTaskMindmap {
  nodes: LaidOutTaskNode[];
  edges: LaidOutTaskEdge[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
}

function estimateNodeWidth(node: TaskMindmapNode, depth: number): number {
  const fontSize = depth === 0 ? 15 : depth === 1 ? 13.5 : 12.5;
  let units = 0;
  const maxChars = 48;
  const shown = node.label.length > maxChars ? `${node.label.slice(0, maxChars - 1)}…` : node.label;
  for (const ch of shown) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x2e7f ? 1.05 : 0.58;
  }
  const extra = node.kind === 'task' ? 38 : 26;
  return Math.max(64, Math.min(360, Math.ceil(units * fontSize) + extra));
}

function countVisibleLeaves(node: TaskMindmapNode, collapsed: ReadonlySet<string>): number {
  if (node.children.length === 0 || collapsed.has(node.id)) return 1;
  let sum = 0;
  for (const c of node.children) sum += countVisibleLeaves(c, collapsed);
  return Math.max(1, sum);
}

/**
 * Lay out `root` in `'right'`, `'balanced'`, or `'org'` (top-down org chart)
 * mode using any of the 5 shared Markmap color themes (#917 / #935).
 */
export function layoutTaskMindmap(
  root: TaskMindmapNode,
  mode: TaskMindmapLayoutMode,
  collapsed: ReadonlySet<string> = new Set(),
  themeId: MarkmapThemeId = 'default',
): LaidOutTaskMindmap {
  const palette = markmapThemeById(themeId);
  const H_GAP = mode === 'org' ? 24 : 56;
  const V_GAP = mode === 'org' ? 48 : 14;
  const nodes: LaidOutTaskNode[] = [];
  const edges: LaidOutTaskEdge[] = [];

  const rootW = estimateNodeWidth(root, 0);
  const rootH = 38;

  if (mode === 'org') {
    interface OrgSub {
      node: TaskMindmapNode;
      depth: number;
      color: string;
      width: number;
      height: number;
      subWidth: number;
      children: OrgSub[];
      x: number;
      y: number;
    }
    const measureOrg = (node: TaskMindmapNode, depth: number, branchIdx: number): OrgSub => {
      const w = estimateNodeWidth(node, depth);
      const h = depth === 0 ? 38 : depth === 1 ? 30 : 26;
      const color =
        depth === 0 ? palette.rootColor : palette.branches[branchIdx % palette.branches.length];
      const isCollapsed = collapsed.has(node.id);
      const kids = isCollapsed
        ? []
        : node.children.map((c, idx) => measureOrg(c, depth + 1, depth === 0 ? idx : branchIdx));
      const kidsW =
        kids.length === 0
          ? 0
          : kids.reduce((acc, k) => acc + k.subWidth, 0) + H_GAP * (kids.length - 1);
      return {
        node,
        depth,
        color,
        width: w,
        height: h,
        subWidth: Math.max(w, kidsW),
        children: kids,
        x: 0,
        y: 0,
      };
    };
    const rootSub = measureOrg(root, 0, 0);
    const assignOrg = (st: OrgSub, centerX: number, topY: number) => {
      st.x = Math.round(centerX - st.width / 2);
      st.y = topY;
      if (st.children.length === 0) return;
      const totalW =
        st.children.reduce((acc, c) => acc + c.subWidth, 0) + H_GAP * (st.children.length - 1);
      let curX = centerX - totalW / 2;
      const nextY = topY + st.height + V_GAP;
      for (const c of st.children) {
        assignOrg(c, curX + c.subWidth / 2, nextY);
        curX += c.subWidth + H_GAP;
      }
    };
    assignOrg(rootSub, 0, -rootH / 2);
    const emitOrg = (st: OrgSub, parent: OrgSub | null) => {
      if (parent) {
        const x1 = Math.round(parent.x + parent.width / 2);
        const y1 = parent.y + parent.height;
        const x2 = Math.round(st.x + st.width / 2);
        const y2 = st.y;
        const cy = Math.round((y1 + y2) / 2);
        edges.push({
          id: `e:${st.node.id}`,
          d: `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`,
          color: st.color,
        });
      }
      nodes.push({
        id: st.node.id,
        label: st.node.label,
        kind: st.node.kind,
        done: st.node.done,
        path: st.node.path,
        line: st.node.line,
        depth: st.depth,
        side: 0,
        color: st.color,
        x: st.x,
        y: st.y,
        width: st.width,
        height: st.height,
        hasChildren: st.node.children.length > 0,
        collapsed: collapsed.has(st.node.id),
        childCount: st.node.children.length,
      });
      for (const c of st.children) emitOrg(c, st);
    };
    emitOrg(rootSub, null);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x + n.width > maxX) maxX = n.x + n.width;
      if (n.y < minY) minY = n.y;
      if (n.y + n.height > maxY) maxY = n.y + n.height;
    }
    const pad = 48;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;
    return {
      nodes,
      edges,
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(320, maxX - minX),
      height: Math.max(240, maxY - minY),
    };
  }

  interface TempSubtree {
    node: TaskMindmapNode;
    depth: number;
    side: 1 | -1;
    color: string;
    width: number;
    height: number;
    subHeight: number;
    children: TempSubtree[];
    x: number;
    y: number;
  }

  function measure(node: TaskMindmapNode, depth: number, side: 1 | -1, color: string): TempSubtree {
    const w = estimateNodeWidth(node, depth);
    const h = depth === 0 ? 38 : depth === 1 ? 30 : 26;
    const isCollapsed = collapsed.has(node.id);
    const kids = isCollapsed
      ? []
      : node.children.map((c) => measure(c, depth + 1, side, color));
    const kidsHeight =
      kids.length === 0
        ? 0
        : kids.reduce((acc, k) => acc + k.subHeight, 0) + V_GAP * (kids.length - 1);
    return {
      node,
      depth,
      side,
      color,
      width: w,
      height: h,
      subHeight: Math.max(h, kidsHeight),
      children: kids,
      x: 0,
      y: 0,
    };
  }

  function assignCoords(st: TempSubtree, xEdge: number, centerY: number): void {
    // xEdge is the inner edge closest to root (left edge for right-side, right edge for left-side)
    st.x = st.side === 1 ? xEdge : xEdge - st.width;
    st.y = centerY - st.height / 2;
    if (st.children.length === 0) return;
    const totalH =
      st.children.reduce((acc, c) => acc + c.subHeight, 0) + V_GAP * (st.children.length - 1);
    let curY = centerY - totalH / 2;
    const childEdge = st.side === 1 ? st.x + st.width + H_GAP : st.x - H_GAP;
    for (const c of st.children) {
      const cy = curY + c.subHeight / 2;
      assignCoords(c, childEdge, cy);
      curY += c.subHeight + V_GAP;
    }
  }

  function emitTree(st: TempSubtree, parentAnchorX: number, parentAnchorY: number): void {
    const childAnchorX = st.side === 1 ? st.x : st.x + st.width;
    const childAnchorY = st.y + st.height / 2;
    const midX = (parentAnchorX + childAnchorX) / 2;
    edges.push({
      id: `e:${st.node.id}`,
      d: `M ${parentAnchorX} ${parentAnchorY} C ${midX} ${parentAnchorY}, ${midX} ${childAnchorY}, ${childAnchorX} ${childAnchorY}`,
      color: st.color,
    });
    nodes.push({
      id: st.node.id,
      label: st.node.label,
      kind: st.node.kind,
      done: st.node.done,
      path: st.node.path,
      line: st.node.line,
      depth: st.depth,
      side: st.side,
      color: st.color,
      x: st.x,
      y: st.y,
      width: st.width,
      height: st.height,
      hasChildren: st.node.children.length > 0,
      collapsed: collapsed.has(st.node.id),
      childCount: st.node.children.length,
    });
    const nextParentX = st.side === 1 ? st.x + st.width : st.x;
    for (const c of st.children) {
      emitTree(c, nextParentX, childAnchorY);
    }
  }

  const rootX = -rootW / 2;
  const rootY = -rootH / 2;
  nodes.push({
    id: root.id,
    label: root.label,
    kind: 'root',
    depth: 0,
    side: 1,
    color: palette.rootColor,
    x: rootX,
    y: rootY,
    width: rootW,
    height: rootH,
    hasChildren: root.children.length > 0,
    collapsed: collapsed.has(root.id),
    childCount: root.children.length,
  });

  if (!collapsed.has(root.id) && root.children.length > 0) {
    const rightSubs: TempSubtree[] = [];
    const leftSubs: TempSubtree[] = [];

    if (mode === 'right') {
      root.children.forEach((child, idx) => {
        const color = palette.branches[idx % palette.branches.length];
        rightSubs.push(measure(child, 1, 1, color));
      });
    } else {
      // Greedy leaf-weight balancing so left & right sides stay visually even
      let rightWeight = 0;
      let leftWeight = 0;
      root.children.forEach((child, idx) => {
        const color = palette.branches[idx % palette.branches.length];
        const w = countVisibleLeaves(child, collapsed);
        if (rightWeight <= leftWeight) {
          rightSubs.push(measure(child, 1, 1, color));
          rightWeight += w;
        } else {
          leftSubs.push(measure(child, 1, -1, color));
          leftWeight += w;
        }
      });
    }

    const layoutSide = (list: TempSubtree[], side: 1 | -1) => {
      if (list.length === 0) return;
      const totalH =
        list.reduce((acc, s) => acc + s.subHeight, 0) + V_GAP * (list.length - 1);
      let curY = -totalH / 2;
      const startEdge = side === 1 ? rootX + rootW + H_GAP : rootX - H_GAP;
      const rootEdge = side === 1 ? rootX + rootW : rootX;
      for (const s of list) {
        const cy = curY + s.subHeight / 2;
        assignCoords(s, startEdge, cy);
        emitTree(s, rootEdge, 0);
        curY += s.subHeight + V_GAP;
      }
    };

    layoutSide(rightSubs, 1);
    layoutSide(leftSubs, -1);
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y < minY) minY = n.y;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }
  const pad = 48;
  minX -= pad;
  maxX += pad;
  minY -= pad;
  maxY += pad;

  return {
    nodes,
    edges,
    minX,
    maxX,
    minY,
    maxY,
    width: Math.max(320, maxX - minX),
    height: Math.max(240, maxY - minY),
  };
}
