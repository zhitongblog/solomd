<script setup lang="ts">
/**
 * #637 / #677 / #687 / #689 — Sync Conflict & Snapshot Manager Modal.
 *
 * Scans the active workspace for side-by-side sync conflict copies
 * (`* (冲突副本 *).*`), shows the color-coded line diff side-by-side with the
 * live merge editor at a fixed non-jumping height, supports smart inline
 * `<<<<<<<<` diff-based merging anchored on the working copy, and confirms
 * before destructive resolution.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { confirm as tauriConfirm } from '@tauri-apps/plugin-dialog';
import { openPath } from '@tauri-apps/plugin-opener';
import DsModal from '../ui/DsModal.vue';
import DsButton from '../ui/DsButton.vue';
import { useWorkspaceStore } from '../stores/workspace';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore } from '../stores/settings';
import { useGithubSyncStore } from '../stores/githubSync';
import { useToastsStore } from '../stores/toasts';
import { samePath } from '../lib/path-key';
import {
  applyHunkChoices,
  buildSideBySideDiff,
  type SideBySideDiffResult,
  type SideBySideRow,
} from '../lib/conflict-diff';

export interface SyncConflictEntry {
  base_rel: string;
  conflict_rel: string;
  base_exists: boolean;
  conflict_mtime: number;
  conflict_size: number;
  snapshot_dir: string;
}

interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
}

interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

interface SyncConflictDiff {
  base_rel: string;
  conflict_rel: string;
  base_text: string;
  conflict_text: string;
  added_lines: number;
  removed_lines: number;
  hunks: DiffHunk[];
}

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

const workspace = useWorkspaceStore();
const tabs = useTabsStore();
const settings = useSettingsStore();
const githubSync = useGithubSyncStore();
const toasts = useToastsStore();

const zh = computed(() => settings.language?.startsWith('zh'));
const folder = computed(() => workspace.currentFolder);

const hasEffectiveCloudApiAuth = computed(() =>
  settings.cloudApiProvider === 'r2'
    ? Boolean(
        settings.cloudR2Endpoint.trim() &&
          settings.cloudR2Bucket.trim() &&
          settings.cloudR2AccessKeyId.trim() &&
          settings.cloudR2SecretAccessKey.trim(),
      )
    : Boolean(settings.cloudApiToken.trim()),
);

const hasAutoSyncEnabled = computed(() => {
  const webdavAuto = Boolean(settings.webdavEnabled && settings.webdavAutoSync && settings.webdavUrl.trim());
  const vaultAuto = Boolean(
    settings.cloudVaultAutoSync &&
      settings.cloudVaultDir.trim() &&
      (!settings.cloudVaultEncrypted || settings.cloudVaultPassphrase.trim()),
  );
  const apiAuto = Boolean(
    settings.cloudApiAutoSync &&
      hasEffectiveCloudApiAuth.value &&
      ((settings.cloudApiSyncMode === 'folder' && !settings.cloudApiEncrypted) ||
        settings.cloudApiPassphrase.trim()),
  );
  const gitAuto = Boolean(githubSync.status?.linked && githubSync.status?.auto_push);
  return webdavAuto || vaultAuto || apiAuto || gitAuto;
});

const hasAnyConfiguredSync = computed(() => {
  const webdavConfigured = Boolean(settings.webdavEnabled && settings.webdavUrl.trim());
  const vaultConfigured = Boolean(
    settings.cloudVaultDir.trim() &&
      (!settings.cloudVaultEncrypted || settings.cloudVaultPassphrase.trim()),
  );
  const apiConfigured = Boolean(
    hasEffectiveCloudApiAuth.value &&
      ((settings.cloudApiSyncMode === 'folder' && !settings.cloudApiEncrypted) ||
        settings.cloudApiPassphrase.trim()),
  );
  const gitConfigured = Boolean(githubSync.status?.linked);
  return webdavConfigured || vaultConfigured || apiConfigured || gitConfigured;
});

const loading = ref(false);
const resolving = ref(false);
const conflicts = ref<SyncConflictEntry[]>([]);
const selectedRel = ref<string | null>(null);
const diff = ref<SyncConflictDiff | null>(null);
const diffLoading = ref(false);
const mergedText = ref('');

// #804 — WinMerge / Beyond Compare-style side-by-side comparison state
const viewMode = ref<'sideBySide' | 'merge'>('sideBySide');
const onlyDiffRows = ref(false);
const wrapLines = ref(true);
const activeHunkIndex = ref(0);
const hunkChoices = ref<Record<number, 'left' | 'right' | 'both'>>({});
const manualEdited = ref(false);
const sbsScrollRef = ref<HTMLElement | null>(null);

const sideBySide = computed<SideBySideDiffResult | null>(() => {
  if (!diff.value) return null;
  return buildSideBySideDiff(diff.value.base_text, diff.value.conflict_text);
});

type VisibleSbsItem =
  | { kind: 'row'; row: SideBySideRow; rowIdx: number; isHunkStart: boolean }
  | { kind: 'fold'; key: string; hiddenCount: number };

const visibleSideBySideRows = computed<VisibleSbsItem[]>(() => {
  const sbs = sideBySide.value;
  if (!sbs) return [];
  const CONTEXT = 3;
  const keep = new Uint8Array(sbs.rows.length);
  if (!onlyDiffRows.value) {
    keep.fill(1);
  } else {
    for (const h of sbs.hunks) {
      const from = Math.max(0, h.rowStart - CONTEXT);
      const to = Math.min(sbs.rows.length - 1, h.rowEnd + CONTEXT);
      for (let i = from; i <= to; i++) keep[i] = 1;
    }
  }
  const out: VisibleSbsItem[] = [];
  let hiddenRun = 0;
  for (let i = 0; i < sbs.rows.length; i++) {
    if (!keep[i]) {
      hiddenRun += 1;
      continue;
    }
    if (hiddenRun > 0) {
      out.push({ kind: 'fold', key: `fold-${i}`, hiddenCount: hiddenRun });
      hiddenRun = 0;
    }
    const row = sbs.rows[i];
    const isHunkStart =
      row.hunkIndex >= 0 && (i === 0 || sbs.rows[i - 1].hunkIndex !== row.hunkIndex);
    out.push({ kind: 'row', row, rowIdx: i, isHunkStart });
  }
  if (hiddenRun > 0) {
    out.push({ kind: 'fold', key: `fold-end`, hiddenCount: hiddenRun });
  }
  return out;
});

function effectiveHunkChoice(hunkIndex: number): 'left' | 'right' | 'both' {
  return hunkChoices.value[hunkIndex] ?? 'left';
}

async function setHunkChoice(hunkIndex: number, choice: 'left' | 'right' | 'both') {
  if (manualEdited.value) {
    const msg = zh.value
      ? '你在「手工合并编辑」中已有自定义修改，按差异块选择将根据并排选项重新生成合并内容并覆盖手工修改，是否继续？'
      : 'You have manual edits in the Merge Editor. Picking a hunk here will regenerate the merged text and overwrite those manual edits. Continue?';
    let ok = false;
    try {
      ok = await tauriConfirm(msg, {
        title: zh.value ? '覆盖手工修改确认' : 'Overwrite Manual Edits',
        kind: 'warning',
      });
    } catch {
      ok = window.confirm(msg);
    }
    if (!ok) return;
    manualEdited.value = false;
  }
  hunkChoices.value = { ...hunkChoices.value, [hunkIndex]: choice };
  activeHunkIndex.value = hunkIndex;
  if (sideBySide.value) {
    mergedText.value = applyHunkChoices(sideBySide.value, hunkChoices.value);
  }
}

function applyManualPreset(text: string) {
  mergedText.value = text;
  manualEdited.value = true;
}

function jumpToHunk(delta: number) {
  const sbs = sideBySide.value;
  if (!sbs || sbs.hunks.length === 0) return;
  const total = sbs.hunks.length;
  activeHunkIndex.value = (activeHunkIndex.value + delta + total) % total;
  void nextTick(() => {
    const host = sbsScrollRef.value;
    if (!host) return;
    const target = host.querySelector<HTMLElement>(`[data-hunk-idx="${activeHunkIndex.value}"]`);
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

const selectedEntry = computed(
  () => conflicts.value.find((c) => c.conflict_rel === selectedRel.value) ?? null,
);

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(unix: number): string {
  if (!unix) return '';
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * #689 — Build an inline merged text anchored on `baseText`, inserting lines
 * added/modified in `conflictText` at their exact diff positions prefixed with
 * `<<<<<<<<` so the user can jump straight to every conflict mark.
 */
