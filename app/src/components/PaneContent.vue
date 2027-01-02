<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import Editor from './Editor.vue';
import Preview from './Preview.vue';
import Minimap from './Minimap.vue';
import HtmlPreview from './HtmlPreview.vue';
import ExcalidrawFileView from './ExcalidrawFileView.vue';
import NoteMindmapView from './NoteMindmapView.vue';
import { isHtmlTab, shouldShowHtmlEditor, shouldShowHtmlPreview } from '../lib/html-preview';
import { isExcalidrawTab } from '../lib/excalidraw';
import { useSettingsStore, clampSplitRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX } from '../stores/settings';
import { useI18n } from '../i18n';
import { useTilesStore } from '../stores/tiles';
import { useTabsStore } from '../stores/tabs';
import type { Tab } from '../types';
import { isWindowsEditorRuntime, shouldUsePlainWindowsEditor } from '../lib/platform';
import { createLaunchCursorRestore } from '../lib/launch-cursor-restore';
import { extractOutline, slugify } from '../lib/markdown';
import { findBlockIdLine } from '../lib/obsidian-wikilinks';
import {
  previewScrollMemory,
  tabCaretMemory,
  tabTopLineMemory,
  tabViewportAnchorMemory,
  type ViewportLineAnchor,
} from '../lib/scroll-memory';

const props = defineProps<{
  paneId: string;
  tab: Tab | undefined;
}>();

const emit = defineEmits<{
  (e: 'cursor', line: number, col: number): void;
  (e: 'selection', text: string): void;
}>();

const settings = useSettingsStore();
const tiles = useTilesStore();
const tabs = useTabsStore();
const { t } = useI18n();
const isZhLocale = computed(() => (settings.language || '').toLowerCase().startsWith('zh'));

const editorRef = ref<InstanceType<typeof Editor> | null>(null);
const previewRef = ref<InstanceType<typeof Preview> | null>(null);
const mindmapRef = ref<InstanceType<typeof NoteMindmapView> | null>(null);

const isHtml = computed(() => isHtmlTab(props.tab));
const isExcalidraw = computed(() => isExcalidrawTab(props.tab));
const showMindmap = computed(
  () =>
    props.tab?.language === 'markdown' &&
    !isHtml.value &&
    !isExcalidraw.value &&
    settings.viewMode === 'mindmap',
);

const showEditor = computed(() => {
  if (isHtml.value) return shouldShowHtmlEditor(settings.viewMode);
  if (isExcalidraw.value) return settings.viewMode === 'edit' || settings.viewMode === 'split';
  return (
    props.tab?.language !== 'markdown' ||
    (settings.viewMode !== 'preview' && settings.viewMode !== 'mindmap')
  );
});
// `liveEdit` mode is editor-only for Markdown: the inline-rendered markdown IS
// the preview, so we don't show the separate Preview pane next to it.
// #785 — Standalone `.html`/`.htm` files show a live sandboxed rendered preview
// in `liveEdit`, `split`, `preview`, and `reading` modes (source-only in `edit`).
const showPreview = computed(() => {
  if (isHtml.value) return shouldShowHtmlPreview(settings.viewMode);
  if (isExcalidraw.value) return settings.viewMode !== 'edit';
  return (
    props.tab?.language === 'markdown' &&
    settings.viewMode !== 'edit' &&
    settings.viewMode !== 'liveEdit' &&
    settings.viewMode !== 'mindmap'
  );
});

// Split view with live sync off: the preview renders what's on disk, so it
// only moves when the file is saved (manually or by autosave). A tab that
// has never been saved has nothing on disk yet — keep it live so the preview
// isn't blank. Other view modes always follow the buffer.
const previewSource = computed(() => {
  const tab = props.tab;
  if (!tab) return '';
  if (settings.viewMode !== 'split' || settings.splitLiveSync || !tab.filePath) {
    return tab.content;
  }
  return tab.savedContent;
});

const isFocused = computed(() => tiles.focusedPaneId === props.paneId);
// Preserve CodeMirror history/caret on macOS and Linux. Only Windows needs a
// remount because toggling Vim or the editor engine changes the editor
// implementation itself.
const editorImplementationKey = computed(() => {
  const engine = settings.windowsEditorEngine;
  const vim = settings.vimMode;
  const plain = shouldUsePlainWindowsEditor(
    isWindowsEditorRuntime(),
    vim,
    engine,
  );
  return `${props.paneId}:${plain ? 'plain' : 'codemirror'}`;
});

function onCursor(line: number, col: number) {
  // A12 — remember the caret per tab so a relaunch can put it back.
  if (props.tab) tabs.setCursor(props.tab.id, line, col);
  if (isFocused.value) {
    emit('cursor', line, col);
  }
}

// A12 — put the caret back where it was in the previous session, once per
// restored tab, the first time that tab is shown in the focused pane's
// editor (preview-only mode keeps it pending until an editor shows it).
// `setCaret(line, col)` is used when the editor exposes it; otherwise the
// existing `gotoLine` lands on the right line (column 1).
const launchCursorRestore = createLaunchCursorRestore({
  getTabId: () => props.tab?.id,
  canRestore: () => isFocused.value && showEditor.value && settings.viewMode !== 'reading',
  getEditor: () =>
    editorRef.value as unknown as {
      setCaret?: (line: number, col: number) => void;
      gotoLine?: (line: number) => void;
    } | null,
  takeCursor: (tabId) => tabs.takeLaunchCursor(tabId),
  hasViewportMemory: (tabId) => tabCaretMemory.has(tabId) || tabTopLineMemory.has(tabId),
});
watch(
  () => [props.tab?.id, isFocused.value, showEditor.value, settings.viewMode],
  launchCursorRestore.schedule,
);

function onSelection(text: string) {
  if (isFocused.value) {
    emit('selection', text);
  }
}

let markScrollDriver: ((which: 'editor' | 'preview', ms?: number) => void) | null = null;

interface HighlightOptions {
  regex?: boolean;
  caseSensitive?: boolean;
}

function gotoLine(line: number, highlightQuery?: string, highlightOpts?: HighlightOptions) {
  if (showMindmap.value) {
    mindmapRef.value?.scrollToLine(line);
    return;
  }
  if (settings.viewMode === 'preview' || settings.viewMode === 'reading') {
    previewRef.value?.scrollToLine(line, highlightQuery, highlightOpts);
  } else {
    markScrollDriver?.('editor', 400);
    editorRef.value?.gotoLine(line, highlightQuery, highlightOpts);
    if (settings.viewMode === 'split') {
      previewRef.value?.scrollToLine(line, highlightQuery, highlightOpts);
    }
  }
}

let mindmapJumpSeq = 0;
let mindmapJumpTimer: ReturnType<typeof setTimeout> | null = null;

function cancelMindmapJump() {
  mindmapJumpSeq += 1;
  if (mindmapJumpTimer !== null) {
    clearTimeout(mindmapJumpTimer);
    mindmapJumpTimer = null;
  }
}

