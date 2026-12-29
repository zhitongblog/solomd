<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from './Icons.vue';
import BrandMark from './BrandMark.vue';
import PomodoroPopover from './PomodoroPopover.vue';
import ToolbarCustomizeModal from './ToolbarCustomizeModal.vue';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore, themeFamily } from '../stores/settings';
import { useWorkspaceStore } from '../stores/workspace';
import { useTilesStore } from '../stores/tiles';
import { useGitQuickActions } from '../composables/useGitQuickActions';
import {
  defaultIconForCommand,
  isCustomGlyphIcon,
  normalizeToolbarItems,
  type ToolbarItemId,
} from '../lib/toolbar-items';
import { useCommands } from '../composables/useCommands';
import { track } from '../lib/telemetry';
import { getPlainSelection } from '../lib/plain-selection';
import { useFiles } from '../composables/useFiles';
import { useViewport } from '../composables/useViewport';
import { shortcutLabel } from '../lib/keybindings';
import { itemShortcut, type MenuNode, type TopMenu } from '../lib/app-menu';
import { parseAiRewriteCommandId } from '../lib/ai-rewrite-shortcuts';
import { useAppMenu } from '../composables/useAppMenu';
import { useExport } from '../composables/useExport';
import { useToastsStore } from '../stores/toasts';
import { cleanAIArtifacts } from '../lib/clean-ai';
import { useI18n } from '../i18n';
import { usePhoneStore } from '../stores/phone';
import { openPath } from '@tauri-apps/plugin-opener';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { isIOS, isMobile, isWindowsDesktop, usesCommandKey } from '../lib/platform';
import { macTitleBar, winTitleBar } from '../lib/chrome';
import { shouldCollapseMergedHeader, shouldTeleportTabsToTitlebar } from '../lib/layout-chrome';
import { displayTabTitle } from '../lib/tab-title';
import { isHtmlTab } from '../lib/html-preview';
import { isExcalidrawTab } from '../lib/excalidraw';

const hasTauriShell = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { MERMAID_INSERT_SNIPPET } from '../lib/insert-snippet';
import { EditorView } from '@codemirror/view';

const { t } = useI18n();

/**
 * 5.0 (docs/v5-ui-spec.md §3). One component, two placements:
 *  - `header` (default): the 52px row over the editor — sidebar button when
 *    the sidebar is hidden, the tabs (PaneHost teleports a single pane's tab
 *    strip into `#header-tabs`), the 实时/源码/预览 switch and four buttons.
 *  - `titlebar`: Windows only — the 44px frameless title bar above
 *    everything: app icon, the in-app menus, the title, caption buttons.
 */
const props = withDefaults(
  defineProps<{
    variant?: 'header' | 'titlebar';
    /** #975 — False while an overlay view (Bases/Inbox/TypeLens/Views) unmounts TileRoot. */
    tabsMounted?: boolean;
  }>(),
  { variant: 'header', tabsMounted: true },
);
const isTitlebar = computed(() => props.variant === 'titlebar');

defineEmits<{
  (e: 'open-palette'): void;
  (e: 'open-settings'): void;
  (e: 'open-help'): void;
  (e: 'open-search'): void;
}>();

const tabs = useTabsStore();
const settings = useSettingsStore();

const { isNarrow } = useViewport();
// 5.0 §8 — on a phone the header is the editor screen's nav bar: back to 笔记,
// the note's title, preview, share, more.
const phone = usePhoneStore();
const activeTabDisplayTitle = computed(() =>
  displayTabTitle(tabs.activeTab, settings.tabTitleFromFirstLine),
);
const phoneTitle = computed(() =>
  activeTabDisplayTitle.value.replace(/\.(md|markdown|txt)$/i, ''),
);
function togglePhonePreview() {
  pickViewMode(settings.viewMode === 'preview' ? 'liveEdit' : 'preview');
}

// #180 — tooltips show the chord that works right now. The chord used to be
// baked into the translated string ("Open file (Ctrl+O)"), which turned every
// tooltip into a lie the moment a user rebound anything.
const macChord = usesCommandKey();
function tip(labelKey: string, actionId: string): string {
  const label = t(labelKey);
  const chord = shortcutLabel(actionId, settings.keybindings, macChord);
  return chord ? `${label} (${chord})` : label;
}
const workspace = useWorkspaceStore();
const tiles = useTilesStore();
const files = useFiles();
const exporter = useExport();
function openPublishModal() {
  window.dispatchEvent(new CustomEvent('solomd:open-publish-modal'));
}
const toasts = useToastsStore();
const gitQuick = useGitQuickActions();

const isMarkdown = computed(() => tabs.activeTab?.language === 'markdown');
const isHtml = computed(() => isHtmlTab(tabs.activeTab));
const isExcalidraw = computed(() => isExcalidrawTab(tabs.activeTab));
const canPreview = computed(() => isMarkdown.value || isHtml.value || isExcalidraw.value);

// #622 / #644 — Customizable toolbar items & docking into the Windows titlebar
// right after the menubar so the entire tab-bar row belongs to open tabs.
const customizeOpen = ref(false);
const allPaletteCommands = computed(() => useCommands());
const normalizedToolbarItems = computed(() => normalizeToolbarItems(settings.toolbarItems));
const activeToolbarItems = computed(() => new Set(normalizedToolbarItems.value));
const customCommandItems = computed(() => {
  const cmdMap = new Map(allPaletteCommands.value.map((c) => [c.id, c]));
  return normalizedToolbarItems.value
    .filter((id) => id.startsWith('cmd:'))
    .map((id) => {
      const cmdId = id.slice(4);
      const cmd = cmdMap.get(cmdId);
      const localized = t(`cmd.${cmdId}`);
      const label = localized && localized !== `cmd.${cmdId}` ? localized : (cmd?.title ?? cmdId);
      const icon = settings.toolbarItemIcons?.[id] || defaultIconForCommand(cmdId);
      return { id, cmdId, label, icon, run: cmd?.run };
    })
    .filter((entry) => typeof entry.run === 'function');
});
function hasToolbarItem(id: ToolbarItemId): boolean {
  return activeToolbarItems.value.has(id);
}
// #930 — Honor the exact user-configured order from `settings.toolbarItems` across
// built-in controls (viewMode, search, export, rightSidebar, more, …) and custom commands.
const toolbarItemOrder = computed(() => {
  const map = new Map<string, number>();
  normalizedToolbarItems.value.forEach((id, idx) => map.set(id, idx));
  return map;
});
function toolbarOrderStyle(id: string): Record<string, string | number> | undefined {
  if (isNarrow.value) return undefined;
  const idx = toolbarItemOrder.value.get(id);
  return idx !== undefined ? { order: idx } : { order: 999 };
}
/** #708 — Resolve custom user-selected icon (SVG name or emoji glyph) for built-in toolbar buttons. */
function builtinIconFor(id: ToolbarItemId, fallback: string): string {
  return settings.toolbarItemIcons?.[id] || fallback;
}
function runCustomToolbarCommand(item: { run?: () => void | Promise<void> }) {
  void item.run?.();
}
const mergedMenuTabBar = computed(() =>
  props.tabsMounted &&
  shouldTeleportTabsToTitlebar({
    winTitleBar,
    mergeMenuAndTabBar: settings.mergeMenuAndTabBar,
    separateTabBarRow: settings.separateTabBarRow,
    isNarrow: isNarrow.value,
    isSinglePane: tiles.root.type === 'leaf',
  }),
);
const mergedHeaderActive = computed(() =>
  shouldCollapseMergedHeader({
    winTitleBar,
    mergeMenuAndTabBar: settings.mergeMenuAndTabBar,
    separateTabBarRow: settings.separateTabBarRow,
    isNarrow: isNarrow.value,
  }),
);
const hideMergedHeader = computed(
  () => !isTitlebar.value && mergedHeaderActive.value,
);
const dockInTitlebar = computed(
  () =>
    !isTitlebar.value &&
    winTitleBar &&
    (settings.toolbarInTitlebar || mergedHeaderActive.value) &&
    !isNarrow.value,
);
function onOpenCustomizeEvent() {
  customizeOpen.value = true;
}
function onInsertFrontmatterQuick() {
  window.dispatchEvent(new CustomEvent('solomd:insert-frontmatter'));
}
function onToggleInspectorQuick() {
  settings.toggleInspector();
}
function onToggleOutlineQuick() {
  if (tabs.activeId) {
    tabs.toggleOutline(tabs.activeId);
    if (tabs.activeTab?.showOutline) {
      settings.ensureRightSidebarVisible();
      settings.setActiveRightTab('outline');
    }
  } else {
    settings.toggleOutline();
  }
}
function onToggleThemeQuick() {
  settings.toggleTheme();
}

// #127 — drag the window by the title bar. The declarative
// `data-tauri-drag-region` attribute proved unreliable on macOS once the
// unified title bar shipped (the empty spacer carried the attr yet the window
// would not move). Drive the OS drag explicitly via `startDragging()` on
// mousedown over any non-interactive region of the bar, and replicate the
// native double-click-to-zoom. Listener is in the capture phase so it fires
// before any child stops propagation, and only runs inside the Tauri shell.
// The same path serves the frameless Windows build (startDragging sends
// WM_NCLBUTTONDOWN/HTCAPTION under the hood, so Aero-snap drag works).
function isInteractiveTitleBarTarget(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null;
  return !!node?.closest?.(
    // `[role="tab"]`: 5.0 moved the tab strip into this bar, and a tab is a
    // div — so pressing one started a window drag, the OS kept the mouseup,
    // and the click that switches tabs never fired (Windows VM, 2026-10-08).
    // #788 — Include `.seg`, `.toolbar__actions`, `.dropdown` explicitly so
    // tapping any 1px gap inside controls on an external Magic Trackpad never
    // starts an OS window drag.
    'button, input, select, textarea, a, [role="tab"], [contenteditable="true"], .seg, .toolbar__actions, .dropdown, .dropdown__menu, [data-no-drag]',
  );
}
// #630 — On Windows (`winTitleBar`), the dedicated 44px `variant="titlebar"`
// row above the header handles window dragging and double-click maximize.
// Running `startDragging()` from `variant="header"` (the tab bar row) causes
// WebView2 to release capture and click-through to windows behind SoloMD.
const canDragThisBar = computed(() =>
  isTitlebar.value ? winTitleBar : macTitleBar,
);
function onTitleBarMouseDown(e: MouseEvent) {
  if (!canDragThisBar.value || e.button !== 0 || e.detail > 1) return;
  if (isInteractiveTitleBarTarget(e.target)) return;
  if (!('__TAURI_INTERNALS__' in window)) return;
  void getCurrentWindow().startDragging();
}
function onTitleBarDblClick(e: MouseEvent) {
  if (!canDragThisBar.value) return;
  if (isInteractiveTitleBarTarget(e.target)) return;
  if (!('__TAURI_INTERNALS__' in window)) return;
  void getCurrentWindow().toggleMaximize();
}

/**
 * v2.5 F6 — open the CJK proofread panel. App.vue listens for this
 * event (same pattern as `solomd:open-help` / `solomd:open-settings`).
 */
function onOpenCjkProofread() {
  window.dispatchEvent(new CustomEvent('solomd:open-cjk-proofread'));
}

function onCleanAI() {
  const tab = tabs.activeTab;
  if (!tab) {
    toasts.warning(t('toast.noActiveDoc'));
    return;
  }
  const cleaned = cleanAIArtifacts(tab.content);
  if (cleaned === tab.content) {
    toasts.info(t('toast.noAi'));
    return;
  }
  tabs.setContent(tab.id, cleaned);
  toasts.success(t('toast.aiCleaned'));
}

/**
 * Toolbar entry for v2.0 F4. Mirrors the Cmd+J keyboard binding —
 * builders the same `solomd:ai-rewrite-open` event off the active editor's
 * selection so both routes funnel into AIRewriteOverlay.
 */
