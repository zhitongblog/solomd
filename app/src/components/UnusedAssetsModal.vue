<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '../stores/workspace';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';
import { isMobile } from '../lib/platform';
import { parentDirOf } from '../lib/new-file-target';
import { revealInFileManager } from '../lib/reveal-in-file-manager';
import { isSafPath } from '../lib/saf-fs';

interface UnusedAssetEntry {
  relPath: string;
  name: string;
  size: number;
  modifiedMs: number;
  isImage?: boolean;
  bucket?: string;
}

interface UnusedAssetsScanResult {
  scannedAssets: number;
  scannedNotes: number;
  unused: UnusedAssetEntry[];
  totalUnusedBytes: number;
  scannedDirs?: string[];
}

interface CleanupAssetsResult {
  deleted: string[];
  failed: string[];
  freedBytes: number;
}

const open = defineModel<boolean>({ required: true });
const workspace = useWorkspaceStore();
const tabs = useTabsStore();
const settings = useSettingsStore();
const toasts = useToastsStore();
const { t } = useI18n();

const isZh = computed(() => (settings.language || '').startsWith('zh'));
const scanning = ref(false);
const cleaning = ref(false);
const errorMsg = ref('');
const scanResult = ref<UnusedAssetsScanResult | null>(null);
const selectedPaths = ref<Set<string>>(new Set());
const backdropPressStarted = ref(false);
const includeLooseImages = ref(false);
const filterQuery = ref('');
const previewItem = ref<UnusedAssetEntry | null>(null);
const brokenThumbs = ref<Set<string>>(new Set());

/** Prefer the open workspace folder; if none is open, fall back to the active saved note's folder. */
const folderPath = computed(() => {
  if (workspace.currentFolder && !isSafPath(workspace.currentFolder)) {
    return workspace.currentFolder;
  }
  const activePath = tabs.activeTab?.filePath;
  if (activePath && !isSafPath(activePath)) {
    const dir = parentDirOf(activePath);
    if (dir && !/^[A-Za-z]:$/.test(dir)) return dir;
  }
  return '';
});

const extraAssetDirs = computed<string[]>(() => {
  const dirs: string[] = [];
  const dirName = (settings.assetsDirName || '').trim();
  if (dirName) dirs.push(dirName);
  const customPath = (settings.attachmentCustomPath || '').trim();
  if (customPath) dirs.push(customPath);
  return dirs;
});

const filteredUnused = computed(() => {
  const items = scanResult.value?.unused ?? [];
  const q = filterQuery.value.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (item) =>
      item.relPath.toLowerCase().includes(q) || item.name.toLowerCase().includes(q),
  );
});

const selectedCount = computed(() => selectedPaths.value.size);
const selectedBytes = computed(() => {
  if (!scanResult.value) return 0;
  let total = 0;
  for (const item of scanResult.value.unused) {
    if (selectedPaths.value.has(item.relPath)) total += item.size;
  }
  return total;
});

function absPathFor(relPath: string): string {
  const base = folderPath.value.replace(/[\\/]+$/, '');
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  const normalizedRel = relPath.split('/').join(sep);
  return `${base}${sep}${normalizedRel}`;
}

function thumbSrcFor(item: UnusedAssetEntry): string {
  if (!item.isImage || brokenThumbs.value.has(item.relPath)) return '';
  try {
    return convertFileSrc(absPathFor(item.relPath));
  } catch {
    return '';
  }
}

function onThumbError(relPath: string) {
  const next = new Set(brokenThumbs.value);
  next.add(relPath);
  brokenThumbs.value = next;
}

function openPreview(item: UnusedAssetEntry) {
  if (!item.isImage) return;
  previewItem.value = item;
}

