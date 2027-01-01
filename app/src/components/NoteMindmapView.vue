<script setup lang="ts">
/**
 * #909 — Whole-Note Mindmap View (`viewMode === 'mindmap'`).
 *
 * Parses the entire Markdown note (headings + nested lists, skipping YAML
 * frontmatter / code fences / display math) into an interactive Markmap-style
 * mindmap. Every edit mutates only the exact heading/list line ranges in place
 * so prose paragraphs, tables, code blocks, images, and LaTeX are preserved
 * with zero data loss.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import type { Tab } from '../types';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { themeFamily } from '../lib/themes';
import { isAndroid, isIOS } from '../lib/platform';
import { pickAndroidSaveUri } from '../lib/android-save';
import {
  addChildNoteMindmapNode,
  addSiblingNoteMindmapNode,
  deleteNoteMindmapNodes,
  findNoteMindmapPathByLine,
  getNoteMindmapNodeAtPath,
  layoutNoteMindmap,
  moveNoteMindmapSibling,
  navigateNoteMindmapPath,
  parseNoteMindmap,
  relevelNoteMindmapNode,
  renameNoteMindmapNode,
  renderNoteMindmapSvg,
  toggleNoteMindmapTask,
  type NoteMindmapNode,
} from '../lib/note-mindmap';
import {
  contrastTextForHex,
  isValidMarkmapThemeId,
  markmapThemeById,
  type MarkmapLayoutMode,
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
import { svgToPngBlob } from '../lib/mermaid-export';
import { copyDiagramSvgToClipboard } from '../lib/diagram-actions';

const props = defineProps<{
  tab: Tab;
}>();

const emit = defineEmits<{
  (e: 'jump-to-line', line: number): void;
  (e: 'select-line', line: number): void;
}>();

const tabs = useTabsStore();
const settings = useSettingsStore();
const toasts = useToastsStore();

const isZh = computed(() => isMindmapZh(settings.language));
const labels = computed(() =>
  isZh.value
    ? {
        addChild: '子节点 (Tab)',
        addSibling: '同级 (Enter)',
        rename: '重命名 (F2)',
        moveUp: '上移 (Alt+↑)',
        moveDown: '下移 (Alt+↓)',
        promote: '升级 (Alt+←)',
        demote: '降级 (Alt+→)',
        del: '删除 (Del)',
        undo: '撤销',
        redo: '重做',
        expandAll: '全部展开',
        collapseL2: '折叠二级',
        jumpSource: '定位源码',
        fit: '适应画布 (Ctrl+0)',
        exportSvg: '导出 SVG',
        exportPng: '导出 PNG',
        newTopic: '新主题',
        bodyHint: '该节点包含正文/代码块/表格（编辑导图时自动无损保留）',
        hint: 'Tab 子节点 · Enter 同级 · 双击/F2 编辑 · Alt+方向键 移动/升降级 · 左键拖框选 · 右键/滚轮平移 · Ctrl+滚轮缩放 · Ctrl+Enter 定位源码',
      }
    : {
        addChild: 'Child (Tab)',
        addSibling: 'Sibling (Enter)',
        rename: 'Rename (F2)',
        moveUp: 'Move Up (Alt+↑)',
        moveDown: 'Move Down (Alt+↓)',
        promote: 'Promote (Alt+←)',
        demote: 'Demote (Alt+→)',
        del: 'Delete (Del)',
        undo: 'Undo',
        redo: 'Redo',
        expandAll: 'Expand All',
        collapseL2: 'Fold H2+',
        jumpSource: 'Go to Source',
        fit: 'Fit (Ctrl+0)',
        exportSvg: 'Export SVG',
        exportPng: 'Export PNG',
        newTopic: 'New topic',
        bodyHint: 'Section contains body prose/code/tables (preserved losslessly)',
        hint: 'Tab child · Enter sibling · Dbl-click/F2 rename · Alt+Arrows move/relevel · Drag box-select · Right-drag/wheel pan · Ctrl+Wheel zoom · Ctrl+Enter source',
      },
);

const rootEl = ref<HTMLElement | null>(null);
const canvasRef = ref<HTMLElement | null>(null);

const selectedPath = ref<number[]>([]);
const selectedPaths = ref<number[][]>([[]]);
const editingPath = ref<number[] | null>(null);
const editText = ref('');
const collapsedIds = ref<Set<string>>(new Set());
const activeFoldLevel = ref<MindmapFoldLevel>(null);

const zoom = ref(1);
const panX = ref(40);
const panY = ref(40);
const panning = ref(false);
// #926 / #935 / #945 — Persisted dot-grid, layout mode (right/balanced/org), and theme (5 palettes).
const NOTE_MINDMAP_LAYOUT_KEY = 'solomd.noteMindmap.layout';
const NOTE_MINDMAP_THEME_KEY = 'solomd.noteMindmap.theme';
const showGrid = ref(readMindmapShowGrid());
function setShowGrid(next: boolean): void {
  showGrid.value = next;
  writeMindmapShowGrid(next);
}
const layoutMode = ref<MarkmapLayoutMode>((() => {
  try {
    const raw = localStorage.getItem(NOTE_MINDMAP_LAYOUT_KEY);
    if (raw === 'right' || raw === 'balanced' || raw === 'org') return raw;
  } catch { /* ignore */ }
  return 'right';
})());
const themeId = ref<MarkmapThemeId>((() => {
  try {
    const raw = localStorage.getItem(NOTE_MINDMAP_THEME_KEY);
    if (isValidMarkmapThemeId(raw)) return raw;
  } catch { /* ignore */ }
  return 'default';
})());
const activeTheme = computed(() => markmapThemeById(themeId.value));
const showEmojiPanel = ref(false);
const foldPreview = ref<{
  open: boolean;
  anchorX: number;
  anchorY: number;
  node: NoteMindmapNode | null;
  totalHidden: number;
  items: MindmapFoldPreviewItem[];
}>({ open: false, anchorX: 0, anchorY: 0, node: null, totalHidden: 0, items: [] });
let foldPreviewHideTimer: ReturnType<typeof setTimeout> | null = null;

