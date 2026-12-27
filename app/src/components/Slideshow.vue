<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { renderMarkdown } from '../lib/markdown';
import { loadRenderDeps } from '../lib/render-deps';
import {
  bindMermaidInteractions,
  getMermaidRenderStyle,
  isMermaidRenderStyle,
  renderMermaidCached,
  setMermaidRenderStyle,
} from '../lib/mermaid-lazy';
import { SETTINGS_STORAGE_KEY } from '../stores/settings';
import { themeFamily } from '../lib/themes';
import type { Theme } from '../types';
import { getCurrentWindow } from '@tauri-apps/api/window';
import Reveal from 'reveal.js';
import 'reveal.js/reveal.css';

const STORAGE_KEY = 'solomd:slideshow:content';
const TITLE_KEY = 'solomd:slideshow:title';
const THEME_KEY = 'solomd:slideshow:theme';
const SCALE_KEY = 'solomd:slideshow:scale';
const SETTINGS_KEY = 'solomd:settings';
const SETTINGS_V1_KEY = SETTINGS_STORAGE_KEY;

const SCALE_MIN = 60;
const SCALE_MAX = 180;
const SCALE_STEP = 10;

// ---------------------------------------------------------------------------
// v3.5: full reveal.js migration. The previous slideshow was a hand-rolled
// `\n---\n` splitter + v-html. That worked but couldn't handle backgrounds,
// fragments, speaker notes, transitions — every additional ask was another
// patch. Switching to reveal.js gives all of those for free; the cost is a
// ~140 KB minified runtime, which is the right trade vs maintaining a
// home-grown presentation engine forever.
//
// Markdown rendering still goes through OUR markdown-it + KaTeX + Mermaid
// + highlight.js pipeline (so all existing in-doc features keep working);
// reveal only handles layout / transitions / backgrounds / navigation.
//
// Slide separator: a line with `---` (horizontal) or `--` (vertical sub-slide).
// Reveal's native conventions, applied here as input syntax.
// ---------------------------------------------------------------------------

const containerRef = ref<HTMLDivElement | null>(null);
const slidesRef = ref<HTMLDivElement | null>(null);
const total = ref(0);
const idx = ref(0);
const showHelp = ref(false);
const title = ref('');