async function revealAsset(item: UnusedAssetEntry) {
  try {
    await revealInFileManager(absPathFor(item.relPath));
  } catch (err) {
    toasts.error(String(err));
  }
}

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
  brokenThumbs.value = new Set();
  try {
    const res = await invoke<UnusedAssetsScanResult>('scan_unused_assets', {
      workspace: folderPath.value,
      extraAssetDirs: extraAssetDirs.value,
      includeWorkspaceImages: includeLooseImages.value,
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
  const visible = filteredUnused.value;
  const allVisibleSelected =
    visible.length > 0 && visible.every((u) => selectedPaths.value.has(u.relPath));
  const next = new Set(selectedPaths.value);
  if (allVisibleSelected) {
    for (const u of visible) next.delete(u.relPath);
  } else {
    for (const u of visible) next.add(u.relPath);
  }
  selectedPaths.value = next;
}

const allVisibleSelected = computed(() => {
  const visible = filteredUnused.value;
  return visible.length > 0 && visible.every((u) => selectedPaths.value.has(u.relPath));
});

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
      extraAssetDirs: extraAssetDirs.value,
      allowWorkspaceImages: includeLooseImages.value,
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
    previewItem.value = null;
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

function onKeydown(ev: KeyboardEvent) {
  if (!open.value) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    if (previewItem.value) previewItem.value = null;
    else open.value = false;
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

watch(includeLooseImages, () => {
  if (open.value) void runScan();
});

watch(
  open,
  (val) => {
    if (val) {
      filterQuery.value = '';
      previewItem.value = null;
      void runScan();
    }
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

      <div class="unused-assets-toolbar">
        <label class="unused-assets-scope-toggle">
          <input type="checkbox" v-model="includeLooseImages" :disabled="scanning || cleaning" />
          <span>
            {{
              isZh
                ? '同时扫描散落在笔记同级目录的未引用图片'
                : 'Also scan loose images outside attachment folders'
            }}
          </span>
        </label>
        <input
          v-if="scanResult && scanResult.unused.length > 5"
          v-model="filterQuery"
          type="search"
          class="unused-assets-filter"
          :placeholder="isZh ? '筛选文件名或路径…' : 'Filter by filename or path…'"
        />
      </div>

      <div class="unused-assets-body">
        <div v-if="errorMsg" class="unused-assets-error">{{ errorMsg }}</div>
        <div v-else-if="scanning" class="unused-assets-state">{{ t('unusedAssets.scanning') }}</div>
        <template v-else-if="scanResult">
          <div class="unused-assets-summary">
            <div class="unused-assets-summary-left">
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
              <span
                v-if="scanResult.scannedDirs && scanResult.scannedDirs.length > 0"
                class="unused-assets-dirs"
              >
                {{ isZh ? '扫描范围：' : 'Scanned: '
                }}{{
                  scanResult.scannedDirs
                    .map((d) => (d === '.' ? (isZh ? '笔记同级目录' : 'Note folders') : d))
                    .join(', ')
                }}
              </span>
            </div>
            <div class="unused-assets-summary-actions">
              <button
                v-if="filteredUnused.length > 0"
                type="button"
                class="unused-assets-link-btn"
                @click="toggleSelectAll"
              >
                {{
                  allVisibleSelected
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

          <div v-else-if="filteredUnused.length === 0" class="unused-assets-state">
            {{ isZh ? '没有匹配的未引用文件。' : 'No matching unused files.' }}
          </div>

          <ul v-else class="unused-assets-list">
            <li
              v-for="item in filteredUnused"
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
              <button
                v-if="item.isImage && thumbSrcFor(item)"
                type="button"
                class="unused-assets-thumb-btn"
                :title="isZh ? '点击查看大图' : 'Click to preview image'"
                @click.stop="openPreview(item)"
              >
                <img
                  :src="thumbSrcFor(item)"
                  :alt="item.name"
                  class="unused-assets-thumb"
                  loading="lazy"
                  @error="onThumbError(item.relPath)"
                />
              </button>
              <span v-else class="unused-assets-file-badge">{{
                item.isImage ? 'IMG' : 'FILE'
              }}</span>
              <span class="unused-assets-path" :title="item.relPath">{{ item.relPath }}</span>
              <span class="unused-assets-meta">
                {{ formatBytes(item.size) }}
                <template v-if="item.modifiedMs"> · {{ formatDate(item.modifiedMs) }}</template>
              </span>
              <button
                v-if="!isMobile()"
                type="button"
                class="unused-assets-reveal-btn"
                :title="isZh ? '在文件管理器中显示' : 'Reveal in file manager'"
                @click.stop="revealAsset(item)"
              >
                ↗
              </button>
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

    <div
      v-if="previewItem"
      class="unused-assets-lightbox"
      @click="previewItem = null"
    >
      <div class="unused-assets-lightbox-card" @click.stop>
        <img
          :src="thumbSrcFor(previewItem)"
          :alt="previewItem.name"
          class="unused-assets-lightbox-img"
        />
        <div class="unused-assets-lightbox-caption">
          <span>{{ previewItem.relPath }}</span>
          <span>{{ formatBytes(previewItem.size) }}</span>
        </div>
      </div>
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
  width: min(720px, 94vw);
  max-height: 84vh;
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
.unused-assets-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
}
.unused-assets-scope-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}
.unused-assets-filter {
  min-width: 190px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
}
.unused-assets-body {
  flex: 1;
  min-height: 180px;
  overflow-y: auto;
  padding: 14px 20px;
}
.unused-assets-summary {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 12.5px;
  color: var(--text-2);
}
.unused-assets-summary-left {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.unused-assets-dirs {
  font-size: 11.5px;
  color: var(--text-3);
}
.unused-assets-summary-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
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
  padding: 7px 12px;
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
.unused-assets-thumb-btn {
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 5px;
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--bg-elev);
  cursor: zoom-in;
  display: flex;
  align-items: center;
  justify-content: center;
}
.unused-assets-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.unused-assets-file-badge {
  width: 36px;
  height: 24px;
  flex-shrink: 0;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-3);
  font-size: 10px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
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
.unused-assets-reveal-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-3);
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
}
.unused-assets-reveal-btn:hover {
  border-color: var(--border);
  background: var(--bg);
  color: var(--text);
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
.unused-assets-lightbox {
  position: fixed;
  inset: 0;
  z-index: 980;
  background: rgba(0, 0, 0, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.unused-assets-lightbox-card {
  max-width: min(86vw, 900px);
  max-height: 86vh;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.4);
}
.unused-assets-lightbox-img {
  max-width: 100%;
  max-height: 74vh;
  object-fit: contain;
  border-radius: 6px;
}
.unused-assets-lightbox-caption {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--text-2);
  font-family: var(--font-mono);
}
</style>
