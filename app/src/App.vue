<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch, watchEffect, computed, provide, nextTick, defineAsyncComponent } from 'vue';
import { useLazyComponent } from './composables/useLazyComponent';
import { macTitleBar, winTitleBar } from './lib/chrome';
import { appendLocalLog } from './lib/app-log';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { documentDir } from '@tauri-apps/api/path';
import { openPath, openUrl } from '@tauri-apps/plugin-opener';
import {
  markPromptDismissed,
  parseStarPromptState,
  recordDay,
  recordPromptImpression,
  shouldPrompt,
  type StarPromptState,
} from './lib/star-prompt';
import { readText as readClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { setMarkdownHardBreaks, setMarkdownAutoNumberHeadings, setMarkdownSmartQuotes } from './lib/markdown';
import { openNewWindow } from './lib/new-window';
import { ensureSpellDict } from './lib/spell-suggest';
import { buildInsertTableSnippet } from './lib/table-cell-edit';
import { getActiveTableCellSession } from './lib/cm-live-blocks';
import { clampContextMenuPosition } from './lib/context-menu-position';
import Toolbar from './components/Toolbar.vue';
import TelemetryBanner from './components/TelemetryBanner.vue';
import StarPromptBanner from './components/StarPromptBanner.vue';
import TileRoot from './components/TileRoot.vue';
import StatsPill from './components/StatsPill.vue';
import Outline from './components/Outline.vue';
import BacklinksPanel from './components/BacklinksPanel.vue';
const NeighborhoodPanel = defineAsyncComponent(() => import('./components/NeighborhoodPanel.vue'));
const RelationshipsPanel = defineAsyncComponent(() => import('./components/RelationshipsPanel.vue'));
const TagsPanel = defineAsyncComponent(() => import('./components/TagsPanel.vue'));
const TasksPanel = defineAsyncComponent(() => import('./components/TasksPanel.vue'));
const SnippetsPanel = defineAsyncComponent(() => import('./components/SnippetsPanel.vue'));
const TableEditor = defineAsyncComponent(() => import('./components/TableEditor.vue'));
const FormulaEditor = defineAsyncComponent(() => import('./components/FormulaEditor.vue'));
const TypesPanel = defineAsyncComponent(() => import('./components/TypesPanel.vue'));
const HistoryPanel = defineAsyncComponent(() => import('./components/HistoryPanel.vue'));
const PropertiesInspector = defineAsyncComponent(() => import('./components/PropertiesInspector.vue'));
const AgentPanel = defineAsyncComponent(() => import('./components/AgentPanel.vue'));
import RsSplitter from './components/RsSplitter.vue';
import RsIcon from './components/Icons.vue';
const SyncConflictModal = defineAsyncComponent(() => import('./components/SyncConflictModal.vue'));
import SyncConflictGuardModal from './components/SyncConflictGuardModal.vue';
import { isAbsoluteLocalPath, parseWikilinkTarget } from './lib/obsidian-wikilinks';
const UnusedAssetsModal = defineAsyncComponent(() => import('./components/UnusedAssetsModal.vue'));
const PublishModal = defineAsyncComponent(() => import('./components/PublishModal.vue'));
import { useAutoCommit } from './composables/useAutoCommit';
import { useGithubSync } from './composables/useGithubSync';
import { useSessionRestore } from './composables/useSessionRestore';
import SessionRestoreDialog from './components/SessionRestoreDialog.vue';
import WhiteboardOverlay from './components/WhiteboardOverlay.vue';
import ExcalidrawOverlay from './components/ExcalidrawOverlay.vue';
import MindmapEditorOverlay from './components/MindmapEditorOverlay.vue';
import CreateTypeDialog from './components/CreateTypeDialog.vue';
import { createTypeRequested } from './lib/create-type-request';
import AIRewriteOverlay from './components/AIRewriteOverlay.vue';
const BasesView = defineAsyncComponent(() => import('./components/BasesView.vue'));
import { BASES_OPEN_EVENT, BASES_CLOSE_EVENT, BASES_TOGGLE_EVENT } from './composables/useBasesView';
const InboxView = defineAsyncComponent(() => import('./components/InboxView.vue'));
import { INBOX_OPEN_EVENT, INBOX_CLOSE_EVENT } from './composables/useInboxView';
// v4.6.1 F2 — Type lens (center-pane filtered view of one type's members).
const TypeLensView = defineAsyncComponent(() => import('./components/TypeLensView.vue'));
import { TYPE_LENS_OPEN_EVENT, TYPE_LENS_CLOSE_EVENT } from './composables/useTypeLens';
import Sidebar from './components/Sidebar.vue';
import PhoneTabBar from './components/PhoneTabBar.vue';
import { usePhoneStore } from './stores/phone';
// v4.6 F5 — Saved filtered views (sidebar panel + filtered list + editor).
import ViewNoteList from './components/ViewNoteList.vue';
import ViewEditorDialog from './components/ViewEditorDialog.vue';
import TemplatePickerDialog from './components/TemplatePickerDialog.vue';
import { VIEW_OPEN_EVENT, VIEW_CLOSE_EVENT } from './composables/useSavedViews';
import GlobalSearch from './components/GlobalSearch.vue';
import ReadingView from './components/ReadingView.vue';
import UnsavedDialog from './components/UnsavedDialog.vue';
import FileChangedDialog from './components/FileChangedDialog.vue';
import Toast from './components/Toast.vue';
import WikiLinkHoverPreview from './components/WikiLinkHoverPreview.vue';
import KeyboardBar from './components/KeyboardBar.vue';
import FormatBar from './components/FormatBar.vue';
import { forceKeyboardBarPreview } from './lib/platform';
import { useTabsStore } from './stores/tabs';
import { useSettingsStore, buildEditorFontStack, setRightSidebarShell } from './stores/settings';
import { useWindowsStore, isAuxLabel } from './stores/windows';
import { useTilesStore } from './stores/tiles';
import { usePomodoroStore } from './stores/pomodoro';
import { useFiles } from './composables/useFiles';
import { useShortcuts } from './composables/useShortcuts';
import { useFileWatcher } from './composables/useFileWatcher';
import { loadCustomTheme } from './lib/custom-theme';
import { ensureCustomFontLoaded } from './lib/custom-font';
import { isIOS, isMacOS, isAndroid, isMobile, isWindowsDesktop } from './lib/platform';
import { useViewport, useTabletOverlay } from './composables/useViewport';
import { toNativeSpec } from './lib/app-menu';
import { parseAiRewriteCommandId } from './lib/ai-rewrite-shortcuts';
import { themeFamily } from './lib/themes';
import type { Theme, ViewMode } from './types';
import { useAppMenu } from './composables/useAppMenu';
import { useUpdateCheck } from './composables/useUpdateCheck';
import { consumeUpgradeRestorePending } from './lib/upgrade-restore';
import { useCommands } from './composables/useCommands';
import { useI18n } from './i18n';
import { quickCaptureError } from './lib/quick-capture-status';
import { tableEditor, closeTableEditor } from './lib/table-editor-bus';
import { formulaEditor, closeFormulaEditor } from './lib/formula-editor-bus';
import { track } from './lib/telemetry';
import { openWelcomeTour } from './lib/welcome-tour';
import { useWorkspaceStore } from './stores/workspace';
import { useWorkspaceIndexStore } from './stores/workspaceIndex';
import { useSavedViewsStore } from './stores/savedViews';
import { usePropertiesStore } from './stores/properties';
import { useRagStore } from './stores/rag';
import { IS_APP_STORE_BUILD } from './lib/app-build';
import { runWhenIdle } from './lib/idle';
import { MERMAID_INSERT_SNIPPET } from './lib/insert-snippet';
import { focusActiveEditorSoon } from './lib/editor-focus';
const UiPreview = defineAsyncComponent(() => import('./components/UiPreview.vue'));

/* v4.6 dev-only UI gallery. `?uikit` renders ONLY the design-system preview
 * and skips the normal app, so the token layer can be eyeballed in isolation.
 * Pure read of location.search at module init — no effect on normal startup. */
const showUiKit = new URLSearchParams(location.search).has('uikit');

const tabs = useTabsStore();
const settings = useSettingsStore();
const windowsStore = useWindowsStore();
const tiles = useTilesStore();
const files = useFiles();
const workspace = useWorkspaceStore();

// #148 / #151 — Android real-folder vault picking. useFiles.openFolder()
// dispatches these events; the picker modal + permission request live here so
// they can react to app-resume (the all-files grant happens in system Settings,
// outside our process).
const androidPickerOpen = ref(false);
// Shown after an all-files grant that didn't take effect on the running
// process (see the resume probe in onMounted); the app must restart so shared
// storage re-mounts.
const androidRestartNeeded = ref(false);
async function doAndroidRestart() {
  androidRestartNeeded.value = false;
  try {
    await invoke('android_restart_app');
  } catch (e) {
    const toasts = (await import('./stores/toasts')).useToastsStore();
    toasts.error(String(e));
  }
}
function onAndroidFolderPick(path: string) {
  androidPickerOpen.value = false;
  workspace.setFolder(path);
  if (!settings.showFileTree) settings.toggleFileTree();
}
async function requestAndroidStorage() {
  const toasts = (await import('./stores/toasts')).useToastsStore();
  try {
    // Mark that a grant round-trip is in flight; when we resume from Settings
    // with the permission held, the onMounted visibilitychange handler restarts
    // the app so the storage sandbox re-mounts (grant alone doesn't remount a
    // running process — see android_restart_app).
    localStorage.setItem('solomd:android-storage-pending', '1');
    await invoke('android_request_all_files_access');
    toasts.info(t('toast.androidAllFilesReturn'));
  } catch (e) {
    toasts.error(String(e));
  }
}
const workspaceIndex = useWorkspaceIndexStore();
const properties = usePropertiesStore();
const rag = useRagStore();
const autoCommit = useAutoCommit();
autoCommit.start();
// v2.6: GitHub sync rides on top of AutoGit — push commits AutoGit creates,
// pull on a timer. Dormant unless the workspace has a `.solomd/sync.json`.
const githubSync = useGithubSync();
githubSync.start();
// v2.6.1: session-restore listens for cloud-folder workspace changes and
// offers to pick up tabs from a sibling device when one is fresher.
const sessionRestore = useSessionRestore();
sessionRestore.start();
// v2.5 F4: pick up an in-progress focus session from before the reload.
// Fire-and-forget — the store handles the (rare) "session already past
// its end" case by short-circuiting into the completion path.
const pomodoro = usePomodoroStore();
pomodoro.rehydrate();
// Expose to the dev-bridge so the self-test harness can drive the store
// directly via window.usePomodoroStore() instead of fishing it out of
// Pinia internals. Dev-only convenience — release builds ignore the
// extra hook.
(window as any).usePomodoroStore = usePomodoroStore;
const { t } = useI18n();

const cursorLine = ref(1);
const cursorCol = ref(1);
// #350 — in preview mode the outline follows the reading position (the
// block at the top of the focused pane's preview) instead of the editor
// cursor, which doesn't move while reading. Null until the preview reports.
const previewTopLine = ref<number | null>(null);
const mindmapSelectLine = ref<number | null>(null);
window.addEventListener('solomd:preview-topline', (e: Event) => {
  const { line, paneId } = (e as CustomEvent).detail || {};
  if (paneId && paneId !== tiles.focusedPaneId) return;
  if (typeof line === 'number' && line > 0) previewTopLine.value = line;
});
window.addEventListener('solomd:mindmap-select-line', (e: Event) => {
  const { line, paneId } = (e as CustomEvent).detail || {};
  if (paneId && paneId !== tiles.focusedPaneId) return;
  if (typeof line === 'number' && line >= 0) mindmapSelectLine.value = line;
});
watch([() => tabs.activeId, () => tiles.focusedPaneId], () => {
  mindmapSelectLine.value = null;
});
const outlineLine = computed(() => {
  if (settings.viewMode === 'preview' && previewTopLine.value != null) {
    return previewTopLine.value;
  }
  if (settings.viewMode === 'mindmap' && mindmapSelectLine.value != null) {
    return mindmapSelectLine.value;
  }
  return cursorLine.value;
});
// v4.3.0 issue #70: selection text from the editor, surfaced in StatusBar
// as "selected: N words / M chars". Empty string when nothing is selected.
const selectionText = ref('');
const paletteOpen = ref(false);
const quickSwitcherOpen = ref(false);
const settingsOpen = ref(false);
// "Image from URL" dialog (网络图片). Opened via the `solomd:open-image-url-
// dialog` window event (toolbar Insert menu / command palette); on confirm it
// dispatches `solomd:insert-image-url` to the focused pane's editor.
const imageUrlDialogOpen = ref(false);
function onOpenImageUrlDialog() {
  imageUrlDialogOpen.value = true;
}
function onImageUrlConfirm(url: string, alt: string) {
  imageUrlDialogOpen.value = false;
  window.dispatchEvent(
    new CustomEvent('solomd:insert-image-url', {
      detail: { url, alt, paneId: tiles.focusedPaneId },
    }),
  );
}
// #500 — "Insert Table" dialog (with 8x8 hover grid + Rows × Columns inputs).
const insertTableDialogOpen = ref(false);
function onOpenInsertTableDialog() {
  insertTableDialogOpen.value = true;
}
// Hand-drawn / shape image dialog (Insert menu / command palette).
const drawingDialogOpen = ref(false);
function onOpenDrawingDialog() {
  drawingDialogOpen.value = true;
}
function onDrawingInsert(bytes: Uint8Array) {
  drawingDialogOpen.value = false;
  window.dispatchEvent(
    new CustomEvent('solomd:insert-image-bytes', {
      detail: { bytes, paneId: tiles.focusedPaneId },
    }),
  );
}
// #535 & #359 & #572 — "Custom / Batch Export" dialog
const customExportDialogOpen = ref(false);
const customExportPreset = ref<{
  scope?: 'current' | 'folder';
  format?: 'pdf' | 'pdf-image' | 'html' | 'docx' | 'epub' | 'odt' | 'latex' | 'rtf' | 'png' | 'textpack' | 'mdz';
} | null>(null);
function onOpenCustomExportDialog(e?: Event) {
  const detail = (e as CustomEvent | undefined)?.detail;
  customExportPreset.value = detail && typeof detail === 'object' ? detail : null;
  customExportDialogOpen.value = true;
}
function onInsertTableConfirm(rows: number, cols: number, align: 'left' | 'center' | 'right' | null = null) {
  insertTableDialogOpen.value = false;
  window.dispatchEvent(
    new CustomEvent('solomd:insert-markdown', {
      detail: {
        snippet: buildInsertTableSnippet(rows, cols, align),
        paneId: tiles.focusedPaneId,
      },
    }),
  );
}
// When a caller wants the Settings panel to land on a specific category
// (e.g. the AI button → `integrations`), set this before opening; the
// SettingsPanel watches it and switches activeCategory accordingly.
const settingsInitialSection = ref<string | null>(null);
const settingsInitialSyncBranch = ref<string | null>(null);
function openSettingsAt(section: string | null = null, syncBranch: string | null = null) {
  // Every "AI isn't set up yet" path (toolbar AI, rewrite overlay, agent
  // panel) lands here with `integrations`. Until the wizard has been seen,
  // that first reach for AI gets the guided setup instead of a settings page.
  if (section === 'integrations' && !IS_APP_STORE_BUILD && !settings.agentWizardSeen) {
    wizardOpen.value = true;
    return;
  }
  settingsInitialSection.value = section;
  settingsInitialSyncBranch.value = syncBranch;
  settingsOpen.value = true;
}
const helpOpen = ref(false);
// Which tab the F1 panel opens on — the Help menu has one row per tab.
const helpTab = ref<'syntax' | 'shortcuts' | 'cli'>('syntax');
function openHelpAt(tab: 'syntax' | 'shortcuts' | 'cli' = 'syntax') {
  helpTab.value = tab;
  helpOpen.value = true;
}
const searchOpen = ref(false);
// v4.0.2 — search is now a sidebar pane (PR #50 by @beihai23). Tag clicks
// from TagsPanel prefill `#tag` into the search box; the watcher in
// GlobalSearch refocuses on every prefill change.
const searchPrefill = ref<string | undefined>(undefined);

// v4.3.0 PR #75 (beihai23) — right-click context menu on the sidebar gives
// quick access to per-pane visibility toggles. Toggling off the last
// visible pane auto-hides the whole sidebar (snapshotting the layout for
// restore on next open); toggling one on while hidden brings it back.
const sidebarCtx = ref<{ x: number; y: number } | null>(null);
const sidebarCtxEl = ref<HTMLElement | null>(null);
function openSidebarCtx(e: MouseEvent) {
  e.preventDefault();
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: 'sidebar-ctx' } }));
  const rawX = e.clientX;
  const rawY = e.clientY;
  // #738 — Initial conservative estimate so the menu never flashes off-screen on
  // the right sidebar rail, then refine with its exact measured bounding box.
  sidebarCtx.value = clampContextMenuPosition(
    rawX,
    rawY,
    200,
    360,
    window.innerWidth,
    window.innerHeight,
  );
  void nextTick(() => {
    const el = sidebarCtxEl.value;
    if (!el || !sidebarCtx.value) return;
    const r = el.getBoundingClientRect();
    sidebarCtx.value = clampContextMenuPosition(
      rawX,
      rawY,
      r.width,
      r.height,
      window.innerWidth,
      window.innerHeight,
    );
  });
}
function closeSidebarCtx() { sidebarCtx.value = null; }

function rsPaneSnapshot() {
  return {
    showBacklinks: settings.showBacklinks,
    showRelationships: settings.showRelationships,
    showTagsPanel: settings.showTagsPanel,
    showTasksPanel: settings.showTasksPanel,
    showSnippetsPanel: settings.showSnippetsPanel,
    showNeighborhood: settings.showNeighborhood,
    showTypesPanel: settings.showTypesPanel,
    showHistoryPanel: settings.showHistoryPanel,
    showInspector: settings.showInspector,
    showAgentPanel: settings.showAgentPanel,
    tasks: settings.showTasksPanel,
    inspector: settings.showInspector,
  };
}
/** Run a pane toggle and reconcile sidebar visibility: hide it if the
 *  toggle left no panes on, restore it if a hidden sidebar gained a pane. */
function ctxToggle(toggleFn: () => void) {
  const before = rsPaneSnapshot();
  toggleFn();
  const noPanesVisible =
    !searchOpen.value &&
    !showOutlinePane.value &&
    !settings.showBacklinks &&
    !settings.showRelationships &&
    !settings.showTagsPanel &&
    !settings.showTasksPanel &&
    !settings.showSnippetsPanel &&
    !showNeighborhoodPane.value &&
    !settings.showTypesPanel &&
    !showHistoryPane.value &&
    !settings.showInspector &&
    (IS_APP_STORE_BUILD || !settings.showAgentPanel);
  if (noPanesVisible) {
    settings.hideRightSidebarFromPane(before);
  } else if (settings.rightSidebarHidden) {
    settings.ensureRightSidebarVisible();
  }
  closeSidebarCtx();
}

/**
 * #209 — every way of opening the search pane has to go through `ctxToggle`,
 * never a bare `searchOpen` flip.
 *
 * `showRightSidebar` lets the persisted `rightSidebarHidden` master toggle win
 * over the individual panes, so once the user has dismissed the strip (toolbar
 * ×, ⌥⌘B, palette) flipping `searchOpen` renders nothing at all: ⌘⇧F, the
 * toolbar button and View → Search in Folder each looked completely dead, and
 * pressing again silently flipped the flag back off. The other panes never hit
 * this because they were already routed through `ctxToggle`, which un-hides the
 * strip when a toggle turns a pane on.
 */
function closeGlobalSearch() {
  searchPrefill.value = undefined;
  ctxToggle(() => {
    searchOpen.value = false;
  });
}

function toggleGlobalSearch() {
  // #656 — Opening search directly from the toolbar/shortcut should start fresh,
  // never resurrecting a stale tag filter from an earlier click.
  searchPrefill.value = undefined;
  if (
    searchOpen.value &&
    settings.rightSidebarLayout === 'tabs' &&
    effectiveRightTab.value !== 'search'
  ) {
    settings.setActiveRightTab('search');
    settings.ensureRightSidebarVisible();
    closeSidebarCtx();
    return;
  }
  ctxToggle(() => {
    searchOpen.value = !searchOpen.value;
    if (searchOpen.value) {
      settings.setActiveRightTab('search');
    }
  });
}

/** As above, but for callers that mean "show it", not "flip it". */
function openGlobalSearchPane() {
  ctxToggle(() => {
    searchOpen.value = true;
    settings.setActiveRightTab('search');
  });
}

/** #868 — Show and focus the right-sidebar Search Panel (used by Ctrl+Shift+F,
 *  menu "Search in Folder", and command palette so search entry points converge
 *  on the persistent right-sidebar panel rather than popping up a modal). */
function openAndFocusGlobalSearchPane() {
  searchPrefill.value = undefined;
  openGlobalSearchPane();
  void nextTick(() => {
    window.dispatchEvent(new CustomEvent('solomd:focus-global-search'));
  });
}

