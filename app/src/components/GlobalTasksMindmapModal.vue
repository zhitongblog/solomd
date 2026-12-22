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
import { MARKMAP_THEMES, type MarkmapThemeId } from '../lib/markmap-render';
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
const isZh = computed(() => settings.language?.startsWith('zh') ?? true);

const MINDMAP_GRID_KEY = 'solomd.mindmap.showGrid';
function readShowGrid(): boolean {
  try { return localStorage.getItem(MINDMAP_GRID_KEY) !== '0'; } catch { return true; }
}
const showGrid = ref(readShowGrid());
function toggleGrid() {
  showGrid.value = !showGrid.value;
  try { localStorage.setItem(MINDMAP_GRID_KEY, showGrid.value ? '1' : '0'); } catch { /* ignore */ }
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
    `.tm-node__bg { fill: transparent; }`,
    `.tm-node__label { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 12.5px; fill: ${fg}; }`,
    `.tm-node__label.is-root { font-size: 14px; font-weight: 600; fill: #ffffff; }`,
    `.tm-node__label.is-done { text-decoration: line-through; opacity: 0.65; }`,
    `.tm-node__check { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px; }`,
    `.tm-node__fold-count { font-family: system-ui, sans-serif; font-size: 9px; font-weight: 700; fill: #ffffff; }`,
  ].join('\n');
  clone.insertBefore(styleEl, clone.firstChild);
  clone.querySelectorAll('circle[fill="var(--bg)"]').forEach((c) => c.setAttribute('fill', bg));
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
    if (raw === 'default' || raw === 'ocean' || raw === 'forest' || raw === 'sunset' || raw === 'mono') return raw;
  } catch {
    /* ignore */
  }
  return 'default';
}

const layoutMode = ref<TaskMindmapLayoutMode>(loadLayoutMode());
const themeId = ref<MarkmapThemeId>(loadThemeId());
const collapsed = ref<Set<string>>(new Set());
const stageRef = ref<HTMLElement | null>(null);
const maximized = ref(false);
const DEFAULT_SCALE = 1.1;
const scale = ref(DEFAULT_SCALE);
const panX = ref(0);
const panY = ref(0);

function setLayoutMode(mode: TaskMindmapLayoutMode) {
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
  if (target?.closest('button, select')) return;
  toggleMaximized();
}

function toggleMaximized() {
  maximized.value = !maximized.value;
  void nextTick(() => resetToDefaultZoom());
}

const layout = computed(() => {
  if (!props.tree) return null;
  return layoutTaskMindmap(props.tree, layoutMode.value, collapsed.value, themeId.value);
});

