/**
 * #363 — Built-in zero-dependency Markmap mindmap renderer (` ```markmap `).
 *
 * Parses Markdown headings (`#`, `##`, `###`, …) and nested bullet/numbered
 * lists (`- `, `* `, `1. `) into a hierarchical tree and renders an inline,
 * self-contained horizontal SVG mindmap with color-coded cubic Bézier curves.
 */

export type MarkmapLayoutMode = 'right' | 'balanced' | 'org';
export type MarkmapThemeId =
  | 'default'
  | 'ocean'
  | 'forest'
  | 'sunset'
  | 'mono'
  | 'moss'
  | 'twilight'
  | 'crimson'
  | 'bauhaus'
  | 'macaron'
  | 'vivid';

export interface MarkmapMeta {
  layout: MarkmapLayoutMode;
  theme: MarkmapThemeId;
}

export interface MarkmapThemeDef {
  id: MarkmapThemeId;
  labelZh: string;
  labelEn: string;
  rootColor: string;
  branches: readonly string[];
  /** #955 — Render nodes as high-contrast solid color blocks with auto-computed text contrast. */
  solid?: boolean;
}

export const MARKMAP_THEMES: readonly MarkmapThemeDef[] = [
  {
    id: 'default',
    labelZh: '默认多彩',
    labelEn: 'Default',
    rootColor: '#2563eb',
    branches: ['#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4'],
  },
  {
    id: 'ocean',
    labelZh: '海洋蓝',
    labelEn: 'Ocean',
    rootColor: '#1d4ed8',
    branches: ['#0284c7', '#0891b2', '#2563eb', '#0ea5e9', '#4f46e5', '#0d9488'],
  },
  {
    id: 'forest',
    labelZh: '森系绿',
    labelEn: 'Forest',
    rootColor: '#047857',
    branches: ['#10b981', '#059669', '#14b8a6', '#65a30d', '#0d9488', '#22c55e'],
  },
  {
    id: 'sunset',
    labelZh: '落日暖',
    labelEn: 'Sunset',
    rootColor: '#ea580c',
    branches: ['#f97316', '#e11d48', '#f59e0b', '#ec4899', '#dc2626', '#d97706'],
  },
  {
    id: 'mono',
    labelZh: '极简灰',
    labelEn: 'Mono',
    rootColor: '#334155',
    branches: ['#475569', '#64748b', '#334155', '#6b7280', '#4b5563', '#52525b'],
  },
  {
    id: 'moss',
    labelZh: '苔藓森林',
    labelEn: 'Moss Forest',
    rootColor: '#265834',
    branches: ['#579360', '#656d4a', '#b6ad90', '#265834', '#1f2b1d', '#87986a'],
    solid: true,
  },
  {
    id: 'twilight',
    labelZh: '珊瑚暮蓝',
    labelEn: 'Coral Twilight',
    rootColor: '#191959',
    branches: ['#ff7b31', '#4a51d9', '#8cb5ff', '#ffabaa', '#191959', '#6c63ff'],
    solid: true,
  },
  {
    id: 'crimson',
    labelZh: '红蓝古典',
    labelEn: 'Classic Crimson',
    rootColor: '#363026',
    branches: ['#4e60ef', '#eb4758', '#aa0e1d', '#d9a441', '#363026', '#7a5c58'],
    solid: true,
  },
  {
    id: 'bauhaus',
    labelZh: '包豪斯',
    labelEn: 'Bauhaus',
    rootColor: '#18181b',
    branches: ['#f22816', '#f2b807', '#233ed9', '#18181b', '#e5e7eb', '#d97706'],
    solid: true,
  },
  {
    id: 'macaron',
    labelZh: '马卡龙',
    labelEn: 'Pastel Macaron',
    rootColor: '#ff6b6b',
    branches: ['#ff6b6b', '#ff9f69', '#97d3b6', '#88e2d7', '#6fd0f9', '#e18bee'],
    solid: true,
  },
  {
    id: 'vivid',
    labelZh: '活力彩虹',
    labelEn: 'Vivid Rainbow',
    rootColor: '#486aff',
    branches: ['#f3d321', '#00bc7b', '#f6a04d', '#f9423a', '#486aff', '#4d49be'],
    solid: true,
  },
];

export function isValidMarkmapThemeId(value: string | null | undefined): value is MarkmapThemeId {
  if (!value) return false;
  return MARKMAP_THEMES.some((t) => t.id === value);
}

export function markmapThemeById(id: string | undefined): MarkmapThemeDef {
  return MARKMAP_THEMES.find((t) => t.id === id) ?? MARKMAP_THEMES[0];
}