function buildInlineDiffMerge(baseText: string, conflictText: string): string {
  const normBase = baseText.replace(/\r\n/g, '\n');
  const normConflict = conflictText.replace(/\r\n/g, '\n');
  if (!normConflict) return normBase;
  if (!normBase) {
    return normConflict
      .split('\n')
      .map((line) => `<<<<<<<<${line}`)
      .join('\n');
  }
  const a = normBase.split('\n');
  const b = normConflict.split('\n');
  const m = a.length;
  const n = b.length;
  // Guard DP size for very large files (~2000+ lines) by falling back cleanly.
  if (m * n > 4_000_000) {
    return `${baseText}\n\n<<<<<<<<\n${conflictText}`;
  }
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push(a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      // Base-only line: keep unmarked as requested in #689.
      out.push(a[i]);
      i++;
    } else {
      // Conflict-only / modified line: insert inline with `<<<<<<<<` prefix.
      out.push(`<<<<<<<<${b[j]}`);
      j++;
    }
  }
  while (i < m) {
    out.push(a[i++]);
  }
  while (j < n) {
    out.push(`<<<<<<<<${b[j++]}`);
  }
  return out.join('\n');
}

async function reload() {
  if (!folder.value) {
    conflicts.value = [];
    selectedRel.value = null;
    diff.value = null;
    return;
  }
  loading.value = true;
  try {
    conflicts.value = await invoke<SyncConflictEntry[]>('sync_list_conflicts', {
      workspace: folder.value,
    });
    if (conflicts.value.length > 0) {
      const keep = conflicts.value.some((c) => c.conflict_rel === selectedRel.value);
      selectedRel.value = keep ? selectedRel.value : conflicts.value[0].conflict_rel;
      await loadDiff();
    } else {
      selectedRel.value = null;
      diff.value = null;
    }
  } catch (e) {
    toasts.error(String(e));
  } finally {
    loading.value = false;
  }
}