function onAIRewrite(ev?: Event) {
  const detail = (ev as CustomEvent | undefined)?.detail as { commandId?: string } | undefined;
  if (!tabs.activeTab) {
    toasts.warning(t('toast.noActiveDoc'));
    return;
  }
  if (!settings.aiEnabled) {
    toasts.info(t('toast.enableAiFirst'));
    // AI settings live under the `integrations` category in
    // SettingsPanel; pass section via event detail so the panel jumps
    // there directly instead of opening at the default `basics` tab.
    window.dispatchEvent(
      new CustomEvent('solomd:open-settings', { detail: { section: 'integrations' } }),
    );
    return;
  }
  // Read selection from the focused CodeMirror view. We REFUSE to fall back
  // to the whole document — silently translating the entire file is almost
  // never what the user wants, and the overlay's accept path replaces using
  // the editor's current selection anyway, so a "whole doc" toolbar fire
  // would either replace the whole doc on accept (data loss surprise) or
  // splice the translation at the cursor (also surprising). Force explicit
  // selection.
  //
  // #95 fix: don't require .cm-focused. The user's complaint was that
  // after closing the rewrite overlay and clicking the toolbar button
  // again, "Select some text first" fired even though the selection
  // box was clearly still visible. The overlay's close path returns
  // focus to the editor on the next tick, so by the time the button
  // click event reaches this handler the .cm-focused class is briefly
  // absent — but the DOM Selection is unchanged. Accept any .cm-editor
  // on the page; the selection check below is what matters.
  // Read the selection from CodeMirror's state — NOT window.getSelection().
  // On Windows WebView2 the DOM Selection comes back empty for the CM editor
  // (its drawSelection-managed selection isn't exposed via getSelection), so
  // the old read made AI rewrite wrongly report "Select some text first" even
  // with text selected. CM state is the source of truth and matches the ⌘J
  // path (cm-ai-rewrite.ts dispatchOpen). Also lets us pass the real from/to
  // instead of 0/0.
  const editors = [
    document.querySelector<HTMLElement>('.cm-editor.cm-focused'),
    ...Array.from(document.querySelectorAll<HTMLElement>('.cm-editor')),
  ].filter((e): e is HTMLElement => e != null);
  let picked: { selection: string; from: number; to: number } | null = null;
  for (const el of editors) {
    const view = EditorView.findFromDOM(el);
    if (!view) continue;
    const main = view.state.selection.main;
    if (main.empty) continue;
    const text = view.state.sliceDoc(main.from, main.to);
    if (text.trim()) {
      picked = { selection: text, from: main.from, to: main.to };
      break;
    }
  }
  // #126 — Windows has NO CodeMirror view since the 4.6.4 plain-editor swap,
  // so the scan above finds nothing there; ask the plain editor's selection
  // registry before giving up (textareas keep selectionStart/End on blur).
  if (!picked) {
    picked = getPlainSelection();
  }
  if (!picked) {
    const jChord = shortcutLabel('editor.aiRewrite', settings.keybindings, usesCommandKey()) || '—';
    toasts.info(t('toast.selectTextForAi', { chord: jChord }));
    return;
  }
  // #884 — submenu / context-menu picks carry the command id they chose; the
  // overlay starts presets immediately and prefills quick commands.
  const openDetail: Record<string, unknown> = { ...picked };
  const parsed = detail?.commandId ? parseAiRewriteCommandId(detail.commandId) : null;
  if (parsed?.kind === 'preset') {
    openDetail.actionId = parsed.actionId;
  } else if (parsed?.kind === 'shortcut') {
    const shortcut = (settings.aiRewriteShortcuts || []).find((s) => s.id === parsed.shortcutId);
    // The command was removed between rendering the submenu and clicking it.
    if (!shortcut) return;
    openDetail.actionId = 'custom';
    openDetail.prompt = shortcut.prompt;
    openDetail.autoStart = true;
  } else if (parsed?.kind === 'custom') {
    openDetail.actionId = 'custom';
  }
  window.dispatchEvent(
    new CustomEvent('solomd:ai-rewrite-open', { detail: openDetail }),
  );
}

async function onOpenExternal() {
  const path = tabs.activeTab?.filePath;
  if (!path) {
    toasts.warning(t('toast.openExternalNoFile'));
    return;
  }
  // iOS: tauri-plugin-opener calls UIApplication.shared.open(URL:) which
  // doesn't handle `file://` URLs, so a deep-linked Files-app source never
  // opens. Route through the Web Share API
  // instead — iOS 15+ WKWebView surfaces the standard iOS share sheet
  // (AirDrop / Messages / Mail / Files / iCloud) for File payloads.
  if (isIOS()) {
    const tab = tabs.activeTab;
    const fileName = path.split(/[\\/]/).pop() ?? 'note.md';
    const content = tab?.content ?? '';
    try {
      if (navigator.share && typeof File === 'function') {
        const mime = fileName.endsWith('.md') || fileName.endsWith('.markdown')
          ? 'text/markdown'
          : 'text/plain';
        const file = new File([content], fileName, { type: mime });
        const data: ShareData = { title: fileName, files: [file] };
        // Must call `canShare` as a method on `navigator` — destructuring
        // the reference drops `this`, and WebKit throws:
        //   "Can only call Navigator.canShare on instances of Navigator".
        const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
        if (!nav.canShare || nav.canShare(data)) {
          await navigator.share(data);
          return;
        }
      }
      if (navigator.share) {
        await navigator.share({ title: fileName, text: content });
        return;
      }
    } catch (e) {
      // AbortError = user cancelled the share sheet; not an error.
      const name = (e as { name?: string }).name;
      if (name === 'AbortError') return;
      toasts.warning(t('toast.shareFailed', { error: String(e) }));
      return;
    }
    toasts.info(t('toast.shareUnsupported'));
    return;
  }
  try {
    await openPath(path);
  } catch (e) {
    toasts.warning(`Failed: ${e}`);
  }
}

const exportOpen = ref(false);
const moreOpen = ref(false);
const viewModeOpen = ref(false);
const narrowTabsOpen = ref(false);
const pomoOpen = ref(false);

const exportBtnRef = ref<HTMLElement | null>(null);
const moreBtnRef = ref<HTMLElement | null>(null);
const viewModeBtnRef = ref<HTMLElement | null>(null);
const narrowTabsBtnRef = ref<HTMLElement | null>(null);

/**
 * The More menu holds everything the 4.x strip carried that the header no
 * longer shows. Three groups open as pages inside the same menu (a back row
 * at the top) rather than as flyouts: a flyout off a menu anchored at the
 * window's right edge would have to open leftwards over the menu itself.
 */
type MorePage = 'root' | 'insert' | 'recent' | 'ai';
const morePage = ref<MorePage>('root');
function goMorePage(p: MorePage) {
  morePage.value = p;
  void focusMenuItem('first');
}

/** AI rewrite exists in this build and is switched on — otherwise the AI
 *  control is just "clean AI artifacts" (see the template). */
const aiRewriteAvailable = computed(() => !IS_APP_STORE_BUILD && settings.aiEnabled);

type ViewModeId = 'edit' | 'split' | 'liveEdit' | 'preview' | 'reading' | 'mindmap';
/** The header's segmented switch: the modes people move between while writing
 *  (split = source left, preview right; mindmap = whole-note mindmap for
 *  Markdown). Reading stays in the View menu and the palette. */
const segModes = computed<Array<{ mode: ViewModeId; label: string }>>(() => {
  const base: Array<{ mode: ViewModeId; label: string }> = [
    { mode: 'liveEdit', label: 'header.segLive' },
    { mode: 'edit', label: 'header.segSource' },
    { mode: 'split', label: 'header.segSplit' },
    { mode: 'preview', label: 'header.segPreview' },
  ];
  if (isMarkdown.value) {
    base.push({ mode: 'mindmap', label: 'header.segMindmap' });
  }
  return base;
});
const segIndex = computed(() => segModes.value.findIndex((m) => m.mode === settings.viewMode));
const activeViewModeLabel = computed(() => {
  const cur = segModes.value.find((m) => m.mode === settings.viewMode);
  return t(cur?.label ?? 'header.segLive');
});
function pickCompactViewMode(mode: ViewModeId) {
  pickViewMode(mode);
  closeAllDropdowns();
}
function selectNarrowTab(id: string) {
  tabs.activate(id);
  closeAllDropdowns();
}
const isNonEditorMode = computed(
  () => settings.viewMode === 'preview' || settings.viewMode === 'mindmap',
);
// #788 — External macOS Magic Trackpad tap-to-click can jitter a few pixels on
// finger lift inside WKWebView, causing WebKit to drop the synthetic `click`
// event even though `pointerdown` + `pointerup` fired on the same control.
// Track compact tap gestures and activate on `pointerup` while deduplicating
// against the native `click` event.
let tapPress: { key: string; x: number; y: number } | null = null;
let lastTapHandledKey = '';
let lastTapHandledAt = 0;
function onTapControlDown(key: string, e: PointerEvent) {
  if (e.button !== 0) return;
  tapPress = { key, x: e.clientX, y: e.clientY };
}
function onTapControlUp(key: string, e: PointerEvent, run: () => void) {
  if (!tapPress || tapPress.key !== key) return;
  const dist = Math.hypot(e.clientX - tapPress.x, e.clientY - tapPress.y);
  tapPress = null;
  if (dist > 12) return;
  lastTapHandledKey = key;
  lastTapHandledAt = Date.now();
  run();
}
function consumeTapDedup(key: string): boolean {
  if (lastTapHandledKey === key && Date.now() - lastTapHandledAt < 350) {
    lastTapHandledKey = '';
    return true;
  }
  return false;
}
function pickViewMode(mode: ViewModeId) {
  closeAllDropdowns();
  settings.setViewMode(mode);
  track('view_mode', { mode });
}
function onSegClick(mode: ViewModeId) {
  if (consumeTapDedup(`seg:${mode}`)) return;
  pickViewMode(mode);
}

const formatItems: Array<{ kind: string; label: string; action: string }> = [
  'bold', 'italic', 'underline', 'strike', 'highlight', 'superscript', 'subscript', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'task',
].map((kind) => ({ kind, label: `cmd.fmt.${kind}`, action: `fmt.${kind}` }));
const menuPos = ref<{ top: number; left?: number; right?: number } | null>(null);
const floatStyle = computed<Record<string, string | number> | undefined>(() => {
  if (!menuPos.value) return undefined;
  const s: Record<string, string | number> = {
    position: 'fixed',
    top: `${menuPos.value.top}px`,
    zIndex: 1000,
    // #320 — as tall as the window allows, not a fixed 360px: the View menu
    // is ~19 rows and scrolled even on a 1080p screen, turning "click, move,
    // click" into "click, scroll, move, click". It still scrolls when the
    // window really is too short.
    maxHeight: `calc(100vh - ${menuPos.value.top}px - 8px)`,
    // Never wider than the window (see keepMenuOnScreen).
    maxWidth: 'calc(100vw - 16px)',
  };
  if (menuPos.value.left !== undefined) s.left = `${menuPos.value.left}px`;
  // `.dropdown__menu` carries `left: 0` from its stylesheet; a right-anchored
  // menu must clear it or it stretches across the whole window.
  if (menuPos.value.right !== undefined) { s.right = `${menuPos.value.right}px`; s.left = 'auto'; }
  return s;
});
function positionMenuFromButton(btn: HTMLElement | null, align: 'left' | 'right' = 'left') {
  if (!btn) { menuPos.value = null; return; }
  const rect = btn.getBoundingClientRect();
  if (align === 'right') {
    menuPos.value = { top: rect.bottom + 6, right: Math.max(8, window.innerWidth - rect.right) };
  } else {
    menuPos.value = { top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 16) };
  }
}
/**
 * The menu is anchored to its button, so a wide menu under a button near the
 * edge of a narrow window ran off the screen: on a phone with a large display
 * size the View menu's ✓ marks and icons were cut off on the left. Once it has
 * rendered, measure it and pin it to whichever edge it crossed (watcher
 * below, after the open-flag and anchor changes have reached the DOM).
 */
function keepMenuOnScreen() {
  const pos = menuPos.value;
  const el = document.querySelector<HTMLElement>('.dropdown__menu[data-tb-menu], .menubar__menu');
  if (!pos || !el) return;
  const r = el.getBoundingClientRect();
  const margin = 8;
  if (r.left < margin) menuPos.value = { top: pos.top, left: margin };
  else if (r.right > window.innerWidth - margin) menuPos.value = { top: pos.top, right: margin };
}

// #774 — Unique per-instance token so the two Windows Toolbar mounts
// (`variant="titlebar"` menubar and `variant="header"` More/Export dropdowns) close
// each other's open menus instead of overlapping on screen.
const toolbarInstanceId = `toolbar-${props.variant}-${Math.random().toString(36).slice(2, 8)}`;

// Pomodoro popover, opened from the palette. Anchored under the right end of
// the bar (the popover itself is `position:absolute; left:0` in its anchor).
const pomoAnchorStyle = ref<Record<string, string | number>>({});
function openPomodoro() {
  closeAllDropdowns();
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: toolbarInstanceId } }));
  const r = toolbarRef.value?.getBoundingClientRect();
  const top = r && r.height > 0 ? r.bottom + 4 : 44;
  pomoAnchorStyle.value = {
    position: 'fixed',
    top: `${top}px`,
    right: '12px',
    width: '260px',
    height: '0',
    zIndex: 1000,
  };
  pomoOpen.value = true;
}

/** #296 — formatting from the Insert menu runs the same toggle the shortcut
 *  does, so it wraps the selection instead of dropping a template beside it. */
function dispatchFormat(kind: string) {
  window.dispatchEvent(new CustomEvent('solomd:format-markdown', { detail: { kind } }));
  closeAllDropdowns();
}
// A phone has no keyboard to press them with — the hints are just clutter.
function chord(actionId: string): string {
  if (isNarrow.value) return '';
  return shortcutLabel(actionId, settings.keybindings, macChord) || '';
}

function dispatchInsert(snippet: string) {
  window.dispatchEvent(
    new CustomEvent('solomd:insert-markdown', {
      detail: { snippet, paneId: tiles.focusedPaneId },
    })
  );
  closeAllDropdowns();
}

async function pickAndInsertImage() {
  closeAllDropdowns();
  const sel = await openFileDialog({
    multiple: false,
    defaultPath: await files.filePickerStartDir(),
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tiff'] },
    ],
  });
  if (typeof sel !== 'string') return;
  window.dispatchEvent(
    new CustomEvent('solomd:insert-image-path', {
      detail: { path: sel, paneId: tiles.focusedPaneId },
    }),
  );
}

