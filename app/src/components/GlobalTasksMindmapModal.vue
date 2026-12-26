<script setup lang="ts">
/**
 * #917 — Global Tasks Mindmap modal.
 * Displays workspace tasks as an interactive markmap-style SVG mindmap:
 *   Root ("全局任务") -> Note Filename -> H1–H3 headings -> Tasks -> Subtasks
 * Supports Balanced & Right-only layouts, zoom/pan/fit, branch folding, and
 * click-to-jump directly to the task line in its note.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import {
  layoutTaskMindmap,
  type LaidOutTaskNode,
  type TaskMindmapLayoutMode,
  type TaskMindmapNode,
} from '../lib/tasks-mindmap';
import {
  contrastTextForHex,
  isValidMarkmapThemeId,
  markmapThemeById,
  type MarkmapThemeId,
} from '../lib/markmap-render';
import {
  collectCollapsedIdsForLevel,
  isMindmapZh,
  readMindmapShowGrid,
  writeMindmapShowGrid,
  type MindmapFoldLevel,
} from '../lib/mindmap-toolbar';
import MindmapToolbar from './MindmapToolbar.vue';
import MindmapFoldPreview, { type MindmapFoldPreviewItem } from './MindmapFoldPreview.vue';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { copyDiagramSvgToClipboard } from '../lib/diagram-actions';
import { svgToPngBlob } from '../lib/mermaid-export';
import { themeFamily } from '../lib/themes';
import { isIOS } from '../lib/platform';

const props = defineProps<{
  open: boolean;
  loading: boolean;
  tree: TaskMindmapNode | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'jump', target: { path: string; line?: number }): void;
}>();

const settings = useSettingsStore();
const toasts = useToastsStore();
const isZh = computed(() => isMindmapZh(settings.language));

const showGrid = ref(readMindmapShowGrid());
function setShowGrid(next: boolean) {
  showGrid.value = next;
  writeMindmapShowGrid(next);
}
const svgRef = ref<SVGSVGElement | null>(null);

function buildExportSvgClone(): { clone: SVGSVGElement; bg: string } | null {
  const svg = svgRef.value;
  const l = layout.value;
  if (!svg || !l) return null;
  const isDark = themeFamily(settings.theme) === 'dark';
  const fg = isDark ? '#e5e7eb' : '#1f2937';
  const bg = isDark ? '#1e1e1e' : '#ffffff';
  // Clone the SVG with explicit tight viewBox + concrete inline styles so
  // XMLSerializer -> <img> rasterization never loses scoped CSS or CSS vars.
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('viewBox', `${l.minX} ${l.minY} ${l.width} ${l.height}`);
  clone.setAttribute('width', String(Math.ceil(l.width)));
  clone.setAttribute('height', String(Math.ceil(l.height)));
  clone.style.background = bg;
  const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  styleEl.textContent = [
    `.tm-node__label { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 12.5px; fill: ${fg}; }`,
    `.tm-node__label.is-root { font-size: 14px; font-weight: 600; fill: ${fg}; }`,
    `.tm-node__label.is-done { text-decoration: line-through; opacity: 0.65; }`,
    `.tm-node__check { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px; }`,
    `.tm-node__fold-count { font-family: system-ui, sans-serif; font-size: 9px; font-weight: 700; fill: #ffffff; }`,
  ].join('\n');
  clone.insertBefore(styleEl, clone.firstChild);
  clone.querySelectorAll('rect[fill="var(--bg)"], circle[fill="var(--bg)"]').forEach((el) => el.setAttribute('fill', bg));
  const g = clone.querySelector('g');
  if (g) g.removeAttribute('transform');
  return { clone, bg };
}

async function copyAsImage() {
  const built = buildExportSvgClone();
  if (!built) return;
  try {
    const ok = await copyDiagramSvgToClipboard(built.clone, isZh.value);
    if (ok) {
      toasts.success(isZh.value ? '已复制全局任务思维导图到剪贴板' : 'Copied tasks mindmap image to clipboard');
    } else {
      toasts.error(isZh.value ? '复制图片失败' : 'Failed to copy image');
    }
  } catch (err) {
    toasts.error(String(err));
  }
}

async function exportSvg() {
  const built = buildExportSvgClone();
  if (!built) return;
  try {
    const svgText = new XMLSerializer().serializeToString(built.clone);
    const defaultName = 'tasks-mindmap.svg';
    if (isIOS()) {
      await navigator.clipboard?.writeText(svgText);
      toasts.success(isZh.value ? 'SVG 已复制到剪贴板' : 'SVG copied to clipboard');
      return;
    }
    const target = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: 'SVG Image', extensions: ['svg'] }],
    });
    if (!target) return;
    await invoke('write_file', { path: target, content: svgText, encoding: 'UTF-8' });
    toasts.success(isZh.value ? '已导出任务思维导图 SVG' : 'Exported tasks mindmap SVG');
  } catch (err) {
    toasts.error(String(err));
  }
}

async function exportPng() {
  const built = buildExportSvgClone();
  if (!built) return;
  try {
    const blob = await svgToPngBlob(built.clone, { scale: 2, background: built.bg });
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const defaultName = 'tasks-mindmap.png';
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
    toasts.success(isZh.value ? '已导出任务思维导图 PNG' : 'Exported tasks mindmap PNG');
  } catch (err) {
    toasts.error(String(err));
  }
}

const LAYOUT_KEY = 'solomd.tasksMindmap.layout';
const THEME_KEY = 'solomd.tasksMindmap.theme';
function loadLayoutMode(): TaskMindmapLayoutMode {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (raw === 'balanced' || raw === 'right' || raw === 'org') return raw;
  } catch {
    /* ignore */
  }
  return 'balanced';
}
function loadThemeId(): MarkmapThemeId {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (isValidMarkmapThemeId(raw)) return raw;
  } catch {
    /* ignore */
  }
  return 'default';
}