let diffSeq = 0;

async function loadDiff() {
  const entry = selectedEntry.value;
  const seq = ++diffSeq;
  if (!folder.value || !entry) {
    diff.value = null;
    diffLoading.value = false;
    return;
  }
  diffLoading.value = true;
  try {
    const res = await invoke<SyncConflictDiff>('sync_diff_conflict', {
      workspace: folder.value,
      baseRel: entry.base_rel,
      conflictRel: entry.conflict_rel,
    });
    if (seq !== diffSeq) return;
    diff.value = res;
    manualEdited.value = false;
    activeHunkIndex.value = 0;
    if (res.base_text === '' && res.conflict_text !== '') {
      // Keep UI hunk selection 100% consistent with mergedText when working copy is empty.
      hunkChoices.value = { 0: 'right' };
      mergedText.value = res.conflict_text;
    } else {
      hunkChoices.value = {};
      mergedText.value = res.base_text;
    }
  } catch (e) {
    if (seq !== diffSeq) return;
    diff.value = null;
    toasts.error(String(e));
  } finally {
    if (seq === diffSeq) {
      diffLoading.value = false;
    }
  }
}

async function selectConflict(rel: string) {
  selectedRel.value = rel;
  await loadDiff();
}

function reloadOpenBaseTab(baseRel: string, content: string) {
  if (!folder.value) return;
  const full = `${folder.value.replace(/\\/g, '/').replace(/\/+$/, '')}/${baseRel}`;
  const normalized = content.replace(/\r\n/g, '\n');
  for (const tab of tabs.tabs) {
    if (!tab.filePath) continue;
    if (samePath(tab.filePath, full)) {
      tabs.setContent(tab.id, normalized);
      tabs.markSaved(tab.id, tab.filePath);
    }
  }
}

function closeOpenConflictTab(conflictRel: string) {
  if (!folder.value) return;
  const full = `${folder.value.replace(/\\/g, '/').replace(/\/+$/, '')}/${conflictRel}`;
  for (const tab of [...tabs.tabs]) {
    if (!tab.filePath) continue;
    if (samePath(tab.filePath, full)) {
      tabs.closeTab(tab.id);
    }
  }
}

type ResolveStrategy = 'keep_base' | 'use_conflict' | 'manual_merge';
interface PendingResolveConfirm {
  strategy: ResolveStrategy;
  entry: SyncConflictEntry;
  resolvePromise: (accepted: boolean) => void;
}
const pendingResolveConfirm = ref<PendingResolveConfirm | null>(null);

function finishResolveConfirm(accepted: boolean) {
  const cur = pendingResolveConfirm.value;
  if (!cur) return;
  pendingResolveConfirm.value = null;
  cur.resolvePromise(accepted);
}

function askResolveConfirmInModal(
  strategy: ResolveStrategy,
  entry: SyncConflictEntry,
): Promise<boolean> {
  if (pendingResolveConfirm.value) {
    pendingResolveConfirm.value.resolvePromise(false);
  }
  return new Promise<boolean>((resolvePromise) => {
    pendingResolveConfirm.value = { strategy, entry, resolvePromise };
  });
}

async function resolve(strategy: ResolveStrategy) {
  const entry = selectedEntry.value;
  if (!folder.value || !entry || resolving.value) return;
  const confirmMsg = zh.value
    ? strategy === 'keep_base'
      ? `确定保留工作副本「${entry.base_rel}」并删除冲突副本「${entry.conflict_rel}」？`
      : strategy === 'use_conflict'
        ? `确定用冲突副本「${entry.conflict_rel}」覆盖工作副本「${entry.base_rel}」？（原工作副本将自动保存快照）`
        : `确定将当前手工合并内容写入「${entry.base_rel}」并删除冲突副本「${entry.conflict_rel}」？`
    : strategy === 'keep_base'
      ? `Keep working copy "${entry.base_rel}" and delete conflict copy "${entry.conflict_rel}"?`
      : strategy === 'use_conflict'
        ? `Overwrite "${entry.base_rel}" with conflict copy "${entry.conflict_rel}"? (A snapshot of the current working copy will be saved.)`
        : `Save merged content to "${entry.base_rel}" and delete conflict copy "${entry.conflict_rel}"?`;
  let ok = false;
  try {
    // #829 — Use structured in-app confirmation modal with clear write/delete
    // visual hierarchy; keep tauriConfirm fallback if modal cannot mount.
    ok = await askResolveConfirmInModal(strategy, entry);
  } catch {
    try {
      ok = await tauriConfirm(confirmMsg, {
        title: zh.value ? '确认解决同步冲突' : 'Confirm Conflict Resolution',
        kind: 'warning',
      });
    } catch {
      ok = window.confirm(confirmMsg);
    }
  }
  if (!ok) return;
  resolving.value = true;
  try {
    await invoke('sync_resolve_conflict', {
      workspace: folder.value,
      baseRel: entry.base_rel,
      conflictRel: entry.conflict_rel,
      strategy,
      mergedContent: strategy === 'manual_merge' ? mergedText.value : null,
    });
    if (strategy === 'use_conflict' && diff.value) {
      reloadOpenBaseTab(entry.base_rel, diff.value.conflict_text);
    } else if (strategy === 'manual_merge') {
      reloadOpenBaseTab(entry.base_rel, mergedText.value);
    }
    closeOpenConflictTab(entry.conflict_rel);
    const resolvedFullPath = `${folder.value.replace(/\\/g, '/').replace(/\/+$/, '')}/${entry.base_rel.replace(/^\/+/, '')}`;
    const willAutoUpload = hasAutoSyncEnabled.value;
    toasts.success(
      zh.value
        ? (strategy === 'keep_base'
            ? '已保留工作副本并移除冲突副本'
            : strategy === 'use_conflict'
              ? '已采用冲突副本覆盖工作副本（原版本已保存快照）'
              : '已保存手工合并结果并移除冲突副本') +
          (willAutoUpload ? '，正在同步上传到云端…' : '')
        : willAutoUpload
          ? 'Conflict resolved — uploading working copy to cloud…'
          : 'Conflict resolved',
    );
    window.dispatchEvent(new CustomEvent('solomd:refresh-tree'));
    // #810 — Trigger workspace sync push (and AutoGit commit when enabled) after
    // resolving a conflict so the repaired working copy is uploaded to the cloud
    // and peer devices receive the latest content on their next pull.
    window.dispatchEvent(
      new CustomEvent('solomd:workspace-mutated', {
        detail: {
          path: resolvedFullPath,
          workspace: folder.value,
          source: 'conflict-resolved',
          strategy,
        },
      }),
    );
    await reload();
  } catch (e) {
    toasts.error(String(e));
  } finally {
    resolving.value = false;
  }
}