/** Syncs persisted Mermaid style from localStorage; returns true if the active style changed. */
function syncMermaidStyleFromStorage(): boolean {
  try {
    const raw = localStorage.getItem(SETTINGS_V1_KEY) || localStorage.getItem(SETTINGS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { mermaidStyle?: unknown };
    if (isMermaidRenderStyle(parsed.mermaidStyle) && parsed.mermaidStyle !== getMermaidRenderStyle()) {
      setMermaidRenderStyle(parsed.mermaidStyle);
      return true;
    }
  } catch {}
  return false;
}

function readInitialThemeAndLang(): { theme: 'light' | 'dark'; isZh: boolean } {
  let appTheme: 'light' | 'dark' = 'dark';
  let isZh = false;
  try {
    const rawSettings = localStorage.getItem(SETTINGS_V1_KEY) || localStorage.getItem(SETTINGS_KEY);
    if (rawSettings) {
      const parsed = JSON.parse(rawSettings) as {
        theme?: Theme;
        language?: string;
        mermaidStyle?: unknown;
      };
      if (isMermaidRenderStyle(parsed.mermaidStyle)) {
        setMermaidRenderStyle(parsed.mermaidStyle);
      }
      if (parsed.theme) appTheme = themeFamily(parsed.theme);
      if (parsed.language === 'zh') isZh = true;
    } else if (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) {
      isZh = true;
    }
    const savedSlideTheme = localStorage.getItem(THEME_KEY);
    if (savedSlideTheme === 'light' || savedSlideTheme === 'dark') {
      return { theme: savedSlideTheme, isZh };
    }
  } catch {}
  return { theme: appTheme, isZh };
}

function readInitialScale(): number {
  try {
    const raw = Number(localStorage.getItem(SCALE_KEY));
    if (Number.isFinite(raw) && raw >= SCALE_MIN && raw <= SCALE_MAX) {
      return Math.round(raw / SCALE_STEP) * SCALE_STEP;
    }
  } catch {}
  return 100;
}

const init = readInitialThemeAndLang();
const slideTheme = ref<'light' | 'dark'>(init.theme);
const isZh = ref(init.isZh);
const fontScale = ref<number>(readInitialScale());

const slideStyle = computed(() => ({
  '--slide-scale': String(fontScale.value / 100),
}));

function toggleSlideTheme() {
  slideTheme.value = slideTheme.value === 'dark' ? 'light' : 'dark';
  try {
    localStorage.setItem(THEME_KEY, slideTheme.value);
  } catch {}
}

function setFontScale(next: number) {
  const clamped = Math.max(SCALE_MIN, Math.min(SCALE_MAX, Math.round(next / SCALE_STEP) * SCALE_STEP));
  fontScale.value = clamped;
  try {
    localStorage.setItem(SCALE_KEY, String(clamped));
  } catch {}
  requestAnimationFrame(() => {
    try { deck?.layout(); } catch {}
  });
}

function zoomIn() {
  setFontScale(fontScale.value + SCALE_STEP);
}

function zoomOut() {
  setFontScale(fontScale.value - SCALE_STEP);
}

function zoomReset() {
  setFontScale(100);
}

watch(slideTheme, () => {
  if (slidesRef.value) {
    void renderSlideMermaid(slidesRef.value).then(() => {
      requestAnimationFrame(() => {
        try { deck?.layout(); } catch {}
      });
    });
    return;
  }
  requestAnimationFrame(() => {
    try { deck?.layout(); } catch {}
  });
});

type RevealDeck = InstanceType<typeof Reveal>;
let deck: RevealDeck | null = null;

interface SlideMeta {
  body: string;
  /** A single CSS color, gradient, or image URL. */
  bg?: string;
  /** Distinguishes URL-style backgrounds from color/gradient. */
  bgIsImage?: boolean;
  bgSize?: string;     // e.g. 'cover' (default), 'contain', '100% 100%'
  bgPosition?: string; // e.g. 'center', 'top left'
  bgOpacity?: string;  // 0–1
}

/**
 * Parse a single slide's leading HTML comments for background directives.
 * Recognised forms:
 *
 *   <!-- bg: ./assets/cover.jpg -->
 *   <!-- bg: #ff9f40 -->
 *   <!-- bg: linear-gradient(135deg,#ff9f40,#ffd166) -->
 *   <!-- bg-size: cover -->
 *   <!-- bg-position: center -->
 *   <!-- bg-opacity: 0.6 -->
 *
 * The directive line(s) are stripped from the slide body before rendering.
 */
function extractMeta(raw: string): SlideMeta {
  const meta: SlideMeta = { body: raw };
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  // Only consume directives at the *top* of the slide. Once we see a
  // non-directive non-empty line, the rest is the slide body verbatim.
  let inHeader = true;
  for (const line of lines) {
    if (inHeader) {
      const m = /^\s*<!--\s*(bg|bg-size|bg-position|bg-opacity)\s*:\s*(.+?)\s*-->\s*$/.exec(line);
      if (m) {
        const key = m[1];
        const value = m[2];
        if (key === 'bg') {
          meta.bg = value;
          meta.bgIsImage = /^(https?:\/\/|\.{0,2}\/|file:|data:image\/)/.test(value)
            || /\.(jpe?g|png|gif|webp|avif|svg)\b/i.test(value);
        } else if (key === 'bg-size') {
          meta.bgSize = value;
        } else if (key === 'bg-position') {
          meta.bgPosition = value;
        } else if (key === 'bg-opacity') {
          meta.bgOpacity = value;
        }
        continue;
      }
      if (line.trim() === '') {
        kept.push(line);
        continue;
      }
      inHeader = false;
    }
    kept.push(line);
  }
  meta.body = kept.join('\n');
  return meta;
}

/**
 * Split the source markdown into slide blocks. Reveal-style:
 *   `\n---\n` → next horizontal slide
 *   `\n--\n`  → next vertical sub-slide (within the current horizontal stack)
 * Fence-aware: separators inside ``` blocks are content, not slide breaks.
 */
function splitSlides(src: string): string[][] {
  if (!src) return [['']];
  const lines = src.split(/\r?\n/);
  const decks: string[][] = [];
  let stack: string[][] = [[]]; // current horizontal slide's vertical stack
  let buf: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  function pushBuf() {
    stack[stack.length - 1].push(buf.join('\n'));
    buf = [];
  }
  function pushHorizontal() {
    pushBuf();
    decks.push(stack[0]);
    stack = [[]];
  }

  for (const line of lines) {
    const fm = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && fm[2].trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
    }
    const inFence = fenceChar !== '';
    if (!inFence && /^---\s*$/.test(line)) {
      pushHorizontal();
    } else if (!inFence && /^--\s*$/.test(line)) {
      pushBuf();
      stack[0].push(''); // start a new vertical slide; we'll fill it on subsequent lines
    } else {
      buf.push(line);
    }
  }
  pushBuf();
  decks.push(stack[0]);

  // Drop a leading empty horizontal slide (front-matter is also stripped
  // upstream but be defensive).
  if (decks.length > 1 && decks[0].every((s) => s.trim() === '')) {
    decks.shift();
  }
  return decks;
}