const layoutMode = ref<TaskMindmapLayoutMode>(loadLayoutMode());
const themeId = ref<MarkmapThemeId>(loadThemeId());
const activeTheme = computed(() => markmapThemeById(themeId.value));
const collapsed = ref<Set<string>>(new Set());
const activeFoldLevel = ref<MindmapFoldLevel>(null);
const stageRef = ref<HTMLElement | null>(null);
const maximized = ref(false);
const DEFAULT_SCALE = 1.1;
const scale = ref(DEFAULT_SCALE);
const panX = ref(0);
const panY = ref(0);

const taskNodeById = computed<Map<string, TaskMindmapNode>>(() => {
  const map = new Map<string, TaskMindmapNode>();
  const walk = (n: TaskMindmapNode | null) => {
    if (!n) return;
    map.set(n.id, n);
    for (const c of n.children) walk(c);
  };
  walk(props.tree);
  return map;
});

const foldPreview = ref<{
  open: boolean;
  anchorX: number;
  anchorY: number;
  nodeId: string;
  title: string;
  totalHidden: number;
  items: MindmapFoldPreviewItem[];
}>({ open: false, anchorX: 0, anchorY: 0, nodeId: '', title: '', totalHidden: 0, items: [] });
let foldPreviewHideTimer: ReturnType<typeof setTimeout> | null = null;

function clearFoldPreviewTimer() {
  if (foldPreviewHideTimer !== null) {
    clearTimeout(foldPreviewHideTimer);
    foldPreviewHideTimer = null;
  }
}

function hideFoldPreviewImmediate() {
  clearFoldPreviewTimer();
  foldPreview.value = { open: false, anchorX: 0, anchorY: 0, nodeId: '', title: '', totalHidden: 0, items: [] };
}

