<script setup lang="ts">
/**
 * 5.0 stats pill (docs/v5-ui-spec.md §5) — replaces the status bar.
 *
 * A quiet "1,284 字" / "1,284 words" chip in the bottom-right corner of the
 * editor area. Clicking it opens a popover with everything the status bar
 * used to show: caret position, line / word / CJK / character counts, the
 * selection count, encoding, line endings, language, today's workspace total,
 * and the status bar's other tenants — writing goals, the pomodoro timer, the
 * sync status and the inbox toggle — so nothing that lived down there is lost.
 *
 * Mounted inside `.content` (position: relative); positions itself absolutely.
 * In focus mode it stays out of sight until the pointer comes near.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { usesCommandKey } from '../lib/platform';
import { shortcutLabel } from '../lib/keybindings';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore } from '../stores/settings';
import { useWritingSessionStore } from '../stores/writingSession';
import { usePomodoroStore } from '../stores/pomodoro';
import { useGithubSyncStore } from '../stores/githubSync';
import { cjkWordCount } from '../lib/chinese';
import { computePdfPageBreaks } from '../lib/pdf-page-breaks';
import { useInbox } from '../composables/useInbox';
import {
  SYNC_AUTH_ISSUE_EVENT,
  getActiveSyncAuthIssue,
  openSyncSettingsForIssue,
  type SyncAuthGuideIssue,
} from '../lib/sync-auth-guide';
import { useI18n } from '../i18n';
import Icon from './Icons.vue';
import WritingGoals from './WritingGoals.vue';
import PomodoroPill from './PomodoroPill.vue';
import SyncStatusPill from './SyncStatusPill.vue';

const props = withDefaults(
  defineProps<{ line: number; col: number; selectionText?: string }>(),
  { selectionText: '' },
);

const tabs = useTabsStore();
const settings = useSettingsStore();
const writingSession = useWritingSessionStore();
const pomodoro = usePomodoroStore();
const githubSync = useGithubSyncStore();
const inbox = useInbox();
const { t } = useI18n();

// #701 — Live sync status indicator in the always-visible status pill so
// startup/manual cloud downloads & uploads stay visibly tracked in the status bar.
const cloudSyncBusy = ref(false);
const cloudSyncDir = ref<'push' | 'pull'>('pull');
const cloudSyncPercent = ref(0);
const cloudSyncMessage = ref('');
let cloudSyncClearTimer: ReturnType<typeof setTimeout> | null = null;
let cloudSyncStaleTimer: ReturnType<typeof setTimeout> | null = null;
let unlistenSyncProgress: (() => void) | null = null;
// #835 — Persistent clickable alert chip when OAuth token / credentials / passphrase fail.
const syncAuthIssue = ref<SyncAuthGuideIssue | null>(getActiveSyncAuthIssue());
function onSyncAuthIssueEvent(ev: Event) {
  syncAuthIssue.value = (ev as CustomEvent<SyncAuthGuideIssue | null>).detail ?? null;
}
function onOpenSyncAuthFix() {
  if (!syncAuthIssue.value) return;
  openSyncSettingsForIssue(syncAuthIssue.value);
}

const liveSyncLabel = computed(() => {
  const isZh = settings.language === 'zh';
  if (cloudSyncBusy.value) {
    const pct = cloudSyncPercent.value > 0 && cloudSyncPercent.value < 100 ? ` ${cloudSyncPercent.value}%` : '';
    if (cloudSyncPercent.value >= 100) {
      const isFailure = /❌|失败|failed/i.test(cloudSyncMessage.value);
      if (isFailure) {
        return isZh
          ? (cloudSyncDir.value === 'pull' ? '同步下载失败' : '同步上传失败')
          : (cloudSyncDir.value === 'pull' ? 'Sync download failed' : 'Sync upload failed');
      }
      return isZh
        ? (cloudSyncDir.value === 'pull' ? '同步下载完成' : '同步上传完成')
        : (cloudSyncDir.value === 'pull' ? 'Sync downloaded' : 'Sync uploaded');
    }
    return isZh
      ? `${cloudSyncDir.value === 'pull' ? '同步下载中' : '同步上传中'}${pct}`
      : `${cloudSyncDir.value === 'pull' ? 'Downloading' : 'Uploading'}${pct}`;
  }
  if (githubSync.pulling) return isZh ? '同步拉取中…' : 'Pulling…';
  if (githubSync.pushing) return isZh ? '同步推送中…' : 'Pushing…';
  return '';
});
const liveSyncSpinning = computed(
  () => (cloudSyncBusy.value && cloudSyncPercent.value < 100) || githubSync.pulling || githubSync.pushing,
);

// ---- Counts (same tokenizer as the old status bar, lib/chinese.ts) ----
const content = computed(() => tabs.activeTab?.content ?? '');
// Debounce heavy full-document stats (CJK tokenization + line counting + PDF
// pagination) on large notes (>8 KB) so typing doesn't rescan 100 KB on every
// reactive flush; small notes and tab switches update immediately.
const STATS_DEBOUNCE_THRESHOLD = 8_000;
const settledContent = ref(content.value);
let statsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  [() => tabs.activeId, content],
  ([newId, nextContent], [oldId]) => {
    if (statsDebounceTimer) {
      clearTimeout(statsDebounceTimer);
      statsDebounceTimer = null;
    }
    if (newId !== oldId || nextContent.length <= STATS_DEBOUNCE_THRESHOLD) {
      settledContent.value = nextContent;
      return;
    }
    statsDebounceTimer = setTimeout(() => {
      statsDebounceTimer = null;
      settledContent.value = content.value;
    }, 250);
  },
);
const stats = computed(() => cjkWordCount(settledContent.value));
const lineCount = computed(() => (settledContent.value ? settledContent.value.split('\n').length : 0));
const selStats = computed(() => (props.selectionText ? cjkWordCount(props.selectionText) : null));
/** "Mostly CJK": more CJK characters than Latin words. Such a text is counted
 *  the way CJK writers count — every character a unit — and labelled 字. */
