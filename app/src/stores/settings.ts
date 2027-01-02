import { isTreeSortMode, type TreeSortMode } from '../lib/tree-sort';
import { cleanFontFamilyFromFilename } from '../lib/custom-font';
import { defineStore } from 'pinia';
import type { Theme, ViewMode } from '../types';
import {
  isMermaidRenderStyle,
  setMermaidRenderStyle,
  type MermaidRenderStyle,
} from '../lib/mermaid-lazy';
import type { WindowsEditorEngine } from '../lib/platform';
import { isMobile } from '../lib/platform';
import {
  QUICK_CAPTURE_DEFAULT_SHORTCUT,
  migrateQuickCaptureShortcut,
} from '../lib/quick-capture-shortcut';
import {
  addAiRewriteShortcut,
  normalizeAiRewriteShortcuts,
  removeAiRewriteShortcut,
  type AiRewriteShortcut,
} from '../lib/ai-rewrite-shortcuts';

export const SETTINGS_STORAGE_KEY = 'solomd.settings.v1';

export type ScrollbarStyle = 'slim' | 'classic' | 'auto-hide' | 'hidden';
export const SCROLLBAR_STYLES: readonly ScrollbarStyle[] = [
  'slim', 'classic', 'auto-hide', 'hidden',
];
export function isScrollbarStyle(v: unknown): v is ScrollbarStyle {
  return typeof v === 'string' && (SCROLLBAR_STYLES as readonly string[]).includes(v);
}

export type AppLanguage =
  | 'en' | 'zh' | 'zh-TW' | 'ja' | 'ko' | 'de' | 'fr' | 'es' | 'pt' | 'it'
  | 'pl' | 'nl' | 'tr' | 'sv' | 'uk' | 'ru' | 'ar' | 'vi' | 'id' | 'th'
  | 'hi' | 'cs' | 'he' | 'no' | 'da' | 'fi'
  | 'ca' | 'ro' | 'hu' | 'el' | 'sk' | 'ms' | 'hr' | 'fa' | 'ur';
const LS_KEY = SETTINGS_STORAGE_KEY;
const DEVICE_ID_KEY = 'solomd.deviceId.v1';

/**
 * #674 — Machine-local persistent UUID (never synced to cloud).
 * Displayed in the Settings modal header and written into `.solomd/sync-journal.log`.
 */
function loadOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && existing.trim().length >= 8) return existing.trim();
  } catch {
    /* ignore */
  }
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'dev-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  try {
    localStorage.setItem(DEVICE_ID_KEY, generated);
  } catch {
    /* ignore */
  }
  return generated;
}

// CJK + generic fallback appended after the user's chosen face. This way
// Latin glyphs come from the user's pick while CJK still falls back to
// a real CJK font instead of whatever the generic `monospace` happens to be.
// #662 — `"SoloMD Circled"` is scoped via `@font-face` `unicode-range` strictly
// to enclosed alphanumerics (`①–⑳`), guaranteeing uniform glyph size past `⑩`.
const CIRCLED_NUM_FONT = '"SoloMD Circled"';
const CJK_FALLBACK =
  '"PingFang SC", "PingFang TC", "Hiragino Sans GB", "Microsoft YaHei", "Heiti SC", "Noto Sans CJK SC"';

export function buildEditorFontStack(face: string): string {
  const trimmed = face.trim();
  if (!trimmed) return `${CIRCLED_NUM_FONT}, ${CJK_FALLBACK}, sans-serif`;
  // If user pasted a full stack already (contains comma), prepend the circled
  // number font and splice CJK fallback BEFORE any trailing generic family.
  if (trimmed.includes(',')) {
    const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    const generics = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace']);
    let tailIdx = parts.length;
    while (tailIdx > 0 && generics.has(parts[tailIdx - 1].toLowerCase())) {
      tailIdx--;
    }
    if (tailIdx < parts.length) {
      return [CIRCLED_NUM_FONT, ...parts.slice(0, tailIdx), CJK_FALLBACK, ...parts.slice(tailIdx)].join(', ');
    }
    return `${CIRCLED_NUM_FONT}, ${trimmed}, ${CJK_FALLBACK}`;
  }
  const isFileOrPath = /\.(ttf|otf|woff2|woff|ttc)$/i.test(trimmed) || /[\\/]/.test(trimmed);
  if (isFileOrPath) {
    const { stem, family } = cleanFontFamilyFromFilename(trimmed);
    const names = Array.from(new Set([family, stem].filter(Boolean))).map((n) =>
      /\s/.test(n) && !/^["']/.test(n) ? `"${n}"` : n,
    );
    if (names.length > 0) {
      return `${CIRCLED_NUM_FONT}, ${names.join(', ')}, ${CJK_FALLBACK}, "JetBrains Mono", Menlo, Consolas, monospace`;
    }
  }
  const needsQuote = /[\s/.\\]/.test(trimmed) && !/^["']/.test(trimmed);
  const quoted = needsQuote ? `"${trimmed}"` : trimmed;
  return `${CIRCLED_NUM_FONT}, ${quoted}, ${CJK_FALLBACK}, "JetBrains Mono", Menlo, Consolas, monospace`;
}

/** 5.0 default editor face: the "System Sans" preset in Settings (same value,
 *  so the picker shows it selected) — SF Pro + PingFang on Apple, Segoe UI +
 *  YaHei on Windows via buildEditorFontStack's CJK tail. */
export const DEFAULT_EDITOR_FONT = '-apple-system, "Segoe UI", system-ui, sans-serif';

export interface SyncVaultEntry {
  id: string;
  name: string;
  localPath: string;
  enabled: boolean;
}

/** #877 — Per-folder Git sync targets inside one workspace root. Each entry
 *  points at a main folder linked to its own Git remote (`.solomd/sync.json`
 *  inside that folder stores the remote URL / provider / auto flags). */
export interface GitSyncTarget {
  id: string;
  name: string;
  localPath: string;
  enabled: boolean;
}

function normalizeVaultPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** #877 — Pick the most specific enabled Git sync target that contains
 *  `fileOrFolderPath`. Returns the target's localPath or null when no
 *  registered target owns the path. */
export function resolveGitSyncTargetFolder(
  fileOrFolderPath: string | null | undefined,
  targets: GitSyncTarget[] = [],
): string | null {
  if (!fileOrFolderPath) return null;
  const matches = (targets || [])
    .filter(
      (t) =>
        t &&
        t.enabled !== false &&
        Boolean(t.localPath?.trim()) &&
        isPathInsideFolder(fileOrFolderPath, t.localPath),
    )
    .sort((a, b) => normalizeVaultPath(b.localPath).length - normalizeVaultPath(a.localPath).length);
  return matches.length > 0 ? matches[0].localPath : null;
}

function normalizeGitSyncTargets(raw: unknown): GitSyncTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: GitSyncTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<GitSyncTarget>;
    const localPath = typeof rec.localPath === 'string' ? rec.localPath.trim() : '';
    if (!localPath) continue;
    const norm = normalizeVaultPath(localPath);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const fallbackName =
      localPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || localPath;
    out.push({
      id:
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : `git-target-${out.length + 1}-${Date.now()}`,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : fallbackName,
      localPath,
      enabled: rec.enabled !== false,
    });
  }
  return out;
}

export function isPathInsideFolder(fileOrDirPath: string, folderPath: string): boolean {
  const f = normalizeVaultPath(fileOrDirPath);
  const d = normalizeVaultPath(folderPath);
  if (!f || !d) return false;
  return f === d || f.startsWith(`${d}/`);
}

/**
 * #531 — Resolve which Vault folder (if any) owns `filePath` or `currentFolder`
 * for auto-sync and save-triggered sync:
 * 1. If `filePath` is inside a registered enabled Vault in `syncVaults`, return
 *    that Vault's `localPath` (even if `currentFolder` is a different folder or null).
 * 2. If `syncOnlyRegisteredVaults` is enabled (or `syncVaults` has entries and
 *    `syncOnlyRegisteredVaults` is true), only registered enabled Vaults can sync;
 *    files or folders outside registered Vaults return `null`.
 * 3. Otherwise, if `filePath` is provided, only return `currentFolder` when
 *    `filePath` is actually inside `currentFolder` (saving an external file on
 *    Desktop/Downloads never triggers workspace sync).
 */
export function resolveSyncTargetFolder(
  filePath: string | undefined,
  currentFolder: string | null | undefined,
  syncVaults: SyncVaultEntry[] = [],
  syncOnlyRegisteredVaults = false,
): string | null {
  const validVaults = (syncVaults || []).filter((v) => v && v.localPath?.trim());
  const enabledVaults = validVaults.filter((v) => v.enabled);
  if (filePath) {
    // Match the most specific (longest path) registered vault containing filePath
    const matchingVaults = validVaults
      .filter((v) => isPathInsideFolder(filePath, v.localPath))
      .sort((a, b) => b.localPath.length - a.localPath.length);
    if (matchingVaults.length > 0) {
      return matchingVaults[0].enabled ? matchingVaults[0].localPath : null;
    }
    if (syncOnlyRegisteredVaults || validVaults.length > 0) {
      return null;
    }
    if (currentFolder && isPathInsideFolder(filePath, currentFolder)) {
      return currentFolder;
    }
    return null;
  }
  if (currentFolder) {
    const matchingVaults = validVaults
      .filter((v) => isPathInsideFolder(currentFolder, v.localPath))
      .sort((a, b) => b.localPath.length - a.localPath.length);
    if (matchingVaults.length > 0) {
      return matchingVaults[0].enabled ? matchingVaults[0].localPath : null;
    }
    if (syncOnlyRegisteredVaults || enabledVaults.length > 0 || validVaults.length > 0) {
      return null;
    }
    return currentFolder;
  }
  return null;
}

export type PastedImageFormat = 'png' | 'webp' | 'jpg';

export type ThinkingEffort = 'default' | 'low' | 'medium' | 'high';
export type AiAssistantMode = 'ask' | 'edit' | 'agent';

export interface SavedAiModelProfile {
  id: string;
  name: string;
  provider: string;
  apiFormat?: 'openai' | 'anthropic' | 'ollama';
  model: string;
  baseUrl?: string;
  keySlot?: string;
  thinkingEffort?: ThinkingEffort;
}

