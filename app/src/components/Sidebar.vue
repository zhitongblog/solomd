<script setup lang="ts">
/**
 * 5.0 left sidebar (docs/v5-ui-spec.md §4).
 *
 *   [traffic-light inset · collapse]   (macOS only, 52 px, drag region)
 *   [⌕ 搜索                    ⌘P]     → quick switcher
 *   今天 / 收件箱 n / 最近              nav rows
 *   文件夹 · <workspace> ▾  [+][⇅][▽][↻]   ┐ FileTree (embedded) owns the
 *     tree…                               ┘ section row and all tree logic
 *   标签  #a #b … 全部
 *   ─ Saved Views (when on) ─
 *   [✓ 已同步]                    [⚙]
 *
 * The sidebar owns the width (settings.fileTreeWidth) and the resize handle;
 * only the middle part scrolls.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from './Icons.vue';
import FileTree from './FileTree.vue';
import ViewsPanel from './ViewsPanel.vue';
import SyncStatusPill from './SyncStatusPill.vue';
import { useSettingsStore } from '../stores/settings';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useTabsStore } from '../stores/tabs';
import { useGitHistoryStore } from '../stores/gitHistory';
import { useGithubSyncStore } from '../stores/githubSync';
import { useFiles } from '../composables/useFiles';
import { useInbox } from '../composables/useInbox';
import { useInboxView } from '../composables/useInboxView';
import { useDailyNotes } from '../composables/useDailyNotes';
import { useGitQuickActions } from '../composables/useGitQuickActions';
import { useRecentEditsStore } from '../stores/recentEdits';
import { shortcutLabel } from '../lib/keybindings';
import { samePath } from '../lib/path-key';
import { isMobile, usesCommandKey } from '../lib/platform';
import { isSafPath, safRecoverVaultForPath } from '../lib/saf-fs';
import { parentDirOf } from '../lib/new-file-target';
import { useI18n } from '../i18n';

const props = withDefaults(
  defineProps<{ macInset?: boolean; variant?: 'desktop' | 'phone' }>(),
  { macInset: false, variant: 'desktop' },
);
/** 5.0 §8 — the phone home screen (笔记) is this sidebar, full-screen: large
 *  title, cards instead of rows, touch-sized tree rows, a new-note button. All
 *  behaviour (folder switching, tree actions, long-press menus) is shared. */
const phone = computed(() => props.variant === 'phone');
const emit = defineEmits<{
  (e: 'toggle'): void;
  (e: 'open-settings'): void;
  (e: 'open-quick-switcher'): void;
  (e: 'filter-tag', tag: string): void;
}>();

const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const idx = useWorkspaceIndexStore();
const tabs = useTabsStore();
const files = useFiles();
const inbox = useInbox();
const inboxView = useInboxView();
const daily = useDailyNotes();
const gitHistory = useGitHistoryStore();
const githubSync = useGithubSyncStore();
const gitQuick = useGitQuickActions();
const { t } = useI18n();

const hasFolder = computed(() => !!workspace.currentFolder);

// #620 — Probe git status whenever a folder opens so the main-UI Git quick
// actions (`add` / `pull` / `push`) appear immediately without having to open
// the History panel first.
watch(
  () => workspace.currentFolder,
  (folder) => {
    void gitHistory.refreshStatus(folder);
  },
  { immediate: true },
);

// ── search field ────────────────────────────────────────────────────────────
// The chord that works right now (#180): read from the user's bindings.
const switcherChord = computed(
  () => shortcutLabel('quickSwitcher.open', settings.keybindings, usesCommandKey()) || '',
);

// #885 — inline search in the sidebar: click the field, type in place, and
// pick from a dropdown of filtered workspace notes (Ctrl+P still opens the
// centered quick-switcher dialog).
const recentEdits = useRecentEditsStore();
const INLINE_SEARCH_LIMIT = 30;
const inlineSearchOpen = ref(false);
const inlineQuery = ref('');
const inlineSelected = ref(0);
const inlineInputRef = ref<HTMLInputElement | null>(null);
const inlineSearchWrap = ref<HTMLElement | null>(null);

const inlineResults = computed<string[]>(() => {
  const openTabPaths = tabs.tabs
    .map((tb) => tb.filePath)
    .filter((p): p is string => !!p);
  const extra = [...openTabPaths, ...idx.entries.map((e) => e.path)];
  return recentEdits
    .topN(INLINE_SEARCH_LIMIT, inlineQuery.value, workspace.recentFiles, extra)
    .slice(0, INLINE_SEARCH_LIMIT);
});
watch(inlineResults, () => {
  inlineSelected.value = 0;
});
watch(
  () => workspace.currentFolder,
  () => {
    inlineQuery.value = '';
    inlineSearchOpen.value = false;
  },
);

function inlineBasename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
function inlineDirname(path: string): string {
  const key = path.replace(/\\/g, '/');
  const at = key.lastIndexOf('/');
  return at > 0 ? path.slice(0, at).replace(/\\/g, '/') : '';
}
function openInlineSearch() {
  if (phone.value) {
    emit('open-quick-switcher');
    return;
  }
  inlineSearchOpen.value = true;
  void nextTick(() => {
    inlineInputRef.value?.focus();
    inlineInputRef.value?.select();
  });
}
function closeInlineSearch(clear = false) {
  inlineSearchOpen.value = false;
  if (clear) inlineQuery.value = '';
}
function onInlineSearchInput(e: Event) {
  inlineQuery.value = (e.target as HTMLInputElement).value;
  inlineSearchOpen.value = true;
}
function moveInlineSelection(delta: number) {
  const n = inlineResults.value.length;
  if (n === 0) return;
  inlineSelected.value = (inlineSelected.value + delta + n) % n;
}
function openInlineResult(path: string) {
  inlineSearchOpen.value = false;
  inlineSelected.value = 0;
  inlineQuery.value = '';
  const existing = tabs.tabs.find((tb) => tb.filePath && samePath(tb.filePath, path));
  if (existing) {
    tabs.activate(existing.id);
    return;
  }
  void files.openPath(path, { bypassNewWindow: true });
}
function onInlineSearchKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeInlineSearch(true);
    inlineInputRef.value?.blur();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveInlineSelection(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveInlineSelection(-1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const path = inlineResults.value[inlineSelected.value];
    if (path) openInlineResult(path);
  }
}
function onInlineSearchOutsidePointer(e: Event) {
  if (!inlineSearchOpen.value) return;
  const wrap = inlineSearchWrap.value;
  if (wrap && e.target instanceof Node && wrap.contains(e.target)) return;
  inlineSearchOpen.value = false;
}

