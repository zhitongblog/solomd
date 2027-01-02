<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { revealInFileManager } from '../lib/reveal-in-file-manager';
import { useTabsStore } from '../stores/tabs';
import { useToastsStore } from '../stores/toasts';
import { useTilesStore } from '../stores/tiles';
import { useSettingsStore } from '../stores/settings';
import { useWorkspaceStore } from '../stores/workspace';
import { useFiles } from '../composables/useFiles';
import { requestRevealInTree } from '../composables/useFileTreeReveal';
import { shortcutLabel } from '../lib/keybindings';
import { isMobile, revealLabelKey, usesCommandKey } from '../lib/platform';
import { displayTabTitle, displayTabTooltip } from '../lib/tab-title';
import { clampContextMenuPosition } from '../lib/context-menu-position';
import { useI18n } from '../i18n';
import Icon from './Icons.vue';
import type { SplitDirection } from '../types';

const props = withDefaults(
  defineProps<{
    paneId: string;
    activeTabId: string;
    /** 'pane': the strip at the top of a pane (default). 'header': rendered
     *  inside the 52px window header by the shell (5.0 §3). */
    placement?: 'pane' | 'header';
  }>(),
  { placement: 'pane' },
);

const tabs = useTabsStore();
const tiles = useTilesStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const files = useFiles();
const { t } = useI18n();
const macChord = usesCommandKey();
/** "New tab (Ctrl+N)" — the chord is read at render time so a rebind in
 *  Settings shows up here (same reason CommandPalette does it). */
const newTabChord = shortcutLabel('file.new', settings.keybindings, macChord);

const tabsEl = ref<HTMLElement | null>(null);
const rootEl = ref<HTMLElement | null>(null);
const rootWidth = ref(0);
// Inside the window header the strip yields to the view-mode switch and the
// action buttons. When that leaves under 250px for the tabs themselves,
// collapse the strip to a single current-document switcher instead of
// clipping the active file name to a few pixels. The ~90px reserve covers the
// all-tabs + new-tab buttons (36px each on coarse pointers).
const COMPACT_TAB_STRIP_WIDTH = 250;
const TABBAR_ACTIONS_RESERVE = 90;
const COMPACT_HEADER_WIDTH = COMPACT_TAB_STRIP_WIDTH + TABBAR_ACTIONS_RESERVE;
const compactHeader = computed(
  () => props.placement === 'header' && rootWidth.value > 0 && rootWidth.value < COMPACT_HEADER_WIDTH,
);
const activeTab = computed(() => tabs.tabs.find((x) => x.id === props.activeTabId));

// #263 / #306 — dragging a tab onto the editor splits it, and the new pane
// had no visible way to close: closing its tab just refills the pane with
// another one, and "Close Pane" lived only in the command palette. The layout
// is also restored on the next launch, so people were left with panes they
// could not get rid of even across reinstalls. Every pane gets a close button
// while there is more than one.
const canClosePane = computed(() => tiles.allLeaves.length > 1);

// When the active tab changes (e.g., opening a new file that creates a tab
// off-screen in a crowded tabbar), scroll it into view so the user sees
// the switch.
watch(
  () => props.activeTabId,
  async (id) => {
    if (!id) return;
    await nextTick();
    const el = tabsEl.value?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  },
);

// #942 — Archive contents popover for an opened `.mdz` tab: lists every file
// in the archive (entry point marked) and opens Markdown files / images in
// the same archive, or shows `manifest.json`.
const ctxMenu = ref<{ x: number; y: number; tabId: string } | null>(null);
const ctxMenuEl = ref<HTMLElement | null>(null);
const archiveMenu = ref<{ x: number; y: number } | null>(null);
const archiveManifestOpen = ref(false);
const activeArchiveTab = computed(() => {
  const t = activeTab.value;
  return t && t.textpackPath && /\.mdz$/i.test(t.textpackPath) ? t : null;
});
const activeArchiveFiles = computed(() => activeArchiveTab.value?.mdzFiles ?? []);
function toggleArchiveMenu(e: MouseEvent) {
  archiveManifestOpen.value = false;
  if (archiveMenu.value) {
    archiveMenu.value = null;
    return;
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  archiveMenu.value = {
    x: clampContextMenuPosition(r.left, r.bottom + 4, 260, 360, window.innerWidth, window.innerHeight).x,
    y: r.bottom + 4,
  };
}
function archiveEntryLabel(entry: string): string {
  return entry === activeArchiveTab.value?.mdzEntryPoint ? `${entry}  (${settings.language === 'zh' ? '入口' : 'entry'})` : entry;
}
async function openArchiveEntry(entry: string) {
  const tab = activeArchiveTab.value;
  if (!tab?.textpackPath) return;
  if (entry === 'manifest.json') {
    archiveManifestOpen.value = true;
    return;
  }
  archiveMenu.value = null;
  await files.openMdzEntry(tab.textpackPath, entry);
}

function onContextMenu(e: MouseEvent, tabId: string) {
  e.preventDefault();
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: 'pane-tab-ctx' } }));
  const rawX = e.clientX;
  const rawY = e.clientY;
  const est = clampContextMenuPosition(rawX, rawY, 210, 320, window.innerWidth, window.innerHeight);
  ctxMenu.value = { x: est.x, y: est.y, tabId };
  void nextTick(() => {
    const el = ctxMenuEl.value;
    if (!el || !ctxMenu.value) return;
    const r = el.getBoundingClientRect();
    const clamped = clampContextMenuPosition(rawX, rawY, r.width, r.height, window.innerWidth, window.innerHeight);
    ctxMenu.value = { ...ctxMenu.value, x: clamped.x, y: clamped.y };
  });
}

function closeCtxMenu() {
  ctxMenu.value = null;
}

// #863 — Semantic single-letter mnemonic access keys (`关闭 (C)`, `关闭左侧标签 (L)`,
// `关闭右侧标签 (R)`, `关闭其他标签 (O)`, `关闭所有已保存 (S)`, `关闭所有标签 (A)`, …)
// displayed in parentheses right next to the menu label (matching FileTree.vue #796),
// with `e.code` (`KeyC` -> `C`) fallback so Windows Chinese IME never blocks them.
function resolveTabCtxAccessKey(e: KeyboardEvent): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toUpperCase();
  if (/^Key([A-Z])$/.test(e.code)) return e.code.slice(3);
  return null;
}