function scheduleHideFoldPreview() {
  clearFoldPreviewTimer();
  foldPreviewHideTimer = setTimeout(() => {
    foldPreviewHideTimer = null;
    foldPreview.value = { ...foldPreview.value, open: false };
  }, 180);
}

function countTaskSubtree(n: TaskMindmapNode): number {
  let total = 0;
  for (const c of n.children) total += 1 + countTaskSubtree(c);
  return total;
}

function onFoldBadgeEnter(node: LaidOutTaskNode, ev: MouseEvent) {
  if (!node.collapsed) return;
  const raw = taskNodeById.value.get(node.id);
  if (!raw || raw.children.length === 0) return;
  clearFoldPreviewTimer();
  const rect = (ev.currentTarget as Element | null)?.getBoundingClientRect();
  foldPreview.value = {
    open: true,
    anchorX: rect ? rect.right : ev.clientX,
    anchorY: rect ? rect.top + rect.height / 2 : ev.clientY,
    nodeId: raw.id,
    title: raw.label,
    totalHidden: countTaskSubtree(raw),
    items: raw.children.map((c) => ({
      id: c.id,
      label: c.label,
      childCount: countTaskSubtree(c),
      done: c.kind === 'task' ? Boolean(c.done) : null,
      color: node.color,
    })),
  };
}

function expandPreviewedTaskNode() {
  const id = foldPreview.value.nodeId;
  hideFoldPreviewImmediate();
  if (id && collapsed.value.has(id)) {
    toggleFold(id);
  }
}

function onSelectPreviewTaskItem(item: MindmapFoldPreviewItem) {
  hideFoldPreviewImmediate();
  const target = taskNodeById.value.get(item.id);
  if (target?.path) {
    emit('jump', { path: target.path, line: target.line });
  }
}

function setLayoutMode(mode: TaskMindmapLayoutMode) {
  hideFoldPreviewImmediate();
  layoutMode.value = mode;
  try {
    localStorage.setItem(LAYOUT_KEY, mode);
  } catch {
    /* ignore */
  }
  void nextTick(() => resetToDefaultZoom());
}

function setThemeId(next: MarkmapThemeId) {
  themeId.value = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* ignore */
  }
}

function onHeaderDblClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (target?.closest('button, select, input, label')) return;
  toggleMaximized();
}

function toggleMaximized() {
  hideFoldPreviewImmediate();
  maximized.value = !maximized.value;
  void nextTick(() => resetToDefaultZoom());
}

const layout = computed(() => {
  if (!props.tree) return null;
  return layoutTaskMindmap(props.tree, layoutMode.value, collapsed.value, themeId.value);
});

/** Center the root node while preserving the user's current zoom scale (#952). */
function centerAtCurrentScale() {
  const stage = stageRef.value;
  if (!stage) return;
  const sw = stage.clientWidth || 960;
  const sh = stage.clientHeight || 600;
  if (layoutMode.value === 'right') {
    panX.value = Math.round(Math.min(180, sw * 0.16));
    panY.value = Math.round(sh / 2);
  } else if (layoutMode.value === 'org') {
    panX.value = Math.round(sw / 2);
    panY.value = Math.round(Math.min(110, sh * 0.16));
  } else {
    panX.value = Math.round(sw / 2);
    panY.value = Math.round(sh / 2);
  }
}

/** #923 — Default 110% zoom centered cleanly on the root node so text is immediately readable. */
function resetToDefaultZoom() {
  hideFoldPreviewImmediate();
  scale.value = DEFAULT_SCALE;
  centerAtCurrentScale();
}

function fitToView() {
  hideFoldPreviewImmediate();
  const l = layout.value;
  const stage = stageRef.value;
  if (!l || !stage) return;
  const sw = stage.clientWidth || 960;
  const sh = stage.clientHeight || 600;
  const nextScale = Math.min(1.2, Math.max(0.25, Math.min(sw / l.width, sh / l.height) * 0.92));
  scale.value = nextScale;
  const centerX = (l.minX + l.maxX) / 2;
  const centerY = (l.minY + l.maxY) / 2;
  panX.value = sw / 2 - centerX * nextScale;
  panY.value = sh / 2 - centerY * nextScale;
}