interface Settings {
  theme: Theme;
  /** Mermaid 图表渲染风格：'soft'（柔和现代卡片风）、'sharp'（极简线性风）、'native'（原生 Mermaid.js） */
  mermaidStyle: MermaidRenderStyle;
  /** #604 — Keep the desktop window pinned above other windows. */
  alwaysOnTop: boolean;
  /** D6 — follow the OS light/dark appearance. While on, `theme` holds the
   *  resolved 'light' | 'dark', so every reader of `theme` keeps working. */
  followSystemTheme: boolean;
  viewMode: ViewMode;
  // #87(3) — if set, this view mode is forced on every launch, overriding
  // the persisted last-used `viewMode`. `null` (default) keeps the existing
  // behavior of resuming whatever mode the user left in.
  startupViewMode: ViewMode | null;
  fontSize: number;
  fontFamily: string;
  // #612 — Configurable body line-height (1.2–2.6), paragraph spacing (0–2.0em),
  // and letter spacing (-0.02–0.15em, default 0.02em for breathable CJK prose).
  lineHeight: number;
  paragraphSpacing: number;
  letterSpacing: number;
  wordWrap: boolean;
  showLineNumbers: boolean;
  /** App-wide scrollbar presentation style ('slim' | 'classic' | 'auto-hide' | 'hidden'). */
  scrollbarStyle: ScrollbarStyle;
  /** #892 — document minimap beside the editor (default off). */
  showEditorMinimap: boolean;
  v580EditorMinimapDefaultOffMigrated?: boolean;
  /** #892 — block minimap beside the preview pane (default off). */
  showPreviewMinimap: boolean;
  /** #892 — minimap width in CSS pixels (48–140). */
  minimapWidth: number;
  // #753 — Show line numbers automatically in Source & Split modes so users
  // collaborating with AI agents can jump directly to reported line numbers
  // without cluttering Live/WYSIWYG writing views. Default ON.
  sourceLineNumbers: boolean;
  // #756 — Markdown rendering preset ('default' SoloMD typography or 'github' GFM style),
  // applied consistently across Preview, Live Edit, and HTML/PDF exports.
  renderStyle: 'default' | 'github';
  // #193 — non-blinking (solid) caret in the editor.
  solidCursor: boolean;
  // 5.0 — floating format bar over a text selection (desktop only).
  selectionBubble: boolean;
  // 5.0 — the formatting toolbar above the editor (bold, headings, lists,
  // code, links, images, tables, undo). Default ON.
  formatBar: boolean;
  v535FormatBarDefaultOnMigrated?: boolean;
  // #353 — keep Markdown markers (`#`, `**`, …) visible in the CodeMirror
  // live views instead of hiding them off the caret line, so clicking a line
  // doesn't reflow it. Styling (heading size, bold) still applies.
  alwaysShowMarkers: boolean;
  // #303 — Pure WYSIWYG mode: keep Markdown syntax markers hidden even on the
  // active cursor line so clicking a line never shifts text horizontally.
  hideActiveLineMarkers: boolean;
  // #737 — Collapse inactive blank lines in Live Edit so the visual flow stays
  // closer to Preview / WYSIWYG layout (active cursor line expands on focus).
  hideBlankLinesInLiveEdit: boolean;
  // Separate toggle for block-level live rendering (tables, Mermaid, PlantUML,
  // math blocks, etc.): when true (default), table and diagram source code is
  // hidden/collapsed into rendered widgets even if `alwaysShowMarkers` is on.
  collapseBlockSource: boolean;
  // #344 — tint the caret line's background in the CodeMirror editor.
  highlightCurrentLine: boolean;
  /** Use the document's first non-empty line as the tab title instead of the
   *  on-disk filename (off by default). Useful when a 3rd-party tool opens
   *  temporary/UUID-named files in SoloMD. */
  tabTitleFromFirstLine: boolean;
  /** Before saving an existing file path, check whether the file still exists
   *  on disk; if missing (e.g. a 3rd-party app cleaned up its temporary file),
   *  prompt the user to confirm creating a new file at that path (off by default). */
  confirmSaveMissingFile: boolean;
  /** #484 — automatically maintain hierarchical 1–6 heading numbers (`1.`, `1.1`, `1.1.1`)
   *  when headings are added, deleted, or modified (off by default). */
  autoNumberHeadings: boolean;
  /** #552 — display dashed PDF page-break reference lines and page indicators in the editor. */
  showPdfPageBreaks: boolean;
  // #190 — dedicated code font (code blocks / inline code / mono UI).
  // Empty = built-in monospace stack.
  codeFontFamily: string;
  showOutline: boolean;
  outlineSide: 'left' | 'right';
  // v4.6.2 — outline heading marker style. 'jump' = a/b/c… keyboard-jump labels
  // (default; mixes letters + digits past 25 headings); 'number' = clean
  // sequential 1/2/3…; 'none' = hidden.
  outlineMarker: 'jump' | 'number' | 'none';
  showFileTree: boolean;
  /** v4.3.x release marker: set on first launch after the default flipped
   *  from `false` → `true` (desktop). If absent on load, `load()` force-enables
   *  `showFileTree` once for desktop users so the flip actually reaches the
   *  existing install base; mobile is left alone (file tree on a phone would
   *  crowd the editor). After the migration the user is free to toggle it
   *  off via the toolbar / ⌘B / command palette and the choice persists. */
  fileTreeDefaultDesktopMigrated: boolean;
  /** #143 (4.8.10) — one-time sync of a stale `previewFontSize`. The #133 fix
   *  only synced preview size when the slider was MOVED again, so installs
   *  whose `fontSize` predates 4.8.0 kept the old preview default (15) forever
   *  — "font size doesn't apply to the preview". On first load after upgrade,
   *  a previewFontSize still at the old default is aligned to fontSize once;
   *  the ⌃⌘+/− preview-zoom axis can still diverge it afterwards. */
  v4810PreviewFontSynced: boolean;
  // #148 (mobile) — one-time: hide the right sidebar on phones so the editor
  // isn't squeezed into an unreadable sliver.
  v491MobileLayoutMigrated: boolean;
  /** v4.6 F5 — show the Saved Views panel (left sidebar, below the file tree).
   *  Lists persistent filtered note lists from `.solomd/views/*.yml`. Default
   *  off so the panel only appears once the user opts in / creates a view. */
  showViewsPanel: boolean;
  /** Master toggle that hides the right side sidebar (Outline / Backlinks /
   *  Tags / History / Agent Panel) without forgetting which individual panes
   *  the user had on. Default false (= sidebar visible whenever any pane is
   *  enabled, i.e. legacy behavior). Set true via the toolbar close button,
   *  the ⌥⌘B shortcut, or the command palette to hide it; toggling again
   *  restores all previously-enabled panes in their previous state. */
  rightSidebarHidden: boolean;
  /** #647 — Right sidebar layout: `'tabs'` (vertical icon rail + single full-height
   *  active pane) or `'stack'` (legacy multi-pane vertical stack with splitters). */
  rightSidebarLayout: 'tabs' | 'stack';
  /** #647 — Active pane id when `rightSidebarLayout === 'tabs'`. */
  activeRightTab: string;
  livePreview: boolean;
  v503SourceModeMigrated?: boolean;
  // Editor super features
  spellCheck: boolean;
  focusMode: boolean;
  /** #346: hide the toolbar's buttons for a distraction-free, keyboard-only
   *  setup. The window strip (drag area, file name, window controls and the
   *  Windows menubar) stays. Where the OS draws the title bar, the whole
   *  toolbar goes. */
  toolbarHidden: boolean;
  /** #208: hide the in-window top menubar (`File Edit Paragraph ...`) on
   *  custom-titlebar platforms (Windows). */
  hideMenuBar: boolean;
  /** #318: show text labels next to toolbar icons (icon + label mode). */
  toolbarShowLabels: boolean;
  /** #622: on Windows custom-titlebar, place the toolbar right after the menubar
   *  so the tab bar row has 100% width for open tabs. */
  toolbarInTitlebar: boolean;
  /** #975: on Windows custom-titlebar, merge the open tab strip directly into
   *  the titlebar alongside the menubar & controls, reclaiming a full chrome row. */
  mergeMenuAndTabBar: boolean;
  /** #975: show the "最近 / Recent" entry in the left sidebar (default on). */
  showSidebarRecent: boolean;
  /** #975: keep a dedicated Settings gear button row at the bottom of the left
   *  sidebar (default off — Settings is placed compactly in the sidebar top bar
   *  so an otherwise empty 44px footer doesn't waste vertical space). */
  showSidebarFooterSettings: boolean;
  /** #622 / #665: ordered list of visible toolbar action IDs (built-in or `cmd:<id>`). */
  toolbarItems: string[];
  /** #665: optional user-selected custom icon name per toolbar item ID. */
  toolbarItemIcons: Record<string, string>;
  /** #653: right-sidebar Snippets panel visibility. */
  showSnippetsPanel: boolean;
  /** #671: window position restore mode when saved bounds are partially off-screen. */
  windowRestoreMode: 'clamp' | 'keep' | 'center';
  /** #672: automatically group open tabs by their parent folder. */
  autoGroupTabsByFolder: boolean;
  /** #672: automatically open sibling supported files when opening a note. */
  autoOpenSiblingFiles: 'off' | 'all' | 'folders';
  /** #672: newline/comma-separated folder paths when autoOpenSiblingFiles === 'folders'. */
  autoOpenSiblingFolders: string;
  /** #672: comma-separated extensions to auto-open (e.g. `.md,.markdown,.txt`). */
  autoOpenSiblingExtensions: string;
  /** #674: machine-local persistent UUID (never synced to cloud) for multi-device sync guard. */
  deviceId: string;
  /** #479: hide the top mobile status-bar reservation for full-screen immersion. */
  mobileHideStatusBar: boolean;
  typewriterMode: boolean;
  /** One-time tips when Markdown formatting is typed by hand (useFormatHints). */
  formatHints: boolean;
  /** Hint keys already shown — `bold`, `heading`, … Never shown twice. */
  formatHintsSeen: string[];
  vimMode: boolean;
  /** #492: automatically switch to ASCII input method on Vim Normal mode and restore on Insert mode. */
  vimAutoSwitchIm: boolean;
  /** #492: user-defined .vimrc mappings (e.g. `inoremap jj <Esc>`, `nnoremap H ^`). */
  vimrc: string;
  /** Windows only: 'auto' (default — CodeMirror on WebView2 154+, the
   *  IME-safe native textarea below that), 'native' or 'codemirror' (#328,
   *  #344). Vim mode forces CodeMirror regardless. Ignored elsewhere. */
  windowsEditorEngine: WindowsEditorEngine;
  /** True once the user picked native/CodeMirror themselves. Before `auto`
   *  existed every install stored 'native' (the old default), so a stored
   *  'native' without this flag is not a choice and becomes 'auto'. */
  windowsEditorEngineExplicit: boolean;
  uiFontSize: number;
  language: AppLanguage;
  autoCheckUpdate: boolean;
  /** Discussion #816 — Automatically relaunch SoloMD and restore pre-upgrade session after installing an update (default ON). */
  autoRelaunchAfterUpdate: boolean;
  // Preview layout
  previewFitWidth: boolean;
  /** v4.10 issue #165 — preview/reading content column width in px (was a
   *  hardcoded 760px). Clamped 480–1600; `previewFitWidth` still overrides
   *  to full-bleed when on. */
  previewMaxWidth: number;
  /** v4.10 issue #163 — PlantUML fences render via a PlantUML server (the
   *  diagram SOURCE is sent to it, so this is opt-in and off by default to
   *  honor local-first; point `plantumlServer` at a self-hosted instance to
   *  keep everything on your network). */
  plantumlEnabled: boolean;
  plantumlServer: string;
  // #109 — constrain the editor pane to a centered readable column instead of
  // letting long lines stretch the full window width.
  limitEditorWidth: boolean;
  // Custom CSS theme override (path to a .css file on disk)
  customCssPath: string;
  // Anonymous telemetry (Aptabase). Defaults true but user can opt out.
  telemetryEnabled: boolean;
  // First-run banner dismissal. Shown once, never again.
  telemetryNoticeAck: boolean;
  // Restore previously-open tabs + pane layout at startup (default: true).
  restoreSession: boolean;
  // Scope open tabs to the active workspace folder (default: true). Each
  // folder remembers its own tabs, so opening folder A never resurfaces
  // folder B's accumulated tabs, and multiple windows on different folders
  // don't clobber one shared tab blob. Unsaved + untitled tabs always follow
  // the user across workspaces so no in-progress work is lost.
  perWorkspaceTabs: boolean;
  // When a file watched by SoloMD is modified by another program (other
  // editor, git checkout, sync client), reload the buffer automatically
  // if the tab has no unsaved changes. Default on. Dirty tabs always
  // show the reload/overwrite/cancel dialog regardless of this setting —
  // we never silently throw away the user's in-progress edits.
  autoReloadExternalChanges: boolean;
  // When the app window loses focus (user switches to another app/window),
  // silently save every dirty tab that's already backed by a file. Untitled
  // tabs are skipped — they'd otherwise pop a Save-As dialog on blur. Default
  // off so the explicit-⌘S mental model stays the default.
  autoSaveOnBlur: boolean;
  // Opening a file from the toolbar/menu spawns a new Tauri window instead
  // of a new tab in the current window. Default off.
  openFileInNewWindow: boolean;
  // After opening a file, point the file tree sidebar at its parent folder
  // (and reveal the sidebar if hidden). Default off.
  revealInFileTreeOnOpen: boolean;
  // Clicking a Markdown link to a local NON-document file (e.g.
  // `[x](./report.pdf)`) opens it with the OS default app (Typora/Obsidian
  // style) instead of converting it to Markdown via markitdown. Applies to
  // links only (file-tree double-click keeps converting). Default on — a
  // link click reads as "open this file". Turn off to convert instead.
  openLinkedFilesExternally: boolean;
  // #894 — Float the table toolbar over the active cell instead of the table
  // center, so editing cells at the edges doesn't require a long mouse trip.
  // Default off because a bar that jumps with fast keyboard navigation can
  // distract some writers.
  tableToolbarFollowCell: boolean;
  // #889 — Clicking a rendered chart opens the lightbox zoom overlay.
  // Default off: accidental clicks were interrupting reading; zoom is still
  // reachable from the chart context menu.
  chartClickToZoom: boolean;
  // 自动转换中英文标点 — when on, pasting text converts punctuation to the
  // configured style (`punctuationTarget`). Default off.
  punctuationAutoConvert: boolean;
  // 打字时实时自动转换中英文标点 — when on, typing punctuation in prose
  // converts to `punctuationTarget` (protecting code/math/URLs/Markdown syntax). Default off.
  punctuationAutoConvertOnType: boolean;
  punctuationTarget: 'zh' | 'en';
  // First-launch welcome tour: opened automatically once. Don't reopen.
  welcomeShown: boolean;
  // v4.0 first-run agent setup wizard. Shown once after the welcome tour to
  // route the user into BYOK or Ollama. Re-openable from Settings → AI.
  agentWizardSeen: boolean;
  // v2.0 F1: show the Backlinks panel (right of editor) for markdown docs.
  showBacklinks: boolean;
  // v4.6 F3: show the Relationships panel (typed forward + inverse edges).
  showRelationships: boolean;
  // v2.0 F2: CodeMirror Hunspell spell-check (separate from browser-native `spellCheck` above).
  spellcheckEnabled: boolean;
  // v2.0 F3: daily notes (master toggle so users who don't keep a daily
  // journal can hide the "Today / 今日" button in the sidebar & tags panel).
  dailyNotesEnabled: boolean;
  dailyNotesFolder: string;
  dailyNotesFormat: string;
  dailyNotesTemplate: string;
  // #850 — one-time upgrade of the pre-#830 flat default to `YYYY/MM/…` so
  // existing installs start grouping new daily notes by year/month.
  dailyNotesLayoutMigrated: boolean;
  // #859 — per-document opt-in for scripts inside the sandboxed HTML preview
  // (absolute file path -> enabled). Persisted so switching Preview/Reading
  // no longer resets the toggle.
  htmlPreviewAllowScripts: Record<string, boolean>;
  // #1029 — per-document opt-in for local-service access (fetch/WebSocket to
  // localhost + optional user-approved origins inside the sandboxed preview).
  htmlPreviewLocalAccess: Record<string, { enabled: boolean; origins: string[] }>;
  // #571 — automatically update workspace wikilinks and relative Markdown
  // links when renaming or moving files/folders inside the workspace.
  autoUpdateLinksOnRename: boolean;
  showTagsPanel: boolean;
  // Workspace-wide task panel: every `- [ ]` in the vault, grouped by file.
  showTasksPanel: boolean;
  // v4.6 F4: Neighborhood — per-note relationship explorer pane (frontmatter
  // wikilink groups + inverse scan + body backlinks).
  showNeighborhood: boolean;
  // v4.6 F2: Types sidebar pane (types-as-lenses). Notes with `type:<Name>`
  // grouped into collapsible first-class sidebar sections.
  showTypesPanel: boolean;
  // v4.0 pillar 1: Inline Agent Panel — chat-with-vault sidebar.
  showAgentPanel: boolean;
  // v4.0 release migration marker: set on first launch after upgrading
  // to v4.0. If absent or false, `load()` force-enables `showAgentPanel`
  // once so users coming from v3.6.x or any v4-beta build (where the
  // default was false) actually see the marquee feature instead of an
  // unchanged sidebar. After the migration the user is free to toggle
  // it off via the command palette and the choice sticks.
  v4AgentPanelMigrated: boolean;
  // v4.0 pillar 1: when true, the agent can call write_note / append_to_note
  // from chat. Default off — the agent is read-only by default.
  agentAllowWrite: boolean;
  // v4.0 pillar 1: max number of LLM ↔ tool round-trips per chat turn.
  // Cap protects against a runaway tool loop. C3.2 default is 8.
  agentToolLoopCap: number;
  // Width (in px) of the right/left side sidebar that hosts Outline /
  // Backlinks / Tags / History / Agent Panel. The agent panel needs more
  // room than read-only browsing; user-resizable via the drag handle.
  sideSidebarWidth: number;
  // Width (in px) of the left file tree sidebar. User-resizable via drag handle.
  fileTreeWidth: number;
  // v2.0 F4: BYOK AI rewrite. `aiProvider` is a stable id from
  // ai-providers.ts PROVIDERS — widened to string to avoid breaking when
  // new providers land.
  aiEnabled: boolean;
  aiProvider: string;
  aiModel: string;
  aiModels: Record<string, string>;
  aiBaseUrl: string;
  aiBaseUrls: Record<string, string>;
  aiSavedProfiles: SavedAiModelProfile[];
  aiActiveProfileId: string;
  aiThinkingEffort: ThinkingEffort;
  aiAssistantMode: AiAssistantMode;
  // #884 — user-added quick commands (命令标题 + 提示词) shown in the AI
  // rewrite submenus and the custom-prompt dialog.
  aiRewriteShortcuts: AiRewriteShortcut[];
  // #327: Optional custom background, text, highlight & active-line color overrides for light and dark theme families.
  customBgLight: string;
  customTextLight: string;
  customBgDark: string;
  customTextDark: string;
  customHighlightLight: string;
  customHighlightDark: string;
  customActiveLineLight: string;
  customActiveLineDark: string;
  // #588 — Independent custom code-block and blockquote background colors.
  customCodeBgLight: string;
  customCodeBgDark: string;
  customQuoteBgLight: string;
  customQuoteBgDark: string;
  // #415 / #497: Optional persistent Markdown formatting toolbar row.
  showFormattingBar: boolean;
  // #519: Optional dedicated full-width row for the tab bar instead of sharing the header row.
  separateTabBarRow: boolean;
  // v2.0 F5: Pandoc + citations
  workspaceBibliography: string;
  workspaceCsl: string;
  // v2.2: AutoGit per-note version history
  autoGitEnabled: boolean;
  autoGitDebounceSeconds: number;
  /** #129: generate concise AI commit messages for AutoGit snapshots when AI is configured. */
  autoGitAiMessage: boolean;
  /** Show the History pane in the right sidebar. v4.0.2: decoupled from
   *  autoGitEnabled so users can hide just the panel without disabling git
   *  sync entirely (issue #55 — Agent + History fighting for vertical space
   *  during conflict resolution). Defaults to true so existing AutoGit
   *  users see no behavior change. */
  showHistoryPanel: boolean;
  /** v4.6 F1 — show the Properties inspector pane (frontmatter editor) in the
   *  right sidebar. Toggled via ⌘⇧I / command palette. */
  showInspector: boolean;
  /** v4.0.2 — per-pane heights in the right sidebar (issue #6 / #52 / #55).
   *  Map of pane id → flex-basis pixels. Panes without an entry use
   *  proportional flex grow (legacy behavior). Once the user drags a
   *  splitter the touched panes get explicit pixel heights. */
  rightSidebarPaneHeights: Record<string, number>;
  // v2.3: Local RAG / semantic search. Off by default — when on, the
  // workspace is scanned + embedded into <workspace>/.solomd/embeddings.sqlite.
  ragEnabled: boolean;
  // v2.4: when on, opening any tab on iPad / iPhone snaps view mode to
  // `reading` (no editor chrome — just the rendered prose). Defaults to
  // `true` on iOS, `false` everywhere else. Esc / Cmd+Shift+R still
  // toggles back into edit mode for power users.
  readingByDefaultOnMobile: boolean;
  // v2.4: last view mode the user was in before they entered reading mode.
  // Persisted so Esc / the close-button restores their previous workspace
  // even across reloads. Never set to 'reading' — sentinel only.
  lastNonReadingViewMode: ViewMode;
  // #459: last view mode the user was in before entering preview mode, so
  // `view.togglePreview` flips back to their editing mode (`liveEdit`/`edit`/`split`).
  lastNonPreviewViewMode: ViewMode;
  // #909: last view mode the user was in before entering whole-note mindmap mode.
  lastNonMindmapViewMode: ViewMode;
  // #458: WebDAV workspace sync configuration (Nutstore / Nextcloud / AList / Synology).
  webdavEnabled: boolean;
  webdavUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  webdavRemotePath: string;
  webdavEncrypted: boolean;
  webdavPassphrase: string;
  webdavAutoSync: boolean;
  webdavAutoSubdir: boolean;
  webdavCategorizeFiles: boolean;
  // Local personal cloud drive backup & sync directory (百度网盘 / 阿里云盘 / 夸克网盘 / OneDrive / iCloud / 坚果云).
  cloudVaultDir: string;
  cloudVaultPassphrase: string;
  cloudVaultAutoSync: boolean;
  cloudVaultEncrypted: boolean;
  cloudVaultAutoSubdir: boolean;
  cloudVaultCategorizeFiles: boolean;
  // Direct Personal Cloud Drive OpenAPI backup & sync (百度网盘 / 阿里云盘 / OneDrive / Dropbox / Google Drive / Cloudflare R2).
  cloudApiProvider: 'baidu' | 'alipan' | 'onedrive' | 'dropbox' | 'gdrive' | 'r2';
  cloudApiToken: string;
  cloudApiClientId: string;
  cloudApiClientSecret: string;
  cloudApiRemotePath: string;
  cloudApiPassphrase: string;
  cloudApiAutoSync: boolean;
  cloudApiSyncMode: 'folder' | 'bundle';
  cloudApiEncrypted: boolean;
  cloudApiAutoSubdir: boolean;
  cloudApiCategorizeFiles: boolean;
  cloudR2Endpoint: string;
  cloudR2Bucket: string;
  cloudR2AccessKeyId: string;
  cloudR2SecretAccessKey: string;
  // Local & Cloud Sync version snapshot retention settings
  syncMaxVersions: number;
  autoSnapshotOnSave: boolean;
  // #531 — Registered sync vaults ("笔记库管理") so auto-sync only runs for
  // designated vault folders and saving an external file never triggers sync.
  syncVaults: SyncVaultEntry[];
  syncOnlyRegisteredVaults: boolean;
  /** #877 — Per-folder Git sync targets under the workspace root; each main
   *  folder can be bound to a different Git remote/provider. */
  gitSyncTargets: GitSyncTarget[];
  // #535 / #359 / #505 / #798 — Custom export dialog remembered directory & format.
  lastCustomExportDir: string;
  lastCustomExportFormat: 'pdf' | 'pdf-image' | 'html' | 'docx' | 'epub' | 'odt' | 'latex' | 'rtf' | 'png' | 'textpack' | 'mdz';
  // v2.5 F2: writing stats — show the per-doc word/char goal pill in the
  // status bar. Off-by-default-ish: the pill stays inert unless the doc's
  // YAML front matter sets a `goal:` key, so this toggle is a hard kill
  // switch for the whole feature rather than a daily-use opt-in.
  showWritingStats: boolean;
  // v2.5 F2: optional "Today: 1,200 words across 3 docs" bauble in the bottom
  // right of the status bar. Stretch goal — defaults off because most users
  // care about per-doc progress, not workspace-wide.
  showWorkspaceDailyTotal: boolean;
  // v2.5 F3: PDF / print export defaults. When a field is the empty string
  // / `null` we fall back to whatever the webview / jsPDF chose (i.e. the
  // pre-v2.5 behavior). YAML front matter `pdf:` block on a doc overrides
  // these per-document.
  pdfDefaults: PdfDefaults;
  // v2.5 F4: Pomodoro / focus session timer.
  pomodoroShowControls: boolean;
  pomodoroAutoEngageFocus: boolean;
  pomodoroDefaultMinutes: 25 | 50 | 90 | number;
  // v2.5 F7: Affine/Notion-style "/" slash command popup in the markdown
  // editor. Default ON — can be turned off for users who don't like
  // the keyboard interception.
  slashCommandsEnabled: boolean;
  fenceLanguageSuggestions: boolean;
  // v3.6: PNG export — show "Created with SoloMD · solomd.app" footer
  // under the rendered note. Default ON (mild self-promotion is fine
  // for a free MIT app), but explicitly toggleable in Settings → Export
  // for users who don't want the watermark on screenshots they share.
  imageExportBranding: boolean;
  // #570 / #572 — Standalone HTML & PDF export includes a left bookmark
  // navigation tree (and global search panel in HTML).
  exportHtmlWithNav: boolean;
  // #574 — Paginated HTML export (`<section class="page">`), splitting notes
  // into per-note sections when `exportHtmlWithNav` is enabled.
  exportHtmlPaginated: boolean;
  // #598 — Show "< Previous / Next >" topic navigation buttons on paginated HTML sections.
  exportHtmlTopicNav: boolean;
  // #584 — HTML export content max-width in px on desktop (`0` = unlimited).
  exportHtmlContentWidth: number;
  // #572 — Include a Table of Contents page (with page numbers) at the start
  // of exported documents.
  exportIncludeTocPage: boolean;
  // #624 / #686 — Alignment of images, diagrams, and display math blocks in exported
  // HTML / EPUB / PDF / Word documents (`left` | `center` | `right`).
  exportMediaAlign: 'left' | 'center' | 'right';
  // #684 — Alignment of images, diagrams, and display math in Live Edit, Preview, and Reading views.
  editorMediaAlign: 'left' | 'center' | 'right';
  // #691 — Automatically apply 2-CJK-char first-line paragraph indent on DOCX export.
  docxFirstLineIndent: boolean;
  // #606 — Format used when saving pasted clipboard images into the vault (`png` | `webp` | `jpg`).
  pastedImageFormat: PastedImageFormat;
  // Multi-line paste behavior inside list items: align lines 2+ as soft breaks
  // (default) or convert each pasted line into a sibling list item.
  listMultiLinePasteMode: 'softBreak' | 'listItems';
  // v4.3.0: global UI zoom (scales the entire app — editor, preview, chrome,
  // sidebars, modals). Helpful on high-DPI screens where everything renders
  // too small even at the OS default scale. Range 0.75x – 2.5x. Wired via
  // `document.documentElement.style.zoom`, which Chromium / WebKit / wry all
  // support. Bound to ⌘=, ⌘-, ⌘0 shortcuts. Issue #72.
  globalZoom: number;
  // #215 — whether Ctrl/Cmd + wheel (and trackpad pinch, which arrives as a
  // ctrlKey wheel event) zooms the whole UI. On by default since v4.6.2, but
  // on macOS Cmd is held so often that an incidental trackpad drift would
  // rescale the app; this lets those users switch the gesture off entirely
  // while keeping ⌘= / ⌘- / ⌘0.
  wheelZoomEnabled: boolean;
  // v4.3.0: show line numbers next to each line of code in the rendered
  // preview (and Pandoc/PDF/PNG exports — they all share the preview HTML).
  // Default off so existing exports don't surprise anyone. Issue #65.
  codeBlockLineNumbers: boolean;
  // #751 — Opt-in local fenced code block execution (default OFF for security).
  codeBlockRunEnabled: boolean;
  codeBlockRunTimeoutSec: number;
  codeBlockRunMaxLines: number;
  // Quick capture: a system-wide hotkey that opens a small box, takes a line
  // of text and files it in the Inbox without bringing the app forward. The
  // chord is an OS-level accelerator (Tauri's spelling, e.g.
  // `CmdOrCtrl+Alt+Shift+M`), not one of the rebindable in-app shortcuts, because
  // it has to work while another application is focused.
  quickCaptureEnabled: boolean;
  quickCaptureShortcut: string;
  // DOCX export template: which of the built-in presets (plain / report /
  // academic) a Word export starts from. A per-document `docx:` front-matter
  // block overrides individual keys, the same way `pdf:` does.
  docxPreset: 'plain' | 'report' | 'academic';
  // #553 — Optional user-supplied .docx used as a Word "reference doc".
  // Its styles / theme / page setup are merged into every generated DOCX.
  // Empty means the built-in presets alone decide the look.
  docxReferenceDoc: string;
  // #503 — Optional default export directory. When empty, exports default to
  // the current note's own directory (#260).
  defaultExportDir: string;
  // Print / system-PDF palette, independent of the app theme. Printing in a
  // dark theme put a dark slab on paper and wasted ink; `light` (the default)
  // always prints on white, `dark` prints the dark palette on purpose, and
  // `follow` keeps whatever theme the app is in.
  printTheme: 'light' | 'dark' | 'follow';
  // Heading folding in the editor: fold arrows in the gutter, the fold
  // keymap, and the "fold to level N" commands. On by default — a long
  // document is barely navigable without it — but it adds a gutter column, so
  // it can be switched off.
  foldingEnabled: boolean;
  // #937 — Show heading fold toggles (`⌄` / `›`) in Preview / Reading mode.
  // Can be switched off independently of editor folding for clean typography.
  showPreviewHeadingFold: boolean;
  // #178: soft-wrap long lines inside fenced code blocks in the preview
  // instead of a horizontal scrollbar. Default off (scroll preserves exact
  // code layout); print/PDF always wraps regardless — paper can't scroll.
  codeBlockWrap: boolean;
  // #182: show full file names in the Explorer tree (wrapped across lines)
  // instead of the default middle-ellipsis truncation.
  explorerFullNames: boolean;
  // #338 — folders in the Explorer open on a double click instead of a single
  // one (a single click then only selects the folder, e.g. as the target of
  // "new file"). Files always open on a single click. Default off.
  explorerDoubleClickFolders: boolean;
  // #333 — the Explorer follows the active document: switching tabs (or
  // opening a file) expands the file's folders and scrolls its row into view,
  // like an IDE's "always select opened file". Default on. It never re-roots
  // the workspace: a file outside it is simply not followed.
  explorerFollowActive: boolean;
  explorerDoubleClickFiles: boolean;
  explorerShowFolderCount: boolean;
  v507HighlightLineMigrated: boolean;
  // Show dot-files / dot-folders in the Explorer tree. Off by default: a
  // vault's `.git`, `.obsidian` and friends are noise for most people. On,
  // they're reachable from inside the app instead of only from Finder.
  explorerShowHidden: boolean;
  // #279: in split view, tint the preview pane a shade apart from the editor
  // so the two panels aren't identical surfaces. Off by default — it changes
  // how the app looks, which is not something to do to everyone in a patch.
  distinctSplitPanes: boolean;
  // Split view: keep the preview following the editor as you type and scroll
  // (the default). Off, the two panes are independent — no scroll sync, and
  // the preview only re-renders from what was last saved to disk.
  splitLiveSync: boolean;
  // #367: editor share of the split view, in percent (the preview gets the
  // rest). Dragging the divider sets it; double-click resets to 50.
  splitRatio: number;
  // #282: show only these file extensions in the Explorer tree (lower-case,
  // no dot; '' is the no-extension bucket). Empty = show everything. It
  // persists, so the tree carries a permanent banner whenever it is set —
  // a filter you can't see is indistinguishable from missing files.
  explorerExtFilter: string[];
  // #342: file-tree order, per workspace folder (key = absolute folder path).
  // A folder without an entry sorts by name, as it always did.
  explorerSortByFolder: Record<string, TreeSortMode>;
  // #141 (4.8.10): render a single newline as a real line break (Typora-like)
  // in preview / live editor / every export. Default ON — CJK users write
  // one-sentence-per-line and expect it to hold; standard blank-line
  // paragraphs render identically either way. OFF = strict CommonMark
  // soft-break (newline collapses to a space).
  markdownHardBreaks: boolean;
  // #216: rewrite straight quotes to curly ones in preview/exports
  // (markdown-it `smartquotes`). Default OFF — CJK font fallbacks draw
  // U+2019 fullwidth ("test'　s"), and the preview should match the typed
  // source unless the user opts into typographic quotes.
  // #246 — Hunspell dictionary to load. Only en_US ships with the app; any
  // `<code>.aff`/`.dic` pair the user drops into `<config>/dictionaries/`
  // becomes selectable. Kept separate from the UI `language` setting: people
  // routinely run an English interface while writing Spanish.
  spellcheckLang: string;
  // LanguageTool grammar / style checking (lib/languagetool.ts). Off by
  // default: 'local' talks to a server the user runs, 'premium' and 'public'
  // send text to languagetool.org, which Settings states plainly. The Premium
  // API key lives in the OS keychain, never here.
  ltMode: LtMode;
  ltLocalUrl: string;
  /** Premium account e-mail (LanguageTool's `username`). */
  ltUsername: string;
  /** 'auto' or a LanguageTool code (`de-DE`); a note's front matter `lang:` wins. */
  ltLanguage: string;
  ltMotherTongue: string;
  /** With 'auto': variants to prefer, e.g. `en-GB,de-DE`. */
  ltPreferredVariants: string;
  ltLevel: 'default' | 'picky';
  ltDisabledRules: string[];
  /** Words the user accepted from a LanguageTool spelling match. */
  ltUserWords: string[];
  /** Check the whole note in the background, not just what's on screen. */
  ltCheckWholeDoc: boolean;
  smartQuotes: boolean;
  /** #180 — per-action shortcut overrides. Only what the user changed is
   *  stored; a `null` value means they unbound the action entirely, and a
   *  list keeps several chords (the Typora / Word preset uses one). */
  keybindings: Record<string, string | string[] | null>;
  // #251 — `c4ca303` (#216) flipped the *default* to false, but `load()` does
  // `{...defaults(), ...parsed}`, so every install that already had `true`
  // saved kept it. Those users went on seeing U+2019 drawn fullwidth by a CJK
  // font fallback and reported the same "space after the apostrophe" bug
  // again. One-time marker that turns it off once for them.
  smartQuotesOptInMigrated: boolean;
  /** #347 — one-time: a saved `pdfDefaults.pageSize` of `A4` from before
   *  `Auto` existed was the untouched default, not a choice. */
  pdfPageSizeAutoMigrated: boolean;
  /** #515 — one-time: `pdfDefaults.toc` used to default to `false` and is
   *  stored inside the whole `pdfDefaults` blob. Flip it on once. */
  pdfTocDefaultOnMigrated: boolean;
  // Promote plain numbered-section lines (`6.2 出口许可证管理目录`,
  // `6.2.1 …`) to headings whose level tracks the numbering depth. Off by
  // default — the promotion is heuristic (a line opening with a decimal like
  // `3.14 …` also matches), so CJK-report users opt in.
  markdownAutoNumberHeadings: boolean;
  // v4.3.0: user-customisable order of the right-sidebar panes. Each entry
  // is a pane id (search / outline / backlinks / tags / history / agent).
  // Default matches the pre-v4.3.0 hardcoded order. Panes not in the list
  // (newly added in a future release) get appended to the end so the user's
  // saved layout isn't blown away by a SoloMD update. Issue #57b.
  rsPaneOrder: string[];
  // v4.3.0: preview-pane font size (px). Decoupled from editor `fontSize`
  // so users can tune editor density and preview readability separately
  // (PR #74 — yzcj105). Bound to ⌃⌘+/⌃⌘-/⌃⌘0; the editor axis (existing
  // `fontSize`) is bound to ⌘⇧+/⌘⇧-/⌘⇧0. Range 10–32.
  previewFontSize: number;
  /** v4.3.5 — where to write images pasted/dropped into the editor.
   *  - `shared` (default): one `_assets/` folder per directory. All notes in
   *    that dir share it. Matches pre-v4.3.5 behavior; safe for legacy vaults.
   *  - `per-file`: each note gets its own `<basename>.assets/` folder next to
   *    the .md. Moving / renaming the note moves the folder with it
   *    (handled in `fs_rename` on the Rust side, which also rewrites
   *    `<oldStem>.assets/...` link refs inside the file body when the stem
   *    changes). Better when notes get reshuffled often; clutters the file
   *    tree if every note has images. Issue: user feedback 2026-05-26.
   */
  attachmentMode: 'shared' | 'per-file' | 'custom' | 'base64';
  // #7 (顾河) — Typora-style custom path template for `custom` attachment mode.
  // Supports `${filename}` (the note's name without extension). Relative
  // templates (`./images/${filename}/`, `assets/`) resolve against the note's
  // folder; an absolute path is used as-is. Default mirrors Typora's default.
  attachmentCustomPath: string;
  // #88 — folder name for `shared` attachment mode (default `_assets`). Used
  // only when attachmentMode is 'shared'; per-file mode always uses
  // `<stem>.assets/`. Empty string falls back to `_assets`.
  assetsDirName: string;
  // ── Image upload / 图床 (external image hosting) ───────────────────────────
  // Like Typora / MarkText: instead of (or alongside) copying a pasted/dropped
  // image into the local attachments folder, upload it to an image host and
  // insert the returned URL. `none` = current local-only behavior. The actual
  // upload runs in the Rust `upload_image` command; the per-backend fields below
  // are forwarded to it. See `lib/image-upload.ts` for the config builder.
  imageUploader: 'none' | 'picgo' | 'command' | 'smms' | 's3' | 'github';
  // Auto-upload pasted/dropped images. When false, images still save locally and
  // the user uploads later via the command palette ("Upload local images…").
  imageUploadOnPaste: boolean;
  // Keep a local copy in the attachments folder too (link still points at the
  // uploaded URL). When false, only a temp copy is made for the upload.
  imageUploadKeepLocal: boolean;
  // PicGo app's built-in HTTP server endpoint.
  picgoEndpoint: string;
  // Custom uploader command template; `{path}` is replaced with the image file.
  imageUploadCommand: string;
  // SM.MS API token (optional; empty = anonymous upload).
  smmsToken: string;
  // S3-compatible (AWS S3 / Aliyun OSS / Tencent COS / Cloudflare R2 / MinIO).
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3PathPrefix: string;
  s3CustomDomain: string;
  s3UsePathStyle: boolean;
  // GitHub repo as an image host (served via raw.githubusercontent or jsDelivr).
  ghImageRepo: string;
  ghImageBranch: string;
  ghImageToken: string;
  ghImagePathPrefix: string;
  /** #847 — optional custom save directory template (e.g. `images/{y}/{m}/`). */
  ghImageDirTemplate: string;
  /** #847 — optional custom filename template (e.g. `{y}{m}{d}{h}{i}{s}{ms}-{origin}`). */
  ghImageFilenameTemplate: string;
  ghImageCdn: 'raw' | 'jsdelivr';
  // v4.6 F6 — Inbox workflow. Master opt-out for the whole inbox surface
  // (file-tree row, status-bar pill, dedicated InboxView, ⌘E auto-advance).
  // Default on — mirrors Tolaria's per-vault InboxConfig.explicitOrganization,
  // but stored locally (not in files). When off, ⌘E falls back to the plain
  // `inbox: true|false` toggle and the InboxView / inbox filter are hidden.
  inboxWorkflowEnabled: boolean;
  // v4.6 F6 — when on, marking a note organized (⌘E) inside the inbox context
  // (InboxView open or inbox filter active) auto-advances to the next inbox
  // note. Default on. Matches Tolaria's auto_advance_inbox_after_organize.
  autoAdvanceInboxAfterOrganize: boolean;
  // v4.3.0 PR #75 (beihai23) — transient (not persisted) snapshot of the
  // right-sidebar pane visibility taken when the sidebar is hidden, so
  // toggling it back on can restore the exact previous layout instead of
  // leaving the user with a blank sidebar.
  _rsPanesBeforeHide: {
    showBacklinks: boolean;
    showRelationships: boolean;
    showTagsPanel: boolean;
    showTasksPanel?: boolean;
    showNeighborhood: boolean;
    showTypesPanel: boolean;
    showHistoryPanel: boolean;
    showInspector?: boolean;
    showAgentPanel: boolean;
    tasks?: boolean;
    inspector?: boolean;
  } | null;
}