function buildSection(meta: SlideMeta): HTMLElement {
  const section = document.createElement('section');
  if (meta.bg) {
    if (meta.bgIsImage) {
      section.setAttribute('data-background-image', meta.bg);
      if (meta.bgSize) section.setAttribute('data-background-size', meta.bgSize);
      if (meta.bgPosition) section.setAttribute('data-background-position', meta.bgPosition);
      if (meta.bgOpacity) section.setAttribute('data-background-opacity', meta.bgOpacity);
    } else {
      section.setAttribute('data-background', meta.bg);
      if (meta.bgOpacity) section.setAttribute('data-background-opacity', meta.bgOpacity);
    }
  }
  section.innerHTML = renderMarkdown(meta.body);
  return section;
}

/**
 * #771 — Render ` ```mermaid ` code fences inside slides into inline SVGs
 * (and re-render them cleanly when switching between light/dark slide themes).
 */
async function renderSlideMermaid(root: HTMLElement): Promise<void> {
  syncMermaidStyleFromStorage();
  const theme = slideTheme.value === 'dark' ? 'dark' : 'default';
  const style = getMermaidRenderStyle();
  const codeBlocks = Array.from(
    root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'),
  );
  for (const codeEl of codeBlocks) {
    const pre = codeEl.parentElement;
    if (!pre || !pre.parentElement) continue;
    const source = (codeEl.textContent || '').trim();
    if (!source) continue;
    const wrap = document.createElement('div');
    wrap.className = 'slide-mermaid-block';
    wrap.dataset.mermaidSource = source;
    wrap.dataset.mermaidTheme = theme;
    wrap.dataset.mermaidStyle = style;
    const result = await renderMermaidCached(theme, source, { front: true, style });
    if (result.svg) {
      wrap.innerHTML = result.svg;
      bindMermaidInteractions(wrap, result.bindFunctions);
    } else {
      wrap.classList.add('slide-mermaid-block--error');
      wrap.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
    }
    pre.replaceWith(wrap);
  }
  const existingBlocks = Array.from(
    root.querySelectorAll<HTMLElement>('.slide-mermaid-block[data-mermaid-source]'),
  );
  for (const wrap of existingBlocks) {
    if (
      wrap.dataset.mermaidTheme === theme &&
      wrap.dataset.mermaidStyle === style &&
      wrap.querySelector('svg')
    ) {
      continue;
    }
    const source = wrap.dataset.mermaidSource || '';
    if (!source) continue;
    const result = await renderMermaidCached(theme, source, { front: true, style });
    if (result.svg) {
      wrap.classList.remove('slide-mermaid-block--error');
      wrap.innerHTML = result.svg;
      wrap.dataset.mermaidTheme = theme;
      wrap.dataset.mermaidStyle = style;
      bindMermaidInteractions(wrap, result.bindFunctions);
    } else {
      wrap.classList.add('slide-mermaid-block--error');
      wrap.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
    }
  }
}

function buildDeck(src: string, host: HTMLElement) {
  // Clear any prior content (re-init path).
  while (host.firstChild) host.removeChild(host.firstChild);
  const decks = splitSlides(src);
  for (const stack of decks) {
    const horiz = stack.length > 1
      ? document.createElement('section') // wraps a vertical sub-stack
      : null;
    if (horiz) host.appendChild(horiz);
    for (const slideSrc of stack) {
      const meta = extractMeta(slideSrc);
      const slide = buildSection(meta);
      (horiz || host).appendChild(slide);
    }
  }
  total.value = host.querySelectorAll(':scope > section').length
    + host.querySelectorAll(':scope > section section').length;
  // Above counts both top-level slides and nested verticals; for the HUD
  // we want the absolute slide count which is what reveal exposes via
  // getTotalSlides(). Real HUD update happens in `slidechanged` below.
}