function clearFoldPreviewTimer(): void {
  if (foldPreviewHideTimer !== null) {
    clearTimeout(foldPreviewHideTimer);
    foldPreviewHideTimer = null;
  }
}

function hideFoldPreviewImmediate(): void {
  clearFoldPreviewTimer();
  foldPreview.value = { open: false, anchorX: 0, anchorY: 0, node: null, totalHidden: 0, items: [] };
}

function scheduleHideFoldPreview(): void {
  clearFoldPreviewTimer();
  foldPreviewHideTimer = setTimeout(() => {
    foldPreviewHideTimer = null;
    foldPreview.value = { ...foldPreview.value, open: false };
  }, 180);
}

function countNoteSubtree(n: NoteMindmapNode): number {
  let total = 0;
  for (const c of n.children) total += 1 + countNoteSubtree(c);
  return total;
}

function onFoldBadgeEnter(item: (typeof items.value)[number], ev: MouseEvent): void {
  if (item.hiddenCount <= 0 || item.node.children.length === 0) return;
  clearFoldPreviewTimer();
  const rect = (ev.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  foldPreview.value = {
    open: true,
    anchorX: rect ? rect.right : ev.clientX,
    anchorY: rect ? rect.top + rect.height / 2 : ev.clientY,
    node: item.node,
    totalHidden: item.hiddenCount,
    items: item.node.children.map((c) => ({
      id: c.id,
      label: c.label,
      childCount: countNoteSubtree(c),
      done: c.checked,
      color: item.layout.color,
    })),
  };
}

function expandPreviewedNode(): void {
  const n = foldPreview.value.node;
  hideFoldPreviewImmediate();
  if (n && collapsedIds.value.has(n.id)) {
    toggleCollapse(n);
  }
}

function onSelectPreviewItem(previewItem: MindmapFoldPreviewItem): void {
  const parent = foldPreview.value.node;
  hideFoldPreviewImmediate();
  if (!parent) return;
  if (collapsedIds.value.has(parent.id)) {
    const next = new Set(collapsedIds.value);
    next.delete(parent.id);
    collapsedIds.value = next;
    if (next.size === 0) activeFoldLevel.value = null;
  }
  const child = parent.children.find((c) => c.id === previewItem.id);
  if (child && child.line > 0) {
    void nextTick(() => {
      const p = findNoteMindmapPathByLine(parsed.value.root, child.line);
      if (p) {
        setSingleSelection(p);
        scrollSelectedIntoView();
      }
    });
  }
}
function onLayoutChange(next: MarkmapLayoutMode): void {
  hideFoldPreviewImmediate();
  layoutMode.value = next;
  try { localStorage.setItem(NOTE_MINDMAP_LAYOUT_KEY, next); } catch { /* ignore */ }
  void nextTick(() => {
    // #962 — Preserve a readable zoom (default 100%) instead of shrinking wide org charts to ~35%.
    if (zoom.value < 0.85) zoom.value = 1;
    centerAndFit(false);
    scrollSelectedIntoView();
    rootEl.value?.focus({ preventScroll: true });
  });
}
function onThemeChange(next: MarkmapThemeId): void {
  themeId.value = next;
  try { localStorage.setItem(NOTE_MINDMAP_THEME_KEY, next); } catch { /* ignore */ }
  rootEl.value?.focus({ preventScroll: true });
}
const marquee = ref<{ x: number; y: number; w: number; h: number } | null>(null);

const undoStack = ref<string[]>([]);
const redoStack = ref<string[]>([]);
let lastSelfWrittenContent: string | null = null;

const parsed = computed(() =>
  parseNoteMindmap(props.tab.content || '', props.tab.fileName || 'Untitled'),
);

const computedLayout = computed(() =>
  layoutNoteMindmap(parsed.value.root, collapsedIds.value, {
    layout: layoutMode.value,
    theme: themeId.value,
  }),
);

const layout = computed(() => computedLayout.value.layout);
const items = computed(() => computedLayout.value.items);
const edges = computed(() => computedLayout.value.edges);

const pathKey = (p: readonly number[]) => p.join('.');
const selectedKeySet = computed(() => new Set(selectedPaths.value.map(pathKey)));

const selectedNode = computed<NoteMindmapNode | null>(() =>
  getNoteMindmapNodeAtPath(parsed.value.root, selectedPath.value),
);

const canRemoveSelectedIcon = computed(() => {
  const node = selectedNode.value;
  if (!node || node.kind === 'root' || node.line <= 0) return false;
  const currentText = node.rawText || node.label;
  return hasLeadingEmoji(currentText) && stripLeadingEmoji(currentText).trim().length > 0;
});

function applyEmojiToSelected(emoji: string): void {
  if (editingPath.value !== null) commitEdit(true);
  const node = selectedNode.value;
  if (!node || node.kind === 'root' || node.line <= 0) return;
  const currentText = node.rawText || node.label;
  const nextText = prependLeadingEmoji(currentText, emoji);
  const res = renameNoteMindmapNode(props.tab.content || '', node, nextText, parsed.value);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
  rootEl.value?.focus({ preventScroll: true });
}

function removeLeadingEmojiFromSelected(): void {
  if (editingPath.value !== null) commitEdit(true);
  const node = selectedNode.value;
  if (!node || node.kind === 'root' || node.line <= 0) return;
  const currentText = node.rawText || node.label;
  const stripped = stripLeadingEmoji(currentText).trim();
  if (!stripped || stripped === currentText.trim()) return;
  const res = renameNoteMindmapNode(props.tab.content || '', node, stripped, parsed.value);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
  rootEl.value?.focus({ preventScroll: true });
}

const hasDeletableSelection = computed(() =>
  selectedPaths.value.some((p) => {
    if (p.length === 0) return false; // Root node (virtual or unwrapped H1) is never deletable
    const n = getNoteMindmapNodeAtPath(parsed.value.root, p);
    return n !== null && n.kind !== 'root' && n.line > 0;
  }),
);

function setSingleSelection(path: number[]): void {
  const copy = [...path];
  selectedPath.value = copy;
  selectedPaths.value = [copy];
}

function isSelected(path: readonly number[]): boolean {
  return selectedKeySet.value.has(pathKey(path));
}

function isEditing(path: readonly number[]): boolean {
  return editingPath.value !== null && pathKey(path) === pathKey(editingPath.value);
}

const stageStyle = computed(() => ({
  width: `${layout.value.width}px`,
  height: `${layout.value.height}px`,
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`,
  transformOrigin: '0 0',
}));

function nodeCardStyle(item: (typeof items.value)[number]): Record<string, string> {
  const n = item.layout;
  const editing = isEditing(item.path);
  if (activeTheme.value.solid) {
    return {
      left: `${n.x}px`,
      top: `${n.y}px`,
      width: `${editing ? Math.max(n.width, 200) : n.width}px`,
      height: `${n.height}px`,
      borderColor: n.color,
      background: n.color,
      color: contrastTextForHex(n.color),
    };
  }
  return {
    left: `${n.x}px`,
    top: `${n.y}px`,
    width: `${editing ? Math.max(n.width, 200) : n.width}px`,
    height: `${n.height}px`,
    borderColor: n.color,
    background: `color-mix(in srgb, ${n.color} ${n.depth === 0 ? 18 : 11}%, var(--bg, #fff))`,
  };
}

function centerAndFit(fitToCanvas = true): void {
  const el = canvasRef.value;
  if (!el) return;
  el.scrollLeft = 0;
  el.scrollTop = 0;
  const cw = el.clientWidth || 800;
  const ch = el.clientHeight || 520;
  const lw = Math.max(1, layout.value.width);
  const lh = Math.max(1, layout.value.height);
  if (fitToCanvas) {
    const pad = 64;
    const fitScale = Math.min(1, (cw - pad) / lw, (ch - pad) / lh);
    zoom.value = Math.max(0.35, Math.min(1.4, Math.round(fitScale * 20) / 20));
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

function scrollSelectedIntoView(): void {
  void nextTick(() => {
    const el = canvasRef.value;
    if (!el) return;
    el.scrollLeft = 0;
    el.scrollTop = 0;
    const key = pathKey(selectedPath.value);
    const item = items.value.find((it) => it.key === key);
    if (!item) return;
    const pad = 52;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (cw <= 0 || ch <= 0) return;
    const z = zoom.value;
    const left = item.layout.x * z + panX.value;
    const right = (item.layout.x + item.layout.width) * z + panX.value;
    const top = item.layout.y * z + panY.value;
    const bottom = (item.layout.y + item.layout.height) * z + panY.value;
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

function applyMarkdownMutation(
  nextMarkdown: string,
  targetLine?: number,
  recordUndo = true,
  startRenameAfter = false,
): void {
  const prev = props.tab.content || '';
  if (nextMarkdown === prev) return;
  if (recordUndo) {
    undoStack.value.push(prev);
    if (undoStack.value.length > 60) undoStack.value.shift();
    redoStack.value = [];
  }
  // Clear line-keyed collapse IDs when line counts shift so collapsed state never attaches to wrong lines.
  if (prev.split('\n').length !== nextMarkdown.split('\n').length && collapsedIds.value.size > 0) {
    collapsedIds.value = new Set();
    activeFoldLevel.value = null;
  }
  lastSelfWrittenContent = nextMarkdown;
  tabs.setContent(props.tab.id, nextMarkdown);
  void nextTick(() => {
    if (targetLine && targetLine > 0) {
      const nextPath = findNoteMindmapPathByLine(parsed.value.root, targetLine);
      if (nextPath) {
        setSingleSelection(nextPath);
        scrollSelectedIntoView();
        if (startRenameAfter) {
          startEdit(nextPath);
        }
        return;
      }
    }
    if (!getNoteMindmapNodeAtPath(parsed.value.root, selectedPath.value)) {
      setSingleSelection([]);
    }
    scrollSelectedIntoView();
  });
}

function undo(): void {
  hideFoldPreviewImmediate();
  if (editingPath.value !== null) commitEdit(true);
  const prev = undoStack.value.pop();
  if (prev === undefined) return;
  redoStack.value.push(props.tab.content || '');
  applyMarkdownMutation(prev, undefined, false);
}

function redo(): void {
  hideFoldPreviewImmediate();
  if (editingPath.value !== null) commitEdit(true);
  const next = redoStack.value.pop();
  if (next === undefined) return;
  undoStack.value.push(props.tab.content || '');
  applyMarkdownMutation(next, undefined, false);
}

function focusEditInput(): void {
  void nextTick(() => {
    const input = canvasRef.value?.querySelector<HTMLInputElement>('.note-mm__input');
    if (input) {
      input.focus();
      input.select();
    }
  });
}

function startEdit(path: number[]): void {
  if (editingPath.value !== null) commitEdit(true);
  // Refuse editing a node that is currently hidden inside a collapsed branch.
  if (!items.value.some((it) => it.key === pathKey(path))) return;
  const node = getNoteMindmapNodeAtPath(parsed.value.root, path);
  if (!node) return;
  setSingleSelection(path);
  editingPath.value = [...path];
  editText.value = node.rawText || node.label;
  focusEditInput();
}

function commitEdit(save: boolean): void {
  if (editingPath.value === null) return;
  const path = editingPath.value;
  const raw = editText.value;
  editingPath.value = null;
  if (!save) {
    rootEl.value?.focus({ preventScroll: true });
    return;
  }
  const node = getNoteMindmapNodeAtPath(parsed.value.root, path);
  if (!node) return;
  const res = renameNoteMindmapNode(props.tab.content || '', node, raw, parsed.value);
  if (res) {
    applyMarkdownMutation(res.markdown, res.targetLine);
  }
  rootEl.value?.focus({ preventScroll: true });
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
    void nextTick(() => addChild());
  }
}

function selectNode(path: number[], ev?: MouseEvent): void {
  if (editingPath.value !== null) commitEdit(true);
  // #926 — Alt+Click jumps directly to the node's source line.
  if (ev?.altKey) {
    setSingleSelection(path);
    jumpToSelectedSource();
    return;
  }
  if (ev && (ev.ctrlKey || ev.metaKey)) {
    const key = pathKey(path);
    const exists = selectedPaths.value.some((p) => pathKey(p) === key);
    if (exists && selectedPaths.value.length > 1) {
      selectedPaths.value = selectedPaths.value.filter((p) => pathKey(p) !== key);
      selectedPath.value = [...selectedPaths.value[selectedPaths.value.length - 1]];
    } else if (!exists) {
      selectedPaths.value = [...selectedPaths.value, [...path]];
      selectedPath.value = [...path];
    }
  } else {
    setSingleSelection(path);
  }
  rootEl.value?.focus({ preventScroll: true });
}

function ensureSelectionVisible(): void {
  if (editingPath.value !== null && !items.value.some((it) => it.key === pathKey(editingPath.value!))) {
    editingPath.value = null;
  }
  let cur = [...selectedPath.value];
  while (cur.length > 0 && !items.value.some((it) => it.key === pathKey(cur))) {
    cur.pop();
  }
  if (pathKey(cur) !== pathKey(selectedPath.value)) {
    setSingleSelection(cur);
  }
}

function toggleCollapse(node: NoteMindmapNode, ev?: Event): void {
  ev?.stopPropagation();
  hideFoldPreviewImmediate();
  if (node.children.length === 0) return;
  const next = new Set(collapsedIds.value);
  if (next.has(node.id)) next.delete(node.id);
  else next.add(node.id);
  collapsedIds.value = next;
  activeFoldLevel.value = next.size === 0 ? null : activeFoldLevel.value;
  void nextTick(ensureSelectionVisible);
}

// #952 / #953 — Fold to any depth (1–5 or null = All) while preserving the
// user's current zoom level (default 100%) instead of shrinking to fit-to-window.
function foldToLevel(level: MindmapFoldLevel): void {
  hideFoldPreviewImmediate();
  activeFoldLevel.value = level;
  collapsedIds.value = collectCollapsedIdsForLevel(parsed.value.root, level, (n) => n.id);
  void nextTick(() => {
    ensureSelectionVisible();
    centerAndFit(false);
    scrollSelectedIntoView();
  });
}

function resetZoom(): void {
  hideFoldPreviewImmediate();
  zoom.value = 1;
  centerAndFit(false);
  scrollSelectedIntoView();
}

function addChild(): void {
  const parent = selectedNode.value;
  if (!parent) return;
  // Unfold parent if collapsed so new child is immediately visible.
  if (collapsedIds.value.has(parent.id)) {
    const next = new Set(collapsedIds.value);
    next.delete(parent.id);
    collapsedIds.value = next;
    if (next.size === 0) activeFoldLevel.value = null;
  }
  const res = addChildNoteMindmapNode(
    props.tab.content || '',
    parent,
    labels.value.newTopic,
    parsed.value,
  );
  if (res) applyMarkdownMutation(res.markdown, res.targetLine, true, true);
}

function addSibling(): void {
  const cur = selectedNode.value;
  if (!cur) return;
  const res = addSiblingNoteMindmapNode(
    props.tab.content || '',
    cur,
    labels.value.newTopic,
    parsed.value,
  );
  if (res) applyMarkdownMutation(res.markdown, res.targetLine, true, true);
}

function deleteSelected(): void {
  const nodes = selectedPaths.value
    .filter((p) => p.length > 0)
    .map((p) => getNoteMindmapNodeAtPath(parsed.value.root, p))
    .filter((n): n is NoteMindmapNode => n !== null);
  const res = deleteNoteMindmapNodes(props.tab.content || '', nodes, parsed.value.root);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
}

function moveSelected(delta: -1 | 1): void {
  if (selectedPath.value.length === 0) return;
  const parentPath = selectedPath.value.slice(0, -1);
  const childIdx = selectedPath.value[selectedPath.value.length - 1];
  const parent = getNoteMindmapNodeAtPath(parsed.value.root, parentPath);
  if (!parent) return;
  const res = moveNoteMindmapSibling(props.tab.content || '', parent, childIdx, delta);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
}

function relevelSelected(delta: -1 | 1): void {
  const node = selectedNode.value;
  if (!node) return;
  const res = relevelNoteMindmapNode(props.tab.content || '', node, delta);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
}

function toggleTask(node: NoteMindmapNode, ev?: Event): void {
  ev?.stopPropagation();
  const res = toggleNoteMindmapTask(props.tab.content || '', node);
  if (res) applyMarkdownMutation(res.markdown, res.targetLine);
}

function jumpToSelectedSource(): void {
  const node = selectedNode.value;
  const line = node && node.line > 0 ? node.line : parsed.value.bodyStartLine;
  emit('jump-to-line', Math.max(1, line));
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
      const sx1 = (x - panX.value) / zoom.value;
      const sy1 = (y - panY.value) / zoom.value;
      const sx2 = (x + w - panX.value) / zoom.value;
      const sy2 = (y + h - panY.value) / zoom.value;
      const hits = items.value
        .filter((it) => {
          const n = it.layout;
          return n.x < sx2 && n.x + n.width > sx1 && n.y < sy2 && n.y + n.height > sy1;
        })
        .map((it) => [...it.path]);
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
  if ((e.target as HTMLElement | null)?.closest?.('.note-mm__node')) return;
  if (editingPath.value !== null) commitEdit(true);
  rootEl.value?.focus({ preventScroll: true });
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

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (editingPath.value !== null) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest?.('[data-mindmap-modal]') || document.querySelector('[data-mindmap-modal]')) {
    return;
  }
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  const isMod = e.ctrlKey || e.metaKey;
  const handled = (fn: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    fn();
  };

  if (isMod && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      handled(undo);
      return;
    }
    if ((k === 'z' && e.shiftKey) || k === 'y') {
      handled(redo);
      return;
    }
    if (k === '0') {
      handled(() => centerAndFit(true));
      return;
    }
    if (e.key === 'Enter') {
      handled(jumpToSelectedSource);
      return;
    }
    return; // Leave other Mod shortcuts (Ctrl+S, Ctrl+P, etc.) to global app handlers.
  }

  switch (e.key) {
    case 'Escape':
      if (showEmojiPanel.value) {
        handled(() => {
          showEmojiPanel.value = false;
        });
      }
      return;
    case 'Tab':
      handled(addChild);
      return;
    case 'Enter':
      handled(addSibling);
      return;
    case 'Delete':
    case 'Backspace':
      if (hasDeletableSelection.value) handled(deleteSelected);
      return;
    case 'F2':
      handled(() => startEdit(selectedPath.value));
      return;
    case ' ':
      if (selectedNode.value && selectedNode.value.children.length > 0) {
        handled(() => selectedNode.value && toggleCollapse(selectedNode.value));
      }
      return;
    case 'ArrowLeft':
      handled(() => {
        if (e.altKey) {
          relevelSelected(-1);
          return;
        }
        setSingleSelection(
          navigateNoteMindmapPath(parsed.value.root, selectedPath.value, 'left', collapsedIds.value),
        );
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowRight':
      handled(() => {
        if (e.altKey) {
          relevelSelected(1);
          return;
        }
        setSingleSelection(
          navigateNoteMindmapPath(parsed.value.root, selectedPath.value, 'right', collapsedIds.value),
        );
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowUp':
      handled(() => {
        if (e.altKey) {
          moveSelected(-1);
          return;
        }
        setSingleSelection(
          navigateNoteMindmapPath(parsed.value.root, selectedPath.value, 'up', collapsedIds.value),
        );
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowDown':
      handled(() => {
        if (e.altKey) {
          moveSelected(1);
          return;
        }
        setSingleSelection(
          navigateNoteMindmapPath(parsed.value.root, selectedPath.value, 'down', collapsedIds.value),
        );
        scrollSelectedIntoView();
      });
      return;
  }
}

async function exportSvg(): Promise<void> {
  try {
    const isDark = themeFamily(settings.theme) === 'dark';
    const svg = renderNoteMindmapSvg(parsed.value.root, collapsedIds.value, {
      dark: isDark,
      layout: layoutMode.value,
      theme: themeId.value,
    });
    const stem = (props.tab.fileName || 'mindmap').replace(/\.[^.]+$/, '');
    const defaultName = `${stem}-mindmap.svg`;
    if (isIOS()) {
      await navigator.clipboard?.writeText(svg);
      toasts.success(isZh.value ? 'SVG 已复制到剪贴板' : 'SVG copied to clipboard');
      return;
    }
    const target = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: 'SVG Image', extensions: ['svg'] }],
    });
    if (!target) return;
    await invoke('write_file', { path: target, content: svg, encoding: 'UTF-8' });
    toasts.success(isZh.value ? '已导出思维导图 SVG' : 'Exported mindmap SVG');
  } catch (err) {
    toasts.error(String(err));
  }
}

async function copyAsImage(): Promise<void> {
  try {
    const isDark = themeFamily(settings.theme) === 'dark';
    const svgStr = renderNoteMindmapSvg(parsed.value.root, collapsedIds.value, {
      dark: isDark,
      layout: layoutMode.value,
      theme: themeId.value,
    });
    const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
    const svgEl = doc.documentElement as unknown as SVGElement;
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

async function exportPng(): Promise<void> {
  try {
    const isDark = themeFamily(settings.theme) === 'dark';
    const svgStr = renderNoteMindmapSvg(parsed.value.root, collapsedIds.value, {
      dark: isDark,
      layout: layoutMode.value,
      theme: themeId.value,
    });
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgStr, 'image/svg+xml');
    const svgEl = doc.documentElement as unknown as SVGElement;
    const bg = isDark ? '#1e1e1e' : '#ffffff';
    const blob = await svgToPngBlob(svgEl, { scale: 2, background: bg });
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const stem = (props.tab.fileName || 'mindmap').replace(/\.[^.]+$/, '');
    const defaultName = `${stem}-mindmap.png`;
    if (isIOS()) {
      const { documentDir, join } = await import('@tauri-apps/api/path');
      const iosTarget = await join(await documentDir(), defaultName);
      await invoke('write_binary_file', { path: iosTarget, data: bytes });
      toasts.success(isZh.value ? `已保存 ${defaultName}` : `Saved ${defaultName}`);
      return;
    }
    const target = isAndroid()
      ? await pickAndroidSaveUri(defaultName, [{ name: 'PNG Image', extensions: ['png'] }])
      : await saveDialog({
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

function scrollToLine(line: number): void {
  // Find exact or nearest preceding node for `line` and unfold ancestors if needed.
  let bestPath: number[] = [];
  let bestLine = -1;
  const walk = (node: NoteMindmapNode, path: number[]) => {
    if (node.line > 0 && node.line <= line && node.line >= bestLine) {
      bestLine = node.line;
      bestPath = [...path];
    }
    for (let i = 0; i < node.children.length; i += 1) {
      walk(node.children[i], [...path, i]);
    }
  };
  walk(parsed.value.root, []);
  // Ensure ancestors of bestPath are expanded.
  if (bestPath.length > 0 && collapsedIds.value.size > 0) {
    const next = new Set(collapsedIds.value);
    let cur: NoteMindmapNode | null = parsed.value.root;
    let changed = false;
    for (const idx of bestPath.slice(0, -1)) {
      if (!cur) break;
      if (next.delete(cur.id)) changed = true;
      cur = cur.children[idx] ?? null;
    }
    if (cur && next.delete(cur.id)) changed = true;
    if (changed) {
      collapsedIds.value = next;
      if (next.size === 0) activeFoldLevel.value = null;
    }
  }
  setSingleSelection(bestPath);
  emit('select-line', bestLine > 0 ? bestLine : line);
  scrollSelectedIntoView();
}

// #951 — Sync selected mindmap node back to Outline panel highlight.
watch(
  selectedNode,
  (node) => {
    if (!node) return;
    emit('select-line', node.line > 0 ? node.line : 0);
  },
  { immediate: true },
);

watch(
  () => props.tab.id,
  () => {
    hideFoldPreviewImmediate();
    undoStack.value = [];
    redoStack.value = [];
    lastSelfWrittenContent = null;
    collapsedIds.value = new Set();
    activeFoldLevel.value = null;
    editingPath.value = null;
    setSingleSelection([]);
    void nextTick(() => {
      zoom.value = 1;
      centerAndFit(false);
    });
  },
);

watch(
  () => props.tab.content,
  (next) => {
    // External content updates (cloud pull, file watcher, or split-pane edit)
    // invalidate local snapshots so Ctrl+Z can never revert external changes,
    // and re-center the viewport if the document structure changed externally.
    if (lastSelfWrittenContent !== null && next === lastSelfWrittenContent) {
      lastSelfWrittenContent = null;
      return;
    }
    hideFoldPreviewImmediate();
    undoStack.value = [];
    redoStack.value = [];
    lastSelfWrittenContent = null;
    void nextTick(() => {
      ensureSelectionVisible();
      if (layoutMode.value === 'org' && zoom.value >= 0.85) {
        centerAndFit(false);
      } else {
        centerAndFit(true);
      }
    });
  },
);

onMounted(() => {
  void nextTick(() => {
    zoom.value = 1;
    centerAndFit(false);
    rootEl.value?.focus({ preventScroll: true });
  });
});

onBeforeUnmount(() => {
  hideFoldPreviewImmediate();
  onPanEnd();
});

defineExpose({ scrollToLine, centerAndFit });
</script>

<template>
  <div
    ref="rootEl"
    class="note-mm"
    tabindex="0"
    @keydown="onKeydown"
  >
    <MindmapToolbar
      :is-zh="isZh"
      editable
      show-relevel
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
      @add-child="addChild"
      @add-sibling="addSibling"
      @edit-node="startEdit(selectedPath)"
      @move-up="moveSelected(-1)"
      @move-down="moveSelected(1)"
      @promote="relevelSelected(-1)"
      @demote="relevelSelected(1)"
      @delete="deleteSelected"
      @undo="undo"
      @redo="redo"
      @fold-level="foldToLevel"
      @update:layout-mode="onLayoutChange"
      @update:theme-id="onThemeChange"
      @zoom-out="zoomBy(-0.1)"
      @zoom-reset="resetZoom"
      @zoom-in="zoomBy(0.1)"
      @fit="centerAndFit(true)"
      @update:show-grid="setShowGrid"
      @update:show-emoji-panel="showEmojiPanel = $event"
      @copy-image="copyAsImage"
      @export-svg="exportSvg"
      @export-png="exportPng"
    >
      <template #extra-actions>
        <button type="button" class="note-mm__source-btn" @click="jumpToSelectedSource">
          {{ labels.jumpSource }}
        </button>
      </template>
    </MindmapToolbar>

    <div
      ref="canvasRef"
      class="note-mm__canvas"
      :class="{ 'is-panning': panning, 'note-mm__canvas--no-grid': !showGrid }"
      @mousedown="onCanvasMouseDown"
      @contextmenu.prevent
      @wheel="onCanvasWheel"
    >
      <div v-if="marquee && (marquee.w > 3 || marquee.h > 3)" class="note-mm__marquee" :style="{
        left: `${marquee.x}px`,
        top: `${marquee.y}px`,
        width: `${marquee.w}px`,
        height: `${marquee.h}px`,
      }" />
      <div class="note-mm__stage" :style="stageStyle">
        <svg class="note-mm__edges" :width="layout.width" :height="layout.height">
          <path
            v-for="(edge, idx) in edges"
            :key="idx"
            :d="edge.d"
            fill="none"
            :stroke="edge.color"
            stroke-width="2"
            stroke-linecap="round"
            opacity="0.82"
          />
        </svg>

        <div
          v-for="item in items"
          :key="item.key"
          class="note-mm__node"
          :class="{
            'is-root': item.layout.depth === 0,
            'is-selected': isSelected(item.path),
            'is-editing': isEditing(item.path),
          }"
          :style="nodeCardStyle(item)"
          @mousedown.stop="selectNode(item.path, $event)"
          @dblclick.stop="startEdit(item.path)"
        >
          <input
            v-if="isEditing(item.path)"
            v-model="editText"
            class="note-mm__input"
            type="text"
            @keydown="onEditKeydown"
            @blur="commitEdit(true)"
            @mousedown.stop
          />
          <template v-else>
            <button
              v-if="item.node.checked !== null && item.node.checked !== undefined"
              type="button"
              class="note-mm__check"
              @mousedown.stop
              @click.stop="toggleTask(item.node, $event)"
            >{{ item.node.checked ? '☑' : '☐' }}</button>
            <span
              v-else-if="item.node.kind === 'heading'"
              class="note-mm__hbadge"
            >H{{ item.node.headingLevel }}</span>
            <span class="note-mm__label" :title="item.node.label">{{ item.node.label }}</span>
            <span
              v-if="item.node.hasBody"
              class="note-mm__body-dot"
              :title="labels.bodyHint"
            />
            <button
              v-if="item.node.children.length > 0"
              type="button"
              class="note-mm__fold"
              :class="{ 'is-collapsed': item.hiddenCount > 0 }"
              @mousedown.stop
              @click.stop="toggleCollapse(item.node, $event)"
              @mouseenter="onFoldBadgeEnter(item, $event)"
              @mouseleave="scheduleHideFoldPreview"
            >{{ item.hiddenCount > 0 ? `+${item.hiddenCount}` : '−' }}</button>
          </template>
        </div>
      </div>

      <MindmapEmojiPanel
        :open="showEmojiPanel"
        :is-zh="isZh"
        :can-remove-icon="canRemoveSelectedIcon"
        :selected-label="selectedNode?.label"
        @pick="applyEmojiToSelected"
        @remove-icon="removeLeadingEmojiFromSelected"
        @close="showEmojiPanel = false"
      />
    </div>

    <MindmapFoldPreview
      :open="foldPreview.open"
      :anchor-x="foldPreview.anchorX"
      :anchor-y="foldPreview.anchorY"
      :title="foldPreview.node?.label || ''"
      :total-hidden="foldPreview.totalHidden"
      :items="foldPreview.items"
      :is-zh="isZh"
      @mouseenter="clearFoldPreviewTimer"
      @mouseleave="scheduleHideFoldPreview"
      @expand="expandPreviewedNode"
      @select-item="onSelectPreviewItem"
    />

    <footer class="note-mm__foot">
      <span>{{ labels.hint }}</span>
    </footer>
  </div>
</template>

<style scoped>
.note-mm {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--bg, #fff);
  color: var(--text, #1f2937);
  outline: none;
  user-select: none;
}
.note-mm__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--bd-hair, rgba(128, 128, 128, 0.2));
  background: var(--bg-elev, var(--bg));
  flex-shrink: 0;
}
.note-mm__group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.note-mm__sep {
  width: 1px;
  height: 16px;
  background: var(--bd-hair, rgba(128, 128, 128, 0.25));
  margin: 0 3px;
}
.note-mm__btn {
  height: 24px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--bd-hair, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--text, inherit);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.note-mm__select {
  height: 24px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--bd-hair, rgba(128, 128, 128, 0.25));
  background: var(--bg, transparent);
  color: var(--text, inherit);
  font-size: 12px;
  cursor: pointer;
}
.note-mm__btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--text, #888) 8%, transparent);
}
.note-mm__btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.note-mm__btn--accent {
  border-color: color-mix(in srgb, var(--accent, #2563eb) 50%, transparent);
  color: var(--accent, #2563eb);
}
.note-mm__btn--danger:hover:not(:disabled) {
  border-color: rgba(220, 38, 38, 0.5);
  color: #dc2626;
}
.note-mm__zoom {
  min-width: 38px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-3, #6b7280);
  font-variant-numeric: tabular-nums;
}
.note-mm__source-btn {
  appearance: none;
  border: 1px solid var(--accent, #2563eb);
  background: var(--bg);
  color: var(--accent, #2563eb);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
}
.note-mm__source-btn:hover {
  background: color-mix(in srgb, var(--accent, #2563eb) 10%, var(--bg));
}
.note-mm__canvas {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  cursor: default;
  background:
    radial-gradient(circle, color-mix(in srgb, var(--text, #888) 12%, transparent) 1px, transparent 1px) 0 0 / 20px 20px,
    var(--bg, #fff);
}
.note-mm__canvas.is-panning {
  cursor: grabbing;
}
.note-mm__canvas.note-mm__canvas--no-grid {
  background: var(--bg, #fff);
}
.note-mm__marquee {
  position: absolute;
  z-index: 20;
  border: 1px solid var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 14%, transparent);
  pointer-events: none;
}
.note-mm__stage {
  position: absolute;
  top: 0;
  left: 0;
}
.note-mm__edges {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: visible;
}
.note-mm__node {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1.5px solid;
  box-sizing: border-box;
  cursor: pointer;
  white-space: nowrap;
  font-size: 12.5px;
  transition: box-shadow 0.12s ease;
}
.note-mm__node.is-root {
  border-radius: 9px;
  font-size: 14px;
  font-weight: 600;
}
.note-mm__node.is-selected {
  box-shadow: 0 0 0 2px var(--accent, #2563eb), 0 4px 12px rgba(0, 0, 0, 0.14);
  z-index: 4;
}
.note-mm__node.is-editing {
  z-index: 8;
  padding: 0 6px;
}
.note-mm__hbadge {
  font-size: 9.5px;
  font-weight: 700;
  opacity: 0.6;
  flex-shrink: 0;
}
.note-mm__check {
  border: none;
  background: transparent;
  color: inherit;
  padding: 0;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
}
.note-mm__label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.note-mm__body-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.65;
  flex-shrink: 0;
}
.note-mm__fold {
  position: absolute;
  right: -12px;
  top: 50%;
  transform: translateY(-50%);
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 999px;
  border: 1px solid var(--bd-hair, rgba(128, 128, 128, 0.35));
  background: var(--bg, #fff);
  color: var(--text-2, var(--text));
  font-size: 10px;
  line-height: 16px;
  text-align: center;
  cursor: pointer;
  z-index: 3;
}
.note-mm__fold.is-collapsed {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
  font-weight: 600;
}
.note-mm__input {
  width: 100%;
  height: 22px;
  border: none;
  outline: none;
  background: transparent;
  color: inherit;
  font: inherit;
}
.note-mm__foot {
  padding: 4px 12px;
  border-top: 1px solid var(--bd-hair, rgba(128, 128, 128, 0.16));
  font-size: 11px;
  color: var(--text-3, #6b7280);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 0;
}
</style>