// Insert an image by external URL (网络图片) — opens the dialog mounted in App.vue.
function openImageUrlDialog() {
  closeAllDropdowns();
  window.dispatchEvent(new CustomEvent('solomd:open-image-url-dialog'));
}

function openDrawingDialog() {
  closeAllDropdowns();
  window.dispatchEvent(new CustomEvent('solomd:open-drawing-dialog'));
}

function openInsertTableDialog() {
  closeAllDropdowns();
  window.dispatchEvent(new CustomEvent('solomd:open-insert-table-dialog'));
}

function shortPath(p: string) {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

// Close any open dropdown when user clicks outside.
// More reliable than @blur which doesn't fire consistently across browsers.
function closeAllDropdowns() {
  exportOpen.value = false;
  moreOpen.value = false;
  viewModeOpen.value = false;
  narrowTabsOpen.value = false;
  morePage.value = 'root';
  pomoOpen.value = false;
  menubarOpen.value = null;
}

/** Run a More-menu action and close the menu. */
function act(fn: () => unknown) {
  closeAllDropdowns();
  void fn();
}
function onDropdownMenuClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement | null)?.closest('button.dropdown__item');
  if (btn) {
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  }
}
function toggleThemeFromMenu() {
  closeAllDropdowns();
  settings.toggleTheme();
  track('theme_changed', { theme: settings.theme });
}

// ── Windows unified title bar: in-app menubar ────────────────────────────────
// Replaces the native Windows menu bar (removed together with the window
// decorations). bug/C1: the tree is lib/app-menu.ts — the same one runner.rs
// builds the native macOS / Linux menu from — so the two menu bars show the
// same seven menus, and every chord is the binding in effect right now.
// App.vue's `dispatchMenuAction` runs the ids for both. Rendered only when
// `winTitleBar`.
const appMenu = useAppMenu();
const menubarTree = computed<TopMenu[]>(() => appMenu.menuFor('windows'));
type MenubarName = string;
const menubarOpen = ref<MenubarName | null>(null);
function toggleMenubar(name: MenubarName, e: MouseEvent) {
  const wasOpen = menubarOpen.value === name;
  closeAllDropdowns();
  if (wasOpen) return;
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: toolbarInstanceId } }));
  positionMenuFromButton(e.currentTarget as HTMLElement);
  menubarOpen.value = name;
}
// Native menubar behavior: once a menu is open, hovering a sibling switches.
function menubarHover(name: MenubarName, e: MouseEvent) {
  if (menubarOpen.value && menubarOpen.value !== name) {
    positionMenuFromButton(e.currentTarget as HTMLElement);
    menubarOpen.value = name;
  }
}
function menuAction(node: MenuNode) {
  if (node.type !== 'item' || node.enabled === false) return;
  menubarOpen.value = null;
  // Same dispatch surface the native menus use (App.vue listens for both this
  // DOM event and the Tauri `solomd://menu` event).
  window.dispatchEvent(new CustomEvent('solomd:menu-action', { detail: node.id }));
}
/** The chord shown beside an item — read at render time from the bindings. */
function menuShortcut(node: MenuNode): string {
  if (isNarrow.value) return '';
  return node.type === 'item' ? itemShortcut(node, { overrides: settings.keybindings, macKeys: macChord }) : '';
}
const menubarItems = computed<MenuNode[]>(
  () => menubarTree.value.find((m) => m.id === menubarOpen.value)?.items ?? [],
);

// The open submenu, placed beside its row. A separate fixed layer rather than
// a child of the menu: the menu scrolls (max-height), which would clip it.
const menubarSub = ref<{ key: string; top: number; left: number } | null>(null);
const SUBMENU_WIDTH = 240;
function openMenubarSubAt(key: string, r: { right: number; left: number; top: number }) {
  cancelMenubarSubClose();
  // Open to the right; flip left when the window has no room there.
  const left = r.right + SUBMENU_WIDTH > window.innerWidth - 8 ? r.left - SUBMENU_WIDTH : r.right - 2;
  menubarSub.value = { key, top: r.top - 4, left: Math.max(8, left) };
  // Like a native menu: a submenu that would run off the bottom of the window
  // slides up until it fits (it only scrolls when taller than the window).
  void nextTick(() => {
    const el = menubarSubEl.value;
    const sub = menubarSub.value;
    if (!el || !sub || sub.key !== key) return;
    const fitTop = Math.max(8, window.innerHeight - 8 - el.scrollHeight);
    if (fitTop < sub.top) menubarSub.value = { ...sub, top: fitTop };
  });
}
function openMenubarSub(key: string, e: MouseEvent) {
  openMenubarSubAt(key, (e.currentTarget as HTMLElement).getBoundingClientRect());
}
// #884 — access keys: with a menubar menu open, pressing a item's mnemonic
// letter ((R) / (S) / … / (1)–(9)) runs it, matching the native menu bar.
function onMenubarAccessKey(e: KeyboardEvent) {
  if (!menubarOpen.value) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
    return;
  }
  const key = e.key.toUpperCase();
  const matches = (n: MenuNode) =>
    (n.type === 'item' || n.type === 'submenu') && !!n.mnemonic && n.mnemonic.toUpperCase() === key;
  const subItems = menubarSubItems.value;
  if (subItems) {
    const hit = subItems.find((n) => matches(n) && (n.type !== 'item' || n.enabled !== false));
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      menuAction(hit);
      return;
    }
  }
  const entry = menubarItems.value.find(matches);
  if (!entry) return;
  e.preventDefault();
  e.stopPropagation();
  if (entry.type === 'item') {
    menuAction(entry);
    return;
  }
  if (entry.type !== 'submenu') return;
  const btn = document.querySelector<HTMLElement>(
    `.menubar__menu [data-sub="${CSS.escape(entry.id)}"]`,
  );
  if (btn) openMenubarSubAt(entry.id, btn.getBoundingClientRect());
}
const menubarSubEl = ref<HTMLElement | null>(null);
// Moving diagonally from the row to the submenu crosses the rows below it;
// closing on the first of those would make the submenu impossible to reach.
let menubarSubTimer = 0;
function closeMenubarSubSoon() {
  if (!menubarSub.value || menubarSubTimer) return;
  menubarSubTimer = window.setTimeout(() => {
    menubarSubTimer = 0;
    menubarSub.value = null;
  }, 300);
}
function cancelMenubarSubClose() {
  clearTimeout(menubarSubTimer);
  menubarSubTimer = 0;
}
const menubarSubItems = computed<MenuNode[] | null>(() => {
  const sub = menubarSub.value;
  if (!sub || !menubarOpen.value) return null;
  const entry = menubarItems.value.find((e) => e.type === 'submenu' && e.id === sub.key);
  return entry && entry.type === 'submenu' ? entry.items : null;
});
const menubarSubStyle = computed(() => {
  const sub = menubarSub.value;
  if (!sub) return undefined;
  return {
    position: 'fixed' as const,
    top: `${sub.top}px`,
    left: `${sub.left}px`,
    minWidth: `${SUBMENU_WIDTH}px`,
    zIndex: 1001,
    maxHeight: `calc(100vh - ${sub.top}px - 8px)`,
  };
});
watch(menubarOpen, () => {
  cancelMenubarSubClose();
  menubarSub.value = null;
});

// Root element — used by onScrollAnywhere to tell "a scroll that moves the
// menu anchors" from pane scrolls.
const toolbarRef = ref<HTMLElement | null>(null);

// ── Windows caption buttons (min / max / close) ─────────────────────────────
const isMaximized = ref(false);
const maxBtnHover = ref(false);
const maxBtnRef = ref<HTMLElement | null>(null);
let unlistenWinChrome: UnlistenFn[] = [];
function winMinimize() {
  if (hasTauriShell) void getCurrentWindow().minimize();
}
function winToggleMax() {
  // Fallback path only: on the real Windows main window the Rust subclass
  // claims this button as HTMAXBUTTON, so clicks never reach the DOM (Windows
  // maximizes natively and shows Snap Layouts on hover). This handler covers
  // auxiliary windows and the dev preview.
  if (hasTauriShell) void getCurrentWindow().toggleMaximize();
}
function winClose() {
  // Routes through Tauri's close-requested flow → unsaved-tabs confirm.
  // #910 — If Tauri window.close IPC rejects in a degraded multi-window state,
  // fall back to force_close_window / window.close instead of silently no-oping.
  if (hasTauriShell) {
    void getCurrentWindow()
      .close()
      .catch(() => invoke('force_close_window').catch(() => window.close()));
  } else {
    window.close();
  }
}
async function refreshMaximized() {
  if (!hasTauriShell) return;
  try {
    isMaximized.value = await getCurrentWindow().isMaximized();
  } catch {
    /* not fatal */
  }
}
// Report the maximize button's rect so the Rust WM_NCHITTEST subclass can
// answer HTMAXBUTTON there (Snap Layouts). Main window only; CSS px + the
// devicePixelRatio (which folds in webview zoom) → physical px in Rust.
let rectRaf = 0;
function reportMaxBtnRect() {
  if (!isTitlebar.value || !winTitleBar || !hasTauriShell || !isWindowsDesktop()) return;
  if (getCurrentWindow().label !== 'main') return;
  cancelAnimationFrame(rectRaf);
  rectRaf = requestAnimationFrame(() => {
    const scale = window.devicePixelRatio || 1;
    const r = maxBtnRef.value?.getBoundingClientRect();
    void invoke('set_max_button_rect', r && r.width > 0
      ? { x: r.left, y: r.top, w: r.width, h: r.height, scale }
      : { x: 0, y: 0, w: 0, h: 0, scale });
  });
}
onMounted(async () => {
  if (!isTitlebar.value || !winTitleBar || !hasTauriShell) return;
  await refreshMaximized();
  reportMaxBtnRect();
  window.addEventListener('resize', reportMaxBtnRect);
  try {
    unlistenWinChrome.push(
      await getCurrentWindow().onResized(() => {
        void refreshMaximized();
        reportMaxBtnRect();
      }),
    );
    unlistenWinChrome.push(
      await listen<boolean>('solomd://maxbtn-hover', (e) => {
        maxBtnHover.value = !!e.payload;
      }),
    );
  } catch {
    /* browser dev preview — no Tauri events */
  }
});
watch(
  () => [
    mergedMenuTabBar.value,
    mergedHeaderActive.value,
    settings.hideMenuBar,
    settings.toolbarItems,
  ],
  () => {
    if (isTitlebar.value && winTitleBar) {
      void nextTick(reportMaxBtnRect);
    }
  },
);
onBeforeUnmount(() => {
  if (!isTitlebar.value || !winTitleBar) return;
  window.removeEventListener('resize', reportMaxBtnRect);
  for (const un of unlistenWinChrome) un();
  unlistenWinChrome = [];
  if (hasTauriShell && isWindowsDesktop()) {
    void invoke('set_max_button_rect', { x: 0, y: 0, w: 0, h: 0, scale: 1 });
  }
});
// Exclusive open: opening one dropdown closes others.
type DropdownName = 'export' | 'more' | 'viewMode' | 'narrowTabs';
// Both triggers sit at the right end of the header.
const dropdowns: Record<DropdownName, { open: typeof exportOpen; btn: typeof exportBtnRef; align: 'left' | 'right' }> = {
  export: { open: exportOpen, btn: exportBtnRef, align: 'right' },
  more: { open: moreOpen, btn: moreBtnRef, align: 'right' },
  viewMode: { open: viewModeOpen, btn: viewModeBtnRef, align: 'right' },
  narrowTabs: { open: narrowTabsOpen, btn: narrowTabsBtnRef, align: 'right' },
};
/** The trigger of the menu that is open now, so Escape can hand focus back. */
let lastTrigger: HTMLElement | null = null;
let dropdownOpenedAt = 0;
const DROPDOWN_OPEN_GUARD_MS = 140;
function toggleDropdown(name: DropdownName, e?: MouseEvent) {
  const d = dropdowns[name];
  const wasOpen = d.open.value;
  closeAllDropdowns();
  if (wasOpen) return;
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: toolbarInstanceId } }));
  positionMenuFromButton(d.btn.value, d.align);
  d.open.value = true;
  dropdownOpenedAt = Date.now();
  lastTrigger = d.btn.value;
  // `detail === 0` — the click came from Enter/Space on the focused trigger,
  // not a mouse: move focus into the menu so the arrow keys work.
  if (e && e.detail === 0) void focusMenuItem('first');
}
function onDropdownTriggerClick(name: DropdownName, e: MouseEvent) {
  if (consumeTapDedup(`dd:${name}`)) return;
  toggleDropdown(name, e);
}
function onBackdropDismiss() {
  // #788 — Ignore trailing tap-to-click pointer/click events fired within
  // 140ms of opening so the teleported backdrop never slams a fresh menu shut.
  if (Date.now() - dropdownOpenedAt < DROPDOWN_OPEN_GUARD_MS) return;
  closeAllDropdowns();
}
function openByKey(name: DropdownName) {
  if (!dropdowns[name].open.value) toggleDropdown(name);
  void focusMenuItem('first');
}
const anyToolbarMenuOpen = computed(
  () =>
    exportOpen.value ||
    moreOpen.value ||
    viewModeOpen.value ||
    narrowTabsOpen.value ||
    pomoOpen.value ||
    Boolean(menubarOpen.value),
);
let menuHistoryDepth = 0;
let menuHistoryPopping = false;
let externalMenuPopBackIgnore = 0;
watch(anyToolbarMenuOpen, (v, old) => {
  window.dispatchEvent(new CustomEvent('solomd:toolbar-menu-state', { detail: v }));
  if (v && !old) {
    history.pushState({ solomdMenu: toolbarInstanceId }, '');
    menuHistoryDepth++;
  } else if (!v && old && menuHistoryDepth > 0 && !menuHistoryPopping) {
    menuHistoryDepth--;
    // #774 — Only pop history when THIS toolbar instance still owns the top
    // history entry. Switching directly from `文件` (titlebar) to `...` (header)
    // leaves the other toolbar's entry on top; calling `history.back()` there
    // would fire a popstate that immediately slams the newly opened menu shut.
    if (history.state?.solomdMenu === toolbarInstanceId) {
      menuHistoryPopping = true;
      window.dispatchEvent(
        new CustomEvent('solomd:menu-history-back', { detail: { source: toolbarInstanceId } }),
      );
      history.back();
    }
  }
});
function onSiblingMenuHistoryBack(e: Event) {
  const src = (e as CustomEvent<{ source?: string }>).detail?.source;
  if (src && src !== toolbarInstanceId) {
    externalMenuPopBackIgnore++;
  }
}
function onMenuPopState() {
  if (menuHistoryPopping) {
    menuHistoryPopping = false;
    return;
  }
  if (externalMenuPopBackIgnore > 0) {
    externalMenuPopBackIgnore--;
    return;
  }
  if (menuHistoryDepth > 0) {
    menuHistoryDepth--;
    closeAllDropdowns();
  }
}
watch(
  () => [menuPos.value, anyToolbarMenuOpen.value, menubarOpen.value],
  () => {
    if (anyToolbarMenuOpen.value || menubarOpen.value) keepMenuOnScreen();
  },
  { flush: 'post' },
);