/**
 * Toggle fullscreen using Tauri's window API first, then fall back to
 * the HTML5 Fullscreen API. On Windows the Tauri setter sometimes needs a
 * user gesture to take effect; the HTML5 path works because `F` is one.
 */
async function toggleFullscreen() {
  let usedTauri = false;
  try {
    const win = getCurrentWindow();
    const isFs = await win.isFullscreen();
    await win.setFullscreen(!isFs);
    usedTauri = true;
    await new Promise((r) => setTimeout(r, 50));
    if ((await win.isFullscreen()) === isFs) {
      usedTauri = false;
    }
  } catch {}
  if (usedTauri) return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch (e) {
    console.warn('fullscreen toggle failed', e);
  }
}

let exiting = false;
let unmounted = false;

async function exitShow() {
  if (exiting) return;
  exiting = true;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      // Let WebKit finish leaving DOM fullscreen before tearing down the native window.
      await new Promise((r) => setTimeout(r, 120));
    }
    // #966 — Delegate fullscreen exit + destroy + main-window refocus to the
    // single Rust coordinator in `runner.rs` (`CloseRequested` for slideshow
    // windows) so Esc, HUD Exit, Cmd+W, and macOS red-button close never race
    // or double-toggle AppKit fullscreen transitions.
    const win = getCurrentWindow();
    await win.close();
  } catch (e) {
    exiting = false;
    console.warn('slideshow exit failed', e);
  }
}

function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || exiting) return;
  // Reveal handles arrow keys / space / page-up/down natively. We only
  // need our own escape-hatch shortcuts: F (fullscreen), T (theme),
  // +/-/0 (font size), Esc / Cmd+W (exit), ? (help overlay).
  if ((e.metaKey || e.ctrlKey) && (e.key === 'w' || e.key === 'W') && !e.altKey) {
    e.preventDefault();
    e.stopPropagation();
    void exitShow();
    return;
  }
  if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleFullscreen();
  } else if ((e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleSlideTheme();
  } else if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    zoomIn();
  } else if (e.key === '-' || e.key === '_') {
    e.preventDefault();
    zoomOut();
  } else if (e.key === '0') {
    e.preventDefault();
    zoomReset();
  } else if (e.key === '?') {
    e.preventDefault();
    showHelp.value = !showHelp.value;
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (showHelp.value) {
      showHelp.value = false;
      return;
    }
    void exitShow();
  }
}

/** Re-renders open Slideshow Mermaid blocks when settings change in the main window. */
function onStorage(ev: StorageEvent): void {
  if (ev.key && ev.key !== SETTINGS_V1_KEY && ev.key !== SETTINGS_KEY) return;
  if (syncMermaidStyleFromStorage() && slidesRef.value) {
    void renderSlideMermaid(slidesRef.value).catch(() => {});
  }
}

onMounted(async () => {
  let source = '';
  try {
    source = localStorage.getItem(STORAGE_KEY) || '';
    title.value = localStorage.getItem(TITLE_KEY) || 'Slideshow';
  } catch {}
  // Optional front-matter `theme: light | dark` override before stripping front matter.
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  if (fmMatch) {
    const themeMatch = /^\s*theme\s*:\s*(light|dark)\s*$/im.exec(fmMatch[1]);
    if (themeMatch) {
      slideTheme.value = themeMatch[1].toLowerCase() as 'light' | 'dark';
    }
    source = source.slice(fmMatch[0].length);
  }
  document.title = `${title.value} — SoloMD Slideshow`;

  // Build the DOM once into the .slides container, then init Reveal on
  // the wrapper. Reveal expects the structure to be present at init time.
  if (slidesRef.value) {
    // Math and code colours are lazy chunks (render-deps.ts); the deck is
    // rendered once, so wait for them rather than present placeholders.
    await loadRenderDeps().catch(() => {});
    buildDeck(source, slidesRef.value);
    // #771 — Render Mermaid fenced diagrams before Reveal measures slide geometry.
    await renderSlideMermaid(slidesRef.value).catch(() => {});
  }

  if (containerRef.value) {
    deck = new Reveal(containerRef.value, {
      embedded: false,
      hash: false,
      controls: false,           // we draw a minimal HUD ourselves
      progress: true,
      slideNumber: false,
      keyboard: true,            // Reveal handles arrow / space / pgup
      transition: 'slide',
      backgroundTransition: 'fade',
      autoSlide: 0,
      // Plugins are intentionally NOT loaded — our markdown is already
      // rendered (with KaTeX, Mermaid, highlight.js). Reveal's own
      // markdown / highlight plugins would just duplicate work.
      plugins: [],
    });
    await deck.initialize();
    deck.on('slidechanged', (event: any) => {
      idx.value = (event?.indexh ?? 0);
      total.value = deck?.getTotalSlides() ?? 0;
    });
    total.value = deck.getTotalSlides();
  }

  window.addEventListener('keydown', onKey, true);
  window.addEventListener('storage', onStorage);

  // Try to enter fullscreen on launch via Tauri.
  try {
    const win = getCurrentWindow();
    await new Promise((r) => setTimeout(r, 100));
    if (!exiting && !unmounted) {
      await win.setFullscreen(true);
    }
  } catch {}
});

