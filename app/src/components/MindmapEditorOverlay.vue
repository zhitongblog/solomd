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
import { useSettingsStore } from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import {
  layoutMarkmapTree,
  type MarkmapLayoutNode,
  type MarkmapNode,
} from '../lib/markmap-render';
import {
  addMarkmapChild,
  addMarkmapSibling,
  cleanMarkmapLabel,
  findMarkmapFences,
  getMarkmapNode,
  markmapPathKey,
  moveMarkmapSibling,
  navigateMarkmapSelection,
  parseMarkmapTree,
  removeMarkmapNode,
  replaceMarkmapFence,
  serializeMarkmapTree,
  updateMarkmapLabel,
  type MindmapPath,
} from '../lib/mindmap-edit';

const settings = useSettingsStore();
const tabs = useTabsStore();

const isZh = computed(() => (settings.language || '').toLowerCase().startsWith('zh'));
const labels = computed(() =>
  isZh.value
    ? {
        title: '思维导图编辑器',
        addChild: '添加子主题',
        addSibling: '添加同级主题',
        rename: '重命名',
        remove: '删除主题',
        moveUp: '上移 (Alt+↑)',
        moveDown: '下移 (Alt+↓)',
        zoomIn: '放大',
        zoomOut: '缩小',
        zoomReset: '重置缩放',
        done: '完成',
        newTopic: '新主题',
        untitled: '未命名主题',
        hint: 'Tab 添加子主题 · Enter 添加同级 · F2 或双击重命名 · Delete 删除 · 方向键切换 · Alt+↑/↓ 排序 · Esc 关闭',
      }
    : {
        title: 'Mindmap Editor',
        addChild: 'Add child',
        addSibling: 'Add sibling',
        rename: 'Rename',
        remove: 'Delete',
        moveUp: 'Move up (Alt+↑)',
        moveDown: 'Move down (Alt+↓)',
        zoomIn: 'Zoom in',
        zoomOut: 'Zoom out',
        zoomReset: 'Reset zoom',
        done: 'Done',
        newTopic: 'New topic',
        untitled: 'Untitled',
        hint: 'Tab add child · Enter add sibling · F2 or double-click rename · Delete remove · Arrows navigate · Alt+↑/↓ reorder · Esc close',
      },
);

const open = ref(false);
const tree = ref<MarkmapNode>({ label: 'Mindmap', children: [] });
const selectedPath = ref<MindmapPath>([]);
const editingPath = ref<MindmapPath | null>(null);
const editLabel = ref('');
const zoom = ref(1);
const panning = ref(false);
const canvasRef = ref<HTMLDivElement | null>(null);

let current: { tabId: string; fenceIndex?: number; lastBody: string } | null = null;

const layout = computed(() => layoutMarkmapTree(tree.value));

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
    const x1 = n.x + n.width;
    const y1 = Math.round(n.y + n.height / 2);
    for (const c of n.children) {
      const x2 = c.x;
      const y2 = Math.round(c.y + c.height / 2);
      const cx = Math.round((x1 + x2) / 2);
      out.push({
        d: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
        color: c.color,
      });
      walk(c);
    }
  };
  walk(layout.value.root);
  return out;
});

function isSelected(path: MindmapPath): boolean {
  return markmapPathKey(path) === markmapPathKey(selectedPath.value);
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
  transform: `scale(${zoom.value})`,
  transformOrigin: '0 0',
}));
const sizerStyle = computed(() => ({
  width: `${Math.round(layout.value.width * zoom.value)}px`,
  height: `${Math.round(layout.value.height * zoom.value)}px`,
}));