// ── Keyboard access for the toolbar menus ────────────────────────────────────
// Items act on `mousedown.prevent` so a mouse click never steals focus (and
// the selection) from the editor — Insert and AI rewrite depend on it. The
// keyboard path reuses that exact handler by synthesising the mousedown, so
// there is one action per item, not a click and a mousedown to keep in step.
const MENU_ITEM_SEL = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
async function focusMenuItem(which: 'first' | 'last') {
  await nextTick();
  const menu = document.querySelector<HTMLElement>('.dropdown__menu[data-tb-menu]');
  const items = Array.from(menu?.querySelectorAll<HTMLElement>(MENU_ITEM_SEL) ?? []);
  const el = which === 'first' ? items[0] : items[items.length - 1];
  el?.focus();
}
function onMenuKeydown(e: KeyboardEvent) {
  const menu = e.currentTarget as HTMLElement;
  const items = Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SEL));
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement as HTMLElement);
  const move = (i: number) => items[(i + items.length) % items.length].focus();
  switch (e.key) {
    case 'ArrowDown': e.preventDefault(); move(idx < 0 ? 0 : idx + 1); break;
    case 'ArrowUp': e.preventDefault(); move(idx < 0 ? items.length - 1 : idx - 1); break;
    case 'Home': e.preventDefault(); move(0); break;
    case 'End': e.preventDefault(); move(items.length - 1); break;
    case 'Enter':
    case ' ': {
      if (idx < 0) return;
      e.preventDefault();
      const trigger = lastTrigger;
      items[idx].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      // An action that opened a dialog took focus itself; otherwise don't
      // strand focus on <body> where the removed menu was.
      void nextTick(() => {
        if (!document.activeElement || document.activeElement === document.body) trigger?.focus();
      });
      break;
    }
    case 'Tab':
      closeAllDropdowns();
      break;
  }
}
// Escape closes whichever toolbar menu is open and returns focus to its
// trigger. Capture phase, so the editor or a global handler doesn't also act
// on an Escape that was only meant to dismiss the menu.
function onEscapeKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  if (!anyToolbarMenuOpen.value && !menubarOpen.value) return;
  e.preventDefault();
  e.stopPropagation();
  const trigger = anyToolbarMenuOpen.value ? lastTrigger : null;
  closeAllDropdowns();
  trigger?.focus();
}
function onOpenPomodoroEvent() {
  openPomodoro();
}
function onDocClick(e: MouseEvent) {
  // #788 — Guard freshly opened dropdowns from trailing synthetic events on
  // external Magic Trackpad tap-to-click.
  if (Date.now() - dropdownOpenedAt < DROPDOWN_OPEN_GUARD_MS) return;
  // Menus are teleported to <body>, so `.closest('.dropdown')` from a menu
  // item won't reach the original `.dropdown` wrapper — also check for the
  // menu's own marker class and the Windows `.menubar` triggers.
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.closest('.dropdown') || target.closest('.dropdown__menu') || target.closest('.menubar'))
  ) {
    return;
  }
  closeAllDropdowns();
}
function onViewportChange() {
  // Teleported menus position from the button's getBoundingClientRect at
  // open time; on resize / scroll those coords go stale.
  closeAllDropdowns();
}
function onScrollAnywhere(e: Event) {
  if (Date.now() - dropdownOpenedAt < DROPDOWN_OPEN_GUARD_MS) return;
  // #221(3) — only a scroll that can actually move the anchor buttons (the
  // toolbar's own horizontal overflow scroll (#134), or a document-level
  // scroll) invalidates the teleported menu's position. The capture-phase
  // listener also sees editor/preview pane scrolls, and wheel-scrolling under
  // an open View menu was closing it — native menus don't do that.
  const t = e.target as Node | null;
  if (t && t !== document && toolbarRef.value && !toolbarRef.value.contains(t)) return;
  closeAllDropdowns();
}
function onGlobalCloseMenus(e: Event) {
  const except = (e as CustomEvent<{ except?: string }>).detail?.except;
  if (except !== toolbarInstanceId) closeAllDropdowns();
}
onMounted(() => {
  document.addEventListener('click', onDocClick, true);
  // #741 — Also close open main/dropdown menus on any left or right mousedown
  // or contextmenu outside the menu so right-clicking closes the main menu first.
  document.addEventListener('mousedown', onDocClick, true);
  document.addEventListener('contextmenu', onDocClick, true);
  document.addEventListener('keydown', onEscapeKey, true);
  document.addEventListener('keydown', onMenubarAccessKey, true);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onScrollAnywhere, true);
  window.addEventListener('popstate', onMenuPopState);
  window.addEventListener('solomd:menu-history-back', onSiblingMenuHistoryBack);
  // Android Back on the phone shell (App.vue) closes an open menu too.
  window.addEventListener('solomd:close-menus', onGlobalCloseMenus);
  // Two Toolbars exist on Windows; only the header answers these.
  if (isTitlebar.value) return;
  window.addEventListener('solomd:open-pomodoro', onOpenPomodoroEvent);
  window.addEventListener('solomd:toolbar-ai-rewrite', onAIRewrite);
  window.addEventListener('solomd:open-toolbar-customize', onOpenCustomizeEvent);
});
onBeforeUnmount(() => {
  window.removeEventListener('popstate', onMenuPopState);
  window.removeEventListener('solomd:menu-history-back', onSiblingMenuHistoryBack);
  window.removeEventListener('solomd:close-menus', onGlobalCloseMenus);
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('mousedown', onDocClick, true);
  document.removeEventListener('contextmenu', onDocClick, true);
  document.removeEventListener('keydown', onEscapeKey, true);
  document.removeEventListener('keydown', onMenubarAccessKey, true);
  window.removeEventListener('resize', onViewportChange);
  window.removeEventListener('scroll', onScrollAnywhere, true);
  window.removeEventListener('solomd:open-pomodoro', onOpenPomodoroEvent);
  window.removeEventListener('solomd:toolbar-ai-rewrite', onAIRewrite);
  window.removeEventListener('solomd:open-toolbar-customize', onOpenCustomizeEvent);
});
</script>

