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
import { isIOS } from '../lib/platform';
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
  MARKMAP_THEMES,
  type MarkmapLayoutMode,
  type MarkmapThemeId,
} from '../lib/markmap-render';
import { svgToPngBlob } from '../lib/mermaid-export';
import { copyDiagramSvgToClipboard } from '../lib/diagram-actions';

const props = defineProps<{
  tab: Tab;
}>();

const emit = defineEmits<{
  (e: 'jump-to-line', line: number): void;
}>();

const tabs = useTabsStore();
const settings = useSettingsStore();
const toasts = useToastsStore();

const isZh = computed(() => settings.language === 'zh');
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

const zoom = ref(1);
const panX = ref(40);
const panY = ref(40);
const panning = ref(false);
// #926 / #935 — Persisted dot-grid, layout mode (right/balanced/org), and theme (5 palettes).
const MINDMAP_GRID_KEY = 'solomd.mindmap.showGrid';
const NOTE_MINDMAP_LAYOUT_KEY = 'solomd.noteMindmap.layout';
const NOTE_MINDMAP_THEME_KEY = 'solomd.noteMindmap.theme';
const showGrid = ref((() => {
  try { return localStorage.getItem(MINDMAP_GRID_KEY) !== '0'; } catch { return true; }
})());
function toggleGrid(): void {
  showGrid.value = !showGrid.value;
  try { localStorage.setItem(MINDMAP_GRID_KEY, showGrid.value ? '1' : '0'); } catch { /* ignore */ }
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
    if (raw === 'default' || raw === 'ocean' || raw === 'forest' || raw === 'sunset' || raw === 'mono') return raw;
  } catch { /* ignore */ }
  return 'default';
})());
function onLayoutChange(next: MarkmapLayoutMode): void {
  layoutMode.value = next;
  try { localStorage.setItem(NOTE_MINDMAP_LAYOUT_KEY, next); } catch { /* ignore */ }
  void nextTick(() => {
    centerAndFit(true);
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
  panX.value = Math.round((cw - lw * zoom.value) / 2);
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
  if (editingPath.value !== null) commitEdit(true);
  const prev = undoStack.value.pop();
  if (prev === undefined) return;
  redoStack.value.push(props.tab.content || '');
  applyMarkdownMutation(prev, undefined, false);
}

function redo(): void {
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
  if (node.children.length === 0) return;
  const next = new Set(collapsedIds.value);
  if (next.has(node.id)) next.delete(node.id);
  else next.add(node.id);
  collapsedIds.value = next;
  void nextTick(ensureSelectionVisible);
}

function expandAll(): void {
  collapsedIds.value = new Set();
  void nextTick(() => centerAndFit(true));
}

function collapseLevel2(): void {
  const next = new Set<string>();
  const walk = (n: NoteMindmapNode, depth: number) => {
    if (depth >= 2 && n.children.length > 0) {
      next.add(n.id);
      return;
    }
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(parsed.value.root, 0);
  collapsedIds.value = next;
  void nextTick(() => {
    ensureSelectionVisible();
    centerAndFit(true);
  });
}

function addChild(): void {
  const parent = selectedNode.value;
  if (!parent) return;
  // Unfold parent if collapsed so new child is immediately visible.
  if (collapsedIds.value.has(parent.id)) {
    const next = new Set(collapsedIds.value);
    next.delete(parent.id);
    collapsedIds.value = next;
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
    if (changed) collapsedIds.value = next;
  }
  setSingleSelection(bestPath);
  scrollSelectedIntoView();
}

watch(
  () => props.tab.id,
  () => {
    undoStack.value = [];
    redoStack.value = [];
    lastSelfWrittenContent = null;
    collapsedIds.value = new Set();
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
    undoStack.value = [];
    redoStack.value = [];
    lastSelfWrittenContent = null;
    void nextTick(() => {
      ensureSelectionVisible();
      centerAndFit(true);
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
    <header class="note-mm__bar">
      <div class="note-mm__group">
        <button type="button" class="note-mm__btn" :title="labels.addChild" @click="addChild">+ {{ isZh ? '子节点' : 'Child' }}</button>
        <button type="button" class="note-mm__btn" :title="labels.addSibling" @click="addSibling">+ {{ isZh ? '同级' : 'Sibling' }}</button>
        <button type="button" class="note-mm__btn" :title="labels.rename" @click="startEdit(selectedPath)">{{ isZh ? '编辑' : 'Rename' }}</button>
        <button type="button" class="note-mm__btn" :title="labels.moveUp" :disabled="selectedPath.length === 0" @click="moveSelected(-1)">↑</button>
        <button type="button" class="note-mm__btn" :title="labels.moveDown" :disabled="selectedPath.length === 0" @click="moveSelected(1)">↓</button>
        <button type="button" class="note-mm__btn" :title="labels.promote" :disabled="selectedPath.length === 0" @click="relevelSelected(-1)">←</button>
        <button type="button" class="note-mm__btn" :title="labels.demote" :disabled="selectedPath.length === 0" @click="relevelSelected(1)">→</button>
        <button
          type="button"
          class="note-mm__btn note-mm__btn--danger"
          :title="labels.del"
          :disabled="!hasDeletableSelection"
          @click="deleteSelected"
        >{{ isZh ? '删除' : 'Del' }}</button>
        <span class="note-mm__sep" />
        <button type="button" class="note-mm__btn" :title="labels.undo" :disabled="undoStack.length === 0" @click="undo">↶</button>
        <button type="button" class="note-mm__btn" :title="labels.redo" :disabled="redoStack.length === 0" @click="redo">↷</button>
        <span class="note-mm__sep" />
        <button type="button" class="note-mm__btn" @click="collapseLevel2">{{ labels.collapseL2 }}</button>
        <button type="button" class="note-mm__btn" @click="expandAll">{{ labels.expandAll }}</button>
      </div>

      <div class="note-mm__group">
        <button type="button" class="note-mm__btn note-mm__btn--accent" @click="jumpToSelectedSource">
          {{ labels.jumpSource }}
        </button>
        <span class="note-mm__sep" />
        <select
          class="note-mm__select"
          :value="layoutMode"
          :title="isZh ? '导图布局' : 'Layout'"
          @change="onLayoutChange(($event.target as HTMLSelectElement).value as MarkmapLayoutMode)"
        >
          <option value="right">{{ isZh ? '向右布局' : 'Right' }}</option>
          <option value="balanced">{{ isZh ? '平衡布局' : 'Balanced' }}</option>
          <option value="org">{{ isZh ? '组织结构图' : 'Org Chart' }}</option>
        </select>
        <select
          class="note-mm__select"
          :value="themeId"
          :title="isZh ? '主题配色' : 'Theme'"
          @change="onThemeChange(($event.target as HTMLSelectElement).value as MarkmapThemeId)"
        >
          <option v-for="th in MARKMAP_THEMES" :key="th.id" :value="th.id">
            {{ isZh ? th.labelZh : th.labelEn }}
          </option>
        </select>
        <span class="note-mm__sep" />
        <button type="button" class="note-mm__btn" @click="zoomBy(-0.1)">−</button>
        <span class="note-mm__zoom">{{ Math.round(zoom * 100) }}%</span>
        <button type="button" class="note-mm__btn" @click="zoomBy(0.1)">+</button>
        <button type="button" class="note-mm__btn" :title="labels.fit" @click="centerAndFit(true)">{{ isZh ? '适应' : 'Fit' }}</button>
        <button type="button" class="note-mm__btn" :class="{ 'note-mm__btn--accent': showGrid }" :title="isZh ? '显示/隐藏画布网格' : 'Toggle grid'" @click="toggleGrid">{{ isZh ? '网格' : 'Grid' }}</button>
        <span class="note-mm__sep" />
        <button type="button" class="note-mm__btn" @click="copyAsImage">{{ isZh ? '复制图片' : 'Copy Image' }}</button>
        <button type="button" class="note-mm__btn" @click="exportSvg">SVG</button>
        <button type="button" class="note-mm__btn" @click="exportPng">PNG</button>
      </div>
    </header>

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
            >{{ item.hiddenCount > 0 ? `+${item.hiddenCount}` : '−' }}</button>
          </template>
        </div>
      </div>
    </div>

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
  background: var(--text-3, #6b7280);
  opacity: 0.55;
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