/** v2.5 PDF / print export defaults. */
export interface PdfDefaults {
  /** Page size preset (`A4` / `A5` / `Letter` / `Legal`) or `Custom`.
   *  `Auto` (#347, the default) = don't set one; the print dialog decides.
   *  Before `Auto` existed the default was `A4`, and an untouched `A4` meant
   *  the same thing — so picking A4 on purpose was indistinguishable from not
   *  choosing, and TOC page numbers (which need a known page size) could
   *  never be switched on for A4. */
  pageSize: 'Auto' | 'A4' | 'A5' | 'Letter' | 'Legal' | 'Custom';
  /** Custom page width in mm — only consulted when `pageSize === 'Custom'`. */
  customWidthMm: number;
  /** Custom page height in mm — only consulted when `pageSize === 'Custom'`. */
  customHeightMm: number;
  /** Margin preset (`Narrow` 10mm / `Normal` 15mm / `Wide` 25mm / `Custom`). */
  margin: 'Narrow' | 'Normal' | 'Wide' | 'Custom';
  /** Custom margins in mm — only consulted when `margin === 'Custom'`. */
  customMarginTopMm: number;
  customMarginRightMm: number;
  customMarginBottomMm: number;
  customMarginLeftMm: number;
  /** Font family for body text. Empty string = let the PDF stylesheet decide. */
  fontFamily: string;
  /** Font size in pt (9-16). */
  fontSize: number;
  /** When true, append a page-number footer. */
  footer: boolean;
  /** Code-block syntax highlighting in PDF: match preview / always light / always dark. */
  codeTheme: 'preview' | 'light' | 'dark';
  /** #347 — start the text PDF with a table-of-contents page. */
  toc: boolean;
}

export function defaultPdfDefaults(): PdfDefaults {
  return {
    pageSize: 'Auto',
    customWidthMm: 210,
    customHeightMm: 297,
    margin: 'Normal',
    customMarginTopMm: 15,
    customMarginRightMm: 15,
    customMarginBottomMm: 15,
    customMarginLeftMm: 15,
    fontFamily: '',
    fontSize: 11,
    footer: true,
    codeTheme: 'preview',
    toc: true,
  };
}

