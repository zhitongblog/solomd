<script setup lang="ts">
/**
 * Freehand + simple-shape drawing canvas. Opened from the Insert menu / command
 * palette (`solomd:open-drawing-dialog`); on confirm it emits PNG bytes that
 * App.vue routes to the focused pane's editor, which saves the image into the
 * note's attachments folder and inserts a Markdown image link.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useSettingsStore } from '../stores/settings';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: 'insert', bytes: Uint8Array): void;
  (e: 'cancel'): void;
}>();

const settings = useSettingsStore();
const isZh = computed(() => settings.language === 'zh');

type Tool = 'pen' | 'rect' | 'square' | 'circle';
interface Point {
  x: number;
  y: number;
}
interface Stroke {
  tool: Tool;
  color: string;
  width: number;
  points: Point[];
}

const CANVAS_W = 960;
const CANVAS_H = 600;
const COLORS = ['#111827', '#dc2626', '#2563eb', '#16a34a', '#d97706', '#7c3aed'];
const WIDTHS = [2, 4, 8, 14];

const canvasRef = ref<HTMLCanvasElement | null>(null);
const tool = ref<Tool>('pen');
const color = ref(COLORS[0]);
const lineWidth = ref(4);
const strokes = ref<Stroke[]>([]);
const drawing = ref<Stroke | null>(null);
const busy = ref(false);

const toolButtons = computed<Array<{ id: Tool; label: string; icon: string }>>(() => [
  { id: 'pen', label: isZh.value ? '手绘' : 'Freehand', icon: '✎' },
  { id: 'rect', label: isZh.value ? '长方形' : 'Rectangle', icon: '▭' },
  { id: 'square', label: isZh.value ? '正方形' : 'Square', icon: '□' },
  { id: 'circle', label: isZh.value ? '圆' : 'Circle', icon: '○' },
]);

function resetState() {
  strokes.value = [];
  drawing.value = null;
  tool.value = 'pen';
  color.value = COLORS[0];
  lineWidth.value = 4;
  busy.value = false;
}

watch(
  () => props.open,
  (o) => {
    if (o) {
      resetState();
      window.addEventListener('keydown', onKeydown, true);
      nextTick(() => redraw());
    } else {
      window.removeEventListener('keydown', onKeydown, true);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
});

function onKeydown(ev: KeyboardEvent) {
  if (!props.open) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    emit('cancel');
  } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
    ev.preventDefault();
    ev.stopPropagation();
    undo();
  }
}

function pointFromEvent(ev: PointerEvent): Point {
  const canvas = canvasRef.value;
  if (!canvas) return { x: 0, y: 0 };
  const rect = canvas.getBoundingClientRect();
  const w = rect.width || 1;
  const h = rect.height || 1;
  return {
    x: Math.max(0, Math.min(CANVAS_W, ((ev.clientX - rect.left) / w) * CANVAS_W)),
    y: Math.max(0, Math.min(CANVAS_H, ((ev.clientY - rect.top) / h) * CANVAS_H)),
  };
}

function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke) {
  if (!s.points.length) return;
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (s.tool === 'pen') {
    ctx.beginPath();
    ctx.moveTo(s.points[0].x, s.points[0].y);
    for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y);
    if (s.points.length === 1) {
      ctx.arc(s.points[0].x, s.points[0].y, Math.max(0.8, s.width / 2), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.stroke();
    }
    return;
  }
  const a = s.points[0];
  const b = s.points[s.points.length - 1];
  let x = Math.min(a.x, b.x);
  let y = Math.min(a.y, b.y);
  let w = Math.abs(b.x - a.x);
  let h = Math.abs(b.y - a.y);
  if (s.tool === 'square') {
    const side = Math.min(w, h);
    if (side <= 0) return;
    if (b.x < a.x) x = a.x - side;
    else x = a.x;
    if (b.y < a.y) y = a.y - side;
    else y = a.y;
    w = side;
    h = side;
  }
  if (s.tool === 'rect' || s.tool === 'square') {
    if (w <= 0 || h <= 0) return;
    ctx.strokeRect(x, y, w, h);
    return;
  }
  if (s.tool === 'circle') {
    const r = Math.min(w, h) / 2;
    if (r <= 0) return;
    ctx.beginPath();
    ctx.arc(x + w / 2, y + h / 2, r, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function redraw() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  for (const s of strokes.value) drawStroke(ctx, s);
  if (drawing.value) drawStroke(ctx, drawing.value);
  ctx.restore();
}

function onPointerDown(ev: PointerEvent) {
  if (ev.pointerType === 'mouse' && ev.button !== 0) return;
  const canvas = canvasRef.value;
  if (!canvas) return;
  ev.preventDefault();
  try {
    canvas.setPointerCapture(ev.pointerId);
  } catch {
    /* pointer capture not supported */
  }
  const p = pointFromEvent(ev);
  drawing.value = {
    tool: tool.value,
    color: color.value,
    width: lineWidth.value,
    points: tool.value === 'pen' ? [p] : [p, { ...p }],
  };
  redraw();
}

function onPointerMove(ev: PointerEvent) {
  const cur = drawing.value;
  if (!cur) return;
  ev.preventDefault();
  const p = pointFromEvent(ev);
  if (cur.tool === 'pen') {
    const last = cur.points[cur.points.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) < 1.1) return;
    cur.points.push(p);
  } else {
    cur.points[1] = p;
  }
  redraw();
}

