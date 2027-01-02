<script lang="ts">
let nextEditorUid = 1;
let lastFocusedEditorUid = 0;
const mountedEditorsByUid = new Map<
  number,
  { getTabId: () => string; getRootEl: () => HTMLElement | null }
>();
</script>

<script setup lang="ts">
import { ref, shallowRef, onMounted, onBeforeUnmount, watch, computed, nextTick } from 'vue';
import { EditorState, Compartment, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, rectangularSelection, crosshairCursor } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, undo as cmUndo, redo as cmRedo, addCursorAbove, addCursorBelow } from '@codemirror/commands';
import { searchKeymap, search, openSearchPanel, closeSearchPanel, getSearchQuery, setSearchQuery, searchPanelOpen, selectNextOccurrence } from '@codemirror/search';
import { createFindPanel, setFindPanelReplaceExpanded, selectAllOccurrencesCommand, stepFindPanel, type FindPanelLabels } from '../lib/cm-find-panel';
import { semanticSearchText } from '../lib/semantic-search';
import { tabCaretMemory, tabTopLineMemory, type TabCaretSnapshot } from '../lib/scroll-memory';
import { syntaxHighlighting, defaultHighlightStyle, indentOnInput, bracketMatching, indentUnit, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { cjkFriendlyEmphasis } from '../lib/cm-cjk-emphasis';
import { bindMermaidInteractions, renderMermaidCached } from '../lib/mermaid-lazy';
import { parseInsertSnippet } from '../lib/insert-snippet';
// The grammar imports and the `codeLanguages` list they feed now live in
// `lib/code-languages.ts`: the ``` fence-language picker (#297) derives its
// catalogue from that same list, so there is only one copy to keep in sync.
import { codeLanguages, loadPlainLanguageExtension } from '../lib/code-languages';
import { openImageOverlay } from '../lib/image-overlay';
import {
  copyDiagramSvgToClipboard,
  openChartContextMenu,
  openDiagramSourceDialog,
  replaceDiagramSource,
} from '../lib/diagram-actions';
import { fenceLanguageComplete, fenceLanguageExtension } from '../lib/cm-fence-completion';
import { computeAutoCloseFence, filterFenceLanguages, isInsideFenceBefore, matchFenceOpener } from '../lib/fence-languages';
import { vim, Vim, getCM } from '@replit/codemirror-vim';
import { cmThemeFor, mermaidThemeFor, activeLineExtension } from '../lib/themes';
import { registerPlainSelectionGetter } from '../lib/plain-selection';
import { applyTableCellMarkers, renderPlainVisibleMarkers, renderPlainMirror } from '../lib/plain-markers';
import {
  parseClosedCodeFence,
  rebuildCodeFenceBody,
  rebuildCodeFenceLang,
  renderPlainCodeMirror,
  type ParsedCodeFence,
} from '../lib/plain-code-fence';
import { getHljs } from '../lib/render-deps';
import {
  headingFoldExtension,
  toggleHeadingFoldAtCursor,
  foldAllHeadings,
  unfoldAllFolds,
  foldHeadingsToLevel,
  foldAllCodeBlocks,
  unfoldAllCodeBlocks,
} from '../lib/cm-heading-fold';
import { findTableSpan, parseTable, serializeTable } from '../lib/markdown-table';
import { findMathSpanAt, collectLabels } from '../lib/equations';
import { openFormulaEditor } from '../lib/formula-editor-bus';
import { openTableEditor } from '../lib/table-editor-bus';
import {
  scanHeadings,
  foldedCharRanges,
  remapFolds,
  type FoldAnchor,
  type HeadingSpan,
} from '../lib/heading-fold';
import {
  EDITOR_COMMANDS,
  MARKDOWN_ONLY_COMMANDS,
  autoNumberHeadings,
  dedentCodeBlockSelection,
  deleteWord as deleteWordEdit,
  indentCodeBlockPaste,
  selectCodeBlockBody,
  selectLine as selectLineRange,
  selectWord as selectWordRange,
  shiftHeading,
  type EditorCommand,
} from '../lib/editor-commands';
import { CursorHistoryQueue } from '../lib/cursor-history';
import { caretRowInfo, caretTopPx, caretPointPx, lastVisualRowStart, firstVisualRowEnd, measureLineHeights, offsetAtPoint, selectionBoxPx, selectionClientRects } from '../lib/textarea-metrics';
import {
  safeCursorLineBoundaryBackward,
  safeSelectLineBoundaryBackward,
  safeCursorLineBoundaryForward,
  safeSelectLineBoundaryForward,
} from '../lib/cm-line-boundary';
import { activeParagraphLines, lineAt } from '../lib/focus-paragraph';
import { transformCase, nextCaseInCycle, caseTargetRange, type CaseMode } from '../lib/text-case';
import { applyFormat, applyHighlightColor, applyTextColor, FORMAT_KINDS, listIndentEdit, type FormatKind } from '../lib/md-format';
import { useFormatHints } from '../composables/useFormatHints';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore, buildEditorFontStack, themeFamily } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { useWorkspaceStore } from '../stores/workspace';
import { usePhoneStore } from '../stores/phone';
import { isNarrowViewport } from '../composables/useViewport';
import type { Tab } from '../types';
import { livePreviewExtension, richHighlightOnly } from '../lib/cm-live-preview';
import { liveEditExtension, setLiveEditCodeRunConfig, setLiveEditCopyLabel } from '../lib/cm-live-render';
import { inlineMathSyntax } from '../lib/cm-inline-math';
import { pdfPageBreaksExtension } from '../lib/pdf-page-breaks';
import {
  liveBlocksExtension,
  liveBlocksTheme,
  externalSearchHighlightExtension,
  setExternalSearchQueryEffect,
  setExternalSearchOptionsEffect,
  extractImageRoot,
  findTableCellOffsetInLine,
  bindDomTableCellEditor,
  getActiveTableCellSession,
  applyFormatToActiveTableCell,
  execClipboardActionInActiveTableCell,
  requestTableCellFocus,
  resetBlockFoldOverridesEffect,
  getNoteEmbedSelectedText,
  type DomTableEditorHandle,
} from '../lib/cm-live-blocks';
import { installStableTextMetrics } from '../lib/cm-stable-scroll';
import { applySearchMarksIn, clearSearchMarksIn, findPreviewHitsInText } from '../lib/preview-search-hits';
import { HEADER_ROW, commonIndent } from '../lib/table-cell-edit';
import { findTldrawFences, replaceBoardSnapshot } from '../lib/tldraw-board';
import { findExcalidrawFences } from '../lib/excalidraw';
import { findMarkmapFences, replaceMarkmapFence } from '../lib/mindmap-edit';
import {
  buildScriptEditorSnapshot,
  lineInfoAtPos,
  lineInfoByNumber,
  paragraphRangeAtPos,
} from '../lib/snippet-script';
import { convertPunctuation, convertTypedPunctuationChar } from '../lib/punctuation';
import { dragAwareExtension } from '../lib/cm-drag-aware';
import { imagePasteExtension, insertImageFromPath as cmInsertImageFromPath, imageTextFromPath, handleTextareaImagePaste, getPlainTextFromClipboardData, readClipboardTextFallback, saveImageBytes, type ImagePasteOptions } from '../lib/cm-image-paste';
import {
  markdownImage,
  encodeImageDestination,
  resizeMarkdownImageLine,
  isStandaloneImageLine,
} from '../lib/md-image-url';
import { resolveUploader, uploadImage, type ImageUploadSettings } from '../lib/image-upload';
import { focusModeExtension, typewriterModeExtension } from '../lib/cm-focus-mode';
import { wikilinkExtension, wikilinkComplete } from '../lib/cm-wikilink';
import { tagAutocompleteExtension, tagComplete } from '../lib/cm-tag-autocomplete';
import { citationsExtension, citationCompleteSource } from '../lib/cm-citations';
import { autocompletion } from '@codemirror/autocomplete';
import { aiRewriteExtension } from '../lib/cm-ai-rewrite';
import { applyVimrcMappings } from '../lib/vimrc';
import { invoke } from '@tauri-apps/api/core';
import { cmKeyOwnedByApp, combosFor, toCodeMirrorKey, eventToCombo, resolveBindings, layoutLetterForCode } from '../lib/keybindings';
import {
  docParagraphStarts,
  nextParagraphStart,
  paragraphRangeInBlock,
  prevParagraphStart,
  selectionEnds,
} from '../lib/plain-nav';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { slashCommandsExtension } from '../lib/cm-slash-commands';
import { useI18n } from '../i18n';
import { spellcheckExtension } from '../lib/cm-spellcheck';
import { spellcheckTheme } from '../lib/cm-spellcheck-theme';
import { languagetoolExtension, languagetoolHitAt, type LtHit } from '../lib/cm-languagetool';
import { languagetoolCoversSpelling, ltAddWord, ltDisableRule, ltIgnore, matchWords } from '../lib/languagetool';
import { usePandocExport } from '../composables/usePandocExport';
import type { CitationEntry } from '../lib/citations';
import { taskListExtension } from '../lib/cm-task-list';
import { imeCompositionGuard, isImeComposingActive } from '../lib/cm-ime-guard';
import {
  sessionRestoreExtension,
  readSession,
  clearSession,
} from '../lib/cm-session-restore';
import {
  renderMarkdown,
  extractImageRoot as extractMarkdownImageRoot,
  scanMarkdownCodeLines,
} from '../lib/markdown';
import { splitPlainMarkdownBlocks } from '../lib/plain-blocks';
import { useRenderDepsVersion } from '../composables/useRenderDepsVersion';
import { attachCodeCopyButtons, setAllCodeBlocksFolded } from '../lib/code-copy';
import { plantumlSvgUrl } from '../lib/plantuml';
import { stableClickSelection } from '../lib/cm-stable-click';
import { isPointInDomSelection, isPointInRects, isTextareaMirrorRange, reliableTextDragExtension } from '../lib/cm-text-drag';
import { focusCodeMirrorWithoutScroll, preservePointerFocusScroll } from '../lib/cm-preserve-focus';
import { cjkDoubleClickSelection } from '../lib/cm-cjk-dblclick';
import { installSvgImageFallbacks, rewriteImageUrls } from '../lib/image-resolve';
import { computeMinimalTextChange, findNearestAnchorLine } from '../lib/external-reload-scroll';
import { SLASH_BLOCKS, filterBlocks, expandSnippet, indentExpandedSnippet, slashCategoryTitle, type SlashCategory } from '../lib/slash-blocks';
import { classifyProseLineText, convertLineBlockType, shouldAllowHoverBlockBadge, type BlockConvertTarget, type DetectedBlockKind } from '../lib/block-switcher';
import BlockTypeMenu from './BlockTypeMenu.vue';
import { useAgentPanelStore } from '../stores/agentPanel';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { isWindowsEditorRuntime, shouldUsePlainWindowsEditor } from '../lib/platform';
import { isAndroid, isIOS, isMobile, usesCommandKey } from '../lib/platform';
import SelectionBubble, { type BubbleSelection } from './SelectionBubble.vue';
import TableToolbar from './TableToolbar.vue';
import { applyTableAction, cellRange, cellStart, colAfterAction, rowAfterAction, tableAt, tableDeleteRange, type TableAction, type TableToolbarState } from '../lib/table-toolbar';
import { lineContext, nextHeadingKind, type Box } from '../lib/selection-bubble';
import EditorContextMenu, { type EditorMenuAction, type EditorMenuSpell } from './EditorContextMenu.vue';
import { lookupMisspelling, addToSpellDict } from '../lib/spell-suggest';
import { copyImageElement } from '../lib/image-clipboard';
import { writeText as writeClipboardTextPlugin } from '@tauri-apps/plugin-clipboard-manager';
import {
  computeListContinuation,
  computeListSoftBreak,
  isLazyListContinuationLine,
  repairIndentedFenceEdit,
} from '../lib/list-continuation';
import { mapPos, renumberAfterEdit, renumberChanges } from '../lib/list-renumber';
import { findMarkdownLinkAt, openMarkdownHref, openRenderedLink } from '../lib/link-open';

// Incremental find. CoreMirror's search panel only scrolls to a match when you
// press Enter / click Next — typing in the field just repaints the highlights
// in place. On a long document the nearest match stays off-screen, so it looks
// like find "found nothing" even though it did (reported: "Ctrl+F 弹出来的搜索框
// 不会定位到文本所在的位置"). Browsers, VS Code and Typora all scroll to the first
// match as you type; this restores that. We only scroll the match into view —
// the editor selection is left untouched so we never fight the caret or an
// in-progress IME composition, and pressing Enter afterwards still walks matches
// from the current position exactly as before.
function firstMatch(query: ReturnType<typeof getSearchQuery>, view: EditorView, from: number) {
  // Nearest match at/after the cursor; wrap to the top if there's none below.
  const forward = query.getCursor(view.state, from).next();
  if (!forward.done) return forward.value;
  const wrapped = query.getCursor(view.state, 0, from).next();
  return wrapped.done ? null : wrapped.value;
}

let cmFindAnchor = 0;

const incrementalFindScroll = EditorView.updateListener.of((update) => {
  const wasOpen = searchPanelOpen(update.startState);
  const isOpen = searchPanelOpen(update.state);
  if (!wasOpen && isOpen) {
    cmFindAnchor = update.startState.selection.main.from;
  }
  const queryUpdated = update.transactions.some((tr) => tr.effects.some((e) => e.is(setSearchQuery)));
  if (!queryUpdated && isOpen && update.selectionSet && update.view.hasFocus) {
    cmFindAnchor = update.state.selection.main.from;
  }
  if (!queryUpdated || !isOpen) return;
  const query = getSearchQuery(update.state);
  if (!query.valid || !query.search) return;
  const view = update.view;
  const anchor = Math.max(0, Math.min(cmFindAnchor, view.state.doc.length));
  const match = firstMatch(query, view, anchor);
  if (!match) return;
  // Defer a frame (dispatching synchronously inside updateListener is unsupported)
  // and select the active match so `.cm-searchMatch-selected` highlights it
  // vividly, the panel counter reads `1/N`, and Enter steps directly to `2/N`.
  requestAnimationFrame(() => {
    if (!searchPanelOpen(view.state) || !getSearchQuery(view.state).eq(query)) return;
    view.dispatch({
      selection: { anchor: match.from, head: match.to },
      effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
    });
  });
});

type PlainBlock = {
  id: string;
  start: number;
  end: number;
  text: string;
  hasTrailingNewline: boolean;
  html: string;
  isTable?: boolean;
  isTableBlock?: boolean;
  isMermaid?: boolean;
  /** #774 — fenced code block: keep monospace card styling while editing. */
  isCodeFence?: boolean;
  /** #774 — parsed closed fenced code block for Typora-style body-only live
   * editing (hides raw ``` fences when `alwaysShowMarkers` is off). */
  codeFence?: ParsedCodeFence | null;
  /** #774 — syntax-highlighted `<code class="hljs">` HTML mirrored under the
   * transparent code-body `<textarea>` while the block is active. */
  codeMirrorHtml?: string;
  /** #561 — a standalone image line: source stays visible next to the picture. */
  isImageBlock?: boolean;
  sourceCollapsed?: boolean;
  /** #698 — pure WYSIWYG: same-metrics source render with marker spans the
   * stylesheet hides; stacked under the transparent <textarea> while active. */
  mirrorHtml?: string;
  headingLevel?: number;
  startLine: number;
  lineCount: number;
};

const props = withDefaults(
  defineProps<{
    tab: Tab;
    focusMode?: boolean;
    typewriterMode?: boolean;
    spellCheck?: boolean;
  }>(),
  {
    focusMode: false,
    typewriterMode: false,
    spellCheck: true,
  },
);
const emit = defineEmits<{
  (e: 'cursor', line: number, col: number): void;
  (e: 'selection', text: string): void;
}>();

const tabs = useTabsStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const phone = usePhoneStore();
const workspaceIndex = useWorkspaceIndexStore();
const agentPanelStore = useAgentPanelStore();
const toasts = useToastsStore();
const { t } = useI18n();

/** Shared image paste/drop/insert options — file context + the configured
 *  image-host uploader (图床) + toast surface. Used by the CodeMirror paste
 *  extension, the plain-textarea paste path, and `insertImageFromPath`. */
function imagePasteOpts(): ImagePasteOptions {
  return {
    getFilePath: () => props.tab.filePath,
    getDocContent: () => props.tab.content,
    // #798 — Inside an opened `.mdz` / `.textpack` container, always route pasted
    // and dropped images into `assets/` with relative links so they stay bundled.
    getAttachmentMode: () => (props.tab.textpackPath ? 'shared' : settings.attachmentMode),
    getAssetsDirName: () => (props.tab.textpackPath ? 'assets' : settings.assetsDirName),
    getCustomPath: () => settings.attachmentCustomPath,
    getPastedImageFormat: () => settings.pastedImageFormat,
    getListMultiLinePasteMode: () => settings.listMultiLinePasteMode,
    transformPastedText: (text: string) =>
      settings.punctuationAutoConvert ? convertPunctuation(text, settings.punctuationTarget) : text,
    getUploader: (filename: string) =>
      resolveUploader(settings as unknown as ImageUploadSettings, filename),
    notify: (kind, key, params) => {
      const msg = t(key, params as Record<string, string | number>);
      if (kind === 'success') toasts.success(msg);
      else if (kind === 'error') toasts.error(msg);
      else toasts.info(msg);
    },
  };
}
const pandoc = usePandocExport();
let cachedCitations: CitationEntry[] = [];
pandoc.loadCitations().then((c) => { cachedCitations = c; }).catch(() => {});
watch(
  () => settings.workspaceBibliography,
  () => {
    pandoc.invalidateCitationsCache();
    pandoc.loadCitations().then((c) => { cachedCitations = c; }).catch(() => {});
  },
);

const host = ref<HTMLDivElement | null>(null);
let view: EditorView | null = null;
const editorUid = nextEditorUid++;

function markEditorFocused() {
  lastFocusedEditorUid = editorUid;
}

function getEditorRootEl(): HTMLElement | null {
  return usePlainWindowsEditor ? plainHostEl.value : host.value;
}

function isPrimaryActiveEditor(): boolean {
  if (!props.tab || props.tab.id !== tabs.activeId) return false;
  const sameTabEditors: Array<{ uid: number; root: HTMLElement | null }> = [];
  for (const [uid, entry] of mountedEditorsByUid.entries()) {
    if (entry.getTabId() === props.tab.id) {
      sameTabEditors.push({ uid, root: entry.getRootEl() });
    }
  }
  if (sameTabEditors.length <= 1) {
    if (typeof document === 'undefined') return true;
    const allEditors = document.querySelectorAll('.cm-editor, .plain-host');
    if (allEditors.length <= 1) return true;
  }
  const myRoot = getEditorRootEl();
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  if (myRoot && activeEl && myRoot.contains(activeEl)) {
    lastFocusedEditorUid = editorUid;
    return true;
  }
  for (const other of sameTabEditors) {
    if (other.uid !== editorUid && other.root && activeEl && other.root.contains(activeEl)) {
      return false;
    }
  }
  if (lastFocusedEditorUid > 0 && sameTabEditors.some((e) => e.uid === lastFocusedEditorUid)) {
    return lastFocusedEditorUid === editorUid;
  }
  return sameTabEditors.length === 0 || sameTabEditors[0].uid === editorUid;
}
const cursorHistoryByTab = new Map<string, CursorHistoryQueue>();
function getCursorHistory(tabId = props.tab.id): CursorHistoryQueue {
  let q = cursorHistoryByTab.get(tabId);
  if (!q) {
    q = new CursorHistoryQueue(10);
    cursorHistoryByTab.set(tabId, q);
  }
  return q;
}
let cleanupRelayout: (() => void) | null = null;
let cleanupTransformCase: (() => void) | null = null;
let cleanupPlainSelection: (() => void) | null = null;
let contentSyncTimer: ReturnType<typeof setTimeout> | null = null;

const themeCompartment = new Compartment();
const langCompartment = new Compartment();
const wrapCompartment = new Compartment();
const lineNumCompartment = new Compartment();
const cursorCompartment = new Compartment();
// #344 — optional caret-line tint (the base theme paints .cm-activeLine clear).
const activeLineCompartment = new Compartment();
const fontSizeCompartment = new Compartment();
// #180 — the AI-rewrite chord is user-bindable; keep it reconfigurable.
const aiKeyCompartment = new Compartment();
// B4 — CodeMirror's own default/search keymap, minus every chord an app-level
// shortcut owns (see `cmKeyOwnedByApp`). Reconfigured when bindings change.
const baseKeymapCompartment = new Compartment();
function baseKeymap() {
  const overrides = { ...settings.keybindings };
  // When daily notes are disabled (and the user hasn't explicitly bound
  // `daily.openToday`), free `Mod+D` so CodeMirror's `selectNextOccurrence`
  // works out of the box like VS Code.
  if (!settings.dailyNotesEnabled && overrides['daily.openToday'] === undefined) {
    overrides['daily.openToday'] = null;
  }
  const underlineOwnsModU = resolveBindings(overrides).get('Mod+U') === 'fmt.underline';
  return keymap.of([
    ...[...defaultKeymap, ...searchKeymap, ...historyKeymap]
      .filter(
        // #296 — Mod-i is CodeMirror's selectParentSyntax; it would widen the
        // selection to the whole paragraph before Italic ran.
        // #855 — historyKeymap binds Mod-u to undoSelection; filtering it here
        // drops Mod-u while fmt.underline owns Mod+U and restores it on rebind.
        (b) => b.key !== 'Mod-i' && !cmKeyOwnedByApp(b, overrides),
      )
      .map((b) => {
        if (b.key === 'Mod-a') {
          return {
            ...b,
            run: (v: EditorView) => {
              if (props.tab.language === 'markdown' && v.state.selection.ranges.length === 1) {
                const sel = v.state.selection.main;
                const r = selectCodeBlockBody(v.state.doc.toString(), sel.from, sel.to);
                if (r) {
                  v.dispatch({ selection: { anchor: r.from, head: r.to }, userEvent: 'select' });
                  return true;
                }
              }
              return b.run ? b.run(v) : false;
            },
          };
        }
        if (b.key === 'Mod-f') {
          return {
            ...b,
            run: (v: EditorView) => {
              const panelOpen = !!v.dom.querySelector('.cm-search');
              const sel = v.state.selection.main;
              const selectedText = sel.empty ? '' : v.state.sliceDoc(sel.from, sel.to);
              const curSearch = getSearchQuery(v.state).search;
              if (panelOpen && (!selectedText || selectedText.includes('\n') || selectedText === curSearch)) {
                closeSearchPanel(v);
                v.focus();
                return true;
              }
              return openSearchPanel(v);
            },
          };
        }
        return b;
      }),
    // #855 — the Underline chord (Mod+U) collided with CodeMirror's
    // `historyKeymap` binding (`Mod-u` -> `undoSelection`), which collapsed
    // the selection back to the prior caret position and swallowed the
    // keydown before underline could run. Handle `Mod-u` here only while
    // `fmt.underline` owns `Mod+U` so rebinding `Mod+U` to another action
    // is never shadowed by `preventDefault: true`. Vim sits at Prec.highest,
    // so Ctrl-U keeps its Vim meaning in Normal mode.
    ...(underlineOwnsModU
      ? [
          {
            key: 'Mod-u',
            preventDefault: true,
            run: (v: EditorView) => {
              if (props.tab.language !== 'markdown' || v.state.readOnly) return false;
              applyFormatKind('underline');
              return true;
            },
          },
        ]
      : []),
  ]);
}
const richCompartment = new Compartment();
const spellCheckCompartment = new Compartment();
const focusCompartment = new Compartment();
const typewriterCompartment = new Compartment();
const vimCompartment = new Compartment();
const slashCompartment = new Compartment();
const foldCompartment = new Compartment();
const pdfPageBreaksCompartment = new Compartment();

// #222 — Vim's `:w` / `:wq` / `:q` were dead: @replit/codemirror-vim ships no
// Ex-command handlers (there is no file system in the browser), so typing `:w`
// just cleared the command line without saving. Route them through the same
// `solomd:menu-action` bus the menu bar and Ctrl+S use, so save / save-and-close
// / close honour the app's real save + unsaved-tab flow. Registered once on the
// global Vim singleton (idempotent guard — defineEx would otherwise stack).
if (!(globalThis as { __solomdVimEx?: boolean }).__solomdVimEx) {
  (globalThis as { __solomdVimEx?: boolean }).__solomdVimEx = true;
  const menu = (id: string) =>
    window.dispatchEvent(new CustomEvent('solomd:menu-action', { detail: id }));
  // `:w` / `:write` — save the active tab.
  Vim.defineEx('write', 'w', () => menu('file.save'));
  // `:wq` / `:x` / `:xit` — save, then close only once the save actually lands.
  // saveActive() is async, so closing synchronously would hit a still-dirty tab
  // and pop the unsaved-changes dialog; wait for the one-shot `solomd:saved`.
  const saveThenClose = () => {
    let timer = 0;
    const onSaved = () => {
      clearTimeout(timer);
      window.removeEventListener('solomd:saved', onSaved);
      menu('file.closeTab');
    };
    window.addEventListener('solomd:saved', onSaved);
    // If the save is cancelled (e.g. the Save-As dialog on an untitled buffer)
    // the `solomd:saved` never fires; drop the listener so it can't later close
    // an unrelated tab on the next save. 10s comfortably covers a real write.
    timer = window.setTimeout(() => window.removeEventListener('solomd:saved', onSaved), 10000);
    menu('file.save');
  };
  Vim.defineEx('wq', 'wq', saveThenClose);
  Vim.defineEx('xit', 'x', saveThenClose);
  // `:q` / `:quit` — close the tab (unsaved changes trigger the confirm dialog).
  Vim.defineEx('quit', 'q', () => menu('file.closeTab'));

  // #447 — Sync Vim unnamed / clipboard registers (`"`, `+`, `*`) with the OS
  // pasteboard so yanking/deleting in Vim mode can be pasted outside SoloMD,
  // and copying outside SoloMD can be pasted with `p` / `P` in Vim mode.
  try {
    const regCtrl = (
      Vim as unknown as {
        getRegisterController?: () => {
          pushText?: (
            registerName: string | undefined,
            operator: string,
            text: string,
            linewise?: boolean,
            blockwise?: boolean,
          ) => void;
          getRegister?: (name?: string) => {
            setText?: (text: string, linewise?: boolean, blockwise?: boolean) => void;
          };
          unnamedRegister?: {
            setText?: (text: string, linewise?: boolean, blockwise?: boolean) => void;
          };
        };
      }
    ).getRegisterController?.();
    if (regCtrl && typeof regCtrl.pushText === 'function') {
      const origPushText = regCtrl.pushText.bind(regCtrl);
      regCtrl.pushText = (registerName, operator, text, linewise, blockwise) => {
        origPushText(registerName, operator, text, linewise, blockwise);
        if (
          text &&
          (!registerName || registerName === '"' || registerName === '+' || registerName === '*')
        ) {
          (globalThis as { __solomdLastVimClip?: string }).__solomdLastVimClip = text;
          void writeClipboard(text);
        }
      };
    }
  } catch {}
}

async function syncSystemClipboardToVimRegister() {
  if (!settings.vimMode) return;
  try {
    const clip = await readClipboard();
    if (!clip) return;
    const g = globalThis as { __solomdLastVimClip?: string };
    if (g.__solomdLastVimClip === clip) return;
    g.__solomdLastVimClip = clip;
    const regCtrl = (
      Vim as unknown as {
        getRegisterController?: () => {
          getRegister?: (name?: string) => {
            setText?: (text: string, linewise?: boolean, blockwise?: boolean) => void;
          };
          unnamedRegister?: {
            setText?: (text: string, linewise?: boolean, blockwise?: boolean) => void;
          };
        };
      }
    ).getRegisterController?.();
    if (!regCtrl) return;
    const linewise = clip.endsWith('\n');
    regCtrl.unnamedRegister?.setText?.(clip, linewise, false);
    regCtrl.getRegister?.('+')?.setText?.(clip, linewise, false);
    regCtrl.getRegister?.('*')?.setText?.(clip, linewise, false);
  } catch {}
}

// #373 — Vim must see keys before every other keymap. The markdown keymap
// (Enter → insertNewlineContinueMarkup) sits at Prec.high and defaultKeymap
// (Enter → insertNewlineAndIndent) ran ahead of vim() too, so Enter in Normal
// mode inserted a newline instead of moving to the next line's first
// non-blank. codemirror-vim's README requires it to come first; Prec.highest
// does that regardless of where the compartment sits. In Insert mode Vim
// declines keys it has no mapping for (Enter, Tab, Mod-*), so list
// continuation, indentation, autocomplete and app shortcuts still run.
function vimExtension() {
  applyVimrcMappings(settings.vimrc, Vim as any);
  let lastInsertMode: boolean | null = null;
  return [
    Prec.highest(vim()),
    EditorView.updateListener.of((u) => {
      if (!settings.vimAutoSwitchIm || !('__TAURI_INTERNALS__' in window)) return;
      const cm = getCM(u.view) as { state?: { vim?: { insertMode?: boolean } } } | null;
      if (!cm?.state?.vim) return;
      const isInsert = Boolean(cm.state.vim.insertMode);
      if (lastInsertMode === null) {
        lastInsertMode = isInsert;
        if (!isInsert) {
          void invoke('vim_switch_input_method', { mode: 'normal' }).catch(() => {});
        }
        return;
      }
      if (isInsert !== lastInsertMode) {
        lastInsertMode = isInsert;
        void invoke('vim_switch_input_method', { mode: isInsert ? 'insert' : 'normal' }).catch(() => {});
      }
    }),
    EditorView.domEventHandlers({
      keydown(e, v) {
        const cm = getCM(v) as { state?: { vim?: { insertMode?: boolean } } } | null;
        if (!cm?.state?.vim || cm.state.vim.insertMode) return false;
        // #492 — In Vim Normal/Visual mode, if an active CJK IME intercepts an
        // ASCII letter key (`key === 'Process'` or `keyCode === 229`), abort the
        // IME composition and forward the physical key directly to Vim.
        if (
          (e.key === 'Process' || e.keyCode === 229) &&
          /^Key[A-Z]$/.test(e.code) &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          const base = layoutLetterForCode(e.code);
          const ch = e.shiftKey ? base : base.toLowerCase();
          e.preventDefault();
          v.contentDOM.blur();
          v.contentDOM.focus({ preventScroll: true });
          Vim.handleKey(cm as any, ch, 'user');
          return true;
        }
        return false;
      },
      compositionstart(_e, v) {
        const cm = getCM(v) as { state?: { vim?: { insertMode?: boolean } } } | null;
        if (cm?.state?.vim && !cm.state.vim.insertMode) {
          v.contentDOM.blur();
          v.contentDOM.focus({ preventScroll: true });
          return true;
        }
        return false;
      },
    }),
  ];
}

// `?forcePlain` query flag forces the Windows plain-textarea editor on any OS —
// a dev/test hook so the Windows-only path can be exercised on macOS/Linux. It
// can only be set programmatically (the Tauri shell has no URL bar), so it is
// inert for real users.
const isWindows = isWindowsEditorRuntime();
// Windows normally uses the plain-textarea editor: WebView2 + contentEditable drops the
// first IME character and doubles CJK punctuation (worst on Sogou), and even
// freezing CodeMirror's decorations during composition does not fix it — the
// bug is in WebView2's contentEditable IME handling itself. A plain <textarea>
// relies on the browser's native IME path and avoids both. (Verified: a
// CodeMirror spike on Windows still ate the first char + doubled punctuation.)
// Vim emulation, however, is a CodeMirror extension and cannot run in the
// textarea fallback. Opting into Vim therefore explicitly opts into CodeMirror
// on Windows; PaneContent keys the editor by this setting so the switch happens
// immediately instead of requiring an app restart (#194).
// The user can also choose CodeMirror outright on Windows (Settings → Editor
// engine, #328/#344) — same remount path, without the Vim keymap.
const usePlainWindowsEditor = shouldUsePlainWindowsEditor(
  isWindows,
  settings.vimMode,
  settings.windowsEditorEngine,
);

// One-time "there is a key for that" tips. Fed from all three input paths
// below — the same rule as every other editing feature in this file.
const noteTypedFormat = useFormatHints();
function noteTypedInTextarea(el: HTMLTextAreaElement, event: Event) {
  const ie = event as InputEvent;
  if (props.tab.language !== 'markdown') return;
  if (ie.inputType !== 'insertText' || !ie.data || ie.data.length !== 1) return;
  const caret = el.selectionStart ?? 0;
  const lineStart = el.value.lastIndexOf('\n', caret - 1) + 1;
  noteTypedFormat(el.value.slice(lineStart, caret), ie.data);
}

// Synchronous counterpart to the debounce below. `saveTab` broadcasts
// `solomd:flush-content-sync` right before reading `tab.content`, because a
// save landing inside the 350ms window would otherwise write a stale document
// — fatal for vim's `:wq` (#222), which closes the tab immediately after the
// save and silently drops the not-yet-synced tail of the edit. While an IME
// composition is in flight the timer is left armed instead (same reasoning as
// #186: never commit a half-composed doc).
function flushContentSync() {
  if (!contentSyncTimer) return;
  clearTimeout(contentSyncTimer);
  contentSyncTimer = null;
  if (!view || view.composing) return;
  const doc = view.state.doc.toString();
  if (doc !== props.tab.content) {
    tabs.setContent(props.tab.id, doc);
  }
}

let skipNextAutoNumber = false;

function syncEditorContentSoon(text?: string) {
  if (contentSyncTimer) clearTimeout(contentSyncTimer);
  contentSyncTimer = setTimeout(() => {
    contentSyncTimer = null;
    // #186 — read the doc at fire time, not schedule time. A snapshot taken
    // before an IME composition started is stale by the time this fires; the
    // external-content watcher would then "restore" it with a full-doc
    // replace, killing the composition and mapping the caret to offset 0
    // (the reported cursor-jumps-to-top). While composing, re-arm instead:
    // the candidate commit lands as a non-composing update and syncs then.
    if (view) {
      if (view.composing) {
        syncEditorContentSoon(text);
        return;
      }
      const curDoc = view.state.doc.toString();
      if (
        settings.autoNumberHeadings &&
        !skipNextAutoNumber &&
        props.tab.language === 'markdown'
      ) {
        const sel = view.state.selection.main;
        const edit = autoNumberHeadings(curDoc, sel.from, sel.to, 'add');
        if (edit) {
          skipNextAutoNumber = true;
          const prevScrollTop = view.scrollDOM.scrollTop;
          view.dispatch({
            changes: { from: edit.from, to: edit.to, insert: edit.insert },
            selection: { anchor: edit.selFrom, head: edit.selTo },
          });
          if (Math.abs(view.scrollDOM.scrollTop - prevScrollTop) > 1) {
            view.scrollDOM.scrollTop = prevScrollTop;
          }
          tabs.setContent(props.tab.id, view.state.doc.toString());
          return;
        }
      }
      skipNextAutoNumber = false;
      tabs.setContent(props.tab.id, curDoc);
      return;
    }
    if (typeof text === 'string') {
      tabs.setContent(props.tab.id, text);
    }
  }, 350);
}

watch(
  () => settings.autoNumberHeadings,
  (enabled) => {
    if (!isPrimaryActiveEditor() || props.tab.language !== 'markdown') return;
    if (usePlainWindowsEditor) {
      if (plainComposing.value) return;
      const curDoc = plainText.value || '';
      const sel = plainAbsoluteSelection() ?? { from: 0, to: 0 };
      const edit = autoNumberHeadings(curDoc, sel.from, sel.to, enabled ? 'add' : 'remove');
      if (edit) {
        const updated = curDoc.slice(0, edit.from) + edit.insert + curDoc.slice(edit.to);
        recordPlainHistory();
        syncPlainEditorFromStore(updated, true);
        tabs.setContent(props.tab.id, updated);
      }
      return;
    }
    if (view && !view.composing) {
      const curDoc = view.state.doc.toString();
      const sel = view.state.selection.main;
      const edit = autoNumberHeadings(curDoc, sel.from, sel.to, enabled ? 'add' : 'remove');
      if (edit) {
        skipNextAutoNumber = true;
        const prevScrollTop = view.scrollDOM.scrollTop;
        view.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.insert },
          selection: { anchor: edit.selFrom, head: edit.selTo },
        });
        if (Math.abs(view.scrollDOM.scrollTop - prevScrollTop) > 1) {
          view.scrollDOM.scrollTop = prevScrollTop;
        }
        tabs.setContent(props.tab.id, view.state.doc.toString());
      }
    }
  },
);

const plainEditor = ref<HTMLTextAreaElement | null>(null);
const plainHostEl = ref<HTMLDivElement | null>(null);
const plainLiveHost = ref<HTMLDivElement | null>(null);
const plainBlockEditors = ref<Record<number, HTMLTextAreaElement | null>>({});
const plainText = ref((props.tab.content || '').replace(/\r\n?/g, '\n'));
const plainActiveBlock = ref(0);
// Select-all in the block live editor (user feedback, 4.8.10): native Ctrl+A
// inside the active block's <textarea> can only reach that block, so "全选"
// was impossible in live edit. While this flag is on, plainBlocks collapses
// the document into a single active block (see the computed below).
const plainSelectAll = ref(false);
// Entry runs across a nextTick (mount the merged textarea, then select()).
// Events firing in between (the Ctrl+A keyup, the focus emit) see a collapsed
// selection and must not be mistaken for "user collapsed it — exit".
let plainSelectAllPending = false;
const plainComposing = ref(false);
const plainRenderCache = new Map<string, string>();
// Bumps when KaTeX / highlight.js finish loading (lib/render-deps.ts). Part
// of the cache key below, so blocks rendered with placeholder math / plain
// code re-render — the plainBlocks computed reads it through that key.
const renderDepsVersion = useRenderDepsVersion();

// #512 / #516 — Keep the editor's internal rendering mode ('liveEdit' | 'edit' | 'split')
// stable while the pane is temporarily hidden in 'preview' or 'reading' mode so
// neither the Windows block editor nor CodeMirror's live-edit compartment unmounts
// or resets its undo/redo stack or scroll layout.
const activeEditorViewMode = ref<'edit' | 'liveEdit' | 'split'>(
  settings.viewMode === 'edit' || settings.viewMode === 'liveEdit' || settings.viewMode === 'split'
    ? settings.viewMode
    : 'liveEdit',
);

const plainLiveEnabled = computed(
  () => usePlainWindowsEditor && activeEditorViewMode.value === 'liveEdit' && props.tab.language === 'markdown',
);

const plainEditorStyle = computed(() => ({
  '--plain-editor-font-size': `${settings.fontSize || 14}px`,
  '--plain-editor-font-family': buildEditorFontStack(settings.fontFamily),
  '--plain-preview-font-size': `${settings.previewFontSize || settings.fontSize || 15}px`,
  '--plain-editor-line-height': String(settings.lineHeight || 1.8),
  '--plain-paragraph-spacing': `${settings.paragraphSpacing ?? 0.9}em`,
}));

// #161 — line-number gutter for the plain-textarea path. CodeMirror's
// lineNumbers() never runs on Windows, so the 显示行号 setting silently did
// nothing there. Numbers get mirror-measured logical-line heights so they
// stay aligned under soft wrap, and the gutter follows the textarea's
// scrollTop via a translateY.
//
// #203 — the same measured heights also drive the split-view scroll sync
// (getViewLine / plainScrollToLine). The old `scrollTop ÷ line-height` math
// counted *visual* rows, so with soft wrap the two panes drifted apart more
// with every wrapped line — keep the metrics fresh whenever split mode needs
// them, not only when the gutter is visible.
const plainLineHeights = ref<number[]>([]);
const plainScrollTop = ref(0);
// #753 — Show line numbers automatically in Source / Split modes when
// `sourceLineNumbers` is enabled (default ON), while keeping Live / WYSIWYG
// clean unless the global `showLineNumbers` toggle is turned on.
const effectiveShowLineNumbers = computed(
  () =>
    settings.showLineNumbers ||
    (settings.sourceLineNumbers && (settings.viewMode === 'edit' || settings.viewMode === 'split')),
);
const plainMetricsEnabled = computed(
  () =>
    usePlainWindowsEditor &&
    !plainLiveEnabled.value &&
    // #316 — the focus shade and the drawn caret take their y from the same
    // measured line tops, so they keep the metrics warm too.
    (effectiveShowLineNumbers.value ||
      settings.viewMode === 'split' ||
      props.typewriterMode ||
      props.focusMode ||
      settings.solidCursor),
);
const plainGutterEnabled = computed(
  () => plainMetricsEnabled.value && effectiveShowLineNumbers.value,
);
const plainGutterWidth = computed(
  () => `${Math.max(String(plainLineHeights.value.length).length, 2)}ch`,
);
let plainGutterTimer: ReturnType<typeof setTimeout> | null = null;
let plainGutterRO: ResizeObserver | null = null;

function recomputePlainGutter() {
  if (!plainMetricsEnabled.value) return;
  const el = plainEditor.value;
  if (!el) return;
  try {
    plainLineHeights.value = measureLineHeights(el, plainText.value);
  } catch {
    plainLineHeights.value = [];
  }
}

function schedulePlainGutter() {
  if (!plainMetricsEnabled.value) return;
  if (plainGutterTimer) clearTimeout(plainGutterTimer);
  plainGutterTimer = setTimeout(() => {
    plainGutterTimer = null;
    recomputePlainGutter();
  }, 120);
}

function onPlainScroll(event: Event) {
  plainScrollTop.value = (event.target as HTMLTextAreaElement).scrollTop;
  // The shade and the drawn caret are positioned against the container, not
  // the scrolled text, so they have to follow the textarea's own scrolling.
  schedulePlainOverlays();
  // So does the find highlight (#330). Cheap: its rects are cached per match.
  if (plainFindBoxes.value.length || plainFindOpen.value || plainExternalQuery.value) {
    updatePlainFindBoxes();
  }
}

watch(
  [plainMetricsEnabled, plainEditor],
  async ([on]) => {
    plainGutterRO?.disconnect();
    plainGutterRO = null;
    if (!on) return;
    await nextTick();
    const el = plainEditor.value;
    if (!el) return;
    plainScrollTop.value = el.scrollTop;
    recomputePlainGutter();
    // Wrap width changes (window resize, sidebar toggle) re-flow soft wrap.
    plainGutterRO = new ResizeObserver(schedulePlainGutter);
    plainGutterRO.observe(el);
  },
  { immediate: true },
);
watch(plainText, schedulePlainGutter);
watch(
  () => [settings.wordWrap, settings.fontSize, settings.fontFamily, effectiveShowLineNumbers.value],
  () => nextTick(recomputePlainGutter),
);
onBeforeUnmount(() => {
  plainGutterRO?.disconnect();
  if (plainGutterTimer) clearTimeout(plainGutterTimer);
});

// ---- Heading folding, plain-textarea path --------------------------------
// CodeMirror keeps folds in editor state; the Windows block editor has none,
// so folds live here as heading anchors (line + heading text). Anchors survive
// edits that shift line numbers — a bare line number would collapse whatever
// section happened to slide into that slot.
const plainFolds = ref<FoldAnchor[]>([]);

const plainHeadings = computed<HeadingSpan[]>(() =>
  plainLiveEnabled.value && settings.foldingEnabled ? scanHeadings(plainText.value || '') : [],
);
const plainFoldableByStart = computed(() => {
  const map = new Map<number, HeadingSpan>();
  for (const h of plainHeadings.value) if (h.foldable) map.set(h.start, h);
  return map;
});
const plainFoldedLines = computed(() => new Set(plainFolds.value.map((f) => f.line)));
const plainFoldRanges = computed(() =>
  plainFolds.value.length ? foldedCharRanges(plainText.value || '', plainFolds.value.map((f) => f.line)) : [],
);

/** Blocks inside a folded section are not rendered. The active block is always
 *  rendered: hiding the textarea the caret lives in would take the caret with
 *  it, and the next keystroke would go nowhere. */
function plainBlockHidden(block: PlainBlock, index: number): boolean {
  if (index === plainActiveBlock.value) return false;
  const ranges = plainFoldRanges.value;
  if (!ranges.length) return false;
  return ranges.some((r) => block.start > r.from && block.start < r.to);
}

function plainHeadingFor(block: PlainBlock): HeadingSpan | null {
  return plainFoldableByStart.value.get(block.start) ?? null;
}
function plainHeadingFolded(block: PlainBlock): boolean {
  const h = plainHeadingFor(block);
  return !!h && plainFoldedLines.value.has(h.line);
}
/** Lines a folded heading is hiding — shown on the chevron so the collapsed
 *  section advertises its size. */
function plainHiddenLineCount(block: PlainBlock): number {
  const h = plainHeadingFor(block);
  return h ? h.endLine - h.line : 0;
}
function setPlainFold(span: HeadingSpan, folded: boolean) {
  if (folded) {
    if (plainFoldedLines.value.has(span.line)) return;
    // Editing inside a section that is about to disappear would strand the
    // caret in a hidden block, so move it onto the heading first.
    const active = plainBlocks.value[plainActiveBlock.value];
    if (active && active.start > span.headingEnd && active.start <= span.end) {
      const headingIndex = plainBlocks.value.findIndex((b) => b.start === span.start);
      if (headingIndex >= 0) {
        activatePlainBlock(headingIndex, plainBlocks.value[headingIndex]?.text.length ?? 0);
      }
    }
    plainFolds.value = [...plainFolds.value, { line: span.line, title: span.title }];
  } else {
    plainFolds.value = plainFolds.value.filter((f) => f.line !== span.line);
  }
}
function togglePlainFold(block: PlainBlock) {
  const h = plainHeadingFor(block);
  if (h) setPlainFold(h, !plainFoldedLines.value.has(h.line));
}

// Edits move headings around; re-anchor rather than fold the wrong section.
watch(plainText, (text) => {
  if (!plainFolds.value.length) return;
  const next = remapFolds(text || '', plainFolds.value);
  const changed =
    next.length !== plainFolds.value.length ||
    next.some((f, i) => f.line !== plainFolds.value[i].line);
  if (changed) plainFolds.value = next;
});

const plainSourceFoldOverrides = ref<Record<number, boolean>>({});

function togglePlainBlockSourceFold(block: PlainBlock, index: number) {
  const nextCollapsed = !block.sourceCollapsed;
  plainSourceFoldOverrides.value = {
    ...plainSourceFoldOverrides.value,
    [block.start]: nextCollapsed,
  };
  if (!nextCollapsed) {
    activatePlainBlock(index, 0, true);
  }
}

// Decouple heavy full-document Markdown splitting & rendering from
// `plainActiveBlock` changes! Previously `plainBlocks` depended directly on
// `plainActiveBlock.value`, AND `renderPlainBlock` cleared `plainRenderCache`
// whenever `.size > 300`, so every search keystroke / Enter jump in a >300-block
// `.md` file re-split and re-rendered the entire document from scratch.
let prevPlainBlocksMap = new Map<string, PlainBlock>();

/**
 * #698 — pure WYSIWYG on the Windows plain-block live editor. CodeMirror hides
 * markers with decorations; a <textarea> cannot, so the active block instead
 * stacks the (glyph-transparent) source textarea over `renderPlainMirror`, a
 * render with the same box metrics whose marker spans the stylesheet hides.
 * Block sources that CodeMirror replaces outright in pure mode (tables,
 * Mermaid, image lines) stay collapsed here so clicking them never opens a
 * source textarea either.
 */
const plainPureMirror = computed(
  () => settings.hideActiveLineMarkers && !settings.alwaysShowMarkers,
);

const plainParsedBlocks = computed<PlainBlock[]>(() => {
  if (!plainLiveEnabled.value) {
    prevPlainBlocksMap.clear();
    return [];
  }
  const pureMirror = plainPureMirror.value;
  // Select-all mode (user feedback, 4.8.10): the whole document is presented
  // as ONE active block so the <textarea>'s native selection can span it.
  if (plainSelectAll.value) {
    const src = plainText.value || '';
    const lineCount = src.split('\n').length;
    return [
      {
        id: 'select-all',
        start: 0,
        end: src.length,
        text: src,
        hasTrailingNewline: false,
        html: '',
        mirrorHtml: pureMirror ? renderPlainMirror(src) : '',
        isTable: false,
        startLine: 1,
        lineCount,
      },
    ];
  }
  const fullSrc = plainText.value || '';
  const imageRoot = extractMarkdownImageRoot(fullSrc);
  const overrides = plainSourceFoldOverrides.value;
  const collapseDefault = settings.collapseBlockSource;
  const plantumlKey = settings.plantumlEnabled ? settings.plantumlServer || '' : '';
  const renderEnvSig = `${renderDepsVersion.value}:${settings.mermaidStyle}:${settings.markdownHardBreaks ? 1 : 0}:${settings.markdownAutoNumberHeadings ? 1 : 0}:${settings.alwaysShowMarkers ? 1 : 0}:${props.tab.filePath || ''}`;
  const tocSig = fullSrc.includes('[TOC]') || fullSrc.includes('[toc]') ? plainTocFingerprint(fullSrc) : '';
  const nextMap = new Map<string, PlainBlock>();
  let runningLine = 1;
  const result = splitPlainMarkdownBlocks(fullSrc).map((block, index) => {
    const startLine = runningLine;
    const lineCount = block.text.split('\n').length;
    runningLine += lineCount;
    const hasCustomFold = Object.prototype.hasOwnProperty.call(overrides, block.start);
    const foldFlag = hasCustomFold ? String(overrides[block.start]) : `def:${collapseDefault}`;
    const isTocBlock = tocSig !== '' && /^\s*\[toc\]\s*$/im.test(block.text);
    const reuseKey = `${index}\0${block.start}\0${startLine}\0${block.hasTrailingNewline ? 1 : 0}\0${foldFlag}\0${imageRoot ?? ''}\0${plantumlKey}\0${renderEnvSig}\0${isTocBlock ? tocSig : ''}\0${pureMirror ? 'pm' : ''}\0${block.text}`;
    const prev = prevPlainBlocksMap.get(reuseKey);
    if (prev) {
      nextMap.set(reuseKey, prev);
      return prev;
    }
    const isTableBlock = parseTable(block.text) !== null;
    const isMermaid =
      /^\s*(`{3,}|~{3,})\s*(?:mermaid|excalidraw|markmap|mm|tldraw)\b/i.test(block.text) ||
      (Boolean(plantumlKey) && /^\s*(`{3,}|~{3,})\s*(?:plantuml|puml)\b/i.test(block.text));
    const isCodeFence = !isMermaid && /^\s*(`{3,}|~{3,})/.test(block.text);
    const isImageBlock = isStandaloneImageLine(block.text);
    const sourceCollapsed = pureMirror
      ? isTableBlock || isMermaid || isImageBlock
      : isTableBlock || isMermaid
        ? (overrides[block.start] ?? collapseDefault)
        : false;
    const isTable = isTableBlock && sourceCollapsed;
    const headingMatch = /^\s*(#{1,6})\s+/.exec(block.text);
    const headingLevel = headingMatch && !block.text.includes('\n') ? headingMatch[1].length : 0;
    const codeFence =
      isCodeFence && !sourceCollapsed && !settings.alwaysShowMarkers
        ? parseClosedCodeFence(block.text)
        : null;
    const codeMirrorHtml = codeFence
      ? renderPlainCodeMirror(codeFence.body, codeFence.lang, getHljs())
      : '';
    const created: PlainBlock = {
      ...block,
      id: `${block.start}:${index}`,
      isTable,
      isTableBlock,
      isMermaid,
      isCodeFence,
      codeFence,
      codeMirrorHtml,
      isImageBlock,
      sourceCollapsed,
      headingLevel,
      startLine,
      lineCount,
      html: renderPlainBlock(block.text, imageRoot),
      // The mirror is only stacked under the active block's textarea, which
      // collapsed sources and live-highlighted code blocks never use.
      mirrorHtml: pureMirror && !sourceCollapsed && !codeFence ? renderPlainMirror(block.text) : '',
    };
    nextMap.set(reuseKey, created);
    return created;
  });
  prevPlainBlocksMap = nextMap;
  return result;
});

const plainBlocks = plainParsedBlocks;

/**
 * #774 — Helpers bridging the active `<textarea>` (which holds ONLY the code
 * body for closed fenced code blocks in Typora-style Live Edit) and the real
 * document offsets stored in `block.start` / `block.text`.
 */
function plainBlockEditableText(block: PlainBlock | undefined): string {
  if (!block) return '';
  return block.codeFence ? block.codeFence.body : block.text;
}

function plainBlockEditStart(block: PlainBlock | undefined): number {
  if (!block) return 0;
  return block.codeFence ? block.start + block.codeFence.bodyStart : block.start;
}

function plainBlockWrapEditableText(
  block: PlainBlock,
  editedText: string,
  editedCaret?: number,
): { fullBlockText: string; fullBlockCaret: number } {
  if (!block.codeFence) {
    return { fullBlockText: editedText, fullBlockCaret: editedCaret ?? editedText.length };
  }
  const cf = block.codeFence;
  const fullBlockText = rebuildCodeFenceBody(cf, editedText);
  const localCaret = editedCaret ?? editedText.length;
  return { fullBlockText, fullBlockCaret: cf.bodyStart + localCaret };
}

function plainBlockAbsoluteToEditCaret(block: PlainBlock, absCaret: number): number {
  const editStart = plainBlockEditStart(block);
  const editLen = plainBlockEditableText(block).length;
  return Math.max(0, Math.min(absCaret - editStart, editLen));
}

function plainBlockLocalToEditCaret(block: PlainBlock, blockLocalCaret: number): number {
  if (!block.codeFence) {
    return Math.max(0, Math.min(blockLocalCaret, block.text.length));
  }
  const rel = blockLocalCaret - block.codeFence.bodyStart;
  return Math.max(0, Math.min(rel, block.codeFence.body.length));
}

/** Update only the language info string on an active fenced code block (#774). */
function updatePlainCodeFenceLang(index: number, nextLang: string) {
  const block = plainBlocks.value[index];
  if (!block?.codeFence) return;
  const updatedBlockText = rebuildCodeFenceLang(block.codeFence, nextLang);
  if (updatedBlockText === block.text) return;
  recordPlainHistory();
  const tail = block.hasTrailingNewline ? '\n' : '';
  const next = `${plainText.value.slice(0, block.start)}${updatedBlockText}${tail}${plainText.value.slice(block.end)}`;
  plainText.value = next;
  tabs.setContent(props.tab.id, next);
}

/** Exit a fenced code block into the block right below (appending a blank line if last). */
function exitPlainCodeBlockBelow(index: number) {
  const blocks = plainBlocks.value;
  if (index < blocks.length - 1) {
    activatePlainBlock(index + 1, 0);
    return;
  }
  const block = blocks[index];
  if (!block) return;
  const sep = block.hasTrailingNewline ? '\n' : '\n\n';
  const next = `${plainText.value}${sep}`;
  applyPlainFullEdit(next, next.length);
}

/** Keep the syntax-highlighted code mirror horizontally scrolled in lockstep with the textarea. */
function syncPlainCodeMirrorScroll(index: number, event: Event) {
  const ta = event.target as HTMLTextAreaElement | null;
  if (!ta) return;
  const blockEl = plainLiveHost.value?.querySelector<HTMLElement>(`[data-plain-block-index="${index}"]`);
  const mirror = blockEl?.querySelector<HTMLElement>('.plain-block__code-mirror');
  if (mirror) {
    mirror.scrollLeft = ta.scrollLeft;
    mirror.scrollTop = ta.scrollTop;
  }
}

const plainTableHandles = new WeakMap<HTMLElement, DomTableEditorHandle>();

function plainTocFingerprint(source: string): string {
  // Fingerprint only ATX/Setext heading lines so typing ordinary prose does not
  // invalidate cached `[TOC]` blocks across a large document.
  const headingMatches = source.match(/^[ \t]{0,3}(?:#{1,6}[ \t].+|(?:=+|-+)[ \t]*)$/gm);
  const sig = headingMatches ? headingMatches.join('\n') : '';
  let hash = 0x811c9dc5;
  for (let i = 0; i < sig.length; i++) {
    hash = Math.imul(hash ^ sig.charCodeAt(i), 0x01000193);
  }
  return `${sig.length}:${(hash >>> 0).toString(36)}`;
}

const PLAIN_RENDER_CACHE_MAX = 1000;
function putPlainRenderCache(key: string, html: string): void {
  if (plainRenderCache.has(key)) plainRenderCache.delete(key);
  plainRenderCache.set(key, html);
  if (plainRenderCache.size > PLAIN_RENDER_CACHE_MAX) {
    const oldest = plainRenderCache.keys().next().value;
    if (oldest !== undefined) plainRenderCache.delete(oldest);
  }
}

function renderPlainBlock(src: string, precomputedRoot?: string | null): string {
  // A standalone thematic-break block ("---" / "***" / "___") would be misread
  // as a YAML front-matter fence when rendered in isolation (each block renders
  // on its own), producing an empty md-frontmatter element instead of a rule.
  // Emit the <hr> directly when markers are hidden.
  if (!settings.alwaysShowMarkers && /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(src)) return '<hr>';
  const root =
    precomputedRoot !== undefined ? precomputedRoot : extractMarkdownImageRoot(plainText.value || '');
  // #141 — the hard-breaks flag is part of the cache key so toggling the
  // setting invalidates previously rendered blocks. The per-call `breaks`
  // override is gone: the shared md singleton now follows the setting, so
  // the live editor, preview pane and exports all agree.
  const isTocBlock = /^[ \t]*\[toc\][ \t]*$/i.test(src);
  // A rendered live-edit block normally only sees its own source. TOC is the
  // exception: it needs the whole document's headings, and the cache key must
  // change when any of those headings changes.
  const tocSource = isTocBlock ? plainText.value || '' : undefined;
  const tocKey = tocSource === undefined ? '' : `\u0000toc:${plainTocFingerprint(tocSource)}`;
  const key = `${settings.markdownHardBreaks ? 'hb' : 'sb'}${settings.markdownAutoNumberHeadings ? 'nh' : ''}${settings.alwaysShowMarkers ? 'mk2' : ''}d${renderDepsVersion.value}\u0000${props.tab.filePath || ''}\u0000${root}\u0000${src}${tocKey}`;
  const cached = plainRenderCache.get(key);
  if (cached != null) return cached;

  const isRichBlock =
    isTocBlock ||
    parseTable(src) !== null ||
    /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*$/.test(src.trim()) ||
    /^\s*(`{3,}|~{3,})/.test(src) ||
    /^\s*(\$\$|\\\[)/.test(src) ||
    /!\[[^\]]*\]\(|!\[[^\]]*\]\[/.test(src) ||
    /^\s*<[a-zA-Z]/.test(src);

  if (settings.alwaysShowMarkers && !isRichBlock) {
    const html = renderPlainVisibleMarkers(src);
    putPlainRenderCache(key, html);
    return html;
  }

  const indent = parseTable(src) !== null ? commonIndent(src) : '';
  const mdInput =
    indent.length > 0
      ? src
          .split('\n')
          .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l))
          .join('\n')
      : src || '\n';
  const rendered = renderMarkdown(mdInput, { tocSource })
    .replace(
      /(<input class="task-list-item-checkbox" type="checkbox"[^>]*?)\s+disabled=""/g,
      '$1',
    )
    // #366 — markdown-it emits a hard break as `<br>\n`. Rendered `<p>` here
    // is `white-space: pre-wrap`, so that `\n` became a SECOND line break:
    // every line of a multi-line paragraph rendered double-spaced, then
    // snapped back to single spacing when clicked into (the textarea) — the
    // block's height halved/doubled on each click and the page jumped.
    .replace(/<br>\n/g, '<br>');
  const html = rewriteImageUrls(
    rendered,
    root,
    props.tab.filePath,
    { useRemoteCache: true },
  );
  putPlainRenderCache(key, html);
  return html;
}


async function processPlainLiveRenderedBlocks(onlyBlockIndex?: number) {
  if (!plainLiveEnabled.value || !plainLiveHost.value) return;
  await nextTick();
  const rootHost = plainLiveHost.value;
  if (!rootHost) return;
  const hostEl: HTMLElement =
    onlyBlockIndex !== undefined
      ? (rootHost.querySelectorAll<HTMLElement>('.plain-block')[onlyBlockIndex] ?? rootHost)
      : rootHost;
  installSvgImageFallbacks(hostEl);

  // #500 — Bind Excel-like in-place table cell editing to rendered table blocks
  // on the Windows plain live block editor so tables stay rendered and never
  // collapse back into raw pipe source in a <textarea>.
  const tableRenders = hostEl.querySelectorAll<HTMLElement>(
    '.plain-block__render--table[data-table-block-index]',
  );
  for (const renderEl of Array.from(tableRenders)) {
    const blockIdx = Number(renderEl.dataset.tableBlockIndex ?? -1);
    const block = plainBlocks.value[blockIdx];
    if (!block || !block.isTable) continue;
    const textEnd = block.start + block.text.length;
    // Discussion #627 — Include `renderDepsVersion.value` in `bindKey` so when
    // KaTeX finishes async loading and Vue replaces the table's innerHTML, the
    // new `<table>` DOM is immediately re-bound (and the previous handle's
    // listeners are torn down via `destroy()` instead of stacking!).
    const bindKey = `${block.start}:${textEnd}:d${renderDepsVersion.value}:${block.text}`;
    const wantMarkers = settings.alwaysShowMarkers ? '1' : '0';
    const hasMarkers = renderEl.dataset.tableMarkersApplied === '1' ? '1' : '0';
    if (renderEl.dataset.tableBoundKey === bindKey && hasMarkers === wantMarkers) continue;
    // Never tear down or mutate an actively edited table cell mid-edit.
    if (renderEl.querySelector('.cm-live-table__cell--editing')) continue;
    if (settings.alwaysShowMarkers) {
      applyTableCellMarkers(renderEl, parseTable(block.text));
      renderEl.dataset.tableMarkersApplied = '1';
    } else if (renderEl.dataset.tableMarkersApplied === '1') {
      // Restore cached pure renderMarkdown HTML when alwaysShowMarkers toggles true -> false
      // because Vue's v-html patch skips rewriting identical block.html strings.
      renderEl.innerHTML = block.html;
      delete renderEl.dataset.tableMarkersApplied;
    }
    plainTableHandles.get(renderEl)?.destroy();
    plainTableHandles.delete(renderEl);
    renderEl.dataset.tableBoundKey = bindKey;
    const handle = bindDomTableCellEditor(renderEl, {
      source: block.text,
      from: block.start,
      to: textEnd,
      filePath: props.tab.filePath ?? undefined,
      isReadOnly: () => false,
      commitMarkdown: (markdown, nextFocus) => {
        const nextCaret = nextFocus
          ? block.start + cellStart(markdown, nextFocus.row, nextFocus.col)
          : block.start;
        replaceDocRange(block.start, textEnd, markdown, nextCaret);
      },
      exitTable: (direction) => {
        if (direction === 'before') {
          if (blockIdx > 0) {
            const prevBlock = plainBlocks.value[blockIdx - 1];
            activatePlainBlock(blockIdx - 1, prevBlock ? prevBlock.text.length : 0);
          }
        } else if (direction === 'after') {
          if (blockIdx + 1 < plainBlocks.value.length) {
            activatePlainBlock(blockIdx + 1, 0);
          } else {
            const doc = plainText.value || '';
            const suffix = doc.endsWith('\n\n') ? '' : doc.endsWith('\n') ? '\n' : '\n\n';
            if (suffix) {
              replaceDocRange(doc.length, doc.length, suffix, doc.length + suffix.length);
            }
          }
        }
      },
      onUndo: () => {
        plainUndo();
        return true;
      },
      onRedo: () => {
        plainRedo();
        return true;
      },
    });
    if (handle) {
      plainTableHandles.set(renderEl, handle);
      if (renderEl.dataset.tableEventsBound !== '1') {
        renderEl.dataset.tableEventsBound = '1';
        renderEl.addEventListener('pointerdown', (ev: PointerEvent) => {
          const target = ev.target as Element | null;
          if (target?.closest?.('.cm-live-table__cell--editing')) {
            ev.stopPropagation();
          }
        });
        renderEl.addEventListener('mousedown', (ev: MouseEvent) => {
          if (ev.button !== 0) return;
          const target = ev.target as Element | null;
          if (target?.closest?.('a') && !target.closest('.cm-live-table__cell--editing')) return;
          const cell = target?.closest?.('th, td') as HTMLTableCellElement | null;
          const currentHandle = plainTableHandles.get(renderEl);
          const beginState = cell ? currentHandle?.begin(ev, cell) : false;
          if (beginState) {
            const curBlockIdx = Number(renderEl.dataset.tableBlockIndex ?? -1);
            if (curBlockIdx >= 0) plainActiveBlock.value = curBlockIdx;
            if (beginState === 'started') {
              ev.preventDefault();
            }
            ev.stopPropagation();
          }
        });
      }
    }
  }

  // v4.10 #163 — PlantUML fences (opt-in), same <img> swap as the preview pane.
  if (settings.plantumlEnabled && settings.plantumlServer) {
    const pumlBlocks = hostEl.querySelectorAll(
      '.plain-block__render pre > code.language-plantuml, .plain-block__render pre > code.language-puml',
    );
    for (const block of Array.from(pumlBlocks)) {
      const pre = block.parentElement as HTMLElement | null;
      if (!pre || pre.dataset.rendered === '1') continue;
      pre.dataset.rendered = '1';
      const code = (block.textContent || '').trim();
      const wrap = document.createElement('div');
      wrap.className = 'plain-plantuml-block';
      const img = document.createElement('img');
      img.alt = 'PlantUML diagram';
      img.src = plantumlSvgUrl(settings.plantumlServer, code);
      img.addEventListener('error', () => {
        wrap.classList.add('plain-block__broken');
        wrap.textContent = `PlantUML render failed (${settings.plantumlServer})`;
      });
      wrap.appendChild(img);
      pre.replaceWith(wrap);
    }
  }

  // #522 — no eager `initMermaid` here. Each render goes through the shared
  // page-wide queue (serialised, yielding between jobs) and the theme+source
  // cache, so a 50-diagram note no longer blocks this pass for a minute and
  // re-opening the same note costs nothing. The plain view has no viewport
  // gating: all of its blocks are on screen at once and need their SVG.
  const mermaidTheme = mermaidThemeFor(settings.theme);
  const mermaidStyle = settings.mermaidStyle;
  const isZh = (settings.language || '').toLowerCase().startsWith('zh');

  /** Builds an interactive Plain-Live Mermaid wrapper with zoom, context menu, and bindings. */
  const buildPlainMermaidWrap = (
    code: string,
    svgHtml: string,
    bindFunctions?: ((el: Element) => void) | null,
  ): HTMLDivElement => {
    const wrap = document.createElement('div');
    wrap.className = 'plain-mermaid-block';
    wrap.dataset.mermaidSource = code;
    wrap.dataset.mermaidTheme = mermaidTheme;
    wrap.dataset.mermaidStyle = mermaidStyle;
    wrap.innerHTML = svgHtml;
    const openZoom = () => {
      const svg = wrap.querySelector('svg');
      if (!svg) return;
      openImageOverlay({
        source: svg,
        strings: {
          close: isZh ? '关闭' : 'Close',
          zoomIn: isZh ? '放大' : 'Zoom in',
          zoomOut: isZh ? '缩小' : 'Zoom out',
          resetZoom: isZh ? '重置缩放' : 'Reset zoom',
          image: isZh ? '图片' : 'Image',
          diagram: isZh ? '图表' : 'Diagram',
        },
      });
    };
    // #889 — click-to-zoom + hover button only when the user opted in.
    if (settings.chartClickToZoom) {
      wrap.classList.add('plain-mermaid-block--zoomable');
      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'cm-mermaid-zoom-btn';
      zoomBtn.title = isZh ? '放大查看' : 'Zoom diagram';
      zoomBtn.setAttribute('aria-label', 'Zoom diagram');
      zoomBtn.textContent = '⤢';
      zoomBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      zoomBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openZoom();
      });
      wrap.appendChild(zoomBtn);
      wrap.addEventListener('click', (ev) => {
        if ((ev.target as Element | null)?.closest?.('a, button')) return;
        ev.preventDefault();
        ev.stopPropagation();
        openZoom();
      });
    }
    // #889 / #886 — right-click menu: zoom / copy as image / edit diagram.
    wrap.addEventListener('contextmenu', (ev) => {
      if ((ev.target as Element | null)?.closest?.('a')) return;
      const svg = wrap.querySelector('svg');
      openChartContextMenu(ev, {
        zh: isZh,
        hasSvg: !!svg,
        onZoom: openZoom,
        onCopy: () => {
          if (svg) void copyDiagramSvgToClipboard(svg, isZh);
        },
        onEdit: () => {
          openDiagramSourceDialog({
            source: code,
            zh: isZh,
            onSave: (next) => {
              const updated = replaceDiagramSource(plainText.value || '', code, next);
              if (updated == null) return;
              recordPlainHistory();
              plainText.value = updated;
              tabs.setContent(props.tab.id, updated);
            },
          });
        },
      });
    });
    bindMermaidInteractions(wrap, bindFunctions);
    return wrap;
  };

  // 1) Initial render for unrendered Mermaid code fences.
  const mermaidBlocks = hostEl.querySelectorAll('.plain-block__render pre > code.language-mermaid');
  for (const block of Array.from(mermaidBlocks)) {
    const pre = block.parentElement as HTMLElement | null;
    if (!pre || pre.dataset.rendered === '1') continue;
    pre.dataset.rendered = '1';
    const code = (block.textContent || '').trim();
    const result = await renderMermaidCached(mermaidTheme, code, { style: mermaidStyle });
    if (!pre.isConnected) continue; // the plain view was rebuilt while queued
    if (result.svg) {
      pre.replaceWith(buildPlainMermaidWrap(code, result.svg, result.bindFunctions));
    } else {
      pre.classList.add('plain-block__broken');
      pre.dataset.mermaidSource = code;
      pre.dataset.mermaidTheme = mermaidTheme;
      pre.dataset.mermaidStyle = mermaidStyle;
      pre.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
    }
  }

  // 2) Re-render existing Mermaid blocks and error blocks in place on theme/style change.
  const existingMermaidBlocks = hostEl.querySelectorAll<HTMLElement>(
    '.plain-mermaid-block[data-mermaid-source], .plain-block__broken[data-mermaid-source]',
  );
  for (const el of Array.from(existingMermaidBlocks)) {
    if (
      el.dataset.mermaidTheme === mermaidTheme &&
      el.dataset.mermaidStyle === mermaidStyle &&
      el.classList.contains('plain-mermaid-block')
    ) {
      continue;
    }
    const code = (el.dataset.mermaidSource || '').trim();
    if (!code) continue;
    const result = await renderMermaidCached(mermaidTheme, code, { style: mermaidStyle });
    if (!el.isConnected) continue;
    if (result.svg) {
      el.replaceWith(buildPlainMermaidWrap(code, result.svg, result.bindFunctions));
    } else {
      const errBox = document.createElement('pre');
      errBox.className = 'plain-block__broken';
      errBox.dataset.mermaidSource = code;
      errBox.dataset.mermaidTheme = mermaidTheme;
      errBox.dataset.mermaidStyle = mermaidStyle;
      errBox.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
      el.replaceWith(errBox);
    }
  }

  const excalidrawBlocks = hostEl.querySelectorAll<HTMLElement>('.plain-block__render .excalidraw-block');
  if (excalidrawBlocks.length > 0) {
    const exFences = findExcalidrawFences(plainText.value || '');
    const isZh = (settings.language || '').toLowerCase().startsWith('zh');
    const editLabel = isZh ? '✎ 编辑画板' : '✎ Edit Excalidraw';
    Array.from(excalidrawBlocks).forEach((wrap, idx) => {
      if (wrap.dataset.interactiveBound === '1') return;
      wrap.dataset.interactiveBound = '1';
      wrap.classList.add('excalidraw-block--interactive');
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.title = isZh ? '点击打开 Excalidraw 交互式画板' : 'Click to edit in Excalidraw';
      const fence = exFences[idx];
      const openEditor = (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
        const latestFences = findExcalidrawFences(plainText.value || '');
        const resolved =
          (fence?.boardId ? latestFences.find((f) => f.boardId === fence.boardId) : undefined) ??
          latestFences[idx] ??
          fence;
        window.dispatchEvent(
          new CustomEvent('solomd:excalidraw-open', {
            detail: {
              tabId: props.tab.id,
              fenceIndex: resolved?.index ?? idx,
              boardId: resolved?.boardId ?? '',
              sceneJson: resolved?.body ?? '{}',
            },
          }),
        );
      };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'excalidraw-block__edit-btn';
      btn.textContent = editLabel;
      btn.addEventListener('click', openEditor);
      wrap.appendChild(btn);
      wrap.addEventListener('click', openEditor);
      wrap.addEventListener('keydown', (ev) => {
        if ((ev as KeyboardEvent).key === 'Enter' || (ev as KeyboardEvent).key === ' ') {
          openEditor(ev);
        }
      });
      // #898 — Right-click context menu for Excalidraw in Windows Plain Live mode.
      wrap.addEventListener('contextmenu', (ev) => {
        const svg = wrap.querySelector('svg');
        openChartContextMenu(ev, {
          zh: isZh,
          hasSvg: !!svg,
          onZoom: () => {
            if (svg) {
              openImageOverlay({
                source: svg,
                strings: {
                  close: isZh ? '关闭' : 'Close',
                  zoomIn: isZh ? '放大' : 'Zoom in',
                  zoomOut: isZh ? '缩小' : 'Zoom out',
                  resetZoom: isZh ? '重置缩放' : 'Reset zoom',
                  image: isZh ? '图片' : 'Image',
                  diagram: isZh ? '图表' : 'Diagram',
                },
              });
            }
          },
          onCopy: () => {
            if (svg) void copyDiagramSvgToClipboard(svg, isZh);
          },
          onEdit: () => openEditor(ev),
        });
      });
    });
  }

  // #887 — ```markmap blocks open the graphical mindmap editor.
  const markmapBlocks = hostEl.querySelectorAll<HTMLElement>('.plain-block__render .markmap-block');
  if (markmapBlocks.length > 0) {
    const mmFences = findMarkmapFences(plainText.value || '');
    const isZh = (settings.language || '').toLowerCase().startsWith('zh');
    const editLabel = isZh ? '✎ 编辑思维导图' : '✎ Edit Mindmap';
    Array.from(markmapBlocks).forEach((wrap, idx) => {
      if (wrap.dataset.interactiveBound === '1') return;
      wrap.dataset.interactiveBound = '1';
      wrap.classList.add('markmap-block--interactive');
      let source = wrap.dataset.markmapSource || '';
      try {
        source = decodeURIComponent(source);
      } catch {
        /* keep raw */
      }
      const norm = (s: string) => s.replace(/\r\n/g, '\n').trim();
      const resolveFence = () => {
        const latest = findMarkmapFences(plainText.value || '');
        const byBody = latest.find((f) => norm(f.body) === norm(source));
        return byBody ?? latest[idx] ?? mmFences[idx];
      };
      const openEditor = (ev?: Event) => {
        ev?.preventDefault();
        ev?.stopPropagation();
        const resolved = resolveFence();
        window.dispatchEvent(
          new CustomEvent('solomd:mindmap-open', {
            detail: {
              tabId: props.tab.id,
              fenceIndex: resolved?.index ?? idx,
              source: resolved?.body ?? source,
            },
          }),
        );
      };
      const openZoom = () => {
        const svg = wrap.querySelector('svg');
        if (!svg) return;
        openImageOverlay({
          source: svg,
          strings: {
            close: isZh ? '关闭' : 'Close',
            zoomIn: isZh ? '放大' : 'Zoom in',
            zoomOut: isZh ? '缩小' : 'Zoom out',
            resetZoom: isZh ? '重置缩放' : 'Reset zoom',
            image: isZh ? '图片' : 'Image',
            diagram: isZh ? '图表' : 'Diagram',
          },
        });
      };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'markmap-block__edit-btn';
      btn.textContent = editLabel;
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      btn.addEventListener('click', openEditor);
      wrap.appendChild(btn);
      wrap.addEventListener('dblclick', (ev) => {
        if ((ev.target as Element | null)?.closest?.('a, button')) return;
        openEditor(ev);
      });
      wrap.addEventListener('click', (ev) => {
        if ((ev.target as Element | null)?.closest?.('a, button')) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (settings.chartClickToZoom) openZoom();
      });
      wrap.addEventListener('contextmenu', (ev) => {
        if ((ev.target as Element | null)?.closest?.('a')) return;
        const svg = wrap.querySelector('svg');
        openChartContextMenu(ev, {
          zh: isZh,
          hasSvg: !!svg,
          onZoom: openZoom,
          onCopy: () => {
            if (svg) void copyDiagramSvgToClipboard(svg, isZh);
          },
          onEditMindmap: openEditor,
          onEdit: () => {
            const resolved = resolveFence();
            const currentSource = resolved?.body ?? source;
            openDiagramSourceDialog({
              source: currentSource,
              zh: isZh,
              language: 'markmap',
              onSave: (next) => {
                const doc = plainText.value || '';
                const updated =
                  replaceMarkmapFence(doc, {
                    fenceIndex: resolved?.index ?? idx,
                    expectedBody: currentSource,
                    nextBody: next,
                  }) ?? replaceMarkmapFence(doc, { fenceIndex: resolved?.index ?? idx, nextBody: next });
                if (updated == null) return;
                recordPlainHistory();
                plainText.value = updated;
                tabs.setContent(props.tab.id, updated);
              },
            });
          },
        });
      });
    });
  }
  const tldrawBlocks = hostEl.querySelectorAll<HTMLElement>('.plain-block__render pre > code.language-tldraw');
  if (tldrawBlocks.length === 0) {
    // No boards to swap in — the remaining code blocks are final, so hand
    // them their copy buttons and stop here.
    attachPlainCodeCopyButtons(hostEl);
    syncPlainRenderedSearchMarks(false);
    return;
  }
  const { boardToSvg } = await import('../lib/tldraw-runtime');
  const fences = findTldrawFences(plainText.value || '');
  const theme = {
    colorScheme: (themeFamily(settings.theme) === 'dark' ? 'dark' : 'light') as 'dark' | 'light',
    locale: settings.language || 'en',
  };
  const isZhWb = (settings.language || '').toLowerCase().startsWith('zh');
  for (const block of Array.from(tldrawBlocks)) {
    const pre = block.parentElement as HTMLElement | null;
    if (!pre || pre.dataset.rendered === '1') continue;
    pre.dataset.rendered = '1';
    const body = (block.textContent || '').trim();
    const fence = fences.find((item) => item.snapshot.trim() === body) ?? null;
    const wrap = document.createElement('div');
    wrap.className = 'plain-whiteboard-block';
    try {
      const svg = await boardToSvg(fence?.snapshot ?? body, theme);
      if (svg) {
        wrap.innerHTML = svg;
        const openFull = () => {
          if (!fence?.boardId) return;
          window.dispatchEvent(
            new CustomEvent('solomd:whiteboard-open', {
              detail: { boardId: fence.boardId, tabId: props.tab.id, snapshot: fence.snapshot },
            }),
          );
        };
        // #898 — Right-click context menu on Whiteboard in Windows Plain Live mode.
        wrap.addEventListener('contextmenu', (ev) => {
          const svgEl = wrap.querySelector('svg');
          openChartContextMenu(ev, {
            zh: isZhWb,
            hasSvg: !!svgEl,
            onZoom: () => {
              if (svgEl) {
                openImageOverlay({
                  source: svgEl,
                  strings: {
                    close: isZhWb ? '关闭' : 'Close',
                    zoomIn: isZhWb ? '放大' : 'Zoom in',
                    zoomOut: isZhWb ? '缩小' : 'Zoom out',
                    resetZoom: isZhWb ? '重置缩放' : 'Reset zoom',
                    image: isZhWb ? '图片' : 'Image',
                    diagram: isZhWb ? '图表' : 'Diagram',
                  },
                });
              }
            },
            onCopy: () => {
              if (svgEl) void copyDiagramSvgToClipboard(svgEl, isZhWb);
            },
            ...(fence?.boardId ? { onEdit: openFull } : {}),
          });
        });
        if (fence?.boardId) {
          wrap.classList.add('plain-whiteboard-block--clickable');
          wrap.setAttribute('role', 'button');
          wrap.setAttribute('tabindex', '0');
          wrap.title = t('whiteboard.openFull');
          wrap.addEventListener('click', openFull);
          wrap.addEventListener('keydown', (ev) => {
            if ((ev as KeyboardEvent).key === 'Enter' || (ev as KeyboardEvent).key === ' ') {
              ev.preventDefault();
              openFull();
            }
          });
        }
      } else {
        wrap.classList.add('plain-block__broken');
        wrap.textContent = t('whiteboard.empty');
      }
      pre.replaceWith(wrap);
    } catch {
      pre.classList.add('plain-block__broken');
      pre.textContent = t('whiteboard.loadFailed');
    }
  }

  attachPlainCodeCopyButtons(hostEl);
  syncPlainRenderedSearchMarks(false);
}

/**
 * v4.11.18 — give the Windows plain-block live editor the same one-click
 * copy button the preview pane has (#195). Runs after the mermaid /
 * PlantUML / tldraw passes have swapped their fences for rendered art, so
 * only real code blocks get a button. `renderMarkdown` has already stripped
 * the fence and any container indentation, so the button copies exactly the
 * code — never the leading spaces of a block nested in a list.
 */
function attachPlainCodeCopyButtons(hostEl: HTMLElement) {
  attachCodeCopyButtons(hostEl, {
    label: t('toolbar.copy'),
    onError: (err) => toasts.error(`Copy failed: ${err}`),
    foldable: settings.foldingEnabled,
    foldLabel: t('menubar.foldToggle'),
    unfoldLabel: t('menubar.unfoldAll'),
    run: {
      enabled: settings.codeBlockRunEnabled,
      label: t('codeRun.run'),
      runningLabel: t('codeRun.running'),
      copyOutputLabel: t('toolbar.copy'),
      clearLabel: t('codeRun.clear'),
      workspace: workspace.currentFolder,
      timeoutSec: settings.codeBlockRunTimeoutSec,
      maxLines: settings.codeBlockRunMaxLines,
    },
  });
}

// #203 — visual-row-accurate line ↔ scrollTop mapping for the plain textarea.
// `plainLineHeights` is mirror-measured per logical line (soft wrap included),
// so its prefix sums are each line's true y offset. `null` while the measured
// heights are stale (they refresh on a 120ms debounce after edits) or metrics
// are off — callers then fall back to the uniform-line-height estimate, which
// is exact when wrap is off.
const plainLineTops = computed<number[] | null>(() => {
  const heights = plainLineHeights.value;
  if (!heights.length) return null;
  if (heights.length !== (plainText.value || '').split('\n').length) return null;
  const tops = new Array<number>(heights.length);
  let y = 0;
  for (let i = 0; i < heights.length; i++) {
    tops[i] = y;
    y += heights[i];
  }
  return tops;
});

function plainPaddingTopPx(el: HTMLTextAreaElement): number {
  const n = Number.parseFloat(window.getComputedStyle(el).paddingTop);
  return Number.isFinite(n) ? n : 0;
}

function plainLineHeightPx(): number {
  const lhRatio = settings.lineHeight || 1.8;
  const editor = plainLiveEnabled.value
    ? plainBlockEditors.value[plainActiveBlock.value]
    : plainEditor.value;
  if (!editor) return Math.max(16, (settings.fontSize || 16) * lhRatio);
  const style = window.getComputedStyle(editor);
  const n = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(n) && n > 0) return n;
  const fs = Number.parseFloat(style.fontSize);
  return Number.isFinite(fs) && fs > 0 ? fs * lhRatio : 29;
}

function plainSelectionText(): string {
  if (plainLiveEnabled.value) {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return '';
    const from = el.selectionStart ?? 0;
    const to = el.selectionEnd ?? 0;
    return from === to ? '' : el.value.slice(from, to);
  }
  const el = plainEditor.value;
  if (!el) return '';
  const from = el.selectionStart ?? 0;
  const to = el.selectionEnd ?? 0;
  return from === to ? '' : el.value.slice(from, to);
}

function onPlainTextareaMouseUp(event: MouseEvent) {
  const el = event.currentTarget as HTMLTextAreaElement | null;
  if (el && event.button === 0 && event.detail >= 3) {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end > start && el.value[end - 1] === '\n') {
      el.setSelectionRange(start, end - 1);
    }
  }
  emitPlainCursorAndSelection();
  if (
    el &&
    props.tab.language === 'markdown' &&
    event.button === 0 &&
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    (el.selectionStart ?? 0) === (el.selectionEnd ?? 0)
  ) {
    const match = findMarkdownLinkAt(el.value, el.selectionStart ?? 0);
    if (match) {
      const paneId = (el.closest('[data-pane-id]') as HTMLElement | null)?.dataset.paneId;
      openMarkdownHref(match.href, props.tab.filePath, match.wikilink, paneId);
    }
  }
}

function handlePlainCopy(event: ClipboardEvent) {
  if (props.tab.language !== 'markdown') return;
  const el = event.currentTarget as HTMLTextAreaElement | null;
  if (!el) return;
  const from = el.selectionStart ?? 0;
  const to = el.selectionEnd ?? 0;
  if (from === to) return;
  const raw = el.value.slice(from, to);
  const dedented = dedentCodeBlockSelection(el.value, from, to, raw);
  if (dedented !== raw) {
    event.preventDefault();
    event.clipboardData?.setData('text/plain', dedented);
    void writeClipboard(dedented);
  }
}

function emitPlainCursorAndSelection() {
  // Every selection-ish event in both plain paths funnels through here, so
  // it is also where the focus shade and the drawn caret get repainted.
  schedulePlainOverlays();
  if (plainLiveEnabled.value) {
    // Select-all mode ends the moment the user collapses the selection
    // (click into the text, arrow key); this is the single choke point all
    // the textarea's selection-ish events (keyup/mouseup/select) run through.
    maybeExitPlainSelectAll();
    const el = plainBlockEditors.value[plainActiveBlock.value];
    const block = plainBlocks.value[plainActiveBlock.value];
    if (!el || !block) return;
    const head = (el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd) ?? 0;
    let subLines = 0;
    for (let k = 0; k < head; k++) {
      if (el.value.charCodeAt(k) === 10) subLines++;
    }
    const line = block.startLine + (block.codeFence ? 1 : 0) + subLines;
    const lastNl = head > 0 ? el.value.lastIndexOf('\n', head - 1) : -1;
    const col = head - (lastNl + 1);
    getCursorHistory().record({
      path: props.tab.filePath || props.tab.id,
      pos: plainBlockEditStart(block) + head,
      line,
    });
    emit('cursor', line, col + 1);
    const selText = plainSelectionText();
    emit('selection', selText);
    if (selText) {
      const s0 = Math.min(el.selectionStart ?? 0, el.selectionEnd ?? 0);
      const s1 = Math.max(el.selectionStart ?? 0, el.selectionEnd ?? 0);
      const baseOff = plainBlockEditStart(block);
      agentPanelStore.setEditorSelection({
        tabId: props.tab.id,
        fileName: props.tab.fileName,
        text: selText,
        from: baseOff + s0,
        to: baseOff + s1,
      });
    }
    if ((el.selectionStart ?? 0) === (el.selectionEnd ?? 0)) {
      maybeTypewriterScroll();
    }
    return;
  }
  const el = plainEditor.value;
  if (!el) return;
  const head = (el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd) ?? 0;
  const line = lineAt(el.value, head);
  const lastNl = head > 0 ? el.value.lastIndexOf('\n', head - 1) : -1;
  const col = head - (lastNl + 1);
  getCursorHistory().record({ path: props.tab.filePath || props.tab.id, pos: head, line });
  emit('cursor', line, col + 1);
  const selText = plainSelectionText();
  emit('selection', selText);
  if (selText) {
    const s0 = Math.min(el.selectionStart ?? 0, el.selectionEnd ?? 0);
    const s1 = Math.max(el.selectionStart ?? 0, el.selectionEnd ?? 0);
    agentPanelStore.setEditorSelection({
      tabId: props.tab.id,
      fileName: props.tab.fileName,
      text: selText,
      from: s0,
      to: s1,
    });
  }
  if ((el.selectionStart ?? 0) === (el.selectionEnd ?? 0)) {
    maybePlainTypewriterScroll(line);
  }
}

// #199 — typewriter mode for the single-textarea (edit-only / split) plain
// path; the CodeMirror extension never runs on Windows. Centres the caret's
// logical line using the same measured line tops as the gutter/scroll-sync.
function maybePlainTypewriterScroll(line: number) {
  if (!props.typewriterMode || plainLiveEnabled.value) return;
  const el = plainEditor.value;
  if (!el) return;
  const tops = plainLineTops.value;
  const y =
    tops && line <= tops.length
      ? plainPaddingTopPx(el) + tops[line - 1]
      : (line - 1) * plainLineHeightPx();
  const target = Math.max(0, y - el.clientHeight / 2);
  if (Math.abs(el.scrollTop - target) > 4) el.scrollTop = target;
}

// Typewriter mode: keep the active block vertically centred (matches the
// CodeMirror typewriterModeExtension).
function maybeTypewriterScroll() {
  if (!props.typewriterMode || !plainLiveEnabled.value) return;
  nextTick(() => {
    const host = plainLiveHost.value;
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!host || !el) return;
    const hostRect = host.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = elRect.top + elRect.height / 2 - (hostRect.top + hostRect.height / 2);
    if (Math.abs(delta) > 1) host.scrollTop += delta;
  });
}

// ---- #316 — 专注模式 / 实心光标 on the plain <textarea> path ----
// Both ship as CodeMirror extensions (focusModeExtension, and drawSelection
// with cursorBlinkRate 0), so on Windows with Vim mode off — where there is
// no CodeMirror at all — the two switches silently did nothing. Same shape of
// gap as the line-number gutter (#161) and typewriter mode (#199) before them.
//
// Focus mode: the block editor already has one element per paragraph, so it
// dims by CSS class. The flat editor is a single <textarea> whose lines can't
// be styled individually, so two shade panels are laid over everything above
// and below the active paragraph instead — same rendered result as opacity
// 0.35 on the text, since they are painted in the editor's own background.
//
// Solid cursor: no CSS turns off the native caret's blink, so the textarea's
// caret is made transparent and a non-blinking 2px accent bar is drawn at
// measured coordinates — matching the CodeMirror cursor. The native caret is
// only hidden while a drawn one exists (and never mid-IME-composition), so a
// measurement that comes back empty leaves the user with a blinking caret
// rather than no caret at all.

const plainFocusMode = computed(() => usePlainWindowsEditor && props.focusMode);
const plainSolidCursor = computed(() => usePlainWindowsEditor && settings.solidCursor);

const plainCaretBox = ref<{ top: number; left: number; height: number } | null>(null);
const plainWindowFocused = ref(true);
const plainFocusBand = ref<{ top: number; bottom: number } | null>(null);
// Hide the native caret only while we are actually drawing one.
const plainSolidCaretOn = computed(() => !!plainCaretBox.value);
const plainShadeLeft = computed(() =>
  plainGutterEnabled.value ? `calc(${plainGutterWidth.value} + 21px)` : '0px',
);

function plainActiveTextarea(): HTMLTextAreaElement | null {
  return plainLiveEnabled.value
    ? plainBlockEditors.value[plainActiveBlock.value] ?? null
    : plainEditor.value;
}

/** Top of the given 1-based logical line, in flat-editor content px. */
function plainLineTopPx(line: number, lineHeight: number): number {
  const tops = plainLineTops.value;
  if (tops && line >= 1 && line <= tops.length) return tops[line - 1];
  return (line - 1) * lineHeight;
}

function computePlainFocusBand() {
  // The block editor dims by class; only the flat textarea needs geometry.
  if (!plainFocusMode.value || plainLiveEnabled.value) {
    plainFocusBand.value = null;
    return;
  }
  const el = plainEditor.value;
  if (!el) {
    plainFocusBand.value = null;
    return;
  }
  const text = el.value;
  const from = el.selectionStart ?? 0;
  const to = el.selectionEnd ?? from;
  const { first, last } = activeParagraphLines(text, from, to);
  const lh = plainLineHeightPx();
  const heights = plainLineHeights.value;
  const padTop = plainPaddingTopPx(el);
  const top = plainLineTopPx(first, lh);
  const lastTop = plainLineTopPx(last, lh);
  const lastHeight = heights.length === text.split('\n').length ? heights[last - 1] ?? lh : lh;
  plainFocusBand.value = {
    top: padTop + top - el.scrollTop,
    bottom: padTop + lastTop + lastHeight - el.scrollTop,
  };
}

function computePlainCaretBox() {
  if (!plainSolidCursor.value || plainComposing.value) {
    plainCaretBox.value = null;
    return;
  }
  const el = plainActiveTextarea();
  // No focus, another window in front, or a range selection — the native
  // caret would not be drawn either, so draw nothing.
  //
  // Window focus is tracked from the blur/focus events rather than read from
  // document.hasFocus(): a browser that reports focus wrongly (Unzoo answers
  // false for a frontmost window) would otherwise hide the caret forever,
  // which is the very failure this is fixing. Missing the event instead
  // leaves a caret drawn — visible, not absent.
  if (!el || document.activeElement !== el || !plainWindowFocused.value) {
    plainCaretBox.value = null;
    return;
  }
  const from = el.selectionStart ?? 0;
  if ((el.selectionEnd ?? from) !== from) {
    plainCaretBox.value = null;
    return;
  }
  const container = plainLiveEnabled.value ? plainLiveHost.value : el.parentElement;
  if (!container) {
    plainCaretBox.value = null;
    return;
  }
  const cs = window.getComputedStyle(el);
  const padTop = Number.parseFloat(cs.paddingTop) || 0;
  const padLeft = Number.parseFloat(cs.paddingLeft) || 0;
  const cRect = container.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  try {
    if (plainLiveEnabled.value) {
      // A block holds one paragraph, so mirroring all of it is cheap. The
      // host is the scroll container and the caret is absolutely positioned
      // inside its content, so it scrolls along without a scroll listener.
      const point = caretPointPx(el, el.value, from);
      plainCaretBox.value = {
        top: eRect.top - cRect.top + container.scrollTop + padTop + point.top,
        left: eRect.left - cRect.left + container.scrollLeft + padLeft + point.left,
        height: point.height,
      };
      return;
    }
    // Flat editor: mirror only the caret's own logical line — the whole
    // document would be laid out on every keystroke — and take the line's y
    // from the same measured tops the gutter and scroll sync use.
    const text = el.value;
    const lineStart = text.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
    const nl = text.indexOf('\n', lineStart);
    const lineText = text.slice(lineStart, nl < 0 ? text.length : nl);
    const point = caretPointPx(el, lineText, from - lineStart);
    const top =
      padTop + plainLineTopPx(lineAt(text, from), point.height) + point.top - el.scrollTop;
    // Scrolled out of the textarea's own viewport: nothing to draw.
    if (top + point.height < 0 || top > el.clientHeight) {
      plainCaretBox.value = null;
      return;
    }
    plainCaretBox.value = {
      top: eRect.top - cRect.top + top,
      left: eRect.left - cRect.left + padLeft + point.left - el.scrollLeft,
      height: point.height,
    };
  } catch {
    plainCaretBox.value = null;
  }
}

let cleanupPlainOverlays: (() => void) | null = null;
let plainOverlayRaf = 0;
/** Repaint the drawn caret and the focus shade, coalesced to one per frame. */
function schedulePlainOverlays() {
  if (!usePlainWindowsEditor) return;
  if (!plainFocusMode.value && !plainSolidCursor.value) {
    if (plainCaretBox.value) plainCaretBox.value = null;
    if (plainFocusBand.value) plainFocusBand.value = null;
    return;
  }
  if (plainOverlayRaf) return;
  plainOverlayRaf = requestAnimationFrame(() => {
    plainOverlayRaf = 0;
    computePlainFocusBand();
    computePlainCaretBox();
  });
}

watch([plainFocusMode, plainSolidCursor, plainLineHeights, plainLiveEnabled], () =>
  schedulePlainOverlays(),
);

function plainSetCaret(pos: number) {
  if (plainLiveEnabled.value) {
    const blocks = plainBlocks.value;
    // #343 — a block's `end` is the next block's `start` (it includes the
    // separating newline), so `pos <= end` matched the PREVIOUS block first for
    // any offset that begins a block. Every outline jump put the caret on the
    // line above the heading, and the outline highlighted the previous section.
    // Half-open ranges; only the document end (the trailing zero-width block,
    // or a last block with no newline) needs the closed comparison.
    let found = blocks.findIndex((block) => pos >= block.start && pos < block.end);
    if (found < 0) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (pos >= blocks[i].start && pos <= blocks[i].end) { found = i; break; }
      }
    }
    const index = found < 0 ? 0 : found;
    activatePlainBlock(index, Math.max(0, pos - (blocks[index]?.start ?? 0)));
    return;
  }
  const el = plainEditor.value;
  if (!el) return;
  const safe = Math.max(0, Math.min(pos, el.value.length));
  el.setSelectionRange(safe, safe);
  el.focus({ preventScroll: true });
  emitPlainCursorAndSelection();
}

function plainLineStartOffset(line: number): number {
  if (plainLiveEnabled.value) {
    const lines = plainText.value.split('\n');
    const safeLine = Math.max(1, Math.min(line, lines.length));
    let offset = 0;
    for (let i = 1; i < safeLine; i++) offset += lines[i - 1].length + 1;
    return offset;
  }
  const el = plainEditor.value;
  if (!el) return 0;
  const safeLine = Math.max(1, Math.min(line, el.value.split('\n').length));
  if (safeLine <= 1) return 0;
  let offset = 0;
  let current = 1;
  while (current < safeLine && offset < el.value.length) {
    const next = el.value.indexOf('\n', offset);
    if (next < 0) return el.value.length;
    offset = next + 1;
    current++;
  }
  return offset;
}

function plainScrollToLine(line: number) {
  if (plainLiveEnabled.value) {
    const hostEl = plainLiveHost.value;
    if (!hostEl) return;
    const offset = plainLineStartOffset(Math.floor(line));
    const blocks = plainBlocks.value;
    const idx = blocks.findIndex((b) => offset >= b.start && offset <= b.end);
    const targetIdx = idx >= 0 ? idx : Math.max(0, blocks.length - 1);
    const blockEl = hostEl.querySelector<HTMLElement>(`[data-plain-block-index="${targetIdx}"]`);
    if (blockEl) {
      const hostRect = hostEl.getBoundingClientRect();
      const blockRect = blockEl.getBoundingClientRect();
      hostEl.scrollTop = Math.max(0, hostEl.scrollTop + (blockRect.top - hostRect.top) - 8);
    }
    return;
  }
  const el = plainEditor.value;
  if (!el) return;
  const safeLine = Math.max(1, Math.floor(line));
  const frac = Math.max(0, Math.min(line - safeLine, 0.999));
  const tops = plainLineTops.value;
  if (tops && safeLine <= tops.length) {
    const i = safeLine - 1;
    const h = i + 1 < tops.length ? tops[i + 1] - tops[i] : plainLineHeightPx();
    // 8px top margin matches the CodeMirror path and the preview pane's own
    // 8px offset — the old 40px here left the panes ~32px apart at rest.
    el.scrollTop = Math.max(0, plainPaddingTopPx(el) + tops[i] + frac * h - 8);
  } else {
    el.scrollTop = Math.max(0, (safeLine - 1 + frac) * plainLineHeightPx() - 8);
  }
  syncPlainLiveScroll();
}

function syncPlainLiveScroll() {
  emitPlainCursorAndSelection();
}

function handlePlainPaste(event: ClipboardEvent) {
  const cd = event.clipboardData;
  const autoConvert = settings.punctuationAutoConvert;
  if (props.tab.language === 'markdown' && cd) {
    const hasImage = Array.from(cd.items || []).some((it) =>
      it.type.startsWith('image/'),
    );
    if (!hasImage) {
      const raw = getPlainTextFromClipboardData(cd);
      const el = event.currentTarget as HTMLTextAreaElement | null;
      if (raw && el) {
        const hasHtml = !!cd.getData?.('text/html');
        const converted = autoConvert ? convertPunctuation(raw, settings.punctuationTarget) : raw;
        const from = el.selectionStart ?? 0;
        const to = el.selectionEnd ?? 0;
        const indented = indentCodeBlockPaste(el.value, from, to, converted, {
          listMultiLineMode: settings.listMultiLinePasteMode,
        });
        const changedByIndent = indented !== converted;
        const changedByConvert = converted !== raw;
        if (changedByIndent || (changedByConvert && !hasHtml)) {
          event.preventDefault();
          plainInsertText(indented);
          return;
        }
      }
    }
  }
  if (autoConvert && cd) {
    const hasImage = Array.from(cd.items || []).some((it) => it.type.startsWith('image/'));
    const hasHtml = !!cd.getData?.('text/html');
    if (!hasImage && !hasHtml) {
      const raw = getPlainTextFromClipboardData(cd);
      if (raw) {
        const converted = convertPunctuation(raw, settings.punctuationTarget);
        if (converted !== raw) {
          event.preventDefault();
          plainInsertText(converted);
          return;
        }
      }
    }
  }
  // Clipboard image paste (Ctrl+V of a screenshot). Text paste falls through to
  // the textarea's native handling. plainInsertText records its own undo step.
  void handleTextareaImagePaste(event, imagePasteOpts(), (text) => {
    const out = settings.punctuationAutoConvert
      ? convertPunctuation(text, settings.punctuationTarget)
      : text;
    plainInsertText(out);
  });
}

function plainInsertText(snippet: string) {
  // The Insert-menu `$|$` caret markers were inserted literally here before.
  const parsed = parseInsertSnippet(snippet);
  if (plainLiveEnabled.value) {
    const index = plainActiveBlock.value;
    const el = plainBlockEditors.value[index];
    const block = plainBlocks.value[index];
    if (!el) {
      if (!block) return;
      const insertAt = block.start + block.text.length;
      const prefix = snippet.startsWith('\n') ? '\n' : '\n\n';
      const inserted = `${prefix}${parsed.text}`;
      const trimmed = parsed.text.replace(/^\n+/, '');
      if (settings.collapseBlockSource && parseTable(trimmed.trim()) !== null) {
        const leadingNewlines = inserted.length - inserted.replace(/^\n+/, '').length;
        requestTableCellFocus(insertAt + leadingNewlines, HEADER_ROW, 0);
      }
      replaceDocRange(insertAt, insertAt, inserted, insertAt + prefix.length + parsed.head);
      return;
    }
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    const nextBlock = `${el.value.slice(0, start)}${parsed.text}${el.value.slice(end)}`;
    const trimmed = parsed.text.replace(/^\n+/, '');
    if (block && settings.collapseBlockSource && parseTable(trimmed.trim()) !== null) {
      const leadingNewlines = parsed.text.length - trimmed.length;
      requestTableCellFocus(plainBlockEditStart(block) + start + leadingNewlines, HEADER_ROW, 0);
    }
    // Blocks re-split after the edit, so only a caret survives here; it goes
    // after any placeholder label.
    updatePlainBlock(index, nextBlock, start + parsed.head);
    return;
  }
  const el = plainEditor.value;
  if (!el) return;
  recordPlainHistory();
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? 0;
  const next = `${el.value.slice(0, start)}${parsed.text}${el.value.slice(end)}`;
  el.value = next;
  el.setSelectionRange(start + parsed.anchor, start + parsed.head);
  plainText.value = next;
  tabs.setContent(props.tab.id, next);
  emitPlainCursorAndSelection();
}

function focusPlainEditor(preventScroll = false) {
  // Plain editors don't take focus on their own (the CodeMirror path calls
  // view.focus()). Without this, a freshly opened/created document has focus on
  // <body> and keystrokes go nowhere until the user clicks the editor.
  nextTick(() => {
    const el = plainLiveEnabled.value
      ? plainBlockEditors.value[plainActiveBlock.value]
      : plainEditor.value;
    el?.focus({ preventScroll });
  });
}

function syncPlainEditorFromStore(rawText: string, preserveCaret = false) {
  const text = (rawText || '').replace(/\r\n?/g, '\n');
  const el = plainEditor.value;
  const prevLiveHostScroll = preserveCaret ? (plainLiveHost.value?.scrollTop ?? null) : null;
  const prevTextareaScroll = preserveCaret && el ? el.scrollTop : null;
  plainText.value = text;
  if (plainLiveEnabled.value) {
    plainActiveBlock.value = Math.max(0, Math.min(plainActiveBlock.value, Math.max(0, plainBlocks.value.length - 1)));
    nextTick(() => {
      if (plainText.value !== text) return;
      plainActiveBlock.value = Math.max(0, Math.min(plainActiveBlock.value, Math.max(0, plainBlocks.value.length - 1)));
      const block = plainBlocks.value[plainActiveBlock.value];
      const bEl = plainBlockEditors.value[plainActiveBlock.value];
      const editText = plainBlockEditableText(block);
      if (block && bEl && bEl.value !== editText) {
        const from = bEl.selectionStart;
        const to = bEl.selectionEnd;
        const hadFocus = document.activeElement === bEl;
        bEl.value = editText;
        if (preserveCaret) {
          const a = Math.min(from ?? 0, editText.length);
          const b = Math.min(to ?? a, editText.length);
          bEl.setSelectionRange(a, b);
          if (hadFocus && document.activeElement !== bEl) bEl.focus({ preventScroll: true });
        }
      }
      if (bEl) autoSizePlainBlock(bEl);
      emitPlainCursorAndSelection();
      // #820 — Preserve reading scroll position in Windows plain-live mode on external/AI reload.
      if (preserveCaret && prevLiveHostScroll != null && prevLiveHostScroll > 2 && plainLiveHost.value) {
        const hostEl = plainLiveHost.value;
        hostEl.scrollTop = prevLiveHostScroll;
        requestAnimationFrame(() => {
          if (plainLiveHost.value === hostEl) {
            hostEl.scrollTop = prevLiveHostScroll;
          }
        });
      }
      syncPlainLiveScroll();
    });
    return;
  }
  if (!el) {
    // #281 — the flat textarea may not exist *yet*. Watchers run before Vue
    // patches the DOM, so a tab switch that also flips `plainLiveEnabled`
    // (leaving live-edit markdown for a plain-text file) reaches here while
    // the `v-if` still holds the block-editor branch and this ref is null.
    // Bailing out left the gutter populated — it renders from `plainText`,
    // assigned just above — while the textarea that mounted a tick later was
    // empty: the "content blank but line numbers shown" report. Finish the
    // write once the branch has mounted, unless a newer document has since
    // claimed the editor.
    nextTick(() => {
      const late = plainEditor.value;
      if (!late || plainText.value !== text) return;
      if (late.value !== text) late.value = text;
      emitPlainCursorAndSelection();
      syncPlainLiveScroll();
    });
    return;
  }
  if (el.value !== text) {
    // Assigning `.value` on a <textarea> destroys the selection, so an
    // external content update (a cloud client touching the file, a sync pull,
    // a save round-trip) used to yank the caret away mid-sentence. Callers
    // that are reconciling an *external* change keep the caret where the user
    // left it; callers that are loading a different document (tab switch,
    // mount) pass false and position it themselves.
    const from = el.selectionStart;
    const to = el.selectionEnd;
    const hadFocus = document.activeElement === el;
    el.value = text;
    if (preserveCaret) {
      const a = Math.min(from ?? 0, text.length);
      const b = Math.min(to ?? a, text.length);
      el.setSelectionRange(a, b);
      // Re-assert focus: some engines drop it when `.value` is replaced, and
      // a blurred textarea sends the user's next keystrokes to the document,
      // where single letters hit global handlers instead of being typed.
      if (hadFocus && document.activeElement !== el) el.focus({ preventScroll: true });
      // #820 — Keep flat textarea scrollTop pinned on external/AI reload.
      if (prevTextareaScroll != null && prevTextareaScroll > 2) {
        el.scrollTop = prevTextareaScroll;
        requestAnimationFrame(() => {
          if (plainEditor.value === el) el.scrollTop = prevTextareaScroll;
        });
      }
    }
  }
  nextTick(() => {
    emitPlainCursorAndSelection();
    syncPlainLiveScroll();
  });
}

function syncPlainEditorAfterModeSwitch() {
  if (!usePlainWindowsEditor) return;
  nextTick(() => {
    if (plainLiveEnabled.value) {
      const block = plainBlocks.value[plainActiveBlock.value];
      const el = plainBlockEditors.value[plainActiveBlock.value];
      const editText = plainBlockEditableText(block);
      if (block && el && el.value !== editText) el.value = editText;
      if (el) autoSizePlainBlock(el);
      emitPlainCursorAndSelection();
      return;
    }
    const el = plainEditor.value;
    if (!el) return;
    if (el.value !== plainText.value) el.value = plainText.value;
    emitPlainCursorAndSelection();
    syncPlainLiveScroll();
  });
}

function applyPlainTypedPunctuation(
  el: HTMLTextAreaElement,
  event: Event,
  docOffset = 0,
  blockEnd?: number,
): void {
  if (!settings.punctuationAutoConvertOnType) return;
  if (props.tab.language !== 'markdown') return;
  const ie = event as InputEvent;
  if (ie.isComposing || (ie.inputType !== 'insertText' && ie.inputType !== 'insertCompositionText')) return;
  const data = ie.data;
  if (!data || data.length > 2) return;
  const selPos = el.selectionStart ?? 0;
  if (selPos < data.length) return;
  const insertAt = selPos - data.length;
  if (el.value.slice(insertAt, selPos) !== data) return;
  const fullDoc = docOffset > 0 || blockEnd !== undefined ? plainText.value || '' : el.value;
  const tail = blockEnd !== undefined ? fullDoc.slice(blockEnd) : '';
  const docBefore =
    docOffset > 0 || blockEnd !== undefined
      ? fullDoc.slice(0, docOffset) + el.value.slice(0, insertAt) + el.value.slice(selPos) + tail
      : el.value.slice(0, insertAt) + el.value.slice(selPos);
  const replaced = convertTypedPunctuationChar(
    docBefore,
    docOffset + insertAt,
    data,
    settings.punctuationTarget,
  );
  if (!replaced || replaced === data) return;
  el.value = el.value.slice(0, insertAt) + replaced + el.value.slice(selPos);
  const nextCaret = insertAt + (replaced.length === 2 ? 1 : replaced.length);
  el.setSelectionRange(nextCaret, nextCaret);
}

function handlePlainInput(event: Event) {
  if (plainLiveEnabled.value) return;
  const el = event.target as HTMLTextAreaElement;
  if (plainComposing.value && (event as InputEvent).isComposing === false) {
    plainComposing.value = false;
  }
  if (!plainComposing.value && el.value !== plainText.value) {
    recordPlainHistory();
    applyPlainTypedPunctuation(el, event, 0);
    if (props.tab.language === 'markdown') {
      const selPos = el.selectionStart ?? 0;
      const repaired = repairIndentedFenceEdit(el.value, Math.max(0, selPos - 1), selPos, selPos);
      if (repaired) {
        el.value = repaired.value;
        el.setSelectionRange(repaired.caret, repaired.caret);
      }
    }
    // Ordered-list numbers follow a line added or removed (lib/list-renumber).
    const renum = props.tab.language === 'markdown' ? renumberAfterEdit(plainText.value, el.value) : null;
    if (renum) {
      const a = mapPos(el.selectionStart ?? 0, renum.changes);
      const b = mapPos(el.selectionEnd ?? 0, renum.changes);
      el.value = renum.value;
      el.setSelectionRange(a, b);
    }
  }
  plainText.value = el.value;
  tabs.setContent(props.tab.id, el.value);
  emitPlainCursorAndSelection();
  // Gitee IK6JCC — the / ⁠[[ # @ autocomplete used to be wired only to the
  // live-edit *block* editor, so on Windows (which is on this plain-textarea
  // path unless Vim mode is on) it silently did nothing in 仅编辑 / 分栏 mode.
  // Same trigger the block editor uses.
  maybeOpenPlainAutocomplete(el);
  if (!plainComposing.value) noteTypedInTextarea(el, event);
  nextTick(syncPlainLiveScroll);
}

// ---- Plain editor: document-level undo/redo (the WebView2-safe textarea path
// has no CodeMirror history). Snapshots are the whole document + an absolute
// caret offset, with rapid edits coalesced into one step and bounded by total
// character budget so editing a large file cannot retain >100 MB in RAM. ----
type PlainSnapshot = { content: string; caret: number };
const PLAIN_UNDO_MAX_ENTRIES = 150;
const PLAIN_UNDO_MAX_CHARS = 16_000_000;
const PLAIN_UNDO_MIN_KEEP = 10;
const plainUndoStack: PlainSnapshot[] = [];
let plainUndoChars = 0;
let plainRedoStack: PlainSnapshot[] = [];
let plainHistoryTs = 0;

function plainAbsoluteCaret(): number {
  if (plainLiveEnabled.value) {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    const block = plainBlocks.value[plainActiveBlock.value];
    if (!el || !block) return plainText.value.length;
    return plainBlockEditStart(block) + (el.selectionStart ?? 0);
  }
  const el = plainEditor.value;
  return el ? el.selectionStart ?? el.value.length : plainText.value.length;
}

function pushPlainUndo(snap: PlainSnapshot) {
  plainUndoStack.push(snap);
  plainUndoChars += snap.content.length;
  while (
    plainUndoStack.length > PLAIN_UNDO_MAX_ENTRIES ||
    (plainUndoStack.length > PLAIN_UNDO_MIN_KEEP && plainUndoChars > PLAIN_UNDO_MAX_CHARS)
  ) {
    const dropped = plainUndoStack.shift();
    if (dropped) plainUndoChars = Math.max(0, plainUndoChars - dropped.content.length);
  }
}

function popPlainUndo(): PlainSnapshot | undefined {
  const item = plainUndoStack.pop();
  if (item) plainUndoChars = Math.max(0, plainUndoChars - item.content.length);
  return item;
}

function clearPlainUndoHistory() {
  plainUndoStack.length = 0;
  plainUndoChars = 0;
  plainRedoStack = [];
  plainHistoryTs = 0;
}

function recordPlainHistory() {
  const now = Date.now();
  const top = plainUndoStack[plainUndoStack.length - 1];
  if (top && top.content === plainText.value) {
    plainHistoryTs = now;
    return;
  }
  // Coalesce bursts of typing into a single undo step.
  if (plainUndoStack.length && now - plainHistoryTs < 500) {
    plainHistoryTs = now;
    return;
  }
  pushPlainUndo({ content: plainText.value, caret: plainAbsoluteCaret() });
  plainRedoStack = [];
  plainHistoryTs = now;
}

function applyPlainContent(content: string, caret: number) {
  plainSelectAll.value = false;
  plainSelectAllPending = false;
  plainText.value = content;
  tabs.setContent(props.tab.id, content);
  const safe = Math.max(0, Math.min(caret, content.length));
  if (!plainLiveEnabled.value) {
    nextTick(() => {
      const el = plainEditor.value;
      if (el) {
        if (el.value !== content) el.value = content;
        el.setSelectionRange(safe, safe);
        el.focus({ preventScroll: true });
      }
      emitPlainCursorAndSelection();
    });
    return;
  }
  plainSetCaret(safe);
}

function plainUndo() {
  // #512 — Skip any duplicate no-op snapshots at the top of the stack so the
  // first Ctrl+Z after a mode switch or composition commit always undoes real text.
  while (
    plainUndoStack.length &&
    plainUndoStack[plainUndoStack.length - 1].content === plainText.value
  ) {
    popPlainUndo();
  }
  if (!plainUndoStack.length) return;
  plainRedoStack.push({ content: plainText.value, caret: plainAbsoluteCaret() });
  if (plainRedoStack.length > PLAIN_UNDO_MAX_ENTRIES) plainRedoStack.shift();
  const prev = popPlainUndo() as PlainSnapshot;
  plainHistoryTs = 0;
  applyPlainContent(prev.content, prev.caret);
}

function plainRedo() {
  while (
    plainRedoStack.length &&
    plainRedoStack[plainRedoStack.length - 1].content === plainText.value
  ) {
    plainRedoStack.pop();
  }
  if (!plainRedoStack.length) return;
  pushPlainUndo({ content: plainText.value, caret: plainAbsoluteCaret() });
  const next = plainRedoStack.pop() as PlainSnapshot;
  plainHistoryTs = 0;
  applyPlainContent(next.content, next.caret);
}

// ---- Plain editor: in-document find / replace (the textarea path has no
// CodeMirror search panel). Matches are computed over the whole document;
// navigating selects the match in the right block. ----
const plainFindOpen = ref(false);
const plainFindQuery = ref('');
const plainExternalQuery = ref('');
// #879 — regex / case flags carried by the external (search-panel) highlight.
const plainExternalRegex = ref(false);
const plainExternalCaseSensitive = ref(false);
const plainReplaceValue = ref('');
const plainFindCaseSensitive = ref(false);
const plainFindSemantic = ref(false);
const plainFindInput = ref<HTMLInputElement | null>(null);
const plainReplaceInput = ref<HTMLInputElement | null>(null);
const plainMatches = shallowRef<Array<{ start: number; end: number }>>([]);
const plainMatchIndex = ref(0);
let plainFindInputTimer: ReturnType<typeof setTimeout> | null = null;
// Where the caret was when the find bar opened: typing a query jumps to the
// first match from here on, the way Notepad and VS Code do, not from the top.
let plainFindAnchor = 0;
// #330 — the current match + visible matches, drawn. Focus stays in the find
// box while you step through matches (so Enter means "next", not "replace the
// match with a line break"), and a <textarea> paints no selection while unfocused.
const plainFindBoxes = ref<
  Array<{ top: number; left: number; width: number; height: number; current?: boolean }>
>([]);
// Docks the find bar at the bottom while the current match sits under it.
const plainFindDodge = ref(false);
const plainReplaceOpen = ref(false);
const plainFindBar = ref<HTMLDivElement | null>(null);

const plainActiveSearchQuery = computed(() =>
  plainFindOpen.value ? plainFindQuery.value : plainExternalQuery.value,
);
const plainActiveSearchCase = computed(() =>
  plainFindOpen.value ? plainFindCaseSensitive.value : plainExternalCaseSensitive.value,
);
const plainActiveSearchRegex = computed(() =>
  plainFindOpen.value ? false : plainExternalRegex.value,
);

function plainCaretDocOffset(): number {
  if (plainLiveEnabled.value) {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    const b = plainBlocks.value[plainActiveBlock.value];
    return b ? plainBlockEditStart(b) + (el?.selectionStart ?? 0) : 0;
  }
  return plainEditor.value?.selectionStart ?? 0;
}

function runPlainSearch() {
  const q = plainActiveSearchQuery.value;
  if (!q) {
    plainMatches.value = [];
    plainMatchIndex.value = 0;
    return;
  }
  if (plainFindOpen.value && plainFindSemantic.value) {
    const semHits = semanticSearchText(plainText.value, q, { orderBy: 'position', maxResults: 40 });
    plainMatches.value = semHits.map((h) => ({ start: h.from, end: h.to }));
    if (plainMatchIndex.value >= plainMatches.value.length) plainMatchIndex.value = 0;
    return;
  }
  const caseSensitive = plainActiveSearchCase.value;
  const out: Array<{ start: number; end: number }> = [];
  if (plainActiveSearchRegex.value) {
    // #879 — regex search-panel query: highlight every match in the doc.
    let re: RegExp | null = null;
    try {
      re = new RegExp(q, caseSensitive ? 'gu' : 'giu');
    } catch {
      re = null;
    }
    if (re) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(plainText.value)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        out.push({ start: m.index, end: m.index + m[0].length });
      }
    }
  } else {
    const hay = caseSensitive ? plainText.value : plainText.value.toLowerCase();
    const needle = caseSensitive ? q : q.toLowerCase();
    let i = hay.indexOf(needle);
    while (i >= 0) {
      out.push({ start: i, end: i + q.length });
      i = hay.indexOf(needle, i + Math.max(1, q.length));
    }
  }
  plainMatches.value = out;
  if (plainMatchIndex.value >= out.length) plainMatchIndex.value = 0;
}

function syncPlainRenderedSearchMarks(scrollCurrent = false) {
  const host = plainLiveHost.value;
  if (!plainLiveEnabled.value || !host) return;
  const q = plainActiveSearchQuery.value.trim();
  if (!q) {
    clearSearchMarksIn(host);
    return;
  }
  const caseSensitive = plainActiveSearchCase.value;
  const regex = plainActiveSearchRegex.value;
  const curMatch = plainMatches.value[plainMatchIndex.value] ?? null;
  const blockNodes = Array.from(host.querySelectorAll<HTMLElement>(':scope > .plain-block'));
  let currentMarkEl: HTMLElement | null = null;
  for (let bi = 0; bi < blockNodes.length; bi++) {
    const blockEl = blockNodes[bi];
    const renderEl = blockEl.querySelector<HTMLElement>('.plain-block__render');
    if (!renderEl) continue;
    const marks = applySearchMarksIn(renderEl, q, { caseSensitive, regex });
    if (marks.length === 0) continue;
    const block = plainBlocks.value[bi];
    if (!curMatch || !block || curMatch.start < block.start || curMatch.end > block.end) {
      continue;
    }
    if (block.isTable) {
      const localOffset = Math.max(0, curMatch.start - block.start);
      const hitLineOffset = block.text.slice(0, localOffset).split('\n').length - 1;
      const targetRow = hitLineOffset <= 0 ? HEADER_ROW : hitLineOffset - 2;
      const lineStart = block.text.lastIndexOf('\n', Math.max(0, localOffset - 1)) + 1;
      const beforeInLine = block.text.slice(lineStart, localOffset);
      let pipes = 0;
      let lastPipe = -1;
      for (let k = 0; k < beforeInLine.length; k++) {
        if (beforeInLine[k] === '\\') {
          k++;
          continue;
        }
        if (beforeInLine[k] === '|') {
          pipes++;
          lastPipe = k;
        }
      }
      const rawLine = block.text.slice(lineStart).split('\n')[0] ?? '';
      const hasLeadingPipe = /^\s*\|/.test(rawLine);
      const targetCol = Math.max(0, hasLeadingPipe ? pipes - 1 : pipes);
      const cellEl = renderEl.querySelector<HTMLElement>(
        `[data-row="${targetRow}"][data-col="${targetCol}"]`,
      );
      if (cellEl) {
        const cellMarks = marks.filter((mk) => cellEl.contains(mk));
        if (cellMarks.length > 0) {
          const beforeInCell = beforeInLine.slice(lastPipe + 1);
          const ord = Math.min(
            cellMarks.length - 1,
            findPreviewHitsInText(beforeInCell, q, Infinity, caseSensitive, regex).hits.length,
          );
          const chosen = cellMarks[ord] ?? cellMarks[0];
          chosen.classList.add('ps-mark--current');
          currentMarkEl = chosen;
          continue;
        }
      }
    }
    let ordInBlock = 0;
    for (let mi = 0; mi < plainMatchIndex.value; mi++) {
      const prev = plainMatches.value[mi];
      if (prev && prev.start >= block.start && prev.end <= block.end) {
        ordInBlock++;
      }
    }
    const chosen = marks[Math.min(marks.length - 1, ordInBlock)] ?? marks[0];
    chosen.classList.add('ps-mark--current');
    currentMarkEl = chosen;
  }
  if (scrollCurrent && currentMarkEl) {
    const hostRect = host.getBoundingClientRect();
    const markRect = currentMarkEl.getBoundingClientRect();
    if (hostRect.height > 0) {
      const y = markRect.top - hostRect.top + markRect.height / 2;
      host.scrollTop = Math.max(0, host.scrollTop + y - host.clientHeight / 2);
    }
  }
}

function openPlainFind(replace = false) {
  const wasOpen = plainFindOpen.value;
  const selected = plainSelectionText();
  const hasNewSelection = !!selected && !selected.includes('\n') && selected !== plainFindQuery.value;
  if (wasOpen && !hasNewSelection) {
    if (!replace && document.activeElement !== plainReplaceInput.value) {
      closePlainFind(true);
      return;
    }
    if (replace && plainReplaceOpen.value && document.activeElement === plainReplaceInput.value) {
      closePlainFind(true);
      return;
    }
  }
  plainExternalQuery.value = '';
  plainFindOpen.value = true;
  if (replace) plainReplaceOpen.value = true;
  else if (!wasOpen) plainReplaceOpen.value = false;
  if (!wasOpen) plainFindAnchor = plainCaretDocOffset();
  if (selected && !selected.includes('\n')) plainFindQuery.value = selected;
  nextTick(() => {
    // Replace (Ctrl+H) lands in the replace field when there is already
    // something to find; with an empty query it starts where the user must.
    const target = replace && plainFindQuery.value ? plainReplaceInput.value : plainFindInput.value;
    target?.focus();
    target?.select();
    revealPlainMatchFromAnchor();
  });
}

function onPlainFindKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.key === 'F3' || event.code === 'F3') && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    event.stopPropagation();
    if (!flushPlainFindInput()) {
      gotoPlainMatch(event.shiftKey ? -1 : 1);
    }
    return;
  }
  const mod = event.ctrlKey || event.metaKey;
  if (!mod || event.altKey || event.shiftKey) return;
  const letter = plainModLetter(event);
  if (letter === 'f') {
    event.preventDefault();
    event.stopPropagation();
    if (event.target === plainReplaceInput.value) {
      plainFindInput.value?.focus();
      plainFindInput.value?.select();
    } else {
      closePlainFind(true);
    }
  } else if (letter === 'h') {
    event.preventDefault();
    event.stopPropagation();
    if (event.target === plainReplaceInput.value) {
      closePlainFind(true);
    } else {
      plainReplaceInput.value?.focus();
      plainReplaceInput.value?.select();
    }
  }
}

/**
 * Close the bar. From Esc / ✕ (`toMatch`) the editor takes focus with the
 * current match selected, so you land where you searched to — the one moment
 * the editor gets focus from the find bar. Closing because the tab changed
 * must not: the match belongs to the previous document.
 */
function flushPlainFindInput(): boolean {
  if (!plainFindInputTimer) return false;
  clearTimeout(plainFindInputTimer);
  plainFindInputTimer = null;
  if (plainFindInput.value && plainFindInput.value.value !== plainFindQuery.value) {
    plainFindQuery.value = plainFindInput.value.value;
  }
  revealPlainMatchFromAnchor();
  return true;
}

function closePlainFind(toMatch = false) {
  if (toMatch) flushPlainFindInput();
  else if (plainFindInputTimer) {
    clearTimeout(plainFindInputTimer);
    plainFindInputTimer = null;
  }
  const m = plainMatches.value[plainMatchIndex.value];
  const hadQuery = !!plainFindQuery.value;
  plainFindOpen.value = false;
  plainExternalQuery.value = '';
  plainFindBoxes.value = [];
  plainFindDodge.value = false;
  syncPlainRenderedSearchMarks(false);
  if (toMatch && m && hadQuery) selectPlainRange(m.start, m.end, true);
}

/** Jump to the first match at or after where the caret was when the bar opened. */
function revealPlainMatchFromAnchor() {
  runPlainSearch();
  const ms = plainMatches.value;
  if (!ms.length) {
    plainFindBoxes.value = [];
    syncPlainRenderedSearchMarks(false);
    return;
  }
  const i = ms.findIndex((m) => m.start >= plainFindAnchor);
  plainMatchIndex.value = i < 0 ? 0 : i;
  const m = ms[plainMatchIndex.value];
  selectPlainRange(m.start, m.end);
}

/** Enter → next match, Shift+Enter → previous; focus stays in the box. */
function onPlainFindEnter(event: KeyboardEvent) {
  // The Enter that commits an IME candidate is the IME's, not ours.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (flushPlainFindInput()) return;
  gotoPlainMatch(event.shiftKey ? -1 : 1);
}

function onPlainFindInput(value: string, composing = false) {
  // Not mid-IME-composition: mutating `plainFindQuery` (which binds `:value` on
  // the <input>) or moving the editor's selection while a CJK IME is composing
  // disrupts WebView2 / WKWebView IME state. Commit once `compositionend` fires.
  if (composing) return;
  if (plainFindInputTimer) {
    clearTimeout(plainFindInputTimer);
    plainFindInputTimer = null;
  }
  plainFindQuery.value = value;
  if ((plainText.value?.length ?? 0) > 16384 && value.length > 0) {
    plainFindInputTimer = setTimeout(() => {
      plainFindInputTimer = null;
      revealPlainMatchFromAnchor();
    }, 50);
    return;
  }
  revealPlainMatchFromAnchor();
}

/**
 * Select [start, end) in the plain editor and scroll it to the middle of the
 * view. The editor is only focused when `focusEditor` is set: stepping
 * through matches must leave focus in the find box, or the next Enter lands
 * in the document and replaces the match with a line break (#330).
 */
function selectPlainRange(start: number, end: number, focusEditor = false) {
  if (plainLiveEnabled.value) {
    // Auto-unfold any heading section containing `start` so Find / gotoLine
    // never lands on a hidden block that vanishes again on blur.
    if (plainFolds.value.length > 0) {
      const headings = scanHeadings(plainText.value || '').filter((h) => h.foldable);
      const coveringLines = new Set(
        headings
          .filter((h) => start >= h.headingEnd && start <= h.end)
          .map((h) => h.line),
      );
      if (coveringLines.size > 0) {
        plainFolds.value = plainFolds.value.filter((f) => !coveringLines.has(f.line));
      }
    }
    const blocks = plainBlocks.value;
    const bi = blocks.findIndex((b) => start >= b.start && start < b.end);
    plainActiveBlock.value = bi < 0 ? Math.max(0, blocks.length - 1) : bi;
    nextTick(() => {
      const el = plainBlockEditors.value[plainActiveBlock.value];
      const b = plainBlocks.value[plainActiveBlock.value];
      if (!b) return;
      if (!el) {
        // Collapsed table / Mermaid block: no <textarea> is mounted while
        // `sourceCollapsed` is true, so scroll the rendered block card into view
        // and highlight the exact matched cell / text node via `<mark class="ps-mark">`.
        const host = plainLiveHost.value;
        const blockEl = host?.querySelector<HTMLElement>(`[data-plain-block-index="${plainActiveBlock.value}"]`);
        if (host && blockEl) {
          const y = blockEl.getBoundingClientRect().top - host.getBoundingClientRect().top + blockEl.offsetHeight / 2;
          host.scrollTop = Math.max(0, host.scrollTop + y - host.clientHeight / 2);
        } else {
          blockEl?.scrollIntoView({ block: 'center' });
        }
        plainFindBoxes.value = [];
        syncPlainRenderedSearchMarks(true);
        return;
      }
      // preventScroll: focus() otherwise scrolls the whole textarea into view
      // — for a tall block, its top — and the view visibly bounced from there
      // back to the match (#330).
      if (focusEditor) el.focus({ preventScroll: true });
      const editStart = plainBlockEditStart(b);
      const s = Math.max(0, Math.min(start - editStart, el.value.length));
      const e = Math.max(s, Math.min(end - editStart, el.value.length));
      el.setSelectionRange(s, e);
      // Centre the *match*, not the block: a block can be a several-screen
      // code fence or paragraph, and centring that leaves the match off-screen.
      // Size it first — a just-mounted textarea is still two rows tall, and the
      // host would clamp the scroll to a document that short.
      autoSizePlainBlock(el);
      const host = plainLiveHost.value;
      if (host) {
        const y = el.getBoundingClientRect().top - host.getBoundingClientRect().top
          + plainPaddingTopPx(el) + caretTopPx(el, el.value, s);
        host.scrollTop = Math.max(0, host.scrollTop + y - host.clientHeight / 2);
      } else {
        el.scrollIntoView({ block: 'center' });
      }
      emitPlainCursorAndSelection();
      updatePlainFindBoxes();
      syncPlainRenderedSearchMarks(false);
      pinPlainBlockInView();
    });
    return;
  }
  const el = plainEditor.value;
  if (!el) return;
  if (focusEditor) el.focus({ preventScroll: true });
  el.setSelectionRange(start, end);
  // #255 — setSelectionRange() selects but never scrolls a <textarea>.
  // Mirror only the target's own logical line (combined with `plainLineTopPx`)
  // instead of laying out the entire multi-thousand-line document in a mirror div!
  const text = el.value;
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nl = text.indexOf('\n', lineStart);
  const lineText = text.slice(lineStart, nl < 0 ? text.length : nl);
  const point = caretPointPx(el, lineText, start - lineStart);
  const lineTop = plainLineTopPx(lineAt(text, start), point.height || plainLineHeightPx());
  el.scrollTop = Math.max(0, plainPaddingTopPx(el) + lineTop + point.top - el.clientHeight / 2);
  emitPlainCursorAndSelection();
  updatePlainFindBoxes();
}

// #330 — "it finds the right place, then bounces up a few lines". Blocks above
// the match keep changing height after the jump: the block that was being
// edited goes back to rendered HTML, and code highlighting, maths and diagrams
// render asynchronously. The browser's scroll anchoring absorbs some of that,
// but only for changes above its anchor node — near the top of the view — so
// a block that grows between there and the match still pushes the match out
// of the spot it was scrolled to. For a moment after a jump, follow the match:
// whatever it moved on screen, scroll by the same. Stops once the user
// scrolls, clicks or types.
let plainPinRaf = 0;
let plainPinStop: (() => void) | null = null;
function pinPlainBlockInView() {
  plainPinStop?.();
  const host = plainLiveHost.value;
  if (!host) return;
  // Re-read the active textarea each frame rather than holding one: the block
  // list re-renders around a jump, and a stale element reports a stale place.
  const current = () => plainBlockEditors.value[plainActiveBlock.value] ?? null;
  const topOf = () => {
    const el = current();
    return el ? el.getBoundingClientRect().top - host.getBoundingClientRect().top : null;
  };
  let last = topOf();
  const until = performance.now() + 1500;
  const stop = () => {
    cancelAnimationFrame(plainPinRaf);
    plainPinRaf = 0;
    host.removeEventListener('wheel', stop);
    host.removeEventListener('pointerdown', stop);
    host.removeEventListener('keydown', stop);
    if (plainPinStop === stop) plainPinStop = null;
  };
  plainPinStop = stop;
  host.addEventListener('wheel', stop, { passive: true });
  host.addEventListener('pointerdown', stop);
  host.addEventListener('keydown', stop);
  let lastEl = current();
  const tick = () => {
    const now = topOf();
    if (now == null || last == null || performance.now() > until) {
      stop();
      return;
    }
    const el = current();
    if (Math.abs(now - last) > 0.5) {
      host.scrollTop += now - last;
      last = topOf();
    }
    // A new element needs its highlight measured again.
    if (el !== lastEl) updatePlainFindBoxes();
    lastEl = el;
    plainPinRaf = requestAnimationFrame(tick);
  };
  plainPinRaf = requestAnimationFrame(tick);
}

// Flat editor: the match's rects in text-flow px, cached so that scrolling
// only re-positions them — measuring means laying the whole document out in
// the mirror, which is fine once per jump and not once per scroll frame.
let plainFindFlowCache: {
  text: string;
  start: number;
  end: number;
  width: number;
  rects: Array<{ top: number; left: number; width: number; height: number }>;
} | null = null;

function matchFlowRects(el: HTMLTextAreaElement, text: string, s: number, e: number) {
  const a = caretPointPx(el, text, s);
  const b = caretPointPx(el, text, e);
  if (Math.abs(a.top - b.top) < a.height / 2) {
    return [{ top: a.top, left: a.left, width: Math.max(2, b.left - a.left), height: a.height }];
  }
  // Soft-wrapped across rows: to the end of the first row, from the start of
  // the last. (A query has no line breaks, so it spans two rows at most in
  // practice.)
  const cs = window.getComputedStyle(el);
  const contentW = el.clientWidth
    - (Number.parseFloat(cs.paddingLeft) || 0) - (Number.parseFloat(cs.paddingRight) || 0);
  return [
    { top: a.top, left: a.left, width: Math.max(2, contentW - a.left), height: a.height },
    { top: b.top, left: 0, width: Math.max(2, b.left), height: b.height },
  ];
}

/** Re-draw the current-match + visible-matches highlights (and dodge the bar if it covers the current match). */
function updatePlainFindBoxes() {
  const activeQuery = plainActiveSearchQuery.value;
  const m = activeQuery ? plainMatches.value[plainMatchIndex.value] : null;
  const el = plainActiveTextarea();
  if (!activeQuery || !m || !el) {
    plainFindBoxes.value = [];
    return;
  }
  const cs = window.getComputedStyle(el);
  const padTop = Number.parseFloat(cs.paddingTop) || 0;
  const padLeft = Number.parseFloat(cs.paddingLeft) || 0;
  let boxes: Array<{ top: number; left: number; width: number; height: number; current?: boolean }>;
  if (plainLiveEnabled.value) {
    const b = plainBlocks.value[plainActiveBlock.value];
    const block = el.parentElement;
    if (!b || !block) {
      plainFindBoxes.value = [];
      return;
    }
    // Relative to the block the boxes are rendered in (see the template).
    const bRect = block.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const ox = eRect.left - bRect.left + padLeft;
    const oy = eRect.top - bRect.top + padTop;
    boxes = [];
    const ms = plainMatches.value;
    const editStart = plainBlockEditStart(b);
    const editEnd = editStart + el.value.length;
    let countInBlock = 0;
    for (let idx = 0; idx < ms.length; idx++) {
      const hit = ms[idx];
      if (hit.start < editStart || hit.end > editEnd) continue;
      if (countInBlock >= 150 && idx !== plainMatchIndex.value) continue;
      countInBlock++;
      const isCurrent = idx === plainMatchIndex.value;
      const rects = matchFlowRects(el, el.value, hit.start - editStart, hit.end - editStart);
      for (const r of rects) {
        boxes.push({ ...r, left: r.left + ox, top: r.top + oy, current: isCurrent });
      }
    }
  } else {
    const text = el.value;
    const width = el.clientWidth;
    const container = el.parentElement;
    if (!container) {
      plainFindBoxes.value = [];
      return;
    }
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const ox = eRect.left - cRect.left + padLeft - el.scrollLeft;
    const oy = eRect.top - cRect.top + padTop - el.scrollTop;
    const viewTopInFlow = Math.max(0, el.scrollTop - el.clientHeight * 0.5);
    const viewBottomInFlow = el.scrollTop + el.clientHeight * 1.5;
    const defaultLh = plainLineHeightPx();

    const measureFlatMatch = (hit: { start: number; end: number }, useCache: boolean) => {
      if (useCache) {
        const c = plainFindFlowCache;
        if (c && c.text === text && c.start === hit.start && c.end === hit.end && c.width === width) {
          return c.rects;
        }
      }
      const lineStart = text.lastIndexOf('\n', Math.max(0, hit.start - 1)) + 1;
      const nl = text.indexOf('\n', lineStart);
      const lineText = text.slice(lineStart, nl < 0 ? text.length : nl);
      const localEnd = Math.min(lineText.length, hit.end - lineStart);
      const localRects = matchFlowRects(el, lineText, hit.start - lineStart, localEnd);
      const lh = localRects[0]?.height || defaultLh;
      const baseTop = plainLineTopPx(lineAt(text, hit.start), lh);
      const computedRects = localRects.map((r) => ({ ...r, top: baseTop + r.top }));
      if (useCache) {
        plainFindFlowCache = { text, start: hit.start, end: hit.end, width, rects: computedRects };
      }
      return computedRects;
    };

    boxes = [];
    const ms = plainMatches.value;
    let measured = 0;
    for (let idx = 0; idx < ms.length; idx++) {
      const hit = ms[idx];
      const isCurrent = idx === plainMatchIndex.value;
      if (!isCurrent) {
        if (measured >= 120) continue;
        const approxTop = plainLineTopPx(lineAt(text, hit.start), defaultLh);
        if (approxTop < viewTopInFlow || approxTop > viewBottomInFlow) continue;
      }
      measured++;
      const rects = measureFlatMatch(hit, isCurrent);
      for (const r of rects) {
        const mapped = { ...r, left: r.left + ox, top: r.top + oy, current: isCurrent };
        if (mapped.top + mapped.height > eRect.top - cRect.top && mapped.top < eRect.bottom - cRect.top) {
          boxes.push(mapped);
        }
      }
    }
  }
  plainFindBoxes.value = boxes;
  nextTick(updatePlainFindDodge);
}

// #330 — "the find box covers what I searched for". Centring keeps a match
// clear of the bar except near the very top of the document, where there is
// no room to scroll it lower; there, the bar steps aside to the bottom.
function updatePlainFindDodge() {
  const bar = plainFindBar.value;
  const el = plainActiveTextarea();
  if (!bar || !el || !plainFindBoxes.value.length) {
    plainFindDodge.value = false;
    return;
  }
  // Both editors lay the boxes out in the textarea's parent (the block, or the
  // flat editor's frame); the bar is positioned in its own offset parent.
  // Compare in viewport coordinates.
  const container = el.parentElement;
  const frame = bar.offsetParent as HTMLElement | null;
  if (!container || !frame) return;
  const cRect = container.getBoundingClientRect();
  const fRect = frame.getBoundingClientRect();
  // Judge against where the bar sits when docked at the top (top: 8px,
  // right: 16px), whichever way it is docked now — or it would flip back and
  // forth between the two.
  const barRight = fRect.right - 16;
  const barLeft = barRight - bar.offsetWidth;
  const barTop = fRect.top + 8;
  const barBottom = barTop + bar.offsetHeight;
  plainFindDodge.value = plainFindBoxes.value.some((r) => {
    if (r.current === false) return false;
    const top = cRect.top + r.top;
    const left = cRect.left + r.left;
    return top < barBottom && top + r.height > barTop && left + r.width > barLeft && left < barRight;
  });
}

function gotoPlainMatch(delta: number) {
  if (flushPlainFindInput()) return;
  if (!plainMatches.value.length) {
    runPlainSearch();
    if (!plainMatches.value.length) return;
  }
  const n = plainMatches.value.length;
  plainMatchIndex.value = ((plainMatchIndex.value + delta) % n + n) % n;
  const m = plainMatches.value[plainMatchIndex.value];
  if (m) selectPlainRange(m.start, m.end);
}

function replacePlainCurrent() {
  flushPlainFindInput();
  const m = plainMatches.value[plainMatchIndex.value];
  if (!m) return;
  recordPlainHistory();
  const r = plainReplaceValue.value;
  const next = plainText.value.slice(0, m.start) + r + plainText.value.slice(m.end);
  applyPlainContent(next, m.start + r.length);
  nextTick(() => {
    runPlainSearch();
    if (plainMatches.value.length) {
      if (plainMatchIndex.value >= plainMatches.value.length) plainMatchIndex.value = 0;
      const nm = plainMatches.value[plainMatchIndex.value];
      if (nm) selectPlainRange(nm.start, nm.end);
    } else {
      plainFindBoxes.value = [];
    }
  });
}

// Edits made while the bar is open (typing in the document, undo, a replace)
// move every match after them; recount so the counter and the highlight stay
// on real text instead of on stale offsets.
watch(plainText, () => {
  if (!plainFindOpen.value) {
    if (plainExternalQuery.value) {
      plainExternalQuery.value = '';
      plainMatches.value = [];
      plainFindBoxes.value = [];
      nextTick(() => syncPlainRenderedSearchMarks(false));
    }
    return;
  }
  if (!plainFindQuery.value) return;
  runPlainSearch();
  plainFindFlowCache = null;
  nextTick(() => {
    updatePlainFindBoxes();
    syncPlainRenderedSearchMarks(false);
  });
});

function replacePlainAll() {
  flushPlainFindInput();
  if (!plainFindQuery.value || !plainMatches.value.length) return;
  recordPlainHistory();
  const r = plainReplaceValue.value;
  const parts: string[] = [];
  let last = 0;
  for (const m of plainMatches.value) {
    parts.push(plainText.value.slice(last, m.start), r);
    last = m.end;
  }
  parts.push(plainText.value.slice(last));
  const result = parts.join('');
  applyPlainContent(result, result.length);
  nextTick(runPlainSearch);
}

// ---- Plain editor: autocomplete popup (/ slash commands, [[ wikilinks,
// # tags, @ citations, ``` fence languages). Triggers as you type; ↑/↓
// navigate, Enter/Tab insert, Esc dismisses. Reuses the same data the
// CodeMirror editor uses. ----
type AcKind = 'slash' | 'wikilink' | 'tag' | 'citation' | 'fence';
interface AcItem {
  label: string;
  hint?: string;
  icon?: string;
  group?: string;
  insert: string;
  cursorOffset: number;
}
const acOpen = ref(false);
const acItems = ref<AcItem[]>([]);
const acIndex = ref(0);
const acPos = ref<{ left: number; top: number }>({ left: 0, top: 0 });
let acTriggerStart = -1;
let acKind: AcKind | null = null;
let acQuery = '';
let acUserNavigated = false;

function closePlainAutocomplete() {
  acOpen.value = false;
  acItems.value = [];
  acTriggerStart = -1;
  acKind = null;
  acQuery = '';
  acUserNavigated = false;
}

function baseNoteName(path: string): string {
  return (path.split(/[\\/]/).pop() || path).replace(/\.md$/i, '');
}

function buildAcItems(kind: AcKind, query: string): AcItem[] {
  const q = query.toLowerCase();
  if (kind === 'slash') {
    const isZh = (settings.language || '').toLowerCase().startsWith('zh');
    const showGroups = !query.trim();
    let prevCat: SlashCategory | 'custom' | null = null;
    return filterBlocks(SLASH_BLOCKS, query).map((b) => {
      const ex = expandSnippet(b.snippet, '');
      const lKey = `slashCommands.labels.${b.id}`;
      const hKey = `slashCommands.hints.${b.id}`;
      const trL = t(lKey);
      const trH = t(hKey);
      let group: string | undefined;
      if (showGroups) {
        const cat: SlashCategory | 'custom' = b.category ?? 'custom';
        if (cat !== prevCat) {
          prevCat = cat;
          group = slashCategoryTitle(b.category, isZh);
        }
      }
      return {
        label: trL !== lKey ? trL : b.label,
        hint: trH !== hKey ? trH : b.hint,
        icon: b.icon,
        group,
        insert: ex.text,
        cursorOffset: ex.cursorOffset,
      };
    });
  }
  if (kind === 'wikilink') {
    return (workspaceIndex.entries || [])
      .map((e) => e.title || baseNoteName(e.path))
      .filter((n) => n && n.toLowerCase().includes(q))
      .slice(0, 8)
      .map((n) => ({ label: n, hint: 'wiki', insert: `[[${n}]]`, cursorOffset: n.length + 4 }));
  }
  if (kind === 'tag') {
    return (workspaceIndex.tags || [])
      .filter((t) => t.tag.toLowerCase().includes(q))
      .slice(0, 8)
      .map((t) => ({ label: `#${t.tag}`, hint: String(t.count), insert: `#${t.tag} `, cursorOffset: t.tag.length + 2 }));
  }
  // ``` fence languages (#297) — the same catalogue the CodeMirror source
  // uses, so both editors offer the same rows in the same order.
  if (kind === 'fence') {
    return filterFenceLanguages(query, 10).map((lang) => ({
      label: lang.name,
      hint: lang.hint,
      insert: lang.name,
      cursorOffset: lang.name.length,
    }));
  }
  // citation
  return cachedCitations
    .filter((c) => (c.key || '').toLowerCase().includes(q))
    .slice(0, 8)
    .map((c) => ({ label: `@${c.key}`, hint: (c.title ? String(c.title).slice(0, 32) : ''), insert: `@${c.key} `, cursorOffset: c.key.length + 2 }));
}

function caretRectFromHighlight(caret: number): { left: number; bottom: number } | null {
  if (plainLiveEnabled.value) {
    // Anchor the autocomplete popup to the active block's textarea (bottom-left).
    // A textarea can't give per-caret pixel coords without a mirror element, and
    // blocks are short, so anchoring below the block is accurate enough.
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, bottom: r.top + Math.min(r.height, 24) };
  }
  // Flat plain editor: one textarea holds the whole document, so "below the
  // element" would be nowhere near the caret. Measure the caret's own row.
  const el = plainEditor.value;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const cs = window.getComputedStyle(el);
  const padTop = Number.parseFloat(cs.paddingTop || '0') || 0;
  const padLeft = Number.parseFloat(cs.paddingLeft || '0') || 0;
  const top = caretTopPx(el, el.value, Math.max(0, Math.min(caret, el.value.length)));
  return {
    left: r.left + padLeft,
    bottom: r.top + padTop + top - el.scrollTop + plainLineHeightPx(),
  };
}

function maybeOpenPlainAutocomplete(el: HTMLTextAreaElement) {
  if (plainComposing.value) return;
  const caret = el.selectionStart ?? 0;
  const before = el.value.slice(0, caret);
  let kind: AcKind | null = null;
  let query = '';
  let m: RegExpMatchArray | null;
  if ((m = before.match(/(?:^|\n)[ \t]*\/([^\s/]*)$/))) { kind = 'slash'; query = m[1]; acTriggerStart = caret - m[1].length - 1; }
  else if ((m = before.match(/\[\[([^\]\n]*)$/))) { kind = 'wikilink'; query = m[1]; acTriggerStart = caret - m[1].length - 2; }
  else if ((m = before.match(/(?:^|[\s(])#([^\s#]*)$/))) { kind = 'tag'; query = m[1]; acTriggerStart = caret - m[1].length - 1; }
  else if ((m = before.match(/(?:^|[\s(])@([^\s@]*)$/))) { kind = 'citation'; query = m[1]; acTriggerStart = caret - m[1].length - 1; }
  else {
    // ``` fence opener (#297). Same helper the CodeMirror source uses, so the
    // two editors cannot disagree about what counts as an opener — and the
    // same "already inside a fence" test, so typing the *closing* fence never
    // pops a list whose Enter would insert a language into it.
    const opener = settings.fenceLanguageSuggestions ? matchFenceOpener(before) : null;
    if (opener && !isInsideFenceBefore(before.slice(0, before.lastIndexOf('\n') + 1))) {
      kind = 'fence';
      query = opener.query;
      acTriggerStart = opener.queryStart;
    }
  }
  if (!kind) { closePlainAutocomplete(); return; }
  const items = buildAcItems(kind, query);
  if (!items.length) { closePlainAutocomplete(); return; }
  acKind = kind;
  acQuery = query;
  acUserNavigated = false;
  acItems.value = items;
  acIndex.value = 0;
  acOpen.value = true;
  nextTick(() => {
    const rect = caretRectFromHighlight(acTriggerStart);
    if (rect) acPos.value = { left: Math.round(rect.left), top: Math.round(rect.bottom + 4) };
  });
}

function applyPlainAutocomplete(item: AcItem, triggerKey?: string) {
  const currentKind = acKind;
  if (!plainLiveEnabled.value) {
    // Flat plain editor — no blocks, so edit the whole-document textarea
    // directly and push the result through the same path as normal typing.
    const flat = plainEditor.value;
    if (!flat || acTriggerStart < 0) { closePlainAutocomplete(); return; }
    const caret = flat.selectionStart ?? flat.value.length;
    const lineStart = flat.value.lastIndexOf('\n', Math.max(0, acTriggerStart - 1)) + 1;
    const lineIndent = /^[ \t]+/.exec(flat.value.slice(lineStart, acTriggerStart))?.[0] ?? '';
    const expanded = lineIndent && item.insert.includes('\n')
      ? indentExpandedSnippet({ text: item.insert, cursorOffset: item.cursorOffset }, lineIndent)
      : { text: item.insert, cursorOffset: item.cursorOffset };
    let value = flat.value.slice(0, acTriggerStart) + expanded.text + flat.value.slice(caret);
    let newCaret = acTriggerStart + expanded.cursorOffset;
    // #774 — Pressing Enter on a fence-language completion opens and closes the
    // code block in a single keypress (Typora-style), parking the caret inside.
    if (currentKind === 'fence' && triggerKey === 'Enter') {
      const auto = computeAutoCloseFence(value, newCaret);
      if (auto) {
        value = value.slice(0, newCaret) + auto.insert + value.slice(newCaret);
        newCaret += auto.caretDelta;
      }
    }
    closePlainAutocomplete();
    recordPlainHistory();
    flat.value = value;
    plainText.value = value;
    tabs.setContent(props.tab.id, value);
    nextTick(() => {
      flat.focus();
      const p = Math.max(0, Math.min(newCaret, flat.value.length));
      flat.setSelectionRange(p, p);
      emitPlainCursorAndSelection();
    });
    return;
  }
  const el = plainBlockEditors.value[plainActiveBlock.value];
  if (!el || acTriggerStart < 0) { closePlainAutocomplete(); return; }
  const index = plainActiveBlock.value;
  const oldEditStart = plainBlockEditStart(plainBlocks.value[index]);
  const caret = el.selectionStart ?? el.value.length;
  const start = acTriggerStart;
  const lineStart = el.value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lineIndent = /^[ \t]+/.exec(el.value.slice(lineStart, start))?.[0] ?? '';
  const expanded = lineIndent && item.insert.includes('\n')
    ? indentExpandedSnippet({ text: item.insert, cursorOffset: item.cursorOffset }, lineIndent)
    : { text: item.insert, cursorOffset: item.cursorOffset };
  let value = el.value.slice(0, start) + expanded.text + el.value.slice(caret);
  let newCaret = start + expanded.cursorOffset;
  if (currentKind === 'fence' && triggerKey === 'Enter') {
    const auto = computeAutoCloseFence(value, newCaret);
    if (auto) {
      value = value.slice(0, newCaret) + auto.insert + value.slice(newCaret);
      newCaret += auto.caretDelta;
    }
  }
  const absCaret = oldEditStart + newCaret;
  closePlainAutocomplete();
  updatePlainBlock(index, value, newCaret);
  nextTick(() => {
    const activeBlock = plainBlocks.value[plainActiveBlock.value];
    const e2 = plainBlockEditors.value[plainActiveBlock.value];
    if (e2 && activeBlock) {
      const editText = plainBlockEditableText(activeBlock);
      if (e2.value !== editText) e2.value = editText;
      autoSizePlainBlock(e2);
      e2.focus();
      const relPos = plainBlockAbsoluteToEditCaret(activeBlock, absCaret);
      e2.setSelectionRange(relPos, relPos);
      emitPlainCursorAndSelection();
    }
  });
}

/** Returns true if the keydown was consumed by the autocomplete popup. */
function handleAutocompleteKeydown(event: KeyboardEvent): boolean {
  if (!acOpen.value || !acItems.value.length) return false;
  if (event.key === 'ArrowDown') { event.preventDefault(); acUserNavigated = true; acIndex.value = (acIndex.value + 1) % acItems.value.length; return true; }
  if (event.key === 'ArrowUp') { event.preventDefault(); acUserNavigated = true; acIndex.value = (acIndex.value - 1 + acItems.value.length) % acItems.value.length; return true; }
  if (event.key === 'Enter' || event.key === 'Tab') {
    // #774 — Bare ` ``` ` + immediate Enter (no language query typed and no
    // arrow-key pick) dismisses the popup and falls through to `computeSmartEnter`
    // so it creates a plain fenced code block (` ```\n|\n``` `) instead of
    // inserting `mermaid`.
    if (event.key === 'Enter' && acKind === 'fence' && !acQuery && !acUserNavigated) {
      closePlainAutocomplete();
      return false;
    }
    event.preventDefault();
    applyPlainAutocomplete(acItems.value[acIndex.value], event.key);
    return true;
  }
  if (event.key === 'Escape') { event.preventDefault(); closePlainAutocomplete(); return true; }
  return false;
}

/** Compute a Tab/Shift+Tab indent edit over the textarea's current selection. */
function computePlainTabEdit(
  el: HTMLTextAreaElement,
  outdent: boolean,
): { value: string; selStart: number; selEnd: number } {
  // #110 / #159 — 4-space tab indent in source mode so nested ordered/unordered
  // lists and code blocks satisfy CommonMark 4-space rules.
  const INDENT = '    ';
  const v = el.value;
  const s = el.selectionStart ?? 0;
  const e = el.selectionEnd ?? 0;
  // F-7 — list items nest at their parent's content column, as in CodeMirror.
  const list = props.tab.language === 'markdown' ? listIndentEdit(v, s, e, outdent) : null;
  if (list) {
    return { value: v.slice(0, list.from) + list.insert + v.slice(list.to), selStart: list.selFrom, selEnd: list.selTo };
  }
  if (!outdent && s === e) {
    return { value: v.slice(0, s) + INDENT + v.slice(e), selStart: s + INDENT.length, selEnd: s + INDENT.length };
  }
  const lineStart = v.lastIndexOf('\n', s - 1) + 1;
  const nl = v.indexOf('\n', e);
  const lineEnd = nl < 0 ? v.length : nl;
  const region = v.slice(lineStart, lineEnd);
  const lines = region.split('\n');
  let deltaFirst = 0;
  let deltaTotal = 0;
  const newLines = lines.map((ln, i) => {
    if (outdent) {
      const m = ln.match(/^( {1,4}|\t)/);
      const removed = m ? m[0].length : 0;
      if (i === 0) deltaFirst = -removed;
      deltaTotal -= removed;
      return ln.slice(removed);
    }
    if (i === 0) deltaFirst = INDENT.length;
    deltaTotal += INDENT.length;
    return INDENT + ln;
  });
  const value = v.slice(0, lineStart) + newLines.join('\n') + v.slice(lineEnd);
  const selStart = Math.max(lineStart, s + deltaFirst);
  const selEnd = Math.max(selStart, e + deltaTotal);
  return { value, selStart, selEnd };
}

/**
 * Extract the lowercase letter for a Ctrl/Cmd chord in the plain editor.
 * On Windows WebView2 with an IME attached (even in English mode), Ctrl+Z/Y/F/A/J
 * can arrive with `event.key === 'Process'` (`keyCode === 229`) and physical key
 * in `event.code` (`KeyZ`, etc.) — see `eventToCombo` in `lib/keybindings.ts`.
 */
function plainModLetter(event: KeyboardEvent): string {
  const raw = event.key;
  if (raw && raw !== 'Process' && event.keyCode !== 229) {
    if (/^[a-zA-Z]$/.test(raw)) return raw.toLowerCase();
    // #1004 — Non-Latin keyboard layouts (Cyrillic, Greek, Hebrew, Arabic…)
    // emit localized glyphs in `event.key` while `event.code` stays `Key*`.
    if (/^Key[A-Z]$/.test(event.code)) {
      const isAltGraph =
        typeof event.getModifierState === 'function' &&
        event.getModifierState('AltGraph') &&
        !event.metaKey;
      if (!isAltGraph) return layoutLetterForCode(event.code).toLowerCase();
    }
    if (raw.length === 1) return raw.toLowerCase();
  }
  if ((raw === 'Process' || event.keyCode === 229) && /^Key[A-Z]$/.test(event.code)) {
    return layoutLetterForCode(event.code).toLowerCase();
  }
  return '';
}

function runPlainSelectAll(targetEl?: HTMLTextAreaElement | null): void {
  if (plainLiveEnabled.value) {
    if (!plainSelectAll.value && props.tab.language === 'markdown') {
      const el = targetEl ?? plainBlockEditors.value[plainActiveBlock.value];
      if (el) {
        const r = selectCodeBlockBody(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
        if (r) {
          el.focus();
          el.setSelectionRange(r.from, r.to);
          clearStrayDocumentSelection(el);
          emitPlainCursorAndSelection();
          return;
        }
      }
    }
    enterPlainSelectAll();
    return;
  }
  const el = targetEl ?? plainEditor.value;
  if (el) {
    el.focus();
    const r = props.tab.language === 'markdown'
      ? selectCodeBlockBody(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0)
      : null;
    if (r) el.setSelectionRange(r.from, r.to);
    else el.select();
    clearStrayDocumentSelection(el);
    emitPlainCursorAndSelection();
  }
}

/** Shared keydown handling (undo/redo, Tab indent) for the plain editors. */
function handlePlainKeydownShared(event: KeyboardEvent): boolean {
  if (event.key === 'Escape' && !plainFindOpen.value && plainExternalQuery.value) {
    event.preventDefault();
    plainExternalQuery.value = '';
    plainMatches.value = [];
    plainFindBoxes.value = [];
    syncPlainRenderedSearchMarks(false);
    return true;
  }
  const mod = event.ctrlKey || event.metaKey;
  const letter = mod ? plainModLetter(event) : '';
  if (mod && !event.altKey && !event.shiftKey && letter === 'f') {
    event.preventDefault();
    openPlainFind();
    return true;
  }
  if (mod && !event.altKey && letter === 'z') {
    event.preventDefault();
    if (event.shiftKey) plainRedo();
    else plainUndo();
    return true;
  }
  if (mod && !event.altKey && letter === 'y') {
    event.preventDefault();
    plainRedo();
    return true;
  }
  // Ctrl/Cmd+A — select code-block body first when inside a fence, then
  // whole-document select-all on a second press.
  //   • Live block editor: merge blocks into one textarea and select it
  //     (native select-all otherwise stops at the current block).
  //   • Single-textarea (edit-only / split): select the textarea's own
  //     content in JS and preventDefault. #189/#210 — on Windows WebView2 the
  //     native Ctrl+A / Edit→Select All escalates to a PAGE-level document
  //     selection (the whole editor chrome, not just the field). That document
  //     Range then can't be cleared by a click, so the editor reads as
  //     "frozen" until a reload/tab-switch rebuilds the DOM. Owning the key
  //     ourselves keeps the selection scoped to the field and never lets the
  //     page-level select-all fire. Verified in the real WebView2 engine that
  //     a textarea selection there also mirrors into `window.getSelection()`,
  //     so we clear that stray document Range too (harmless on Mac/Linux where
  //     it's already empty).
  if (mod && !event.altKey && letter === 'a') {
    event.preventDefault();
    runPlainSelectAll();
    return true;
  }
  // Ctrl/Cmd+J — AI rewrite of the selection (matches cm-ai-rewrite). The
  // overlay + accept path are shared with the CodeMirror editor; accept replaces
  // the (retained) selection via the insert-markdown channel.
  if (!IS_APP_STORE_BUILD && mod && !event.altKey && letter === 'j') {
    const sel = plainAbsoluteSelection();
    const text = plainSelectionText();
    if (sel && text) {
      event.preventDefault();
      window.dispatchEvent(
        new CustomEvent('solomd:ai-rewrite-open', { detail: { selection: text, from: sel.from, to: sel.to } }),
      );
      return true;
    }
  }
  return false;
}

/**
 * #189/#210 — clear a stray *document-level* Range that WebView2 mirrors from
 * a `<textarea>` selection. On Mac/Linux `window.getSelection()` is empty while
 * a textarea is selected, but WebView2 reflects the field selection as a real
 * document Range that can outlive it and block click-to-deselect. Removing it
 * (while keeping the textarea's own `selectionStart/End`) restores normal
 * behaviour. `keep` is the field that legitimately owns the selection, so we
 * only strip ranges that fall outside it. No-op where getSelection is empty.
 */
function clearStrayDocumentSelection(keep: HTMLElement): void {
  try {
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    // Preserve ranges owned by `keep` itself or Chromium/WebView2's
    // parent-anchored mirror of a `<textarea>` selection so native drag-out
    // never loses the selection, while still stripping stray selections in
    // other panes/blocks (#189/#210).
    if (isTextareaMirrorRange(sel.getRangeAt(0), keep)) return;
    sel.removeAllRanges();
  } catch {
    /* getSelection unavailable — nothing to clear */
  }
}

function plainAbsoluteSelection(): { from: number; to: number } | null {
  if (plainLiveEnabled.value) {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    const block = plainBlocks.value[plainActiveBlock.value];
    if (!el || !block) return null;
    const editStart = plainBlockEditStart(block);
    return { from: editStart + (el.selectionStart ?? 0), to: editStart + (el.selectionEnd ?? 0) };
  }
  const el = plainEditor.value;
  if (!el) return null;
  return { from: el.selectionStart ?? 0, to: el.selectionEnd ?? 0 };
}

/**
 * Markdown list / quote continuation on Enter (#341) — same rule for both
 * plain editors, see lib/list-continuation.ts. Returns null to let the
 * textarea insert a plain newline.
 */
function computeSmartEnter(el: HTMLTextAreaElement): { value: string; caret: number } | null {
  // #774 — Inside a closed fenced code block, Enter inserts a plain newline
  // instead of triggering Markdown list continuation or fence auto-close.
  if (plainLiveEnabled.value && plainBlocks.value[plainActiveBlock.value]?.codeFence) {
    return null;
  }
  const list = computeListContinuation(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
  if (list) return list;
  // #774 — Pressing Enter on an opening code fence line (` ```sql ` or ` ``` `)
  // auto-closes the fence block and parks the caret inside it (Typora-style).
  if (props.tab.language === 'markdown') {
    const selStart = el.selectionStart ?? 0;
    const selEnd = el.selectionEnd ?? 0;
    if (selStart === selEnd) {
      const auto = computeAutoCloseFence(el.value, selStart);
      if (auto) {
        const value = el.value.slice(0, selStart) + auto.insert + el.value.slice(selEnd);
        return { value, caret: selStart + auto.caretDelta };
      }
    }
  }
  return null;
}

function computeSmartSoftBreak(el: HTMLTextAreaElement): { value: string; caret: number } | null {
  if (plainLiveEnabled.value && plainBlocks.value[plainActiveBlock.value]?.codeFence) {
    return null;
  }
  return computeListSoftBreak(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
}

/** A bare Enter that is not part of an IME composition. */
function isPlainEnter(event: KeyboardEvent): boolean {
  return (
    event.key === 'Enter' &&
    !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
    !event.isComposing && event.keyCode !== 229
  );
}

/** Shift+Enter (soft line break inside a list item or block). */
function isPlainSoftEnter(event: KeyboardEvent): boolean {
  return (
    event.key === 'Enter' &&
    event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
    !event.isComposing && event.keyCode !== 229
  );
}

// Mirror-based visual-row probes with logical-line fallbacks, so a DOM
// hiccup degrades to the pre-4.9.6 behaviour instead of eating the keypress.
function plainCaretEdgeRows(el: HTMLTextAreaElement, val: string, pos: number) {
  try {
    return caretRowInfo(el, val, pos);
  } catch {
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
    return { firstRow: lineStart === 0, lastRow: val.indexOf('\n', pos) < 0 };
  }
}

function plainLastRowStart(el: HTMLTextAreaElement, text: string): number {
  try {
    return lastVisualRowStart(el, text);
  } catch {
    return text.lastIndexOf('\n') + 1;
  }
}

function plainFirstRowEnd(el: HTMLTextAreaElement, text: string): number {
  try {
    return firstVisualRowEnd(el, text);
  } catch {
    const firstNl = text.indexOf('\n');
    return firstNl < 0 ? text.length : firstNl;
  }
}

function handlePlainBlockKeydown(index: number, event: KeyboardEvent) {
  if (plainComposing.value) {
    if (
      (!event.isComposing && event.key !== 'Process' && event.keyCode !== 229) ||
      ((event.ctrlKey || event.metaKey) && !event.isComposing)
    ) {
      plainComposing.value = false;
    } else {
      return;
    }
  }
  if (handleAutocompleteKeydown(event)) return;
  if (handlePlainKeydownShared(event)) return;
  if (handlePlainCrossBlockNav(event)) return;
  // Block-boundary arrow navigation (#155). Each block is its own <textarea>,
  // so the native caret dead-ends at the block edge — ↑/↓/←/→ can't cross into
  // the neighbouring block and the cursor appears stuck. Detect the edge and
  // hand focus to the adjacent block, preserving the column for ↑/↓. Plain
  // arrows on a collapsed caret only (Shift keeps native text selection).
  if (
    (event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
    !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  ) {
    const el = event.target as HTMLTextAreaElement;
    if ((el.selectionStart ?? 0) === (el.selectionEnd ?? 0)) {
      const blocks = plainBlocks.value;
      const pos = el.selectionStart ?? 0;
      const val = el.value;
      const findNeighborEditableBlock = (fromIdx: number, step: -1 | 1): number => {
        let cur = fromIdx + step;
        while (cur >= 0 && cur < blocks.length) {
          const b = blocks[cur];
          // #536 — Step past collapsed Mermaid/PlantUML diagram blocks so arrow
          // keys never get stuck or auto-expand folded diagram source code.
          if (b && !(b.sourceCollapsed && !b.isTable)) return cur;
          cur += step;
        }
        return -1;
      };
      if (event.key === 'ArrowLeft' && pos === 0 && index > 0) {
        const prevIdx = findNeighborEditableBlock(index, -1);
        if (prevIdx >= 0) {
          event.preventDefault();
          activatePlainBlock(prevIdx, blocks[prevIdx]?.text.length ?? 0);
          return;
        }
      }
      if (event.key === 'ArrowRight' && pos === val.length && index < blocks.length - 1) {
        const nextIdx = findNeighborEditableBlock(index, 1);
        if (nextIdx >= 0) {
          event.preventDefault();
          activatePlainBlock(nextIdx, 0);
          return;
        }
      }
      // ↑/↓ hand-off must key on *visual* rows, not logical lines (#155
      // follow-up): with soft wrap on, a long paragraph is ONE logical line,
      // so the old `lineStart === 0` test fired from any wrapped row and ↑
      // teleported over the whole paragraph into the previous block.
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const edge = plainCaretEdgeRows(el, val, pos);
        if (event.key === 'ArrowUp' && edge.firstRow && index > 0) {
          const prevIdx = findNeighborEditableBlock(index, -1);
          if (prevIdx >= 0) {
            event.preventDefault();
            const prevBlock = blocks[prevIdx];
            const prev = plainBlockEditableText(prevBlock);
            const prevOff = prevBlock?.codeFence?.bodyStart ?? 0;
            // First visual row starts at 0, so the visual column is `pos`.
            // Land on the previous block's last visual row, same column.
            activatePlainBlock(prevIdx, prevOff + Math.min(plainLastRowStart(el, prev) + pos, prev.length));
            return;
          }
        }
        if (event.key === 'ArrowDown' && edge.lastRow && index < blocks.length - 1) {
          const nextIdx = findNeighborEditableBlock(index, 1);
          if (nextIdx >= 0) {
            event.preventDefault();
            const nextBlock = blocks[nextIdx];
            const next = plainBlockEditableText(nextBlock);
            const nextOff = nextBlock?.codeFence?.bodyStart ?? 0;
            const vcol = pos - plainLastRowStart(el, val);
            activatePlainBlock(nextIdx, nextOff + Math.min(vcol, plainFirstRowEnd(el, next)));
            return;
          }
        }
      }
    }
  }
  // Esc dismisses a select-all (parks the caret at the selection end).
  if (plainSelectAll.value && event.key === 'Escape') {
    event.preventDefault();
    const el = event.target as HTMLTextAreaElement;
    const pos = el.selectionEnd ?? 0;
    el.setSelectionRange(pos, pos);
    maybeExitPlainSelectAll();
    return;
  }
  // Block-boundary Backspace / Delete. Each block is a standalone <textarea>, so
  // native Backspace at offset 0 (or Delete at the end) can't reach the
  // neighbouring block — it silently no-ops at every block edge, which users
  // experience as Backspace/Delete "时灵时不灵". We fold the deletion onto the
  // full source instead: deleting the single separator char before/after the
  // block transparently removes a blank line or joins two paragraphs, exactly
  // as a single whole-document <textarea> would. Ctrl+Backspace / Ctrl+Delete
  // (word delete) take the same step at the boundary, where the block has no
  // word left to delete; inside the block, and for a selection, the browser
  // keeps its own word-delete / selection-delete.
  // #774 — Ctrl+Enter / Cmd+Enter exits a fenced code block cleanly to the
  // paragraph below (creating one if this code block is at the end of the doc).
  if (
    event.key === 'Enter' &&
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    plainBlocks.value[index]?.codeFence
  ) {
    event.preventDefault();
    exitPlainCodeBlockBelow(index);
    return;
  }
  if (
    (event.key === 'Backspace' || event.key === 'Delete') &&
    !event.metaKey && !event.altKey
  ) {
    const el = event.target as HTMLTextAreaElement;
    const block = plainBlocks.value[index];
    const selStart = el.selectionStart ?? 0;
    const selEnd = el.selectionEnd ?? 0;
    if (block && selStart === selEnd) {
      if (block.codeFence) {
        if (event.key === 'Backspace' && selStart === 0) {
          event.preventDefault();
          // Typora-style: Backspace inside an empty code block removes the fence cleanly;
          // when non-empty, protect the opening fence from accidental corruption.
          if (el.value.length === 0) {
            applyPlainFullEdit(
              plainText.value.slice(0, block.start) + plainText.value.slice(block.end),
              block.start,
            );
          }
          return;
        }
        if (event.key === 'Delete' && selStart === el.value.length) {
          event.preventDefault();
          return;
        }
      }
      if (event.key === 'Backspace' && selStart === 0 && block.start > 0) {
        event.preventDefault();
        const delAt = block.start - 1; // the separator/char before this block
        applyPlainFullEdit(
          plainText.value.slice(0, delAt) + plainText.value.slice(delAt + 1),
          delAt,
        );
        return;
      }
      if (event.key === 'Delete' && selStart === el.value.length) {
        const delAt = block.start + el.value.length; // separator after visible text
        if (delAt < plainText.value.length) {
          event.preventDefault();
          applyPlainFullEdit(
            plainText.value.slice(0, delAt) + plainText.value.slice(delAt + 1),
            delAt,
          );
          return;
        }
      }
    }
  }
  if (event.key === 'Tab') {
    event.preventDefault();
    const el = event.target as HTMLTextAreaElement;
    const edit = computePlainTabEdit(el, event.shiftKey);
    updatePlainBlock(index, edit.value, edit.selStart);
    // updatePlainBlock's fast path may skip caret restore (block text unchanged
    // in length-mapping terms); force the selection so the caret follows the
    // indent and a range stays selected for repeated Tab.
    nextTick(() => {
      const e2 = plainBlockEditors.value[plainActiveBlock.value];
      if (e2) {
        e2.focus();
        e2.setSelectionRange(edit.selStart, edit.selEnd);
      }
    });
    return;
  }
  if (isPlainSoftEnter(event) && props.tab.language === 'markdown') {
    const el = event.target as HTMLTextAreaElement;
    const soft = computeSmartSoftBreak(el);
    if (soft) {
      event.preventDefault();
      updatePlainBlock(index, soft.value, soft.caret);
      nextTick(() => {
        const e2 = plainBlockEditors.value[plainActiveBlock.value];
        if (e2) {
          e2.focus();
          const p = Math.min(soft.caret, e2.value.length);
          e2.setSelectionRange(p, p);
        }
      });
      return;
    }
  }
  if (isPlainEnter(event)) {
    const el = event.target as HTMLTextAreaElement;
    const smart = computeSmartEnter(el);
    if (smart) {
      event.preventDefault();
      const absCaret = plainBlockEditStart(plainBlocks.value[index]) + smart.caret;
      updatePlainBlock(index, smart.value, smart.caret);
      nextTick(() => {
        const activeBlock = plainBlocks.value[plainActiveBlock.value];
        const e2 = plainBlockEditors.value[plainActiveBlock.value];
        if (e2 && activeBlock) {
          const editText = plainBlockEditableText(activeBlock);
          if (e2.value !== editText) e2.value = editText;
          autoSizePlainBlock(e2);
          e2.focus();
          const p = plainBlockAbsoluteToEditCaret(activeBlock, absCaret);
          e2.setSelectionRange(p, p);
        }
      });
    }
  }
}

function handlePlainEditorKeydown(event: KeyboardEvent) {
  if (plainComposing.value) {
    if (
      (!event.isComposing && event.key !== 'Process' && event.keyCode !== 229) ||
      ((event.ctrlKey || event.metaKey) && !event.isComposing)
    ) {
      plainComposing.value = false;
    } else {
      return;
    }
  }
  // Must come before the shared handler: ↑/↓/Enter/Tab/Esc belong to the
  // popup while it is open (Gitee IK6JCC).
  if (handleAutocompleteKeydown(event)) return;
  if (handlePlainKeydownShared(event)) return;
  if (event.key === 'Tab') {
    event.preventDefault();
    const el = event.target as HTMLTextAreaElement;
    const edit = computePlainTabEdit(el, event.shiftKey);
    recordPlainHistory();
    el.value = edit.value;
    el.setSelectionRange(edit.selStart, edit.selEnd);
    plainText.value = edit.value;
    tabs.setContent(props.tab.id, edit.value);
    emitPlainCursorAndSelection();
    return;
  }
  if (isPlainSoftEnter(event) && props.tab.language === 'markdown') {
    const el = event.target as HTMLTextAreaElement;
    const soft = computeSmartSoftBreak(el);
    if (soft) {
      event.preventDefault();
      recordPlainHistory();
      el.value = soft.value;
      el.setSelectionRange(soft.caret, soft.caret);
      plainText.value = soft.value;
      tabs.setContent(props.tab.id, soft.value);
      emitPlainCursorAndSelection();
      return;
    }
  }
  // #341 — the flat textarea (edit-only / split) never had list continuation;
  // only the live-edit blocks did.
  if (isPlainEnter(event)) {
    const el = event.target as HTMLTextAreaElement;
    const smart = computeSmartEnter(el);
    if (!smart) return;
    event.preventDefault();
    recordPlainHistory();
    let nextVal = smart.value;
    let nextCaret = smart.caret;
    const renum = props.tab.language === 'markdown' ? renumberAfterEdit(plainText.value, nextVal) : null;
    if (renum) {
      nextVal = renum.value;
      nextCaret = mapPos(nextCaret, renum.changes);
    }
    el.value = nextVal;
    el.setSelectionRange(nextCaret, nextCaret);
    plainText.value = nextVal;
    tabs.setContent(props.tab.id, nextVal);
    emitPlainCursorAndSelection();
  }
}

/**
 * Greedily align the visible (rendered) text prefix back to the Markdown source
 * so a click in the preview maps to a source caret offset. Markdown syntax that
 * is hidden in the preview (`#`, `*`, `` ` ``, `[`, `](url)`, …) is skipped in
 * the source while the visible characters are matched one-for-one. Plain prose
 * maps exactly; formatted text degrades to a near-by position.
 */
function mapRenderedPrefixToSource(source: string, renderedPrefix: string): number {
  let si = 0;
  let ri = 0;
  while (si < source.length && ri < renderedPrefix.length) {
    if (source[si] === renderedPrefix[ri]) {
      si += 1;
      ri += 1;
    } else {
      // Source character is hidden Markdown syntax (or a skipped newline).
      si += 1;
    }
  }
  return si;
}

/**
 * mapRenderedPrefixToSource for a whole live-edit block. A fenced code block's
 * opening fence line (```` ```lang ````) is not rendered at all, so the
 * rendered text is matched against the code body only — otherwise letters of
 * the info string (`c` in ```` ```c ````) could pair with the code's first
 * characters and skew the offset.
 */
function mapBlockPrefixToSource(source: string, renderedPrefix: string): number {
  const fence = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n/.exec(source);
  if (!fence) return mapRenderedPrefixToSource(source, renderedPrefix);
  const bodyStart = fence[0].length;
  return bodyStart + mapRenderedPrefixToSource(source.slice(bodyStart), renderedPrefix);
}

/** Visible text from the start of `render` up to (node, offset), or null. */
function renderedPrefixAtNode(render: HTMLElement, node: Node, offset: number): string | null {
  if (!render.contains(node)) return null;
  const pre = document.createRange();
  pre.selectNodeContents(render);
  try {
    pre.setEnd(node, offset);
  } catch {
    return null;
  }
  return pre.toString();
}

/** Visible text from the start of `render` up to the click point, or null. */
function renderedPrefixAtPoint(render: HTMLElement, x: number, y: number): string | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) {
      node = r.startContainer;
      offset = r.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) {
      node = p.offsetNode;
      offset = p.offset;
    }
  }
  return node ? renderedPrefixAtNode(render, node, offset) : null;
}

function estimatePlainBlockCaretFromClick(index: number, event: MouseEvent): number | undefined {
  const block = plainBlocks.value[index];
  const target = event.currentTarget as HTMLElement | null;
  const render = target?.querySelector('.plain-block__render') as HTMLElement | null;
  if (!block || !render) return undefined;

  // #504 — When clicking a rendered table cell (`<th>` / `<td>`) in the Windows
  // plain-block live editor, map the clicked row and column directly to the
  // corresponding Markdown pipe-table cell offset so even empty cells or cells
  // with repeated characters land in the exact target cell.
  const eventTarget = event.target as HTMLElement | null;
  const cell = eventTarget?.closest('th, td') as HTMLTableCellElement | null;
  const row = cell?.closest('tr') as HTMLTableRowElement | null;
  const table = row?.closest('table') as HTMLTableElement | null;
  if (cell && row && table && render.contains(table)) {
    const allRows = Array.from(table.querySelectorAll('tr'));
    const rowIdx = allRows.indexOf(row);
    const cellsInRow = Array.from(row.querySelectorAll('th, td'));
    const colIdx = Math.max(0, cellsInRow.indexOf(cell));
    const lines = block.text.split('\n');
    const sourceRowIdx = rowIdx <= 0 ? 0 : Math.min(rowIdx + 1, lines.length - 1);
    let lineStartOffset = 0;
    for (let i = 0; i < sourceRowIdx; i++) lineStartOffset += lines[i].length + 1;
    const rect = cell.getBoundingClientRect();
    const clickRatio =
      rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0.5;
    return lineStartOffset + findTableCellOffsetInLine(lines[sourceRowIdx] ?? '', colIdx, clickRatio);
  }

  // Preferred: map the exact click point in the rendered preview back to a
  // source offset, so a single click lands the caret where the user clicked
  // instead of snapping to the line start.
  const renderedPrefix = renderedPrefixAtPoint(render, event.clientX, event.clientY);
  if (renderedPrefix != null) {
    return mapBlockPrefixToSource(block.text, renderedPrefix);
  }

  // Fallback: estimate the clicked line from the vertical position and place
  // the caret at that line's start.
  const lines = block.text.split('\n');
  if (lines.length <= 1) return 0;
  const rect = render.getBoundingClientRect();
  const style = window.getComputedStyle(render);
  const lineHeight = Number.parseFloat(style.lineHeight) || (Number.parseFloat(style.fontSize) || 16) * 1.8;
  const isFencedBlock = /^[ \t]{0,3}(`{3,}|~{3,})/.test(block.text);
  const minLine = isFencedBlock && lines.length >= 2 ? 1 : 0;
  const maxLine = isFencedBlock && lines.length >= 3 ? lines.length - 2 : lines.length - 1;
  const rawLineIndex = Math.floor((event.clientY - rect.top) / lineHeight) + (isFencedBlock ? 1 : 0);
  const lineIndex = Math.max(minLine, Math.min(maxLine, rawLineIndex));
  let caret = 0;
  for (let i = 0; i < lineIndex; i++) caret += lines[i].length + 1;
  return caret;
}

function activatePlainBlockFromClick(index: number, event: MouseEvent) {
  // The click ending a cross-block drag selection (see onPlainDragEnd).
  if (plainSwallowClick) {
    plainSwallowClick = false;
    event.preventDefault();
    return;
  }
  // Clicking a rendered task checkbox toggles its source marker instead of
  // entering edit mode.
  const target = event.target as HTMLElement | null;
  // A rendered `<details>` folds in place: the summary is a control of the
  // rendered view, not an editing gesture. Intercepting the click here (or
  // activating the block on it) replaced the block with its textarea and left
  // the disclosure triangle inert — the fold could never be opened at all.
  // No `preventDefault()` either: the native toggle must still run.
  if (target?.closest('summary, .excalidraw-block--interactive, .markmap-block--interactive, .plain-whiteboard-block--clickable')) return;
  if (
    target instanceof HTMLInputElement &&
    target.type === 'checkbox' &&
    target.classList.contains('task-list-item-checkbox')
  ) {
    const render = (event.currentTarget as HTMLElement).querySelector('.plain-block__render');
    const boxes = render
      ? Array.from(render.querySelectorAll('input.task-list-item-checkbox'))
      : [];
    const ordinal = boxes.indexOf(target);
    event.preventDefault();
    if (ordinal >= 0) togglePlainTask(index, ordinal);
    return;
  }
  // A rendered link is text being edited: a click places the caret in it, as
  // in Typora; Ctrl+click (⌘ on macOS) opens it the way the preview does. The
  // webview must never follow it itself — that replaced the whole UI with the
  // page, with no way back but right-click → Back.
  const anchor = target?.closest('a') as Element | null;
  if (
    anchor &&
    (anchor.hasAttribute('href') ||
      anchor.hasAttribute('xlink:href') ||
      anchor.classList.contains('md-wikilink'))
  ) {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      openRenderedLink(anchor, event, props.tab.filePath);
      return;
    }
  }
  if (plainBlocks.value[index]?.sourceCollapsed) {
    plainActiveBlock.value = index;
    return;
  }
  if (index === plainActiveBlock.value) return;
  // #300 — a drag that selected rendered text ends in a click too. Turning
  // the block into a textarea at that point throws the selection away and
  // moves the page under someone who was only reading (or about to copy).
  // #374 — except inside a rendered code block, where a multi-line selection
  // (a triple-click selects the whole block) moves into the editable view.
  if (enterPlainRangeFromRenderedCode(index)) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.toString().length > 0) return;
  activatePlainBlock(index, estimatePlainBlockCaretFromClick(index, event), true);
}

/**
 * #374 — a multi-line page selection inside a rendered code block of block
 * `index`, mapped back to the source; null when there is none.
 *
 * The Windows live editor kept a drag *inside one block* as a native
 * selection over the rendered HTML (#300: someone reading or copying must
 * not have the block turn into a textarea under them). Across blocks the
 * same kind of selection crashed WebView2 in the Windows text input
 * framework (textinputframework.dll, 0xc0000005) and took the app down;
 * 0a2e2cac moved those drags into the merged single-textarea view. A fenced
 * code block is ONE block, so ten lines selected in its highlighted render
 * (dozens of hljs spans, line-number wrappers, the copy button) stayed on the
 * old path — the one left that matches the reported freeze. Code is the render whose
 * text is the source verbatim, so the range maps back exactly.
 */
function plainRenderedCodeSelection(index: number): { anchor: number; head: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.anchorNode || !sel.focusNode) return null;
  const block = plainBlocks.value[index];
  const el = plainLiveHost.value?.querySelectorAll<HTMLElement>(':scope > .plain-block')[index];
  const render = el?.querySelector<HTMLElement>('.plain-block__render');
  if (!block || !render) return null;
  const range = sel.getRangeAt(0);
  if (!render.contains(range.startContainer) || !render.contains(range.endContainer)) return null;
  const inCode = (n: Node) => !!(n instanceof Element ? n : n.parentElement)?.closest('pre');
  if (!inCode(range.startContainer) && !inCode(range.endContainer)) return null;
  // One line is a word or a phrase — leave a reading selection that small
  // alone, as everywhere else in rendered text.
  if (!range.toString().includes('\n')) return null;
  const at = (node: Node, offset: number) => {
    const prefix = renderedPrefixAtNode(render, node, offset);
    return prefix == null ? null : block.start + mapBlockPrefixToSource(block.text, prefix);
  };
  const anchor = at(sel.anchorNode, sel.anchorOffset);
  const head = at(sel.focusNode, sel.focusOffset);
  if (anchor == null || head == null || anchor === head) return null;
  return { anchor, head };
}

/** Move a rendered-code selection (see above) into the merged textarea view. */
function enterPlainRangeFromRenderedCode(index: number): boolean {
  const range = plainRenderedCodeSelection(index);
  if (!range) return false;
  enterPlainRangeSelection(range.anchor, range.head);
  return true;
}

/** Flip the `ordinal`-th task checkbox marker in a block's source, in place. */
function togglePlainTask(index: number, ordinal: number) {
  const block = plainBlocks.value[index];
  if (!block) return;
  let n = -1;
  const re = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/gm;
  const newText = block.text.replace(re, (m, pre, mark, post) => {
    n += 1;
    if (n !== ordinal) return m;
    return `${pre}${mark === ' ' ? 'x' : ' '}${post}`;
  });
  if (newText === block.text) return;
  recordPlainHistory();
  const tail = block.hasTrailingNewline ? '\n' : '';
  const next =
    plainText.value.slice(0, block.start) + newText + tail + plainText.value.slice(block.end);
  plainText.value = next;
  tabs.setContent(props.tab.id, next);
}

/**
 * `holdScroll` is for activation by mouse: the block under the pointer must
 * stay under the pointer. Two things used to move it (#300) — the previously
 * active block re-rendering to a different height somewhere above, and
 * focus() scrolling the new textarea into view before it had been sized.
 * Keyboard navigation leaves it off, because there following the caret is the
 * point.
 */
function activatePlainBlock(index: number, caret?: number, holdScroll = false) {
  const target = Math.max(0, Math.min(index, plainBlocks.value.length - 1));
  const targetBlock = plainBlocks.value[target];
  if (targetBlock?.isTable) {
    plainActiveBlock.value = target;
    const localCaret = caret != null ? Math.max(0, Math.min(caret, targetBlock.text.length)) : 0;
    const hit = tableAt(targetBlock.text, localCaret);
    const row = hit ? hit.row : HEADER_ROW;
    const col = hit ? hit.col : 0;
    requestTableCellFocus(targetBlock.start, row, col);
    nextTick(() => {
      const renderEl = plainLiveHost.value?.querySelector<HTMLElement>(
        `.plain-block__render--table[data-table-block-index="${target}"]`,
      );
      const handle = renderEl ? plainTableHandles.get(renderEl) : null;
      handle?.focusCell(row, col, 'end');
    });
    return;
  }
  const host = plainLiveHost.value;
  const blockEl = holdScroll && host
    ? host.querySelectorAll<HTMLElement>(':scope > .plain-block')[target] ?? null
    : null;
  const topBefore = blockEl ? blockEl.getBoundingClientRect().top : 0;
  plainActiveBlock.value = target;
  nextTick(() => {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return;
    const block = plainBlocks.value[plainActiveBlock.value];
    const editText = plainBlockEditableText(block);
    if (block && el.value !== editText) el.value = editText;
    el.focus({ preventScroll: holdScroll });
    if (caret != null) {
      const pos = block
        ? plainBlockLocalToEditCaret(block, caret)
        : Math.max(0, Math.min(caret, el.value.length));
      el.setSelectionRange(pos, pos);
    }
    autoSizePlainBlock(el);
    if (blockEl && host && blockEl.isConnected) {
      host.scrollTop += blockEl.getBoundingClientRect().top - topBefore;
    }
    emitPlainCursorAndSelection();
  });
}

/**
 * #326 — a click on the editor's blank space (below the last block, or in the
 * gaps between blocks) landed on the host itself, which has no handler: on a
 * new, empty note the whole page ignored clicks and looked frozen. Put the
 * caret at the end of the nearest block — the last one when clicking below
 * the text, which is where every other editor puts it.
 */
/** The visible block nearest to viewport y (folded blocks are skipped). */
function plainBlockIndexAtY(y: number): number {
  const host = plainLiveHost.value;
  if (!host) return -1;
  const els = host.querySelectorAll<HTMLElement>(':scope > .plain-block');
  let best = -1;
  let bestDist = Infinity;
  els.forEach((el, i) => {
    const r = el.getBoundingClientRect();
    if (r.height === 0) return;
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

/**
 * The document offset under a viewport point, whatever is there: rendered
 * text (mapped back to the source), the active block's textarea, or the gap
 * beside a block (its start or end).
 */
function plainDocOffsetAtPoint(x: number, y: number): { abs: number; block: number } | null {
  const host = plainLiveHost.value;
  const index = plainBlockIndexAtY(y);
  const block = plainBlocks.value[index];
  const el = host?.querySelectorAll<HTMLElement>(':scope > .plain-block')[index];
  if (!block || !el) return null;
  const r = el.getBoundingClientRect();
  if (y < r.top) return { abs: block.start, block: index };
  if (y > r.bottom) return { abs: block.start + block.text.length, block: index };
  const ta = index === plainActiveBlock.value ? plainBlockEditors.value[index] : null;
  if (ta) return { abs: plainBlockEditStart(block) + offsetAtPoint(ta, ta.value, x, y), block: index };
  const render = el.querySelector<HTMLElement>('.plain-block__render');
  const prefix = render ? renderedPrefixAtPoint(render, x, y) : null;
  const local = prefix != null
    ? mapBlockPrefixToSource(block.text, prefix)
    : x < r.left + r.width / 2 ? 0 : block.text.length;
  return { abs: block.start + local, block: index };
}

// Selecting across blocks with the mouse. Each block is either rendered HTML
// or (the active one) its own textarea, so a native drag can't make an
// editable selection across them: it stopped at the active textarea, worked
// in one direction only, and what it did select could not be bolded or
// deleted. A drag that crosses blocks (or starts beside one) therefore ends in
// the merged single-textarea view that select-all uses, with exactly the
// dragged range selected — where Ctrl+B, Delete and typing all work.
let plainDrag: { abs: number; block: number; x: number; y: number; moved: boolean; gap: number | null } | null = null;
let plainSwallowClick = false;

function cancelPlainDrag() {
  plainDrag = null;
  window.removeEventListener('mousemove', onPlainDragMove);
  window.removeEventListener('mouseup', onPlainDragEnd);
  window.removeEventListener('dragstart', cancelPlainDrag, true);
  window.removeEventListener('blur', cancelPlainDrag);
}

function onPlainLiveHostMouseDown(event: MouseEvent) {
  const host = plainLiveHost.value;
  if (!host || event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (
    target?.closest(
      'button, input, .plain-find, .plain-block__render--table, .excalidraw-block--interactive, .markmap-block--interactive, .plain-whiteboard-block--clickable',
    )
  ) {
    return;
  }
  const clicks = plainClickCount(event);
  if (maybeSelectPlainParagraph(event, clicks)) return;
  if (maybeExtendPlainSelectionByClick(event)) return;
  if (event.shiftKey || plainSelectAll.value) return;
  // Pressing inside an existing selection (active textarea or rendered block
  // text) may start a native cross-app text drag — do not arm multi-block
  // range selection over it.
  if (
    target instanceof HTMLTextAreaElement &&
    (target.selectionStart ?? 0) !== (target.selectionEnd ?? 0)
  ) {
    const selStart = Math.min(target.selectionStart ?? 0, target.selectionEnd ?? 0);
    const selEnd = Math.max(target.selectionStart ?? 0, target.selectionEnd ?? 0);
    let insideTextareaSel = false;
    try {
      const rects = selectionClientRects(target, target.value, selStart, selEnd);
      insideTextareaSel = isPointInRects(rects, event.clientX, event.clientY, 2, 3);
    } catch {
      insideTextareaSel = false;
    }
    if (insideTextareaSel) return;
  }
  if (isPointInDomSelection(event.clientX, event.clientY, host)) {
    return;
  }
  const start = plainDocOffsetAtPoint(event.clientX, event.clientY);
  const onGap = target === host;
  if (start) {
    plainDrag = { ...start, x: event.clientX, y: event.clientY, moved: false, gap: onGap ? start.block : null };
    window.addEventListener('mousemove', onPlainDragMove);
    window.addEventListener('mouseup', onPlainDragEnd);
    window.addEventListener('dragstart', cancelPlainDrag, true);
    window.addEventListener('blur', cancelPlainDrag);
  }
  if (!onGap) return;
  // Keep the host from taking focus and the browser from starting a text
  // selection on it. A plain click in the gap activates the nearest block on
  // mouseup; a drag from here selects instead.
  event.preventDefault();
  if (!start) {
    const best = plainBlockIndexAtY(event.clientY);
    if (best >= 0) activatePlainBlock(best, Number.MAX_SAFE_INTEGER, true);
  }
}

function onPlainDragMove(event: MouseEvent) {
  if (!plainDrag || plainDrag.moved) return;
  if (Math.abs(event.clientX - plainDrag.x) + Math.abs(event.clientY - plainDrag.y) > 4) plainDrag.moved = true;
}

function onPlainDragEnd(event: MouseEvent) {
  const drag = plainDrag;
  cancelPlainDrag();
  if (!drag) return;
  if (!drag.moved) {
    if (drag.gap != null) {
      // #774 — Clicking blank space below a trailing fenced code block exits
      // into a new paragraph below so the code block switches back to preview
      // (Typora-style), instead of trapping focus inside the code box.
      const lastIdx = plainBlocks.value.length - 1;
      if (drag.gap === lastIdx && plainBlocks.value[lastIdx]?.codeFence) {
        const lastEl = plainLiveHost.value?.querySelector<HTMLElement>(
          `[data-plain-block-index="${lastIdx}"]`,
        );
        if (lastEl && event.clientY > lastEl.getBoundingClientRect().bottom + 4) {
          exitPlainCodeBlockBelow(lastIdx);
          return;
        }
      }
      activatePlainBlock(drag.gap, Number.MAX_SAFE_INTEGER, true);
    }
    return;
  }
  const end = plainDocOffsetAtPoint(event.clientX, event.clientY);
  if (!end || end.abs === drag.abs) return;
  // Inside one block the native selection is right (and #300 keeps a reading
  // selection in rendered text as it is) — but not over several lines of a
  // rendered code block (#374, see plainRenderedCodeSelection).
  if (end.block === drag.block && drag.gap == null) {
    const code = drag.block !== plainActiveBlock.value ? plainRenderedCodeSelection(drag.block) : null;
    if (!code) return;
    plainSwallowClick = true;
    setTimeout(() => { plainSwallowClick = false; }, 0);
    enterPlainRangeSelection(code.anchor, code.head);
    return;
  }
  // The click that follows this mouseup must not activate a block and undo it.
  plainSwallowClick = true;
  setTimeout(() => { plainSwallowClick = false; }, 0);
  enterPlainRangeSelection(drag.abs, end.abs);
}

function setPlainBlockEditor(index: number, el: HTMLTextAreaElement | null) {
  plainBlockEditors.value[index] = el;
  if (!el) return;
  const block = plainBlocks.value[index];
  const editText = plainBlockEditableText(block);
  if (block && el.value !== editText) el.value = editText;
  nextTick(() => autoSizePlainBlock(el));
}

function autoSizePlainBlock(el: HTMLTextAreaElement) {
  // Collapsing to `auto` to measure shortens the whole document for an
  // instant, and the host clamps its scrollTop to that shorter document and
  // does not give it back. Deep inside a tall block (a long code fence) that
  // threw the view a screenful or more upwards (#255, #300).
  const host = plainLiveHost.value;
  const keep = host ? host.scrollTop : 0;
  el.style.height = 'auto';
  const lh = Number.parseFloat(window.getComputedStyle(el).lineHeight) || 24;
  el.style.height = `${Math.max(lh, el.scrollHeight)}px`;
  if (host && host.scrollTop !== keep) host.scrollTop = keep;
}

function handlePlainBlockInput(index: number, event: Event) {
  const el = event.target as HTMLTextAreaElement;
  autoSizePlainBlock(el);
  schedulePlainOverlays();
  if (plainComposing.value && (event as InputEvent).isComposing === false) {
    plainComposing.value = false;
  }
  if (plainComposing.value) return;
  const block = plainBlocks.value[index];
  applyPlainTypedPunctuation(
    el,
    event,
    block ? plainBlockEditStart(block) : 0,
    block ? block.end : undefined,
  );
  // Before updatePlainBlock: a re-split can swap this textarea for another.
  noteTypedInTextarea(el, event);
  updatePlainBlock(index, el.value, el.selectionStart ?? el.value.length);
  maybeOpenPlainAutocomplete(el);
}

function handlePlainBlockCompositionStart() {
  plainComposing.value = true;
  // Give the native caret back for the duration of the composition: the
  // composed text is drawn by the textarea itself and a measured caret
  // cannot follow it.
  schedulePlainOverlays();
}

function handlePlainBlockCompositionEnd(index: number, event: CompositionEvent) {
  plainComposing.value = false;
  schedulePlainOverlays();
  const el = event.target as HTMLTextAreaElement;
  autoSizePlainBlock(el);
  updatePlainBlock(index, el.value, el.selectionStart ?? el.value.length);
}

function handlePlainEditorCompositionEnd(event: CompositionEvent) {
  plainComposing.value = false;
  schedulePlainOverlays();
  handlePlainInput(event);
}

function handlePlainBlur() {
  plainComposing.value = false;
  schedulePlainOverlays();
}

/**
 * Apply an edit expressed against the FULL document source (not a single block)
 * and restore the caret at an absolute offset. Used by block-boundary
 * Backspace / Delete, where the deletion crosses a block separator and so can't
 * be modelled as a single-block `updatePlainBlock`. Mirrors updatePlainBlock's
 * re-split + caret-restore tail so the active <textarea> follows the caret.
 */
function applyPlainFullEdit(next: string, absoluteCaret: number) {
  plainSelectAll.value = false; // full edits land in normal block view
  if (!plainComposing.value) recordPlainHistory();
  const renum = !plainComposing.value && props.tab.language === 'markdown'
    ? renumberAfterEdit(plainText.value, next)
    : null;
  if (renum) {
    next = renum.value;
    absoluteCaret = mapPos(absoluteCaret, renum.changes);
  }
  plainText.value = next;
  tabs.setContent(props.tab.id, next);
  const nextBlocks = splitPlainMarkdownBlocks(next);
  let found = nextBlocks.findIndex(
    (candidate) => absoluteCaret >= candidate.start && absoluteCaret < candidate.end,
  );
  if (found < 0) found = nextBlocks.length - 1;
  plainActiveBlock.value = found;
  nextTick(() => {
    const activeBlock = plainBlocks.value[plainActiveBlock.value];
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return;
    if (document.activeElement !== el) el.focus();
    const editText = plainBlockEditableText(activeBlock);
    if (activeBlock && el.value !== editText) el.value = editText;
    autoSizePlainBlock(el);
    if (activeBlock) {
      const pos = plainBlockAbsoluteToEditCaret(activeBlock, absoluteCaret);
      el.setSelectionRange(pos, pos);
    }
    emitPlainCursorAndSelection();
  });
}

/** Enter select-all mode: merge the doc into one block and native-select it. */
function enterPlainSelectAll() {
  if (plainSelectAll.value) {
    // Repeated Ctrl+A after the user collapsed part of the selection by
    // shift-arrowing etc. — just re-select within the merged textarea.
    plainBlockEditors.value[plainActiveBlock.value]?.select();
    return;
  }
  plainSelectAllPending = true;
  plainSelectAll.value = true;
  plainActiveBlock.value = 0;
  nextTick(() => {
    const el = plainBlockEditors.value[0];
    if (!el) {
      plainSelectAllPending = false;
      plainSelectAll.value = false;
      return;
    }
    // Order matters: focus() synchronously dispatches a focus event, which
    // funnels into maybeExitPlainSelectAll — the still-collapsed selection
    // must not read as "user dismissed it". Keep `pending` up until the
    // range is actually set.
    el.focus();
    el.select();
    plainSelectAllPending = false;
    autoSizePlainBlock(el);
    emitPlainCursorAndSelection();
  });
}

/**
 * The merged single-textarea view of select-all, with `anchor`→`head`
 * selected instead of everything (a mouse drag across blocks). Exits the same
 * way: once the selection collapses.
 */
function enterPlainRangeSelection(anchor: number, head: number) {
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  plainSelectAllPending = true;
  plainSelectAll.value = true;
  plainActiveBlock.value = 0;
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    /* no page selection API */
  }
  nextTick(() => {
    const el = plainBlockEditors.value[0];
    if (!el) {
      plainSelectAllPending = false;
      plainSelectAll.value = false;
      return;
    }
    el.focus({ preventScroll: true });
    autoSizePlainBlock(el);
    el.setSelectionRange(from, to, head < anchor ? 'backward' : 'forward');
    plainSelectAllPending = false;
    emitPlainCursorAndSelection();
  });
}

// ── Cross-block keyboard navigation (Windows live editor) ────────────────
// Each block is its own <textarea>, so the browser's Ctrl+Home/End and
// Ctrl+↑/↓ (and their Shift forms) stopped at the edge of the current block.
// They are done here against document offsets instead: a caret move lands in
// whichever block holds the target, and a selection that leaves the block
// moves into the merged single-textarea view that select-all and cross-block
// drags use (enterPlainRangeSelection), where every edit command works.

/** The document as blocks, whatever the view (the merged view is one block). */
function plainDocBlocks() {
  return splitPlainMarkdownBlocks(plainText.value || '');
}

/** A block start inside a folded section is not a place the caret can go. */
function plainOffsetFolded(abs: number): boolean {
  return plainFoldRanges.value.some((r) => abs > r.from && abs < r.to);
}

/** The visible document's first and last caret positions. */
function plainDocEdges(): { start: number; end: number } {
  const blocks = plainDocBlocks();
  let end = (plainText.value || '').length;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (plainOffsetFolded(b.start)) continue;
    end = b.start + b.text.length;
    break;
  }
  return { start: 0, end };
}

function plainParagraphStarts(): number[] {
  return docParagraphStarts(plainDocBlocks()).filter((s) => !plainOffsetFolded(s));
}

/** The active textarea's selection as document offsets. */
function plainAbsSelectionEnds(): { anchor: number; head: number } | null {
  const el = plainBlockEditors.value[plainActiveBlock.value];
  const block = plainBlocks.value[plainActiveBlock.value];
  if (!el || !block) return null;
  const { anchor, head } = selectionEnds(el.selectionStart ?? 0, el.selectionEnd ?? 0, el.selectionDirection);
  const editStart = plainBlockEditStart(block);
  return { anchor: editStart + anchor, head: editStart + head };
}

/** Scroll the live host just enough to show document offset `abs`. */
function plainRevealAbs(abs: number) {
  const host = plainLiveHost.value;
  const el = plainBlockEditors.value[plainActiveBlock.value];
  const block = plainBlocks.value[plainActiveBlock.value];
  if (!host || !el || !block) return;
  autoSizePlainBlock(el);
  const local = plainBlockAbsoluteToEditCaret(block, abs);
  let caretY: number;
  try {
    caretY = caretTopPx(el, el.value, local);
  } catch {
    caretY = 0;
  }
  const y = el.getBoundingClientRect().top - host.getBoundingClientRect().top + plainPaddingTopPx(el) + caretY;
  const lh = plainLineHeightPx();
  const margin = Math.min(lh * 2, host.clientHeight / 4);
  if (y < margin) host.scrollTop = Math.max(0, host.scrollTop + y - margin);
  else if (y + lh > host.clientHeight - margin) host.scrollTop += y + lh - host.clientHeight + margin;
}

/** Collapse the caret at document offset `abs`, in whichever block holds it. */
function plainMoveCaretAbs(abs: number) {
  if (plainSelectAll.value) {
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return;
    el.setSelectionRange(abs, abs);
    maybeExitPlainSelectAll();
  } else {
    plainSetCaret(abs);
  }
  // After the activation's own nextTick has placed the caret.
  nextTick(() => {
    plainRevealAbs(abs);
    emitPlainCursorAndSelection();
  });
}

/** Select `anchor`→`head` (document offsets), across blocks if need be. */
function plainSelectAbs(anchor: number, head: number) {
  const el = plainBlockEditors.value[plainActiveBlock.value];
  const block = plainBlocks.value[plainActiveBlock.value];
  if (!el || !block) return;
  if (anchor === head) {
    plainMoveCaretAbs(head);
    return;
  }
  const lo = plainBlockEditStart(block);
  const hi = lo + el.value.length;
  if (anchor >= lo && anchor <= hi && head >= lo && head <= hi) {
    el.setSelectionRange(Math.min(anchor, head) - lo, Math.max(anchor, head) - lo, head < anchor ? 'backward' : 'forward');
    plainRevealAbs(head);
    emitPlainCursorAndSelection();
    return;
  }
  enterPlainRangeSelection(anchor, head);
  nextTick(() => plainRevealAbs(head));
}

/**
 * Ctrl+Home/End, Ctrl+↑/↓ and their Shift forms across blocks. Declines (so
 * the global handler runs instead) when the user has bound the chord to an
 * action of their own (#180).
 */
function handlePlainCrossBlockNav(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const key = event.key;
  if (key !== 'Home' && key !== 'End' && key !== 'ArrowUp' && key !== 'ArrowDown') return false;
  const combo = eventToCombo(event);
  if (combo && resolveBindings(settings.keybindings).has(combo)) return false;
  const sel = plainAbsSelectionEnds();
  if (!sel) return false;
  event.preventDefault();
  const edges = plainDocEdges();
  const from = event.shiftKey
    ? sel.head
    : key === 'ArrowUp' || key === 'Home'
      ? Math.min(sel.anchor, sel.head)
      : Math.max(sel.anchor, sel.head);
  let target: number;
  if (key === 'Home') target = edges.start;
  else if (key === 'End') target = edges.end;
  else if (key === 'ArrowUp') target = prevParagraphStart(plainParagraphStarts(), from);
  else target = nextParagraphStart(plainParagraphStarts(), from, edges.end);
  if (event.shiftKey) plainSelectAbs(sel.anchor, target);
  else plainMoveCaretAbs(target);
  return true;
}

/**
 * Triple-click in the active textarea selects the paragraph (block, list item,
 * or one line of code) rather than whatever the browser calls a line — in a
 * soft-wrapped paragraph that was a single visual row. The first click turns a
 * rendered block into a textarea, which can reset the browser's click count,
 * so the count is kept here too.
 */
let plainClickTrail: Array<{ t: number; x: number; y: number }> = [];
function plainClickCount(event: MouseEvent): number {
  const now = event.timeStamp || performance.now();
  const last = plainClickTrail[plainClickTrail.length - 1];
  if (!last || now - last.t > 500 || Math.abs(event.clientX - last.x) + Math.abs(event.clientY - last.y) > 8) {
    plainClickTrail = [];
  }
  plainClickTrail.push({ t: now, x: event.clientX, y: event.clientY });
  return Math.max(plainClickTrail.length, event.detail || 0);
}

function maybeSelectPlainParagraph(event: MouseEvent, clicks: number): boolean {
  if (clicks !== 3 || event.shiftKey) return false;
  const el = plainBlockEditors.value[plainActiveBlock.value];
  if (!el || event.target !== el) return false;
  const block = plainBlocks.value[plainActiveBlock.value];
  if (!block) return false;
  const editStart = plainBlockEditStart(block);
  const abs = editStart + offsetAtPoint(el, el.value, event.clientX, event.clientY);
  // The paragraph comes from the real block structure — in the merged view the
  // textarea holds the whole document.
  const owner = plainDocBlocks().find((b) => abs >= b.start && abs <= b.start + b.text.length);
  if (!owner) return false;
  const r = paragraphRangeInBlock(owner.text, abs - owner.start);
  event.preventDefault();
  el.focus({ preventScroll: true });
  el.setSelectionRange(
    Math.max(0, owner.start + r.from - editStart),
    Math.min(el.value.length, owner.start + r.to - editStart),
  );
  emitPlainCursorAndSelection();
  return true;
}

/**
 * Shift+click in another block extends the selection from the caret to the
 * click point, through the merged view. Within the active block the textarea
 * does it natively.
 */
function maybeExtendPlainSelectionByClick(event: MouseEvent): boolean {
  if (!event.shiftKey || plainSelectAll.value) return false;
  const sel = plainAbsSelectionEnds();
  const point = plainDocOffsetAtPoint(event.clientX, event.clientY);
  if (!sel || !point || point.block === plainActiveBlock.value) return false;
  event.preventDefault();
  // The click that follows must not activate the clicked block.
  plainSwallowClick = true;
  const release = () => {
    window.removeEventListener('mouseup', release);
    setTimeout(() => { plainSwallowClick = false; }, 0);
  };
  window.addEventListener('mouseup', release);
  enterPlainRangeSelection(sel.anchor, point.abs);
  return true;
}

// ── Editor right-click menu (#210) ─────────────────────────────────────────
// The webview's own menu came up on Windows without Cut/Copy for a selection
// the user had just made, so mouse-only users could select but not act. On
// Windows we show a menu of our own, the same on every editor path (macOS and
// Linux keep the system menu, see onEditorContextMenu). On phones a long-press
// fires `contextmenu` too; the system selection menu is better there, so we
// leave it alone.
const editorCtx = ref<{
  x: number;
  y: number;
  hasSelection: boolean;
  canCopy: boolean;
  hasImage: boolean;
  imageDims?: { width: number; height: number; naturalWidth: number; naturalHeight: number } | null;
  spell: EditorMenuSpell | null;
} | null>(null);
// #376 — the misspelled word the menu was opened on, for replacing it with a
// suggestion. `el` is the textarea on the Windows paths, null for CodeMirror.
let ctxSpell: { el: HTMLTextAreaElement | null; from: number; to: number; word: string } | null = null;
// The LanguageTool match the menu was opened on (CodeMirror only); when set,
// `ctxSpell` holds its range and the menu items act on LanguageTool.
let ctxLt: LtHit | null = null;
let ctxSeq = 0;
let ctxTextarea: HTMLTextAreaElement | null = null;
// #362 — the rendered image the menu was opened on (CodeMirror live-edit
// widgets and the Windows live blocks alike), for "Copy image".
let ctxImage: HTMLImageElement | null = null;
let ctxSavedRange: { el: HTMLTextAreaElement; start: number; end: number } | null = null;
// #990 — Selected plain text inside a rendered `![[...]]` note embed card,
// captured before right-click focus shifts can collapse the DOM selection.
let ctxSavedEmbedText = '';
let ctxEmbedSelectedText = '';

function clearEditorCtxState() {
  editorCtx.value = null;
  ctxSpell = null;
  ctxLt = null;
  ctxTextarea = null;
  ctxImage = null;
  ctxSavedRange = null;
  ctxSavedEmbedText = '';
  ctxEmbedSelectedText = '';
}

/** Right mousedown: remember the textarea / embed selection before anything can
 *  collapse it (on WebView2 a textarea or DOM selection can be wiped on right-click). */
function onEditorMouseDownCapture(event: MouseEvent) {
  if (event.button !== 2) return;
  const target = event.target instanceof Element ? event.target : null;
  const inEmbedCard =
    !(event.target instanceof HTMLTextAreaElement) &&
    Boolean(target?.closest('.cm-live-block--note-embed, .md-note-embed-card'));
  ctxSavedEmbedText = inEmbedCard ? getNoteEmbedSelectedText() : '';
  const el = event.target;
  if (el instanceof HTMLTextAreaElement) {
    ctxSavedRange = { el, start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
  } else {
    ctxSavedRange = null;
  }
}

async function onEditorContextMenu(event: MouseEvent) {
  const pointer = (event as PointerEvent).pointerType;
  if (pointer === 'touch' || pointer === 'pen' || isAndroid() || isIOS()) return;
  const target = event.target instanceof Element ? event.target : null;
  const img = target?.closest('img');
  const clickedImage = img instanceof HTMLImageElement && img.src ? img : null;
  // Windows always uses our menu (#210). On macOS/Linux we keep the native
  // menu for text (spelling, Look Up, Services) but open our menu when
  // right-clicking a rendered image (#446) so image copy & resize work everywhere.
  if (!isWindowsEditorRuntime() && !clickedImage) return;
  event.preventDefault();
  let hasSelection = false;
  // #990 — Capture active text selection strictly when right-clicking inside a
  // `![[...]]` note embed card (never hijack a textarea/editor right-click with
  // a stale embed selection, and keep Cut / AI Rewrite disabled on read-only embeds).
  const inEmbedCard =
    !(event.target instanceof HTMLTextAreaElement) &&
    Boolean(target?.closest('.cm-live-block--note-embed, .md-note-embed-card'));
  const embedSelectedText = inEmbedCard
    ? (getNoteEmbedSelectedText() || ctxSavedEmbedText)
    : '';
  ctxSavedEmbedText = '';
  // #376 — where to look for a misspelled word: the line under the pointer,
  // the pointer's offset in it, and where that line starts in the editor.
  let spellProbe: { el: HTMLTextAreaElement | null; line: string; offset: number; base: number; selFrom: number; selTo: number } | null = null;
  const spellOn = props.spellCheck || settings.spellcheckEnabled;
  let ltHit: LtHit | null = null;
  if (inEmbedCard) {
    hasSelection = false;
    ctxTextarea = null;
  } else if (!usePlainWindowsEditor) {
    hasSelection = !!view && !view.state.selection.main.empty;
    ctxTextarea = null;
    const pos = view ? view.posAtCoords({ x: event.clientX, y: event.clientY }) : null;
    if (view && pos != null && settings.ltMode !== 'off') ltHit = languagetoolHitAt(view, pos);
    if (spellOn && view) {
      if (pos != null) {
        const line = view.state.doc.lineAt(pos);
        const sel = view.state.selection.main;
        spellProbe = { el: null, line: line.text, offset: pos - line.from, base: line.from, selFrom: sel.from, selTo: sel.to };
      }
    }
  } else {
    const el = event.target instanceof HTMLTextAreaElement ? event.target : plainActiveTextarea();
    ctxTextarea = el;
    if (el && ctxSavedRange && ctxSavedRange.el === el
      && ctxSavedRange.start !== ctxSavedRange.end
      && el.selectionStart === el.selectionEnd) {
      // Something collapsed the selection between mousedown and here; the
      // user right-clicked a selection, so put it back.
      el.setSelectionRange(ctxSavedRange.start, ctxSavedRange.end);
    }
    hasSelection = !!el && el.selectionStart !== el.selectionEnd;
    // Only a textarea has editable text to correct; a rendered live block
    // under the pointer is not spell-checked by anyone.
    if (spellOn && el && event.target === el) {
      const text = el.value;
      const off = offsetAtPoint(el, text, event.clientX, event.clientY);
      const base = text.lastIndexOf('\n', off - 1) + 1;
      const nl = text.indexOf('\n', off);
      spellProbe = {
        el,
        line: text.slice(base, nl < 0 ? text.length : nl),
        offset: off - base,
        base,
        selFrom: el.selectionStart ?? 0,
        selTo: el.selectionEnd ?? 0,
      };
    }
  }
  ctxSavedRange = null;
  ctxImage = clickedImage;
  const seq = ++ctxSeq;
  ctxSpell = null;
  ctxLt = null;
  let spell: EditorMenuSpell | null = null;
  const sel = view?.state.selection.main;
  if (ltHit && (!hasSelection || (sel && sel.from === ltHit.from && sel.to === ltHit.to))) {
    ctxLt = ltHit;
    ctxSpell = { el: null, from: ltHit.from, to: ltHit.to, word: ltHit.text };
    spell = {
      word: ltHit.text,
      suggestions: ltHit.match.replacements,
      canAdd: ltHit.match.issueType === 'misspelling',
      message: ltHit.match.message,
      canIgnore: true,
      addWords: matchWords(ltHit.text),
    };
  } else if (spellProbe) {
    const hit = await lookupMisspelling(spellProbe.line, spellProbe.offset, settings.spellcheckLang);
    if (seq !== ctxSeq) return; // a newer right-click took over
    if (hit) {
      const from = spellProbe.base + hit.from;
      const to = spellProbe.base + hit.to;
      // A right-click on a selection acts on the selection; suggestions only
      // when nothing is selected or the selection is that very word (Chromium
      // selects the misspelling under the pointer on its own).
      const selIsWord = spellProbe.selFrom === from && spellProbe.selTo === to;
      if (!hasSelection || selIsWord) {
        ctxSpell = { el: spellProbe.el, from, to, word: hit.word };
        spell = {
          word: hit.word,
          suggestions: hit.suggestions,
          // Adding a word only clears an underline our own checker drew: the
          // CodeMirror Hunspell one. The webview's native underline would stay.
          canAdd: settings.spellcheckEnabled && !usePlainWindowsEditor,
        };
      }
    }
  }
  const imageDims = ctxImage
    ? (() => {
        const rect = ctxImage.getBoundingClientRect();
        const nw = ctxImage.naturalWidth || Math.round(rect.width) || 0;
        const nh = ctxImage.naturalHeight || Math.round(rect.height) || 0;
        return {
          width: Math.round(rect.width) || nw,
          height: Math.round(rect.height) || nh,
          naturalWidth: nw,
          naturalHeight: nh,
        };
      })()
    : null;
  ctxEmbedSelectedText = embedSelectedText;
  editorCtx.value = {
    x: event.clientX,
    y: event.clientY,
    hasSelection,
    canCopy: hasSelection || embedSelectedText.length > 0,
    hasImage: !!ctxImage,
    imageDims,
    spell,
  };
}

/** Replace the right-clicked misspelling with `word` (#376) — one undoable
 *  edit, through the same channels as typing on each editor path. */
function onEditorMenuReplace(word: string) {
  const target = ctxSpell;
  clearEditorCtxState();
  if (!target) return;
  if (!target.el) {
    const v = view;
    if (!v || v.state.sliceDoc(target.from, target.to) !== target.word) return;
    v.dispatch({
      changes: { from: target.from, to: target.to, insert: word },
      selection: { anchor: target.from + word.length },
      userEvent: 'input.spellcheck',
      scrollIntoView: true,
    });
    v.focus();
    return;
  }
  const el = target.el;
  if (!el.isConnected || el.value.slice(target.from, target.to) !== target.word) return;
  el.focus();
  el.setSelectionRange(target.from, target.to);
  // execCommand keeps it on the textarea's undo stack and fires the input
  // event the block / flat handlers sync the document from (as paste does).
  document.execCommand('insertText', false, word);
}

async function onEditorMenuAddWord(word: string) {
  const lt = ctxLt;
  clearEditorCtxState();
  try {
    if (lt) await ltAddWord(word);
    else await addToSpellDict(word);
  } catch (err) {
    console.warn('[spellcheck] add to dictionary failed', err);
  }
  view?.focus();
}

/** LanguageTool: ignore this match (session) or switch its rule off. */
function onEditorMenuLtIgnore(disableRule: boolean) {
  const lt = ctxLt;
  clearEditorCtxState();
  if (!lt) return;
  if (disableRule) ltDisableRule(lt.match.ruleId);
  else ltIgnore(lt.match, lt.text);
  view?.focus();
}

async function copyContextImage(img: HTMLImageElement) {
  try {
    await copyImageElement(img);
    toasts.success(t('overlay.imageCopied'));
  } catch (err) {
    console.error('[copy image]', err);
    toasts.error(t('overlay.copyImageFailed', { error: String((err as Error)?.message ?? err) }));
  }
}

async function writeClipboard(text: string) {
  try {
    await writeClipboardTextPlugin(text);
  } catch {
    await navigator.clipboard?.writeText(text);
  }
}
async function readClipboard(): Promise<string> {
  return await readClipboardTextFallback();
}

function onEditorMenuResizeImage(size: string) {
  const img = ctxImage;
  clearEditorCtxState();
  if (!img) return;
  if (!usePlainWindowsEditor) {
    const v = view;
    if (!v) return;
    let lineNum = Number.parseInt(img.dataset.solomdLine || '', 10);
    if (!Number.isFinite(lineNum) || lineNum < 1 || lineNum > v.state.doc.lines) {
      try {
        const pos = v.posAtDOM(img);
        lineNum = v.state.doc.lineAt(pos).number;
      } catch {
        return;
      }
    }
    const line = v.state.doc.line(lineNum);
    const resized = resizeMarkdownImageLine(line.text, size);
    if (resized !== null && resized !== line.text) {
      v.dispatch({
        changes: { from: line.from, to: line.to, insert: resized },
        userEvent: 'input.format',
      });
    }
    v.focus();
    return;
  }
  const blockEl = img.closest('.plain-block') as HTMLElement | null;
  const blockIdx = Number.parseInt(blockEl?.dataset.plainBlockIndex ?? '', 10);
  if (!Number.isFinite(blockIdx)) return;
  const block = plainBlocks.value[blockIdx];
  if (!block) return;
  const lines = block.text.split('\n');
  let changed = false;
  const nextLines = lines.map((l) => {
    if (changed) return l;
    const r = resizeMarkdownImageLine(l, size);
    if (r !== null) {
      changed = true;
      return r;
    }
    return l;
  });
  if (changed) {
    updatePlainBlock(blockIdx, nextLines.join('\n'));
  }
}

async function onEditorMenuAction(id: EditorMenuAction) {
  editorCtx.value = null;
  ctxSpell = null;
  const embedText = ctxEmbedSelectedText;
  ctxEmbedSelectedText = '';
  if (id === 'copyImage') {
    const img = ctxImage;
    ctxImage = null;
    if (img) await copyContextImage(img);
    return;
  }
  ctxImage = null;
  // #990 — Right-click Copy on selected text inside a `![[...]]` note embed card.
  if (id === 'copy' && embedText) {
    await writeClipboard(embedText);
    return;
  }
  // #913 — Support context-menu clipboard actions inside rendered DOM table
  // cells on BOTH CodeMirror and Windows Plain-Block Live Editor.
  if (
    (id === 'selectAll' || id === 'copy' || id === 'cut' || id === 'paste') &&
    (await execClipboardActionInActiveTableCell(
      id,
      readClipboard,
      writeClipboard,
      usePlainWindowsEditor ? plainLiveHost.value : host.value,
    ))
  ) {
    return;
  }
  if (!usePlainWindowsEditor) {
    const v = view;
    if (!v) return;
    const sel = v.state.selection.main;
    if (id === 'selectAll') {
      const r = props.tab.language === 'markdown'
        ? selectCodeBlockBody(v.state.doc.toString(), sel.from, sel.to)
        : null;
      v.dispatch({
        selection: r ? { anchor: r.from, head: r.to } : { anchor: 0, head: v.state.doc.length },
        userEvent: 'select',
      });
    } else if (id === 'copy' || id === 'cut') {
      if (sel.empty) return;
      const raw = v.state.sliceDoc(sel.from, sel.to);
      const out =
        props.tab.language === 'markdown'
          ? dedentCodeBlockSelection(v.state.doc.toString(), sel.from, sel.to, raw)
          : raw;
      await writeClipboard(out);
      if (id === 'cut') {
        v.dispatch({ changes: { from: sel.from, to: sel.to, insert: '' }, userEvent: 'delete.cut' });
      }
    } else if (id === 'paste') {
      const rawText = await readClipboard();
      if (rawText) {
        const text = settings.punctuationAutoConvert
          ? convertPunctuation(rawText, settings.punctuationTarget)
          : rawText;
        const out =
          props.tab.language === 'markdown'
            ? indentCodeBlockPaste(v.state.doc.toString(), sel.from, sel.to, text, {
                listMultiLineMode: settings.listMultiLinePasteMode,
              })
            : text;
        v.dispatch({ ...v.state.replaceSelection(out), userEvent: 'input.paste', scrollIntoView: true });
      }
    }
    v.focus();
    return;
  }
  const el = ctxTextarea ?? plainActiveTextarea();
  ctxTextarea = null;
  if (id === 'selectAll') {
    runPlainSelectAll(el);
    return;
  }
  if (!el) return;
  el.focus();
  if (id === 'copy' || id === 'cut') {
    const from = el.selectionStart ?? 0;
    const to = el.selectionEnd ?? 0;
    const raw = el.value.slice(from, to);
    if (!raw) return;
    const text =
      props.tab.language === 'markdown'
        ? dedentCodeBlockSelection(el.value, from, to, raw)
        : raw;
    await writeClipboard(text);
    if (id === 'cut') {
      el.focus();
      // execCommand keeps the edit on the textarea's own undo stack and fires
      // the input event our block/flat handlers listen to.
      document.execCommand('delete');
    }
  } else if (id === 'paste') {
    const rawText = await readClipboard();
    if (!rawText) return;
    const text = settings.punctuationAutoConvert
      ? convertPunctuation(rawText, settings.punctuationTarget)
      : rawText;
    const out =
      props.tab.language === 'markdown'
        ? indentCodeBlockPaste(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, text, {
            listMultiLineMode: settings.listMultiLinePasteMode,
          })
        : text;
    el.focus();
    document.execCommand('insertText', false, out);
  }
}

/**
 * Leave select-all mode once the selection collapses (click / arrow key / Esc):
 * re-split into blocks and land the caret in the block that now contains it.
 * Editing while everything is selected exits through updatePlainBlock /
 * applyPlainFullEdit instead (the native input event replaces the selection).
 */
function maybeExitPlainSelectAll() {
  if (!plainSelectAll.value || plainSelectAllPending) return;
  const el = plainBlockEditors.value[plainActiveBlock.value];
  if (!el) return;
  const caret = el.selectionStart ?? 0;
  if (caret !== (el.selectionEnd ?? 0)) return; // still a range — stay
  plainSelectAll.value = false;
  const blocks = splitPlainMarkdownBlocks(plainText.value || '');
  let found = blocks.findIndex((b) => caret >= b.start && caret < b.end);
  if (found < 0) found = blocks.length - 1;
  plainActiveBlock.value = found;
  nextTick(() => {
    const activeBlock = plainBlocks.value[plainActiveBlock.value];
    const el2 = plainBlockEditors.value[plainActiveBlock.value];
    if (!el2) return;
    if (document.activeElement !== el2) el2.focus();
    autoSizePlainBlock(el2);
    if (activeBlock) {
      const pos = plainBlockAbsoluteToEditCaret(activeBlock, caret);
      el2.setSelectionRange(pos, pos);
    }
    emitPlainCursorAndSelection();
  });
}

function updatePlainBlock(index: number, text: string, caret?: number) {
  const block = plainBlocks.value[index];
  if (!block) return;
  // An edit while everything is selected (type-over, Ctrl+X, Delete via native
  // selection replacement) ends select-all mode; the re-split below then runs
  // against normal block boundaries. `block` above was captured from the
  // merged view, so offsets stay consistent for this edit.
  const wasSelectAll = plainSelectAll.value;
  plainSelectAll.value = false;
  const wrapped = plainBlockWrapEditableText(block, text, caret);
  const fullBlockText = wrapped.fullBlockText;
  let nextCaret = block.start + wrapped.fullBlockCaret;
  // Re-attach the block separator that splitPlainMarkdownBlocks stripped from
  // the editable text, so neighbouring blocks don't merge on every edit.
  const tail = block.hasTrailingNewline ? '\n' : '';
  let next = `${plainText.value.slice(0, block.start)}${fullBlockText}${tail}${plainText.value.slice(block.end)}`;
  // #512 — Snapshot the pre-edit document for undo only when the edit actually
  // changes the document content, preventing post-edit duplicate entries.
  if (!plainComposing.value && next !== plainText.value) recordPlainHistory();
  const repaired = !plainComposing.value && props.tab.language === 'markdown'
    ? repairIndentedFenceEdit(next, Math.max(0, nextCaret - 1), nextCaret, nextCaret)
    : null;
  if (repaired) {
    next = repaired.value;
    nextCaret = repaired.caret;
  }
  // Ordered-list numbers follow a line added or removed. When this rewrites
  // the active block, its text no longer matches the textarea, so the fast
  // path below is skipped and the caret is restored from `nextCaret`.
  const renum = !plainComposing.value && props.tab.language === 'markdown'
    ? renumberAfterEdit(plainText.value, next)
    : null;
  if (renum) {
    next = renum.value;
    nextCaret = mapPos(nextCaret, renum.changes);
  }
  plainText.value = next;
  tabs.setContent(props.tab.id, next);
  const nextBlocks = splitPlainMarkdownBlocks(next);
  // Locate the block that now holds the caret. Use a half-open range
  // [start, end): when the caret sits exactly on a block boundary (e.g. after
  // pressing Enter at a line end) it belongs to the *following* block — the new
  // line — not the end of the previous one, otherwise the caret appears stuck.
  // Fall back to the block being edited (clamped) when nothing matches — e.g.
  // the caret is at the very document end — rather than snapping to block 0,
  // which would deactivate the edited block and flip it into preview mode.
  let found = nextBlocks.findIndex(
    (candidate) => nextCaret >= candidate.start && nextCaret < candidate.end,
  );
  // A half-open search can't match the caret when it sits at the very end of the
  // document (including the zero-width trailing empty-line block) — land it on
  // the last block there.
  if (found < 0) found = nextBlocks.length - 1;
  const nextIndex = found;
  const nextBlock = nextBlocks[nextIndex];
  plainActiveBlock.value = nextIndex;
  // Fast path only when the block is structurally unchanged. We must also
  // confirm the new block text matches what the <textarea> already holds:
  // typing can split one block into several (e.g. a char before a list "- "
  // marker turns that line into a paragraph). When that happens the inline
  // :ref re-runs setPlainBlockEditor and rewrites el.value to the now-shorter
  // block text, which collapses the caret to the line end — so we must fall
  // through to the nextTick branch and restore the caret explicitly.
  // Never fast-path out of select-all mode: the merged block's :key
  // ('select-all') differs from the re-split block's, so the <textarea>
  // REMOUNTS even when index/start/text all match (e.g. select-all → delete
  // everything, or type-over a doc that re-splits to one block). Skipping the
  // nextTick would leave focus on <body> and swallow every subsequent
  // keystroke — caught by real-key testing in the Windows VM.
  const nextParsed = plainBlocks.value[nextIndex];
  const sameCodeFenceMode = Boolean(block.codeFence) === Boolean(nextParsed?.codeFence);
  if (
    !wasSelectAll &&
    !repaired &&
    sameCodeFenceMode &&
    nextIndex === index &&
    nextBlock?.start === block.start &&
    nextBlock?.text === fullBlockText &&
    plainBlockEditors.value[index]?.value === text &&
    !nextParsed?.isTable
  ) {
    emitPlainCursorAndSelection();
    return;
  }
  nextTick(() => {
    const activeBlock = plainBlocks.value[plainActiveBlock.value];
    if (activeBlock?.isTable) {
      activatePlainBlock(plainActiveBlock.value, Math.max(0, nextCaret - activeBlock.start));
      return;
    }
    const el = plainBlockEditors.value[plainActiveBlock.value];
    if (!el) return;
    // The active block changed to a different <textarea> (e.g. a re-split moved
    // the caret into another block, or Enter created a new line). The old
    // textarea unmounted, dropping focus to <body>, which leaves the caret
    // invisible and swallows subsequent keystrokes — so re-focus the new one.
    if (document.activeElement !== el) el.focus();
    const editText = plainBlockEditableText(activeBlock);
    if (activeBlock && el.value !== editText) el.value = editText;
    autoSizePlainBlock(el);
    if (activeBlock) {
      const pos = plainBlockAbsoluteToEditCaret(activeBlock, nextCaret);
      el.setSelectionRange(pos, pos);
    }
    emitPlainCursorAndSelection();
  });
}

function slashExt() {
  if (!settings.slashCommandsEnabled) return [];
  return slashCommandsExtension({
    enabled: () => settings.slashCommandsEnabled,
    labelFor: (id) => {
      const v = t(`slashCommands.labels.${id}`);
      return v.startsWith('slashCommands.') ? undefined : v;
    },
    hintFor: (id) => {
      const v = t(`slashCommands.hints.${id}`);
      return v.startsWith('slashCommands.') ? undefined : v;
    },
    emptyHint: (q) => t('slashCommands.empty', { query: q }),
  });
}

/** The user's chord for AI rewrite, in CodeMirror's spelling. */
function currentAiRewriteKey(): string {
  const combos = combosFor('editor.aiRewrite', settings.keybindings);
  // Unbound: a key no chord produces, so the extension stays inert rather
  // than falling back to ⌘J behind the user's back.
  return combos.length ? toCodeMirrorKey(combos[0]) : 'F24';
}

function markdownExt() {
  // Use `markdownLanguage` as the base so GFM features (including task
  // list parsing with TaskMarker nodes) are enabled.
  // `cjkFriendlyEmphasis` keeps live edit in step with the preview on
  // `**限制：**硬链接`-shaped CJK bold (#262); without it the two panes
  // disagree about the same document.
  return [
    Prec.high(
      keymap.of([
        { key: 'Shift-Enter', run: listSoftBreakCommand },
        { key: 'Enter', run: markdownEnterCommand },
      ]),
    ),
    yamlFrontmatter({
      content: markdown({
        base: markdownLanguage,
        codeLanguages,
        addKeymap: true,
        extensions: [cjkFriendlyEmphasis, inlineMathSyntax],
      }),
    }),
    listRenumberFilter,
  ];
}

function applyTextComputation(v: EditorView, computed: { value: string; caret: number }, userEvent: string): boolean {
  const oldDoc = v.state.doc.toString();
  const newDoc = computed.value;
  let prefix = 0;
  const minLen = Math.min(oldDoc.length, newDoc.length);
  while (prefix < minLen && oldDoc.charCodeAt(prefix) === newDoc.charCodeAt(prefix)) prefix++;
  let oldEnd = oldDoc.length;
  let newEnd = newDoc.length;
  while (oldEnd > prefix && newEnd > prefix && oldDoc.charCodeAt(oldEnd - 1) === newDoc.charCodeAt(newEnd - 1)) {
    oldEnd--;
    newEnd--;
  }
  v.dispatch({
    changes: { from: prefix, to: oldEnd, insert: newDoc.slice(prefix, newEnd) },
    selection: { anchor: computed.caret },
    scrollIntoView: true,
    userEvent,
  });
  return true;
}

function listSoftBreakCommand(v: EditorView): boolean {
  if (props.tab.language !== 'markdown' || v.state.readOnly) return false;
  if (v.composing || v.compositionStarted || isImeComposingActive()) return false;
  if (v.state.selection.ranges.length > 1) return false;
  const sel = v.state.selection.main;
  const res = computeListSoftBreak(v.state.doc.toString(), sel.from, sel.to);
  if (!res) return false;
  return applyTextComputation(v, res, 'input.type');
}

function markdownEnterCommand(v: EditorView): boolean {
  if (props.tab.language !== 'markdown' || v.state.readOnly) return false;
  if (v.composing || v.compositionStarted || isImeComposingActive()) return false;
  if (v.state.selection.ranges.length > 1) return false;
  const sel = v.state.selection.main;
  const doc = v.state.doc.toString();
  const res = computeListContinuation(doc, sel.from, sel.to);
  if (res) return applyTextComputation(v, res, 'input.type');
  if (isLazyListContinuationLine(doc, sel.from, sel.to)) {
    return applyTextComputation(
      v,
      { value: doc.slice(0, sel.from) + '\n' + doc.slice(sel.to), caret: sel.from + 1 },
      'input.type',
    );
  }
  return false;
}

/**
 * F-7 — Tab / Shift+Tab on a Markdown list item nests it at its parent's
 * content column and renumbers (lib/md-format `listIndentEdit`); anything
 * else falls through to indentWithTab.
 */
function listIndentCommand(v: EditorView, outdent: boolean): boolean {
  if (props.tab.language !== 'markdown' || v.state.readOnly) return false;
  if (v.state.selection.ranges.length > 1) return false;
  const sel = v.state.selection.main;
  const edit = listIndentEdit(v.state.doc.toString(), sel.from, sel.to, outdent);
  if (!edit) return false;
  v.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: sel.empty ? { anchor: edit.selFrom } : { anchor: edit.selFrom, head: edit.selTo },
    scrollIntoView: true,
    userEvent: 'input.indent',
  });
  return true;
}

/**
 * Ordered-list numbers follow a line added or removed by the user — the
 * textarea editors apply the same rule at their commit points
 * (lib/list-renumber). Appended to the same transaction, so one undo step
 * takes back the edit and the renumbering together.
 */
const listRenumberFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) {
    return tr;
  }
  let structural = false;
  let hasInsert = false;
  let from = Infinity;
  let to = -1;
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (inserted.length > 0) hasInsert = true;
    if (inserted.lines > 1 || tr.startState.doc.sliceString(fromA, toA).includes('\n')) structural = true;
    from = Math.min(from, fromB);
    to = Math.max(to, toB);
  });
  if (!structural) {
    if (hasInsert && (tr.isUserEvent('input.type') || tr.isUserEvent('input.paste') || tr.isUserEvent('input'))) {
      const newDoc = tr.newDoc.toString();
      const head = tr.newSelection.main.head;
      const repaired = repairIndentedFenceEdit(newDoc, from, to, head);
      if (repaired) {
        const lineStart = newDoc.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
        const addedLen = repaired.value.length - newDoc.length;
        const addedPrefix = repaired.value.slice(lineStart, lineStart + addedLen);
        return [
          tr,
          {
            changes: { from: lineStart, to: lineStart, insert: addedPrefix },
            selection: { anchor: repaired.caret },
            sequential: true,
          },
        ];
      }
    }
    return tr;
  }
  const changes = renumberChanges(tr.newDoc.toString(), from, to);
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});

function spellCheckExt(on: boolean) {
  return EditorView.contentAttributes.of({ spellcheck: on ? 'true' : 'false' });
}

/** Heading folding — off entirely when the setting is off, so a user who finds
 *  the gutter arrows noisy gets the old editor back rather than a hidden
 *  feature they can still trip over with a shortcut. */
function foldExtensionFor(on: boolean) {
  if (!on) return [];
  return headingFoldExtension({
    placeholderLabel: (lines) => t('fold.placeholder', { lines }),
  });
}

// The live-edit code-block copy button lives in a CM widget, which has no
// access to the i18n store — hand it a getter so its label tracks the UI
// language like every other string.
setLiveEditCopyLabel(() => t('toolbar.copy'));
setLiveEditCodeRunConfig(() => ({
  enabled: settings.codeBlockRunEnabled,
  label: t('codeRun.run'),
  runningLabel: t('codeRun.running'),
  copyOutputLabel: t('toolbar.copy'),
  clearLabel: t('codeRun.clear'),
  workspace: workspace.currentFolder,
  timeoutSec: settings.codeBlockRunTimeoutSec,
  maxLines: settings.codeBlockRunMaxLines,
}));

function richExtensionsFor(tab: Tab) {
  if (tab.language !== 'markdown') return [];
  // v2.3 live-edit takes precedence over the existing livePreview toggle —
  // the WYSIWYG bundle ALREADY includes rich highlighting + marker hiding,
  // and stacking livePreviewExtension on top would cause duplicate
  // marker-replace decorations.
  if (activeEditorViewMode.value === 'liveEdit') {
    // v3.6 issue #44: in live-edit mode, also collapse standalone image
    // lines + GFM tables into block widgets when the cursor is elsewhere.
    // Cursor enters → widget unmounts → source returns. Image paths
    // resolve via the same extractImageRoot used by Preview/Export.
    return [
      // #652 — Mark the `.cm-editor` root with `cm-live-edit` so paragraph-spacing
      // rules scoped under `&.cm-live-edit` in `fontSizeTheme` actually apply.
      EditorView.editorAttributes.of({ class: 'cm-live-edit' }),
      ...liveEditExtension([
        liveBlocksExtension({
          getImageRoot: () => extractImageRoot(tab.content || ''),
          getFilePath: () => tab.filePath,
          // F7 — live tldraw whiteboard theme + writeback.
          getBoardTheme: () => ({
            colorScheme: themeFamily(settings.theme) === 'dark' ? 'dark' : 'light',
            locale: settings.language || 'en',
          }),
          getTabId: () => tab.id,
          // #354 — diagrams follow the app's light/dark family, like preview.
          getMermaidTheme: () => mermaidThemeFor(settings.theme),
          getPlantuml: () => ({
            enabled: settings.plantumlEnabled,
            server: settings.plantumlServer,
          }),
          // Decoupled from `alwaysShowMarkers`: `collapseBlockSource` controls
          // whether tables, Mermaid diagrams, and other block widgets render
          // and fold their source code.
          keepSource: () => !settings.collapseBlockSource,
          pureWysiwyg: () => settings.hideActiveLineMarkers && !settings.alwaysShowMarkers,
          showMarkers: () => settings.alwaysShowMarkers,
          chartClickToZoom: () => settings.chartClickToZoom,
          getBoardStrings: () => ({
            loading: t('whiteboard.loading'),
            openFull: t('whiteboard.openFull'),
            loadFailed: t('whiteboard.loadFailed'),
          }),
          onBoardEdit: (boardId, snapshotJson) => {
            const cur = tabs.tabs.find((x) => x.id === tab.id);
            if (!cur) return;
            const next = replaceBoardSnapshot(cur.content || '', boardId, snapshotJson);
            if (next !== cur.content) tabs.setContent(tab.id, next);
          },
        }),
        liveBlocksTheme,
      ], {
        showMarkers: settings.alwaysShowMarkers,
        hideActiveLineMarkers: settings.hideActiveLineMarkers,
      }),
      ...(settings.alwaysShowMarkers ? [] : [taskListExtension(), wikilinkExtension()]),
    ];
  }
  // In 'edit' (源码 / Source mode), always render raw Markdown source — never
  // hide markers, enlarge headings, or swap task/wikilink syntax for widgets.
  if (activeEditorViewMode.value === 'edit') {
    return richHighlightOnly();
  }
  return settings.livePreview
    ? [
        ...livePreviewExtension({
          showMarkers: settings.alwaysShowMarkers,
          hideActiveLineMarkers: settings.hideActiveLineMarkers,
        }),
        ...(settings.alwaysShowMarkers ? [] : [taskListExtension(), wikilinkExtension()]),
      ]
    : richHighlightOnly();
}

const fontSizeTheme = (
  px: number,
  family: string,
  lineHeight: number = 1.8,
  paragraphSpacing: number = 0.9,
) => {
  const lh = Number.isFinite(lineHeight) ? Math.max(1.2, Math.min(2.6, lineHeight)) : 1.8;
  const ps = Number.isFinite(paragraphSpacing) ? Math.max(0, Math.min(2.0, paragraphSpacing)) : 0.9;
  // #679 / #709 — Apply a balanced fraction (45%, matching the plain-block editor)
  // of `paragraphSpacing` on hard-Enter lines, and NEVER stack extra bottom padding
  // onto lines already followed by a blank line (`<br:only-child>`) so blank-line
  // paragraphs and before/after list gaps stay natural and match Split Preview.
  const paraPadEm = Math.max(0, Math.round(ps * 0.45 * 1000) / 1000);
  return EditorView.theme({
    '&': { fontSize: `${px}px`, height: '100%' },
    // 5.0 §5 + #612 — body 16/1.8 by default, user-configurable lineHeight & paragraphSpacing,
    // 20px above the first line (#435, #440), room to scroll the last line up to the eye.
    '.cm-scroller': { fontFamily: buildEditorFontStack(family), lineHeight: String(lh) },
    '&.cm-live-edit .cm-content > .cm-line:not(.cm-md-fenced-line):not(.cm-md-list-line):not(.cm-md-quote-line):not([class*="cm-md-heading-line-"]):not(:has(> br:only-child)):not(:has(+ .cm-line > br:only-child))': {
      paddingBottom: `${paraPadEm}em`,
      '--cm-line-para-pad': `${paraPadEm}em`,
    },
    // #709 — Give the trailing line of a list or blockquote block the same
    // bottom paragraph spacing when immediately followed by a non-list/non-quote
    // line, so the gap before and after a list matches symmetrically.
    '&.cm-live-edit .cm-content > .cm-line.cm-md-list-line:has(+ .cm-line:not(.cm-md-list-line):not(:has(> br:only-child)))': {
      paddingBottom: `${paraPadEm}em`,
      '--cm-line-para-pad': `${paraPadEm}em`,
    },
    '&.cm-live-edit .cm-content > .cm-line.cm-md-quote-line:has(+ .cm-line:not(.cm-md-quote-line):not(:has(> br:only-child)))': {
      paddingBottom: `${paraPadEm}em`,
      '--cm-line-para-pad': `${paraPadEm}em`,
    },
    '.cm-content': {
      padding: '20px 32px 30vh',
      caretColor: 'var(--accent)',
      letterSpacing: 'var(--editor-letter-spacing, 0.02em)',
    },
    '.cm-content .cm-md-fenced-line, .cm-content .cm-md-code, .cm-content .cm-md-math-inline, .cm-content .katex': {
      letterSpacing: '0',
    },
    // #780 — When line wrapping is enabled, cap `.cm-content` to the scroller
    // viewport width so wide block widgets (e.g. multi-column tables) can never
    // pin CodeMirror's inline `flex-basis` past the pane or break responsive resize.
    '.cm-content.cm-lineWrapping': {
      maxWidth: '100%',
      minWidth: '0',
      boxSizing: 'border-box',
    },
    // #781 — Prefer Typora-style whole-word wrapping in Live Edit instead of
    // CodeMirror's default `word-break: break-word; overflow-wrap: anywhere;`
    // which splits ordinary English words mid-word. Ultra-long links, inline
    // code, and fenced code lines remain breakable to prevent horizontal overflow.
    '&.cm-live-edit .cm-content.cm-lineWrapping': {
      wordBreak: 'normal',
      overflowWrap: 'break-word',
    },
    '&.cm-live-edit .cm-content.cm-lineWrapping .cm-md-link, &.cm-live-edit .cm-content.cm-lineWrapping .cm-md-code, &.cm-live-edit .cm-content.cm-lineWrapping .cm-md-fenced-line, &.cm-live-edit .cm-content.cm-lineWrapping a': {
      overflowWrap: 'anywhere',
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      border: 'none',
      color: 'var(--text-faint)',
    },
    '.cm-activeLine': { backgroundColor: 'transparent' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--accent)' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    // Inactive window → neutral grey: styles/writing.css (:root.window-inactive).
    '.cm-selectionBackground, ::selection': { backgroundColor: 'var(--accent-soft) !important' },
    // v4.3.0 issue #67: distinct current-match highlight for the Cmd+F search
    // panel. CM6 marks the active result with `.cm-searchMatch-selected` —
    // by default it's the same translucent color as the other matches so the
    // user can't tell which one they're on. Brighten it to the accent color
    // and tint the others down so the current one pops.
    // !important: CodeMirror's dark base theme (`&dark .cm-searchMatch`) is
    // more specific than this theme and repainted matches blue-outlined, and
    // the current one as accent-coloured text on a dark fill — unreadable.
    '.cm-searchMatch': {
      backgroundColor: 'var(--search-match-bg, rgba(255, 208, 0, 0.48)) !important',
      outline: '1px solid var(--search-match-border, rgba(208, 140, 0, 0.55)) !important',
      borderRadius: '2px',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'var(--search-match-current-bg, #ff8c00) !important',
      color: 'var(--search-match-current-fg, #ffffff) !important',
      outline: '1px solid var(--search-match-current-bg, #ff8c00) !important',
      borderRadius: '2px',
    },
    // The match's own text colour (a heading, a link…) would sit on the
    // accent fill; inside the current match everything takes search-match-current-fg.
    '.cm-searchMatch.cm-searchMatch-selected *': {
      color: 'var(--search-match-current-fg, #ffffff) !important',
    },
  });
};

function buildExtensions() {
  if (usePlainWindowsEditor) return [];
  const markdownSafeMode = false;
  const windowsImeSafeMode = false;
  return [
    imeCompositionGuard({
      transformTyped: (doc, pos, data) => {
        if (!settings.punctuationAutoConvertOnType || props.tab.language !== 'markdown') return null;
        return convertTypedPunctuationChar(doc, pos, data, settings.punctuationTarget);
      },
    }),
    history(),
    externalSearchHighlightExtension(),
    preservePointerFocusScroll(),
    ...(windowsImeSafeMode
      ? []
      : [
          dragAwareExtension(),
          // #193 — solid (non-blinking) caret option. cursorBlinkRate: 0
          // disables the blink cycle entirely; 1200ms is CM6's default.
          cursorCompartment.of(
            drawSelection({ cursorBlinkRate: settings.solidCursor ? 0 : 1200 }),
          ),
          activeLineCompartment.of(activeLineExtension(settings.highlightCurrentLine)),
          // #90 / #436 — Multi-cursor & rectangular column selection:
          // `allowMultipleSelections` defaults to `false` in CM6 (`EditorState`),
          // so it must be enabled explicitly for `Alt+Click`, `Mod+Click`,
          // `selectNextOccurrence`, `addCursorAbove`/`Below`, and `Alt+Drag`
          // column selection to hold multiple cursors.
          EditorState.allowMultipleSelections.of(true),
          EditorView.clickAddsSelectionRange.of(
            (event) =>
              (event.altKey && !event.shiftKey) ||
              (usesCommandKey() ? event.metaKey : event.ctrlKey),
          ),
          rectangularSelection(),
          crosshairCursor(),
          indentUnit.of('    '),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          // 5.0 — our own find bar (lib/cm-find-panel.ts), labels read when
          // it opens so a language switch shows at the next ⌘F.
          search({ top: true, createPanel: (v) => createFindPanel(v, findPanelLabels()) }),
          incrementalFindScroll,
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        ]),
    // App-owned chords are filtered out of CodeMirror's keymap (baseKeymap):
    // the app shortcut listens on window, after CodeMirror has already acted.
    baseKeymapCompartment.of(baseKeymap()),
    keymap.of([
      // #749 — Guard Home / Shift+Home / End / Shift+End against CodeMirror 6
      // `posAtCoords` jumping to the next line on paragraph lines with bottom
      // spacing in Live Edit mode.
      {
        key: 'Home',
        run: safeCursorLineBoundaryBackward,
        shift: safeSelectLineBoundaryBackward,
        preventDefault: true,
      },
      {
        key: 'End',
        run: safeCursorLineBoundaryForward,
        shift: safeSelectLineBoundaryForward,
        preventDefault: true,
      },
      // CodeMirror redoes on Ctrl+Y only on Windows (Ctrl+Shift+Z is Linux's,
      // ⌘⇧Z the Mac's); people type Ctrl+Shift+Z there too, and the plain
      // editor already takes both.
      { win: 'Ctrl-Shift-z', run: cmRedo, preventDefault: true },
      { key: 'Tab', run: (v) => listIndentCommand(v, false) },
      { key: 'Shift-Tab', run: (v) => listIndentCommand(v, true) },
      indentWithTab,
    ]),
    lineNumCompartment.of(effectiveShowLineNumbers.value ? lineNumbers() : []),
    wrapCompartment.of(settings.wordWrap ? EditorView.lineWrapping : []),
    langCompartment.of(
      windowsImeSafeMode
        ? []
        : props.tab.language === 'markdown'
          ? [markdownExt()]
          : [],
    ),
    richCompartment.of(
      windowsImeSafeMode ? [] : richExtensionsFor(props.tab),
    ),
    themeCompartment.of(cmThemeFor(settings.theme, !!settings.customCssPath)),
    vimCompartment.of(settings.vimMode ? vimExtension() : []),
    fontSizeCompartment.of(
      fontSizeTheme(
        settings.fontSize,
        settings.fontFamily,
        settings.lineHeight,
        settings.paragraphSpacing,
      ),
    ),
    spellCheckCompartment.of(spellCheckExt(props.spellCheck)),
    focusCompartment.of(props.focusMode ? focusModeExtension() : []),
    typewriterCompartment.of(props.typewriterMode ? typewriterModeExtension() : []),
    imagePasteExtension(imagePasteOpts()),
    ...(!windowsImeSafeMode && props.tab.language === 'markdown' && !markdownSafeMode
      ? [
          tagAutocompleteExtension(),
          citationsExtension(() => cachedCitations),
          // #297 — opens itself on the third backtick of a fence opener.
          fenceLanguageExtension(() => settings.fenceLanguageSuggestions),
          // Single autocompletion config combining all 4 markdown sources
          // (wikilinks `[[`, tags `#`, citations `@`, fence languages ```).
          // CM6 disallows multiple `autocompletion({ override })` extensions.
          autocompletion({
            override: [
              wikilinkComplete,
              tagComplete,
              citationCompleteSource(() => cachedCitations),
              fenceLanguageComplete,
            ],
            defaultKeymap: true,
            // Typing-triggered completion is the last remaining source of
            // IME-hostile churn here. Keep the sources available for explicit
            // invocation, but do not wake them up on every keystroke.
            // (`fenceLanguageExtension` above triggers only the fence source,
            // and only for the keystroke that opens a fence.)
            activateOnTyping: false,
          }),
          ...(IS_APP_STORE_BUILD ? [] : [aiKeyCompartment.of(aiRewriteExtension(currentAiRewriteKey()))]),
          // Hunspell steps back while LanguageTool handles spelling, and
          // takes over again if the LanguageTool server goes away.
          spellcheckExtension({ enabled: () => settings.spellcheckEnabled && !languagetoolCoversSpelling() }),
          spellcheckTheme,
          languagetoolExtension({ enabled: () => settings.ltMode !== 'off' }),
          slashCompartment.of(slashExt()),
        ]
      : []),
    foldCompartment.of(foldExtensionFor(settings.foldingEnabled)),
    pdfPageBreaksCompartment.of(
      props.tab.language === 'markdown'
        ? pdfPageBreaksExtension({
            isEnabled: () => settings.showPdfPageBreaks,
            getPdfDefaults: () => settings.pdfDefaults,
            formatLabel: (page, total, size) =>
              t('settings.pdfPageBreakLabel', { page: String(page), total: String(total), size }),
          })
        : [],
    ),
    sessionRestoreExtension(props.tab.id),
    // Keep native cross-app drag-and-drop of selected text reliable across
    // `drawSelection()` line-height padding and brisk drags without breaking
    // stationary click-to-deselect.
    reliableTextDragExtension(),
    // #167 — clicks during async widget renders (post tab-switch) must not
    // turn into phantom multi-line selections when the layout shifts.
    stableClickSelection(),
    // Double-click on CJK picks a word (Intl.Segmenter, same as ⌘D), not the
    // whole run between two punctuation marks; triple-click selects the line
    // without its trailing newline.
    cjkDoubleClickSelection(),
    EditorView.clipboardOutputFilter.of((text, state) => {
      if (props.tab.language !== 'markdown' || state.selection.ranges.length !== 1) return text;
      const sel = state.selection.main;
      return dedentCodeBlockSelection(state.doc.toString(), sel.from, sel.to, text);
    }),
    EditorView.inputHandler.of((v, from, to, text) => {
      if (!settings.punctuationAutoConvertOnType) return false;
      if (props.tab.language !== 'markdown' || v.composing || text.length === 0 || text.length > 2) {
        return false;
      }
      const replaced = convertTypedPunctuationChar(
        v.state.doc.toString(),
        from,
        text,
        settings.punctuationTarget,
      );
      if (!replaced || replaced === text) return false;
      const caretOffset = replaced.length === 2 ? 1 : replaced.length;
      v.dispatch({
        changes: { from, to, insert: replaced },
        selection: { anchor: from + caretOffset },
        userEvent: 'input.type',
      });
      return true;
    }),
    EditorView.clipboardInputFilter.of((text, state) => {
      const converted = settings.punctuationAutoConvert
        ? convertPunctuation(text, settings.punctuationTarget)
        : text;
      if (props.tab.language !== 'markdown' || state.selection.ranges.length !== 1) return converted;
      const sel = state.selection.main;
      return indentCodeBlockPaste(state.doc.toString(), sel.from, sel.to, converted, {
        listMultiLineMode: settings.listMultiLinePasteMode,
      });
    }),
    EditorView.domEventHandlers({
      mousedown(event, v) {
        if (
          props.tab.language !== 'markdown' ||
          event.button !== 0 ||
          !(event.ctrlKey || event.metaKey) ||
          event.shiftKey ||
          event.altKey
        ) {
          return false;
        }
        const pos = v.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos == null) return false;
        const match = findMarkdownLinkAt(v.state.doc.toString(), pos);
        if (!match) return false;
        const paneId = (v.dom.closest('[data-pane-id]') as HTMLElement | null)?.dataset.paneId;
        if (openMarkdownHref(match.href, props.tab.filePath, match.wikilink, paneId)) {
          event.preventDefault();
          return true;
        }
        return false;
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        if (u.transactions.some((tr) => tr.isUserEvent('undo'))) {
          skipNextAutoNumber = true;
        }
        // Avoid serializing the entire document on every keystroke; the 350ms
        // debounced timer reads `view.state.doc.toString()` once when it fires.
        syncEditorContentSoon();
      }
      if (u.docChanged && !u.view.composing && props.tab.language === 'markdown') {
        for (const tr of u.transactions) {
          if (!tr.isUserEvent('input.type')) continue;
          tr.changes.iterChanges((_fa, _ta, _fb, toB, inserted) => {
            if (inserted.length !== 1) return;
            const line = u.state.doc.lineAt(toB);
            noteTypedFormat(line.text.slice(0, toB - line.from), inserted.toString());
          });
        }
      }
      if (u.selectionSet) {
        const head = u.state.selection.main.head;
        const line = u.state.doc.lineAt(head);
        getCursorHistory().record({ path: props.tab.filePath || props.tab.id, pos: head, line: line.number });
        emit('cursor', line.number, head - line.from + 1);
        // v4.3.0 issue #70: emit selection text so StatusBar can show
        // selected word/char count. Empty string when nothing's selected.
        const sel = u.state.selection.main;
        const selText = sel.empty ? '' : u.state.sliceDoc(sel.from, sel.to);
        emit('selection', selText);
        if (selText) {
          agentPanelStore.setEditorSelection({
            tabId: props.tab.id,
            fileName: props.tab.fileName,
            text: selText,
            from: sel.from,
            to: sel.to,
          });
        }
      }
    }),
  ];
}

function maybeRestoreSession() {
  const saved = readSession(props.tab.id);
  if (!saved || saved === '' || props.tab.content !== '') return;
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) {
      plainText.value = saved;
      tabs.setContent(props.tab.id, saved);
      return;
    }
    const el = plainEditor.value;
    if (!el || el.value.length > 0) return;
    el.value = saved;
    tabs.setContent(props.tab.id, saved);
    emitPlainCursorAndSelection();
    return;
  }
  if (
    view &&
    view.state.doc.length === 0 &&
    saved !== view.state.doc.toString()
  ) {
    view.dispatch({ changes: { from: 0, to: 0, insert: saved } });
  }
}

onMounted(() => {
  mountedEditorsByUid.set(editorUid, {
    getTabId: () => props.tab.id,
    getRootEl: getEditorRootEl,
  });
  // Registered before the plain-editor early return below — this listener has
  // to exist on ALL three editor paths, and the CodeMirror-only setup that
  // follows is unreachable on Windows. (Putting it further down is what made
  // the first attempt silently no-op on the plain editors.)
  function onInsertFrontmatter() {
    const active = tabs.activeTab;
    if (!active || active.language !== 'markdown') return;
    if (!isPrimaryActiveEditor()) return;
    const today = new Date().toISOString().slice(0, 10);
    const stem = (active.fileName || '').replace(/\.[^.]+$/, '');
    const snippet = `---\ntitle: ${stem}\ndate: ${today}\ntags: []\n---\n\n`;
    if (view) {
      const doc = view.state.doc;
      const firstLine = doc.lines >= 1 ? doc.line(1).text.trim() : '';
      if (firstLine === '---' && doc.lines >= 2) {
        const target = doc.line(2).to;
        view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
        view.focus();
        return;
      }
      const caretPos = `---\ntitle: ${stem}`.length;
      view.dispatch({
        changes: { from: 0, to: 0, insert: snippet },
        selection: { anchor: caretPos },
        scrollIntoView: true,
        userEvent: 'input',
      });
      view.focus();
      return;
    }
    const cur = (usePlainWindowsEditor ? plainText.value : active.content) || '';
    if (cur.startsWith('---\n') || cur.startsWith('---\r\n')) return;
    if (usePlainWindowsEditor) {
      recordPlainHistory();
      syncPlainEditorFromStore(snippet + cur);
    }
    tabs.setContent(active.id, snippet + cur);
  }
  window.addEventListener('solomd:insert-frontmatter', onInsertFrontmatter);
  window.addEventListener('solomd:transform-case', onTransformCase as EventListener);
  window.addEventListener('solomd:format-markdown', onFormatMarkdown as EventListener);
  window.addEventListener('solomd:editor-command', onEditorCommand as EventListener);
  window.addEventListener('solomd:editor-history', onEditorHistory as EventListener);
  window.addEventListener('keydown', onPlainWindowKeydown);
  window.addEventListener('focus', syncSystemClipboardToVimRegister);
  void syncSystemClipboardToVimRegister();
  cleanupTransformCase = () => {
    window.removeEventListener('solomd:insert-frontmatter', onInsertFrontmatter);
    window.removeEventListener('focus', syncSystemClipboardToVimRegister);
    window.removeEventListener('keydown', onPlainWindowKeydown);
    window.removeEventListener('solomd:editor-history', onEditorHistory as EventListener);
    window.removeEventListener('solomd:transform-case', onTransformCase as EventListener);
    window.removeEventListener('solomd:format-markdown', onFormatMarkdown as EventListener);
    window.removeEventListener('solomd:editor-command', onEditorCommand as EventListener);
  };

  if (usePlainWindowsEditor) {
    // #316 — the drawn caret has to disappear exactly when the native one
    // would. A click into the file tree or the preview fires focusin, and a
    // window that goes to the background fires no blur on the textarea at
    // all, so both are listened for.
    const onFocusShift = () => schedulePlainOverlays();
    const onWindowBlur = () => {
      plainWindowFocused.value = false;
      schedulePlainOverlays();
    };
    const onWindowFocus = () => {
      plainWindowFocused.value = true;
      schedulePlainOverlays();
    };
    document.addEventListener('focusin', onFocusShift);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    cleanupPlainOverlays = () => {
      document.removeEventListener('focusin', onFocusShift);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
    };
  }

  // #650 — When opening a Markdown note with YAML frontmatter in Live Edit
  // (and no saved caret), park the initial caret/block right AFTER the closing
  // `---` so the frontmatter renders as a card immediately instead of raw YAML.
  const isYamlFrontmatterBlock = (src: string): boolean => {
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src);
    if (!m) return false;
    return /^[ \t]*[A-Za-z0-9_\-\u4e00-\u9fff]+[ \t]*:/m.test(m[1]);
  };
  const defaultStartAfterFrontmatter = (docText: string): number => {
    if (props.tab.language !== 'markdown' || activeEditorViewMode.value !== 'liveEdit') return 0;
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(docText);
    if (!m || !/^[ \t]*[A-Za-z0-9_\-\u4e00-\u9fff]+[ \t]*:/m.test(m[1])) return 0;
    let pos = m[0].length;
    while (pos < docText.length && (docText[pos] === '\n' || docText[pos] === '\r')) pos++;
    return pos < docText.length ? pos : 0;
  };

  // #656 — Listen for global search clear on BOTH CodeMirror and Windows plain editor.
  const onClearSearchHighlight = () => {
    if (view) {
      view.dispatch({ effects: setExternalSearchQueryEffect.of('') });
    }
    if (usePlainWindowsEditor) {
      plainExternalQuery.value = '';
      plainExternalRegex.value = false;
      plainExternalCaseSensitive.value = false;
      if (!plainFindOpen.value) {
        plainMatches.value = [];
        plainFindBoxes.value = [];
      }
    }
  };
  window.addEventListener('solomd:clear-search-highlight', onClearSearchHighlight);
  const prevCleanupRelayout = cleanupRelayout;
  cleanupRelayout = () => {
    prevCleanupRelayout?.();
    window.removeEventListener('solomd:clear-search-highlight', onClearSearchHighlight);
  };

  if (usePlainWindowsEditor) {
    const savedInit = tabCaretMemory.get(props.tab.id);
    plainText.value = (props.tab.content || '').replace(/\r\n?/g, '\n');
    if (savedInit && plainLiveEnabled.value && typeof savedInit.activeBlock === 'number') {
      const blocks = plainBlocks.value;
      plainActiveBlock.value = Math.max(0, Math.min(savedInit.activeBlock, Math.max(0, blocks.length - 1)));
    } else if (plainLiveEnabled.value && plainBlocks.value.length > 1) {
      const firstSrc = plainBlocks.value[0]?.text?.trim() ?? '';
      if (isYamlFrontmatterBlock(firstSrc)) {
        plainActiveBlock.value = 1;
      }
    }
    syncPlainEditorFromStore(props.tab.content);
    maybeRestoreSession();
    void processPlainLiveRenderedBlocks();
    focusPlainEditor(true);
    restorePlainScroll(savedInit);
    // #126 — let the toolbar AI-rewrite button read this editor's selection
    // (no CodeMirror view exists on this path for it to scan).
    cleanupPlainSelection = registerPlainSelectionGetter(() => {
      const sel = plainAbsoluteSelection();
      const text = plainSelectionText();
      return sel && text ? { selection: text, from: sel.from, to: sel.to } : null;
    });
    return;
  }
  if (!host.value) return;
  const savedInit = tabCaretMemory.get(props.tab.id);
  const initialDoc = (props.tab.content || '').replace(/\r\n?/g, '\n');
  const initialCaret = savedInit?.caret ?? defaultStartAfterFrontmatter(initialDoc);
  view = new EditorView({
    state: EditorState.create({
      doc: initialDoc,
      extensions: buildExtensions(),
      selection: { anchor: Math.max(0, Math.min(initialCaret, initialDoc.length)) },
    }),
    parent: host.value,
  });
  installStableTextMetrics(view);
  if (props.tab.language !== 'markdown') {
    applyLanguageExtensionForTab(props.tab);
  }
  {
    const initHead = view.state.selection.main.head;
    const initLine = view.state.doc.lineAt(initHead);
    emit('cursor', initLine.number, initHead - initLine.from + 1);
    getCursorHistory().record({ path: props.tab.filePath || props.tab.id, pos: initHead, line: initLine.number });
  }
  maybeRestoreSession();
  if (!isMobile()) {
    focusFreshCodeMirror();
  }
  if (savedInit) {
    restoreCodeMirrorScroll(savedInit);
  } else {
    view.requestMeasure();
  }
  // Expose the focused EditorView on `window` for dev-bridge / self-test
  // harnesses. Vite injects `import.meta.env.DEV === true` only in dev
  // builds; production bundles dead-code-eliminate this entire block.
  if (import.meta.env.DEV) {
    (window as unknown as { __solomdActiveView?: EditorView }).__solomdActiveView = view;
  }
  // Right-sidebar pane visibility / splitter drags change the available
  // editor width, but CodeMirror's ResizeObserver may lag for a frame.
  // Listen for an explicit relayout event and force a re-measure. Used
  // by the search pane toggle (PR #50) and the rs-pane-host stack.
  const onRelayout = () => view?.requestMeasure();
  const cmScrollDOM = view.scrollDOM;
  const onBlockBadgeScroll = () => clearHoveredBlockBadge();
  const onBlockBadgeVisibility = () => {
    if (document.visibilityState === 'hidden') clearHoveredBlockBadge();
  };
  cmScrollDOM.addEventListener('scroll', onBlockBadgeScroll, { passive: true });
  document.addEventListener('visibilitychange', onBlockBadgeVisibility);
  window.addEventListener('solomd:relayout', onRelayout);
  window.addEventListener('solomd:flush-content-sync', flushContentSync);
  const prevCleanup = cleanupRelayout;
  cleanupRelayout = () => {
    prevCleanup?.();
    cmScrollDOM.removeEventListener('scroll', onBlockBadgeScroll);
    document.removeEventListener('visibilitychange', onBlockBadgeVisibility);
    window.removeEventListener('solomd:relayout', onRelayout);
    window.removeEventListener('solomd:flush-content-sync', flushContentSync);
  };
});

/**
 * Gitee IK8QG3 — upper / lower / Title case over the selection, or the word
 * under the caret when there is no selection.
 *
 * Deliberately routed through the same handler for all three editors this
 * component can be: CodeMirror, the plain block editor, and the plain flat
 * editor. Wiring only one of them is how the slash-command autocomplete came
 * to be dead on Windows for months (IK6JCC) — the shared decision of *what* to
 * change lives in lib/text-case.ts, and each branch below only supplies the
 * current text + selection and writes the result back.
 */
function onTransformCase(e: Event) {
  const detail = (e as CustomEvent).detail || {};
  const mode: CaseMode | 'cycle' = detail.mode || 'cycle';
  // Split view mounts one Editor per pane and they all hear this event, so
  // only the primary active editor showing the active tab may act.
  if (!isPrimaryActiveEditor()) return;

  if (!usePlainWindowsEditor) {
    if (!view) return;
    const sel = view.state.selection.main;
    const doc = view.state.doc.toString();
    const target = caseTargetRange(doc, sel.from, sel.to);
    if (!target) return;
    const next = mode === 'cycle' ? nextCaseInCycle(target.text) : mode;
    const replaced = transformCase(target.text, next);
    if (replaced === target.text) return;
    view.dispatch({
      changes: { from: target.from, to: target.to, insert: replaced },
      selection: { anchor: target.from, head: target.from + replaced.length },
    });
    view.focus();
    return;
  }

  // Plain paths — the block editor edits one block's textarea, the flat one
  // edits the whole document, so resolve the element first and then share
  // the rest.
  const el = plainLiveEnabled.value
    ? plainBlockEditors.value[plainActiveBlock.value]
    : plainEditor.value;
  if (!el) return;
  const target = caseTargetRange(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
  if (!target) return;
  const next = mode === 'cycle' ? nextCaseInCycle(target.text) : mode;
  const replaced = transformCase(target.text, next);
  if (replaced === target.text) return;
  const value = el.value.slice(0, target.from) + replaced + el.value.slice(target.to);
  recordPlainHistory();
  if (plainLiveEnabled.value) {
    updatePlainBlock(plainActiveBlock.value, value, target.from + replaced.length);
    nextTick(() => {
      const e2 = plainBlockEditors.value[plainActiveBlock.value];
      if (e2) {
        e2.focus();
        e2.setSelectionRange(target.from, target.from + replaced.length);
      }
    });
    return;
  }
  el.value = value;
  plainText.value = value;
  tabs.setContent(props.tab.id, value);
  nextTick(() => {
    el.focus();
    el.setSelectionRange(target.from, target.from + replaced.length);
    emitPlainCursorAndSelection();
  });
}

/**
 * #296 / #274 — bold, italic, headings, lists… from a shortcut or the palette.
 *
 * Same shape as `onTransformCase` above, for the same reason: lib/md-format.ts
 * decides the edit from a string and a selection, and the three editors only
 * differ in how they hand those over and write the result back.
 */
function onFormatMarkdown(e: Event) {
  const detail = (e as CustomEvent).detail || {};
  let kind = detail.kind as FormatKind | 'headingCycle';
  const color = typeof detail.color === 'string' ? detail.color : undefined;
  if (!isPrimaryActiveEditor()) return;
  if (props.tab.language !== 'markdown') return;
  // 5.0 touch keyboard bar: one heading button that steps
  // paragraph → H1 → H2 → H3 → paragraph, each step an ordinary fmt.hN.
  if (kind === 'headingCycle') {
    const sel = currentFormatSelection();
    if (!sel) return;
    kind = nextHeadingKind(sel.doc, sel.from);
  }
  if (!FORMAT_KINDS.includes(kind)) return;
  applyFormatKind(kind, color);
}

/** The text and selection the format commands work on, in either editor
 *  (the plain block editor's are the active block's). */
function currentFormatSelection(): { doc: string; from: number; to: number } | null {
  if (!usePlainWindowsEditor) {
    if (!view) return null;
    const sel = view.state.selection.main;
    return { doc: view.state.doc.toString(), from: sel.from, to: sel.to };
  }
  const el = plainLiveEnabled.value ? plainBlockEditors.value[plainActiveBlock.value] : plainEditor.value;
  if (!el) return null;
  return { doc: el.value, from: el.selectionStart ?? 0, to: el.selectionEnd ?? 0 };
}

/** Run one `fmt.*` command on this editor — the shortcut, the Insert menu,
 *  the 5.0 selection bubble and the touch keyboard bar all land here. */
function applyFormatKind(kind: FormatKind, color?: string) {
  if (props.tab.language !== 'markdown') return;
  // #912 — When editing inside a DOM table cell (CodeMirror OR Windows Plain
  // Live Editor), format the cell's text directly instead of jumping outside.
  if (
    applyFormatToActiveTableCell(
      kind,
      color,
      usePlainWindowsEditor ? plainLiveHost.value : host.value,
    )
  ) {
    return;
  }
  if (!usePlainWindowsEditor) {
    if (!view) return;
    const sel = view.state.selection.main;
    const docStr = view.state.doc.toString();
    const edit =
      kind === 'highlight' && color !== undefined
        ? applyHighlightColor(docStr, sel.from, sel.to, color)
        : kind === 'textColor' && color !== undefined
          ? applyTextColor(docStr, sel.from, sel.to, color)
          : applyFormat(docStr, sel.from, sel.to, kind);
    view.dispatch({
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: { anchor: edit.selFrom, head: edit.selTo },
      scrollIntoView: true,
      userEvent: 'input.format',
    });
    view.focus();
    return;
  }

  const el = plainLiveEnabled.value
    ? plainBlockEditors.value[plainActiveBlock.value]
    : plainEditor.value;
  if (!el) return;
  const edit =
    kind === 'highlight' && color !== undefined
      ? applyHighlightColor(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, color)
      : kind === 'textColor' && color !== undefined
        ? applyTextColor(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, color)
        : applyFormat(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, kind);
  const value = el.value.slice(0, edit.from) + edit.insert + el.value.slice(edit.to);
  recordPlainHistory();
  if (plainLiveEnabled.value) {
    updatePlainBlock(plainActiveBlock.value, value, edit.selTo);
    nextTick(() => {
      const e2 = plainBlockEditors.value[plainActiveBlock.value];
      if (!e2) return;
      e2.focus();
      // A fence or a blank line can split the block, and then these offsets
      // belong to a different textarea — leave the caret where the re-split
      // put it rather than selecting the wrong text.
      if (e2.value === value) e2.setSelectionRange(edit.selFrom, edit.selTo);
    });
    return;
  }
  const keepScroll = el.scrollTop;
  el.value = value;
  plainText.value = value;
  tabs.setContent(props.tab.id, value);
  nextTick(() => {
    el.focus();
    el.setSelectionRange(edit.selFrom, edit.selTo);
    el.scrollTop = keepScroll;
    emitPlainCursorAndSelection();
  });
}

// ── 5.0 selection bubble (SelectionBubble.vue) ─────────────────────────────
// The bubble is editor-agnostic; these two readers are its view of whichever
// editor this is. Both editors on Windows get it (IK6JCC rule).
const bubbleHost = computed<HTMLElement | null>(() => (usePlainWindowsEditor ? plainHostEl.value : host.value));
const bubbleEnabled = computed(
  () =>
    settings.selectionBubble &&
    !isMobile() &&
    props.tab.language === 'markdown' &&
    settings.viewMode !== 'preview' &&
    settings.viewMode !== 'reading' &&
    settings.viewMode !== 'mindmap',
);

/** The textarea that holds the caret on the plain path, if it has focus. */
function focusedPlainTextarea(): HTMLTextAreaElement | null {
  const el = plainLiveEnabled.value ? plainBlockEditors.value[plainActiveBlock.value] : plainEditor.value;
  return el && document.activeElement === el ? el : null;
}

function readBubbleSelection(): BubbleSelection | null {
  if (!usePlainWindowsEditor) {
    if (!view || view.composing) return null;
    if (document.activeElement !== view.contentDOM) return null;
    const sel = view.state.selection.main;
    if (sel.empty) return null;
    const doc = view.state.doc;
    const a = doc.lineAt(sel.from).from;
    const b = doc.lineAt(sel.to).to;
    return { context: doc.sliceString(a, b), from: sel.from - a, to: sel.to - a, key: `${sel.from}:${sel.to}` };
  }
  const el = focusedPlainTextarea();
  if (!el) return null;
  const from = el.selectionStart ?? 0;
  const to = el.selectionEnd ?? 0;
  if (from === to) return null;
  const c = lineContext(el.value, from, to);
  const abs = plainAbsoluteSelection();
  return { context: c.text, from: c.from, to: c.to, key: abs ? `${abs.from}:${abs.to}` : `${from}:${to}` };
}

function readBubbleRect(): Box | null {
  if (!usePlainWindowsEditor) {
    if (!view) return null;
    const sel = view.state.selection.main;
    const a = view.coordsAtPos(sel.from, 1);
    const b = view.coordsAtPos(sel.to, -1);
    if (!a || !b) return null;
    if (b.top - a.top < 4) {
      return { left: Math.min(a.left, b.left), right: Math.max(a.right, b.right), top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom) };
    }
    // Several lines: centre on the text column, from the first line's top to
    // the last line's bottom.
    const col = view.contentDOM.getBoundingClientRect();
    return { left: col.left, right: col.right, top: a.top, bottom: b.bottom };
  }
  const el = focusedPlainTextarea();
  if (!el) return null;
  const box = selectionBoxPx(el, el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const ox = r.left + el.clientLeft + parseFloat(cs.paddingLeft || '0') - el.scrollLeft;
  const oy = r.top + el.clientTop + parseFloat(cs.paddingTop || '0') - el.scrollTop;
  return { left: box.left + ox, right: box.right + ox, top: box.top + oy, bottom: box.bottom + oy };
}

/** Undo / redo from the touch keyboard bar, on either editor. */
function onEditorHistory(e: Event) {
  if (!isPrimaryActiveEditor()) return;
  const op = ((e as CustomEvent).detail || {}).op as 'undo' | 'redo';
  if (!usePlainWindowsEditor) {
    if (!view) return;
    if (op === 'redo') cmRedo(view);
    else cmUndo(view);
    return;
  }
  if (op === 'redo') plainRedo();
  else plainUndo();
}

/**
 * #416 — In the Windows live block editor, each block is its own `<textarea>`
 * that mounts/unmounts as the active block changes, or loses focus when the
 * user clicks a rendered block, task checkbox, fold toggle, or blank space.
 * If Ctrl+Z / Ctrl+Y is pressed while no `<input>`/`<textarea>` has focus,
 * route it to `plainUndo` / `plainRedo` on the active tab's plain editor.
 */
function onPlainWindowKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  if (!isPrimaryActiveEditor()) return;
  if (settings.viewMode === 'preview' || settings.viewMode === 'reading' || settings.viewMode === 'mindmap') return;
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' ||
      active.isContentEditable ||
      active.closest('.cm-editor'))
  ) {
    return;
  }
  const mod = event.ctrlKey || event.metaKey;
  if (!mod || event.altKey) return;
  const letter = plainModLetter(event);
  if (!usePlainWindowsEditor) {
    if (!view) return;
    if (letter === 'z') {
      event.preventDefault();
      if (event.shiftKey) cmRedo(view);
      else cmUndo(view);
      focusFreshCodeMirror();
    } else if (letter === 'y') {
      event.preventDefault();
      cmRedo(view);
      focusFreshCodeMirror();
    }
    return;
  }
  if (letter === 'z') {
    event.preventDefault();
    if (event.shiftKey) plainRedo();
    else plainUndo();
  } else if (letter === 'y') {
    event.preventDefault();
    plainRedo();
  } else if (letter === 'f' && !event.shiftKey) {
    event.preventDefault();
    openPlainFind();
  }
}

/**
 * B4 — the Typora-style commands: select word / line, delete word, jump to
 * selection, heading level up / down / to paragraph.
 *
 * Same shape as `onFormatMarkdown`: lib/editor-commands.ts decides the range
 * or the edit from the text and the selection, and each of the three editors
 * only reads its selection and applies the result. The plain editors work in
 * whole-document offsets (`plainAbsoluteSelection` / `selectPlainRange`), so
 * the block and flat textareas share one branch.
 */
function onEditorCommand(e: Event) {
  const cmd = ((e as CustomEvent).detail || {}).cmd as EditorCommand;
  if (!EDITOR_COMMANDS.includes(cmd)) return;
  if (!isPrimaryActiveEditor()) return;
  if (MARKDOWN_ONLY_COMMANDS.has(cmd) && props.tab.language !== 'markdown') return;

  const headingMode = (c: EditorCommand) =>
    c === 'headingPromote' ? 'promote' : c === 'headingDemote' ? 'demote' : 'paragraph';

  if (cmd === 'cursorBack' || cmd === 'cursorForward') {
    const q = getCursorHistory();
    const stop = cmd === 'cursorBack' ? q.back() : q.forward();
    if (!stop) return;
    q.withNavigation(() => {
      if (!usePlainWindowsEditor) {
        if (!view) return;
        const clamped = Math.max(0, Math.min(stop.pos, view.state.doc.length));
        view.dispatch({
          selection: { anchor: clamped, head: clamped },
          effects: EditorView.scrollIntoView(clamped, { y: 'center' }),
          userEvent: 'select',
        });
        view.focus();
      } else {
        const doc = plainLiveEnabled.value ? plainText.value || '' : plainEditor.value?.value ?? plainText.value ?? '';
        const clamped = Math.max(0, Math.min(stop.pos, doc.length));
        selectPlainRange(clamped, clamped, true);
      }
    });
    return;
  }

  if (!usePlainWindowsEditor) {
    if (!view) return;
    const v = view;
    const doc = v.state.doc.toString();
    const sel = v.state.selection.main;
    if (cmd === 'convertPunctuation') {
      if (sel.empty) {
        v.focus();
        return;
      }
      const raw = v.state.sliceDoc(sel.from, sel.to);
      const next = convertPunctuation(raw, settings.punctuationTarget);
      if (next !== raw) {
        v.dispatch({
          changes: { from: sel.from, to: sel.to, insert: next },
          selection: { anchor: sel.from, head: sel.from + next.length },
          scrollIntoView: true,
          userEvent: 'input.format',
        });
      }
      v.focus();
      return;
    }
    if (cmd === 'jumpToSelection') {
      v.dispatch({ effects: EditorView.scrollIntoView(sel, { y: 'center' }) });
    } else if (cmd === 'selectNextOccurrence') {
      selectNextOccurrence(v);
    } else if (cmd === 'selectAllOccurrences') {
      selectAllOccurrencesCommand(v);
    } else if (cmd === 'addCursorAbove') {
      addCursorAbove(v);
    } else if (cmd === 'addCursorBelow') {
      addCursorBelow(v);
    } else if (cmd === 'selectWord' || cmd === 'selectLine') {
      const r = cmd === 'selectWord' ? selectWordRange(doc, sel.from, sel.to) : selectLineRange(doc, sel.from, sel.to);
      if (r) v.dispatch({ selection: { anchor: r.from, head: r.to }, scrollIntoView: true, userEvent: 'select' });
    } else {
      const edit = cmd === 'deleteWord'
        ? deleteWordEdit(doc, sel.from, sel.to)
        : cmd === 'headingAutoNumber'
          ? autoNumberHeadings(doc, sel.from, sel.to)
          : shiftHeading(doc, sel.from, sel.to, headingMode(cmd));
      if (edit) {
        v.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.insert },
          selection: { anchor: edit.selFrom, head: edit.selTo },
          scrollIntoView: true,
          userEvent: cmd === 'deleteWord' ? 'delete' : 'input.format',
        });
      }
    }
    v.focus();
    return;
  }

  const sel = plainAbsoluteSelection();
  if (!sel) return;
  // The flat textarea is the document; in live edit the blocks are slices of
  // plainText, which every block edit keeps current.
  const doc = plainLiveEnabled.value ? plainText.value || '' : plainEditor.value?.value ?? plainText.value ?? '';
  if (cmd === 'convertPunctuation') {
    if (sel.from === sel.to) return;
    const raw = doc.slice(sel.from, sel.to);
    const next = convertPunctuation(raw, settings.punctuationTarget);
    if (next === raw) return;
    recordPlainHistory();
    applyPlainContent(doc.slice(0, sel.from) + next + doc.slice(sel.to), sel.from + next.length);
    nextTick(() => selectPlainRange(sel.from, sel.from + next.length, true));
    return;
  }
  if (cmd === 'jumpToSelection') {
    selectPlainRange(sel.from, sel.to, true);
    return;
  }
  if (
    cmd === 'selectNextOccurrence' ||
    cmd === 'selectAllOccurrences' ||
    cmd === 'addCursorAbove' ||
    cmd === 'addCursorBelow'
  ) {
    if (cmd === 'selectNextOccurrence') {
      if (sel.from === sel.to) {
        const r = selectWordRange(doc, sel.from, sel.to);
        if (r) selectPlainRange(r.from, r.to, true);
      } else {
        const needle = doc.slice(sel.from, sel.to);
        let nextIdx = doc.indexOf(needle, sel.to);
        if (nextIdx < 0) nextIdx = doc.indexOf(needle, 0);
        if (nextIdx >= 0) selectPlainRange(nextIdx, nextIdx + needle.length, true);
      }
    }
    return;
  }
  if (cmd === 'selectWord' || cmd === 'selectLine') {
    const r = cmd === 'selectWord' ? selectWordRange(doc, sel.from, sel.to) : selectLineRange(doc, sel.from, sel.to);
    if (r) selectPlainRange(r.from, r.to, true);
    return;
  }
  const edit = cmd === 'deleteWord'
    ? deleteWordEdit(doc, sel.from, sel.to)
    : cmd === 'headingAutoNumber'
      ? autoNumberHeadings(doc, sel.from, sel.to)
      : shiftHeading(doc, sel.from, sel.to, headingMode(cmd));
  if (!edit) return;
  recordPlainHistory();
  applyPlainContent(doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to), edit.selTo);
  nextTick(() => selectPlainRange(edit.selFrom, edit.selTo, true));
}

/**
 * #137 — open the find/replace UI. The panel already exists on both editor
 * paths (CodeMirror's search panel + the plain-textarea find bar) behind
 * Ctrl+F, but had no toolbar / command-palette entry, so users thought it was
 * gone. PaneContent forwards `solomd:editor-find` here for the focused pane.
 */
function findPanelLabels(): FindPanelLabels {
  return {
    find: t('plainFind.findPlaceholder'),
    replace: t('plainFind.replacePlaceholder'),
    toggleReplace: t('plainFind.toggleReplace'),
    prev: t('plainFind.prev'),
    next: t('plainFind.next'),
    matchCase: t('plainFind.matchCase'),
    regexp: t('plainFind.regexp'),
    wholeWord: t('plainFind.wholeWord'),
    semantic: t('plainFind.semantic'),
    replaceOne: t('plainFind.replaceOne'),
    replaceAll: t('plainFind.replaceAll'),
    close: t('plainFind.close'),
  };
}

function stepFind(dir: 1 | -1): void {
  if (usePlainWindowsEditor) {
    if (!plainFindOpen.value && !plainFindQuery.value) {
      openPlainFind(false);
      return;
    }
    if (!plainFindOpen.value) {
      plainFindOpen.value = true;
      revealPlainMatchFromAnchor();
      return;
    }
    if (!flushPlainFindInput()) {
      gotoPlainMatch(dir);
    }
    return;
  }
  if (view) {
    stepFindPanel(view, dir);
  }
}

function openFind(replace = false): void {
  if (usePlainWindowsEditor) {
    openPlainFind(replace);
    return;
  }
  if (view) {
    const searchEl = view.dom.querySelector<HTMLInputElement>('.cm-search input[name=search]');
    const replaceEl = view.dom.querySelector<HTMLInputElement>('.cm-search input[name=replace]');
    const replaceRow = view.dom.querySelector<HTMLElement>('.cm-find__row--replace');
    const isReplaceVisible = !!replaceRow && !replaceRow.hidden;
    const sel = view.state.selection.main;
    const selectedText = sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to);
    const curSearch = getSearchQuery(view.state).search;
    const hasNewSelection = !!selectedText && !selectedText.includes('\n') && selectedText !== curSearch;
    if (searchEl && !hasNewSelection) {
      if (!replace && document.activeElement !== replaceEl) {
        closeSearchPanel(view);
        view.focus();
        return;
      }
      if (replace && isReplaceVisible && replaceEl && document.activeElement === replaceEl) {
        closeSearchPanel(view);
        view.focus();
        return;
      }
    }
    view.focus();
    openSearchPanel(view);
    if (replace) {
      setFindPanelReplaceExpanded(view.dom, true);
      if (getSearchQuery(view.state).search) {
        const field = view.dom.querySelector<HTMLInputElement>('.cm-search input[name=replace]');
        field?.focus();
        field?.select();
      }
    }
  }
}

/**
 * Open the grid editor on the table the caret is in.
 *
 * Works off the document text and line offsets rather than either editor's
 * internals, so the same code serves CodeMirror and the Windows plain
 * textarea; only the write-back differs.
 */
function openTableAtCursor(): void {
  const source = usePlainWindowsEditor ? plainText.value || '' : view?.state.doc.toString() ?? '';
  if (!source) {
    toasts.info(t('tableEditor.notInTable'));
    return;
  }
  const lines = source.split('\n');
  const caret = usePlainWindowsEditor
    ? plainCaretOffset()
    : view
      ? view.state.selection.main.head
      : 0;

  // Offset → line index, plus each line's start offset for the reverse trip.
  const starts: number[] = [];
  let off = 0;
  for (const line of lines) {
    starts.push(off);
    off += line.length + 1;
  }
  let caretLine = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] <= caret) caretLine = i;
    else break;
  }

  const span = findTableSpan(lines, caretLine);
  if (!span) {
    toasts.info(t('tableEditor.notInTable'));
    return;
  }
  const from = starts[span.startLine];
  const to = starts[span.endLine] + lines[span.endLine].length;

  openTableEditor({
    source: source.slice(from, to),
    apply: (markdown: string) => replaceDocRange(from, to, markdown),
  });
}

// ── floating table toolbar (TableToolbar.vue) ──────────────────────────────
const tableToolbarEnabled = computed(
  () =>
    !isMobile() &&
    props.tab.language === 'markdown' &&
    settings.viewMode !== 'preview' &&
    settings.viewMode !== 'reading' &&
    settings.viewMode !== 'mindmap',
);

function editorTextAndCaret(): { text: string; caret: number } | null {
  if (usePlainWindowsEditor) return { text: plainText.value || '', caret: plainCaretOffset() };
  if (!view || view.composing || view.compositionStarted || isImeComposingActive()) return null;
  return { text: view.state.doc.toString(), caret: view.state.selection.main.head };
}

function tableToolbarTextarea(): HTMLTextAreaElement | null {
  if (!usePlainWindowsEditor) return null;
  return plainLiveEnabled.value ? plainBlockEditors.value[plainActiveBlock.value] : plainEditor.value;
}

function readTableToolbar(): TableToolbarState | null {
  const own = usePlainWindowsEditor ? plainHostEl.value : view?.dom ?? null;
  if (!own || !own.contains(document.activeElement)) return null;
  const session = getActiveTableCellSession(own);
  if (session) {
    const model = session.getCurrentModel();
    if (!model) return null;
    return {
      model,
      row: session.row,
      col: session.col,
      key: `cell:${session.from}:${session.to}:${session.row}:${session.col}`,
    };
  }
  if (!usePlainWindowsEditor && view) {
    // Fast-bail before materializing `doc.toString()` on every 60fps scroll frame
    // when the caret's own line isn't even part of a pipe table!
    const head = view.state.selection.main.head;
    if (!view.state.doc.lineAt(head).text.includes('|')) return null;
  }
  const ed = editorTextAndCaret();
  if (!ed) return null;
  const hit = tableAt(ed.text, ed.caret);
  if (!hit) return null;
  return { model: hit.model, row: hit.row, col: hit.col, key: `${hit.from}:${hit.to}:${ed.caret}` };
}

function readTableToolbarRect(): Box | null {
  const own = usePlainWindowsEditor ? plainHostEl.value : view?.dom ?? null;
  // #894 — Optional follow-active-cell mode: the toolbar anchors to the cell
  // the caret is in instead of the whole table (default off, Settings →
  // Rendering & Preview → "表格工具栏跟随活动单元格").
  const followCell = !!settings.tableToolbarFollowCell;
  const session = getActiveTableCellSession(own);
  if (session) {
    const target = followCell && session.cellEl.isConnected ? session.cellEl : session.tableEl;
    const r = target.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }
  if (!usePlainWindowsEditor && view) {
    // Fast-bail before materializing `doc.toString()` on every 60fps scroll frame
    // when the caret's own line isn't even part of a pipe table!
    const head = view.state.selection.main.head;
    if (!view.state.doc.lineAt(head).text.includes('|')) return null;
  }
  const ed = editorTextAndCaret();
  if (!ed) return null;
  const hit = tableAt(ed.text, ed.caret);
  if (!hit) return null;
  let rangeStart = hit.from;
  let rangeEnd = hit.to;
  if (followCell) {
    const cr = cellRange(ed.text.slice(hit.from, hit.to), hit.row, hit.col);
    rangeStart = Math.min(hit.from + cr.start, hit.to);
    rangeEnd = Math.min(hit.from + Math.max(cr.end, cr.start), hit.to);
  }
  if (!usePlainWindowsEditor) {
    if (!view) return null;
    const a = view.coordsAtPos(rangeStart, 1);
    const endPos = rangeEnd > 0 ? rangeEnd : rangeStart;
    const b = view.coordsAtPos(endPos, rangeEnd > 0 ? -1 : 1);
    if (!a || !b) return null;
    return {
      left: Math.min(a.left, b.left),
      right: Math.max(a.right, b.right),
      top: a.top,
      bottom: b.bottom,
    };
  }
  const el = tableToolbarTextarea();
  if (!el) return null;
  const base = plainLiveEnabled.value ? plainBlocks.value[plainActiveBlock.value]?.start ?? 0 : 0;
  const box = selectionBoxPx(el, el.value, rangeStart - base, rangeEnd - base);
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const ox = r.left + el.clientLeft + parseFloat(cs.paddingLeft || '0') - el.scrollLeft;
  const oy = r.top + el.clientTop + parseFloat(cs.paddingTop || '0') - el.scrollTop;
  return { left: box.left + ox, right: box.right + ox, top: box.top + oy, bottom: box.bottom + oy };
}

function onTableToolbarAction(action: TableAction): void {
  const own = usePlainWindowsEditor ? plainHostEl.value : view?.dom ?? null;
  const session = getActiveTableCellSession(own);
  if (session) {
    if (action === 'table-delete') {
      const docText = usePlainWindowsEditor ? plainText.value || '' : view?.state.doc.toString() ?? '';
      const del = tableDeleteRange(docText, session.from, session.to);
      session.cancelCommit();
      replaceDocRange(del.from, del.to, '', del.caret);
      return;
    }
    const model = session.getCurrentModel();
    if (!model) return;
    const next = applyTableAction(model, action, session.row, session.col);
    if (next === model) return;
    const docText = usePlainWindowsEditor ? plainText.value || '' : view?.state.doc.toString() ?? '';
    const indent = commonIndent(docText.slice(session.from, session.to));
    const markdown = serializeTable(next)
      .split('\n')
      .map((line) => indent + line)
      .join('\n');
    const nextRow = rowAfterAction(action, session.row, next);
    const nextCol = colAfterAction(action, session.col, next);
    session.cancelCommit();
    requestTableCellFocus(session.from, nextRow, nextCol);
    replaceDocRange(
      session.from,
      session.to,
      markdown,
      session.from + cellStart(markdown, nextRow, nextCol),
    );
    return;
  }
  if (!usePlainWindowsEditor && view) {
    const head = view.state.selection.main.head;
    if (!view.state.doc.lineAt(head).text.includes('|')) return;
  }
  const ed = editorTextAndCaret();
  if (!ed) return;
  const hit = tableAt(ed.text, ed.caret);
  if (!hit) return;
  if (action === 'table-delete') {
    const del = tableDeleteRange(ed.text, hit.from, hit.to);
    replaceDocRange(del.from, del.to, '', del.caret);
    return;
  }
  const next = applyTableAction(hit.model, action, hit.row, hit.col);
  if (next === hit.model) return;
  const indent = /^[ \t]*/.exec(ed.text.slice(hit.from, hit.to))?.[0] ?? '';
  const markdown = serializeTable(next)
    .split('\n')
    .map((line) => indent + line)
    .join('\n');
  const row = rowAfterAction(action, hit.row, next);
  const col = colAfterAction(action, hit.col, next);
  replaceDocRange(hit.from, hit.to, markdown, hit.from + cellStart(markdown, row, col));
}

/**
 * Open the formula editor on the math under the caret, or on an empty formula
 * when the caret is not in one — "insert a formula" and "fix this formula" are
 * the same action from the user's side.
 */
function openFormulaAtCursor(): void {
  const source = usePlainWindowsEditor ? plainText.value || '' : view?.state.doc.toString() ?? '';
  const caret = usePlainWindowsEditor
    ? plainCaretOffset()
    : view
      ? view.state.selection.main.head
      : 0;
  const span = findMathSpanAt(source, caret);
  const from = span ? span.from : caret;
  const to = span ? span.to : caret;

  openFormulaEditor({
    latex: span?.body ?? '',
    // A new formula defaults to inline; that is the common case, and the
    // dialog has a one-click switch for the other one.
    display: span?.display ?? false,
    labels: collectLabels(source, scanMarkdownCodeLines(source)),
    apply: (latex: string, display: boolean) =>
      replaceDocRange(from, to, formatMath(source, from, to, latex, display)),
  });
}

/**
 * Wrap a formula in the right delimiters for where it sits.
 *
 * A display formula gets its own lines only when nothing else shares them.
 * Turning `Inline $E=mc^2$ here.` into a three-line `$$` block would split the
 * sentence across the formula — the mid-sentence case has to stay on one line.
 */
function formatMath(
  source: string,
  from: number,
  to: number,
  latex: string,
  display: boolean,
): string {
  if (!display) return `$${latex}$`;
  const lineStart = source.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
  const lineEndIdx = source.indexOf('\n', to);
  const lineEnd = lineEndIdx < 0 ? source.length : lineEndIdx;
  const alone =
    source.slice(lineStart, from).trim() === '' && source.slice(to, lineEnd).trim() === '';
  return alone ? `$$\n${latex}\n$$` : `$$${latex}$$`;
}

/** Caret offset in the plain editor, in whole-document coordinates. */
function plainCaretOffset(): number {
  if (plainLiveEnabled.value) {
    const block = plainBlocks.value[plainActiveBlock.value];
    const el = plainBlockEditors.value[plainActiveBlock.value];
    return (block ? plainBlockEditStart(block) : 0) + (el?.selectionStart ?? 0);
  }
  return plainEditor.value?.selectionStart ?? 0;
}

/** Replace a document range in whichever editor this pane is running. */
function replaceDocRange(from: number, to: number, text: string, caret = from + text.length): void {
  if (usePlainWindowsEditor) {
    const src = plainText.value || '';
    recordPlainHistory();
    applyPlainContent(src.slice(0, from) + text + src.slice(to), caret);
    return;
  }
  if (!view) return;
  view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: caret } });
}

/**
 * Heading folding, driven from the command palette / shortcuts.
 *
 * `level` only applies to `'level'`. The Windows source textarea is the one
 * path that cannot fold — a <textarea> has no way to hide a line — so it says
 * so instead of silently doing nothing.
 */
function applyFold(
  action: 'toggle' | 'all' | 'none' | 'level' | 'codeBlocks' | 'unfoldCodeBlocks',
  level = 2,
): void {
  if (!settings.foldingEnabled) {
    toasts.info(t('fold.disabledHint'));
    return;
  }
  if (props.tab.language !== 'markdown' && action !== 'none') {
    // Non-markdown files still fold their own blocks through the gutter and
    // CodeMirror's keymap; only the heading-level commands need a document
    // with headings.
    if (usePlainWindowsEditor) return;
  }

  if (usePlainWindowsEditor) {
    if (!plainLiveEnabled.value) {
      toasts.info(t('fold.plainSourceHint'));
      return;
    }
    if (action === 'codeBlocks' || action === 'unfoldCodeBlocks') {
      if (plainLiveHost.value) {
        setAllCodeBlocksFolded(plainLiveHost.value, action === 'codeBlocks');
      }
      return;
    }
    const text = plainText.value || '';
    const spans = scanHeadings(text).filter((h) => h.foldable);
    if (action === 'none') {
      plainFolds.value = [];
      if (plainLiveHost.value) setAllCodeBlocksFolded(plainLiveHost.value, false);
      return;
    }
    if (action === 'all') {
      plainFolds.value = spans.map((h) => ({ line: h.line, title: h.title }));
      return;
    }
    if (action === 'level') {
      plainFolds.value = spans
        .filter((h) => h.level >= level)
        .map((h) => ({ line: h.line, title: h.title }));
      return;
    }
    const caret = plainBlocks.value[plainActiveBlock.value]?.start ?? 0;
    const enclosing = spans.filter((h) => caret >= h.start && caret <= h.end).pop();
    if (!enclosing) return;
    setPlainFold(enclosing, !plainFoldedLines.value.has(enclosing.line));
    return;
  }

  if (!view) return;
  view.focus();
  if (action === 'toggle') toggleHeadingFoldAtCursor(view);
  else if (action === 'all') foldAllHeadings(view);
  else if (action === 'none') unfoldAllFolds(view);
  else if (action === 'codeBlocks') foldAllCodeBlocks(view);
  else if (action === 'unfoldCodeBlocks') unfoldAllCodeBlocks(view);
  else foldHeadingsToLevel(view, level);
}

function saveCurrentTabCaret(tabId: string) {
  if (!tabId) return;
  const prev = tabCaretMemory.get(tabId);
  const topLine = getViewLine();
  if (topLine != null && topLine >= 1) {
    tabTopLineMemory.set(tabId, topLine);
  }
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) {
      const idx = plainActiveBlock.value;
      const block = plainBlocks.value[idx];
      const el = plainBlockEditors.value[idx];
      const blockCaret = el?.selectionStart ?? 0;
      const absCaret = block ? plainBlockEditStart(block) + blockCaret : 0;
      const hostEl = plainLiveHost.value;
      const isHidden = !hostEl || hostEl.clientHeight === 0;
      const scrollTop = isHidden ? (prev?.scrollTop ?? 0) : hostEl.scrollTop;
      const blockNode = !isHidden
        ? hostEl.querySelector<HTMLElement>(`[data-plain-block-index="${idx}"]`)
        : null;
      let anchorViewportTop: number | undefined = isHidden ? prev?.anchorViewportTop : undefined;
      if (hostEl && blockNode && !isHidden) {
        const hostRect = hostEl.getBoundingClientRect();
        const blockRect = blockNode.getBoundingClientRect();
        if (blockRect.bottom > hostRect.top + 4 && blockRect.top < hostRect.bottom - 4) {
          anchorViewportTop = blockRect.top - hostRect.top;
        }
      }
      tabCaretMemory.set(tabId, {
        caret: absCaret,
        scrollTop,
        activeBlock: idx,
        blockCaret,
        anchorViewportTop,
      });
    } else if (plainEditor.value) {
      const isHidden = plainEditor.value.clientHeight === 0;
      tabCaretMemory.set(tabId, {
        caret: plainEditor.value.selectionStart ?? prev?.caret ?? 0,
        scrollTop: isHidden ? (prev?.scrollTop ?? 0) : plainEditor.value.scrollTop,
      });
    }
  } else if (view) {
    const head = view.state.selection.main.head;
    const clientHeight = view.scrollDOM.clientHeight;
    if (clientHeight === 0) {
      // Editor pane is hidden (e.g., Preview/Reading mode via v-show): keep
      // the last visible scroll & viewport anchor instead of clobbering with 0.
      tabCaretMemory.set(tabId, {
        caret: head,
        scrollTop: prev?.scrollTop ?? 0,
        anchorPos: prev?.anchorPos ?? head,
        anchorViewportTop: prev?.anchorViewportTop,
      });
      return;
    }
    const scrollTop = view.scrollDOM.scrollTop;
    let anchorPos = head;
    let anchorViewportTop: number | undefined;
    try {
      const caretBlock = view.lineBlockAt(head);
      const caretInView =
        caretBlock.bottom > scrollTop + 4 &&
        caretBlock.top < scrollTop + clientHeight - 4;
      if (caretInView) {
        anchorPos = head;
        anchorViewportTop = caretBlock.top - scrollTop;
      } else if (scrollTop > 0) {
        const topBlock = view.lineBlockAtHeight(scrollTop + 4);
        anchorPos = topBlock.from;
        anchorViewportTop = topBlock.top - scrollTop;
      } else {
        anchorViewportTop = caretBlock.top;
      }
    } catch {}
    tabCaretMemory.set(tabId, {
      caret: head,
      scrollTop,
      anchorPos,
      anchorViewportTop,
    });
  }
}

// #377 — Bidirectional hover block highlight in Split View mode.
let hoveredCmLineEl: HTMLElement | null = null;
function setHoveredCmLineEl(el: HTMLElement | null) {
  if (hoveredCmLineEl === el) return;
  hoveredCmLineEl?.classList.remove('cm-split-hover-line');
  hoveredCmLineEl = el;
  hoveredCmLineEl?.classList.add('cm-split-hover-line');
}

function onSplitHoverFromPreview(e: Event) {
  const detail = (
    e as CustomEvent<{ tabId?: string; line: number; source: 'editor' | 'preview' }>
  ).detail;
  if (!detail || detail.source === 'editor') return;
  if (detail.tabId && detail.tabId !== props.tab.id) return;
  if (settings.viewMode !== 'split' || !detail.line || !view) {
    setHoveredCmLineEl(null);
    return;
  }
  const lineNo = Math.max(1, Math.min(detail.line, view.state.doc.lines));
  try {
    const pos = view.state.doc.line(lineNo).from;
    const domHit = view.domAtPos(pos);
    const baseEl =
      domHit.node instanceof HTMLElement ? domHit.node : domHit.node.parentElement;
    const lineEl = baseEl?.closest?.('.cm-line') as HTMLElement | null;
    setHoveredCmLineEl(lineEl ?? null);
  } catch {
    setHoveredCmLineEl(null);
  }
}

function onEditorHostMouseMove(e: MouseEvent) {
  if (settings.viewMode !== 'split' || !view) return;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos === null) return;
  const line = view.state.doc.lineAt(pos).number;
  window.dispatchEvent(
    new CustomEvent('solomd:split-hover-line', {
      detail: { tabId: props.tab.id, line, source: 'editor' },
    }),
  );
}

function onEditorHostMouseLeave() {
  if (settings.viewMode !== 'split') return;
  window.dispatchEvent(
    new CustomEvent('solomd:split-hover-line', {
      detail: { tabId: props.tab.id, line: 0, source: 'editor' },
    }),
  );
}

onMounted(() => {
  window.addEventListener('solomd:split-hover-line', onSplitHoverFromPreview);
  host.value?.addEventListener('mousemove', onEditorHostMouseMove, { passive: true });
  host.value?.addEventListener('mouseleave', onEditorHostMouseLeave, { passive: true });
});

onBeforeUnmount(() => {
  clearEditorCtxState();
  clearHoveredBlockBadge();
  mountedEditorsByUid.delete(editorUid);
  if (lastFocusedEditorUid === editorUid) lastFocusedEditorUid = 0;
  window.removeEventListener('solomd:split-hover-line', onSplitHoverFromPreview);
  host.value?.removeEventListener('mousemove', onEditorHostMouseMove);
  host.value?.removeEventListener('mouseleave', onEditorHostMouseLeave);
  setHoveredCmLineEl(null);
  saveCurrentTabCaret(props.tab.id);
  cancelGotoLineFollowup();
  cancelCmScrollRestore?.();
  cancelPlainScrollRestore?.();
  plainPinStop?.();
  if (plainFindInputTimer) {
    clearTimeout(plainFindInputTimer);
    plainFindInputTimer = null;
  }
  cancelPlainDrag();
  cleanupRelayout?.();
  cleanupTransformCase?.();
  cleanupTransformCase = null;
  cleanupPlainSelection?.();
  cleanupPlainSelection = null;
  cleanupPlainOverlays?.();
  cleanupPlainOverlays = null;
  if (plainOverlayRaf) {
    cancelAnimationFrame(plainOverlayRaf);
    plainOverlayRaf = 0;
  }
  if (contentSyncTimer) {
    clearTimeout(contentSyncTimer);
    contentSyncTimer = null;
  }
  // #450 — Always flush the current CodeMirror document on unmount (e.g. when
  // switching to Reading mode via Ctrl+R or toggling Vim mode), even if no
  // debounce timer was pending.
  if (view && !view.composing) {
    const doc = view.state.doc.toString();
    if (doc !== (props.tab.content || '').replace(/\r\n?/g, '\n')) {
      tabs.setContent(props.tab.id, doc);
    }
  }
  if (import.meta.env.DEV) {
    const w = window as unknown as { __solomdActiveView?: EditorView };
    if (w.__solomdActiveView === view) delete w.__solomdActiveView;
  }
  view?.destroy();
  view = null;
});

// Switching tabs: replace doc (and rebuild extensions so the
// session-restore plugin is recreated with the new tab id).
// #144 / #467 / #406 — per-tab caret + scroll memory now lives in
// `lib/scroll-memory.ts` so switching tabs or unmounting/remounting `<Editor>`
// across view modes (`liveEdit` ↔ `edit` ↔ `split` ↔ `preview` ↔ `reading`)
// preserves the exact cursor and scroll position.

function focusFreshCodeMirror() {
  if (isMobile() && (props.tab.filePath || props.tab.content !== '')) return;
  // After the palette / menu / tab bar click that ran the command has closed,
  // focus the editor without scrolling the viewport to the caret.
  const doFocus = () => {
    if (!view) return;
    const active = document.activeElement;
    const inModalOrSidebarInput =
      active instanceof HTMLElement &&
      !active.closest('.cm-editor') &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
    if (inModalOrSidebarInput) return;
    focusCodeMirrorWithoutScroll(view);
  };
  nextTick(() => {
    doFocus();
    if (isMobile()) setTimeout(doFocus, 80);
  });
}

let cancelCmScrollRestore: (() => void) | null = null;

function restoreCodeMirrorScroll(saved?: TabCaretSnapshot) {
  cancelCmScrollRestore?.();
  if (!view || !saved) return;
  const st = saved.scrollTop;
  const hasAnchor =
    typeof saved.anchorPos === 'number' &&
    typeof saved.anchorViewportTop === 'number' &&
    (st > 0 || saved.anchorPos > 0);
  const computeTargetScrollTop = (): number => {
    if (!view) return st;
    if (hasAnchor) {
      try {
        const pos = Math.min(saved.anchorPos!, view.state.doc.length);
        const block = view.lineBlockAt(pos);
        return Math.max(0, block.top - saved.anchorViewportTop!);
      } catch {}
    }
    return Math.max(0, st);
  };
  let lastAppliedScrollTop = view.scrollDOM.scrollTop;
  const applyTargetScroll = () => {
    if (!view) return;
    const desired = computeTargetScrollTop();
    if (Math.abs(view.scrollDOM.scrollTop - desired) > 2) {
      view.scrollDOM.scrollTop = desired;
    }
    lastAppliedScrollTop = view.scrollDOM.scrollTop;
    // Force CM6 to measure the new viewport immediately after jumping scrollTop
    // so long documents never render blank after switching tabs.
    view.requestMeasure();
  };
  if (hasAnchor) {
    try {
      const pos = Math.min(saved.anchorPos!, view.state.doc.length);
      const margin = Math.max(
        0,
        Math.min(
          Math.max(40, (view.scrollDOM.clientHeight || 400) - 32),
          saved.anchorViewportTop!,
        ),
      );
      view.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: margin }),
      });
    } catch {}
  }
  applyTargetScroll();
  if (st <= 0 && !hasAnchor) return;
  let cancelled = false;
  const dom = view.scrollDOM;
  const intentEvents = ['wheel', 'pointerdown', 'mousedown', 'keydown', 'touchstart'] as const;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let rafId = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleTimer = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      const idx = timers.indexOf(id);
      if (idx >= 0) timers.splice(idx, 1);
      fn();
    }, ms);
    timers.push(id);
    return id;
  };
  const reassert = () => {
    if (cancelled || !view) return;
    applyTargetScroll();
  };
  const onLayoutChange = () => {
    if (cancelled) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      reassert();
    });
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      reassert();
      stop();
    }, 240);
  };
  const onScroll = () => {
    if (cancelled || !view) return;
    const cur = dom.scrollTop;
    if (Math.abs(cur - lastAppliedScrollTop) <= 12) return;
    const target = computeTargetScrollTop();
    if (Math.abs(cur - target) <= 12) {
      lastAppliedScrollTop = cur;
      return;
    }
    // User scrolled (e.g. scrollbar thumb drag or trackpad momentum): stop immediately.
    stop();
  };
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    for (const id of timers.splice(0)) clearTimeout(id);
    for (const ev of intentEvents) dom.removeEventListener(ev, stop, true);
    dom.removeEventListener('scroll', onScroll);
    window.removeEventListener('solomd:cm-relayout', onLayoutChange);
    window.removeEventListener('solomd:cm-measure', onLayoutChange);
    if (cancelCmScrollRestore === stop) cancelCmScrollRestore = null;
  };
  cancelCmScrollRestore = stop;
  for (const ev of intentEvents) dom.addEventListener(ev, stop, { passive: true, capture: true });
  dom.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('solomd:cm-relayout', onLayoutChange);
  window.addEventListener('solomd:cm-measure', onLayoutChange);
  nextTick(() => {
    if (cancelled) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      reassert();
    });
  });
  scheduleTimer(reassert, 60);
  scheduleTimer(reassert, 180);
  // Hard cap: stop cleanly without yanking scroll back at the deadline.
  scheduleTimer(stop, 1200);
}

// #169 (Windows) — one synchronous scrollTop assignment is not enough on the
// plain paths: focusPlainEditor() focuses on nextTick, and the browser then
// scrolls the caret back into view — line 1 when the user only scrolled and
// never clicked, which is exactly the reported "switch back → reset to top".
// The live block editor additionally re-renders its blocks asynchronously,
// growing scrollHeight after the restore. Pin the saved position through that
// settle window, backing off the moment the user scrolls themselves.
let cancelPlainScrollRestore: (() => void) | null = null;

function restorePlainScroll(saved?: TabCaretSnapshot) {
  cancelPlainScrollRestore?.();
  const scroller = (): HTMLElement | null =>
    plainLiveEnabled.value ? plainLiveHost.value : plainEditor.value;
  const el = scroller();
  if (!el) return;
  if (!plainLiveEnabled.value) {
    const ta = el as HTMLTextAreaElement;
    const pos = Math.min(saved?.caret ?? 0, ta.value.length);
    ta.setSelectionRange(pos, pos);
  } else {
    nextTick(() => {
      const bEl = plainBlockEditors.value[plainActiveBlock.value];
      if (bEl) {
        const pos = Math.min(saved?.blockCaret ?? 0, bEl.value.length);
        bEl.setSelectionRange(pos, pos);
      }
      emitPlainCursorAndSelection();
    });
  }
  const st = saved?.scrollTop ?? 0;
  const computeTarget = (cur: HTMLElement): number => {
    if (
      plainLiveEnabled.value &&
      typeof saved?.anchorViewportTop === 'number' &&
      typeof saved?.activeBlock === 'number'
    ) {
      const blockNode = cur.querySelector<HTMLElement>(
        `[data-plain-block-index="${plainActiveBlock.value}"]`,
      );
      if (blockNode) {
        const hostRect = cur.getBoundingClientRect();
        const blockRect = blockNode.getBoundingClientRect();
        const currentRelTop = blockRect.top - hostRect.top;
        return Math.max(0, cur.scrollTop + (currentRelTop - saved.anchorViewportTop));
      }
    }
    return st;
  };
  el.scrollTop = st;
  let lastAppliedTop = el.scrollTop;
  let cancelled = false;
  const intentEvents = ['wheel', 'pointerdown', 'mousedown', 'keydown', 'touchstart'] as const;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let rafId = 0;
  const scheduleTimer = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      const idx = timers.indexOf(id);
      if (idx >= 0) timers.splice(idx, 1);
      fn();
    }, ms);
    timers.push(id);
    return id;
  };
  const onScroll = () => {
    const cur = scroller();
    if (cancelled || !cur) return;
    if (Math.abs(cur.scrollTop - lastAppliedTop) <= 12) return;
    const target = computeTarget(cur);
    if (Math.abs(cur.scrollTop - target) <= 12) {
      lastAppliedTop = cur.scrollTop;
      return;
    }
    cancel();
  };
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    for (const id of timers.splice(0)) clearTimeout(id);
    for (const ev of intentEvents) el.removeEventListener(ev, cancel, true);
    el.removeEventListener('scroll', onScroll);
    if (cancelPlainScrollRestore === cancel) cancelPlainScrollRestore = null;
  };
  cancelPlainScrollRestore = cancel;
  for (const ev of intentEvents) el.addEventListener(ev, cancel, { passive: true, capture: true });
  el.addEventListener('scroll', onScroll, { passive: true });
  const reassert = () => {
    const cur = scroller();
    if (cancelled || !cur) return;
    const desired = computeTarget(cur);
    if (Math.abs(cur.scrollTop - desired) > 1) {
      cur.scrollTop = desired;
    }
    lastAppliedTop = cur.scrollTop;
  };
  nextTick(() => {
    if (cancelled) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      reassert();
    });
  });
  scheduleTimer(reassert, 120);
  scheduleTimer(reassert, 360);
  scheduleTimer(cancel, 800);
}

watch(
  () => props.tab.id,
  (newId, oldId) => {
    // Cancel any previous tab's pending scroll-restore timers immediately so
    // they can never fire onto the newly selected tab.
    cancelGotoLineFollowup();
    cancelCmScrollRestore?.();
    cancelPlainScrollRestore?.();
    // #450 — Flush any pending or uncommitted CodeMirror edits to the outgoing
    // tab BEFORE cancelling the timer or swapping `view`'s state to `newId`.
    if (contentSyncTimer) {
      clearTimeout(contentSyncTimer);
      contentSyncTimer = null;
    }
    if (oldId && !usePlainWindowsEditor && view && !view.composing) {
      const oldTab = tabs.tabs.find((x) => x.id === oldId);
      const doc = view.state.doc.toString();
      if (oldTab && doc !== (oldTab.content || '').replace(/\r\n?/g, '\n')) {
        tabs.setContent(oldId, doc);
      }
    }
    // Snapshot the OUTGOING tab first — at this point the editor DOM/state
    // still holds the old document (re-sync happens below).
    if (oldId) {
      saveCurrentTabCaret(oldId);
    }
    // #650 — When opening a Markdown note with YAML frontmatter in Live Edit
    // (and no saved caret), park the initial caret/block right AFTER the closing
    // `---` so the frontmatter renders as a card immediately instead of raw YAML.
    const defaultStartAfterFrontmatter = (docText: string): number => {
      if (props.tab.language !== 'markdown' || activeEditorViewMode.value !== 'liveEdit') return 0;
      const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(docText);
      if (!m || !/^[ \t]*[A-Za-z0-9_\-\u4e00-\u9fff]+[ \t]*:/m.test(m[1])) return 0;
      let pos = m[0].length;
      while (pos < docText.length && (docText[pos] === '\n' || docText[pos] === '\r')) pos++;
      return pos < docText.length ? pos : 0;
    };
    const saved = newId ? tabCaretMemory.get(newId) : undefined;
    if (usePlainWindowsEditor) {
      // The Editor component is reused across tabs (no :key), so switching to /
      // creating a document must re-sync content, reset per-document state, and
      // re-focus — otherwise the new doc shows stale text and can't be typed in.
      plainSelectAll.value = false;
      plainSelectAllPending = false;
      clearPlainUndoHistory();
      closePlainFind();
      // Update plainText first so `plainBlocks` recomputes for the incoming tab,
      // then select the target active block BEFORE syncing DOM to avoid mounting
      // block 0 and immediately remounting `saved.activeBlock` on the same tick.
      plainText.value = (props.tab.content || '').replace(/\r\n?/g, '\n');
      if (saved && plainLiveEnabled.value && typeof saved.activeBlock === 'number') {
        const blocks = plainBlocks.value;
        plainActiveBlock.value = Math.max(0, Math.min(saved.activeBlock, Math.max(0, blocks.length - 1)));
      } else if (plainLiveEnabled.value && plainBlocks.value.length > 1) {
        const firstSrc = plainBlocks.value[0]?.text?.trim() ?? '';
        const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*$/.exec(firstSrc);
        if (fm && /^[ \t]*[A-Za-z0-9_\-\u4e00-\u9fff]+[ \t]*:/m.test(fm[1])) {
          plainActiveBlock.value = 1;
        } else {
          plainActiveBlock.value = 0;
        }
      } else {
        plainActiveBlock.value = 0;
      }
      syncPlainEditorFromStore(props.tab.content);
      maybeRestoreSession();
      void processPlainLiveRenderedBlocks();
      focusPlainEditor(true);
      // Restore the caret/scroll (default: document START, not end — the
      // `el.value =` assignment above parked it at the end). Block live-edit
      // restores the scroll container and active block caret.
      restorePlainScroll(saved);
      return;
    }
    if (!view) return;
    const normalizedDoc = (props.tab.content || '').replace(/\r\n?/g, '\n');
    const defaultAnchor = saved?.caret ?? defaultStartAfterFrontmatter(normalizedDoc);
    const clampedAnchor = Math.max(0, Math.min(defaultAnchor, normalizedDoc.length));
    view.setState(
      EditorState.create({
        doc: normalizedDoc,
        extensions: buildExtensions(),
        selection: { anchor: clampedAnchor },
      })
    );
    {
      const initHead = view.state.selection.main.head;
      const initLine = view.state.doc.lineAt(initHead);
      emit('cursor', initLine.number, initHead - initLine.from + 1);
      getCursorHistory().record({ path: props.tab.filePath || props.tab.id, pos: initHead, line: initLine.number });
    }
    maybeRestoreSession();
    focusFreshCodeMirror();
    if (saved) {
      restoreCodeMirrorScroll(saved);
    } else {
      // Unvisited tab: never inherit the previous tab's scrollTop (or CM6's
      // internal `inputState.lastScrollTop`, which `observers.focus` otherwise
      // reapplies when focusing a tab at scrollTop === 0!).
      view.scrollDOM.scrollTop = 0;
      view.scrollDOM.scrollLeft = 0;
      try {
        view.scrollDOM.dispatchEvent(new Event('scroll'));
      } catch {}
      if (clampedAnchor > 0) {
        try {
          view.dispatch({
            effects: EditorView.scrollIntoView(clampedAnchor, { y: 'start', yMargin: 24 }),
          });
        } catch {}
      }
      view.requestMeasure();
    }
  }
);

// Clean-save watcher: when the buffer matches savedContent, drop any
// stale session snapshot for this tab.
watch(
  () => [props.tab.content, props.tab.savedContent] as const,
  ([content, saved]) => {
    if (content === saved) clearSession(props.tab.id);
  },
);

// #180 — a rebind in Settings reaches the open editor immediately; without
// this the new chord would only work in editors opened afterwards.
watch(
  () => currentAiRewriteKey(),
  (key) => {
    if (IS_APP_STORE_BUILD) return;
    view?.dispatch({ effects: aiKeyCompartment.reconfigure(aiRewriteExtension(key)) });
  },
);

watch(
  [() => JSON.stringify(settings.keybindings), () => settings.dailyNotesEnabled],
  () => {
    view?.dispatch({ effects: baseKeymapCompartment.reconfigure(baseKeymap()) });
  },
);

watch(
  () => props.spellCheck,
  (v) => {
    view?.dispatch({
      effects: spellCheckCompartment.reconfigure(spellCheckExt(v)),
    });
  },
);

watch(
  () => props.focusMode,
  (v) => {
    view?.dispatch({
      effects: focusCompartment.reconfigure(v ? focusModeExtension() : []),
    });
  },
);

watch(
  () => props.typewriterMode,
  (v) => {
    view?.dispatch({
      effects: typewriterCompartment.reconfigure(
        v ? typewriterModeExtension() : [],
      ),
    });
  },
);

// External content updates (e.g. after Save replacing savedContent only — content stays).
watch(
  () => props.tab.content,
  (next) => {
    if (usePlainWindowsEditor) {
      // The #186 defenses below were only ever applied to the CodeMirror
      // branch — this one returned before reaching them, so on Windows an
      // external content update still reset the caret and killed an in-flight
      // IME composition. Same two guards, expressed for the textarea.
      if (plainComposing.value) return;
      // #1017 — On a tab switch the tab-id watcher already loaded this content
      // and restored the incoming tab's scroll; treating the switch as an
      // external reload pinned the outgoing tab's scrollTop onto the new tab.
      if ((next || '').replace(/\r\n?/g, '\n') === plainText.value) return;
      syncPlainEditorFromStore(next, true);
      return;
    }
    if (!view) return;
    const normalized = (next || '').replace(/\r\n?/g, '\n');
    if (view.state.doc.toString() !== normalized) {
      // #186 + #820 — Never interrupt an active IME composition, apply only the
      // minimal diff slice so untouched widgets/heights & mapped caret survive,
      // and anchor the top visible reading line so AI/external edits never jump
      // the viewport back to the top of the document.
      if (view.composing) return;
      const currentDoc = view.state.doc.toString();
      const change = computeMinimalTextChange(currentDoc, normalized);
      if (!change) return;

      const prevScrollTop = view.scrollDOM.scrollTop;
      const topBlock = prevScrollTop > 2 ? view.lineBlockAtHeight(prevScrollTop) : null;
      const topLine = topBlock ? view.state.doc.lineAt(topBlock.from) : null;
      const intraLineOffset = topBlock ? Math.max(0, prevScrollTop - topBlock.top) : 0;
      const anchorText = topLine?.text.trim() ?? '';
      const editStrictlyBelowViewportTop = topBlock != null && change.from > topBlock.to;

      const tr = view.state.update({
        changes: change,
        annotations: Transaction.addToHistory.of(false),
      });
      view.dispatch(tr);

      if (prevScrollTop > 2 && topLine) {
        const mappedPos = tr.changes.mapPos(topLine.from, 1);
        const mappedLineNo = view.state.doc.lineAt(
          Math.min(mappedPos, view.state.doc.length),
        ).number;
        const targetLineNo = editStrictlyBelowViewportTop
          ? topLine.number
          : findNearestAnchorLine(
              normalized.split('\n'),
              mappedLineNo,
              anchorText,
            );
        const restoreScroll = () => {
          if (!view) return;
          if (editStrictlyBelowViewportTop) {
            view.scrollDOM.scrollTop = prevScrollTop;
            return;
          }
          const safeLine = Math.max(1, Math.min(targetLineNo, view.state.doc.lines));
          const lineObj = view.state.doc.line(safeLine);
          const block = view.lineBlockAt(lineObj.from);
          const desiredTop = Math.max(0, block.top + intraLineOffset);
          if (Math.abs(view.scrollDOM.scrollTop - desiredTop) > 1) {
            view.scrollDOM.scrollTop = desiredTop;
          }
        };
        restoreScroll();
        requestAnimationFrame(() => restoreScroll());
      }
    }
  }
);

watch(
  () => [settings.theme, !!settings.customCssPath] as const,
  ([t, custom]) => {
    view?.dispatch({ effects: themeCompartment.reconfigure(cmThemeFor(t, custom)) });
    // Live-edit Mermaid widgets carry their theme; rebuild the block field so
    // diagrams on screen re-render for the new light/dark family (#354).
    window.dispatchEvent(new CustomEvent('solomd:cm-relayout'));
  }
);

watch(
  () => settings.mermaidStyle,
  () => {
    // 切换 Mermaid 渲染风格时，通知 Live Edit 代码块重新布局并按新风格渲染
    window.dispatchEvent(new CustomEvent('solomd:cm-relayout'));
  }
);

watch(
  () => settings.vimMode,
  (v) => {
    view?.dispatch({ effects: vimCompartment.reconfigure(v ? vimExtension() : []) });
  }
);

watch(
  () => settings.vimrc,
  (rc) => {
    if (settings.vimMode) {
      applyVimrcMappings(rc, Vim as any);
    }
  }
);

watch(
  () => settings.wordWrap,
  (w) => {
    view?.dispatch({ effects: wrapCompartment.reconfigure(w ? EditorView.lineWrapping : []) });
  }
);

watch(
  () => settings.highlightCurrentLine,
  (on) => {
    view?.dispatch({ effects: activeLineCompartment.reconfigure(activeLineExtension(on)) });
  },
);

// #353 / #303 — markers shown/hidden are baked into the live bundles; swap them.
watch(
  [() => settings.alwaysShowMarkers, () => settings.hideActiveLineMarkers],
  () => {
    view?.dispatch({ effects: richCompartment.reconfigure(richExtensionsFor(props.tab)) });
    void processPlainLiveRenderedBlocks();
  },
);

watch(
  () => settings.collapseBlockSource,
  () => {
    plainSourceFoldOverrides.value = {};
    view?.dispatch({ effects: resetBlockFoldOverridesEffect.of(null) });
  },
);

watch(
  () => settings.solidCursor,
  (solid) => {
    view?.dispatch({
      effects: cursorCompartment.reconfigure(
        drawSelection({ cursorBlinkRate: solid ? 0 : 1200 }),
      ),
    });
  },
);

watch(
  effectiveShowLineNumbers,
  (s) => {
    view?.dispatch({ effects: lineNumCompartment.reconfigure(s ? lineNumbers() : []) });
  }
);

watch(
  [
    () => settings.showPdfPageBreaks,
    () => settings.pdfDefaults,
    () => settings.language,
    () => t('settings.pdfPageBreakLabel'),
  ],
  () => {
    view?.dispatch({
      effects: pdfPageBreaksCompartment.reconfigure(
        props.tab.language === 'markdown'
          ? pdfPageBreaksExtension({
              isEnabled: () => settings.showPdfPageBreaks,
              getPdfDefaults: () => settings.pdfDefaults,
              formatLabel: (page, total, size) =>
                t('settings.pdfPageBreakLabel', { page: String(page), total: String(total), size }),
            })
          : [],
      ),
    });
  },
  { deep: true },
);

watch(
  () => settings.foldingEnabled,
  (on) => {
    view?.dispatch({ effects: foldCompartment.reconfigure(foldExtensionFor(on)) });
    if (!on) plainFolds.value = [];
  }
);

// v4.10 #163 — the live-blocks field only rebuilds on doc/selection changes,
// so nudge it when the PlantUML toggle/server flips (same event the async
// Mermaid render uses).
watch(
  [() => settings.plantumlEnabled, () => settings.plantumlServer],
  () => {
    try {
      window.dispatchEvent(new CustomEvent('solomd:cm-relayout'));
    } catch {}
  }
);

watch(
  [
    () => settings.fontSize,
    () => settings.fontFamily,
    () => settings.lineHeight,
    () => settings.paragraphSpacing,
  ],
  ([n, f, lh, ps]) => {
    view?.dispatch({
      effects: fontSizeCompartment.reconfigure(fontSizeTheme(n, f, lh, ps)),
    });
    schedulePlainGutter();
  }
);

let plainLangLoadSeq = 0;
function applyLanguageExtensionForTab(tab: { language: string; fileName: string }) {
  if (!view || usePlainWindowsEditor) return;
  if (tab.language === 'markdown') {
    plainLangLoadSeq++;
    view.dispatch({
      effects: [
        langCompartment.reconfigure([markdownExt()]),
        richCompartment.reconfigure(richExtensionsFor(props.tab)),
      ],
    });
    return;
  }
  const seq = ++plainLangLoadSeq;
  view.dispatch({
    effects: [
      langCompartment.reconfigure([]),
      richCompartment.reconfigure(richExtensionsFor(props.tab)),
    ],
  });
  void loadPlainLanguageExtension(tab.fileName).then((ext) => {
    if (seq !== plainLangLoadSeq || !view || props.tab.language === 'markdown') return;
    view.dispatch({
      effects: langCompartment.reconfigure(ext),
    });
  });
}

watch(
  () => [props.tab.language, props.tab.fileName] as const,
  () => {
    applyLanguageExtensionForTab(props.tab);
  }
);

watch(
  () => settings.livePreview,
  () => {
    view?.dispatch({ effects: richCompartment.reconfigure(richExtensionsFor(props.tab)) });
  }
);

// #751 — Reconfigure Live Edit decorations & plain-editor code blocks immediately
// whenever opt-in code block execution settings change.
watch(
  () => [settings.codeBlockRunEnabled, settings.codeBlockRunTimeoutSec, settings.codeBlockRunMaxLines],
  () => {
    view?.dispatch({ effects: richCompartment.reconfigure(richExtensionsFor(props.tab)) });
    void processPlainLiveRenderedBlocks();
  },
);

// #814 — When an untitled tab is saved or a note is moved/renamed, re-evaluate
// Live Edit image widgets so relative paths like `![text](./xxx.png)` resolve
// immediately against the new `props.tab.filePath`.
watch(
  () => props.tab.filePath,
  () => {
    if (!usePlainWindowsEditor && view) {
      view.dispatch({ effects: richCompartment.reconfigure(richExtensionsFor(props.tab)) });
    }
    void processPlainLiveRenderedBlocks();
  },
);

// v2.3 / #512 / #516: switching into / out of `liveEdit` swaps the rich extension
// bundle only when switching between actual editor modes ('liveEdit' | 'edit' | 'split').
// Entering 'preview' or 'reading' flushes pending edits and snapshots the caret/scroll
// while keeping the editor's internal state and undo history untouched.
watch(
  () => settings.viewMode,
  (mode, oldMode) => {
    if (mode === 'preview' || mode === 'reading' || mode === 'mindmap') {
      flushContentSync();
      saveCurrentTabCaret(props.tab.id);
      return;
    }
    const modeChanged = activeEditorViewMode.value !== mode;
    activeEditorViewMode.value = mode;
    if (modeChanged) {
      view?.dispatch({ effects: richCompartment.reconfigure(richExtensionsFor(props.tab)) });
      syncPlainEditorAfterModeSwitch();
      void processPlainLiveRenderedBlocks();
    }
    if (oldMode === 'preview' || oldMode === 'reading' || oldMode === 'mindmap') {
      const refocus = () => {
        if (usePlainWindowsEditor) {
          focusPlainEditor(true);
        } else {
          focusFreshCodeMirror();
        }
      };
      refocus();
      setTimeout(refocus, 120);
    }
  },
  { flush: 'sync' },
);

// A stale select-all must not survive leaving live edit (the merged single
// block would greet the user on re-entry).
watch(plainLiveEnabled, () => {
  plainSelectAll.value = false;
  plainSelectAllPending = false;
});

watch(
  // renderDepsVersion: the blocks re-render when KaTeX / highlight.js land,
  // which puts mermaid / PlantUML fences back to source — process them again.
  () => [plainLiveEnabled.value, settings.theme, settings.mermaidStyle, settings.language, renderDepsVersion.value],
  () => {
    void processPlainLiveRenderedBlocks();
  },
  { flush: 'post' },
);

watch(
  plainText,
  () => {
    if (!plainLiveEnabled.value) return;
    // When typing inside a block, only the active block's live preview can
    // change — avoid running 5 full-document `querySelectorAll` sweeps on every keystroke!
    void processPlainLiveRenderedBlocks(plainActiveBlock.value);
  },
  { flush: 'post' },
);

watch(
  plainActiveBlock,
  (_nextIdx, oldIdx) => {
    // Only the block we just stepped OUT of transitioned from <textarea> back to
    // rendered HTML — scope DOM post-processing strictly to `oldIdx` instead of
    // walking thousands of unchanged blocks on every search jump!
    if (typeof oldIdx === 'number' && oldIdx >= 0) {
      void processPlainLiveRenderedBlocks(oldIdx);
    }
  },
  { flush: 'post' },
);

// v2.5: hot-toggle the slash-command extension when the user flips
// the setting. Only meaningful for markdown buffers — other languages
// never have the compartment in their bundle.
watch(
  () => settings.slashCommandsEnabled,
  () => {
    if (!view) return;
    if (props.tab.language !== 'markdown') return;
    view.dispatch({ effects: slashCompartment.reconfigure(slashExt()) });
  },
);

let gotoLineSeq = 0;
let gotoLineTimer: ReturnType<typeof setTimeout> | null = null;
function cancelGotoLineFollowup() {
  gotoLineSeq += 1;
  if (gotoLineTimer) {
    clearTimeout(gotoLineTimer);
    gotoLineTimer = null;
  }
}

function gotoLine(
  line: number,
  highlightQuery?: string,
  highlightOpts?: { regex?: boolean; caseSensitive?: boolean },
) {
  cancelGotoLineFollowup();
  cancelCmScrollRestore?.();
  cancelPlainScrollRestore?.();
  const q = (highlightQuery || '').trim();
  const regex = highlightOpts?.regex === true;
  const caseSensitive = highlightOpts?.caseSensitive === true;
  if (usePlainWindowsEditor) {
    const lineStart = plainLineStartOffset(line);
    if (q && !plainFindOpen.value) {
      plainExternalQuery.value = q;
      plainExternalRegex.value = regex;
      plainExternalCaseSensitive.value = caseSensitive;
      runPlainSearch();
      const ms = plainMatches.value;
      if (ms.length > 0) {
        const nl = plainText.value.indexOf('\n', lineStart);
        const lineEnd = nl < 0 ? plainText.value.length : nl;
        let idx = ms.findIndex((m) => m.start >= lineStart && m.start <= lineEnd);
        if (idx < 0) idx = ms.findIndex((m) => m.start >= lineStart);
        if (idx < 0) idx = 0;
        plainMatchIndex.value = idx;
        const m = ms[idx];
        selectPlainRange(m.start, m.end, true);
        return;
      }
    } else if (!plainFindOpen.value && plainExternalQuery.value) {
      plainExternalQuery.value = '';
      plainExternalRegex.value = false;
      plainExternalCaseSensitive.value = false;
      plainMatches.value = [];
      plainFindBoxes.value = [];
      syncPlainRenderedSearchMarks(false);
    }
    if (plainLiveEnabled.value) {
      plainSetCaret(lineStart);
      plainScrollToLine(line);
      return;
    }
    const el = plainEditor.value;
    if (!el) return;
    plainSetCaret(lineStart);
    plainScrollToLine(line);
    return;
  }
  if (!view) return;
  const safe = Math.max(1, Math.min(line, view.state.doc.lines));
  const lineObj = view.state.doc.line(safe);
  if (q && !searchPanelOpen(view.state)) {
    let matchFrom = lineObj.from;
    let matchTo = lineObj.from;
    if (regex) {
      // #879 — select the first regex match on (or after) the hit line.
      try {
        const re = new RegExp(q, caseSensitive ? 'gu' : 'giu');
        const m = re.exec(lineObj.text);
        if (m && m[0].length > 0) {
          matchFrom = lineObj.from + m.index;
          matchTo = matchFrom + m[0].length;
        }
      } catch {
        /* invalid regex: just land on the line */
      }
    } else {
      const hay = caseSensitive ? lineObj.text : lineObj.text.toLowerCase();
      const needle = caseSensitive ? q : q.toLowerCase();
      const hitIdx = hay.indexOf(needle);
      matchFrom = hitIdx >= 0 ? lineObj.from + hitIdx : lineObj.from;
      matchTo = hitIdx >= 0 ? Math.min(lineObj.to, matchFrom + q.length) : lineObj.from;
    }
    view.dispatch({
      selection: { anchor: matchFrom, head: matchTo },
      effects: [
        setExternalSearchQueryEffect.of(q),
        setExternalSearchOptionsEffect.of({ regex, caseSensitive }),
        EditorView.scrollIntoView(matchFrom, { y: 'center' }),
      ],
    });
    // #902 — Focus without browser scroll-jump, then re-center after any
    // unfolded block / async Mermaid diagram expands above the target line.
    focusCodeMirrorWithoutScroll(view);
    const seq = ++gotoLineSeq;
    const targetTabId = props.tab.id;
    const targetView = view;
    const targetPos = matchFrom;
    requestAnimationFrame(() => {
      if (seq !== gotoLineSeq || props.tab.id !== targetTabId || view !== targetView || targetPos > targetView.state.doc.length) return;
      targetView.dispatch({ effects: EditorView.scrollIntoView(targetPos, { y: 'center' }) });
    });
    gotoLineTimer = setTimeout(() => {
      gotoLineTimer = null;
      if (seq !== gotoLineSeq || props.tab.id !== targetTabId || view !== targetView || targetPos > targetView.state.doc.length) return;
      targetView.dispatch({ effects: EditorView.scrollIntoView(targetPos, { y: 'center' }) });
    }, 180);
    return;
  }
  view.dispatch({
    selection: { anchor: lineObj.from },
    effects: [
      ...(searchPanelOpen(view.state)
        ? []
        : [
            setExternalSearchQueryEffect.of(''),
            setExternalSearchOptionsEffect.of({ regex: false, caseSensitive: false }),
          ]),
      EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: 8 }),
    ],
  });
  focusCodeMirrorWithoutScroll(view);
  {
    const seq = ++gotoLineSeq;
    const targetTabId = props.tab.id;
    const targetView = view;
    const targetPos = lineObj.from;
    const alignToTop = () => {
      if (seq !== gotoLineSeq || props.tab.id !== targetTabId || view !== targetView || targetPos > targetView.state.doc.length) return;
      targetView.dispatch({ effects: EditorView.scrollIntoView(targetPos, { y: 'start', yMargin: 8 }) });
    };
    requestAnimationFrame(alignToTop);
    // #936 — Second settle pass after newly mounted live blocks/diagrams measure their height.
    gotoLineTimer = setTimeout(() => {
      gotoLineTimer = null;
      alignToTop();
    }, 180);
  }
}

/** Put the caret at a 1-based line and column (session restore), both
 *  clamped to the document, and bring it into view. */
function setCaret(line: number, col: number) {
  if (usePlainWindowsEditor) {
    const start = plainLineStartOffset(line);
    const lineText = plainText.value.slice(start).split('\n')[0] ?? '';
    plainSetCaret(start + Math.max(0, Math.min(col - 1, lineText.length)));
    plainScrollToLine(line);
    return;
  }
  if (!view) return;
  const safe = Math.max(1, Math.min(line, view.state.doc.lines));
  const lineObj = view.state.doc.line(safe);
  const pos = lineObj.from + Math.max(0, Math.min(col - 1, lineObj.length));
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'center' }),
  });
  view.focus();
}

async function insertImageFromPath(srcPath: string): Promise<void> {
  if (usePlainWindowsEditor) {
    // Was `plainInsertText(srcPath)`: a dropped image file landed as a bare
    // path instead of an image link.
    const text = await imageTextFromPath(srcPath, imagePasteOpts());
    if (text) plainInsertText(text);
    return;
  }
  if (!view) return;
  await cmInsertImageFromPath(view, srcPath, imagePasteOpts());
}

/** Insert a hand-drawn / shape drawing (PNG bytes from DrawingCanvas.vue):
 *  save it through the normal attachment pipeline, then insert its link. */
async function insertDrawing(bytes: Uint8Array): Promise<void> {
  if (!bytes || !bytes.length) return;
  const opts = imagePasteOpts();
  const link = await saveImageBytes(bytes, 'png', opts);
  if (!link) {
    opts.notify?.('error', 'toast.imageInsertFailed', { error: 'drawing' });
    return;
  }
  insertMarkdown(link);
}

/** Insert a markdown image link for a user-supplied URL (网络图片) at the
 *  cursor — no upload, no local copy. Used by the "Image from URL…" dialog. */
function insertImageUrl(url: string, alt = ''): void {
  const clean = (url || '').trim();
  if (!clean) return;
  if (usePlainWindowsEditor) {
    plainInsertText(markdownImage(clean, alt));
    return;
  }
  if (!view) return;
  insertMarkdown(markdownImage(clean, alt));
}

/**
 * Upload every *local* image referenced in the current document to the
 * configured image host and rewrite each link to the hosted URL. Skips links
 * that are already remote (http/https/data). Reports progress + a final count
 * via toasts. No-op (with a hint) when no uploader is configured.
 */
async function uploadLocalImages(): Promise<void> {
  if (!view && !usePlainWindowsEditor) return;
  const up0 = resolveUploader(settings as unknown as ImageUploadSettings, 'x.png');
  if (settings.imageUploader === 'none' || !up0) {
    toasts.info(t('toast.noUploaderConfigured'));
    return;
  }
  const doc = view ? view.state.doc.toString() : (plainText.value || props.tab.content || '');
  // Match markdown image links with a local (non-remote) src.
  const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const targets: { src: string }[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(doc))) {
    const src = m[1];
    if (/^(https?:|data:)/i.test(src)) continue;
    if (seen.has(src)) continue;
    seen.add(src);
    targets.push({ src });
  }
  if (targets.length === 0) {
    toasts.info(t('toast.noLocalImages'));
    return;
  }
  let done = 0;
  let uploaded = 0;
  for (const tgt of targets) {
    done++;
    toasts.info(t('toast.uploadingProgress', { done, total: targets.length }));
    try {
      const abs = await resolveLocalImageAbsPath(tgt.src);
      if (!abs) continue;
      const filename = abs.split(/[\\/]/).pop() || 'image.png';
      const resolved = resolveUploader(settings as unknown as ImageUploadSettings, filename);
      if (!resolved) break;
      const url = await uploadImage(resolved.cfg, abs);
      // Replace every occurrence of this exact src in the live doc.
      replaceAllImageSrc(tgt.src, url);
      uploaded++;
    } catch (err) {
      console.error('[Editor] uploadLocalImages failed for', tgt.src, err);
    }
  }
  if (uploaded > 0) toasts.success(t('toast.uploadedCount', { n: uploaded }));
  else toasts.error(t('toast.imageUploadFailedShort'));
}

/** Resolve a markdown image src (relative / imageRoot / absolute) to an
 *  absolute filesystem path for upload. */
async function resolveLocalImageAbsPath(src: string): Promise<string | null> {
  const { resolveImagePath } = await import('../lib/image-resolve');
  const sourceText = usePlainWindowsEditor ? (plainText.value || props.tab.content) : props.tab.content;
  const imageRoot = parseFrontMatterImageRoot(sourceText) ?? null;
  // resolveImagePath decodes the src exactly once itself; decoding here too
  // turned a file named `100%.png` (written as `100%25.png`) into garbage.
  const abs = resolveImagePath(src, imageRoot, props.tab.filePath);
  return abs || null;
}

/** Replace every `](oldSrc)` occurrence in the live doc with the new URL. */
function replaceAllImageSrc(oldSrc: string, newUrl: string): void {
  if (usePlainWindowsEditor && !view) {
    const doc = plainText.value || props.tab.content || '';
    const needle = `](${oldSrc})`;
    if (!doc.includes(needle)) return;
    const encoded = encodeImageDestination(newUrl);
    const updated = doc.split(needle).join(`](${encoded})`);
    if (updated !== doc) {
      recordPlainHistory();
      syncPlainEditorFromStore(updated, true);
      tabs.setContent(props.tab.id, updated);
    }
    return;
  }
  if (!view) return;
  const doc = view.state.doc.toString();
  const changes: { from: number; to: number; insert: string }[] = [];
  const needle = `](${oldSrc})`;
  let idx = doc.indexOf(needle);
  while (idx >= 0) {
    const from = idx + 2; // after `](`
    const to = idx + 2 + oldSrc.length;
    changes.push({ from, to, insert: encodeImageDestination(newUrl) });
    idx = doc.indexOf(needle, idx + needle.length);
  }
  if (changes.length) view.dispatch({ changes });
}

/** Minimal front-matter `imageRoot` reader (mirror of the paste helper). */
function parseFrontMatterImageRoot(source: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!fm) return undefined;
  const im = /^(?:imageRoot|image_root|typora-root-url)\s*:\s*(.+?)\s*$/m.exec(fm[1]);
  return im ? im[1].replace(/^["']|["']$/g, '').trim() || undefined : undefined;
}

/** Returns the 1-indexed line currently at the top of the visible viewport. */
function getViewLine(): number | null {
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) {
      const hostEl = plainLiveHost.value;
      const blocks = plainBlocks.value;
      if (hostEl && hostEl.scrollTop > 8 && blocks.length > 0) {
        const hostTop = hostEl.getBoundingClientRect().top;
        const blockNodes = hostEl.querySelectorAll<HTMLElement>('[data-plain-block-index]');
        for (const node of Array.from(blockNodes)) {
          const rect = node.getBoundingClientRect();
          if (rect.bottom > hostTop + 12) {
            const idx = Number(node.getAttribute('data-plain-block-index') || '0');
            const b = blocks[idx];
            if (b) {
              return b.startLine;
            }
          }
        }
      }
      const block = blocks[plainActiveBlock.value];
      if (!block) return 1;
      return block.startLine;
    }
    const el = plainEditor.value;
    if (!el) return null;
    const top = el.scrollTop;
    const tops = plainLineTops.value;
    if (tops) {
      // Largest line whose measured top is at/above the viewport top, plus
      // the fraction of that line already scrolled past — split-pane sync
      // interpolates on it so the panes stay level inside tall wrapped lines.
      // Matches the 8px top margin subtracted in `plainScrollToLine`.
      const y = Math.max(0, top > 0 ? top - plainPaddingTopPx(el) + 8 : 0);
      let lo = 0;
      let hi = tops.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (tops[mid] <= y) lo = mid;
        else hi = mid - 1;
      }
      const h = lo + 1 < tops.length ? tops[lo + 1] - tops[lo] : plainLineHeightPx();
      const frac = h > 0 ? Math.min(0.999, (y - tops[lo]) / h) : 0;
      return lo + 1 + Math.max(0, frac);
    }
    const line = Math.max(1, Math.floor((top > 0 ? top + 8 : 0) / plainLineHeightPx()) + 1);
    return line;
  }
  if (!view) return null;
  // Block heights are measured from the top of the document; scrollTop also
  // counts the content's top padding above it (56px in 5.0). Mixing the two
  // put the split panes that far apart. Matches the 8px yMargin in scrollToLine.
  const rawTop = view.scrollDOM.scrollTop;
  const top = rawTop > 0 ? rawTop - docTopInScroller(view) + 8 : 0;
  const block = view.lineBlockAtHeight(Math.max(0, top));
  const frac =
    block.height > 0 ? Math.max(0, Math.min(0.999, (top - block.top) / block.height)) : 0;
  return view.state.doc.lineAt(block.from).number + frac;
}

/**
 * Top of the given 1-indexed line in the editor's scrollTop coordinate space,
 * or null while metrics are unavailable. The split-pane sync interpolates
 * between two of these to keep the panes pixel-level, not just line-level.
 */
function lineTopY(line: number): number | null {
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) return null;
    const el = plainEditor.value;
    const tops = plainLineTops.value;
    if (!el || !tops) return null;
    const i = Math.max(0, Math.min(Math.floor(line) - 1, tops.length - 1));
    return plainPaddingTopPx(el) + tops[i];
  }
  if (!view) return null;
  const safe = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines));
  return view.lineBlockAt(view.state.doc.line(safe).from).top + docTopInScroller(view);
}

/** Where the document starts in the scroller's scrollTop space — the
 *  content's top padding. */
function docTopInScroller(v: EditorView): number {
  return v.documentTop - v.scrollDOM.getBoundingClientRect().top + v.scrollDOM.scrollTop;
}

/**
 * Scroll the given 1-indexed line to the top of the viewport (without moving
 * the cursor). Accepts fractional lines (12.5 = halfway down line 12) so the
 * split-pane sync can interpolate inside tall wrapped lines.
 */
function scrollToLine(line: number): void {
  cancelCmScrollRestore?.();
  if (usePlainWindowsEditor) {
    plainScrollToLine(line);
    return;
  }
  if (!view) return;
  const safe = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines));
  const frac = Math.max(0, Math.min(line - safe, 0.999));
  const lineObj = view.state.doc.line(safe);
  if (frac > 0.001) {
    const block = view.lineBlockAt(lineObj.from);
    const y = view.documentTop + block.top + frac * block.height;
    const scroller = view.scrollDOM.getBoundingClientRect();
    view.scrollDOM.scrollTop += y - scroller.top - 8;
    return;
  }
  view.dispatch({
    effects: EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: 8 }),
  });
}

/**
 * Insert markdown snippet at the current cursor. If `snippet` contains a
 * literal `$|$` marker, the cursor lands there after insert (marker stripped).
 * Otherwise the cursor is placed at the end of the inserted text.
 */
function insertMarkdown(snippet: string): void {
  if (usePlainWindowsEditor) {
    plainInsertText(snippet);
    return;
  }
  if (!view) return;
  const session = getActiveTableCellSession(view.dom);
  if (session && snippet.includes('\n')) {
    session.cancelCommit();
    const afterTable = Math.min(view.state.doc.length, session.to);
    view.dispatch({ selection: { anchor: afterTable } });
  }
  const parsed = parseInsertSnippet(snippet);
  const sel = view.state.selection.main;
  // Add a leading newline if not already at the start of a line, for block-level snippets.
  const needsLeadingBreak = snippet.startsWith('\n') && sel.from > 0 &&
    view.state.doc.sliceString(sel.from - 1, sel.from) !== '\n';
  const insertText = needsLeadingBreak ? '\n' + parsed.text : parsed.text;
  const base = sel.from + (needsLeadingBreak ? 1 : 0);
  const trimmed = insertText.replace(/^\n+/, '');
  if (
    settings.viewMode === 'liveEdit' &&
    settings.collapseBlockSource &&
    parseTable(trimmed.trim()) !== null
  ) {
    const leadingNewlines = insertText.length - trimmed.length;
    requestTableCellFocus(sel.from + leadingNewlines, HEADER_ROW, 0);
  }
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: insertText },
    selection: { anchor: base + parsed.anchor, head: base + parsed.head },
  });
  view.focus();
}

/**
 * #487 / #516 — Return the 1-indexed anchor line (the active caret line if it is
 * currently visible inside the editor viewport, otherwise the top visible line)
 * together with its visual Y offset in px relative to the scroll container's top.
 */
function getViewportAnchor(): { line: number; offsetTop: number } | null {
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) {
      const hostEl = plainLiveHost.value;
      const blocks = plainBlocks.value;
      if (hostEl && hostEl.clientHeight > 0 && blocks.length > 0) {
        const hostRect = hostEl.getBoundingClientRect();
        const idx = plainActiveBlock.value;
        const activeBlock = blocks[idx];
        const activeNode = hostEl.querySelector<HTMLElement>(`[data-plain-block-index="${idx}"]`);
        if (activeBlock && activeNode) {
          const blockRect = activeNode.getBoundingClientRect();
          const el = plainBlockEditors.value[idx];
          const subLines = el ? el.value.slice(0, el.selectionStart ?? 0).split('\n').length - 1 : 0;
          const caretOffsetTop = blockRect.top - hostRect.top + subLines * plainLineHeightPx();
          if (caretOffsetTop >= -4 && caretOffsetTop <= hostEl.clientHeight - 12) {
            return {
              line: activeBlock.startLine + (activeBlock.codeFence ? 1 : 0) + subLines,
              offsetTop: Math.max(0, Math.round(caretOffsetTop)),
            };
          }
        }
        const blockNodes = hostEl.querySelectorAll<HTMLElement>('[data-plain-block-index]');
        for (const node of Array.from(blockNodes)) {
          const rect = node.getBoundingClientRect();
          if (rect.bottom > hostRect.top + 12) {
            const bIdx = Number(node.getAttribute('data-plain-block-index') || '0');
            const b = blocks[bIdx];
            if (b) {
              return {
                line: b.startLine,
                offsetTop: Math.max(0, Math.round(rect.top - hostRect.top)),
              };
            }
          }
        }
      }
      const topLine = getViewLine();
      return topLine != null ? { line: topLine, offsetTop: 8 } : null;
    }
    const el = plainEditor.value;
    if (el && el.clientHeight > 0) {
      const caretLine = el.value.slice(0, el.selectionStart ?? 0).split('\n').length;
      const tops = plainLineTops.value;
      const lineTop =
        tops && caretLine >= 1 && caretLine <= tops.length
          ? plainPaddingTopPx(el) + tops[caretLine - 1]
          : plainPaddingTopPx(el) + (caretLine - 1) * plainLineHeightPx();
      const caretOffsetTop = lineTop - el.scrollTop;
      if (caretOffsetTop >= -4 && caretOffsetTop <= el.clientHeight - 12) {
        return { line: caretLine, offsetTop: Math.max(0, Math.round(caretOffsetTop)) };
      }
    }
    const topLine = getViewLine();
    return topLine != null ? { line: topLine, offsetTop: 8 } : null;
  }
  if (!view) return null;
  const scroller = view.scrollDOM;
  const scrollerRect = scroller.getBoundingClientRect();
  const clientHeight = scroller.clientHeight || scrollerRect.height;
  if (clientHeight > 0) {
    try {
      const head = view.state.selection.main.head;
      const caretLineObj = view.state.doc.lineAt(head);
      const caretBlock = view.lineBlockAt(head);
      // #864 — Prefer `coordsAtPos(head)` over `caretBlock.top` so long wrapped
      // paragraphs and multi-line raw HTML blocks (with `alwaysShowMarkers` on)
      // report the exact visual Y pixel of the caret rather than the top of a
      // 200px wrapped block.
      const coords = view.coordsAtPos(head);
      const caretVisualTop =
        coords != null
          ? coords.top - scrollerRect.top
          : view.documentTop + caretBlock.top - scrollerRect.top;
      if (caretVisualTop >= 4 && caretVisualTop <= clientHeight - 24) {
        return {
          line: caretLineObj.number,
          offsetTop: Math.max(0, Math.round(caretVisualTop)),
        };
      }
      // Caret was scrolled off-screen: anchor on the topmost visible line near
      // the upper reading zone with its actual visual offset.
      const probeDocY = scroller.scrollTop - view.documentTop + 20;
      const topBlock = view.lineBlockAtHeight(Math.max(0, probeDocY));
      const topLineNum = view.state.doc.lineAt(topBlock.from).number;
      const topVisualOffset = view.documentTop + topBlock.top - scrollerRect.top;
      return {
        line: topLineNum,
        offsetTop: Math.max(8, Math.min(Math.round(clientHeight * 0.35), Math.round(topVisualOffset))),
      };
    } catch {}
  }
  const topLine = getViewLine();
  return topLine != null ? { line: topLine, offsetTop: 8 } : null;
}

/**
 * #516 — Restore the exact saved editor viewport scroll + caret anchor for the
 * current tab after returning from Preview or Reading mode.
 */
function restoreSavedScroll(): void {
  const saved = tabCaretMemory.get(props.tab.id);
  if (usePlainWindowsEditor) {
    restorePlainScroll(saved);
    focusPlainEditor(true);
    return;
  }
  restoreCodeMirrorScroll(saved);
  focusFreshCodeMirror();
}

/**
 * #487 — Scroll the given 1-indexed line to a specific visual Y offset (`offsetTop` px)
 * from the top of the editor viewport.
 */
function scrollToLineAtOffset(line: number, offsetTop = 8): void {
  cancelCmScrollRestore?.();
  const safeOffset = Math.max(0, offsetTop);
  if (usePlainWindowsEditor) {
    if (plainLiveEnabled.value) {
      const hostEl = plainLiveHost.value;
      if (!hostEl) return;
      const offset = plainLineStartOffset(Math.floor(line));
      const blocks = plainBlocks.value;
      const idx = blocks.findIndex((b) => offset >= b.start && offset <= b.end);
      const targetIdx = idx >= 0 ? idx : Math.max(0, blocks.length - 1);
      const blockEl = hostEl.querySelector<HTMLElement>(`[data-plain-block-index="${targetIdx}"]`);
      if (blockEl) {
        const hostRect = hostEl.getBoundingClientRect();
        const blockRect = blockEl.getBoundingClientRect();
        hostEl.scrollTop = Math.max(0, hostEl.scrollTop + (blockRect.top - hostRect.top) - safeOffset);
      }
      return;
    }
    const el = plainEditor.value;
    if (!el) return;
    const safeLine = Math.max(1, Math.floor(line));
    const frac = Math.max(0, Math.min(line - safeLine, 0.999));
    const tops = plainLineTops.value;
    if (tops && safeLine <= tops.length) {
      const i = safeLine - 1;
      const h = i + 1 < tops.length ? tops[i + 1] - tops[i] : plainLineHeightPx();
      el.scrollTop = Math.max(0, plainPaddingTopPx(el) + tops[i] + frac * h - safeOffset);
    } else {
      el.scrollTop = Math.max(0, (safeLine - 1 + frac) * plainLineHeightPx() - safeOffset);
    }
    syncPlainLiveScroll();
    return;
  }
  if (!view) return;
  const safe = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines));
  const frac = Math.max(0, Math.min(line - safe, 0.999));
  const lineObj = view.state.doc.line(safe);
  const block = view.lineBlockAt(lineObj.from);
  const y = view.documentTop + block.top + frac * block.height;
  const scroller = view.scrollDOM.getBoundingClientRect();
  view.scrollDOM.scrollTop = Math.max(0, view.scrollDOM.scrollTop + (y - scroller.top) - safeOffset);
}

/** #377 — Resolve 1-indexed document line under viewport coordinates (x, y). */
function lineAtCoords(x: number, y: number): number | null {
  if (!view) return null;
  const pos = view.posAtCoords({ x, y }, false);
  if (pos == null) return null;
  return view.state.doc.lineAt(pos).number;
}

/** #377 — Compute visual band `{ top, height }` relative to the editor host for a 1-indexed line range. */
function lineBandRect(fromLine: number, toLine = fromLine): { top: number; height: number } | null {
  if (!view || !host.value) return null;
  const maxLine = view.state.doc.lines;
  if (maxLine < 1) return null;
  const l1 = Math.max(1, Math.min(Math.floor(fromLine), maxLine));
  const l2 = Math.max(l1, Math.min(Math.floor(toLine), maxLine));
  const b1 = view.lineBlockAt(view.state.doc.line(l1).from);
  const b2 = view.lineBlockAt(view.state.doc.line(l2).from);
  const hostRect = host.value.getBoundingClientRect();
  const top = view.documentTop + b1.top - hostRect.top;
  const height = Math.max(b1.height, b2.top + b2.height - b1.top);
  if (top + height < 0 || top > hostRect.height) return null;
  return { top, height };
}

interface ApplyAiEditPayload {
  snippet: string;
  mode?: 'insert' | 'replace-selection' | 'replace-range' | 'replace-all' | 'append';
  replaceFrom?: number;
  replaceTo?: number;
}

function applyAiEdit(payload: ApplyAiEditPayload): void {
  const mode = payload.mode || 'insert';
  const cleanText = payload.snippet ?? '';
  if (mode === 'insert') {
    insertMarkdown(cleanText);
    return;
  }
  if (usePlainWindowsEditor) {
    const doc = plainLiveEnabled.value ? plainText.value : (plainEditor.value?.value ?? props.tab.content ?? '');
    let from = doc.length;
    let to = doc.length;
    if (mode === 'replace-all') {
      from = 0;
      to = doc.length;
    } else if (mode === 'append') {
      const sep = doc.length > 0 && !doc.endsWith('\n') ? '\n\n' : doc.endsWith('\n\n') ? '' : '\n';
      const next = doc + sep + cleanText;
      if (plainLiveEnabled.value) applyPlainFullEdit(next, next.length);
      else applyPlainContent(next, next.length);
      return;
    } else if (
      typeof payload.replaceFrom === 'number' &&
      typeof payload.replaceTo === 'number' &&
      payload.replaceTo >= payload.replaceFrom
    ) {
      from = Math.max(0, Math.min(payload.replaceFrom, doc.length));
      to = Math.max(from, Math.min(payload.replaceTo, doc.length));
    } else if (agentPanelStore.lastEditorSelection?.tabId === props.tab.id) {
      from = Math.max(0, Math.min(agentPanelStore.lastEditorSelection.from, doc.length));
      to = Math.max(from, Math.min(agentPanelStore.lastEditorSelection.to, doc.length));
    }
    const next = doc.slice(0, from) + cleanText + doc.slice(to);
    const caret = from + cleanText.length;
    if (plainLiveEnabled.value) applyPlainFullEdit(next, caret);
    else applyPlainContent(next, caret);
    return;
  }
  if (!view) return;
  const docLen = view.state.doc.length;
  if (mode === 'replace-all') {
    view.dispatch({
      changes: { from: 0, to: docLen, insert: cleanText },
      selection: { anchor: cleanText.length },
    });
    view.focus();
    return;
  }
  if (mode === 'append') {
    const docStr = view.state.doc.toString();
    const sep = docLen > 0 && !docStr.endsWith('\n') ? '\n\n' : docStr.endsWith('\n\n') ? '' : '\n';
    const ins = sep + cleanText;
    view.dispatch({
      changes: { from: docLen, to: docLen, insert: ins },
      selection: { anchor: docLen + ins.length },
    });
    view.focus();
    return;
  }
  let from = view.state.selection.main.from;
  let to = view.state.selection.main.to;
  if (
    typeof payload.replaceFrom === 'number' &&
    typeof payload.replaceTo === 'number' &&
    payload.replaceTo >= payload.replaceFrom
  ) {
    from = Math.max(0, Math.min(payload.replaceFrom, docLen));
    to = Math.max(from, Math.min(payload.replaceTo, docLen));
  } else if (from === to && agentPanelStore.lastEditorSelection?.tabId === props.tab.id) {
    from = Math.max(0, Math.min(agentPanelStore.lastEditorSelection.from, docLen));
    to = Math.max(from, Math.min(agentPanelStore.lastEditorSelection.to, docLen));
  }
  view.dispatch({
    changes: { from, to, insert: cleanText },
    selection: { anchor: from + cleanText.length },
  });
  view.focus();
}

// #851 — Left-margin floating paragraph / heading block indicator (`H1`..`H6`, `¶`, …)
// and one-click block-type switcher menu.
const hoveredBlockBadge = ref<{
  line: number;
  kind: DetectedBlockKind;
  badge: string;
  isHeading: boolean;
  left: number;
  top: number;
} | null>(null);
const blockMenuState = ref<{
  open: boolean;
  x: number;
  y: number;
  line: number;
  kind: DetectedBlockKind;
}>({ open: false, x: 0, y: 0, line: 1, kind: 'paragraph' });

function isCmPosInNonProseNode(pos: number): boolean {
  if (!view) return false;
  let node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(view.state).resolveInner(pos, 1);
  while (node) {
    const n = node.name;
    if (
      n === 'FencedCode' ||
      n === 'CodeBlock' ||
      n === 'CodeText' ||
      n === 'Frontmatter' ||
      n === 'FrontmatterMark' ||
      n === 'Table' ||
      n === 'HTMLBlock'
    ) {
      return true;
    }
    node = node.parent;
  }
  return false;
}

function effectiveCssZoom(): number {
  const z = Number(settings.globalZoom);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

let lastEditorPointerType = '';

function onEditorHostPointerDown(e: PointerEvent) {
  markEditorFocused();
  lastEditorPointerType = e.pointerType || '';
  if (lastEditorPointerType === 'touch' || lastEditorPointerType === 'pen') {
    clearHoveredBlockBadge();
  }
}

function onEditorHostPointerMove(e: PointerEvent) {
  if (e.pointerType === 'mouse') lastEditorPointerType = 'mouse';
}

function clearHoveredBlockBadge() {
  hoveredBlockBadge.value = null;
  blockMenuState.value.open = false;
}

function canShowHoverBlockBadge(e?: MouseEvent): boolean {
  const supportsFineHover =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(any-hover: hover) and (any-pointer: fine)').matches
      : false;
  const firesTouchEvents =
    lastEditorPointerType === 'touch' ||
    Boolean(
      (e as { sourceCapabilities?: { firesTouchEvents?: boolean } } | undefined)
        ?.sourceCapabilities?.firesTouchEvents,
    );
  return shouldAllowHoverBlockBadge({
    supportsFineHover,
    firesTouchEvents,
    isPhoneNotEditor: isNarrowViewport() && phone.view !== 'editor',
  });
}

// #997 — Clear the teleported floating block badge whenever leaving the phone
// editor screen (which uses v-show and never unmounts Editor.vue), switching
// tabs, or changing editor view mode.
watch(
  [() => phone.view, () => props.tab.id, () => activeEditorViewMode.value],
  () => {
    clearHoveredBlockBadge();
  },
);

function onCmBlockBadgeMouseMove(e: MouseEvent) {
  if (!canShowHoverBlockBadge(e)) {
    clearHoveredBlockBadge();
    return;
  }
  if (blockMenuState.value.open) return;
  if (props.tab.language !== 'markdown' || activeEditorViewMode.value === 'edit' || !view || !host.value) {
    hoveredBlockBadge.value = null;
    return;
  }
  if (e.buttons !== 0) {
    hoveredBlockBadge.value = null;
    return;
  }
  const hostRect = host.value.getBoundingClientRect();
  const contentRect = view.contentDOM.getBoundingClientRect();
  if (e.clientY < hostRect.top + 6 || e.clientY > hostRect.bottom - 8) {
    hoveredBlockBadge.value = null;
    return;
  }
  const probeX = Math.max(contentRect.left + 38, Math.min(e.clientX, contentRect.right - 20));
  const pos = view.posAtCoords({ x: probeX, y: e.clientY }, false);
  if (pos == null) {
    hoveredBlockBadge.value = null;
    return;
  }
  const lineObj = view.state.doc.lineAt(pos);
  if (isCmPosInNonProseNode(lineObj.from) || /^\s*(`{3,}|~{3,})/.test(lineObj.text)) {
    hoveredBlockBadge.value = null;
    return;
  }
  const info = classifyProseLineText(lineObj.text, lineObj.number, lineObj.from, lineObj.to);
  if (info.kind === 'table' || info.kind === 'code') {
    hoveredBlockBadge.value = null;
    return;
  }
  const block = view.lineBlockAt(lineObj.from);
  const z = effectiveCssZoom();
  const rawTop = view.documentTop + block.top + 3;
  if (rawTop < hostRect.top + 2 || rawTop > hostRect.bottom - 22) {
    hoveredBlockBadge.value = null;
    return;
  }
  const rawLeft = Math.max(hostRect.left + 3, contentRect.left + 4);
  hoveredBlockBadge.value = {
    line: info.line,
    kind: info.kind,
    badge: info.badge,
    isHeading: info.isHeading,
    left: Math.round(rawLeft / z),
    top: Math.round(rawTop / z),
  };
}

function onPlainBlockBadgeMouseMove(e: MouseEvent) {
  if (!canShowHoverBlockBadge(e)) {
    clearHoveredBlockBadge();
    return;
  }
  if (blockMenuState.value.open) return;
  if (props.tab.language !== 'markdown' || !plainLiveEnabled.value || !plainHostEl.value || !plainLiveHost.value) {
    hoveredBlockBadge.value = null;
    return;
  }
  if (e.buttons !== 0) {
    hoveredBlockBadge.value = null;
    return;
  }
  const hostRect = plainHostEl.value.getBoundingClientRect();
  if (e.clientY < hostRect.top + 6 || e.clientY > hostRect.bottom - 8) {
    hoveredBlockBadge.value = null;
    return;
  }
  const bIdx = plainBlockIndexAtY(e.clientY);
  const b = plainBlocks.value[bIdx];
  if (!b || b.isCodeFence || b.isTableBlock) {
    hoveredBlockBadge.value = null;
    return;
  }
  const blockEl = plainLiveHost.value.querySelector<HTMLElement>(`[data-plain-block-index="${bIdx}"]`);
  if (!blockEl) {
    hoveredBlockBadge.value = null;
    return;
  }
  const r = blockEl.getBoundingClientRect();
  const rawTop = r.top + 3;
  if (rawTop < hostRect.top + 2 || rawTop > hostRect.bottom - 22) {
    hoveredBlockBadge.value = null;
    return;
  }
  const firstLine = (b.text || '').split(/\r?\n/)[0] || '';
  const info = classifyProseLineText(firstLine, b.startLine, 0, firstLine.length);
  if (info.kind === 'table' || info.kind === 'code') {
    hoveredBlockBadge.value = null;
    return;
  }
  const z = effectiveCssZoom();
  const offsetLeft = settings.showLineNumbers ? 78 : b.headingLevel ? 42 : 30;
  const rawLeft = Math.max(hostRect.left + 4, r.left - offsetLeft);
  hoveredBlockBadge.value = {
    line: info.line,
    kind: info.kind,
    badge: info.badge,
    isHeading: info.isHeading,
    left: Math.round(rawLeft / z),
    top: Math.round(rawTop / z),
  };
}

function onBlockBadgeMouseLeave(e?: MouseEvent) {
  if (blockMenuState.value.open) return;
  const rel = (e?.relatedTarget as HTMLElement | null) ?? null;
  if (rel?.closest?.('.editor-block-badge, .block-type-menu')) return;
  hoveredBlockBadge.value = null;
}

function onBadgeSelfMouseLeave(e: MouseEvent) {
  if (blockMenuState.value.open) return;
  const rel = (e.relatedTarget as HTMLElement | null) ?? null;
  const activeHost = usePlainWindowsEditor ? plainHostEl.value : host.value;
  if (rel && activeHost && activeHost.contains(rel)) return;
  if (rel?.closest?.('.block-type-menu')) return;
  hoveredBlockBadge.value = null;
}

function openBlockTypeMenu() {
  const b = hoveredBlockBadge.value;
  if (!b) return;
  blockMenuState.value = {
    open: !blockMenuState.value.open,
    x: b.left,
    y: b.top + 24,
    line: b.line,
    kind: b.kind,
  };
}

function onSelectBlockConvert(target: BlockConvertTarget) {
  const targetLine = blockMenuState.value.line;
  blockMenuState.value.open = false;
  hoveredBlockBadge.value = null;
  if (usePlainWindowsEditor) {
    const doc = plainText.value || '';
    const edit = convertLineBlockType(doc, targetLine, target);
    if (!edit) return;
    const next = doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
    applyPlainFullEdit(next, edit.cursorOffset);
    return;
  }
  if (!view) return;
  const doc = view.state.doc.toString();
  const edit = convertLineBlockType(doc, targetLine, target);
  if (!edit) return;
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: { anchor: Math.min(edit.cursorOffset, doc.length - (edit.to - edit.from) + edit.insert.length) },
  });
  view.focus();
}

// #888 — Editor bridge for script snippets (PaneContent forwards
// `solomd:script-editor-call` requests here).
function scriptApi(method: string, args?: unknown): unknown {
  if (!isPrimaryActiveEditor()) throw new Error('Editor is not active');
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const clamp = (v: unknown, min: number, max: number, fallback = min): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
  };
  if (usePlainWindowsEditor) {
    const doc = plainLiveEnabled.value
      ? plainText.value || ''
      : (plainEditor.value?.value ?? plainText.value ?? props.tab.content ?? '');
    const sel = plainAbsoluteSelection() ?? { from: 0, to: 0 };
    if (method === 'getState') return buildScriptEditorSnapshot(doc, sel.from, sel.to);
    if (method === 'insertAtCursor') {
      const text = String(a.text ?? '');
      const pos = clamp(sel.to, 0, doc.length);
      replaceDocRange(pos, pos, text, pos + text.length);
      return true;
    }
    if (method === 'replaceSelection') {
      const text = String(a.text ?? '');
      replaceDocRange(sel.from, sel.to, text, sel.from + text.length);
      return true;
    }
    if (method === 'replaceRange') {
      const text = String(a.text ?? '');
      const from = clamp(a.from, 0, doc.length);
      const to = clamp(a.to, from, doc.length);
      replaceDocRange(from, to, text, from + text.length);
      return true;
    }
    if (method === 'replaceAll') {
      const text = String(a.text ?? '');
      replaceDocRange(0, doc.length, text, text.length);
      return true;
    }
    if (method === 'selectRange') {
      const from = clamp(a.from, 0, doc.length);
      const to = a.to == null ? from : clamp(a.to, from, doc.length);
      selectPlainRange(from, to, true);
      return true;
    }
    if (method === 'selectLine') {
      const lineNum = a.line == null ? lineInfoAtPos(doc, sel.to).line : Number(a.line);
      const info = lineInfoByNumber(doc, Number.isFinite(lineNum) ? lineNum : 1);
      selectPlainRange(info.from, info.to, true);
      return true;
    }
    if (method === 'selectParagraph') {
      const p = paragraphRangeAtPos(doc, sel.to);
      selectPlainRange(p.from, p.to, true);
      return true;
    }
    if (method === 'setCursor') {
      const pos = clamp(a.pos, 0, doc.length);
      selectPlainRange(pos, pos, true);
      return true;
    }
    if (method === 'focus') {
      markEditorFocused();
      const target = plainLiveEnabled.value
        ? (plainBlockEditors.value[plainActiveBlock.value] ?? null)
        : plainEditor.value;
      if (target) {
        target.focus({ preventScroll: true });
        return true;
      }
      focusPlainEditor(true);
      return false;
    }
    throw new Error(`Unknown editor method: ${method}`);
  }
  if (!view) throw new Error('Editor is not available');
  const v = view;
  if (method === 'getState') {
    const sel = v.state.selection.main;
    return buildScriptEditorSnapshot(v.state.doc.toString(), sel.anchor, sel.head);
  }
  if (method === 'insertAtCursor') {
    const text = String(a.text ?? '');
    const pos = v.state.selection.main.head;
    v.dispatch({
      changes: { from: pos, to: pos, insert: text },
      selection: { anchor: pos + text.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    v.focus();
    return true;
  }
  if (method === 'replaceSelection') {
    const text = String(a.text ?? '');
    const sel = v.state.selection.main;
    v.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    v.focus();
    return true;
  }
  if (method === 'replaceRange') {
    const text = String(a.text ?? '');
    const len = v.state.doc.length;
    const from = clamp(a.from, 0, len);
    const to = clamp(a.to, from, len);
    v.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    v.focus();
    return true;
  }
  if (method === 'replaceAll') {
    const text = String(a.text ?? '');
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: 'input',
    });
    v.focus();
    return true;
  }
  if (method === 'selectRange') {
    const len = v.state.doc.length;
    const from = clamp(a.from, 0, len);
    const to = a.to == null ? from : clamp(a.to, from, len);
    v.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true, userEvent: 'select' });
    v.focus();
    return true;
  }
  if (method === 'selectLine') {
    const doc = v.state.doc;
    const lineNum = a.line == null ? doc.lineAt(v.state.selection.main.head).number : clamp(a.line, 1, doc.lines);
    const line = doc.line(lineNum);
    v.dispatch({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true, userEvent: 'select' });
    v.focus();
    return true;
  }
  if (method === 'selectParagraph') {
    const sel = v.state.selection.main;
    const p = buildScriptEditorSnapshot(v.state.doc.toString(), sel.anchor, sel.head).paragraph;
    v.dispatch({ selection: { anchor: p.from, head: p.to }, scrollIntoView: true, userEvent: 'select' });
    v.focus();
    return true;
  }
  if (method === 'setCursor') {
    const len = v.state.doc.length;
    const pos = clamp(a.pos, 0, len);
    v.dispatch({ selection: { anchor: pos, head: pos }, scrollIntoView: true, userEvent: 'select' });
    v.focus();
    return true;
  }
  if (method === 'focus') {
    markEditorFocused();
    focusCodeMirrorWithoutScroll(v);
    return true;
  }
  throw new Error(`Unknown editor method: ${method}`);
}

defineExpose({ gotoLine, setCaret, insertImageFromPath, insertDrawing, insertImageUrl, uploadLocalImages, getViewLine, getViewportAnchor, restoreSavedScroll, scrollToLine, scrollToLineAtOffset, lineTopY, lineAtCoords, lineBandRect, insertMarkdown, applyAiEdit, scriptApi, openFind, stepFind, applyFold, openTableAtCursor, openFormulaAtCursor });

const cls = computed(() => ({
  'cm-host': true,
  'cm-host--dark': themeFamily(settings.theme) === 'dark',
  // #109 — constrain the editing column to a centered readable width.
  // 5.0 §5 — the column follows "fit to window width" when that is on.
  'cm-host--limit-width': settings.limitEditorWidth && !settings.previewFitWidth,
  // #211 — soft-wrap fenced code in the LIVE-rendered blocks too. Only
  // Preview.vue carried `cb-wrap-on` before, so the code-block-wrap setting
  // silently did nothing in Live Edit (CodeMirror live blocks + the Windows
  // plain block editor both render through this host). Same class name +
  // CSS as the preview so behaviour matches across modes.
  'cb-wrap-on': settings.codeBlockWrap,
  'cb-numbered-on': settings.codeBlockLineNumbers,
  // #737 — Collapse inactive blank lines in Live Edit for WYSIWYG parity with Preview.
  'cm-collapse-blank-lines': settings.hideBlankLinesInLiveEdit,
}));
</script>

<template>
  <div
    v-if="!usePlainWindowsEditor"
    :class="cls"
    ref="host"
    @focusin="markEditorFocused"
    @pointerdown="onEditorHostPointerDown"
    @pointermove.passive="onEditorHostPointerMove"
    @mousemove="onCmBlockBadgeMouseMove"
    @mouseleave="onBlockBadgeMouseLeave"
    @wheel="onBlockBadgeMouseLeave"
    @mousedown.capture="onEditorMouseDownCapture"
    @contextmenu="onEditorContextMenu"
  ></div>
  <div
    v-else
    ref="plainHostEl"
    class="plain-host"
    @focusin="markEditorFocused"
    @pointerdown="onEditorHostPointerDown"
    @pointermove.passive="onEditorHostPointerMove"
    @mousemove="onPlainBlockBadgeMouseMove"
    @mouseleave="onBlockBadgeMouseLeave"
    @wheel="onBlockBadgeMouseLeave"
    @scroll.capture="clearHoveredBlockBadge"
    @mousedown.capture="onEditorMouseDownCapture"
    @contextmenu="onEditorContextMenu"
  >
    <div
      v-if="plainLiveEnabled"
      ref="plainLiveHost"
      :class="[
        cls,
        'plain-block-editor',
        {
          'plain-block-editor--cb-numbers': settings.codeBlockLineNumbers,
          'plain-block-editor--line-numbers': settings.showLineNumbers,
          'plain-block-editor--focus': plainFocusMode,
          'plain-block-editor--hl-line': settings.highlightCurrentLine,
        },
      ]"
      :style="plainEditorStyle"
      @mousedown="onPlainLiveHostMouseDown"
    >
      <div
        v-for="(block, index) in plainBlocks"
        v-memo="[
          block,
          index === plainActiveBlock,
          index === plainActiveBlock ? plainComposing : false,
          plainBlockHidden(block, index),
          plainHeadingFolded(block),
          index === plainActiveBlock ? plainFindBoxes : null,
          settings.showLineNumbers,
          settings.wordWrap,
          settings.codeBlockWrap,
          props.spellCheck,
          plainSolidCaretOn,
        ]"
        v-show="!plainBlockHidden(block, index)"
        :key="block.id"
        :data-plain-block-index="index"
        class="plain-block"
        :class="[
          {
            'plain-block--active': index === plainActiveBlock,
            'plain-block--heading': !!plainHeadingFor(block),
            'plain-block--table': !!block.isTableBlock,
            'plain-block--mermaid': !!block.isMermaid,
            'plain-block--code': !!block.isCodeFence,
            'plain-block--code-live': index === plainActiveBlock && !block.sourceCollapsed && !!block.codeFence,
          },
          block.headingLevel ? `plain-block--h${block.headingLevel}` : '',
        ]"
        @click="(event) => activatePlainBlockFromClick(index, event)"
      >
        <div
          v-if="settings.showLineNumbers"
          class="plain-block__lineno"
          aria-hidden="true"
        >
          <template v-if="index === plainActiveBlock && !block.sourceCollapsed && block.codeFence">
            <span
              v-for="n in block.codeFence.body.split('\n').length"
              :key="n"
              class="plain-block__lineno-item"
            >{{ block.startLine + n }}</span>
          </template>
          <template v-else-if="index === plainActiveBlock && !block.sourceCollapsed && block.lineCount > 1">
            <span
              v-for="n in block.lineCount"
              :key="n"
              class="plain-block__lineno-item"
            >{{ block.startLine + n - 1 }}</span>
          </template>
          <span v-else class="plain-block__lineno-item">{{ block.startLine }}</span>
        </div>
        <button
          v-if="plainHeadingFor(block)"
          class="plain-fold-toggle"
          :class="{ 'plain-fold-toggle--folded': plainHeadingFolded(block) }"
          :title="plainHeadingFolded(block) ? t('fold.expand') : t('fold.collapse')"
          :aria-expanded="!plainHeadingFolded(block)"
          @click.stop="togglePlainFold(block)"
        >{{ plainHeadingFolded(block) ? '›' : '⌄' }}</button>
        <span
          v-if="plainHeadingFolded(block)"
          class="plain-fold-count"
          @click.stop="togglePlainFold(block)"
        >{{ t('fold.placeholder', { lines: plainHiddenLineCount(block) }) }}</span>
        <button
          v-if="(block.isTableBlock || block.isMermaid) && !settings.hideActiveLineMarkers"
          type="button"
          class="plain-block-source-btn"
          :class="{ 'is-expanded': !block.sourceCollapsed }"
          :title="block.sourceCollapsed ? '展开源码' : '折叠源码'"
          @mousedown.stop.prevent
          @click.stop="togglePlainBlockSourceFold(block, index)"
        >{{ block.sourceCollapsed ? '</> 源码' : '− 折叠源码' }}</button>
        <div
          v-if="block.isImageBlock && index !== plainActiveBlock && !settings.hideActiveLineMarkers"
          class="plain-block__image-source"
        >{{ block.text }}</div>
        <textarea
          v-if="index === plainActiveBlock && !block.sourceCollapsed"
          rows="1"
          :ref="(el) => setPlainBlockEditor(index, el as HTMLTextAreaElement | null)"
          class="plain-block__textarea"
          :class="{
            'plain-textarea--wrap': block.codeFence ? (settings.codeBlockWrap || settings.wordWrap) : settings.wordWrap,
            'plain-textarea--solid-caret': plainSolidCaretOn,
            // #698 + IME: while an input-method composition is in flight the
            // text exists only inside the <textarea> — it must stay visible.
            'plain-block__textarea--pure': !block.codeFence && plainPureMirror && !plainComposing,
            // #774 — Typora-style live syntax-highlighted code block: transparent
            // textarea glyphs over the synchronized hljs mirror below (falls back
            // to visible textarea glyphs during CJK IME composition).
            'plain-block__textarea--code-live': !!block.codeFence && !plainComposing,
          }"
          :spellcheck="block.codeFence ? false : props.spellCheck"
          :wrap="(block.codeFence ? (settings.codeBlockWrap || settings.wordWrap) : settings.wordWrap) ? 'soft' : 'off'"
          @keydown="(event) => handlePlainBlockKeydown(index, event)"
          @copy="handlePlainCopy"
          @paste="handlePlainPaste"
          @input="(event) => handlePlainBlockInput(index, event)"
          @scroll="(event) => { if (block.codeFence) syncPlainCodeMirrorScroll(index, event); }"
          @compositionstart="handlePlainBlockCompositionStart"
          @compositionend="(event) => handlePlainBlockCompositionEnd(index, event)"
          @click.stop
          @blur="handlePlainBlur"
          @keyup="emitPlainCursorAndSelection"
          @mouseup="onPlainTextareaMouseUp"
          @select="emitPlainCursorAndSelection"
          @focus="emitPlainCursorAndSelection"
        ></textarea>
        <!-- #774 — Live highlight.js backdrop + bottom-right language selector for
             active closed fenced code blocks in Windows Live Edit mode. -->
        <pre
          v-if="index === plainActiveBlock && !block.sourceCollapsed && block.codeFence"
          class="plain-block__code-mirror"
          :class="{
            'plain-block__code-mirror--wrap': settings.codeBlockWrap || settings.wordWrap,
            'plain-block__code-mirror--composing': plainComposing,
          }"
          aria-hidden="true"
        ><code class="hljs" v-html="block.codeMirrorHtml"></code></pre>
        <input
          v-if="index === plainActiveBlock && !block.sourceCollapsed && block.codeFence"
          type="text"
          class="plain-code-lang-input"
          :value="block.codeFence.lang"
          placeholder="plain text"
          spellcheck="false"
          autocomplete="off"
          :aria-label="t('toolbar.codeBlock')"
          @mousedown.stop
          @click.stop
          @input="(event) => updatePlainCodeFenceLang(index, (event.target as HTMLInputElement).value)"
          @keydown.enter.prevent="plainBlockEditors[index]?.focus()"
          @keydown.escape.prevent="plainBlockEditors[index]?.focus()"
        />
        <!-- #698 — in pure WYSIWYG the active block keeps its render too: a
             same-metrics mirror (marker spans hidden) stacked under the
             transparent textarea, so editing/selecting shows content only. -->
        <div
          v-if="index !== plainActiveBlock || block.isTableBlock || block.isMermaid || block.isImageBlock || (plainPureMirror && !block.sourceCollapsed && !block.codeFence)"
          class="plain-block__render"
          :class="{
            'plain-block__render--table': block.isTable,
            'plain-block__render--mermaid-below': index === plainActiveBlock && !block.sourceCollapsed && (block.isMermaid || block.isTableBlock),
            'plain-block__render--image-below': block.isImageBlock && index === plainActiveBlock,
            'plain-block__render--pure': index === plainActiveBlock && plainPureMirror && !block.sourceCollapsed && !block.codeFence,
            'plain-block__render--pure-nowrap': index === plainActiveBlock && plainPureMirror && !block.sourceCollapsed && !block.codeFence && !settings.wordWrap,
          }"
          :data-table-block-index="block.isTable ? index : undefined"
          :aria-hidden="index === plainActiveBlock && plainPureMirror && !block.sourceCollapsed && !block.codeFence ? 'true' : undefined"
          v-html="index === plainActiveBlock && plainPureMirror && !block.sourceCollapsed && !block.codeFence ? block.mirrorHtml : block.html"
        ></div>
        <!-- #330 — the current find match, drawn: the textarea paints no
             selection while the find box has focus. Positioned inside its
             own block, so it moves with the text when anything above
             re-renders to a different height (the browser's scroll anchoring
             keeps the text still on screen, and a highlight placed in the
             scroll container's coordinates would be left behind). -->
        <template v-if="index === plainActiveBlock">
          <div
            v-for="(r, i) in plainFindBoxes"
            :key="'find-' + i"
            class="plain-find-hl"
            :class="{ 'plain-find-hl--other': r.current === false }"
            aria-hidden="true"
            :style="{ top: r.top + 'px', left: r.left + 'px', width: r.width + 'px', height: r.height + 'px' }"
          ></div>
        </template>
      </div>
      <div
        v-if="plainCaretBox"
        class="plain-caret"
        aria-hidden="true"
        :style="{
          top: plainCaretBox.top + 'px',
          left: plainCaretBox.left + 'px',
          height: plainCaretBox.height + 'px',
        }"
      ></div>
    </div>
    <div v-else :class="[cls, 'plain-source']" :style="plainEditorStyle">
      <div
        v-if="plainGutterEnabled"
        class="plain-gutter"
        aria-hidden="true"
        :style="{ width: `calc(${plainGutterWidth} + 20px)` }"
      >
        <div class="plain-gutter__inner" :style="{ transform: `translateY(${-plainScrollTop}px)` }">
          <div
            v-for="(h, i) in plainLineHeights"
            :key="i"
            class="plain-gutter__num"
            :style="{ height: h + 'px' }"
          >{{ i + 1 }}</div>
        </div>
      </div>
      <textarea
        ref="plainEditor"
        class="plain-editor"
        :class="{
          'plain-textarea--wrap': settings.wordWrap,
          'plain-textarea--solid-caret': plainSolidCaretOn,
        }"
        :spellcheck="props.spellCheck"
        :wrap="settings.wordWrap ? 'soft' : 'off'"
        @keydown="handlePlainEditorKeydown"
        @copy="handlePlainCopy"
        @paste="handlePlainPaste"
        @input="handlePlainInput"
        @compositionstart="handlePlainBlockCompositionStart"
        @compositionend="handlePlainEditorCompositionEnd"
        @scroll="onPlainScroll"
        @mousedown="$event.button === 0 && clearStrayDocumentSelection($event.currentTarget as HTMLElement)"
        @blur="handlePlainBlur"
        @keyup="emitPlainCursorAndSelection"
        @mouseup="onPlainTextareaMouseUp"
        @select="emitPlainCursorAndSelection"
        @focus="emitPlainCursorAndSelection"
      ></textarea>
      <!-- #316 — focus mode: a <textarea> can't dim individual lines, so the
           inactive part of the document is covered in the editor's own
           background instead. Purely decorative; never takes a click. -->
      <template v-if="plainFocusBand">
        <div
          class="plain-shade"
          aria-hidden="true"
          :style="{ top: 0, left: plainShadeLeft, height: Math.max(0, plainFocusBand.top) + 'px' }"
        ></div>
        <div
          class="plain-shade"
          aria-hidden="true"
          :style="{ top: Math.max(0, plainFocusBand.bottom) + 'px', left: plainShadeLeft, bottom: 0 }"
        ></div>
      </template>
      <div
        v-if="plainCaretBox"
        class="plain-caret"
        aria-hidden="true"
        :style="{
          top: plainCaretBox.top + 'px',
          left: plainCaretBox.left + 'px',
          height: plainCaretBox.height + 'px',
        }"
      ></div>
      <!-- #330 — the current find match, drawn: the textarea paints no
           selection while the find box has focus. -->
      <div
        v-for="(r, i) in plainFindBoxes"
        :key="'find-' + i"
        class="plain-find-hl"
        :class="{ 'plain-find-hl--other': r.current === false }"
        aria-hidden="true"
        :style="{ top: r.top + 'px', left: r.left + 'px', width: r.width + 'px', height: r.height + 'px' }"
      ></div>
    </div>

    <!-- In-document find / replace (Ctrl+F). The textarea path has no CodeMirror
         search panel, so this provides one. -->
    <div
      v-if="plainFindOpen"
      ref="plainFindBar"
      class="plain-find"
      :class="{ 'plain-find--dodge': plainFindDodge }"
      @keydown="onPlainFindKeydown"
      @keydown.esc.prevent.stop="closePlainFind(true)"
    >
      <div class="plain-find__row">
        <button
          class="plain-find__btn"
          :title="t('plainFind.toggleReplace')"
          :aria-label="t('plainFind.toggleReplace')"
          :aria-expanded="plainReplaceOpen"
          @click="plainReplaceOpen = !plainReplaceOpen"
        >{{ plainReplaceOpen ? '▾' : '▸' }}</button>
        <!-- Enter / Shift+Enter step through matches and keep focus here;
             Esc hands the editor the current match (#330). -->
        <input
          ref="plainFindInput"
          class="plain-find__input"
          :value="plainFindQuery"
          :placeholder="t('plainFind.findPlaceholder')"
          @input="(e) => onPlainFindInput((e.target as HTMLInputElement).value, (e as InputEvent).isComposing)"
          @compositionend="(e) => onPlainFindInput((e.target as HTMLInputElement).value)"
          @keydown.enter="onPlainFindEnter"
        />
        <span class="plain-find__count">{{ plainMatches.length ? (plainMatchIndex + 1) + '/' + plainMatches.length : '0/0' }}</span>
        <button class="plain-find__btn" :title="t('plainFind.prev')" :aria-label="t('plainFind.prev')" @click="gotoPlainMatch(-1)">‹</button>
        <button class="plain-find__btn" :title="t('plainFind.next')" :aria-label="t('plainFind.next')" @click="gotoPlainMatch(1)">›</button>
        <button
          class="plain-find__btn"
          :class="{ 'plain-find__btn--on': !plainFindSemantic && plainFindCaseSensitive }"
          :disabled="plainFindSemantic"
          :title="t('plainFind.matchCase')" :aria-label="t('plainFind.matchCase')"
          @click="plainFindCaseSensitive = !plainFindCaseSensitive; revealPlainMatchFromAnchor()"
        >Aa</button>
        <button
          class="plain-find__btn plain-find__btn--text"
          :class="{ 'plain-find__btn--on': plainFindSemantic }"
          :title="t('plainFind.semantic')" :aria-label="t('plainFind.semantic')"
          @click="plainFindSemantic = !plainFindSemantic; revealPlainMatchFromAnchor()"
        >{{ (plainFindSemantic ? '☑ ' : '☐ ') + t('plainFind.semantic') }}</button>
        <button class="plain-find__btn" :title="t('plainFind.close')" :aria-label="t('plainFind.close')" @click="closePlainFind(true)">✕</button>
      </div>
      <div v-show="plainReplaceOpen" class="plain-find__row" style="padding-left: 30px;">
        <input
          ref="plainReplaceInput"
          class="plain-find__input"
          :value="plainReplaceValue"
          :placeholder="t('plainFind.replacePlaceholder')"
          @input="(e) => plainReplaceValue = (e.target as HTMLInputElement).value"
          @keydown.enter="(e) => { if (!e.isComposing && e.keyCode !== 229) { e.preventDefault(); replacePlainCurrent(); } }"
        />
        <button class="plain-find__btn plain-find__btn--text" @click="replacePlainCurrent">{{ t('plainFind.replaceOne') }}</button>
        <button class="plain-find__btn plain-find__btn--text" @click="replacePlainAll">{{ t('plainFind.replaceAll') }}</button>
      </div>
    </div>

    <!-- Autocomplete popup (/ slash, [[ wikilink, # tag, @ citation,
         ``` fence language). -->
    <ul
      v-if="acOpen && acItems.length"
      class="plain-ac"
      :style="{ left: acPos.left + 'px', top: acPos.top + 'px' }"
    >
      <template v-for="(item, i) in acItems" :key="i">
        <li v-if="item.group" class="plain-ac__group" aria-hidden="true">{{ item.group }}</li>
        <li
          class="plain-ac__item"
          :class="{ 'plain-ac__item--active': i === acIndex }"
          @mousedown.prevent="applyPlainAutocomplete(item)"
          @mouseenter="acIndex = i"
        >
          <span v-if="item.icon" class="plain-ac__icon">{{ item.icon }}</span>
          <span class="plain-ac__label">{{ item.label }}</span>
          <span v-if="item.hint" class="plain-ac__hint">{{ item.hint }}</span>
        </li>
      </template>
    </ul>
  </div>
  <SelectionBubble
    :host="bubbleHost"
    :enabled="bubbleEnabled"
    :read="readBubbleSelection"
    :rect="readBubbleRect"
    @format="applyFormatKind"
  />
  <TableToolbar
    :host="bubbleHost"
    :enabled="tableToolbarEnabled"
    :read="readTableToolbar"
    :rect="readTableToolbarRect"
    @action="onTableToolbarAction"
  />
  <Teleport to="body">
    <button
      v-if="hoveredBlockBadge"
      type="button"
      class="editor-block-badge"
      :class="{
        'editor-block-badge--heading': hoveredBlockBadge.isHeading,
        'editor-block-badge--open': blockMenuState.open,
      }"
      :style="{ left: `${hoveredBlockBadge.left}px`, top: `${hoveredBlockBadge.top}px` }"
      :title="(settings.language || '').startsWith('zh') ? '点击切换段落/标题层级' : 'Click to turn into…'"
      @mousedown.prevent.stop
      @mouseleave="onBadgeSelfMouseLeave"
      @click.stop="openBlockTypeMenu"
    >
      {{ hoveredBlockBadge.badge }}
    </button>
  </Teleport>
  <BlockTypeMenu
    :open="blockMenuState.open"
    :x="blockMenuState.x"
    :y="blockMenuState.y"
    :current-kind="blockMenuState.kind"
    @select="onSelectBlockConvert"
    @close="blockMenuState.open = false; hoveredBlockBadge = null"
  />
  <Teleport to="body">
    <EditorContextMenu
      v-if="editorCtx"
      :x="editorCtx.x"
      :y="editorCtx.y"
      :has-selection="editorCtx.hasSelection"
      :can-copy="editorCtx.canCopy"
      :has-image="editorCtx.hasImage"
      :image-dims="editorCtx.imageDims"
      :spell="editorCtx.spell"
      @action="onEditorMenuAction"
      @resize-image="onEditorMenuResizeImage"
      @replace="onEditorMenuReplace"
      @add-word="onEditorMenuAddWord"
      @lt-ignore="onEditorMenuLtIgnore(false)"
      @lt-disable-rule="onEditorMenuLtIgnore(true)"
      @close="clearEditorCtxState()"
    />
  </Teleport>
</template>

<style scoped>
.cm-host {
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--bg);
}
/* #109 / 5.0 §5 — readable editing column: `--measure` (680px) of text,
   centred. .cm-content is border-box with 32px side padding plus CodeMirror's
   own 6px+2px line padding, hence the arithmetic. The Windows plain editors
   get the same column so both engines set the text identically. */
.cm-host--limit-width :deep(.cm-editor .cm-content),
.cm-host--limit-width :deep(.cm-editor .cm-content.cm-lineWrapping) {
  max-width: min(100%, calc(var(--measure) + 72px));
  margin-left: auto;
  margin-right: auto;
}
.cm-host--limit-width.plain-block-editor :deep(.plain-block) {
  max-width: var(--measure);
  margin-left: auto;
  margin-right: auto;
}
/* The flat textarea is its own scroller: centre the text with padding rather
   than a max-width, so the scrollbar stays at the pane edge. (% padding
   resolves against the pane, which is the textarea's width.) */
.cm-host--limit-width :deep(.plain-editor) {
  padding-left: max(32px, calc((100% - var(--measure)) / 2));
  padding-right: max(32px, calc((100% - var(--measure)) / 2));
}
:deep(.cm-editor) {
  height: 100%;
  outline: none;
}
:deep(.cm-editor.cm-focused) {
  outline: none;
}
.plain-host {
  position: relative;
  height: 100%;
  width: 100%;
}
.plain-find {
  position: absolute;
  top: 8px;
  right: 16px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: var(--bg-elevated, var(--bg));
  border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
  border-radius: 8px;
  padding: 6px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
}
/* #330 — the current match would sit under the bar (only possible near the
   top of the document, where it cannot be scrolled lower): dock at the bottom. */
.plain-find--dodge {
  top: auto;
  bottom: 8px;
}
/* #330 — the current & visible find matches. Translucent so the glyphs underneath
   stay legible; above the textarea, never takes a click. */
.plain-find-hl {
  position: absolute;
  z-index: 2;
  border-radius: 2px;
  background: rgba(255, 140, 0, 0.44);
  box-shadow: 0 0 0 1.5px var(--search-match-current-bg, #ff8c00);
  pointer-events: none;
}
.plain-find-hl--other {
  background: var(--search-match-bg, rgba(255, 208, 0, 0.44));
  box-shadow: inset 0 0 0 1px var(--search-match-border, rgba(208, 140, 0, 0.5));
}
.plain-find__row {
  display: flex;
  align-items: center;
  gap: 4px;
}
.plain-find__input {
  width: 200px;
  padding: 4px 8px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  outline: none;
}
.plain-find__input:focus {
  border-color: var(--accent, #ff9f40);
}
.plain-find__count {
  font-size: 12px;
  color: var(--text-faint, #888);
  min-width: 40px;
  text-align: center;
}
.plain-find__btn {
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.plain-find__btn:hover {
  background: var(--bg-hover, rgba(127, 127, 127, 0.15));
}
.plain-find__btn--on {
  color: var(--accent, #ff9f40);
  border-color: var(--accent, #ff9f40);
}
.plain-find__btn--text {
  font-size: 12px;
}
.plain-ac {
  position: fixed;
  z-index: 30;
  margin: 0;
  padding: 4px;
  list-style: none;
  min-width: 240px;
  max-width: 340px;
  max-height: 344px;
  overflow-y: auto;
  background: var(--bg-pop, var(--bg-elevated, var(--bg)));
  border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
}
.plain-ac__group {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-3, var(--text-faint, #888));
  padding: 5px 8px 2px;
  line-height: 1.2;
}
.plain-ac__group:not(:first-child) {
  margin-top: 3px;
  border-top: 1px solid var(--hairline, rgba(128, 128, 128, 0.14));
}
.plain-ac__item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3.5px 7px;
  border-radius: 5px;
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text);
}
.plain-ac__item--active {
  background: var(--bg-hover, var(--fill-1, rgba(255, 159, 64, 0.18)));
  color: var(--text);
}
.plain-ac__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  min-width: 20px;
  border-radius: 4px;
  background: var(--bg-soft, rgba(128, 128, 128, 0.08));
  color: var(--text-muted, #666);
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  font-weight: 600;
}
.plain-ac__label {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:global(.editor-block-badge) {
  position: fixed;
  z-index: 40;
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 19px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-3, var(--text-faint, #8b929e));
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  opacity: 0.62;
  user-select: none;
  -webkit-user-select: none;
  transition: opacity 0.12s, background 0.12s, color 0.12s, border-color 0.12s;
}
:global(.editor-block-badge--heading) {
  opacity: 0.78;
}
:global(.editor-block-badge:hover),
:global(.editor-block-badge--open) {
  opacity: 1;
  background: var(--fill-1, rgba(128, 128, 128, 0.12));
  border-color: var(--border, rgba(128, 128, 128, 0.25));
  color: var(--accent, #3b82f6);
}
.plain-ac__hint {
  font-size: 11px;
  opacity: 0.7;
  white-space: nowrap;
}
.plain-editor {
  height: 100%;
  width: 100%;
  resize: none;
  border: 0;
  outline: none;
  box-sizing: border-box;
  /* 5.0 §5 — same surface as CodeMirror: 20px top, 32px sides, 30vh tail (#435, #440). */
  padding: 20px 32px 30vh;
  background: var(--bg);
  color: var(--text);
  caret-color: var(--accent);
  font-family: var(--plain-editor-font-family, var(--font-editor, var(--font-ui)));
  font-size: var(--plain-editor-font-size, 16px);
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  letter-spacing: var(--editor-letter-spacing, 0.02em);
  tab-size: 2;
  white-space: pre;
  overflow: auto;
}
.plain-editor.plain-textarea--wrap {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  overflow-x: hidden;
}
.plain-source {
  display: flex;
  /* Anchors the focus shade and the drawn caret (#316); clipping keeps a
     caret that has scrolled out of the textarea from painting over the UI. */
  position: relative;
  overflow: hidden;
}
/* #316 — focus mode's dimming for the flat textarea. Painted in the editor's
   own background at 0.65, which reads the same as the 0.35 text opacity the
   CodeMirror extension applies. */
.plain-shade {
  position: absolute;
  right: 0;
  z-index: 1;
  background: var(--bg);
  opacity: 0.65;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
/* #316 — the non-blinking caret drawn for 实心光标, matching the 2px accent
   bar of CodeMirror's .cm-cursor. */
.plain-caret {
  position: absolute;
  width: 2px;
  z-index: 2;
  background: var(--accent);
  pointer-events: none;
}
/* Both textareas, and written as a compound selector so it still wins
   against `.plain-block__textarea { caret-color: var(--accent) }` further
   down the sheet — at equal specificity the later rule would take it, and
   the native caret would blink on next to the drawn one. */
.plain-editor.plain-textarea--solid-caret,
.plain-block__textarea.plain-textarea--solid-caret {
  caret-color: transparent;
}
.plain-source .plain-editor {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}
.plain-gutter {
  flex: none;
  overflow: hidden;
  box-sizing: border-box;
  /* Top padding must match .plain-editor's 20px or numbers drift off rows. */
  padding: 20px 8px 12px 0;
  border-right: 1px solid var(--border, rgba(127, 127, 127, 0.25));
  background: var(--bg);
  color: var(--text-faint, #999);
  font-family: var(--plain-editor-font-family, var(--font-editor, var(--font-ui)));
  font-size: var(--plain-editor-font-size, 16px);
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  text-align: right;
  user-select: none;
}
.plain-gutter__num {
  box-sizing: border-box;
}
.plain-block-editor {
  overflow: auto;
  /* Anchors the drawn caret (#316). */
  position: relative;
  padding: 20px 32px 30vh;
  box-sizing: border-box;
  font-family: var(--plain-editor-font-family, var(--font-editor, var(--font-ui)));
  font-size: var(--plain-editor-font-size, 16px);
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  letter-spacing: var(--editor-letter-spacing, 0.02em);
}
.plain-block-editor :deep(code),
.plain-block-editor :deep(pre),
.plain-block-editor :deep(.katex) {
  letter-spacing: 0;
}
/* Narrow desktop / side-column windows: reclaim horizontal padding only so
   vertical gutter alignment (`.plain-gutter`) and typewriter padding stay intact. */
@media (max-width: 640px) {
  .cm-host :deep(.cm-editor .cm-content) {
    padding-left: 14px !important;
    padding-right: 14px !important;
  }
  .plain-block-editor,
  .plain-editor {
    padding-left: 14px;
    padding-right: 14px;
  }
}
.plain-block-editor--line-numbers {
  padding-left: 56px;
}
.plain-block__lineno {
  position: absolute;
  left: -48px;
  top: 1px;
  width: 34px;
  display: flex;
  flex-direction: column;
  text-align: right;
  color: var(--text-faint, #999);
  font-family: var(--plain-editor-font-family, var(--font-editor, var(--font-ui)));
  font-size: var(--plain-editor-font-size, 16px);
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  font-variant-numeric: tabular-nums;
  user-select: none;
  pointer-events: none;
}
.plain-block--h1 .plain-block__lineno,
.plain-block--h2 .plain-block__lineno,
.plain-block--h3 .plain-block__lineno,
.plain-block--h4 .plain-block__lineno,
.plain-block--h5 .plain-block__lineno,
.plain-block--h6 .plain-block__lineno {
  top: 1.15em;
}
.plain-block {
  position: relative;
  min-height: calc(var(--plain-editor-line-height, var(--editor-line-height, 1.8)) * 1em);
  padding: 1px 0;
  margin-bottom: calc(var(--plain-paragraph-spacing, var(--paragraph-spacing, 0.9em)) * 0.45);
}
.plain-block--active {
  background: var(--bg);
}
/* #467 / #486 — active editing line/block tint in non-dark and dark modes. */
.plain-block-editor--hl-line .plain-block--active,
.plain-block-editor--hl-line .plain-block--active .plain-block__textarea {
  background: var(--active-line-bg, color-mix(in srgb, var(--accent) 7%, transparent));
  border-radius: 3px;
}
.cm-host--dark.plain-block-editor--hl-line .plain-block--active,
.cm-host--dark.plain-block-editor--hl-line .plain-block--active .plain-block__textarea {
  background: var(--active-line-bg, color-mix(in srgb, var(--accent) 11%, transparent));
  border-radius: 3px;
}
/* #316 — focus mode in the block live editor: one element per paragraph
   already exists, so the inactive ones just dim. Same 0.35 the CodeMirror
   extension uses for a dimmed line. */
.plain-block-editor--focus .plain-block {
  opacity: 0.35;
  transition: opacity 0.12s ease;
}
.plain-block-editor--focus .plain-block--active {
  opacity: 1;
}
/* Fold chevron for heading blocks. Sits in the left margin so it never
   reflows the heading text; subtly visible by default (matching Preview's
   .preview-fold-btn) so heading folding is immediately discoverable, and full
   contrast on hover or while folded. */
.plain-fold-toggle {
  position: absolute;
  left: -18px;
  top: 4px;
  width: 16px;
  height: 1.4em;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-muted, var(--fg-dim, #888));
  cursor: pointer;
  opacity: 0.38;
  transition: opacity 0.12s ease, color 0.12s ease;
  font-size: 12px;
  line-height: 1;
}
.plain-block:hover .plain-fold-toggle,
.plain-fold-toggle--folded,
.plain-fold-toggle:focus-visible {
  opacity: 1;
  color: var(--accent, var(--text));
}
.plain-fold-count {
  position: absolute;
  right: 8px;
  top: 2px;
  padding: 0 6px;
  border-radius: 4px;
  background: rgba(127, 127, 127, 0.18);
  color: var(--fg-dim, #888);
  font-size: 0.8em;
  cursor: pointer;
  user-select: none;
}
.plain-block__textarea {
  display: block;
  width: 100%;
  min-height: 1.8em;
  resize: none;
  border: 0;
  outline: none;
  box-sizing: border-box;
  padding: 0;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  caret-color: var(--accent);
  font: inherit;
  /* #366 — same line pitch as the rendered block (.plain-block__render), so a
     paragraph keeps its height when clicked into. At the inherited 1.6 every
     line shrank by 1.4px on activation: a 24-line block jumped ~34px.
     5.0: both at the editor's 1.8. */
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  tab-size: 2;
  white-space: pre;
}
/* #561 — the source line of a standalone image block, shown while the block
   is NOT being edited. It mirrors `.plain-block__textarea`'s box exactly
   (same padding, font, line pitch, white-space) so swapping it for the
   textarea on click changes nothing about the block's height. */
.plain-block__image-source {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 0;
  margin: 0;
  color: var(--text-3, var(--text-2));
  font: inherit;
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  white-space: pre;
  overflow: hidden;
  cursor: text;
}
/* The picture itself stays below the source line while editing, so it never
   disappears under the caret. */
.plain-block__render--image-below {
  margin-top: 0.25em;
}
.plain-block__textarea.plain-textarea--wrap {
  white-space: pre-wrap;
  overflow-wrap: break-word;
}
/* #698 — pure WYSIWYG on the Windows block editor: the active block's
   <textarea> keeps the real Markdown for input, caret and selection, but its
   glyphs are transparent while `.plain-block__render--pure` beneath shows the
   same source text with the marker spans hidden. Both use the shared metrics
   (.plain-block__textarea / .plain-block__markers), so the caret and the
   selection tint stay aligned with the visible text. */
.plain-block__textarea.plain-block__textarea--pure {
  position: relative;
  z-index: 1;
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--accent);
  background: transparent;
}
.plain-block-editor--hl-line .plain-block--active .plain-block__textarea.plain-block__textarea--pure {
  background: transparent;
}
.plain-block__textarea.plain-block__textarea--pure::selection {
  color: transparent;
  -webkit-text-fill-color: transparent;
}
/* The pure mirror is an overlay, not a layout element: absolutely covering the
   active textarea's box (the 1px block padding included), inert to the
   pointer, and clipped if the two engines' line breaking drifts a pixel. */
.plain-block__render--pure {
  position: absolute;
  top: 1px;
  left: 0;
  right: 0;
  bottom: 1px;
  z-index: 0;
  padding: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
.plain-block__render--pure :deep(.plain-md-marker) {
  visibility: hidden;
}
.plain-block__render--pure.plain-block__render--pure-nowrap :deep(.plain-block__markers) {
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.plain-block__textarea::selection,
.plain-editor::selection {
  background: var(--accent-soft);
}
:root.window-inactive .plain-block__textarea::selection,
:root.window-inactive .plain-editor::selection {
  background: var(--select-inactive);
}
.plain-block__render {
  color: var(--text);
  overflow: visible;
  /* #143 — rendered (non-focused) blocks must use the SAME user-configured
     editor font as the focused textarea block, or live-edit looks like two
     different documents (only the focused line honored 字体/字号). Fall back
     to the old values for safety. */
  font-family: var(--plain-editor-font-family, var(--font-ui));
  font-size: var(--plain-editor-font-size, 16px);
  line-height: var(--plain-editor-line-height, var(--editor-line-height, 1.8));
  padding: 0.05em 0;
}
.plain-block__render :deep(h1),
.plain-block__render :deep(h2),
.plain-block__render :deep(h3),
.plain-block__render :deep(h4),
.plain-block__render :deep(h5),
.plain-block__render :deep(h6),
.plain-block--h1 .plain-block__textarea,
.plain-block--h2 .plain-block__textarea,
.plain-block--h3 .plain-block__textarea,
.plain-block--h4 .plain-block__textarea,
.plain-block--h5 .plain-block__textarea,
.plain-block--h6 .plain-block__textarea {
  font-weight: 600;
  line-height: 1.25;
  min-height: 1.25em;
  margin: 1.1em 0 0.45em;
}
/* 5.0 §2 type scale, in em of the body (30 / 20 / 17 at 16px) so a user's
   font size still scales the whole page. Same values as Preview.vue and the
   CodeMirror live view (lib/cm-live-render.ts). */
.plain-block__render :deep(h1),
.plain-block--h1 .plain-block__textarea {
  font-size: 1.85em;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--md-h1);
}
.plain-block__render :deep(h2),
.plain-block--h2 .plain-block__textarea {
  font-size: 1.52em;
  font-weight: 650;
  color: var(--md-h2);
}
.plain-block__render :deep(h3),
.plain-block--h3 .plain-block__textarea {
  font-size: 1.30em;
  font-weight: 620;
  color: var(--md-h3);
}
.plain-block__render :deep(h4),
.plain-block--h4 .plain-block__textarea {
  font-size: 1.15em;
  font-weight: 600;
  color: var(--md-h4);
}
.plain-block__render :deep(h5),
.plain-block--h5 .plain-block__textarea {
  font-size: 1.04em;
  font-weight: 600;
  color: var(--md-h5);
}
.plain-block__render :deep(h6),
.plain-block--h6 .plain-block__textarea {
  font-size: 0.95em;
  font-weight: 600;
  color: var(--md-h6);
}
.plain-block-source-btn {
  position: absolute;
  top: 4px;
  right: 4px;
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: color-mix(in srgb, var(--bg-elev) 90%, transparent);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, color 0.15s, border-color 0.15s;
  z-index: 3;
}
.plain-block:hover .plain-block-source-btn,
.plain-block-source-btn.is-expanded,
.plain-block-source-btn:focus-visible {
  opacity: 1;
}
.plain-block-source-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.plain-block__render :deep(p),
.plain-block__render :deep(ul),
.plain-block__render :deep(ol),
.plain-block__render :deep(blockquote),
.plain-block__render :deep(pre),
.plain-block__render :deep(table) {
  margin-top: 0;
  margin-bottom: 0;
}
.plain-block__render :deep(ul),
.plain-block__render :deep(ol) {
  padding-left: 1.8em;
}
.plain-block__render :deep(ul.contains-task-list) {
  padding-left: 1.25rem;
}
.plain-block__render :deep(ol > li) {
  padding-left: 0.2em;
}
.plain-block__render :deep(li::marker) {
  color: var(--md-list, var(--text-3));
  font-variant-numeric: tabular-nums;
}
.plain-block__render :deep(dl) {
  margin: 0;
}
.plain-block__render :deep(dt) {
  font-weight: 600;
  color: var(--text);
  margin-top: 0.7em;
}
.plain-block__render :deep(dt:first-child) {
  margin-top: 0;
}
.plain-block__render :deep(dd) {
  margin: 0.25em 0 0.55em 1.5em;
  padding-left: 0.65em;
  border-left: 2px solid var(--border);
  color: var(--text-2);
}
.plain-block__render :deep(p) {
  white-space: pre-wrap;
}
.plain-block__render :deep(strong) {
  color: var(--md-strong, var(--text));
}
.plain-block__render :deep(em) {
  color: var(--md-em, var(--text));
}
.plain-block__render :deep(a) {
  color: var(--md-link, var(--accent-text));
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--md-link, var(--accent-text)) 35%, transparent);
  text-underline-offset: 3px;
}
/* #897 — bare URLs / autolinks carry the `md-url` class from markdown-it. */
.plain-block__render :deep(a.md-url) {
  color: var(--md-url, var(--accent-text));
  text-decoration-color: color-mix(in srgb, var(--md-url, var(--accent-text)) 35%, transparent);
}
.plain-block__render :deep(a:hover) {
  text-decoration-color: currentColor;
}
.plain-block__render :deep(.md-wikilink) {
  color: var(--accent-text);
  background: color-mix(in srgb, var(--accent, #ff9f40) 10%, transparent);
  padding: 1px 5px;
  border-radius: 4px;
  text-decoration: none;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s;
}
.plain-block__render :deep(.md-wikilink:hover) {
  background: color-mix(in srgb, var(--accent, #ff9f40) 22%, transparent);
  text-decoration: underline;
}
.plain-block__render :deep(kbd) {
  font-family: var(--font-mono);
  font-size: 0.82em;
  background-color: var(--md-code-bg, var(--bg-elev));
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0.05em 0.3em;
}
.plain-block__render :deep(code) {
  font-family: var(--font-mono);
  font-size: 0.875em;
  color: var(--md-code, var(--text));
  background: var(--fill-1);
  padding: 0.12em 0.35em;
  border-radius: var(--r-xs);
}
.plain-block__render :deep(pre) {
  font-family: var(--font-mono);
  font-size: 0.8125em;
  line-height: 1.6;
  background: var(--md-code-bg, var(--bg-elev));
  padding: 14px 16px;
  border-radius: var(--r-lg);
  overflow-x: auto;
}
/* #774 — Keep fenced code blocks looking like styled monospace code cards while
   being edited in the Windows plain live-edit mode instead of dropping back to
   an unstyled body-font textarea. Mirrors `.plain-block__render :deep(pre)`. */
.plain-block--code .plain-block__textarea,
.plain-block--code .plain-block__render--pure,
.plain-block--code .plain-block__render--pure:has(> .plain-block__markers) {
  font-family: var(--font-mono);
  font-size: 0.8125em;
  line-height: 1.6;
  letter-spacing: 0;
  padding: 14px 16px;
  border-radius: var(--r-lg);
  box-sizing: border-box;
  border: 1px solid var(--border);
}
.plain-block--code .plain-block__textarea,
.plain-block-editor--hl-line .plain-block--code.plain-block--active .plain-block__textarea,
.cm-host--dark.plain-block-editor--hl-line .plain-block--code.plain-block--active .plain-block__textarea,
.plain-block--code .plain-block__render--pure {
  background: var(--md-code-bg, var(--bg-elev));
}
.plain-block-editor--hl-line .plain-block--code.plain-block--active,
.cm-host--dark.plain-block-editor--hl-line .plain-block--code.plain-block--active {
  background: transparent;
}
.plain-block--code .plain-block__textarea.plain-block__textarea--pure,
.plain-block-editor--hl-line .plain-block--code.plain-block--active .plain-block__textarea.plain-block__textarea--pure,
.plain-block--code-live .plain-block__textarea.plain-block__textarea--code-live,
.plain-block-editor--hl-line .plain-block--code-live.plain-block--active .plain-block__textarea.plain-block__textarea--code-live,
.cm-host--dark.plain-block-editor--hl-line .plain-block--code-live.plain-block--active .plain-block__textarea.plain-block__textarea--code-live {
  background: transparent;
}
/* #774 — Typora-style live syntax-highlighted code block in Windows Live Edit:
   the textarea edits only the code body (transparent glyphs, visible caret)
   over a pixel-identical `<pre><code class="hljs">` backdrop, with a subtle
   bottom-right language selector pill. */
.plain-block--code-live .plain-block__textarea,
.plain-block__code-mirror {
  font-family: var(--font-mono);
  font-size: 0.8125em;
  line-height: 1.6;
  letter-spacing: 0;
  padding: 14px 16px 28px 16px;
  border-radius: var(--r-lg);
  box-sizing: border-box;
  border: 1px solid var(--border);
  tab-size: 4;
  margin: 0;
}
.plain-block--code-live .plain-block__textarea.plain-block__textarea--code-live {
  position: relative;
  z-index: 1;
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--accent);
}
.plain-block--code-live .plain-block__textarea.plain-block__textarea--code-live::selection {
  color: transparent;
  -webkit-text-fill-color: transparent;
}
.plain-block__code-mirror {
  position: absolute;
  top: 1px;
  left: 0;
  right: 0;
  bottom: 1px;
  z-index: 0;
  background: var(--md-code-bg, var(--bg-elev));
  color: var(--text);
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.plain-block__code-mirror--wrap {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
}
.plain-block__code-mirror--composing {
  opacity: 0;
}
.plain-block__code-mirror code.hljs {
  display: block;
  font: inherit;
  line-height: inherit;
  tab-size: inherit;
  white-space: inherit;
  overflow-wrap: inherit;
  word-break: inherit;
  padding: 0;
  margin: 0;
  background: transparent;
}
.plain-code-lang-input {
  position: absolute;
  right: 10px;
  bottom: 7px;
  z-index: 2;
  width: 112px;
  max-width: 40%;
  padding: 1px 7px;
  border: 1px solid transparent;
  border-radius: var(--r-xs, 4px);
  background: transparent;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  text-align: right;
  outline: none;
  transition: border-color 0.12s, background 0.12s, color 0.12s;
}
.plain-code-lang-input::placeholder {
  color: var(--text-faint);
  opacity: 0.55;
}
.plain-code-lang-input:hover,
.plain-code-lang-input:focus {
  border-color: var(--border);
  background: var(--bg);
  color: var(--text);
}
.plain-block__render :deep(pre code) {
  display: block;
  font-size: inherit;
  background: transparent;
  padding: 0;
}
/* #211 — when the code-block-wrap setting is on, the LIVE-rendered code
 * blocks soft-wrap like the preview does, instead of the default horizontal
 * scroll. `cb-wrap-on` is set on this host via `cls` (Editor.vue) from
 * settings.codeBlockWrap — same class + rules as Preview.vue's
 * `.cb-wrap-on pre`, so wrapping is identical across modes. */
.cb-wrap-on .plain-block__render :deep(pre) {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  overflow-x: visible;
}
/* #164 — live-edit blocks honor the same `codeBlockLineNumbers` setting as
 * the preview pane (markdown.ts always emits the .cb-line wrappers; this is
 * the same pure-CSS activation Preview.vue uses, incl. the newline-collapse
 * that keeps line spacing single). */
.plain-block-editor--cb-numbers .plain-block__render :deep(pre.cb-numbered) {
  counter-reset: cb-line;
}
.plain-block-editor--cb-numbers .plain-block__render :deep(pre.cb-numbered code) {
  white-space: normal;
}
.plain-block-editor--cb-numbers .plain-block__render :deep(pre.cb-numbered code .cb-line) {
  counter-increment: cb-line;
  display: block;
  padding-left: 3.4em;
  position: relative;
  white-space: pre;
}
/* #211 — code-block-wrap wins over line numbers here too (mirrors Preview.vue):
 * long numbered lines soft-wrap instead of overflowing when both toggles on. */
.cb-wrap-on.plain-block-editor--cb-numbers .plain-block__render :deep(pre.cb-numbered code .cb-line) {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
}
.plain-block-editor--cb-numbers .plain-block__render :deep(pre.cb-numbered code .cb-line::before) {
  content: counter(cb-line);
  position: absolute;
  left: 0;
  width: 2.6em;
  padding-right: 0.6em;
  text-align: right;
  color: var(--text-faint);
  border-right: 1px solid var(--border);
  user-select: none;
  -webkit-user-select: none;
}
.plain-block__render :deep(blockquote:not(.md-callout)) {
  margin-left: 0;
  margin-right: 0;
  padding: 12px 16px;
  background: var(--md-quote-bg, var(--bg-elev));
  border-left: 3px solid var(--md-quote-border, var(--accent));
  border-radius: 4px var(--r-lg) var(--r-lg) 4px;
  color: var(--md-quote, var(--text-2));
}
.plain-block__render :deep(blockquote > :last-child) {
  margin-bottom: 0;
}
.plain-block__render :deep(.plain-md-marker) {
  color: var(--text-faint, #888);
  font-weight: 500;
  white-space: pre;
}
/* #897 — markers that map to theme variables stay tinted in "always show
   markers" mode: list prefixes (`--md-list`), thematic breaks (`--md-hr`) and
   visible link destinations (`--md-url`). */
.plain-block__render :deep(.plain-md-marker.plain-md-list-marker) {
  color: var(--md-list, var(--text-faint, #888));
}
.plain-block__render :deep(.plain-md-marker.plain-md-hr-marker) {
  color: var(--md-hr, var(--text-faint, #888));
}
.plain-block__render :deep(.plain-md-url) {
  color: var(--md-url, var(--accent-text));
}
.plain-block__render:has(> .plain-block__markers) {
  padding: 0;
}
.plain-block__render :deep(.plain-block__markers) {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  margin: 0;
  padding: 0;
}
.plain-block__render :deep(h1.plain-block__markers),
.plain-block__render :deep(h2.plain-block__markers),
.plain-block__render :deep(h3.plain-block__markers),
.plain-block__render :deep(h4.plain-block__markers),
.plain-block__render :deep(h5.plain-block__markers),
.plain-block__render :deep(h6.plain-block__markers) {
  margin: 1.1em 0 0.45em;
}
.plain-block__render :deep(table) {
  border-collapse: collapse;
  width: 100%;
  max-width: 100%;
}
.plain-block__render :deep(th),
.plain-block__render :deep(td) {
  border: 1px solid var(--border);
  padding: 6px 12px;
  min-width: 48px;
  vertical-align: middle;
}
/* #533 / #791 — Preserve 1-line height for empty cells using an inline zero-width
   space (NOT `display: inline-block; overflow: hidden`, whose bottom-edge baseline
   shifts single-line cell text downward off vertical center). */
.plain-block__render :deep(th::after),
.plain-block__render :deep(td::after) {
  content: '\200b';
}
.plain-block__render :deep(thead th) {
  background: var(--bg-elev);
  font-weight: 600;
}
.plain-block__render :deep(.cm-live-table__cell--editing) {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  background: var(--bg);
  white-space: pre-wrap;
  cursor: text;
  user-select: text;
  -webkit-user-select: text;
}
.plain-block__render :deep(hr) {
  border: none;
  border-top: 1px solid var(--md-hr, var(--hairline));
  margin: 1.6em 0;
}
.plain-block__render :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
}
.plain-block__render :deep(.katex-display) {
  /* KaTeX draws tall delimiters, limits and \dfrac a few px past the formula
     box; overflow-x:auto forces overflow-y to clip, which cut their bottoms
     off. Padding gives them room inside the box (margin reduced to match). */
  overflow-x: auto;
  overflow-y: hidden;
  padding: 0.5em 0;
  margin: 0.5em 0;
  text-align: center;
}
.plain-block__render :deep(.katex:not(.katex-display .katex):has(.mfrac)) {
  display: inline-block;
  margin: 0.2em 0;
}
.plain-block__render :deep(.plain-mermaid-block),
.plain-block__render :deep(.plain-plantuml-block),
.plain-block__render :deep(.plain-whiteboard-block) {
  position: relative;
  margin: 1em 0;
  max-width: 100%;
  overflow: auto;
}
/* #889 — zoom cursor only when click-to-zoom is enabled. */
.plain-block__render :deep(.plain-mermaid-block--zoomable) {
  cursor: zoom-in;
}
.plain-block__render :deep(.plain-mermaid-block .cm-mermaid-zoom-btn) {
  position: absolute;
  bottom: 8px;
  right: 8px;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: color-mix(in srgb, var(--bg-elev) 90%, transparent);
  color: var(--text-muted);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, color 0.15s, border-color 0.15s;
  z-index: 2;
}
.plain-block__render :deep(.plain-mermaid-block:hover .cm-mermaid-zoom-btn),
.plain-block__render :deep(.plain-mermaid-block .cm-mermaid-zoom-btn:focus-visible) {
  opacity: 1;
}
.plain-block__render :deep(.plain-mermaid-block .cm-mermaid-zoom-btn:hover) {
  color: var(--accent);
  border-color: var(--accent);
}
.plain-block__render :deep(.plain-mermaid-block svg),
.plain-block__render :deep(.plain-plantuml-block img),
.plain-block__render :deep(.plain-whiteboard-block svg),
.plain-block__render :deep(> img),
.plain-block__render :deep(> div[data-source-line] > img),
.plain-block__render :deep(> a:only-child > img),
.plain-block__render :deep(> div[data-source-line] > a:only-child > img),
.plain-block__render :deep(> figure > img),
.plain-block__render :deep(> div[data-source-line] > figure > img) {
  display: block;
  max-width: 100%;
  height: auto;
  margin-left: var(--media-margin-left, 0);
  margin-right: var(--media-margin-right, auto);
}
.plain-block__render :deep(p:has(> img:only-child)),
.plain-block__render :deep(.katex-display),
.plain-block__render :deep(.katex-display > .katex) {
  text-align: var(--media-align, left);
}
.plain-block__render :deep(.plain-whiteboard-block) {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
}
.plain-block__render :deep(.plain-whiteboard-block--clickable) {
  cursor: pointer;
}
.plain-block__render :deep(.excalidraw-block) {
  position: relative;
  margin: 1em 0;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}
.plain-block__render :deep(.excalidraw-block--interactive) {
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.plain-block__render :deep(.excalidraw-block--interactive:hover) {
  border-color: var(--accent, #3b82f6);
  box-shadow: 0 0 0 1px var(--accent, #3b82f6);
}
.plain-block__render :deep(.excalidraw-block__edit-btn) {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 3;
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  opacity: 0.88;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
.plain-block__render :deep(.excalidraw-block__edit-btn:hover) {
  opacity: 1;
  border-color: var(--accent, #3b82f6);
  color: var(--accent, #3b82f6);
}
.plain-block__render :deep(.markmap-block) {
  position: relative;
  display: flex;
  justify-content: center;
  margin: 1em 0;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  overflow-x: auto;
}
.plain-block__render :deep(.markmap-block svg) {
  max-width: 100%;
  height: auto;
}
.plain-block__render :deep(.markmap-block--interactive) {
  cursor: zoom-in;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.plain-block__render :deep(.markmap-block--interactive:hover) {
  border-color: var(--accent, #3b82f6);
  box-shadow: 0 0 0 1px var(--accent, #3b82f6);
}
.plain-block__render :deep(.markmap-block__edit-btn) {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 3;
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  opacity: 0.88;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
.plain-block__render :deep(.markmap-block__edit-btn:hover) {
  opacity: 1;
  border-color: var(--accent, #3b82f6);
  color: var(--accent, #3b82f6);
}
.plain-block__render :deep(.plain-block__broken) {
  color: var(--danger);
  white-space: pre-wrap;
}
:deep(.cm-split-hover-line) {
  background: color-mix(in srgb, var(--accent-soft) 35%, transparent) !important;
  border-radius: 3px;
}
:deep(.cm-pdf-page-break) {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin: 10px 0 6px;
  padding: 2px 0;
  pointer-events: none;
  user-select: none;
}
:deep(.cm-pdf-page-break::before) {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  border-top: 1px dashed color-mix(in srgb, var(--accent) 45%, var(--border));
  opacity: 0.85;
}
:deep(.cm-pdf-page-break__badge) {
  position: relative;
  z-index: 1;
  padding: 1px 8px;
  border-radius: 999px;
  font-family: var(--font-ui);
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-3);
  background: var(--bg);
  border: 1px dashed color-mix(in srgb, var(--accent) 40%, var(--border));
}
.cm-collapse-blank-lines :deep(.cm-live-edit .cm-content > .cm-line:not(.cm-activeLine):not(.cm-md-fenced-line):has(> br:only-child)) {
  height: 4px;
  line-height: 4px;
  font-size: 4px;
  min-height: 0;
  padding-top: 0;
  padding-bottom: 0;
  overflow: hidden;
}
.cm-collapse-blank-lines :deep(.cm-live-edit .cm-content > .cm-line:not(.cm-md-fenced-line):not(:has(> br:only-child)):has(+ .cm-line:not(.cm-activeLine):not(.cm-md-fenced-line):has(> br:only-child))) {
  padding-bottom: calc(var(--paragraph-spacing, 0.9em) * 0.45);
  --cm-line-para-pad: calc(var(--paragraph-spacing, 0.9em) * 0.45);
}
</style>
