import { samePath, pathKey as normalizePathKey } from '../lib/path-key';
import { defineStore } from 'pinia';
import type { Language, Tab, TabGroup } from '../types';
import { useSettingsStore } from './settings';
import { useTilesStore } from './tiles';
import { useWritingSessionStore } from './writingSession';
import { useWindowsStore } from './windows';
import { stampGoalSetAtIfMissing } from '../composables/useWritingGoals';
import { hasUpgradeRestorePending } from '../lib/upgrade-restore';

// Legacy / global key (used when per-workspace tabs is OFF, and as the
// migration source on first upgrade).
const LS_KEY = 'solomd.tabs.v1';
// Per-workspace bucket prefix: `solomd.tabs.v1::<folder>`. Each workspace
// remembers its own open tabs, so opening folder A never dumps folder B's
// accumulated tabs, and two windows on different workspaces write distinct
// keys instead of clobbering one global blob.
const LS_BUCKET_PREFIX = 'solomd.tabs.v1::';
const NO_WORKSPACE = '__none__';

// #103 — auxiliary windows ("Open file in new window") get their own tab
// bucket so multiple windows on the same folder don't clobber each other's
// open tabs. The main window keeps the un-suffixed keys above (backward
// compatible — existing sessions restore unchanged); auxiliary windows
// append `::win::<label>`. Labels are the stable `solomd-window-N` ids the
// windows store hands out.
const AUX_LABEL_PREFIX = 'solomd-window-';

/** The current Tauri window's label, or 'main' outside Tauri (Vitest, the
 *  marketing site preview, etc.). Read lazily and defensively because tabs.ts
 *  initializes before the Tauri API is guaranteed ready. */
function currentWindowLabel(): string {
  try {
    const internals = (window as any).__TAURI_INTERNALS__;
    const label = internals?.metadata?.currentWindow?.label;
    if (typeof label === 'string' && label) return label;
  } catch {}
  return 'main';
}

/** Per-window scope suffix appended to a bucket key. Empty for the main
 *  window (preserves legacy keys); `::win::<label>` for auxiliary windows. */
function windowScopeSuffix(): string {
  const label = currentWindowLabel();
  return label.startsWith(AUX_LABEL_PREFIX) ? `::win::${label}` : '';
}

let nextId = 1;
const newId = () => `tab-${Date.now()}-${nextId++}`;

function inferLanguage(name: string): Language {
  const lower = name.toLowerCase();
  if (/\.(md|markdown|mdown|mkd|textpack|textbundle|mdz)$/.test(lower)) return 'markdown';
  return 'plaintext';
}

/** #942 — Tab label for an archive-backed tab: the entry file keeps the
 * archive's own name (as #768/#798 did); another file in the archive shows
 * its archive-relative path so it is distinguishable from siblings. */
function archiveDisplayName(t: Pick<Tab, 'mdzEntryPoint' | 'mdzArchiveFile'>, archiveName: string): string {
  const file = t.mdzArchiveFile;
  if (file && t.mdzEntryPoint && file !== t.mdzEntryPoint) return file;
  return archiveName;
}

interface PersistedState {
  tabs: Tab[];
  activeId: string;
  groups: TabGroup[];
}

export const TAB_GROUP_COLORS = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#ec4899',
  '#06b6d4',
];

/** Read-only check for the "restore previous session" setting, inlined
 *  from localStorage so we can run before the settings store hydrates. */
function restoreSessionEnabled(): boolean {
  try {
    const raw = localStorage.getItem('solomd.settings.v1');
    if (raw) {
      const s = JSON.parse(raw);
      if (s && typeof s.restoreSession === 'boolean') return s.restoreSession;
    }
  } catch {}
  return true;
}

/** Per-workspace tab scoping. Default ON. Inlined from localStorage so it
 *  works before the settings store hydrates (loadPersisted runs at store
 *  creation). */
function perWorkspaceTabsEnabled(): boolean {
  try {
    const raw = localStorage.getItem('solomd.settings.v1');
    if (raw) {
      const s = JSON.parse(raw);
      if (s && typeof s.perWorkspaceTabs === 'boolean') return s.perWorkspaceTabs;
    }
  } catch {}
  return true;
}

/** Current workspace folder, read straight from localStorage to avoid a
 *  static import cycle with the workspace store and to work at init time. */
function currentWorkspaceFolder(): string | null {
  try {
    const raw = localStorage.getItem('solomd.workspace.v1');
    if (raw) {
      const w = JSON.parse(raw);
      if (w && typeof w.currentFolder === 'string') return w.currentFolder;
    }
  } catch {}
  return null;
}