function onMindmapJumpToLine(line: number) {
  cancelMindmapJump();
  const seq = ++mindmapJumpSeq;
  const targetTabId = props.tab?.id;
  const targetMode =
    settings.lastNonMindmapViewMode === 'mindmap' ||
    settings.lastNonMindmapViewMode === 'reading' ||
    settings.lastNonMindmapViewMode === 'preview'
      ? 'liveEdit'
      : settings.lastNonMindmapViewMode;
  settings.setViewMode(targetMode);
  const runJump = (attempt = 0) => {
    mindmapJumpTimer = null;
    if (seq !== mindmapJumpSeq || props.tab?.id !== targetTabId) return;
    if (!editorRef.value && attempt < 6) {
      mindmapJumpTimer = setTimeout(() => runJump(attempt + 1), 30);
      return;
    }
    // Editor.gotoLine already runs an rAF + 180ms settle pass to align the
    // target line to viewport top after CodeMirror measures live blocks.
    gotoLine(line);
  };
  void nextTick(() => {
    if (seq !== mindmapJumpSeq || props.tab?.id !== targetTabId) return;
    mindmapJumpTimer = setTimeout(() => runJump(0), 40);
  });
}

// ---- #367 split divider ----
// Editor and preview both on screen → the divider between them is live and
// the editor takes `splitRatio`% of the width. Pointer events, not HTML5 DnD:
// the webview's native drag-drop handler swallows `draggable` drags.
const isSplit = computed(() => showEditor.value && showPreview.value);
const contentEl = ref<HTMLElement | null>(null);

// #377 — Split mode hover line sync highlight between editor and preview.
// Coalesce high-frequency pointermove events (up to 1000Hz–8000Hz on gaming
// mice) into a single rAF per frame and reuse the cached preview line index.
const editorHoverBand = ref<{ top: number; height: number } | null>(null);
let lastHoveredPreviewEl: HTMLElement | null = null;
let splitHoverRaf = 0;
let pendingEditorHover: { x: number; y: number } | null = null;
let pendingPreviewHoverTarget: HTMLElement | null = null;
let cachedPreviewLinesEl: HTMLElement | null = null;
let cachedPreviewLinesAt = 0;
let cachedPreviewLinesList: Array<{ line: number; el: HTMLElement }> = [];

function getCachedPreviewElementsByLine(preview: HTMLElement): Array<{ line: number; el: HTMLElement }> {
  const now = performance.now();
  if (
    cachedPreviewLinesEl === preview &&
    now - cachedPreviewLinesAt < 250 &&
    cachedPreviewLinesList.length > 0 &&
    cachedPreviewLinesList[0].el.isConnected
  ) {
    return cachedPreviewLinesList;
  }
  const list = getPreviewElementsByLine(preview);
  cachedPreviewLinesEl = preview;
  cachedPreviewLinesAt = now;
  cachedPreviewLinesList = list;
  return list;
}

function clearSplitHover() {
  if (splitHoverRaf) {
    cancelAnimationFrame(splitHoverRaf);
    splitHoverRaf = 0;
  }
  pendingEditorHover = null;
  pendingPreviewHoverTarget = null;
  editorHoverBand.value = null;
  if (lastHoveredPreviewEl) {
    lastHoveredPreviewEl.classList.remove('split-hover-block');
    lastHoveredPreviewEl = null;
  }
}

function flushSplitHover() {
  splitHoverRaf = 0;
  if (!isSplit.value || isHtml.value) {
    pendingEditorHover = null;
    pendingPreviewHoverTarget = null;
    return;
  }
  if (pendingEditorHover) {
    const { x, y } = pendingEditorHover;
    pendingEditorHover = null;
    const ed = editorRef.value as unknown as {
      lineAtCoords?: (cx: number, cy: number) => number | null;
      lineBandRect?: (fromLine: number, toLine?: number) => { top: number; height: number } | null;
    } | null;
    if (!ed?.lineAtCoords || !ed.lineBandRect) return;
    const line = ed.lineAtCoords(x, y);
    if (!line) {
      clearSplitHover();
      return;
    }
    editorHoverBand.value = ed.lineBandRect(line, line);
    const paneEl = contentEl.value;
    const preview = paneEl?.querySelector('.pane--preview .preview-host') as HTMLElement | null;
    if (!preview) return;
    const previewLines = getCachedPreviewElementsByLine(preview);
    const idx = findAnchorIndex(previewLines, line);
    const targetEl = idx >= 0 ? previewLines[idx].el : null;
    if (targetEl !== lastHoveredPreviewEl) {
      lastHoveredPreviewEl?.classList.remove('split-hover-block');
      targetEl?.classList.add('split-hover-block');
      lastHoveredPreviewEl = targetEl;
    }
    return;
  }
  if (pendingPreviewHoverTarget) {
    const target = pendingPreviewHoverTarget;
    pendingPreviewHoverTarget = null;
    if (!target.isConnected) {
      clearSplitHover();
      return;
    }
    if (target !== lastHoveredPreviewEl) {
      lastHoveredPreviewEl?.classList.remove('split-hover-block');
      target.classList.add('split-hover-block');
      lastHoveredPreviewEl = target;
    }
    const startLine = Number(target.getAttribute('data-source-line') || 0);
    if (!startLine) {
      editorHoverBand.value = null;
      return;
    }
    const paneEl = contentEl.value;
    const preview = paneEl?.querySelector('.pane--preview .preview-host') as HTMLElement | null;
    let endLine = startLine;
    if (preview) {
      const previewLines = getCachedPreviewElementsByLine(preview);
      const next = previewLines.find((item) => item.line > startLine);
      if (next) endLine = Math.max(startLine, next.line - 1);
    }
    const ed = editorRef.value as unknown as {
      lineBandRect?: (fromLine: number, toLine?: number) => { top: number; height: number } | null;
    } | null;
    editorHoverBand.value = ed?.lineBandRect?.(startLine, endLine) ?? null;
  }
}

function onEditorPointerMove(e: PointerEvent) {
  if (!isSplit.value || isHtml.value) return;
  pendingPreviewHoverTarget = null;
  pendingEditorHover = { x: e.clientX, y: e.clientY };
  if (!splitHoverRaf) splitHoverRaf = requestAnimationFrame(flushSplitHover);
}

function onPreviewPointerMove(e: PointerEvent) {
  if (!isSplit.value || isHtml.value) return;
  const target = (e.target as HTMLElement | null)?.closest?.('[data-source-line]') as HTMLElement | null;
  if (!target) {
    clearSplitHover();
    return;
  }
  pendingEditorHover = null;
  pendingPreviewHoverTarget = target;
  if (!splitHoverRaf) splitHoverRaf = requestAnimationFrame(flushSplitHover);
}

watch(isSplit, (split) => {
  if (!split) {
    clearSplitHover();
    cachedPreviewLinesEl = null;
    cachedPreviewLinesList = [];
    cachedPreviewLinesAt = 0;
  }
});
watch(
  () => props.tab?.id,
  () => {
    cachedPreviewLinesEl = null;
    cachedPreviewLinesList = [];
    cachedPreviewLinesAt = 0;
  },
);
// Live value while dragging; committed (and persisted) on pointerup so a drag
// writes localStorage once instead of on every pointermove.
const dragRatio = ref<number | null>(null);
const effectiveRatio = computed(() => dragRatio.value ?? settings.splitRatio);
const editorPaneStyle = computed(() =>
  isSplit.value ? { flex: `0 0 ${effectiveRatio.value}%` } : undefined,
);

function relayoutAfterResize() {
  window.dispatchEvent(new CustomEvent('solomd:relayout'));
}

// Ends the drag in progress, if any (also called on unmount).
let endDividerDrag: (() => void) | null = null;