/**
 * #955 — Compute WCAG 2.1 highest-contrast foreground (`#111827` or `#ffffff`)
 * for any 3- or 6-digit hex background color.
 */
export function contrastTextForHex(hex: string): '#111827' | '#ffffff' {
  const clean = String(hex || '').trim().replace(/^#/, '');
  let r = 0;
  let g = 0;
  let b = 0;
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    r = parseInt(clean[0] + clean[0], 16);
    g = parseInt(clean[1] + clean[1], 16);
    b = parseInt(clean[2] + clean[2], 16);
  } else if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    r = parseInt(clean.slice(0, 2), 16);
    g = parseInt(clean.slice(2, 4), 16);
    b = parseInt(clean.slice(4, 6), 16);
  } else {
    return '#ffffff';
  }
  const toLinear = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  const contrastWhite = 1.05 / (lum + 0.05);
  // #111827 relative luminance is ~0.008568
  const contrastDark = (lum + 0.05) / (0.008568 + 0.05);
  return contrastDark > contrastWhite ? '#111827' : '#ffffff';
}

/**
 * #922 — Parse optional YAML frontmatter (`layout:` / `theme:`) from a
 * ```markmap fence body. Defaults to `{ layout: 'right', theme: 'default' }`.
 */
export function parseMarkmapMeta(source: string): MarkmapMeta {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(source ?? ''));
  let layout: MarkmapLayoutMode = 'right';
  let theme: MarkmapThemeId = 'default';
  if (m) {
    for (const rawLine of m[1].split(/\r?\n/)) {
      const kv = /^\s*([a-zA-Z0-9_-]+)\s*:\s*([a-zA-Z0-9_-]+)\s*$/.exec(rawLine);
      if (!kv) continue;
      const k = kv[1].toLowerCase();
      const v = kv[2].toLowerCase();
      if (k === 'layout' && (v === 'right' || v === 'balanced' || v === 'org')) {
        layout = v;
      } else if (k === 'theme' && isValidMarkmapThemeId(v)) {
        theme = v;
      }
    }
  }
  return { layout, theme };
}

/**
 * #922 — Attach `layout:` / `theme:` YAML frontmatter to a serialized markmap
 * body only when non-default so standard blocks stay unchanged, while
 * preserving any unrelated user-authored frontmatter keys (e.g. `title`,
 * `maxWidth`, `colorFreezeLevel`).
 */
export function applyMarkmapMeta(body: string, meta: Partial<MarkmapMeta>): string {
  const raw = String(body ?? '');
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const stripped = fmMatch ? raw.slice(fmMatch[0].length) : raw;
  const preservedLines = fmMatch
    ? fmMatch[1]
        .split(/\r?\n/)
        .filter((ln) => {
          const kv = /^\s*([a-zA-Z0-9_-]+)\s*:/.exec(ln);
          if (!kv) return ln.trim().length > 0;
          const key = kv[1].toLowerCase();
          return key !== 'layout' && key !== 'theme';
        })
    : [];
  const layout: MarkmapLayoutMode = meta.layout ?? 'right';
  const theme: MarkmapThemeId = meta.theme ?? 'default';
  const nextFmLines = [...preservedLines];
  if (layout !== 'right') nextFmLines.push(`layout: ${layout}`);
  if (theme !== 'default') nextFmLines.push(`theme: ${theme}`);
  if (nextFmLines.length === 0) return stripped;
  return `---\n${nextFmLines.join('\n')}\n---\n${stripped}`;
}

export interface MarkmapNode {
  label: string;
  children: MarkmapNode[];
}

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

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Parse Markdown headings and/or nested lists into a single root `MarkmapNode`.
 */