const mostlyCjk = computed(() => stats.value.cjk > 0 && stats.value.cjk >= stats.value.asciiWords);

const fmt = (n: number) => n.toLocaleString();
const pillLabel = computed(() =>
  t(mostlyCjk.value ? 'statsPill.cjk' : 'statsPill.words', { n: fmt(stats.value.total) }),
);

// #552 — PDF pagination estimate for the active Markdown document.
// Split full-document `computePdfPageBreaks` from `props.line` so moving the
// caret across lines only runs `O(log P)` `pageForLine` instead of rescanning
// the entire document on every `ArrowUp` / `ArrowDown` / click!
const pdfBreaks = computed(() => {
  if (!settings.showPdfPageBreaks || tabs.activeTab?.language !== 'markdown') return null;
  return computePdfPageBreaks(settledContent.value, settings.pdfDefaults);
});
const pdfPagination = computed(() => {
  const res = pdfBreaks.value;
  if (!res) return null;
  const currentPage = res.pageForLine(Math.max(1, props.line || 1));
  return {
    currentPage,
    totalPages: res.totalPages,
    pageSizeLabel: res.pageSizeLabel,
  };
});

const lang = computed(() =>
  tabs.activeTab?.language === 'markdown' ? t('statusbar.markdown') : t('statusbar.plaintext'),
);
const enc = computed(() => tabs.activeTab?.encoding ?? 'UTF-8');
const eol = computed(() => {
  const le = tabs.activeTab?.lineEnding;
  return le ? le.toUpperCase() : '';
});
const showTodayTotal = computed(
  () =>
    settings.showWritingStats &&
    settings.showWorkspaceDailyTotal &&
    writingSession.todayDocCount > 0,
);

// ---- Inbox toggle (was the INBOX chip in the status bar) ----
const macChord = usesCommandKey();
function withChord(key: string, actionId: string): string {
  return t(key, { key: shortcutLabel(actionId, settings.keybindings, macChord) || '—' });
}
function onInboxClick() {
  // Same affordance as ⌘E — see StatusBar.vue history (v4.6 F6).
  if (settings.inboxWorkflowEnabled) void inbox.organizeAndAdvance();
  else inbox.toggleActive();
}

// ---- Popover ----
const open = ref(false);
const root = ref<HTMLElement | null>(null);
function toggle() {
  open.value = !open.value;
}
function onDocPointerDown(e: PointerEvent) {
  if (!open.value) return;
  const el = root.value;
  if (el && e.target instanceof Node && el.contains(e.target)) return;
  // Pomodoro's right-click menu is positioned with `fixed` inside our tree,
  // so it is covered by the contains() above; anything else closes us.
  open.value = false;
}
function onKeydown(e: KeyboardEvent) {
  if (open.value && e.key === 'Escape') {
    open.value = false;
    e.stopPropagation();
  }
}

