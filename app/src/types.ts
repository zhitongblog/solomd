export type Language = 'markdown' | 'plaintext';
// `liveEdit` (v2.3) renders markdown formatting inline inside the editor —
// Typora / Obsidian Live Preview style. The editor IS the only pane in
// this mode; there is no separate preview column.
//
// `reading` (v2.4) is a full-bleed serif preview without any editor chrome:
// no toolbar, no file tree, no status bar — just the centered prose, like
// a book page. Toggled via Cmd+Shift+R / the toolbar's view-mode cycle,
// auto-applies on iOS when the `readingByDefaultOnMobile` setting is on.
export type ViewMode = 'edit' | 'preview' | 'split' | 'liveEdit' | 'reading' | 'mindmap';
export type Theme =
  | 'light'
  | 'dark'
  | 'lucius'
  | 'nord'
  | 'solarized-light'
  | 'solarized-dark'
  | 'monokai'
  | 'github-light'
  | 'dracula';

export interface Tab {
  id: string;
  filePath?: string;
  fileName: string;
  content: string;
  savedContent: string;
  encoding: string;
  language: Language;
  hadBom: boolean;
  // Line-ending of the file on disk. CodeMirror normalizes everything to
  // LF internally, so we track the original here and re-apply on save —
  // otherwise a Windows file (CRLF) would silently become LF the moment
  // the user touches the editor (and the dirty flag would lock in even
  // without edits because content drifts from savedContent).
  lineEnding?: 'lf' | 'crlf';
  showOutline?: boolean;
  /** #449 — Built-in welcome tour tabs live only in memory and can be closed
   *  at any time without an "unsaved changes" prompt (unless saved to disk). */
  ephemeral?: boolean;
  /** #403 — Pinned tabs stay grouped at the left of the tab strip and are
   *  skipped by batch close ("Close Others" / "Close Saved" / "Close All"). */
  pinned?: boolean;
  /** Last caret position (1-based line and column) reported by the editor.
   *  Persisted with the tab so a relaunch puts the caret back. */
  cursor?: { line: number; col: number };
  /** #672 — Optional tab group ID this tab belongs to. */
  groupId?: string;
  /** #710 / #798 — Original `.textpack` or `.mdz` archive path when editing an unpacked container. */
  textpackPath?: string;
  /** #724 / #798 — Temporary unpacked working directory for `.textpack` / `.mdz`, cleaned up on tab close. */
  textpackWorkDir?: string;
  /** #798 — Archive-relative entry-point path inside an opened `.mdz` container (e.g. `index.md` or `chapters/main.md`). */
  mdzEntryPoint?: string;
  /** #942 — Archive-relative path of the file this tab edits inside an opened `.mdz` (defaults to `mdzEntryPoint`). */
  mdzArchiveFile?: string;
  /** #942 — Every file entry inside the opened `.mdz` archive (archive-relative paths). */
  mdzFiles?: string[];
  /** #942 — Raw `manifest.json` text of the opened `.mdz`, when present. */
  mdzManifest?: string | null;
}

/** #672 — Browser-style collapsible color-coded tab group. */
export interface TabGroup {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
  /** Optional folder path when auto-grouped by parent directory. */
  folderPath?: string;
}

export interface FileReadResult {
  content: string;
  encoding: string;
  language: Language;
  had_bom: boolean;
}

// ---- Tile layout (split editor) ----

export type SplitDirection = 'horizontal' | 'vertical';

export interface TileLeaf {
  type: 'leaf';
  id: string;
  activeTabId: string;
}

export interface TileBranch {
  type: 'branch';
  id: string;
  direction: SplitDirection;
  sizes: [number, number]; // percentages summing to 100
  children: [TileNode, TileNode];
}

export type TileNode = TileLeaf | TileBranch;