function onDividerPointerDown(e: PointerEvent) {
  if (e.button !== 0 || !contentEl.value) return;
  e.preventDefault();
  endDividerDrag?.();
  const handle = e.currentTarget as HTMLElement;
  const rect = contentEl.value.getBoundingClientRect();
  if (rect.width <= 0) return;
  try { handle.setPointerCapture(e.pointerId); } catch {}
  handle.focus({ preventScroll: true });
  dragRatio.value = settings.splitRatio;
  document.body.classList.add('split-divider--dragging');

  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    dragRatio.value = clampSplitRatio(((ev.clientX - rect.left) / rect.width) * 100);
  };
  // Listen on window, not just the captured handle, and treat a lost capture
  // as the end too: dragging past the clamp onto the file tree, Chrome was
  // seen dropping the capture right before pointerup and delivering the up to
  // the tree — a handle-only listener then left the drag stuck on.
  const onEnd = () => {
    endDividerDrag = null;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onEnd, true);
    window.removeEventListener('pointercancel', onEnd, true);
    handle.removeEventListener('lostpointercapture', onEnd);
    document.body.classList.remove('split-divider--dragging');
    const final = dragRatio.value;
    dragRatio.value = null;
    if (final != null && final !== settings.splitRatio) settings.setSplitRatio(final);
    relayoutAfterResize();
  };
  endDividerDrag = onEnd;
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onEnd, true);
  window.addEventListener('pointercancel', onEnd, true);
  handle.addEventListener('lostpointercapture', onEnd);
}

function resetSplitRatio() {
  settings.setSplitRatio(50);
  relayoutAfterResize();
}

function onDividerKeydown(e: KeyboardEvent) {
  const step = e.shiftKey ? 10 : 2;
  let next: number | null = null;
  if (e.key === 'ArrowLeft') next = settings.splitRatio - step;
  else if (e.key === 'ArrowRight') next = settings.splitRatio + step;
  else if (e.key === 'Home') next = SPLIT_RATIO_MIN;
  else if (e.key === 'End') next = SPLIT_RATIO_MAX;
  else if (e.key === 'Enter') next = 50;
  if (next == null) return;
  e.preventDefault();
  settings.setSplitRatio(next);
  relayoutAfterResize();
}

// ---- Pane-scoped scroll sync ----
let syncEditorScroll: (() => void) | null = null;
let syncPreviewScroll: (() => void) | null = null;
// Pane width changes (divider drag, sidebar resize, window resize) reflow both
// panes, so the line <-> pixel mapping the last scroll established is stale.
// Re-run the editor -> preview sync once per frame while the size changes.
let resizeObserver: ResizeObserver | null = null;

function getPreviewElementsByLine(preview: HTMLElement): Array<{ line: number; el: HTMLElement }> {
  const nodes = preview.querySelectorAll<HTMLElement>('[data-source-line]');
  const list: Array<{ line: number; el: HTMLElement }> = [];
  for (const el of Array.from(nodes)) {
    const n = Number(el.getAttribute('data-source-line') || '0');
    if (n > 0) list.push({ line: n, el });
  }
  list.sort((a, b) => a.line - b.line);
  return list;
}

// Index of the last anchor at/before `line` (-1 when none). The anchor AFTER
// it brackets the viewport top, letting both sync directions interpolate
// between the two instead of snapping to the earlier one. Snapping kept the
// panes level only when an anchor sat exactly at the viewport top; anywhere
// inside a tall block (a long wrapped paragraph, an image) the panes were off
// by up to the block height difference — the 双栏内容上下错位 complaint.
function findAnchorIndex<T extends { line: number }>(list: T[], line: number): number {
  let lo = 0, hi = list.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].line <= line) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