function pushResolvedToCloud() {
  if (!folder.value) return;
  window.dispatchEvent(
    new CustomEvent('solomd:trigger-sync-push', {
      detail: { workspace: folder.value, source: 'conflict-modal' },
    }),
  );
}

async function openSnapshotDir() {
  if (!folder.value) return;
  try {
    const dir = await invoke<string>('sync_ensure_snapshot_dir', {
      workspace: folder.value,
    });
    await openPath(dir);
  } catch (e) {
    toasts.error(String(e));
  }
}

function onResolveConfirmKeyCapture(e: KeyboardEvent) {
  // #832 — While the "同步冲突修复确认" modal is open, Space or Enter confirms
  // immediately (unless explicit focus is on Cancel or Close ×), while Esc cancels.
  if (!pendingResolveConfirm.value) return;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const isConfirmKey =
    e.key === 'Enter' ||
    e.key === ' ' ||
    e.code === 'Space' ||
    e.code === 'NumpadEnter';
  if (!isConfirmKey) return;
  const active = document.activeElement as HTMLElement | null;
  if (active?.closest('[data-scm-confirm-cancel], .ds-modal__close')) return;
  e.preventDefault();
  e.stopPropagation();
  finishResolveConfirm(true);
}

onMounted(() => {
  window.addEventListener('keydown', onResolveConfirmKeyCapture, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onResolveConfirmKeyCapture, true);
  if (pendingResolveConfirm.value) {
    finishResolveConfirm(false);
  }
});

watch(
  () => props.modelValue,
  (open) => {
    if (open) void reload();
  },
  { immediate: true },
);
</script>