<template>
  <!-- ── Windows: the frameless title bar ─────────────────────────────── -->
  <div
    v-if="isTitlebar"
    ref="toolbarRef"
    class="toolbar toolbar--titlebar"
    :class="{ 'toolbar--titlebar-merged': mergedMenuTabBar }"
    @mousedown.capture="onTitleBarMouseDown"
    @dblclick="onTitleBarDblClick"
  >
    <span class="titlebar__icon" aria-hidden="true"><BrandMark :size="18" /></span>
    <button
      v-if="mergedHeaderActive && !settings.showFileTree"
      class="icon-btn titlebar__sidebar-btn"
      type="button"
      data-no-drag
      @click="settings.toggleFileTree"
      :title="tip('header.showSidebar', 'view.toggleFileTree')"
      :aria-label="t('header.showSidebar')"
    >
      <Icon name="sidebar" :size="15" />
    </button>
    <nav v-if="!settings.hideMenuBar && !isNarrow" class="menubar" data-no-drag :aria-label="t('menubar.file')">
      <button
        v-for="m in menubarTree"
        :key="m.id"
        class="menubar__btn"
        :class="{ active: menubarOpen === m.id }"
        :data-menu="m.id"
        @mousedown.prevent
        @click="toggleMenubar(m.id, $event)"
        @mouseenter="menubarHover(m.id, $event)"
      >{{ m.label }}</button>
      <Teleport to="body">
        <div v-if="menubarOpen" class="dropdown__menu menubar__menu" :data-menu-open="menubarOpen" :style="floatStyle">
          <template v-for="(entry, i) in menubarItems" :key="i">
            <div v-if="entry.type === 'sep'" class="dropdown__sep"></div>
            <button
              v-else-if="entry.type === 'submenu'"
              class="dropdown__item dropdown__item--single dropdown__item--sub"
              :class="{ active: menubarSub?.key === entry.id }"
              :data-sub="entry.id"
              @mouseenter="openMenubarSub(entry.id, $event)"
              @mousedown.prevent="openMenubarSub(entry.id, $event)"
            >
              <span class="dropdown__check"></span>
              <span class="dropdown__name">{{ entry.label }}</span>
              <span v-if="entry.mnemonic" class="dropdown__mnemonic">({{ entry.mnemonic }})</span>
              <span class="dropdown__shortcut"><Icon name="chevron-right" :size="12" /></span>
            </button>
            <button
              v-else-if="entry.type === 'item'"
              class="dropdown__item dropdown__item--single"
              :class="{ 'dropdown__item--disabled': entry.enabled === false }"
              :data-id="entry.id"
              :disabled="entry.enabled === false"
              @mouseenter="closeMenubarSubSoon"
              @mousedown.prevent="menuAction(entry)"
            >
              <span class="dropdown__check">{{ entry.checked ? '✓' : '' }}</span>
              <span class="dropdown__name">{{ entry.label }}</span>
              <span v-if="entry.mnemonic" class="dropdown__mnemonic">({{ entry.mnemonic }})</span>
              <span v-if="menuShortcut(entry)" class="dropdown__shortcut">{{ menuShortcut(entry) }}</span>
            </button>
          </template>
        </div>
        <div
          v-if="menubarOpen && menubarSubItems"
          ref="menubarSubEl"
          class="dropdown__menu dropdown__menu--sub"
          :style="menubarSubStyle"
          @mouseenter="cancelMenubarSubClose"
        >
          <template v-for="(entry, i) in menubarSubItems" :key="i">
            <div v-if="entry.type === 'sep'" class="dropdown__sep"></div>
            <button
              v-else-if="entry.type === 'item'"
              class="dropdown__item dropdown__item--single"
              :class="{ 'dropdown__item--disabled': entry.enabled === false }"
              :data-id="entry.id"
              :disabled="entry.enabled === false"
              @mousedown.prevent="menuAction(entry)"
            >
              <span class="dropdown__check">{{ entry.checked ? '✓' : '' }}</span>
              <span class="dropdown__name">{{ entry.label }}</span>
              <span v-if="entry.mnemonic" class="dropdown__mnemonic">({{ entry.mnemonic }})</span>
              <span v-if="menuShortcut(entry)" class="dropdown__shortcut">{{ menuShortcut(entry) }}</span>
            </button>
          </template>
        </div>
      </Teleport>
    </nav>
    <!-- #975 — When `mergeMenuAndTabBar` is active on Windows, PaneHost teleports
         the single-pane tab strip directly into this slot so menubar, tabs, and
         controls share a single sleek titlebar row. Empty filler space inside
         the strip stays draggable (tabs/buttons are interactive). -->
    <div
      id="titlebar-tabs"
      class="titlebar__tabs"
      :class="{
        'titlebar__tabs--active': mergedMenuTabBar,
        'titlebar__tabs--with-divider': mergedMenuTabBar && !settings.hideMenuBar,
      }"
    ></div>
    <!-- #622 — Slot right after the menubar (or after merged tabs) where the
         header's toolbar docks when `toolbarInTitlebar` / `mergeMenuAndTabBar`
         is enabled on Windows. -->
    <div id="titlebar-toolbar-slot" class="titlebar__toolbar-slot" data-no-drag></div>
    <span v-if="!mergedMenuTabBar" class="titlebar__title" aria-hidden="true">{{ activeTabDisplayTitle ? `${activeTabDisplayTitle} — SoloMD` : 'SoloMD' }}</span>
    <div class="win-controls" data-no-drag>
      <button
        class="win-controls__btn"
        :class="{ 'win-controls__btn--pinned': settings.alwaysOnTop }"
        @click="settings.toggleAlwaysOnTop()"
        :title="t('menubar.alwaysOnTop')"
        :aria-pressed="settings.alwaysOnTop"
        tabindex="-1"
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
          <path
            d="M9.8 1.8l4.4 4.4-1.4 1.4-.9-.9-2.8 2.8.4 3.3-1.3 1.3-2.5-2.5-3.3 3.3-.9-.9 3.3-3.3-2.5-2.5 1.3-1.3 3.3.4 2.8-2.8-.9-.9 1.4-1.4z"
            :fill="settings.alwaysOnTop ? 'currentColor' : 'none'"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
        </svg>
      </button>
      <button class="win-controls__btn" @click="winMinimize" :title="t('menubar.minimize')" tabindex="-1">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5h10" stroke="currentColor" stroke-width="1" /></svg>
      </button>
      <button
        ref="maxBtnRef"
        class="win-controls__btn win-controls__btn--max"
        :class="{ 'is-hover': maxBtnHover }"
        @click="winToggleMax"
        :title="isMaximized ? t('menubar.restore') : t('menubar.maximize')"
        tabindex="-1"
      >
        <svg v-if="!isMaximized" width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1" /></svg>
        <svg v-else width="10" height="10" viewBox="0 0 10 10"><path d="M2.5 2.5V0.5h7v7h-2" fill="none" stroke="currentColor" stroke-width="1" /><rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1" /></svg>
      </button>
      <button class="win-controls__btn win-controls__btn--close" @click="winClose" :title="t('menubar.close')" tabindex="-1">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" stroke-width="1" /></svg>
      </button>
    </div>
  </div>

  <!-- ── The header row (every desktop platform; iPad too) ────────────── -->
  <div
    v-else
    ref="toolbarRef"
    class="toolbar"
    :class="{
      'toolbar--mac': macTitleBar,
      'toolbar--lead': !settings.showFileTree || isNarrow,
      'toolbar--minimal': settings.toolbarHidden,
      'toolbar--narrow': isNarrow,
      'toolbar--with-labels': settings.toolbarShowLabels && !isNarrow,
      'toolbar--merged-hidden': hideMergedHeader,
    }"
    @mousedown.capture="onTitleBarMouseDown"
    @dblclick="onTitleBarDblClick"
  >
    <template v-if="isNarrow">
      <button class="toolbar__back" type="button" @click="phone.show('home')">
        <Icon name="chevron-left" :size="22" />
        <span>{{ t('phone.notes') }}</span>
      </button>
      <span class="toolbar__phone-title">{{ phoneTitle }}</span>
      <div v-if="!isMobile() && tabs.tabs.length > 1" class="dropdown toolbar__narrow-tabs" data-no-drag>
        <button
          ref="narrowTabsBtnRef"
          type="button"
          class="seg-compact__btn"
          :class="{ active: narrowTabsOpen }"
          :aria-expanded="narrowTabsOpen"
          aria-haspopup="menu"
          :title="t('header.switchTabs')"
          :aria-label="t('header.switchTabs')"
          @pointerdown="onTapControlDown('dd:narrowTabs', $event)"
          @pointerup="onTapControlUp('dd:narrowTabs', $event, () => toggleDropdown('narrowTabs'))"
          @pointercancel="tapPress = null"
          @click="onDropdownTriggerClick('narrowTabs', $event)"
          @keydown.down.prevent="openByKey('narrowTabs')"
          @keydown.enter.prevent="openByKey('narrowTabs')"
          @keydown.space.prevent="openByKey('narrowTabs')"
        >
          <span>{{ tabs.tabs.length }}</span>
          <span class="seg-compact__caret" aria-hidden="true">▾</span>
        </button>
        <Teleport to="body">
          <div
            v-if="narrowTabsOpen"
            class="dropdown__backdrop"
            aria-hidden="true"
            @pointerdown.prevent="onBackdropDismiss"
            @click="onBackdropDismiss"
          />
          <div
            v-if="narrowTabsOpen"
            class="dropdown__menu"
            role="menu"
            data-tb-menu
            :style="floatStyle"
            @keydown="onMenuKeydown"
            @click="onDropdownMenuClick"
          >
            <button
              v-for="tb in tabs.tabs"
              :key="tb.id"
              class="dropdown__item dropdown__item--single"
              role="menuitemradio"
              :aria-checked="tb.id === tabs.activeId"
              :class="{ 'is-active': tb.id === tabs.activeId }"
              tabindex="-1"
              @mousedown.prevent="selectNarrowTab(tb.id)"
            >
              <span class="dropdown__check">{{ tb.id === tabs.activeId ? '✓' : '' }}</span>
              <span class="dropdown__name dropdown__tab-name">{{ displayTabTitle(tb, settings.tabTitleFromFirstLine) }}</span>
            </button>
          </div>
        </Teleport>
      </div>
    </template>
    <button
      v-else-if="!settings.showFileTree"
      class="icon-btn toolbar__sidebar-btn"
      @click="settings.toggleFileTree"
      :title="tip('header.showSidebar', 'view.toggleFileTree')"
      :aria-label="t('header.showSidebar')"
    >
      <Icon name="sidebar" />
    </button>

    <!-- A single pane's tab strip is teleported in here (PaneHost.vue); with
         a split (or when separateTabBarRow is enabled), each pane keeps its
         own strip and this stays an empty, draggable stretch of title bar. -->
    <div id="header-tabs" class="toolbar__tabs">
      <span
        v-if="settings.separateTabBarRow && tiles.root.type === 'leaf'"
        class="toolbar__doc-title"
      >{{ activeTabDisplayTitle }}</span>
    </div>

    <Teleport to="#titlebar-toolbar-slot" :disabled="!dockInTitlebar" defer>
      <div
        v-if="!settings.toolbarHidden"
        class="toolbar__dock-wrap"
        :class="{
          'toolbar__dock-wrap--in-titlebar': dockInTitlebar,
          'toolbar__dock-wrap--with-divider': dockInTitlebar && (!settings.hideMenuBar || mergedMenuTabBar) && !isNarrow,
          'toolbar--with-labels': settings.toolbarShowLabels && !isNarrow,
        }"
        data-no-drag
      >
        <div
          v-if="canPreview && hasToolbarItem('viewMode') && !isNarrow"
          class="seg"
          :class="{ 'seg--none': segIndex < 0 }"
          role="radiogroup"
          :aria-label="t('header.viewModes')"
          :style="{ '--seg-i': Math.max(0, segIndex), '--seg-n': segModes.length, ...toolbarOrderStyle('viewMode') }"
        >
          <span class="seg__thumb" aria-hidden="true" />
          <button
            v-for="m in segModes"
            :key="m.mode"
            class="seg__btn"
            :class="{ 'is-on': settings.viewMode === m.mode }"
            role="radio"
            :aria-checked="settings.viewMode === m.mode"
            @pointerdown="onTapControlDown(`seg:${m.mode}`, $event)"
            @pointerup="onTapControlUp(`seg:${m.mode}`, $event, () => pickViewMode(m.mode))"
            @pointercancel="tapPress = null"
            @click="onSegClick(m.mode)"
          >{{ t(m.label) }}</button>
        </div>

        <!-- Compact view-mode dropdown shown on medium/narrow desktop widths (<= 1060px)
             so the multi-tab strip keeps generous horizontal room. -->
        <div
          v-if="canPreview && hasToolbarItem('viewMode') && !isNarrow"
          class="dropdown seg-compact"
          :style="toolbarOrderStyle('viewMode')"
        >
          <button
            ref="viewModeBtnRef"
            type="button"
            class="seg-compact__btn"
            :class="{ active: viewModeOpen }"
            :aria-label="t('header.viewModes')"
            :title="t('header.viewModes')"
            :aria-expanded="viewModeOpen"
            aria-haspopup="menu"
            @pointerdown="onTapControlDown('dd:viewMode', $event)"
            @pointerup="onTapControlUp('dd:viewMode', $event, () => toggleDropdown('viewMode'))"
            @pointercancel="tapPress = null"
            @click="onDropdownTriggerClick('viewMode', $event)"
            @keydown.down.prevent="openByKey('viewMode')"
            @keydown.enter.prevent="openByKey('viewMode')"
            @keydown.space.prevent="openByKey('viewMode')"
          >
            <span>{{ activeViewModeLabel }}</span>
            <span class="seg-compact__caret" aria-hidden="true">▾</span>
          </button>
          <Teleport to="body">
            <div
              v-if="viewModeOpen"
              class="dropdown__backdrop"
              aria-hidden="true"
              @pointerdown.prevent="onBackdropDismiss"
              @click="onBackdropDismiss"
            />
            <div
              v-if="viewModeOpen"
              class="dropdown__menu"
              role="menu"
              data-tb-menu
              :style="floatStyle"
              @keydown="onMenuKeydown"
              @click="onDropdownMenuClick"
            >
              <button
                v-for="m in segModes"
                :key="m.mode"
                class="dropdown__item dropdown__item--single"
                role="menuitemradio"
                :aria-checked="settings.viewMode === m.mode"
                :class="{ 'is-active': settings.viewMode === m.mode }"
                tabindex="-1"
                @mousedown.prevent="pickCompactViewMode(m.mode)"
              >
                <span class="dropdown__check">{{ settings.viewMode === m.mode ? '✓' : '' }}</span>
                <span class="dropdown__name">{{ t(m.label) }}</span>
              </button>
            </div>
          </Teleport>
        </div>

        <div class="toolbar__actions">
          <button
            v-if="isNarrow && canPreview"
            class="icon-btn"
            :class="{ active: settings.viewMode === 'preview' }"
            :title="settings.viewMode === 'preview' ? t('header.segLive') : t('header.segPreview')"
            :aria-label="settings.viewMode === 'preview' ? t('header.segLive') : t('header.segPreview')"
            @click="togglePhonePreview"
          >
            <Icon :name="settings.viewMode === 'preview' ? 'pencil' : 'eye'" />
          </button>

          <!-- #622 / #708 — Optional customizable quick buttons (all honor custom icons) -->
          <button
            v-if="!isNarrow && hasToolbarItem('newFile')"
            class="icon-btn"
            :style="toolbarOrderStyle('newFile')"
            @click="files.newFile()"
            :title="t('toolbarCustom.item.newFile')"
            :aria-label="t('toolbarCustom.item.newFile')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('newFile', 'plus'))" class="icon-btn__glyph">{{ builtinIconFor('newFile', 'plus') }}</span>
            <Icon v-else :name="builtinIconFor('newFile', 'plus')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('save')"
            class="icon-btn"
            :style="toolbarOrderStyle('save')"
            @click="files.saveActive()"
            :title="t('toolbarCustom.item.save')"
            :aria-label="t('toolbarCustom.item.save')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('save', 'save'))" class="icon-btn__glyph">{{ builtinIconFor('save', 'save') }}</span>
            <Icon v-else :name="builtinIconFor('save', 'save')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('outline')"
            class="icon-btn"
            :style="toolbarOrderStyle('outline')"
            :class="{ active: !!tabs.activeTab?.showOutline && !settings.rightSidebarHidden }"
            @click="onToggleOutlineQuick"
            :title="t('toolbarCustom.item.outline')"
            :aria-label="t('toolbarCustom.item.outline')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('outline', 'list'))" class="icon-btn__glyph">{{ builtinIconFor('outline', 'list') }}</span>
            <Icon v-else :name="builtinIconFor('outline', 'list')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('inspector')"
            class="icon-btn"
            :style="toolbarOrderStyle('inspector')"
            :class="{ active: settings.showInspector && !settings.rightSidebarHidden }"
            @click="onToggleInspectorQuick"
            :title="t('toolbarCustom.item.inspector')"
            :aria-label="t('toolbarCustom.item.inspector')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('inspector', 'info'))" class="icon-btn__glyph">{{ builtinIconFor('inspector', 'info') }}</span>
            <Icon v-else :name="builtinIconFor('inspector', 'info')" />
          </button>
          <button
            v-if="!isNarrow && isMarkdown && hasToolbarItem('insertFrontmatter')"
            class="icon-btn"
            :style="toolbarOrderStyle('insertFrontmatter')"
            @click="onInsertFrontmatterQuick"
            :title="t('toolbarCustom.item.insertFrontmatter')"
            :aria-label="t('toolbarCustom.item.insertFrontmatter')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('insertFrontmatter', 'code'))" class="icon-btn__glyph">{{ builtinIconFor('insertFrontmatter', 'code') }}</span>
            <Icon v-else :name="builtinIconFor('insertFrontmatter', 'code')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('formatBar')"
            class="icon-btn"
            :style="toolbarOrderStyle('formatBar')"
            :class="{ active: settings.formatBar || settings.showFormattingBar }"
            @click="settings.toggleFormatBar()"
            :title="t('toolbarCustom.item.formatBar')"
            :aria-label="t('toolbarCustom.item.formatBar')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('formatBar', 'type'))" class="icon-btn__glyph">{{ builtinIconFor('formatBar', 'type') }}</span>
            <Icon v-else :name="builtinIconFor('formatBar', 'type')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('focusMode')"
            class="icon-btn"
            :style="toolbarOrderStyle('focusMode')"
            :class="{ active: settings.focusMode }"
            @click="settings.toggleFocusMode()"
            :title="t('toolbarCustom.item.focusMode')"
            :aria-label="t('toolbarCustom.item.focusMode')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('focusMode', 'maximize'))" class="icon-btn__glyph">{{ builtinIconFor('focusMode', 'maximize') }}</span>
            <Icon v-else :name="builtinIconFor('focusMode', 'maximize')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('theme')"
            class="icon-btn"
            :style="toolbarOrderStyle('theme')"
            @click="onToggleThemeQuick"
            :title="t('toolbarCustom.item.theme')"
            :aria-label="t('toolbarCustom.item.theme')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('theme', themeFamily(settings.theme) === 'dark' ? 'sun' : 'moon'))" class="icon-btn__glyph">{{ builtinIconFor('theme', themeFamily(settings.theme) === 'dark' ? 'sun' : 'moon') }}</span>
            <Icon v-else :name="builtinIconFor('theme', themeFamily(settings.theme) === 'dark' ? 'sun' : 'moon')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('gitAdd') && gitQuick.isGitRepo.value"
            class="icon-btn"
            :style="toolbarOrderStyle('gitAdd')"
            :disabled="gitQuick.busyAdd.value"
            @click="gitQuick.gitAdd()"
            :title="t('gitQuick.addTitle')"
            :aria-label="t('gitQuick.addTitle')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('gitAdd', 'plus'))" class="icon-btn__glyph">{{ builtinIconFor('gitAdd', 'plus') }}</span>
            <Icon v-else :name="builtinIconFor('gitAdd', 'plus')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('gitPull') && gitQuick.isGitRepo.value"
            class="icon-btn"
            :style="toolbarOrderStyle('gitPull')"
            :disabled="gitQuick.busyPull.value"
            @click="gitQuick.gitPull()"
            :title="t('gitQuick.pullTitle')"
            :aria-label="t('gitQuick.pullTitle')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('gitPull', 'download'))" class="icon-btn__glyph">{{ builtinIconFor('gitPull', 'download') }}</span>
            <Icon v-else :name="builtinIconFor('gitPull', 'download')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('gitPush') && gitQuick.isGitRepo.value"
            class="icon-btn"
            :style="toolbarOrderStyle('gitPush')"
            :disabled="gitQuick.busyPush.value"
            @click="gitQuick.gitPush()"
            :title="t('gitQuick.pushTitle')"
            :aria-label="t('gitQuick.pushTitle')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('gitPush', 'upload'))" class="icon-btn__glyph">{{ builtinIconFor('gitPush', 'upload') }}</span>
            <Icon v-else :name="builtinIconFor('gitPush', 'upload')" />
          </button>
          <button
            v-if="!isNarrow && hasToolbarItem('settings')"
            class="icon-btn"
            :style="toolbarOrderStyle('settings')"
            @click="$emit('open-settings')"
            :title="t('toolbarCustom.item.settings')"
            :aria-label="t('toolbarCustom.item.settings')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('settings', 'settings'))" class="icon-btn__glyph">{{ builtinIconFor('settings', 'settings') }}</span>
            <Icon v-else :name="builtinIconFor('settings', 'settings')" />
          </button>

          <button
            v-if="!isNarrow && hasToolbarItem('search')"
            class="icon-btn"
            :style="toolbarOrderStyle('search')"
            @click="$emit('open-search')"
            :title="tip('toolbar.searchTooltip', 'search.global')"
            :aria-label="t('toolbar.searchTooltip')"
          >
            <span v-if="isCustomGlyphIcon(builtinIconFor('search', 'search'))" class="icon-btn__glyph">{{ builtinIconFor('search', 'search') }}</span>
            <Icon v-else :name="builtinIconFor('search', 'search')" />
            <span v-if="settings.toolbarShowLabels && !isNarrow" class="icon-btn__label">{{ settings.language === 'zh' ? '搜索' : 'Search' }}</span>
          </button>

          <div v-if="hasToolbarItem('export') || isNarrow" class="dropdown" :style="toolbarOrderStyle('export')">
        <button
          ref="exportBtnRef"
          class="icon-btn"
          aria-haspopup="menu"
          :aria-expanded="exportOpen"
          :class="{ active: exportOpen }"
          @pointerdown="onTapControlDown('dd:export', $event)"
          @pointerup="onTapControlUp('dd:export', $event, () => toggleDropdown('export'))"
          @pointercancel="tapPress = null"
          @click="onDropdownTriggerClick('export', $event)"
          @keydown.down.prevent="openByKey('export')"
          :title="t('toolbar.exportTooltip')"
          :aria-label="t('toolbar.exportTooltip')"
        >
          <span v-if="isCustomGlyphIcon(builtinIconFor('export', 'share'))" class="icon-btn__glyph">{{ builtinIconFor('export', 'share') }}</span>
          <Icon v-else :name="builtinIconFor('export', 'share')" />
          <span v-if="settings.toolbarShowLabels && !isNarrow" class="icon-btn__label">{{ settings.language === 'zh' ? '导出' : 'Export' }}</span>
        </button>
        <Teleport to="body">
          <div
            v-if="exportOpen"
            class="dropdown__backdrop"
            aria-hidden="true"
            @pointerdown.stop.prevent="onBackdropDismiss"
            @click.stop.prevent="onBackdropDismiss"
          ></div>
          <div v-if="exportOpen" class="dropdown__menu" role="menu" data-tb-menu :style="floatStyle" @keydown="onMenuKeydown" @click="onDropdownMenuClick">
            <template v-if="!isMobile() && !IS_APP_STORE_BUILD">
              <button class="dropdown__item" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => openPublishModal())">
                <span class="dropdown__name">{{ t('publish.menuLabel') }}</span>
                <span class="dropdown__path">{{ settings.language === 'zh' ? '小红书 · 掘金 · 知乎 · 博客园 · 公众号…' : 'Xiaohongshu · Juejin · Zhihu · CNBlogs · WP…' }}</span>
              </button>
              <div class="dropdown__sep"></div>
            </template>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.exportHtml())">
              <span class="dropdown__name">{{ t('toolbar.exportHtml') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.exportDocx())">
              <span class="dropdown__name">{{ t('toolbar.exportDocx') }}</span>
            </button>
            <!-- Gitee IK8QJQ — the two PDF paths differ (vector text via the
                 OS print engine vs. a rasterised file with no dialog); say so. -->
            <button class="dropdown__item" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.exportPdfPrint())">
              <span class="dropdown__row">
                <span class="dropdown__name">{{ t('toolbar.exportPdfPrint') }}</span>
                <span v-if="chord('export.pdfPrint')" class="dropdown__shortcut">{{ chord('export.pdfPrint') }}</span>
              </span>
              <span class="dropdown__path">{{ t('toolbar.exportPdfPrintHint') }}</span>
            </button>
            <button class="dropdown__item" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.exportPdf())">
              <span class="dropdown__name">{{ t('toolbar.exportPdf') }}</span>
              <span class="dropdown__path">{{ t('toolbar.exportPdfHint') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.exportImage())">
              <span class="dropdown__name">{{ t('toolbar.exportImage') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.openCustomExportDialog())">
              <span class="dropdown__name">{{ t('toolbar.exportCustom') }}</span>
              <span v-if="chord('export.custom')" class="dropdown__shortcut">{{ chord('export.custom') }}</span>
            </button>
            <div class="dropdown__sep"></div>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.copyAsHtml())">
              <span class="dropdown__name">{{ t('toolbar.copyHtml') }}</span>
              <span v-if="chord('export.copyHtml')" class="dropdown__shortcut">{{ chord('export.copyHtml') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.copyAsWord())">
              <span class="dropdown__name">{{ t('toolbar.copyWord') }}</span>
              <span v-if="chord('export.copyWord')" class="dropdown__shortcut">{{ chord('export.copyWord') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.copyAsPlainText())">
              <span class="dropdown__name">{{ t('toolbar.copyPlain') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.copyAsMarkdown())">
              <span class="dropdown__name">{{ t('toolbar.copyMarkdown') }}</span>
              <span v-if="chord('export.copyMd')" class="dropdown__shortcut">{{ chord('export.copyMd') }}</span>
            </button>
            <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.copyAsImage())">
              <span class="dropdown__name">{{ t('toolbar.copyImage') }}</span>
            </button>
            <template v-if="!isMobile()">
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => exporter.printDocument())">
                <span class="dropdown__name">{{ t('menubar.print') }}</span>
                <span v-if="chord('file.print')" class="dropdown__shortcut">{{ chord('file.print') }}</span>
              </button>
            </template>
            <template v-if="isIOS()">
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(onOpenExternal)">
                <span class="dropdown__name">{{ t('header.share') }}</span>
              </button>
            </template>
          </div>
        </Teleport>
      </div>

      <!-- #665 / #930 — User-added arbitrary command palette actions -->
      <button
        v-for="item in customCommandItems"
        v-show="!isNarrow"
        :key="item.id"
        class="icon-btn"
        :style="toolbarOrderStyle(item.id)"
        @click="runCustomToolbarCommand(item)"
        :title="item.label"
        :aria-label="item.label"
      >
        <span v-if="isCustomGlyphIcon(item.icon)" class="icon-btn__glyph">{{ item.icon }}</span>
        <Icon v-else :name="item.icon" />
        <span v-if="settings.toolbarShowLabels && !isNarrow" class="icon-btn__label">{{ item.label }}</span>
      </button>

      <button
        v-if="!isNarrow && hasToolbarItem('rightSidebar')"
        class="icon-btn"
        :style="toolbarOrderStyle('rightSidebar')"
        :class="{ active: !settings.rightSidebarHidden }"
        @click="settings.toggleRightSidebar"
        :title="tip('toolbar.rightSidebarTooltip', 'view.toggleRightSidebar')"
        :aria-label="t('toolbar.rightSidebarTooltip')"
        :aria-pressed="!settings.rightSidebarHidden"
      >
        <span v-if="isCustomGlyphIcon(builtinIconFor('rightSidebar', 'sidebar-right'))" class="icon-btn__glyph">{{ builtinIconFor('rightSidebar', 'sidebar-right') }}</span>
        <Icon v-else :name="builtinIconFor('rightSidebar', 'sidebar-right')" />
        <span v-if="settings.toolbarShowLabels && !isNarrow" class="icon-btn__label">{{ settings.language === 'zh' ? '侧栏' : 'Sidebar' }}</span>
      </button>

      <div v-if="hasToolbarItem('more') || isNarrow" class="dropdown" :style="toolbarOrderStyle('more')">
        <button
          ref="moreBtnRef"
          class="icon-btn"
          aria-haspopup="menu"
          :aria-expanded="moreOpen"
          :class="{ active: moreOpen }"
          @pointerdown="onTapControlDown('dd:more', $event)"
          @pointerup="onTapControlUp('dd:more', $event, () => toggleDropdown('more'))"
          @pointercancel="tapPress = null"
          @click="onDropdownTriggerClick('more', $event)"
          @keydown.down.prevent="openByKey('more')"
          :title="t('header.more')"
          :aria-label="t('header.more')"
        >
          <span v-if="isCustomGlyphIcon(builtinIconFor('more', 'more'))" class="icon-btn__glyph">{{ builtinIconFor('more', 'more') }}</span>
          <Icon v-else :name="builtinIconFor('more', 'more')" />
          <span v-if="settings.toolbarShowLabels && !isNarrow" class="icon-btn__label">{{ settings.language === 'zh' ? '更多' : 'More' }}</span>
        </button>
        <Teleport to="body">
          <div
            v-if="moreOpen"
            class="dropdown__backdrop"
            aria-hidden="true"
            @pointerdown.stop.prevent="onBackdropDismiss"
            @click.stop.prevent="onBackdropDismiss"
          ></div>
          <div
            v-if="moreOpen"
            class="dropdown__menu dropdown__menu--more"
            role="menu"
            data-tb-menu
            :style="floatStyle"
            @keydown="onMenuKeydown"
            @click="onDropdownMenuClick"
          >
            <!-- Root page -->
            <template v-if="morePage === 'root'">
              <!-- A phone or a narrow window has no room for the switch. -->
              <template v-if="isNarrow && isMarkdown">
                <div class="dropdown__heading">{{ t('header.viewModes') }}</div>
                <button
                  v-for="m in segModes"
                  :key="m.mode"
                  class="dropdown__item dropdown__item--single"
                  role="menuitemradio"
                  :aria-checked="settings.viewMode === m.mode"
                  tabindex="-1"
                  @mousedown.prevent="pickViewMode(m.mode)"
                >
                  <span class="dropdown__check">{{ settings.viewMode === m.mode ? '✓' : '' }}</span>
                  <span class="dropdown__name">{{ t(m.label) }}</span>
                </button>
                <div class="dropdown__sep"></div>
              </template>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.newFile())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.newMarkdown') }}</span>
                <span v-if="chord('file.new')" class="dropdown__shortcut">{{ chord('file.new') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.newTextFile())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.newText') }}</span>
                <span v-if="chord('file.newText')" class="dropdown__shortcut">{{ chord('file.newText') }}</span>
              </button>
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.openFile())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.openFile') }}</span>
                <span v-if="chord('file.open')" class="dropdown__shortcut">{{ chord('file.open') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.openFolder())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.openFolder') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single dropdown__item--sub" role="menuitem" tabindex="-1" @mousedown.prevent="goMorePage('recent')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.openRecent') }}</span>
                <span class="dropdown__shortcut"><Icon name="chevron-right" :size="12" /></span>
              </button>
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.saveActive())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.save') }}</span>
                <span v-if="chord('file.save')" class="dropdown__shortcut">{{ chord('file.save') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.saveActiveAs())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.saveAs') }}</span>
                <span v-if="chord('file.saveAs')" class="dropdown__shortcut">{{ chord('file.saveAs') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => files.saveAll())">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('menubar.saveAll') }}</span>
                <span v-if="chord('file.saveAll')" class="dropdown__shortcut">{{ chord('file.saveAll') }}</span>
              </button>
              <template v-if="isMarkdown">
                <div class="dropdown__sep"></div>
                <button class="dropdown__item dropdown__item--single dropdown__item--sub" role="menuitem" tabindex="-1" @mousedown.prevent="goMorePage('insert')">
                  <span class="dropdown__check"></span>
                  <span class="dropdown__name">{{ t('header.insert') }}</span>
                  <span class="dropdown__shortcut"><Icon name="chevron-right" :size="12" /></span>
                </button>
                <button
                  v-if="aiRewriteAvailable"
                  class="dropdown__item dropdown__item--single dropdown__item--sub"
                  role="menuitem"
                  tabindex="-1"
                  @mousedown.prevent="goMorePage('ai')"
                >
                  <span class="dropdown__check"></span>
                  <span class="dropdown__name">{{ t('header.ai') }}</span>
                  <span class="dropdown__shortcut"><Icon name="chevron-right" :size="12" /></span>
                </button>
                <button
                  v-else
                  class="dropdown__item dropdown__item--single"
                  role="menuitem"
                  tabindex="-1"
                  @mousedown.prevent="act(onCleanAI)"
                >
                  <span class="dropdown__check"></span>
                  <span class="dropdown__name">{{ t('toolbar.cleanAiMarks') }}</span>
                </button>
              </template>
              <div class="dropdown__sep"></div>
              <button
                class="dropdown__item dropdown__item--single"
                role="menuitemcheckbox"
                :aria-checked="!settings.rightSidebarHidden"
                tabindex="-1"
                @mousedown.prevent="act(() => settings.toggleRightSidebar())"
              >
                <span class="dropdown__check">{{ settings.rightSidebarHidden ? '' : '✓' }}</span>
                <span class="dropdown__name">{{ t('menubar.toggleRightSidebar') }}</span>
                <span v-if="chord('view.toggleRightSidebar')" class="dropdown__shortcut">{{ chord('view.toggleRightSidebar') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => $emit('open-palette'))">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('header.palette') }}</span>
                <span v-if="chord('palette.open')" class="dropdown__shortcut">{{ chord('palette.open') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => { customizeOpen = true; })">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbarCustom.title') }}</span>
              </button>
              <button
                class="dropdown__item dropdown__item--single"
                :class="{ 'dropdown__item--disabled': isNonEditorMode }"
                role="menuitemcheckbox"
                :aria-checked="settings.focusMode"
                tabindex="-1"
                :disabled="isNonEditorMode"
                @mousedown.prevent="act(() => settings.toggleFocusMode())"
              >
                <span class="dropdown__check">{{ settings.focusMode ? '✓' : '' }}</span>
                <span class="dropdown__name">{{ t('menubar.focusMode') }}</span>
              </button>
              <button
                class="dropdown__item dropdown__item--single"
                :class="{ 'dropdown__item--disabled': isNonEditorMode }"
                role="menuitemcheckbox"
                :aria-checked="settings.typewriterMode"
                tabindex="-1"
                :disabled="isNonEditorMode"
                @mousedown.prevent="act(() => settings.toggleTypewriterMode())"
              >
                <span class="dropdown__check">{{ settings.typewriterMode ? '✓' : '' }}</span>
                <span class="dropdown__name">{{ t('menubar.typewriterMode') }}</span>
              </button>
              <button
                class="dropdown__item dropdown__item--single"
                :class="{ 'dropdown__item--disabled': isNonEditorMode }"
                role="menuitemcheckbox"
                :aria-checked="settings.spellCheck"
                tabindex="-1"
                :disabled="isNonEditorMode"
                @mousedown.prevent="act(() => settings.toggleSpellCheck())"
              >
                <span class="dropdown__check">{{ settings.spellCheck ? '✓' : '' }}</span>
                <span class="dropdown__name">{{ t('menubar.spellCheck') }}</span>
              </button>
              <button
                v-if="isMarkdown"
                class="dropdown__item dropdown__item--single"
                :class="{ 'dropdown__item--disabled': isNonEditorMode }"
                role="menuitem"
                tabindex="-1"
                :disabled="isNonEditorMode"
                @mousedown.prevent="act(onOpenCjkProofread)"
              >
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('proofread.heading') }}</span>
                <span v-if="chord('proofread.cjk')" class="dropdown__shortcut">{{ chord('proofread.cjk') }}</span>
              </button>
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(onOpenExternal)">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ isIOS() ? t('header.share') : t('header.openExternal') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitemcheckbox" :aria-checked="themeFamily(settings.theme) === 'dark'" tabindex="-1" @mousedown.prevent="toggleThemeFromMenu()">
                <span class="dropdown__check">{{ themeFamily(settings.theme) === 'dark' ? '✓' : '' }}</span>
                <span class="dropdown__name">{{ t('toolbar.darkMode') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => $emit('open-help'))">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.helpTooltip') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => $emit('open-settings'))">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('header.settings') }}</span>
                <span v-if="chord('settings.open')" class="dropdown__shortcut">{{ chord('settings.open') }}</span>
              </button>
            </template>

            <!-- Sub-pages share a back row -->
            <template v-else>
              <button class="dropdown__item dropdown__item--single dropdown__item--back" role="menuitem" tabindex="-1" @mousedown.prevent="goMorePage('root')">
                <span class="dropdown__check"><Icon name="chevron-left" :size="12" /></span>
                <span class="dropdown__name">{{ morePage === 'insert' ? t('header.insert') : morePage === 'recent' ? t('menubar.openRecent') : t('header.ai') }}</span>
              </button>
              <div class="dropdown__sep"></div>
            </template>

            <template v-if="morePage === 'insert'">
              <!-- #296 — formatting commands wrap the selection; snippets below insert. -->
              <button
                v-for="f in formatItems"
                :key="f.kind"
                class="dropdown__item dropdown__item--single"
                role="menuitem"
                tabindex="-1"
                @mousedown.prevent="dispatchFormat(f.kind)"
              >
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t(f.label) }}</span>
                <span v-if="chord(f.action)" class="dropdown__shortcut">{{ chord(f.action) }}</span>
              </button>
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchFormat('codeblock')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertCodeBlock') }}</span>
                <span v-if="chord('fmt.codeblock')" class="dropdown__shortcut">{{ chord('fmt.codeblock') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchFormat('code')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertInlineCode') }}</span>
                <span v-if="chord('fmt.code')" class="dropdown__shortcut">{{ chord('fmt.code') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchInsert('\n$$\n$|$\n$$\n')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertMathBlock') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchInsert('$$|$$')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertMathInline') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="openInsertTableDialog()">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertTable') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchInsert(MERMAID_INSERT_SNIPPET)">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertMermaid') }}</span>
              </button>
              <div class="dropdown__sep"></div>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchFormat('link')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertLink') }}</span>
                <span v-if="chord('fmt.link')" class="dropdown__shortcut">{{ chord('fmt.link') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="pickAndInsertImage()">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertImage') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="openImageUrlDialog()">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertNetworkImage') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="openDrawingDialog()">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertDrawing') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchFormat('quote')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertQuote') }}</span>
                <span v-if="chord('fmt.quote')" class="dropdown__shortcut">{{ chord('fmt.quote') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="dispatchInsert('\n---\n')">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.insertDivider') }}</span>
              </button>
            </template>

            <template v-if="morePage === 'recent'">
              <div v-if="!workspace.recentFiles.length" class="dropdown__empty">{{ t('header.noRecent') }}</div>
              <button
                v-for="p in workspace.recentFiles"
                :key="p"
                class="dropdown__item dropdown__item--recent"
                role="menuitem"
                tabindex="-1"
                @mousedown.prevent="act(() => files.openPath(p))"
                :title="p"
              >
                <span class="dropdown__name">{{ shortPath(p) }}</span>
                <span class="dropdown__path">{{ p }}</span>
                <!-- #112 — remove ONE stale entry without touching the file. -->
                <span
                  class="dropdown__remove"
                  role="button"
                  :title="t('toolbar.removeRecent')"
                  @mousedown.stop.prevent="workspace.removeRecent(p)"
                ><Icon name="close" :size="11" /></span>
              </button>
              <template v-if="workspace.recentFiles.length">
                <div class="dropdown__sep"></div>
                <button class="dropdown__item dropdown__item--single dropdown__item--muted" role="menuitem" tabindex="-1" @mousedown.prevent="act(() => workspace.clearRecent())">
                  <span class="dropdown__check"></span>
                  <span class="dropdown__name">{{ t('toolbar.clearRecent') }}</span>
                </button>
              </template>
            </template>

            <template v-if="morePage === 'ai'">
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(onAIRewrite)">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('cmd.editor.aiRewrite') }}</span>
                <span v-if="chord('editor.aiRewrite')" class="dropdown__shortcut">{{ chord('editor.aiRewrite') }}</span>
              </button>
              <button class="dropdown__item dropdown__item--single" role="menuitem" tabindex="-1" @mousedown.prevent="act(onCleanAI)">
                <span class="dropdown__check"></span>
                <span class="dropdown__name">{{ t('toolbar.cleanAiMarks') }}</span>
              </button>
            </template>
          </div>
        </Teleport>
      </div>
    </div>
      </div>
    </Teleport>

    <ToolbarCustomizeModal v-model="customizeOpen" />

    <!-- Writing-session presets, opened from the palette ("solomd:open-pomodoro"). -->
    <Teleport to="body">
      <div v-if="pomoOpen" class="dropdown pomo-anchor" :style="pomoAnchorStyle">
        <PomodoroPopover :open="pomoOpen" @close="pomoOpen = false" />
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
/* ── Header (spec §3) ──────────────────────────────────────────────────── */
.toolbar {
  position: relative;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--header-h);
  flex-shrink: 0;
  padding: 0 10px 0 12px;
  background: var(--bg);
  border-bottom: var(--bd-hair);
  user-select: none;
  -webkit-user-select: none;
}
/* Match the gap from the native window controls to the sidebar button
   with the gap from the button to the tab strip (6px gap + 2px margin). */
.toolbar--mac.toolbar--lead {
  padding-left: calc(var(--mac-window-controls-right, 80px) / var(--mac-titlebar-zoom, 1) + var(--sp-2));
}
.toolbar--minimal .toolbar__tabs {
  justify-content: center;
}
/* #975 — Collapse the secondary header row visually when merged into the Windows
   titlebar while keeping the component mounted for Teleports and event listeners. */
.toolbar--merged-hidden {
  height: 0;
  min-height: 0;
  padding: 0;
  border-bottom: 0;
  overflow: hidden;
  pointer-events: none;
}
.toolbar__sidebar-btn {
  margin-right: 2px;
}
.toolbar__tabs {
  flex: 1 1 160px;
  min-width: clamp(64px, 18vw, 120px);
  height: 100%;
  display: flex;
  align-items: center;
  overflow: hidden;
}
.toolbar__doc-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
  padding: 0 6px;
}
.fmt-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  min-height: 34px;
  padding: 2px 12px;
  background: var(--bg-sidebar);
  border-bottom: var(--bd-hair);
  overflow-x: auto;
  flex-shrink: 0;
  user-select: none;
  -webkit-user-select: none;
}
.fmt-bar__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 26px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: default;
  flex-shrink: 0;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.fmt-bar__btn:hover {
  background: var(--fill-1);
  color: var(--text);
}
.fmt-bar__btn:active {
  background: var(--fill-2);
  color: var(--text);
}
.fmt-bar__btn--bold { font-weight: 700; }
.fmt-bar__btn--italic { font-style: italic; font-family: Georgia, serif; }
.fmt-bar__btn--underline { text-decoration: underline; }
.fmt-bar__btn--strike { text-decoration: line-through; }
.fmt-bar__btn--mono { font-family: var(--font-mono); font-size: 11px; }
.fmt-bar__sep {
  width: 1px;
  height: 16px;
  background: var(--hairline);
  margin: 0 4px;
  flex-shrink: 0;
}
.toolbar__actions {
  /* #930 — Flatten into parent `.toolbar__dock-wrap` flex container so CSS `order`
     reorders built-in buttons, viewMode seg, and custom commands together. */
  display: contents;
}
.dropdown {
  position: relative;
  display: inline-flex;
}