function zoomBy(factor: number) {
  hideFoldPreviewImmediate();
  const stage = stageRef.value;
  const prev = scale.value;
  const next = Math.min(2.5, Math.max(0.2, prev * factor));
  if (!stage) {
    scale.value = next;
    return;
  }
  const cx = stage.clientWidth / 2;
  const cy = stage.clientHeight / 2;
  panX.value = cx - ((cx - panX.value) * next) / prev;
  panY.value = cy - ((cy - panY.value) * next) / prev;
  scale.value = next;
}

function toggleFold(id: string) {
  hideFoldPreviewImmediate();
  const next = new Set(collapsed.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsed.value = next;
  activeFoldLevel.value = next.size === 0 ? null : activeFoldLevel.value;
}

// #952 / #953 — Fold to any depth (1–5 or null = All) while keeping current zoom.
function foldToLevel(level: MindmapFoldLevel) {
  hideFoldPreviewImmediate();
  activeFoldLevel.value = level;
  collapsed.value = props.tree
    ? collectCollapsedIdsForLevel(props.tree, level, (n) => n.id)
    : new Set();
  void nextTick(() => centerAtCurrentScale());
}

// #950 — Align wheel interaction with NoteMindmapView & MindmapEditorOverlay:
// plain wheel pans vertically/2D, Shift+wheel pans horizontally, Ctrl/Cmd+wheel zooms.
function onWheel(e: WheelEvent) {
  e.preventDefault();
  hideFoldPreviewImmediate();
  if (e.ctrlKey || e.metaKey) {
    const stage = stageRef.value;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const prev = scale.value;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const next = Math.min(2.5, Math.max(0.2, prev * factor));
    panX.value = mx - ((mx - panX.value) * next) / prev;
    panY.value = my - ((my - panY.value) * next) / prev;
    scale.value = next;
    return;
  }
  if (e.shiftKey) {
    panX.value -= Math.round(e.deltaX || e.deltaY);
    return;
  }
  panX.value -= Math.round(e.deltaX);
  panY.value -= Math.round(e.deltaY);
}

let panning = false;
let panMoved = false;
let panPointerId: number | null = null;
let panStartX = 0;
let panStartY = 0;
let panOrigX = 0;
let panOrigY = 0;

function onStagePointerDown(e: PointerEvent) {
  hideFoldPreviewImmediate();
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('[data-fold-btn]')) return;
  e.preventDefault();
  panning = true;
  panMoved = false;
  panPointerId = e.pointerId;
  panStartX = e.clientX;
  panStartY = e.clientY;
  panOrigX = panX.value;
  panOrigY = panY.value;
  window.addEventListener('pointermove', onStagePointerMove);
  window.addEventListener('pointerup', stopPan);
  window.addEventListener('pointercancel', stopPan);
  window.addEventListener('blur', stopPan);
}

function onStagePointerMove(e: PointerEvent) {
  if (!panning) return;
  // macOS WKWebView trackpad guard: abort stuck pan if primary button is no longer held.
  if ((e.buttons & 1) === 0) {
    stopPan();
    return;
  }
  const dx = e.clientX - panStartX;
  const dy = e.clientY - panStartY;
  if (!panMoved) {
    if (Math.hypot(dx, dy) < 8) return;
    panMoved = true;
    // Defer pointer capture until dragging actually starts so plain clicks on
    // child task nodes are never retargeted away from `@click="onNodeClick"`.
    if (panPointerId !== null) {
      try {
        stageRef.value?.setPointerCapture(panPointerId);
      } catch {
        /* ignore */
      }
    }
  }
  panX.value = panOrigX + dx;
  panY.value = panOrigY + dy;
}