onBeforeUnmount(() => {
  unmounted = true;
  window.removeEventListener('keydown', onKey, true);
  window.removeEventListener('storage', onStorage);
  try {
    deck?.destroy();
  } catch {}
});
</script>

<template>
  <div
    ref="containerRef"
    class="solomd-slideshow reveal"
    :class="`solomd-slideshow--${slideTheme}`"
    :style="slideStyle"
  >
    <div ref="slidesRef" class="slides"></div>
    <div class="slide__hud" @click.stop>
      <span class="slide__pos">{{ idx + 1 }} / {{ total }}</span>
      <div class="slide__controls">
        <button
          type="button"
          class="slide__btn"
          :title="isZh ? '切换白底黑字 / 黑底白字 (T)' : 'Toggle Light / Dark theme (T)'"
          @click="toggleSlideTheme"
        >
          {{ slideTheme === 'dark' ? (isZh ? '☀ 白底' : '☀ Light') : (isZh ? '☾ 黑底' : '☾ Dark') }}
        </button>
        <div class="slide__zoom" role="group" :aria-label="isZh ? '字号缩放' : 'Font zoom'">
          <button
            type="button"
            class="slide__btn slide__btn--icon"
            :disabled="fontScale <= SCALE_MIN"
            :title="isZh ? '缩小字号 (-)' : 'Decrease font size (-)'"
            @click="zoomOut"
          >−</button>
          <button
            type="button"
            class="slide__btn slide__btn--pct"
            :title="isZh ? '重置字号 (0)' : 'Reset font size (0)'"
            @click="zoomReset"
          >{{ fontScale }}%</button>
          <button
            type="button"
            class="slide__btn slide__btn--icon"
            :disabled="fontScale >= SCALE_MAX"
            :title="isZh ? '放大字号 (+)' : 'Increase font size (+)'"
            @click="zoomIn"
          >+</button>
        </div>
        <button
          type="button"
          class="slide__btn"
          :title="isZh ? '退出幻灯片 (Esc)' : 'Exit slideshow (Esc)'"
          @click="exitShow"
        >
          {{ isZh ? '退出' : 'Exit' }}
        </button>
      </div>
      <span class="slide__hint">
        {{ isZh ? 'T 主题 · +/- 字号 · F 全屏 · ? 帮助 · Esc 退出' : 'T theme · +/- zoom · F fullscreen · ? help · Esc exit' }}
      </span>
    </div>
    <div v-if="showHelp" class="slide__help" @click.stop="showHelp = false">
      <div class="slide__help-card">
        <h2>{{ isZh ? '幻灯片快捷键' : 'Slideshow Shortcuts' }}</h2>
        <table>
          <tbody>
            <tr><td>{{ isZh ? '下一页' : 'Next slide' }}</td><td>→ ↓ Space PageDown</td></tr>
            <tr><td>{{ isZh ? '上一页' : 'Previous slide' }}</td><td>← ↑ PageUp</td></tr>
            <tr><td>{{ isZh ? '首页 / 末页' : 'First / last slide' }}</td><td>Home / End</td></tr>
            <tr><td>{{ isZh ? '切换白底黑字 / 黑底白字' : 'Toggle Light / Dark theme' }}</td><td>T</td></tr>
            <tr><td>{{ isZh ? '字号放大 / 缩小 / 重置' : 'Font zoom in / out / reset' }}</td><td>+ / - / 0</td></tr>
            <tr><td>{{ isZh ? '切换全屏' : 'Toggle fullscreen' }}</td><td>F</td></tr>
            <tr><td>{{ isZh ? '显示 / 隐藏帮助' : 'Show / hide this help' }}</td><td>?</td></tr>
            <tr><td>{{ isZh ? '退出演示' : 'Exit' }}</td><td>Esc</td></tr>
            <tr><td>{{ isZh ? '垂直子页' : 'Vertical sub-slides' }}</td><td>{{ isZh ? '使用 ' : 'Use ' }}<code>--</code>{{ isZh ? ' 分隔' : ' separator' }}</td></tr>
          </tbody>
        </table>
        <p class="slide__help-foot">
          <template v-if="isZh">
            使用 <code>---</code>（水平翻页）或 <code>--</code>（垂直子页）分隔幻灯片。可在任意页顶部添加
            <code>&lt;!-- bg: ./image.jpg --&gt;</code> 设置背景。
          </template>
          <template v-else>
            Slides split by <code>---</code> (horizontal) or <code>--</code>
            (vertical). Add a background with
            <code>&lt;!-- bg: ./image.jpg --&gt;</code> at the top of any slide.
          </template>
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.solomd-slideshow {
  --slide-scale: 1;
  --slide-bg: #1a1a1a;
  --slide-fg: #f0f0f0;
  --slide-muted: #cccccc;
  --slide-code-bg: rgba(255, 255, 255, 0.1);
  --slide-pre-bg: rgba(0, 0, 0, 0.4);
  --slide-border: rgba(255, 255, 255, 0.2);
  --slide-hud-fg: rgba(255, 255, 255, 0.55);
  --slide-hud-strong: rgba(255, 255, 255, 0.85);
  --slide-btn-bg: rgba(255, 255, 255, 0.08);
  --slide-btn-hover: rgba(255, 255, 255, 0.16);
  --slide-accent: #ff9f40;
  position: fixed;
  inset: 0;
  background: var(--slide-bg);
  color: var(--slide-fg);
  overflow: hidden;
  transition: background-color 0.18s ease, color 0.18s ease;
}
.solomd-slideshow--light {
  --slide-bg: #ffffff;
  --slide-fg: #1f1e1c;
  --slide-muted: #5e5b55;
  --slide-code-bg: rgba(31, 30, 28, 0.07);
  --slide-pre-bg: #f4f3f0;
  --slide-border: rgba(31, 30, 28, 0.15);
  --slide-hud-fg: rgba(31, 30, 28, 0.55);
  --slide-hud-strong: rgba(31, 30, 28, 0.85);
  --slide-btn-bg: rgba(31, 30, 28, 0.06);
  --slide-btn-hover: rgba(31, 30, 28, 0.12);
  --slide-accent: #b4561b;
}
/*
 * Reveal injects its own classes (.reveal, .slides). We override visuals
 * to match the SoloMD slideshow look-and-feel — dark or light canvas,
 * scalable font size, accent-orange links — without pulling in reveal's
 * bundled themes.
 */