function bindScrollSync() {
  if (syncEditorScroll) syncEditorScroll();
  if (syncPreviewScroll) syncPreviewScroll();
  syncEditorScroll = null;
  syncPreviewScroll = null;
  markScrollDriver = null;
  resizeObserver?.disconnect();
  resizeObserver = null;

  if (settings.viewMode !== 'split' || !settings.splitLiveSync) return;

  const paneEl = document.querySelector(`[data-pane-id="${props.paneId}"]`);
  if (!paneEl) return;
  // The editor's scroll container differs by platform: CodeMirror exposes
  // `.cm-scroller`, but on Windows the live editor is the native-textarea plain
  // editor (`usePlainWindowsEditor`, v4.7) which has no CodeMirror — it scrolls
  // via `.plain-editor` (source/split) or `.plain-block-editor` (live). Matching
  // only `.cm-scroller` silently dropped scroll-sync on Windows. The exposed
  // `getViewLine()` / `scrollToLine()` already handle both editor paths.
  const editor = paneEl.querySelector(
    '.pane--editor .cm-scroller, .pane--editor .plain-block-editor, .pane--editor .plain-editor',
  ) as HTMLElement | null;
  const preview = paneEl.querySelector('.pane--preview .preview-host') as HTMLElement | null;
  if (!editor || !preview) return;

  // Driver lock: only the pane the user is actively scrolling syncs to the
  // other. The one-frame `syncGuard` alone is too short — a programmatic
  // scroll spawns its own 'scroll' events a frame or two later, after the
  // guard clears, so the two handlers echo each other. That's most visible
  // at the bottom, where the line↔pixel mappings can't both be satisfied:
  // the echoes never converge and the view scrolls forever / bounces. By
  // tracking which pane the user actually drives (wheel / pointer / touch /
  // key) and ignoring the passive pane's induced scrolls, the loop can't
  // form. The window resets on each intent event so continuous scrolling and
  // momentum keep the same driver.
  let activePane: 'editor' | 'preview' | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerHeldIn: 'editor' | 'preview' | null = null;
  const markActive = (which: 'editor' | 'preview', ms = 450) => {
    activePane = which;
    if (activeTimer) clearTimeout(activeTimer);
    activeTimer = setTimeout(() => {
      if (!pointerHeldIn) activePane = null;
    }, ms);
  };
  markScrollDriver = markActive;
  let syncGuardOwner: 'editor' | 'preview' | null = null;
  let syncGuardSeq = 0;
  let guardRaf1 = 0;
  let guardRaf2 = 0;
  let previewSettleSeq = 0;
  let previewSettleRaf = 0;
  let resizeRaf = 0;

  const cancelGuardRafs = () => {
    if (guardRaf1) {
      cancelAnimationFrame(guardRaf1);
      guardRaf1 = 0;
    }
    if (guardRaf2) {
      cancelAnimationFrame(guardRaf2);
      guardRaf2 = 0;
    }
  };
  const cancelPreviewSettle = () => {
    previewSettleSeq++;
    if (previewSettleRaf) {
      cancelAnimationFrame(previewSettleRaf);
      previewSettleRaf = 0;
    }
  };
  const armSyncGuard = (owner: 'editor' | 'preview') => {
    syncGuardOwner = owner;
    const seq = ++syncGuardSeq;
    cancelGuardRafs();
    guardRaf1 = requestAnimationFrame(() => {
      guardRaf1 = 0;
      guardRaf2 = requestAnimationFrame(() => {
        guardRaf2 = 0;
        if (seq === syncGuardSeq) syncGuardOwner = null;
      });
    });
  };
  const intentEvents = ['wheel', 'pointerdown', 'mousedown', 'touchstart', 'keydown'] as const;
  const editorIntent = (e: Event) => {
    if ((e.type === 'pointerdown' || e.type === 'mousedown') && (e as MouseEvent).button === 0) {
      pointerHeldIn = 'editor';
    }
    cancelPreviewSettle();
    markActive('editor');
  };
  const previewIntent = (e: Event) => {
    if ((e.type === 'pointerdown' || e.type === 'mousedown') && (e as MouseEvent).button === 0) {
      pointerHeldIn = 'preview';
    }
    markActive('preview');
  };
  const clearPointerHeld = () => {
    if (pointerHeldIn) {
      const held = pointerHeldIn;
      pointerHeldIn = null;
      markActive(held);
    }
  };
  for (const ev of intentEvents) {
    editor.addEventListener(ev, editorIntent, { passive: true, capture: true });
    preview.addEventListener(ev, previewIntent, { passive: true, capture: true });
  }
  window.addEventListener('pointerup', clearPointerHeld, { passive: true });
  window.addEventListener('mouseup', clearPointerHeld, { passive: true });
  window.addEventListener('pointercancel', clearPointerHeld, { passive: true });
  window.addEventListener('blur', clearPointerHeld, { passive: true });

  const onEditorScroll = () => {
    if (syncGuardOwner === 'preview' || activePane === 'preview') return;
    cancelPreviewSettle();
    const cmRef = editorRef.value as any;
    // Fractional: 12.5 = halfway down source line 12 (soft wrap included).
    let currentLine: number | null = null;
    if (cmRef?.getViewLine) {
      currentLine = cmRef.getViewLine();
    }
    if (!currentLine) return;

    const previewLines = getPreviewElementsByLine(preview);
    const idx = findAnchorIndex(previewLines, Math.floor(currentLine));
    if (idx < 0) {
      const emax = editor.scrollHeight - editor.clientHeight;
      const pmax = preview.scrollHeight - preview.clientHeight;
      if (emax > 0 && pmax > 0) {
        armSyncGuard('editor');
        preview.scrollTop = (editor.scrollTop / emax) * pmax;
      }
      return;
    }
    const wrapRect = preview.getBoundingClientRect();
    const a = previewLines[idx];
    const aTop = a.el.getBoundingClientRect().top;
    // Interpolate toward the next anchor by the *pixel* fraction the editor
    // has scrolled between the two anchors' lines. Pixel fractions (rather
    // than source-line fractions) keep the panes level even when the blocks
    // between anchors have very different heights in each pane (tall wrapped
    // paragraphs, images). Match the 8px top margin used by getViewLine() and
    // onPreviewScroll() so both directions agree to <= 1px.
    let target = aTop;
    const b = previewLines.find((e, i) => i > idx && e.line > a.line);
    if (b && currentLine > a.line) {
      let t: number | null = null;
      const yA = cmRef?.lineTopY ? cmRef.lineTopY(a.line) : null;
      const yB = cmRef?.lineTopY ? cmRef.lineTopY(b.line) : null;
      if (yA != null && yB != null && yB > yA) {
        const edAnchorY = editor.scrollTop > 0 ? editor.scrollTop + 8 : editor.scrollTop;
        t = Math.max(0, Math.min(1, (edAnchorY - yA) / (yB - yA)));
      } else {
        t = Math.min(1, (currentLine - a.line) / (b.line - a.line));
      }
      target = aTop + t * (b.el.getBoundingClientRect().top - aTop);
    }
    armSyncGuard('editor');
    preview.scrollTop += target - wrapRect.top - 8;
  };

  const syncEditorToCurrentPreview = (): boolean => {
    const cmRef = editorRef.value as any;
    const previewLines = getPreviewElementsByLine(preview);
    if (!previewLines.length) return false;
    const wrapTop = preview.getBoundingClientRect().top + 8;
    // Bracket the viewport top between two anchors, take the pixel fraction
    // scrolled between them, and scroll the editor to the same fraction
    // between the anchors' source lines — the mirror of onEditorScroll.
    // The anchor at the viewport top is the *last* one starting at or above
    // it — not the first whose box reaches it: a list, table or quote box
    // spans its whole body, so that picked the list's first line and threw
    // the editor back to where the list began.
    let i = -1;
    for (let k = 0; k < previewLines.length; k++) {
      if (previewLines[k].el.getBoundingClientRect().top <= wrapTop) i = k;
      else break;
    }
    if (i < 0) i = 0;
    const a = previewLines[i];
    const r = a.el.getBoundingClientRect();
    let targetLine: number = a.line;
    let t = 0;
    let b: { line: number } | null = null;
    const next = previewLines.find((e, k) => k > i && e.line > a.line);
    if (r.top < wrapTop && next) {
      const bTop = next.el.getBoundingClientRect().top;
      t = bTop > r.top ? Math.min(1, (wrapTop - r.top) / (bTop - r.top)) : 0;
      b = next;
      targetLine = a.line + t * (next.line - a.line);
    }
    const yA = cmRef?.lineTopY ? cmRef.lineTopY(a.line) : null;
    const yB = b && cmRef?.lineTopY ? cmRef.lineTopY(b.line) : null;
    if (yA != null && (t === 0 || (yB != null && yB > yA))) {
      const emax = Math.max(0, editor.scrollHeight - editor.clientHeight);
      const desired = Math.min(emax, Math.max(0, yA + (yB != null ? t * (yB - yA) : 0) - 8));
      if (Math.abs(desired - editor.scrollTop) <= 1.5) return false;
      armSyncGuard('preview');
      editor.scrollTop = desired;
      return true;
    }
    if (cmRef?.scrollToLine) {
      armSyncGuard('preview');
      cmRef.scrollToLine(targetLine);
      return true;
    }
    return false;
  };

  const onPreviewScroll = () => {
    if (syncGuardOwner === 'editor' || activePane === 'editor') return;
    const moved = syncEditorToCurrentPreview();
    if (!moved) return;
    // CodeMirror 6 estimates heights for unmeasured off-screen wrapped blocks
    // until the viewport actually lands on them, so a jump into a new section
    // can shift `lineTopY()` by 200-350px on the next measure frame. Run a
    // bounded post-measure settle pass (max 3 frames, cancelled on unmount or
    // newer scroll) so the editor converges to within ~1px.
    const seq = ++previewSettleSeq;
    if (previewSettleRaf) {
      cancelAnimationFrame(previewSettleRaf);
      previewSettleRaf = 0;
    }
    const settle = (remaining: number) => {
      previewSettleRaf = requestAnimationFrame(() => {
        previewSettleRaf = 0;
        if (
          seq !== previewSettleSeq ||
          activePane === 'editor' ||
          syncGuardOwner === 'editor' ||
          !editor.isConnected ||
          !preview.isConnected
        ) {
          return;
        }
        syncEditorToCurrentPreview();
        // Always finish the remaining settle frames even if this frame didn't
        // move: CodeMirror's scroll listener queues its measure rAF *after*
        // ours, so CM's HeightMap shift often lands later in frame 1 and is
        // only visible on frame 2.
        if (remaining > 1) {
          settle(remaining - 1);
        }
      });
    };
    settle(3);
  };

  editor.addEventListener('scroll', onEditorScroll, { passive: true });
  preview.addEventListener('scroll', onPreviewScroll, { passive: true });

  if (typeof ResizeObserver !== 'undefined') {
    let first = true;
    resizeObserver = new ResizeObserver(() => {
      // The initial callback fires on observe(); nothing has reflowed yet.
      if (first) { first = false; return; }
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (activePane || !editor.isConnected || !preview.isConnected) return;
        // At the very top the anchor math lands on the first heading, not on
        // the preview's own top padding — keep both panes flush instead.
        if (editor.scrollTop <= 0) {
          armSyncGuard('editor');
          preview.scrollTop = 0;
          return;
        }
        onEditorScroll();
      });
    });
    resizeObserver.observe(editor);
    resizeObserver.observe(preview);
  }
  syncEditorScroll = () => {
    cancelGuardRafs();
    cancelPreviewSettle();
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    syncGuardOwner = null;
    editor.removeEventListener('scroll', onEditorScroll);
    for (const ev of intentEvents) editor.removeEventListener(ev, editorIntent, true);
    window.removeEventListener('pointerup', clearPointerHeld);
    window.removeEventListener('mouseup', clearPointerHeld);
    window.removeEventListener('pointercancel', clearPointerHeld);
    window.removeEventListener('blur', clearPointerHeld);
  };
  syncPreviewScroll = () => {
    cancelGuardRafs();
    cancelPreviewSettle();
    syncGuardOwner = null;
    preview.removeEventListener('scroll', onPreviewScroll);
    for (const ev of intentEvents) preview.removeEventListener(ev, previewIntent, true);
    if (activeTimer) clearTimeout(activeTimer);
    markScrollDriver = null;
  };
}

