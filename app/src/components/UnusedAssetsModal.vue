<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '../stores/workspace';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';

interface UnusedAssetEntry {
  relPath: string;
  name: string;
  size: number;
  modifiedMs: number;
}

interface UnusedAssetsScanResult {
  scannedAssets: number;
  scannedNotes: number;
  unused: UnusedAssetEntry[];
  totalUnusedBytes: number;
}

interface CleanupAssetsResult {
  deleted: string[];
  failed: string[];
  freedBytes: number;
}

const open = defineModel<boolean>({ required: true });
const workspace = useWorkspaceStore();
const toasts = useToastsStore();
const { t } = useI18n();

const scanning = ref(false);
const cleaning = ref(false);
const errorMsg = ref('');
const scanResult = ref<UnusedAssetsScanResult | null>(null);
const selectedPaths = ref<Set<string>>(new Set());
const backdropPressStarted = ref(false);

const folderPath = computed(() => workspace.currentFolder || '');

const selectedCount = computed(() => selectedPaths.value.size);
const selectedBytes = computed(() => {
  if (!scanResult.value) return 0;
  let total = 0;
  for (const item of scanResult.value.unused) {
    if (selectedPaths.value.has(item.relPath)) total += item.size;
  }
  return total;
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(ms: number): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleDateString();
  } catch {
    return '';
  }
}

async function runScan() {
  if (!folderPath.value) {
    scanResult.value = null;
    errorMsg.value = t('unusedAssets.noWorkspace');
    return;
  }
  scanning.value = true;
  errorMsg.value = '';
  try {
    const res = await invoke<UnusedAssetsScanResult>('scan_unused_assets', {
      workspace: folderPath.value,
    });
    scanResult.value = res;
    selectedPaths.value = new Set(res.unused.map((u) => u.relPath));
  } catch (err) {
    errorMsg.value = String(err);
  } finally {
    scanning.value = false;
  }
}

function toggleSelectAll() {
  if (!scanResult.value) return;
  if (selectedPaths.value.size === scanResult.value.unused.length) {
    selectedPaths.value = new Set();
  } else {
    selectedPaths.value = new Set(scanResult.value.unused.map((u) => u.relPath));
  }
}

function toggleItem(relPath: string) {
  const next = new Set(selectedPaths.value);
  if (next.has(relPath)) next.delete(relPath);
  else next.add(relPath);
  selectedPaths.value = next;
}

async function runCleanup() {
  if (!folderPath.value || selectedPaths.value.size === 0 || cleaning.value) return;
  cleaning.value = true;
  errorMsg.value = '';
  try {
    const res = await invoke<CleanupAssetsResult>('cleanup_unused_assets', {
      workspace: folderPath.value,
      relPaths: Array.from(selectedPaths.value),
    });
    if (res.deleted.length > 0) {
      toasts.success(
        t('unusedAssets.cleanedToast', {
          count: res.deleted.length,
          size: formatBytes(res.freedBytes),
        }),
      );
      // #759 — Notify auto-sync & FileTree so cloud/other devices propagate the deletion
      window.dispatchEvent(
        new CustomEvent('solomd:workspace-mutated', {
          detail: { kind: 'cleanup-unused-assets', paths: res.deleted },
        }),
      );
    }
    if (res.failed.length > 0) {
      errorMsg.value = res.failed.slice(0, 3).join('\n');
    }
    await runScan();
  } catch (err) {
    errorMsg.value = String(err);
  } finally {
    cleaning.value = false;
  }
}

function onBackdropMousedown(ev: MouseEvent) {
  backdropPressStarted.value = ev.target === ev.currentTarget;
}
function onBackdropClick(ev: MouseEvent) {
  if (backdropPressStarted.value && ev.target === ev.currentTarget) {
    open.value = false;
  }
  backdropPressStarted.value = false;
}