function onCtxKeydown(e: KeyboardEvent) {
  if (!ctxMenu.value || isMobile()) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeCtxMenu();
    return;
  }
  const key = resolveTabCtxAccessKey(e);
  if (!key) return;
  const el = ctxMenuEl.value;
  const btn = el?.querySelector<HTMLButtonElement>(
    `button.ctx-item[data-accesskey="${key}"]:not(:disabled)`,
  );
  if (btn) {
    e.preventDefault();
    e.stopPropagation();
    btn.click();
  }
}

watch(ctxMenu, (v, old) => {
  if (v && !old) {
    window.addEventListener('keydown', onCtxKeydown, true);
  } else if (!v && old) {
    window.removeEventListener('keydown', onCtxKeydown, true);
  }
});
onBeforeUnmount(() => window.removeEventListener('keydown', onCtxKeydown, true));

function splitPane(direction: SplitDirection) {
  tiles.splitPane(props.paneId, direction);
  closeCtxMenu();
}

function closePane() {
  tiles.closePane(props.paneId);
  closeCtxMenu();
}

// Tab-level close operations relative to the tab the menu was opened on.
const ctxFlags = computed(() => {
  if (!ctxMenu.value) return null;
  const list = tabs.tabs;
  const idx = list.findIndex((t) => t.id === ctxMenu.value!.tabId);
  if (idx < 0) return null;
  const target = list[idx];
  return {
    hasLeft: idx > 0,
    hasRight: idx < list.length - 1,
    hasOthers: list.length > 1,
    hasSaved: list.some((x) => x.id !== ctxMenu.value!.tabId && x.content === x.savedContent && !x.pinned),
    hasAny: list.length > 0,
    // Issue #64 — "Open Enclosing Folder" only meaningful when the tab
    // is backed by a real on-disk path. Untitled / unsaved buffers have
    // no path, so the menu item is rendered disabled.
    hasFilePath: !!target?.filePath,
    isMarkdown: target?.language === 'markdown',
    showOutline: !!target?.showOutline,
    pinned: !!target?.pinned,
  };
});

function onTogglePin() {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (m) tabs.togglePin(m.tabId);
}

// #672 — Tab Groups helpers
const visibleStripTabs = computed(() => {
  const collapsedIds = new Set(tabs.groups.filter((g) => g.collapsed).map((g) => g.id));
  if (collapsedIds.size === 0) return tabs.tabs;
  return tabs.tabs.filter((t) => !t.groupId || !collapsedIds.has(t.groupId) || t.id === props.activeTabId);
});
function tabGroupColor(groupId?: string): string | undefined {
  if (!groupId) return undefined;
  return tabs.groups.find((g) => g.id === groupId)?.color;
}
const ctxTabHasGroup = computed(() => {
  const m = ctxMenu.value;
  if (!m) return false;
  return !!tabs.tabs.find((t) => t.id === m.tabId)?.groupId;
});
function onCreateGroupFromCtxTab() {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (!m) return;
  const tab = tabs.tabs.find((t) => t.id === m.tabId);
  const defaultName =
    tab?.filePath?.replace(/\\/g, '/').split('/').slice(-2, -1)[0] ||
    (settings.language === 'zh' ? '标签组' : 'Group');
  const name = window.prompt(
    settings.language === 'zh' ? '输入标签组名称：' : 'Tab group name:',
    defaultName,
  );
  if (name === null) return;
  tabs.createGroup(name || defaultName, { tabIds: [m.tabId] });
}
function onAssignCtxTabToGroup(groupId: string) {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (m) tabs.assignTabToGroup(m.tabId, groupId);
}
function onRemoveCtxTabFromGroup() {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (m) tabs.assignTabToGroup(m.tabId, undefined);
}
function onGroupContextMenu(groupId: string) {
  const grp = tabs.groups.find((g) => g.id === groupId);
  if (!grp) return;
  const nextName = window.prompt(
    settings.language === 'zh'
      ? '重命名标签组（清空并确认可解散该组）：'
      : 'Rename tab group (leave empty to ungroup):',
    grp.name,
  );
  if (nextName === null) return;
  if (!nextName.trim()) {
    tabs.ungroup(groupId);
  } else {
    tabs.renameGroup(groupId, nextName);
  }
}

function onToggleOutline() {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (m) tabs.toggleOutline(m.tabId);
}

async function closeMany(ids: string[]) {
  for (const id of ids) {
    if (!tabs.tabs.find((t) => t.id === id)) continue;
    await files.closeTabSafe(id);
  }
}

async function copyTextSafe(text: string) {
  try {
    await writeClipboardText(text);
  } catch {
    await navigator.clipboard?.writeText?.(text);
  }
}

function relativeFilePath(fullPath: string): string {
  const root = workspace.currentFolder;
  if (!root) return fullPath;
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const normPath = fullPath.replace(/\\/g, '/');
  const ci = /^[a-zA-Z]:\//.test(normRoot);
  const r = ci ? normRoot.toLowerCase() : normRoot;
  const p = ci ? normPath.toLowerCase() : normPath;
  if (p.startsWith(r + '/')) {
    return normPath.slice(normRoot.length + 1);
  }
  return fullPath.split(/[\\/]/).pop() || fullPath;
}

