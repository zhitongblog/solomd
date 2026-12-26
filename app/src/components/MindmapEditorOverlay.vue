<script lang="ts">
export interface MindmapOpenDetail {
  /** Owning tab id (writeback target). */
  tabId?: string;
  /** 0-based ```markmap fence index when known (Preview supplies it). */
  fenceIndex?: number;
  /** Markmap Markdown source (fence body). */
  source: string;
}

export const MINDMAP_OPEN_EVENT = 'solomd:mindmap-open';
</script>

<script setup lang="ts">
/**
 * #887 — Graphical mindmap editor for ```markmap fences.
 *
 * Parses the fence into a tree, renders an interactive horizontal tree
 * (click to select, double-click/F2 to rename, Tab add child, Enter add
 * sibling, Delete remove, Alt+↑/↓ reorder, arrows navigate) and serializes
 * every edit straight back into the owning tab's Markdown.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { useSettingsStore } from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useToastsStore } from '../stores/toasts';
import { copyDiagramSvgToClipboard } from '../lib/diagram-actions';
import { svgToPngBlob } from '../lib/mermaid-export';
import { themeFamily } from '../lib/themes';
import { isIOS } from '../lib/platform';
import {
  applyMarkmapMeta,
  buildMarkmapEdgePath,
  contrastTextForHex,
  layoutMarkmapTree,
  markmapThemeById,
  parseMarkmapMeta,
  renderMarkmapSvg,
  type MarkmapLayoutMode,
  type MarkmapLayoutNode,
  type MarkmapNode,
  type MarkmapThemeId,
} from '../lib/markmap-render';
import {
  collectCollapsedIdsForLevel,
  isMindmapZh,
  readMindmapShowGrid,
  writeMindmapShowGrid,
  type MindmapFoldLevel,
} from '../lib/mindmap-toolbar';
import {
  hasLeadingEmoji,
  prependLeadingEmoji,
  stripLeadingEmoji,
} from '../lib/mindmap-emoji';
import MindmapToolbar from './MindmapToolbar.vue';
import MindmapFoldPreview, { type MindmapFoldPreviewItem } from './MindmapFoldPreview.vue';
import MindmapEmojiPanel from './MindmapEmojiPanel.vue';
import {
  addMarkmapChild,
  addMarkmapChildren,
  addMarkmapSibling,
  cleanMarkmapLabel,
  cloneMarkmapTree,
  findMarkmapFences,
  getMarkmapNode,
  markmapPathKey,
  moveMarkmapSibling,
  navigateMarkmapSelection,
  parseMarkmapTree,
  parsePastedMindmapLines,
  removeMarkmapNode,
  removeMarkmapNodes,
  replaceMarkmapFence,
  serializeMarkmapTree,
  updateMarkmapLabel,
  type MindmapPath,
} from '../lib/mindmap-edit';

const settings = useSettingsStore();
const tabs = useTabsStore();
const tiles = useTilesStore();
const toasts = useToastsStore();

const showGrid = ref(readMindmapShowGrid());
function setShowGrid(next: boolean): void {
  showGrid.value = next;
  writeMindmapShowGrid(next);
}
let jumpTimer: ReturnType<typeof setTimeout> | null = null;

const isZh = computed(() => isMindmapZh(settings.language));
const labels = computed(() =>
  isZh.value
    ? {
        title: '思维导图编辑器',
        rename: '编辑节点',
        done: '完成',
        newTopic: '新节点',
        untitled: '未命名节点',
        hint: 'Tab 添加子节点 · Enter 添加同级节点 · 双击/F2 编辑节点 · Space 折叠/展开 · Ctrl+V 按行粘贴子节点 · 框选/Ctrl+点击多选 · Delete 批量删 · Ctrl+Z 撤销 · 右键拖拽平移 · Esc 关闭',
      }
    : {
        title: 'Mindmap Editor',
        rename: 'Edit Node',
        done: 'Done',
        newTopic: 'New node',
        untitled: 'Untitled',
        hint: 'Tab add child · Enter add sibling · Dbl-click/F2 edit node · Space fold/unfold · Ctrl+V paste lines as children · Drag box / Ctrl+Click multi-select · Delete remove · Ctrl+Z undo · Right-drag pan · Esc close',
      },
);

const open = ref(false);
const tree = ref<MarkmapNode>({ label: 'Mindmap', children: [] });
const layoutMode = ref<MarkmapLayoutMode>('right');
const themeId = ref<MarkmapThemeId>('default');
const activeTheme = computed(() => markmapThemeById(themeId.value));
const showEmojiPanel = ref(false);
const collapsedKeys = ref<Set<string>>(new Set());
const activeFoldLevel = ref<MindmapFoldLevel>(null);
const selectedPath = ref<MindmapPath>([]);
const selectedPaths = ref<MindmapPath[]>([[]]);
const editingPath = ref<MindmapPath | null>(null);
const editLabel = ref('');
const zoom = ref(1);
const panX = ref(0);
const panY = ref(0);
const panning = ref(false);
const marquee = ref<{ x: number; y: number; w: number; h: number } | null>(null);
const undoStack = ref<Array<{ tree: MarkmapNode; selectedPath: MindmapPath }>>([]);
const redoStack = ref<Array<{ tree: MarkmapNode; selectedPath: MindmapPath }>>([]);
const overlayRef = ref<HTMLDivElement | null>(null);
const canvasRef = ref<HTMLDivElement | null>(null);
let lastFocusedBeforeOpen: HTMLElement | null = null;

const foldPreview = ref<{
  open: boolean;
  anchorX: number;
  anchorY: number;
  path: MindmapPath;
  title: string;
  totalHidden: number;
  items: MindmapFoldPreviewItem[];
}>({ open: false, anchorX: 0, anchorY: 0, path: [], title: '', totalHidden: 0, items: [] });
let foldPreviewHideTimer: ReturnType<typeof setTimeout> | null = null;

function clearFoldPreviewTimer(): void {
  if (foldPreviewHideTimer !== null) {
    clearTimeout(foldPreviewHideTimer);
    foldPreviewHideTimer = null;
  }
}

function hideFoldPreviewImmediate(): void {
  clearFoldPreviewTimer();
  foldPreview.value = { open: false, anchorX: 0, anchorY: 0, path: [], title: '', totalHidden: 0, items: [] };
}

function scheduleHideFoldPreview(): void {
  clearFoldPreviewTimer();
  foldPreviewHideTimer = setTimeout(() => {
    foldPreviewHideTimer = null;
    foldPreview.value = { ...foldPreview.value, open: false };
  }, 180);
}

function countMarkmapSubtree(n: MarkmapNode): number {
  let total = 0;
  for (const c of n.children) total += 1 + countMarkmapSubtree(c);
  return total;
}

function onFoldBadgeEnter(item: RenderedNode, ev: MouseEvent): void {
  if ((item.node.hiddenCount ?? 0) <= 0) return;
  const raw = getMarkmapNode(tree.value, item.path);
  if (!raw || raw.children.length === 0) return;
  clearFoldPreviewTimer();
  const rect = (ev.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  foldPreview.value = {
    open: true,
    anchorX: rect ? rect.right : ev.clientX,
    anchorY: rect ? rect.top + rect.height / 2 : ev.clientY,
    path: [...item.path],
    title: raw.label,
    totalHidden: item.node.hiddenCount ?? countMarkmapSubtree(raw),
    items: raw.children.map((c, idx) => ({
      id: markmapPathKey([...item.path, idx]),
      label: c.label,
      childCount: countMarkmapSubtree(c),
      color: item.node.color,
    })),
  };
}

function expandPreviewedNode(): void {
  const path = foldPreview.value.path;
  hideFoldPreviewImmediate();
  if (collapsedKeys.value.has(markmapPathKey(path))) {
    toggleCollapse(path);
  }
}

function onSelectPreviewItem(previewItem: MindmapFoldPreviewItem): void {
  const path = foldPreview.value.path;
  hideFoldPreviewImmediate();
  const parentKey = markmapPathKey(path);
  if (collapsedKeys.value.has(parentKey)) {
    const next = new Set(collapsedKeys.value);
    next.delete(parentKey);
    collapsedKeys.value = next;
    if (next.size === 0) activeFoldLevel.value = null;
  }
  const childPath = previewItem.id
    .split('.')
    .filter((s) => s.length > 0)
    .map((s) => Number(s));
  if (childPath.length > 0 && childPath.every((n) => Number.isFinite(n))) {
    setSingleSelection(childPath);
    scrollSelectedIntoView();
  }
}

const selectedRawNode = computed(() => getMarkmapNode(tree.value, selectedPath.value));
const canRemoveSelectedIcon = computed(() => {
  const node = selectedRawNode.value;
  return Boolean(node && hasLeadingEmoji(node.label) && stripLeadingEmoji(node.label).trim().length > 0);
});

function applyEmojiToSelected(emoji: string): void {
  if (editingPath.value !== null) commitEdit(true);
  const node = selectedRawNode.value;
  if (!node) return;
  const nextLabel = prependLeadingEmoji(node.label, emoji);
  const next = updateMarkmapLabel(tree.value, selectedPath.value, nextLabel);
  if (next !== tree.value) commitTree(next);
  overlayRef.value?.focus();
}

function removeLeadingEmojiFromSelected(): void {
  if (editingPath.value !== null) commitEdit(true);
  const node = selectedRawNode.value;
  if (!node) return;
  const stripped = stripLeadingEmoji(node.label).trim();
  if (!stripped || stripped === node.label.trim()) return;
  const next = updateMarkmapLabel(tree.value, selectedPath.value, stripped);
  if (next !== tree.value) commitTree(next);
  overlayRef.value?.focus();
}

let current: { tabId: string; fenceIndex?: number; lastBody: string } | null = null;

const layout = computed(() =>
  layoutMarkmapTree(tree.value, {
    layout: layoutMode.value,
    theme: themeId.value,
    collapsedKeys: collapsedKeys.value,
  }),
);

function ensureSelectionVisible(): void {
  if (editingPath.value !== null && !flatNodes.value.some((it) => it.key === markmapPathKey(editingPath.value!))) {
    editingPath.value = null;
  }
  const cur = [...selectedPath.value];
  while (cur.length > 0 && !flatNodes.value.some((it) => it.key === markmapPathKey(cur))) {
    cur.pop();
  }
  if (markmapPathKey(cur) !== markmapPathKey(selectedPath.value)) {
    setSingleSelection(cur);
  }
}

function toggleCollapse(path: MindmapPath, ev?: Event): void {
  ev?.stopPropagation();
  hideFoldPreviewImmediate();
  const node = getMarkmapNode(tree.value, path);
  if (!node || node.children.length === 0) return;
  const key = markmapPathKey(path);
  const next = new Set(collapsedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsedKeys.value = next;
  activeFoldLevel.value = next.size === 0 ? null : activeFoldLevel.value;
  void nextTick(ensureSelectionVisible);
}

// #952 / #953 — Fold markmap to any depth (1–5 or null = All) without shrinking zoom.
function foldToLevel(level: MindmapFoldLevel): void {
  hideFoldPreviewImmediate();
  activeFoldLevel.value = level;
  collapsedKeys.value = collectCollapsedIdsForLevel(tree.value, level, (_n, p) => markmapPathKey(p));
  void nextTick(() => {
    ensureSelectionVisible();
    centerAndFit(false);
    scrollSelectedIntoView();
  });
}

function resetZoomTo100(): void {
  hideFoldPreviewImmediate();
  zoom.value = 1;
  centerAndFit(false);
  scrollSelectedIntoView();
}

interface RenderedNode {
  path: MindmapPath;
  key: string;
  node: MarkmapLayoutNode;
}

const flatNodes = computed<RenderedNode[]>(() => {
  const out: RenderedNode[] = [];
  const walk = (n: MarkmapLayoutNode, path: MindmapPath) => {
    out.push({ path, key: markmapPathKey(path), node: n });
    n.children.forEach((c, i) => walk(c, [...path, i]));
  };
  walk(layout.value.root, []);
  return out;
});

const edges = computed<Array<{ d: string; color: string }>>(() => {
  const out: Array<{ d: string; color: string }> = [];
  const walk = (n: MarkmapLayoutNode) => {
    for (const c of n.children) {
      out.push({
        d: buildMarkmapEdgePath(n, c, layout.value.mode),
        color: c.color,
      });
      walk(c);
    }
  };
  walk(layout.value.root);
  return out;
});

const selectedKeySet = computed(() => new Set(selectedPaths.value.map(markmapPathKey)));
const hasDeletableSelection = computed(() => selectedPaths.value.some((p) => p.length > 0));

function isSelected(path: MindmapPath): boolean {
  return selectedKeySet.value.has(markmapPathKey(path));
}

function setSingleSelection(path: MindmapPath): void {
  const copy = [...path];
  selectedPath.value = copy;
  selectedPaths.value = [copy];
}

function isEditing(path: MindmapPath): boolean {
  return editingPath.value !== null && markmapPathKey(path) === markmapPathKey(editingPath.value);
}

function nodeFontSize(n: MarkmapLayoutNode): string {
  return n.depth === 0 ? '14px' : n.depth === 1 ? '13px' : '12px';
}

function nodeStyleWithPath(n: MarkmapLayoutNode, path: MindmapPath): Record<string, string> {
  const editing =
    editingPath.value !== null && markmapPathKey(editingPath.value) === markmapPathKey(path);
  if (activeTheme.value.solid) {
    return {
      left: `${n.x}px`,
      top: `${n.y}px`,
      width: `${editing ? Math.max(n.width, 180) : n.width}px`,
      height: `${n.height}px`,
      borderColor: n.color,
      background: n.color,
      color: contrastTextForHex(n.color),
    };
  }
  return {
    left: `${n.x}px`,
    top: `${n.y}px`,
    width: `${editing ? Math.max(n.width, 180) : n.width}px`,
    height: `${n.height}px`,
    borderColor: n.color,
    background: `color-mix(in srgb, ${n.color} ${n.depth === 0 ? 18 : 12}%, var(--bg, #fff))`,
  };
}

const stageStyle = computed(() => ({
  width: `${layout.value.width}px`,
  height: `${layout.value.height}px`,
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`,
  transformOrigin: '0 0',
}));

function centerAndFit(fitToCanvas = true): void {
  const el = canvasRef.value;
  if (!el) return;
  el.scrollLeft = 0;
  el.scrollTop = 0;
  const cw = el.clientWidth || window.innerWidth;
  const ch = el.clientHeight || window.innerHeight - 90;
  const lw = Math.max(1, layout.value.width);
  const lh = Math.max(1, layout.value.height);
  if (fitToCanvas) {
    const pad = 64;
    const fitScale = Math.min(1, (cw - pad) / lw, (ch - pad) / lh);
    zoom.value = Math.max(0.4, Math.min(1.5, Math.round(fitScale * 20) / 20));
  }
  if (!fitToCanvas && layoutMode.value === 'org') {
    const root = layout.value.root;
    panX.value = Math.round(cw / 2 - (root.x + root.width / 2) * zoom.value);
    panY.value = Math.round(Math.min(72, ch * 0.14) - root.y * zoom.value);
    return;
  }
  const centeredX = Math.round((cw - lw * zoom.value) / 2);
  if (!fitToCanvas && layoutMode.value === 'right' && lw * zoom.value > cw) {
    panX.value = Math.round(36 - layout.value.root.x * zoom.value);
  } else {
    panX.value = centeredX;
  }
  panY.value = Math.round((ch - lh * zoom.value) / 2);
}

function commitTree(nextTree: MarkmapNode, recordUndo = true): void {
  if (recordUndo && nextTree !== tree.value) {
    undoStack.value.push({
      tree: cloneMarkmapTree(tree.value),
      selectedPath: [...selectedPath.value],
    });
    if (undoStack.value.length > 50) undoStack.value.shift();
    redoStack.value = [];
  }
  tree.value = nextTree;
  if (!current) return;
  const nextBody = applyMarkmapMeta(
    serializeMarkmapTree(nextTree, labels.value.untitled),
    { layout: layoutMode.value, theme: themeId.value },
  );
  if (nextBody === current.lastBody) return;
  const cur = current;
  const tab = tabs.tabs.find((x) => x.id === cur.tabId);
  if (tab) {
    let updated = replaceMarkmapFence(tab.content || '', {
      fenceIndex: cur.fenceIndex,
      expectedBody: cur.lastBody,
      nextBody,
    });
    if (updated === null && cur.fenceIndex !== undefined) {
      updated = replaceMarkmapFence(tab.content || '', {
        fenceIndex: cur.fenceIndex,
        nextBody,
      });
    }
    if (updated !== null && updated !== tab.content) {
      tabs.setContent(cur.tabId, updated);
    }
  }
  cur.lastBody = nextBody;
}

function onLayoutChange(next: MarkmapLayoutMode): void {
  hideFoldPreviewImmediate();
  layoutMode.value = next;
  commitTree(tree.value, false);
  overlayRef.value?.focus();
  void nextTick(() => {
    // #962 — Keep a readable zoom (default 100%) instead of shrinking wide org charts until unreadable.
    if (zoom.value < 0.85) zoom.value = 1;
    centerAndFit(false);
    scrollSelectedIntoView();
  });
}

function onThemeChange(next: MarkmapThemeId): void {
  themeId.value = next;
  commitTree(tree.value, false);
  overlayRef.value?.focus();
}

function undo(): void {
  hideFoldPreviewImmediate();
  if (editingPath.value !== null) commitEdit(true);
  const prev = undoStack.value.pop();
  if (!prev) return;
  redoStack.value.push({
    tree: cloneMarkmapTree(tree.value),
    selectedPath: [...selectedPath.value],
  });
  collapsedKeys.value = new Set();
  activeFoldLevel.value = null;
  commitTree(prev.tree, false);
  setSingleSelection(prev.selectedPath);
}

function redo(): void {
  hideFoldPreviewImmediate();
  if (editingPath.value !== null) commitEdit(true);
  const next = redoStack.value.pop();
  if (!next) return;
  undoStack.value.push({
    tree: cloneMarkmapTree(tree.value),
    selectedPath: [...selectedPath.value],
  });
  collapsedKeys.value = new Set();
  activeFoldLevel.value = null;
  commitTree(next.tree, false);
  setSingleSelection(next.selectedPath);
}

function focusEditInput(): void {
  void nextTick(() => {
    const el = canvasRef.value?.querySelector<HTMLInputElement>('.mm-node__input');
    if (el) {
      el.focus();
      el.select();
    }
  });
}

function startEdit(path: MindmapPath): void {
  if (editingPath.value !== null) commitEdit(true);
  if (!flatNodes.value.some((it) => it.key === markmapPathKey(path))) return;
  const node = getMarkmapNode(tree.value, path);
  if (!node) return;
  setSingleSelection(path);
  editingPath.value = [...path];
  editLabel.value = node.label;
  focusEditInput();
}

function commitEdit(save: boolean): void {
  if (editingPath.value === null) return;
  const path = editingPath.value;
  const raw = editLabel.value;
  editingPath.value = null;
  if (!save) return;
  if (!cleanMarkmapLabel(raw)) return;
  const next = updateMarkmapLabel(tree.value, path, raw);
  if (next !== tree.value) commitTree(next);
}

function onEditKeydown(ev: KeyboardEvent): void {
  if (ev.isComposing || ev.keyCode === 229) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    ev.stopPropagation();
    commitEdit(true);
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    commitEdit(false);
  } else if (ev.key === 'Tab') {
    ev.preventDefault();
    ev.stopPropagation();
    commitEdit(true);
    addChild();
  }
}

function selectNode(path: MindmapPath, ev?: MouseEvent): void {
  if (editingPath.value !== null) commitEdit(true);
  // #926 — Alt+Click jumps directly to this node's line inside the ```markmap source.
  if (ev?.altKey) {
    jumpToNodeSource(path);
    return;
  }
  if (ev && (ev.ctrlKey || ev.metaKey)) {
    const key = markmapPathKey(path);
    const exists = selectedPaths.value.some((p) => markmapPathKey(p) === key);
    if (exists && selectedPaths.value.length > 1) {
      selectedPaths.value = selectedPaths.value.filter((p) => markmapPathKey(p) !== key);
      selectedPath.value = [...selectedPaths.value[selectedPaths.value.length - 1]];
    } else if (!exists) {
      selectedPaths.value = [...selectedPaths.value, [...path]];
      selectedPath.value = [...path];
    }
    return;
  }
  setSingleSelection(path);
}

function addChild(): void {
  const parentKey = markmapPathKey(selectedPath.value);
  if (collapsedKeys.value.has(parentKey)) {
    const nextCollapsed = new Set(collapsedKeys.value);
    nextCollapsed.delete(parentKey);
    collapsedKeys.value = nextCollapsed;
    if (nextCollapsed.size === 0) activeFoldLevel.value = null;
  }
  const { tree: next, path } = addMarkmapChild(
    tree.value,
    selectedPath.value,
    labels.value.newTopic,
  );
  commitTree(next);
  setSingleSelection(path);
  startEdit(path);
}

function addSibling(): void {
  if (selectedPath.value.length === 0) {
    addChild();
    return;
  }
  const res = addMarkmapSibling(tree.value, selectedPath.value, labels.value.newTopic);
  if (!res) return;
  if (collapsedKeys.value.size > 0) {
    collapsedKeys.value = new Set();
    activeFoldLevel.value = null;
  }
  commitTree(res.tree);
  setSingleSelection(res.path);
  startEdit(res.path);
}

function deleteSelected(): void {
  if (selectedPaths.value.length > 1) {
    const res = removeMarkmapNodes(tree.value, selectedPaths.value);
    if (!res) return;
    collapsedKeys.value = new Set();
    activeFoldLevel.value = null;
    commitTree(res.tree);
    setSingleSelection(res.nextPath);
    scrollSelectedIntoView();
    return;
  }
  const res = removeMarkmapNode(tree.value, selectedPath.value);
  if (!res) return;
  collapsedKeys.value = new Set();
  activeFoldLevel.value = null;
  commitTree(res.tree);
  setSingleSelection(res.nextPath);
  scrollSelectedIntoView();
}

function pasteLinesAsChildren(raw: string): boolean {
  const lines = parsePastedMindmapLines(raw);
  if (!lines.length) return false;
  const parentKey = markmapPathKey(selectedPath.value);
  if (collapsedKeys.value.has(parentKey)) {
    const nextCollapsed = new Set(collapsedKeys.value);
    nextCollapsed.delete(parentKey);
    collapsedKeys.value = nextCollapsed;
    if (nextCollapsed.size === 0) activeFoldLevel.value = null;
  }
  const res = addMarkmapChildren(tree.value, selectedPath.value, lines);
  if (!res) return false;
  commitTree(res.tree);
  selectedPaths.value = res.addedPaths;
  selectedPath.value = [...res.addedPaths[res.addedPaths.length - 1]];
  return true;
}

function onPaste(e: ClipboardEvent): void {
  if (!open.value || editingPath.value !== null) return;
  const target = e.target as HTMLElement | null;
  if (
    document.querySelector('[data-mindmap-modal]') ||
    target?.closest?.('[data-mindmap-modal]') ||
    (target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable))
  ) {
    return;
  }
  const text = e.clipboardData?.getData('text/plain') || '';
  if (!text) return;
  if (pasteLinesAsChildren(text)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function moveSelected(delta: number): void {
  const res = moveMarkmapSibling(tree.value, selectedPath.value, delta);
  if (!res) return;
  collapsedKeys.value = new Set();
  activeFoldLevel.value = null;
  commitTree(res.tree);
  setSingleSelection(res.path);
  scrollSelectedIntoView();
}

function renameSelected(): void {
  startEdit(selectedPath.value);
}

function scrollSelectedIntoView(): void {
  void nextTick(() => {
    const el = canvasRef.value;
    if (!el) return;
    el.scrollLeft = 0;
    el.scrollTop = 0;
    const key = markmapPathKey(selectedPath.value);
    const item = flatNodes.value.find((entry) => entry.key === key);
    if (!item) return;
    const pad = 48;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (cw <= 0 || ch <= 0) return;
    const z = zoom.value;
    const left = item.node.x * z + panX.value;
    const right = (item.node.x + item.node.width) * z + panX.value;
    const top = item.node.y * z + panY.value;
    const bottom = (item.node.y + item.node.height) * z + panY.value;
    if (left < pad) {
      panX.value = Math.round(panX.value + (pad - left));
    } else if (right > cw - pad) {
      panX.value = Math.round(panX.value - (right - (cw - pad)));
    }
    if (top < pad) {
      panY.value = Math.round(panY.value + (pad - top));
    } else if (bottom > ch - pad) {
      panY.value = Math.round(panY.value - (bottom - (ch - pad)));
    }
  });
}

function zoomBy(delta: number): void {
  hideFoldPreviewImmediate();
  const prev = zoom.value;
  const next = Math.min(2.4, Math.max(0.35, Math.round((prev + delta) * 10) / 10));
  if (next === prev) return;
  const el = canvasRef.value;
  if (el) {
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    panX.value = Math.round(cx - ((cx - panX.value) / prev) * next);
    panY.value = Math.round(cy - ((cy - panY.value) / prev) * next);
  }
  zoom.value = next;
}
function resetZoom(): void {
  hideFoldPreviewImmediate();
  centerAndFit(true);
}

function jumpToNodeSource(path: MindmapPath): void {
  if (!current) return;
  const node = getMarkmapNode(tree.value, path);
  const label = node?.label?.trim() || '';
  const tab = tabs.tabs.find((x) => x.id === current?.tabId);
  let targetLine = 1;
  if (tab) {
    const content = tab.content || '';
    const fences = findMarkmapFences(content);
    const fence =
      (current.fenceIndex !== undefined ? fences[current.fenceIndex] : undefined) ?? fences[0];
    if (fence) {
      const prefixLines = content.slice(0, fence.bodyFrom).split(/\r?\n/).length;
      targetLine = prefixLines;
      if (label) {
        const bodyLines = fence.body.split(/\r?\n/);
        // Skip leading YAML frontmatter (`--- ... ---`) so a node named `org`
        // or `forest` does not accidentally jump to `layout: org` / `theme: forest`.
        let startIdx = 0;
        if (bodyLines[0]?.trim() === '---') {
          const closeIdx = bodyLines.findIndex((l, i) => i > 0 && l.trim() === '---');
          if (closeIdx > 0) startIdx = closeIdx + 1;
        }
        const stripPrefix = (l: string) =>
          l.trim().replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
        let idx = -1;
        for (let i = startIdx; i < bodyLines.length; i++) {
          if (stripPrefix(bodyLines[i]) === label) {
            idx = i;
            break;
          }
        }
        if (idx < 0) {
          for (let i = startIdx; i < bodyLines.length; i++) {
            if (bodyLines[i].includes(label)) {
              idx = i;
              break;
            }
          }
        }
        if (idx >= 0) targetLine = prefixLines + idx;
      }
    }
  }
  close();
  if (jumpTimer !== null) clearTimeout(jumpTimer);
  jumpTimer = setTimeout(() => {
    jumpTimer = null;
    window.dispatchEvent(
      new CustomEvent('solomd:outline-goto', {
        detail: { line: Math.max(1, targetLine), paneId: tiles.focusedPaneId },
      }),
    );
  }, 60);
}

function buildCurrentMarkmapSvg(): { svgStr: string; svgEl: SVGElement; bg: string } {
  const body = applyMarkmapMeta(
    serializeMarkmapTree(tree.value, labels.value.untitled),
    { layout: layoutMode.value, theme: themeId.value },
  );
  const isDark = themeFamily(settings.theme) === 'dark';
  const bg = isDark ? '#1e1e1e' : '#ffffff';
  const fg = isDark ? '#e5e7eb' : '#1f2937';
  const svgStr = renderMarkmapSvg(body, collapsedKeys.value);
  const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
  const svgEl = doc.documentElement as unknown as SVGElement;
  // Resolve concrete colors so XMLSerializer -> <img> never falls back to dark-on-dark.
  svgEl.style.color = fg;
  svgEl.style.background = bg;
  return { svgStr: new XMLSerializer().serializeToString(svgEl), svgEl, bg };
}

async function copyAsImage(): Promise<void> {
  try {
    const { svgEl } = buildCurrentMarkmapSvg();
    const ok = await copyDiagramSvgToClipboard(svgEl, isZh.value);
    if (ok) {
      toasts.success(isZh.value ? '已复制思维导图图片到剪贴板' : 'Copied mindmap image to clipboard');
    } else {
      toasts.error(isZh.value ? '复制图片失败' : 'Failed to copy image');
    }
  } catch (err) {
    toasts.error(String(err));
  }
}

async function exportSvg(): Promise<void> {
  try {
    const { svgStr } = buildCurrentMarkmapSvg();
    const defaultName = 'mindmap.svg';
    if (isIOS()) {
      await navigator.clipboard?.writeText(svgStr);
      toasts.success(isZh.value ? 'SVG 已复制到剪贴板' : 'SVG copied to clipboard');
      return;
    }
    const target = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: 'SVG Image', extensions: ['svg'] }],
    });
    if (!target) return;
    await invoke('write_file', { path: target, content: svgStr, encoding: 'UTF-8' });
    toasts.success(isZh.value ? '已导出思维导图 SVG' : 'Exported mindmap SVG');
  } catch (err) {
    toasts.error(String(err));
  }
}

async function exportPng(): Promise<void> {
  try {
    const { svgEl, bg } = buildCurrentMarkmapSvg();
    const blob = await svgToPngBlob(svgEl, { scale: 2, background: bg });
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const defaultName = 'mindmap.png';
    if (isIOS()) {
      const { documentDir, join } = await import('@tauri-apps/api/path');
      const iosTarget = await join(await documentDir(), defaultName);
      await invoke('write_binary_file', { path: iosTarget, data: bytes });
      toasts.success(isZh.value ? `已保存 ${defaultName}` : `Saved ${defaultName}`);
      return;
    }
    const target = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    });
    if (!target) return;
    await invoke('write_binary_file', { path: target, data: bytes });
    toasts.success(isZh.value ? '已导出思维导图 PNG' : 'Exported mindmap PNG');
  } catch (err) {
    toasts.error(String(err));
  }
}

function onCanvasWheel(e: WheelEvent): void {
  e.preventDefault();
  hideFoldPreviewImmediate();
  if (e.ctrlKey || e.metaKey) {
    zoomBy(e.deltaY < 0 ? 0.1 : -0.1);
  } else if (e.shiftKey) {
    // #926 — Shift + wheel pans horizontally.
    panX.value -= Math.round(e.deltaX || e.deltaY);
  } else {
    panX.value -= Math.round(e.deltaX);
    panY.value -= Math.round(e.deltaY);
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (!open.value || e.defaultPrevented) return;
  if (e.isComposing || e.keyCode === 229) return;
  if (editingPath.value !== null) return; // the label input handles its own keys
  const target = e.target as HTMLElement | null;
  // #965 — Yield completely while a teleported mindmap sub-dialog (e.g. Icon Manager) is open.
  if (target?.closest?.('[data-mindmap-modal]') || document.querySelector('[data-mindmap-modal]')) {
    return;
  }
  const targetInsideOverlay = !!(target && overlayRef.value?.contains(target));
  // #905 — Only yield to INPUT/TEXTAREA/contentEditable INSIDE the overlay.
  // When focus remained on CodeMirror / plain textarea behind the modal,
  // Escape and mindmap shortcuts must still work cleanly.
  if (
    targetInsideOverlay &&
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (showEmojiPanel.value) {
      showEmojiPanel.value = false;
    } else {
      close();
    }
    return;
  }
  if (
    !targetInsideOverlay &&
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    overlayRef.value?.focus();
  }
  const handled = (fn: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    fn();
  };
  const isMod = e.ctrlKey || e.metaKey;
  if (isMod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    handled(undo);
    return;
  }
  if (isMod && ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y')) {
    handled(redo);
    return;
  }
  if (isMod && e.key.toLowerCase() === '0') {
    handled(() => centerAndFit(true));
    return;
  }
  switch (e.key) {
    case 'Tab':
      handled(addChild);
      return;
    case 'Enter':
      handled(addSibling);
      return;
    case 'Delete':
    case 'Backspace':
      handled(deleteSelected);
      return;
    case 'F2':
      handled(renameSelected);
      return;
    case ' ':
      handled(() => toggleCollapse(selectedPath.value));
      return;
    case 'ArrowLeft':
      handled(() => {
        setSingleSelection(navigateMarkmapSelection(tree.value, selectedPath.value, 'left', collapsedKeys.value));
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowRight':
      handled(() => {
        setSingleSelection(navigateMarkmapSelection(tree.value, selectedPath.value, 'right', collapsedKeys.value));
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowUp':
      handled(() => {
        if (e.altKey) {
          moveSelected(-1);
          return;
        }
        setSingleSelection(navigateMarkmapSelection(tree.value, selectedPath.value, 'up', collapsedKeys.value));
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowDown':
      handled(() => {
        if (e.altKey) {
          moveSelected(1);
          return;
        }
        setSingleSelection(navigateMarkmapSelection(tree.value, selectedPath.value, 'down', collapsedKeys.value));
        scrollSelectedIntoView();
      });
      return;
  }
}

// Drag interactions on empty canvas:
// - Right-button / middle-button / Alt+left drag pans freely on any map size.
// - Plain left-button drag draws a marquee selection box (#908) to select multiple nodes.
let pan: { x: number; y: number; px: number; py: number } | null = null;
let boxDrag: { startX: number; startY: number; canvasLeft: number; canvasTop: number } | null = null;
function onPanMove(e: MouseEvent): void {
  if (pan) {
    panX.value = pan.px + (e.clientX - pan.x);
    panY.value = pan.py + (e.clientY - pan.y);
    return;
  }
  if (boxDrag) {
    const cx = e.clientX - boxDrag.canvasLeft;
    const cy = e.clientY - boxDrag.canvasTop;
    const x = Math.min(boxDrag.startX, cx);
    const y = Math.min(boxDrag.startY, cy);
    const w = Math.abs(cx - boxDrag.startX);
    const h = Math.abs(cy - boxDrag.startY);
    marquee.value = { x, y, w, h };
    if (w > 4 || h > 4) {
      const stageX1 = (x - panX.value) / zoom.value;
      const stageY1 = (y - panY.value) / zoom.value;
      const stageX2 = (x + w - panX.value) / zoom.value;
      const stageY2 = (y + h - panY.value) / zoom.value;
      const hits = flatNodes.value
        .filter((item) => {
          const n = item.node;
          return n.x < stageX2 && n.x + n.width > stageX1 && n.y < stageY2 && n.y + n.height > stageY1;
        })
        .map((item) => [...item.path]);
      if (hits.length > 0) {
        selectedPaths.value = hits;
        selectedPath.value = [...hits[hits.length - 1]];
      }
    }
  }
}
function onPanEnd(): void {
  pan = null;
  boxDrag = null;
  panning.value = false;
  marquee.value = null;
  window.removeEventListener('mousemove', onPanMove);
  window.removeEventListener('mouseup', onPanEnd);
  window.removeEventListener('blur', onPanEnd);
}
function onCanvasMouseDown(e: MouseEvent): void {
  hideFoldPreviewImmediate();
  if ((e.target as HTMLElement | null)?.closest?.('.mm-node')) return;
  if (editingPath.value !== null) commitEdit(true);
  const el = canvasRef.value;
  if (!el) return;
  if (e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey)) {
    pan = { x: e.clientX, y: e.clientY, px: panX.value, py: panY.value };
    panning.value = true;
    window.addEventListener('mousemove', onPanMove);
    window.addEventListener('mouseup', onPanEnd);
    window.addEventListener('blur', onPanEnd);
    e.preventDefault();
    return;
  }
  if (e.button === 0) {
    const rect = el.getBoundingClientRect();
    boxDrag = {
      startX: e.clientX - rect.left,
      startY: e.clientY - rect.top,
      canvasLeft: rect.left,
      canvasTop: rect.top,
    };
    marquee.value = { x: boxDrag.startX, y: boxDrag.startY, w: 0, h: 0 };
    window.addEventListener('mousemove', onPanMove);
    window.addEventListener('mouseup', onPanEnd);
    window.addEventListener('blur', onPanEnd);
    e.preventDefault();
  }
}

function onOpen(e: Event): void {
  const detail = (e as CustomEvent<MindmapOpenDetail>).detail;
  if (!detail) return;
  if (editingPath.value !== null) commitEdit(true);
  const tab = detail.tabId ? tabs.tabs.find((x) => x.id === detail.tabId) : undefined;
  let fresh = detail.source || '';
  let fenceIndex = detail.fenceIndex;
  let lastBody = fresh;
  if (tab) {
    const fences = findMarkmapFences(tab.content || '');
    const norm = (s: string) => s.replace(/\r\n/g, '\n').trim();
    let matched = fenceIndex !== undefined ? fences[fenceIndex] : undefined;
    if (detail.source && (!matched || norm(matched.body) !== norm(detail.source))) {
      matched = fences.find((f) => norm(f.body) === norm(detail.source)) ?? matched;
    }
    if (matched) {
      fresh = matched.body;
      fenceIndex = matched.index;
      lastBody = matched.body;
    }
  }
  current = { tabId: detail.tabId || '', fenceIndex, lastBody };
  if (jumpTimer !== null) {
    clearTimeout(jumpTimer);
    jumpTimer = null;
  }
  hideFoldPreviewImmediate();
  showEmojiPanel.value = false;
  showGrid.value = readMindmapShowGrid();
  const meta = parseMarkmapMeta(fresh);
  layoutMode.value = meta.layout;
  themeId.value = meta.theme;
  tree.value = parseMarkmapTree(fresh);
  collapsedKeys.value = new Set();
  activeFoldLevel.value = null;
  setSingleSelection([]);
  editingPath.value = null;
  editLabel.value = '';
  undoStack.value = [];
  redoStack.value = [];
  zoom.value = 1;
  open.value = true;
  // #905 — Blur the underlying editor and move focus into the overlay so
  // Escape and keyboard shortcuts work immediately upon opening.
  lastFocusedBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  lastFocusedBeforeOpen?.blur();
  void nextTick(() => {
    overlayRef.value?.focus();
    // #926 — Default to 100% zoom centered so nodes stay legible on open.
    zoom.value = 1;
    centerAndFit(false);
  });
}

function close(): void {
  if (editingPath.value !== null) commitEdit(true);
  hideFoldPreviewImmediate();
  showEmojiPanel.value = false;
  open.value = false;
  editingPath.value = null;
  current = null;
  onPanEnd();
  lastFocusedBeforeOpen?.focus?.();
  lastFocusedBeforeOpen = null;
}

onMounted(() => {
  window.addEventListener(MINDMAP_OPEN_EVENT, onOpen);
  document.addEventListener('keydown', onKeydown, true);
  window.addEventListener('paste', onPaste, true);
});

onBeforeUnmount(() => {
  hideFoldPreviewImmediate();
  if (jumpTimer !== null) {
    clearTimeout(jumpTimer);
    jumpTimer = null;
  }
  window.removeEventListener(MINDMAP_OPEN_EVENT, onOpen);
  document.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('paste', onPaste, true);
  onPanEnd();
});
</script>

<template>
  <div v-if="open" ref="overlayRef" tabindex="-1" class="mm-overlay" data-mindmap-overlay>
    <MindmapToolbar
      :is-zh="isZh"
      :title="labels.title"
      drag-region
      editable
      :show-relevel="false"
      :can-move="selectedPath.length > 0"
      :can-delete="hasDeletableSelection"
      :selected-count="selectedPaths.length"
      :can-undo="undoStack.length > 0"
      :can-redo="redoStack.length > 0"
      :fold-level="activeFoldLevel"
      :layout-mode="layoutMode"
      :theme-id="themeId"
      :zoom="zoom"
      :show-grid="showGrid"
      :show-emoji-panel="showEmojiPanel"
      :can-remove-icon="canRemoveSelectedIcon"
      @add-child="addChild"
      @add-sibling="addSibling"
      @edit-node="renameSelected"
      @move-up="moveSelected(-1)"
      @move-down="moveSelected(1)"
      @delete="deleteSelected"
      @undo="undo"
      @redo="redo"
      @fold-level="foldToLevel"
      @update:layout-mode="onLayoutChange"
      @update:theme-id="onThemeChange"
      @zoom-out="zoomBy(-0.1)"
      @zoom-reset="resetZoomTo100"
      @zoom-in="zoomBy(0.1)"
      @fit="resetZoom"
      @update:show-grid="setShowGrid"
      @update:show-emoji-panel="showEmojiPanel = $event"
      @remove-icon="removeLeadingEmojiFromSelected"
      @copy-image="copyAsImage"
      @export-svg="exportSvg"
      @export-png="exportPng"
    >
      <template #window-actions>
        <button type="button" class="mm-overlay__done" :title="`${labels.done} (Esc)`" @click="close">
          {{ labels.done }}
        </button>
      </template>
    </MindmapToolbar>

    <div
      ref="canvasRef"
      class="mm-overlay__canvas"
      :class="{ 'mm-overlay__canvas--panning': panning, 'mm-overlay__canvas--no-grid': !showGrid }"
      @mousedown="onCanvasMouseDown"
      @wheel="onCanvasWheel"
      @contextmenu.prevent
    >
      <div class="mm-overlay__stage" :style="stageStyle">
        <svg
          class="mm-overlay__edges"
          :width="layout.width"
          :height="layout.height"
          :viewBox="`0 0 ${layout.width} ${layout.height}`"
          aria-hidden="true"
        >
          <path
            v-for="(edge, i) in edges"
            :key="i"
            :d="edge.d"
            fill="none"
            :stroke="edge.color"
            stroke-width="2"
            stroke-linecap="round"
            opacity="0.85"
          />
        </svg>
        <div
          v-for="item in flatNodes"
          :key="item.key"
          class="mm-node"
          :class="{
            'mm-node--selected': isSelected(item.path),
            'mm-node--root': item.path.length === 0,
            'mm-node--editing': isEditing(item.path),
          }"
          :style="nodeStyleWithPath(item.node, item.path)"
          :data-mm-key="item.key"
          @click.stop="selectNode(item.path, $event)"
          @dblclick.stop="startEdit(item.path)"
        >
          <input
            v-if="isEditing(item.path)"
            v-model="editLabel"
            class="mm-node__input"
            :style="{ fontSize: nodeFontSize(item.node) }"
            :aria-label="labels.rename"
            @click.stop
            @dblclick.stop
            @mousedown.stop
            @keydown="onEditKeydown"
            @blur="commitEdit(true)"
          />
          <span v-else class="mm-node__label" :style="{ fontSize: nodeFontSize(item.node) }">
            {{ item.node.label }}
          </span>
          <button
            v-if="item.node.hasChildren && item.path.length > 0"
            type="button"
            class="mm-node__fold"
            :class="{
              'is-collapsed': (item.node.hiddenCount ?? 0) > 0,
              'mm-node__fold--left': item.node.side === -1,
              'mm-node__fold--bottom': item.node.side === 0,
            }"
            :title="(item.node.hiddenCount ?? 0) > 0 ? (isZh ? '展开分支' : 'Expand branch') : (isZh ? '折叠分支' : 'Collapse branch')"
            @click.stop="toggleCollapse(item.path, $event)"
            @dblclick.stop
            @mouseenter="onFoldBadgeEnter(item, $event)"
            @mouseleave="scheduleHideFoldPreview"
          >
            {{ (item.node.hiddenCount ?? 0) > 0 ? item.node.hiddenCount : '−' }}
          </button>
        </div>
      </div>
      <div
        v-if="marquee && (marquee.w > 4 || marquee.h > 4)"
        class="mm-overlay__marquee"
        :style="{ left: `${marquee.x}px`, top: `${marquee.y}px`, width: `${marquee.w}px`, height: `${marquee.h}px` }"
      />
      <MindmapEmojiPanel
        :open="showEmojiPanel"
        :is-zh="isZh"
        :can-remove-icon="canRemoveSelectedIcon"
        :selected-label="selectedRawNode?.label"
        @pick="applyEmojiToSelected"
        @remove-icon="removeLeadingEmojiFromSelected"
        @close="showEmojiPanel = false"
      />
    </div>

    <MindmapFoldPreview
      :open="foldPreview.open"
      :anchor-x="foldPreview.anchorX"
      :anchor-y="foldPreview.anchorY"
      :title="foldPreview.title"
      :total-hidden="foldPreview.totalHidden"
      :items="foldPreview.items"
      :is-zh="isZh"
      @mouseenter="clearFoldPreviewTimer"
      @mouseleave="scheduleHideFoldPreview"
      @expand="expandPreviewedNode"
      @select-item="onSelectPreviewItem"
    />

    <div class="mm-overlay__hint">{{ labels.hint }}</div>
  </div>
</template>

<style scoped>
.mm-overlay {
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  color: var(--text);
}
.mm-overlay__bar {
  position: relative;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-bottom: var(--bd-hair, 1px solid var(--border));
  background: var(--bg);
  user-select: none;
  -webkit-user-select: none;
}
.mm-overlay__title {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}
.mm-overlay__tools {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
}
.mm-overlay__btn,
.mm-overlay__done {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 9px;
  font: inherit;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
}
.mm-overlay__btn:hover:not(:disabled),
.mm-overlay__done:hover {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}
.mm-overlay__btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.mm-overlay__done {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: var(--accent-fg, #fff);
  font-weight: 600;
}
.mm-overlay__done:hover {
  color: var(--accent-fg, #fff);
  opacity: 0.92;
}
.mm-overlay__sep {
  width: 1px;
  height: 18px;
  margin: 0 3px;
  background: var(--border);
  flex: 0 0 auto;
}
.mm-overlay__select {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft, var(--fill-1));
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.mm-overlay__select:hover,
.mm-overlay__btn--active {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}
.mm-overlay__zoom {
  font-size: 11.5px;
  color: var(--text-3, var(--text-muted));
  min-width: 36px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.mm-overlay__canvas {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  cursor: crosshair;
  background:
    radial-gradient(circle, color-mix(in srgb, var(--text, #888) 12%, transparent) 1px, transparent 1px)
      0 0 / 20px 20px,
    var(--bg);
}
.mm-overlay__canvas--panning {
  cursor: grabbing;
}
.mm-overlay__canvas--no-grid {
  background: var(--bg);
}
.mm-overlay__marquee {
  position: absolute;
  pointer-events: none;
  border: 1.5px solid var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 14%, transparent);
  border-radius: 3px;
  z-index: 10;
}
.mm-overlay__stage {
  position: absolute;
  left: 0;
  top: 0;
}
.mm-overlay__edges {
  position: absolute;
  left: 0;
  top: 0;
  pointer-events: none;
  overflow: visible;
}
.mm-node {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 10px;
  box-sizing: border-box;
  border: 1.5px solid transparent;
  border-radius: 7px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  transition: box-shadow 0.12s ease, transform 0.12s ease;
  color: var(--text, #1f2937);
}
.mm-node:hover {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
}
.mm-node--root {
  border-radius: 9px;
  font-weight: 600;
}
.mm-node--selected {
  box-shadow: 0 0 0 2px var(--accent, #2563eb), 0 4px 14px rgba(0, 0, 0, 0.18);
  z-index: 2;
}
.mm-node__label {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
  font-weight: inherit;
}
.mm-node__fold {
  position: absolute;
  right: -11px;
  top: 50%;
  transform: translateY(-50%);
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-muted);
  font-size: 10px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.mm-node__fold--left {
  right: auto;
  left: -11px;
}
.mm-node__fold--bottom {
  right: auto;
  left: 50%;
  top: auto;
  bottom: -11px;
  transform: translateX(-50%);
}
.mm-node__fold.is-collapsed {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: var(--accent-fg, #fff);
  font-weight: 700;
}
.mm-node__input {
  width: 100%;
  height: calc(100% - 4px);
  padding: 0 6px;
  box-sizing: border-box;
  border: 1px solid var(--accent, #2563eb);
  border-radius: 5px;
  background: var(--bg, #fff);
  color: var(--text, #111);
  font: inherit;
  font-weight: inherit;
  text-align: center;
  outline: none;
  cursor: text;
}
.mm-overlay__hint {
  flex: 0 0 auto;
  padding: 6px 12px;
  border-top: var(--bd-hair, 1px solid var(--border));
  font-size: 11.5px;
  color: var(--text-3, var(--text-muted));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
  -webkit-user-select: none;
}
</style>