function onPointerUp(ev: PointerEvent) {
  const cur = drawing.value;
  if (!cur) return;
  const canvas = canvasRef.value;
  try {
    canvas?.releasePointerCapture(ev.pointerId);
  } catch {
    /* already released */
  }
  drawing.value = null;
  const a = cur.points[0];
  const b = cur.points[cur.points.length - 1];
  const tooSmall = cur.tool === 'pen' ? cur.points.length < 2 : Math.hypot(b.x - a.x, b.y - a.y) < 2;
  if (!tooSmall) strokes.value = [...strokes.value, cur];
  redraw();
}

function undo() {
  if (!strokes.value.length) return;
  strokes.value = strokes.value.slice(0, -1);
  redraw();
}

function clearAll() {
  strokes.value = [];
  drawing.value = null;
  redraw();
}

async function confirm() {
  if (!strokes.value.length || busy.value) return;
  const canvas = canvasRef.value;
  if (!canvas) return;
  busy.value = true;
  redraw();
  try {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return;
    emit('insert', new Uint8Array(await blob.arrayBuffer()));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="draw-mask" @mousedown.self="emit('cancel')">
      <div class="draw-panel" role="dialog" aria-modal="true" :aria-label="isZh ? '绘图' : 'Draw'">
        <div class="draw-head">
          <span class="draw-title">{{ isZh ? '绘图' : 'Draw' }}</span>
          <div class="draw-tools" role="toolbar">
            <button
              v-for="t in toolButtons"
              :key="t.id"
              type="button"
              class="draw-tool"
              :class="{ 'is-active': tool === t.id }"
              :title="t.label"
              @click="tool = t.id"
            >
              <span class="draw-tool__icon">{{ t.icon }}</span>
              <span>{{ t.label }}</span>
            </button>
          </div>
          <div class="draw-tools draw-tools--right">
            <button type="button" class="draw-tool" :disabled="!strokes.length" @click="undo">
              {{ isZh ? '撤销' : 'Undo' }}
            </button>
            <button type="button" class="draw-tool" :disabled="!strokes.length" @click="clearAll">
              {{ isZh ? '清空' : 'Clear' }}
            </button>
          </div>
        </div>

        <div class="draw-options">
          <div class="draw-colors">
            <button
              v-for="c in COLORS"
              :key="c"
              type="button"
              class="draw-swatch"
              :class="{ 'is-active': color === c }"
              :style="{ background: c }"
              :aria-label="c"
              @click="color = c"
            />
          </div>
          <div class="draw-widths">
            <button
              v-for="w in WIDTHS"
              :key="w"
              type="button"
              class="draw-width"
              :class="{ 'is-active': lineWidth === w }"
              @click="lineWidth = w"
            >
              <span class="draw-width__dot" :style="{ width: `${Math.min(18, w + 4)}px`, height: `${Math.min(18, w + 4)}px`, background: color }" />
            </button>
          </div>
          <span class="draw-hint">{{ isZh ? '在画布上按住鼠标或手指拖动绘制' : 'Drag on the canvas to draw' }}</span>
        </div>

        <div class="draw-stage">
          <canvas
            ref="canvasRef"
            class="draw-canvas"
            :width="CANVAS_W"
            :height="CANVAS_H"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
          />
        </div>

        <div class="draw-foot">
          <button type="button" class="draw-btn" @click="emit('cancel')">{{ isZh ? '取消' : 'Cancel' }}</button>
          <button type="button" class="draw-btn draw-btn--primary" :disabled="!strokes.length || busy" @click="confirm">
            {{ isZh ? '插入图片' : 'Insert image' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.draw-mask {
  position: fixed;
  inset: 0;
  z-index: 135000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.42);
  font: 13px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif;
}
.draw-panel {
  width: min(920px, 94vw);
  max-height: 94vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 10px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.16));
  background: var(--bg-pop, var(--bg, #ffffff));
  color: var(--fg, var(--text, #1f2328));
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35);
}
.draw-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border, rgba(0, 0, 0, 0.1));
}
.draw-title {
  font-weight: 600;
  margin-right: 6px;
}
.draw-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.draw-tools--right {
  margin-left: auto;
}
.draw-tool {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.draw-tool:hover:not(:disabled) {
  background: var(--fill-1, rgba(0, 0, 0, 0.06));
}
.draw-tool.is-active {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: #fff;
}
.draw-tool:disabled {
  opacity: 0.45;
  cursor: default;
}
.draw-tool__icon {
  font-size: 14px;
  line-height: 1;
}
.draw-options {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border, rgba(0, 0, 0, 0.08));
}
.draw-colors,
.draw-widths {
  display: flex;
  align-items: center;
  gap: 6px;
}
.draw-swatch {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid transparent;
  cursor: pointer;
  padding: 0;
}
.draw-swatch.is-active {
  border-color: var(--fg, #111);
  box-shadow: 0 0 0 2px var(--bg-pop, #fff) inset;
}
.draw-width {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  background: transparent;
  cursor: pointer;
}
.draw-width.is-active {
  border-color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 16%, transparent);
}
.draw-width__dot {
  display: block;
  border-radius: 50%;
}
.draw-hint {
  margin-left: auto;
  font-size: 12px;
  opacity: 0.7;
}
.draw-stage {
  flex: 1;
  min-height: 0;
  padding: 12px;
  overflow: auto;
  background: var(--bg-soft, rgba(0, 0, 0, 0.04));
}
.draw-canvas {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 16 / 10;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  background: #ffffff;
  touch-action: none;
  cursor: crosshair;
}
.draw-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--border, rgba(0, 0, 0, 0.1));
}
.draw-btn {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.16));
  background: var(--fill-1, #f2f2f2);
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.draw-btn--primary {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: #fff;
}
.draw-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