export function parseMarkmapTree(source: string): MarkmapNode {
  const lines = source
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
    .split(/\r?\n/);

  interface StackEntry {
    node: MarkmapNode;
    rank: number; // Headings: 1..6; lists: 100 + indentSpaces
  }

  const virtualRoot: MarkmapNode = { label: 'Mindmap', children: [] };
  const stack: StackEntry[] = [{ node: virtualRoot, rank: 0 }];
  let lastHeadingRank = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const rank = hMatch[1].length;
      const label = stripInlineMarkdown(hMatch[2]);
      if (!label) continue;
      lastHeadingRank = rank;
      const node: MarkmapNode = { label, children: [] };
      while (stack.length > 1 && stack[stack.length - 1].rank >= rank) {
        stack.pop();
      }
      stack[stack.length - 1].node.children.push(node);
      stack.push({ node, rank });
      continue;
    }

    const listMatch = rawLine.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.+)$/);
    if (listMatch) {
      const indent = listMatch[1].replace(/\t/g, '  ').length;
      const label = stripInlineMarkdown(listMatch[2]);
      if (!label) continue;
      const rank = (lastHeadingRank || 1) + 10 + indent;
      const node: MarkmapNode = { label, children: [] };
      while (stack.length > 1 && stack[stack.length - 1].rank >= rank) {
        stack.pop();
      }
      stack[stack.length - 1].node.children.push(node);
      stack.push({ node, rank });
    }
  }

  if (virtualRoot.children.length === 1) {
    return virtualRoot.children[0];
  }
  if (virtualRoot.children.length === 0) {
    const firstNonEmpty = lines.map((l) => stripInlineMarkdown(l)).find(Boolean) || 'Mindmap';
    return { label: firstNonEmpty, children: [] };
  }
  return virtualRoot;
}

// Default branch palette lives in `MARKMAP_THEMES[0].branches`.

function estimateTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x2e7f ? 1.05 : 0.58;
  }
  return Math.max(44, Math.ceil(units * fontSize) + 24);
}

export interface MarkmapLayoutNode {
  label: string;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  /** Direction relative to parent: `1` right, `-1` left (balanced), `0` top-down (org). */
  side?: 1 | -1 | 0;
  /** True when the underlying source node has child items (even if currently collapsed). */
  hasChildren?: boolean;
  /** Number of hidden descendants when collapsed (#953). */
  hiddenCount?: number;
  children: MarkmapLayoutNode[];
}

export interface MarkmapLayout {
  root: MarkmapLayoutNode;
  width: number;
  height: number;
  mode?: MarkmapLayoutMode;
}

/**
 * #922 — Build the SVG cubic Bézier path between `parent` and `child` matching
 * the active layout mode (`right`, `balanced`, or `org`).
 */
export function buildMarkmapEdgePath(
  parent: MarkmapLayoutNode,
  child: MarkmapLayoutNode,
  mode: MarkmapLayoutMode = 'right',
): string {
  if (mode === 'org') {
    const x1 = Math.round(parent.x + parent.width / 2);
    const y1 = parent.y + parent.height;
    const x2 = Math.round(child.x + child.width / 2);
    const y2 = child.y;
    const cy = Math.round((y1 + y2) / 2);
    return `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;
  }
  const goLeft = child.side === -1;
  const x1 = goLeft ? parent.x : parent.x + parent.width;
  const y1 = Math.round(parent.y + parent.height / 2);
  const x2 = goLeft ? child.x + child.width : child.x;
  const y2 = Math.round(child.y + child.height / 2);
  const cx = Math.round((x1 + x2) / 2);
  return `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
}

function countMarkmapDescendants(node: MarkmapNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countMarkmapDescendants(child);
  }
  return total;
}

/**
 * Compute the tree layout (node boxes + canvas size) shared by the SVG
 * renderer and the graphical mindmap editor (#887 / #922 / #953).
 */