async function onTabAction(action: 'close' | 'closeLeft' | 'closeRight' | 'closeOthers' | 'closeSaved' | 'closeAll' | 'revealInFolder' | 'revealInFileTree' | 'copyFileName' | 'copyFilePath' | 'copyRelativePath' | 'openInNewWindow') {
  const m = ctxMenu.value;
  closeCtxMenu();
  if (!m) return;
  const list = tabs.tabs;
  const idx = list.findIndex((t) => t.id === m.tabId);
  if (idx < 0) return;
  if (action === 'openInNewWindow') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    files.spawnAuxWindow(path);
    return;
  }
  if (action === 'copyFileName') {
    const name = list[idx]?.fileName;
    if (!name) return;
    try {
      await copyTextSafe(name);
      useToastsStore().success(t('tabMenu.copyFileNameDone'));
    } catch (e) {
      useToastsStore().error(`${e}`);
    }
    return;
  }
  if (action === 'copyFilePath') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    try {
      await copyTextSafe(path);
      useToastsStore().success(t('tabMenu.copyFilePathDone'));
    } catch (e) {
      useToastsStore().error(`${e}`);
    }
    return;
  }
  if (action === 'copyRelativePath') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    try {
      await copyTextSafe(relativeFilePath(path));
      useToastsStore().success(t('tabMenu.copyFilePathDone'));
    } catch (e) {
      useToastsStore().error(`${e}`);
    }
    return;
  }
  if (action === 'revealInFolder') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    try { await revealInFileManager(path); } catch (e) { useToastsStore().error(`${e}`); }
    return;
  }
  if (action === 'revealInFileTree') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    if (!settings.showFileTree) settings.toggleFileTree();
    // Revealing is a view action, so the workspace is left alone when the file
    // is already inside it — re-rooting the tree at the file's folder (what
    // this used to do) moved the user's workspace, churned the recent-folder
    // list, and looked like a no-op whenever the file sat directly in the root.
    // Only a file from outside the workspace needs the tree to follow it;
    // otherwise there would be nothing to point at.
    const root = workspace.currentFolder;
    const sep = path.includes('\\') ? '\\' : '/';
    const inside =
      !!root && (path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));
    if (!inside) {
      const parent = path.replace(/[\\/][^\\/]+$/, '');
      if (parent && parent !== path) workspace.setFolder(parent);
    }
    requestRevealInTree(path);
    return;
  }
  const ids = (() => {
    switch (action) {
      case 'close':       return [m.tabId];
      case 'closeLeft':   return list.slice(0, idx).filter((x) => !x.pinned).map((x) => x.id);
      case 'closeRight':  return list.slice(idx + 1).filter((x) => !x.pinned).map((x) => x.id);
      case 'closeOthers': return list.filter((x) => x.id !== m.tabId && !x.pinned).map((x) => x.id);
      case 'closeSaved':  return list.filter((x) => x.content === x.savedContent && !x.pinned).map((x) => x.id);
      case 'closeAll':    return list.filter((x) => !x.pinned).map((x) => x.id);
    }
    return [];
  })();
  await closeMany(ids);
}

// ---- Pointer-based drag: reorder within the bar + drag-to-split across panes
// ----
// #86 — we deliberately do NOT use the HTML5 Drag and Drop API. On Windows,
// Tauri's native drag-drop (`dragDropEnabled`, which the app relies on for
// dropping files from Explorer into the editor — see App.vue onDragDropEvent)
// makes WebView2 swallow every in-page `draggable` drag at the OS level: the
// cursor shows 🚫 and tabs won't move. Pointer events bypass that interception
// and behave identically on macOS, Windows, and Linux.
const SPLIT_EDGE = 50; // px from a pane edge that arms drag-to-split
// #788 — Euclidean 8px threshold + hold/fast-drag guard so external Magic Trackpad
// tap-to-click micro-jitter never misclassifies a tab tap as a tab drag.
const DRAG_THRESHOLD = 8;
const DRAG_HOLD_MS = 80;
const DRAG_FAST_THRESHOLD = 14;

let pointerStart: { x: number; y: number; t: number; tabId: string } | null = null;
let dragging = false;
// Set briefly after a real drag so the trailing synthetic `click` doesn't
// re-activate the tab the user just dropped.
let suppressClick = false;

function onTabPointerDown(e: PointerEvent, tabId: string) {
  // Left button only — middle closes the tab, right opens the context menu.
  if (e.button !== 0) return;
  pointerStart = { x: e.clientX, y: e.clientY, t: Date.now(), tabId };
  dragging = false;
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
}

// Hit-test the element under the pointer for a drag-to-split target: a pane
// edge that is NOT over the tab bar (positions over a tab bar are reorders).
function paneSplitAt(x: number, y: number): { paneId: string; direction: SplitDirection } | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!el || el.closest('.pane-tabbar')) return null;
  const pane = el.closest('[data-pane-id]') as HTMLElement | null;
  const paneId = pane?.getAttribute('data-pane-id');
  if (!pane || !paneId) return null;
  const r = pane.getBoundingClientRect();
  const lx = x - r.left;
  const ly = y - r.top;
  if (lx < SPLIT_EDGE || lx > r.width - SPLIT_EDGE) return { paneId, direction: 'horizontal' };
  if (ly < SPLIT_EDGE || ly > r.height - SPLIT_EDGE) return { paneId, direction: 'vertical' };
  return null;
}

function tabIdAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  return (el?.closest('[data-tab-id]') as HTMLElement | null)?.getAttribute('data-tab-id') ?? null;
}

function onPointerMove(e: PointerEvent) {
  if (!pointerStart) return;
  if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
    onPointerCancel();
    return;
  }
  if (!dragging) {
    const moved = Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y);
    const elapsed = Date.now() - pointerStart.t;
    if (moved < DRAG_THRESHOLD) return;
    if (elapsed < DRAG_HOLD_MS && moved < DRAG_FAST_THRESHOLD) return;
    dragging = true;
    tiles.beginTabDrag(pointerStart.tabId);
  }
  tiles.setDragSplit(paneSplitAt(e.clientX, e.clientY));
}

function teardownPointer() {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerCancel);
}

function onPointerCancel() {
  teardownPointer();
  pointerStart = null;
  dragging = false;
  tiles.endTabDrag();
}

