<script lang="ts">
export interface ExcalidrawOpenDetail {
  /** Owning tab id (writeback target). */
  tabId: string;
  /** 0-based ```excalidraw fence index within the Markdown document (-1 for whole-file `.excalidraw`). */
  fenceIndex: number;
  /** Optional `id="..."` attribute on the ```excalidraw fence line. */
  boardId?: string;
  /** Initial Excalidraw scene JSON string. */
  sceneJson: string;
}

export const EXCALIDRAW_OPEN_EVENT = 'solomd:excalidraw-open';
</script>

<script setup lang="ts">
/**
 * ExcalidrawOverlay — Fullscreen interactive Excalidraw editor modal.
 *
 * Opened via `solomd:excalidraw-open` when clicking the "✎ Edit" button or
 * card of any ```excalidraw block (in CodeMirror Live Edit, Windows Plain Live
 * Edit, Split/Preview, or FormatBar quick-insert). Lazy-loads
 * `@excalidraw/excalidraw` on first open and splices edits straight back into
 * the owning tab's Markdown fence.
 */

import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import Icons from './Icons.vue';
import '../styles/panels.css';
import { useSettingsStore, themeFamily } from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import { findExcalidrawFences, replaceExcalidrawFence } from '../lib/excalidraw';
import type { ExcalidrawHandle, ExcalidrawThemeTokens } from '../lib/excalidraw-runtime';

const settings = useSettingsStore();
const tabs = useTabsStore();

const open = ref(false);
const loading = ref(false);
const loadError = ref('');
const surface = ref<HTMLDivElement | null>(null);

let handle: ExcalidrawHandle | null = null;
let current: (ExcalidrawOpenDetail & { lastBody: string }) | null = null;
let mountToken = 0;

const isZh = computed(() => (settings.language || '').toLowerCase().startsWith('zh'));
const titleLabel = computed(() => (isZh.value ? 'Excalidraw 交互式画板' : 'Excalidraw Canvas'));
const doneLabel = computed(() => (isZh.value ? '完成' : 'Done'));
const loadingLabel = computed(() => (isZh.value ? '正在加载 Excalidraw 画板…' : 'Loading Excalidraw…'));

function currentTheme(): ExcalidrawThemeTokens {
  return {
    colorScheme: themeFamily(settings.theme) === 'dark' ? 'dark' : 'light',
    locale: settings.language || 'en',
  };
}

function applyWriteback(nextSceneJson: string) {
  if (!current) return;
  const tab = tabs.tabs.find((x) => x.id === current!.tabId);
  if (!tab) return;
  if (current.fenceIndex < 0) {
    if (nextSceneJson !== tab.content) {
      tabs.setContent(current.tabId, nextSceneJson);
      current.lastBody = nextSceneJson;
    }
    return;
  }
  const nextDoc = replaceExcalidrawFence(
    tab.content || '',
    {
      fenceIndex: current.fenceIndex,
      boardId: current.boardId,
      expectedBody: current.lastBody,
    },
    nextSceneJson,
  );
  if (nextDoc !== tab.content) {
    tabs.setContent(current.tabId, nextDoc);
    current.lastBody = nextSceneJson;
  }
}