/** localStorage key for a workspace's tab bucket. Falls back to the single
 *  global key when per-workspace scoping is off. Auxiliary windows (#103)
 *  get a per-window suffix so they don't share a bucket with the main window
 *  or each other; the main window's keys are unchanged. */
function bucketKey(folder: string | null): string {
  if (!perWorkspaceTabsEnabled()) return LS_KEY + windowScopeSuffix();
  return LS_BUCKET_PREFIX + (folder || NO_WORKSPACE) + windowScopeSuffix();
}

function isDirty(t: Tab): boolean {
  if (t.ephemeral && !t.filePath) return false;
  return t.content !== t.savedContent;
}

/** True when `filePath` lives inside `folder`. Separator- and (on Windows)
 *  case-insensitive so OneDrive / drive-letter paths compare correctly. */
function inFolder(filePath: string | undefined, folder: string | null): boolean {
  if (!filePath || !folder) return false;
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = norm(folder);
  const fp = norm(filePath);
  const ci = /^[a-zA-Z]:\//.test(root);
  const r = ci ? root.toLowerCase() : root;
  const f = ci ? fp.toLowerCase() : fp;
  return f === r || f.startsWith(r + '/');
}

function readBucket(key: string): PersistedState | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const data = JSON.parse(raw) as PersistedState;
      if (Array.isArray(data.tabs)) {
        for (const t of data.tabs) {
          if (typeof t.content === 'string' && t.content.includes('\r\n')) {
            t.content = t.content.replace(/\r\n/g, '\n');
          }
          if (t.savedContent === undefined) {
            t.savedContent = t.content;
          } else if (typeof t.savedContent === 'string' && t.savedContent.includes('\r\n')) {
            t.savedContent = t.savedContent.replace(/\r\n/g, '\n');
          }
        }
        return {
          tabs: data.tabs,
          activeId: data.activeId || '',
          groups: Array.isArray(data.groups) ? data.groups : [],
        };
      }
    }
  } catch {}
  return null;
}

function loadPersisted(): PersistedState {
  if (!restoreSessionEnabled() && !hasUpgradeRestorePending()) {
    return { tabs: [], activeId: '', groups: [] };
  }
  // Per-workspace OFF → behave exactly like before (single global blob).
  if (!perWorkspaceTabsEnabled()) {
    return readBucket(bucketKey(null)) ?? { tabs: [], activeId: '', groups: [] };
  }
  const folder = currentWorkspaceFolder();
  const bucket = readBucket(bucketKey(folder));
  if (bucket) return bucket;
  // #103 — auxiliary windows never inherit the main window's legacy global
  // tab blob; they start from their own (possibly empty) bucket and get
  // their document via the `?path=` query param. Only the main window runs
  // the upgrade migration below.
  if (windowScopeSuffix()) return { tabs: [], activeId: '', groups: [] };
  // First launch after upgrade: no bucket yet for this workspace. Seed it
  // by scoping the legacy global tab list to the current folder (plus any
  // untitled or unsaved tabs), so an upgrading user with tabs accumulated
  // across many folders doesn't get all of them dumped into this window.
  const legacy = readBucket(LS_KEY);
  if (legacy) {
    const scoped = legacy.tabs.filter(
      (t) => !(t.textpackPath || t.filePath) || inFolder(t.textpackPath || t.filePath, folder) || isDirty(t),
    );
    const activeKept = scoped.some((t) => t.id === legacy.activeId);
    return {
      tabs: scoped,
      activeId: activeKept ? legacy.activeId : scoped[0]?.id ?? '',
      groups: Array.isArray(legacy.groups) ? legacy.groups : [],
    };
  }
  return { tabs: [], activeId: '', groups: [] };
}

/**
 * B4 — "reopen closed tab" (Typora ⌘⇧T). What a closed tab needs to come
 * back: its path (re-read from disk, so it is never stale), or — for a note
 * that was never saved and was discarded on close — its text. Kept in memory
 * only, per window, like a browser's; capped so it cannot grow without bound.
 */
export interface ClosedTabRecord {
  filePath?: string;
  fileName: string;
  content: string;
  language: Language;
}
const CLOSED_TAB_LIMIT = 20;
const closedTabs: ClosedTabRecord[] = [];

/**
 * #508 — Most-Recently-Used (MRU) tab order for `Ctrl+Tab` / `Ctrl+Shift+Tab`.
 * `mruTabIds[0]` is the currently active tab; `mruTabIds[1]` is the previously
 * active tab so a single `Ctrl+Tab` toggles between the two most recent tabs,
 * while holding `Ctrl` and pressing `Tab` repeatedly walks `mruCycleSnapshot`.
 */
const mruTabIds: string[] = [];
let mruCycleSnapshot: string[] | null = null;
let mruCycleIndex = 0;