function onPointerUp(e: PointerEvent) {
  teardownPointer();
  const start = pointerStart;
  pointerStart = null;
  if (!dragging || !start) {
    dragging = false;
    return;
  }
  dragging = false;
  suppressClick = true;

  const split = paneSplitAt(e.clientX, e.clientY);
  if (split) {
    tiles.splitPane(split.paneId, split.direction, start.tabId);
  } else {
    // #672 — Dropping a tab directly onto a group chip assigns it to that group.
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const overGroupEl = under?.closest<HTMLElement>('[data-group-id]');
    if (overGroupEl?.dataset.groupId) {
      tabs.assignTabToGroup(start.tabId, overGroupEl.dataset.groupId);
      tiles.endTabDrag();
      return;
    }
    // Reorder: insert relative to the tab under the pointer. Right half of the
    // target inserts AFTER it, left half BEFORE — same rule as before.
    const overId = tabIdAt(e.clientX, e.clientY);
    if (overId && overId !== start.tabId) {
      const targetIdx = tabs.tabs.findIndex((t) => t.id === overId);
      if (targetIdx >= 0) {
        const overEl = tabsEl.value?.querySelector<HTMLElement>(`[data-tab-id="${overId}"]`);
        const rect = overEl?.getBoundingClientRect();
        const after = rect ? e.clientX > rect.left + rect.width / 2 : false;
        tabs.reorder(start.tabId, after ? targetIdx + 1 : targetIdx);
        // Adopt the target tab's group if dragged onto a grouped tab.
        const targetTab = tabs.tabs[targetIdx];
        if (targetTab && targetTab.groupId !== undefined) {
          tabs.assignTabToGroup(start.tabId, targetTab.groupId);
        }
      }
    }
  }
  tiles.endTabDrag();
}

// ---- #218 — every open tab one click away ----
// With many files open the strip overflows. It scrolls (wheel, middle-drag;
// #106), but its scrollbar is hidden, so nothing says so — "根本没办法切换，
// 显示不全". While the strip overflows, a "⌄" button lists every open tab.
const tabsOverflow = ref(false);
function measureTabsOverflow() {
  const el = tabsEl.value;
  tabsOverflow.value = !!el && el.scrollWidth > el.clientWidth + 1;
}
let tabsRO: ResizeObserver | null = null;
let rootRO: ResizeObserver | null = null;
// Startup: no synchronous scrollWidth read in onMounted — that forced a
// layout of the whole app mid-mount. ResizeObserver's initial notification
// arrives right after the first layout (before paint), and tab-list changes
// are measured in the next animation frame, again before it paints.
let tabsMeasureRaf = 0;
function scheduleMeasureTabsOverflow() {
  if (tabsMeasureRaf) return;
  tabsMeasureRaf = requestAnimationFrame(() => {
    tabsMeasureRaf = 0;
    measureTabsOverflow();
  });
}
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && tabsEl.value) {
    tabsRO = new ResizeObserver(measureTabsOverflow);
    tabsRO.observe(tabsEl.value);
  } else {
    scheduleMeasureTabsOverflow();
  }
  if (typeof ResizeObserver !== 'undefined' && rootEl.value) {
    rootRO = new ResizeObserver((entries) => {
      rootWidth.value = Math.round(entries[0]?.contentRect.width ?? 0);
    });
    rootRO.observe(rootEl.value);
  }
});
onBeforeUnmount(() => {
  tabsRO?.disconnect();
  rootRO?.disconnect();
  if (tabsMeasureRaf) cancelAnimationFrame(tabsMeasureRaf);
  tabsMeasureRaf = 0;
});
watch(
  () => tabs.tabs.map((x) => displayTabTitle(x, settings.tabTitleFromFirstLine)).join('\u0000'),
  () => nextTick(scheduleMeasureTabsOverflow),
);

const tabListPos = ref<{ top: number; right: number } | null>(null);
const tabListFilter = ref('');
const tabListFilterInput = ref<HTMLInputElement | null>(null);
const filteredTabList = computed(() => {
  const q = tabListFilter.value.trim().toLowerCase();
  if (!q) return tabs.tabs;
  return tabs.tabs.filter(
    (tl) =>
      displayTabTitle(tl, settings.tabTitleFromFirstLine).toLowerCase().includes(q) ||
      tl.fileName.toLowerCase().includes(q) ||
      (tl.filePath && tl.filePath.toLowerCase().includes(q)),
  );
});
function toggleTabList(e: MouseEvent) {
  if (tabListPos.value) {
    tabListPos.value = null;
    tabListFilter.value = '';
    return;
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  tabListFilter.value = '';
  tabListPos.value = { top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) };
  nextTick(() => tabListFilterInput.value?.focus());
}
function pickFromTabList(tabId: string) {
  tabListPos.value = null;
  tabListFilter.value = '';
  tiles.setActiveTab(props.paneId, tabId);
}

function onTabClick(tabId: string) {
  // Swallow the click that immediately follows a drag-drop.
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  tiles.setActiveTab(props.paneId, tabId);
}

// #895 — Double-clicking a tab closes it, matching the middle-click /
// close-button behavior every tabbed editor offers.
function onTabDblClick(e: MouseEvent, tabId: string) {
  if (suppressClick) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.tab__close')) return;
  files.closeTabSafe(tabId);
}

// ---- Horizontal scroll: mouse wheel over the tab strip (#106) ----
// The bar hides its scrollbar, so without this hidden/overflowing tabs are
// unreachable on a trackpad/mouse. Translate vertical wheel deltas into
// horizontal scroll; honor native horizontal deltas (deltaX) as-is.
function onTabsWheel(e: WheelEvent) {
  const el = tabsEl.value;
  if (!el) return;
  const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  el.scrollLeft += delta;
}

// ---- Middle-button: drag-to-pan, or close on a clean click (#106) ----
// #89 added middle-click-to-close. To also restore middle-drag panning we
// distinguish the two: motion past DRAG_THRESHOLD pans the strip and cancels
// the close; a middle press with no real movement closes the tab on release.
let middleStart: { x: number; scrollLeft: number; tabId: string } | null = null;
let middleDragging = false;

function onMiddlePointerDown(e: MouseEvent, tabId: string) {
  // Prevent the OS auto-scroll affordance some platforms attach to middle-press.
  e.preventDefault();
  middleStart = { x: e.clientX, scrollLeft: tabsEl.value?.scrollLeft ?? 0, tabId };
  middleDragging = false;
  window.addEventListener('mousemove', onMiddleMove);
  window.addEventListener('mouseup', onMiddleUp);
}

function onMiddleMove(e: MouseEvent) {
  if (!middleStart) return;
  const dx = e.clientX - middleStart.x;
  if (!middleDragging && Math.abs(dx) < DRAG_THRESHOLD) return;
  middleDragging = true;
  // Drag right reveals tabs to the right: pulling the strip with the cursor.
  if (tabsEl.value) tabsEl.value.scrollLeft = middleStart.scrollLeft - dx;
}