/**
 * Make sure the right sidebar has something to draw, and report whether it
 * now does. Supplied by the shell (App.vue), which owns the per-pane rules —
 * asking it beats re-deriving them here, and it keeps this store from
 * importing the tabs store it already imports back.
 *
 * Why it exists: the strip only renders when at least one pane can draw, and
 * most panes need a workspace folder (Backlinks also needs a markdown tab).
 * On a fresh install with no folder open, Backlinks and Tags — the two panes
 * on by default — can draw nothing, so toggling the strip flipped a flag and
 * changed nothing on screen in either direction. The toolbar button, its
 * shortcut and the palette entry all read as dead until the user happened to
 * switch on the Outline, the one pane that needs only a markdown tab.
 */
let rightSidebarShell: {
  /** Is the strip on screen right now? */
  visible: () => boolean;
  /** Switch something on that can actually draw; false if nothing can. */
  ensureRenderable: () => boolean;
} | null = null;

export function setRightSidebarShell(shell: {
  visible: () => boolean;
  ensureRenderable: () => boolean;
}) {
  rightSidebarShell = shell;
}

function defaults(): Settings {
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return {
    theme: prefersDark ? 'dark' : 'light',
    mermaidStyle: 'native',
    // New installs follow the OS; load() keeps it off for a stored blob that
    // predates the option, so an existing explicit choice is never undone.
    followSystemTheme: true,
    // 5.0 (docs/v5-ui-spec.md §5) — new installs open in live edit, in the
    // system face at 16px, without line numbers. Saved settings are never
    // rewritten: these only fill keys a stored blob does not have.
    viewMode: 'liveEdit',
    startupViewMode: null,
    fontSize: 16,
    fontFamily: DEFAULT_EDITOR_FONT,
    lineHeight: 1.8,
    paragraphSpacing: 0.9,
    letterSpacing: 0.02,
    wordWrap: true,
    showLineNumbers: false,
    scrollbarStyle: 'slim',
    showEditorMinimap: false,
    v580EditorMinimapDefaultOffMigrated: true,
    showPreviewMinimap: false,
    minimapWidth: 72,
    sourceLineNumbers: true,
    renderStyle: 'default',
    solidCursor: false,
    selectionBubble: true,
    formatBar: true,
    v535FormatBarDefaultOnMigrated: true,
    alwaysShowMarkers: false,
    hideActiveLineMarkers: false,
    hideBlankLinesInLiveEdit: false,
    collapseBlockSource: true,
    highlightCurrentLine: true,
    tabTitleFromFirstLine: false,
    confirmSaveMissingFile: false,
    autoNumberHeadings: false,
    showPdfPageBreaks: false,
    v507HighlightLineMigrated: true,
    codeFontFamily: '',
    showOutline: false,
    outlineSide: 'right',
    outlineMarker: 'jump',
    showFileTree: !isMobile(),
    // Fresh installs already see the new default — mark migration done so
    // load()'s one-time force-on path is a no-op for them.
    fileTreeDefaultDesktopMigrated: true,
    v4810PreviewFontSynced: true,
    v491MobileLayoutMigrated: true,
    showViewsPanel: false,
    // #148 (mobile) — on a phone the left tree + editor + right panels can't
    // share the narrow width (the doc becomes an unreadable sliver), so the
    // right sidebar starts hidden. The editor + file tree behave as mutually
    // exclusive full-width views (opening a file collapses the tree).
    // 5.0 — writing first: a new install opens on the text alone; the right
    // sidebar is one click (or ⌘⌥B) away. Saved settings are untouched.
    rightSidebarHidden: true,
    rightSidebarLayout: 'tabs',
    activeRightTab: 'outline',
    livePreview: false,
    v503SourceModeMigrated: true,
    spellCheck: true,
    focusMode: false,
    toolbarHidden: false,
    hideMenuBar: false,
    toolbarShowLabels: false,
    toolbarInTitlebar: true,
    mergeMenuAndTabBar: false,
    showSidebarRecent: true,
    showSidebarFooterSettings: false,
    toolbarItems: ['viewMode', 'search', 'export', 'rightSidebar', 'more'],
    toolbarItemIcons: {} as Record<string, string>,
    showSnippetsPanel: false,
    windowRestoreMode: 'clamp' as 'clamp' | 'keep' | 'center',
    autoGroupTabsByFolder: false,
    autoOpenSiblingFiles: 'off' as 'off' | 'all' | 'folders',
    autoOpenSiblingFolders: '',
    autoOpenSiblingExtensions: '.md,.markdown,.txt',
    deviceId: loadOrCreateDeviceId(),
    mobileHideStatusBar: false,
    typewriterMode: false,
    formatHints: true,
    formatHintsSeen: [],
    vimMode: false,
    vimAutoSwitchIm: true,
    vimrc: '',
    windowsEditorEngine: 'auto',
    windowsEditorEngineExplicit: false,
    uiFontSize: 13,
    autoCheckUpdate: true,
    autoRelaunchAfterUpdate: true,
    language: (() => {
      // Detect browser language on first run. Matches exact BCP-47 primary
      // subtag so 3-letter codes like `fil-PH` never collide with `fi`.
      try {
        const nav = typeof navigator !== 'undefined' ? navigator.language || '' : '';
        const parts = nav.trim().toLowerCase().split(/[-_]/).filter(Boolean);
        const base = parts[0] ?? '';
        const rest = parts.slice(1);
        if (base === 'zh') {
          return rest.some((p) => p === 'tw' || p === 'hk' || p === 'mo' || p === 'hant') ? 'zh-TW' : 'zh';
        }
        const direct: Record<string, AppLanguage> = {
          ja: 'ja', ko: 'ko', de: 'de', fr: 'fr', es: 'es', pt: 'pt', it: 'it',
          pl: 'pl', nl: 'nl', tr: 'tr', sv: 'sv', uk: 'uk', ru: 'ru', ar: 'ar',
          vi: 'vi', id: 'id', th: 'th', hi: 'hi', cs: 'cs', he: 'he', iw: 'he',
          no: 'no', nb: 'no', nn: 'no', da: 'da', fi: 'fi',
          ca: 'ca', ro: 'ro', hu: 'hu', el: 'el', sk: 'sk', ms: 'ms', hr: 'hr',
          fa: 'fa', ur: 'ur',
        };
        return direct[base] ?? 'en';
      } catch { return 'en'; }
    })() as AppLanguage,
    previewFitWidth: false,
    previewMaxWidth: 680,
    plantumlEnabled: false,
    plantumlServer: 'https://www.plantuml.com/plantuml',
    limitEditorWidth: true,
    customCssPath: '',
    telemetryEnabled: true,
    telemetryNoticeAck: false,
    restoreSession: true,
    perWorkspaceTabs: true,
    autoReloadExternalChanges: true,
    autoSaveOnBlur: false,
    openFileInNewWindow: false,
    revealInFileTreeOnOpen: false,
    openLinkedFilesExternally: true,
    tableToolbarFollowCell: false,
    chartClickToZoom: false,
    punctuationAutoConvert: false,
    punctuationAutoConvertOnType: false,
    punctuationTarget: 'zh',
    welcomeShown: false,
    agentWizardSeen: false,
    showBacklinks: true,
    showRelationships: false,
    spellcheckEnabled: false,
    dailyNotesEnabled: true,
    dailyNotesFolder: 'Daily',
    dailyNotesFormat: 'YYYY/MM/YYYY-MM-DD.md',
    dailyNotesTemplate: '',
    dailyNotesLayoutMigrated: true,
    htmlPreviewAllowScripts: {},
    htmlPreviewLocalAccess: {},
    autoUpdateLinksOnRename: true,
    showTagsPanel: true,
    showTasksPanel: false,
    showNeighborhood: false,
    showTypesPanel: false,
    showAgentPanel: true,
    // True for fresh installs (defaults are already v4.0). Existing
    // localStorage blobs from v3.6.x / v4-beta won't have this key, so
    // `load()`'s migration kicks in and force-enables the Agent Panel
    // once before setting the marker on disk.
    v4AgentPanelMigrated: true,
    agentAllowWrite: false,
    agentToolLoopCap: 8,
    sideSidebarWidth: 260,
    fileTreeWidth: 260,
    aiEnabled: false,
    aiProvider: 'openai',
    aiModel: '',
    aiModels: {},
    aiBaseUrl: '',
    aiBaseUrls: {},
    aiSavedProfiles: [],
    aiActiveProfileId: '',
    aiThinkingEffort: 'default',
    aiAssistantMode: 'agent',
    aiRewriteShortcuts: [],
    customBgLight: '',
    customTextLight: '',
    customBgDark: '',
    customTextDark: '',
    customHighlightLight: '',
    customHighlightDark: '',
    customActiveLineLight: '',
    customActiveLineDark: '',
    customCodeBgLight: '',
    customCodeBgDark: '',
    customQuoteBgLight: '',
    customQuoteBgDark: '',
    showFormattingBar: true,
    separateTabBarRow: false,
    workspaceBibliography: '',
    workspaceCsl: '',
    autoGitEnabled: false,
    autoGitDebounceSeconds: 30,
    autoGitAiMessage: false,
    showHistoryPanel: true,
    showInspector: false,
    rightSidebarPaneHeights: {},
    ragEnabled: false,
    // 5.0 — off for new installs: the phone editor screen has its own preview
    // button, and reading mode's full-screen takeover hid the nav (back to
    // 笔记, the bottom bar). Saved settings keep the user's choice.
    readingByDefaultOnMobile: false,
    lastNonReadingViewMode: 'liveEdit',
    lastNonPreviewViewMode: 'liveEdit',
    lastNonMindmapViewMode: 'liveEdit',
    webdavEnabled: false,
    webdavUrl: '',
    webdavUsername: '',
    webdavPassword: '',
    webdavRemotePath: '/SoloMD',
    webdavEncrypted: false,
    webdavPassphrase: '',
    webdavAutoSync: false,
    webdavAutoSubdir: true,
    // #664 — Preserve exact 1:1 local directory structure by default instead of
    // relocating root .md files into `笔记文档/` (which breaks relative links).
    webdavCategorizeFiles: false,
    cloudVaultDir: '',
    cloudVaultPassphrase: '',
    cloudVaultAutoSync: false,
    cloudVaultEncrypted: false,
    cloudVaultAutoSubdir: true,
    cloudVaultCategorizeFiles: false,
    cloudApiProvider: 'baidu',
    cloudApiToken: '',
    cloudApiClientId: '',
    cloudApiClientSecret: '',
    cloudApiRemotePath: '/apps/SoloMD',
    cloudApiPassphrase: '',
    cloudApiAutoSync: false,
    cloudApiSyncMode: 'folder',
    cloudApiEncrypted: false,
    cloudApiAutoSubdir: true,
    cloudApiCategorizeFiles: false,
    cloudR2Endpoint: '',
    cloudR2Bucket: '',
    cloudR2AccessKeyId: '',
    cloudR2SecretAccessKey: '',
    syncMaxVersions: 20,
    autoSnapshotOnSave: true,
    syncVaults: [],
    syncOnlyRegisteredVaults: false,
    gitSyncTargets: [],
    lastCustomExportDir: '',
    lastCustomExportFormat: 'pdf',
    showWritingStats: true,
    showWorkspaceDailyTotal: false,
    pdfDefaults: defaultPdfDefaults(),
    pomodoroShowControls: true,
    pomodoroAutoEngageFocus: true,
    pomodoroDefaultMinutes: 25,
    slashCommandsEnabled: true,
    fenceLanguageSuggestions: true,
    imageExportBranding: true,
    exportHtmlWithNav: true,
    exportHtmlPaginated: false,
    exportHtmlTopicNav: true,
    exportHtmlContentWidth: 960,
    exportIncludeTocPage: true,
    exportMediaAlign: 'center' as 'left' | 'center' | 'right',
    editorMediaAlign: 'left' as 'left' | 'center' | 'right',
    docxFirstLineIndent: false,
    pastedImageFormat: 'png',
    listMultiLinePasteMode: 'softBreak',
    alwaysOnTop: false,
    globalZoom: 1,
    wheelZoomEnabled: true,
    quickCaptureEnabled: true,
    quickCaptureShortcut: QUICK_CAPTURE_DEFAULT_SHORTCUT,
    docxPreset: 'plain',
    docxReferenceDoc: '',
    printTheme: 'light',
    foldingEnabled: true,
    showPreviewHeadingFold: true,
    codeBlockLineNumbers: false,
    codeBlockRunEnabled: false,
    codeBlockRunTimeoutSec: 10,
    codeBlockRunMaxLines: 200,
    codeBlockWrap: false,
    explorerFullNames: false,
    explorerDoubleClickFolders: false,
    explorerDoubleClickFiles: false,
    explorerShowFolderCount: true,
    explorerFollowActive: true,
    explorerShowHidden: false,
    explorerExtFilter: [] as string[],
    explorerSortByFolder: {} as Record<string, TreeSortMode>,
    distinctSplitPanes: false,
    splitLiveSync: true,
    splitRatio: 50,
    markdownHardBreaks: true,
    spellcheckLang: 'en_US',
    ltMode: 'off',
    ltLocalUrl: 'http://localhost:8081',
    ltUsername: '',
    ltLanguage: 'auto',
    ltMotherTongue: '',
    ltPreferredVariants: '',
    ltLevel: 'default',
    ltDisabledRules: [],
    ltUserWords: [],
    ltCheckWholeDoc: false,
    smartQuotes: false,
    keybindings: {},
    smartQuotesOptInMigrated: true,
    pdfPageSizeAutoMigrated: true,
    pdfTocDefaultOnMigrated: true,
    markdownAutoNumberHeadings: false,
    rsPaneOrder: ['search', 'outline', 'backlinks', 'relationships', 'tags', 'tasks', 'snippets', 'neighborhood', 'types', 'history', 'inspector', 'agent'],
    previewFontSize: 16,
    attachmentMode: 'shared',
    defaultExportDir: '',
    assetsDirName: '_assets',
    attachmentCustomPath: './images/${filename}/',
    imageUploader: 'none',
    imageUploadOnPaste: true,
    imageUploadKeepLocal: false,
    picgoEndpoint: 'http://127.0.0.1:36677/upload',
    imageUploadCommand: '',
    smmsToken: '',
    s3Endpoint: '',
    s3Region: 'us-east-1',
    s3Bucket: '',
    s3AccessKeyId: '',
    s3SecretAccessKey: '',
    s3PathPrefix: 'images/',
    s3CustomDomain: '',
    s3UsePathStyle: false,
    ghImageRepo: '',
    ghImageBranch: 'main',
    ghImageToken: '',
    ghImagePathPrefix: 'images/',
    ghImageDirTemplate: '',
    ghImageFilenameTemplate: '',
    ghImageCdn: 'jsdelivr',
    inboxWorkflowEnabled: true,
    autoAdvanceInboxAfterOrganize: true,
    _rsPanesBeforeHide: null,
  };
}

/**
 * Merge a (possibly partial / legacy) saved `pdfDefaults` blob with the
 * current schema defaults. Treats unknown / out-of-range numeric values
 * as "use the default" so a 5MB margin can never sneak in via tampered
 * localStorage.
 */
function mergePdfDefaults(saved: unknown): PdfDefaults {
  const base = defaultPdfDefaults();
  if (!saved || typeof saved !== 'object') return base;
  const s = saved as Partial<PdfDefaults>;
  const clamp = (n: unknown, min: number, max: number, fallback: number) => {
    const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
    return Math.max(min, Math.min(max, v));
  };
  const okPageSize = ['Auto', 'A4', 'A5', 'Letter', 'Legal', 'Custom'] as const;
  const okMargin = ['Narrow', 'Normal', 'Wide', 'Custom'] as const;
  const okCodeTheme = ['preview', 'light', 'dark'] as const;
  return {
    pageSize: okPageSize.includes(s.pageSize as never) ? (s.pageSize as PdfDefaults['pageSize']) : base.pageSize,
    customWidthMm: clamp(s.customWidthMm, 50, 500, base.customWidthMm),
    customHeightMm: clamp(s.customHeightMm, 50, 500, base.customHeightMm),
    margin: okMargin.includes(s.margin as never) ? (s.margin as PdfDefaults['margin']) : base.margin,
    customMarginTopMm: clamp(s.customMarginTopMm, 5, 100, base.customMarginTopMm),
    customMarginRightMm: clamp(s.customMarginRightMm, 5, 100, base.customMarginRightMm),
    customMarginBottomMm: clamp(s.customMarginBottomMm, 5, 100, base.customMarginBottomMm),
    customMarginLeftMm: clamp(s.customMarginLeftMm, 5, 100, base.customMarginLeftMm),
    fontFamily: typeof s.fontFamily === 'string' ? s.fontFamily : base.fontFamily,
    fontSize: clamp(s.fontSize, 9, 16, base.fontSize),
    footer: typeof s.footer === 'boolean' ? s.footer : base.footer,
    codeTheme: okCodeTheme.includes(s.codeTheme as never) ? (s.codeTheme as PdfDefaults['codeTheme']) : base.codeTheme,
    toc: typeof s.toc === 'boolean' ? s.toc : base.toc,
  };
}

/** #367 — keep either side of the split at least a fifth of the width. */
export const SPLIT_RATIO_MIN = 20;
export const SPLIT_RATIO_MAX = 80;
export function clampSplitRatio(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 50;
  return Math.round(Math.max(SPLIT_RATIO_MIN, Math.min(SPLIT_RATIO_MAX, v)) * 10) / 10;
}

export type LtMode = 'off' | 'local' | 'premium' | 'public';
export const LT_MODES: readonly LtMode[] = ['off', 'local', 'premium', 'public'];

/** Keep only the strings of a saved list (tampered / older blobs). */
function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
}