// v4.3.0 issue #67: preserve scroll position across view-mode switches.
// User flow: scrolls down in preview → finds typo → flips to edit mode →
// previously snapped back to line 1, forcing them to find the spot again.
// We snapshot the "current top line" from whichever view is leaving the DOM,
// then scroll the newly mounted view(s) to that line so the cursor / reader
// stays in roughly the same place.
let lastSyncedPreviewScrollTop: number | null = null;

function getCurrentViewportAnchor(paneEl: Element, fromMode: string): ViewportLineAnchor | null {
  if (fromMode === 'preview' || fromMode === 'reading') {
    const preview = paneEl.querySelector('.pane--preview .preview-host') as HTMLElement | null;
    if (preview) {
      const list = getPreviewElementsByLine(preview);
      const wrapTop = preview.getBoundingClientRect().top;
      const viewH = preview.clientHeight || 600;
      for (let i = 0; i < list.length; i++) {
        const { line, el } = list[i];
        const r = el.getBoundingClientRect();
        if (r.bottom >= wrapTop + 8) {
          // #864 — When a tall block (image / HTML card) is mostly scrolled off
          // the top and the very next tagged block sits cleanly inside the upper
          // reading zone, anchor on that visible block instead of snapping back
          // to the top of the partially scrolled-past tall block.
          if (r.top < wrapTop - 24 && i + 1 < list.length) {
            const next = list[i + 1];
            const nr = next.el.getBoundingClientRect();
            if (nr.top >= wrapTop && nr.top <= wrapTop + viewH * 0.38) {
              return { line: next.line, offsetTop: Math.max(0, Math.round(nr.top - wrapTop)) };
            }
            if (next.line > line && r.height > 24) {
              const frac = Math.max(0, Math.min(0.95, (wrapTop + 12 - r.top) / r.height));
              const interpLine = Math.min(next.line - 1, Math.round(line + frac * (next.line - line)));
              return { line: Math.max(line, interpLine), offsetTop: 12 };
            }
          }
          return { line, offsetTop: Math.max(0, Math.round(r.top - wrapTop)) };
        }
      }
    }
    const mem = props.tab?.id ? tabViewportAnchorMemory.get(props.tab.id) : undefined;
    if (mem) return mem;
    const savedLine = props.tab?.id ? (tabTopLineMemory.get(props.tab.id) ?? null) : null;
    return savedLine != null ? { line: savedLine, offsetTop: 8 } : null;
  }
  // edit / liveEdit / split — prefer the active caret line's viewport offset (#487)
  const cmRef = editorRef.value as any;
  if (cmRef?.getViewportAnchor) {
    const anchor = cmRef.getViewportAnchor() as ViewportLineAnchor | null;
    if (anchor) return anchor;
  }
  const edLine = cmRef?.getViewLine ? cmRef.getViewLine() : null;
  if (edLine != null) return { line: edLine, offsetTop: 8 };
  const mem = props.tab?.id ? tabViewportAnchorMemory.get(props.tab.id) : undefined;
  if (mem) return mem;
  const savedLine = props.tab?.id ? (tabTopLineMemory.get(props.tab.id) ?? null) : null;
  return savedLine != null ? { line: savedLine, offsetTop: 8 } : null;
}

function restoreToLine(paneEl: Element, toMode: string, line: number, offsetTop = 8) {
  if (props.tab?.id && line >= 1) {
    tabTopLineMemory.set(props.tab.id, line);
    tabViewportAnchorMemory.set(props.tab.id, { line, offsetTop });
  }
  if (toMode === 'edit' || toMode === 'liveEdit' || toMode === 'split') {
    const cmRef = editorRef.value as any;
    if (cmRef?.scrollToLineAtOffset) cmRef.scrollToLineAtOffset(line, offsetTop);
    else if (cmRef?.scrollToLine) cmRef.scrollToLine(line);
  }
  if (toMode === 'preview' || toMode === 'reading' || toMode === 'split') {
    const preview = paneEl.querySelector('.pane--preview .preview-host') as HTMLElement | null;
    if (preview) {
      const list = getPreviewElementsByLine(preview);
      const idx = findAnchorIndex(list, line);
      const entry = idx >= 0 ? list[idx] : list[0];
      if (entry) {
        const elRect = entry.el.getBoundingClientRect();
        const wrapRect = preview.getBoundingClientRect();
        let inBlockOffset = 0;
        if (line > entry.line) {
          const next = idx >= 0 ? list.find((e, i) => i > idx && e.line > entry.line) : null;
          if (next) {
            const frac = Math.max(0, Math.min(1, (line - entry.line) / (next.line - entry.line)));
            inBlockOffset = frac * Math.max(0, next.el.getBoundingClientRect().top - elRect.top);
          } else {
            const totalLines = Math.max(line, (props.tab?.content || '').split('\n').length);
            const frac = Math.max(0, Math.min(1, (line - entry.line) / Math.max(1, totalLines - entry.line + 1)));
            inBlockOffset = frac * elRect.height;
          }
        }
        const safeOffset = Math.max(0, offsetTop);
        preview.scrollTop = Math.max(0, preview.scrollTop + (elRect.top + inBlockOffset - wrapRect.top) - safeOffset);
        lastSyncedPreviewScrollTop = preview.scrollTop;
        if (props.tab?.id) {
          previewScrollMemory.set(props.tab.id, preview.scrollTop);
        }
      }
    }
  }
}