function onMiddleUp() {
  window.removeEventListener('mousemove', onMiddleMove);
  window.removeEventListener('mouseup', onMiddleUp);
  const start = middleStart;
  middleStart = null;
  // No real motion → treat as a click and close the tab (#89 behavior).
  if (!middleDragging && start) files.closeTabSafe(start.tabId);
  middleDragging = false;
}

// Close context menu (and the #218 tab list) on left/right click outside (#741)
function onDocClick(e?: MouseEvent) {
  const target = e?.target as HTMLElement | null;
  if (target?.closest('.ctx-menu, .tab-list-pop, .archive-menu')) return;
  if (ctxMenu.value) closeCtxMenu();
  if (tabListPos.value) tabListPos.value = null;
  if (archiveMenu.value) archiveMenu.value = null;
}

function onGlobalCloseMenus(e: Event) {
  const except = (e as CustomEvent<{ except?: string }>).detail?.except;
  if (except === 'pane-tabbar-ctx') return;
  if (ctxMenu.value) closeCtxMenu();
  if (tabListPos.value) tabListPos.value = null;
  if (archiveMenu.value) archiveMenu.value = null;
}

onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('mousedown', onDocClick, true);
  document.addEventListener('contextmenu', onDocClick, true);
  window.addEventListener('solomd:close-menus', onGlobalCloseMenus);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('mousedown', onDocClick, true);
  document.removeEventListener('contextmenu', onDocClick, true);
  window.removeEventListener('solomd:close-menus', onGlobalCloseMenus);
  // Drop any drag listeners still attached if the bar unmounts mid-drag.
  teardownPointer();
  window.removeEventListener('mousemove', onMiddleMove);
  window.removeEventListener('mouseup', onMiddleUp);
});
</script>