// ---- Focus mode: hidden until the pointer comes near ----
const NEAR_PX = 120;
const near = ref(false);
let raf = 0;
let lastX = 0;
let lastY = 0;
function measureNear() {
  raf = 0;
  const el = root.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const dx = Math.max(r.left - lastX, 0, lastX - r.right);
  const dy = Math.max(r.top - lastY, 0, lastY - r.bottom);
  near.value = Math.hypot(dx, dy) < NEAR_PX;
}
function onPointerMove(e: PointerEvent) {
  lastX = e.clientX;
  lastY = e.clientY;
  if (!raf) raf = requestAnimationFrame(measureNear);
}
function attachNear(on: boolean) {
  if (on) window.addEventListener('pointermove', onPointerMove, { passive: true });
  else {
    window.removeEventListener('pointermove', onPointerMove);
    near.value = false;
  }
}
watch(
  () => settings.focusMode,
  (on) => attachNear(on),
);
const hidden = computed(() => settings.focusMode && !near.value && !open.value);

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onKeydown, true);
  window.addEventListener(SYNC_AUTH_ISSUE_EVENT, onSyncAuthIssueEvent as EventListener);
  syncAuthIssue.value = getActiveSyncAuthIssue();
  if (settings.focusMode) attachNear(true);
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        // #721 — Match Rust's `solomd://sync-progress` event name (was missing `//`).
        listen<{ channel: string; direction: 'push' | 'pull'; percent: number; message: string }>(
          'solomd://sync-progress',
          (ev) => {
            const p = ev.payload;
            if (!p) return;
            if (cloudSyncClearTimer) {
              clearTimeout(cloudSyncClearTimer);
              cloudSyncClearTimer = null;
            }
            if (cloudSyncStaleTimer) {
              clearTimeout(cloudSyncStaleTimer);
              cloudSyncStaleTimer = null;
            }
            cloudSyncBusy.value = true;
            cloudSyncDir.value = p.direction === 'push' ? 'push' : 'pull';
            cloudSyncPercent.value = Math.max(0, Math.min(100, Math.round(p.percent ?? 0)));
            cloudSyncMessage.value = p.message || '';
            if (cloudSyncPercent.value >= 100) {
              const clearDelay = /❌|失败|failed/i.test(cloudSyncMessage.value) ? 5000 : 2600;
              cloudSyncClearTimer = setTimeout(() => {
                cloudSyncBusy.value = false;
                cloudSyncMessage.value = '';
                cloudSyncClearTimer = null;
              }, clearDelay);
            } else {
              // #835 — Safety watchdog so the status pill never stays frozen spinning
              // at e.g. 5% if a backend sync task aborts without emitting a 100% event.
              cloudSyncStaleTimer = setTimeout(() => {
                cloudSyncBusy.value = false;
                cloudSyncMessage.value = '';
                cloudSyncStaleTimer = null;
              }, 90_000);
            }
          },
        ),
      )
      .then((unlisten) => {
        unlistenSyncProgress = unlisten;
      })
      .catch(() => {});
  }
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  document.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener(SYNC_AUTH_ISSUE_EVENT, onSyncAuthIssueEvent as EventListener);
  attachNear(false);
  if (raf) cancelAnimationFrame(raf);
  if (statsDebounceTimer) clearTimeout(statsDebounceTimer);
  if (cloudSyncClearTimer) clearTimeout(cloudSyncClearTimer);
  if (cloudSyncStaleTimer) clearTimeout(cloudSyncStaleTimer);
  unlistenSyncProgress?.();
  unlistenSyncProgress = null;
});
// Close when the document changes under us (tab switch).
watch(
  () => tabs.activeId,
  () => nextTick(() => (open.value = false)),
);
</script>