/* Icon buttons — 32px, quiet until hovered. */
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-2);
  cursor: default;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.icon-btn:hover {
  background: var(--fill-1);
  color: var(--text);
}
.icon-btn:active {
  background: var(--fill-2);
  color: var(--text);
  transform: scale(0.95);
}
.icon-btn.active {
  background: var(--fill-2);
  color: var(--text);
}
.icon-btn:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.toolbar--with-labels .icon-btn {
  width: auto;
  min-width: 32px;
  padding: 0 8px;
  gap: 5px;
}
.icon-btn__label {
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}

/* Touch screens (iPad): finger-sized targets in the header. */
@media (pointer: coarse) {
  .icon-btn {
    width: 40px;
    height: 40px;
  }
}
/* ── Phone nav bar (5.0 §8) ──────────────────────────────────────────── */
.toolbar--narrow {
  padding: 0 4px 0 2px;
  gap: 2px;
}
.toolbar--narrow .toolbar__tabs {
  display: none;
}
.toolbar--narrow .icon-btn {
  width: 44px;
  height: 44px;
  color: var(--accent-text);
}
.toolbar__back {
  display: inline-flex;
  align-items: center;
  gap: 0;
  height: 44px;
  padding: 0 6px 0 2px;
  border: 0;
  background: transparent;
  color: var(--accent-text);
  font: inherit;
  font-size: 16px;
  flex-shrink: 0;
  -webkit-tap-highlight-color: transparent;
}
.toolbar__back:active {
  opacity: 0.5;
}
.toolbar__phone-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: center;
  font-size: calc(var(--ui-font-size, 13px) + 2px);
  font-weight: 600;
  color: var(--text);
}