.solomd-slideshow :deep(.slides) {
  text-align: left !important;
}
.solomd-slideshow :deep(.slides section) {
  font-size: calc(clamp(20px, 2.4vw, 32px) * var(--slide-scale, 1));
  line-height: 1.55;
  padding: 40px 60px;
  text-align: left;
  color: var(--slide-fg);
}
.solomd-slideshow :deep(h1),
.solomd-slideshow :deep(h2),
.solomd-slideshow :deep(h3),
.solomd-slideshow :deep(h4),
.solomd-slideshow :deep(h5),
.solomd-slideshow :deep(h6) {
  color: var(--slide-fg);
}
.solomd-slideshow :deep(h1) {
  font-size: 2.4em;
  margin: 0 0 0.6em;
  text-align: center;
  font-weight: 700;
  text-transform: none;
}
.solomd-slideshow :deep(h2) {
  font-size: 1.8em;
  margin: 0 0 0.5em;
  font-weight: 600;
  text-transform: none;
}
.solomd-slideshow :deep(h3) {
  font-size: 1.4em;
  margin: 0.4em 0;
  text-transform: none;
}
.solomd-slideshow :deep(p),
.solomd-slideshow :deep(ul),
.solomd-slideshow :deep(ol),
.solomd-slideshow :deep(blockquote) {
  font-size: 1em;
  margin: 0.6em 0;
}
.solomd-slideshow :deep(li) { margin: 0.25em 0; }
.solomd-slideshow :deep(code) {
  background: var(--slide-code-bg);
  color: var(--slide-fg);
  padding: 0.1em 0.35em;
  border-radius: 4px;
  font-size: 0.85em;
}
.solomd-slideshow :deep(pre) {
  background: var(--slide-pre-bg);
  color: var(--slide-fg);
  padding: 16px 20px;
  border-radius: 8px;
  overflow-x: auto;
  font-size: 0.7em;
  line-height: 1.5;
}
.solomd-slideshow :deep(pre code) {
  background: transparent;
  padding: 0;
  font-size: 1em;
  display: block;
}
.solomd-slideshow :deep(blockquote) {
  border-left: 4px solid var(--slide-accent);
  padding-left: 16px;
  color: var(--slide-muted);
  font-style: italic;
}
.solomd-slideshow :deep(table) {
  border-collapse: collapse;
  margin: 1em 0;
  font-size: 0.85em;
}
.solomd-slideshow :deep(th),
.solomd-slideshow :deep(td) {
  border: 1px solid var(--slide-border);
  padding: 8px 14px;
}
.solomd-slideshow :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
}
.solomd-slideshow :deep(a) { color: var(--slide-accent); }
.solomd-slideshow :deep(hr) { border-color: var(--slide-border); }
.slide__hud {
  position: fixed;
  bottom: 16px;
  right: 24px;
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 12px;
  color: var(--slide-hud-fg);
  font-family: ui-monospace, Menlo, monospace;
  z-index: 100;
}
.slide__pos {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  font-size: 14px;
  color: var(--slide-hud-strong);
  pointer-events: none;
}
.slide__controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.slide__zoom {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.slide__btn {
  appearance: none;
  border: 1px solid var(--slide-border);
  background: var(--slide-btn-bg);
  color: var(--slide-hud-strong);
  font: 11px/1 ui-monospace, Menlo, monospace;
  padding: 4px 8px;
  border-radius: 5px;
  cursor: pointer;
  transition: background-color 0.12s ease;
}
.slide__btn:hover:not(:disabled) {
  background: var(--slide-btn-hover);
}
.slide__btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.slide__btn--icon {
  padding: 4px 6px;
  min-width: 22px;
  text-align: center;
}
.slide__btn--pct {
  font-variant-numeric: tabular-nums;
  min-width: 44px;
  text-align: center;
}
.slide__hint {
  display: inline;
  font-size: 11px;
  pointer-events: none;
}
.slide__help {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}
.slide__help-card {
  background: var(--slide-bg);
  color: var(--slide-fg);
  border: 1px solid var(--slide-border);
  padding: 32px 40px;
  border-radius: 12px;
  max-width: 560px;
  font-size: 15px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
}
.slide__help-card h2 {
  margin: 0 0 18px;
  font-size: 18px;
  color: var(--slide-accent);
}
.slide__help-card table {
  width: 100%;
  border-collapse: collapse;
}
.slide__help-card td {
  padding: 6px 0;
  vertical-align: top;
}
.slide__help-card td:first-child {
  color: var(--slide-muted);
  width: 50%;
}
.slide__help-card td:last-child {
  font-family: ui-monospace, Menlo, monospace;
  font-size: 13px;
}
.slide__help-foot {
  margin: 18px 0 0;
  font-size: 12px;
  color: var(--slide-muted);
  border-top: 1px solid var(--slide-border);
  padding-top: 14px;
  line-height: 1.55;
}
.slide__help-foot code {
  background: var(--slide-code-bg);
  padding: 1px 6px;
  border-radius: 3px;
}
.solomd-slideshow :deep(.slide-mermaid-block) {
  display: flex;
  justify-content: center;
  align-items: center;
  margin: 0.6em auto;
  max-width: 100%;
  overflow: auto;
}
.solomd-slideshow :deep(.slide-mermaid-block svg) {
  max-width: 100%;
  max-height: 68vh;
  height: auto;
}
.solomd-slideshow :deep(.slide-mermaid-block--error) {
  color: #ef4444;
  font-size: 0.7em;
  font-family: ui-monospace, Menlo, monospace;
}
</style>