function recordMruVisit(id: string) {
  if (!id) return;
  const idx = mruTabIds.indexOf(id);
  if (idx !== -1) mruTabIds.splice(idx, 1);
  mruTabIds.unshift(id);
}

/**
 * A12 — caret positions to put back once, for tabs that came back from a
 * persisted session (launch, or returning to a workspace). Snapshotted at
 * load time so the editor's own first cursor report (line 1 on mount) cannot
 * overwrite the remembered position before the pane gets to apply it.
 * Non-reactive on purpose: it is consumed, never rendered.
 */
const launchCursors = new Map<string, { line: number; col: number }>();
function rememberLaunchCursors(list: Tab[]) {
  for (const t of list) {
    const c = t.cursor;
    if (c && Number.isFinite(c.line) && c.line >= 1) launchCursors.set(t.id, { line: c.line, col: c.col || 1 });
  }
}
let cursorPersistTimer: ReturnType<typeof setTimeout> | null = null;

export const useTabsStore = defineStore('tabs', {
  state: (): PersistedState & { contentRevision: number } => {
    const s = loadPersisted();
    rememberLaunchCursors(s.tabs);
    if (s.activeId) recordMruVisit(s.activeId);
    return { ...s, contentRevision: 0 };
  },
  getters: {
    activeTab(state): Tab | undefined {
      return state.tabs.find((t) => t.id === state.activeId);
    },
    isDirty(): (id: string) => boolean {
      return (id: string) => {
        const t = this.tabs.find((x) => x.id === id);
        if (!t) return false;
        if (t.ephemeral && !t.filePath) return false;
        return t.content !== t.savedContent;
      };
    },
  },
  actions: {
    newTab(opts?: { fileName?: string; language?: Language }) {
      const fileName = opts?.fileName ?? 'Untitled.md';
      const language = opts?.language ?? inferLanguage(fileName);
      const settings = useSettingsStore();
      const tab: Tab = {
        id: newId(),
        fileName,
        content: '',
        savedContent: '',
        encoding: 'UTF-8',
        language,
        hadBom: false,
        showOutline: language === 'markdown' && settings.showOutline,
      };
      this.tabs.push(tab);
      this.activeId = tab.id;
      recordMruVisit(tab.id);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('solomd:leave-center-overlay'));
      }
      return tab;
    },
    openFromDisk(payload: {
      filePath: string;
      content: string;
      encoding: string;
      language: Language;
      hadBom: boolean;
      fileName?: string;
      textpackPath?: string;
      textpackWorkDir?: string;
      mdzEntryPoint?: string;
      mdzArchiveFile?: string;
      mdzFiles?: string[];
      mdzManifest?: string | null;
    }) {
      // #942 — Inside an `.mdz` archive, each Markdown entry is its own tab:
      // the archive path alone identifies the container, not the document.
      const sameMdzDocument = (t: Tab) => {
        if (payload.mdzArchiveFile || t.mdzArchiveFile) {
          return (payload.mdzArchiveFile || payload.mdzEntryPoint || '') ===
            (t.mdzArchiveFile || t.mdzEntryPoint || '');
        }
        return true;
      };
      // One file, one tab — however the path is spelled (lib/path-key.ts):
      // `c:\notes\a.md` and `C:\Notes\a.md` are the same document on Windows,
      // and two buffers of it would lose whichever is saved first.
      const existing = this.tabs.find(
        (t) =>
          samePath(t.filePath, payload.filePath) ||
          (payload.textpackPath && t.textpackPath &&
            samePath(t.textpackPath, payload.textpackPath) &&
            sameMdzDocument(t)),
      );
      if (existing) {
        this.activeId = existing.id;
        recordMruVisit(existing.id);
        if (payload.textpackPath) existing.textpackPath = payload.textpackPath;
        if (payload.textpackWorkDir) existing.textpackWorkDir = payload.textpackWorkDir;
        if (payload.mdzEntryPoint) existing.mdzEntryPoint = payload.mdzEntryPoint;
        if (payload.mdzArchiveFile) existing.mdzArchiveFile = payload.mdzArchiveFile;
        if (payload.mdzFiles) existing.mdzFiles = payload.mdzFiles;
        if (payload.mdzManifest !== undefined) existing.mdzManifest = payload.mdzManifest;
        if (payload.fileName) existing.fileName = payload.fileName;
        // #317 — and adopt what the caller just read off disk. Opening a file
        // that is already open used to only focus the tab and throw the fresh
        // read away, so a document another editor had changed kept showing the
        // stale copy with no way to refresh it from inside the app — opening
        // it again, the obvious move, did nothing. Unsaved edits are never
        // discarded: a dirty tab keeps its text and the watcher's conflict
        // dialog owns that case.
        if (existing.content === existing.savedContent) {
          this.applyDiskRead(existing.id, payload);
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('solomd:leave-center-overlay'));
        }
        return existing;
      }
      const fileName = payload.fileName || (payload.filePath.split(/[\\/]/).pop() ?? 'Untitled');
      const settings = useSettingsStore();
      // CodeMirror normalizes \r\n → \n when the doc is created. Mirror
      // that normalization here so content and savedContent stay in
      // lock-step — otherwise opening a Windows-saved file makes the
      // tab "dirty" the moment any docChanged transaction fires
      // (cursor click, extension dispatch) and closing prompts to
      // save even though the user didn't edit anything.
      const lineEnding: 'lf' | 'crlf' = payload.content.includes('\r\n')
        ? 'crlf'
        : 'lf';
      const normalized =
        lineEnding === 'crlf' ? payload.content.replace(/\r\n/g, '\n') : payload.content;
      const tab: Tab = {
        id: newId(),
        filePath: payload.filePath,
        fileName,
        content: normalized,
        savedContent: normalized,
        encoding: payload.encoding,
        language: payload.language,
        hadBom: payload.hadBom,
        lineEnding,
        showOutline: payload.language === 'markdown' && settings.showOutline,
        ...(payload.textpackPath ? { textpackPath: payload.textpackPath } : {}),
        ...(payload.textpackWorkDir ? { textpackWorkDir: payload.textpackWorkDir } : {}),
        ...(payload.mdzEntryPoint ? { mdzEntryPoint: payload.mdzEntryPoint } : {}),
        ...(payload.mdzArchiveFile ? { mdzArchiveFile: payload.mdzArchiveFile } : {}),
        ...(payload.mdzFiles ? { mdzFiles: payload.mdzFiles } : {}),
        ...(payload.mdzManifest !== undefined ? { mdzManifest: payload.mdzManifest } : {}),
      };
      // #649 — When opening a real file from disk, replace/dismiss a clean empty
      // default `Untitled.md` tab (only when it is the sole tab or the active tab,
      // so an unfocused split pane's blank scratchpad is never silently destroyed).
      const isDisposableUntitled = (t: Tab) =>
        !t.filePath && t.content === '' && t.savedContent === '' && !t.pinned;
      const disposableIdx = this.tabs.findIndex(
        (t) => isDisposableUntitled(t) && (this.tabs.length === 1 || t.id === this.activeId),
      );
      const disposableId = disposableIdx >= 0 ? this.tabs[disposableIdx].id : null;
      if (disposableIdx >= 0) {
        this.tabs.splice(disposableIdx, 1, tab);
      } else {
        this.tabs.push(tab);
      }
      this.activeId = tab.id;
      recordMruVisit(tab.id);
      if (disposableId) {
        try {
          const tiles = useTilesStore();
          tiles.syncFromTabs(tab.id);
          tiles.removePaneReferences(disposableId);
        } catch {
          /* unit tests without tiles store */
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('solomd:leave-center-overlay'));
      }
      return tab;
    },
    /** #317 — apply a fresh read of the file to an open tab. The tab ends up
     *  clean, because what it shows is exactly what the file holds. Line
     *  endings are normalized the way `openFromDisk` does, or the tab would
     *  read as dirty the moment the editor touched it. Returns whether
     *  anything actually changed. */
    applyDiskRead(
      id: string,
      payload: { content: string; encoding: string; hadBom: boolean },
    ): boolean {
      const t = this.tabs.find((x) => x.id === id);
      if (!t) return false;
      const lineEnding: 'lf' | 'crlf' = payload.content.includes('\r\n') ? 'crlf' : 'lf';
      const normalized =
        lineEnding === 'crlf' ? payload.content.replace(/\r\n/g, '\n') : payload.content;
      const changed = t.content !== normalized || t.savedContent !== normalized;
      t.content = normalized;
      t.savedContent = normalized;
      t.encoding = payload.encoding;
      t.hadBom = payload.hadBom;
      t.lineEnding = lineEnding;
      if (changed) this.contentRevision += 1;
      return changed;
    },
    setContent(id: string, content: string) {
      const t = this.tabs.find((x) => x.id === id);
      if (t && t.content !== content) {
        t.content = content;
        this.contentRevision += 1;
      }
    },
    /** A12 — record the caret (1-based line/col) the editor reports. The
     *  auto-persist watcher in App.vue keys on content, not on the caret,
     *  so persist here on a short debounce (one localStorage write per
     *  pause, not per arrow key). */
    setCursor(id: string, line: number, col: number) {
      const t = this.tabs.find((x) => x.id === id);
      if (!t || line < 1) return;
      if (t.cursor && t.cursor.line === line && t.cursor.col === col) return;
      t.cursor = { line, col };
      if (cursorPersistTimer) clearTimeout(cursorPersistTimer);
      cursorPersistTimer = setTimeout(() => {
        cursorPersistTimer = null;
        this.persist();
      }, 800);
    },
    /** A12 — the caret position remembered for this tab from the previous
     *  session, returned once (then forgotten). */
    takeLaunchCursor(id: string): { line: number; col: number } | null {
      const c = launchCursors.get(id) ?? null;
      launchCursors.delete(id);
      return c;
    },
    /** v4.6 F1 — apply content that was just written to disk by an external
     *  path (the Properties inspector's Rust frontmatter round-trip). Sets both
     *  `content` (so the editor reflows) and `savedContent` (so the tab is NOT
     *  left falsely dirty, since the bytes already match disk). Unlike
     *  `markSaved` this does no goal-stamping — the on-disk file IS the source
     *  of truth here and must stay byte-identical to what the editor shows. */
    applyExternalSave(id: string, content: string) {
      const t = this.tabs.find((x) => x.id === id);
      if (!t) return;
      t.content = content;
      t.savedContent = content;
      this.contentRevision += 1;
    },
    /** #91 — repoint a tab at a new path WITHOUT touching `savedContent`.
     *  Used when a file is renamed while it has unsaved edits: the on-disk
     *  file (now at `filePath`) still holds the old, last-saved bytes, which
     *  are exactly this tab's `savedContent`, so the tab must stay dirty
     *  (content !== savedContent) — otherwise the unsaved-dot vanishes and
     *  closing the tab silently drops the edits. markSaved() is wrong here
     *  because it sets savedContent = content (marks the tab clean). */
    renamePath(id: string, filePath: string) {
      const t = this.tabs.find((x) => x.id === id);
      if (!t) return;
      if (t.textpackPath && /\.(textpack|mdz)$/i.test(filePath)) {
        t.textpackPath = filePath;
        const archiveName = filePath.split(/[\\/]/).pop() ?? t.fileName;
        t.fileName = archiveDisplayName(t, archiveName);
        return;
      }
      t.filePath = filePath;
      t.fileName = filePath.split(/[\\/]/).pop() ?? t.fileName;
      t.language = inferLanguage(t.fileName);
    },
    markSaved(id: string, filePath: string) {
      const t = this.tabs.find((x) => x.id === id);
      if (!t) return;
      t.filePath = filePath;
      // Android SAF save-as hands back a content:// URI whose last '/'
      // segment is the percent-encoded documentId ("primary%3A…%2Fnote.md");
      // decode it so the tab shows "note.md", not the raw id.
      // #768 — When saving an opened `.textpack` archive, keep displaying the
      // `.textpack` filename instead of replacing it with the temp extracted `.md`.
      if (t.textpackPath) {
        t.fileName = archiveDisplayName(t, t.textpackPath.split(/[\\/]/).pop() ?? t.fileName);
      } else if (filePath.startsWith('content://')) {
        try {
          t.fileName =
            decodeURIComponent(filePath).split(/[\\/:]/).filter(Boolean).pop() ?? t.fileName;
        } catch {
          t.fileName = filePath.split(/[\\/]/).pop() ?? t.fileName;
        }
      } else {
        t.fileName = filePath.split(/[\\/]/).pop() ?? t.fileName;
      }
      // v2.5 — auto-stamp `goal_set_at: <today>` on the first save of any
      // doc that declares a `goal:`. This is the anchor the streak counter
      // uses. Idempotent — no-op when the field already exists or there's
      // no goal declared.
      const stamped = stampGoalSetAtIfMissing(t.content);
      if (stamped !== t.content) {
        t.content = stamped;
        this.contentRevision += 1;
      }
      t.savedContent = t.content;
      t.language = inferLanguage(t.fileName);
      // v2.5 — push a "saved" anchor into the writing-session store so the
      // popover can show "since last save" instead of "since open".
      try {
        const ws = useWritingSessionStore();
        ws.markSaved(filePath, ws.sessionForPath(filePath)?.current ?? 0);
      } catch {}
    },
    closeTab(id: string) {
      const idx = this.tabs.findIndex((t) => t.id === id);
      if (idx === -1) return;
      const closed = this.tabs[idx];
      // A blank untitled tab has nothing worth bringing back.
      if (closed && (closed.filePath || closed.content.trim())) {
        closedTabs.push({
          filePath: closed.textpackPath || closed.filePath,
          fileName: closed.fileName,
          content: closed.content,
          language: closed.language,
        });
        if (closedTabs.length > CLOSED_TAB_LIMIT) closedTabs.shift();
      }
      this.tabs.splice(idx, 1);
      const mruIdx = mruTabIds.indexOf(id);
      if (mruIdx !== -1) mruTabIds.splice(mruIdx, 1);
      mruCycleSnapshot = null;
      mruCycleIndex = 0;
      if (this.activeId === id) {
        this.activeId = this.tabs[idx]?.id ?? this.tabs[idx - 1]?.id ?? '';
        if (this.activeId) recordMruVisit(this.activeId);
      }
      // Clean up any pane references to the closed tab
      try {
        const tiles = useTilesStore();
        tiles.removePaneReferences(id);
      } catch {}
      // v2.5 — drop the writing-session anchor for this doc so that
      // closing then reopening starts a fresh "since opened" delta.
      try {
        const ws = useWritingSessionStore();
        const key = closed?.filePath || closed?.id;
        if (key) ws.closePath(key);
      } catch {}
      if (this.tabs.length === 0) this.newTab();
    },
    activate(id: string) {
      this.activeId = id;
      recordMruVisit(id);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('solomd:leave-center-overlay'));
      }
    },
    /** #508 — Record a tab visit in the MRU stack without resetting an active
     *  Ctrl+Tab cycle snapshot (when called by `tiles.syncActiveTab`). */
    recordVisit(id: string) {
      if (mruCycleSnapshot && mruCycleSnapshot.length >= 2) {
        const rest = mruCycleSnapshot.filter((x) => x !== id);
        mruTabIds.splice(0, mruTabIds.length, id, ...rest);
      } else {
        recordMruVisit(id);
      }
    },
    /** #508 — Finish an active Ctrl+Tab hold cycle when Ctrl/Meta is released. */
    endMruCycle() {
      mruCycleSnapshot = null;
      mruCycleIndex = 0;
    },
    /** #508 — Compute the next tab ID in MRU order (`offset = 1` for `Ctrl+Tab`,
     *  `offset = -1` for `Ctrl+Shift+Tab`). When `keepCycleOpen` is true (modifier
     *  held down), repeated presses step through the snapshot captured at the
     *  start of the hold; releasing the modifier (`endMruCycle()`) commits the
     *  landed tab to the front of the MRU list so the next single `Ctrl+Tab`
     *  toggles back to the previously active tab. */
    nextMruTabId(offset: 1 | -1 = 1, keepCycleOpen = false): string | null {
      const openIds = new Set(this.tabs.map((t) => t.id));
      if (openIds.size < 2) return null;

      if (mruCycleSnapshot && keepCycleOpen) {
        const snap = mruCycleSnapshot.filter((id) => openIds.has(id));
        if (snap.length >= 2) {
          mruCycleSnapshot = snap;
          mruCycleIndex = (mruCycleIndex + offset + snap.length) % snap.length;
          const targetId = snap[mruCycleIndex];
          mruTabIds.splice(
            0,
            mruTabIds.length,
            targetId,
            ...snap.filter((id) => id !== targetId),
          );
          return targetId;
        }
      }

      if (this.activeId && openIds.has(this.activeId)) {
        recordMruVisit(this.activeId);
      }
      const validMru = mruTabIds.filter((id) => openIds.has(id));
      for (const t of this.tabs) {
        if (!validMru.includes(t.id)) validMru.push(t.id);
      }
      mruTabIds.splice(0, mruTabIds.length, ...validMru);
      if (validMru.length < 2) return null;

      const idx = (0 + offset + validMru.length) % validMru.length;
      const targetId = validMru[idx];
      if (keepCycleOpen) {
        mruCycleSnapshot = [...validMru];
        mruCycleIndex = idx;
      } else {
        mruCycleSnapshot = null;
        mruCycleIndex = 0;
      }
      mruTabIds.splice(
        0,
        mruTabIds.length,
        targetId,
        ...validMru.filter((id) => id !== targetId),
      );
      return targetId;
    },
    /** The most recently closed tab, removed from the reopen stack. */
    popClosedTab(): ClosedTabRecord | undefined {
      return closedTabs.pop();
    },
    hasClosedTabs(): boolean {
      return closedTabs.length > 0;
    },
    /** #86 — move tab `tabId` to `intendedIndex` (the position in the list
     *  where the user wants it dropped). Handles the shift caused by removing
     *  the source: dragging right (fromIdx < intended) decrements the target
     *  by one after the splice. No-op when the tab is dropped onto itself or
     *  doesn't exist. */
    reorder(tabId: string, intendedIndex: number) {
      const fromIdx = this.tabs.findIndex((t) => t.id === tabId);
      if (fromIdx < 0) return;
      // Adjust BEFORE the splice: removing the source shifts positions to the
      // right of fromIdx down by one. So when intendedIndex (in the original
      // list) is to the right of fromIdx, the actual target after removal is
      // intendedIndex - 1.
      const adjusted = fromIdx < intendedIndex ? intendedIndex - 1 : intendedIndex;
      const [moved] = this.tabs.splice(fromIdx, 1);
      const target = Math.max(0, Math.min(adjusted, this.tabs.length));
      if (target === fromIdx) { this.tabs.splice(fromIdx, 0, moved); return; }
      this.tabs.splice(target, 0, moved);
    },
    togglePin(tabId: string) {
      const idx = this.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return;
      const tab = this.tabs[idx];
      tab.pinned = !tab.pinned;
      const [moved] = this.tabs.splice(idx, 1);
      if (tab.pinned) {
        let lastPinned = -1;
        for (let i = 0; i < this.tabs.length; i++) {
          if (this.tabs[i].pinned) lastPinned = i;
        }
        this.tabs.splice(lastPinned + 1, 0, moved);
      } else {
        let firstUnpinned = this.tabs.findIndex((t) => !t.pinned);
        if (firstUnpinned < 0) firstUnpinned = this.tabs.length;
        this.tabs.splice(firstUnpinned, 0, moved);
      }
      this.persist();
    },
    toggleOutline(id: string) {
      const t = this.tabs.find((x) => x.id === id);
      if (t) {
        t.showOutline = !t.showOutline;
        // #207 — turning the outline ON must also un-hide the right sidebar:
        // once every pane was toggled off, the sidebar auto-hid and every
        // outline entry point (shortcut / settings / tab button) flipped the
        // flag invisibly, with no surface left to re-open it from.
        if (t.showOutline) {
          const settings = useSettingsStore();
          settings.ensureRightSidebarVisible();
          settings.setActiveRightTab('outline');
        }
      }
    },
    setShowOutlineAll(value: boolean) {
      for (const t of this.tabs) {
        if (t.language === 'markdown') t.showOutline = value;
      }
      if (value) {
        const settings = useSettingsStore();
        settings.ensureRightSidebarVisible();
        settings.setActiveRightTab('outline');
      }
    },
    // ---- #672 Tab Groups ----
    createGroup(name: string, opts?: { color?: string; folderPath?: string; tabIds?: string[] }): TabGroup {
      const color = opts?.color ?? TAB_GROUP_COLORS[this.groups.length % TAB_GROUP_COLORS.length];
      const group: TabGroup = {
        id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name: name.trim() || 'Group',
        color,
        collapsed: false,
        folderPath: opts?.folderPath,
      };
      this.groups.push(group);
      if (opts?.tabIds) {
        for (const tid of opts.tabIds) {
          const tab = this.tabs.find((t) => t.id === tid);
          if (tab) tab.groupId = group.id;
        }
      }
      this.persist();
      return group;
    },
    ensureFolderGroup(folderPath: string): TabGroup {
      const norm = folderPath.replace(/\\/g, '/').replace(/\/+$/, '');
      const existing = this.groups.find((g) => g.folderPath === norm);
      if (existing) return existing;
      const folderName = norm.split('/').filter(Boolean).pop() || norm || 'Folder';
      return this.createGroup(folderName, { folderPath: norm });
    },
    assignTabToGroup(tabId: string, groupId: string | undefined) {
      const tab = this.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      tab.groupId = groupId;
      // Prune empty groups automatically.
      this.groups = this.groups.filter((g) => this.tabs.some((t) => t.groupId === g.id));
      this.persist();
    },
    toggleGroupCollapsed(groupId: string) {
      const g = this.groups.find((x) => x.id === groupId);
      if (!g) return;
      g.collapsed = !g.collapsed;
      this.persist();
    },
    renameGroup(groupId: string, name: string) {
      const g = this.groups.find((x) => x.id === groupId);
      if (!g) return;
      g.name = name.trim() || g.name;
      this.persist();
    },
    setGroupColor(groupId: string, color: string) {
      const g = this.groups.find((x) => x.id === groupId);
      if (!g) return;
      g.color = color;
      this.persist();
    },
    ungroup(groupId: string) {
      for (const t of this.tabs) {
        if (t.groupId === groupId) t.groupId = undefined;
      }
      this.groups = this.groups.filter((g) => g.id !== groupId);
      this.persist();
    },
    closeGroup(groupId: string) {
      const toClose = this.tabs.filter((t) => t.groupId === groupId && !t.pinned).map((t) => t.id);
      for (const id of toClose) {
        this.closeTab(id);
      }
      this.groups = this.groups.filter((g) => this.tabs.some((t) => t.groupId === g.id));
      this.persist();
    },
    persist(): boolean {
      try {
        // Deduplicate `savedContent` for clean tabs (cuts localStorage footprint
        // ~50% and avoids QuotaExceededError data loss on large workspaces).
        const compactTabs = this.tabs.map((t) =>
          t.content === t.savedContent ? { ...t, savedContent: undefined } : t,
        );
        localStorage.setItem(
          bucketKey(currentWorkspaceFolder()),
          JSON.stringify({ tabs: compactTabs, activeId: this.activeId, groups: this.groups }),
        );
        return true;
      } catch (err) {
        console.warn('[tabs] persist to localStorage failed:', err);
        return false;
      }
    },
    /** #103 — when this is an auxiliary window, record it in the shared
     *  windows registry so the main window re-spawns it on the next launch.
     *  `path` is the document the window was opened to show; it's stored as
     *  the window's restore anchor. No-op in the main window. */
    registerAuxWindow(path: string) {
      const suffix = windowScopeSuffix();
      if (!suffix) return; // main window — nothing to register
      const label = currentWindowLabel();
      try {
        useWindowsStore().register(label, {
          path,
          folder: currentWorkspaceFolder(),
        });
      } catch {}
    },
    /** Write the current view into a specific workspace's bucket (used when
     *  leaving a workspace, so it's remembered when the user returns). */
    persistToFolder(folder: string | null) {
      if (!perWorkspaceTabsEnabled()) return this.persist();
      try {
        const compactTabs = this.tabs.map((t) =>
          t.content === t.savedContent ? { ...t, savedContent: undefined } : t,
        );
        localStorage.setItem(
          bucketKey(folder),
          JSON.stringify({ tabs: compactTabs, activeId: this.activeId, groups: this.groups }),
        );
      } catch {}
    },
    /** Called by the workspace store when the active folder changes. Saves
     *  the current view into the previous workspace's bucket, then swaps in
     *  the new workspace's remembered tabs. Unsaved (dirty) and untitled
     *  tabs are always carried across so no in-progress work is ever lost. */
    onWorkspaceSwitched(prevFolder: string | null, newFolder: string | null) {
      const settings = useSettingsStore();
      if (!settings.perWorkspaceTabs) return;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('solomd:flush-content-sync'));
      }
      // Remember what was open in the workspace we're leaving.
      this.persistToFolder(prevFolder);
      // Tabs that must follow the user regardless of workspace: anything
      // with unsaved work. `isDirty` covers both dirty saved files AND
      // untitled buffers that have content (their savedContent is empty, so
      // any typed text makes them dirty). A blank untitled tab is disposable
      // — not carried — so entering empty workspaces doesn't accumulate
      // empty scratch tabs.
      const carried = this.tabs.filter((t) => isDirty(t));
      // The new workspace's remembered tabs (only when session restore is on;
      // otherwise we just scope down to the carried set — a blank-ish slate).
      const restored = settings.restoreSession
        ? readBucket(bucketKey(newFolder)) ?? { tabs: [], activeId: '' }
        : { tabs: [], activeId: '' };
      const seenPaths = new Set<string>();
      const seenIds = new Set<string>();
      const merged: Tab[] = [];
      const push = (t: Tab) => {
        // Dedup by id AND by path. The id check matters for untitled tabs
        // (no path): a carried untitled and its copy persisted in the new
        // workspace's bucket share an id, so without this they'd both be
        // added and untitled tabs would multiply on every workspace switch.
        if (seenIds.has(t.id)) return;
        const pk = (t.textpackPath || t.filePath) ? normalizePathKey(t.textpackPath || t.filePath!) : '';
        if (pk && seenPaths.has(pk)) return;
        seenIds.add(t.id);
        if (pk) seenPaths.add(pk);
        merged.push(t);
      };
      // Carried tabs win (they hold the live, possibly-unsaved content).
      carried.forEach(push);
      restored.tabs.forEach(push);
      rememberLaunchCursors(restored.tabs.filter((t) => !carried.some((c) => c.id === t.id)));
      const removed = this.tabs.filter((t) => !merged.some((m) => m.id === t.id));
      this.tabs = merged;
      // Pick an active tab: prefer the restored bucket's active, else keep
      // the current one if it survived, else the first tab.
      const ids = new Set(merged.map((t) => t.id));
      if (restored.activeId && ids.has(restored.activeId)) {
        this.activeId = restored.activeId;
      } else if (!ids.has(this.activeId)) {
        this.activeId = merged[0]?.id ?? '';
      }
      // Drop split-pane references to tabs that are no longer open, then
      // make sure at least one tab exists.
      try {
        const tiles = useTilesStore();
        for (const t of removed) tiles.removePaneReferences(t.id);
        tiles.validate(this.tabs);
      } catch {}
      if (this.tabs.length === 0) this.newTab();
      this.persist();
    },
  },
});