/** #923 — Default 110% zoom centered cleanly on the root node so text is immediately readable. */
function resetToDefaultZoom() {
  const stage = stageRef.value;
  if (!stage) return;
  const sw = stage.clientWidth || 960;
  const sh = stage.clientHeight || 600;
  scale.value = DEFAULT_SCALE;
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

function fitToView() {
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
  const next = new Set(collapsed.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsed.value = next;
}

function expandAll() {
  collapsed.value = new Set();
  void nextTick(() => fitToView());
}

function collapseToFiles() {
  const next = new Set<string>();
  if (props.tree) {
    for (const fileNode of props.tree.children) {
      if (fileNode.children.length > 0) next.add(fileNode.id);
    }
  }
  collapsed.value = next;
  void nextTick(() => fitToView());
}

function onWheel(e: WheelEvent) {
  e.preventDefault();
  if (e.shiftKey && !e.ctrlKey && !e.metaKey) {
    // #926 — Shift + wheel pans horizontally.
    panX.value -= Math.round(e.deltaX || e.deltaY);
    return;
  }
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
}

let panning = false;
let panMoved = false;
let panPointerId: number | null = null;
let panStartX = 0;
let panStartY = 0;
let panOrigX = 0;
let panOrigY = 0;

function onStagePointerDown(e: PointerEvent) {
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
  if (!props.open) return;
  if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

watch(
  [() => props.open, () => props.tree],
  ([isOpen, tree]) => {
    if (isOpen) showGrid.value = readShowGrid();
    if (isOpen && tree) {
      collapsed.value = new Set();
      void nextTick(() => resetToDefaultZoom());
    }
  },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  stopPan();
  window.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="tm-modal__mask" :class="{ 'is-maximized': maximized }">
      <div class="tm-modal" :class="{ 'is-maximized': maximized }" role="dialog" :aria-label="isZh ? '全局任务思维导图' : 'Global Tasks Mindmap'">
        <header class="tm-modal__head" @dblclick="onHeaderDblClick">
          <div class="tm-modal__title-wrap">
            <h3 class="tm-modal__title">{{ isZh ? '全局任务思维导图' : 'Global Tasks Mindmap' }}</h3>
            <span class="tm-modal__hint">
              {{ isZh ? '点击任务节点可跳转至笔记对应行 · 滚轮缩放 · 拖拽平移' : 'Click a node to jump to its note · Scroll to zoom · Drag to pan' }}
            </span>
          </div>
          <div class="tm-modal__controls">
            <select
              class="tm-modal__select"
              :value="layoutMode"
              :title="isZh ? '导图布局' : 'Layout'"
              @change="setLayoutMode(($event.target as HTMLSelectElement).value as TaskMindmapLayoutMode)"
            >
              <option value="right">{{ isZh ? '向右布局' : 'Right' }}</option>
              <option value="balanced">{{ isZh ? '平衡布局' : 'Balanced' }}</option>
              <option value="org">{{ isZh ? '组织结构图' : 'Org Chart' }}</option>
            </select>
            <select
              class="tm-modal__select"
              :value="themeId"
              :title="isZh ? '主题配色' : 'Theme'"
              @change="setThemeId(($event.target as HTMLSelectElement).value as MarkmapThemeId)"
            >
              <option v-for="th in MARKMAP_THEMES" :key="th.id" :value="th.id">
                {{ isZh ? th.labelZh : th.labelEn }}
              </option>
            </select>
            <button type="button" class="tm-modal__btn" @click="expandAll">
              {{ isZh ? '全部展开' : 'Expand All' }}
            </button>
            <button type="button" class="tm-modal__btn" @click="collapseToFiles">
              {{ isZh ? '折叠到文件' : 'Collapse' }}
            </button>
            <button type="button" class="tm-modal__btn" @click="zoomBy(1 / 1.2)" :title="isZh ? '缩小' : 'Zoom out'">−</button>
            <button type="button" class="tm-modal__btn" @click="resetToDefaultZoom" :title="isZh ? '重置为 110%' : 'Reset to 110%'">
              {{ Math.round(scale * 100) }}%
            </button>
            <button type="button" class="tm-modal__btn" @click="zoomBy(1.2)" :title="isZh ? '放大' : 'Zoom in'">+</button>
            <button type="button" class="tm-modal__btn" @click="fitToView" :title="isZh ? '适应窗口' : 'Fit to view'">
              {{ isZh ? '适应' : 'Fit' }}
            </button>
            <button type="button" class="tm-modal__btn" :class="{ 'is-active': showGrid }" :aria-pressed="showGrid" :title="isZh ? '显示/隐藏画布网格' : 'Toggle grid'" @click="toggleGrid">
              {{ isZh ? '网格' : 'Grid' }}
            </button>
            <button type="button" class="tm-modal__btn" :title="isZh ? '复制为图片到剪贴板' : 'Copy image to clipboard'" @click="copyAsImage">
              {{ isZh ? '复制图片' : 'Copy Image' }}
            </button>
            <button type="button" class="tm-modal__btn" :title="isZh ? '导出 SVG' : 'Export SVG'" @click="exportSvg">SVG</button>
            <button type="button" class="tm-modal__btn" :title="isZh ? '导出 PNG' : 'Export PNG'" @click="exportPng">PNG</button>
            <button
              type="button"
              class="tm-modal__btn"
              :title="maximized ? (isZh ? '还原窗口' : 'Restore') : (isZh ? '最大化' : 'Maximize')"
              @click="toggleMaximized"
            >
              {{ maximized ? '❐' : '⛶' }}
            </button>
            <button type="button" class="tm-modal__close" :aria-label="isZh ? '关闭' : 'Close'" @click="emit('close')">×</button>
          </div>
        </header>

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
                :class="[`tm-node--${node.kind}`, { 'is-done': node.done, 'is-clickable': !!node.path }]"
                :transform="`translate(${node.x}, ${node.y})`"
                @click="onNodeClick(node)"
              >
                <rect
                  v-if="node.kind === 'root'"
                  :width="node.width"
                  :height="node.height"
                  rx="10"
                  ry="10"
                  :fill="node.color"
                />
                <template v-else>
                  <rect
                    :width="node.width"
                    :height="node.height"
                    rx="6"
                    ry="6"
                    class="tm-node__bg"
                  />
                  <line
                    :x1="0"
                    :x2="node.width"
                    :y1="node.height"
                    :y2="node.height"
                    :stroke="node.color"
                    stroke-width="2"
                    stroke-opacity="0.9"
                  />
                </template>

                <text
                  v-if="node.kind === 'task'"
                  :x="10"
                  :y="node.height / 2 + 4"
                  class="tm-node__check"
                  :fill="node.done ? '#10b981' : node.color"
                >
                  {{ node.done ? '☑' : '☐' }}
                </text>

                <text
                  :x="node.kind === 'root' ? node.width / 2 : node.kind === 'task' ? 28 : 10"
                  :y="node.height / 2 + 4"
                  :text-anchor="node.kind === 'root' ? 'middle' : 'start'"
                  class="tm-node__label"
                  :class="{ 'is-root': node.kind === 'root', 'is-done': node.done }"
                >
                  {{ truncateLabel(node) }}
                </text>

                <g
                  v-if="node.hasChildren && node.kind !== 'root'"
                  data-fold-btn
                  class="tm-node__fold"
                  :transform="node.side === 0 ? `translate(${node.width / 2}, ${node.height})` : `translate(${node.side === 1 ? node.width : 0}, ${node.height / 2})`"
                  @click.stop="toggleFold(node.id)"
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
                  >
                    {{ node.childCount }}
                  </text>
                </g>
              </g>
            </g>
          </svg>
        </div>
      </div>
    </div>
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
.tm-node__bg {
  fill: transparent;
  transition: fill 0.12s ease;
}
.tm-node.is-clickable:hover .tm-node__bg {
  fill: color-mix(in srgb, var(--accent) 10%, transparent);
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
  fill: #fff;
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