function stopPan() {
  if (!panning) return;
  panning = false;
  if (panPointerId !== null) {
    try {
      stageRef.value?.releasePointerCapture(panPointerId);
    } catch {
      /* ignore */
    }
    panPointerId = null;
  }
  window.removeEventListener('pointermove', onStagePointerMove);
  window.removeEventListener('pointerup', stopPan);
  window.removeEventListener('pointercancel', stopPan);
  window.removeEventListener('blur', stopPan);
}

function onNodeClick(node: LaidOutTaskNode) {
  if (panMoved) return;
  if (node.path) {
    emit('jump', { path: node.path, line: node.line });
  }
}

function truncateLabel(node: LaidOutTaskNode): string {
  const fontSize = node.depth === 0 ? 14 : 12.5;
  const pad = node.kind === 'task' ? 38 : 24;
  const maxUnits = Math.max(6, (node.width - pad) / fontSize);
  let units = 0;
  let out = '';
  for (const ch of node.label) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = cp > 0x2e7f ? 1.05 : 0.58;
    if (units + w > maxUnits) {
      return `${out.slice(0, Math.max(1, out.length - 1))}…`;
    }
    units += w;
    out += ch;
  }
  return out;
}

function onKeydown(e: KeyboardEvent) {
  if (!props.open || e.defaultPrevented) return;
  if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

watch(
  [() => props.open, () => props.tree],
  ([isOpen, tree]) => {
    hideFoldPreviewImmediate();
    if (isOpen) showGrid.value = readMindmapShowGrid();
    if (isOpen && tree) {
      collapsed.value = new Set();
      activeFoldLevel.value = null;
      void nextTick(() => resetToDefaultZoom());
    }
  },
);

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  hideFoldPreviewImmediate();
  stopPan();
  document.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="tm-modal__mask" :class="{ 'is-maximized': maximized }">
      <div class="tm-modal" :class="{ 'is-maximized': maximized }" role="dialog" :aria-label="isZh ? '全局任务思维导图' : 'Global Tasks Mindmap'">
        <MindmapToolbar
          :is-zh="isZh"
          :title="isZh ? '全局任务思维导图' : 'Global Tasks Mindmap'"
          :editable="false"
          :fold-level="activeFoldLevel"
          :layout-mode="layoutMode"
          :theme-id="themeId"
          :zoom="scale"
          :zoom-reset-title="isZh ? '重置为 110%' : 'Reset to 110%'"
          :show-grid="showGrid"
          @fold-level="foldToLevel"
          @update:layout-mode="setLayoutMode"
          @update:theme-id="setThemeId"
          @zoom-out="zoomBy(1 / 1.2)"
          @zoom-reset="resetToDefaultZoom"
          @zoom-in="zoomBy(1.2)"
          @fit="fitToView"
          @update:show-grid="setShowGrid"
          @copy-image="copyAsImage"
          @export-svg="exportSvg"
          @export-png="exportPng"
          @header-dblclick="onHeaderDblClick"
        >
          <template #window-actions>
            <button
              type="button"
              class="tm-modal__btn"
              :title="maximized ? (isZh ? '还原窗口' : 'Restore') : (isZh ? '最大化' : 'Maximize')"
              @click="toggleMaximized"
            >
              {{ maximized ? '❐' : '⛶' }}
            </button>
            <button type="button" class="tm-modal__close" :aria-label="isZh ? '关闭' : 'Close'" @click="emit('close')">×</button>
          </template>
        </MindmapToolbar>

        <div
          ref="stageRef"
          class="tm-modal__stage"
          :class="{ 'is-grid': showGrid }"
          @wheel="onWheel"
          @pointerdown="onStagePointerDown"
        >
          <div v-if="loading" class="tm-modal__empty">
            {{ isZh ? '正在构建全局任务思维导图…' : 'Building global tasks mindmap…' }}
          </div>
          <div v-else-if="!layout || !tree || tree.children.length === 0" class="tm-modal__empty">
            {{ isZh ? '当前筛选条件下没有可显示的任务' : 'No matching tasks to display' }}
          </div>
          <svg v-else ref="svgRef" class="tm-modal__svg">
            <g :transform="`translate(${panX}, ${panY}) scale(${scale})`">
              <path
                v-for="edge in layout.edges"
                :key="edge.id"
                :d="edge.d"
                fill="none"
                :stroke="edge.color"
                stroke-width="2"
                stroke-opacity="0.82"
              />
              <g
                v-for="node in layout.nodes"
                :key="node.id"
                class="tm-node"
                :class="[`tm-node--${node.kind}`, { 'is-done': node.done, 'is-clickable': !!node.path, 'is-solid': activeTheme.solid }]"
                :transform="`translate(${node.x}, ${node.y})`"
                @click="onNodeClick(node)"
              >
                <!-- #950 — Card-styled nodes matching NoteMindmapView & MindmapEditorOverlay -->
                <rect
                  :width="node.width"
                  :height="node.height"
                  :rx="node.kind === 'root' ? 9 : 7"
                  :ry="node.kind === 'root' ? 9 : 7"
                  fill="var(--bg)"
                />
                <rect
                  class="tm-node__card"
                  :width="node.width"
                  :height="node.height"
                  :rx="node.kind === 'root' ? 9 : 7"
                  :ry="node.kind === 'root' ? 9 : 7"
                  :fill="node.color"
                  :fill-opacity="activeTheme.solid ? 1 : (node.kind === 'root' ? 0.18 : 0.11)"
                  :stroke="node.color"
                  :stroke-width="node.kind === 'root' ? 1.8 : 1.5"
                />

                <text
                  v-if="node.kind === 'task'"
                  :x="10"
                  :y="node.height / 2 + 4"
                  class="tm-node__check"
                  :style="activeTheme.solid ? { fill: contrastTextForHex(node.color) } : undefined"
                  :fill="activeTheme.solid ? contrastTextForHex(node.color) : (node.done ? '#10b981' : node.color)"
                >
                  {{ node.done ? '☑' : '☐' }}
                </text>

                <text
                  :x="node.kind === 'root' ? node.width / 2 : node.kind === 'task' ? 28 : 10"
                  :y="node.height / 2 + 4"
                  :text-anchor="node.kind === 'root' ? 'middle' : 'start'"
                  class="tm-node__label"
                  :class="{ 'is-root': node.kind === 'root', 'is-done': node.done }"
                  :style="activeTheme.solid ? { fill: contrastTextForHex(node.color) } : undefined"
                >
                  {{ truncateLabel(node) }}
                </text>

                <g
                  v-if="node.hasChildren && node.kind !== 'root'"
                  data-fold-btn
                  class="tm-node__fold"
                  :transform="node.side === 0 ? `translate(${node.width / 2}, ${node.height})` : `translate(${node.side === 1 ? node.width : 0}, ${node.height / 2})`"
                  @click.stop="toggleFold(node.id)"
                  @mouseenter="onFoldBadgeEnter(node, $event)"
                  @mouseleave="scheduleHideFoldPreview"
                >
                  <circle
                    r="6"
                    :fill="node.collapsed ? node.color : 'var(--bg)'"
                    :stroke="node.color"
                    stroke-width="1.8"
                  />
                  <text
                    v-if="node.collapsed"
                    y="3"
                    text-anchor="middle"
                    class="tm-node__fold-count"
                    :style="{ fill: contrastTextForHex(node.color) }"
                  >
                    {{ node.childCount }}
                  </text>
                </g>
              </g>
            </g>
          </svg>
        </div>

        <footer class="tm-modal__foot">
          {{ isZh ? '点击任务节点可跳转至笔记对应行 · 滚轮平移 · Shift+滚轮横向平移 · Ctrl+滚轮缩放 · 拖拽平移' : 'Click a node to jump to its note · Scroll to pan · Shift+Scroll horizontal · Ctrl+Scroll zoom · Drag to pan' }}
        </footer>
      </div>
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
      @expand="expandPreviewedTaskNode"
      @select-item="onSelectPreviewTaskItem"
    />
  </Teleport>
</template>

<style scoped>
.tm-modal__mask {
  position: fixed;
  inset: 0;
  z-index: 2200;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.tm-modal__mask.is-maximized {
  padding: 0;
}
.tm-modal {
  width: min(1320px, 94vw);
  height: min(840px, 90vh);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.42);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.tm-modal.is-maximized {
  width: 100vw;
  height: 100vh;
  border-radius: 0;
  border: none;
}
.tm-modal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  flex-wrap: wrap;
}
.tm-modal__title-wrap {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.tm-modal__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--fg, var(--text));
}
.tm-modal__hint {
  font-size: 11.5px;
  color: var(--fg-muted, var(--text-faint));
}
.tm-modal__controls {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tm-modal__seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-soft, var(--fill-1));
}
.tm-modal__seg-btn {
  border: none;
  background: transparent;
  color: var(--fg-muted, var(--text-faint));
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 5px;
  cursor: pointer;
}
.tm-modal__seg-btn.is-active {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.tm-modal__btn {
  border: 1px solid var(--border);
  background: var(--bg-soft, var(--fill-1));
  color: var(--fg, var(--text));
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
}
.tm-modal__select {
  border: 1px solid var(--border);
  background: var(--bg-soft, var(--fill-1));
  color: var(--fg, var(--text));
  font-size: 12px;
  padding: 3px 6px;
  border-radius: 6px;
  cursor: pointer;
}
.tm-modal__btn:hover,
.tm-modal__btn.is-active {
  border-color: var(--accent);
  color: var(--accent);
}
.tm-modal__close {
  border: none;
  background: transparent;
  color: var(--fg-muted, var(--text-faint));
  font-size: 20px;
  line-height: 1;
  padding: 0 6px;
  cursor: pointer;
}
.tm-modal__close:hover {
  color: var(--fg, var(--text));
}
.tm-modal__stage {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
  user-select: none;
  background: var(--bg);
}
.tm-modal__stage.is-grid {
  background:
    radial-gradient(circle, color-mix(in srgb, var(--text, #888) 12%, transparent) 1px, transparent 1px) 0 0 / 20px 20px,
    var(--bg);
}
.tm-modal__stage:active {
  cursor: grabbing;
}
.tm-modal__empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg-muted, var(--text-faint));
  font-size: 13px;
}
.tm-modal__svg {
  width: 100%;
  height: 100%;
  display: block;
  user-select: none;
}
.tm-node.is-clickable {
  cursor: pointer;
}
.tm-node__card {
  transition: fill-opacity 0.12s ease, stroke-width 0.12s ease, filter 0.12s ease;
}
.tm-node.is-clickable:not(.is-solid):hover .tm-node__card {
  fill-opacity: 0.22;
  stroke-width: 2;
}
.tm-node.is-clickable.is-solid:hover .tm-node__card {
  filter: brightness(1.08);
  stroke-width: 2;
}
.tm-modal__foot {
  flex: 0 0 auto;
  padding: 5px 14px;
  font-size: 11px;
  color: var(--text-muted, var(--text-faint));
  border-top: 1px solid var(--border);
  background: var(--bg-elev);
}
.tm-node__check {
  font-size: 13px;
}
.tm-node__label {
  font-size: 12.5px;
  fill: var(--fg, var(--text));
}
.tm-node__label.is-root {
  font-size: 14px;
  font-weight: 600;
  fill: var(--fg, var(--text));
}
.tm-node__label.is-done {
  text-decoration: line-through;
  opacity: 0.65;
}
.tm-node__fold {
  cursor: pointer;
}
.tm-node__fold-count {
  font-size: 9px;
  font-weight: 700;
  fill: #fff;
}
</style>