/* ── Segmented 实时 / 源码 / 分栏 / 预览 / 脑图 — the thumb slides ──── */
.seg {
  position: relative;
  display: grid;
  grid-template-columns: repeat(var(--seg-n, 4), minmax(44px, 1fr));
  grid-auto-columns: 1fr;
  padding: 3px;
  gap: 0;
  border-radius: var(--r-md);
  background: var(--fill-1);
  box-shadow: var(--sh-well);
  flex-shrink: 0;
  margin: 0 6px;
}
.seg__thumb {
  position: absolute;
  top: 3px;
  bottom: 3px;
  left: 3px;
  width: calc((100% - 6px) / var(--seg-n, 4));
  border-radius: var(--r-sm);
  background: var(--bg);
  box-shadow: var(--sh-thumb);
  transform: translateX(calc(var(--seg-i) * 100%));
  transition: transform var(--dur) var(--ease-out), opacity var(--dur-fast);
}
:root:is(
  [data-theme="dark"],
  [data-theme="nord"],
  [data-theme="solarized-dark"],
  [data-theme="monokai"],
  [data-theme="dracula"]
) .seg__thumb {
  background: color-mix(in srgb, var(--bg-pop) 88%, var(--text) 12%);
}
.seg--none .seg__thumb {
  opacity: 0;
}
.seg__btn {
  position: relative;
  z-index: 1;
  height: 26px;
  min-width: 0;
  padding: 0 12px;
  border: 0;
  background: transparent;
  user-select: none;
  -webkit-user-drag: none;
  font: inherit;
  font-size: 12px;
  font-weight: 450;
  color: var(--text-2);
  white-space: nowrap;
  cursor: default;
  border-radius: var(--r-sm);
  transition: color var(--dur-fast) var(--ease-out);
}
.seg__btn:hover {
  color: var(--text);
}
.seg__btn.is-on {
  color: var(--text);
  font-weight: 560;
}
.seg__btn:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
/* The switch needs ~240px; below 1060px collapse to a compact dropdown pill
   so the multi-tab strip keeps generous room. Below 600px it moves into "More". */