function commitTree(nextTree: MarkmapNode): void {
  tree.value = nextTree;
  if (!current) return;
  const nextBody = serializeMarkmapTree(nextTree, labels.value.untitled);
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
  const node = getMarkmapNode(tree.value, path);
  if (!node) return;
  selectedPath.value = [...path];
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

function selectNode(path: MindmapPath): void {
  if (editingPath.value !== null) commitEdit(true);
  selectedPath.value = [...path];
}

function addChild(): void {
  const { tree: next, path } = addMarkmapChild(
    tree.value,
    selectedPath.value,
    labels.value.newTopic,
  );
  commitTree(next);
  selectedPath.value = path;
  startEdit(path);
}

function addSibling(): void {
  if (selectedPath.value.length === 0) {
    addChild();
    return;
  }
  const res = addMarkmapSibling(tree.value, selectedPath.value, labels.value.newTopic);
  if (!res) return;
  commitTree(res.tree);
  selectedPath.value = res.path;
  startEdit(res.path);
}

function deleteSelected(): void {
  const res = removeMarkmapNode(tree.value, selectedPath.value);
  if (!res) return;
  commitTree(res.tree);
  selectedPath.value = res.nextPath;
  scrollSelectedIntoView();
}

function moveSelected(delta: number): void {
  const res = moveMarkmapSibling(tree.value, selectedPath.value, delta);
  if (!res) return;
  commitTree(res.tree);
  selectedPath.value = res.path;
  scrollSelectedIntoView();
}

function renameSelected(): void {
  startEdit(selectedPath.value);
}

function scrollSelectedIntoView(): void {
  void nextTick(() => {
    const el = canvasRef.value?.querySelector<HTMLElement>(
      `[data-mm-key="${markmapPathKey(selectedPath.value)}"]`,
    );
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

function zoomBy(delta: number): void {
  zoom.value = Math.min(2, Math.max(0.4, Math.round((zoom.value + delta) * 10) / 10));
}
function resetZoom(): void {
  zoom.value = 1;
}

function onKeydown(e: KeyboardEvent): void {
  if (!open.value) return;
  if (editingPath.value !== null) return; // the label input handles its own keys
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
    return;
  }
  const handled = (fn: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    fn();
  };
  switch (e.key) {
    case 'Escape':
      handled(close);
      return;
    case 'Tab':
      handled(addChild);
      return;
    case 'Enter':
      handled(addSibling);
      return;
    case 'Delete':
      handled(deleteSelected);
      return;
    case 'F2':
      handled(renameSelected);
      return;
    case 'ArrowLeft':
      handled(() => {
        selectedPath.value = navigateMarkmapSelection(tree.value, selectedPath.value, 'left');
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowRight':
      handled(() => {
        selectedPath.value = navigateMarkmapSelection(tree.value, selectedPath.value, 'right');
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowUp':
      handled(() => {
        if (e.altKey) {
          moveSelected(-1);
          return;
        }
        selectedPath.value = navigateMarkmapSelection(tree.value, selectedPath.value, 'up');
        scrollSelectedIntoView();
      });
      return;
    case 'ArrowDown':
      handled(() => {
        if (e.altKey) {
          moveSelected(1);
          return;
        }
        selectedPath.value = navigateMarkmapSelection(tree.value, selectedPath.value, 'down');
        scrollSelectedIntoView();
      });
      return;
  }
}

// Drag empty canvas to pan.
let pan: { x: number; y: number; sl: number; st: number } | null = null;
function onPanMove(e: MouseEvent): void {
  if (!pan || !canvasRef.value) return;
  canvasRef.value.scrollLeft = pan.sl - (e.clientX - pan.x);
  canvasRef.value.scrollTop = pan.st - (e.clientY - pan.y);
}
function onPanEnd(): void {
  pan = null;
  panning.value = false;
  window.removeEventListener('mousemove', onPanMove);
  window.removeEventListener('mouseup', onPanEnd);
}
function onCanvasMouseDown(e: MouseEvent): void {
  if (e.button !== 0) return;
  if ((e.target as HTMLElement | null)?.closest?.('.mm-node')) return;
  const el = canvasRef.value;
  if (!el) return;
  pan = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
  panning.value = true;
  window.addEventListener('mousemove', onPanMove);
  window.addEventListener('mouseup', onPanEnd);
  e.preventDefault();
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
  tree.value = parseMarkmapTree(fresh);
  selectedPath.value = [];
  editingPath.value = null;
  editLabel.value = '';
  zoom.value = 1;
  open.value = true;
}

function close(): void {
  if (editingPath.value !== null) commitEdit(true);
  open.value = false;
  editingPath.value = null;
  current = null;
  onPanEnd();
}

onMounted(() => {
  window.addEventListener(MINDMAP_OPEN_EVENT, onOpen);
  window.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  window.removeEventListener(MINDMAP_OPEN_EVENT, onOpen);
  window.removeEventListener('keydown', onKeydown, true);
  onPanEnd();
});
</script>

<template>
  <div v-if="open" class="mm-overlay" data-mindmap-overlay>
    <div class="mm-overlay__bar" data-tauri-drag-region>
      <span class="mm-overlay__title" data-tauri-drag-region>{{ labels.title }}</span>
      <div class="mm-overlay__tools">
        <button type="button" class="mm-overlay__btn" data-mm-action="add-child" :title="labels.addChild" @click="addChild">
          ＋ {{ labels.addChild }}
        </button>
        <button type="button" class="mm-overlay__btn" data-mm-action="add-sibling" :title="labels.addSibling" @click="addSibling">
          ＋ {{ labels.addSibling }}
        </button>
        <button type="button" class="mm-overlay__btn" data-mm-action="rename" :title="labels.rename" @click="renameSelected">
          {{ labels.rename }}
        </button>
        <button
          type="button"
          class="mm-overlay__btn"
          data-mm-action="delete"
          :title="labels.remove"
          :disabled="selectedPath.length === 0"
          @click="deleteSelected"
        >
          {{ labels.remove }}
        </button>
        <span class="mm-overlay__sep" />
        <button type="button" class="mm-overlay__btn" :title="labels.moveUp" :disabled="selectedPath.length === 0" @click="moveSelected(-1)">↑</button>
        <button type="button" class="mm-overlay__btn" :title="labels.moveDown" :disabled="selectedPath.length === 0" @click="moveSelected(1)">↓</button>
        <span class="mm-overlay__sep" />
        <button type="button" class="mm-overlay__btn" :title="labels.zoomOut" @click="zoomBy(-0.1)">−</button>
        <span class="mm-overlay__zoom">{{ Math.round(zoom * 100) }}%</span>
        <button type="button" class="mm-overlay__btn" :title="labels.zoomIn" @click="zoomBy(0.1)">＋</button>
        <button type="button" class="mm-overlay__btn" :title="labels.zoomReset" @click="resetZoom">{{ labels.zoomReset }}</button>
      </div>
      <button type="button" class="mm-overlay__done" :title="`${labels.done} (Esc)`" @click="close">
        {{ labels.done }}
      </button>
    </div>

    <div
      ref="canvasRef"
      class="mm-overlay__canvas"
      :class="{ 'mm-overlay__canvas--panning': panning }"
      @mousedown="onCanvasMouseDown"
    >
      <div class="mm-overlay__sizer" :style="sizerStyle">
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
            @click.stop="selectNode(item.path)"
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
          </div>
        </div>
      </div>
    </div>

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
  color: #fff;
  font-weight: 600;
}
.mm-overlay__done:hover {
  color: #fff;
  opacity: 0.92;
}
.mm-overlay__sep {
  width: 1px;
  height: 18px;
  margin: 0 3px;
  background: var(--border);
  flex: 0 0 auto;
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
  overflow: auto;
  cursor: grab;
  background:
    radial-gradient(circle, color-mix(in srgb, var(--text, #888) 12%, transparent) 1px, transparent 1px)
      0 0 / 20px 20px,
    var(--bg);
}
.mm-overlay__canvas--panning {
  cursor: grabbing;
}
.mm-overlay__sizer {
  position: relative;
  margin: 24px;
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
