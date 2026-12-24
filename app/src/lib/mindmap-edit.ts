/**
 * #887 — Pure tree-editing helpers + Markdown round-trip for the graphical
 * mindmap editor. The fence stays ordinary ```markmap Markdown; the editor
 * only parses it to a tree, edits the tree, and serializes it back.
 */
import { parseMarkmapTree, type MarkmapNode } from './markmap-render';

export type MindmapPath = number[];

export function cleanMarkmapLabel(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

export function cloneMarkmapTree(node: MarkmapNode): MarkmapNode {
  return {
    label: node.label,
    children: node.children.map(cloneMarkmapTree),
  };
}

/**
 * Canonical Markdown for a tree: the root becomes a `# ` heading and every
 * descendant a nested `- ` bullet indented by two spaces per level. Feeding
 * the result back through parseMarkmapTree yields the same tree.
 */
export function serializeMarkmapTree(root: MarkmapNode, fallbackLabel = 'Untitled'): string {
  const lines: string[] = [`# ${cleanMarkmapLabel(root.label) || fallbackLabel}`];
  const emit = (children: MarkmapNode[], level: number) => {
    const pad = '  '.repeat(level);
    for (const child of children) {
      lines.push(`${pad}- ${cleanMarkmapLabel(child.label) || fallbackLabel}`);
      emit(child.children, level + 1);
    }
  };
  emit(root.children, 0);
  return lines.join('\n');
}

export function getMarkmapNode(root: MarkmapNode, path: MindmapPath): MarkmapNode | null {
  let cur: MarkmapNode | undefined = root;
  for (const idx of path) {
    cur = cur?.children[idx];
    if (!cur) return null;
  }
  return cur ?? null;
}

export function updateMarkmapLabel(root: MarkmapNode, path: MindmapPath, label: string): MarkmapNode {
  const cleaned = cleanMarkmapLabel(label);
  if (!cleaned) return root;
  const target = getMarkmapNode(root, path);
  if (!target || target.label === cleaned) return root;
  const tree = cloneMarkmapTree(root);
  const node = getMarkmapNode(tree, path);
  if (node) node.label = cleaned;
  return tree;
}

export function addMarkmapChild(
  root: MarkmapNode,
  path: MindmapPath,
  label: string,
): { tree: MarkmapNode; path: MindmapPath } {
  const cleaned = cleanMarkmapLabel(label) || 'Topic';
  const tree = cloneMarkmapTree(root);
  const parent = getMarkmapNode(tree, path);
  if (!parent) return { tree: root, path };
  const newPath = [...path, parent.children.length];
  parent.children.push({ label: cleaned, children: [] });
  return { tree, path: newPath };
}

/** Insert a new node right after the one at `path`; null for the root. */
export function addMarkmapSibling(
  root: MarkmapNode,
  path: MindmapPath,
  label: string,
): { tree: MarkmapNode; path: MindmapPath } | null {
  if (path.length === 0) return null;
  const cleaned = cleanMarkmapLabel(label) || 'Topic';
  const tree = cloneMarkmapTree(root);
  const parentPath = path.slice(0, -1);
  const parent = getMarkmapNode(tree, parentPath);
  if (!parent) return null;
  const idx = path[path.length - 1];
  if (idx < 0 || idx >= parent.children.length) return null;
  parent.children.splice(idx + 1, 0, { label: cleaned, children: [] });
  return { tree, path: [...parentPath, idx + 1] };
}

/**
 * #908 — Split clipboard text into child-node labels (1 non-empty line = 1 child),
 * stripping common Markdown list/heading prefixes (`- `, `* `, `1. `, `# `).
 */
export function parsePastedMindmapLines(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = cleanMarkmapLabel(
      line.replace(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|#{1,6}\s+)/, ''),
    );
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/** #908 — Append multiple child nodes under `path` in one atomic tree update. */
export function addMarkmapChildren(
  root: MarkmapNode,
  path: MindmapPath,
  labels: string[],
): { tree: MarkmapNode; addedPaths: MindmapPath[] } | null {
  const cleaned = labels.map(cleanMarkmapLabel).filter(Boolean);
  if (!cleaned.length) return null;
  const tree = cloneMarkmapTree(root);
  const parent = getMarkmapNode(tree, path);
  if (!parent) return null;
  const addedPaths: MindmapPath[] = [];
  for (const label of cleaned) {
    addedPaths.push([...path, parent.children.length]);
    parent.children.push({ label, children: [] });
  }
  return { tree, addedPaths };
}

/**
 * #908 — Batch-delete multiple selected paths safely: root `[]` is never deleted,
 * descendants of an already-selected ancestor are pruned, and remaining nodes are
 * deleted deepest- & highest-index-first so sibling indices never shift mid-loop.
 */
export function removeMarkmapNodes(
  root: MarkmapNode,
  paths: MindmapPath[],
): { tree: MarkmapNode; nextPath: MindmapPath } | null {
  const valid = paths.filter((p) => p.length > 0);
  if (!valid.length) return null;
  const isAncestor = (anc: MindmapPath, desc: MindmapPath) =>
    anc.length < desc.length && anc.every((v, i) => desc[i] === v);
  const uniqueKeys = new Set<string>();
  const deduped: MindmapPath[] = [];
  for (const p of valid) {
    const k = markmapPathKey(p);
    if (uniqueKeys.has(k)) continue;
    uniqueKeys.add(k);
    deduped.push(p);
  }
  const topLevel = deduped.filter((p) => !deduped.some((other) => isAncestor(other, p)));
  if (!topLevel.length) return null;

  // Sort deepest-first, then highest sibling index first.
  topLevel.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    for (let i = 0; i < a.length; i += 1) {
      if (b[i] !== a[i]) return b[i] - a[i];
    }
    return 0;
  });

  const tree = cloneMarkmapTree(root);
  let lastParentPath: MindmapPath = [];
  let lastIdx = 0;
  for (const p of topLevel) {
    const parentPath = p.slice(0, -1);
    const parent = getMarkmapNode(tree, parentPath);
    const idx = p[p.length - 1];
    if (!parent || idx < 0 || idx >= parent.children.length) continue;
    parent.children.splice(idx, 1);
    lastParentPath = parentPath;
    lastIdx = idx;
  }
  const survivingParent = getMarkmapNode(tree, lastParentPath);
  const nextPath =
    survivingParent && survivingParent.children.length > 0
      ? [...lastParentPath, Math.min(lastIdx, survivingParent.children.length - 1)]
      : lastParentPath;
  return { tree, nextPath };
}

/** Remove the subtree at `path` (root is never removable) and pick the next selection. */
export function removeMarkmapNode(
  root: MarkmapNode,
  path: MindmapPath,
): { tree: MarkmapNode; nextPath: MindmapPath } | null {
  if (path.length === 0) return null;
  const tree = cloneMarkmapTree(root);
  const parentPath = path.slice(0, -1);
  const parent = getMarkmapNode(tree, parentPath);
  if (!parent) return null;
  const idx = path[path.length - 1];
  if (idx < 0 || idx >= parent.children.length) return null;
  parent.children.splice(idx, 1);
  const nextPath =
    parent.children.length === 0
      ? parentPath
      : [...parentPath, Math.min(idx, parent.children.length - 1)];
  return { tree, nextPath };
}

/** Reorder a node among its siblings (Alt+↑/↓). */
export function moveMarkmapSibling(
  root: MarkmapNode,
  path: MindmapPath,
  delta: number,
): { tree: MarkmapNode; path: MindmapPath } | null {
  if (path.length === 0 || delta === 0) return null;
  const tree = cloneMarkmapTree(root);
  const parentPath = path.slice(0, -1);
  const parent = getMarkmapNode(tree, parentPath);
  if (!parent) return null;
  const idx = path[path.length - 1];
  const nextIdx = idx + delta;
  if (idx < 0 || idx >= parent.children.length) return null;
  if (nextIdx < 0 || nextIdx >= parent.children.length) return null;
  const [node] = parent.children.splice(idx, 1);
  parent.children.splice(nextIdx, 0, node);
  return { tree, path: [...parentPath, nextIdx] };
}

/** Arrow-key navigation over the tree; returns the path to select next. */
export function navigateMarkmapSelection(
  root: MarkmapNode,
  path: MindmapPath,
  dir: 'up' | 'down' | 'left' | 'right',
  collapsedKeys?: ReadonlySet<string>,
): MindmapPath {
  const node = getMarkmapNode(root, path);
  if (!node) return [];
  if (dir === 'left') {
    return path.length === 0 ? path : path.slice(0, -1);
  }
  if (dir === 'right') {
    if (collapsedKeys?.has(markmapPathKey(path))) return path;
    return node.children.length > 0 ? [...path, 0] : path;
  }
  if (path.length === 0) {
    if (node.children.length === 0) return path;
    return [0];
  }
  const parent = getMarkmapNode(root, path.slice(0, -1));
  if (!parent) return path;
  const idx = path[path.length - 1];
  const nextIdx = dir === 'up' ? idx - 1 : idx + 1;
  if (nextIdx < 0 || nextIdx >= parent.children.length) return path;
  return [...path.slice(0, -1), nextIdx];
}

export function markmapPathKey(path: MindmapPath): string {
  return path.join('.');
}

export interface MarkmapFence {
  index: number;
  body: string;
  bodyFrom: number;
  bodyTo: number;
}

/** Locate every ```markmap / ```mm fenced block in `doc` with body offsets. */
export function findMarkmapFences(doc: string): MarkmapFence[] {
  const lines = doc.split('\n');
  const out: MarkmapFence[] = [];
  let i = 0;
  while (i < lines.length) {
    const open = /^(\s*)(`{3,}|~{3,})\s*(markmap|mm)\s*$/i.exec(lines[i].replace(/\r$/, ''));
    if (!open) {
      i++;
      continue;
    }
    const fenceChar = open[2][0] === '`' ? '`' : '~';
    const closeRe = new RegExp(`^\\s*\\${fenceChar}{${open[2].length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !closeRe.test(lines[j].replace(/\r$/, ''))) j++;
    if (j >= lines.length) break; // unclosed fence
    const bodyLines = lines.slice(i + 1, j).map((l) => l.replace(/\r$/, ''));
    let bodyFrom = 0;
    for (let k = 0; k <= i; k++) bodyFrom += lines[k].length + 1;
    let closeStart = 0;
    for (let k = 0; k < j; k++) closeStart += lines[k].length + 1;
    const bodyTo = j === i + 1 ? bodyFrom : closeStart - 1;
    out.push({
      index: out.length,
      body: bodyLines.join('\n'),
      bodyFrom,
      bodyTo,
    });
    i = j + 1;
  }
  return out;
}

/**
 * Replace a markmap fence body. Prefers `fenceIndex` when its body still
 * matches `expectedBody`; otherwise falls back to the fence with that body.
 */
export function replaceMarkmapFence(
  doc: string,
  opts: { fenceIndex?: number; expectedBody?: string; nextBody: string },
): string | null {
  const fences = findMarkmapFences(doc);
  if (!fences.length) return null;
  const norm = (s: string) => s.replace(/\r\n/g, '\n').trim();
  let fence: MarkmapFence | undefined;
  if (opts.expectedBody !== undefined) {
    const expected = norm(opts.expectedBody);
    if (opts.fenceIndex !== undefined) {
      const byIdx = fences[opts.fenceIndex];
      if (byIdx && norm(byIdx.body) === expected) fence = byIdx;
    }
    fence = fence ?? fences.find((f) => norm(f.body) === expected);
  } else if (opts.fenceIndex !== undefined) {
    fence = fences[opts.fenceIndex];
  }
  if (!fence) return null;
  const next = opts.nextBody.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  return doc.slice(0, fence.bodyFrom) + next + doc.slice(fence.bodyTo);
}

export { parseMarkmapTree };