export function layoutMarkmapTree(
  root: MarkmapNode,
  options?: Partial<MarkmapMeta> & { collapsedKeys?: ReadonlySet<string> },
): MarkmapLayout {
  const mode: MarkmapLayoutMode = options?.layout ?? 'right';
  const palette = markmapThemeById(options?.theme);
  const collapsedKeys = options?.collapsedKeys;

  function buildLayout(
    node: MarkmapNode,
    depth: number,
    branchIdx: number,
    side: 1 | -1 | 0,
    path: number[],
  ): MarkmapLayoutNode {
    const fontSize = depth === 0 ? 15 : depth === 1 ? 13.5 : 12.5;
    const width = estimateTextWidth(node.label, fontSize);
    const height = depth === 0 ? 34 : 28;
    const color =
      depth === 0
        ? palette.rootColor
        : palette.branches[branchIdx % palette.branches.length];
    const key = path.join('.');
    const hasChildren = node.children.length > 0;
    const isCollapsed = hasChildren && Boolean(collapsedKeys?.has(key));
    const children = isCollapsed
      ? []
      : node.children.map((child, idx) =>
          buildLayout(child, depth + 1, depth === 0 ? idx : branchIdx, side, [...path, idx]),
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
      hasChildren,
      hiddenCount: isCollapsed ? countMarkmapDescendants(node) : 0,
      children,
    };
  }

  const tree = buildLayout(root, 0, 0, mode === 'org' ? 0 : 1, []);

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
    measureW(tree);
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
    assignOrg(tree, 24, 24);
  } else if (mode === 'balanced') {
    const H_GAP = 56;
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
    for (const c of tree.children) {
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
    tree.x = 0;
    tree.y = -Math.round(tree.height / 2);
    const placeGroup = (kids: MarkmapLayoutNode[], side: 1 | -1) => {
      if (kids.length === 0) return;
      const totalH =
        kids.reduce((acc, c) => acc + (subHeight.get(c) ?? c.height), 0) +
        V_GAP * (kids.length - 1);
      let curY = -totalH / 2;
      const edgeX = side === 1 ? tree.x + tree.width + H_GAP : tree.x - H_GAP;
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
    const colWidths = new Map<number, number>();
    const collectW = (n: MarkmapLayoutNode) => {
      colWidths.set(n.depth, Math.max(colWidths.get(n.depth) ?? 0, n.width));
      for (const c of n.children) collectW(c);
    };
    collectW(tree);

    const colX = new Map<number, number>();
    let curX = 24;
    const maxDepth = Math.max(0, ...Array.from(colWidths.keys()));
    for (let d = 0; d <= maxDepth; d++) {
      colX.set(d, curX);
      curX += (colWidths.get(d) ?? 80) + 56;
    }

    let nextLeafY = 24;
    const rowGap = 14;
    const assignCoords = (n: MarkmapLayoutNode) => {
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
    assignCoords(tree);
  }

  // Normalize coordinates so minX >= 24 and minY >= 20
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const measureBounds = (n: MarkmapLayoutNode) => {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
    for (const c of n.children) measureBounds(c);
  };
  measureBounds(tree);
  const shiftX = minX < 24 ? 24 - minX : 0;
  const shiftY = minY < 20 ? 20 - minY : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    const shiftAll = (n: MarkmapLayoutNode) => {
      n.x += shiftX;
      n.y += shiftY;
      for (const c of n.children) shiftAll(c);
    };
    shiftAll(tree);
    maxX += shiftX;
    maxY += shiftY;
  }

  const totalWidth = Math.max(240, maxX + 28);
  const totalHeight = Math.max(80, maxY + 24);
  return { root: tree, width: totalWidth, height: totalHeight, mode };
}

/**
 * Render a Markdown mindmap source string into a standalone SVG string.
 */
export function renderMarkmapSvg(
  source: string,
  collapsedKeys?: ReadonlySet<string>,
): string {
  const meta = parseMarkmapMeta(source);
  const palette = markmapThemeById(meta.theme);
  const isSolid = Boolean(palette.solid);
  const layout = layoutMarkmapTree(parseMarkmapTree(source), {
    ...meta,
    collapsedKeys,
  });
  const tree = layout.root;
  const totalWidth = layout.width;
  const totalHeight = layout.height;

  const paths: string[] = [];
  const nodes: string[] = [];

  function emitSvg(n: MarkmapLayoutNode) {
    for (const c of n.children) {
      const d = buildMarkmapEdgePath(n, c, layout.mode);
      paths.push(
        `<path d="${d}" fill="none" stroke="${c.color}" stroke-width="2" stroke-linecap="round" opacity="0.85" />`,
      );
      emitSvg(c);
    }

    const fontSize = n.depth === 0 ? 14 : n.depth === 1 ? 13 : 12;
    const fontWeight = n.depth <= 1 ? '600' : '500';
    const rx = n.depth === 0 ? 8 : 6;
    const fillOpacity = isSolid ? '1' : n.depth === 0 ? '0.16' : '0.10';
    const textFill = isSolid ? contrastTextForHex(n.color) : 'currentColor';
    const textX = Math.round(n.x + n.width / 2);
    const textY = Math.round(n.y + n.height / 2 + fontSize * 0.35);

    nodes.push(
      `<g class="solomd-markmap__node" transform="translate(0,0)">` +
        `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${n.color}" fill-opacity="${fillOpacity}" stroke="${n.color}" stroke-width="1.5" />` +
        `<text x="${textX}" y="${textY}" text-anchor="middle" font-size="${fontSize}" font-weight="${fontWeight}" fill="${textFill}" style="font-family: var(--content-font-family, system-ui, sans-serif);">${escapeXml(n.label)}</text>` +
      `</g>`,
    );
  }

  emitSvg(tree);

  return (
    `<svg class="solomd-markmap" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" style="max-width: 100%; height: auto; display: block; color: var(--text, #1f2937);">` +
    paths.join('') +
    nodes.join('') +
    `</svg>`
  );
}