.seg-compact {
  display: none;
  margin: 0 2px;
}
.seg-compact__btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 0;
  border-radius: var(--r-md);
  background: var(--fill-1);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: default;
  transition: background var(--dur-fast) var(--ease-out);
}
.seg-compact__btn:hover,
.seg-compact__btn.active {
  background: var(--fill-2);
}
.seg-compact__caret {
  font-size: 10px;
  opacity: 0.72;
}
.toolbar__narrow-tabs {
  margin-right: 4px;
  flex-shrink: 0;
}
.dropdown__tab-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}
.toolbar--narrow .seg,
.toolbar--narrow .seg-compact {
  display: none;
}
@media (max-width: 1060px) {
  .seg {
    display: none;
  }
  .seg-compact {
    display: inline-flex;
  }
}
/* 601–1023 px (iPad portrait and narrow desktop windows): keep thumb math accurate
   if `.seg` is ever rendered and ensure tabs remain prioritized. */
@media (min-width: 601px) and (max-width: 1023px) {
  .seg {
    margin: 0 2px;
    padding: 2px;
  }
  .seg__thumb {
    top: 2px;
    bottom: 2px;
    left: 2px;
    width: calc((100% - 4px) / var(--seg-n, 5));
  }
  .seg__btn {
    padding: 0 8px;
  }
}
/* Coarse pointer trumps the trim above: keep the segments finger-sized. */
@media (pointer: coarse) {
  .seg__btn {
    height: 32px;
    padding: 0 14px;
  }
}

/* ── Windows title bar ─────────────────────────────────────────────────── */
.toolbar--titlebar {
  height: var(--win-titlebar-h);
  padding: 0;
  gap: 0;
  background: var(--bg-sidebar);
  z-index: 30;
  overflow: hidden;
}
.titlebar__icon {
  width: 40px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.titlebar__sidebar-btn {
  width: 28px;
  height: 28px;
  margin-right: 4px;
  flex-shrink: 0;
}
.titlebar__tabs {
  display: none;
}
.titlebar__tabs--active {
  display: flex;
  align-items: center;
  flex: 1 1 0;
  min-width: 64px;
  height: 100%;
  margin: 0 4px 0 4px;
  overflow: hidden;
}
.titlebar__tabs--with-divider {
  margin-left: 6px;
  padding-left: 6px;
  border-left: 1px solid var(--hairline);
}
.titlebar__tabs--active :deep(.pane-tabbar--header) {
  height: 100%;
}
.titlebar__tabs--active :deep(.tab) {
  height: 28px;
  padding: 0 4px 0 10px;
  font-size: 12.5px;
}
.titlebar__tabs--active :deep(.tabbar__btn) {
  width: 26px;
  height: 26px;
}
.titlebar__toolbar-slot {
  display: inline-flex;
  align-items: center;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  margin-left: 6px;
}
.toolbar--titlebar-merged .menubar {
  flex-shrink: 0;
}
.toolbar--titlebar-merged .titlebar__toolbar-slot {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  margin-left: 4px;
  margin-right: 4px;
}
.toolbar--titlebar-merged .titlebar__toolbar-slot .toolbar__dock-wrap--with-divider {
  padding-left: 6px;
}
/* In merged Windows titlebar mode, menubar + tabs + view switch + buttons +
   caption controls share one row, so collapse the segmented switch and text
   labels before trailing buttons clip off the right edge of the slot. */
@media (max-width: 1280px) {
  .toolbar--titlebar-merged :deep(.seg) {
    display: none;
  }
  .toolbar--titlebar-merged :deep(.seg-compact) {
    display: inline-flex;
  }
  .toolbar--titlebar-merged :deep(.toolbar__dock-wrap--in-titlebar.toolbar--with-labels .icon-btn__label) {
    display: none;
  }
  .toolbar--titlebar-merged :deep(.toolbar__dock-wrap--in-titlebar.toolbar--with-labels .icon-btn) {
    width: 28px;
    min-width: 28px;
    padding: 0;
    gap: 0;
  }
}
@media (max-width: 1080px) {
  .toolbar__dock-wrap--in-titlebar.toolbar--with-labels :deep(.icon-btn__label) {
    display: none;
  }
  .toolbar__dock-wrap--in-titlebar.toolbar--with-labels :deep(.icon-btn) {
    width: 28px;
    min-width: 28px;
    padding: 0;
    gap: 0;
  }
}
.toolbar__dock-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.toolbar__dock-wrap--in-titlebar {
  gap: 4px;
}
.toolbar__dock-wrap--with-divider {
  padding-left: 8px;
  border-left: 1px solid var(--hairline);
}
.toolbar__dock-wrap--in-titlebar :deep(.seg) {
  height: 28px;
}
.toolbar__dock-wrap--in-titlebar :deep(.seg__btn) {
  height: 22px;
  font-size: 12px;
}
.toolbar__dock-wrap--in-titlebar :deep(.icon-btn) {
  width: 28px;
  height: 28px;
}
/* #1001 — Allow text labels when toolbarShowLabels is enabled even when docked in the titlebar. */
.toolbar__dock-wrap--in-titlebar.toolbar--with-labels :deep(.icon-btn) {
  width: auto;
  min-width: 28px;
  padding: 0 6px;
  gap: 4px;
}
.titlebar__title {
  flex: 1 1 0;
  min-width: 0;
  padding: 0 12px;
  line-height: 32px;
  text-align: center;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--text-3);
  pointer-events: none;
}
.menubar {
  display: flex;
  align-items: center;
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
  position: relative;
  z-index: 1;
}
.menubar__btn {
  height: 28px;
  padding: 0 9px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  font: inherit;
  font-size: 13px;
  color: var(--text);
  white-space: nowrap;
  cursor: default;
}
.menubar__btn:hover,
.menubar__btn.active {
  background: var(--fill-1);
}
.win-controls {
  display: flex;
  flex-shrink: 0;
  margin-left: auto;
  height: 100%;
  position: relative;
  z-index: 1;
}
.win-controls__btn {
  width: 46px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 0;
  padding: 0;
  margin: 0;
  background: transparent;
  color: var(--text-2);
  cursor: default;
}
.win-controls__btn:hover,
.win-controls__btn.is-hover {
  background: var(--fill-1);
  color: var(--text);
}
.win-controls__btn--pinned {
  color: var(--accent);
}
.win-controls__btn--pinned:hover {
  color: var(--accent);
}
.win-controls__btn--close:hover {
  background: #c42b1c;
  color: #fff;
}

/* ── Menus (structure; the look is styles/menus.css) ───────────────────── */
.pomo-anchor {
  pointer-events: auto;
}
.dropdown__menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  min-width: min(240px, calc(100vw - 16px));
  background: var(--bg-pop);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  box-shadow: var(--sh-pop);
  z-index: var(--z-pop);
  padding: 4px;
  max-height: 360px;
  overflow-y: auto;
}
.dropdown__menu--more {
  min-width: min(264px, calc(100vw - 16px));
}
.dropdown__item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  min-height: 28px;
  padding: 4px 10px;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: var(--ui-font-size, 13px);
  text-align: left;
  color: var(--text);
  border-radius: var(--r-sm);
  cursor: default;
}
.dropdown__backdrop {
  position: fixed;
  inset: 0;
  z-index: 999;
  background: transparent;
}
.dropdown__item:hover,
.dropdown__item:focus-visible {
  outline: none;
  background: var(--fill-1);
}
.dropdown__item--single {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}
.dropdown__name {
  color: inherit;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dropdown__path {
  color: var(--text-3);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 260px;
}
.dropdown__heading {
  padding: 6px 10px 2px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--text-3);
}
.dropdown__row {
  display: flex;
  align-items: center;
  width: 100%;
  gap: 8px;
}
.dropdown__check {
  flex: 0 0 16px;
  width: 16px;
  display: inline-flex;
  justify-content: center;
  color: var(--text);
  font-size: 12px;
}
.dropdown__item--back .dropdown__name {
  font-weight: 600;
}
.dropdown__mnemonic {
  margin-left: 6px;
  color: var(--text-3);
  font-size: 12px;
  white-space: nowrap;
}
.dropdown__shortcut {
  margin-left: auto;
  padding-left: 16px;
  display: inline-flex;
  align-items: center;
  color: var(--text-3);
  font-size: 12px;
  white-space: nowrap;
}
.dropdown__item--sub.active {
  background: var(--fill-1);
}
.dropdown__item--muted {
  color: var(--text-2);
}
.dropdown__item--disabled,
.dropdown__item:disabled {
  color: var(--text-3);
}
.dropdown__item--disabled:hover,
.dropdown__item:disabled:hover {
  background: transparent;
}
/* #112 — per-entry recents removal, revealed on hover. */
.dropdown__item--recent {
  position: relative;
  padding-right: 28px;
}
.dropdown__remove {
  position: absolute;
  top: 50%;
  right: 6px;
  transform: translateY(-50%);
  display: none;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--r-xs);
  color: var(--text-3);
}
@media (hover: hover) {
  .dropdown__item--recent:hover .dropdown__remove {
    display: inline-flex;
  }
}
/* No hover on a touch screen (and a hover-reveal costs an extra tap there):
   the remove button is simply always shown. */
@media (hover: none) {
  .dropdown__remove {
    display: inline-flex;
  }
}
.dropdown__remove:hover {
  color: var(--text);
  background: var(--fill-2);
}
.dropdown__sep {
  height: var(--hair-w);
  background: var(--hairline);
  margin: 4px 8px;
}
.dropdown__empty {
  padding: 12px;
  color: var(--text-3);
  font-size: 12px;
  text-align: center;
}
.icon-btn__glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  font-size: 14px;
  line-height: 1;
}
</style>