<template>
  <!-- 5.0 §3 — quiet pill tabs. `placement="pane"`: the strip at the top of
       a pane (40px, hairline under it). `placement="header"`: rendered by the
       shell inside the 52px window header, no chrome of its own; the empty
       part of the strip is a window drag region, the tabs are not. -->
  <div
    ref="rootEl"
    class="pane-tabbar"
    :class="[`pane-tabbar--${placement}`, { 'pane-tabbar--compact': compactHeader }]"
  >
    <button
      v-if="compactHeader && activeTab"
      type="button"
      class="tabbar__current"
      :title="displayTabTooltip(activeTab, settings.tabTitleFromFirstLine)"
      aria-haspopup="menu"
      :aria-expanded="!!tabListPos"
      @click.stop="toggleTabList"
    >
      <span v-if="activeTab.pinned" class="tab__pin" aria-hidden="true">📌</span>
      <span class="tabbar__current-name">{{ displayTabTitle(activeTab, settings.tabTitleFromFirstLine) }}</span>
      <span v-if="tabs.isDirty(activeTab.id)" class="tabbar__current-dot" aria-hidden="true" />
      <Icon name="chevron-down" :size="14" class="tabbar__current-chevron" />
    </button>
    <div v-show="!compactHeader" class="tabs" ref="tabsEl" @wheel.prevent="onTabsWheel">
      <!-- #672 — Collapsible color-coded Tab Group chips -->
      <button
        v-for="grp in tabs.groups"
        :key="'grp-' + grp.id"
        type="button"
        class="tab-group-chip"
        :class="{ 'tab-group-chip--collapsed': grp.collapsed }"
        :data-group-id="grp.id"
        :style="{ '--grp-color': grp.color }"
        :title="`${grp.name} (${tabs.tabs.filter((t) => t.groupId === grp.id).length})`"
        @click.stop="tabs.toggleGroupCollapsed(grp.id)"
        @contextmenu.prevent.stop="onGroupContextMenu(grp.id)"
      >
        <span class="tab-group-chip__dot" />
        <span class="tab-group-chip__name">{{ grp.name }}</span>
        <span class="tab-group-chip__count">{{ tabs.tabs.filter((t) => t.groupId === grp.id).length }}</span>
      </button>
      <!-- The loop variable is `tab`, not `t`: `t` is the i18n function in
           this component, and `v-for="t in …"` silently shadowed it — any
           `t('key')` written inside the row would have called the tab. -->
      <div
        v-for="tab in visibleStripTabs"
        :key="tab.id"
        :data-tab-id="tab.id"
        class="tab"
        :class="{
          'tab--active': tab.id === activeTabId,
          'tab--dirty': tabs.isDirty(tab.id),
          'tab--pinned': !!tab.pinned,
          'tab--dragging': tiles.dragTabId === tab.id,
          'tab--grouped': !!tab.groupId,
        }"
        :style="tabGroupColor(tab.groupId) ? { borderTop: `2px solid ${tabGroupColor(tab.groupId)}` } : undefined"
        role="tab"
        :aria-selected="tab.id === activeTabId"
        @click="onTabClick(tab.id)"
        @dblclick="onTabDblClick($event, tab.id)"
        @pointerdown="onTabPointerDown($event, tab.id)"
        @mousedown.middle="onMiddlePointerDown($event, tab.id)"
        @contextmenu="onContextMenu($event, tab.id)"
        :title="displayTabTooltip(tab, settings.tabTitleFromFirstLine)"
      >
        <span v-if="tab.pinned" class="tab__pin" aria-hidden="true">📌</span>
        <span class="tab__name">{{ displayTabTitle(tab, settings.tabTitleFromFirstLine) }}</span>
        <!-- One 16px slot at the end: the unsaved dot sits in it until the
             pointer arrives, then the close button takes its place. -->
        <span class="tab__end">
          <span v-if="tabs.isDirty(tab.id)" class="tab__dot" aria-hidden="true"></span>
          <button
            class="tab__close"
            :title="t('tabMenu.close')"
            :aria-label="t('tabMenu.close')"
            @pointerdown.stop
            @click.stop="files.closeTabSafe(tab.id)"
          >
            <Icon name="close" :size="12" />
          </button>
        </span>
      </div>
    </div>
    <div class="tabbar__actions">
      <button
        v-if="activeArchiveTab"
        class="tabbar__btn"
        :class="{ 'tabbar__btn--open': archiveMenu }"
        :title="settings.language === 'zh' ? '归档内容' : 'Archive contents'"
        :aria-label="settings.language === 'zh' ? '归档内容' : 'Archive contents'"
        :aria-expanded="!!archiveMenu"
        @click.stop="toggleArchiveMenu"
      >
        <Icon name="folder" :size="16" />
      </button>
      <button
        v-if="!compactHeader && (tabsOverflow || tabs.tabs.length > 1)"
        class="tabbar__btn"
        :class="{ 'tabbar__btn--open': tabListPos }"
        :title="t('tabMenu.allTabs')"
        :aria-label="t('tabMenu.allTabs')"
        :aria-expanded="!!tabListPos"
        @click.stop="toggleTabList"
      >
        <Icon name="chevron-down" :size="16" />
      </button>
      <button
        class="tabbar__btn"
        :title="newTabChord ? `${t('tabMenu.newTab')} (${newTabChord})` : t('tabMenu.newTab')"
        :aria-label="t('tabMenu.newTab')"
        @click="files.newFile"
      >
        <Icon name="plus" :size="16" />
      </button>
    </div>
    <!-- Empty strip space after the "+" (browser-style). Window dragging on
         macOS is driven explicitly by Toolbar.vue's onTitleBarMouseDown (never
         via data-tauri-drag-region, which double-fires startDragging on
         Windows and causes click-through to background apps, #630). -->
    <div class="tabs__filler"></div>
    <button
      v-if="canClosePane"
      class="tabbar__btn tabbar__close-pane"
      :title="t('cmd.tile.closePane')"
      :aria-label="t('cmd.tile.closePane')"
      @click.stop="tiles.closePane(paneId)"
    >
      <!-- A pane with an × through it — a tab's own × is right next to it
           and closes the document, which is not what this does. `.stop`:
           the pane's own click handler would otherwise re-focus the pane that
           was just closed. -->
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
      </svg>
    </button>

    <!-- #942 — archive contents (files inside the active .mdz tab) -->
    <Teleport to="body">
      <div
        v-if="archiveMenu"
        class="ctx-menu archive-menu"
        role="menu"
        :style="{ left: archiveMenu.x + 'px', top: archiveMenu.y + 'px' }"
        @click.stop
      >
        <div class="archive-menu__title">{{ settings.language === 'zh' ? '归档内容' : 'Archive contents' }}</div>
        <button
          v-for="entry in activeArchiveFiles"
          :key="entry"
          class="ctx-item"
          type="button"
          @click="openArchiveEntry(entry)"
        >
          <span class="archive-menu__entry" :class="{ 'archive-menu__entry--current': entry === (activeArchiveTab?.mdzArchiveFile || activeArchiveTab?.mdzEntryPoint) }">{{ archiveEntryLabel(entry) }}</span>
        </button>
        <div v-if="archiveManifestOpen" class="archive-menu__manifest">
          <pre>{{ activeArchiveTab?.mdzManifest || '' }}</pre>
        </div>
      </div>
    </Teleport>

    <!-- #218 / #398 — all open tabs with quick filter -->
    <Teleport to="body">
      <div
        v-if="tabListPos"
        class="ctx-menu tablist"
        role="menu"
        :style="{ top: tabListPos.top + 'px', right: tabListPos.right + 'px' }"
        @click.stop
      >
        <div v-if="tabs.tabs.length > 3" class="tablist__search">
          <input
            ref="tabListFilterInput"
            v-model="tabListFilter"
            class="tablist__filter"
            type="text"
            :placeholder="settings.language === 'zh' ? '筛选已打开标签页…' : 'Filter open tabs…'"
            @keydown.esc.stop="tabListPos = null"
            @keydown.enter.prevent="filteredTabList[0] && pickFromTabList(filteredTabList[0].id)"
          />
        </div>
        <button
          v-for="tl in filteredTabList"
          :key="tl.id"
          class="ctx-item tablist__item"
          :class="{ 'tablist__item--active': tl.id === activeTabId }"
          role="menuitem"
          :title="displayTabTooltip(tl, settings.tabTitleFromFirstLine)"
          @click="pickFromTabList(tl.id)"
        >
          <span v-if="tl.pinned" class="tablist__pin" aria-hidden="true">📌</span>
          <span class="tablist__name">{{ displayTabTitle(tl, settings.tabTitleFromFirstLine) }}</span>
          <span v-if="tabs.isDirty(tl.id)" class="tablist__dot" aria-hidden="true"></span>
        </button>
      </div>
    </Teleport>

    <!-- Context menu -->
    <Teleport to="body">
      <div
        v-if="ctxMenu"
        ref="ctxMenuEl"
        class="ctx-menu"
        role="menu"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
      >
        <button class="ctx-item" data-accesskey="I" @click="onTogglePin">
          <span>{{ ctxFlags?.pinned ? (settings.language === 'zh' ? '取消固定标签页' : 'Unpin Tab') : (settings.language === 'zh' ? '固定标签页' : 'Pin Tab') }}<span v-if="!isMobile()" class="ctx-acc">(<u>I</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="G" @click="onCreateGroupFromCtxTab">
          <span>{{ settings.language === 'zh' ? '新建标签组并加入' : 'Add to New Tab Group' }}<span v-if="!isMobile()" class="ctx-acc">(<u>G</u>)</span></span>
        </button>
        <button
          v-for="grp in tabs.groups"
          :key="'ctx-grp-' + grp.id"
          class="ctx-item"
          @click="onAssignCtxTabToGroup(grp.id)"
        >
          {{ settings.language === 'zh' ? `加入标签组：${grp.name}` : `Move to Group: ${grp.name}` }}
        </button>
        <button v-if="ctxTabHasGroup" class="ctx-item" data-accesskey="M" @click="onRemoveCtxTabFromGroup">
          <span>{{ settings.language === 'zh' ? '移出标签组' : 'Remove from Group' }}<span v-if="!isMobile()" class="ctx-acc">(<u>M</u>)</span></span>
        </button>
        <div class="ctx-sep" />
        <button class="ctx-item" data-accesskey="C" @click="onTabAction('close')">
          <span>{{ t('tabMenu.close') }}<span v-if="!isMobile()" class="ctx-acc">(<u>C</u>)</span></span>
        </button>
        <div class="ctx-sep" />
        <button class="ctx-item" data-accesskey="L" :disabled="!ctxFlags?.hasLeft" @click="onTabAction('closeLeft')">
          <span>{{ t('tabMenu.closeLeft') }}<span v-if="!isMobile()" class="ctx-acc">(<u>L</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="R" :disabled="!ctxFlags?.hasRight" @click="onTabAction('closeRight')">
          <span>{{ t('tabMenu.closeRight') }}<span v-if="!isMobile()" class="ctx-acc">(<u>R</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="O" :disabled="!ctxFlags?.hasOthers" @click="onTabAction('closeOthers')">
          <span>{{ t('tabMenu.closeOthers') }}<span v-if="!isMobile()" class="ctx-acc">(<u>O</u>)</span></span>
        </button>
        <div class="ctx-sep" />
        <button class="ctx-item" data-accesskey="S" :disabled="!ctxFlags?.hasSaved" @click="onTabAction('closeSaved')">
          <span>{{ t('tabMenu.closeSaved') }}<span v-if="!isMobile()" class="ctx-acc">(<u>S</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="A" :disabled="!ctxFlags?.hasAny" @click="onTabAction('closeAll')">
          <span>{{ t('tabMenu.closeAll') }}<span v-if="!isMobile()" class="ctx-acc">(<u>A</u>)</span></span>
        </button>
        <template v-if="ctxFlags?.isMarkdown">
          <div class="ctx-sep" />
          <!-- The per-tab outline toggle used to be a ≡ glyph on the tab
               itself; 5.0 keeps tabs to name + close, so it lives here. -->
          <button class="ctx-item" data-tab-outline data-accesskey="U" @click="onToggleOutline">
            <span>{{ ctxFlags.showOutline ? t('tabMenu.hideOutline') : t('tabMenu.showOutline') }}<span v-if="!isMobile()" class="ctx-acc">(<u>U</u>)</span></span>
          </button>
        </template>
        <div class="ctx-sep" />
        <button class="ctx-item" data-tab-copy-name data-accesskey="N" @click="onTabAction('copyFileName')">
          <span>{{ t('tabMenu.copyFileName') }}<span v-if="!isMobile()" class="ctx-acc">(<u>N</u>)</span></span>
        </button>
        <button class="ctx-item" data-tab-copy-path data-accesskey="P" :disabled="!ctxFlags?.hasFilePath" @click="onTabAction('copyFilePath')">
          <span>{{ t('tabMenu.copyFilePath') }}<span v-if="!isMobile()" class="ctx-acc">(<u>P</u>)</span></span>
        </button>
        <button class="ctx-item" data-tab-copy-rel-path data-accesskey="E" :disabled="!ctxFlags?.hasFilePath" @click="onTabAction('copyRelativePath')">
          <span>{{ settings.language === 'zh' ? '复制相对路径' : 'Copy Relative Path' }}<span v-if="!isMobile()" class="ctx-acc">(<u>E</u>)</span></span>
        </button>
        <div class="ctx-sep" />
        <button class="ctx-item" data-accesskey="W" :disabled="!ctxFlags?.hasFilePath" @click="onTabAction('openInNewWindow')">
          <span>{{ t('tabMenu.openInNewWindow') }}<span v-if="!isMobile()" class="ctx-acc">(<u>W</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="F" :disabled="!ctxFlags?.hasFilePath" @click="onTabAction('revealInFolder')">
          <span>{{ t(revealLabelKey('tabMenu.revealInFolder')) }}<span v-if="!isMobile()" class="ctx-acc">(<u>F</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="T" :disabled="!ctxFlags?.hasFilePath" @click="onTabAction('revealInFileTree')">
          <span>{{ t('tabMenu.revealInFileTree') }}<span v-if="!isMobile()" class="ctx-acc">(<u>T</u>)</span></span>
        </button>
        <div class="ctx-sep" />
        <button class="ctx-item" data-accesskey="H" @click="splitPane('horizontal')">
          <span>{{ t('cmd.tile.splitRight') }}<span v-if="!isMobile()" class="ctx-acc">(<u>H</u>)</span></span>
        </button>
        <button class="ctx-item" data-accesskey="D" @click="splitPane('vertical')">
          <span>{{ t('cmd.tile.splitDown') }}<span v-if="!isMobile()" class="ctx-acc">(<u>D</u>)</span></span>
        </button>
        <div class="ctx-sep" v-if="tiles.allLeaves.length > 1" />
        <button class="ctx-item" data-accesskey="X" v-if="tiles.allLeaves.length > 1" @click="closePane">
          <span>{{ t('cmd.tile.closePane') }}<span v-if="!isMobile()" class="ctx-acc">(<u>X</u>)</span></span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.pane-tabbar {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 0 var(--sp-2);
  user-select: none;
  -webkit-user-select: none;
  overflow: hidden;
  flex-shrink: 0;
  min-width: 0;
}
.pane-tabbar--pane {
  height: 38px;
  background: var(--bg);
  border-bottom: var(--bd-hair);
}
/* Inside the shell's window header: no surface of its own, header height,
   vertically centred. The shell supplies the background and the border. */
.pane-tabbar--header {
  height: var(--header-h);
  padding: 0;
  background: transparent;
  flex: 1 1 auto;
}
.tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 1 auto;
  min-width: 0;
  height: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  /* Momentum + horizontal touch panning for the overflowing strip on iOS. */
  -webkit-overflow-scrolling: touch;
  touch-action: pan-x;
}
.tabs::-webkit-scrollbar { display: none; }
.tabs__filler {
  flex: 1 1 0;
  min-width: 0;
  align-self: stretch;
}
.pane-tabbar--header .tabs__filler {
  min-width: 24px;
}

.tab {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  max-width: 220px;
  height: 30px;
  padding: 0 4px 0 12px;
  border-radius: var(--r-md);
  cursor: default;
  font-size: 13px;
  font-weight: 450;
  color: var(--text-3);
  white-space: nowrap;
  position: relative;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
  /* Pointer-based drag (#86): block vertical pan / pinch-zoom during a drag,
     but ALLOW horizontal panning. Tabs fill the whole strip, so a touch always
     lands on a `.tab`; `touch-action: none` here meant a finger swipe could
     never scroll an overflowing tab bar on iOS/iPad — the bar was stuck (the
     user's #139 follow-up). `pan-x` lets the finger scroll the strip while a
     mouse drag (unaffected by touch-action) still reorders on desktop. */
  touch-action: pan-x;
}
.tab:hover {
  background: var(--fill-1);
  color: var(--text-2);
}
.tab--active {
  position: relative;
  background: var(--bg);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--sh-tab);
}
.tab--active::after {
  content: '';
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 1px;
  height: 2px;
  border-radius: var(--r-full);
  background: var(--accent);
  box-shadow: 0 0 6px color-mix(in srgb, var(--accent) 45%, transparent);
}
.tab--active:hover {
  background: var(--bg);
  color: var(--text);
}
.tab--dragging {
  opacity: 0.5;
}
.tab__name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.tab__pin,
.tablist__pin {
  font-size: 10px;
  line-height: 1;
  opacity: 0.75;
  flex-shrink: 0;
}
.tablist__search {
  padding: 4px 4px 6px;
  border-bottom: var(--bd-hair);
  margin-bottom: 4px;
}
.tablist__filter {
  width: 100%;
  box-sizing: border-box;
  height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-sm);
  background: var(--fill-1);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  outline: none;
}
.tablist__filter:focus {
  background: var(--bg);
  box-shadow: var(--ring);
}
.tab__end {
  position: relative;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.tab__dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-full);
  background: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.tab__close {
  position: absolute;
  inset: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  cursor: default;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dur-fast) var(--ease-out);
}
/* Clean tab: × shows on hover and on the active tab. Dirty tab: the dot holds
   the slot until hover, then gives way to the ×. */
.tab--active:not(.tab--dirty) .tab__close,
.tab__close:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
/* Hover reveals only where hover exists: on an iPad a tap first plays the
   hover, and because it changes what the tab shows, iOS spent the first tap
   on it — every tab took two taps to switch (iOS 27 simulator, round 2). */
@media (hover: hover) {
  .tab:hover .tab__close {
    opacity: 1;
    pointer-events: auto;
  }
  .tab:hover .tab__dot {
    display: none;
  }
}
.tab__close:hover {
  background: var(--fill-2);
  color: var(--text);
}
.tabbar__actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.pane-tabbar--compact .tabs__filler {
  display: none;
}
.tabbar__current {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 6px 0 10px;
  border: 0;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: default;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.tabbar__current:hover,
.tabbar__current[aria-expanded="true"] {
  background: var(--fill-1);
}
.tabbar__current:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.tabbar__current-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tabbar__current-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: var(--r-full);
  background: var(--text-3);
}
.tabbar__current-chevron {
  flex: 0 0 auto;
  color: var(--text-3);
}
.tabbar__btn {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  cursor: default;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.tabbar__btn:hover,
.tabbar__btn--open {
  background: var(--fill-1);
  color: var(--text);
}
.tabbar__btn:active {
  background: var(--fill-2);
  transform: scale(0.95);
}

/* §6 menu style (teleported to <body>; scoped attributes still apply). */
.ctx-menu {
  position: fixed;
  z-index: var(--z-pop);
  background: var(--bg-pop);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  padding: 4px;
  min-width: 180px;
  box-shadow: var(--sh-pop);
  font-family: var(--font-ui);
  animation: tabbar-pop-in var(--dur-fast) var(--ease-out);
  transform-origin: top left;
}
@keyframes tabbar-pop-in {
  from { opacity: 0; transform: scale(0.98); }
  to { opacity: 1; transform: scale(1); }
}
.ctx-item {
  display: flex;
  align-items: center;
  width: 100%;
  height: 28px;
  padding: 0 10px;
  text-align: left;
  font-size: 13px;
  color: var(--text);
  background: none;
  border: none;
  border-radius: var(--r-sm);
  cursor: default;
}
.ctx-acc {
  margin-left: 4px;
  font-size: 12px;
  color: var(--text-3);
  font-weight: 400;
}
.ctx-acc u {
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ctx-item:hover:not(:disabled) {
  background: var(--fill-1);
}
.ctx-item:disabled {
  color: var(--text-3);
  opacity: 0.6;
}
.ctx-sep {
  height: var(--hair-w);
  margin: 4px 6px;
  background: var(--hairline);
}
.tablist {
  max-height: min(60vh, 480px);
  overflow-y: auto;
  min-width: 220px;
  max-width: 420px;
  transform-origin: top right;
}
.tablist__item {
  gap: 8px;
}
.tablist__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tablist__item--active {
  font-weight: 600;
}
.tablist__dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-full);
  background: var(--text-3);
  flex: 0 0 auto;
}
.archive-menu {
  max-height: min(60vh, 420px);
  overflow-y: auto;
  min-width: 240px;
  max-width: 360px;
}
.archive-menu__title {
  padding: 4px 14px 6px;
  font-size: 11px;
  color: var(--text-faint);
}
.archive-menu__entry {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.archive-menu__entry--current {
  font-weight: 600;
}
.archive-menu__manifest {
  border-top: 1px solid var(--hairline);
  margin-top: 4px;
  padding: 6px 10px;
  max-height: 220px;
  overflow: auto;
}
.archive-menu__manifest pre {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
.tab-group-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  margin: auto 4px auto 2px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--grp-color, var(--accent)) 45%, transparent);
  background: color-mix(in srgb, var(--grp-color, var(--accent)) 14%, transparent);
  color: var(--text);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.tab-group-chip--collapsed {
  opacity: 0.78;
}
.tab-group-chip__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--grp-color, var(--accent));
}
.tab-group-chip__count {
  font-size: 10.5px;
  opacity: 0.75;
}
@media (pointer: coarse) {
  .tab {
    height: 36px;
  }
  .tab__end {
    width: 36px;
    height: 36px;
  }
  .tabbar__btn {
    width: 36px;
    height: 36px;
  }
  .tabbar__current {
    height: 36px;
  }
}
</style>