watch(
  () => settings.viewMode,
  async (newMode, oldMode) => {
    // Snapshot the logical position + visual viewport offset from the OLD view
    // synchronously BEFORE v-show hides it (#487, #516).
    const paneEl = document.querySelector(`[data-pane-id="${props.paneId}"]`);
    const fromEditor = oldMode === 'edit' || oldMode === 'liveEdit' || oldMode === 'split';
    const toEditor = newMode === 'edit' || newMode === 'liveEdit' || newMode === 'split';
    let userScrolledPreview = false;
    if (oldMode === 'preview' && paneEl) {
      const prevEl = paneEl.querySelector('.pane--preview .preview-host') as HTMLElement | null;
      if (prevEl && lastSyncedPreviewScrollTop != null) {
        userScrolledPreview = Math.abs(prevEl.scrollTop - lastSyncedPreviewScrollTop) > 16;
      } else if (prevEl && prevEl.scrollTop > 16) {
        userScrolledPreview = true;
      }
    }
    const anchor =
      (paneEl ? getCurrentViewportAnchor(paneEl, oldMode) : null) ??
      (props.tab?.id ? (tabViewportAnchorMemory.get(props.tab.id) ?? null) : null);
    if (props.tab?.id && anchor && anchor.line >= 1) {
      tabTopLineMemory.set(props.tab.id, anchor.line);
      tabViewportAnchorMemory.set(props.tab.id, anchor);
      if (fromEditor && (newMode === 'preview' || newMode === 'reading')) {
        // Clear stale preview pixel memory so Preview.vue aligns to the current
        // editing line's viewport offset (#487).
        previewScrollMemory.delete(props.tab.id);
      }
    }
    // 100ms matches the existing settle window before bindScrollSync.
    await new Promise((r) => setTimeout(r, 100));
    if (!fromEditor && toEditor && !userScrolledPreview) {
      // #516 — Returning from Preview or Reading mode when the user did not
      // scroll away in Preview: restore the exact saved editor scroll + caret
      // anchor so the editing focus never jumps out of view.
      const cmRef = editorRef.value as any;
      cmRef?.restoreSavedScroll?.();
    } else if (anchor && anchor.line >= 1) {
      const newPaneEl = document.querySelector(`[data-pane-id="${props.paneId}"]`);
      if (newPaneEl) {
        restoreToLine(newPaneEl, newMode, anchor.line, anchor.offsetTop);
        if (newMode === 'preview') {
          // Re-assert once after images/diagrams settle in Preview (#487).
          setTimeout(() => {
            if (settings.viewMode !== 'preview') return;
            const pEl = document.querySelector(`[data-pane-id="${props.paneId}"]`);
            if (pEl) restoreToLine(pEl, 'preview', anchor.line, anchor.offsetTop);
          }, 160);
        }
      }
    }
    bindScrollSync();
  },
  { flush: 'sync' },
);

watch(() => settings.splitLiveSync, bindScrollSync);

watch(() => props.tab?.id, async () => {
  await new Promise((r) => setTimeout(r, 100));
  bindScrollSync();
});

let mountRestoreTimer: ReturnType<typeof setTimeout> | null = null;
let mountSyncTimer: ReturnType<typeof setTimeout> | null = null;

onMounted(() => {
  mountRestoreTimer = setTimeout(() => {
    mountRestoreTimer = null;
    const tabId = props.tab?.id;
    if (!tabId) return;
    const isEditorMode =
      settings.viewMode === 'edit' ||
      settings.viewMode === 'liveEdit' ||
      settings.viewMode === 'split';
    // Editor.vue owns exact caret + pixel-anchor scroll restoration whenever
    // tabCaretMemory has a snapshot; do not clobber it 110ms after mount.
    if (isEditorMode && tabCaretMemory.has(tabId)) return;
    const savedLine = tabTopLineMemory.get(tabId);
    if (savedLine && savedLine > 1) {
      const paneEl = document.querySelector(`[data-pane-id="${props.paneId}"]`);
      if (paneEl) restoreToLine(paneEl, settings.viewMode, savedLine);
    }
  }, 110);
  mountSyncTimer = setTimeout(() => {
    mountSyncTimer = null;
    bindScrollSync();
  }, 300);
  launchCursorRestore.schedule();
  window.addEventListener('solomd:outline-goto', onOutlineGotoEvent);
  window.addEventListener('solomd:anchor-goto', onAnchorGotoEvent);
  window.addEventListener('solomd:insert-markdown', onInsertMarkdownEvent);
  window.addEventListener('solomd:script-editor-call', onScriptEditorCallEvent);
  window.addEventListener('solomd:insert-image-path', onInsertImagePathEvent);
  window.addEventListener('solomd:insert-image-url', onInsertImageUrlEvent);
  window.addEventListener('solomd:insert-image-bytes', onInsertImageBytesEvent);
  window.addEventListener('solomd:upload-local-images', onUploadLocalImagesEvent);
  window.addEventListener('solomd:editor-find', onEditorFindEvent);
  window.addEventListener('solomd:preview-search', onPreviewSearchEvent);
  window.addEventListener('solomd:fold', onFoldEvent);
  window.addEventListener('solomd:edit-table', onEditTableEvent);
  window.addEventListener('solomd:edit-formula', onEditFormulaEvent);
});

onBeforeUnmount(() => {
  clearSplitHover();
  cachedPreviewLinesEl = null;
  cachedPreviewLinesList = [];
  cancelMindmapJump();
  if (mountRestoreTimer) {
    clearTimeout(mountRestoreTimer);
    mountRestoreTimer = null;
  }
  if (mountSyncTimer) {
    clearTimeout(mountSyncTimer);
    mountSyncTimer = null;
  }
  launchCursorRestore.cancel();
  syncEditorScroll?.();
  syncPreviewScroll?.();
  resizeObserver?.disconnect();
  resizeObserver = null;
  document.body.classList.remove('split-divider--dragging');
  window.removeEventListener('solomd:outline-goto', onOutlineGotoEvent);
  window.removeEventListener('solomd:anchor-goto', onAnchorGotoEvent);
  window.removeEventListener('solomd:insert-markdown', onInsertMarkdownEvent);
  window.removeEventListener('solomd:script-editor-call', onScriptEditorCallEvent);
  window.removeEventListener('solomd:insert-image-path', onInsertImagePathEvent);
  window.removeEventListener('solomd:insert-image-url', onInsertImageUrlEvent);
  window.removeEventListener('solomd:insert-image-bytes', onInsertImageBytesEvent);
  window.removeEventListener('solomd:upload-local-images', onUploadLocalImagesEvent);
  window.removeEventListener('solomd:editor-find', onEditorFindEvent);
  window.removeEventListener('solomd:preview-search', onPreviewSearchEvent);
  window.removeEventListener('solomd:fold', onFoldEvent);
  window.removeEventListener('solomd:edit-table', onEditTableEvent);
  window.removeEventListener('solomd:edit-formula', onEditFormulaEvent);
});

defineExpose({ gotoLine, editorRef });

// #350 — preview mode has no editor cursor to follow, so hand the preview's
// reading position to the outline instead. Split mode keeps the cursor.
function onPreviewTopline(line: number) {
  if (settings.viewMode !== 'preview') return;
  window.dispatchEvent(new CustomEvent('solomd:preview-topline', {
    detail: { line, paneId: props.paneId, tabId: props.tab?.id },
  }));
}

// #951 — Bidirectional Outline <-> NoteMindmap selection sync.
function onMindmapSelectLine(line: number) {
  if (!showMindmap.value || !isFocused.value) return;
  window.dispatchEvent(new CustomEvent('solomd:mindmap-select-line', {
    detail: { line, paneId: props.paneId },
  }));
}

function onOutlineGotoEvent(e: Event) {
  const { line, paneId, query, regex, caseSensitive } = (e as CustomEvent).detail;
  if (paneId !== props.paneId) return;
  gotoLine(
    line,
    typeof query === 'string' ? query : undefined,
    regex || caseSensitive ? { regex: !!regex, caseSensitive: !!caseSensitive } : undefined,
  );
}

/** #667 — Resolve `#anchor` intra-document heading/footnote links across
 *  Live Edit, Source, Split, and Preview modes. */
function pulseHighlightElement(el: Element | null) {
  if (!(el instanceof HTMLElement)) return;
  el.classList.remove('md-jump-highlight');
  void el.offsetWidth;
  el.classList.add('md-jump-highlight');
  window.setTimeout(() => {
    el.classList.remove('md-jump-highlight');
  }, 1800);
}