// ── nav rows ────────────────────────────────────────────────────────────────
/** 今天 reads as selected while today's note is the open document. */
const todayActive = computed(() => {
  const p = tabs.activeTab?.filePath;
  if (!p || !hasFolder.value) return false;
  return daily.resolveDailyPath(new Date())?.fullPath === p;
});
function openToday() {
  void daily.openTodayNote();
}
function openInbox() {
  inboxView.openInbox();
}
const inboxFiltering = computed(() => inbox.filterMode.value);

// Phone: notes written but not yet saved as files. With no folder open (a
// fresh install), they had no way back once you left the editor — the phone
// shell has no tab strip. The welcome docs are open but unmodified, so they
// stay out of this list.
const unsavedNotes = computed(() =>
  tabs.tabs
    .filter((tb) => !tb.filePath && tb.content.trim() !== '' && tb.content !== tb.savedContent)
    .map((tb) => ({
      id: tb.id,
      // First line as plain text: no heading hashes, list/task markers or
      // emphasis characters.
      title:
        tb.content
          .trim()
          .split('\n')[0]
          .replace(/^\s*(#+|[-*+]|\d+\.)\s+(\[[ xX]\]\s+)?/, '')
          .replace(/[*_`~]+/g, '')
          .slice(0, 60) || tb.fileName,
    })),
);
function openUnsaved(id: string) {
  tabs.activate(id);
  window.dispatchEvent(new CustomEvent('solomd:file-opened', { detail: {} }));
}

// 最近 — a small popover listing workspace.recentFiles (spec §6 menu style).
const recentOpen = ref(false);
const recentPos = ref({ x: 0, y: 0 });
const recentList = computed(() =>
  workspace.recentFiles.slice(0, 12).map((path) => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] ?? path;
    const folder = parts.length > 1 ? parts[parts.length - 2] : '';
    return { path, name, folder };
  }),
);
const showRecentCard = computed(() => settings.showSidebarRecent && recentList.value.length > 0);
const hasSyncFooter = computed(() => hasFolder.value && Boolean(githubSync.status?.linked));
const showSidebarFooter = computed(
  () =>
    !phone.value &&
    (hasSyncFooter.value || gitQuick.isGitRepo.value || settings.showSidebarFooterSettings),
);
watch(
  () => settings.showSidebarRecent,
  (visible) => {
    if (!visible) recentOpen.value = false;
  },
);
const showPhoneCards = computed(
  () =>
    showRecentCard.value ||
    (hasFolder.value && (settings.dailyNotesEnabled || settings.inboxWorkflowEnabled)),
);
function toggleRecent(ev: MouseEvent) {
  recentOpen.value = !recentOpen.value;
  if (!recentOpen.value) return;
  const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
  recentPos.value = { x: Math.round(r.left), y: Math.round(r.bottom + 4) };
  void nextTick(() => {
    // Keep it on screen in a short window.
    const el = recentEl.value;
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    if (recentPos.value.y + h > window.innerHeight - 8) {
      recentPos.value = { ...recentPos.value, y: Math.max(8, Math.round(r.top - h - 4)) };
    }
  });
}
const recentEl = ref<HTMLElement | null>(null);
function openRecent(path: string) {
  recentOpen.value = false;
  void files.openPath(path, { bypassNewWindow: true });
}

// ── #205 Virtual Workspace (scattered files with aliases & notes) ───────────
const editingVirtualPath = ref<string | null>(null);
const editingVirtualAlias = ref('');
const editingVirtualNote = ref('');

const virtualDisplayItems = computed(() =>
  workspace.virtualItems.map((it) => {
    const parts = it.path.split(/[\\/]/).filter(Boolean);
    const fileName = parts[parts.length - 1] ?? it.path;
    const parentName = parts.length > 1 ? parts[parts.length - 2] : '';
    return {
      path: it.path,
      displayName: it.alias || fileName,
      subtitle: it.note || parentName,
      alias: it.alias ?? '',
      note: it.note ?? '',
    };
  }),
);

const canPinActiveTabToVirtual = computed(() => {
  const fp = tabs.activeTab?.filePath;
  if (!fp) return false;
  return !workspace.virtualItems.some((it) => it.path === fp);
});

function pinActiveTabToVirtual() {
  const fp = tabs.activeTab?.filePath;
  if (!fp) return;
  workspace.addVirtualItem(fp);
}

async function addScatteredFilesToVirtual() {
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      multiple: true,
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdx', 'txt'] }],
    });
    if (!selected) return;
    const list = Array.isArray(selected) ? selected : [selected];
    for (const p of list) {
      if (typeof p === 'string' && p.trim()) {
        workspace.addVirtualItem(p);
      }
    }
  } catch (err) {
    console.warn('[Sidebar] addScatteredFilesToVirtual failed', err);
  }
}

function startEditVirtualItem(item: { path: string; alias: string; note: string }) {
  editingVirtualPath.value = item.path;
  editingVirtualAlias.value = item.alias;
  editingVirtualNote.value = item.note;
}

function saveEditVirtualItem(path: string) {
  workspace.updateVirtualItem(path, {
    alias: editingVirtualAlias.value,
    note: editingVirtualNote.value,
  });
  editingVirtualPath.value = null;
}

function cancelEditVirtualItem() {
  editingVirtualPath.value = null;
}

// ── tags ────────────────────────────────────────────────────────────────────
const TAG_LIMIT = 8;
const topTags = computed(() =>
  [...idx.tags]
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, TAG_LIMIT),
);
function openTagsPanel() {
  if (!settings.showTagsPanel) settings.toggleTagsPanel();
  else settings.ensureRightSidebarVisible();
}

// ── empty state ─────────────────────────────────────────────────────────────
const recentFolders = computed(() =>
  workspace.recentFolders.slice(0, 5).map((path) => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return {
      path,
      name: parts[parts.length - 1] ?? path,
      parent: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
    };
  }),
);
function openFolder() {
  void files.openFolder();
}
async function pickFolder(path: string) {
  if (isSafPath(path) && !workspace.safVaults[path]) {
    const recovered = await safRecoverVaultForPath(path);
    if (recovered) {
      workspace.setSafVault(recovered.treeUri, path, recovered.name);
      return;
    }
    void files.openFolder();
    return;
  }
  workspace.setFolder(path);
}

// 2026-10-13 feedback — a single .md opened with no folder open left the
// sidebar on a bare "Open a folder" card, with no way to reach the file's
// own folder. Re-rooting on every open is opt-in
// (settings.revealInFileTreeOnOpen — a file in ~/ or Downloads would list and
// index that whole folder), so the empty state offers it as one click; the
// tree's follow-active watcher then reveals the file.
const currentFileFolder = computed(() => {
  if (isMobile()) return null;
  const file = tabs.activeTab?.filePath;
  if (!file || isSafPath(file)) return null;
  const dir = parentDirOf(file);
  // Never a volume root ("C:", "/") — far too big to list as a workspace.
  if (!dir || /^[A-Za-z]:$/.test(dir)) return null;
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return {
    path: dir,
    name: parts[parts.length - 1] ?? dir,
    parent: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
  };
});

// ── width + resize (moved here from FileTree) ───────────────────────────────
const resizing = ref(false);
function onResizeStart(e: MouseEvent) {
  e.preventDefault();
  resizing.value = true;
  const startX = e.clientX;
  const startWidth = settings.fileTreeWidth;
  document.body.style.cursor = 'ew-resize';
  document.body.style.userSelect = 'none';
  const onMove = (m: MouseEvent) => {
    const dirSign = document.documentElement.dir === 'rtl' ? -1 : 1;
    settings.setFileTreeWidth(startWidth + (m.clientX - startX) * dirSign);
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    resizing.value = false;
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

// ── outside click / Escape closes the recent popover ────────────────────────
function onWindowClick() {
  recentOpen.value = false;
}
function onWindowPointerDown(e: MouseEvent) {
  if (!recentOpen.value) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.sb__menu')) return;
  recentOpen.value = false;
}
function onGlobalCloseMenus(e: Event) {
  const except = (e as CustomEvent<{ except?: string }>).detail?.except;
  if (except !== 'sidebar-recent') recentOpen.value = false;
}
function onWindowKey(e: KeyboardEvent) {
  if (e.key === 'Escape') recentOpen.value = false;
}
onMounted(() => {
  window.addEventListener('click', onWindowClick);
  window.addEventListener('mousedown', onWindowPointerDown, true);
  window.addEventListener('contextmenu', onWindowPointerDown, true);
  window.addEventListener('keydown', onWindowKey);
  window.addEventListener('solomd:close-menus', onGlobalCloseMenus);
  window.addEventListener('pointerdown', onInlineSearchOutsidePointer, true);
});
onBeforeUnmount(() => {
  window.removeEventListener('click', onWindowClick);
  window.removeEventListener('mousedown', onWindowPointerDown, true);
  window.removeEventListener('contextmenu', onWindowPointerDown, true);
  window.removeEventListener('keydown', onWindowKey);
  window.removeEventListener('solomd:close-menus', onGlobalCloseMenus);
  window.removeEventListener('pointerdown', onInlineSearchOutsidePointer, true);
});
</script>

<template>
  <aside
    class="sb"
    :class="{ 'sb--inset': props.macInset && !phone, 'sb--resizing': resizing, 'sb--phone': phone }"
    :style="{ '--sb-w': settings.fileTreeWidth + 'px' }"
    data-testid="sidebar"
  >
    <!-- macOS: the traffic lights sit in this strip. On Windows/Linux (#973) we
         fold the collapse button into the search row so it doesn't waste an
         entire blank row below the menu bar. -->
    <h1 v-if="phone" class="sb__title">{{ t('phone.notes') }}</h1>
    <div
      v-else-if="props.macInset"
      class="sb__inset"
      data-tauri-drag-region=""
    >
      <button
        v-if="!settings.showSidebarFooterSettings"
        class="sb__icon-btn"
        type="button"
        :title="t('sidebar.settings')"
        :aria-label="t('sidebar.settings')"
        @click="emit('open-settings')"
      >
        <Icon name="settings" :size="15" />
      </button>
      <button
        class="sb__icon-btn"
        type="button"
        :title="t('sidebar.collapse')"
        :aria-label="t('sidebar.collapse')"
        @click="emit('toggle')"
      >
        <Icon name="sidebar" :size="16" />
      </button>
    </div>

    <div
      ref="inlineSearchWrap"
      class="sb__search-wrap"
      :class="{ 'sb__search-wrap--win': !phone && !props.macInset }"
    >
      <button v-if="phone" class="sb__search" type="button" @click="openInlineSearch()">
        <Icon name="search" :size="14" class="sb__search-icon" />
        <span class="sb__search-ph">{{ t('sidebar.search') }}</span>
      </button>
      <div
        v-else
        class="sb__search-field"
        :class="{ 'sb__search-field--open': inlineSearchOpen }"
      >
        <Icon name="search" :size="14" class="sb__search-icon" />
        <input
          ref="inlineInputRef"
          class="sb__search-input"
          type="text"
          :value="inlineQuery"
          :placeholder="t('sidebar.search')"
          :aria-label="t('sidebar.search')"
          spellcheck="false"
          autocomplete="off"
          @input="onInlineSearchInput"
          @keydown="onInlineSearchKey"
          @focus="inlineSearchOpen = true"
        />
        <kbd v-if="switcherChord && !inlineQuery && (props.macInset || settings.fileTreeWidth >= 220)" class="sb__chord">{{ switcherChord }}</kbd>
      </div>
      <button
        v-if="!phone && !props.macInset && !settings.showSidebarFooterSettings"
        class="sb__icon-btn sb__collapse-inline"
        type="button"
        :title="t('sidebar.settings')"
        :aria-label="t('sidebar.settings')"
        @click="emit('open-settings')"
      >
        <Icon name="settings" :size="15" />
      </button>
      <button
        v-if="!phone && !props.macInset"
        class="sb__icon-btn sb__collapse-inline"
        type="button"
        :title="t('sidebar.collapse')"
        :aria-label="t('sidebar.collapse')"
        @click="emit('toggle')"
      >
        <Icon name="sidebar" :size="16" />
      </button>
      <div
        v-if="inlineSearchOpen && !phone"
        class="sb__search-drop"
        role="listbox"
        :aria-label="t('sidebar.search')"
      >
        <button
          v-for="(path, i) in inlineResults"
          :key="path"
          type="button"
          class="sb__search-item"
          :class="{ 'sb__search-item--active': i === inlineSelected }"
          role="option"
          :aria-selected="i === inlineSelected"
          :title="path"
          @mouseenter="inlineSelected = i"
          @click="openInlineResult(path)"
        >
          <span class="sb__search-item-name">{{ inlineBasename(path) }}</span>
          <span v-if="inlineDirname(path)" class="sb__search-item-path">{{ inlineDirname(path) }}</span>
        </button>
        <div v-if="inlineResults.length === 0" class="sb__search-empty">
          {{ inlineQuery.trim() ? t('quickSwitcher.noMatch') : t('quickSwitcher.empty') }}
        </div>
      </div>
    </div>

    <div class="sb__scroll">
      <nav v-if="phone && showPhoneCards" class="sb__cards" :aria-label="t('phone.notes')">
        <button v-if="hasFolder && settings.dailyNotesEnabled" class="sb__card" type="button" @click="openToday">
          <Icon name="today" :size="20" class="sb__card-icon" />
          <span class="sb__card-label">{{ t('sidebar.today') }}</span>
          <span class="sb__card-sub">{{ t('phone.daily') }}</span>
        </button>
        <button
          v-if="hasFolder && settings.inboxWorkflowEnabled"
          class="sb__card"
          type="button"
          @click="openInbox"
        >
          <Icon name="inbox" :size="20" class="sb__card-icon" />
          <span class="sb__card-label">{{ t('sidebar.inbox') }}</span>
          <span class="sb__card-sub">{{ t('phone.count', { n: inbox.inboxCount.value }) }}</span>
        </button>
        <button v-if="showRecentCard" class="sb__card" type="button" aria-haspopup="menu" :aria-expanded="recentOpen" @click.stop="toggleRecent">
          <Icon name="recent" :size="20" class="sb__card-icon" />
          <span class="sb__card-label">{{ t('sidebar.recent') }}</span>
          <span class="sb__card-sub">{{ t('phone.count', { n: recentList.length }) }}</span>
        </button>
      </nav>
      <nav v-else class="sb__nav">
        <button
          v-if="hasFolder && settings.dailyNotesEnabled"
          class="sb__row"
          :class="{ 'sb__row--active': todayActive }"
          type="button"
          @click="openToday"
        >
          <Icon name="today" :size="16" class="sb__row-icon" />
          <span class="sb__row-label">{{ t('sidebar.today') }}</span>
        </button>
        <div v-if="hasFolder && settings.inboxWorkflowEnabled" class="sb__row sb__row--split">
          <button class="sb__row-main" type="button" @click="openInbox">
            <Icon name="inbox" :size="16" class="sb__row-icon" />
            <span class="sb__row-label">{{ t('sidebar.inbox') }}</span>
          </button>
          <!-- The inbox-only tree filter (was the chevron on the old tree's
               Inbox row). -->
          <button
            class="sb__row-tool"
            :class="{ 'sb__row-tool--on': inboxFiltering }"
            type="button"
            :title="inboxFiltering ? t('sidebar.inboxFilterOff') : t('sidebar.inboxFilterOn')"
            :aria-label="inboxFiltering ? t('sidebar.inboxFilterOff') : t('sidebar.inboxFilterOn')"
            :aria-pressed="inboxFiltering"
            @click="inbox.toggleFilter()"
          >
            <Icon name="filter" :size="14" />
          </button>
          <span v-if="inbox.inboxCount.value > 0" class="sb__count">{{ inbox.inboxCount.value }}</span>
        </div>
        <button
          v-if="settings.showSidebarRecent"
          class="sb__row"
          :class="{ 'sb__row--open': recentOpen }"
          type="button"
          aria-haspopup="menu"
          :aria-expanded="recentOpen"
          @click.stop="toggleRecent"
        >
          <Icon name="recent" :size="16" class="sb__row-icon" />
          <span class="sb__row-label">{{ t('sidebar.recent') }}</span>
        </button>
      </nav>

      <section v-if="phone && unsavedNotes.length" class="sb__unsaved">
        <div class="sb__label">{{ t('phone.unsaved') }}</div>
        <button
          v-for="n in unsavedNotes"
          :key="n.id"
          class="sb__row"
          type="button"
          @click="openUnsaved(n.id)"
        >
          <Icon name="new" :size="16" class="sb__row-icon" />
          <span class="sb__row-label">{{ n.title }}</span>
        </button>
      </section>
      <section class="sb__virtual" data-testid="virtual-workspace">
        <div class="sb__virtual-head">
          <span class="sb__section-label">{{ settings.language?.startsWith('zh') ? '虚拟工作空间' : 'Virtual Workspace' }}</span>
          <div class="sb__virtual-actions">
            <button
              v-if="canPinActiveTabToVirtual"
              class="sb__row-tool"
              type="button"
              :title="settings.language?.startsWith('zh') ? '将当前文档加入虚拟工作空间' : 'Pin active note to Virtual Workspace'"
              @click="pinActiveTabToVirtual"
            >📌</button>
            <button
              class="sb__row-tool"
              type="button"
              :title="settings.language?.startsWith('zh') ? '添加分散目录中的 Markdown 文件…' : 'Add scattered Markdown files…'"
              @click="addScatteredFilesToVirtual"
            >
              <Icon name="plus" :size="14" />
            </button>
          </div>
        </div>
        <div v-if="virtualDisplayItems.length" class="sb__virtual-list">
          <div
            v-for="item in virtualDisplayItems"
            :key="item.path"
            class="sb__virtual-item"
          >
            <template v-if="editingVirtualPath === item.path">
              <div class="sb__virtual-edit" @click.stop>
                <input
                  v-model="editingVirtualAlias"
                  class="sb__virtual-input"
                  :placeholder="settings.language?.startsWith('zh') ? '别名（如：前端 AGENTS.md）' : 'Alias (e.g. Frontend AGENTS.md)'"
                  @keydown.enter.prevent="saveEditVirtualItem(item.path)"
                  @keydown.escape.prevent="cancelEditVirtualItem"
                />
                <input
                  v-model="editingVirtualNote"
                  class="sb__virtual-input"
                  :placeholder="settings.language?.startsWith('zh') ? '备注说明（可选）' : 'Note / comment (optional)'"
                  @keydown.enter.prevent="saveEditVirtualItem(item.path)"
                  @keydown.escape.prevent="cancelEditVirtualItem"
                />
                <div class="sb__virtual-edit-btns">
                  <button type="button" class="sb__chip" @click="saveEditVirtualItem(item.path)">
                    {{ settings.language?.startsWith('zh') ? '保存' : 'Save' }}
                  </button>
                  <button type="button" class="sb__chip" @click="cancelEditVirtualItem">
                    {{ settings.language?.startsWith('zh') ? '取消' : 'Cancel' }}
                  </button>
                </div>
              </div>
            </template>
            <template v-else>
              <div
                class="sb__row sb__row--split"
                :class="{ 'sb__row--active': tabs.activeTab?.filePath === item.path }"
              >
                <button
                  class="sb__row-main"
                  type="button"
                  :title="`${item.path}${item.note ? '\n备注: ' + item.note : ''}`"
                  @click="openRecent(item.path)"
                >
                  <Icon name="file" :size="15" class="sb__row-icon" />
                  <span class="sb__virtual-text">
                    <span class="sb__row-label">{{ item.displayName }}</span>
                    <span v-if="item.subtitle" class="sb__virtual-sub">{{ item.subtitle }}</span>
                  </span>
                </button>
                <button
                  class="sb__row-tool"
                  type="button"
                  :title="settings.language?.startsWith('zh') ? '设置别名与备注' : 'Edit alias & note'"
                  @click.stop="startEditVirtualItem(item)"
                >✎</button>
                <button
                  class="sb__row-tool"
                  type="button"
                  :title="settings.language?.startsWith('zh') ? '从虚拟工作空间移除' : 'Remove from Virtual Workspace'"
                  @click.stop="workspace.removeVirtualItem(item.path)"
                >×</button>
              </div>
            </template>
          </div>
        </div>
      </section>

      <template v-if="hasFolder">
        <FileTree embedded />

        <section v-if="topTags.length" class="sb__tags">
          <div class="sb__label">{{ t('sidebar.tags') }}</div>
          <div class="sb__chips">
            <button
              v-for="tg in topTags"
              :key="tg.tag"
              class="sb__chip"
              type="button"
              :title="`#${tg.tag} · ${tg.count}`"
              @click="emit('filter-tag', tg.tag)"
            >#{{ tg.tag }}</button>
            <button class="sb__chip sb__chip--all" type="button" @click="openTagsPanel">
              {{ t('sidebar.allTags') }}
            </button>
          </div>
        </section>
      </template>

      <div v-else class="sb__empty">
        <div class="sb__empty-title">{{ t('sidebar.emptyTitle') }}</div>
        <p class="sb__empty-body">{{ t('sidebar.emptyBody') }}</p>
        <button class="sb__primary" type="button" @click="openFolder">
          {{ t('sidebar.emptyButton') }}
        </button>
        <div v-if="currentFileFolder" class="sb__empty-recent">
          <div class="sb__label sb__label--center">{{ t('sidebar.currentFileFolder') }}</div>
          <button
            class="sb__row sb__row--folder"
            type="button"
            :title="currentFileFolder.path"
            @click="pickFolder(currentFileFolder.path)"
          >
            <Icon name="folder-sm" :size="16" class="sb__row-icon" />
            <span class="sb__row-label">{{ currentFileFolder.name }}</span>
            <span class="sb__row-sub">{{ currentFileFolder.parent }}</span>
          </button>
        </div>
        <div v-if="recentFolders.length" class="sb__empty-recent">
          <div class="sb__label sb__label--center">{{ t('sidebar.recentFolders') }}</div>
          <button
            v-for="f in recentFolders"
            :key="f.path"
            class="sb__row sb__row--folder"
            type="button"
            :title="f.path"
            @click="pickFolder(f.path)"
          >
            <Icon name="folder-sm" :size="16" class="sb__row-icon" />
            <span class="sb__row-label">{{ f.name }}</span>
            <span class="sb__row-sub">{{ f.parent }}</span>
          </button>
        </div>
      </div>
    </div>

    <div v-if="settings.showViewsPanel" class="sb__views">
      <ViewsPanel />
    </div>

    <button
      v-if="phone"
      class="sb__fab"
      type="button"
      :title="t('phone.newNote')"
      :aria-label="t('phone.newNote')"
      @click="files.newFile()"
    >
      <Icon name="pencil" :size="24" />
    </button>

    <footer v-if="showSidebarFooter" class="sb__foot">
      <div class="sb__foot-sync">
        <!-- Sync belongs to the open folder: nothing to report without one. -->
        <SyncStatusPill v-if="hasFolder" variant="footer" />
        <!-- #620 — Quick Git Add / Pull / Push actions for any git workspace. -->
        <div v-if="gitQuick.isGitRepo.value" class="sb__git-quick" role="group" :aria-label="t('gitQuick.groupLabel')">
          <button
            class="sb__git-btn"
            type="button"
            :disabled="gitQuick.busyAdd.value"
            :title="t('gitQuick.addTitle')"
            :aria-label="t('gitQuick.addTitle')"
            @click="gitQuick.gitAdd()"
          >
            <Icon name="plus" :size="13" />
            <span>{{ t('gitQuick.addShort') }}</span>
          </button>
          <button
            class="sb__git-btn"
            type="button"
            :disabled="gitQuick.busyPull.value"
            :title="t('gitQuick.pullTitle')"
            :aria-label="t('gitQuick.pullTitle')"
            @click="gitQuick.gitPull()"
          >
            <Icon name="download" :size="13" />
            <span>{{ t('gitQuick.pullShort') }}</span>
          </button>
          <button
            class="sb__git-btn"
            type="button"
            :disabled="gitQuick.busyPush.value"
            :title="t('gitQuick.pushTitle')"
            :aria-label="t('gitQuick.pushTitle')"
            @click="gitQuick.gitPush()"
          >
            <Icon name="upload" :size="13" />
            <span>{{ t('gitQuick.pushShort') }}</span>
          </button>
        </div>
      </div>
      <button
        v-if="settings.showSidebarFooterSettings"
        class="sb__icon-btn"
        type="button"
        :title="t('sidebar.settings')"
        :aria-label="t('sidebar.settings')"
        @click="emit('open-settings')"
      >
        <Icon name="settings" :size="16" />
      </button>
    </footer>

    <div
      v-if="!phone"
      class="sb__resize"
      :class="{ 'sb__resize--active': resizing }"
      @mousedown="onResizeStart"
    />

    <div
      v-if="recentOpen"
      ref="recentEl"
      class="sb__menu"
      role="menu"
      :style="{ left: recentPos.x + 'px', top: recentPos.y + 'px' }"
      @click.stop
    >
      <div class="sb__menu-label">{{ t('sidebar.recent') }}</div>
      <button
        v-for="r in recentList"
        :key="r.path"
        class="sb__menu-item"
        role="menuitem"
        :title="r.path"
        @click="openRecent(r.path)"
      >
        <Icon name="file" :size="16" class="sb__menu-icon" />
        <span class="sb__menu-name">{{ r.name }}</span>
        <span class="sb__menu-sub">{{ r.folder }}</span>
      </button>
      <div v-if="recentList.length === 0" class="sb__menu-empty">{{ t('sidebar.recentEmpty') }}</div>
    </div>
  </aside>
</template>

<style scoped>
.sb {
  position: relative;
  display: flex;
  flex-direction: column;
  width: var(--sb-w, var(--sidebar-w));
  flex: 0 0 var(--sb-w, var(--sidebar-w));
  min-width: 0;
  height: 100%;
  min-height: 0;
  background: var(--bg-sidebar);
  border-right: var(--bd-hair);
  color: var(--text);
  font-family: var(--font-ui, inherit);
  font-size: 13px;
  user-select: none;
}

/* ── top: inset / padding + search (fixed) ── */
.sb__inset {
  flex: none;
  height: var(--header-h);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  padding: 0 var(--sp-2) 0 80px;
}
.sb__pad {
  flex: none;
  height: var(--sp-3);
}
.sb__search-wrap {
  position: relative;
  flex: none;
  padding: 0 var(--sp-2) var(--sp-2);
}
/* #973 / #975 — On Windows/Linux, keep search, settings, and collapse on one compact row. */
.sb__search-wrap--win {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-top: var(--sp-2);
}
.sb__search-wrap--win .sb__search-field {
  flex: 1 1 auto;
  min-width: 0;
}
.sb__collapse-inline {
  flex: none;
}
.sb__search {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-md);
  background: var(--fill-1);
  color: var(--text-3);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: text;
}
.sb__search:hover {
  background: var(--fill-2);
}
/* #885 — inline sidebar search field + results dropdown. */
.sb__search-field {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  background: var(--fill-1);
  box-shadow: var(--sh-well);
  color: var(--text-3);
  font-size: 13px;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.sb__search-field:hover {
  background: var(--fill-2);
}
.sb__search-field:focus-within,
.sb__search-field--open {
  background: var(--bg-pop, var(--bg));
  border-color: var(--accent, var(--border));
  box-shadow: var(--ring);
  color: var(--text);
}
.sb__search-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  font: inherit;
}
.sb__search-input::placeholder {
  color: var(--text-3);
}
.sb__search-drop {
  position: absolute;
  top: calc(100% - 2px);
  left: var(--sp-2);
  width: min(340px, calc(100vw - 24px));
  max-height: min(380px, 60vh);
  overflow-y: auto;
  padding: 4px;
  background: var(--bg-pop, var(--bg));
  color: var(--text);
  border: var(--bd-hair, 1px solid var(--border));
  border-radius: 10px;
  box-shadow: var(--sh-modal, 0 10px 30px rgba(0, 0, 0, 0.22));
  z-index: 200;
}
.sb__search-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.sb__search-item--active,
.sb__search-item:hover {
  background: var(--fill-2, var(--fill-1));
}
.sb__search-item-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb__search-item-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-3);
  font-size: 12px;
  text-align: right;
  direction: rtl;
}
.sb__search-empty {
  padding: 8px;
  color: var(--text-3);
  font-size: 12px;
}
.sb__search:focus-visible,
.sb__row:focus-visible,
.sb__row-main:focus-visible,
.sb__row-tool:focus-visible,
.sb__chip:focus-visible,
.sb__icon-btn:focus-visible,
.sb__primary:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.sb__search-icon {
  flex: none;
}
.sb__search-ph {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb__chord {
  flex: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-3);
  letter-spacing: 0.02em;
}

/* ── middle (scrolls) ── */
/* #748 — Own BOTH vertical and horizontal scrolling on .sb__scroll so the
   horizontal scrollbar stays anchored at the bottom edge of the visible
   sidebar viewport even when the vertical scrollbar is not at the bottom. */
.sb__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: auto;
  display: flex;
  flex-direction: column;
  /* styles/scrollbars.css owns the thin bars. Setting the standard
     scrollbar-width / scrollbar-color properties here switches those
     ::-webkit-scrollbar rules off in WebView2, which hid the horizontal bar
     on narrow sidebars. Leave them unset so side-scrolling stays visible. */
}
.sb__nav {
  flex: none;
  position: sticky;
  left: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 0 var(--sp-2);
}
.sb__row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: var(--ui-font-size, 13px);
  text-align: left;
  cursor: default;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.sb__row:hover,
.sb__row--open {
  background: var(--fill-1);
}
.sb__row--active,
.sb__row--active:hover {
  position: relative;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 540;
}
.sb__row--active::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 6px;
  bottom: 6px;
  width: 3px;
  border-radius: var(--r-full);
  background: var(--accent);
}
.sb__row--active .sb__row-icon {
  color: var(--accent-text);
}
.sb__row-icon {
  flex: none;
  color: var(--text-2);
}
.sb__row-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb__row-sub {
  flex: 0 1 auto;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  font-size: 12px;
  color: var(--text-3);
}
/* Inbox: the row is a container holding the main button, the filter toggle
   and the count. */
.sb__row--split {
  padding: 0 6px 0 0;
  gap: 2px;
}
.sb__row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 100%;
  padding: 0 0 0 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: default;
}
.sb__row-tool {
  flex: none;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  opacity: 0;
  cursor: default;
  transition: opacity var(--dur-fast) var(--ease-out);
}
.sb__row--split:hover .sb__row-tool,
.sb__row-tool:focus-visible,
.sb__row-tool--on {
  opacity: 1;
}
.sb__row-tool:hover {
  background: var(--fill-2);
  color: var(--text-2);
}
.sb__row-tool--on {
  color: var(--accent-text);
}
@media (hover: none) {
  .sb__row-tool,
  .sb__virtual-actions .sb__row-tool {
    opacity: 1;
  }
}
.sb__count {
  flex: none;
  min-width: 16px;
  text-align: right;
  font-size: 12px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}

/* ── tags ── */
.sb__tags {
  flex: none;
  padding: var(--sp-3) 14px;
}
.sb__label {
  margin-bottom: var(--sp-2);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-3);
}
.sb__label--center {
  text-align: center;
}
.sb__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sb__chip {
  max-width: 100%;
  padding: 3px 9px;
  border: 0;
  border-radius: var(--r-full);
  background: var(--fill-1);
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: default;
}
.sb__chip:hover {
  background: var(--fill-2);
  color: var(--text);
}
.sb__chip--all {
  background: transparent;
  color: var(--text-3);
  box-shadow: inset 0 0 0 var(--hair-w) var(--hairline);
}

/* ── empty state ── */
.sb__empty {
  flex: 1 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: var(--sp-6) var(--sp-5);
  text-align: center;
}
.sb__empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}
.sb__empty-body {
  margin: 6px 0 var(--sp-4);
  max-width: 220px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-3);
}
.sb__primary {
  height: 32px;
  padding: 0 var(--sp-4);
  border: 0;
  border-radius: var(--r-md);
  background: var(--accent-strong);
  color: var(--accent-strong-fg);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 2px 6px color-mix(in srgb, var(--accent) 28%, transparent);
  font: inherit;
  font-size: 13px;
  font-weight: 550;
  cursor: default;
  transition: filter var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.sb__primary:hover {
  filter: brightness(1.05);
}
.sb__primary:active {
  filter: brightness(0.95);
  transform: scale(0.98);
}
.sb__unsaved {
  padding: 0 16px 16px;
}
.sb__unsaved .sb__label {
  padding-left: 4px;
}
.sb__empty-recent {
  align-self: stretch;
  margin-top: var(--sp-6);
  text-align: left;
}
.sb__row--folder .sb__row-icon {
  color: var(--text-3);
}

/* ── Saved Views (optional) ── */
.sb__views {
  flex: none;
  display: flex;
  flex-direction: column;
  max-height: 40%;
  min-height: 0;
  border-top: var(--bd-hair);
}
.sb__views :deep(.vpanel) {
  max-height: none;
  min-height: 0;
  flex: 1 1 auto;
  background: transparent;
  border-top: 0;
}

/* ── footer (fixed, shown only when sync / git / explicit footer settings are active) ── */
.sb__foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  height: 38px;
  padding: 0 var(--sp-2);
  border-top: var(--bd-hair);
}
.sb__foot-sync {
  min-width: 0;
  display: flex;
}
.sb__icon-btn {
  flex: none;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  cursor: default;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.sb__icon-btn:hover {
  background: var(--fill-1);
  color: var(--text);
}

/* ── resize handle ── */
.sb__resize {
  position: absolute;
  top: 0;
  right: -3px;
  bottom: 0;
  width: 6px;
  cursor: ew-resize;
  z-index: var(--z-pane);
}
.sb__resize::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  transition: background var(--dur-fast) var(--ease-out);
}
.sb__resize:hover::after,
.sb__resize--active::after {
  background: var(--accent-ring);
}

