<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import Icon from './Icons.vue';
import { useSettingsStore } from '../stores/settings';
import {
  canUseHtmlPreviewProtocol,
  htmlPreviewSrc,
  htmlSandboxAttr,
} from '../lib/html-preview';

const props = withDefaults(
  defineProps<{
    source: string;
    fileName?: string;
    filePath?: string;
    skin?: 'default' | 'reading';
  }>(),
  { skin: 'default' },
);

const settings = useSettingsStore();
const isZh = computed(() => settings.language === 'zh');

// #785 — Strict sandbox by default: scripts disabled (`sandbox=""`), never
// `allow-same-origin`. Users can explicitly opt in to sandboxed scripts per
// document (`sandbox="allow-scripts"`, opaque null origin).
// #859 — The opt-in is keyed by absolute file path and persisted, so it
// survives Preview ⇄ Reading switches and restarts.
const allowScripts = computed(
  () => !!props.filePath && settings.htmlPreviewAllowScripts?.[props.filePath] === true,
);
const iframeKey = ref(0);
const sandboxAttr = computed(() => htmlSandboxAttr(allowScripts.value));

// #859 — Desktop serves the document from the dedicated `solomd-html`
// protocol so its own CSP (CDN allowlist) applies instead of the app CSP.
const useProtocol = canUseHtmlPreviewProtocol();
const previewToken = ref<string | null>(null);
const protocolFailed = ref(false);
let registerSeq = 0;

async function registerPreview(): Promise<void> {
  if (!useProtocol) return;
  const seq = ++registerSeq;
  try {
    const token = await invoke<string>('html_preview_register', {
      html: renderedHtml.value,
      allowScripts: allowScripts.value,
    });
    if (seq !== registerSeq) {
      void invoke('html_preview_release', { token });
      return;
    }
    const previous = previewToken.value;
    previewToken.value = token;
    protocolFailed.value = false;
    if (previous) void invoke('html_preview_release', { token: previous });
    iframeKey.value += 1;
  } catch {
    if (seq === registerSeq) {
      protocolFailed.value = true;
      iframeKey.value += 1;
    }
  }
}

const previewSrc = computed(() =>
  useProtocol && previewToken.value && !protocolFailed.value
    ? htmlPreviewSrc(previewToken.value)
    : undefined,
);
const previewSrcdoc = computed(() =>
  previewSrc.value ? undefined : renderedHtml.value,
);

const renderedHtml = ref(props.source || '');
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => props.source,
  (next) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (!renderedHtml.value && next) {
      renderedHtml.value = next;
      return;
    }
    debounceTimer = setTimeout(() => {
      renderedHtml.value = next || '';
      debounceTimer = null;
    }, 120);
  },
);

watch(
  () => props.fileName,
  () => {
    iframeKey.value += 1;
    renderedHtml.value = props.source || '';
  },
);

watch(renderedHtml, () => void registerPreview());
watch(allowScripts, () => void registerPreview());
void registerPreview();

onBeforeUnmount(() => {
  registerSeq += 1;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (previewToken.value) void invoke('html_preview_release', { token: previewToken.value });
});

function toggleScripts() {
  if (!props.filePath) return;
  settings.setHtmlPreviewAllowScripts(props.filePath, !allowScripts.value);
}

function reloadFrame() {
  renderedHtml.value = props.source || '';
  if (useProtocol) void registerPreview();
  iframeKey.value += 1;
}
</script>

<template>
  <div class="html-preview" :class="{ 'html-preview--reading': skin === 'reading' }">
    <div class="html-preview__bar">
      <span class="html-preview__badge">
        {{ isZh ? 'HTML 实时预览 · 沙盒隔离' : 'HTML Live Preview · Sandboxed' }}
      </span>
      <div class="html-preview__actions">
        <button
          type="button"
          class="html-preview__btn"
          :class="{ 'is-active': allowScripts }"
          :aria-pressed="allowScripts"
          :title="
            isZh
              ? '允许在沙盒内执行页面脚本（仍严格隔离，无法访问应用权限与本地接口）'
              : 'Allow scripts inside the isolated sandbox (opaque origin; cannot access app APIs)'
          "
          @click="toggleScripts"
        >
          {{
            allowScripts
              ? (isZh ? '已允许脚本（沙盒）' : 'Scripts: On (Sandboxed)')
              : (isZh ? '脚本已禁用 · 点击启用' : 'Scripts: Blocked')
          }}
        </button>
        <button
          type="button"
          class="html-preview__btn html-preview__btn--icon"
          :title="isZh ? '重新加载预览' : 'Reload preview'"
          :aria-label="isZh ? '重新加载预览' : 'Reload preview'"
          @click="reloadFrame"
        >
          <Icon name="refresh" :size="13" />
        </button>
      </div>
    </div>
    <iframe
      :key="iframeKey"
      class="html-preview__frame"
      :src="previewSrc"
      :srcdoc="previewSrcdoc"
      :sandbox="sandboxAttr"
      referrerpolicy="no-referrer"
      :title="fileName || 'HTML Preview'"
    />
  </div>
</template>

<style scoped>
.html-preview {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.html-preview__bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: var(--bd-hair, 1px solid var(--border));
  background: var(--bg-sidebar, var(--bg));
  font-size: 12px;
  color: var(--text-2, var(--text-muted));
}
.html-preview--reading .html-preview__bar {
  padding-right: 120px;
}
.html-preview__badge {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}
.html-preview__actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.html-preview__btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-2, var(--text));
  font-size: 11px;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.html-preview__btn:hover {
  background: var(--bg-hover, var(--fill-1));
  color: var(--text);
}
.html-preview__btn.is-active {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.html-preview__btn--icon {
  padding: 0 6px;
}
.html-preview__frame {
  flex: 1;
  width: 100%;
  height: 100%;
  border: 0;
  background: #ffffff;
  min-height: 0;
}
</style>