const ragSearchOpen = ref(false);
const cjkProofreadOpen = ref(false);
const aboutOpen = ref(false);
const wizardOpen = ref(false);

// Startup trim: these dialogs are closed at launch, so they're loaded (module,
// setup, CSS) the first time they're opened instead of on the mount path, and
// stay mounted afterwards. `xxxLazy.open` lags the real flag by one tick on
// the first open — see useLazyComponent.
const { component: CommandPaletteC, open: paletteLazyOpen } = useLazyComponent(
  () => import('./components/CommandPalette.vue'), () => paletteOpen.value);
const { component: QuickSwitcherC, open: quickSwitcherLazyOpen } = useLazyComponent(
  () => import('./components/QuickSwitcher.vue'), () => quickSwitcherOpen.value);
const { component: SettingsPanelC, open: settingsLazyOpen } = useLazyComponent(
  () => import('./components/SettingsPanel.vue'), () => settingsOpen.value);
const { component: MarkdownHelpC, open: helpLazyOpen } = useLazyComponent(
  () => import('./components/MarkdownHelp.vue'), () => helpOpen.value);
const { component: RagSearchC, open: ragSearchLazyOpen } = useLazyComponent(
  () => import('./components/RagSearch.vue'), () => ragSearchOpen.value);
const { component: CjkProofreadC, open: cjkProofreadLazyOpen } = useLazyComponent(
  () => import('./components/CjkProofread.vue'), () => cjkProofreadOpen.value);
const { component: AboutDialogC, open: aboutLazyOpen } = useLazyComponent(
  () => import('./components/AboutDialog.vue'), () => aboutOpen.value);
const { component: AgentSetupWizardC, open: wizardLazyOpen } = useLazyComponent(
  () => import('./components/AgentSetupWizard.vue'), () => wizardOpen.value);
const { component: ImageUrlDialogC, open: imageUrlLazyOpen } = useLazyComponent(
  () => import('./components/ImageUrlDialog.vue'), () => imageUrlDialogOpen.value);
const { component: InsertTableDialogC, open: insertTableLazyOpen } = useLazyComponent(
  () => import('./components/InsertTableDialog.vue'), () => insertTableDialogOpen.value);
const { component: DrawingCanvasC, open: drawingLazyOpen } = useLazyComponent(
  () => import('./components/DrawingCanvas.vue'), () => drawingDialogOpen.value);
const { component: CustomExportDialogC, open: customExportLazyOpen } = useLazyComponent(
  () => import('./components/CustomExportDialog.vue'), () => customExportDialogOpen.value);
const { component: AndroidFolderPickerC, open: androidPickerLazyOpen } = useLazyComponent(
  () => import('./components/AndroidFolderPicker.vue'), () => androidPickerOpen.value);

// Unsaved-changes dialog state
const unsavedOpen = ref(false);
const unsavedMode = ref<'tab' | 'window'>('tab');
const unsavedFileName = ref('');
const unsavedCount = ref(0);
let unsavedResolve: ((action: 'save' | 'discard' | 'cancel') => void) | null = null;

function showUnsavedDialog(mode: 'tab' | 'window', fileName: string, count: number): Promise<'save' | 'discard' | 'cancel'> {
  unsavedMode.value = mode;
  unsavedFileName.value = fileName;
  unsavedCount.value = count;
  unsavedOpen.value = true;
  return new Promise((resolve) => {
    unsavedResolve = resolve;
  });
}
function onUnsavedAction(action: 'save' | 'discard' | 'cancel') {
  unsavedOpen.value = false;
  if (unsavedResolve) {
    unsavedResolve(action);
    unsavedResolve = null;
  }
}

/** Push every debounced edit out now: the editors' doc→store sync (350 ms)
 *  and the session-restore snapshot (500 ms). Without it, a close or quit
 *  landing inside those windows lost the last thing typed. */
function flushPendingEdits() {
  window.dispatchEvent(new Event('solomd:flush-content-sync'));
}

/** Closing an editor window: ask about each unsaved tab, the way closing a
 *  single tab does (#468). False = the user cancelled (or a save failed),
 *  so the window stays open and no edits are ever lost. A second ✕ while the
 *  dialog is up is ignored. */
let closePromptOpen = false;
async function confirmCloseWithUnsavedTabs(isMainWindow = false): Promise<boolean> {
  if (closePromptOpen) return false;
  closePromptOpen = true;
  try {
    for (const tab of tabs.tabs.filter((t) => t.content !== t.savedContent)) {
      tabs.activate(tab.id);
      const action = await showUnsavedDialog('window', tab.fileName, 1);
      if (action === 'cancel') return false;
      if (action === 'save' && !(await files.saveTab(tab))) return false;
      if (action === 'discard' && isMainWindow) {
        tab.content = tab.savedContent;
      }
    }
    return true;
  } finally {
    closePromptOpen = false;
  }
}

// Expose to child composables (useFiles) via provide/inject
provide('showUnsavedDialog', showUnsavedDialog);
(window as any).__solomd_showUnsavedDialog = showUnsavedDialog;

// File-changed dialog state
const fileChangedOpen = ref(false);
const fileChangedFileName = ref('');
let fileChangedResolve: ((action: 'reload' | 'overwrite' | 'cancel') => void) | null = null;

function showFileChangedDialog(fileName: string): Promise<'reload' | 'overwrite' | 'cancel'> {
  fileChangedFileName.value = fileName;
  fileChangedOpen.value = true;
  return new Promise((resolve) => {
    fileChangedResolve = resolve;
  });
}
function onFileChangedAction(action: 'reload' | 'overwrite' | 'cancel') {
  fileChangedOpen.value = false;
  if (fileChangedResolve) {
    fileChangedResolve(action);
    fileChangedResolve = null;
  }
}

const shortcuts = useShortcuts({
  openPalette: () => (paletteOpen.value = true),
  openSettings: () => (settingsOpen.value = true),
  openHelp: () => openHelpAt('syntax'),
  openGlobalSearch: () => openAndFocusGlobalSearchPane(),
  openRagSearch: () => openAndFocusGlobalSearchPane(),
  openQuickSwitcher: () => (quickSwitcherOpen.value = true),
  openCjkProofread: () => (cjkProofreadOpen.value = true),
});

useFileWatcher(showFileChangedDialog);

// v4.6.2 — Ctrl/Cmd + mouse wheel zooms the whole app (Obsidian-style),
// reusing the globalZoom axis so ⌘0 still resets it and it works in edit +
// preview + split (window-level capture handler). Trackpad pinch also arrives
// here (browsers set ctrlKey on pinch), so pinch-to-zoom works too. passive:false
// lets us preventDefault so the page doesn't scroll while zooming.
let lastWheelZoomAt = 0;
// #215 — how much wheel delta has to accumulate before one 0.1 zoom step
// fires. The old code stepped on any `deltaY !== 0`, so on macOS — where Cmd
// is held constantly for ⌘S, ⌘Tab, ⌘-click — a trackpad resting under a
// drifting finger emits deltas of well under 1 and silently rescaled the whole
// app ("有时候鼠标、触摸板没有滚动也容易引起缩放"). Rate-throttling alone could
// not fix that: it caps how often a step fires, not how little input it takes.
const WHEEL_ZOOM_STEP_DELTA = 12;
let wheelZoomAccum = 0;
function onWheelZoom(e: WheelEvent): void {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (!settings.wheelZoomEnabled) return; // #215 — gesture switched off entirely
  if ((e.target as Element | null)?.closest?.('.wb-overlay, .excalidraw-overlay, .excalidraw-file-view, .cm-live-block--tldraw')) {
    return;
  }
  e.preventDefault();
  if (e.deltaY === 0) return;

  // Reverse of direction ends a gesture: drop the accumulator so a deliberate
  // zoom-out right after a zoom-in isn't swallowed by leftover opposite delta.
  if (wheelZoomAccum !== 0 && Math.sign(e.deltaY) !== Math.sign(wheelZoomAccum)) {
    wheelZoomAccum = 0;
  }
  wheelZoomAccum += e.deltaY;
  if (Math.abs(wheelZoomAccum) < WHEEL_ZOOM_STEP_DELTA) return;

  // #125 — a trackpad pinch / momentum wheel fires dozens of events per gesture;
  // applying a 0.1 step to each rocketed the zoom and made the layout shake.
  // Throttle to one step per ~60ms so zooming is smooth and controllable.
  const now = Date.now();
  if (now - lastWheelZoomAt < 60) return;
  lastWheelZoomAt = now;
  const dir = wheelZoomAccum < 0 ? 1 : -1;
  wheelZoomAccum = 0;
  settings.setGlobalZoom((settings.globalZoom || 1) + dir * 0.1);
}

// Esc closes the topmost modal
function onZoomShortcut(e: KeyboardEvent): boolean {
  // Three independent zoom axes (v4.3.0 issue #72 + PR #74 yzcj105). The UI
  // (⌘= / ⌘- / ⌘0) and editor (⌘⇧= / ⌘⇧- / ⌘⇧0) axes are rebindable actions
  // now (lib/keybindings.ts — the Typora / Word preset hands ⌘= / ⌘- / ⌘0 to
  // the heading-level commands). Only the preview axis stays here: it is
  // ⌃⌘ on macOS, which the "Mod" binding grammar cannot express.
  if (!(e.metaKey && e.ctrlKey) || e.altKey) return false;
  const isIn = e.key === '=' || e.key === '+';
  const isOut = e.key === '-' || e.key === '_';
  const isReset = e.key === '0';
  if (!isIn && !isOut && !isReset) return false;
  e.preventDefault();
  if (isIn) settings.previewFontIn();
  else if (isOut) settings.previewFontOut();
  else settings.resetPreviewFontSize();
  return true;
}

function onEsc(e: KeyboardEvent) {
  if (onZoomShortcut(e)) return;
  if (e.key !== 'Escape') return;
  if (sidebarCtx.value) sidebarCtx.value = null;
  else if (aboutOpen.value) aboutOpen.value = false;
  else if (cjkProofreadOpen.value) cjkProofreadOpen.value = false;
  else if (ragSearchOpen.value) ragSearchOpen.value = false;
  else if (fileChangedOpen.value) fileChangedOpen.value = false;
  else if (helpOpen.value) helpOpen.value = false;
  else if (quickSwitcherOpen.value) quickSwitcherOpen.value = false;
  else if (paletteOpen.value) paletteOpen.value = false;
  else if (settingsOpen.value) settingsOpen.value = false;
  // v2.4: reading mode is "modal-like" too — Esc exits back to the
  // previous view. Lowest priority so any open dialog beats it.
  else if (settings.viewMode === 'reading') settings.exitReadingMode();
}

function onCursor(line: number, col: number) {
  cursorLine.value = line;
  cursorCol.value = col;
}

function onSelection(text: string) {
  selectionText.value = text;
}

function onOutlineGoto(line: number) {
  // #951 — Immediately update outline highlight when jumping inside Mindmap view.
  if (settings.viewMode === 'mindmap') {
    mindmapSelectLine.value = line;
  }
  // Dispatch a custom event that PaneContent listens for
  window.dispatchEvent(new CustomEvent('solomd:outline-goto', {
    detail: { line, paneId: tiles.focusedPaneId },
  }));
}

import { dataThemeFor } from './lib/themes';

// #910 — Debounce session persistence and avoid concatenating 2× full document
// content across all open tabs on every reactive flush/tab switch (which caused
// O(N²) synchronous JSON.stringify + localStorage stalls when opening/switching tabs).
let persistSessionTimer: ReturnType<typeof setTimeout> | null = null;
function flushSessionPersist() {
  if (persistSessionTimer) {
    clearTimeout(persistSessionTimer);
    persistSessionTimer = null;
  }
  tabs.persist();
  try {
    if (getCurrentWindow().label === 'main') {
      tiles.persist();
    }
  } catch {
    tiles.persist();
  }
}
function scheduleSessionPersist() {
  if (persistSessionTimer) clearTimeout(persistSessionTimer);
  persistSessionTimer = setTimeout(flushSessionPersist, 400);
}
function onBeforeUnload() {
  flushPendingEdits();
  flushSessionPersist();
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', onBeforeUnload);
}

watch(
  () => [
    tabs.activeId,
    tabs.tabs.length,
    tabs.contentRevision,
    ...tabs.tabs.map(
      (t) =>
        `${t.id}|${t.fileName}|${t.filePath ?? ''}|${t.language}|${t.content === t.savedContent ? '0' : '1'}`,
    ),
  ],
  () => {
    scheduleSessionPersist();
  },
  { deep: false },
);

// Persist tiles when root structure changes
watch(
  () => JSON.stringify(tiles.root),
  () => tiles.persist(),
);

// A split focuses the new pane (tiles.splitPane), but nothing moved the
// keyboard there, so typing right after Ctrl+\ went nowhere. Follow the
// pane focus into its editor once that editor has mounted.
watch(
  () => tiles.allLeaves.length,
  (n, prev) => {
    if (n > prev) {
      focusActiveEditorSoon(() => tiles.focusedPaneId, { onlyIfIdle: false, strict: true, timeoutMs: 2000 });
    }
  },
);

// Sync tabs.activeId changes to the focused pane's leaf.
// When newTab() or openFromDisk() set activeId, propagate it to the tile leaf.
watch(
  () => tabs.activeId,
  (newActiveId) => {
    if (newActiveId) tiles.syncFromTabs(newActiveId);
  },
);

// Window title — keep "<filename> — SoloMD" so the OS taskbar /
// dock / Cmd-Tab can distinguish multiple SoloMD windows. Falls back
// to "SoloMD" when no document is active. Issue #53.
//
// Win11-ARM regression (v4.5 report, but pre-existing since v4.4.x — the
// cold-start-with-file path is byte-identical): the document loaded but
// the title stayed "SoloMD". On Windows the JS `setTitle()` issued during
// the cold-start mount burst didn't land (the window isn't ready to accept
// it yet, and the rejected promise was swallowed), whereas macOS WKWebView
// applied it fine. Two-pronged, platform-agnostic fix:
//   1. Set `document.title` too — on Windows, WebView2 mirrors the native
//      window title from the page title, so this lands even when the
//      direct `setTitle()` call is dropped. (Also fixes the stale
//      "Tauri + Vue …" placeholder that index.html shipped with.)
//   2. Await `setTitle()` so a rejection is actually caught + logged,
//      instead of floating off as an unhandled promise.
const applyWindowTitle = async (name?: string) => {
  const title = name ? `${name} — SoloMD` : 'SoloMD';
  document.title = title;
  // macOS uses `titleBarStyle: "Overlay"` + `hiddenTitle: true` — the
  // document name is shown in the in-app toolbar (SoloMD mark + filename).
  // Calling setTitle() here would un-hide the native macOS title bar text,
  // which overlaps and obscures the in-app toolbar's document name.
  // Skip the native call on macOS; document.title above is enough for
  // taskbar / mission-control / window-switcher labels.
  if (isMacOS()) return;
  try {
    await getCurrentWindow().setTitle(title);
  } catch (err) {
    // Non-Tauri context (Vitest, SSR) — or a window not yet ready to
    // accept it; document.title above is the cross-platform fallback.
    console.debug('setTitle failed (document.title fallback applied)', err);
  }
};
watch(
  () => tabs.activeTab?.fileName,
  (name) => {
    void applyWindowTitle(name);
  },
  { immediate: true },
);

// v2.4: on iOS / iPad, default to reading mode whenever a markdown tab
// becomes active (and the user hasn't opted out via the setting). Skips
// non-markdown docs so plaintext tabs still get the editor.
watch(
  () => tabs.activeId,
  (newActiveId) => {
    if (!newActiveId) return;
    if (!isIOS()) return;
    if (!settings.readingByDefaultOnMobile) return;
    const t = tabs.activeTab;
    if (!t || t.language !== 'markdown') return;
    if (settings.viewMode === 'reading') return;
    settings.lastNonReadingViewMode = settings.viewMode;
    settings.viewMode = 'reading';
    settings.persist();
  },
  { immediate: true },
);

// #475 — Brief centered HUD pill showing the current zoom percentage whenever
// global UI zoom, editor font size, or preview font size changes.
const zoomHudText = ref('');
let zoomHudTimer: ReturnType<typeof setTimeout> | null = null;
function showZoomHud(label: string) {
  zoomHudText.value = label;
  if (zoomHudTimer) clearTimeout(zoomHudTimer);
  zoomHudTimer = setTimeout(() => {
    zoomHudText.value = '';
    zoomHudTimer = null;
  }, 1200);
}
watch(
  () => settings.globalZoom,
  (z, prev) => {
    if (prev === undefined || z === prev) return;
    showZoomHud(`${Math.round((z || 1) * 100)}%`);
  },
);
watch(
  () => settings.fontSize,
  (sz, prev) => {
    if (prev === undefined || sz === prev) return;
    const pct = Math.round(((sz || 16) / 16) * 100);
    showZoomHud(`${pct}% (${sz}px)`);
  },
);
watch(
  () => settings.previewFontSize,
  (sz, prev) => {
    if (prev === undefined || sz === prev) return;
    const pct = Math.round(((sz || 16) / 16) * 100);
    showZoomHud(`${pct}% (${sz}px)`);
  },
);
watchEffect(() => {
  document.documentElement.style.setProperty('--ui-font-size', `${settings.uiFontSize}px`);
});