/* ── recent popover (spec §6) ── */
.sb__menu {
  position: fixed;
  z-index: var(--z-pop);
  width: 260px;
  max-width: calc(100vw - 16px);
  max-height: min(60vh, 420px);
  overflow-y: auto;
  padding: var(--sp-1);
  background: var(--bg-pop);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  box-shadow: var(--sh-pop);
  transform-origin: top left;
  animation: sb-pop var(--dur-fast) var(--ease-out);
}
@keyframes sb-pop {
  from {
    opacity: 0;
    transform: scale(0.98);
  }
}
.sb__menu-label {
  padding: 6px 8px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-3);
}
.sb__menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: default;
}
.sb__menu-item:hover {
  background: var(--fill-1);
}
.sb__menu-icon {
  flex: none;
  color: var(--text-3);
}
.sb__menu-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb__menu-sub {
  flex: 0 1 auto;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-3);
}
.sb__menu-empty {
  padding: 6px 8px 8px;
  font-size: 12px;
  color: var(--text-3);
}
@media (prefers-reduced-motion: reduce) {
  .sb__menu {
    animation: none;
  }
}

/* ── 5.0 §8 phone home (variant="phone") ─────────────────────────────── */
.sb--phone {
  width: 100%;
  flex: 1 1 auto;
  background: var(--bg);
  border-right: 0;
  font-size: calc(var(--ui-font-size, 13px) + 2px);
}
.sb__title {
  margin: 0;
  padding: 12px 20px 8px;
  font-size: 32px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
}
.sb--phone .sb__search-wrap {
  padding: 4px 16px 12px;
}
.sb--phone .sb__search {
  height: 44px;
  border-radius: var(--r-lg);
  font-size: 15px;
  padding: 0 12px;
}
.sb--phone .sb__search-field {
  height: 44px;
}
.sb--phone .sb__primary {
  height: 44px;
}
.sb--phone .sb__row {
  height: auto;
  min-height: 44px;
}
.sb--phone .sb__virtual-item .sb__row {
  min-height: 44px;
}
.sb--phone .sb__virtual-head {
  height: auto;
  min-height: 44px;
}
.sb--phone .sb__section-label {
  font-size: calc(var(--ui-font-size, 13px) + 1px);
}
.sb--phone .sb__row-tool {
  width: 44px;
  height: 44px;
}
.sb__cards {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 10px;
  padding: 0 16px 16px;
}
.sb__card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 14px;
  border: 0;
  border-radius: var(--r-xl);
  background: var(--bg-sidebar);
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: default;
  -webkit-tap-highlight-color: transparent;
  transition: transform var(--dur-fast) var(--ease-out), background var(--dur-fast);
}
.sb__card:active {
  transform: scale(0.97);
  background: var(--fill-2);
}
.sb__card-icon {
  color: var(--accent);
}
.sb__card-label {
  font-size: 15px;
  font-weight: 600;
}
.sb__card-sub {
  font-size: 12px;
  color: var(--text-3);
}
/* The embedded tree at finger size: 44 px rows, 16 px text. */
.sb.sb--phone :deep(.ftree) {
  padding: 0 8px;
}
/* (0,3,0) — beats FileTree's own scoped `.ftree[data-v] .ftree__item`. */
.sb.sb--phone :deep(.ftree .ftree__item) {
  min-height: 44px;
  font-size: calc(var(--ui-font-size, 13px) + 2px);
  border-radius: var(--r-md);
}
.sb--phone .sb__scroll {
  padding-bottom: 96px;
}
.sb__fab {
  position: absolute;
  right: 20px;
  bottom: 20px;
  width: 56px;
  height: 56px;
  border: 0;
  border-radius: 18px;
  background: var(--accent-strong);
  color: var(--accent-strong-fg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 10px 24px color-mix(in srgb, var(--accent) 35%, transparent);
  -webkit-tap-highlight-color: transparent;
  z-index: 5;
  transition: transform var(--dur-fast) var(--ease-out);
}
.sb__fab:active {
  transform: scale(0.94);
}
/* #973 — Align section headings (Virtual Workspace / Folders) with nav rows:
   16px left offset (8px container padding + 8px inner padding), uniform UI font size,
   vertically centered with action buttons, and compact consistent spacing. */
.sb__virtual {
  flex: none;
  position: sticky;
  left: 0;
  margin-top: var(--sp-2);
  padding: 0 var(--sp-2);
}
.sb__virtual-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 28px;
  padding: 0 2px 0 8px;
}
.sb__section-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--ui-font-size, 13px);
  font-weight: 600;
  line-height: 1.2;
  color: var(--text-2);
}
.sb__virtual-actions {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.sb__virtual-actions .sb__row-tool {
  opacity: 0.72;
}
.sb__virtual-head:hover .sb__row-tool,
.sb__virtual-actions .sb__row-tool:focus-visible {
  opacity: 1;
}
.sb__virtual-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* #815 — Virtual Workspace rows stack filename + source repo subtitle vertically;
   override the single-line 30px height on .sb__row so text never overlaps. */
.sb__virtual-item .sb__row {
  height: auto;
  min-height: 30px;
  padding-top: 4px;
  padding-bottom: 4px;
}
.sb__virtual-item .sb__row-main {
  height: auto;
  min-height: 0;
  align-items: flex-start;
}
.sb__virtual-item .sb__row-icon {
  margin-top: 2px;
}
.sb__virtual-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
  line-height: 1.3;
}
.sb__virtual-text .sb__row-label {
  flex: 0 0 auto;
  line-height: 1.35;
}
.sb__virtual-sub {
  font-size: 11px;
  line-height: 1.25;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb__virtual-edit {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border-radius: var(--r-md);
  background: var(--fill-1);
}
.sb__virtual-input {
  width: 100%;
  padding: 4px 6px;
  font-size: 12px;
  border: 1px solid var(--border, rgba(128, 128, 128, 0.25));
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
}
.sb__virtual-edit-btns {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}
.sb__foot-sync {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}
.sb__git-quick {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.sb__git-btn {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sb__git-btn:hover:not(:disabled) {
  background: var(--fill-1);
  color: var(--text);
}
.sb__git-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
