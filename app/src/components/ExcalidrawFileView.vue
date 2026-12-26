<script setup lang="ts">
/**
 * ExcalidrawFileView — Direct interactive Excalidraw canvas for standalone
 * `.excalidraw` / `.excalidraw.json` files opened in a tab.
 */

import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import type { Tab } from '../types';
import { useSettingsStore, themeFamily } from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import type { ExcalidrawHandle, ExcalidrawThemeTokens } from '../lib/excalidraw-runtime';

const props = defineProps<{
  tab: Tab;
  readOnly?: boolean;
}>();

const settings = useSettingsStore();
const tabs = useTabsStore();

const surface = ref<HTMLDivElement | null>(null);
const loading = ref(true);
let handle: ExcalidrawHandle | null = null;
let mountToken = 0;
let lastEmitted = '';

const loadingLabel = computed(() =>
  (settings.language || '').toLowerCase().startsWith('zh')
    ? '正在加载 Excalidraw 画板…'
    : 'Loading Excalidraw…',
);

function currentTheme(): ExcalidrawThemeTokens {
  return {
    colorScheme: themeFamily(settings.theme) === 'dark' ? 'dark' : 'light',
    locale: settings.language || 'en',
  };
}

async function mountForCurrentTab() {
  if (handle) {
    try {
      handle.flush();
      handle.destroy();
    } catch {
      /* ignore */
    }
    handle = null;
  }
  const el = surface.value;
  if (!el) return;
  loading.value = true;
  const token = ++mountToken;
  const targetTabId = props.tab.id;
  const initialContent = props.tab.content || '{}';
  lastEmitted = initialContent.trim();

  try {
    const { mountExcalidraw } = await import('../lib/excalidraw-runtime');
    const mounted = await mountExcalidraw(el, {
      sceneJson: initialContent,
      theme: currentTheme(),
      readOnly: Boolean(props.readOnly),
      onSceneChange: (nextJson) => {
        lastEmitted = nextJson.trim();
        const cur = tabs.tabs.find((x) => x.id === targetTabId);
        if (cur && cur.content !== nextJson) {
          tabs.setContent(targetTabId, nextJson);
        }
      },
    });
    if (token !== mountToken) {
      mounted.destroy();
      return;
    }
    handle = mounted;
  } finally {
    if (token === mountToken) loading.value = false;
  }
}

watch(
  () => props.tab.id,
  () => {
    void mountForCurrentTab();
  },
);

watch(
  () => props.tab.content,
  (next) => {
    const trimmed = (next || '').trim();
    if (handle && trimmed && trimmed !== lastEmitted) {
      lastEmitted = trimmed;
      handle.loadScene(next || '{}');
    }
  },
);

watch(
  () => [themeFamily(settings.theme), settings.language] as const,
  () => {
    handle?.setTheme(currentTheme());
  },
);

onMounted(() => {
  void mountForCurrentTab();
});

onBeforeUnmount(() => {
  mountToken++;
  try {
    handle?.flush();
    handle?.destroy();
  } catch {
    /* ignore */
  }
  handle = null;
});
</script>

<template>
  <div class="excalidraw-file-view">
    <div ref="surface" class="excalidraw-file-view__surface"></div>
    <div v-if="loading" class="excalidraw-file-view__loading">
      <span class="excalidraw-file-view__spinner" aria-hidden="true"></span>
      <span>{{ loadingLabel }}</span>
    </div>
  </div>
</template>

<style scoped>
.excalidraw-file-view {
  position: relative;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.excalidraw-file-view__surface {
  position: absolute;
  inset: 0;
}
.excalidraw-file-view__loading {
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
.excalidraw-file-view__spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--fill-2, rgba(128, 128, 128, 0.25));
  border-top-color: var(--accent, #3b82f6);
  border-radius: 50%;
  animation: excalidraw-file-spin 0.7s linear infinite;
}
@keyframes excalidraw-file-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