<template>
  <DsModal
    class="sync-conflict-modal"
    :model-value="props.modelValue"
    :title="zh ? '同步冲突与快照管理' : 'Sync Conflict & Snapshot Manager'"
    width="1120px"
    :resizable="true"
    :draggable="true"
    :min-width="760"
    :min-height="500"
    persist-key="solomd.modal.syncConflict.v1"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="scm">
      <div class="scm__bar">
        <span class="scm__summary">
          {{
            zh
              ? `当前工作区共检测到 ${conflicts.length} 个冲突副本`
              : `${conflicts.length} conflict copy(ies) detected in workspace`
          }}
        </span>
        <div class="scm__bar-actions">
          <DsButton
            v-if="hasAnyConfiguredSync && folder"
            variant="ghost"
            size="sm"
            :disabled="loading || resolving"
            @click="pushResolvedToCloud"
          >
            {{ zh ? '同步上传到云端' : 'Upload to Cloud' }}
          </DsButton>
          <DsButton variant="ghost" size="sm" @click="openSnapshotDir">
            {{ zh ? '打开快照目录' : 'Open Snapshot Dir' }}
          </DsButton>
          <DsButton variant="ghost" size="sm" :disabled="loading" @click="reload">
            {{ zh ? '刷新' : 'Refresh' }}
          </DsButton>
        </div>
      </div>

      <div v-if="!folder" class="scm__empty">
        {{ zh ? '请先打开一个工作区文件夹。' : 'Open a workspace folder first.' }}
      </div>
      <div v-else-if="loading" class="scm__empty">
        {{ zh ? '正在扫描冲突副本…' : 'Scanning conflict copies…' }}
      </div>
      <div v-else-if="conflicts.length === 0" class="scm__empty">
        {{ zh ? '当前工作区没有未处理的同步冲突副本。' : 'No unresolved sync conflict copies in this workspace.' }}
      </div>

      <div v-else class="scm__body">
        <aside class="scm__list">
          <button
            v-for="c in conflicts"
            :key="c.conflict_rel"
            type="button"
            class="scm__item"
            :class="{ 'is-active': c.conflict_rel === selectedRel }"
            @click="selectConflict(c.conflict_rel)"
          >
            <span class="scm__item-base">{{ c.base_rel }}</span>
            <span class="scm__item-conflict">{{ c.conflict_rel }}</span>
            <span class="scm__item-meta">{{ formatTime(c.conflict_mtime) }} · {{ formatSize(c.conflict_size) }}</span>
          </button>
        </aside>

        <section v-if="selectedEntry" class="scm__detail">
          <div class="scm__paths">
            <div><strong>{{ zh ? '工作副本：' : 'Working copy:' }}</strong> <code>{{ selectedEntry.base_rel }}</code></div>
            <div><strong>{{ zh ? '冲突副本：' : 'Conflict copy:' }}</strong> <code>{{ selectedEntry.conflict_rel }}</code></div>
            <div><strong>{{ zh ? '快照位置：' : 'Snapshots:' }}</strong> <code>{{ selectedEntry.snapshot_dir }}</code></div>
          </div>

          <div v-if="diffLoading" class="scm__empty">{{ zh ? '正在计算差异…' : 'Computing diff…' }}</div>

          <template v-else-if="diff">
            <div class="scm__modebar">
              <div class="scm__tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  class="scm__tab"
                  :class="{ 'is-active': viewMode === 'sideBySide' }"
                  @click="viewMode = 'sideBySide'"
                >
                  {{ zh ? '并排比对' : 'Side-by-Side Diff' }}
                </button>
                <button
                  type="button"
                  role="tab"
                  class="scm__tab"
                  :class="{ 'is-active': viewMode === 'merge' }"
                  @click="viewMode = 'merge'"
                >
                  {{ zh ? '手工合并编辑' : 'Merge Editor' }}
                </button>
              </div>
              <div v-if="viewMode === 'sideBySide' && sideBySide" class="scm__sbs-tools">
                <span class="scm__diff-stats">
                  {{
                    zh
                      ? `${sideBySide.hunks.length} 处差异（修改 ${sideBySide.modifiedLines} / 新增 +${sideBySide.addedLines} / 删除 -${sideBySide.removedLines}）`
                      : `${sideBySide.hunks.length} hunk(s) (~${sideBySide.modifiedLines} / +${sideBySide.addedLines} / -${sideBySide.removedLines})`
                  }}
                </span>
                <DsButton
                  v-if="sideBySide.hunks.length > 0"
                  variant="ghost"
                  size="sm"
                  @click="jumpToHunk(-1)"
                >
                  {{ zh ? '↑ 上一处' : '↑ Prev' }}
                </DsButton>
                <span v-if="sideBySide.hunks.length > 0" class="scm__hunk-pos">
                  {{ activeHunkIndex + 1 }} / {{ sideBySide.hunks.length }}
                </span>
                <DsButton
                  v-if="sideBySide.hunks.length > 0"
                  variant="ghost"
                  size="sm"
                  @click="jumpToHunk(1)"
                >
                  {{ zh ? '↓ 下一处' : '↓ Next' }}
                </DsButton>
                <label class="scm__chk">
                  <input v-model="onlyDiffRows" type="checkbox" />
                  <span>{{ zh ? '仅看差异' : 'Changes only' }}</span>
                </label>
                <label class="scm__chk">
                  <input v-model="wrapLines" type="checkbox" />
                  <span>{{ zh ? '自动换行' : 'Wrap' }}</span>
                </label>
              </div>
            </div>

            <!-- #804 — WinMerge / Beyond Compare-style side-by-side line & inline diff -->
            <div v-if="viewMode === 'sideBySide' && sideBySide" class="scm__sbs-wrap">
              <div class="scm__sbs-head">
                <div class="scm__sbs-col-title">
                  {{ zh ? '左侧：当前工作副本' : 'Left: Working Copy' }}
                </div>
                <div class="scm__sbs-col-title">
                  {{ zh ? '右侧：同步冲突副本' : 'Right: Conflict Copy' }}
                </div>
              </div>
              <div
                ref="sbsScrollRef"
                class="scm__sbs-scroll"
                :class="{ 'is-nowrap': !wrapLines }"
              >
                <div v-if="sideBySide.hunks.length === 0" class="scm__empty">
                  {{ zh ? '工作副本与冲突副本内容完全一致，可直接保留工作副本。' : 'Both files have identical content.' }}
                </div>
                <template v-else>
                  <template v-for="item in visibleSideBySideRows" :key="item.kind === 'fold' ? item.key : item.rowIdx">
                    <div v-if="item.kind === 'fold'" class="scm__sbs-fold">
                      {{
                        zh
                          ? `⋯ 已折叠 ${item.hiddenCount} 行相同内容 ⋯`
                          : `⋯ ${item.hiddenCount} unchanged line(s) hidden ⋯`
                      }}
                    </div>
                    <template v-else>
                    <div
                      v-if="item.isHunkStart"
                      class="scm__sbs-hunk-bar"
                      :class="{ 'is-current': item.row.hunkIndex === activeHunkIndex }"
                      :data-hunk-idx="item.row.hunkIndex"
                    >
                      <span class="scm__sbs-hunk-label">
                        {{ zh ? `差异块 #${item.row.hunkIndex + 1}` : `Diff #${item.row.hunkIndex + 1}` }}
                      </span>
                      <div class="scm__sbs-hunk-picks">
                        <button
                          type="button"
                          class="scm__pick-btn"
                          :class="{ 'is-selected': effectiveHunkChoice(item.row.hunkIndex) === 'left' }"
                          @click="setHunkChoice(item.row.hunkIndex, 'left')"
                        >
                          {{ zh ? '采用左侧' : 'Use Left' }}
                        </button>
                        <button
                          type="button"
                          class="scm__pick-btn"
                          :class="{ 'is-selected': effectiveHunkChoice(item.row.hunkIndex) === 'right' }"
                          @click="setHunkChoice(item.row.hunkIndex, 'right')"
                        >
                          {{ zh ? '采用右侧' : 'Use Right' }}
                        </button>
                        <button
                          type="button"
                          class="scm__pick-btn"
                          :class="{ 'is-selected': effectiveHunkChoice(item.row.hunkIndex) === 'both' }"
                          @click="setHunkChoice(item.row.hunkIndex, 'both')"
                        >
                          {{ zh ? '两版保留' : 'Keep Both' }}
                        </button>
                      </div>
                    </div>
                    <div class="scm__sbs-row" :class="`scm__sbs-row--${item.row.kind}`">
                      <div
                        class="scm__sbs-cell scm__sbs-cell--left"
                        :class="{
                          'is-del': item.row.kind === 'del' || item.row.kind === 'modify',
                          'is-empty': item.row.leftLineNo === null,
                          'is-dimmed': item.row.hunkIndex >= 0 && effectiveHunkChoice(item.row.hunkIndex) === 'right',
                        }"
                      >
                        <span class="scm__sbs-ln">{{ item.row.leftLineNo ?? '' }}</span>
                        <span class="scm__sbs-code">
                          <template v-if="item.row.leftSpans">
                            <span
                              v-for="(sp, si) in item.row.leftSpans"
                              :key="si"
                              :class="sp.kind === 'del' ? 'scm__inline-del' : ''"
                            >{{ sp.text }}</span>
                          </template>
                          <template v-else>{{ item.row.leftText }}</template>
                        </span>
                      </div>
                      <div
                        class="scm__sbs-cell scm__sbs-cell--right"
                        :class="{
                          'is-add': item.row.kind === 'add' || item.row.kind === 'modify',
                          'is-empty': item.row.rightLineNo === null,
                          'is-dimmed': item.row.hunkIndex >= 0 && effectiveHunkChoice(item.row.hunkIndex) === 'left',
                        }"
                      >
                        <span class="scm__sbs-ln">{{ item.row.rightLineNo ?? '' }}</span>
                        <span class="scm__sbs-code">
                          <template v-if="item.row.rightSpans">
                            <span
                              v-for="(sp, si) in item.row.rightSpans"
                              :key="si"
                              :class="sp.kind === 'add' ? 'scm__inline-add' : ''"
                            >{{ sp.text }}</span>
                          </template>
                          <template v-else>{{ item.row.rightText }}</template>
                        </span>
                      </div>
                    </div>
                    </template>
                  </template>
                </template>
              </div>
            </div>

            <div v-else class="scm__split">
              <div class="scm__pane">
                <div class="scm__pane-head">
                  <span>{{ zh ? `差异参考 (+${diff.added_lines} / -${diff.removed_lines})` : `Diff Reference (+${diff.added_lines} / -${diff.removed_lines})` }}</span>
                </div>
                <div class="scm__diff">
                  <div v-if="diff.hunks.length === 0" class="scm__empty">
                    {{ zh ? '工作副本与冲突副本内容完全一致，可直接保留工作副本。' : 'Both files have identical content.' }}
                  </div>
                  <div v-for="(h, hi) in diff.hunks" :key="hi" class="scm__hunk">
                    <div class="scm__hunk-head">{{ h.header }}</div>
                    <pre
                      v-for="(ln, li) in h.lines"
                      :key="li"
                      class="scm__line"
                      :class="`scm__line--${ln.kind}`"
                    >{{ ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' ' }} {{ ln.text }}</pre>
                  </div>
                </div>
              </div>

              <div class="scm__pane">
                <div class="scm__pane-head">
                  <span>{{ zh ? '手工合并修复区' : 'Merge Editor' }}</span>
                  <div class="scm__merge-tools">
                    <DsButton variant="ghost" size="sm" @click="applyManualPreset(diff.base_text)">
                      {{ zh ? '填入工作副本' : 'Working' }}
                    </DsButton>
                    <DsButton variant="ghost" size="sm" @click="applyManualPreset(diff.conflict_text)">
                      {{ zh ? '填入冲突副本' : 'Conflict' }}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      @click="applyManualPreset(buildInlineDiffMerge(diff.base_text, diff.conflict_text))"
                    >
                      {{ zh ? '拼接工作&冲突副本 (<<<<<<<<)' : 'Inline Merge (<<<<<<<<)' }}
                    </DsButton>
                  </div>
                </div>
                <textarea v-model="mergedText" class="scm__textarea" spellcheck="false" @input="manualEdited = true" />
              </div>
            </div>

            <div class="scm__actions">
              <DsButton variant="ghost" size="sm" :disabled="resolving" @click="resolve('keep_base')">
                {{ zh ? '保留工作副本（删冲突副本）' : 'Keep Working Copy' }}
              </DsButton>
              <DsButton variant="ghost" size="sm" :disabled="resolving" @click="resolve('use_conflict')">
                {{ zh ? '采用冲突副本覆盖' : 'Use Conflict Copy' }}
              </DsButton>
              <DsButton
                variant="primary"
                size="sm"
                :disabled="resolving"
                @click="resolve('manual_merge')"
              >
                {{ zh ? '保存修复内容为工作副本（删冲突副本）' : 'Save Merged Result' }}
              </DsButton>
            </div>
          </template>
        </section>
      </div>
    </div>

    <!-- #829 — Structured in-app Conflict Fix Confirmation dialog -->
    <DsModal
      v-if="pendingResolveConfirm"
      :model-value="true"
      width="560px"
      @update:model-value="(v) => { if (!v) finishResolveConfirm(false); }"
    >
      <template #header>
        <div class="scm-confirm__header">
          <span class="scm-confirm__warn-icon" aria-hidden="true">⚠</span>
          <span>{{ zh ? '同步冲突修复确认' : 'Confirm Conflict Resolution' }}</span>
        </div>
      </template>
      <div class="scm-confirm__body">
        <div class="scm-confirm__banner">
          {{ zh ? '操作确认！' : 'Confirm Action' }}
        </div>
        <div class="scm-confirm__card">
          <div class="scm-confirm__section">
            <div class="scm-confirm__label scm-confirm__label--keep">
              {{
                pendingResolveConfirm.strategy === 'keep_base'
                  ? zh ? '保留工作副本：' : 'Keep working copy:'
                  : pendingResolveConfirm.strategy === 'use_conflict'
                    ? zh ? '覆盖工作副本：' : 'Overwrite working copy:'
                    : zh ? '新内容写入：' : 'Write merged content to:'
              }}
            </div>
            <div class="scm-confirm__path scm-confirm__path--keep">
              {{ pendingResolveConfirm.entry.base_rel }}
            </div>
          </div>
          <div class="scm-confirm__section">
            <div class="scm-confirm__label scm-confirm__label--delete">
              {{
                pendingResolveConfirm.strategy === 'use_conflict'
                  ? zh ? '采用并删除冲突副本：' : 'Apply & remove conflict copy:'
                  : zh ? '删除：' : 'Delete:'
              }}
            </div>
            <div class="scm-confirm__path scm-confirm__path--delete">
              {{ pendingResolveConfirm.entry.conflict_rel }}
            </div>
          </div>
          <p v-if="pendingResolveConfirm.strategy === 'use_conflict'" class="scm-confirm__hint">
            {{ zh ? '提示：覆盖前原工作副本将自动保存为历史快照。' : 'Note: A version snapshot of the current working copy will be saved first.' }}
          </p>
        </div>
      </div>
      <template #footer>
        <div class="scm-confirm__footer">
          <DsButton
            variant="primary"
            size="sm"
            data-autofocus
            data-scm-confirm-ok
            @click="finishResolveConfirm(true)"
          >
            {{ zh ? '确定' : 'Confirm' }}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            data-scm-confirm-cancel
            @click="finishResolveConfirm(false)"
          >
            {{ zh ? '取消' : 'Cancel' }}
          </DsButton>
        </div>
      </template>
    </DsModal>
  </DsModal>