async function onOpen(e: Event) {
  const detail = (e as CustomEvent<ExcalidrawOpenDetail>).detail;
  if (!detail) return;

  if (handle) {
    try {
      handle.flush();
      handle.destroy();
    } catch {
      /* ignore */
    }
    handle = null;
  }

  // Re-read the freshest fence body from the tab in case previous edits updated it.
  let freshScene = detail.sceneJson || '{}';
  const tab = tabs.tabs.find((x) => x.id === detail.tabId);
  if (tab && detail.fenceIndex >= 0) {
    const fences = findExcalidrawFences(tab.content || '');
    const byId = detail.boardId ? fences.find((f) => f.boardId === detail.boardId) : undefined;
    const matched = byId ?? fences[detail.fenceIndex];
    if (matched) {
      freshScene = matched.body;
    }
  } else if (tab && detail.fenceIndex < 0) {
    freshScene = tab.content || '{}';
  }

  current = {
    ...detail,
    sceneJson: freshScene,
    lastBody: freshScene,
  };
  loadError.value = '';
  open.value = true;
  loading.value = true;
  const token = ++mountToken;
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }

  await Promise.resolve();
  requestAnimationFrame(async () => {
    if (token !== mountToken || !surface.value || !current) return;
    try {
      const { mountExcalidraw } = await import('../lib/excalidraw-runtime');
      const mounted = await mountExcalidraw(surface.value, {
        sceneJson: current.sceneJson,
        theme: currentTheme(),
        onSceneChange: (nextJson) => {
          applyWriteback(nextJson);
        },
      });
      if (token !== mountToken) {
        try {
          mounted.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      handle = mounted;
    } catch (err) {
      loadError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (token === mountToken) loading.value = false;
    }
  });
}

function close() {
  mountToken++;
  try {
    handle?.flush();
    handle?.destroy();
  } catch {
    /* ignore */
  }
  handle = null;
  open.value = false;
  loading.value = false;
  loadError.value = '';
  current = null;
}

function onKeydown(e: KeyboardEvent) {
  if (!open.value || e.key !== 'Escape') return;
  const overlayEl = document.querySelector('.excalidraw-overlay');
  const active = document.activeElement as HTMLElement | null;
  // Only yield Escape to inputs/textareas INSIDE the Excalidraw overlay (e.g.
  // inline text shapes); never let stale focus on CodeMirror behind the modal block Esc.
  if (
    active &&
    overlayEl?.contains(active) &&
    (active.tagName === 'TEXTAREA' ||
      active.tagName === 'INPUT' ||
      active.isContentEditable ||
      active.classList.contains('excalidraw-wysiwyg'))
  ) {
    return;
  }
  if (
    document.querySelector(
      '.excalidraw-overlay .excalidraw .Modal, .excalidraw-overlay .excalidraw .context-menu, .excalidraw-overlay .excalidraw .popover',
    )
  ) {
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  close();
}

watch(
  () => [themeFamily(settings.theme), settings.language] as const,
  () => {
    if (open.value && handle) {
      handle.setTheme(currentTheme());
    }
  },
);

onMounted(() => {
  window.addEventListener(EXCALIDRAW_OPEN_EVENT, onOpen);
  window.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  window.removeEventListener(EXCALIDRAW_OPEN_EVENT, onOpen);
  window.removeEventListener('keydown', onKeydown, true);
  close();
});
</script>

<template>
  <div v-if="open" class="excalidraw-overlay" data-excalidraw-overlay>
    <div class="excalidraw-overlay__bar" data-tauri-drag-region>
      <span class="excalidraw-overlay__title" data-tauri-drag-region>{{ titleLabel }}</span>
      <button
        class="excalidraw-overlay__done rp-btn"
        type="button"
        @click="close"
        :title="`${doneLabel} (Esc)`"
      >
        <Icons name="check" :size="14" />
        {{ doneLabel }}
      </button>
    </div>
    <div ref="surface" class="excalidraw-overlay__surface">
      <div v-if="loading" class="excalidraw-overlay__status">
        <span class="excalidraw-overlay__spinner" aria-hidden="true"></span>
        <span>{{ loadingLabel }}</span>
      </div>
      <div v-else-if="loadError" class="excalidraw-overlay__status excalidraw-overlay__status--error">
        <span>{{ loadError }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.excalidraw-overlay {
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}
.excalidraw-overlay__bar {
  position: relative;
  flex: 0 0 var(--header-h, 40px);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 12px;
  border-bottom: var(--bd-hair, 1px solid var(--border));
  background: var(--bg);
  user-select: none;
  -webkit-user-select: none;
}
.excalidraw-overlay__title {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  max-width: 50%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.excalidraw-overlay__done {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
}
.excalidraw-overlay__surface {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  height: 100%;
}
.excalidraw-overlay__status {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-3);
  font-size: 13px;
  pointer-events: none;
}
.excalidraw-overlay__status--error {
  color: var(--danger, #d64545);
}
.excalidraw-overlay__spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--fill-2, rgba(128, 128, 128, 0.25));
  border-top-color: var(--accent, #3b82f6);
  border-radius: 50%;
  animation: excalidraw-overlay-spin 0.7s linear infinite;
}
@keyframes excalidraw-overlay-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