// v4.3.0 (issue #72): global zoom — scales everything for high-DPI screens.
// #192: CSS `zoom` on the root is render-only in WebKit — layout metrics and
// mouse coordinates stay unscaled, so after ⌘+/⌘- CodeMirror placed the caret
// at the *unzoomed* position under the pointer (drift grows away from the
// top-left corner). The native webview zoom (WKWebView pageZoom / WebView2 /
// webkit2gtk zoom level) keeps one coordinate space end to end; CSS zoom
// stays as the browser-mode fallback where getCurrentWebview() throws.
watchEffect(() => {
  const z = settings.globalZoom || 1;
  if (macTitleBar) {
    document.documentElement.style.setProperty('--mac-titlebar-zoom', String(z));
  }
  try {
    const webview = getCurrentWebview();
    void webview
      .setZoom(z)
      .then(() => {
        (document.documentElement.style as any).zoom = '';
        if (macTitleBar) {
          void invoke<number | null>('sync_macos_titlebar')
            .then((rightEdge) => {
              if (rightEdge != null) {
                document.documentElement.style.setProperty('--mac-window-controls-right', `${rightEdge}px`);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {
        (document.documentElement.style as any).zoom = String(z);
      });
  } catch {
    (document.documentElement.style as any).zoom = String(z);
  }
});

// #190 — dedicated code font. Overrides the --font-mono token app-wide
// (code blocks in preview/live edit, inline code, fenced editors). Empty
// keeps the built-in monospace stack from tokens.css.
watchEffect(() => {
  const f = (settings.codeFontFamily || '').trim();
  if (f) {
    void ensureCustomFontLoaded(f);
    const quoted = /[\s/.\\]/.test(f) && !/^["']/.test(f) && !f.includes(',') ? `"${f}"` : f;
    document.documentElement.style.setProperty(
      '--font-mono',
      `${quoted}, "JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, monospace`,
    );
  } else {
    document.documentElement.style.removeProperty('--font-mono');
  }
});

// v4.3.0 (PR #74 — yzcj105): preview-pane font size, surfaced as a CSS
// custom property so Preview.vue can read it without re-rendering content.
watchEffect(() => {
  document.documentElement.style.setProperty(
    '--content-font-size',
    `${settings.previewFontSize || settings.fontSize || 16}px`,
  );
  document.documentElement.style.setProperty(
    '--editor-line-height',
    String(settings.lineHeight || 1.8),
  );
  document.documentElement.style.setProperty(
    '--paragraph-spacing',
    `${settings.paragraphSpacing ?? 0.9}em`,
  );
  document.documentElement.style.setProperty(
    '--editor-letter-spacing',
    `${settings.letterSpacing ?? 0.02}em`,
  );
  // #684 — Unified alignment CSS variables for images, diagrams, and display math
  // across Live Edit, Preview, and Reading modes.
  const ma = settings.editorMediaAlign || 'left';
  document.documentElement.style.setProperty('--media-align', ma);
  document.documentElement.style.setProperty(
    '--media-justify',
    ma === 'center' ? 'center' : ma === 'right' ? 'flex-end' : 'flex-start',
  );
  document.documentElement.style.setProperty(
    '--media-margin-left',
    ma === 'left' ? '0' : 'auto',
  );
  document.documentElement.style.setProperty(
    '--media-margin-right',
    ma === 'right' ? '0' : 'auto',
  );
});

// #141 — keep the markdown-it singleton's `breaks` option in lockstep with
// the setting (runs once on hydration and again on every toggle).
watchEffect(() => {
  setMarkdownHardBreaks(settings.markdownHardBreaks);
});

// Keep the numbered-section auto-heading preprocessor in lockstep with its
// opt-in setting (same singleton-flag pattern as breaks above).
watchEffect(() => {
  setMarkdownAutoNumberHeadings(settings.markdownAutoNumberHeadings);
});

// #216 — curly-quote substitution is opt-in (same pattern as breaks above).
watchEffect(() => {
  setMarkdownSmartQuotes(settings.smartQuotes);
});

// #133 — the rendered preview previously ignored the editor `fontFamily`
// setting (it was hardcoded to the UI font), so in split view the two panes
// used different typefaces. Surface the chosen face — with the same CJK
// fallback stack the editor uses — so Preview.vue / ReadingView render in it.
watchEffect(() => {
  const root = document.documentElement;
  if (settings.fontFamily.trim()) {
    void ensureCustomFontLoaded(settings.fontFamily);
  }
  root.style.setProperty('--content-font-family', buildEditorFontStack(settings.fontFamily));
  // Gitee IK9BBG — reading mode has its own serif stack, so it swallowed the
  // font setting whole. `--content-font-family` can't be used as the override
  // (it's always set, and would replace the serif look for everyone), so
  // publish a second variable only when the user actually picked a face.
  if (settings.fontFamily.trim()) {
    root.style.setProperty('--content-font-user', buildEditorFontStack(settings.fontFamily));
  } else {
    root.style.removeProperty('--content-font-user');
  }
});

// bug/C1 — the native menu (macOS menubar, Linux window menu) is built from
// the same tree as the Windows title-bar menubar (lib/app-menu.ts): labels in
// the UI language, accelerators = the bindings in effect (#180: a rebound
// action must lose its old chord from the native menu, or macOS keeps firing
// it and the rebind only ever adds a second key), check marks = live state.
// Windows has no native menu bar; mobile has none at all.
const appMenu = useAppMenu();
const nativeMenuPlatform = '__TAURI_INTERNALS__' in window && !isMobile() && !isWindowsDesktop()
  ? (isMacOS() ? 'mac' : 'linux')
  : null;
// The 面板 › 大纲 check mark is per tab, so switching tabs re-runs this; only
// rebuild the native menu when the spec actually changed.
let lastNativeSpec = '';
watchEffect(() => {
  if (!nativeMenuPlatform) return;
  const menus = appMenu.menuFor(nativeMenuPlatform);
  const spec = toNativeSpec(menus, { overrides: { ...settings.keybindings } });
  const key = JSON.stringify(spec);
  if (key === lastNativeSpec) return;
  lastNativeSpec = key;
  invoke('set_menu_spec', { menus: spec }).catch((e) => {
    lastNativeSpec = '';
    console.warn('[menu] set_menu_spec failed', e);
  });
});
watchEffect(() => {
  invoke('save_language_preference', { lang: settings.language }).catch(() => {});
});

// App-wide scrollbar style (`slim` | `classic` | `auto-hide` | `hidden`).
// In `auto-hide` mode, mark only the actually scrolling container with
// `.solomd-scrolling` (avoiding full-DOM invalidation and cross-pane flashing)
// and throttle timer re-arming during 60-120 Hz wheel/trackpad scrolling.
const autoHideScrollTimers = new Map<
  HTMLElement,
  { timer: ReturnType<typeof setTimeout>; armedAt: number }
>();
let autoHideScrollListening = false;
function onAutoHideScroll(e: Event) {
  const el =
    e.target instanceof HTMLElement
      ? e.target
      : e.target === document
        ? document.documentElement
        : null;
  if (!el) return;
  if (!el.classList.contains('solomd-scrolling')) {
    el.classList.add('solomd-scrolling');
  }
  const now = performance.now();
  const prev = autoHideScrollTimers.get(el);
  if (prev && now - prev.armedAt < 150) return;
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    autoHideScrollTimers.delete(el);
    el.classList.remove('solomd-scrolling');
  }, 900);
  autoHideScrollTimers.set(el, { timer, armedAt: now });
}
function stopAutoHideScrollListener() {
  if (autoHideScrollListening) {
    window.removeEventListener('scroll', onAutoHideScroll, true);
    autoHideScrollListening = false;
  }
  for (const [el, entry] of autoHideScrollTimers) {
    clearTimeout(entry.timer);
    el.classList.remove('solomd-scrolling');
  }
  autoHideScrollTimers.clear();
}

watchEffect(() => {
  const style = settings.scrollbarStyle;
  document.documentElement.setAttribute('data-scrollbar', style);
  if (style === 'auto-hide') {
    if (!autoHideScrollListening) {
      window.addEventListener('scroll', onAutoHideScroll, { capture: true, passive: true });
      autoHideScrollListening = true;
    }
  } else {
    stopAutoHideScrollListener();
  }
});

// #282 — nearly every marketplace theme declares its palette for `:root`,
// `:root[data-theme="light"]` and `:root[data-theme="dark"]` in one rule, and
// custom-theme.ts injects it after the app bundle, so it wins in every slot:
// the attribute below still flips and not one colour moves. The reporter hit
// this from the toolbar's light/dark button, where there is no room for an
// explanation, and concluded the theme switch was broken. Say it once, when
// he acts — never on startup, where it would be a scold about a choice he
// already made.
let themeAppliedOnce = false;
watchEffect(() => {
  document.documentElement.setAttribute('data-theme', dataThemeFor(settings.theme, !!settings.customCssPath));
  // 5.0 tokens: the exact default palette stays out of a marketplace theme's way.
  document.documentElement.toggleAttribute('data-custom-theme', !!settings.customCssPath);
  const dark = themeFamily(settings.theme) === 'dark';
  const customBg = (dark ? settings.customBgDark : settings.customBgLight)?.trim() || '';
  const customText = (dark ? settings.customTextDark : settings.customTextLight)?.trim() || '';
  const customHighlight = (dark ? settings.customHighlightDark : settings.customHighlightLight)?.trim() || '';
  const customActiveLine = (dark ? settings.customActiveLineDark : settings.customActiveLineLight)?.trim() || '';
  const customCodeBg = (dark ? settings.customCodeBgDark : settings.customCodeBgLight)?.trim() || '';
  const customQuoteBg = (dark ? settings.customQuoteBgDark : settings.customQuoteBgLight)?.trim() || '';
  const rootStyle = document.documentElement.style;
  if (customBg) {
    rootStyle.setProperty('--bg', customBg);
    rootStyle.setProperty('--custom-bg', customBg);
    rootStyle.setProperty('--bg-elev', `color-mix(in srgb, ${customBg} 94%, ${dark ? '#ffffff' : '#000000'})`);
    rootStyle.setProperty('--bg-sidebar', `color-mix(in srgb, ${customBg} 96%, #000000)`);
  } else {
    rootStyle.removeProperty('--bg');
    rootStyle.removeProperty('--custom-bg');
    rootStyle.removeProperty('--bg-elev');
    rootStyle.removeProperty('--bg-sidebar');
  }
  if (customText) {
    rootStyle.setProperty('--text', customText);
    rootStyle.setProperty('--custom-text', customText);
  } else {
    rootStyle.removeProperty('--text');
    rootStyle.removeProperty('--custom-text');
  }
  if (customHighlight) {
    rootStyle.setProperty('--custom-highlight', customHighlight);
    rootStyle.setProperty('--mark-bg', `color-mix(in srgb, ${customHighlight} ${dark ? '52%' : '62%'}, transparent)`);
  } else {
    rootStyle.removeProperty('--custom-highlight');
    rootStyle.removeProperty('--mark-bg');
  }
  if (customActiveLine) {
    rootStyle.setProperty('--custom-active-line', customActiveLine);
    rootStyle.setProperty('--active-line-bg', `color-mix(in srgb, ${customActiveLine} ${dark ? '30%' : '38%'}, transparent)`);
  } else {
    rootStyle.removeProperty('--custom-active-line');
    rootStyle.removeProperty('--active-line-bg');
  }
  if (customCodeBg) {
    rootStyle.setProperty('--md-code-bg', customCodeBg);
  } else {
    rootStyle.removeProperty('--md-code-bg');
  }
  if (customQuoteBg) {
    rootStyle.setProperty('--md-quote-bg', customQuoteBg);
  } else {
    rootStyle.removeProperty('--md-quote-bg');
  }
  // Ensure explicit UI color picker choices win even if a custom CSS file
  // hard-coded `blockquote { background: ... }` or `pre { background: ... }`
  // instead of reading `--md-quote-bg` / `--md-code-bg`.
  if (typeof document !== 'undefined') {
    const OVERRIDE_STYLE_ID = 'solomd-ui-color-overrides';
    const rules: string[] = [];
    if (customQuoteBg) {
      rules.push(
        `.cm-editor .cm-md-quote-line:not(.cm-md-callout-line), .md-preview blockquote:not(.md-callout), .plain-block--quote { background-color: ${customQuoteBg} !important; background: ${customQuoteBg} !important; }`,
      );
    }
    if (customCodeBg) {
      rules.push(
        `.cm-editor .cm-md-fenced-line, .md-preview pre, .plain-block--code { background-color: ${customCodeBg} !important; background: ${customCodeBg} !important; }`,
      );
    }
    let overrideEl = document.getElementById(OVERRIDE_STYLE_ID) as HTMLStyleElement | null;
    if (rules.length > 0) {
      if (!overrideEl) {
        overrideEl = document.createElement('style');
        overrideEl.id = OVERRIDE_STYLE_ID;
      }
      overrideEl.textContent = rules.join('\n');
      // Keep appended last in <head> so it stays after #solomd-custom-theme
      if (document.head.lastElementChild !== overrideEl) {
        document.head.appendChild(overrideEl);
      }
    } else if (overrideEl) {
      overrideEl.remove();
    }
  }
  if (isIOS()) {
    invoke('ios_set_appearance', { dark }).catch(() => {});
  }
  const overriddenBy = settings.customCssPath;
  if (!themeAppliedOnce) {
    themeAppliedOnce = true;
    return;
  }
  if (!overriddenBy) return;
  const name = (overriddenBy.split(/[\\/]/).pop() || overriddenBy).replace(/\.css$/i, '');
  void import('./stores/toasts').then(({ useToastsStore }) => {
    useToastsStore().warning(t('settings.customThemeOverrides', { name }), 6000);
  });
});

// #604 — Keep desktop window floating above other windows when Always on Top is toggled.
watch(
  () => settings.alwaysOnTop,
  (pinned) => {
    if (isMobile()) return;
    try {
      void getCurrentWindow().setAlwaysOnTop(pinned).catch(() => {});
    } catch {
      /* non-Tauri test/browser harness */
    }
  },
  { immediate: true },
);

// v2.0: keep the Rust workspace index in sync with the active folder.
watchEffect(() => {
  workspaceIndex.setFolder(workspace.currentFolder).catch(() => {});
});

// v4.6.1 F1: bind the properties store to the workspace so display-mode
// overrides + pinned list load/save from .solomd/properties.json (the store
// shipped in 4.6 but setFolder was never called → persistence silently no-op'd).
watchEffect(() => {
  properties.setFolder(workspace.currentFolder).catch(() => {});
});

// #173: auto-discover `<workspace>/.solomd/plugins/*.json` when opening a vault.
watchEffect(() => {
  const folder = workspace.currentFolder;
  if (!folder || folder.startsWith('saf:') || folder.startsWith('content://')) return;
  void import('./lib/user-plugins').then(({ syncWorkspacePlugins }) => {
    syncWorkspacePlugins(folder).catch(() => {});
  });
});

// #850 — tidy legacy flat daily notes into the year/month folders the
// configured format asks for, once per workspace AFTER the initial startup
// cloud sync pull settles so we never race a live cloud pull and re-download
// moved-away flat files back into `Daily/`.
const dailyNotesOrganized = new Set<string>();
watchEffect(() => {
  const folder = workspace.currentFolder;
  if (!folder || !settings.dailyNotesEnabled) return;
  if (folder.startsWith('saf:') || folder.startsWith('content://')) return;
  if (dailyNotesOrganized.has(folder)) return;
  dailyNotesOrganized.add(folder);

  let ran = false;
  const runTidy = () => {
    if (ran) return;
    ran = true;
    window.removeEventListener('solomd:startup-sync-settled', onSettled);
    clearTimeout(fallbackTimer);
    if (workspace.currentFolder !== folder || !settings.dailyNotesEnabled) return;
    void import('./composables/useDailyNotes').then(({ useDailyNotes }) => {
      useDailyNotes().organizeDailyNotes().catch(() => {});
    });
  };
  const onSettled = () => runTidy();
  window.addEventListener('solomd:startup-sync-settled', onSettled);
  // Fallback if startup pull didn't run or is taking long on offline network.
  const fallbackTimer = setTimeout(runTidy, 8000);
});

// v2.4: push the active folder into the capture endpoint's view of the
// world, so the localhost HTTP server knows where to write captured notes
// (or returns 503 when no folder is open).
watchEffect(() => {
  const folder = workspace.currentFolder;
  invoke('capture_set_workspace', { folder: folder ?? null }).catch(() => {});
  // v4.0: same dance for the public REST API server. Both endpoints share
  // the "I 503 when no folder is open" contract, so they read from
  // independent state but get pushed together.
  invoke('rest_set_workspace', { folder: folder ?? null }).catch(() => {});
});

// Quick capture's hotkey is an OS-level registration owned by Rust, but the
// setting that decides it lives in the frontend — so push it on start and on
// every change. Passing null unregisters, which is what "off" has to mean for
// a chord that would otherwise stay stolen from every other application.
watchEffect(() => {
  if (isMobile()) return;
  const accel = settings.quickCaptureEnabled ? settings.quickCaptureShortcut : null;
  invoke('quick_capture_set_shortcut', { accelerator: accel })
    .then(() => {
      quickCaptureError.value = '';
    })
    .catch((e) => {
      // Almost always "another app already owns this chord". Surfaced in
      // Settings rather than as a toast: nothing is broken, and a modal
      // complaint at every launch would be worse than the conflict.
      quickCaptureError.value = String(e);
      console.warn('[quickCapture] shortcut not registered', e);
    });
});

// v2.3: keep the RAG index in sync with the toggle + active folder. When
// `ragEnabled` flips on we trigger a background scan via the Rust side
// (`rag_set_enabled` already wraps run_indexer). When the folder
// changes we refresh the status line so the panel shows the right
// counters.
let ragLastFolder: string | null = null;
let ragLastEnabled = false;
watchEffect(() => {
  const folder = workspace.currentFolder;
  const enabled = settings.ragEnabled;
  if (folder === ragLastFolder && enabled === ragLastEnabled) return;
  ragLastFolder = folder;
  ragLastEnabled = enabled;
  if (!folder) {
    rag.refreshStatus(null);
    return;
  }
  if (enabled) {
    rag.setEnabled(folder, true).catch(() => {});
  } else {
    rag.refreshStatus(folder).catch(() => {});
  }
});

// v2.6: a successful GitHub pull touched files on disk under us. Refresh
// the workspace index so the file tree + backlinks pick up renames /
// deletions, and rebuild git history caches so the History panel reflects
// the merge commit. Active editor tabs reload from disk only if they're
// clean (we never blow away a user's unsaved edits, even from a sync).
window.addEventListener('solomd:remote-pulled', () => {
  void workspaceIndex.rescan();
  // Reload clean open tabs from disk so remote cloud/Git pull updates are
  // immediately reflected in the editor instead of staying stale and risking
  // a silent overwrite on the next save.
  void (async () => {
    window.dispatchEvent(new Event('solomd:flush-content-sync'));
    for (const snapshot of [...tabs.tabs]) {
      const origPath = snapshot.filePath;
      if (!origPath || snapshot.textpackPath) continue;
      if (snapshot.content !== snapshot.savedContent) continue;
      try {
        const res = await invoke<{ content: string; encoding?: string; had_bom?: boolean }>('read_file', {
          path: origPath,
        });
        // Re-check live tab state after the async read so concurrent typing
        // or a rename during the await is never overwritten.
        window.dispatchEvent(new Event('solomd:flush-content-sync'));
        const liveTab = tabs.tabs.find((x) => x.id === snapshot.id);
        if (!liveTab || liveTab.filePath !== origPath || liveTab.content !== liveTab.savedContent) {
          continue;
        }
        tabs.applyDiskRead(liveTab.id, {
          content: res.content || '',
          encoding: res.encoding || 'UTF-8',
          hadBom: Boolean(res.had_bom),
        });
      } catch {
        /* file may have been removed remotely */
      }
    }
  })();
});

// Wire SyncStatusPill's conflict-resolver click to open the History panel.
window.addEventListener('solomd:open-history-panel', () => {
  if (!settings.showHistoryPanel) {
    settings.toggleHistoryPanel();
  }
});

// Listen for the `solomd://index-updated` event the workspace_index
// emits on watcher debounces. When semantic search is on, mirror that
// event into a single-file rescan so the embeddings stay fresh without
// a full reindex on every save.
window.addEventListener(
  'solomd:rag-bus',
  (e) => {
    if (!settings.ragEnabled) return;
    const detail = (e as CustomEvent).detail || {};
    const path = detail.path;
    if (typeof path === 'string') {
      rag.reindexFile(workspace.currentFolder, path).catch(() => {});
    }
  },
);

// v2.0 F2: load the Hunspell dictionary on demand.
// #246 — the language is no longer pinned to en_US. `spellcheckLang` drives
// it, and changing it reloads, so a user who drops es_ES into
// `<config>/dictionaries/` and picks it gets Spanish checking immediately
// instead of every word flagged against an English dictionary.
// The loaded-for bookkeeping lives in lib/spell-suggest.ts, which the editor
// right-click menu (#376) also loads through on demand.
watchEffect(() => {
  const lang = settings.spellcheckLang || 'en_US';
  if (settings.spellcheckEnabled) void ensureSpellDict(lang);
});

watch(
  () => settings.customCssPath,
  (path) => {
    loadCustomTheme(path);
  },
  { immediate: true }
);

function onOpenHelpEvent() {
  openHelpAt('syntax');
}
function onOpenSearchEvent(e?: Event) {
  const showOnly = Boolean((e as CustomEvent | undefined)?.detail?.showOnly);
  if (showOnly) openAndFocusGlobalSearchPane();
  else toggleGlobalSearch();
}
function onOpenCjkProofreadEvent() {
  cjkProofreadOpen.value = true;
}

// TagsPanel emits `filter-tag` when the user clicks a tag — open the search
// pane and prefill `#tag`. If the same tag is clicked while search is
// already open, clear/reset the prefill ref to retrigger the watcher.
function onFilterTag(tag: string) {
  const newPrefill = `#${tag}`;
  if (searchOpen.value && searchPrefill.value === newPrefill) {
    searchPrefill.value = undefined;
    nextTick(() => {
      searchPrefill.value = newPrefill;
    });
  } else {
    searchPrefill.value = newPrefill;
  }
  // #209 — same hidden-sidebar trap: clicking a tag has to un-hide the strip,
  // otherwise the prefill lands in a pane nobody can see.
  openGlobalSearchPane();
}

let unlistenOpened: UnlistenFn | null = null;
let unlistenMenu: UnlistenFn | null = null;
let unlistenWindowDestroyed: UnlistenFn | null = null;
let unlistenCloseRequested: UnlistenFn | null = null;
let unlistenDragDrop: UnlistenFn | null = null;

async function openExternalFile() {
  const filePath = tabs.activeTab?.filePath;
  if (!filePath) {
    console.warn('openExternal: no file path');
    return;
  }
  try {
    await openPath(filePath);
  } catch (e) {
    (await import('./stores/toasts')).useToastsStore().error(String(e));
  }
}

const menuCommands = useCommands();
const updateCheck = useUpdateCheck();

/** Insert-menu snippets (`$|$` marks where the caret lands) — the same
 *  templates the toolbar's Insert menu uses. */
const INSERT_SNIPPETS: Record<string, string> = {
  'insert.mathBlock': '\n$$\n$|$\n$$\n',
  'insert.mathInline': '$$|$$',
  'insert.mermaid': MERMAID_INSERT_SNIPPET,
  'insert.hr': '\n---\n',
};

/**
 * Undo / Redo from a menu item (the Windows in-app menubar, and the Linux
 * native menu, where muda has no predefined Undo/Redo). CodeMirror keeps its
 * own history, which `execCommand('undo')` never reaches, so a focused
 * CodeMirror editor gets its real undo/redo command; anything else (the plain
 * Windows editor, a settings field) gets the browser's.
 */
async function runEditHistory(kind: 'undo' | 'redo') {
  const active = document.activeElement;
  const cmRoot = active instanceof HTMLElement ? active.closest<HTMLElement>('.cm-editor') : null;
  if (cmRoot) {
    const [{ EditorView }, { undo, redo }] = await Promise.all([
      import('@codemirror/view'),
      import('@codemirror/commands'),
    ]);
    const view = EditorView.findFromDOM(cmRoot);
    if (view) {
      (kind === 'undo' ? undo : redo)(view);
      view.focus();
      return;
    }
  }
  const isExternalInput =
    active instanceof HTMLElement &&
    !active.closest('.plain-host') &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
  if (isExternalInput) {
    document.execCommand(kind);
    return;
  }
  window.dispatchEvent(new CustomEvent('solomd:editor-history', { detail: { op: kind } }));
}

/**
 * Every menu click — native (`solomd://menu`) and the Windows title-bar
 * menubar (`solomd:menu-action`) — lands here. Ids are the bindable action ids
 * wherever one exists, so a menu item runs exactly what its shortcut runs
 * (`shortcuts.runAction`); then palette commands by id; the rest are the
 * menu-only entries below.
 */
function dispatchMenuAction(id: string) {
  // The table's working copy belongs to its original note/view. Native menu
  // accelerators must not close or change that view underneath the dialog.
  if (tableEditor.session) {
    if (id === 'file.closeTab' || id === 'file.exit') {
      window.dispatchEvent(new Event('solomd:table-close-request'));
    }
    return;
  }
  if (id.startsWith('recent.open:')) {
    const path = workspace.recentFiles[Number(id.slice('recent.open:'.length))];
    if (path) void files.openPath(path);
    return;
  }
  if (id.startsWith('view.mode:')) {
    settings.setViewMode(id.slice('view.mode:'.length) as ViewMode);
    return;
  }
  if (id.startsWith('theme.set:')) {
    settings.setTheme(id.slice('theme.set:'.length) as Theme);
    return;
  }
  if (id === 'insert.table') {
    insertTableDialogOpen.value = true;
    return;
  }
  if (INSERT_SNIPPETS[id]) {
    window.dispatchEvent(
      new CustomEvent('solomd:insert-markdown', {
        detail: { snippet: INSERT_SNIPPETS[id], paneId: tiles.focusedPaneId },
      }),
    );
    return;
  }
  switch (id) {
    case 'file.openFolder':
      files.openFolder();
      return;
    case 'file.openExternal':
      openExternalFile();
      return;
    case 'file.autoSave':
      settings.toggleAutoSaveOnBlur();
      return;
    case 'recent.clear':
      workspace.clearRecent();
      return;
    case 'window.new':
      // #280 — this used to dispatch a `solomd:new-window` event that nothing
      // listened for, so the menu item did nothing at all.
      void openNewWindow().catch(async (e) => {
        console.error('failed to create window', e);
        const toasts = (await import('./stores/toasts')).useToastsStore();
        toasts.warning(t('toast.newWindowFailed'));
      });
      return;
    case 'file.exit':
      // #221 — routes through Tauri's close-requested flow → unsaved-tabs
      // confirm, same as the caption ✕ button.
      void getCurrentWindow().close();
      return;
    case 'view.darkMode':
      settings.setTheme(themeFamily(settings.theme) === 'dark' ? 'light' : 'dark');
      return;
    // v4.3.0 PR #74 — the preview zoom axis is menu/⌃⌘ only.
    case 'view.zoomPreviewIn':
      settings.previewFontIn();
      return;
    case 'view.zoomPreviewOut':
      settings.previewFontOut();
      return;
    case 'view.zoomPreviewReset':
      settings.resetPreviewFontSize();
      return;
    case 'help.markdown':
      openHelpAt('syntax');
      return;
    case 'help.shortcuts':
      openHelpAt('shortcuts');
      return;
    case 'help.cli':
      openHelpAt('cli');
      return;
    case 'help.openLogDir':
      void invoke<string>('sync_get_log_dir')
        .then((dir) => openPath(dir))
        .catch((e) =>
          void import('./stores/toasts').then(({ useToastsStore }) => useToastsStore().error(String(e))),
        );
      return;
    case 'help.exportLogs':
      void invoke<string>('sync_export_logs_to_desktop')
        .then((zipPath) =>
          void import('./stores/toasts').then(({ useToastsStore }) =>
            useToastsStore().success(
              settings.language?.startsWith('zh')
                ? `日志已打包至：${zipPath}`
                : `Logs exported to: ${zipPath}`,
            ),
          ),
        )
        .catch((e) =>
          void import('./stores/toasts').then(({ useToastsStore }) => useToastsStore().error(String(e))),
        );
      return;
    case 'help.checkUpdate':
      void updateCheck.manualCheckUpdate();
      return;
    case 'help.about':
      aboutOpen.value = true;
      return;
    // AI rewrite reads the selection the way the toolbar button does (it
    // handles the plain editor, AI-off and empty-selection cases).
    case 'editor.aiRewrite':
      window.dispatchEvent(new CustomEvent('solomd:toolbar-ai-rewrite'));
      return;
    // #884 — submenu commands of 编辑 → AI 改写选中文字. The toolbar owns
    // selection capture and turns the detail into an overlay open event.
    default:
      if (parseAiRewriteCommandId(id)) {
        window.dispatchEvent(
          new CustomEvent('solomd:toolbar-ai-rewrite', { detail: { commandId: id } }),
        );
        return;
      }
      break;
    // Same routing as the Ctrl+F shortcut: preview / reading has its own find,
    // every editor mode opens the editor's find/replace bar.
    case 'edit.find':
      if (
        (settings.viewMode === 'preview' || settings.viewMode === 'reading') &&
        tabs.activeTab?.language === 'markdown'
      ) {
        window.dispatchEvent(new CustomEvent('solomd:preview-search', { detail: { paneId: tiles.focusedPaneId } }));
      } else {
        window.dispatchEvent(new CustomEvent('solomd:editor-find', { detail: { paneId: tiles.focusedPaneId } }));
      }
      return;
    case 'edit.replace':
      shortcuts.runAction('editor.replace');
      return;
    // Windows unified title bar — the in-app Edit menu (Toolbar.vue). The
    // native menu uses PredefinedMenuItems here; in-app we drive the focused
    // editor directly. `execCommand` covers the Windows editors (plain
    // textarea + contenteditable live blocks); the menubar buttons use
    // `mousedown.prevent` so focus never leaves the editor. (CodeMirror —
    // Vim mode on Windows — keeps its own keyboard-driven undo history.)
    case 'edit.undo':
    case 'edit.redo':
      void runEditHistory(id === 'edit.undo' ? 'undo' : 'redo');
      return;
    case 'edit.cut':
      document.execCommand('cut');
      return;
    case 'edit.copy':
      document.execCommand('copy');
      return;
    case 'edit.paste':
      // execCommand('paste') is blocked in modern engines; read the clipboard
      // through the Tauri plugin and insert as text at the selection.
      void readClipboardText()
        .then((text) => {
          if (text) document.execCommand('insertText', false, text);
        })
        .catch(() => {});
      return;
    case 'edit.selectAll': {
      const cellSession = getActiveTableCellSession();
      if (cellSession?.cellEl?.isConnected) {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(cellSession.cellEl);
          sel.removeAllRanges();
          sel.addRange(range);
          return;
        }
      }
      document.execCommand('selectAll');
      return;
    }
  }
  // A bindable action: exactly what its shortcut does. `false` means it
  // declined (e.g. formatting while a settings field has focus) — that is an
  // answer, not a reason to try something else.
  if (shortcuts.runAction(id) !== null) return;
  const cmd = menuCommands.find((c) => c.id === id);
  if (cmd) {
    void cmd.run();
    return;
  }
  console.warn('unknown menu action', id);
}

/**
 * Backstop for any external link a component renders without handling the
 * click itself (the preview and the live-edit blocks do): the webview must
 * never navigate away from SoloMD — the UI is replaced by the page, and on
 * Windows nothing short of right-click → Back gets out. Runs after the
 * components' own handlers, so anything they prevented is left alone.
 */
function onStrayLinkClick(e: MouseEvent) {
  if (e.defaultPrevented) return;
  const anchor = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  if (!/^(https?|mailto|tel):/i.test(href)) return;
  e.preventDefault();
  void openUrl(href).catch((err) => console.warn('[link] openUrl failed:', href, err));
}

function onDomMenuAction(e: Event) {
  const id = (e as CustomEvent<string>).detail;
  if (id) dispatchMenuAction(id);
}

// #824 — Record network offline/online transitions in the unified daily log.
function onNetworkOffline() {
  appendLocalLog('网络中断');
}
function onNetworkOnline() {
  appendLocalLog('网络连接恢复');
}

// Window size + position are persisted by tauri-plugin-window-state on the
// Rust side. The plugin clamps restored coordinates to the current monitor
// set, which prevents the "window is off-screen, only taskbar thumbnail
// visible" bug that the old localStorage approach had.
// Remove stale localStorage entry from earlier versions on first run.
try {
  localStorage.removeItem('solomd.window.v1');
} catch {}

// #85 — auto-save dirty tabs when the app window loses focus. Gated on the
// `autoSaveOnBlur` setting (default off) inside autoSaveDirtyTabs().
function onWindowBlur() {
  void files.autoSaveDirtyTabs();
  // 5.0 — selections and the sidebar highlight go neutral grey while the
  // window is in the background, as in Finder / Notes (tokens.css
  // --select-inactive).
  document.documentElement.classList.add('window-inactive');
}
function onWindowFocus() {
  document.documentElement.classList.remove('window-inactive');
}

/**
 * iOS: the workspace may be a folder picked with the system picker, whose
 * access is reopened from a bookmark at launch (src-tauri/src/ios_folder.rs,
 * done in Rust setup before the tree lists it). Follow the folder if it was
 * moved; if it can no longer be opened, say so and show the app's own folder
 * instead of an empty, unreadable tree.
 */
async function reconcileIosFolder() {
  if (!workspace.currentFolder) return;
  if (isMacOS()) {
    try {
      const reopened = await invoke<string | null>('ios_restore_folder');
      if (reopened && reopened !== workspace.currentFolder) {
        workspace.setFolder(reopened);
      }
    } catch {
      /* ignore */
    }
    return;
  }
  if (!isIOS()) return;
  try {
    const docs = (await documentDir()).replace(/\/+$/, '');
    const cur = workspace.currentFolder;
    if (cur === docs || cur.startsWith(docs + '/')) return; // the app's own folder
    const reopened = await invoke<string | null>('ios_restore_folder');
    if (reopened) {
      if (reopened !== cur) workspace.setFolder(reopened);
      return;
    }
    workspace.setFolder(docs);
    void import('./stores/toasts').then(({ useToastsStore }) => {
      useToastsStore().warning(t('iosFolder.restoreFailed'), 8000);
    });
  } catch {
    /* not fatal — the tree reports what it cannot read */
  }
}

/**
 * Ask for a GitHub star (an App Store rating in App Store builds) once,
 * after SoloMD has been opened on several different days (lib/star-prompt) — never on day one, never twice, and not
 * in the first minute of a session, when the user came to write.
 */
const STAR_PROMPT_KEY = 'solomd.starPrompt';
const starPromptBannerOpen = ref(false);
let starPromptTimer: ReturnType<typeof setTimeout> | null = null;
let starPromptState: StarPromptState | null = null;

function persistStarPromptDismissed() {
  const today = new Date().toISOString().slice(0, 10);
  starPromptState = markPromptDismissed(starPromptState, today);
  starPromptBannerOpen.value = false;
  try {
    localStorage.setItem(STAR_PROMPT_KEY, JSON.stringify(starPromptState));
  } catch {
    /* ignore storage write error */
  }
}

function onStarPromptClick() {
  persistStarPromptDismissed();
  void openUrl('https://github.com/zhitongblog/solomd').catch(() => {});
}

function onStarPromptDismiss() {
  persistStarPromptDismissed();
}

function scheduleStarPrompt() {
  try {
    if (getCurrentWindow().label !== 'main') return;
  } catch {
    /* non-Tauri browser preview — allow harmlessly */
  }
  const today = new Date().toISOString().slice(0, 10);
  let state: StarPromptState | null = null;
  try {
    state = parseStarPromptState(localStorage.getItem(STAR_PROMPT_KEY));
  } catch {
    state = null;
  }
  const next = recordDay(state, today);
  starPromptState = next;
  try {
    localStorage.setItem(STAR_PROMPT_KEY, JSON.stringify(next));
  } catch {
    return; // no storage: we could never remember having asked
  }
  if (!shouldPrompt(next, today)) return;
  if (starPromptTimer) clearTimeout(starPromptTimer);
  starPromptTimer = setTimeout(() => {
    starPromptTimer = null;
    // Re-read storage after the 60s wait so a dismissal from another window or
    // session never gets overridden or fires a duplicate review sheet.
    const nowDay = new Date().toISOString().slice(0, 10);
    try {
      const latest = parseStarPromptState(localStorage.getItem(STAR_PROMPT_KEY));
      if (latest) {
        starPromptState = latest;
        if (!shouldPrompt(latest, nowDay)) return;
      }
    } catch {
      /* ignore storage read error */
    }
    // App Store builds ask for an App Store rating instead, with Apple's own
    // sheet and no custom question in front of it (src-tauri/src/store_review.rs).
    // Ratings are what that channel's ranking and conversion run on.
    if (IS_APP_STORE_BUILD) {
      persistStarPromptDismissed();
      void invoke('request_store_review').catch(() => {});
      return;
    }
    // Never stack with TelemetryBanner or consume an impression while it is up.
    if (!settings.telemetryNoticeAck) return;
    // Non-App-Store desktop builds show a quiet, persistent one-line banner
    // (StarPromptBanner.vue) for at most STAR_PROMPT_MAX_IMPRESSIONS (3)
    // sessions total, and retire permanently on any click or once the cap hits.
    starPromptState = recordPromptImpression(starPromptState, nowDay);
    try {
      localStorage.setItem(STAR_PROMPT_KEY, JSON.stringify(starPromptState));
    } catch {
      return;
    }
    starPromptBannerOpen.value = true;
  }, 60_000);
}

onMounted(async () => {
  scheduleStarPrompt();
  // Launch: put the keyboard in the editor once it has mounted (the
  // CodeMirror path never focused itself, so typing went nowhere until a
  // click). Skipped on mobile/iPad (#461): programmatic focus without a user
  // gesture on iPadOS 18 activates the bottom UITextInputAssistantItem bar
  // reservation without raising the software keyboard, leaving a bottom black
  // bar and slowing cold launch.
  if (!isMobile()) {
    focusActiveEditorSoon(() => tiles.focusedPaneId, { timeoutMs: 5000 });
  }
  void reconcileIosFolder();
  // #153 (mobile) — Android's WebView reports env(safe-area-inset-top) as 0
  // under forced edge-to-edge, so the toolbar rendered under the status bar
  // and was untappable. Read the real bar heights natively and inject them as
  // CSS vars (the .app padding uses max(env, var)). Physical px → CSS px via
  // devicePixelRatio. Runs only on Android; failures leave the vars unset (0).
  if (isAndroid()) {
    const refreshAndroidInsets = async () => {
      try {
        const insets = await invoke<{ top: number; bottom: number }>('android_system_insets');
        const dpr = window.devicePixelRatio || 1;
        const root = document.documentElement;
        const topPx = settings.mobileHideStatusBar ? 0 : Math.round((insets.top || 0) / dpr);
        // #479 — Remove the redundant bottom blank row in both portrait and
        // landscape on Android/HarmonyOS devices; also honor mobileHideStatusBar.
        root.style.setProperty('--android-safe-top', `${topPx}px`);
        root.style.setProperty('--android-safe-bottom', '0px');
      } catch (e) {
        console.warn('android_system_insets failed', e);
      }
    };
    void refreshAndroidInsets();
    watch(() => settings.mobileHideStatusBar, () => void refreshAndroidInsets());
    window.addEventListener('resize', () => void refreshAndroidInsets());
    window.addEventListener('orientationchange', () => {
      setTimeout(() => void refreshAndroidInsets(), 150);
    });

    // #148 — restore a previously-opened SAF vault. The tree URI + name are
    // persisted in the workspace store; the OS-level grant is separately
    // persisted (takePersistableUriPermission). If that grant is gone (revoked,
    // or a fresh install), drop the stale vault so the user gets a clean "Open
    // Folder" prompt instead of a tree that errors on every read.
    if (workspace.safTreeUri || (workspace.currentFolder && workspace.currentFolder.startsWith('saf:'))) {
      const checkUri = workspace.safTreeUri;
      const curFolder = workspace.currentFolder;
      void (async () => {
        try {
          const { safPersistedTrees, safRecoverVaultForPath } = await import('./lib/saf-fs');
          if (checkUri) {
            const held = await safPersistedTrees();
            if (!held.includes(checkUri)) {
              workspace.setFolder(null);
            }
          } else if (curFolder && curFolder.startsWith('saf:')) {
            const recovered = await safRecoverVaultForPath(curFolder);
            if (recovered) {
              workspace.setSafVault(recovered.treeUri, curFolder, recovered.name);
            } else {
              workspace.setFolder(null);
            }
          }
        } catch (e) {
          console.warn('SAF vault restore check failed', e);
        }
      })();
    }

    // #148 — resolve a SAF folder pick after the system picker returns. The
    // picker is a separate activity that backgrounds our WebView, so the result
    // (onActivityResult → native AtomicReference) can't be awaited inline; we
    // drain it on resume. The 'solomd:saf-picking' flag (set in openFolder)
    // scopes this to an in-flight pick.
    let resolvingSafPick = false;
    const resolveSafPick = async (maxAttempts = 16) => {
      if (resolvingSafPick) return;
      if (localStorage.getItem('solomd:saf-picking') !== '1') return;
      resolvingSafPick = true;
      try {
        const { safResolvePicked } = await import('./lib/saf-fs');
        for (let i = 0; i < maxAttempts; i++) {
          let r: Awaited<ReturnType<typeof safResolvePicked>>;
          try {
            r = await safResolvePicked();
          } catch {
            return;
          }
          if (r === 'pending') {
            await new Promise((res) => setTimeout(res, 300));
            continue;
          }
          localStorage.removeItem('solomd:saf-picking');
          if (r) {
            workspace.setSafVault(r.treeUri, `saf:${r.rootDocId}`, r.name);
            if (!settings.showFileTree) settings.toggleFileTree();
          }
          return; // resolved (folder or cancel)
        }
      } finally {
        resolvingSafPick = false;
      }
      // still pending after retries — leave the flag so the next resume/ready event retries
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void resolveSafPick();
    });
    window.addEventListener('focus', () => {
      void resolveSafPick();
    });
    window.addEventListener('solomd:saf-pick-ready', () => {
      void resolveSafPick(8);
    });
    window.addEventListener('solomd:saf-pick-poll', () => {
      void resolveSafPick(200);
    });
    void resolveSafPick();
  }

  // #87(3) — if a startup view mode is pinned, force it now (overrides the
  // persisted last-used `viewMode`). Empty/null = resume whatever the user
  // left in, as before.
  // #128 — a pinned "reading" mode with nothing to show (restore-tabs off, or
  // no tabs persisted → just a blank Untitled) lands on a blank reading window,
  // so reading is deferred until there's a real document to read.
  // #144(B) — but the #128 gate must not silently DROP the pin (that made the
  // setting look dead whenever restore-tabs was off: last-used mode always
  // won). Defer instead: apply reading the moment the first readable tab
  // appears (file opened / first text typed), then stop watching.
  // Discussion #816 — Consume one-shot post-upgrade restore marker now that
  // tabs & tiles stores have hydrated; skip pinned startupViewMode override
  // so the user returns to the exact editor mode they were writing in.
  const restoredFromUpgrade = consumeUpgradeRestorePending();
  if (!restoredFromUpgrade && settings.startupViewMode && settings.startupViewMode !== settings.viewMode) {
    const hasReadable = () =>
      tabs.tabs.some((t) => t.filePath || (t.content && t.content.trim().length > 0));
    if (settings.startupViewMode !== 'reading' || hasReadable()) {
      settings.setViewMode(settings.startupViewMode);
    } else {
      const stop = watch(hasReadable, (ok) => {
        if (!ok) return;
        settings.setViewMode('reading');
        stop();
      });
    }
  }

  window.addEventListener('keydown', onEsc);
  document.addEventListener('click', onStrayLinkClick);
  document.addEventListener('auxclick', onStrayLinkClick);
  window.addEventListener('wheel', onWheelZoom, { passive: false, capture: true });
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('solomd:open-help', onOpenHelpEvent as EventListener);
  window.addEventListener('solomd:open-global-search', onOpenSearchEvent as EventListener);
  window.addEventListener('solomd:open-cjk-proofread', onOpenCjkProofreadEvent as EventListener);

  track('app_launched', {
    locale: settings.language,
    theme: settings.theme,
    live_preview: settings.livePreview ? 1 : 0,
  });

  // OS file association — an OS-level file-open always belongs in the current
  // window (this window was just spawned for it). Bypass new-window routing.
  try {
    unlistenOpened = await listen<string>('solomd://opened-file', async (e) => {
      if (e.payload) await files.openPath(e.payload, { bypassNewWindow: true });
    });
  } catch (err) {
    console.warn('opened-file listener not available', err);
  }

  // #148 / #151 — Android real-folder vault picking wiring.
  window.addEventListener('solomd:android-folder-picker', () => {
    androidPickerOpen.value = true;
  });
  window.addEventListener('solomd:android-request-storage', () => {
    void requestAndroidStorage();
  });
  window.addEventListener('solomd:android-restart-needed', () => {
    androidRestartNeeded.value = true;
  });

  // iOS / Android — tauri-plugin-deep-link delivers incoming files
  // (Files app "Open with…", Mail attachments, AirDrop) as a list of URL
  // strings. file:// URLs point into our app's Documents dir (the OS
  // already copied the file there before launching us, or it's a
  // bookmark into a third-party cloud-folder we asked to open in place).
  try {
    const { onOpenUrl, getCurrent } = await import('@tauri-apps/plugin-deep-link');
    const handleUrls = async (urls: string[] | null | undefined) => {
      if (!urls) return;
      for (const raw of urls) {
        try {
          // openPath normalizes file:// → path itself (#139); pass raw through.
          await files.openPath(raw, { bypassNewWindow: true });
        } catch (err) {
          console.warn('deep-link openPath failed', raw, err);
        }
      }
    };
    // Live listener — files arriving while the app is already open.
    await onOpenUrl(handleUrls);
    // Initial payload — file that LAUNCHED the app (iOS cold start with
    // tap-on-file from Files / Mail).
    const initial = await getCurrent();
    await handleUrls(initial);
  } catch (err) {
    // Plugin only present on mobile + matching platforms; harmless to
    // skip on macOS/Linux/Windows (those use 'solomd://opened-file' above).
    console.debug('deep-link plugin not active', err);
  }

  if (!isMobile()) {
    try {
      const pending = await invoke<string[]>('drain_pending_opens');
      for (const p of pending || []) {
        await files.openPath(p, { bypassNewWindow: true });
      }
    } catch (err) {
      console.warn('drain_pending_opens failed', err);
    }
  }

  // New-window launched via `?path=<encoded>` (used by the "open in new
  // window" setting). Same reasoning as above — bypass the setting.
  let initialPath: string | null = null;
  try {
    const params = new URLSearchParams(window.location.search);
    initialPath = params.get('path');
    if (initialPath) {
      await files.openPath(initialPath, { bypassNewWindow: true });
    }
  } catch {}

  // #103 follow-up — auxiliary windows ("Open file in new window") close
  // independently of the main window (handled in runner.rs, the original #103
  // fix). We intentionally do NOT auto-resurrect them on launch.
  //
  // An earlier version re-spawned every *registered* aux window on every
  // start. Entries left behind by a force-quit (onCloseRequested never fires)
  // or by a since-deleted/temp file were never pruned, so a "ghost" window
  // reappeared on every launch — even for paths that no longer exist (user
  // report: "每次打开都冒出一个额外窗口"). Closed windows now stay closed.
  //
  // On the main window we also clear any stale registry entries so users
  // already affected by the old behavior stop seeing the ghost window after
  // updating. (spawnAuxWindow still works for the current session; the
  // registry simply isn't replayed across restarts anymore.)
  try {
    if (!isAuxLabel(getCurrentWindow().label)) {
      windowsStore.reload();
      for (const label of [...windowsStore.auxLabels]) {
        windowsStore.unregister(label);
      }
    }
  } catch (err) {
    console.warn('aux-window registry cleanup failed', err);
  }

  // First-launch welcome tour: only when there are no tabs at all (fresh
  // install or user has cleared session) and we haven't shown it before.
  const isFreshLaunch = tabs.tabs.length === 0 && !settings.welcomeShown;
  if (isFreshLaunch) {
    openWelcomeTour();
    settings.markWelcomeShown();
  } else if (tabs.tabs.length === 0) {
    tabs.newTab();
  }

  // The agent setup wizard no longer opens by itself at first launch: 5.0
  // starts on the page, and a modal about AI providers was the first thing
  // a new user saw — covering the phone home screen entirely. It now opens
  // the first time someone reaches for AI before setting it up (see
  // `openSettingsAt`), and stays re-openable from Settings → AI.
  // Settings → AI's "Run setup wizard again" button asks here. Registered
  // as a named handler (see `onOpenAgentWizard` below) so onBeforeUnmount
  // can detach it — otherwise every HMR remount stacks another listener.
  window.addEventListener('solomd:open-agent-wizard', onOpenAgentWizard);
  window.addEventListener('solomd:open-image-url-dialog', onOpenImageUrlDialog);
  window.addEventListener('solomd:open-insert-table-dialog', onOpenInsertTableDialog);
  window.addEventListener('solomd:open-drawing-dialog', onOpenDrawingDialog);
  window.addEventListener('solomd:open-custom-export', onOpenCustomExportDialog);

  // Initialize tile layout: validate persisted state or create default
  tiles.validate(tabs.tabs);
  if (!tiles.focusedLeaf?.activeTabId && tabs.tabs.length > 0) {
    tiles.initDefault(tabs.tabs[0].id);
  }
  tiles.syncActiveTab();
  // Desktop cold-start in a narrow window (< 600px): land straight on the active
  // editor after session/initial tabs are ready so body text is immediately readable.
  if (!isMobile() && isNarrow.value && tabs.activeTab) {
    phone.show('editor');
  }

  // Window close. Rust intercepts the close of every editor window and names
  // the one being closed in the payload — the event reaches every window, and
  // each must only act on its own close.
  try {
    unlistenCloseRequested = await listen<string>('solomd://close-requested', async (e) => {
      const me = getCurrentWindow().label;
      if (e.payload && e.payload !== me) return;
      // Acknowledge receipt so Rust's 3s unresponsive-webview safety valve
      // only triggers when IPC is genuinely dead, never bypassing UnsavedDialog.
      void invoke('ack_close_requested').catch(() => {});
      if (tableEditor.session) {
        window.dispatchEvent(new Event('solomd:table-close-request'));
        return;
      }
      // Editors sync their document into the store on a debounce; text typed
      // just before the close would otherwise miss the persist below.
      flushPendingEdits();
      const persistedOk = me === 'main' ? (tabs.persist?.() ?? true) : true;
      const needsPrompt =
        me !== 'main' ||
        !settings.restoreSession ||
        !persistedOk ||
        tabs.tabs.some((t) => tabs.isDirty(t.id) && (t as any).saveFailed);
      if (needsPrompt && !(await confirmCloseWithUnsavedTabs(me === 'main'))) return;
      if (me !== 'main') {
        if (isAuxLabel(me)) windowsStore.unregister(me);
      } else {
        tabs.persist?.();
        tiles.persist();
      }
      await invoke('force_close_window');
    });
  } catch (err) {
    console.warn('close-requested listener failed', err);
  }
  // Backstop for teardowns that skip close-requested (macOS ⌘Q terminates
  // the app without a CloseRequested, a reload): flush and persist
  // synchronously — the persist watcher would run too late here.
  window.addEventListener('pagehide', onPageHide);

  // #103 — backstop registry cleanup. The destroyed window normally
  // unregisters itself via onCloseRequested, but a webview teardown that
  // skips CloseRequested would leave a stale entry that resurrects on the
  // next launch. Rust emits `solomd://window-destroyed` with the label so
  // any surviving window drops it from the registry.
  try {
    unlistenWindowDestroyed = await listen<string>('solomd://window-destroyed', (e) => {
      if (e.payload && isAuxLabel(e.payload)) windowsStore.unregister(e.payload);
      // Back from the slideshow window: the caret was nowhere and typing
      // went to <body> until a click. Hand the keyboard back to the editor.
      if (e.payload?.startsWith('solomd-slideshow-')) {
        void getCurrentWindow().setFocus().catch(() => {});
        focusActiveEditorSoon(() => tiles.focusedPaneId, { timeoutMs: 1500 });
      }
    });
  } catch (err) {
    console.warn('window-destroyed listener not available', err);
  }

  // Native menu bar
  try {
    unlistenMenu = await listen<string>('solomd://menu', (e) => {
      if (e.payload) dispatchMenuAction(e.payload);
    });
  } catch (err) {
    console.warn('menu listener not available', err);
  }
  // Windows unified title bar: the in-app menubar (Toolbar.vue) dispatches
  // the same action ids through a DOM event — no Tauri round-trip needed.
  window.addEventListener('solomd:menu-action', onDomMenuAction);
  window.addEventListener('offline', onNetworkOffline);
  window.addEventListener('online', onNetworkOnline);

  // Drag-drop file open
  try {
    const webview = getCurrentWebview();
    const IMAGE_DROP_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tiff']);
    // #1016 — Archive files dropped onto the editor are inserted as
    // attachments instead of being opened.
    const ATTACHMENT_DROP_EXTS = new Set(['zip']);
    unlistenDragDrop = await webview.onDragDropEvent(async (event) => {
      if (event.payload.type === 'drop') {
        for (const path of event.payload.paths) {
          const ext = (path.split('.').pop() || '').toLowerCase();
          if (IMAGE_DROP_EXTS.has(ext) || ATTACHMENT_DROP_EXTS.has(ext)) {
            // An image file dropped onto the editor should be inserted, not
            // run through the markitdown document converter (png/jpg/etc are
            // in useFiles' CONVERT_CLI set). Route it to the focused editor's
            // insertImageFromPath, which copies it into the note's assets dir
            // and inserts a Markdown image link. Non-image attachments (#1016)
            // take the same channel and get a Markdown link instead.
            window.dispatchEvent(
              new CustomEvent('solomd:insert-image-path', {
                detail: { path, paneId: tiles.focusedPaneId },
              }),
            );
            continue;
          }
          // Drop targets this window explicitly — bypass new-window routing.
          await files.openPath(path, { bypassNewWindow: true });
        }
      }
    });
  } catch (e) {
    console.warn('drag-drop not available', e);
  }

  // #896 — The Windows update helper logs the installer outcome and relaunches
  // the app. Surface failure/cancel/success here so an update never appears as
  // a silent restart.
  if (!isIOS()) void notifyPreviousUpdateOutcome();

  // Auto-check for updates — once startup has settled; nobody waits on it,
  // and it shouldn't share the main thread with the first keystrokes.
  if (!isIOS() && settings.autoCheckUpdate) runWhenIdle(() => void checkForUpdatesNow());

  // #824 — Mark UI boot ready in the unified daily log.
  appendLocalLog('SoloMD启动就绪');
});

async function notifyPreviousUpdateOutcome(): Promise<void> {
  try {
    const { takeUpdateOutcome } = await import('./lib/check-update');
    const outcome = await takeUpdateOutcome();
    if (!outcome) return;
    const { useToastsStore } = await import('./stores/toasts');
    const { useI18n } = await import('./i18n');
    const { lang } = useI18n();
    const toastsStore = useToastsStore();
    const isZh = lang.value === 'zh';
    const ver = outcome.version ? ` v${outcome.version}` : '';
    if (outcome.status === 'failed') {
      const detail = outcome.detail ? ` (${outcome.detail})` : '';
      toastsStore.error(
        isZh
          ? `更新${ver}失败：安装程序返回错误代码 ${outcome.exit_code}${detail}，当前仍为旧版本`
          : `Update${ver} failed: installer exited with code ${outcome.exit_code}${detail}. You are still on the previous version.`,
        12000,
      );
    } else if (outcome.status === 'cancelled') {
      toastsStore.warning(
        isZh
          ? `更新${ver}已取消（代码 ${outcome.exit_code}），当前版本未变`
          : `Update${ver} cancelled (code ${outcome.exit_code}); your current version is unchanged.`,
        9000,
      );
    } else if (outcome.status === 'success') {
      toastsStore.success(
        isZh ? `已完成更新${ver}` : `Update${ver} completed`,
        5000,
      );
    }
  } catch {
    /* non-Tauri host */
  }
}

async function checkForUpdatesNow(): Promise<void> {
  try {
    const { checkForUpdateOnStartup } = await import('./lib/check-update');
    const { runDirectUpdateInstall } = await import('./composables/useUpdateCheck');
    const result = await checkForUpdateOnStartup();
    if (result && result.hasUpdate && result.latest) {
      const toastsStore = (await import('./stores/toasts')).useToastsStore();
      const { useI18n } = await import('./i18n');
      const { t: tr, lang } = useI18n();
      const actionLabel = lang.value === 'zh' ? '立即升级' : 'Update';
      toastsStore.push(
        tr('settings.updateAvailable', { version: result.latest || '' }),
        'success',
        15000,
        () => { void runDirectUpdateInstall(result.latest!); },
        { actionLabel },
      );
    }
  } catch { /* silent */ }
}

function onAIRewriteAccept(e: Event) {
  const detail = (e as CustomEvent).detail || {};
  const { from, to, replacement } = detail;
  if (typeof from !== 'number' || typeof to !== 'number' || typeof replacement !== 'string') return;
  // The Editor doesn't expose its EditorView directly, so route through the
  // existing insert-markdown channel — `cm-image-paste`'s insertMarkdown helper
  // replaces the current selection. We piggyback on the same convention.
  const ev = new CustomEvent('solomd:insert-markdown', {
    detail: {
      snippet: replacement,
      paneId: tiles.focusedPaneId,
      mode: 'replace-range',
      replaceFrom: from,
      replaceTo: to,
    },
  });
  window.dispatchEvent(ev);
}
function onAIRewriteCancel() {
  // No-op for now; AIRewriteOverlay self-closes.
}
function onOpenBases() { basesOpen.value = true; viewOpen.value = false; typeLensOpen.value = false; }
function onCloseBases() { basesOpen.value = false; }
function onToggleBases() {
  if (basesOpen.value) onCloseBases();
  else onOpenBases();
}
function onOpenInbox() { inboxViewOpen.value = true; typeLensOpen.value = false; }
function onCloseInbox() { inboxViewOpen.value = false; }
// v4.6.1 F2 — type lens content swap. Mutually exclusive with the other
// center-pane overlays (mirrors basesOpen / inboxViewOpen). The open event
// carries which type to focus; we pass it down as a prop so the view is
// ready on mount (the event fired before the component existed).
function onOpenTypeLens(e: Event) {
  const name = (e as CustomEvent).detail?.typeName;
  if (typeof name !== 'string' || !name) return;
  typeLensName.value = name;
  typeLensOpen.value = true;
  basesOpen.value = false;
  inboxViewOpen.value = false;
  viewOpen.value = false;
}
function onCloseTypeLens() { typeLensOpen.value = false; }
// v4.6 F5 — saved-view content swap.
function onOpenView() { viewOpen.value = true; basesOpen.value = false; typeLensOpen.value = false; }
function onCloseView() { viewOpen.value = false; }

function scheduleAnchorJumpAfterOpen(anchor?: string) {
  const clean = (anchor || '').trim();
  if (!clean) return;
  const fire = () => {
    window.dispatchEvent(
      new CustomEvent('solomd:anchor-goto', {
        detail: { anchor: clean, highlight: true },
      }),
    );
  };
  nextTick(() => {
    window.requestAnimationFrame(() => {
      fire();
      window.setTimeout(fire, 120);
    });
  });
}

async function onWikiOpen(e: Event) {
  const detail = (e as CustomEvent).detail || {};
  const rawTarget: string = detail.target || '';
  const explicitHeading: string | undefined =
    typeof detail.heading === 'string' && detail.heading.trim() ? detail.heading.trim() : undefined;
  const parsed = parseWikilinkTarget(rawTarget);
  const target = parsed.target;
  const heading = explicitHeading || parsed.heading;

  // #825 — Same-file heading or block reference (`[[#Heading]]`, `[[#^blockid]]`).
  if (!target) {
    if (heading) {
      window.dispatchEvent(
        new CustomEvent('solomd:anchor-goto', {
          detail: { anchor: heading, highlight: true },
        }),
      );
    }
    return;
  }

  // #825 — Local absolute filesystem path (`[[C:/.../note.md#^blockid]]`,
  // `[[/Users/.../note.md]]`), including standalone `.md` files outside the workspace.
  if (isAbsoluteLocalPath(target)) {
    const candidates = /\.[a-z0-9]+$/i.test(target) ? [target] : [`${target}.md`, target];
    for (const cand of candidates) {
      try {
        await files.openPath(cand, { bypassNewWindow: true });
        scheduleAnchorJumpAfterOpen(heading);
        return;
      } catch {
        // try next candidate
      }
    }
    console.warn('[wiki-open] absolute openPath failed:', target);
    return;
  }

  // #116 — a path-like target (`./sub/foo.md`, `../notes/bar.md`, `dir/x.md`)
  // is a RELATIVE reference, not a bare wiki stem. Resolve it against the
  // active file's directory and open directly — the same logic Preview.vue
  // uses for rendered links. workspaceIndex.resolve() only matches bare
  // stems/titles, so it silently failed for these (the reported bug).
  // #278 — only `./x` and `../x` are relative paths. A bare folder component
  // like [[folder/note]] is an Obsidian-style vault path, not a path relative
  // to the current file, and is resolved by the index's path-suffix match.
  if (/^\.\.?\//.test(target)) {
    const cur = tabs.activeTab?.filePath;
    if (cur) {
      const sep = Math.max(cur.lastIndexOf('/'), cur.lastIndexOf('\\'));
      const dir = sep >= 0 ? cur.slice(0, sep + 1) : '';
      // "./sub/foo.md" → "sub/foo.md"; "../notes/bar.md" is kept so the
      // filesystem normalizes dir + "../…" itself.
      const cleaned = target.startsWith('./') ? target.slice(2) : target;
      const relCandidates = /\.[a-z0-9]+$/i.test(cleaned)
        ? [dir + cleaned]
        : [dir + cleaned + '.md', dir + cleaned];
      for (const cand of relCandidates) {
        try {
          await files.openPath(cand, { bypassNewWindow: true });
          scheduleAnchorJumpAfterOpen(heading);
          return;
        } catch (err) {
          console.warn('[wiki-open] relative openPath failed:', cand, err);
          // fall through to stem resolution as a best effort
        }
      }
    }
  }
  const path = await workspaceIndex.resolve(target);
  if (path) {
    await files.openPath(path, { bypassNewWindow: true });
    scheduleAnchorJumpAfterOpen(heading);
  } else {
    // #278 — the index can miss a folder-style target (a file created since
    // the last scan, or a path the scanner normalized differently). Try it
    // against the workspace root before giving up and creating a draft, so a
    // link to an existing note never silently makes a second empty one.
    if (target.includes('/') && workspace.currentFolder && !workspace.currentFolder.startsWith('saf:')) {
      const base = workspace.currentFolder.replace(/\/$/, '');
      const candidates = /\.md$/i.test(target)
        ? [`${base}/${target}`]
        : [`${base}/${target}.md`, `${base}/${target}`];
      for (const cand of candidates) {
        try {
          await files.openPath(cand, { bypassNewWindow: true });
          scheduleAnchorJumpAfterOpen(heading);
          return;
        } catch {
          // try the next candidate
        }
      }
    }
    // Unresolved: create a new tab with the wikilink target as filename.
    const fileName = /\.md$/i.test(target) ? target : `${target}.md`;
    const tab = tabs.newTab({ fileName, language: 'markdown' });
    tab.content = `# ${target}\n\n`;
    tabs.activate(tab.id);
  }
}
function onOpenSettingsEvent(e: Event) {
  // Optional `detail.section` & `detail.syncBranch` let callers (toolbar AI
  // button, RAG empty state, sync auth recovery guide, etc.) deep-link straight
  // into a specific Settings category and Sync sub-tab.
  const detail = (e as CustomEvent<{ section?: string | null; syncBranch?: string | null }>).detail;
  openSettingsAt(detail?.section ?? null, detail?.syncBranch ?? null);
}
function onOpenAgentWizard() {
  wizardOpen.value = true;
}

function onLeaveCenterOverlay() {
  if (inboxViewOpen.value) inboxViewOpen.value = false;
  if (basesOpen.value) basesOpen.value = false;
  if (typeLensOpen.value) typeLensOpen.value = false;
  if (viewOpen.value) viewOpen.value = false;
}

// #856 — Alt+1…0 pick the Nth visible right-sidebar pane (tabbed layout
// switches the active tab; stacked layout scrolls the pane into view).
// An index past the visible panes does nothing.
function onSwitchRsPane(e: Event) {
  const index = Number((e as CustomEvent<{ index?: number }>).detail?.index);
  if (!Number.isInteger(index) || index < 0) return;
  const pane = visibleRsPanes.value[index];
  if (!pane) return;
  settings.ensureRightSidebarVisible();
  settings.setActiveRightTab(pane.id);
  if (settings.rightSidebarLayout !== 'tabs') {
    void nextTick(() => {
      document
        .querySelector(`[data-rs-pane="${pane.id}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  }
}

window.addEventListener('solomd:wiki-open', onWikiOpen as EventListener);
window.addEventListener('solomd:ai-rewrite-accept', onAIRewriteAccept as EventListener);
window.addEventListener('solomd:ai-rewrite-cancel', onAIRewriteCancel as EventListener);
window.addEventListener(BASES_OPEN_EVENT, onOpenBases as EventListener);
window.addEventListener(BASES_CLOSE_EVENT, onCloseBases as EventListener);
window.addEventListener(BASES_TOGGLE_EVENT, onToggleBases as EventListener);
window.addEventListener(INBOX_OPEN_EVENT, onOpenInbox as EventListener);
window.addEventListener(INBOX_CLOSE_EVENT, onCloseInbox as EventListener);
window.addEventListener(TYPE_LENS_OPEN_EVENT, onOpenTypeLens as EventListener);
window.addEventListener(TYPE_LENS_CLOSE_EVENT, onCloseTypeLens as EventListener);
window.addEventListener(VIEW_OPEN_EVENT, onOpenView as EventListener);
window.addEventListener(VIEW_CLOSE_EVENT, onCloseView as EventListener);
window.addEventListener('solomd:leave-center-overlay', onLeaveCenterOverlay);
window.addEventListener('solomd:open-settings', onOpenSettingsEvent as EventListener);
window.addEventListener('solomd:open-sync-conflicts', onOpenSyncConflictsEvent);
window.addEventListener('solomd:open-unused-assets', onOpenUnusedAssetsEvent);
window.addEventListener('solomd:open-publish-modal', onOpenPublishModalEvent);
window.addEventListener('solomd:switch-rs-pane', onSwitchRsPane);

function onPageHide() {
  flushPendingEdits();
  if (getCurrentWindow().label !== 'main') return;
  tabs.persist?.();
  tiles.persist();
}

onBeforeUnmount(() => {
  stopAutoHideScrollListener();
  if (starPromptTimer) {
    clearTimeout(starPromptTimer);
    starPromptTimer = null;
  }
  if (persistSessionTimer) {
    clearTimeout(persistSessionTimer);
    persistSessionTimer = null;
  }
  window.removeEventListener('beforeunload', onBeforeUnload);
  window.removeEventListener('pagehide', onPageHide);
  window.removeEventListener('keydown', onEsc);
  document.removeEventListener('click', onStrayLinkClick);
  document.removeEventListener('auxclick', onStrayLinkClick);
  window.removeEventListener('wheel', onWheelZoom, { capture: true } as EventListenerOptions);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('solomd:open-help', onOpenHelpEvent as EventListener);
  window.removeEventListener('solomd:open-global-search', onOpenSearchEvent as EventListener);
  window.removeEventListener('solomd:open-cjk-proofread', onOpenCjkProofreadEvent as EventListener);
  window.removeEventListener('solomd:wiki-open', onWikiOpen as EventListener);
  window.removeEventListener('solomd:ai-rewrite-accept', onAIRewriteAccept as EventListener);
  window.removeEventListener('solomd:ai-rewrite-cancel', onAIRewriteCancel as EventListener);
  window.removeEventListener(BASES_OPEN_EVENT, onOpenBases as EventListener);
  window.removeEventListener(BASES_CLOSE_EVENT, onCloseBases as EventListener);
  window.removeEventListener(BASES_TOGGLE_EVENT, onToggleBases as EventListener);
  window.removeEventListener('solomd:leave-center-overlay', onLeaveCenterOverlay);
  window.removeEventListener(INBOX_OPEN_EVENT, onOpenInbox as EventListener);
  window.removeEventListener(INBOX_CLOSE_EVENT, onCloseInbox as EventListener);
  window.removeEventListener(TYPE_LENS_OPEN_EVENT, onOpenTypeLens as EventListener);
  window.removeEventListener(TYPE_LENS_CLOSE_EVENT, onCloseTypeLens as EventListener);
  window.removeEventListener(VIEW_OPEN_EVENT, onOpenView as EventListener);
  window.removeEventListener(VIEW_CLOSE_EVENT, onCloseView as EventListener);
  window.removeEventListener('solomd:open-settings', onOpenSettingsEvent as EventListener);
  window.removeEventListener('solomd:open-sync-conflicts', onOpenSyncConflictsEvent);
  window.removeEventListener('solomd:open-unused-assets', onOpenUnusedAssetsEvent);
  window.removeEventListener('solomd:open-publish-modal', onOpenPublishModalEvent);
  window.removeEventListener('solomd:switch-rs-pane', onSwitchRsPane);
  window.removeEventListener('solomd:open-agent-wizard', onOpenAgentWizard);
  window.removeEventListener('solomd:open-image-url-dialog', onOpenImageUrlDialog);
  window.removeEventListener('solomd:open-insert-table-dialog', onOpenInsertTableDialog);
  window.removeEventListener('solomd:open-drawing-dialog', onOpenDrawingDialog);
  window.removeEventListener('solomd:open-custom-export', onOpenCustomExportDialog);
  if (unlistenOpened) {
    unlistenOpened();
    unlistenOpened = null;
  }
  if (unlistenMenu) {
    unlistenMenu();
    unlistenMenu = null;
  }
  window.removeEventListener('solomd:menu-action', onDomMenuAction);
  window.removeEventListener('offline', onNetworkOffline);
  window.removeEventListener('online', onNetworkOnline);
  if (unlistenWindowDestroyed) {
    unlistenWindowDestroyed();
    unlistenWindowDestroyed = null;
  }
  if (unlistenCloseRequested) {
    unlistenCloseRequested();
    unlistenCloseRequested = null;
  }
  if (unlistenDragDrop) {
    unlistenDragDrop();
    unlistenDragDrop = null;
  }
});

const showOutlinePane = computed(
  () => !!tabs.activeTab?.showOutline && tabs.activeTab?.language === 'markdown'
);
const showBacklinksPane = computed(
  () =>
    settings.showBacklinks &&
    tabs.activeTab?.language === 'markdown' &&
    !!workspace.currentFolder,
);
const showRelationshipsPane = computed(
  () =>
    settings.showRelationships &&
    tabs.activeTab?.language === 'markdown' &&
    !!workspace.currentFolder,
);
const showTagsPane = computed(
  () => settings.showTagsPanel && !!workspace.currentFolder,
);
// Workspace-scoped like Tags: the task list is the vault's, not the note's.
const showTasksPane = computed(
  () => settings.showTasksPanel && !!workspace.currentFolder,
);
const showSnippetsPane = computed(() => settings.showSnippetsPanel);
// v4.6 F4 — Neighborhood relationship explorer. Markdown-only, needs a folder
// (frontmatter wikilink groups are resolved against the workspace index).
const showNeighborhoodPane = computed(
  () =>
    settings.showNeighborhood &&
    tabs.activeTab?.language === 'markdown' &&
    !!workspace.currentFolder,
);
// v4.6 F2 — Types pane (types-as-lenses). Workspace-scoped like Tags.
const showTypesPane = computed(
  () => settings.showTypesPanel && !!workspace.currentFolder,
);
const showHistoryPane = computed(
  // v4.0.2 — decoupled from autoGitEnabled (#55). Hiding the pane via
  // its × button no longer disables git sync; users can keep snapshots
  // running in the background while reclaiming vertical space.
  () =>
    settings.autoGitEnabled &&
    settings.showHistoryPanel &&
    tabs.activeTab?.language === 'markdown' &&
    !!workspace.currentFolder,
);
// v4.6 F1: Properties inspector — frontmatter editor for the active markdown
// note. Toggled via ⌘⇧I / command palette `view.toggleInspector`. Requires an
// open folder (reads parsed frontmatter from the workspace index).
const showInspectorPane = computed(
  () =>
    settings.showInspector &&
    tabs.activeTab?.language === 'markdown' &&
    !!workspace.currentFolder,
);
// v4.0 pillar 1: Agent Panel — workspace-level visibility (not per-tab).
// Toggled via command palette `view.toggleAgentPanel`; persists in settings.
// App Store builds strip the AI/Agent surface entirely (Apple 3.1.1).
const showAgentPane = computed(() => !IS_APP_STORE_BUILD && settings.showAgentPanel);
// v4.0.2 — search is a session-only pane (PR #50). ⌘⇧F toggles searchOpen;
// no setting persisted because users don't want search living in their
// sidebar across launches.
const showSearchPane = computed(() => searchOpen.value);
// #168 — phone shell: one flag drives the CSS and the behaviour.
const { isNarrow } = useViewport();

// 5.0 §8 — phone shell: home (笔记) / search / editor as full-screen views.
const phone = usePhoneStore();
// 5.0 §7 — iPad portrait: the sidebar floats over the text and steps aside
// once a note is picked.
const { isTabletOverlay } = useTabletOverlay();
// DEV-only: `?layoutdebug` prints the chrome's geometry on screen, for
// checking layouts in iOS Simulator Safari, which can't be scripted.
const layoutDebug = ref('');
if (import.meta.env.DEV && location.search.includes('layoutdebug')) {
  let lastTap = '-';
  for (const type of ['pointerdown', 'touchstart', 'click'] as const) {
    document.addEventListener(type, (e) => {
      const t = e.target as HTMLElement | null;
      const pt = 'clientX' in e ? `${Math.round((e as PointerEvent).clientX)},${Math.round((e as PointerEvent).clientY)}` : '';
      lastTap = `${type} ${pt} ${t?.tagName?.toLowerCase()}.${(t?.className && typeof t.className === 'string' ? t.className : '').split(' ')[0]}`;
    }, true);
  }
  setInterval(() => {
    const r = (sel: string) => {
      const e = document.querySelector(sel);
      if (!e) return '-';
      const b = e.getBoundingClientRect();
      return `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`;
    };
    layoutDebug.value = [
      `mode=${settings.viewMode} rdm=${settings.readingByDefaultOnMobile} view=${phone.view} narrow=${isNarrow.value} vv=${Math.round(window.visualViewport?.height ?? 0)} ih=${innerHeight}`,
      `scrollY=${Math.round(scrollY)} body=${document.body.scrollTop} html=${document.documentElement.scrollTop}`,
      `app ${r('.app')}`,
      `toolbar ${r('.main-col .toolbar')}`,
      `content ${r('.content')}`,
      `tap ${lastTap}`,
    ].join('\n');
  }, 500);
}
function phoneShowEditor() {
  phone.show('editor');
  if (isTabletOverlay.value && settings.showFileTree) settings.toggleFileTree();
}
// Foldable posture continuity (iPhone Duo outer 466×678 ↔ inner 669×951, and
// Android foldables): keep the user's active view consistent across fold/unfold
// transitions instead of dumping an active editor back onto the home list or
// covering it with a stale drawer scrim.
watch(isNarrow, (narrow, wasNarrow) => {
  if (wasNarrow === undefined || narrow === wasNarrow) return;
  // #778 — Foldable posture continuity only applies on mobile/tablet devices.
  // On desktop (especially Linux WebKitGTK where the WebView can briefly report
  // 0×0 before window-state restores), a `true -> false` transition saw
  // `phone.view === 'home'` and forcibly flipped `settings.showFileTree` back
  // to `true` on every launch, erasing the user's collapsed-sidebar preference.
  if (!isMobile()) return;
  if (wasNarrow && !narrow) {
    // Unfolded (outer → inner display):
    if (phone.view === 'editor') {
      if (isTabletOverlay.value && settings.showFileTree) {
        settings.toggleFileTree();
      }
    } else if (phone.view === 'home') {
      if (!settings.showFileTree) {
        settings.toggleFileTree();
      }
    } else if (phone.view === 'search') {
      openGlobalSearchPane();
    }
  } else if (!wasNarrow && narrow) {
    // Folded (inner → outer display):
    const t = tabs.activeTab;
    const hasActiveNote = Boolean(t && (t.filePath || t.content !== ''));
    if (isTabletOverlay.value && settings.showFileTree) {
      phone.show('home');
    } else if (hasActiveNote) {
      phone.show('editor');
    }
    if (showRightSidebar.value) {
      settings.toggleRightSidebar();
    }
  }
});
// Desktop narrow-window continuity: when a desktop user drags the window narrower
// than 600px, keep the active document body visible in the editor instead of
// flipping to the phone home list, and temporarily hide the right sidebar without
// permanently erasing the user's preference once they widen the window back.
let autoHidRightSidebarInNarrow = false;
watch(isNarrow, (narrow, wasNarrow) => {
  if (isMobile() || wasNarrow === undefined || narrow === wasNarrow) return;
  if (!wasNarrow && narrow) {
    if (tabs.activeTab) phone.show('editor');
    if (showRightSidebar.value) {
      autoHidRightSidebarInNarrow = true;
      settings.toggleRightSidebar();
    }
  } else if (wasNarrow && !narrow && autoHidRightSidebarInNarrow) {
    autoHidRightSidebarInNarrow = false;
    if (!showRightSidebar.value) settings.toggleRightSidebar();
  }
});
// Opening or switching to a note is what moves a phone to the editor — but
// not the session restore at launch: a cold start lands on 笔记, the way
// Notes does. (Opening a file from another app still goes straight to it,
// through 'solomd:file-opened' below.)
let phoneTabWatchArmed = false;
onMounted(() => setTimeout(() => { phoneTabWatchArmed = true; }, 1500));
watch(() => tabs.activeId, () => {
  if (!phoneTabWatchArmed) return;
  // An empty Untitled that appears on its own — opening a folder starts its
  // session with one — is not the user opening a note: picking a folder
  // landed on a blank editor instead of the folder's notes. New notes and
  // opened files announce themselves through 'solomd:file-opened'.
  const t = tabs.activeTab;
  if (t && !t.filePath && t.content === '') return;
  phoneShowEditor();
});
// On a phone, reading mode is the editor screen's preview: the full-screen
// reader would drop the nav bar and leave no way back to 笔记.
watch(
  () => [isNarrow.value, settings.viewMode] as const,
  ([narrow, mode]) => {
    if (narrow && mode === 'reading') settings.setViewMode('preview');
  },
  { immediate: true },
);
window.addEventListener('solomd:file-opened', phoneShowEditor);
// Android's back button: the WebView goes back in its history and only
// finishes the activity when there is none — and the phone shell never made
// any, so Back from a note quit the app. Leaving 笔记 for the editor or
// search pushes one entry; Back pops it and returns to 笔记. The in-app ‹
// button pops it too, so the two stay in step.
let phoneHistoryOps = 0; // history.back() calls of ours whose popstate is still due
watch(
  () => phone.view,
  (v, old) => {
    if (!isNarrow.value) return;
    if (old === 'home' && v !== 'home') {
      history.pushState({ solomdPhone: v }, '');
    } else if (v === 'home' && old !== 'home' && history.state?.solomdPhone) {
      phoneHistoryOps++;
      history.back();
    }
  },
);
const toolbarMenuOpen = ref(false);
window.addEventListener('solomd:toolbar-menu-state', (e) => {
  toolbarMenuOpen.value = Boolean((e as CustomEvent<boolean>).detail);
});
window.addEventListener('solomd:menu-history-back', () => {
  phoneHistoryOps++;
});
function onTabletScrimClick() {
  window.dispatchEvent(new Event('solomd:close-menus'));
  if (settings.showFileTree) settings.toggleFileTree();
}
window.addEventListener('popstate', () => {
  if (phoneHistoryOps > 0) {
    phoneHistoryOps--;
    return;
  }
  const hadMenu = toolbarMenuOpen.value;
  window.dispatchEvent(new Event('solomd:close-menus'));
  if (hadMenu) return;
  if (isNarrow.value && phone.view !== 'home') {
    phone.show('home');
  }
});
// Back to 笔记 leaves any centre-pane page (inbox, Bases, type lens, saved
// view) so the next note opens as a note.
watch(
  () => phone.view,
  (v) => {
    if (v !== 'home') return;
    inboxViewOpen.value = false;
    basesOpen.value = false;
    typeLensOpen.value = false;
  },
);

/**
 * Whether any pane in the right strip could draw something right now,
 * ignoring the master hide flag. Most panes need a workspace folder and
 * Backlinks also needs a markdown tab, so on a fresh install with no folder
 * open the two panes that are on by default can render nothing at all.
 *
 * The settings store reads this through `setRightSidebarRenderable` so that
 * toggling the strip on always has a visible result. Deriving it a second
 * time over there would be two sources of truth for the same rules — the
 * shape of bug this is fixing.
 */
const rightSidebarHasRenderablePane = computed(
  () =>
    showSearchPane.value ||
    showOutlinePane.value ||
    showBacklinksPane.value ||
    showRelationshipsPane.value ||
    showTagsPane.value ||
    showTasksPane.value ||
    showSnippetsPane.value ||
    showNeighborhoodPane.value ||
    showTypesPane.value ||
    showHistoryPane.value ||
    showInspectorPane.value ||
    showAgentPane.value,
);

const showRightSidebar = computed(() => {
  // Master "hide" toggle wins over individual panes — preserves which panes
  // the user had on while still letting them dismiss the whole strip with
  // a single action (toolbar close button / ⌥⌘B / command palette).
  if (settings.rightSidebarHidden) return false;
  return rightSidebarHasRenderablePane.value;
});

// Asked by settings.toggleRightSidebar() when it un-hides the strip: make
// sure something in there can actually draw, and say whether it now can. The
// Outline is the fallback because it is the only pane that needs no workspace
// folder — which is why users found that opening it once made the toggle
// button start working.
setRightSidebarShell({
  visible: () => showRightSidebar.value,
  ensureRenderable: () => {
    if (rightSidebarHasRenderablePane.value) return true;
    const tab = tabs.activeTab;
    if (tab && tab.language === 'markdown') {
      tab.showOutline = true;
      settings.showOutline = true;
      return true;
    }
    return false;
  },
});

/**
 * #168 — which side pane, if any, is floating over the editor on a phone.
 * Only one at a time: two 320px drawers on a 390px screen is the "everything
 * crammed together" the report was about. The file tree wins because that's
 * the one users open on purpose.
 */
const narrowDrawer = computed<'left' | 'right' | null>(() => {
  if (!isNarrow.value) return null;
  // 5.0: no left drawer on a phone — the file tree is the 笔记 home screen
  // and the sidebar is not rendered there at all. `showFileTree` (on by
  // default) still read as an open drawer, so the editor sat under the
  // scrim, dimmed, with the first tap spent dismissing nothing.
  if (showRightSidebar.value) return 'right';
  return null;
});

/** Tap outside a drawer to put the editor back. */
function closeNarrowDrawer(): void {
  if (settings.showFileTree) settings.toggleFileTree();
  if (settings.showViewsPanel) settings.toggleViewsPanel();
  if (showRightSidebar.value) settings.toggleRightSidebar();
}

// v4.0.2 — ordered list of currently-visible right-sidebar panes. Drives
// the v-for that interleaves <RsSplitter> between adjacent panes (#6 / #52).
// Search slots in at the top because users typically want results visible
// while scanning the rest of the sidebar context.
const visibleRsPanes = computed(() => {
  // v4.3.0 issue #57b — order driven by settings.rsPaneOrder so users can
  // drag-reorder. Unknown ids (newly-shipped future panes) get appended at
  // the end so a SoloMD update doesn't blow away an existing user layout.
  const all: Record<'search' | 'outline' | 'backlinks' | 'relationships' | 'tags' | 'tasks' | 'snippets' | 'neighborhood' | 'types' | 'history' | 'inspector' | 'agent', boolean> = {
    search: showSearchPane.value,
    outline: showOutlinePane.value,
    backlinks: showBacklinksPane.value,
    relationships: showRelationshipsPane.value,
    tags: showTagsPane.value,
    tasks: showTasksPane.value,
    snippets: showSnippetsPane.value,
    neighborhood: showNeighborhoodPane.value,
    types: showTypesPane.value,
    history: showHistoryPane.value,
    inspector: showInspectorPane.value,
    agent: showAgentPane.value,
  };
  const known = ['search', 'outline', 'backlinks', 'relationships', 'tags', 'tasks', 'snippets', 'neighborhood', 'types', 'history', 'inspector', 'agent'] as const;
  const ordered: string[] = [];
  for (const id of settings.rsPaneOrder || []) {
    if (id in all && !ordered.includes(id)) ordered.push(id);
  }
  for (const id of known) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered
    .filter((id) => all[id as keyof typeof all])
    .map((id) => ({ id: id as 'search' | 'outline' | 'backlinks' | 'relationships' | 'tags' | 'tasks' | 'snippets' | 'neighborhood' | 'types' | 'history' | 'inspector' | 'agent' }));
});

// #637 — Sync Conflict & Snapshot Manager modal state.
const syncConflictOpen = ref(false);
function onOpenSyncConflictsEvent() {
  settingsOpen.value = false;
  syncConflictOpen.value = true;
}

// #759 — Unused Assets (`_assets/`) Cleanup modal state.
const unusedAssetsOpen = ref(false);
function onOpenUnusedAssetsEvent() {
  settingsOpen.value = false;
  unusedAssetsOpen.value = true;
}

// #932 — Plugin-powered Social Media / Blog Publish modal state.
const publishModalOpen = ref(false);
function onOpenPublishModalEvent() {
  settingsOpen.value = false;
  publishModalOpen.value = true;
}

// #647 — Right sidebar vertical multi-tab layout support.
const RS_PANE_ICONS: Record<string, string> = {
  search: 'search',
  outline: 'outline',
  backlinks: 'external',
  relationships: 'type-project',
  tags: 'type-generic',
  tasks: 'list-bullet',
  snippets: 'code',
  neighborhood: 'type-idea',
  types: 'type-book',
  history: 'recent',
  inspector: 'settings',
  agent: 'live',
};
const effectiveRightTab = computed(() => {
  const panes = visibleRsPanes.value;
  if (panes.length === 0) return null;
  if (panes.some((p) => p.id === settings.activeRightTab)) return settings.activeRightTab;
  return panes[0].id;
});
const renderedRsPanes = computed(() => {
  const panes = visibleRsPanes.value;
  if (settings.rightSidebarLayout !== 'tabs') return panes;
  const active = effectiveRightTab.value;
  return active ? panes.filter((p) => p.id === active) : panes.slice(0, 1);
});
watch(
  () => visibleRsPanes.value.map((p) => p.id),
  (nextIds, prevIds) => {
    if (prevIds && prevIds.length > 0 && nextIds.length === prevIds.length + 1) {
      const prevSet = new Set<string>(prevIds);
      const added = nextIds.find((id) => !prevSet.has(id));
      if (added) {
        settings.setActiveRightTab(added);
        return;
      }
    }
    if (nextIds.length > 0 && !(nextIds as string[]).includes(settings.activeRightTab)) {
      settings.setActiveRightTab(nextIds[0]);
    }
  },
);

// #131 — sidebar pane reordering via the ⋮⋮ grip.
//
// This used HTML5 drag-and-drop (`draggable` + dragstart/dragover/drop), but
// the Tauri webview ships with `dragDropEnabled: true` (the app needs the
// native OS file-drop for "drop a file to open it" + image drop), and that
// native handler swallows in-webview HTML5 DnD — so the grip silently did
// nothing. Pointer events are not intercepted, so we drive the reorder
// manually: pointerdown on the grip → track the pane under the cursor →
// pointerup commits the move. Works on mouse, trackpad and touch alike.
const draggingPaneId = ref<string | null>(null);
const dragOverPaneId = ref<string | null>(null);
function startPaneReorder(e: PointerEvent, id: string) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  e.preventDefault();
  draggingPaneId.value = id;
  dragOverPaneId.value = null;
  const paneUnder = (x: number, y: number): string | null => {
    const host = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest(
      '[data-rs-pane]',
    ) as HTMLElement | null;
    return host?.getAttribute('data-rs-pane') || null;
  };
  const onMove = (m: PointerEvent) => {
    if (m.pointerType === 'mouse' && (m.buttons & 1) === 0) {
      cleanup();
      return;
    }
    const over = paneUnder(m.clientX, m.clientY);
    dragOverPaneId.value = over && over !== id ? over : null;
  };
  const cleanup = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', cleanup);
    draggingPaneId.value = null;
    dragOverPaneId.value = null;
  };
  const onUp = () => {
    const src = draggingPaneId.value;
    const tgt = dragOverPaneId.value;
    cleanup();
    if (!src || !tgt || src === tgt) return;
    // Index into the full order list (not just the visible subset) so the
    // reorder survives toggling pane visibility off + on.
    const order = [...(settings.rsPaneOrder || [])];
    const targetIdx = order.indexOf(tgt);
    if (targetIdx < 0) return;
    settings.moveRsPane(src, targetIdx);
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  document.addEventListener('pointercancel', cleanup);
}

// Sidebar visibility / pane composition changes the editor's available
// width. CodeMirror's ResizeObserver may lag for a frame, so dispatch
// solomd:relayout on the next paint and let Editor.vue requestMeasure().
watch(visibleRsPanes, () => {
  nextTick(() => {
    requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent('solomd:relayout'));
    });
  });
});

// Per-pane height map → inline flex-basis. Panes without a stored height
// fall back to the CSS flex defaults (1× for read-only panes, 4× for
// Agent so chat keeps room when no splitter has been touched).
function paneStyle(id: string) {
  const panes = visibleRsPanes.value;
  // #294 — a pane's stored height outlives the stack it was measured in.
  // Drag the splitter while Outline shares the sidebar with Backlinks, then
  // close Backlinks, and Outline stays pinned to that old height with dead
  // space under it — and no splitter left to drag, because splitters only
  // exist *between* panes. A pane that owns the sidebar alone therefore
  // ignores the stored height and fills it, which is also the default
  // `.rs-pane-host { flex: 1 1 0 }` behaviour before any drag.
  if (panes.length < 2) return {};
  // A stack nobody has dragged keeps the stylesheet's proportional shares
  // (Agent asks for 4×) — only once a height has actually been pinned does
  // this take over the sizing.
  const stored = settings.rightSidebarPaneHeights;
  if (!panes.some((p) => (stored[p.id] ?? 0) > 0)) return {};
  // Then the bottom pane absorbs whatever the panes above leave over, so the
  // stack always reaches the bottom edge no matter how stale the stored
  // heights are or how much the window has been resized since.
  if (panes[panes.length - 1]?.id === id) return { flex: '1 1 auto', minHeight: '80px' };
  const h = stored[id];
  if (h && h > 0) {
    // `0 1` rather than `0 0`: heights are stored in pixels, so a window that
    // later got shorter must be able to squeeze them instead of pushing the
    // last pane off the bottom.
    return { flex: `0 1 ${h}px`, height: `${h}px`, minHeight: '80px' };
  }
  return {};
}

// Side sidebar width — user-resizable via drag handle. Defaults to 260
// for the read-only panes (outline/backlinks/tags/history), but auto-
// bumps to 440 when the agent panel is on (chat needs real estate).
// User resizes above the auto-bump are honored.
const sideSidebarStyle = computed(() => {
  const isTabs = settings.rightSidebarLayout === 'tabs';
  const agentFocused = isTabs
    ? effectiveRightTab.value === 'agent'
    : showAgentPane.value;
  const baseW =
    agentFocused && settings.sideSidebarWidth <= 260
      ? 440
      : settings.sideSidebarWidth;
  // #647 — Account for the 36px vertical tab rail so the active pane keeps
  // its full configured width without squishing panel headers.
  const w = isTabs ? baseW + 36 : baseW;
  return { width: `${w}px`, flexBasis: `${w}px` };
});

function onSidebarResize(side: 'left' | 'right', ev: MouseEvent) {
  ev.preventDefault();
  const startX = ev.clientX;
  const startW = parseInt(
    (sideSidebarStyle.value.width as string).replace('px', ''),
    10,
  );
  const onMove = (m: MouseEvent) => {
    const dx = m.clientX - startX;
    // Right sidebar: drag left = wider. Left sidebar: drag right = wider.
    const delta = side === 'right' ? -dx : dx;
    settings.setSideSidebarWidth(startW + delta);
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  document.body.style.cursor = 'ew-resize';
  document.body.style.userSelect = 'none';
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}
const basesOpen = ref(false);
const inboxViewOpen = ref(false);
// v4.6.1 F2 — type lens (full-pane filtered list of one type's members).
const typeLensOpen = ref(false);
const typeLensName = ref('');
// v4.6 F5 — when a saved view is opened from the sidebar, the content area
// swaps to ViewNoteList (mirrors the basesOpen pattern).
const viewOpen = ref(false);
/**
 * #245 — only let a saved view displace the editor while there is actually a
 * view to show.
 *
 * `ViewNoteList`'s entire template — including its ‹ back button — sits behind
 * `v-if="view"`, and `view` is `savedViews.activeView`, which the store nulls
 * out on reload whenever the active slug no longer exists on disk
 * (savedViews.ts:123). Nothing told `viewOpen` about that, so the content area
 * rendered ViewNoteList (nothing at all) while `TileRoot` stayed suppressed in
 * the `v-else` branch: a blank pane with no way back, surviving every attempt
 * to open a file. Files still opened — the toast fired and the status bar
 * counted the lines — but nothing could draw them. Reported on Android, where
 * a SAF-mounted workspace that can't read `.solomd/views/` hits it easily,
 * though it is not Android-specific.
 */
const savedViewsStore = useSavedViewsStore();
const viewPaneVisible = computed(() => viewOpen.value && !!savedViewsStore.activeView);
const showFormatBar = computed(
  () =>
    (settings.formatBar || settings.showFormattingBar) &&
    !settings.toolbarHidden &&
    !isMobile() &&
    tabs.activeTab?.language === 'markdown' &&
    settings.viewMode !== 'preview' &&
    settings.viewMode !== 'reading' &&
    settings.viewMode !== 'mindmap' &&
    !basesOpen.value &&
    !inboxViewOpen.value &&
    !typeLensOpen.value &&
    !viewPaneVisible.value,
);
const aiHasKey = ref(false);
async function refreshAiHasKey() {
  if (!settings.aiEnabled) { aiHasKey.value = false; return; }
  try {
    aiHasKey.value = await invoke<boolean>('ai_has_key', { provider: settings.aiProvider });
  } catch {
    aiHasKey.value = false;
  }
}
watchEffect(() => { void settings.aiEnabled; void settings.aiProvider; refreshAiHasKey(); });
</script>

<template>
  <UiPreview v-if="showUiKit" />
  <div
    v-else
    class="app"
    :class="{
      'app--reading': settings.viewMode === 'reading',
      'app--mobile': isMobile(),
      'app--narrow': isNarrow,
      'app--tablet-overlay': isTabletOverlay && !isNarrow,
      'app--drawer-left': narrowDrawer === 'left',
      'app--drawer-right': narrowDrawer === 'right',
    }"
  >
    <!--
      v2.4 reading mode shows a single ReadingView component while keeping the
      workspace shell mounted via v-show (#512 / #516) so the editor's undo/redo
      stack and scroll/DOM state survive entering and leaving reading mode.
    -->
    <ReadingView v-if="settings.viewMode === 'reading'" />
    <!-- 5.0 window (docs/v5-ui-spec.md §3): on Windows a 44px frameless title
         bar spans the window; below it — and on every other platform at the
         top — the sidebar runs full height beside a column holding the 52px
         header and the workspace. On macOS the traffic lights sit in the
         sidebar's top inset, or over the header when the sidebar is hidden. -->
    <Toolbar
      v-if="winTitleBar"
      v-show="settings.viewMode !== 'reading'"
      variant="titlebar"
      :tabs-mounted="!basesOpen && !inboxViewOpen && !typeLensOpen && !viewPaneVisible"
      @open-palette="paletteOpen = true"
      @open-settings="openSettingsAt()"
      @open-help="helpOpen = true"
      @open-search="toggleGlobalSearch()"
    />
    <div v-show="settings.viewMode !== 'reading'" class="shell">
        <!-- #168 — on a phone the side panes float over the editor instead of
             stealing its width; this catches the tap that dismisses them. -->
        <div
          v-if="narrowDrawer"
          class="workspace__scrim"
          aria-hidden="true"
          @click="closeNarrowDrawer"
        />
        <div
          v-if="isTabletOverlay && !isNarrow && (settings.showFileTree || toolbarMenuOpen)"
          class="workspace__scrim workspace__scrim--tablet"
          aria-hidden="true"
          @click="onTabletScrimClick"
        />
        <!-- 5.0 §8 — phone: 笔记 home / search screens with the bottom bar. -->
        <div v-if="isNarrow && phone.view !== 'editor'" class="phone-screen">
          <Sidebar
            v-if="phone.view === 'home'"
            variant="phone"
            @open-settings="openSettingsAt()"
            @open-quick-switcher="quickSwitcherOpen = true"
            @filter-tag="(tag: string) => { searchPrefill = `#${tag}`; phone.show('search'); }"
          />
          <GlobalSearch v-else class="phone-search" :prefill="searchPrefill" @close="phone.show('home')" />
          <PhoneTabBar @open-settings="openSettingsAt()" />
        </div>
        <Sidebar
          v-if="settings.showFileTree && !isNarrow"
          class="left-stack"
          :mac-inset="macTitleBar"
          @toggle="settings.toggleFileTree()"
          @open-settings="openSettingsAt()"
          @open-quick-switcher="quickSwitcherOpen = true"
          @filter-tag="onFilterTag"
        />
        <div v-show="!isNarrow || phone.view === 'editor'" class="main-col">
      <Toolbar
        @open-palette="paletteOpen = true"
        @open-settings="openSettingsAt()"
        @open-help="helpOpen = true"
        @open-search="toggleGlobalSearch()"
      />
      <FormatBar v-if="showFormatBar" />
      <TelemetryBanner />
      <StarPromptBanner
        :open="starPromptBannerOpen"
        @star="onStarPromptClick"
        @dismiss="onStarPromptDismiss"
      />
      <div class="workspace">
        <aside
          v-if="showRightSidebar && settings.outlineSide === 'left'"
          class="side-sidebar side-sidebar--left"
          :class="{ 'side-sidebar--tabbed': settings.rightSidebarLayout === 'tabs' }"
          :style="sideSidebarStyle"
          @contextmenu.prevent="openSidebarCtx"
        >
          <div class="side-sidebar__resize side-sidebar__resize--right" @mousedown="onSidebarResize('left', $event)" />
          <div v-if="settings.rightSidebarLayout === 'tabs'" class="side-sidebar__rail side-sidebar__rail--left">
            <button
              v-for="p in visibleRsPanes"
              :key="p.id"
              type="button"
              class="side-sidebar__tab"
              :class="{ 'is-active': effectiveRightTab === p.id }"
              :title="t(`rsPane.${p.id}`)"
              :aria-label="t(`rsPane.${p.id}`)"
              @click="settings.setActiveRightTab(p.id)"
            >
              <RsIcon :name="RS_PANE_ICONS[p.id] || 'outline'" :size="16" />
            </button>
            <div class="side-sidebar__rail-spacer" />
            <button
              type="button"
              class="side-sidebar__tab side-sidebar__tab--layout"
              :title="settings.language?.startsWith('zh') ? '切换为纵向堆叠模式' : 'Switch to stacked layout'"
              @click="settings.toggleRightSidebarLayout()"
            >
              <RsIcon name="sidebar-right" :size="15" />
            </button>
          </div>
          <div class="side-sidebar__body">
          <template v-for="(p, idx) in renderedRsPanes" :key="p.id">
            <RsSplitter v-if="settings.rightSidebarLayout !== 'tabs' && idx > 0" :above="renderedRsPanes[idx-1].id" :below="p.id" />
            <div
              :data-rs-pane="p.id"
              :class="[
                'rs-pane-host',
                `rs-pane-host--${p.id}`,
                draggingPaneId === p.id ? 'rs-pane-host--dragging' : '',
                dragOverPaneId === p.id ? 'rs-pane-host--drop-target' : '',
              ]"
              :style="settings.rightSidebarLayout === 'tabs' ? {} : paneStyle(p.id)"
            >
              <div
                v-if="settings.rightSidebarLayout !== 'tabs'"
                class="rs-pane-grip"
                :title="t('rsPane.dragToReorder')"
                @pointerdown="startPaneReorder($event, p.id)"
              />
              <GlobalSearch
                v-if="p.id === 'search'"
                :prefill="searchPrefill"
                @close="closeGlobalSearch"
              />
              <Outline v-if="p.id === 'outline'" :cursor-line="outlineLine" @goto="onOutlineGoto" />
              <BacklinksPanel v-if="p.id === 'backlinks'" @close="ctxToggle(() => settings.toggleBacklinks())" />
              <RelationshipsPanel v-if="p.id === 'relationships'" @close="ctxToggle(() => settings.toggleRelationships())" />
              <TagsPanel
                v-if="p.id === 'tags'"
                @close="ctxToggle(() => settings.toggleTagsPanel())"
                @filter-tag="onFilterTag"
              />
              <TasksPanel
                v-if="p.id === 'tasks'"
                @close="ctxToggle(() => settings.toggleTasksPanel())"
              />
              <SnippetsPanel
                v-if="p.id === 'snippets'"
                :selection-text="selectionText"
              />
              <NeighborhoodPanel
                v-if="p.id === 'neighborhood'"
                @close="ctxToggle(() => settings.toggleNeighborhood())"
              />
              <TypesPanel
                v-if="p.id === 'types'"
                @close="ctxToggle(() => settings.toggleTypesPanel())"
              />
              <HistoryPanel v-if="p.id === 'history'" @close="ctxToggle(() => settings.toggleHistoryPanel())" />
              <PropertiesInspector v-if="p.id === 'inspector'" @close="ctxToggle(() => settings.toggleInspector())" />
              <AgentPanel
                v-if="p.id === 'agent'"
                @open-settings="(section?: string) => openSettingsAt(section ?? 'integrations')"
                @close="ctxToggle(() => settings.toggleAgentPanel())"
              />
            </div>
          </template>
          </div>
        </aside>
        <div class="content">
          <BasesView v-if="basesOpen" />
          <InboxView v-else-if="inboxViewOpen" />
          <TypeLensView v-else-if="typeLensOpen" :type-name="typeLensName" />
          <ViewNoteList v-else-if="viewPaneVisible" />
          <TileRoot v-else :node="tiles.root" @cursor="onCursor" @selection="onSelection" />
          <StatsPill v-if="!basesOpen && !inboxViewOpen && !typeLensOpen && !viewPaneVisible && settings.showWritingStats" :line="cursorLine" :col="cursorCol" :selection-text="selectionText" />
        </div>
        <aside
          v-if="showRightSidebar && settings.outlineSide !== 'left'"
          class="side-sidebar side-sidebar--right"
          :class="{ 'side-sidebar--tabbed': settings.rightSidebarLayout === 'tabs' }"
          :style="sideSidebarStyle"
          @contextmenu.prevent="openSidebarCtx"
        >
          <div class="side-sidebar__resize side-sidebar__resize--left" @mousedown="onSidebarResize('right', $event)" />
          <div class="side-sidebar__body">
          <template v-for="(p, idx) in renderedRsPanes" :key="p.id">
            <RsSplitter v-if="settings.rightSidebarLayout !== 'tabs' && idx > 0" :above="renderedRsPanes[idx-1].id" :below="p.id" />
            <div
              :data-rs-pane="p.id"
              :class="[
                'rs-pane-host',
                `rs-pane-host--${p.id}`,
                draggingPaneId === p.id ? 'rs-pane-host--dragging' : '',
                dragOverPaneId === p.id ? 'rs-pane-host--drop-target' : '',
              ]"
              :style="settings.rightSidebarLayout === 'tabs' ? {} : paneStyle(p.id)"
            >
              <div
                v-if="settings.rightSidebarLayout !== 'tabs'"
                class="rs-pane-grip"
                :title="t('rsPane.dragToReorder')"
                @pointerdown="startPaneReorder($event, p.id)"
              />
              <GlobalSearch
                v-if="p.id === 'search'"
                :prefill="searchPrefill"
                @close="closeGlobalSearch"
              />
              <Outline v-if="p.id === 'outline'" :cursor-line="outlineLine" @goto="onOutlineGoto" />
              <BacklinksPanel v-if="p.id === 'backlinks'" @close="ctxToggle(() => settings.toggleBacklinks())" />
              <RelationshipsPanel v-if="p.id === 'relationships'" @close="ctxToggle(() => settings.toggleRelationships())" />
              <TagsPanel
                v-if="p.id === 'tags'"
                @close="ctxToggle(() => settings.toggleTagsPanel())"
                @filter-tag="onFilterTag"
              />
              <TasksPanel
                v-if="p.id === 'tasks'"
                @close="ctxToggle(() => settings.toggleTasksPanel())"
              />
              <SnippetsPanel
                v-if="p.id === 'snippets'"
                :selection-text="selectionText"
              />
              <NeighborhoodPanel
                v-if="p.id === 'neighborhood'"
                @close="ctxToggle(() => settings.toggleNeighborhood())"
              />
              <TypesPanel
                v-if="p.id === 'types'"
                @close="ctxToggle(() => settings.toggleTypesPanel())"
              />
              <HistoryPanel v-if="p.id === 'history'" @close="ctxToggle(() => settings.toggleHistoryPanel())" />
              <PropertiesInspector v-if="p.id === 'inspector'" @close="ctxToggle(() => settings.toggleInspector())" />
              <AgentPanel
                v-if="p.id === 'agent'"
                @open-settings="(section?: string) => openSettingsAt(section ?? 'integrations')"
                @close="ctxToggle(() => settings.toggleAgentPanel())"
              />
            </div>
          </template>
          </div>
          <div v-if="settings.rightSidebarLayout === 'tabs'" class="side-sidebar__rail side-sidebar__rail--right">
            <button
              v-for="p in visibleRsPanes"
              :key="p.id"
              type="button"
              class="side-sidebar__tab"
              :class="{ 'is-active': effectiveRightTab === p.id }"
              :title="t(`rsPane.${p.id}`)"
              :aria-label="t(`rsPane.${p.id}`)"
              @click="settings.setActiveRightTab(p.id)"
            >
              <RsIcon :name="RS_PANE_ICONS[p.id] || 'outline'" :size="16" />
            </button>
            <div class="side-sidebar__rail-spacer" />
            <button
              type="button"
              class="side-sidebar__tab side-sidebar__tab--layout"
              :title="settings.language?.startsWith('zh') ? '切换为纵向堆叠模式' : 'Switch to stacked layout'"
              @click="settings.toggleRightSidebarLayout()"
            >
              <RsIcon name="sidebar-right" :size="15" />
            </button>
          </div>
        </aside>
      </div>
        </div>
      </div>
      <!-- Grid editor for the table under the caret. The pane that found the
           table supplies the write-back closure, so this stays pane-agnostic. -->
      <TableEditor
        v-if="tableEditor.session"
        :source="tableEditor.session.source"
        @apply="(md: string) => tableEditor.session?.apply(md)"
        @close="closeTableEditor()"
      />

      <FormulaEditor
        v-if="formulaEditor.session"
        :latex="formulaEditor.session.latex"
        :display="formulaEditor.session.display"
        :labels="formulaEditor.session.labels"
        @apply="(latex: string, display: boolean) => formulaEditor.session?.apply(latex, display)"
        @close="closeFormulaEditor()"
      />

      <!-- v4.3.0 PR #75 — right-click context menu for sidebar pane toggles. -->
      <Teleport to="body">
        <div
          v-if="sidebarCtx"
          ref="sidebarCtxEl"
          class="sidebar-ctx"
          :style="{ left: sidebarCtx.x + 'px', top: sidebarCtx.y + 'px' }"
          @click.stop
        >
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { searchOpen = !searchOpen; if (searchOpen) settings.setActiveRightTab('search'); })">
            <span class="sidebar-ctx__check">{{ searchOpen ? '✓' : '' }}</span>
            {{ t('rsPane.search') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { if (tabs.activeTab) { tabs.toggleOutline(tabs.activeTab.id); if (tabs.activeTab.showOutline) settings.setActiveRightTab('outline'); } })">
            <span class="sidebar-ctx__check">{{ showOutlinePane ? '✓' : '' }}</span>
            {{ t('rsPane.outline') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleBacklinks() })">
            <span class="sidebar-ctx__check">{{ settings.showBacklinks ? '✓' : '' }}</span>
            {{ t('rsPane.backlinks') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleRelationships() })">
            <span class="sidebar-ctx__check">{{ settings.showRelationships ? '✓' : '' }}</span>
            {{ t('rsPane.relationships') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleTagsPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showTagsPanel ? '✓' : '' }}</span>
            {{ t('rsPane.tags') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleTasksPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showTasksPanel ? '✓' : '' }}</span>
            {{ t('rsPane.tasks') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleSnippetsPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showSnippetsPanel ? '✓' : '' }}</span>
            {{ t('menubar.paneSnippets') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleNeighborhood() })">
            <span class="sidebar-ctx__check">{{ settings.showNeighborhood ? '✓' : '' }}</span>
            {{ t('rsPane.neighborhood') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleTypesPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showTypesPanel ? '✓' : '' }}</span>
            {{ t('rsPane.types') }}
          </label>
          <label class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleHistoryPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showHistoryPanel ? '✓' : '' }}</span>
            {{ t('rsPane.history') }}
          </label>
          <label v-if="!IS_APP_STORE_BUILD" class="sidebar-ctx__item" @click="ctxToggle(() => { settings.toggleAgentPanel() })">
            <span class="sidebar-ctx__check">{{ settings.showAgentPanel ? '✓' : '' }}</span>
            {{ t('rsPane.agent') }}
          </label>
          <div style="height: 1px; background: var(--hairline); margin: 4px 0;" />
          <label class="sidebar-ctx__item" @click="settings.toggleRightSidebarLayout(); closeSidebarCtx()">
            <span class="sidebar-ctx__check">{{ settings.rightSidebarLayout === 'tabs' ? '✓' : '' }}</span>
            {{ settings.language?.startsWith('zh') ? '竖向多标签模式' : 'Vertical tab mode' }}
          </label>
        </div>
        <div v-if="sidebarCtx" class="sidebar-ctx__backdrop" @click="closeSidebarCtx" @contextmenu.prevent="closeSidebarCtx" />
      </Teleport>

    <AIRewriteOverlay
      v-if="!IS_APP_STORE_BUILD"
      :enabled="settings.aiEnabled"
      :provider="(settings.aiProvider as any)"
      :model="settings.aiModel"
      :base-url="settings.aiBaseUrl"
      :has-key="aiHasKey"
      @open-settings="(section?: string) => openSettingsAt(section ?? 'integrations')"
    />
    <component :is="CommandPaletteC" v-if="CommandPaletteC" :open="paletteLazyOpen" @close="paletteOpen = false" />
    <component :is="QuickSwitcherC" v-if="QuickSwitcherC" :open="quickSwitcherLazyOpen" @close="quickSwitcherOpen = false" />
    <component
      :is="SettingsPanelC"
      v-if="SettingsPanelC"
      :open="settingsLazyOpen"
      :initial-section="settingsInitialSection"
      :initial-sync-branch="settingsInitialSyncBranch"
      @close="settingsOpen = false; settingsInitialSection = null; settingsInitialSyncBranch = null; refreshAiHasKey()"
    />
    <component :is="MarkdownHelpC" v-if="MarkdownHelpC" :open="helpLazyOpen" :tab="helpTab" @close="helpOpen = false" />
    <component
      :is="RagSearchC"
      v-if="RagSearchC"
      :open="ragSearchLazyOpen"
      @close="ragSearchOpen = false"
      @open-settings="(section?: string) => { ragSearchOpen = false; openSettingsAt(section ?? 'writing'); }"
    />
    <component :is="CjkProofreadC" v-if="CjkProofreadC" :open="cjkProofreadLazyOpen" @close="cjkProofreadOpen = false" />
    <component :is="AboutDialogC" v-if="AboutDialogC" :open="aboutLazyOpen" @close="aboutOpen = false" />
    <component :is="AgentSetupWizardC" v-if="!IS_APP_STORE_BUILD && AgentSetupWizardC" :open="wizardLazyOpen" @close="wizardOpen = false" />
    <SyncConflictModal v-if="syncConflictOpen" v-model="syncConflictOpen" />
    <SyncConflictGuardModal />
    <UnusedAssetsModal v-if="unusedAssetsOpen" v-model="unusedAssetsOpen" />
    <PublishModal v-if="publishModalOpen" v-model="publishModalOpen" />
    <UnsavedDialog
      :open="unsavedOpen"
      :mode="unsavedMode"
      :file-name="unsavedFileName"
      :count="unsavedCount"
      @save="onUnsavedAction('save')"
      @discard="onUnsavedAction('discard')"
      @cancel="onUnsavedAction('cancel')"
    />
    <component
      :is="ImageUrlDialogC"
      v-if="ImageUrlDialogC"
      :open="imageUrlLazyOpen"
      @confirm="onImageUrlConfirm"
      @cancel="imageUrlDialogOpen = false"
    />
    <component
      :is="InsertTableDialogC"
      v-if="InsertTableDialogC"
      :open="insertTableLazyOpen"
      @confirm="onInsertTableConfirm"
      @cancel="insertTableDialogOpen = false"
    />
    <component
      :is="DrawingCanvasC"
      v-if="DrawingCanvasC"
      :open="drawingLazyOpen"
      @insert="onDrawingInsert"
      @cancel="drawingDialogOpen = false"
    />
    <component
      :is="CustomExportDialogC"
      v-if="CustomExportDialogC"
      :open="customExportLazyOpen"
      :preset="customExportPreset"
      @close="customExportDialogOpen = false"
    />
    <SessionRestoreDialog />
    <!-- v4.6 F5 — saved-view create/edit modal (self-mounts via window events). -->
    <ViewEditorDialog />
    <TemplatePickerDialog />
    <WhiteboardOverlay />
    <ExcalidrawOverlay />
    <MindmapEditorOverlay />
    <CreateTypeDialog :open="createTypeRequested" @close="createTypeRequested = false" />
    <FileChangedDialog
      :open="fileChangedOpen"
      :file-name="fileChangedFileName"
      @reload="onFileChangedAction('reload')"
      @overwrite="onFileChangedAction('overwrite')"
      @cancel="onFileChangedAction('cancel')"
    />
    <Toast />
    <WikiLinkHoverPreview />
    <Transition name="zoom-hud-fade">
      <div v-if="zoomHudText" class="zoom-hud" role="status" aria-live="polite">
        {{ zoomHudText }}
      </div>
    </Transition>
    <pre v-if="layoutDebug" class="layout-debug">{{ layoutDebug }}</pre>
    <!-- 5.0 — format bar above the software keyboard (phones / tablets). -->
    <KeyboardBar v-if="isMobile() || forceKeyboardBarPreview()" />
    <component
      :is="AndroidFolderPickerC"
      v-if="AndroidFolderPickerC"
      :open="androidPickerLazyOpen"
      :start="workspace.currentFolder ?? undefined"
      @pick="onAndroidFolderPick"
      @close="androidPickerOpen = false"
      @request-permission="androidPickerOpen = false; requestAndroidStorage()"
    />
    <!-- #148 (follow-up) — all-files access granted but not yet effective on
         this process; a restart re-mounts shared storage. -->
    <div v-if="androidRestartNeeded" class="arn-backdrop">
      <div class="arn">
        <div class="arn__title">重启一次即可读取文件夹</div>
        <p class="arn__body">
          文件访问权限已开启 ✅。安卓要求 App 重启后才能真正读取手机存储。<br /><br />
          点「关闭 SoloMD」→ 从后台任务里划掉 → 重新打开 App,再点「打开文件夹」就能选你的笔记文件夹了。
        </p>
        <div class="arn__foot">
          <button class="arn__btn" @click="androidRestartNeeded = false">稍后</button>
          <button class="arn__btn arn__btn--primary" @click="doAndroidRestart">关闭 SoloMD</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* #148 (follow-up) — post-grant restart prompt. */
.arn-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: var(--z-modal, 2000);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.arn {
  background: var(--bg, #fff);
  color: var(--text, #111);
  border-radius: var(--r-lg, 12px);
  width: 100%;
  max-width: 380px;
  box-shadow: var(--sh-pop, 0 8px 28px rgba(0, 0, 0, 0.12));
  padding: 18px 18px 14px;
}
.arn__title { font-weight: 600; font-size: 16px; margin-bottom: 10px; }
.arn__body { font-size: 14px; line-height: 1.6; color: var(--text-muted, #555); margin: 0 0 16px; }
.arn__foot { display: flex; gap: 10px; justify-content: flex-end; }
.arn__btn {
  border: var(--bd, 1px solid var(--border, #ddd));
  background: var(--bg-hover, #f5f5f5);
  border-radius: var(--r-sm, 6px);
  padding: 8px 16px;
  cursor: pointer;
  font-size: 14px;
  color: inherit;
}
.arn__btn--primary { background: var(--accent, #ff9f40); color: #000; border-color: transparent; font-weight: 600; }

.app {
  display: flex;
  flex-direction: column;
  /* #125 — 100% (not 100vw/100vh) so the app-wide CSS `zoom` doesn't render
     the root wider/taller than the window (vw/vh ignore zoom). See the matching
     note in main.css on `html, body, #app`. */
  height: 100%;
  width: 100%;
  background: var(--bg);
  color: var(--text);
  /* v4.3.x issue #73 — respect mobile system-bar insets so the toolbar
     doesn't render under the Android status bar (carrier signal / battery
     / clock) and the bottom status bar doesn't overlap the gesture-nav
     bar. `env(safe-area-inset-*)` returns 0 on desktops where the
     property isn't defined, so this is a no-op there.
     #153 (mobile) — Android 15 forces edge-to-edge (targetSdk 36, can't opt
     out), but Android's WebView reports `env(safe-area-inset-top)` as 0, so
     the toolbar rendered UNDER the status bar and was untappable. We read the
     real bar heights natively (android_system_insets) and inject
     `--android-safe-top/bottom`; `max()` uses whichever is larger so iOS (env)
     and Android (native var) both work, and desktop stays 0. */
  padding-top: max(env(safe-area-inset-top, 0px), var(--android-safe-top, 0px));
  padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--android-safe-bottom, 0px));
  padding-left: env(safe-area-inset-left, 0);
  padding-right: env(safe-area-inset-right, 0);
  box-sizing: border-box;
}
/* When the phone bottom navigation bar is mounted, let it own the bottom
   safe-area inset so its translucent background extends flush to the screen
   edge instead of leaving a blank gap below the TabBar (iPhone 12 feedback). */
.app:has(.ptab) {
  padding-bottom: 0;
}
/* 5.0 shell: sidebar column (full height) | main column (header + workspace). */
.shell {
  flex: 1;
  display: flex;
  min-height: 0;
  position: relative;
}
.layout-debug {
  position: fixed;
  left: 8px;
  top: 40%;
  z-index: 99999;
  margin: 0;
  padding: 6px 8px;
  font: 11px/1.4 var(--font-mono);
  background: rgba(0, 0, 0, 0.75);
  color: #0f0;
  border-radius: 6px;
  pointer-events: none;
}
/* 5.0 §7 — iPad portrait: the sidebar floats over the editor. */
.app--tablet-overlay .shell > .left-stack {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  z-index: 40;
  box-shadow: var(--sh-modal);
}
/* 5.0 §8 — a phone home / search screen fills the window. */
.phone-screen {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.phone-screen > .phone-search {
  flex: 1;
  min-height: 0;
}
.main-col {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.workspace {
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: hidden;
}
/* ============================================================
 * #168 — phone shell.
 *
 * The desktop shell is three columns in a row: file tree | editor |
 * right sidebar. At 390 CSS px that leaves the editor a sliver, which is
 * exactly the reported "所有 UI 都挤到一块了". On a narrow viewport the two
 * side panes stop being columns and float over the editor as drawers, so
 * the editor always has the full width and one tap puts it back.
 *
 * Keyed off `.app--narrow` (see composables/useViewport.ts) rather than a
 * bare media query so the UA-detected phone case and the width case can't
 * drift apart, and so the same layout is reachable on a desktop by making
 * the window narrow — which is how it gets tested.
 * ============================================================ */
.app--narrow .workspace {
  position: relative;
}
.app--narrow .shell > .left-stack {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  z-index: 40;
  width: min(86vw, 320px);
  box-shadow: var(--sh-modal);
}
.app--narrow .left-stack,
.app--narrow .side-sidebar {
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 40;
  width: min(86vw, 320px);
  max-width: 86vw;
  flex: none;
  min-width: 0;
  box-shadow: 0 0 24px rgba(0, 0, 0, 0.28);
}
.app--narrow .left-stack {
  left: 0;
}
.app--narrow .side-sidebar--right {
  right: 0;
}
.app--narrow .side-sidebar--left {
  left: 0;
}
/* The drag-to-resize handles are a mouse affordance and a 8px touch trap. */
.app--narrow .side-sidebar__resize {
  display: none;
}
.workspace__scrim {
  position: absolute;
  inset: 0;
  z-index: 35;
  background: rgba(0, 0, 0, 0.32);
  border: 0;
  padding: 0;
}
/* #518 — on tablet portrait overlay, the scrim sits below the header toolbar
   (z-index: 20) so tapping a toolbar menu button reaches the button directly
   instead of being swallowed by the scrim. */
.workspace__scrim--tablet {
  z-index: 19;
}
/* The editor keeps the full width underneath the drawer. */
.app--narrow .content {
  flex: 1 1 100%;
  min-width: 0;
}

/* v4.6 F5 — left column stacks the file tree above the Saved Views panel. */
.left-stack {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 0 0 auto;
}
.left-stack > :deep(.ftree) {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
}
/* #148 (mobile) — the file tree used to go full-width on a phone so the tree
   and the editor didn't squeeze each other into slivers. #168 replaces that
   with the drawer above: same goal, but the editor stays visible underneath
   and one tap outside returns to it, instead of the tree taking the screen. */
.app--mobile .left-stack > :deep(.ftree) {
  width: 100%;
}
.side-sidebar {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 260px;
  flex: 0 0 260px;
  min-width: 240px;
  background: var(--bg);
}
.side-sidebar--tabbed {
  flex-direction: row;
}
.side-sidebar__body {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.side-sidebar__rail {
  flex: 0 0 36px;
  width: 36px;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 6px 0;
  gap: 4px;
  background: var(--bg-sidebar, var(--bg));
}
.side-sidebar__rail--right {
  border-left: var(--bd-hair);
}
.side-sidebar__rail--left {
  border-right: var(--bd-hair);
}
.side-sidebar__rail-spacer {
  flex: 1 1 auto;
}
.side-sidebar__tab {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  position: relative;
}
.side-sidebar__tab:hover {
  color: var(--text);
  background: var(--fill-1);
}
.side-sidebar__tab.is-active {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}
.side-sidebar__tab--layout {
  opacity: 0.7;
}
.side-sidebar__tab--layout:hover {
  opacity: 1;
}
.side-sidebar--left {
  border-right: var(--bd-hair);
}
.side-sidebar--right {
  border-left: var(--bd-hair);
}
/* Drag handle for live-resize. Sits on the inner edge of the sidebar
   (right edge of left sidebar, left edge of right sidebar) as a 5px
   hit zone. v4.0 — agent panel chat needs more width than read-only
   panes. */
.side-sidebar__resize {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 8px;
  cursor: ew-resize;
  z-index: 10;
  background: transparent;
}
.side-sidebar__resize--right {
  right: -4px;
}
.side-sidebar__resize--left {
  left: -4px;
}
.side-sidebar__resize:hover {
  background: var(--accent);
  opacity: 0.35;
}
/* v4.3.0 PR #75 — right-click context menu floats over the workspace via
   <Teleport to="body">. Toolbar's master-toggle is the canonical hide
   action; the per-sidebar × close button is gone, since the menu doubles
   as a hide path (uncheck every pane = sidebar auto-hides). */
.sidebar-ctx {
  position: fixed;
  z-index: 9999;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 4px 0;
  min-width: 160px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  font-size: 13px;
  user-select: none;
}
.sidebar-ctx__item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 12px;
  text-align: left;
  background: none;
  border: none;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  box-sizing: border-box;
}
.sidebar-ctx__item:hover {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
}
.sidebar-ctx__check {
  display: inline-block;
  width: 16px;
  text-align: center;
  font-size: 12px;
  color: var(--accent);
  flex-shrink: 0;
}
.sidebar-ctx__backdrop {
  position: fixed;
  inset: 0;
  z-index: 9998;
}
/* v4.0.2 — each pane lives inside an .rs-pane-host wrapper so the
   <RsSplitter> can find adjacent panes via [data-rs-pane] and resize
   them. Direct children of .side-sidebar are now: the resize handle,
   .rs-pane-host wrappers, and .rs-splitter elements between them. */
.rs-pane-host {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
}
/* Agent Panel needs vertical room — chat scrollback, tool-call cards,
   compose box. Give it 4× the share Outline/Backlinks/Tags/History get
   when they coexist (so Agent ≈ 50% of sidebar height with all 5 on
   AND no splitter has been touched yet). Once the user drags a
   splitter the inline style overrides this. */
.rs-pane-host--agent {
  flex: 4 1 0;
  min-height: 240px;
}
.rs-pane-host > :deep(*) {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  height: 100%;
}
.rs-pane-host :deep(.outline) {
  width: 100% !important;
  border-left: 0;
  border-right: 0;
}
.rs-pane-host :deep(.backlinks) {
  border-left: 0;
  border-right: 0;
}
.rs-pane-host :deep(.rel) {
  border-left: 0;
  border-right: 0;
}
/* v4.3.0 issue #57b — drag grip for right-sidebar reordering. 5.0: no
   longer a strip that takes height; a six-dot handle floats over the top
   edge of the pane header, centred, and only appears while the pointer is
   over that pane. Only the grip starts a drag, so text selection inside
   the pane still works. */
.rs-pane-host {
  position: relative;
}
.rs-pane-grip {
  position: absolute;
  top: 1px;
  left: 50%;
  z-index: 3;
  width: 28px;
  height: 12px;
  transform: translateX(-50%);
  border-radius: var(--r-xs);
  color: var(--text-3);
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
  /* #131 — pointer-driven reorder: stop the browser turning a vertical drag on
     the grip into a scroll/pan gesture so pointermove tracking stays clean. */
  touch-action: none;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
/* 3 × 2 dots, 2 px, on a 4 px pitch. */
.rs-pane-grip::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 12px;
  height: 8px;
  transform: translate(-50%, -50%);
  background-image: radial-gradient(circle, currentColor 0.9px, transparent 1.3px);
  background-size: 4px 4px;
  background-position: 0 0;
}
.rs-pane-host:hover > .rs-pane-grip,
.rs-pane-grip:focus-visible {
  opacity: 1;
}
.rs-pane-grip:hover {
  background: var(--fill-1);
  color: var(--text-2);
}
.rs-pane-grip:active {
  cursor: grabbing;
  background: var(--fill-2);
}
.rs-pane-host--dragging {
  opacity: 0.4;
}
.rs-pane-host--drop-target {
  outline: 0;
  box-shadow: inset 0 2px 0 var(--accent);
  background: var(--accent-soft);
}
/* Make sure the grip + content layout share vertical space cleanly. */
.rs-pane-host > .rs-pane-grip + :deep(*) {
  flex: 1 1 0;
  min-height: 0;
}
.content {
  flex: 1;
  display: flex;
  min-width: 0;
  overflow: hidden;
  position: relative;
}
.zoom-hud {
  position: fixed;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  padding: 6px 14px;
  border-radius: var(--r-pill, 999px);
  background: color-mix(in srgb, var(--bg-elev) 92%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md, 0 4px 16px rgba(0, 0, 0, 0.14));
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  user-select: none;
}
.zoom-hud-fade-enter-active,
.zoom-hud-fade-leave-active {
  transition: opacity 0.16s ease, transform 0.16s ease;
}
.zoom-hud-fade-enter-from,
.zoom-hud-fade-leave-to {
  opacity: 0;
  transform: translateX(-50%) scale(0.95);
}
</style>
