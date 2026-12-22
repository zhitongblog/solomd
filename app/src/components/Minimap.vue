<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    text?: string;
    variant?: 'editor' | 'preview';
    scrollerSelector: string;
    contentSelector?: string;
    width?: number;
    label?: string;
  }>(),
  {
    text: '',
    variant: 'editor',
    contentSelector: '.preview-content',
    width: 72,
    label: 'Document minimap',
  },
);

const rootEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const viewportEl = ref<HTMLElement | null>(null);

interface MapColors {
  body: string;
  accent: string;
  muted: string;
}

let rafDraw = 0;
let rafViewport = 0;
let previewRedrawTimer = 0;
let dragging = false;
let boundScroller: HTMLElement | null = null;
let roScroller: HTMLElement | null = null;
let roContent: HTMLElement | null = null;
let rootResizeObserver: ResizeObserver | null = null;
let contentResizeObserver: ResizeObserver | null = null;
let mutationObserver: MutationObserver | null = null;
let themeObserver: MutationObserver | null = null;
let retryTimers: number[] = [];
let lastEditorDrawSig = '';
let lastPreviewScrollHeight = -1;

function stageEl(): HTMLElement | null {
  return rootEl.value?.parentElement ?? null;
}

function resolveScroller(): HTMLElement | null {
  const stage = stageEl();
  if (!stage) return null;
  return stage.querySelector<HTMLElement>(props.scrollerSelector);
}

function resolveContent(scroller: HTMLElement | null): HTMLElement | null {
  if (!props.contentSelector) return null;
  const stage = stageEl();
  return (
    scroller?.querySelector<HTMLElement>(props.contentSelector) ??
    stage?.querySelector<HTMLElement>(props.contentSelector) ??
    null
  );
}

function readColors(): MapColors {
  const el = rootEl.value;
  const cs = el ? getComputedStyle(el) : null;
  const read = (name: string, fallback: string): string => {
    const v = cs?.getPropertyValue(name).trim();
    return v || fallback;
  };
  return {
    body: read('--text-muted', '#8b8b8b'),
    accent: read('--accent', '#3b82f6'),
    muted: read('--text-3', read('--text-faint', '#a0a0a0')),
  };
}

function requestDraw(): void {
  if (rafDraw) return;
  rafDraw = requestAnimationFrame(() => {
    rafDraw = 0;
    draw();
  });
}

function requestViewport(): void {
  if (rafViewport) return;
  rafViewport = requestAnimationFrame(() => {
    rafViewport = 0;
    updateViewport(resolveScroller());
  });
}

function onScrollerEvent(): void {
  requestViewport();
}

function bindScroller(scroller: HTMLElement | null): void {
  if (scroller === boundScroller) return;
  if (boundScroller) boundScroller.removeEventListener('scroll', onScrollerEvent);
  boundScroller = scroller;
  if (boundScroller) boundScroller.addEventListener('scroll', onScrollerEvent, { passive: true });
}

function observeTargets(scroller: HTMLElement | null): void {
  if (!contentResizeObserver) return;
  if (scroller !== roScroller) {
    if (roScroller) {
      try {
        contentResizeObserver.unobserve(roScroller);
      } catch {}
    }
    roScroller = scroller;
    if (scroller) contentResizeObserver.observe(scroller);
  }
  const content =
    props.variant === 'preview'
      ? resolveContent(scroller)
      : (scroller?.querySelector<HTMLElement>('.cm-content, .plain-block-editor') ?? null);
  if (content !== roContent) {
    if (roContent) {
      try {
        contentResizeObserver.unobserve(roContent);
      } catch {}
    }
    roContent = content;
    if (content) contentResizeObserver.observe(content);
  }
}