/** Fired after any LanguageTool setting changes, so open editors re-check. */
export const LT_SETTINGS_CHANGED_EVENT = 'solomd:languagetool-settings-changed';

function load(): Settings {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Settings>;
      const merged: Settings = { ...defaults(), ...parsed };
      if (merged.mergeMenuAndTabBar && merged.separateTabBarRow) {
        merged.mergeMenuAndTabBar = false;
      }
      // pdfDefaults is a nested object: do a clamping merge so a missing
      // sub-key (older settings blob) doesn't yield `undefined` and a
      // tampered numeric stays in range.
      merged.pdfDefaults = mergePdfDefaults(parsed.pdfDefaults);
      // #180 — keybindings is a free-form map, so a tampered or older blob
      // could put anything here; keep only string/null values.
      // 'codemirror' was always a choice; 'native' only counts as one when the
      // user picked it after 'auto' existed; anything else follows WebView2.
      if (merged.windowsEditorEngine === 'native' && parsed.windowsEditorEngineExplicit === true) {
        merged.windowsEditorEngineExplicit = true;
      } else if (merged.windowsEditorEngine !== 'codemirror') {
        merged.windowsEditorEngine = 'auto';
        merged.windowsEditorEngineExplicit = false;
      }
      merged.explorerSortByFolder = {};
      if (parsed.explorerSortByFolder && typeof parsed.explorerSortByFolder === 'object') {
        for (const [k, v] of Object.entries(parsed.explorerSortByFolder)) {
          if (isTreeSortMode(v)) merged.explorerSortByFolder[k] = v;
        }
      }
      merged.aiModels = {};
      if (parsed.aiModels && typeof parsed.aiModels === 'object') {
        for (const [k, v] of Object.entries(parsed.aiModels)) {
          if (typeof v === 'string' && v.trim() !== '') merged.aiModels[k] = v;
        }
      }
      if (merged.aiProvider && merged.aiModel && !merged.aiModels[merged.aiProvider]) {
        merged.aiModels[merged.aiProvider] = merged.aiModel;
      }
      merged.aiBaseUrls = {};
      if (parsed.aiBaseUrls && typeof parsed.aiBaseUrls === 'object') {
        for (const [k, v] of Object.entries(parsed.aiBaseUrls)) {
          if (typeof v === 'string' && v.trim() !== '') merged.aiBaseUrls[k] = v.trim();
        }
      }
      if (merged.aiProvider && merged.aiBaseUrl && !merged.aiBaseUrls[merged.aiProvider]) {
        merged.aiBaseUrls[merged.aiProvider] = merged.aiBaseUrl.trim();
      }
      const validThinking: readonly ThinkingEffort[] = ['default', 'low', 'medium', 'high'];
      if (!validThinking.includes(merged.aiThinkingEffort)) {
        merged.aiThinkingEffort = 'default';
      }
      const validModes: readonly AiAssistantMode[] = ['ask', 'edit', 'agent'];
      if (!validModes.includes(merged.aiAssistantMode)) {
        merged.aiAssistantMode = 'agent';
      }
      merged.aiSavedProfiles = [];
      if (Array.isArray(parsed.aiSavedProfiles)) {
        for (const item of parsed.aiSavedProfiles) {
          if (
            item &&
            typeof item === 'object' &&
            typeof item.id === 'string' &&
            item.id.trim() &&
            typeof item.provider === 'string' &&
            item.provider.trim() &&
            typeof item.model === 'string' &&
            item.model.trim()
          ) {
            merged.aiSavedProfiles.push({
              id: item.id.trim(),
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `${item.provider} / ${item.model}`,
              provider: item.provider.trim(),
              apiFormat:
                item.apiFormat === 'openai' || item.apiFormat === 'anthropic' || item.apiFormat === 'ollama'
                  ? item.apiFormat
                  : undefined,
              model: item.model.trim(),
              baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl.trim() : undefined,
              keySlot: typeof item.keySlot === 'string' && item.keySlot.trim() ? item.keySlot.trim() : undefined,
              thinkingEffort: validThinking.includes(item.thinkingEffort as ThinkingEffort)
                ? (item.thinkingEffort as ThinkingEffort)
                : undefined,
            });
          }
        }
      }
      if (typeof parsed.aiActiveProfileId !== 'string') {
        merged.aiActiveProfileId = '';
      }
      merged.aiRewriteShortcuts = normalizeAiRewriteShortcuts(parsed.aiRewriteShortcuts);
      merged.splitRatio = clampSplitRatio(merged.splitRatio);
      merged.scrollbarStyle = isScrollbarStyle(parsed.scrollbarStyle) ? parsed.scrollbarStyle : 'slim';
      if (!parsed.v580EditorMinimapDefaultOffMigrated) {
        merged.showEditorMinimap = false;
        merged.v580EditorMinimapDefaultOffMigrated = true;
      }
      merged.minimapWidth = Number.isFinite(merged.minimapWidth)
        ? Math.max(48, Math.min(140, Math.round(merged.minimapWidth)))
        : 72;
      merged.gitSyncTargets = normalizeGitSyncTargets(parsed.gitSyncTargets);
      if (!LT_MODES.includes(merged.ltMode)) merged.ltMode = 'off';
      if (merged.ltLevel !== 'picky') merged.ltLevel = 'default';
      merged.ltDisabledRules = stringList(parsed.ltDisabledRules);
      merged.ltUserWords = stringList(parsed.ltUserWords);
      // The old default Ctrl+Alt+M was also the formula editor's chord, and
      // the global registration always won. Users who never changed it move to
      // the new default; a chord someone picked is theirs to keep.
      merged.quickCaptureShortcut = migrateQuickCaptureShortcut(parsed.quickCaptureShortcut);
      merged.keybindings = {};
      if (parsed.keybindings && typeof parsed.keybindings === 'object') {
        for (const [k, v] of Object.entries(parsed.keybindings)) {
          if (v === null || typeof v === 'string') merged.keybindings[k] = v;
          else if (Array.isArray(v) && v.length && v.every((c) => typeof c === 'string')) {
            merged.keybindings[k] = v as string[];
          }
        }
      }
      // #859 — per-file HTML preview script opt-ins; booleans only.
      merged.htmlPreviewAllowScripts = {};
      if (parsed.htmlPreviewAllowScripts && typeof parsed.htmlPreviewAllowScripts === 'object') {
        for (const [k, v] of Object.entries(parsed.htmlPreviewAllowScripts)) {
          if (typeof v === 'boolean') merged.htmlPreviewAllowScripts[k] = v;
        }
      }
      // #1029 — per-file local-service access opt-in; drop malformed entries.
      merged.htmlPreviewLocalAccess = {};
      if (parsed.htmlPreviewLocalAccess && typeof parsed.htmlPreviewLocalAccess === 'object') {
        for (const [k, v] of Object.entries(parsed.htmlPreviewLocalAccess)) {
          if (!v || typeof v !== 'object') continue;
          const rec = v as { enabled?: unknown; origins?: unknown };
          merged.htmlPreviewLocalAccess[k] = {
            enabled: rec.enabled === true,
            origins: Array.isArray(rec.origins)
              ? rec.origins.filter((o): o is string => typeof o === 'string' && o.trim() !== '')
              : [],
          };
        }
      }
      // One-time v4.0 upgrade: any saved settings blob written before
      // v4.0 release (or by a v4 beta where the panel defaulted off)
      // will not have the `v4AgentPanelMigrated` marker. Force-enable
      // the Agent Panel once and set the marker; subsequent toggles by
      // the user persist normally.
      if (!parsed.v4AgentPanelMigrated) {
        merged.showAgentPanel = true;
        merged.v4AgentPanelMigrated = true;
      }
      // v4.3.x — file tree default flipped to "on" for desktop. Existing
      // installs (where the saved blob has the key as `false`) get the
      // sidebar opened once on next launch; mobile is skipped so phones
      // keep the editor full-width. Marker prevents re-applying after the
      // user explicitly closes it.
      if (!parsed.fileTreeDefaultDesktopMigrated) {
        if (!isMobile()) merged.showFileTree = true;
        merged.fileTreeDefaultDesktopMigrated = true;
      }
      // #251 — see `smartQuotesOptInMigrated`. Curly quotes were on for
      // everyone before #216 made them opt-in; the saved `true` outlived the
      // default change. Clear it once. Anyone who genuinely wants typographic
      // quotes can switch it back on and that choice sticks, because the
      // marker is written here regardless.
      // #347 — an old saved `A4` becomes `Auto`. Behaviour is identical: an
      // untouched A4 applied no page setup, and when another PDF field was
      // changed, Auto resolves to A4 exactly as A4 did.
      if (!parsed.pdfPageSizeAutoMigrated) {
        if (merged.pdfDefaults.pageSize === 'A4') {
          merged.pdfDefaults = { ...merged.pdfDefaults, pageSize: 'Auto' };
        }
        merged.pdfPageSizeAutoMigrated = true;
      }
      // #515 — `pdfDefaults.toc` used to start `false`. Turn it on once so
      // existing installs get a table of contents by default too.
      if (!parsed.pdfTocDefaultOnMigrated) {
        merged.pdfDefaults = { ...merged.pdfDefaults, toc: true };
        merged.pdfTocDefaultOnMigrated = true;
      }
      // #823 — Keep `exportIncludeTocPage` and `pdfDefaults.toc` aligned on load
      // when only one of them was persisted by an older build.
      if (typeof parsed.exportIncludeTocPage === 'boolean') {
        merged.pdfDefaults = { ...merged.pdfDefaults, toc: parsed.exportIncludeTocPage };
      } else {
        merged.exportIncludeTocPage = merged.pdfDefaults.toc;
      }
      if (!parsed.smartQuotesOptInMigrated) {
        merged.smartQuotes = false;
        merged.smartQuotesOptInMigrated = true;
      }
      // #143 — align a stale preview font size (see v4810PreviewFontSynced doc).
      // Only when the user actually customized the editor size (≠ the 14
      // default) while the preview is still at its own old default (15) —
      // untouched installs keep their 14/15 pair unchanged.
      if (!parsed.v4810PreviewFontSynced) {
        if ((parsed.previewFontSize ?? 15) === 15) {
          merged.previewFontSize = Math.max(10, Math.min(32, merged.fontSize));
        }
        merged.v4810PreviewFontSynced = true;
      } else if (parsed.previewFontSize === 15 && merged.fontSize === 14) {
        // #384 — Ensure legacy 14/15 split defaults align so Reading / Preview
        // mode font size matches Live Edit mode out of the box.
        merged.previewFontSize = 14;
      }
      // #148 (mobile) — one-time: existing phone installs had the right sidebar
      // on, squeezing the editor. Hide it once; desktop untouched. User can
      // re-open it and that choice persists.
      if (!parsed.v491MobileLayoutMigrated) {
        if (isMobile()) merged.rightSidebarHidden = true;
        merged.v491MobileLayoutMigrated = true;
      }
      if (!parsed.v503SourceModeMigrated) {
        merged.livePreview = false;
        merged.v503SourceModeMigrated = true;
      }
      if (!parsed.v507HighlightLineMigrated) {
        merged.highlightCurrentLine = true;
        merged.v507HighlightLineMigrated = true;
      }
      // #850 — 5.5.4 changed the default format to `YYYY/MM/…`, but a saved
      // blob from an earlier build still carries the old flat default and
      // silently keeps creating flat notes. Move that stale value once; an
      // explicitly chosen flat format in newer builds is left alone by the
      // marker, and users can pick "Flat" again in Settings.
      if (!parsed.dailyNotesLayoutMigrated) {
        if ((parsed.dailyNotesFormat ?? '').trim() === 'YYYY-MM-DD.md') {
          merged.dailyNotesFormat = 'YYYY/MM/YYYY-MM-DD.md';
        }
        merged.dailyNotesLayoutMigrated = true;
      }
      if (!parsed.v535FormatBarDefaultOnMigrated) {
        merged.formatBar = true;
        merged.showFormattingBar = true;
        if (merged.viewMode === 'preview') {
          merged.viewMode = 'liveEdit';
        }
        merged.v535FormatBarDefaultOnMigrated = true;
      } else {
        const fmtOn = Boolean(parsed.formatBar ?? parsed.showFormattingBar ?? true);
        merged.formatBar = fmtOn;
        merged.showFormattingBar = fmtOn;
      }
      if (merged.rightSidebarLayout !== 'tabs' && merged.rightSidebarLayout !== 'stack') {
        merged.rightSidebarLayout = 'tabs';
      }
      // D6 — a theme outside the built-in list (e.g. a hand-edited or
      // MCP-written 'system') rendered as a bare white page; reset it to the
      // default, and treat a literal 'system' as the follow-OS option.
      if (typeof parsed.followSystemTheme !== 'boolean') merged.followSystemTheme = false;
      if ((parsed.theme as string) === 'system') merged.followSystemTheme = true;
      if (!isTheme(merged.theme)) merged.theme = systemTheme();
      if (merged.followSystemTheme) merged.theme = systemTheme();
      merged.mermaidStyle = isMermaidRenderStyle(parsed.mermaidStyle) ? parsed.mermaidStyle : 'native';
      setMermaidRenderStyle(merged.mermaidStyle);
      merged.lineHeight =
        typeof parsed.lineHeight === 'number' && Number.isFinite(parsed.lineHeight)
          ? Math.max(1.2, Math.min(2.6, Math.round(parsed.lineHeight * 100) / 100))
          : 1.8;
      merged.paragraphSpacing =
        typeof parsed.paragraphSpacing === 'number' && Number.isFinite(parsed.paragraphSpacing)
          ? Math.max(0, Math.min(2.0, Math.round(parsed.paragraphSpacing * 100) / 100))
          : 0.9;
      merged.letterSpacing =
        typeof parsed.letterSpacing === 'number' && Number.isFinite(parsed.letterSpacing)
          ? Math.max(-0.02, Math.min(0.15, Math.round(parsed.letterSpacing * 100) / 100))
          : 0.02;
      return merged;
    }
  } catch {}
  return defaults();
}

const THEMES: readonly Theme[] = [
  'light', 'dark', 'lucius', 'nord', 'solarized-light', 'solarized-dark', 'monokai', 'github-light', 'dracula',
];
export function isTheme(v: unknown): v is Theme {
  return typeof v === 'string' && (THEMES as readonly string[]).includes(v);
}
export function themeFamily(theme: Theme): 'light' | 'dark' {
  switch (theme) {
    case 'light':
    case 'lucius':
    case 'github-light':
    case 'solarized-light':
      return 'light';
    default:
      return 'dark';
  }
}
function systemTheme(): Theme {
  const dark =
    typeof window !== 'undefined' &&
    !!window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return dark ? 'dark' : 'light';
}

// D6 — live-follow the OS appearance switch while "System" is selected.
let systemThemeListening = false;
function listenSystemTheme() {
  if (systemThemeListening || typeof window === 'undefined' || !window.matchMedia) return;
  systemThemeListening = true;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const s = useSettingsStore();
    if (s.followSystemTheme && s.theme !== systemTheme()) {
      s.theme = systemTheme();
      s.persist();
    }
  });
}