</template>

<style scoped>
/* #687 / #804 — Fill resizable DsModal height smoothly without jumping. */
.scm {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-height: 0;
}
.scm__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}
.scm__summary {
  font-size: 12.5px;
  color: var(--text-2);
}
.scm__bar-actions {
  display: flex;
  gap: 6px;
}
.scm__empty {
  padding: 28px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--text-3);
}
.scm__body {
  display: flex;
  gap: 12px;
  min-height: 0;
  flex: 1;
}
.scm__list {
  width: 220px;
  flex-shrink: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-right: 1px solid var(--hairline);
  padding-right: 10px;
}
.scm__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: left;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}
.scm__item:hover {
  background: var(--fill-1);
}
.scm__item.is-active {
  background: var(--accent-soft, rgba(59, 130, 246, 0.12));
  border-color: var(--accent);
}
.scm__item-base {
  font-size: 12.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.scm__item-conflict {
  font-size: 11px;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.scm__item-meta {
  font-size: 10.5px;
  color: var(--text-3);
}
.scm__detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.scm__paths {
  font-size: 11.5px;
  color: var(--text-2);
  background: var(--fill-1);
  border-radius: 6px;
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  word-break: break-all;
  flex-shrink: 0;
}
.scm__paths code {
  font-family: var(--font-mono);
  font-size: 11px;
}
.scm__split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
@media (max-width: 820px) {
  .scm__split {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr 1fr;
  }
}
.scm__pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.scm__pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  flex-shrink: 0;
}
.scm__merge-tools {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.scm__diff {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--hairline);
  border-radius: 6px;
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 12px;
}
.scm__hunk-head {
  padding: 3px 8px;
  font-size: 11px;
  color: var(--text-3);
  background: var(--fill-1);
  border-bottom: 1px solid var(--hairline);
}
.scm__line {
  margin: 0;
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.45;
}
.scm__line--add {
  background: rgba(34, 197, 94, 0.14);
}
.scm__line--del {
  background: rgba(239, 68, 68, 0.14);
}
.scm__textarea {
  flex: 1;
  min-height: 0;
  width: 100%;
  resize: none;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.5;
}
.scm__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--hairline);
  flex-shrink: 0;
}
.scm__modebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.scm__tabs {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 6px;
  background: var(--fill-1);
  border: 1px solid var(--hairline);
}
.scm__tab {
  border: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 5px;
  cursor: pointer;
}
.scm__tab.is-active {
  background: var(--bg);
  color: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.scm__sbs-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.scm__diff-stats {
  font-size: 11.5px;
  color: var(--text-2);
}
.scm__hunk-pos {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
  padding: 0 2px;
}
.scm__sbs-fold {
  padding: 4px 10px;
  text-align: center;
  font-family: var(--font-ui);
  font-size: 11px;
  color: var(--text-3);
  background: color-mix(in srgb, var(--fill-1) 80%, transparent);
  border-bottom: 1px solid var(--hairline);
}
.scm__chk {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}
.scm__sbs-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--hairline);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg);
}
.scm__sbs-head {
  display: grid;
  grid-template-columns: 1fr 1fr;
  background: var(--fill-1);
  border-bottom: 1px solid var(--hairline);
  flex-shrink: 0;
}
.scm__sbs-col-title {
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.scm__sbs-col-title + .scm__sbs-col-title {
  border-left: 1px solid var(--hairline);
}
.scm__sbs-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 12px;
}
.scm__sbs-hunk-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 10px;
  background: color-mix(in srgb, var(--accent) 8%, var(--fill-1));
  border-top: 1px solid var(--hairline);
  border-bottom: 1px solid var(--hairline);
  font-family: var(--font-ui);
}
.scm__sbs-hunk-bar.is-current {
  background: color-mix(in srgb, var(--accent) 16%, var(--fill-1));
}
.scm__sbs-hunk-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-2);
}
.scm__sbs-hunk-picks {
  display: inline-flex;
  gap: 4px;
}
.scm__pick-btn {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-2);
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 4px;
  cursor: pointer;
}
.scm__pick-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.scm__pick-btn.is-selected {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.scm__sbs-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  border-bottom: 1px solid color-mix(in srgb, var(--hairline) 45%, transparent);
}
.scm__sbs-cell {
  display: flex;
  min-width: 0;
  line-height: 1.5;
}
.scm__sbs-cell--right {
  border-left: 1px solid var(--hairline);
}
.scm__sbs-cell.is-del {
  background: rgba(239, 68, 68, 0.11);
}
.scm__sbs-cell.is-add {
  background: rgba(34, 197, 94, 0.11);
}
.scm__sbs-cell.is-empty {
  background: color-mix(in srgb, var(--fill-1) 65%, transparent);
}
.scm__sbs-cell.is-dimmed {
  opacity: 0.48;
}
.scm__sbs-ln {
  width: 40px;
  flex-shrink: 0;
  padding: 1px 6px;
  text-align: right;
  color: var(--text-3);
  user-select: none;
  border-right: 1px solid color-mix(in srgb, var(--hairline) 60%, transparent);
}
.scm__sbs-code {
  flex: 1;
  min-width: 0;
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.scm__sbs-scroll.is-nowrap .scm__sbs-code {
  white-space: pre;
  word-break: normal;
  overflow-x: auto;
}
.scm__inline-del {
  background: rgba(239, 68, 68, 0.32);
  border-radius: 2px;
}
.scm__inline-add {
  background: rgba(34, 197, 94, 0.32);
  border-radius: 2px;
}
/* #829 — Structured conflict resolution confirmation dialog */
.scm-confirm__header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
}
.scm-confirm__warn-icon {
  color: #d97706;
  font-size: 16px;
}
.scm-confirm__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.scm-confirm__banner {
  padding: 9px 12px;
  border-radius: 6px;
  background: color-mix(in srgb, #16a34a 18%, var(--bg));
  border: 1px solid color-mix(in srgb, #16a34a 34%, transparent);
  color: #dc2626;
  font-size: 14px;
  font-weight: 700;
}
:global([data-theme='dark']) .scm-confirm__banner {
  color: #fca5a5;
}
.scm-confirm__card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-soft, var(--bg));
}
.scm-confirm__section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.scm-confirm__label {
  font-size: 13px;
  font-weight: 700;
}
.scm-confirm__label--keep {
  color: var(--text);
}
.scm-confirm__label--delete {
  color: #dc2626;
}
.scm-confirm__path {
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.5;
  word-break: break-all;
  user-select: text;
}
.scm-confirm__path--keep {
  color: #1d4ed8;
}
.scm-confirm__path--delete {
  color: #dc2626;
}
:global([data-theme='dark']) .scm-confirm__label--delete,
:global([data-theme='dark']) .scm-confirm__path--delete {
  color: #f87171;
}
:global([data-theme='dark']) .scm-confirm__path--keep {
  color: #60a5fa;
}
.scm-confirm__hint {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
}
.scm-confirm__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>

<style>
/* #804 — Give SyncConflictModal a spacious default height and let user resizing stretch the inner body cleanly. */
.sync-conflict-modal .ds-modal__panel {
  height: 78vh;
  max-height: 94vh;
}
.sync-conflict-modal .ds-modal__body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
</style>