function onAnchorGotoEvent(e: Event) {
  const detail = (e as CustomEvent).detail ?? {};
  const targetPaneId = typeof detail.paneId === 'string' && detail.paneId ? detail.paneId : null;
  if (targetPaneId ? targetPaneId !== props.paneId : !isFocused.value) return;
  if (!props.tab) return;
  if (typeof detail.targetPath === 'string' && detail.targetPath) {
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    if (!props.tab.filePath || norm(props.tab.filePath) !== norm(detail.targetPath)) return;
  }
  const raw = String(detail.anchor ?? '').trim();
  if (!raw) return;
  const shouldHighlight = Boolean(detail.highlight);
  let decoded = raw;
  if (!detail.decoded) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      /* keep raw */
    }
  }
  const targetSlug = slugify(decoded);
  const targetLower = decoded.trim().toLowerCase();
  const root = contentEl.value;

  // #825 — Obsidian block reference (`^blockid`): jump to the line carrying `^blockid`
  // and highlight the target block in Preview / Live Edit.
  if (decoded.startsWith('^') && decoded.length > 1) {
    const blockId = decoded.slice(1).trim();
    const blockLine = findBlockIdLine(props.tab.content || '', blockId);
    if (blockLine) {
      gotoLine(blockLine);
      if (root) {
        const marker =
          root.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`) ??
          root.querySelector(`[id="block-${CSS.escape(blockId)}"]`);
        const blockEl =
          marker?.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, tr, div[data-source-line]') ??
          marker ??
          root.querySelector(`[data-source-line="${blockLine}"]`);
        if (blockEl) {
          blockEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          pulseHighlightElement(blockEl);
        }
      }
      return;
    }
  }

  // 1. Try matching a heading in the current Markdown document via extractOutline.
  const headings = extractOutline(props.tab.content || '');
  const matched =
    headings.find((h) => h.slug === raw || h.slug === decoded || h.slug === targetSlug) ??
    headings.find((h) => h.text.trim().toLowerCase() === targetLower);
  if (matched) {
    gotoLine(matched.line);
    if (shouldHighlight && root) {
      const headingEl =
        root.querySelector(`[id="${CSS.escape(matched.slug)}"]`) ??
        root.querySelector(`[data-source-line="${matched.line}"]`);
      pulseHighlightElement(headingEl);
    }
    return;
  }

  // 2. Fallback for footnotes (`#fn1`) or custom `<a id="...">` in Preview DOM.
  if (root) {
    for (const cand of [raw, decoded, targetSlug]) {
      if (!cand) continue;
      const el = root.querySelector(`[id="${CSS.escape(cand)}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        if (shouldHighlight) pulseHighlightElement(el);
        return;
      }
    }
  }
}

function onInsertMarkdownEvent(e: Event) {
  const detail = (e as CustomEvent).detail ?? {};
  const { snippet, paneId, mode, replaceFrom, replaceTo } = detail;
  if (paneId && paneId !== props.paneId) return;
  if (!paneId && !isFocused.value) return;
  const ed = editorRef.value as unknown as {
    insertMarkdown?: (s: string) => void;
    applyAiEdit?: (p: {
      snippet: string;
      mode?: 'insert' | 'replace-selection' | 'replace-range' | 'replace-all' | 'append';
      replaceFrom?: number;
      replaceTo?: number;
    }) => void;
  } | null;
  if (mode && mode !== 'insert' && ed?.applyAiEdit) {
    ed.applyAiEdit({ snippet, mode, replaceFrom, replaceTo });
  } else {
    ed?.insertMarkdown?.(snippet);
  }
}

// #888 — script snippet runtime asks the active editor to read/modify content.
function onScriptEditorCallEvent(e: Event) {
  const detail = ((e as CustomEvent).detail ?? {}) as {
    id?: string;
    paneId?: string;
    method?: string;
    args?: unknown;
  };
  const paneId = typeof detail.paneId === 'string' && detail.paneId ? detail.paneId : null;
  if (paneId ? paneId !== props.paneId : !isFocused.value) return;
  const id = String(detail.id ?? '');
  if (!id) return;
  let response: { id: string; ok: boolean; result?: unknown; error?: string };
  try {
    const ed = editorRef.value as unknown as {
      scriptApi?: (method: string, args?: unknown) => unknown;
    } | null;
    if (!ed?.scriptApi) throw new Error('Editor is not ready');
    const result = ed.scriptApi(String(detail.method ?? ''), detail.args);
    response = { id, ok: true, result };
  } catch (err) {
    response = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  window.dispatchEvent(new CustomEvent('solomd:script-editor-response', { detail: response }));
}

function onInsertImagePathEvent(e: Event) {
  const { path, paneId } = (e as CustomEvent).detail;
  if (paneId !== props.paneId) return;
  const ed = editorRef.value as unknown as { insertImageFromPath?: (p: string) => void } | null;
  ed?.insertImageFromPath?.(path);
}

function onInsertImageUrlEvent(e: Event) {
  const { url, alt, paneId } = (e as CustomEvent).detail;
  if (paneId !== props.paneId) return;
  const ed = editorRef.value as unknown as { insertImageUrl?: (u: string, a?: string) => void } | null;
  ed?.insertImageUrl?.(url, alt || '');
}

function onInsertImageBytesEvent(e: Event) {
  const detail = ((e as CustomEvent).detail ?? {}) as { bytes?: unknown; paneId?: string };
  if (detail.paneId && detail.paneId !== props.paneId) return;
  if (!(detail.bytes instanceof Uint8Array)) return;
  const ed = editorRef.value as unknown as { insertDrawing?: (bytes: Uint8Array) => void } | null;
  ed?.insertDrawing?.(detail.bytes);
}

function onUploadLocalImagesEvent(e: Event) {
  const { paneId } = (e as CustomEvent).detail;
  if (paneId !== props.paneId) return;
  const ed = editorRef.value as unknown as { uploadLocalImages?: () => void } | null;
  ed?.uploadLocalImages?.();
}

function onEditorFindEvent(e: Event) {
  const detail = (e as CustomEvent).detail || {};
  const { paneId, step } = detail;
  // No paneId → the focused pane handles it.
  if (paneId && paneId !== props.paneId) return;
  if (!paneId && !isFocused.value) return;
  const ed = editorRef.value as unknown as {
    openFind?: (replace?: boolean) => void;
    stepFind?: (dir: 1 | -1) => void;
  } | null;
  if (step === 1 || step === -1) {
    ed?.stepFind?.(step);
    return;
  }
  ed?.openFind?.(!!detail.replace);
}

/** Formula editor — same focused-pane routing as find. */
function onEditFormulaEvent(e: Event) {
  const { paneId } = (e as CustomEvent).detail || {};
  if (paneId && paneId !== props.paneId) return;
  if (!paneId && !isFocused.value) return;
  const ed = editorRef.value as unknown as { openFormulaAtCursor?: () => void } | null;
  ed?.openFormulaAtCursor?.();
}

/** Grid table editor — same focused-pane routing as find. */
function onEditTableEvent(e: Event) {
  const { paneId } = (e as CustomEvent).detail || {};
  if (paneId && paneId !== props.paneId) return;
  if (!paneId && !isFocused.value) return;
  const ed = editorRef.value as unknown as { openTableAtCursor?: () => void } | null;
  ed?.openTableAtCursor?.();
}

/** Heading & code-block folding — same focused-pane routing as find (#fold). */
function onFoldEvent(e: Event) {
  const { paneId, action, level } = (e as CustomEvent).detail || {};
  if (paneId && paneId !== props.paneId) return;
  if (!paneId && !isFocused.value) return;
  const act = action || 'toggle';
  const ed = editorRef.value as unknown as {
    applyFold?: (a: string, l?: number) => void;
  } | null;
  const pv = previewRef.value as unknown as {
    applyFold?: (a: string, l?: number) => void;
  } | null;
  ed?.applyFold?.(act, level);
  pv?.applyFold?.(act, level);
}

function onPreviewSearchEvent(e: Event) {
  if (settings.viewMode === 'reading') return;
  const { paneId, step } = (e as CustomEvent).detail || {};
  if (paneId !== props.paneId) return;
  const pv = previewRef.value as unknown as {
    openSearch?: () => void;
    stepSearch?: (dir: 1 | -1) => void;
  } | null;
  if (step === 1 || step === -1) {
    pv?.stepSearch?.(step);
    return;
  }
  pv?.openSearch?.();
}
</script>

<template>
  <!-- #279 — "现在都一样看着有点累": side by side, the two panes are the same
       surface, so the split reads as one wide column. The opt-in class lifts
       the preview a shade; it only applies when BOTH panes are on screen,
       because there is nothing to tell apart otherwise. -->
  <div
    ref="contentEl"
    class="pane-content"
    :class="{
      'pane-content--distinct': settings.distinctSplitPanes && showEditor && showPreview,
    }"
  >
    <div
      class="pane pane--editor"
      v-if="tab"
      v-show="showEditor"
      :style="editorPaneStyle"
      @pointermove="onEditorPointerMove"
      @pointerleave="clearSplitHover"
      @pointerdown.capture="launchCursorRestore.userIntent"
      @touchstart.capture.passive="launchCursorRestore.userIntent"
      @keydown.capture="launchCursorRestore.userIntent"
      @wheel.capture.passive="launchCursorRestore.userIntent"
    >
      <div
        v-if="isSplit && editorHoverBand"
        class="split-hover-band"
        :style="{ top: `${editorHoverBand.top}px`, height: `${editorHoverBand.height}px` }"
      />
      <div class="editor-stage">
        <Editor
          :key="editorImplementationKey"
          ref="editorRef"
          :tab="tab"
          :focus-mode="settings.focusMode"
          :typewriter-mode="settings.typewriterMode"
          :spell-check="settings.spellCheck"
          @cursor="onCursor"
          @selection="onSelection"
        />
        <Minimap
          v-if="settings.showEditorMinimap"
          variant="editor"
          :text="tab.content"
          scroller-selector=".cm-scroller, .plain-block-editor, .plain-editor"
          :width="settings.minimapWidth"
          :label="isZhLocale ? '文档缩略图（点击或拖动跳转，滚轮滚动）' : 'Document minimap (click or drag to jump, wheel to scroll)'"
        />
      </div>
    </div>
    <!-- #367 — draggable divider between editor and preview. -->
    <div
      v-if="isSplit && tab"
      class="split-divider"
      :class="{ 'split-divider--active': dragRatio != null }"
      role="separator"
      aria-orientation="vertical"
      tabindex="0"
      :aria-label="t('settings.splitDividerLabel')"
      :aria-valuenow="Math.round(effectiveRatio)"
      :aria-valuemin="SPLIT_RATIO_MIN"
      :aria-valuemax="SPLIT_RATIO_MAX"
      :title="t('rightSidebar.dragToResize')"
      @pointerdown="onDividerPointerDown"
      @dblclick="resetSplitRatio"
      @keydown="onDividerKeydown"
    />
    <div
      class="pane pane--mindmap"
      v-if="showMindmap && tab"
    >
      <NoteMindmapView
        ref="mindmapRef"
        :tab="tab"
        @jump-to-line="onMindmapJumpToLine"
        @select-line="onMindmapSelectLine"
      />
    </div>
    <div
      class="pane pane--preview"
      v-if="showPreview && tab"
      @pointermove="onPreviewPointerMove"
      @pointerleave="clearSplitHover"
    >
      <HtmlPreview
        v-if="isHtml"
        :source="previewSource"
        :file-name="tab.fileName"
        :file-path="tab.filePath"
      />
      <ExcalidrawFileView
        v-else-if="isExcalidraw"
        :tab="tab"
      />
      <div v-else class="preview-stage">
        <Preview
          ref="previewRef"
          :source="previewSource"
          :file-path="tab.filePath"
          :tab-id="tab.id"
          @topline="onPreviewTopline"
        />
        <Minimap
          v-if="settings.showPreviewMinimap"
          variant="preview"
          :text="previewSource"
          scroller-selector=".preview-host"
          content-selector=".preview-content"
          :width="settings.minimapWidth"
          :label="isZhLocale ? '预览缩略图（点击或拖动跳转，滚轮滚动）' : 'Preview minimap (click or drag to jump, wheel to scroll)'"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.pane-content {
  flex: 1;
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
/* #168 phone layout for these panes lives in styles/main.css — a scoped
   block can't reach it: `:global(.x) .y` compiles down to `.x` here. */
.pane {
  flex: 1;
  min-width: 0;
  height: 100%;
  position: relative;
}
/* #892 — editor/preview pane + optional minimap share the pane width. */
.editor-stage,
.preview-stage {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.editor-stage > :deep(.cm-host),
.editor-stage > :deep(.plain-host),
.preview-stage > :deep(.preview-host) {
  flex: 1 1 auto;
  min-width: 0;
  width: auto;
  height: 100%;
}
.split-hover-band {
  position: absolute;
  left: 0;
  right: 0;
  pointer-events: none;
  z-index: 2;
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border-left: 2px solid color-mix(in srgb, var(--accent) 45%, transparent);
  transition: top 0.05s ease-out, height 0.05s ease-out;
}
.pane--preview :deep(.split-hover-block) {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border-radius: 4px;
  box-shadow: -3px 0 0 0 color-mix(in srgb, var(--accent) 45%, transparent);
  transition: background 0.1s ease-out;
}
.pane--editor + .pane--preview {
  border-left: var(--bd-hair);
}
/* The divider is the line between the panes now; without this the preview
   host's own left border doubles it. */
.split-divider + .pane--preview :deep(.preview-host) {
  border-left: none;
}
/* #367 / 5.0 — a hairline with a small, always-visible grip in the middle
   (docs/v5-ui-spec.md, split board). 1px of layout so the editor's
   `splitRatio`% stays exact; the ::before is a 9px invisible hit zone. Hover
   and drag deepen the line and the grip rather than painting the accent —
   the divider is furniture, not a call to action. */
.split-divider {
  flex: 0 0 var(--hair-w, 1px);
  position: relative;
  z-index: 6;
  background: var(--hairline);
  cursor: col-resize;
  touch-action: none;
  outline: none;
  transition: background var(--dur-fast) var(--ease-out);
}
.split-divider::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  right: -4px;
}
.split-divider::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 5px;
  height: 28px;
  transform: translate(-50%, -50%);
  border-radius: 3px;
  background: var(--fill-2);
  transition: background var(--dur-fast) var(--ease-out), height var(--dur-fast) var(--ease-out);
}
.split-divider:hover,
.split-divider--active {
  background: var(--fill-2);
}
.split-divider:hover::after,
.split-divider--active::after {
  background: var(--text-3);
  height: 36px;
}
.split-divider:focus-visible::after {
  background: var(--accent);
}
</style>