function editorTextFingerprint(text: string): string {
  const len = text.length;
  if (len === 0) return '0';
  let h = 2166136261 >>> 0;
  const step = Math.max(1, Math.floor(len / 512));
  for (let i = 0; i < len; i += step) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${len}:${h.toString(36)}`;
}

function fillRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  if (w <= 0 || h <= 0) return;
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.fill();
}

function drawEditorLines(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  colors: MapColors,
): void {
  const text = props.text || '';
  if (!text.trim()) return;
  const lines = text.split(/\r?\n/);
  const n = lines.length;
  if (n === 0) return;
  const padX = 5;
  const availW = Math.max(1, w - padX * 2);
  const maxRows = Math.max(300, Math.floor(h / 1.5));
  const step = Math.max(1, Math.ceil(n / maxRows));
  let maxLen = 32;
  for (let i = 0; i < n; i += step) {
    const l = lines[i].trim().length;
    if (l > maxLen) maxLen = l;
  }
  maxLen = Math.min(maxLen, 160);
  const rowH = Math.max(1, Math.min(2.8, (h / n) * step * 0.72));
  let inFence = false;
  let fenceMark = '';
  // #900 — Walk every line so fenced-code state never desyncs and headings are
  // never skipped when `step > 1` on long documents; only downsample body lines.
  for (let i = 0; i < n; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceMark = fenceMatch[1][0];
      } else if (trimmed.startsWith(fenceMark)) {
        inFence = false;
      }
      continue;
    }
    if (!trimmed) continue;
    const heading = !inFence ? /^(#{1,6})\s/.exec(trimmed) : null;
    if (!heading && step > 1 && i % step !== 0) continue;
    const y = ((i + 0.5) / n) * h;
    const leading = raw.match(/^[\t ]*/)?.[0] ?? '';
    const indentCols = Math.min(16, leading.replace(/\t/g, '  ').length);
    const indentFrac = indentCols / 16;
    const usable = availW * (1 - indentFrac * 0.35);
    const x = padX + indentFrac * availW * 0.35;
    const frac = Math.min(1, trimmed.length / maxLen);
    const barW = Math.max(2, Math.min(availW - (x - padX), usable * Math.max(frac, 0.08)));
    let color = colors.body;
    let alpha = 0.42;
    let bh = rowH;
    if (heading) {
      const level = heading[1].length;
      color = colors.accent;
      alpha = level <= 2 ? 0.72 : 0.6;
      bh = Math.max(2, Math.min(4.5, rowH * (level <= 1 ? 1.6 : level === 2 ? 1.4 : 1.2)));
    } else if (inFence) {
      color = colors.muted;
      alpha = 0.4;
    } else if (/^>/.test(trimmed)) {
      alpha = 0.35;
    }
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha;
    ctx.fillRect(x, Math.max(0, Math.min(h - bh, y - bh / 2)), Math.max(1.5, barW), bh);
  }
  ctx.globalAlpha = 1;
}

const WIDGET_RE =
  /(mermaid-block|plantuml-block|katex-display|whiteboard-block|excalidraw-block|markmap-block|md-math-block|md-note-embed)/;

function collectPreviewBlocks(root: HTMLElement): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  const walk = (parent: HTMLElement) => {
    for (const node of Array.from(parent.children)) {
      if (!(node instanceof HTMLElement)) continue;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BR') continue;
      const className = typeof node.className === 'string' ? node.className : '';
      if (WIDGET_RE.test(className)) {
        blocks.push(node);
        continue;
      }
      if (tag === 'DIV' || tag === 'SECTION' || tag === 'CENTER') {
        const hasBlockChildren = node.querySelector(
          ':scope > p, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > pre, :scope > ul, :scope > ol, :scope > table, :scope > blockquote, :scope > div',
        );
        if (hasBlockChildren) {
          walk(node);
          continue;
        }
      }
      blocks.push(node);
    }
  };
  walk(root);
  return blocks;
}

function drawPreviewBlocks(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  colors: MapColors,
  scroller: HTMLElement | null,
): void {
  const article = resolveContent(scroller);
  if (!article) return;
  const blocks = collectPreviewBlocks(article);
  if (blocks.length === 0) return;
  const articleRect = article.getBoundingClientRect();
  const total = Math.max(article.scrollHeight, articleRect.height, 1);
  const padX = 5;
  const availW = Math.max(1, w - padX * 2);
  for (const el of blocks) {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;
    const top = Math.max(0, rect.top - articleRect.top);
    if (top > total) continue;
    const y = (top / total) * h;
    const bh = Math.max(1.2, (Math.max(rect.height, 1) / total) * h);
    const tag = el.tagName;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (tag === 'HR') {
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = colors.muted;
      ctx.fillRect(padX, Math.min(h - 1, y), availW, 1);
      continue;
    }
    const heading = /^H([1-6])$/.exec(tag);
    if (heading) {
      const level = Number(heading[1]);
      const frac = Math.min(0.92, Math.max(0.28, text.length / 48));
      ctx.globalAlpha = level <= 2 ? 0.72 : 0.58;
      ctx.fillStyle = colors.accent;
      const barH = Math.max(2, Math.min(5, 6.2 - level * 0.55, bh * 0.5));
      fillRoundRect(
        ctx,
        padX,
        Math.max(0, Math.min(h - barH, y + 1)),
        Math.max(4, availW * frac),
        barH,
        1,
      );
      continue;
    }
    const className = typeof el.className === 'string' ? el.className : '';
    const isBlockBox =
      tag === 'PRE' ||
      tag === 'TABLE' ||
      tag === 'FIGURE' ||
      tag === 'IMG' ||
      WIDGET_RE.test(className);
    if (isBlockBox) {
      const boxH = Math.max(2, Math.min(h - y, bh * 0.86));
      ctx.globalAlpha = 0.26;
      ctx.fillStyle = colors.muted;
      fillRoundRect(ctx, padX, Math.min(h - 1, y + 1), availW * 0.9, boxH, 2);
      continue;
    }
    const indent = tag === 'BLOCKQUOTE' ? 4 : 0;
    const widthBase = tag === 'BLOCKQUOTE' ? 0.78 : 0.94;
    const lines = Math.max(1, Math.min(6, Math.round(bh / 2.6)));
    const areaH = Math.max(bh * 0.82, lines * 1.6);
    for (let j = 0; j < lines; j++) {
      const ly = y + (j / lines) * areaH;
      if (ly >= h) break;
      const frac =
        widthBase *
        (j === lines - 1 && lines > 1 ? 0.55 : 0.86 + ((j * 7 + text.length) % 5) * 0.02);
      ctx.globalAlpha = tag === 'BLOCKQUOTE' ? 0.28 : 0.42;
      ctx.fillStyle = colors.body;
      fillRoundRect(
        ctx,
        padX + indent,
        Math.max(0, ly),
        Math.max(3, availW * frac - indent),
        1.3,
        0.65,
      );
    }
  }
  ctx.globalAlpha = 1;
}

function updateViewport(scroller: HTMLElement | null): void {
  const vp = viewportEl.value;
  const root = rootEl.value;
  if (!vp || !root) return;
  if (!scroller) {
    vp.style.opacity = '0';
    return;
  }
  const h = Math.max(1, root.clientHeight);
  const sh = scroller.scrollHeight;
  const ch = scroller.clientHeight;
  if (sh <= 0 || ch <= 0) {
    vp.style.opacity = '0';
    return;
  }
  if (sh <= ch + 1) {
    vp.style.opacity = '0.5';
    vp.style.top = '0px';
    vp.style.height = `${h}px`;
    return;
  }
  const vh = Math.max(10, Math.min(h, (ch / sh) * h));
  const maxTop = Math.max(0, h - vh);
  const maxScroll = Math.max(1, sh - ch);
  const ratio = Math.max(0, Math.min(1, scroller.scrollTop / maxScroll));
  vp.style.opacity = '1';
  vp.style.top = `${(ratio * maxTop).toFixed(1)}px`;
  vp.style.height = `${vh.toFixed(1)}px`;
}

function draw(): void {
  const canvas = canvasEl.value;
  const root = rootEl.value;
  if (!canvas || !root) return;
  const cssW = Math.max(1, root.clientWidth || props.width);
  const cssH = Math.max(1, root.clientHeight || 1);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pxW = Math.max(1, Math.round(cssW * dpr));
  const pxH = Math.max(1, Math.round(cssH * dpr));
  const scroller = resolveScroller();
  bindScroller(scroller);
  observeTargets(scroller);
  const colors = readColors();
  const canvasResized = canvas.width !== pxW || canvas.height !== pxH;
  // #939 — In editor mode, the minimap stripes depend solely on text + canvas
  // size + theme colors (never on CodeMirror virtual-scroll HeightMap changes).
  // Skip redundant clearRect/redraws so scrolling/jumping never flickers.
  // Only cache `lastEditorDrawSig` once `scroller` actually exists, and clear
  // it on preview/missing-scroller draws so delayed mounts or variant switches
  // never leave the canvas blank or stale.
  if (props.variant !== 'preview' && scroller) {
    const sig = `${pxW}x${pxH}|${colors.body}|${colors.accent}|${colors.muted}|${editorTextFingerprint(props.text || '')}`;
    if (!canvasResized && sig === lastEditorDrawSig) {
      updateViewport(scroller);
      return;
    }
    lastEditorDrawSig = sig;
  } else {
    lastEditorDrawSig = '';
    if (props.variant === 'preview' && scroller) {
      lastPreviewScrollHeight = scroller.scrollHeight;
    }
  }
  if (canvasResized) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  if (scroller) {
    if (props.variant === 'preview') drawPreviewBlocks(ctx, cssW, cssH, colors, scroller);
    else drawEditorLines(ctx, cssW, cssH, colors);
  }
  updateViewport(scroller);
}

function jumpFromPointer(e: PointerEvent): void {
  const canvas = canvasEl.value;
  const scroller = resolveScroller();
  if (!canvas || !scroller) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.height <= 0) return;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxScroll <= 0) return;
  const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  const target = ratio * scroller.scrollHeight - scroller.clientHeight / 2;
  scroller.scrollTop = Math.max(0, Math.min(maxScroll, target));
  updateViewport(scroller);
}

function onPointerDown(e: PointerEvent): void {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  dragging = true;
  try {
    rootEl.value?.setPointerCapture(e.pointerId);
  } catch {}
  jumpFromPointer(e);
}

function onPointerMove(e: PointerEvent): void {
  if (dragging) jumpFromPointer(e);
}

function onPointerUp(e: PointerEvent): void {
  if (!dragging) return;
  dragging = false;
  try {
    rootEl.value?.releasePointerCapture(e.pointerId);
  } catch {}
}

function onWheel(e: WheelEvent): void {
  const scroller = resolveScroller();
  if (!scroller) return;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxScroll <= 0) return;
  e.preventDefault();
  scroller.scrollTop = Math.max(0, Math.min(maxScroll, scroller.scrollTop + e.deltaY));
  updateViewport(scroller);
}

function onKeydown(e: KeyboardEvent): void {
  const scroller = resolveScroller();
  if (!scroller) return;
  const page = Math.max(40, scroller.clientHeight * 0.9);
  if (e.key === 'Home') {
    e.preventDefault();
    scroller.scrollTop = 0;
    updateViewport(scroller);
    return;
  }
  if (e.key === 'End') {
    e.preventDefault();
    scroller.scrollTop = scroller.scrollHeight;
    updateViewport(scroller);
    return;
  }
  let delta = 0;
  if (e.key === 'ArrowDown') delta = 48;
  else if (e.key === 'ArrowUp') delta = -48;
  else if (e.key === 'PageDown') delta = page;
  else if (e.key === 'PageUp') delta = -page;
  else return;
  e.preventDefault();
  scroller.scrollTop += delta;
  updateViewport(scroller);
}

watch(
  () => [props.text, props.width, props.variant, props.scrollerSelector] as const,
  () => {
    if (props.variant === 'preview') {
      void nextTick(() => {
        requestDraw();
        requestAnimationFrame(() => requestDraw());
      });
    } else {
      requestDraw();
    }
  },
);

onMounted(() => {
  const root = rootEl.value;
  if (typeof ResizeObserver !== 'undefined') {
    rootResizeObserver = new ResizeObserver(() => requestDraw());
    if (root) rootResizeObserver.observe(root);
    // #939 — Scroller / content height changes during CodeMirror virtual scroll
    // only affect the viewport highlight thumb in editor mode, never the canvas.
    contentResizeObserver = new ResizeObserver(() => {
      if (props.variant !== 'preview') {
        requestViewport();
        return;
      }
      requestViewport();
      const scroller = resolveScroller();
      const nextH = scroller?.scrollHeight ?? -1;
      if (Math.abs(nextH - lastPreviewScrollHeight) <= 4) return;
      if (previewRedrawTimer) window.clearTimeout(previewRedrawTimer);
      previewRedrawTimer = window.setTimeout(() => {
        previewRedrawTimer = 0;
        requestDraw();
      }, 120);
    });
  }
  if (typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      lastEditorDrawSig = '';
      requestDraw();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-skin'],
    });
    const stage = stageEl();
    if (stage) {
      mutationObserver = new MutationObserver(() => {
        const scroller = resolveScroller();
        const content = props.variant === 'preview' ? resolveContent(scroller) : null;
        if (scroller !== boundScroller || (props.variant === 'preview' && content !== roContent)) {
          requestDraw();
        }
      });
      mutationObserver.observe(stage, { childList: true, subtree: true });
    }
  }
  void nextTick(() => {
    requestDraw();
    retryTimers.push(window.setTimeout(requestDraw, 120));
    retryTimers.push(window.setTimeout(requestDraw, 400));
  });
});

onBeforeUnmount(() => {
  if (rafDraw) cancelAnimationFrame(rafDraw);
  if (rafViewport) cancelAnimationFrame(rafViewport);
  if (previewRedrawTimer) window.clearTimeout(previewRedrawTimer);
  rafDraw = 0;
  rafViewport = 0;
  previewRedrawTimer = 0;
  for (const id of retryTimers) window.clearTimeout(id);
  retryTimers = [];
  if (boundScroller) boundScroller.removeEventListener('scroll', onScrollerEvent);
  boundScroller = null;
  roScroller = null;
  roContent = null;
  rootResizeObserver?.disconnect();
  rootResizeObserver = null;
  contentResizeObserver?.disconnect();
  contentResizeObserver = null;
  mutationObserver?.disconnect();
  mutationObserver = null;
  themeObserver?.disconnect();
  themeObserver = null;
  dragging = false;
});
</script>

<template>
  <div
    ref="rootEl"
    class="minimap"
    :class="`minimap--${variant}`"
    :style="{ width: `${Math.max(48, Math.min(140, width))}px` }"
    role="scrollbar"
    aria-orientation="vertical"
    :aria-label="label"
    :title="label"
    tabindex="0"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @wheel="onWheel"
    @keydown="onKeydown"
  >
    <canvas ref="canvasEl" class="minimap__canvas" aria-hidden="true"></canvas>
    <div ref="viewportEl" class="minimap__viewport" aria-hidden="true"></div>
  </div>
</template>

<style scoped>
.minimap {
  position: relative;
  flex: 0 0 auto;
  height: 100%;
  overflow: hidden;
  box-sizing: border-box;
  background: var(--bg);
  border-left: 1px solid var(--hairline, var(--border, rgba(127, 127, 127, 0.2)));
  cursor: pointer;
  user-select: none;
  touch-action: none;
  outline: none;
}
.minimap:focus-visible {
  box-shadow: inset 0 0 0 1px var(--accent);
}
.minimap__canvas {
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.minimap__viewport {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 100%;
  box-sizing: border-box;
  background: color-mix(in srgb, var(--text) 5%, transparent);
  border-top: 1px solid color-mix(in srgb, var(--text) 16%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--text) 16%, transparent);
  pointer-events: none;
  transition: opacity 0.15s ease, background-color 0.15s ease, border-color 0.15s ease;
}
.minimap:hover .minimap__viewport,
.minimap:focus-visible .minimap__viewport {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  border-color: color-mix(in srgb, var(--accent) 32%, transparent);
}
/* Too narrow for a minimap beside the text column; it reappears above this. */
@media (max-width: 900px) {
  .minimap {
    display: none;
  }
}
</style>