<template>
  <div
    v-if="tabs.activeTab || liveSyncLabel || syncAuthIssue"
    ref="root"
    class="stats-pill"
    :class="{ 'stats-pill--hidden': hidden && !liveSyncLabel && !syncAuthIssue, 'stats-pill--open': open }"
    data-stats-pill
  >
    <div v-if="open" class="stats-pop" role="dialog" :aria-label="t('statsPill.title')">
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.position') }}</span>
        <span class="stats-pop__value">{{ t('statusbar.ln') }} {{ props.line }}, {{ t('statusbar.col') }} {{ props.col }}</span>
      </div>
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.lines') }}</span>
        <span class="stats-pop__value">{{ fmt(lineCount) }}</span>
      </div>
      <div v-if="pdfPagination" class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.pdfPage') }}</span>
        <span class="stats-pop__value">
          {{
            t('statsPill.pdfPageValue', {
              page: String(pdfPagination.currentPage),
              total: String(pdfPagination.totalPages),
              size: pdfPagination.pageSizeLabel,
            })
          }}
        </span>
      </div>
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.wordsLabel') }}</span>
        <span class="stats-pop__value">{{ fmt(stats.total) }}</span>
      </div>
      <div v-if="stats.cjk > 0" class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.cjkLabel') }}</span>
        <span class="stats-pop__value">{{ fmt(stats.cjk) }}</span>
      </div>
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.charsLabel') }}</span>
        <span class="stats-pop__value">{{ fmt(stats.chars) }}</span>
      </div>
      <div v-if="selStats" class="stats-pop__row stats-pop__row--accent" :title="t('statusBar.selectionTooltip')">
        <span class="stats-pop__label">{{ t('statsPill.selection') }}</span>
        <span class="stats-pop__value">
          {{ t('statusBar.selection', { words: fmt(selStats.total), chars: fmt(selStats.chars) }) }}
        </span>
      </div>
      <div v-if="showTodayTotal" class="stats-pop__row" :title="t('writingStats.todayTooltip')">
        <span class="stats-pop__label">{{ t('statsPill.today') }}</span>
        <span class="stats-pop__value">
          {{
            t('writingStats.todayWorkspaceValue', {
              n: writingSession.todayTotal.toLocaleString(),
              docs: String(writingSession.todayDocCount),
            })
          }}
        </span>
      </div>
      <div class="stats-pop__sep" />
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statusbar.encoding') }}</span>
        <span class="stats-pop__value">{{ enc }}</span>
      </div>
      <div v-if="eol" class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statsPill.lineEnding') }}</span>
        <span class="stats-pop__value">{{ eol }}</span>
      </div>
      <div class="stats-pop__row">
        <span class="stats-pop__label">{{ t('statusbar.language') }}</span>
        <span class="stats-pop__value">{{ lang }}</span>
      </div>
      <!-- The status bar's other tenants. Each renders nothing when it has
           nothing to say, so the strip only appears when one of them does. -->
      <div class="stats-pop__extras">
        <WritingGoals v-if="settings.showWritingStats" />
        <PomodoroPill v-if="pomodoro.active" />
        <SyncStatusPill />
        <button
          v-if="inbox.activeIsInbox.value"
          class="stats-pop__chip"
          :title="settings.inboxWorkflowEnabled ? withChord('inbox.pillTooltipOrganize', 'inbox.toggle') : withChord('inbox.pillTooltip', 'inbox.toggle')"
          @click="onInboxClick"
        >
          <Icon name="inbox" :size="14" />
          {{ t('inbox.pill') }}
        </button>
      </div>
    </div>
    <div class="stats-pill__row">
      <button
        v-if="syncAuthIssue"
        type="button"
        class="stats-pill__auth-alert"
        :title="settings.language === 'zh' ? syncAuthIssue.detailZh : syncAuthIssue.detailEn"
        @click="onOpenSyncAuthFix"
      >
        <span aria-hidden="true">⚠</span>
        <span>{{ settings.language === 'zh' ? syncAuthIssue.pillLabelZh : syncAuthIssue.pillLabelEn }}</span>
      </button>
      <button
        class="stats-pill__btn"
        :aria-expanded="open"
        :aria-label="t('statsPill.title')"
        @click="toggle"
      >
      <template v-if="liveSyncLabel">
        <span class="stats-pill__sync" :title="cloudSyncMessage || liveSyncLabel">
          <span class="stats-pill__sync-icon" :class="{ 'is-spinning': liveSyncSpinning }" aria-hidden="true">{{ liveSyncSpinning ? '↻' : '✓' }}</span>
          <span class="stats-pill__sync-text">{{ cloudSyncMessage ? `${liveSyncLabel} · ${cloudSyncMessage}` : liveSyncLabel }}</span>
        </span>
        <span v-if="tabs.activeTab" class="stats-pill__sep" aria-hidden="true">·</span>
      </template>
      <span v-if="tabs.activeTab">{{ pillLabel }}</span>
      <template v-if="pdfPagination">
        <span class="stats-pill__sep" aria-hidden="true">·</span>
        <span class="stats-pill__pdf">
          {{
            t('statsPill.pdfPageShort', {
              page: String(pdfPagination.currentPage),
              total: String(pdfPagination.totalPages),
            })
          }}
        </span>
      </template>
      <template v-if="pomodoro.active">
        <span class="stats-pill__sep" aria-hidden="true">·</span>
        <span class="stats-pill__pomo" :class="{ 'stats-pill__pomo--break': pomodoro.isBreak }">{{ pomodoro.countdown }}</span>
      </template>
      <span v-if="selStats" class="stats-pill__sel">
        <span class="stats-pill__sep" aria-hidden="true">·</span>
        {{ t('statsPill.selectedShort', { n: fmt(selStats.total) }) }}
      </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.stats-pill {
  position: absolute;
  right: 16px;
  bottom: 12px;
  z-index: var(--z-sticky);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-family: var(--font-ui);
  transition: opacity var(--dur) var(--ease-out);
}
.stats-pill--hidden {
  opacity: 0;
}
.stats-pill__row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.stats-pill__auth-alert {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, #d97706 48%, transparent);
  border-radius: var(--r-full);
  background: color-mix(in srgb, #f59e0b 16%, var(--bg));
  color: #b45309;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.06);
  transition: background var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out);
}
.stats-pill__auth-alert:hover {
  background: color-mix(in srgb, #f59e0b 22%, var(--bg));
  border-color: color-mix(in srgb, #d97706 72%, transparent);
}
:root[data-theme-family='dark'] .stats-pill__auth-alert {
  color: #fbbf24;
  background: color-mix(in srgb, #f59e0b 18%, var(--bg));
}
.stats-pill__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 4px 10px;
  border: var(--hair-w) solid transparent;
  border-radius: var(--r-full);
  background: color-mix(in srgb, var(--bg) 94%, transparent);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.05);
  color: var(--text-3);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: default;
  user-select: none;
  -webkit-user-select: none;
  transition: border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.stats-pill__btn:hover,
.stats-pill--open .stats-pill__btn {
  border-color: var(--hairline);
  color: var(--text-2);
}
.stats-pill__btn:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.stats-pill__sep {
  opacity: 0.6;
}
.stats-pill__sync {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent-text);
  font-weight: 500;
  max-width: min(460px, 50vw);
}
.stats-pill__sync-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stats-pill__sync-icon.is-spinning {
  display: inline-block;
  animation: stats-pill-spin 1s linear infinite;
}
@keyframes stats-pill-spin {
  to {
    transform: rotate(360deg);
  }
}
.stats-pill__sel {
  display: inline-flex;
  gap: 6px;
  color: var(--accent-text);
}
.stats-pill__pomo {
  color: var(--accent-text);
}
.stats-pill__pomo--break {
  color: var(--text-2);
}

/* §6 menu style: --bg-pop, 10px radius, 4px padding, 28px rows. */
.stats-pop {
  min-width: 240px;
  margin-bottom: 6px;
  padding: 4px;
  background: var(--bg-pop);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  box-shadow: var(--sh-pop);
  font-size: 13px;
  color: var(--text);
  transform-origin: bottom right;
  animation: stats-pop-in var(--dur-fast) var(--ease-out);
}
@keyframes stats-pop-in {
  from { opacity: 0; transform: scale(0.98); }
  to { opacity: 1; transform: scale(1); }
}
.stats-pop__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--r-sm);
}
.stats-pop__label {
  color: var(--text-2);
}
.stats-pop__value {
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.stats-pop__row--accent .stats-pop__value {
  color: var(--accent-text);
}
.stats-pop__sep {
  height: var(--hair-w);
  margin: 4px 6px;
  background: var(--hairline);
}
.stats-pop__extras {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 0 6px;
  font-size: 12px;
}
.stats-pop__extras:not(:empty) {
  padding: 6px 6px 4px;
  margin-top: 4px;
  border-top: var(--bd-hair);
}
.stats-pop__chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-full);
  background: var(--accent-soft);
  color: var(--accent-text);
  font: inherit;
  font-weight: 600;
  cursor: default;
}
.stats-pop__chip:hover {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
</style>