export const useSettingsStore = defineStore('settings', {
  state: (): Settings => {
    listenSystemTheme();
    return load();
  },
  actions: {
    persist() {
      try {
        // v4.3.0 PR #75 — drop transient `_rsPanesBeforeHide` from disk;
        // it's only meaningful for the current session.
        const { _rsPanesBeforeHide, ...rest } = this.$state as any;
        void _rsPanesBeforeHide;
        localStorage.setItem(LS_KEY, JSON.stringify(rest));
      } catch {}
    },
    /** 'system' follows the OS appearance; anything not a built-in theme is
     *  ignored (it used to be stored as-is and render a bare page). */
    setTheme(theme: Theme | 'system') {
      if (theme === 'system') {
        this.followSystemTheme = true;
        this.theme = systemTheme();
      } else if (isTheme(theme)) {
        this.followSystemTheme = false;
        this.theme = theme;
      } else {
        console.warn('[settings] ignoring unknown theme', theme);
        return;
      }
      this.persist();
    },
    toggleTheme() {
      this.setTheme(this.theme === 'light' ? 'dark' : 'light');
    },
    setStartupViewMode(mode: ViewMode | null) {
      this.startupViewMode = mode;
      this.persist();
    },
    setViewMode(mode: ViewMode) {
      // Remember whatever non-reading mode we were in before — the
      // reading-mode close button / Esc handler restores it.
      if (mode !== 'reading' && this.viewMode !== 'reading') {
        this.lastNonReadingViewMode = mode;
      } else if (mode !== 'reading') {
        this.lastNonReadingViewMode = mode;
      }
      if (mode !== 'preview' && mode !== 'reading') {
        this.lastNonPreviewViewMode = mode;
      }
      if (mode !== 'mindmap' && mode !== 'reading') {
        this.lastNonMindmapViewMode = mode;
      }
      this.viewMode = mode;
      this.persist();
    },
    cycleViewMode() {
      // `liveEdit` (v2.3) joins the cycle — order chosen so the WYSIWYG
      // mode lives between split (markup-visible) and preview (rendered).
      // `mindmap` (#909) and `reading` (v2.4) follow preview at the end of the cycle.
      const order: ViewMode[] = ['edit', 'split', 'liveEdit', 'preview', 'mindmap', 'reading'];
      const i = order.indexOf(this.viewMode);
      this.setViewMode(order[(i + 1) % order.length]);
    },
    /** #180 - flip between live edit (WYSIWYG) and edit only (source).
     *  From any other view (split, preview, reading, mindmap) it lands in live edit. */
    toggleLiveEditSource() {
      this.setViewMode(this.viewMode === 'liveEdit' ? 'edit' : 'liveEdit');
    },
    /** #459 - Toggle Preview mode on/off, restoring the previous editing mode. */
    togglePreviewMode() {
      if (this.viewMode === 'preview') {
        const next =
          this.lastNonPreviewViewMode === 'preview' || this.lastNonPreviewViewMode === 'reading'
            ? 'liveEdit'
            : this.lastNonPreviewViewMode;
        this.setViewMode(next);
      } else {
        if (this.viewMode !== 'reading') {
          this.lastNonPreviewViewMode = this.viewMode;
        }
        this.viewMode = 'preview';
        this.persist();
      }
    },
    /** #909 - Toggle Whole-Note Mindmap mode on/off, restoring the previous editing mode. */
    toggleMindmapMode() {
      if (this.viewMode === 'mindmap') {
        const next =
          this.lastNonMindmapViewMode === 'mindmap' || this.lastNonMindmapViewMode === 'reading'
            ? 'liveEdit'
            : this.lastNonMindmapViewMode;
        this.setViewMode(next);
      } else {
        if (this.viewMode !== 'reading') {
          this.lastNonMindmapViewMode = this.viewMode;
        }
        this.viewMode = 'mindmap';
        this.persist();
      }
    },
    /**
     * Toggle reading mode on/off. If the user is currently in reading mode
     * we restore whatever they were in before; otherwise we save the
     * current mode and snap to reading.
     */
    toggleReadingMode() {
      if (this.viewMode === 'reading') {
        this.exitReadingMode();
      } else {
        this.lastNonReadingViewMode = this.viewMode;
        this.viewMode = 'reading';
        this.persist();
      }
    },
    /** Restore the last non-reading view mode (used by Esc / close button). */
    exitReadingMode() {
      // Defensive: never exit *into* reading mode (would loop). Default
      // back to 'edit' if the saved sentinel is somehow 'reading'.
      const next = this.lastNonReadingViewMode === 'reading' ? 'edit' : this.lastNonReadingViewMode;
      this.viewMode = next;
      this.persist();
    },
    toggleReadingByDefaultOnMobile() {
      this.readingByDefaultOnMobile = !this.readingByDefaultOnMobile;
      this.persist();
    },
    setFontSize(n: number) {
      this.fontSize = Math.max(10, Math.min(28, n));
      // #133 — the Settings "字号 / Font size" slider is the single base size
      // users expect to govern every view. Keep the preview pane in lockstep so
      // changing it visibly resizes the rendered side too (split panes then
      // match). The ⌃⌘+/− preview-zoom axis can still nudge previewFontSize on
      // its own afterwards for users who want the panes to differ.
      this.previewFontSize = Math.max(10, Math.min(32, this.fontSize));
      this.persist();
    },
    setFontFamily(f: string) {
      this.fontFamily = f;
      this.persist();
    },
    setLineHeight(n: number) {
      const clamped = Number.isFinite(n)
        ? Math.max(1.2, Math.min(2.6, Math.round(n * 100) / 100))
        : 1.8;
      this.lineHeight = clamped;
      if (typeof document !== 'undefined') {
        document.documentElement.style.setProperty('--editor-line-height', String(clamped));
      }
      this.persist();
    },
    resetLineHeight() {
      this.setLineHeight(defaults().lineHeight);
    },
    setParagraphSpacing(n: number) {
      const clamped = Number.isFinite(n)
        ? Math.max(0, Math.min(2.0, Math.round(n * 100) / 100))
        : 0.9;
      this.paragraphSpacing = clamped;
      if (typeof document !== 'undefined') {
        document.documentElement.style.setProperty('--paragraph-spacing', `${clamped}em`);
      }
      this.persist();
    },
    resetParagraphSpacing() {
      this.setParagraphSpacing(defaults().paragraphSpacing);
    },
    setLetterSpacing(n: number) {
      const clamped = Number.isFinite(n)
        ? Math.max(-0.02, Math.min(0.15, Math.round(n * 100) / 100))
        : 0.02;
      this.letterSpacing = clamped;
      if (typeof document !== 'undefined') {
        document.documentElement.style.setProperty('--editor-letter-spacing', `${clamped}em`);
      }
      this.persist();
    },
    resetLetterSpacing() {
      this.setLetterSpacing(defaults().letterSpacing);
    },
    toggleWordWrap() {
      this.wordWrap = !this.wordWrap;
      this.persist();
    },
    setPreviewMaxWidth(n: number) {
      this.previewMaxWidth = Math.max(480, Math.min(1600, Math.round(n)));
      this.persist();
    },
    togglePlantuml() {
      this.plantumlEnabled = !this.plantumlEnabled;
      this.persist();
    },
    setPlantumlServer(s: string) {
      this.plantumlServer = s.trim();
      this.persist();
    },
    toggleLineNumbers() {
      this.showLineNumbers = !this.showLineNumbers;
      this.persist();
    },
    setScrollbarStyle(style: ScrollbarStyle) {
      this.scrollbarStyle = isScrollbarStyle(style) ? style : 'slim';
      this.persist();
    },
    toggleEditorMinimap() {
      this.showEditorMinimap = !this.showEditorMinimap;
      this.persist();
    },
    togglePreviewMinimap() {
      this.showPreviewMinimap = !this.showPreviewMinimap;
      this.persist();
    },
    setMinimapWidth(n: number) {
      if (!Number.isFinite(n)) return;
      this.minimapWidth = Math.max(48, Math.min(140, Math.round(n)));
      this.persist();
    },
    toggleSourceLineNumbers() {
      this.sourceLineNumbers = !this.sourceLineNumbers;
      this.persist();
    },
    setRenderStyle(style: 'default' | 'github') {
      this.renderStyle = style === 'github' ? 'github' : 'default';
      this.persist();
    },
    setMermaidStyle(style: MermaidRenderStyle) {
      const next: MermaidRenderStyle = isMermaidRenderStyle(style) ? style : 'native';
      this.mermaidStyle = next;
      setMermaidRenderStyle(next);
      this.persist();
    },
    toggleSolidCursor() {
      this.solidCursor = !this.solidCursor;
      this.persist();
    },
    toggleSelectionBubble() {
      this.selectionBubble = !this.selectionBubble;
      this.persist();
    },
    toggleAlwaysShowMarkers() {
      this.alwaysShowMarkers = !this.alwaysShowMarkers;
      if (this.alwaysShowMarkers) this.hideActiveLineMarkers = false;
      this.persist();
    },
    toggleHideActiveLineMarkers() {
      this.hideActiveLineMarkers = !this.hideActiveLineMarkers;
      if (this.hideActiveLineMarkers) this.alwaysShowMarkers = false;
      this.persist();
    },
    toggleHideBlankLinesInLiveEdit() {
      this.hideBlankLinesInLiveEdit = !this.hideBlankLinesInLiveEdit;
      this.persist();
    },
    toggleCollapseBlockSource() {
      this.collapseBlockSource = !this.collapseBlockSource;
      this.persist();
    },
    toggleHighlightCurrentLine() {
      this.highlightCurrentLine = !this.highlightCurrentLine;
      this.persist();
    },
    toggleTabTitleFromFirstLine() {
      this.tabTitleFromFirstLine = !this.tabTitleFromFirstLine;
      this.persist();
    },
    toggleConfirmSaveMissingFile() {
      this.confirmSaveMissingFile = !this.confirmSaveMissingFile;
      this.persist();
    },
    toggleAutoNumberHeadings() {
      this.autoNumberHeadings = !this.autoNumberHeadings;
      this.persist();
    },
    toggleShowPdfPageBreaks() {
      this.showPdfPageBreaks = !this.showPdfPageBreaks;
      this.persist();
    },
    setCodeFontFamily(f: string) {
      this.codeFontFamily = f;
      this.persist();
    },
    toggleOutline() {
      this.showOutline = !this.showOutline;
      this.persist();
    },
    setOutlineSide(side: 'left' | 'right') {
      this.outlineSide = side;
      this.persist();
    },
    setOutlineMarker(marker: 'jump' | 'number' | 'none') {
      this.outlineMarker = marker;
      this.persist();
    },
    /** #180 — `combo` sets an override, `null` unbinds, `undefined` restores
     *  the default (we delete the key so future default changes reach the
     *  user instead of being pinned to whatever shipped today). */
    setKeybinding(actionId: string, combo: string | string[] | null | undefined) {
      if (combo === undefined) delete this.keybindings[actionId];
      else this.keybindings[actionId] = combo;
      this.persist();
    },
    resetKeybindings() {
      this.keybindings = {};
      this.persist();
    },
    toggleFileTree() {
      this.showFileTree = !this.showFileTree;
      this.persist();
    },
    toggleViewsPanel() {
      this.showViewsPanel = !this.showViewsPanel;
      this.persist();
    },
    toggleRightSidebar() {
      // v4.3.0 PR #75 — when hiding, snapshot the current pane visibility so
      // toggling back on can restore the exact layout instead of a blank
      // sidebar; when restoring, ensure at least one pane is on so the
      // sidebar isn't empty.
      //
      // Which way to go is decided by what is on screen, not by this flag.
      // The two differ whenever the flag says "shown" but every pane in the
      // strip is gated off (no workspace folder), and then a press took the
      // hide branch and changed nothing visible — the reported dead button,
      // which needed a second press to do anything at all.
      const onScreen = rightSidebarShell
        ? rightSidebarShell.visible()
        : !this.rightSidebarHidden;
      if (onScreen) {
        this._rsPanesBeforeHide = {
          showBacklinks: this.showBacklinks,
          showRelationships: this.showRelationships,
          showTagsPanel: this.showTagsPanel,
          showTasksPanel: this.showTasksPanel,
          showNeighborhood: this.showNeighborhood,
          showTypesPanel: this.showTypesPanel,
          showHistoryPanel: this.showHistoryPanel,
          showInspector: this.showInspector,
          showAgentPanel: this.showAgentPanel,
          tasks: this.showTasksPanel,
          inspector: this.showInspector,
        };
        this.rightSidebarHidden = true;
      } else {
        this.rightSidebarHidden = false;
        const saved = this._rsPanesBeforeHide;
        if (saved) {
          this.showBacklinks = saved.showBacklinks;
          this.showRelationships = saved.showRelationships;
          this.showTagsPanel = saved.showTagsPanel;
          if (saved.showTasksPanel !== undefined || saved.tasks !== undefined) {
            this.showTasksPanel = Boolean(saved.showTasksPanel ?? saved.tasks);
          }
          this.showNeighborhood = saved.showNeighborhood;
          this.showTypesPanel = saved.showTypesPanel;
          this.showHistoryPanel = saved.showHistoryPanel;
          if (saved.showInspector !== undefined || saved.inspector !== undefined) {
            this.showInspector = Boolean(saved.showInspector ?? saved.inspector);
          }
          this.showAgentPanel = saved.showAgentPanel;
          this._rsPanesBeforeHide = null;
        }
        if (
          !this.showBacklinks &&
          !this.showRelationships &&
          !this.showTagsPanel &&
          !this.showTasksPanel &&
          !this.showTypesPanel &&
          !this.showNeighborhood &&
          !this.showHistoryPanel &&
          !this.showInspector &&
          !this.showAgentPanel
        ) {
          this.showBacklinks = true;
          this.showTagsPanel = true;
        }
        // Switching those flags on is not enough to make the strip appear:
        // they are gated on a workspace folder. Ask the shell to find
        // something that can actually draw (it falls back to the Outline,
        // which needs only a markdown tab).
        if (rightSidebarShell && !rightSidebarShell.ensureRenderable()) {
          // Nothing in the strip can draw anything: no folder, no markdown
          // document. Stay hidden rather than leave a button that looks
          // broken, and let the caller say why out loud.
          this.rightSidebarHidden = true;
          this.persist();
          return false;
        }
      }
      this.persist();
      return !this.rightSidebarHidden;
    },
    /** v4.3.0 PR #75 — called when the user toggles off the last visible
     *  pane via the right-click context menu; auto-hides the sidebar and
     *  remembers the pre-toggle layout for later restore. */
    hideRightSidebarFromPane(paneBeforeToggle: {
      showBacklinks: boolean;
      showRelationships: boolean;
      showTagsPanel: boolean;
      showTasksPanel?: boolean;
      showNeighborhood: boolean;
      showTypesPanel: boolean;
      showHistoryPanel: boolean;
      showInspector?: boolean;
      showAgentPanel: boolean;
      tasks?: boolean;
      inspector?: boolean;
    }) {
      this._rsPanesBeforeHide = paneBeforeToggle;
      this.rightSidebarHidden = true;
      this.persist();
    },
    /** v4.3.0 PR #75 — ensure the sidebar is visible (used when toggling a
     *  pane ON from the context menu while the sidebar was auto-hidden). */
    ensureRightSidebarVisible() {
      if (this.rightSidebarHidden) {
        this.rightSidebarHidden = false;
        this.persist();
      }
    },
    setRightSidebarLayout(layout: 'tabs' | 'stack') {
      this.rightSidebarLayout = layout;
      this.persist();
    },
    toggleRightSidebarLayout() {
      this.rightSidebarLayout = this.rightSidebarLayout === 'tabs' ? 'stack' : 'tabs';
      this.persist();
    },
    setActiveRightTab(id: string) {
      if (!id || this.activeRightTab === id) return;
      this.activeRightTab = id;
      this.persist();
    },
    toggleLivePreview() {
      this.livePreview = !this.livePreview;
      if (this.viewMode !== 'split' && (this.viewMode === 'edit' || this.viewMode === 'liveEdit')) {
        this.viewMode = this.livePreview ? 'liveEdit' : 'edit';
        this.lastNonReadingViewMode = this.viewMode;
      }
      this.persist();
    },
    toggleSpellCheck() {
      this.spellCheck = !this.spellCheck;
      this.persist();
    },
    toggleFocusMode() {
      this.focusMode = !this.focusMode;
      this.persist();
    },
    toggleToolbarHidden() {
      this.toolbarHidden = !this.toolbarHidden;
      this.persist();
    },
    toggleHideMenuBar() {
      this.hideMenuBar = !this.hideMenuBar;
      this.persist();
    },
    toggleToolbarShowLabels() {
      this.toolbarShowLabels = !this.toolbarShowLabels;
      this.persist();
    },
    toggleToolbarInTitlebar() {
      this.toolbarInTitlebar = !this.toolbarInTitlebar;
      this.persist();
    },
    toggleMergeMenuAndTabBar() {
      this.mergeMenuAndTabBar = !this.mergeMenuAndTabBar;
      if (this.mergeMenuAndTabBar) {
        this.separateTabBarRow = false;
      }
      this.persist();
    },
    toggleShowSidebarRecent() {
      this.showSidebarRecent = !this.showSidebarRecent;
      this.persist();
    },
    toggleShowSidebarFooterSettings() {
      this.showSidebarFooterSettings = !this.showSidebarFooterSettings;
      this.persist();
    },
    toggleToolbarItem(id: string) {
      const cur = Array.isArray(this.toolbarItems) ? [...this.toolbarItems] : [];
      const idx = cur.indexOf(id);
      if (idx >= 0) {
        cur.splice(idx, 1);
      } else {
        cur.push(id);
      }
      this.toolbarItems = cur;
      this.persist();
    },
    setToolbarItems(items: string[]) {
      this.toolbarItems = [...items];
      this.persist();
    },
    resetToolbarItems() {
      this.toolbarItems = ['viewMode', 'search', 'export', 'rightSidebar', 'more'];
      this.toolbarItemIcons = {};
      this.persist();
    },
    setToolbarItemIcon(id: string, icon: string) {
      const next = { ...(this.toolbarItemIcons || {}) };
      if (!icon) delete next[id];
      else next[id] = icon;
      this.toolbarItemIcons = next;
      this.persist();
    },
    setWindowRestoreMode(mode: 'clamp' | 'keep' | 'center') {
      this.windowRestoreMode = mode;
      this.persist();
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('save_window_restore_mode', { mode }))
        .catch(() => {});
    },
    toggleAutoGroupTabsByFolder() {
      this.autoGroupTabsByFolder = !this.autoGroupTabsByFolder;
      this.persist();
    },
    setAutoOpenSiblingFiles(mode: 'off' | 'all' | 'folders') {
      this.autoOpenSiblingFiles = mode;
      this.persist();
    },
    setAutoOpenSiblingFolders(val: string) {
      this.autoOpenSiblingFolders = val;
      this.persist();
    },
    setAutoOpenSiblingExtensions(val: string) {
      this.autoOpenSiblingExtensions = val;
      this.persist();
    },
    toggleSnippetsPanel() {
      if (this.rightSidebarHidden && this.showSnippetsPanel) {
        this.activeRightTab = 'snippets';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showSnippetsPanel = !this.showSnippetsPanel;
      if (this.showSnippetsPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'snippets';
      }
      this.persist();
    },
    toggleMobileHideStatusBar() {
      this.mobileHideStatusBar = !this.mobileHideStatusBar;
      this.persist();
    },
    toggleFormatHints() {
      this.formatHints = !this.formatHints;
      this.persist();
    },
    markFormatHintSeen(key: string) {
      if (!this.formatHintsSeen.includes(key)) this.formatHintsSeen.push(key);
      this.persist();
    },
    toggleTypewriterMode() {
      this.typewriterMode = !this.typewriterMode;
      this.persist();
    },
    toggleVimMode() {
      this.vimMode = !this.vimMode;
      this.persist();
    },
    toggleVimAutoSwitchIm() {
      this.vimAutoSwitchIm = !this.vimAutoSwitchIm;
      this.persist();
    },
    setVimrc(v: string) {
      this.vimrc = typeof v === 'string' ? v : '';
      this.persist();
    },
    setWindowsEditorEngine(engine: WindowsEditorEngine) {
      this.windowsEditorEngine =
        engine === 'codemirror' || engine === 'native' ? engine : 'auto';
      this.windowsEditorEngineExplicit = this.windowsEditorEngine !== 'auto';
      this.persist();
    },
    toggleAutoCheckUpdate() {
      this.autoCheckUpdate = !this.autoCheckUpdate;
      this.persist();
    },
    toggleAutoRelaunchAfterUpdate() {
      this.autoRelaunchAfterUpdate = !this.autoRelaunchAfterUpdate;
      this.persist();
    },
    toggleTelemetry() {
      this.telemetryEnabled = !this.telemetryEnabled;
      this.persist();
    },
    ackTelemetryNotice() {
      this.telemetryNoticeAck = true;
      this.persist();
    },
    toggleRestoreSession() {
      this.restoreSession = !this.restoreSession;
      this.persist();
    },
    togglePerWorkspaceTabs() {
      this.perWorkspaceTabs = !this.perWorkspaceTabs;
      this.persist();
    },
    toggleAutoReloadExternalChanges() {
      this.autoReloadExternalChanges = !this.autoReloadExternalChanges;
      this.persist();
    },
    toggleAutoSaveOnBlur() {
      this.autoSaveOnBlur = !this.autoSaveOnBlur;
      this.persist();
    },
    toggleOpenFileInNewWindow() {
      this.openFileInNewWindow = !this.openFileInNewWindow;
      this.persist();
    },
    toggleRevealInFileTreeOnOpen() {
      this.revealInFileTreeOnOpen = !this.revealInFileTreeOnOpen;
      this.persist();
    },
    toggleOpenLinkedFilesExternally() {
      this.openLinkedFilesExternally = !this.openLinkedFilesExternally;
      this.persist();
    },
    toggleTableToolbarFollowCell() {
      this.tableToolbarFollowCell = !this.tableToolbarFollowCell;
      this.persist();
    },
    toggleChartClickToZoom() {
      this.chartClickToZoom = !this.chartClickToZoom;
      this.persist();
    },
    togglePunctuationAutoConvert() {
      this.punctuationAutoConvert = !this.punctuationAutoConvert;
      this.persist();
    },
    togglePunctuationAutoConvertOnType() {
      this.punctuationAutoConvertOnType = !this.punctuationAutoConvertOnType;
      this.persist();
    },
    setPunctuationTarget(target: 'zh' | 'en') {
      this.punctuationTarget = target === 'en' ? 'en' : 'zh';
      this.persist();
    },
    markWelcomeShown() {
      this.welcomeShown = true;
      this.persist();
    },
    markAgentWizardSeen() {
      this.agentWizardSeen = true;
      this.persist();
    },
    resetAgentWizard() {
      this.agentWizardSeen = false;
      this.persist();
    },
    toggleBacklinks() {
      if (this.rightSidebarHidden && this.showBacklinks) {
        this.activeRightTab = 'backlinks';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showBacklinks = !this.showBacklinks;
      if (this.showBacklinks) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'backlinks';
      }
      this.persist();
    },
    toggleRelationships() {
      if (this.rightSidebarHidden && this.showRelationships) {
        this.activeRightTab = 'relationships';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showRelationships = !this.showRelationships;
      if (this.showRelationships) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'relationships';
      }
      this.persist();
    },
    toggleSpellcheckEnabled() {
      this.spellcheckEnabled = !this.spellcheckEnabled;
      this.persist();
    },
    toggleTagsPanel() {
      if (this.rightSidebarHidden && this.showTagsPanel) {
        this.activeRightTab = 'tags';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showTagsPanel = !this.showTagsPanel;
      if (this.showTagsPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'tags';
      }
      this.persist();
    },
    toggleTasksPanel() {
      if (this.rightSidebarHidden && this.showTasksPanel) {
        this.activeRightTab = 'tasks';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showTasksPanel = !this.showTasksPanel;
      if (this.showTasksPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'tasks';
      }
      this.persist();
    },
    toggleNeighborhood() {
      if (this.rightSidebarHidden && this.showNeighborhood) {
        this.activeRightTab = 'neighborhood';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showNeighborhood = !this.showNeighborhood;
      if (this.showNeighborhood) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'neighborhood';
      }
      this.persist();
    },
    // v4.6 F2 — toggle the Types (types-as-lenses) sidebar pane.
    toggleTypesPanel() {
      if (this.rightSidebarHidden && this.showTypesPanel) {
        this.activeRightTab = 'types';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showTypesPanel = !this.showTypesPanel;
      if (this.showTypesPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'types';
      }
      this.persist();
    },
    toggleAgentPanel() {
      if (this.rightSidebarHidden && this.showAgentPanel) {
        this.activeRightTab = 'agent';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showAgentPanel = !this.showAgentPanel;
      if (this.showAgentPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'agent';
      }
      this.persist();
    },
    toggleAgentAllowWrite() {
      this.agentAllowWrite = !this.agentAllowWrite;
      this.persist();
    },
    setAgentToolLoopCap(n: number) {
      const clean = Math.max(1, Math.min(20, Math.round(n) || 8));
      this.agentToolLoopCap = clean;
      this.persist();
    },
    setSideSidebarWidth(w: number) {
      // Reasonable bounds — narrower than 220 hides text, wider than 800
      // eats too much editor space.
      const clean = Math.max(220, Math.min(800, Math.round(w) || 260));
      this.sideSidebarWidth = clean;
      this.persist();
    },
    setFileTreeWidth(w: number) {
      // Reasonable bounds — narrower than 180 hides text, wider than 600
      // eats too much editor space.
      const clean = Math.max(180, Math.min(600, Math.round(w) || 260));
      this.fileTreeWidth = clean;
      this.persist();
    },
    setDailyNotesFolder(p: string) {
      this.dailyNotesFolder = p;
      this.persist();
    },
    setDailyNotesFormat(f: string) {
      this.dailyNotesFormat = f;
      this.persist();
    },
    setDailyNotesTemplate(t: string) {
      this.dailyNotesTemplate = t;
      this.persist();
    },
    // #859 — persist the per-file script opt-in for HTML previews.
    setHtmlPreviewAllowScripts(filePath: string, allow: boolean) {
      if (!filePath) return;
      this.htmlPreviewAllowScripts = { ...this.htmlPreviewAllowScripts, [filePath]: allow };
      this.persist();
    },
    // #1029 — persist the per-file local-service access opt-in.
    setHtmlPreviewLocalAccess(filePath: string, enabled: boolean, origins: string[]) {
      if (!filePath) return;
      this.htmlPreviewLocalAccess = {
        ...this.htmlPreviewLocalAccess,
        [filePath]: { enabled, origins: enabled ? origins : [] },
      };
      this.persist();
    },
    toggleAiEnabled() {
      this.aiEnabled = !this.aiEnabled;
      this.persist();
    },
    setAiProvider(p: string) {
      if (this.aiProvider && this.aiModel) {
        this.aiModels = { ...(this.aiModels || {}), [this.aiProvider]: this.aiModel };
      }
      if (this.aiProvider && this.aiBaseUrl?.trim()) {
        this.aiBaseUrls = { ...(this.aiBaseUrls || {}), [this.aiProvider]: this.aiBaseUrl.trim() };
      }
      this.aiProvider = p;
      this.aiActiveProfileId = '';
      const savedModel = this.aiModels?.[p];
      if (typeof savedModel === 'string' && savedModel.trim() !== '') {
        this.aiModel = savedModel;
      }
      const savedUrl = this.aiBaseUrls?.[p];
      this.aiBaseUrl = typeof savedUrl === 'string' ? savedUrl : '';
      this.persist();
    },
    setAiModel(m: string) {
      this.aiModel = m;
      if (this.aiProvider) {
        this.aiModels = { ...(this.aiModels || {}), [this.aiProvider]: m };
      }
      if (this.aiActiveProfileId) {
        const active = this.aiSavedProfiles.find((x) => x.id === this.aiActiveProfileId);
        if (active && active.model !== m) {
          this.aiActiveProfileId = '';
        }
      }
      this.persist();
    },
    setCustomThemeColors(
      patch: Partial<
        Pick<
          Settings,
          | 'customBgLight'
          | 'customTextLight'
          | 'customBgDark'
          | 'customTextDark'
          | 'customHighlightLight'
          | 'customHighlightDark'
          | 'customActiveLineLight'
          | 'customActiveLineDark'
          | 'customCodeBgLight'
          | 'customCodeBgDark'
          | 'customQuoteBgLight'
          | 'customQuoteBgDark'
        >
      >,
    ) {
      if (patch.customBgLight !== undefined) this.customBgLight = patch.customBgLight;
      if (patch.customTextLight !== undefined) this.customTextLight = patch.customTextLight;
      if (patch.customBgDark !== undefined) this.customBgDark = patch.customBgDark;
      if (patch.customTextDark !== undefined) this.customTextDark = patch.customTextDark;
      if (patch.customHighlightLight !== undefined) this.customHighlightLight = patch.customHighlightLight;
      if (patch.customHighlightDark !== undefined) this.customHighlightDark = patch.customHighlightDark;
      if (patch.customActiveLineLight !== undefined) this.customActiveLineLight = patch.customActiveLineLight;
      if (patch.customActiveLineDark !== undefined) this.customActiveLineDark = patch.customActiveLineDark;
      if (patch.customCodeBgLight !== undefined) this.customCodeBgLight = patch.customCodeBgLight;
      if (patch.customCodeBgDark !== undefined) this.customCodeBgDark = patch.customCodeBgDark;
      if (patch.customQuoteBgLight !== undefined) this.customQuoteBgLight = patch.customQuoteBgLight;
      if (patch.customQuoteBgDark !== undefined) this.customQuoteBgDark = patch.customQuoteBgDark;
      this.persist();
    },
    resetCustomThemeColors() {
      this.customBgLight = '';
      this.customTextLight = '';
      this.customBgDark = '';
      this.customTextDark = '';
      this.customHighlightLight = '';
      this.customHighlightDark = '';
      this.customActiveLineLight = '';
      this.customActiveLineDark = '';
      this.customCodeBgLight = '';
      this.customCodeBgDark = '';
      this.customQuoteBgLight = '';
      this.customQuoteBgDark = '';
      this.persist();
    },
    setAlwaysOnTop(val: boolean) {
      this.alwaysOnTop = Boolean(val);
      this.persist();
    },
    toggleAlwaysOnTop() {
      this.alwaysOnTop = !this.alwaysOnTop;
      this.persist();
    },
    toggleFormattingBar() {
      const next = !(this.formatBar || this.showFormattingBar);
      this.formatBar = next;
      this.showFormattingBar = next;
      if (next && (this.viewMode === 'preview' || this.viewMode === 'mindmap')) {
        this.viewMode = 'liveEdit';
      }
      this.persist();
    },
    toggleFormatBar() {
      const next = !(this.formatBar || this.showFormattingBar);
      this.formatBar = next;
      this.showFormattingBar = next;
      if (next && (this.viewMode === 'preview' || this.viewMode === 'mindmap')) {
        this.viewMode = 'liveEdit';
      }
      this.persist();
    },
    toggleSeparateTabBarRow() {
      this.separateTabBarRow = !this.separateTabBarRow;
      if (this.separateTabBarRow) {
        this.mergeMenuAndTabBar = false;
      }
      this.persist();
    },
    setAiBaseUrl(u: string) {
      this.aiBaseUrl = u;
      if (this.aiProvider) {
        const next = { ...(this.aiBaseUrls || {}) };
        if (u.trim()) next[this.aiProvider] = u.trim();
        else delete next[this.aiProvider];
        this.aiBaseUrls = next;
      }
      this.persist();
    },
    setAiThinkingEffort(effort: ThinkingEffort) {
      this.aiThinkingEffort = effort;
      this.persist();
    },
    setAiAssistantMode(mode: AiAssistantMode) {
      this.aiAssistantMode = mode;
      this.persist();
    },
    addAiRewriteShortcut(title: string, prompt: string): AiRewriteShortcut | null {
      const { list, added } = addAiRewriteShortcut(this.aiRewriteShortcuts || [], title, prompt);
      this.aiRewriteShortcuts = list;
      if (added) this.persist();
      return added;
    },
    removeAiRewriteShortcut(id: string) {
      this.aiRewriteShortcuts = removeAiRewriteShortcut(this.aiRewriteShortcuts || [], id);
      this.persist();
    },
    upsertAiProfile(profile: Omit<SavedAiModelProfile, 'id'> & { id?: string }): SavedAiModelProfile {
      const id =
        profile.id?.trim() ||
        `aip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const clean: SavedAiModelProfile = {
        id,
        name: profile.name.trim() || `${profile.provider} / ${profile.model}`,
        provider: profile.provider.trim(),
        apiFormat: profile.apiFormat,
        model: profile.model.trim(),
        baseUrl: profile.baseUrl?.trim() || undefined,
        keySlot: profile.keySlot?.trim() || undefined,
        thinkingEffort: profile.thinkingEffort,
      };
      const idx = this.aiSavedProfiles.findIndex((p) => p.id === id);
      if (idx >= 0) {
        const copy = [...this.aiSavedProfiles];
        copy[idx] = clean;
        this.aiSavedProfiles = copy;
      } else {
        this.aiSavedProfiles = [...this.aiSavedProfiles, clean];
      }
      this.aiActiveProfileId = clean.id;
      this.persist();
      return clean;
    },
    removeAiProfile(id: string) {
      this.aiSavedProfiles = this.aiSavedProfiles.filter((p) => p.id !== id);
      if (this.aiActiveProfileId === id) {
        this.aiActiveProfileId = '';
      }
      this.persist();
    },
    activateAiProfile(id: string) {
      const found = this.aiSavedProfiles.find((p) => p.id === id);
      if (!found) return;
      this.aiActiveProfileId = found.id;
      this.aiProvider = found.provider;
      this.aiModel = found.model;
      this.aiModels = { ...(this.aiModels || {}), [found.provider]: found.model };
      this.aiBaseUrl = found.baseUrl || '';
      if (found.baseUrl) {
        this.aiBaseUrls = { ...(this.aiBaseUrls || {}), [found.provider]: found.baseUrl };
      }
      if (found.thinkingEffort) {
        this.aiThinkingEffort = found.thinkingEffort;
      }
      this.aiEnabled = true;
      this.persist();
    },
    setWorkspaceBibliography(p: string) {
      this.workspaceBibliography = p;
      this.persist();
    },
    setWorkspaceCsl(p: string) {
      this.workspaceCsl = p;
      this.persist();
    },
    toggleAutoGit() {
      this.autoGitEnabled = !this.autoGitEnabled;
      // v4.0.2: panel visibility decoupled from autoGit (#55) — hiding the
      // pane no longer disables sync. Re-enabling sync surfaces the panel
      // again only if the user hasn't explicitly hidden it.
      if (this.autoGitEnabled && !this.showHistoryPanel) this.showHistoryPanel = true;
      this.persist();
    },
    toggleAutoGitAiMessage() {
      this.autoGitAiMessage = !this.autoGitAiMessage;
      this.persist();
    },
    toggleHistoryPanel() {
      if (this.rightSidebarHidden && this.showHistoryPanel) {
        this.activeRightTab = 'history';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showHistoryPanel = !this.showHistoryPanel;
      if (this.showHistoryPanel) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'history';
      }
      this.persist();
    },
    /** v4.6 F1 — toggle the Properties inspector pane (⌘⇧I). */
    toggleInspector() {
      if (this.rightSidebarHidden && this.showInspector) {
        this.activeRightTab = 'inspector';
        this.ensureRightSidebarVisible();
        this.persist();
        return;
      }
      this.showInspector = !this.showInspector;
      if (this.showInspector) {
        this.ensureRightSidebarVisible();
        this.activeRightTab = 'inspector';
      }
      this.persist();
    },
    setRightSidebarPaneHeight(paneId: string, px: number) {
      const clean = Math.max(80, Math.min(2000, Math.round(px) || 0));
      // Allocate a fresh object so Vue reactivity picks up the mutation
      // (the persist() write would catch it, but watchers keyed on the
      // map need the identity change to fire).
      this.rightSidebarPaneHeights = { ...this.rightSidebarPaneHeights, [paneId]: clean };
      this.persist();
    },
    /** Double-click on one splitter: even out the pane heights only. */
    resetRightSidebarPaneHeights() {
      this.rightSidebarPaneHeights = {};
      this.persist();
    },
    /** E3 — "Reset sidebar layout": pane heights, pane order and the sidebar
     *  width all go back to their defaults (it used to reset heights only,
     *  leaving a reordered, 400 px sidebar looking un-reset). */
    resetRightSidebarLayout() {
      const d = defaults();
      this.rightSidebarPaneHeights = {};
      this.rsPaneOrder = [...d.rsPaneOrder];
      this.sideSidebarWidth = d.sideSidebarWidth;
      this.persist();
    },
    /** The view.resetSidebarPanes command's entry point (useCommands.ts). */
    clearRightSidebarPaneHeights() {
      this.resetRightSidebarLayout();
    },
    setAutoGitDebounceSeconds(n: number) {
      this.autoGitDebounceSeconds = Math.max(5, Math.min(600, Math.round(n) || 30));
      this.persist();
    },
    setUiFontSize(n: number) {
      this.uiFontSize = Math.max(10, Math.min(20, n));
      this.persist();
    },
    setLanguage(lang: AppLanguage) {
      this.language = lang;
      this.persist();
    },
    setCustomCssPath(p: string) {
      this.customCssPath = p;
      this.persist();
    },
    setLastCustomExportDir(dir: string) {
      this.lastCustomExportDir = dir;
      this.persist();
    },
    setLastCustomExportFormat(fmt: 'pdf' | 'pdf-image' | 'html' | 'docx' | 'epub' | 'odt' | 'latex' | 'rtf' | 'png' | 'textpack' | 'mdz') {
      this.lastCustomExportFormat = fmt;
      this.persist();
    },
    addSyncVault(localPath: string, name?: string) {
      const trimmed = localPath.trim();
      if (!trimmed) return;
      const norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (this.syncVaults.some((v) => v.localPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === norm)) {
        return;
      }
      const fallbackName = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || trimmed;
      this.syncVaults.push({
        id: `vault-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: (name || fallbackName).trim(),
        localPath: trimmed,
        enabled: true,
      });
      this.syncOnlyRegisteredVaults = true;
      this.persist();
    },
    removeSyncVault(id: string) {
      this.syncVaults = this.syncVaults.filter((v) => v.id !== id);
      if (this.syncVaults.length === 0) {
        this.syncOnlyRegisteredVaults = false;
      }
      this.persist();
    },
    toggleSyncVault(id: string) {
      const v = this.syncVaults.find((x) => x.id === id);
      if (v) {
        v.enabled = !v.enabled;
        this.persist();
      }
    },
    toggleSyncOnlyRegisteredVaults() {
      this.syncOnlyRegisteredVaults = !this.syncOnlyRegisteredVaults;
      this.persist();
    },
    addGitSyncTarget(localPath: string, name?: string) {
      const trimmed = localPath.trim();
      if (!trimmed) return;
      const norm = normalizeVaultPath(trimmed);
      const existing = this.gitSyncTargets.find((t) => normalizeVaultPath(t.localPath) === norm);
      if (existing) {
        existing.enabled = true;
        if (name?.trim()) existing.name = name.trim();
        this.persist();
        return;
      }
      const fallbackName =
        trimmed.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || trimmed;
      this.gitSyncTargets.push({
        id: `git-target-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: (name || fallbackName).trim(),
        localPath: trimmed,
        enabled: true,
      });
      this.persist();
    },
    removeGitSyncTarget(id: string) {
      this.gitSyncTargets = this.gitSyncTargets.filter((t) => t.id !== id);
      this.persist();
    },
    toggleGitSyncTarget(id: string) {
      const target = this.gitSyncTargets.find((t) => t.id === id);
      if (target) {
        target.enabled = !target.enabled;
        this.persist();
      }
    },
    togglePreviewFitWidth() {
      this.previewFitWidth = !this.previewFitWidth;
      this.persist();
    },
    toggleLimitEditorWidth() {
      this.limitEditorWidth = !this.limitEditorWidth;
      this.persist();
    },
    toggleRagEnabled() {
      this.ragEnabled = !this.ragEnabled;
      this.persist();
    },
    toggleWritingStats() {
      this.showWritingStats = !this.showWritingStats;
      this.persist();
    },
    toggleWorkspaceDailyTotal() {
      this.showWorkspaceDailyTotal = !this.showWorkspaceDailyTotal;
      this.persist();
    },
    /**
     * v2.5 F3: shallow-merge a partial `pdfDefaults` patch. Used by the
     * Settings panel so each `<select>`/`<input>` only has to send the one
     * field it changed.
     */
    setPdfDefaults(patch: Partial<PdfDefaults>) {
      this.pdfDefaults = mergePdfDefaults({ ...this.pdfDefaults, ...patch });
      if (typeof patch.toc === 'boolean') {
        this.exportIncludeTocPage = this.pdfDefaults.toc;
      }
      this.persist();
    },
    resetPdfDefaults() {
      this.pdfDefaults = defaultPdfDefaults();
      this.exportIncludeTocPage = this.pdfDefaults.toc;
      this.persist();
    },
    togglePomodoroShowControls() {
      this.pomodoroShowControls = !this.pomodoroShowControls;
      this.persist();
    },
    togglePomodoroAutoEngageFocus() {
      this.pomodoroAutoEngageFocus = !this.pomodoroAutoEngageFocus;
      this.persist();
    },
    setPomodoroDefaultMinutes(n: number) {
      const clean = Math.max(1, Math.min(600, Math.round(n) || 25));
      this.pomodoroDefaultMinutes = clean;
      this.persist();
    },
    toggleSlashCommandsEnabled() {
      this.slashCommandsEnabled = !this.slashCommandsEnabled;
      this.persist();
    },
    toggleFenceLanguageSuggestions() {
      this.fenceLanguageSuggestions = !this.fenceLanguageSuggestions;
      this.persist();
    },
    toggleDailyNotes() {
      this.dailyNotesEnabled = !this.dailyNotesEnabled;
      this.persist();
    },
    setDailyNotesEnabled(v: boolean) {
      this.dailyNotesEnabled = Boolean(v);
      this.persist();
    },
    toggleAutoUpdateLinksOnRename() {
      this.autoUpdateLinksOnRename = !this.autoUpdateLinksOnRename;
      this.persist();
    },
    setAutoUpdateLinksOnRename(v: boolean) {
      this.autoUpdateLinksOnRename = Boolean(v);
      this.persist();
    },
    toggleImageExportBranding() {
      this.imageExportBranding = !this.imageExportBranding;
      this.persist();
    },
    setGlobalZoom(n: number) {
      // Clamp to a sane range: 0.75 (text uncomfortably small) to 2.5 (text
      // huge for accessibility / 8K screens). Round to 0.05 so the slider
      // / shortcuts don't accumulate floating-point drift.
      const clean = Math.max(0.75, Math.min(2.5, Math.round((n || 1) * 20) / 20));
      this.globalZoom = clean;
      this.persist();
    },
    zoomIn() {
      this.setGlobalZoom((this.globalZoom || 1) + 0.1);
    },
    zoomOut() {
      this.setGlobalZoom((this.globalZoom || 1) - 0.1);
    },
    resetZoom() {
      this.setGlobalZoom(1);
    },
    toggleWheelZoom() {
      this.wheelZoomEnabled = !this.wheelZoomEnabled;
      this.persist();
    },
    toggleQuickCapture() {
      this.quickCaptureEnabled = !this.quickCaptureEnabled;
      this.persist();
    },
    setQuickCaptureShortcut(accel: string) {
      this.quickCaptureShortcut = accel.trim();
      this.persist();
    },
    setDocxPreset(preset: 'plain' | 'report' | 'academic') {
      this.docxPreset = preset;
      this.persist();
    },
    /** #553 — path to a .docx whose styles should be reused on Word exports. */
    setDocxReferenceDoc(path: string) {
      this.docxReferenceDoc = path.trim();
      this.persist();
    },
    setPrintTheme(mode: 'light' | 'dark' | 'follow') {
      this.printTheme = mode;
      this.persist();
    },
    toggleFolding() {
      this.foldingEnabled = !this.foldingEnabled;
      this.persist();
    },
    togglePreviewHeadingFold() {
      this.showPreviewHeadingFold = !this.showPreviewHeadingFold;
      this.persist();
    },

    toggleCodeBlockLineNumbers() {
      this.codeBlockLineNumbers = !this.codeBlockLineNumbers;
      this.persist();
    },
    toggleCodeBlockRunEnabled() {
      this.codeBlockRunEnabled = !this.codeBlockRunEnabled;
      this.persist();
    },
    setCodeBlockRunTimeoutSec(sec: number) {
      const n = Math.max(1, Math.min(60, Math.round(Number(sec) || 10)));
      this.codeBlockRunTimeoutSec = n;
      this.persist();
    },
    setCodeBlockRunMaxLines(lines: number) {
      const n = Math.max(10, Math.min(2000, Math.round(Number(lines) || 200)));
      this.codeBlockRunMaxLines = n;
      this.persist();
    },
    toggleCodeBlockWrap() {
      this.codeBlockWrap = !this.codeBlockWrap;
      this.persist();
    },
    toggleExplorerFullNames() {
      this.explorerFullNames = !this.explorerFullNames;
      this.persist();
    },
    toggleExplorerDoubleClickFolders() {
      this.explorerDoubleClickFolders = !this.explorerDoubleClickFolders;
      this.persist();
    },
    toggleExplorerDoubleClickFiles() {
      this.explorerDoubleClickFiles = !this.explorerDoubleClickFiles;
      this.persist();
    },
    toggleExplorerShowFolderCount() {
      this.explorerShowFolderCount = !this.explorerShowFolderCount;
      this.persist();
    },
    toggleExplorerFollowActive() {
      this.explorerFollowActive = !this.explorerFollowActive;
      this.persist();
    },
    toggleExplorerShowHidden() {
      this.explorerShowHidden = !this.explorerShowHidden;
      this.persist();
    },
    toggleExplorerExt(ext: string) {
      const next = new Set(this.explorerExtFilter);
      if (next.has(ext)) next.delete(ext);
      else next.add(ext);
      this.explorerExtFilter = [...next].sort();
      this.persist();
    },
    clearExplorerExtFilter() {
      this.explorerExtFilter = [];
      this.persist();
    },
    setExplorerSort(folder: string, mode: TreeSortMode) {
      const next = { ...this.explorerSortByFolder };
      if (mode === 'name-asc') delete next[folder];
      else next[folder] = mode;
      this.explorerSortByFolder = next;
      this.persist();
    },
    toggleSplitLiveSync() {
      this.splitLiveSync = !this.splitLiveSync;
      this.persist();
    },
    setSplitRatio(n: number) {
      this.splitRatio = clampSplitRatio(n);
      this.persist();
    },
    toggleDistinctSplitPanes() {
      this.distinctSplitPanes = !this.distinctSplitPanes;
      this.persist();
    },
    toggleMarkdownHardBreaks() {
      this.markdownHardBreaks = !this.markdownHardBreaks;
      this.persist();
    },
    setSpellcheckLang(code: string) {
      this.spellcheckLang = code || 'en_US';
      this.persist();
    },
    /** Patch any LanguageTool setting(s); open editors re-check. */
    setLanguageTool(patch: Partial<Pick<Settings,
      'ltMode' | 'ltLocalUrl' | 'ltUsername' | 'ltLanguage' | 'ltMotherTongue'
      | 'ltPreferredVariants' | 'ltLevel' | 'ltDisabledRules' | 'ltUserWords' | 'ltCheckWholeDoc'>>) {
      Object.assign(this, patch);
      this.persist();
      try {
        window.dispatchEvent(new CustomEvent(LT_SETTINGS_CHANGED_EVENT));
      } catch {}
    },
    ltDisableRule(ruleId: string) {
      if (!ruleId || this.ltDisabledRules.includes(ruleId)) return;
      this.setLanguageTool({ ltDisabledRules: [...this.ltDisabledRules, ruleId] });
    },
    ltAddUserWord(word: string) {
      const w = word.trim();
      if (!w || this.ltUserWords.includes(w)) return;
      this.setLanguageTool({ ltUserWords: [...this.ltUserWords, w] });
    },
    toggleSmartQuotes() {
      this.smartQuotes = !this.smartQuotes;
      this.persist();
    },
    toggleMarkdownAutoNumberHeadings() {
      this.markdownAutoNumberHeadings = !this.markdownAutoNumberHeadings;
      this.persist();
    },
    /** v4.3.0 issue #57b — reorder the right sidebar by moving a pane id to
     *  a new index. Tolerates out-of-range targets (clamps), no-ops for
     *  unknown ids. */
    moveRsPane(paneId: string, targetIdx: number) {
      const order = [...(this.rsPaneOrder || [])];
      const from = order.indexOf(paneId);
      if (from < 0) return;
      const [item] = order.splice(from, 1);
      const clamped = Math.max(0, Math.min(order.length, targetIdx));
      order.splice(clamped, 0, item);
      this.rsPaneOrder = order;
      this.persist();
    },
    resetRsPaneOrder() {
      this.rsPaneOrder = [...defaults().rsPaneOrder];
      this.persist();
    },
    /** v4.3.0 PR #74 — preview-only font size. Editor font is the existing
     *  `setFontSize`; this one drives `--content-font-size` (Preview.vue). */
    setPreviewFontSize(n: number) {
      this.previewFontSize = Math.max(10, Math.min(32, Math.round(n || defaults().previewFontSize)));
      this.persist();
    },
    // The fallbacks and the reset read defaults(): literals here went stale
    // when 5.0 moved both sizes to 16 (regression run F-9).
    previewFontIn() { this.setPreviewFontSize((this.previewFontSize || defaults().previewFontSize) + 1); },
    previewFontOut() { this.setPreviewFontSize((this.previewFontSize || defaults().previewFontSize) - 1); },
    resetPreviewFontSize() { this.setPreviewFontSize(defaults().previewFontSize); },
    /** v4.3.5 — flip between `shared` (`_assets/`) and `per-file`
     *  (`<basename>.assets/`) attachment storage layouts. */
    setAttachmentMode(mode: 'shared' | 'per-file' | 'custom' | 'base64') {
      this.attachmentMode =
        mode === 'per-file'
          ? 'per-file'
          : mode === 'custom'
            ? 'custom'
            : mode === 'base64'
              ? 'base64'
              : 'shared';
      this.persist();
    },
    setDefaultExportDir(dir: string) {
      this.defaultExportDir = (dir || '').trim();
      this.persist();
    },
    toggleExportHtmlWithNav() {
      this.exportHtmlWithNav = !this.exportHtmlWithNav;
      this.persist();
    },
    setExportHtmlWithNav(enabled: boolean) {
      this.exportHtmlWithNav = Boolean(enabled);
      this.persist();
    },
    setExportHtmlPaginated(enabled: boolean) {
      this.exportHtmlPaginated = Boolean(enabled);
      this.persist();
    },
    setExportHtmlTopicNav(enabled: boolean) {
      this.exportHtmlTopicNav = Boolean(enabled);
      this.persist();
    },
    setPastedImageFormat(fmt: PastedImageFormat) {
      this.pastedImageFormat = fmt === 'webp' || fmt === 'jpg' ? fmt : 'png';
      this.persist();
    },
    setListMultiLinePasteMode(mode: 'softBreak' | 'listItems') {
      this.listMultiLinePasteMode = mode === 'listItems' ? 'listItems' : 'softBreak';
      this.persist();
    },
    setExportHtmlContentWidth(widthPx: number) {
      const n = Number.isFinite(widthPx) ? Math.max(0, Math.round(widthPx)) : 960;
      this.exportHtmlContentWidth = n;
      this.persist();
    },
    toggleExportIncludeTocPage() {
      this.exportIncludeTocPage = !this.exportIncludeTocPage;
      this.pdfDefaults.toc = this.exportIncludeTocPage;
      this.persist();
    },
    setExportIncludeTocPage(enabled: boolean) {
      this.exportIncludeTocPage = Boolean(enabled);
      this.pdfDefaults.toc = this.exportIncludeTocPage;
      this.persist();
    },
    setExportMediaAlign(align: 'left' | 'center' | 'right') {
      this.exportMediaAlign = align === 'left' || align === 'right' ? align : 'center';
      this.persist();
    },
    setEditorMediaAlign(align: 'left' | 'center' | 'right') {
      this.editorMediaAlign = align === 'center' || align === 'right' ? align : 'left';
      this.persist();
    },
    toggleDocxFirstLineIndent() {
      this.docxFirstLineIndent = !this.docxFirstLineIndent;
      this.persist();
    },
    // #7 — Typora-style custom path template (used when attachmentMode==='custom').
    setAttachmentCustomPath(tpl: string) {
      const cleaned = (tpl || '').trim();
      this.attachmentCustomPath = cleaned || './images/${filename}/';
      this.persist();
    },
    setAssetsDirName(name: string) {
      // Strip slashes/backslashes — the path is joined by the image-paste
      // helper using the platform separator, so a name with separators would
      // create nested folders or break URL prefixes. Trim whitespace; fall
      // back to the default when empty.
      const cleaned = (name || '').replace(/[\\/]/g, '').trim();
      this.assetsDirName = cleaned || '_assets';
      this.persist();
    },
    /** Image-upload / 图床 config. One generic patch action — the Settings
     *  panel binds each field through it. Only whitelisted keys are accepted so
     *  a stray key can't pollute the persisted blob. */
    setImageUpload(
      patch: Partial<
        Pick<
          Settings,
          | 'imageUploader'
          | 'imageUploadOnPaste'
          | 'imageUploadKeepLocal'
          | 'picgoEndpoint'
          | 'imageUploadCommand'
          | 'smmsToken'
          | 's3Endpoint'
          | 's3Region'
          | 's3Bucket'
          | 's3AccessKeyId'
          | 's3SecretAccessKey'
          | 's3PathPrefix'
          | 's3CustomDomain'
          | 's3UsePathStyle'
          | 'ghImageRepo'
          | 'ghImageBranch'
          | 'ghImageToken'
          | 'ghImagePathPrefix'
          | 'ghImageDirTemplate'
          | 'ghImageFilenameTemplate'
          | 'ghImageCdn'
        >
      >,
    ) {
      const keys: (keyof Settings)[] = [
        'imageUploader', 'imageUploadOnPaste', 'imageUploadKeepLocal',
        'picgoEndpoint', 'imageUploadCommand', 'smmsToken',
        's3Endpoint', 's3Region', 's3Bucket', 's3AccessKeyId',
        's3SecretAccessKey', 's3PathPrefix', 's3CustomDomain', 's3UsePathStyle',
        'ghImageRepo', 'ghImageBranch', 'ghImageToken', 'ghImagePathPrefix',
        'ghImageDirTemplate', 'ghImageFilenameTemplate', 'ghImageCdn',
      ];
      for (const k of keys) {
        if (k in patch && (patch as any)[k] !== undefined) {
          (this as any)[k] = (patch as any)[k];
        }
      }
      this.persist();
    },
    /** v4.3.0 PR #74 — editor-only font size convenience wrappers. The
     *  underlying field is the existing `fontSize`. */
    editorFontIn() { this.setFontSize((this.fontSize || defaults().fontSize) + 1); },
    editorFontOut() { this.setFontSize((this.fontSize || defaults().fontSize) - 1); },
    resetEditorFontSize() { this.setFontSize(defaults().fontSize); },
    // v4.6 F6 — Inbox workflow toggles.
    toggleInboxWorkflow() {
      this.inboxWorkflowEnabled = !this.inboxWorkflowEnabled;
      this.persist();
    },
    toggleAutoAdvanceInbox() {
      this.autoAdvanceInboxAfterOrganize = !this.autoAdvanceInboxAfterOrganize;
      this.persist();
    },
    /** #812 — Align the frontend deviceId (Settings header + `${uuid}` snippets)
     *  with the canonical backend `~/.solomd-device-id` logged by sync. */
    setDeviceId(id: string) {
      const cleaned = (id || '').trim();
      if (!cleaned) return;
      this.deviceId = cleaned;
      try {
        localStorage.setItem(DEVICE_ID_KEY, cleaned);
      } catch {
        /* ignore */
      }
    },
  },
});