watch(
  open,
  (val) => {
    if (val) void runScan();
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="unused-assets-backdrop"
    @mousedown="onBackdropMousedown"
    @click="onBackdropClick"
  >
    <div class="unused-assets-dialog" role="dialog" aria-modal="true">
      <header class="unused-assets-header">
        <div>
          <h3>{{ t('unusedAssets.title') }}</h3>
          <p class="unused-assets-subtitle">{{ t('unusedAssets.subtitle') }}</p>
        </div>
        <button type="button" class="unused-assets-close" @click="open = false">×</button>
      </header>

      <div class="unused-assets-body">
        <div v-if="errorMsg" class="unused-assets-error">{{ errorMsg }}</div>
        <div v-else-if="scanning" class="unused-assets-state">{{ t('unusedAssets.scanning') }}</div>
        <template v-else-if="scanResult">
          <div class="unused-assets-summary">
            <span>
              {{
                t('unusedAssets.summary', {
                  notes: scanResult.scannedNotes,
                  assets: scanResult.scannedAssets,
                  unused: scanResult.unused.length,
                  size: formatBytes(scanResult.totalUnusedBytes),
                })
              }}
            </span>
            <div class="unused-assets-summary-actions">
              <button
                v-if="scanResult.unused.length > 0"
                type="button"
                class="unused-assets-link-btn"
                @click="toggleSelectAll"
              >
                {{
                  selectedCount === scanResult.unused.length
                    ? t('unusedAssets.deselectAll')
                    : t('unusedAssets.selectAll')
                }}
              </button>
              <button type="button" class="unused-assets-link-btn" @click="runScan">
                {{ t('unusedAssets.rescan') }}
              </button>
            </div>
          </div>

          <div v-if="scanResult.unused.length === 0" class="unused-assets-state">
            {{ t('unusedAssets.empty') }}
          </div>

          <ul v-else class="unused-assets-list">
            <li
              v-for="item in scanResult.unused"
              :key="item.relPath"
              class="unused-assets-item"
              @click="toggleItem(item.relPath)"
            >
              <input
                type="checkbox"
                :checked="selectedPaths.has(item.relPath)"
                @click.stop
                @change="toggleItem(item.relPath)"
              />
              <span class="unused-assets-path" :title="item.relPath">{{ item.relPath }}</span>
              <span class="unused-assets-meta">
                {{ formatBytes(item.size) }}
                <template v-if="item.modifiedMs"> · {{ formatDate(item.modifiedMs) }}</template>
              </span>
            </li>
          </ul>
        </template>
      </div>

      <footer class="unused-assets-footer">
        <span class="unused-assets-sync-hint">{{ t('unusedAssets.syncHint') }}</span>
        <div class="unused-assets-footer-btns">
          <button type="button" class="unused-assets-btn" @click="open = false">
            {{ t('unusedAssets.close') }}
          </button>
          <button
            type="button"
            class="unused-assets-btn unused-assets-btn--danger"
            :disabled="cleaning || scanning || selectedCount === 0"
            @click="runCleanup"
          >
            {{
              cleaning
                ? t('unusedAssets.cleaning')
                : t('unusedAssets.cleanSelected', {
                    count: selectedCount,
                    size: formatBytes(selectedBytes),
                  })
            }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.unused-assets-backdrop {
  position: fixed;
  inset: 0;
  z-index: 950;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(2px);
}
.unused-assets-dialog {
  width: min(640px, 92vw);
  max-height: 82vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
  overflow: hidden;
}
.unused-assets-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--border);
}
.unused-assets-header h3 {
  margin: 0;
  font-size: 16px;
}
.unused-assets-subtitle {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--text-3);
}
.unused-assets-close {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
}
.unused-assets-close:hover {
  background: var(--fill-1);
}
.unused-assets-body {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
  padding: 14px 20px;
}
.unused-assets-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 12.5px;
  color: var(--text-2);
}
.unused-assets-summary-actions {
  display: flex;
  gap: 8px;
}
.unused-assets-link-btn {
  border: none;
  background: transparent;
  color: var(--accent-text, var(--accent));
  font-size: 12.5px;
  cursor: pointer;
  padding: 2px 4px;
}
.unused-assets-link-btn:hover {
  text-decoration: underline;
}
.unused-assets-state {
  padding: 36px 12px;
  text-align: center;
  color: var(--text-3);
  font-size: 13.5px;
}
.unused-assets-error {
  padding: 12px;
  border-radius: 8px;
  background: color-mix(in srgb, #dc2626 10%, transparent);
  color: #dc2626;
  font-size: 13px;
  white-space: pre-wrap;
}
.unused-assets-list {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.unused-assets-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  font-size: 13px;
}
.unused-assets-item:last-child {
  border-bottom: none;
}
.unused-assets-item:hover {
  background: var(--fill-1);
}
.unused-assets-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
}
.unused-assets-meta {
  color: var(--text-3);
  font-size: 11.5px;
  white-space: nowrap;
}
.unused-assets-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px;
  border-top: 1px solid var(--border);
  background: var(--bg-elev);
}
.unused-assets-sync-hint {
  font-size: 11.5px;
  color: var(--text-3);
}
.unused-assets-footer-btns {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.unused-assets-btn {
  padding: 6px 14px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
}
.unused-assets-btn--danger {
  background: #dc2626;
  border-color: #dc2626;
  color: #fff;
}
.unused-assets-btn--danger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
