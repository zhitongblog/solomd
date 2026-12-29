<script setup lang="ts">
import { computed, h as hEdit, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { revealInFileManager } from '../lib/reveal-in-file-manager';
import { appendLocalLog } from '../lib/app-log';
import { openPath } from '@tauri-apps/plugin-opener';
import { confirm as tauriConfirm } from '@tauri-apps/plugin-dialog';
import { useWorkspaceStore } from '../stores/workspace';
import { useFiles } from '../composables/useFiles';
import { useInbox } from '../composables/useInbox';
import { useInboxView } from '../composables/useInboxView';
import { useSettingsStore, resolveSyncTargetFolder } from '../stores/settings';
import { resolveRenameGuardBackends } from '../lib/sync-backend-policy';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useToastsStore } from '../stores/toasts';
import { useGithubSyncStore } from '../stores/githubSync';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useTabsStore } from '../stores/tabs';
import { useI18n } from '../i18n';
import { isIOS, isMobile, revealLabelKey, usesCommandKey } from '../lib/platform';
import { usePendingDeletes, isDeletePending, UNDO_WINDOW_MS } from '../composables/usePendingDeletes';
import { scrollElementIntoViewVertically } from '../lib/tree-scroll';
import {
  isSafPath,
  fromSafPath,
  safList,
  safRead,
  safCreate,
  safCreateDir,
  safRecoverVaultForPath,
  safAllFilesAccessStatus,
  safRequestAllFilesAccess,
} from '../lib/saf-fs';
import { renderMarkdown } from '../lib/markdown';
import { resolveImageSrc, rewriteImageUrls } from '../lib/image-resolve';
import {
  revealRequest,
  revealedPath,
  clearRevealRequest,
  clearRevealedPath,
} from '../composables/useFileTreeReveal';
import { newFileInTreeRequest, clearNewFileInTreeRequest } from '../composables/useFileTreeNewFile';
import MoveToDialog from './MoveToDialog.vue';
import Icon from './Icons.vue';
import { DsButton, DsModal } from '../ui';
import { parentDirOf, setTreeSelection } from '../lib/new-file-target';
import { requestSyncConflictGuard } from '../lib/conflict-warning';
import {
  dragPath,
  dragPaths,
  dragIsDir,
  dropTarget,
  endDrag,
  suppressClick,
  canDropInto,
  canDropAnyInto,
  pruneNestedPaths,
  baseName,
  sepOf,
  reorderTarget,
  parentDir,
} from '../composables/useTreeDrag';
import {
  sortEntries,
  sortNeedsTimes,
  reorderedNames,
  renameInOrder,
  oneShotSortedNames,
  ONE_SHOT_SORT_MODES,
  TREE_SORT_MODES,
  type OneShotSortMode,
  type TreeSortMode,
} from '../lib/tree-sort';

interface Entry {
  name: string;
  path: string;
  is_dir: boolean;
  modified?: number;
  created?: number;
}
interface Node extends Entry {
  expanded?: boolean;
  children?: Node[];
  loading?: boolean;
  /** True when the directory had more children than we serialized — surface
   *  a "+N more" hint instead of silently hiding files. */
  truncated?: boolean;
}

const workspace = useWorkspaceStore();
const files = useFiles();
const inbox = useInbox();
const inboxView = useInboxView();
const settings = useSettingsStore();
const workspaceIndex = useWorkspaceIndexStore();
const toasts = useToastsStore();
const ghSync = useGithubSyncStore();

/** 5.0 — inside Sidebar.vue the tree drops its own chrome: the sidebar owns
 *  the width, the resize handle, the background and the scrolling, and the
 *  Inbox row lives in the sidebar's nav. */
const props = defineProps<{ embedded?: boolean }>();

/** v4.6.1 — Tolaria-parity "Copy Git URL": repository-backed blob URL for a
 *  file node, built from the linked remote + relative path (branch=main). */
async function copyGitUrl(node: Node) {
  const folder = workspace.currentFolder;
  const remote = ghSync.status?.remote_url ?? '';
  const m = remote.match(/(?:@|:\/\/)([^/:]+)[:/]([^/]+)\/(.+?)(?:\.git)?$/i);
  if (!folder || !m) {
    toasts.warning(t('explorer.copyGitUrlNoRepo') || 'This workspace has no linked Git remote.');
    return;
  }
  const [, host, owner, repo] = m;
  const sep = node.path.includes('\\') ? '\\' : '/';
  const folderNorm = folder.endsWith(sep) ? folder : folder + sep;
  const rel = node.path.slice(folderNorm.length).split('\\').join('/').split('/').map(encodeURIComponent).join('/');
  const blobSeg = /gitlab/i.test(host) ? '/-/blob/' : '/blob/';
  await writeText(`https://${host}/${owner}/${repo}${blobSeg}main/${rel}`);
  toasts.success(t('explorer.copyGitUrlDone') || 'Git URL copied to clipboard.');
  closeCtx();
}

/** #120 — copy the node's absolute filesystem path (file OR folder). */
async function copyNodePath(node: Node) {
  await writeText(node.path);
  toasts.success(t('explorer.copyPathDone') || 'Path copied.');
  closeCtx();
}

function openUnusedAssetsCleanup() {
  closeCtx();
  window.dispatchEvent(new CustomEvent('solomd:open-unused-assets'));
}

function openNodeInNewWindow(node: Node) {
  if (node.is_dir) return;
  files.spawnAuxWindow(node.path);
  closeCtx();
}

/** #214 / #140 / #152 — open non-Markdown or any file with the OS default application. */
async function openNodeWithDefaultApp(node: Node) {
  closeCtx();
  try {
    await openPath(node.path);
  } catch (err) {
    toasts.error(String(err));
  }
}

/** #120 — copy the node's path relative to the workspace root, slash-normalised. */
async function copyNodeRelativePath(node: Node) {
  const folder = workspace.currentFolder;
  const sep = node.path.includes('\\') ? '\\' : '/';
  let rel = node.path;
  if (folder) {
    const folderNorm = folder.endsWith(sep) ? folder : folder + sep;
    if (node.path.startsWith(folderNorm)) rel = node.path.slice(folderNorm.length);
  }
  await writeText(rel.split('\\').join('/'));
  toasts.success(t('explorer.copyRelPathDone') || 'Relative path copied.');
  closeCtx();
}
const tabs = useTabsStore();
const { t } = useI18n();
const pendingDeletes = usePendingDeletes();

const root = ref<Node | null>(null);

// ---------------------------------------------------------------------------
// Selection — the row the user last touched, and the folder a new entry goes
// into. Clicking a file opens it and clicking a folder toggles it; either way
// that row becomes the selection. "New file" then means "here": a selected
// folder is the destination, a selected file sends the note to its own folder
// (see lib/new-file-target.ts, which the save dialog reads too).
//
// The open document drives it as well, so the file being read is the
// selection without needing a click on its row — which is also what gets the
// row highlighted in the tree.
// ---------------------------------------------------------------------------
const selected = ref<{ path: string; isDir: boolean } | null>(null);
/** #742 — Multi-selected node paths (Ctrl/Cmd+Click toggle, Shift+Click range) for batch drag-move. */
const multiSelected = ref<Set<string>>(new Set());

watch(selected, (sel) => setTreeSelection(sel), { immediate: true });
watch(
  () => tabs.activeTab?.textpackPath || tabs.activeTab?.filePath,
  (path) => {
    if (path) selected.value = { path, isDir: false };
  },
  { immediate: true },
);

/** Folder the section row's + / context menu creates in: the selected folder, the
 *  selected file's folder, else the vault root. Only rows that are actually in
 *  the tree count — a selected document can live outside the open workspace,
 *  and an entry created there would have no row to appear in (#321). */
function newEntryParent(): string {
  const sel = selected.value;
  const node = sel ? findNode(sel.path) : null;
  if (node) {
    const dir = node.is_dir ? node.path : parentDirOf(node.path);
    if (dir) return dir;
  }
  return root.value?.path ?? '';
}

// v2.4 inbox filter — when on, the FileTreeNode subtree below prunes
// non-inbox files (and dirs whose subtree contains no inbox docs).
const showInboxOnly = computed(() => inbox.filterMode.value);

/** Sentinel emitted by the Rust backend when it truncated a huge dir
 * past the 10,000-entry hard cap. We surface it as a dedicated UI
 * row instead of rendering it as a fake file. */
const TRUNCATED_SENTINEL = '__solomd_truncated__';

/** True when the workspace folder itself is gone (moved, deleted, unmounted
 *  drive). Distinct from "empty": an empty tree under the folder's own name is
 *  indistinguishable from data loss, which is how it read before. */
const rootMissing = ref(false);
/** Why the root could not be listed — shown under the path so a report says
 *  "permission denied" vs "no such file" without a debugger. */
const rootError = ref('');

// #611 — On Android 11+ / ColorOS 16 sideload APKs, Scoped Storage hides `.md`
// files created by external sync apps (Syncthing / FolderSync / VNote) inside
// `/storage/emulated/0/...` unless "All Files Access" (MANAGE_EXTERNAL_STORAGE)
// is granted. Surface a one-tap prompt and auto-refresh once granted.
const needsAllFilesAccess = ref(false);

async function checkAndroidAllFilesAccess(autoRefreshOnGrant = false) {
  if (isIOS() || !isMobile()) {
    needsAllFilesAccess.value = false;
    return;
  }
  const folder = workspace.currentFolder;
  if (!folder || !isSafPath(folder) || !fromSafPath(folder).startsWith('primary:')) {
    needsAllFilesAccess.value = false;
    return;
  }
  const wasNeeded = needsAllFilesAccess.value;
  const status = await safAllFilesAccessStatus();
  const stillNeeded = Boolean(status.supported && !status.granted);
  needsAllFilesAccess.value = stillNeeded;
  if (autoRefreshOnGrant && wasNeeded && !stillNeeded) {
    void refreshTreePreservingExpansion();
  }
}

async function grantAndroidAllFilesAccess() {
  await safRequestAllFilesAccess();
}

const SAF_RESUME_REFRESH_COOLDOWN_MS = 1500;
let lastSafResumeRefreshAt = 0;

function onAndroidStorageResume() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  void checkAndroidAllFilesAccess(true);
  // #998 — SAF vaults have no OS filesystem watcher, so re-list on foreground
  // resume to drop files deleted by external apps (e.g. Obsidian / Syncthing).
  const folder = workspace.currentFolder;
  if (
    folder &&
    isSafPath(folder) &&
    !editing.value &&
    !root.value?.loading &&
    Date.now() - lastSafResumeRefreshAt >= SAF_RESUME_REFRESH_COOLDOWN_MS
  ) {
    lastSafResumeRefreshAt = Date.now();
    void refreshTreePreservingExpansion();
  }
}

/**
 * #325 — attachment folders are the app's, not the user's: pasted images land
 * there and notes link into them by path, so renaming or moving one by
 * accident breaks every image in the folder. They are treated like dot-folders
 * — out of the tree unless "Show hidden files" is on. Both attachment modes:
 * the shared folder (`_assets`, or whatever it was renamed to) and the
 * per-file `<note>.assets/` folders.
 */
function isAttachmentDir(name: string): boolean {
  return name === (settings.assetsDirName || '_assets') || /\.assets$/i.test(name);
}
function hiddenInTree(e: { name: string; is_dir: boolean }): boolean {
  if (settings.explorerShowHidden) return false;
  return e.name.startsWith('.') || (e.is_dir && isAttachmentDir(e.name));
}

// ---------------------------------------------------------------------------
// #342 — sort order. One mode per workspace (settings.explorerSortByFolder);
// "manual" keeps a per-folder name list in <vault>/.solomd/order.json, which
// is written only once the user actually drags something into place — the
// file is not created just by opening a vault (see #236).
// ---------------------------------------------------------------------------
const sortMode = computed<TreeSortMode>(
  () => (workspace.currentFolder && settings.explorerSortByFolder[workspace.currentFolder]) || 'name-asc',
);
const sortOpen = ref(false);
/** Folder path relative to the vault root ('' = root) → child names in order. */
const manualOrder = ref<Record<string, string[]>>({});
let orderLoadGen = 0;
let manualOrderFolder: string | null = null;
let treeUnmounted = false;

function orderKey(folder: string): string {
  return folder === workspace.currentFolder ? '' : rootRelative(folder);
}
function orderPath(): string | null {
  const rootPath = workspace.currentFolder;
  if (!rootPath || isSafPath(rootPath)) return null;
  return joinPath(joinPath(rootPath, '.solomd'), 'order.json');
}
function sortMetaPath(): string | null {
  const rootPath = workspace.currentFolder;
  if (!rootPath || isSafPath(rootPath)) return null;
  return joinPath(joinPath(rootPath, '.solomd'), 'sort.json');
}
async function loadManualOrder() {
  const gen = ++orderLoadGen;
  const folder = workspace.currentFolder;
  const path = orderPath();
  if (folder !== manualOrderFolder) {
    manualOrder.value = {};
    manualOrderFolder = folder ?? null;
  }
  if (!path || !folder) {
    manualOrder.value = {};
    return;
  }
  // #675 / #720 — Restore vault-synced sort mode if present in `.solomd/sort.json`.
  let hasSortMeta = false;
  const sPath = sortMetaPath();
  if (sPath) {
    try {
      const sfr = await invoke<{ content: string }>('read_file', { path: sPath });
      if (treeUnmounted || gen !== orderLoadGen || workspace.currentFolder !== folder) return;
      const sp = JSON.parse(sfr.content);
      if (
        sp &&
        typeof sp.mode === 'string' &&
        ['name-asc', 'name-desc', 'created-asc', 'created-desc', 'modified-desc', 'manual'].includes(sp.mode)
      ) {
        hasSortMeta = true;
        if (settings.explorerSortByFolder[folder] !== sp.mode) {
          settings.setExplorerSort(folder, sp.mode as TreeSortMode);
        }
      }
    } catch {
      /* no sort.json yet */
    }
  }
  try {
    const fr = await invoke<{ content: string }>('read_file', { path });
    if (treeUnmounted || gen !== orderLoadGen || workspace.currentFolder !== folder) return;
    const parsed = JSON.parse(fr.content);
    if (parsed && typeof parsed === 'object') {
      const clean: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (Array.isArray(v)) {
          const normKey = k.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
          clean[normKey] = v.filter((x) => typeof x === 'string');
        }
      }
      manualOrder.value = clean;
      // #720 — If `.solomd/order.json` was synced from another PC (with non-empty
      // entries) but `.solomd/sort.json` does not exist yet and this device has not
      // explicitly chosen another sort mode, activate `manual` mode automatically so
      // the synced file-tree order takes effect immediately.
      if (
        !hasSortMeta &&
        !settings.explorerSortByFolder[folder] &&
        Object.values(clean).some((arr) => arr.length > 0)
      ) {
        settings.setExplorerSort(folder, 'manual');
      }
      return;
    }
  } catch {
    /* no order file yet — every folder falls back to creation order */
  }
  if (!treeUnmounted && gen === orderLoadGen && workspace.currentFolder === folder) {
    manualOrder.value = {};
  }
}
async function saveManualOrder() {
  orderLoadGen += 1; // #916: invalidate in-flight loadManualOrder()
  const path = orderPath();
  if (!path) return;
  try {
    await invoke('fs_create_dir', { path: path.replace(/[\\/][^\\/]+$/, '') }).catch(() => {});
    await invoke('write_file', {
      path,
      content: JSON.stringify(manualOrder.value, null, 2) + '\n',
      encoding: 'UTF-8',
    });
    // #720 — Always persist `.solomd/sort.json` alongside `order.json` so cloud
    // sync carries both the manual order and the active sort mode to other PCs.
    const sPath = sortMetaPath();
    if (sPath) {
      await invoke('write_file', {
        path: sPath,
        content: JSON.stringify({ mode: sortMode.value }, null, 2) + '\n',
        encoding: 'UTF-8',
      }).catch(() => {});
    }
  } catch (err) {
    toasts.error(String(err));
  }
}
function sortChildren<T extends Entry>(folder: string, children: T[]): T[] {
  return sortEntries(children, sortMode.value, manualOrder.value[orderKey(folder)] ?? []);
}
/** Re-apply the current order to everything already loaded (no re-listing). */
function resortLoaded() {
  function walk(n: Node | null | undefined) {
    if (!n || !n.children) return;
    n.children = sortChildren(n.path, n.children);
    n.children.forEach(walk);
  }
  walk(root.value);
}
function setSortMode(mode: TreeSortMode) {
  sortOpen.value = false;
  const folder = workspace.currentFolder;
  if (!folder) return;
  const hadTimes = sortNeedsTimes(sortMode.value);
  settings.setExplorerSort(folder, mode);
  // #675 — Persist sort mode to `<vault>/.solomd/sort.json` so cloud sync
  // keeps file-tree order identical across PCs.
  const sPath = sortMetaPath();
  if (sPath) {
    void invoke('fs_create_dir', { path: sPath.replace(/[\\/][^\\/]+$/, '') })
      .catch(() => {})
      .then(() =>
        invoke('write_file', {
          path: sPath,
          content: JSON.stringify({ mode }, null, 2) + '\n',
          encoding: 'UTF-8',
        }),
      )
      .catch(() => {});
  }
  // Date and manual modes need timestamps the plain listing doesn't carry,
  // so switching into one re-lists; otherwise re-sorting in place is enough.
  if (sortNeedsTimes(mode) && !hadTimes) void refreshTreePreservingExpansion();
  else resortLoaded();
}
function sortLabel(mode: TreeSortMode): string {
  const key = {
    'name-asc': 'explorer.sortNameAsc',
    'name-desc': 'explorer.sortNameDesc',
    'created-asc': 'explorer.sortCreatedAsc',
    'created-desc': 'explorer.sortCreatedDesc',
    'modified-desc': 'explorer.sortModifiedDesc',
    manual: 'explorer.sortManual',
  }[mode];
  return t(key);
}

async function loadDir(path: string): Promise<{ children: Node[]; truncated: boolean }> {
  try {
    // #148 / #611 — SAF vault: list children via ContentResolver, never std::fs.
    if (isSafPath(path)) {
      if (!workspace.safTreeUri) {
        const recovered = await safRecoverVaultForPath(path);
        if (recovered) {
          workspace.setSafVault(recovered.treeUri, path, recovered.name);
          if (root.value && root.value.path === path) {
            root.value.name = recovered.name;
          }
        }
      }
      if (!workspace.safTreeUri) {
        throw new Error('SAF permission not granted for this folder — please re-select it');
      }
      const safChildren = await safList(workspace.safTreeUri, fromSafPath(path));
      if (path === workspace.currentFolder) {
        rootMissing.value = false;
        rootError.value = '';
      }
      // A delete still inside its undo window is presented as done — the file
      // is on disk for a few more seconds but the user has been told it is gone.
      // The hidden-file filter is applied here rather than in the Kotlin
      // lister, so the setting means the same thing on a SAF vault as on a
      // plain folder.
      return {
        children: sortChildren(
          path,
          (safChildren as Node[]).filter((c) => !isDeletePending(c.path) && !hiddenInTree(c)),
        ),
        truncated: false,
      };
    }
    const entries = await invoke<Entry[]>('list_dir', {
      path,
      showHidden: settings.explorerShowHidden,
      withTimes: sortNeedsTimes(sortMode.value),
    });
    let truncated = false;
    const filtered: Node[] = [];
    for (const e of entries) {
      if (e.name === TRUNCATED_SENTINEL && !e.is_dir && e.path === '') {
        truncated = true;
        continue;
      }
      if (isDeletePending(e.path)) continue;
      if (hiddenInTree(e)) continue;
      filtered.push({ ...e });
    }
    // A successful listing clears the "folder is gone" state, so putting the
    // folder back (or reconnecting the drive) recovers on the next refresh
    // rather than needing the workspace re-picked.
    if (path === workspace.currentFolder) {
      rootMissing.value = false;
      rootError.value = '';
    }
    return { children: sortChildren(path, filtered), truncated };
  } catch (e) {
    // #428 — On macOS/iOS, if the initial root listing fails with EPERM before
    // the security-scoped bookmark was restored, restore once and retry.
    if (path === workspace.currentFolder) {
      try {
        const restored = await invoke<string | null>('ios_restore_folder');
        if (restored) {
          const retryEntries = await invoke<Entry[]>('list_dir', {
            path: restored,
            showHidden: settings.explorerShowHidden,
            withTimes: sortNeedsTimes(sortMode.value),
          });
          let truncated = false;
          const filtered: Node[] = [];
          for (const entry of retryEntries) {
            if (entry.name === TRUNCATED_SENTINEL && !entry.is_dir && entry.path === '') {
              truncated = true;
              continue;
            }
            if (isDeletePending(entry.path)) continue;
            if (hiddenInTree(entry)) continue;
            filtered.push({ ...entry });
          }
          rootMissing.value = false;
          rootError.value = '';
          return { children: sortChildren(restored, filtered), truncated };
        }
      } catch {
        /* fall through to error state below */
      }
    }
    console.error('list_dir failed', e);
    // Only the root's disappearance or permission denial is worth a special
    // state; a subfolder that vanished mid-expand just lists as empty.
    if (path === workspace.currentFolder) {
      rootError.value = String(e);
      rootMissing.value = true;
    }
    return { children: [], truncated: false };
  }
}

async function refreshRoot() {
  if (!workspace.currentFolder) {
    root.value = null;
    return;
  }
  const path = workspace.currentFolder;
  rootMissing.value = false;
  root.value = {
    name: isSafPath(path) ? workspace.safName ?? 'Vault' : path.split(/[\\/]/).pop() ?? path,
    path,
    is_dir: true,
    expanded: true,
    loading: true,
  };
  const { children, truncated } = await loadDir(path);
  // If a newer setFolder fired during the await, root.value now points at a
  // different node — discarding our stale result is correct. Same v2.3.1
  // pattern that fixed FileTree-stuck-on-Loading.
  if (root.value && root.value.path === path) {
    root.value.children = children;
    root.value.truncated = truncated;
    root.value.loading = false;
  }
}

async function toggle(node: Node, how: 'click' | 'dblclick' | 'caret' = 'click', ev?: MouseEvent) {
  // #742 — Ctrl/Cmd+Click toggles membership in multiSelected; Shift+Click selects
  // a contiguous range of visible tree rows so users can batch-drag multiple files.
  if (how === 'click' && ev && (ev.ctrlKey || ev.metaKey)) {
    const next = new Set(multiSelected.value);
    if (next.size === 0 && selected.value?.path) {
      next.add(selected.value.path);
    }
    if (next.has(node.path)) {
      next.delete(node.path);
    } else {
      next.add(node.path);
    }
    multiSelected.value = next;
    if (next.has(node.path)) {
      selected.value = { path: node.path, isDir: !!node.is_dir };
    } else if (next.size > 0) {
      const remainingPath = Array.from(next)[next.size - 1];
      const remainingNode = findNode(remainingPath);
      if (remainingNode) {
        selected.value = { path: remainingNode.path, isDir: !!remainingNode.is_dir };
      }
    } else {
      selected.value = { path: node.path, isDir: !!node.is_dir };
    }
    return;
  }
  if (how === 'click' && ev && ev.shiftKey && selected.value?.path) {
    const renderedRows = Array.from(
      treeBody.value?.querySelectorAll<HTMLElement>('.ftree__item[data-path]') ?? [],
    ).map((el) => el.dataset.path || '');
    const fromIdx = renderedRows.findIndex((p) => samePath(p, selected.value!.path));
    const toIdx = renderedRows.findIndex((p) => samePath(p, node.path));
    if (fromIdx >= 0 && toIdx >= 0) {
      const [lo, hi] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
      const next = new Set(ev.ctrlKey || ev.metaKey ? multiSelected.value : []);
      for (let i = lo; i <= hi; i++) {
        if (renderedRows[i]) next.add(renderedRows[i]);
      }
      multiSelected.value = next;
      return;
    }
  }
  if (how === 'click' && multiSelected.value.size > 0) {
    multiSelected.value = new Set();
  }
  // #338 — with "double-click opens folders" a single click on a folder only
  // selects it, and the double click toggles. Without it, a double click is
  // just two clicks (open, close) as it always was, so its own event is
  // ignored — and files open on the first click either way.
  // #401 — clicking the caret/chevron directly always toggles expand/collapse.
  const dblFolders = node.is_dir && settings.explorerDoubleClickFolders && how !== 'caret';
  // #403 — optional double-click to open files (single click only selects).
  const dblFiles = !node.is_dir && settings.explorerDoubleClickFiles && !isMobile();
  // #355 — a single click on a file keeps the keyboard in the tree (F2 / Del
  // act on it, as in VS Code); a double click means "I want to write in it".
  if (how === 'dblclick' && !node.is_dir) {
    if (dblFiles) {
      selected.value = { path: node.path, isDir: false };
      await files.openPath(node.path, { fromTree: true });
    }
    focusEditor();
    return;
  }
  if (how === 'dblclick' && !dblFolders) return;
  selected.value = { path: node.path, isDir: !!node.is_dir };
  if (!node.is_dir) {
    if (dblFiles && how === 'click') return;
    await files.openPath(node.path, { fromTree: true });
    // #355 — the editor takes focus when a document opens; a click in the
    // tree gives it back, so F2 / Delete act on the row just clicked.
    if (how === 'click') refocusTree('fromEditor');
    return;
  }
  if (dblFolders && how === 'click') return;
  if (node.expanded) {
    node.expanded = false;
    return;
  }
  await expandDir(node);
}

/** Open a folder row, listing it first if it has never been opened. Used by
 *  the code paths that need a folder open (create in it, reveal, drag-hover)
 *  — unlike toggle() it neither closes an open folder, moves the selection,
 *  nor waits for a double click. */
async function expandDir(node: Node) {
  if (node.expanded && node.children) return;
  if (!node.children) {
    node.loading = true;
    const { children, truncated } = await loadDir(node.path);
    node.children = children;
    node.truncated = truncated;
    node.loading = false;
  }
  node.expanded = true;
}

/** #400 / #582 — Recursively expand or collapse all subfolders under a directory node. */
async function expandSubtree(node: Node | null, maxDepth = 64) {
  const target = node ?? root.value;
  closeCtx();
  if (!target) return;
  const visited = new Set<string>();
  let expandedCount = 0;
  async function walk(n: Node, depth: number) {
    if (!n.is_dir || depth > maxDepth || expandedCount >= 2000) return;
    if (n.path) {
      if (visited.has(n.path)) return;
      visited.add(n.path);
    }
    expandedCount++;
    await expandDir(n);
    for (const child of n.children ?? []) {
      if (child.is_dir) await walk(child, depth + 1);
    }
  }
  await walk(target, 0);
}

function collapseSubtree(node: Node | null) {
  const target = node ?? root.value;
  closeCtx();
  if (!target) return;
  function walk(n: Node, isRootContainer: boolean) {
    if (!n.is_dir) return;
    if (!isRootContainer) n.expanded = false;
    for (const child of n.children ?? []) {
      if (child.is_dir) walk(child, false);
    }
  }
  walk(target, target === root.value);
}

watch(
  [() => workspace.currentFolder, () => workspace.safTreeUri],
  () => {
    // Leaving the folder ends the undo offer — the toast is about to be out of
    // sight, and a timer that fires against another workspace is a trap.
    void pendingDeletes.flushAll();
    // A reveal highlight belongs to the workspace it was asked for: the same
    // path in the next one must not inherit it.
    clearRevealedPath();
    // Same for the selection: a save dialog aimed at the previous vault's
    // folder is the trap this whole selection exists to avoid.
    selected.value = null;
    void loadManualOrder().then(refreshRoot);
  },
  { immediate: true },
);

// ---------------------------------------------------------------------------
// #282 — "文件树可否增加文件格式过滤，例如我只想显示该文件夹下面的 txt 或者是
// md 文档". The checkbox list offers what the vault actually contains, not a
// canned list of twenty formats.
//
// The filter persists, which makes a hidden filter the obvious failure mode:
// "my files are gone". So whenever it's set the tree shows a banner naming
// the active types with a one-click clear, and the header button changes
// state — see [blank-pane traps]: a persisted flag that hides content must
// never be invisible.
// ---------------------------------------------------------------------------

const filterOpen = ref(false);
const extList = ref<{ ext: string; count: number }[]>([]);
const extFilter = computed<string[]>(() => settings.explorerExtFilter ?? []);

/** Absolute paths of folders whose subtree holds a match, or null when no
 *  filter is active. The tree is lazy, so this can't be derived from the
 *  loaded nodes — it comes from one backend walk per filter change. */
const filterDirs = ref<Set<string> | null>(null);

const filterLabel = computed(() =>
  extFilter.value
    .map((e) => (e === '' ? t('explorer.filterNoExt') || 'no extension' : '.' + e))
    .join('、'),
);

async function refreshFilterDirs() {
  const rootPath = workspace.currentFolder;
  if (!rootPath || extFilter.value.length === 0 || isSafPath(rootPath)) {
    filterDirs.value = null;
    return;
  }
  try {
    const rels = await invoke<string[]>('fs_dirs_with_extensions', {
      root: rootPath,
      exts: extFilter.value,
      showHidden: settings.explorerShowHidden,
    });
    filterDirs.value = new Set(
      rels.map((rel) => rel.split('/').reduce((acc, seg) => joinPath(acc, seg), rootPath)),
    );
  } catch (err) {
    console.warn('[FileTree] dirs-with-extensions failed', err);
    // Failing open beats hiding folders we could not verify.
    filterDirs.value = null;
  }
}

// 5.0 — the sort / filter / workspace popovers are `position: fixed`, placed
// under the button that opened them. They used to be absolute inside the
// header, which a scrolling sidebar would clip.
const popPos = ref<{ x: number; y: number }>({ x: 0, y: 0 });
const POP_MIN_W = 200;
function anchorPop(ev?: Event, alignWidth = false) {
  const el = (ev?.currentTarget as HTMLElement | null) ?? null;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const x = alignWidth ? r.left : Math.min(r.left, window.innerWidth - POP_MIN_W - 8);
  popPos.value = { x: Math.max(8, Math.round(x)), y: Math.round(r.bottom + 4) };
}

function toggleSortMenu(ev?: Event) {
  sortOpen.value = !sortOpen.value;
  filterOpen.value = false;
  switcherOpen.value = false;
  if (sortOpen.value) anchorPop(ev);
}

async function openFilter(ev?: Event) {
  sortOpen.value = false;
  switcherOpen.value = false;
  filterOpen.value = !filterOpen.value;
  if (filterOpen.value) anchorPop(ev);
  if (!filterOpen.value) return;
  const rootPath = workspace.currentFolder;
  if (!rootPath || isSafPath(rootPath)) {
    extList.value = [];
    return;
  }
  try {
    extList.value = await invoke<{ ext: string; count: number }[]>('fs_list_extensions', {
      root: rootPath,
      showHidden: settings.explorerShowHidden,
    });
  } catch (err) {
    toasts.error(String(err));
    extList.value = [];
  }
}

function extLabel(ext: string): string {
  return ext === '' ? t('explorer.filterNoExt') || 'no extension' : '.' + ext;
}

// `immediate` matters: on startup the workspace folder is restored before
// this watcher exists, so without it a filter that survived the last session
// would sit there with its banner showing while the tree stayed unfiltered
// until the next manual refresh.
watch(
  [extFilter, () => settings.explorerShowHidden, () => workspace.currentFolder],
  () => {
    void refreshFilterDirs();
  },
  { immediate: true },
);
// Flipping "show hidden files" changes what every already-loaded directory
// should contain, so the whole tree is re-listed — expanded folders included.
watch(
  () => settings.explorerShowHidden,
  () => {
    void refreshTreePreservingExpansion();
  },
);

// ---------------------------------------------------------------------------
// v3.0: auto-refresh on save / pull / external-change
// ---------------------------------------------------------------------------

let refreshDebounce: ReturnType<typeof setTimeout> | null = null;
function scheduleRefresh() {
  if (refreshDebounce) clearTimeout(refreshDebounce);
  refreshDebounce = setTimeout(() => {
    refreshDebounce = null;
    void refreshTreePreservingExpansion();
  }, 250);
}

let refreshGen = 0;

function remapPathPrefix(p: string, from: string, to: string): string {
  if (p === from) return to;
  if (p.startsWith(from + '/') || p.startsWith(from + '\\')) {
    return to + p.slice(from.length);
  }
  return p;
}

async function refreshTreePreservingExpansion(renameMap?: { from: string; to: string }) {
  if (!workspace.currentFolder) return;
  const gen = ++refreshGen;
  const expanded = new Set<string>();
  function walk(n: Node | null | undefined) {
    if (!n) return;
    if (n.is_dir && n.expanded) {
      expanded.add(renameMap ? remapPathPrefix(n.path, renameMap.from, renameMap.to) : n.path);
    }
    n.children?.forEach(walk);
  }
  walk(root.value);
  const path = workspace.currentFolder;
  const { children, truncated } = await loadDir(path);
  if (gen !== refreshGen) return;
  async function rehydrate(nodes: Node[]) {
    for (const n of nodes) {
      if (gen !== refreshGen) return;
      if (n.is_dir && expanded.has(n.path)) {
        const sub = await loadDir(n.path);
        if (gen !== refreshGen) return;
        n.children = sub.children;
        n.truncated = sub.truncated;
        n.expanded = true;
        await rehydrate(sub.children);
      }
    }
  }
  await rehydrate(children);
  if (gen !== refreshGen || treeUnmounted || editing.value) return;
  if (root.value) {
    root.value.children = children;
    root.value.truncated = truncated;
    root.value.loading = false;
  }
  // Creating / deleting / moving a file can change which folders hold a match
  // for the extension filter (#282). This runs after every tree refresh
  // rather than on a `watch(root)`, because the refresh mutates the root node
  // in place — the ref identity never changes and a watcher would never fire.
  if (extFilter.value.length) void refreshFilterDirs();
}

function onSaved() { scheduleRefresh(); }
function onRemotePulled() {
  // #720 — Reload synced `.solomd/order.json` and `.solomd/sort.json` before
  // refreshing the tree so the pulled order applies immediately without reopening.
  void loadManualOrder().then(() => {
    resortLoaded();
    scheduleRefresh();
  });
}

function onTreeOrderSynced(e: Event) {
  // #916 — Cloud push snapshots `.solomd/order.json` on disk from Rust; reload it
  // into memory so this device's tree UI and subsequent edits never diverge from
  // the exact order uploaded to the cloud. Skip while dragging to prevent row jumps.
  if (dragActive) return;
  const targetWs = (e as CustomEvent<{ workspace?: string }>).detail?.workspace;
  if (targetWs && workspace.currentFolder && targetWs !== workspace.currentFolder) return;
  void loadManualOrder().then(() => {
    if (!treeUnmounted && !dragActive) resortLoaded();
  });
}

let unlistenIndex: UnlistenFn | null = null;
let unlistenCapture: UnlistenFn | null = null;
/** Closing the window while a delete is pending: run it. The user asked for
 *  the delete and saw it happen; having the file reappear on next launch would
 *  be the surprise, not the safety. Best-effort — the IPC may not land. */
function onBeforeUnload() {
  void pendingDeletes.flushAll();
}

function onRefreshTreeEvent() {
  scheduleRefresh();
}

onMounted(async () => {
  treeUnmounted = false;
  window.addEventListener('solomd:saved', onSaved as EventListener);
  window.addEventListener('solomd:remote-pulled', onRemotePulled as EventListener);
  window.addEventListener('solomd:tree-order-synced', onTreeOrderSynced as EventListener);
  window.addEventListener('solomd:refresh-tree', onRefreshTreeEvent);
  window.addEventListener('beforeunload', onBeforeUnload);
  try {
    unlistenIndex = await listen('solomd://index-updated', () => scheduleRefresh());
  } catch {}
  try {
    // A quick capture writes straight to disk from Rust; without this the new
    // Inbox note is invisible until something else happens to refresh.
    unlistenCapture = await listen('solomd://capture-written', () => scheduleRefresh());
  } catch {}
});
onBeforeUnmount(() => {
  treeUnmounted = true;
  window.removeEventListener('solomd:saved', onSaved as EventListener);
  window.removeEventListener('solomd:remote-pulled', onRemotePulled as EventListener);
  window.removeEventListener('solomd:tree-order-synced', onTreeOrderSynced as EventListener);
  window.removeEventListener('solomd:refresh-tree', onRefreshTreeEvent);
  window.removeEventListener('beforeunload', onBeforeUnload);
  // Hiding the tree unmounts it; a selection left behind would keep aiming
  // "new file" at a folder the user can no longer see.
  setTreeSelection(null);
  if (unlistenIndex) unlistenIndex();
  if (unlistenCapture) unlistenCapture();
  if (refreshDebounce) clearTimeout(refreshDebounce);
});

// ---------------------------------------------------------------------------
// v3.0: right-click context menu + inline new / rename
// ---------------------------------------------------------------------------

interface CtxMenu {
  x: number;
  y: number;
  /** null = clicked the workspace root (no node) */
  node: Node | null;
}
const ctx = ref<CtxMenu | null>(null);
// #819 — Per-folder one-shot 1-level sort submenu state inside context menu.
const ctxSortOpen = ref(false);
const ctxSortFlipLeft = ref(false);

interface InlineEdit {
  /** 'new-file' / 'new-dir' / 'rename' */
  kind: 'new-file' | 'new-dir' | 'rename';
  /** For "new", this is the parent dir; for rename, the target's parent. */
  parent: string;
  /** For rename only — the original full path. */
  original?: string;
  /** #786 / #787 — For rename only, whether the target is a directory. */
  isDir?: boolean;
  /** Editable name (defaults to a sensible placeholder). */
  name: string;
}
const editing = ref<InlineEdit | null>(null);
const editInput = ref<HTMLInputElement | null>(null);

// #321 — the inline input shows up where the entry will actually be: at the
// end of the folder it is created in, or in place of the row being renamed.
// It used to sit at the very top of the tree whatever the target, so a file
// created inside a folder three levels down appeared to be going to the
// root. Nodes are rendered by FileTreeNode (a render function), which draws
// the row through this.
//
// #556 / #557 — this used to bail out to the top-of-tree box whenever ANY
// tree filter was on (`showInboxOnly` / `extFilter`), even though the row the
// user just right-clicked was still on screen: keeping an extension filter
// turned on silently moved every rename box to the top of the sidebar, which
// is exactly the "编辑框跑到导航树上部" report. The target is reachable by
// definition (it was clicked), so only its presence and expansion matter
// here; `editFallbackTop` below is the safety net for the rare case where the
// filter really does hide the row.
const editingFallbackTop = ref(false);
const editInTree = computed(() => {
  const e = editing.value;
  if (!e || editingFallbackTop.value) return false;
  if (e.kind === 'rename') return !!e.original && !!findNode(e.original);
  return e.parent === root.value?.path || !!findNode(e.parent)?.expanded;
});
function renderEditRow(depth: number) {
  const e = editing.value;
  if (!e) return null;
  const isDir = e.kind === 'new-dir' || (e.kind === 'rename' && !!e.original && !!findNode(e.original)?.is_dir);
  return hEdit('li', { class: 'ftree__edit', style: { paddingLeft: `${INDENT_BASE + depth * INDENT_STEP}px` } }, [
    ...indentGuides(depth),
    hEdit('span', { class: 'ftree__caret' }),
    hEdit('span', { class: 'ftree__icon' }, [hEdit(Icon, { name: isDir ? 'folder-sm' : 'file', size: 16 })]),
    hEdit('input', {
      ref: (el: unknown) => {
        if (el) editInput.value = el as HTMLInputElement;
      },
      value: e.name,
      class: 'ftree__edit-input',
      spellcheck: 'false',
      onInput: (ev: Event) => {
        if (editing.value) editing.value.name = (ev.target as HTMLInputElement).value;
      },
      onKeydown: (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          cancelEdit();
          return;
        }
        onRenameKey(ev);
      },
      onBlur: commitEdit,
      // A click in the box must not reach the row underneath and open or
      // toggle it.
      onClick: (ev: MouseEvent) => ev.stopPropagation(),
      onPointerdown: (ev: PointerEvent) => ev.stopPropagation(),
    }),
  ]);
}
provide(FTREE_EDIT, { editing, editInTree, renderEditRow });
// One stable component for the root level: an inline `() => …` in the
// template would be a new component type on every render, and the input
// would be torn down — and lose focus — on every keystroke.
const EditRowAtRoot = () => renderEditRow(0);

function onTreeBlankClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target.closest('.ftree__item, .ftree__section, .ftree__menu, .ftree__edit, button, input, select, textarea, a')) return;
  selected.value = null;
  multiSelected.value = new Set();
  treeEl.value?.focus({ preventScroll: true });
}

function openCtx(e: MouseEvent, node: Node | null) {
  e.preventDefault();
  e.stopPropagation();
  openCtxAt(e.clientX, e.clientY, node);
}
function openCtxAt(x: number, y: number, node: Node | null) {
  // #741 — Close any previously open main/context menu before opening ours.
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: 'filetree-ctx' } }));
  // Right-clicking a row selects it (the usual desktop convention), so the
  // menu's actions and "new file" agree about what "here" means.
  // #927 — Right-clicking blank space clears selection so the user clearly sees
  // that "New File / New Folder" targets the vault root instead of a subfolder.
  if (node) {
    if (!(multiSelected.value.size > 1 && multiSelected.value.has(node.path))) {
      multiSelected.value = new Set();
    }
    selected.value = { path: node.path, isDir: !!node.is_dir };
  } else {
    selected.value = null;
    multiSelected.value = new Set();
  }
  ctx.value = { x, y, node };
  // Keep it on screen: on a phone a press near the right or bottom edge
  // put half the menu (often Delete) out of reach.
  void nextTick(() => {
    const el = ctxEl.value;
    if (!el || !ctx.value) return;
    const r = el.getBoundingClientRect();
    const nx = Math.max(8, Math.min(ctx.value.x, window.innerWidth - r.width - 8));
    const ny = Math.max(8, Math.min(ctx.value.y, window.innerHeight - r.height - 8));
    if (nx !== ctx.value.x || ny !== ctx.value.y) ctx.value = { ...ctx.value, x: nx, y: ny };
    // #796 — Move focus to the menu container on desktop so access-key presses
    // (e.g. `E` for Expand All Subfolders) never leak into the editor or Chinese IME.
    if (!isMobile()) el.focus({ preventScroll: true });
  });
}
const ctxEl = ref<HTMLElement | null>(null);

// Touch screens. iOS's web view never turns a long-press into a
// `contextmenu` event (Android's does), so on an iPhone or iPad the menu with
// Rename / Move to… / Delete could not be opened at all — the App Store
// review "can create files but not delete or move them". A long-press now
// opens it on every touch device, and each row also shows a "⋯" button
// (CSS, coarse pointers only) so the menu can be found without knowing.
const LONG_PRESS_MS = 500;
let longPress: { timer: number; x: number; y: number } | null = null;
let ctxOpenedAt = 0;
function startLongPress(e: PointerEvent, node: Node) {
  cancelLongPress();
  const x = e.clientX;
  const y = e.clientY;
  longPress = {
    x,
    y,
    timer: window.setTimeout(() => {
      longPress = null;
      detachLongPress();
      // The finger lifting off ends in a click: it must neither open the
      // file under it nor close the menu it just opened.
      suppressClick.value = true;
      ctxOpenedAt = Date.now();
      openCtxAt(x, y, node);
    }, LONG_PRESS_MS),
  };
  window.addEventListener('pointermove', onLongPressMove);
  window.addEventListener('pointerup', cancelLongPress);
  window.addEventListener('pointercancel', cancelLongPress);
  window.addEventListener('scroll', cancelLongPress, true);
}
function onLongPressMove(e: PointerEvent) {
  // A finger that travels is scrolling the list, not pressing a row.
  if (longPress && Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > 10) cancelLongPress();
}
function detachLongPress() {
  window.removeEventListener('pointermove', onLongPressMove);
  window.removeEventListener('pointerup', cancelLongPress);
  window.removeEventListener('pointercancel', cancelLongPress);
  window.removeEventListener('scroll', cancelLongPress, true);
}
function cancelLongPress() {
  if (longPress) window.clearTimeout(longPress.timer);
  longPress = null;
  detachLongPress();
}
function closeCtx() {
  ctx.value = null;
  ctxSortOpen.value = false;
}

function openCtxSortSubmenu(e?: Event) {
  ctxSortOpen.value = true;
  if (typeof window !== 'undefined' && ctxEl.value) {
    const rect = ctxEl.value.getBoundingClientRect();
    ctxSortFlipLeft.value = rect.right + 190 > window.innerWidth - 8;
  } else if (e) {
    ctxSortFlipLeft.value = false;
  }
}

/**
 * #819 — One-shot 1-level sort of a folder's direct children into `.solomd/order.json`
 * without changing the global sort mode or recursively touching subfolders.
 */
async function sortFolderDirectChildrenOnce(folderNode: Node | null, mode: OneShotSortMode) {
  const targetNode = folderNode ?? root.value;
  closeCtx();
  if (!targetNode || !targetNode.is_dir) return;
  const folderPath = targetNode.path;
  try {
    let entries: Entry[] = [];
    if (isSafPath(folderPath) && workspace.safTreeUri) {
      const safChildren = await safList(workspace.safTreeUri, fromSafPath(folderPath));
      entries = (safChildren as Entry[]).filter((c) => !isDeletePending(c.path) && !hiddenInTree(c));
    } else {
      const raw = await invoke<Entry[]>('list_dir', {
        path: folderPath,
        showHidden: settings.explorerShowHidden,
        withTimes: sortNeedsTimes(mode),
      });
      entries = raw.filter(
        (e) =>
          !(e.name === TRUNCATED_SENTINEL && !e.is_dir && e.path === '') &&
          !isDeletePending(e.path) &&
          !hiddenInTree(e),
      );
    }
    if (entries.length === 0) return;
    const sortedNames = oneShotSortedNames(entries, mode);
    const key = orderKey(folderPath);
    manualOrder.value = { ...manualOrder.value, [key]: sortedNames };
    if (targetNode.children) {
      targetNode.children = sortChildren(folderPath, targetNode.children);
    }
    await saveManualOrder();
    window.dispatchEvent(
      new CustomEvent('solomd:workspace-mutated', { detail: { path: orderPath() ?? folderPath, source: 'tree-sort' } }),
    );
    const zh = settings.language?.startsWith('zh');
    const modeLabel = sortLabel(mode);
    if (sortMode.value === 'manual') {
      toasts.success(
        zh
          ? `已按「${modeLabel}」完成当前目录子节点排序`
          : `Sorted folder children by "${modeLabel}"`,
      );
    } else {
      toasts.info(
        zh
          ? `已按「${modeLabel}」写入当前目录手动顺序（切换至「手动排序」后生效）`
          : `Saved one-shot order ("${modeLabel}") for this folder (switch global sort to Manual to apply)`,
      );
    }
  } catch (err) {
    toasts.error(String(err));
  }
}

/** Open a collapsed folder before creating in it, so the new row has
 *  somewhere to appear. */
async function expandForCreate(parent: string) {
  const node = findNode(parent);
  if (node && node.is_dir && !node.expanded) await expandDir(node);
}

/**
 * Focus the inline box once Vue has drawn it, selecting the basename
 * (Finder-style) or the whole name.
 *
 * #556 / #557 — the box is normally drawn inside the tree, by the row it
 * belongs to. If a tree filter (inbox / extension) hides that row, nothing is
 * drawn there at all, so fall back to the top-of-tree box rather than leaving
 * the user with no input. `focus({ preventScroll: true })` is not cosmetic: a
 * plain focus() makes Chromium scroll the nearest horizontal scroller to
 * reveal the caret, which slides the tree sideways.
 */
let cleanupInlineEditReveal: (() => void) | null = null;
let inlineEditRevealSeq = 0;

function stopInlineEditReveal() {
  inlineEditRevealSeq++;
  cleanupInlineEditReveal?.();
  cleanupInlineEditReveal = null;
}

function revealInlineEditVertically(el: HTMLInputElement) {
  stopInlineEditReveal();
  const seq = inlineEditRevealSeq;
  const doScroll = () => {
    if (seq !== inlineEditRevealSeq || treeUnmounted || !el.isConnected || editInput.value !== el) return;
    const container = (el.closest('.sb__scroll') as HTMLElement | null) ?? treeBody.value;
    scrollElementIntoViewVertically(el, container, 16);
  };
  doScroll();
  const rafId = requestAnimationFrame(doScroll);
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const onVvResize = () => doScroll();
  const onBlur = () => stopInlineEditReveal();
  vv?.addEventListener('resize', onVvResize);
  el.addEventListener('blur', onBlur, { once: true });
  // Re-check after the mobile soft keyboard animation typically finishes, then
  // tear down the listeners once the transition settles.
  const delayedId = setTimeout(doScroll, 350);
  const timerId = setTimeout(stopInlineEditReveal, 1200);
  cleanupInlineEditReveal = () => {
    cancelAnimationFrame(rafId);
    clearTimeout(delayedId);
    clearTimeout(timerId);
    vv?.removeEventListener('resize', onVvResize);
    el.removeEventListener('blur', onBlur);
  };
}

async function focusInlineEdit(select: 'basename' | 'all') {
  await nextTick();
  let el = editInput.value;
  if (!el) {
    editingFallbackTop.value = true;
    await nextTick();
    el = editInput.value;
  }
  if (!el) return;
  const container = (el.closest('.sb__scroll') as HTMLElement | null) ?? treeBody.value;
  const prevScrollLeft = container?.scrollLeft ?? 0;
  el.focus({ preventScroll: true });
  if (select === 'all') {
    el.select();
  } else {
    const dot = el.value.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }
  if (container && container.scrollLeft !== prevScrollLeft) {
    container.scrollLeft = prevScrollLeft;
  }
  // #995 — Preserve horizontal scroll (via `preventScroll: true` above), then
  // scroll vertically only so the root edit row at the bottom of a long list
  // stays visible above the mobile soft keyboard.
  revealInlineEditVertically(el);
}

async function startNewFile(parent: string) {
  closeCtx();
  await expandForCreate(parent);
  editingFallbackTop.value = false;
  editing.value = { kind: 'new-file', parent, name: 'untitled.md' };
  await focusInlineEdit('basename');
}

async function startNewFolder(parent: string) {
  closeCtx();
  await expandForCreate(parent);
  editingFallbackTop.value = false;
  editing.value = { kind: 'new-dir', parent, name: 'New Folder' };
  await focusInlineEdit('all');
}

async function startRename(node: Node) {
  closeCtx();
  const parent = node.path.replace(/[\\/][^\\/]+$/, '');
  editingFallbackTop.value = false;
  editing.value = {
    kind: 'rename',
    parent,
    original: node.path,
    isDir: node.is_dir,
    name: node.name,
  };
  await focusInlineEdit('basename');
}

function joinPath(parent: string, name: string): string {
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return parent.endsWith(sep) ? parent + name : parent + sep + name;
}

// ---------------------------------------------------------------------------
// #290 / #267 — moving files and folders between folders.
//
// Two entry points, one implementation: drag a node onto a folder, or pick
// "Move to…" from the context menu. The picker is not a nicety — the drag is
// mouse-only (on a touchscreen a press-and-drag over a scrollable list is a
// scroll) and isn't reachable from the keyboard at all, so without the picker
// the feature wouldn't exist on mobile.
// ---------------------------------------------------------------------------

/** A plain filesystem vault, i.e. not a SAF one (#148, Android), where files
 *  are addressed by content-URI and the std::fs-backed commands don't apply.
 *  Two features are gated on it: moving (there is no ContentResolver move, so
 *  a drag would fail at the IPC boundary) and the file-type filter (both of
 *  its backend walks need real paths). Gating beats offering a dead control. */
const localVault = computed(
  () => !!workspace.currentFolder && !isSafPath(workspace.currentFolder),
);
const canMove = localVault;

/** Point an open tab at a path that just moved on disk.
 *
 *  #91 again: the dirty check has to be snapshotted BEFORE markSaved, which
 *  sets savedContent = content as part of its bookkeeping — comparing after
 *  it always says "clean" and a dirty tab loses its unsaved edits to whatever
 *  is on disk. Clean tabs are reloaded because a move can rewrite the body
 *  (relative links get re-anchored to the new folder). */
async function repointTab(
  tab: { id: string; filePath?: string; textpackPath?: string; content?: string; savedContent?: string },
  next: string,
) {
  // #768 — A `.textpack` tab edits an extracted temp `.md` while pointing at
  // the real `.textpack` archive. Never call `read_file` on the ZIP binary;
  // just repoint its archive path & displayed tab name cleanly.
  if (tab.textpackPath) {
    tabs.renamePath(tab.id, next);
    return;
  }
  const wasClean = tab.savedContent === tab.content;
  if (!wasClean) {
    tabs.renamePath(tab.id, next);
    return;
  }
  tabs.markSaved(tab.id, next);
  try {
    const fr = await invoke<{ content: string }>('read_file', { path: next });
    const norm = (fr.content || '').replace(/\r\n/g, '\n');
    tabs.applyExternalSave(tab.id, norm);
    tabs.renamePath(tab.id, next);
  } catch (err) {
    console.warn('[FileTree] tab reload after move failed', err);
  }
}

/** Every tab under the moved path follows it — a folder move has to repoint
 *  each open note inside it, not just an exact match. */
function repointTabs(from: string, to: string, isDir: boolean) {
  for (const tab of [...tabs.tabs] as { id: string; filePath?: string; textpackPath?: string; content?: string; savedContent?: string }[]) {
    const fp = tab.textpackPath || tab.filePath;
    if (!fp) continue;
    let next: string | null = null;
    if (samePath(fp, from)) {
      next = to;
    } else if (isDir) {
      const rel = segmentsBelow(from, fp);
      if (rel !== null) {
        const sep = sepOf(to);
        next = rel.length > 0 ? `${to}${sep}${rel.join(sep)}` : to;
      }
    }
    if (next) void repointTab(tab, next);
  }
}

function rootRelative(p: string): string {
  const rootPath = workspace.currentFolder ?? '';
  if (!rootPath) return '';
  const np = p.replace(/\\/g, '/').replace(/\/+$/, '');
  const nr = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (np === nr) return '';
  const prefix = nr + '/';
  if (np.startsWith(prefix)) return np.slice(prefix.length);
  if (np.toLowerCase().startsWith(prefix.toLowerCase())) return np.slice(prefix.length);
  return '';
}

/** The folder's name in the header. On iOS the app's own container folder is
 *  ".../Data/Application/<uuid>/Documents", which the Files app shows as
 *  "On My iPhone › SoloMD" — say SoloMD here too, not "Documents". */
const rootDisplayName = computed(() => {
  const r = root.value;
  if (!r) return '';
  if (isIOS() && /\/Data\/Application\/[^/]+\/Documents\/?$/.test(r.path)) return 'SoloMD';
  return r.name;
});

function rootLabel(): string {
  return t('explorer.vaultRoot') || 'Vault root';
}

/** #571 / #639 — Reload clean open tabs whose inbound links were updated on disk,
 *  and always trigger a workspace index rescan so renamed paths stay fresh. */
async function refreshRewrittenTabs(updatedPaths: string[], skipTarget: string) {
  if (updatedPaths?.length) {
    window.dispatchEvent(new Event('solomd:flush-content-sync'));
    for (const p of updatedPaths) {
      if (samePath(p, skipTarget) || segmentsBelow(skipTarget, p) !== null) continue;
      const snapshot = (tabs.tabs as { id: string; filePath?: string; content?: string; savedContent?: string }[]).find(
        (t) => t.filePath && samePath(t.filePath, p),
      );
      if (!snapshot || snapshot.savedContent !== snapshot.content) continue;
      try {
        const fr = await invoke<{ content: string; encoding?: string; had_bom?: boolean }>('read_file', { path: p });
        window.dispatchEvent(new Event('solomd:flush-content-sync'));
        const live = (tabs.tabs as { id: string; filePath?: string; content?: string; savedContent?: string }[]).find(
          (t) => t.id === snapshot.id,
        );
        if (!live || !live.filePath || !samePath(live.filePath, p) || live.savedContent !== live.content) {
          continue;
        }
        tabs.applyDiskRead(live.id, {
          content: fr.content || '',
          encoding: fr.encoding || 'UTF-8',
          hadBom: Boolean(fr.had_bom),
        });
      } catch (err) {
        console.warn('[FileTree] rewritten tab reload failed', err);
      }
    }
  }
  void workspaceIndex.rescan();
}

async function moveNode(from: string, destDir: string, isDir: boolean) {
  if (!canDropInto(from, destDir)) return;
  const name = baseName(from);
  const target = joinPath(destDir, name);
  let updated: string[] = [];
  try {
    // A pending delete on the destination path would fire later and take the
    // moved file with it. Same race the new-file path guards against.
    await pendingDeletes.flushUnder(target);
    updated = await invoke<string[]>('fs_move', {
      from,
      to: target,
      workspaceRoot: workspace.currentFolder ?? undefined,
      updateLinks: settings.autoUpdateLinksOnRename,
    });
  } catch (err) {
    // By far the likeliest failure, and the raw Rust string is half English
    // and half absolute path — say it in the user's language instead.
    const exists = String(err).includes('target already exists');
    toasts.error(
      exists
        ? t('explorer.moveExists', { name, dest: rootRelative(destDir) || rootLabel() })
        : t('explorer.moveFailed', { name, error: String(err) }),
    );
    return;
  }
  repointTabs(from, target, isDir);
  void refreshRewrittenTabs(updated, target);
  scheduleRefresh();
  window.dispatchEvent(new CustomEvent('solomd:workspace-mutated', { detail: { path: target, source: isDir ? 'move-dir' : 'move-file' } }));
  toasts.push(
    t('explorer.moved', { name, dest: rootRelative(destDir) || rootLabel() }),
    'success',
    UNDO_WINDOW_MS,
    () => {
      void undoMove(target, from, isDir, name);
    },
    { actionLabel: t('explorer.undo') },
  );
}

/** #742 — Move multiple selected files/folders into `destDir` in one gesture. */
async function moveNodesBatch(paths: string[], destDir: string) {
  const uniqueTop = pruneNestedPaths(paths).filter((p) => canDropInto(p, destDir));
  if (uniqueTop.length === 0) return;
  if (uniqueTop.length === 1) {
    const n = findNode(uniqueTop[0]);
    await moveNode(uniqueTop[0], destDir, !!n?.is_dir);
    multiSelected.value = new Set();
    return;
  }
  const movedEntries: Array<{ from: string; to: string; isDir: boolean; name: string }> = [];
  const allUpdated = new Set<string>();
  let failedCount = 0;
  for (const from of uniqueTop) {
    const node = findNode(from);
    const isDir = !!node?.is_dir;
    const name = baseName(from);
    const target = joinPath(destDir, name);
    try {
      await pendingDeletes.flushUnder(target);
      const updated = await invoke<string[]>('fs_move', {
        from,
        to: target,
        workspaceRoot: workspace.currentFolder ?? undefined,
        updateLinks: settings.autoUpdateLinksOnRename,
      });
      repointTabs(from, target, isDir);
      for (const u of updated) allUpdated.add(u);
      movedEntries.push({ from, to: target, isDir, name });
    } catch {
      failedCount++;
    }
  }
  multiSelected.value = new Set();
  if (movedEntries.length === 0) {
    toasts.error(
      settings.language === 'zh'
        ? `批量移动失败：目标目录可能已存在同名文件`
        : `Batch move failed: target files may already exist`,
    );
    return;
  }
  if (allUpdated.size > 0) {
    void refreshRewrittenTabs(Array.from(allUpdated), movedEntries[0].to);
  }
  scheduleRefresh();
  window.dispatchEvent(new CustomEvent('solomd:workspace-mutated', { detail: { path: movedEntries[0].to, source: 'move-batch' } }));
  const destLabel = rootRelative(destDir) || rootLabel();
  const msg = settings.language === 'zh'
    ? `已移动 ${movedEntries.length} 项到「${destLabel}」${failedCount > 0 ? `（${failedCount} 项跳过）` : ''}`
    : `Moved ${movedEntries.length} items to "${destLabel}"${failedCount > 0 ? ` (${failedCount} skipped)` : ''}`;
  toasts.push(
    msg,
    'success',
    UNDO_WINDOW_MS,
    () => {
      void (async () => {
        for (const item of [...movedEntries].reverse()) {
          await undoMove(item.to, item.from, item.isDir, item.name);
        }
      })();
    },
    { actionLabel: t('explorer.undo') },
  );
}

/** Undo is the same move run backwards, which also puts the rewritten
 *  relative links back the way they were. */
async function undoMove(current: string, original: string, isDir: boolean, name: string) {
  let updated: string[] = [];
  try {
    updated = await invoke<string[]>('fs_move', {
      from: current,
      to: original,
      workspaceRoot: workspace.currentFolder ?? undefined,
      updateLinks: settings.autoUpdateLinksOnRename,
    });
  } catch (err) {
    toasts.error(
      t('explorer.moveFailed', { name, error: String(err) }) ||
        `Could not move ${name}: ${err}`,
    );
    return;
  }
  repointTabs(current, original, isDir);
  void refreshRewrittenTabs(updated, original);
  scheduleRefresh();
  toasts.info(t('explorer.moveUndone', { name }));
}

// --- "Move to…" picker -----------------------------------------------------

const moveDialog = ref<{ node: Node; dirs: string[] } | null>(null);

async function startMoveTo(node: Node) {
  closeCtx();
  const rootPath = workspace.currentFolder;
  if (!rootPath || !canMove.value) return;
  try {
    const dirs = await invoke<string[]>('fs_list_dirs', {
      root: rootPath,
      showHidden: settings.explorerShowHidden,
    });
    moveDialog.value = { node, dirs };
  } catch (err) {
    toasts.error(String(err));
  }
}

async function onMovePicked(relDir: string) {
  const pending = moveDialog.value;
  moveDialog.value = null;
  const rootPath = workspace.currentFolder;
  if (!pending || !rootPath) return;
  const dest =
    relDir === ''
      ? rootPath
      : relDir.split('/').reduce((acc, seg) => joinPath(acc, seg), rootPath);
  if (multiSelected.value.size > 1 && multiSelected.value.has(pending.node.path)) {
    await moveNodesBatch(Array.from(multiSelected.value), dest);
  } else {
    await moveNode(pending.node.path, dest, !!pending.node.is_dir);
  }
}

// --- the drag itself -------------------------------------------------------
//
// Pointer events, NOT the HTML5 Drag and Drop API — see the note in
// useTreeDrag.ts. The short version: `dragDropEnabled: true` (which the app
// needs for "drop a file from Finder to open it") makes the native handler
// swallow in-page drags, and `dragstart` still fires, so the breakage is
// invisible until you actually try to drop something. #86 and #131 both
// learned this the hard way.

// #788 — Use an 8px Euclidean drag threshold (and 80ms press or 14px fast drag)
// plus active primary-button verification so external macOS Magic Trackpad
// tap-to-click micro-jitter never turns a tap into an accidental file move.
const DRAG_THRESHOLD = 8; // px (Euclidean) before a press counts as a drag
const DRAG_HOLD_MS = 80; // ms before short-distance motion counts as a drag
const DRAG_FAST_THRESHOLD = 14; // px for immediate fast drag
const AUTO_EXPAND_MS = 600;
const SCROLL_EDGE = 28; // px from the tree's edge that starts auto-scrolling

const treeBody = ref<HTMLElement | null>(null);

let pointerStart: { x: number; y: number; t: number; node: Node } | null = null;
let dragActive = false;
let expandTimer: ReturnType<typeof setTimeout> | null = null;
let expandArmedFor = '';

function findNode(path: string, nodes?: Node[]): Node | null {
  for (const n of nodes ?? root.value?.children ?? []) {
    if (samePath(n.path, path)) return n;
    if (n.children) {
      const hit = findNode(path, n.children);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// "Reveal in File Tree" — the tab's context menu asks for a file, the tree
// expands down to it and highlights the row.
//
// The old implementation re-rooted the workspace at the file's parent folder,
// which is destructive (the switcher's recents, the per-workspace tab set) and
// was a visible no-op whenever the file already lived directly in the open
// workspace root — the reported "nothing happens". Revealing is a view action:
// it must not move the user's workspace. Rooting elsewhere only happens for a
// file that is genuinely outside it, because then there is nothing to reveal.
//
// The highlight itself is deliberately loud and temporary: a fill + ring + a
// short fade, so it reads in a theme whose accent is close to the row colour
// (a colour-only tint was reported as invisible).
// ---------------------------------------------------------------------------
const REVEAL_HOLD_MS = 3200;
let revealTimer: ReturnType<typeof setTimeout> | null = null;

/** Path segments between the workspace root and `path`, or null when the path
 *  is not inside the open workspace. */
function segmentsUnderRoot(path: string): string[] | null {
  const rootPath = root.value?.path;
  if (!rootPath) return null;
  // Spelling-insensitive on Windows (lib/path-key.ts): the shell may hand us
  // `c:\notes\a.md` for a tree rooted at `C:\Notes`.
  return segmentsBelow(rootPath, path);
}

function rowElementFor(path: string): HTMLElement | null {
  const rows = treeBody.value?.querySelectorAll<HTMLElement>('.ftree__item');
  for (const row of rows ?? []) {
    if (samePath(row.dataset.path, path)) return row;
  }
  return null;
}

/** Highlight a row that is already on screen and scroll it into view. */
function flashRow(path: string, row: HTMLElement) {
  revealedPath.value = path;
  row.scrollIntoView({ block: 'center' });
  if (revealTimer) clearTimeout(revealTimer);
  revealTimer = setTimeout(() => {
    revealTimer = null;
    clearRevealedPath();
  }, REVEAL_HOLD_MS);
}

/** Expand every folder on the way down, then flash the row. False when the
 *  file is not reachable in the tree (filtered out, hidden, or truncated).
 *
 *  `quiet` is the automatic follow (#333): no flash, and the row is only
 *  scrolled as far as needed to be visible, so switching between two files
 *  that are both on screen does not move the tree at all. */
async function revealRow(path: string, quiet = false): Promise<boolean> {
  // The row's own path, not the request's: on Windows the two may differ in
  // spelling, and the highlight compares against the tree's.
  const show = (row: HTMLElement) =>
    quiet ? row.scrollIntoView({ block: 'nearest' }) : flashRow(row.dataset.path ?? path, row);
  // Already rendered — its ancestors are expanded. Checked first because it
  // also covers SAF vaults, whose node paths are opaque `saf:<docId>` values
  // that cannot be walked by prefix.
  const shown = rowElementFor(path);
  if (shown) {
    show(shown);
    return true;
  }
  const parts = segmentsUnderRoot(path);
  if (!parts || parts.length === 0 || !root.value) return false;
  const winPaths = isWindowsStylePath(root.value.path);
  let node: Node = root.value;
  for (const seg of parts.slice(0, -1)) {
    const dir = node.children?.find((c) => c.is_dir && sameName(c.name, seg, winPaths));
    if (!dir) return false;
    if (!dir.expanded) await expandDir(dir);
    node = dir;
  }
  if (!node.children?.some((c) => samePath(c.path, path))) return false;
  await nextTick();
  const row = rowElementFor(path);
  if (!row) return false;
  show(row);
  return true;
}

/** Serve a parked request, once the tree is in a position to answer it. */
async function serveRevealRequest() {
  const path = revealRequest.value;
  // A directory read is in flight — the request is served when it lands, so a
  // reveal that raced a workspace switch is not dropped.
  if (!path || !root.value || root.value.loading) return;
  clearRevealRequest();
  if (!(await revealRow(path))) toasts.warning(t('explorer.revealHidden'), 6000);
}

watch(
  [revealRequest, () => root.value?.path, () => root.value?.loading],
  () => {
    void serveRevealRequest();
  },
  // `immediate` matters: the tree is `v-if`'d on the sidebar toggle, so a
  // reveal can arrive (and park) while this component does not exist yet —
  // a request that is already set when the tree mounts would otherwise never
  // be seen, because a non-immediate watcher only reacts to later changes.
  { immediate: true },
);

// #333 — follow the active document. Switching tabs (or opening a file)
// expands the folders above it and brings its row into view, the way an IDE's
// "always select opened file" does; the row is already highlighted because
// the active file is the selection (see `selected` above). Quiet on purpose:
// no flash, no toast when the file is filtered out, and never a workspace
// re-root — a document outside the open folder is simply not followed. Only
// the tab changing triggers it, so the tree is not yanked back while the user
// scrolls it.
watch(
  [() => tabs.activeTab?.textpackPath || tabs.activeTab?.filePath, () => root.value?.path, () => root.value?.loading],
  ([path, , loading]) => {
    if (!settings.explorerFollowActive || !path || loading || !root.value) return;
    if (segmentsUnderRoot(path) === null && !rowElementFor(path)) return;
    void revealRow(path, true).then((ok) => {
      // A workspace load clears the selection (see the root watcher above),
      // which also dropped the highlight when the tab was opened before the
      // tree had listed. The followed file is inside this tree, so it is the
      // selection again.
      if (ok && samePath(tabs.activeTab?.textpackPath || tabs.activeTab?.filePath, path)) selected.value = { path, isDir: false };
    });
  },
  { immediate: true },
);

// #338 — the "new file in selected folder" shortcut. Same parked-request
// shape as the reveal above: served once the root has listed.
watch(
  [newFileInTreeRequest, () => root.value?.path, () => root.value?.loading],
  () => {
    if (!newFileInTreeRequest.value || !root.value || root.value.loading) return;
    clearNewFileInTreeRequest();
    void startNewFile(newEntryParent());
  },
  { immediate: true },
);

/** #342 — in manual mode, the top or bottom edge of a sibling row of the
 *  same kind (folder among folders, file among files) means "put it here".
 *  A folder's middle band still means "move into it", so both gestures stay
 *  available; a file row is split in half, since dropping into a file isn't
 *  a thing. Anything else returns null and falls through to the move logic. */
function reorderAt(
  x: number,
  y: number,
  from: string,
  fromIsDir: boolean,
): { path: string; pos: 'before' | 'after' } | null {
  if (sortMode.value !== 'manual') return null;
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  const row = el?.closest('.ftree__item') as HTMLElement | null;
  const target = row?.dataset.path;
  if (!row || !target || target === from) return null;
  const rowIsDir = row.dataset.dir === '1';
  if (rowIsDir !== fromIsDir) return null;
  if (parentDir(target) !== parentDir(from)) return null;
  const r = row.getBoundingClientRect();
  const frac = (y - r.top) / Math.max(1, r.height);
  if (rowIsDir) {
    if (frac < 0.25) return { path: target, pos: 'before' };
    if (frac > 0.75) return { path: target, pos: 'after' };
    return null;
  }
  return { path: target, pos: frac < 0.5 ? 'before' : 'after' };
}

async function applyReorder(from: string, target: { path: string; pos: 'before' | 'after' }) {
  const parent = parentDir(from);
  const parentNode = parent === root.value?.path ? root.value : findNode(parent);
  if (!parentNode?.children) return;
  const next = reorderedNames(parentNode.children, baseName(from), baseName(target.path), target.pos);
  if (!next) return;
  manualOrder.value = { ...manualOrder.value, [orderKey(parent)]: next };
  parentNode.children = sortChildren(parent, parentNode.children);
  await saveManualOrder();
}

/** Which folder the pointer is currently over, or null. Files are not drop
 *  targets: filing into a file's parent reads as "dropped into the file" and
 *  there is no honest way to highlight that. */
function destinationAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!el) return null;
  const row = el.closest('.ftree__item') as HTMLElement | null;
  if (row) return row.dataset.dir === '1' ? (row.dataset.path ?? null) : null;
  // The workspace row and the empty space under the tree both mean "the
  // vault root" — otherwise there is no way to drag something back to the top.
  if (el.closest('.ftree__root') || el.closest('.ftree__section') || el.closest('.ftree__list')) {
    return root.value?.path ?? null;
  }
  return null;
}

/** Spring-loaded folders: resting on a collapsed folder opens it, so a drag
 *  can reach a nested target without being abandoned halfway. */
function armAutoExpand(dest: string | null) {
  if (dest === expandArmedFor) return;
  expandArmedFor = dest ?? '';
  if (expandTimer) clearTimeout(expandTimer);
  expandTimer = null;
  if (!dest) return;
  const node = findNode(dest);
  if (!node || !node.is_dir || node.expanded) return;
  expandTimer = setTimeout(() => {
    expandTimer = null;
    if (dragActive && !node.expanded) void expandDir(node);
  }, AUTO_EXPAND_MS);
}

/** The element that actually scrolls the rows: the tree's own body when it
 *  stands alone, the sidebar's scroll area when embedded. */
function scrollHost(): HTMLElement | null {
  let el: HTMLElement | null = treeBody.value;
  while (el) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) return el;
    el = el.parentElement;
  }
  return treeBody.value;
}

function autoScroll(y: number) {
  const body = scrollHost();
  if (!body) return;
  const r = body.getBoundingClientRect();
  if (y < r.top + SCROLL_EDGE) body.scrollTop -= 12;
  else if (y > r.bottom - SCROLL_EDGE) body.scrollTop += 12;
}

/** Mouse only. On a touchscreen a press-and-drag over a scrollable list is
 *  a scroll, so touch users get "Move to…" instead of a drag they'd trigger
 *  by accident. */
function onNodePress(e: PointerEvent, node: Node) {
  // Clear any suppression left over from a previous drag BEFORE deciding
  // whether this press starts one. When a drag ends on a different row than
  // it started on, the browser dispatches the trailing `click` on the two
  // rows' common ancestor — the <ul> — so no row handler ever consumes the
  // flag, and without this it would swallow the user's *next* click instead.
  suppressClick.value = false;
  if (e.pointerType === 'touch' || e.pointerType === 'pen') {
    startLongPress(e, node);
    return;
  }
  if (e.button !== 0 || e.pointerType !== 'mouse' || !canMove.value) return;
  pointerStart = { x: e.clientX, y: e.clientY, t: Date.now(), node };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragUp);
  window.addEventListener('pointercancel', onDragCancel);
  window.addEventListener('keydown', onDragKey, true);
  window.addEventListener('blur', onDragCancel);
}

// #361 — the drag ghost. A label that follows the pointer and says, in
// words, what letting go will do: "Move to <folder>", "Place before/after
// <file>", "Already in <folder>" or "Can't move here". The insertion line and
// the folder ring stay; the ghost is what makes them readable. It never takes
// pointer events (hit-testing above uses elementFromPoint, which would
// otherwise find the ghost instead of the row under it) and it is moved with
// a transform, not top/left, so following the pointer never triggers layout.

const GHOST_OFFSET_X = 14;
const GHOST_OFFSET_Y = 18;
const GHOST_MARGIN = 8; // px the ghost keeps from every viewport edge

const dragGhost = ref<{ name: string; isDir: boolean; action: string; invalid: boolean } | null>(
  null,
);
const ghostPos = ref({ x: 0, y: 0 });
const ghostEl = ref<HTMLElement | null>(null);

/** What a release at this point would do, in the words the ghost shows.
 *  Mirrors onDragUp exactly: reorder wins, then a legal destination; every
 *  other spot is a release that does nothing, and says so. */
function describeDrop(
  from: string,
  reorder: { path: string; pos: 'before' | 'after' } | null,
  dest: string | null,
): { action: string; invalid: boolean } {
  if (reorder) {
    const name = baseName(reorder.path);
    return {
      action: reorder.pos === 'before'
        ? t('explorer.dragPlaceBefore', { name })
        : t('explorer.dragPlaceAfter', { name }),
      invalid: false,
    };
  }
  const folderLabel = (p: string) => (p === root.value?.path ? rootLabel() : baseName(p));
  if (dest && canDropInto(from, dest)) {
    return { action: t('explorer.dragMoveInto', { name: folderLabel(dest) }), invalid: false };
  }
  // A folder hovered over the folder it already lives in (or a file over the
  // blank space of its own folder) is a no-op, not an error — say where it is.
  if (dest && dest !== from && parentDir(from) === dest) {
    return { action: t('explorer.dragAlreadyIn', { name: folderLabel(dest) }), invalid: true };
  }
  return { action: t('explorer.dragCannotMove'), invalid: true };
}

/** Top-left of the ghost for a pointer at (x, y): below-right of the cursor,
 *  flipped to the other side when that would run off the viewport, and then
 *  clamped so it is always fully on screen. Size is read from the rendered
 *  ghost (the previous frame's, which is the same text or one line off). */
function placeGhost(x: number, y: number) {
  const w = ghostEl.value?.offsetWidth ?? 180;
  const h = ghostEl.value?.offsetHeight ?? 40;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let gx = x + GHOST_OFFSET_X;
  let gy = y + GHOST_OFFSET_Y;
  if (gx + w > vw - GHOST_MARGIN) gx = x - GHOST_OFFSET_X - w;
  if (gy + h > vh - GHOST_MARGIN) gy = y - GHOST_OFFSET_Y - h;
  gx = Math.min(Math.max(GHOST_MARGIN, gx), Math.max(GHOST_MARGIN, vw - GHOST_MARGIN - w));
  gy = Math.min(Math.max(GHOST_MARGIN, gy), Math.max(GHOST_MARGIN, vh - GHOST_MARGIN - h));
  ghostPos.value = { x: Math.round(gx), y: Math.round(gy) };
}

/** The rows set `cursor: pointer`, which beats anything inherited from
 *  <body> — that is why the reporter only ever saw the hand. A class on
 *  <html> plus an !important rule in the unscoped style block below wins
 *  over every row, button and scrollbar for the length of the drag. */
function setDragCursor(state: 'grab' | 'invalid' | null) {
  const cl = document.documentElement.classList;
  cl.toggle('solomd-tree-dragging', state !== null);
  cl.toggle('solomd-tree-drag-invalid', state === 'invalid');
}

function onDragKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  const wasDrag = dragActive;
  teardownDrag();
  if (!wasDrag) return;
  // Esc is the drag's, not the editor's or a dialog's.
  e.preventDefault();
  e.stopPropagation();
  // The pointer is still down; its eventual click must not open the row it
  // happens to be released over.
  suppressClick.value = true;
}

function onDragMove(e: PointerEvent) {
  if (!pointerStart) return;
  // #788 — If the primary button is no longer pressed (e.g. external Magic
  // Trackpad tap-to-click lifted before a trailing pointermove arrived),
  // abort immediately instead of starting a phantom drag.
  if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
    teardownDrag();
    return;
  }
  if (!dragActive) {
    const moved = Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y);
    const elapsed = Date.now() - pointerStart.t;
    if (moved < DRAG_THRESHOLD) return;
    if (elapsed < DRAG_HOLD_MS && moved < DRAG_FAST_THRESHOLD) return;
    dragActive = true;
    const isBatch = multiSelected.value.size > 1 && multiSelected.value.has(pointerStart.node.path);
    const activePaths = isBatch
      ? pruneNestedPaths(Array.from(multiSelected.value))
      : [pointerStart.node.path];
    dragPath.value = pointerStart.node.path;
    dragPaths.value = activePaths;
    dragIsDir.value = !!pointerStart.node.is_dir;
    document.body.style.cursor = 'grabbing';
    document.body.style.userSelect = 'none';
    dragGhost.value = {
      name:
        activePaths.length > 1
          ? (settings.language === 'zh' ? `已选 ${activePaths.length} 项` : `${activePaths.length} items`)
          : (pointerStart.node.name || baseName(pointerStart.node.path)),
      isDir: activePaths.length === 1 && !!pointerStart.node.is_dir,
      action: '',
      invalid: false,
    };
  }
  const from = dragPath.value ?? '';
  const activePaths = dragPaths.value.length > 0 ? dragPaths.value : [from];
  const isBatch = activePaths.length > 1;
  const reorder = isBatch ? null : reorderAt(e.clientX, e.clientY, from, dragIsDir.value);
  reorderTarget.value = reorder;
  const dest = reorder ? null : destinationAt(e.clientX, e.clientY);
  const legal = dest && (isBatch ? canDropAnyInto(activePaths, dest) : canDropInto(from, dest)) ? dest : null;
  dropTarget.value = legal;
  armAutoExpand(legal);
  autoScroll(e.clientY);

  const { action, invalid } = isBatch
    ? (legal
        ? {
            action: t('explorer.dragMoveInto', {
              name: legal === root.value?.path ? rootLabel() : baseName(legal),
            }),
            invalid: false,
          }
        : { action: t('explorer.dragCannotMove'), invalid: true })
    : describeDrop(from, reorder, dest);
  if (dragGhost.value) {
    dragGhost.value.action = action;
    dragGhost.value.invalid = invalid;
  }
  setDragCursor(invalid ? 'invalid' : 'grab');
  placeGhost(e.clientX, e.clientY);
}

function teardownDrag() {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragUp);
  window.removeEventListener('pointercancel', onDragCancel);
  window.removeEventListener('keydown', onDragKey, true);
  window.removeEventListener('blur', onDragCancel);
  if (expandTimer) clearTimeout(expandTimer);
  expandTimer = null;
  expandArmedFor = '';
  pointerStart = null;
  dragActive = false;
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  setDragCursor(null);
  dragGhost.value = null;
  endDrag();
}

function onDragCancel() {
  teardownDrag();
}

function onDragUp() {
  const from = dragPath.value;
  const batch = [...dragPaths.value];
  const dest = dropTarget.value;
  const reorder = reorderTarget.value;
  const isDir = dragIsDir.value;
  const wasDrag = dragActive;
  teardownDrag();
  if (!wasDrag) return;
  // The click that follows this pointerup belongs to the drag, not to the row.
  suppressClick.value = true;
  if (batch.length > 1 && dest) void moveNodesBatch(batch, dest);
  else if (from && reorder) void applyReorder(from, reorder);
  else if (from && dest) void moveNode(from, dest, isDir);
}

interface RemotePathFreshnessResult {
  has_remote_updates: boolean;
  remote_removed_or_renamed: boolean;
  remote_renamed_to?: string | null;
  updated_files: string[];
  added_files: string[];
  message: string;
}

interface LocalUnsyncedCheckResult {
  has_unsynced: boolean;
  unsynced_files: string[];
  has_pending_push: boolean;
}

/**
 * #903 — Online pre-rename guard: when cloud sync is enabled and online,
 * block renaming a file/folder that has unsaved open tabs or unsynced local
 * edits underneath it, and prompt the user to save & sync first (so the
 * subsequent rename can use server-side WebDAV MOVE without re-uploading).
 * When offline (`navigator.onLine === false`), always allow local rename so
 * the user can work offline and let push apply MOVE + delta upload on reconnect.
 */
async function checkLocalUnsyncedBeforeRename(
  originalPath: string,
  isDir: boolean,
): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const guardBackends = resolveRenameGuardBackends(settings);
  if (guardBackends.backendKeys.length === 0) return true;

  const folder = resolveSyncTargetFolder(
    originalPath,
    workspace.currentFolder,
    settings.syncVaults,
    settings.syncOnlyRegisteredVaults,
  );
  if (!folder || isSafPath(folder) || isSafPath(originalPath)) return true;

  window.dispatchEvent(new Event('solomd:flush-content-sync'));
  const dirtyTabs = tabs.tabs.filter((t) => {
    const fp = t.textpackPath || t.filePath;
    if (!fp || !tabs.isDirty(t.id)) return false;
    return samePath(fp, originalPath) || (isDir && segmentsBelow(originalPath, fp) !== null);
  });

  const localCheck = await invoke<LocalUnsyncedCheckResult>('sync_check_local_unsynced_under_path', {
    workspace: folder,
    targetPath: originalPath,
    isDir,
    backends: guardBackends.backendKeys,
  }).catch(() => ({ has_unsynced: false, unsynced_files: [], has_pending_push: false }));

  if (dirtyTabs.length === 0 && !localCheck.has_unsynced) return true;

  const isZh = settings.language === 'zh';
  const lines: string[] = [];
  if (dirtyTabs.length > 0) {
    const names = dirtyTabs.slice(0, 6).map((t) => `• 冲突类型：本地未保存｜「${t.fileName}」`);
    lines.push(...names);
  }
  if (localCheck.unsynced_files.length > 0) {
    const names = localCheck.unsynced_files
      .slice(0, 6)
      .map((rel) => `• 冲突类型：本地未同步上传｜「${rel}」`);
    lines.push(...names);
  }
  const headline = isZh
    ? isDir
      ? '在线状态下，该文件夹内存在未保存或未同步上传的笔记，暂不可直接改名。先同步后再改名可直接走云端目录改名（免重复上传）。'
      : '在线状态下，该文件存在未保存或未同步上传的修改，暂不可直接改名。'
    : isDir
      ? 'This folder contains unsaved or unsynced notes while online. Sync first before renaming so cloud rename can skip re-uploading unchanged files.'
      : 'This file has unsaved or unsynced changes while online. Sync first before renaming.';
  const rawMessage = `${headline}\n${lines.join('\n')}`;
  const question =
    dirtyTabs.length > 0
      ? isZh
        ? '是否立即保存并同步上传？'
        : 'Save and sync changes to cloud now?'
      : isZh
        ? '是否立即同步上传到云端？'
        : 'Sync local changes to cloud now?';
  const okLabel =
    dirtyTabs.length > 0
      ? isZh
        ? '立即保存并同步'
        : 'Save & Sync Now'
      : isZh
        ? '立即同步上传'
        : 'Sync Now';
  const cancelLabel = isZh ? '取消改名' : 'Cancel Rename';
  const title = isZh ? '在线改名同步提示' : 'Sync Before Renaming';

  const guarded = await requestSyncConflictGuard({
    title,
    rawMessage,
    question,
    okLabel,
    cancelLabel,
    isZh,
    targetPath: originalPath,
  });
  const promptMsg = `${rawMessage}\n\n${question}`;
  const shouldSync =
    guarded !== null
      ? guarded
      : await tauriConfirm(promptMsg, {
          title,
          kind: 'warning',
          okLabel,
          cancelLabel,
        }).catch(() => window.confirm(promptMsg));

  if (shouldSync) {
    for (const tab of dirtyTabs) {
      await files.saveTab(tab, { silent: true }).catch(() => {});
    }
    window.dispatchEvent(
      new CustomEvent('solomd:trigger-sync-push', {
        detail: { workspace: folder, source: 'rename-guard' },
      }),
    );
    toasts.info(
      isZh
        ? '已触发立即同步上传，同步完成后即可直接改名（免重复上传）。'
        : 'Sync upload started. Once complete, rename again to use fast cloud rename.',
    );
  }
  return false;
}

/**
 * #786 / #787 — Pre-rename cloud freshness check: before renaming a file/folder,
 * check the cloud `manifest.json` to ensure no other device has newer updates or
 * an already-applied rename on this path. Returns `true` if safe to proceed,
 * `false` if blocked (keeping original filename/dir name intact and offering Pull).
 */
async function checkRemoteBeforeRename(originalPath: string, isDir: boolean): Promise<boolean> {
  // #903 — Offline mode allows local rename immediately without waiting on network timeout.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const folder = resolveSyncTargetFolder(
    originalPath,
    workspace.currentFolder,
    settings.syncVaults,
    settings.syncOnlyRegisteredVaults,
  );
  if (!folder || isSafPath(folder) || isSafPath(originalPath)) return true;

  const guard = resolveRenameGuardBackends(settings);
  const checks: Array<Promise<RemotePathFreshnessResult | null>> = [];
  if (guard.cloudApi) {
    checks.push(
      invoke<RemotePathFreshnessResult>('sync_check_remote_updates_for_path', {
        workspace: folder,
        targetPath: originalPath,
        isDir,
        backend: 'cloud_api',
        provider: settings.cloudApiProvider,
        accessToken: guard.effectiveApiToken,
        remotePath: settings.cloudApiRemotePath || '/SoloMD',
        autoWorkspaceSubdir: settings.cloudApiAutoSubdir,
      }).catch(() => null),
    );
  }
  if (guard.webdav) {
    checks.push(
      invoke<RemotePathFreshnessResult>('sync_check_remote_updates_for_path', {
        workspace: folder,
        targetPath: originalPath,
        isDir,
        backend: 'webdav',
        url: settings.webdavUrl,
        username: settings.webdavUsername,
        password: settings.webdavPassword,
        remotePath: settings.webdavRemotePath || '/SoloMD',
        autoWorkspaceSubdir: settings.webdavAutoSubdir,
      }).catch(() => null),
    );
  }
  if (guard.cloudVault) {
    checks.push(
      invoke<RemotePathFreshnessResult>('sync_check_remote_updates_for_path', {
        workspace: folder,
        targetPath: originalPath,
        isDir,
        backend: 'cloud_vault',
        vaultDir: settings.cloudVaultDir,
        autoWorkspaceSubdir: settings.cloudVaultAutoSubdir,
      }).catch(() => null),
    );
  }
  if (checks.length === 0) return true;

  const results = await Promise.all(checks);
  const blocked = results.find(
    (r) => r && (r.has_remote_updates || r.remote_removed_or_renamed),
  );
  if (!blocked) return true;

  const isZh = settings.language === 'zh';
  const detail =
    blocked.message ||
    (isDir
      ? isZh
        ? '云端本目录下已有其他设备的文件更新，无法直接改名！请先执行同步下载后再重命名。'
        : 'Another device updated files inside this folder on the cloud. Pull first before renaming.'
      : isZh
        ? '云端原文件已有其他设备的更新或已被更名，无法直接改名！请先执行同步下载后再重命名。'
        : 'Another device updated or renamed this file on the cloud. Pull first before renaming.');
  const question = isZh
    ? '是否立即从云端同步下载最新内容？'
    : 'Pull latest changes from cloud now?';
  const guarded = await requestSyncConflictGuard({
    title: isZh ? '多端同步改名保护' : 'Sync Rename Conflict Guard',
    rawMessage: detail,
    question,
    okLabel: isZh ? '立即同步下载' : 'Pull Now',
    cancelLabel: isZh ? '取消改名' : 'Cancel Rename',
    isZh,
    targetPath: originalPath,
  });
  const promptMsg = `${detail}\n\n${question}`;
  const shouldPull =
    guarded !== null
      ? guarded
      : await tauriConfirm(promptMsg, {
          title: isZh ? '多端同步改名保护' : 'Sync Rename Conflict Guard',
          kind: 'warning',
          okLabel: isZh ? '立即同步下载' : 'Pull Now',
          cancelLabel: isZh ? '取消改名' : 'Cancel Rename',
        }).catch(() => window.confirm(promptMsg));
  if (shouldPull) {
    window.dispatchEvent(new CustomEvent('solomd:trigger-sync-pull', { detail: { reason: '改名冲突提示后手工触发同步下载' } }));
  }
  return false;
}

let committingEdit = false;
async function commitEdit() {
  if (committingEdit) return;
  const e = editing.value;
  if (!e) return;
  const name = e.name.trim();
  if (!name) {
    editing.value = null;
    return;
  }
  committingEdit = true;
  editing.value = null;
  try {
    if (e.kind === 'new-file') {
      // Default to .md when the user didn't type an extension — we only
      // edit md/txt anyway, so this is the right bias.
      const finalName = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.md`;
      // #148 — SAF vault: create the file via ContentResolver and open its
      // content-URI, not a std::fs path.
      if (isSafPath(e.parent) && workspace.safTreeUri) {
        const { toSafPath } = await import('../lib/saf-fs');
        const newDocId = await safCreate(workspace.safTreeUri, fromSafPath(e.parent), finalName);
        scheduleRefresh();
        // #996 — Let the inline tree <input> fully unmount and release Android
        // WebView's InputConnection before opening the editor view; otherwise
        // rapid double-tap '+' can leave the editor unable to receive IME commits.
        if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
        await files.openPath(toSafPath(newDocId), { bypassNewWindow: true });
        return;
      }
      const target = joinPath(e.parent, finalName);
      // A pending delete on this exact path would fire later and take the new
      // file with it. Commit it now so the two never race.
      await pendingDeletes.flushUnder(target);
      await invoke('fs_create_file', { path: target, content: '' });
      scheduleRefresh();
      await files.openPath(target, { bypassNewWindow: true });
    } else if (e.kind === 'new-dir') {
      if (isSafPath(e.parent) && workspace.safTreeUri) {
        await safCreateDir(workspace.safTreeUri, fromSafPath(e.parent), name);
        scheduleRefresh();
        return;
      }
      await pendingDeletes.flushUnder(joinPath(e.parent, name));
      await invoke('fs_create_dir', { path: joinPath(e.parent, name) });
      scheduleRefresh();
    } else if (e.kind === 'rename' && e.original) {
      // #994 — Android SAF vault rename via DocumentsContract.renameDocument.
      if (isSafPath(e.original) && workspace.safTreeUri) {
        const { safRename, toSafPath } = await import('../lib/saf-fs');
        const newDocId = await safRename(workspace.safTreeUri, fromSafPath(e.original), name);
        const target = toSafPath(newDocId);
        if (target !== e.original) {
          if (selected.value) {
            selected.value = {
              ...selected.value,
              path: remapPathPrefix(selected.value.path, e.original, target),
            };
          }
          repointTabs(e.original, target, true);
          await refreshTreePreservingExpansion({ from: e.original, to: target });
          window.dispatchEvent(new CustomEvent('solomd:workspace-mutated', { detail: { path: target, source: e.isDir ? 'rename-dir' : 'rename-file' } }));
        }
        return;
      }
      const target = joinPath(e.parent, name);
      if (target === e.original) {
        return;
      }
      const kindZh = e.isDir ? '文件夹' : '文件';
      const fromDisp = rootRelative(e.original) || e.original;
      const toDisp = rootRelative(target) || target;
      appendLocalLog(`${kindZh}改名准备：${fromDisp} ➜ ${toDisp}`);
      // #903 — Online state: block rename when target has unsaved or unsynced edits and prompt to sync first.
      const localCleanToRename = await checkLocalUnsyncedBeforeRename(e.original, Boolean(e.isDir));
      if (!localCleanToRename) {
        appendLocalLog(`${kindZh}改名已取消（在线状态存在未保存或未同步文件）：${fromDisp} ➜ ${toDisp}`);
        return;
      }
      // #786 / #787 — Verify cloud has no unpulled edits/renames on this file or folder first
      const safeToRename = await checkRemoteBeforeRename(e.original, Boolean(e.isDir));
      if (!safeToRename) {
        appendLocalLog(`${kindZh}改名已取消（远端存在冲突）：${fromDisp} ➜ ${toDisp}`);
        return;
      }
      await pendingDeletes.flushUnder(target);
      const updated = await invoke<string[]>('fs_rename', {
        from: e.original,
        to: target,
        workspaceRoot: workspace.currentFolder ?? undefined,
        updateLinks: settings.autoUpdateLinksOnRename,
      });
      // #342 + #628 + #818 — a renamed child keeps its hand-placed position and any
      // descendant folder order keys move with it. When renaming a folder in manual
      // mode that didn't yet have an explicit entry in order.json, snapshot its
      // current child order so peer devices receive the exact same order on sync.
      const key = orderKey(e.parent);
      const oldFolderKey = orderKey(e.original);
      const newFolderKey = orderKey(target);
      const renamedNodeBefore = e.isDir ? findNode(e.original) : null;
      let orderChanged = false;
      const nextOrder: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(manualOrder.value)) {
        let nextKey = k;
        if (oldFolderKey && (k === oldFolderKey || k.startsWith(oldFolderKey + '/'))) {
          nextKey = newFolderKey + k.slice(oldFolderKey.length);
          orderChanged = true;
        }
        if (nextKey === key && v.includes(baseName(e.original))) {
          nextOrder[nextKey] = renameInOrder(v, baseName(e.original), name);
          orderChanged = true;
        } else {
          nextOrder[nextKey] = v;
        }
      }
      if (
        e.isDir &&
        newFolderKey &&
        !nextOrder[newFolderKey] &&
        renamedNodeBefore?.children?.length &&
        sortMode.value === 'manual'
      ) {
        nextOrder[newFolderKey] = renamedNodeBefore.children.map((c) => c.name);
        orderChanged = true;
      }
      if (orderChanged) {
        manualOrder.value = nextOrder;
        await saveManualOrder();
      }
      if (selected.value) {
        selected.value = {
          ...selected.value,
          path: remapPathPrefix(selected.value.path, e.original, target),
        };
      }
      // v4.3.5 + #571 + #628 — repoint open tabs (including notes inside a
      // renamed folder), refresh the tree immediately preserving expansion,
      // and reload clean workspace tabs whose inbound links changed.
      repointTabs(e.original, target, true);
      await refreshTreePreservingExpansion({ from: e.original, to: target });
      void refreshRewrittenTabs(updated, target);
      window.dispatchEvent(new CustomEvent('solomd:workspace-mutated', { detail: { path: target, source: e.isDir ? 'rename-dir' : 'rename-file' } }));
    }
  } catch (err) {
    toasts.error(String(err));
    // #628 — always reconcile tree with disk truth even if a post-rename step failed.
    scheduleRefresh();
  } finally {
    committingEdit = false;
  }
}

// ---------------------------------------------------------------------------
// #629 — Batch create markdown notes in a folder (one filename per line).
// ---------------------------------------------------------------------------
interface BatchCreateState {
  parent: string;
  text: string;
  busy: boolean;
  error: string;
}
const batchCreate = ref<BatchCreateState | null>(null);
const batchInputRef = ref<HTMLTextAreaElement | null>(null);

function openBatchCreate(parent: string) {
  closeCtx();
  batchCreate.value = { parent, text: '', busy: false, error: '' };
  void nextTick(() => {
    batchInputRef.value?.focus();
  });
}

function closeBatchCreate() {
  if (batchCreate.value?.busy) return;
  batchCreate.value = null;
}

const ILLEGAL_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

async function confirmBatchCreate() {
  const state = batchCreate.value;
  if (!state || state.busy) return;
  const rawLines = state.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length === 0) {
    state.error = t('explorer.batchNewFilesEmpty');
    toasts.warning(state.error);
    return;
  }

  const invalid = rawLines.find(
    (line) => line === '.' || line === '..' || ILLEGAL_FILENAME_RE.test(line),
  );
  if (invalid) {
    state.error = t('explorer.batchNewFilesInvalid', { name: invalid });
    toasts.warning(state.error);
    return;
  }

  const seen = new Set<string>();
  const filenames: string[] = [];
  for (const line of rawLines) {
    // Per #629: append `.md` whenever a line does not end with `.md`
    // (preserving numbered titles like `1.1 概述` → `1.1 概述.md`).
    const finalName = /\.md$/i.test(line) ? line : `${line}.md`;
    const dedupKey = finalName.toLowerCase();
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      filenames.push(finalName);
    }
  }

  state.busy = true;
  state.error = '';
  let created = 0;
  let skipped = 0;
  try {
    for (const finalName of filenames) {
      try {
        if (isSafPath(state.parent) && workspace.safTreeUri) {
          await safCreate(workspace.safTreeUri, fromSafPath(state.parent), finalName);
          created++;
        } else {
          const target = joinPath(state.parent, finalName);
          await pendingDeletes.flushUnder(target);
          await invoke('fs_create_file', { path: target, content: '' });
          created++;
        }
      } catch {
        skipped++;
      }
    }
    await expandForCreate(state.parent);
    await refreshTreePreservingExpansion();
    batchCreate.value = null;
    if (skipped === 0) {
      toasts.success(t('explorer.batchNewFilesDone', { count: created }));
    } else if (created > 0) {
      toasts.info(t('explorer.batchNewFilesPartial', { created, skipped }));
    } else {
      toasts.warning(t('explorer.batchNewFilesSkippedAll', { skipped }));
    }
  } finally {
    if (batchCreate.value) batchCreate.value.busy = false;
  }
}

function cancelEdit() {
  refocusAfterEdit = true;
  editing.value = null;
}

// ---------------------------------------------------------------------------
// #355 — F2 renames, Delete (⌘⌫ on macOS) deletes the selected row, the way
// Explorer / Finder / VS Code do. Tree-scoped on purpose: the listener is on
// the tree's own element, so the keys only mean "file" while keyboard focus
// is in the tree — in the editor, Delete keeps deleting text. That is also
// why these are not in the rebindable table (lib/keybindings.ts): every
// action there is dispatched from a window-level handler, whatever has focus.
// Both keys go through the very functions the context menu calls, so the
// confirmation dialog, the undo toast and the inline rename are the same.
// ---------------------------------------------------------------------------
const treeEl = ref<HTMLElement | null>(null);
const macKeys = usesCommandKey();
const renameKbd = 'F2';
const deleteKbd = computed(() => (macKeys ? '⌘⌫' : t('explorer.deleteKey')));

/** Put keyboard focus back on the tree, after the editor's own deferred
 *  focus has run.
 *  - 'fromEditor': a click opened a file and the editor took focus on open.
 *    Anything else that took it (a dialog, the palette) keeps it.
 *  - 'ifLost': the inline rename box went away under the caret (Enter /
 *    Escape) and focus fell to <body>. A blur-commit because the user clicked
 *    into the editor must leave the editor focused. */
function refocusTree(mode: 'fromEditor' | 'ifLost') {
  const run = () => {
    const el = treeEl.value;
    if (!el) return;
    const now = document.activeElement;
    const lost = !now || now === document.body;
    const editorGrab = !!now && !!now.closest('.cm-editor, .editor, textarea');
    if (lost || (mode === 'fromEditor' && editorGrab)) {
      el.focus({ preventScroll: true });
    }
  };
  // Timers, not requestAnimationFrame: rAF is paused while the window is in
  // the background, and the editor's focus lands in the same task as the
  // open (nextTick) or shortly after, when the editor mounts for a new tab.
  setTimeout(run, 0);
  if (mode === 'fromEditor') setTimeout(run, 150);
}

// Enter / Escape in the inline box: once the box is gone (the commit awaits
// the rename first), the keyboard is back in the tree rather than on <body>.
let refocusAfterEdit = false;
watch(editing, (e) => {
  if (!e) editingFallbackTop.value = false;
  if (e || !refocusAfterEdit) return;
  refocusAfterEdit = false;
  refocusTree('ifLost');
});

/** Move the keyboard into the active document's editor (either engine). */
function focusEditor() {
  const run = () => {
    const pane =
      document.querySelector('.pane-content .pane--editor:focus-within') ??
      document.querySelector('.pane--editor');
    const target = pane?.querySelector<HTMLElement>(
      '.cm-content, .plain-block--active textarea, .plain-editor',
    );
    target?.focus({ preventScroll: true });
  };
  // After the pending refocusTree() timers (0 / 150 ms) from the click.
  setTimeout(run, 200);
}

function isDeleteChord(e: KeyboardEvent): boolean {
  if (e.altKey || e.shiftKey) return false;
  if (e.key === 'Delete') return !e.ctrlKey && !e.metaKey;
  // Finder's Move to Trash. ⌘ only — Ctrl+Backspace is word-delete elsewhere.
  return macKeys && e.key === 'Backspace' && e.metaKey && !e.ctrlKey;
}

function onTreeKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  // #397 / #543 — When Quick Look is open, Space always closes it regardless of
  // which element inside the modal or tree currently holds focus.
  if (quickPreviewNode.value && e.key === ' ' && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    e.stopPropagation();
    closeQuickPreview();
    return;
  }
  const target = e.target as HTMLElement | null;
  // The inline rename box, the filter popover's inputs… type normally there.
  if (target?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
  if (editing.value || deleteModalOpen.value) return;
  // Enter on a file: open it (if the click hasn't already) and hand the
  // keyboard to the editor — the keyboard way out of the tree.
  if (e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    const sel = selected.value;
    if (sel && !sel.isDir) {
      e.preventDefault();
      e.stopPropagation();
      void (async () => {
        if ((tabs.activeTab?.textpackPath || tabs.activeTab?.filePath) !== sel.path) await files.openPath(sel.path, { fromTree: true });
        focusEditor();
      })();
    }
    return;
  }
  // #397 — Space on a selected file opens Quick Look preview (like macOS Finder).
  if (e.key === ' ' && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    const sel = selected.value;
    const node = sel && !sel.isDir ? findNode(sel.path) : null;
    if (node) {
      e.preventDefault();
      e.stopPropagation();
      void openQuickPreview(node);
    }
    return;
  }
  const isRename = e.key === 'F2' && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey;
  const isDelete = !isRename && isDeleteChord(e);
  if (!isRename && !isDelete) return;
  if (isDelete && multiSelected.value.size > 0) {
    const resolved = resolvePrunedMultiSelected();
    if (resolved.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      closeCtx();
      deleteTargets.value = resolved;
      return;
    }
  }
  const sel = selected.value;
  const node = sel ? findNode(sel.path) : null;
  if (!node) return;
  e.preventDefault();
  e.stopPropagation();
  if (isRename) void startRename(node);
  else deleteNode(node);
}

// #397 — Quick Look modal preview for files in the FileTree.
const quickPreviewNode = ref<{
  path: string;
  name: string;
  kind: 'markdown' | 'text' | 'image';
  html?: string;
  text?: string;
  imageSrc?: string;
} | null>(null);

async function openQuickPreview(node: Node) {
  closeCtx();
  if (node.is_dir) return;
  const ext = (node.name.split('.').pop() || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext)) {
    quickPreviewNode.value = {
      path: node.path,
      name: node.name,
      kind: 'image',
      imageSrc: resolveImageSrc(node.path, null, node.path),
    };
    return;
  }
  try {
    const raw =
      isSafPath(node.path) && workspace.safTreeUri
        ? (await safRead(workspace.safTreeUri, fromSafPath(node.path))).content
        : (await invoke<{ content: string }>('read_file', { path: node.path })).content;
    if (['md', 'markdown', 'mdx'].includes(ext)) {
      const rendered = renderMarkdown(raw.slice(0, 60000));
      quickPreviewNode.value = {
        path: node.path,
        name: node.name,
        kind: 'markdown',
        html: rewriteImageUrls(rendered, null, node.path),
      };
    } else {
      quickPreviewNode.value = {
        path: node.path,
        name: node.name,
        kind: 'text',
        text: raw.slice(0, 20000),
      };
    }
  } catch (err) {
    toasts.error(String(err));
  }
}

function closeQuickPreview() {
  if (!quickPreviewNode.value) return;
  quickPreviewNode.value = null;
  void nextTick(() => {
    treeEl.value?.focus({ preventScroll: true });
  });
}

async function openQuickPreviewInEditor() {
  const item = quickPreviewNode.value;
  quickPreviewNode.value = null;
  if (!item) return;
  await files.openPath(item.path, { fromTree: true });
  focusEditor();
}

// CJK / IME guard for the rename / new-file inline input. Mirrors the pattern
// used by AgentPanel.vue::onKeydown — while the user is mid-composition (e.g.
// typing pinyin and pressing Enter to commit an IME candidate), `isComposing`
// is true (or `keyCode === 229` on older engines) and the Enter belongs to
// the IME, not to us. Treating it as "commit" would rename/create the file
// before the candidate is inserted.
function onRenameKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    refocusAfterEdit = true;
    e.preventDefault();
    void commitEdit();
  }
}

// ---------------------------------------------------------------------------
// Delete — confirmed in the app, then held briefly so the toast can take it
// back.
//
// The confirmation used to be `window.confirm`, i.e. the webview's own dialog:
// unstyled next to everything else, suppressed outright on some platforms, and
// English-only. A mis-aimed right-click → Delete was also one keystroke away
// from losing a folder, so the confirmation has to be something the user
// really sees. It is a real dialog now (DsModal, which handles Escape, focus
// and the backdrop), with the file/folder wording and the trash-vs-permanent
// note coming from the locale files.
// ---------------------------------------------------------------------------
// #806 — Support deleting either a single node or all multi-selected files/folders at once.
const deleteTargets = ref<Node[]>([]);
const deleteTarget = computed<Node | null>(() => (deleteTargets.value.length === 1 ? deleteTargets.value[0] : null));
const deleteModalOpen = computed(() => deleteTargets.value.length > 0);
const deleteBatchSummary = computed(() => {
  const list = deleteTargets.value;
  const files = list.filter((n) => !n.is_dir).length;
  const dirs = list.filter((n) => n.is_dir).length;
  return { total: list.length, files, dirs, preview: list.slice(0, 6) };
});

function resolvePrunedMultiSelected(): Node[] {
  if (multiSelected.value.size === 0) return [];
  const pruned = pruneNestedPaths(Array.from(multiSelected.value));
  return pruned
    .filter((p) => !root.value || !samePath(p, root.value.path))
    .map((p) => findNode(p))
    .filter((n): n is Node => !!n);
}

const multiSelectedDeleteCount = computed(() => resolvePrunedMultiSelected().length);

function deleteNode(node: Node) {
  closeCtx();
  if (multiSelected.value.size > 1 && multiSelected.value.has(node.path)) {
    const resolved = resolvePrunedMultiSelected();
    if (resolved.length > 0) {
      deleteTargets.value = resolved;
      return;
    }
  }
  if (root.value && samePath(node.path, root.value.path)) return;
  deleteTargets.value = [node];
}

async function confirmDelete() {
  const targets = deleteTargets.value;
  deleteTargets.value = [];
  if (targets.length === 0) return;

  multiSelected.value = new Set();

  const deleteSinglePath = async (node: Node): Promise<boolean> => {
    const path = node.path;
    const isDir = !!node.is_dir;
    try {
      if (isSafPath(path) && workspace.safTreeUri) {
        const { safDelete } = await import('../lib/saf-fs');
        await safDelete(workspace.safTreeUri, fromSafPath(path));
      } else {
        await invoke('fs_delete', { path });
      }
      // Close open tabs whose backing file was deleted so auto-save / blur
      // can never silently recreate a deleted daily note or blank document.
      const toClose = tabs.tabs.filter((tb) => {
        const backing = tb.textpackPath || tb.filePath;
        return (
          backing &&
          (samePath(backing, path) || (isDir && segmentsBelow(path, backing) !== null))
        );
      });
      for (const tb of toClose) {
        tabs.closeTab(tb.id);
      }
      return true;
    } catch (e) {
      toasts.error(t('toast.deleteFailed', { error: String(e) }));
      return false;
    }
  };

  for (const node of targets) {
    if (
      editing.value &&
      (samePath(editing.value.parent, node.path) ||
        (node.is_dir && segmentsBelow(node.path, editing.value.parent) !== null))
    ) {
      editing.value = null;
    }
  }

  if (targets.length === 1) {
    const node = targets[0];
    const path = node.path;
    const name = node.name;
    const isDir = !!node.is_dir;
    await pendingDeletes.schedule({
      path,
      name,
      isDir,
      delayMs: UNDO_WINDOW_MS,
      commit: async () => {
        const ok = await deleteSinglePath(node);
        if (ok) {
          window.dispatchEvent(new CustomEvent('solomd:workspace-mutated', { detail: { path, source: node.is_dir ? 'delete-dir' : 'delete-file' } }));
        }
        scheduleRefresh();
      },
    });
    scheduleRefresh();
    toasts.push(t('explorer.deleted', { name }), 'success', UNDO_WINDOW_MS, () => {
      if (!pendingDeletes.undo(path)) return;
      scheduleRefresh();
      toasts.info(t('explorer.deleteUndone', { name }));
    }, { actionLabel: t('explorer.undo') });
    return;
  }

  // #806 — Batch delete: schedule every selected item under a unified undo window
  // and emit a single `solomd:workspace-mutated` once the batch commits (or on partial undo).
  let remaining = targets.length;
  const committedPaths: string[] = [];
  let mutatedDispatched = false;
  const emitBatchMutatedOnce = () => {
    if (mutatedDispatched || committedPaths.length === 0) return;
    mutatedDispatched = true;
    window.dispatchEvent(
      new CustomEvent('solomd:workspace-mutated', { detail: { path: committedPaths[0], source: 'delete-batch' } }),
    );
  };
  for (const node of targets) {
    await pendingDeletes.schedule({
      path: node.path,
      name: node.name,
      isDir: !!node.is_dir,
      delayMs: UNDO_WINDOW_MS,
      commit: async () => {
        const ok = await deleteSinglePath(node);
        if (ok) committedPaths.push(node.path);
        remaining -= 1;
        if (remaining <= 0) {
          emitBatchMutatedOnce();
          scheduleRefresh();
        }
      },
    });
  }
  scheduleRefresh();
  const count = targets.length;
  const deletedMsg =
    settings.language === 'zh' ? `已删除 ${count} 个项目` : `Deleted ${count} items`;
  toasts.push(deletedMsg, 'success', UNDO_WINDOW_MS, () => {
    let restored = 0;
    for (const node of targets) {
      if (pendingDeletes.undo(node.path)) {
        restored += 1;
        remaining -= 1;
      }
    }
    if (committedPaths.length > 0) {
      emitBatchMutatedOnce();
    }
    if (restored === 0) return;
    scheduleRefresh();
    const undoneMsg =
      settings.language === 'zh' ? `已撤销删除 ${restored} 个项目` : `Restored ${restored} items`;
    toasts.info(undoneMsg);
  }, { actionLabel: t('explorer.undo') });
}

async function revealNode(node: Node) {
  closeCtx();
  try {
    await revealInFileManager(node.path);
  } catch (e) {
    toasts.error(`${e}`);
  }
}

// v4.3.5 — workspace switcher dropdown state.
const switcherOpen = ref(false);

/** Recent folders rendered into the dropdown. Splits each path into the
 *  basename (display) and the parent dir (subtitle), so two folders named
 *  `notes/` from different drives are distinguishable. The current folder
 *  always appears at the top, even if it isn't yet in `recentFolders` —
 *  defends against the (rare) case where session restore set
 *  `currentFolder` without going through `setFolder`. */
const switcherList = computed(() => {
  const seen = new Set<string>();
  const out: Array<{ path: string; name: string; parent: string }> = [];
  const push = (p: string) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    const parts = p.split(/[\\/]/).filter(Boolean);
    const name = parts.length > 0 ? parts[parts.length - 1] : p;
    const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    out.push({ path: p, name, parent });
  };
  if (workspace.currentFolder) push(workspace.currentFolder);
  for (const p of workspace.recentFolders) push(p);
  return out;
});

function toggleSwitcher(ev?: Event) {
  switcherOpen.value = !switcherOpen.value;
  sortOpen.value = false;
  filterOpen.value = false;
  if (switcherOpen.value) anchorPop(ev, true);
}
function closeSwitcher() {
  switcherOpen.value = false;
}
async function pickRecentFolder(path: string) {
  closeSwitcher();
  if (path === workspace.currentFolder) return;
  workspace.setFolder(path);
}
async function openFolderAndClose() {
  closeSwitcher();
  await files.openFolder();
}
/** #118 — close the current workspace folder (return to the no-folder state).
 *  `setFolder(null)` is already a supported "closed workspace" state; this just
 *  exposes it, since previously a folder once opened could never be closed. */
function closeFolder() {
  closeSwitcher();
  workspace.setFolder(null);
}

// Close the context menu on any outside click / right-click / escape (#741).
function onWindowClick() {
  filterOpen.value = false;
  sortOpen.value = false;
  if (switcherOpen.value) closeSwitcher();
  if (!ctx.value) return;
  // The click that ends the long-press which opened the menu.
  if (Date.now() - ctxOpenedAt < 700) return;
  closeCtx();
}
function onWindowPointerDown(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (target?.closest('.ftree__menu')) return;
  if (ctx.value && Date.now() - ctxOpenedAt >= 700) closeCtx();
  if (switcherOpen.value && !target?.closest('.ftree__ws')) closeSwitcher();
  if (filterOpen.value && !target?.closest('.ftree__tool')) filterOpen.value = false;
  if (sortOpen.value && !target?.closest('.ftree__tool')) sortOpen.value = false;
}
function onGlobalCloseMenus(e: Event) {
  const except = (e as CustomEvent<{ except?: string }>).detail?.except;
  if (except !== 'filetree-ctx') {
    closeCtx();
    if (switcherOpen.value) closeSwitcher();
    filterOpen.value = false;
    sortOpen.value = false;
  }
}
/**
 * #796 — Resolve a single-letter mnemonic key while the FileTree context menu is open.
 * Uses `e.key` when ASCII and falls back to `e.code` (`KeyE` -> `E`) so Windows Chinese IME
 * active state never blocks pressing `E` / `C` / `N` / `R` / `D` in the open context menu.
 */
function resolveCtxAccessKey(e: KeyboardEvent): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === ' ') return 'SPACE';
  if (e.key === 'F2') return 'R';
  if (e.key === 'Delete') return 'D';
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toUpperCase();
  if (/^Key([A-Z])$/.test(e.code)) return e.code.slice(3);
  return null;
}

function onWindowKeyCapture(e: KeyboardEvent) {
  // #813 — While the FileTree delete confirmation modal is open, Space or Enter
  // confirms deletion immediately (supporting rapid keyboard-driven file cleanup),
  // while Esc cancels and explicit focus on Cancel / Close (×) still cancels.
  if (deleteModalOpen.value) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const isConfirmKey =
      e.key === 'Enter' ||
      e.key === ' ' ||
      e.code === 'Space' ||
      e.code === 'NumpadEnter';
    if (!isConfirmKey) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest('[data-delete-cancel], .ds-modal__close')) return;
    e.preventDefault();
    e.stopPropagation();
    void confirmDelete();
    return;
  }
  if (!ctx.value || isMobile()) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeCtx();
    return;
  }
  const key = resolveCtxAccessKey(e);
  if (!key) return;
  const btn = ctxEl.value?.querySelector<HTMLButtonElement>(
    `button.ftree__ctx-item[data-accesskey="${key}"]`,
  );
  if (!btn || btn.disabled) return;
  e.preventDefault();
  e.stopPropagation();
  btn.click();
}

function onWindowKey(e: KeyboardEvent) {
  if (
    !e.defaultPrevented &&
    quickPreviewNode.value &&
    e.key === ' ' &&
    !e.altKey &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.isComposing &&
    e.keyCode !== 229
  ) {
    e.preventDefault();
    e.stopPropagation();
    closeQuickPreview();
    return;
  }
  if (e.key === 'Escape') {
    closeCtx();
    closeSwitcher();
    filterOpen.value = false;
    sortOpen.value = false;
    multiSelected.value = new Set();
    if (editing.value) editing.value = null;
  }
}
const sectionEl = ref<HTMLElement | null>(null);
const sectionStuck = ref(false);
let scrollHostEl: HTMLElement | null = null;

function updateSectionStuck() {
  if (!props.embedded || !scrollHostEl || !sectionEl.value) {
    sectionStuck.value = false;
    return;
  }
  if (scrollHostEl.scrollTop <= 0) {
    sectionStuck.value = false;
    return;
  }
  const hostRect = scrollHostEl.getBoundingClientRect();
  const secRect = sectionEl.value.getBoundingClientRect();
  sectionStuck.value = secRect.top <= hostRect.top + 1;
}

onMounted(() => {
  window.addEventListener('click', onWindowClick);
  window.addEventListener('mousedown', onWindowPointerDown, true);
  window.addEventListener('contextmenu', onWindowPointerDown, true);
  window.addEventListener('solomd:close-menus', onGlobalCloseMenus);
  window.addEventListener('keydown', onWindowKeyCapture, true);
  window.addEventListener('keydown', onWindowKey);
  window.addEventListener('solomd:android-storage-resume', onAndroidStorageResume);
  document.addEventListener('visibilitychange', onAndroidStorageResume);
  if (props.embedded) {
    scrollHostEl = treeEl.value?.closest('.sb__scroll') as HTMLElement | null;
    if (scrollHostEl) {
      scrollHostEl.addEventListener('scroll', updateSectionStuck, { passive: true });
      updateSectionStuck();
    }
  }
  void checkAndroidAllFilesAccess(false);
});
watch(
  () => workspace.currentFolder,
  () => {
    void checkAndroidAllFilesAccess(false);
    void nextTick(updateSectionStuck);
  },
);
onBeforeUnmount(() => {
  stopInlineEditReveal();
  cancelLongPress();
  window.removeEventListener('click', onWindowClick);
  window.removeEventListener('mousedown', onWindowPointerDown, true);
  window.removeEventListener('contextmenu', onWindowPointerDown, true);
  window.removeEventListener('solomd:close-menus', onGlobalCloseMenus);
  window.removeEventListener('keydown', onWindowKeyCapture, true);
  window.removeEventListener('keydown', onWindowKey);
  window.removeEventListener('solomd:android-storage-resume', onAndroidStorageResume);
  document.removeEventListener('visibilitychange', onAndroidStorageResume);
  if (scrollHostEl) {
    scrollHostEl.removeEventListener('scroll', updateSectionStuck);
    scrollHostEl = null;
  }
  // A tree unmounted mid-drag (workspace switch, sidebar hidden) must not
  // leave the ghost, the cursor override or the window listeners behind.
  if (pointerStart || dragActive) teardownDrag();
});
</script>

<template>
  <aside
    ref="treeEl"
    class="ftree"
    tabindex="-1"
    @keydown="onTreeKey"
    @click="onTreeBlankClick"
    :class="{ 'ftree--fullnames': settings.explorerFullNames, 'ftree--embedded': props.embedded, 'ftree--editing': !!editing }"
    :style="props.embedded ? undefined : { '--file-tree-width': settings.fileTreeWidth + 'px' }"
    @contextmenu.prevent="openCtx($event, null)"
  >
    <div v-if="!root" class="ftree__empty">
      <button class="ftree__open-btn" @click="files.openFolder">{{ t('explorer.openFolder') }}</button>
    </div>
    <div v-else ref="treeBody" class="ftree__body">
      <!-- 5.0 section row (spec §4). The label doubles as the workspace
           switcher; the icon buttons on the right appear on hover, and stay
           visible while their popover is open or their state is non-default
           (a persisted sort / filter must never be invisible). It is also the
           "vault root" drop target and right-click target, as the old root
           pill was. -->
      <div
        ref="sectionEl"
        class="ftree__section"
        :class="{
          'ftree__section--active': switcherOpen || sortOpen || filterOpen,
          'ftree__section--drop': dropTarget === root.path,
          'ftree__section--stuck': props.embedded && sectionStuck,
        }"
        @contextmenu.prevent.stop="openCtx($event, root)"
      >
        <button
          class="ftree__ws"
          :class="{ 'ftree__ws--open': switcherOpen }"
          type="button"
          aria-haspopup="menu"
          :aria-expanded="switcherOpen"
          :title="(t('explorer.switchWorkspace') || 'Switch workspace') + ' · ' + root.path"
          @click.stop="toggleSwitcher($event)"
        >
          <span class="ftree__section-label">{{ t('sidebar.folders') }}</span>
          <span class="ftree__ws-name">{{ rootDisplayName }}</span>
          <Icon name="chevron-down" :size="12" class="ftree__ws-caret" />
        </button>
        <div class="ftree__tools">
          <button
            class="ftree__tool"
            type="button"
            :title="t('explorer.newFile') || 'New file'"
            :aria-label="t('explorer.newFile') || 'New file'"
            @click.stop="startNewFile(newEntryParent())"
          >
            <Icon name="plus" :size="16" />
          </button>
          <button
            class="ftree__tool"
            type="button"
            :class="{ 'ftree__tool--on': sortMode !== 'name-asc', 'ftree__tool--open': sortOpen }"
            :title="(t('explorer.sortBy') || 'Sort') + ' · ' + sortLabel(sortMode)"
            :aria-label="t('explorer.sortBy') || 'Sort'"
            aria-haspopup="menu"
            :aria-expanded="sortOpen"
            @click.stop="toggleSortMenu($event)"
          >
            <Icon name="sort" :size="16" />
          </button>
          <button
            v-if="localVault"
            class="ftree__tool"
            type="button"
            :class="{
              'ftree__tool--on': extFilter.length > 0 || settings.explorerShowHidden,
              'ftree__tool--open': filterOpen,
            }"
            :title="t('explorer.filterByType') || 'Filter by file type'"
            :aria-label="t('explorer.filterByType') || 'Filter by file type'"
            aria-haspopup="menu"
            :aria-expanded="filterOpen"
            @click.stop="openFilter($event)"
          >
            <Icon name="filter" :size="16" />
          </button>
          <button
            class="ftree__tool"
            type="button"
            :title="t('explorer.refresh') || 'Refresh'"
            :aria-label="t('explorer.refresh') || 'Refresh'"
            @click.stop="scheduleRefresh"
          >
            <Icon name="refresh" :size="16" />
          </button>
        </div>
      </div>

      <div v-if="needsAllFilesAccess" class="ftree__storage-perm">
        <div class="ftree__storage-perm-text">
          {{
            settings.language === 'zh'
              ? '部分安卓系统（如 ColorOS）会隐藏同步工具写入的 .md 文件，请开启所有文件访问权限以完整显示笔记。'
              : 'Android Scoped Storage may hide synced .md files in this folder. Grant All Files Access to view all notes.'
          }}
        </div>
        <button
          type="button"
          class="ftree__storage-perm-btn"
          @click.stop="grantAndroidAllFilesAccess"
        >
          {{ settings.language === 'zh' ? '开启所有文件访问权限' : 'Grant All Files Access' }}
        </button>
      </div>

      <!-- Popovers: one menu style (spec §6), fixed-positioned under the
           button that opened them. -->
      <div
        v-if="switcherOpen"
        class="ftree__menu ftree__menu--switcher"
        role="menu"
        :style="{ left: popPos.x + 'px', top: popPos.y + 'px' }"
        @click.stop
      >
        <div class="ftree__menu-label">{{ t('explorer.recentFolders') }}</div>
        <button
          v-for="folder in switcherList"
          :key="folder.path"
          class="ftree__menu-item ftree__menu-item--two"
          :class="{ 'ftree__menu-item--active': folder.path === root.path }"
          role="menuitemradio"
          :aria-checked="folder.path === root.path"
          :title="folder.path"
          @click="pickRecentFolder(folder.path)"
        >
          <span class="ftree__menu-check">{{ folder.path === root.path ? '✓' : '' }}</span>
          <span class="ftree__menu-text">
            <span class="ftree__switcher-name">{{ folder.name }}</span>
            <span class="ftree__switcher-path">{{ folder.parent }}</span>
          </span>
        </button>
        <div v-if="switcherList.length === 0" class="ftree__menu-empty">
          {{ t('explorer.noRecentFolders') }}
        </div>
        <div class="ftree__menu-sep"></div>
        <button class="ftree__menu-item" role="menuitem" @click="openFolderAndClose">
          <span class="ftree__menu-check"></span>
          <span class="ftree__menu-name">{{ t('explorer.openFolder') }}</span>
        </button>
        <button
          v-if="workspace.currentFolder"
          class="ftree__menu-item"
          role="menuitem"
          @click="closeFolder"
        >
          <span class="ftree__menu-check"></span>
          <span class="ftree__menu-name">{{ t('explorer.closeFolder') }}</span>
        </button>
        <button
          v-if="workspace.recentFolders.length > 0"
          class="ftree__menu-item"
          role="menuitem"
          @click="workspace.clearRecentFolders(); closeSwitcher()"
        >
          <span class="ftree__menu-check"></span>
          <span class="ftree__menu-name">{{ t('explorer.clearRecentFolders') || '清除最近文件夹记录' }}</span>
        </button>
      </div>
      <div
        v-if="sortOpen"
        class="ftree__menu"
        role="menu"
        :style="{ left: popPos.x + 'px', top: popPos.y + 'px' }"
        @click.stop
      >
        <div class="ftree__menu-label">{{ t('explorer.sortBy') || 'Sort' }}</div>
        <button
          v-for="m in TREE_SORT_MODES"
          :key="m"
          class="ftree__menu-item"
          :class="{ 'ftree__menu-item--active': sortMode === m }"
          role="menuitemradio"
          :aria-checked="sortMode === m"
          :disabled="m === 'manual' && !localVault"
          @click="setSortMode(m)"
        >
          <span class="ftree__menu-check">{{ sortMode === m ? '✓' : '' }}</span>
          <span class="ftree__menu-name">{{ sortLabel(m) }}</span>
        </button>
        <div v-if="sortMode === 'manual'" class="ftree__menu-empty">
          {{ t('explorer.sortManualHint') }}
        </div>
      </div>
      <div
        v-if="filterOpen"
        class="ftree__menu ftree__menu--scroll"
        role="menu"
        :style="{ left: popPos.x + 'px', top: popPos.y + 'px' }"
        @click.stop
      >
        <div class="ftree__menu-label">{{ t('explorer.filterByType') || 'Filter by file type' }}</div>
        <button
          class="ftree__menu-item"
          :class="{ 'ftree__menu-item--active': extFilter.length === 0 }"
          role="menuitemcheckbox"
          :aria-checked="extFilter.length === 0"
          @click="settings.clearExplorerExtFilter()"
        >
          <span class="ftree__menu-check">{{ extFilter.length === 0 ? '✓' : '' }}</span>
          <span class="ftree__menu-name">{{ t('explorer.filterAll') || 'All files' }}</span>
        </button>
        <div class="ftree__menu-sep"></div>
        <button
          v-for="e in extList"
          :key="e.ext || '__noext__'"
          class="ftree__menu-item"
          :class="{ 'ftree__menu-item--active': extFilter.includes(e.ext) }"
          role="menuitemcheckbox"
          :aria-checked="extFilter.includes(e.ext)"
          @click="settings.toggleExplorerExt(e.ext)"
        >
          <span class="ftree__menu-check">{{ extFilter.includes(e.ext) ? '✓' : '' }}</span>
          <span class="ftree__menu-name">{{ extLabel(e.ext) }}</span>
          <span class="ftree__menu-count">{{ e.count }}</span>
        </button>
        <div v-if="extList.length === 0" class="ftree__menu-empty">
          {{ t('explorer.filterNoTypes') || 'Nothing to filter yet.' }}
        </div>
        <div class="ftree__menu-sep"></div>
        <button
          class="ftree__menu-item"
          :class="{ 'ftree__menu-item--active': settings.explorerShowHidden }"
          role="menuitemcheckbox"
          :aria-checked="settings.explorerShowHidden"
          @click="settings.toggleExplorerShowHidden()"
        >
          <span class="ftree__menu-check">{{ settings.explorerShowHidden ? '✓' : '' }}</span>
          <span class="ftree__menu-name">{{ t('settings.explorerShowHidden') }}</span>
        </button>
      </div>

      <!-- The folder itself is gone (moved in Finder, deleted, drive
           unmounted). Saying so beats an empty tree under its own name,
           which reads as "my notes are gone". -->
      <div v-if="rootMissing" class="ftree__missing">
        <p class="ftree__missing-title">{{ t('explorer.folderMissing') }}</p>
        <p class="ftree__missing-path">{{ root.path }}</p>
        <p v-if="rootError" class="ftree__missing-path">{{ rootError }}</p>
        <div class="ftree__missing-actions">
          <button class="ftree__open-btn" @click="files.openFolder">
            {{ t('explorer.folderMissingLocate') }}
          </button>
          <button class="ftree__missing-secondary" @click="workspace.setFolder(null)">
            {{ t('explorer.closeFolder') }}
          </button>
        </div>
      </div>

      <!-- Inline new/rename input. Normally drawn in the tree itself (#321,
           see renderEditRow); here only when a filter hides its target. -->
      <div v-if="editing && !editInTree" class="ftree__edit">
        <span class="ftree__icon"><Icon :name="editing.kind === 'new-dir' ? 'folder-sm' : 'file'" :size="16" /></span>
        <input
          ref="editInput"
          v-model="editing.name"
          class="ftree__edit-input"
          spellcheck="false"
          @keydown="onRenameKey"
          @keydown.escape.prevent="cancelEdit"
          @blur="commitEdit"
        />
      </div>

      <!-- v2.4 / v4.6 F6: Inbox row — standalone tree only. Inside the 5.0
           sidebar the Inbox lives in the nav rows above (Sidebar.vue), which
           also carries the inbox-only filter toggle. -->
      <div
        v-if="settings.inboxWorkflowEnabled && !props.embedded"
        class="ftree__inbox"
        :class="{ 'ftree__inbox--active': showInboxOnly }"
      >
        <button
          class="ftree__inbox-toggle"
          :title="showInboxOnly ? t('inbox.filterOff') : t('inbox.filterOn')"
          @click="inbox.toggleFilter()"
        >
          <Icon :name="showInboxOnly ? 'chevron-down' : 'chevron-right'" :size="12" />
        </button>
        <button
          class="ftree__inbox-open"
          :title="t('inbox.openView')"
          @click="inboxView.openInbox()"
        >
          <span class="ftree__name">{{ t('inbox.heading') }}</span>
        </button>
        <span class="ftree__badge" v-if="inbox.inboxCount.value > 0">
          {{ inbox.inboxCount.value }}
        </span>
      </div>

      <!-- The inbox-only filter hides files too: same rule as below. -->
      <div v-if="showInboxOnly" class="ftree__filter-banner">
        <span class="ftree__filter-banner-text">{{ t('sidebar.inboxFilterActive') }}</span>
        <button class="ftree__filter-banner-clear" @click="inbox.setFilter(false)">
          {{ t('explorer.filterClear') || 'Clear' }}
        </button>
      </div>

      <!-- A persisted filter that hides files must never be invisible. -->
      <div v-if="extFilter.length" class="ftree__filter-banner">
        <span class="ftree__filter-banner-text">
          {{ t('explorer.filterActive', { types: filterLabel }) }}
        </span>
        <button class="ftree__filter-banner-clear" @click="settings.clearExplorerExtFilter()">
          {{ t('explorer.filterClear') || 'Clear' }}
        </button>
      </div>

      <div v-if="root.loading" class="ftree__loading">
        <span class="ftree__spinner" aria-hidden="true"></span>
        <span>{{ t('explorer.loading') }}</span>
      </div>
      <ul v-else class="ftree__list" :class="{ 'ftree__list--drop': dropTarget === root.path }">
        <FileTreeNode
          v-for="child in root.children"
          :key="child.path"
          :node="child"
          :depth="0"
          :selected-path="selected?.path ?? ''"
          :selected-paths="multiSelected"
          :inbox-only="showInboxOnly"
          :inbox-paths="inbox.inboxPaths.value"
          :ext-filter="extFilter"
          :filter-dirs="filterDirs"
          @toggle="toggle"
          @contextmenu="openCtx"
          @press="onNodePress"
        />
        <EditRowAtRoot
          v-if="editInTree && editing && editing.kind !== 'rename' && editing.parent === root.path"
        />
        <li v-if="root.truncated" class="ftree__truncated" :title="t('explorer.truncatedHint')">
          {{ t('explorer.truncated') }}
        </li>
      </ul>
    </div>

    <!-- Context menu — absolute-positioned floating div. Items vary by
         whether the click landed on a file, a folder, or empty area. -->
    <div
      v-if="ctx"
      ref="ctxEl"
      class="ftree__menu ftree__ctx"
      role="menu"
      tabindex="-1"
      :style="{ left: ctx.x + 'px', top: ctx.y + 'px' }"
      @click.stop
    >
      <template v-if="!ctx.node || ctx.node.is_dir">
        <button class="ftree__ctx-item" data-accesskey="N" @click="startNewFile(ctx.node ? ctx.node.path : (root?.path ?? ''))">
          <span>{{ t('explorer.newFile') || 'New File' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>N</u>)</span></span>
        </button>
        <button class="ftree__ctx-item" data-accesskey="B" @click="openBatchCreate(ctx.node ? ctx.node.path : (root?.path ?? ''))">
          <span>{{ t('explorer.batchNewFiles') || 'Batch New Files...' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>B</u>)</span></span>
        </button>
        <button class="ftree__ctx-item" data-accesskey="F" @click="startNewFolder(ctx.node ? ctx.node.path : (root?.path ?? ''))">
          <span>{{ t('explorer.newFolder') || 'New Folder' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>F</u>)</span></span>
        </button>
      </template>
      <template v-if="(!ctx.node && root) || (ctx.node && ctx.node.is_dir)">
        <div class="ftree__ctx-sep"></div>
        <button class="ftree__ctx-item" data-accesskey="E" @click="expandSubtree(ctx.node)">
          <span>{{ t('explorer.expandSubtree') || '展开全部子目录' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>E</u>)</span></span>
        </button>
        <button class="ftree__ctx-item" data-accesskey="C" @click="collapseSubtree(ctx.node)">
          <span>{{ t('explorer.collapseSubtree') || '折叠全部子目录' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>C</u>)</span></span>
        </button>
        <div
          class="ftree__ctx-subwrap"
          @mouseenter="openCtxSortSubmenu($event)"
          @mouseleave="ctxSortOpen = false"
        >
          <button
            class="ftree__ctx-item ftree__ctx-item--kbd"
            data-accesskey="S"
            type="button"
            :aria-expanded="ctxSortOpen"
            @click.stop="ctxSortOpen ? (ctxSortOpen = false) : openCtxSortSubmenu($event)"
          >
            <span>{{ settings.language?.startsWith('zh') ? '排序' : (t('explorer.sortBy') || 'Sort') }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>S</u>)</span></span>
            <span class="ftree__ctx-arrow">▸</span>
          </button>
          <div
            v-if="ctxSortOpen"
            class="ftree__menu ftree__ctx-submenu"
            :class="{ 'ftree__ctx-submenu--left': ctxSortFlipLeft }"
            role="menu"
          >
            <button
              v-for="m in ONE_SHOT_SORT_MODES"
              :key="m"
              type="button"
              class="ftree__ctx-item"
              @click="sortFolderDirectChildrenOnce(ctx.node, m)"
            >
              <span>{{ sortLabel(m) }}</span>
            </button>
          </div>
        </div>
      </template>
      <!-- Only between the "new file / folder" section (folders) and the rest:
           on a file the menu would otherwise open with an empty divider. -->
      <div v-if="ctx.node && ctx.node.is_dir" class="ftree__ctx-sep"></div>
      <button
        v-if="ctx.node && !ctx.node.is_dir"
        class="ftree__ctx-item ftree__ctx-item--kbd"
        data-accesskey="SPACE"
        aria-keyshortcuts="Space"
        @click="openQuickPreview(ctx.node)"
      >
        <span>{{ settings.language?.startsWith('zh') ? '快速预览' : 'Quick Look' }}</span>
        <kbd v-if="!isMobile()" class="ftree__ctx-kbd">Space</kbd>
      </button>
      <button
        v-if="ctx.node && !ctx.node.is_dir"
        class="ftree__ctx-item"
        @click="workspace.addVirtualItem(ctx.node.path); closeCtx()"
      >
        {{ settings.language?.startsWith('zh') ? '加入虚拟工作空间' : 'Pin to Virtual Workspace' }}
      </button>
      <button
        v-if="ctx.node"
        class="ftree__ctx-item ftree__ctx-item--kbd"
        data-accesskey="R"
        aria-keyshortcuts="F2"
        @click="startRename(ctx.node)"
      >
        <span>{{ t('explorer.rename') || 'Rename' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>R</u>)</span></span>
        <kbd v-if="!isMobile()" class="ftree__ctx-kbd">{{ renameKbd }}</kbd>
      </button>
      <button
        v-if="ctx.node && canMove && ctx.node.path !== root?.path"
        class="ftree__ctx-item"
        data-accesskey="M"
        @click="startMoveTo(ctx.node)"
      >
        <span>{{ t('explorer.moveTo') || 'Move to…' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>M</u>)</span></span>
      </button>
      <button
        v-if="ctx.node"
        class="ftree__ctx-item ftree__ctx-item--kbd ftree__ctx-item--danger"
        data-accesskey="D"
        :aria-keyshortcuts="macKeys ? 'Meta+Backspace' : 'Delete'"
        @click="deleteNode(ctx.node)"
      >
        <span>
          {{ t('explorer.delete') || 'Delete' }}<template v-if="multiSelectedDeleteCount > 1 && multiSelected.has(ctx.node.path)"> ({{ multiSelectedDeleteCount }})</template><span v-if="!isMobile()" class="ftree__ctx-acc">(<u>D</u>)</span>
        </span>
        <kbd v-if="!isMobile()" class="ftree__ctx-kbd">{{ deleteKbd }}</kbd>
      </button>
      <div v-if="ctx.node" class="ftree__ctx-sep"></div>
      <button v-if="ctx.node" class="ftree__ctx-item" data-accesskey="P" @click="copyNodePath(ctx.node)">
        <span>{{ t('explorer.copyPath') || 'Copy Path' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>P</u>)</span></span>
      </button>
      <button v-if="ctx.node" class="ftree__ctx-item" data-accesskey="L" @click="copyNodeRelativePath(ctx.node)">
        <span>{{ t('explorer.copyRelPath') || 'Copy Relative Path' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>L</u>)</span></span>
      </button>
      <button v-if="ctx.node && !ctx.node.is_dir" class="ftree__ctx-item" data-accesskey="G" @click="copyGitUrl(ctx.node)">
        <span>{{ t('explorer.copyGitUrl') || 'Copy Git URL' }}<span v-if="!isMobile()" class="ftree__ctx-acc">(<u>G</u>)</span></span>
      </button>
      <!-- #148 follow-up — hidden on mobile: revealItemInDir silently no-ops
           there (no user-reachable file manager can browse the app sandbox
           on Android, and iOS has no Finder), so the item just looked broken. -->
      <template v-if="!isMobile()">
        <div class="ftree__ctx-sep"></div>
        <button v-if="ctx.node && !ctx.node.is_dir" class="ftree__ctx-item" data-accesskey="W" @click="openNodeInNewWindow(ctx.node)">
          <span>{{ t('tabMenu.openInNewWindow') }}<span class="ftree__ctx-acc">(<u>W</u>)</span></span>
        </button>
        <button v-if="ctx.node && !ctx.node.is_dir" class="ftree__ctx-item" data-accesskey="A" @click="openNodeWithDefaultApp(ctx.node)">
          <span>{{ settings.language === 'zh' ? '使用默认应用打开' : 'Open with Default App' }}<span class="ftree__ctx-acc">(<u>A</u>)</span></span>
        </button>
        <button
          v-if="localVault && (!ctx.node || ctx.node.is_dir)"
          class="ftree__ctx-item"
          data-accesskey="U"
          @click="openUnusedAssetsCleanup"
        >
          <span>{{ t('unusedAssets.title') }}…<span class="ftree__ctx-acc">(<u>U</u>)</span></span>
        </button>
        <button class="ftree__ctx-item" data-accesskey="O" @click="revealNode(ctx.node ?? root!)">
          <span>{{ t(revealLabelKey('explorer.reveal')) }}<span class="ftree__ctx-acc">(<u>O</u>)</span></span>
        </button>
      </template>
    </div>

    <MoveToDialog
      :open="!!moveDialog"
      :node-name="moveDialog?.node.name ?? ''"
      :dirs="moveDialog?.dirs ?? []"
      :current-dir="moveDialog ? rootRelative(moveDialog.node.path).replace(/\/?[^/]+$/, '') : ''"
      :self-dir="moveDialog?.node.is_dir ? rootRelative(moveDialog.node.path) : null"
      @confirm="onMovePicked"
      @cancel="moveDialog = null"
    />

    <!-- Delete confirmation. In-app rather than `window.confirm`: the
         webview's dialog is unstyled, untranslated and suppressed outright on
         some platforms, and a mis-aimed right-click → Delete should not be one
         keystroke away from losing a folder. -->
    <DsModal
      :model-value="deleteModalOpen"
      :title="t('explorer.deleteTitle')"
      width="420px"
      @update:model-value="deleteTargets = []"
    >
      <p v-if="deleteTarget" class="ftree__confirm-msg">
        {{
          deleteTarget.is_dir
            ? t('explorer.deleteFolderMsg', { name: deleteTarget.name })
            : t('explorer.deleteFileMsg', { name: deleteTarget.name })
        }}
      </p>
      <div v-else class="ftree__confirm-batch">
        <p class="ftree__confirm-msg">
          {{
            settings.language === 'zh'
              ? `确定要删除选中的 ${deleteBatchSummary.total} 个项目吗？（${
                  deleteBatchSummary.files > 0 && deleteBatchSummary.dirs > 0
                    ? `${deleteBatchSummary.files} 个文件、${deleteBatchSummary.dirs} 个文件夹`
                    : deleteBatchSummary.dirs > 0
                      ? `${deleteBatchSummary.dirs} 个文件夹`
                      : `${deleteBatchSummary.files} 个文件`
                }）`
              : `Delete ${deleteBatchSummary.total} selected items? (${
                  deleteBatchSummary.files > 0 && deleteBatchSummary.dirs > 0
                    ? `${deleteBatchSummary.files} files, ${deleteBatchSummary.dirs} folders`
                    : deleteBatchSummary.dirs > 0
                      ? `${deleteBatchSummary.dirs} folders`
                      : `${deleteBatchSummary.files} files`
                })`
          }}
        </p>
        <ul class="ftree__confirm-list">
          <li v-for="item in deleteBatchSummary.preview" :key="item.path">
            {{ item.is_dir ? '📁 ' : '📄 ' }}{{ item.name }}
          </li>
          <li v-if="deleteBatchSummary.total > deleteBatchSummary.preview.length" class="ftree__confirm-more">
            {{
              settings.language === 'zh'
                ? `… 另有 ${deleteBatchSummary.total - deleteBatchSummary.preview.length} 项`
                : `… and ${deleteBatchSummary.total - deleteBatchSummary.preview.length} more`
            }}
          </li>
        </ul>
      </div>
      <!-- #112 — desktop deletes go to the OS trash and are recoverable; a
           phone has no user-visible trash, so the wording stays honest per
           platform. Server-side, the delete is also held briefly so the toast
           can undo it. -->
      <p class="ftree__confirm-note">
        {{ isMobile() ? t('explorer.deletePermanent') : t('explorer.deleteTrash') }}
      </p>
      <template #footer>
        <DsButton variant="ghost" data-delete-cancel @click="deleteTargets = []">{{ t('explorer.cancel') }}</DsButton>
        <DsButton variant="danger" data-autofocus @click="confirmDelete">{{ t('explorer.delete') }}</DsButton>
      </template>
    </DsModal>

    <!-- #629 — Batch create notes modal (one filename per line). -->
    <DsModal
      :model-value="!!batchCreate"
      :title="t('explorer.batchNewFilesTitle')"
      width="460px"
      @update:model-value="closeBatchCreate"
    >
      <div v-if="batchCreate" class="ftree__batch">
        <p class="ftree__batch-hint">{{ t('explorer.batchNewFilesHint') }}</p>
        <textarea
          ref="batchInputRef"
          v-model="batchCreate.text"
          class="ftree__batch-textarea"
          rows="7"
          :placeholder="t('explorer.batchNewFilesPlaceholder')"
          :disabled="batchCreate.busy"
          @input="batchCreate.error = ''"
          @keydown.meta.enter.prevent="confirmBatchCreate"
          @keydown.ctrl.enter.prevent="confirmBatchCreate"
        ></textarea>
        <p v-if="batchCreate.error" class="ftree__batch-err">{{ batchCreate.error }}</p>
      </div>
      <template #footer>
        <DsButton variant="ghost" :disabled="batchCreate?.busy" @click="closeBatchCreate">
          {{ t('explorer.cancel') }}
        </DsButton>
        <DsButton variant="primary" :disabled="batchCreate?.busy" @click="confirmBatchCreate">
          {{ t('explorer.batchNewFilesConfirm') }}
        </DsButton>
      </template>
    </DsModal>

    <!-- #397 — Quick Look modal preview (Space / context menu). -->
    <DsModal
      :model-value="!!quickPreviewNode"
      :title="quickPreviewNode?.name ?? ''"
      width="680px"
      @update:model-value="closeQuickPreview"
    >
      <div v-if="quickPreviewNode" class="ftree__quicklook">
        <div
          v-if="quickPreviewNode.kind === 'image'"
          class="ftree__quicklook-img-wrap"
        >
          <img
            :src="quickPreviewNode.imageSrc"
            :alt="quickPreviewNode.name"
            class="ftree__quicklook-img"
            referrerpolicy="no-referrer"
          />
        </div>
        <div
          v-else-if="quickPreviewNode.kind === 'markdown'"
          class="ftree__quicklook-md preview-content"
          v-html="quickPreviewNode.html"
        ></div>
        <pre v-else class="ftree__quicklook-text">{{ quickPreviewNode.text }}</pre>
      </div>
      <template #footer>
        <DsButton variant="ghost" @click="closeQuickPreview">
          {{ settings.language?.startsWith('zh') ? '关闭' : 'Close' }}
        </DsButton>
        <DsButton variant="primary" @click="openQuickPreviewInEditor">
          {{ settings.language?.startsWith('zh') ? '在编辑器中打开' : 'Open in Editor' }}
        </DsButton>
      </template>
    </DsModal>

    <!-- #361 — drag ghost: what releasing here will do. Teleported so no
         sidebar overflow/transform can clip or offset it. -->
    <Teleport to="body">
      <div
        v-if="dragGhost"
        ref="ghostEl"
        class="ftree-ghost"
        :class="{ 'ftree-ghost--invalid': dragGhost.invalid }"
        :style="{ transform: `translate3d(${ghostPos.x}px, ${ghostPos.y}px, 0)` }"
        role="status"
        aria-live="polite"
        data-testid="ftree-drag-ghost"
      >
        <div class="ftree-ghost__name">
          <Icon class="ftree-ghost__icon" :name="dragGhost.isDir ? 'folder-sm' : 'file'" :size="14" aria-hidden="true" />
          <span class="ftree-ghost__label">{{ dragGhost.name }}</span>
        </div>
        <div class="ftree-ghost__action">{{ dragGhost.action }}</div>
      </div>
    </Teleport>
  </aside>
</template>

<script lang="ts">
import { defineComponent, h, inject, type ComputedRef, type Ref, type VNode } from 'vue';
// Module scope: the setup script above uses these too.
import { isWindowsStylePath, sameName, samePath, segmentsBelow } from '../lib/path-key';

/** #321 — how FileTreeNode draws the inline new/rename row in place. */
export const FTREE_EDIT = Symbol('ftree-edit');
interface FtreeEditApi {
  editing: Ref<{ kind: 'new-file' | 'new-dir' | 'rename'; parent: string; original?: string } | null>;
  editInTree: ComputedRef<boolean>;
  renderEditRow: (depth: number) => VNode | null;
}

// The indent geometry, in one place (5.0: 16 px per level). A row's own left
// padding is `INDENT_BASE + depth * INDENT_STEP`; its 12 px chevron starts
// there, so level `i`'s guide line runs through the middle of that level's
// chevron, at `INDENT_BASE + i * INDENT_STEP + GUIDE_X`.
const INDENT_BASE = 6;
const INDENT_STEP = 16;
const GUIDE_X = 6;

/**
 * The visual tree: one dotted vertical line per ancestor level, plus the short
 * stub that joins the row to its parent's line. A flat list of names at
 * slightly different left offsets is hard to read once a vault nests a few
 * folders deep — the guides are what make a depth obvious at a glance.
 *
 * They are absolutely positioned so they cannot disturb the row's layout
 * (padding, gap, hit-testing for drags all stay exactly as they were), and
 * `pointer-events: none` keeps them out of the way of a click.
 */
function indentGuides(depth: number): VNode[] {
  if (depth <= 0) return [];
  const guides: VNode[] = [];
  for (let i = 0; i < depth; i++) {
    guides.push(
      h('i', {
        class: 'ftree__guide',
        style: { left: `${INDENT_BASE + i * INDENT_STEP + GUIDE_X}px` },
        'aria-hidden': 'true',
      }),
    );
  }
  guides.push(
    h('i', {
      class: 'ftree__stub',
      style: { left: `${INDENT_BASE + (depth - 1) * INDENT_STEP + GUIDE_X}px` },
      'aria-hidden': 'true',
    }),
  );
  return guides;
}

export const FileTreeNode = defineComponent({
  name: 'FileTreeNode',
  props: {
    node: { type: Object as () => any, required: true },
    depth: { type: Number, default: 0 },
    /** Path of the selected row, so FileTreeNode can tint it without holding
     *  any selection state of its own. */
    selectedPath: { type: String, default: '' },
    /** #742 — Multi-selected paths for batch drag-move highlighting. */
    selectedPaths: { type: Object as () => Set<string>, default: () => new Set() },
    inboxOnly: { type: Boolean, default: false },
    inboxPaths: { type: Object as () => Set<string>, default: () => new Set() },
    /** #282 — lower-case extensions without the dot ('' = no extension).
     *  Empty means no filtering. */
    extFilter: { type: Array as () => string[], default: () => [] },
    /** Absolute paths of folders whose subtree holds a match, or null when
     *  no filter is active (or the backend walk failed — we fail open). */
    filterDirs: { type: Object as () => Set<string> | null, default: null },
  },
  emits: ['toggle', 'contextmenu', 'press'],
  setup(props, { emit }) {
    // #182 — the full-names toggle lives in settings; this inner component is
    // module-scoped so it can't close over <script setup>'s store instance.
    const nodeSettings = useSettingsStore();
    const nodeTabs = useTabsStore();
    const edit = inject<FtreeEditApi | null>(FTREE_EDIT, null);
    const subtreeHasInbox = (node: any): boolean => {
      if (!node.is_dir) return props.inboxPaths.has(node.path);
      if (!node.children) return false;
      return node.children.some(subtreeHasInbox);
    };

    // The extension the way `Path::extension()` sees it, so the tree filter
    // and the backend's extension index agree: no dot, lower-cased, and a
    // leading-dot name like `.gitignore` has NO extension (it's all stem).
    const extensionOf = (name: string): string => {
      const dot = name.lastIndexOf('.');
      return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
    };

    // #259 — split "name" and ".ext" so CSS can truncate the name to whatever
    // width the sidebar has, keeping the extension visible. This used to be a
    // fixed 30-character cut in JS, so widening the sidebar never showed more.
    const splitName = (name: string): [string, string] => {
      const dot = name.lastIndexOf('.');
      return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    };

    return () => {
      const n = props.node as any;
      const inboxOnly = props.inboxOnly;
      if (inboxOnly) {
        if (!n.is_dir && !props.inboxPaths.has(n.path)) return [];
        if (n.is_dir && n.children && !subtreeHasInbox(n)) return [];
      }
      if (props.extFilter.length) {
        if (!n.is_dir) {
          if (!props.extFilter.includes(extensionOf(n.name))) return [];
        } else if (props.filterDirs && !props.filterDirs.has(n.path)) {
          return [];
        }
      }
      const indent = INDENT_BASE + props.depth * INDENT_STEP;

      // Full name in the tooltip. #182 — the full-names setting wraps
      // instead of truncating.
      const [nameBase, nameExt] = splitName(n.name);
      const nameNode =
        !n.is_dir && !nodeSettings.explorerFullNames && nameExt
          ? h('span', { class: 'ftree__name ftree__name--split' }, [
              h('span', { class: 'ftree__name-base' }, nameBase),
              h('span', { class: 'ftree__name-ext' }, nameExt),
            ])
          : h('span', { class: 'ftree__name' }, n.name);

      const e = edit?.editInTree.value ? edit.editing.value : null;
      const renaming = !!e && e.kind === 'rename' && e.original === n.path;
      const items: any[] = [
        renaming ? edit!.renderEditRow(props.depth) : h(
          'li',
          {
            class: [
              'ftree__item',
              n.is_dir ? 'ftree__item--dir' : 'ftree__item--file',
              samePath(props.selectedPath, n.path) || props.selectedPaths.has(n.path) ? 'ftree__item--selected' : '',
              dragPath.value === n.path || dragPaths.value.includes(n.path) ? 'ftree__item--dragging' : '',
              n.is_dir && dropTarget.value === n.path ? 'ftree__item--drop' : '',
              revealedPath.value === n.path ? 'ftree__item--revealed' : '',
              reorderTarget.value && reorderTarget.value.path === n.path ? `ftree__item--insert-${reorderTarget.value.pos}` : '',
            ],
            style: { paddingInlineStart: indent + 'px' },
            // Hit-testing during a drag reads these off whatever row is under
            // the pointer, so the drag logic never has to walk the tree.
            'data-path': n.path,
            'data-dir': n.is_dir ? '1' : '0',
            onPointerdown: (e: PointerEvent) => emit('press', e, n),
            onClick: (ev: MouseEvent) => {
              // Swallow the click that ends a drag, or dropping a file would
              // also open it and dropping a folder would toggle it.
              if (suppressClick.value) {
                suppressClick.value = false;
                return;
              }
              emit('toggle', n, 'click', ev);
            },
            onDblclick: () => emit('toggle', n, 'dblclick'),
            onContextmenu: (e: MouseEvent) => {
              e.preventDefault();
              e.stopPropagation();
              emit('contextmenu', e, n);
            },
            title: n.path,
          },
          [
            ...indentGuides(props.depth),
            // #338 — a folder row is caret + folder glyph; a file row keeps the
            // caret column empty, so its icon lines up with the folder glyph
            // and every file sits visibly to the right of the folders at its
            // level (the file emoji used to be further left than the folder's
            // small caret, which read as "files are the parents").
            h('span', {
              class: [
                'ftree__caret',
                n.is_dir ? 'ftree__caret--clickable' : '',
                n.is_dir && n.expanded ? 'ftree__caret--open' : '',
              ],
              onClick: n.is_dir
                ? (ev: MouseEvent) => {
                    ev.stopPropagation();
                    emit('toggle', n, 'caret');
                  }
                : undefined,
              onDblclick: n.is_dir
                ? (ev: MouseEvent) => {
                    ev.stopPropagation();
                  }
                : undefined,
            }, n.is_dir ? [h(Icon, { name: 'chevron-right', size: 12 })] : []),
            h('span', { class: 'ftree__icon' }, [h(Icon, { name: n.is_dir ? 'folder-sm' : 'file', size: 16 })]),
            nameNode,
            n.is_dir && nodeSettings.explorerShowFolderCount && Array.isArray(n.children)
              ? h('span', { class: 'ftree__dir-count', title: `${n.children.length}` }, String(n.children.length))
              : null,
            !n.is_dir && nodeTabs.tabs.some((t: any) => t.filePath && samePath(t.filePath, n.path))
              ? h('span', {
                  class: [
                    'ftree__open-dot',
                    nodeTabs.tabs.some((t: any) => t.filePath && samePath(t.filePath, n.path) && t.dirty)
                      ? 'ftree__open-dot--dirty'
                      : '',
                  ],
                  title: 'Open in tab',
                })
              : null,
            !n.is_dir && props.inboxPaths.has(n.path)
              ? h('span', { class: 'ftree__inbox-dot', title: 'inbox' })
              : null,
            // Touch screens only (CSS): the row's menu, findable without a
            // long-press or a right-click.
            h('button', {
              class: 'ftree__more',
              type: 'button',
              'aria-label': 'More',
              onPointerdown: (ev: PointerEvent) => ev.stopPropagation(),
              onClick: (ev: MouseEvent) => {
                ev.stopPropagation();
                const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                emit('contextmenu', { clientX: r.left, clientY: r.bottom, preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent, n);
              },
            }, [h(Icon, { name: 'more', size: 16 })]),
          ]
        ),
      ];
      if (n.is_dir && n.expanded && n.children) {
        for (const c of n.children) {
          items.push(
            h(FileTreeNode, {
              key: c.path,
              node: c,
              depth: props.depth + 1,
              selectedPath: props.selectedPath,
              selectedPaths: props.selectedPaths,
              inboxOnly: props.inboxOnly,
              inboxPaths: props.inboxPaths,
              extFilter: props.extFilter,
              filterDirs: props.filterDirs,
              onToggle: (target: any, how?: 'click' | 'dblclick' | 'caret', ev?: MouseEvent) => emit('toggle', target, how, ev),
              onContextmenu: (event: MouseEvent, target: any) => emit('contextmenu', event, target),
              onPress: (event: PointerEvent, target: any) => emit('press', event, target),
            })
          );
        }
        // #321 — a new entry being named goes at the end of its folder.
        if (e && e.kind !== 'rename' && e.parent === n.path) items.push(edit!.renderEditRow(props.depth + 1));
      }
      return items;
    };
  },
});
</script>

<style scoped>
/* 5.0 — spec §4 (sidebar tree) and §6 (menus). Tokens only. */
.ftree:focus {
  outline: none;
}
.ftree {
  width: var(--file-tree-width, var(--sidebar-w));
  height: 100%;
  background: var(--bg-sidebar);
  border-right: var(--bd-hair);
  display: flex;
  flex-direction: column;
  user-select: none;
  position: relative;
  font-size: var(--ui-font-size, 13px);
  color: var(--text);
}
/* Inside Sidebar.vue: the sidebar owns width, background, border and the
   scrolling; the tree is a block in its scroll area that fills what is left,
   so the space under a short tree is still "the vault root" for a drop or a
   right-click. */
.ftree--embedded {
  width: auto;
  min-width: 100%;
  height: auto;
  flex: 1 0 auto;
  background: transparent;
  border-right: 0;
}
/* #748 — Let the parent .sb__scroll own BOTH vertical and horizontal scrolling
   so the horizontal scrollbar stays visible at the bottom of the sidebar
   viewport regardless of vertical scroll position. */
.ftree--embedded .ftree__body {
  overflow-y: visible;
  overflow-x: visible;
  flex: 1 0 auto;
  display: flex;
  flex-direction: column;
}
/* #941 — Keep the embedded Folders header & action buttons pinned at the top
   of `.sb__scroll` with an opaque sidebar background so users never have to
   scroll back up in long folder trees, without floating chrome over notes. */
.ftree--embedded .ftree__section {
  position: sticky;
  top: 0;
  left: 0;
  z-index: 3;
  box-sizing: border-box;
  height: calc(28px + var(--sp-1));
  margin: 0 0 2px;
  padding: var(--sp-1) calc(var(--sp-2) + 2px) 0 var(--sp-2);
  border-radius: 0;
  background: var(--bg-sidebar);
  box-shadow: inset 0 -1px 0 transparent;
  transition: box-shadow var(--dur-fast) var(--ease-out);
}
.ftree--embedded .ftree__section.ftree__section--stuck {
  box-shadow: inset 0 -1px 0 var(--border);
}
.ftree--embedded .ftree__section.ftree__section--drop,
.ftree--embedded .ftree__section.ftree__section--stuck.ftree__section--drop {
  background: linear-gradient(var(--accent-soft), var(--accent-soft)), var(--bg-sidebar);
  box-shadow: inset 0 0 0 1px var(--accent);
  border-radius: var(--r-sm);
}
.ftree__section--stuck .ftree__tool {
  opacity: 0.82;
}
.ftree__section--stuck:hover .ftree__tool,
.ftree__section--stuck:focus-within .ftree__tool,
.ftree__section--stuck.ftree__section--active .ftree__tool,
.ftree__section--stuck .ftree__tool--on,
.ftree__section--stuck .ftree__tool--open {
  opacity: 1;
}
@media (hover: none) {
  .ftree__section--stuck .ftree__tool {
    opacity: 1;
  }
}
.ftree--embedded .ftree__list {
  flex: 1 0 auto;
}

/* #342 — manual-sort insertion line, drawn on the row a drop would land
   before or after. :deep() because the rows are rendered by FileTreeNode,
   which scoped styles don't reach otherwise (same as the rules below). */
:deep(.ftree__item--insert-before),
:deep(.ftree__item--insert-after) {
  position: relative;
}
:deep(.ftree__item--insert-before)::after,
:deep(.ftree__item--insert-after)::after {
  content: '';
  position: absolute;
  left: 8px;
  right: 8px;
  height: 2px;
  border-radius: 1px;
  background: var(--accent);
  pointer-events: none;
}
:deep(.ftree__item--insert-before)::after { top: -1px; }
:deep(.ftree__item--insert-after)::after { bottom: -1px; }

/* ── Section row: 文件夹 · <workspace> ▾ ……… [+][sort][filter][refresh] ── */
/* #973 — Match Virtual Workspace heading alignment (8px margin + 8px padding = 16px),
   uniform UI font size, vertical centering, and compact gap. */
.ftree__section {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  height: 28px;
  margin: var(--sp-1) var(--sp-2) 2px;
  padding: 0 2px 0 0;
  border-radius: var(--r-sm);
}
.ftree__section--drop {
  box-shadow: inset 0 0 0 1px var(--accent);
  background: var(--accent-soft);
}
.ftree__ws {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  text-align: left;
  cursor: default;
}
.ftree__ws:hover,
.ftree__ws--open {
  background: var(--fill-1);
}
.ftree__ws:focus-visible,
.ftree__tool:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.ftree__section-label {
  flex: none;
  font-size: var(--ui-font-size, 13px);
  font-weight: 600;
  line-height: 1.2;
  color: var(--text-2);
}
.ftree__ws-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--ui-font-size, 13px) - 1px);
  font-weight: 500;
  line-height: 1.2;
  color: var(--text-3);
}
.ftree__ws-name::before {
  content: '·';
  margin-right: 6px;
}
.ftree__ws-caret {
  flex: none;
  color: var(--text-3);
  transition: transform var(--dur-fast) var(--ease-out);
}
.ftree__ws--open .ftree__ws-caret {
  transform: rotate(180deg);
}
.ftree__tools {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0;
}
.ftree__tool {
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
  cursor: default;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}
/* Revealed on hover / keyboard focus; a tool whose state is non-default
   (sorted, filtered) or whose popover is open stays visible. */
.ftree__section:hover .ftree__tool,
.ftree__section:focus-within .ftree__tool,
.ftree__section--active .ftree__tool,
.ftree__tool--on,
.ftree__tool--open {
  opacity: 1;
}
.ftree__tool:hover,
.ftree__tool--open {
  background: var(--fill-1);
  color: var(--text-2);
}
.ftree__tool--on {
  color: var(--accent-text);
}
/* Touch screens have no hover: keep the tools visible. */
@media (hover: none) {
  .ftree__tool {
    opacity: 1;
  }
}

/* ── One menu style for every popover here (spec §6) ── */
.ftree__menu {
  position: fixed;
  z-index: var(--z-pop);
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  padding: var(--sp-1);
  background: var(--bg-pop);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  box-shadow: var(--sh-pop);
  font-size: 13px;
  color: var(--text);
  user-select: none;
  transform-origin: top left;
  animation: ftree-pop var(--dur-fast) var(--ease-out);
}
@keyframes ftree-pop {
  from {
    opacity: 0;
    transform: scale(0.98);
  }
}
.ftree__menu--switcher,
.ftree__menu--scroll {
  max-height: min(60vh, 420px);
  overflow-y: auto;
}
.ftree__menu-label {
  padding: 6px 8px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-3);
}
.ftree__menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 0 10px 0 6px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: default;
}
.ftree__menu-item--two {
  padding-top: 4px;
  padding-bottom: 4px;
}
.ftree__menu-item:hover:not(:disabled) {
  background: var(--fill-1);
}
.ftree__menu-item:disabled {
  color: var(--text-3);
}
.ftree__menu-check {
  flex: none;
  width: 14px;
  text-align: center;
  font-size: 12px;
  color: var(--text);
}
.ftree__menu-name,
.ftree__menu-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ftree__menu-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ftree__menu-count {
  flex: none;
  color: var(--text-3);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.ftree__menu-sep {
  height: var(--hair-w);
  margin: var(--sp-1) 6px;
  background: var(--hairline);
}
.ftree__menu-empty {
  padding: 6px 8px 6px 26px;
  color: var(--text-3);
  font-size: 12px;
  line-height: 1.45;
  white-space: normal;
}
.ftree__switcher-name {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ftree__switcher-path {
  font-size: 11px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}

/* Context menu: same style, its own item class kept for the tests and
   the keyboard-chord layout. */
.ftree__ctx {
  min-width: 210px;
}
.ftree__ctx:focus {
  outline: none;
}
.ftree__ctx-acc {
  margin-left: 5px;
  font-size: 11.5px;
  color: var(--text-3);
  font-weight: 400;
}
.ftree__ctx-acc u {
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}
.ftree__ctx-item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: default;
}
.ftree__ctx-item--kbd {
  justify-content: space-between;
}
/* #355 — the chord beside Rename / Delete. */
.ftree__ctx-kbd {
  font: inherit;
  font-size: 12px;
  color: var(--text-3);
  white-space: nowrap;
  margin-left: 16px;
}
.ftree__ctx-item:hover {
  background: var(--fill-1);
}
.ftree__ctx-item--danger {
  color: var(--danger);
}
.ftree__ctx-item--danger:hover {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.ftree__ctx-sep {
  height: var(--hair-w);
  background: var(--hairline);
  margin: var(--sp-1) 6px;
}
.ftree__ctx-subwrap {
  position: relative;
}
.ftree__ctx-arrow {
  font-size: 11px;
  color: var(--text-3);
  margin-left: 12px;
}
.ftree__ctx-submenu {
  position: absolute;
  top: -4px;
  left: calc(100% + 2px);
  min-width: 176px;
  z-index: 2;
}
.ftree__ctx-submenu--left {
  left: auto;
  right: calc(100% + 2px);
}

/* ── States: missing folder, empty, loading ── */
.ftree__missing {
  padding: var(--sp-4) 14px;
  text-align: center;
}
.ftree__missing-title {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--danger);
  font-weight: 600;
}
.ftree__missing-path {
  margin: 0 0 10px;
  font-size: 11px;
  color: var(--text-3);
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
}
.ftree__missing-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
}
.ftree__missing-secondary {
  background: transparent;
  border: 0;
  color: var(--text-2);
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}
.ftree__empty {
  padding: var(--sp-5) 14px;
  text-align: center;
}
.ftree__open-btn {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--r-md);
  background: var(--fill-1);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  cursor: default;
}
.ftree__open-btn:hover {
  background: var(--fill-2);
}
.ftree__body {
  flex: 1;
  overflow-y: auto;
  overflow-x: auto;
  padding-bottom: var(--sp-2);
  /* Do NOT set scrollbar-width / scrollbar-color here: in Chromium >= 121
     (WebView2) either one disables every ::-webkit-scrollbar rule from
     styles/scrollbars.css, so the horizontal bar falls back to an invisible
     overlay scrollbar. The app-wide thin bars apply by default instead. */
}

/* #282 — a persisted filter must never be invisible. */
.ftree__filter-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px var(--sp-2) 4px;
  padding: 5px 8px;
  border-radius: var(--r-sm);
  background: var(--accent-soft);
  font-size: 12px;
  color: var(--text);
}
.ftree__filter-banner-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ftree__filter-banner-clear {
  flex: none;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.ftree__filter-banner-clear:hover {
  text-decoration: underline;
}

/* ── Rows (spec §4): 28 px, 7 px radius, 16 px per level ── */
.ftree__list {
  list-style: none;
  margin: 0;
  padding: 0 var(--sp-2);
  box-sizing: border-box;
  /* Gives the empty area under a short tree enough body to be a drop target
     for "move to the vault root". */
  min-height: 48px;
}
/* #495 — Allow horizontal scrolling for long node names instead of "..." truncation
   when single-line mode is active. */
.ftree:not(.ftree--fullnames) .ftree__list {
  min-width: 100%;
  width: max-content;
}
:deep(.ftree__item) {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px 0 6px;
  font-size: 13px;
  cursor: default;
  color: var(--text);
  border-radius: 7px;
  /* Anchors the indent guides drawn by indentGuides(). */
  position: relative;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
:deep(.ftree__item:hover) {
  background: var(--fill-1);
}

/* Indent guides — one hairline per ancestor level, through the middle of
   that level's chevron (see indentGuides()). Absolutely positioned, so the
   row geometry and hit-testing are unaffected. */
:deep(.ftree__guide) {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 0;
  border-left: var(--hair-w) solid var(--tree-guide, var(--hairline));
  pointer-events: none;
}
:deep(.ftree__stub) {
  display: none;
}
/* The selected row — the open document, or the row last clicked, which is
   also where "new file" goes. */
:deep(.ftree__item--selected),
:deep(.ftree__item--selected:hover) {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 540;
}
:deep(.ftree__item--selected)::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 6px;
  bottom: 6px;
  width: 3px;
  border-radius: var(--r-full);
  background: var(--accent);
}
:deep(.ftree__item--selected .ftree__icon),
:deep(.ftree__item--selected .ftree__caret) {
  color: var(--accent-text);
}

/* #290 / #267 — drag to move. The node being dragged fades; the folder that
   would receive it gets a ring rather than a fill. */
:deep(.ftree__item--dragging) {
  opacity: 0.45;
}
:deep(.ftree__item--drop) {
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px var(--accent);
}
/* "Reveal in File Tree": a fill *and* a ring that fade over ~3 s, so it
   reads in a theme whose accent is close to the row colour. */
:deep(.ftree__item--revealed) {
  box-shadow: inset 0 0 0 1px var(--accent);
  animation: ftree-reveal 3.2s ease-out forwards;
}
@keyframes ftree-reveal {
  0% {
    background: color-mix(in srgb, var(--accent) 36%, transparent);
  }
  60% {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
  }
  100% {
    background: transparent;
    box-shadow: inset 0 0 0 1px transparent;
  }
}
.ftree__list--drop {
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  border-radius: 7px;
}
:deep(.ftree__icon) {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
}
:deep(.ftree__caret) {
  width: 16px;
  height: 16px;
  margin-left: -2px;
  margin-right: -2px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  transition: transform var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
:deep(.ftree__caret--clickable) {
  cursor: pointer;
  border-radius: 4px;
}
:deep(.ftree__caret--clickable:hover) {
  background: var(--fill-2);
  color: var(--text);
}
:deep(.ftree__caret--open) {
  transform: rotate(90deg);
}
/* #495 — Long names expand the tree horizontally so the full name can be
   viewed via the horizontal scrollbar without "..." truncation. */
:deep(.ftree__name) {
  flex: 1 0 auto;
  min-width: 0;
  margin-left: 2px;
  white-space: nowrap;
}
:deep(.ftree__name--split) {
  display: flex;
}
:deep(.ftree__name-base) {
  white-space: nowrap;
  min-width: 0;
}
:deep(.ftree__name-ext) {
  flex-shrink: 0;
  white-space: nowrap;
}
/* #182 — full-filename mode: wrap long names instead of scrolling horizontally. */
.ftree--fullnames :deep(.ftree__item) {
  padding-top: 5px;
  padding-bottom: 5px;
}
.ftree--fullnames :deep(.ftree__name) {
  flex: 1 1 0%;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
  line-height: 1.3;
}
.ftree--fullnames :deep(.ftree__name--split) {
  display: inline;
}
.ftree--fullnames :deep(.ftree__name-base),
.ftree--fullnames :deep(.ftree__name-ext) {
  white-space: normal;
}
:deep(.ftree__dir-count) {
  flex: none;
  margin-left: auto;
  padding: 0 4px;
  font-size: 11px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
:deep(.ftree__open-dot) {
  flex: none;
  width: 6px;
  height: 6px;
  margin-left: auto;
  border-radius: 50%;
  background: color-mix(in srgb, var(--accent) 65%, transparent);
}
:deep(.ftree__open-dot--dirty) {
  background: var(--accent);
}
:deep(.ftree__inbox-dot) {
  flex: none;
  width: 6px;
  height: 6px;
  margin-left: auto;
  border-radius: 50%;
  background: var(--accent);
}

/* Standalone tree only — inside the sidebar the Inbox is a nav row. */
.ftree__inbox {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  margin: 0 var(--sp-2);
  padding: 0 8px 0 6px;
  border-radius: 7px;
  font-size: 13px;
  color: var(--text-2);
}
.ftree__inbox:hover {
  background: var(--fill-1);
  color: var(--text);
}
.ftree__inbox--active {
  color: var(--accent-text);
}
.ftree__inbox-toggle,
.ftree__inbox-open {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  cursor: default;
  padding: 0;
  text-align: left;
}
.ftree__inbox-open {
  flex: 1;
  min-width: 0;
}
.ftree__badge {
  margin-left: auto;
  color: var(--text-3);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.ftree__loading {
  padding: var(--sp-4) 14px;
  font-size: 12px;
  color: var(--text-3);
  display: flex;
  align-items: center;
  gap: 8px;
}
.ftree__spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--hairline);
  border-top-color: var(--text-3);
  border-radius: 50%;
  animation: ftree-spin 0.7s linear infinite;
}
@keyframes ftree-spin { to { transform: rotate(360deg); } }
.ftree__truncated {
  padding: 6px 8px 6px 26px;
  font-size: 12px;
  color: var(--text-3);
}
/* :deep because the in-folder edit row is rendered by FileTreeNode (#321). */
:deep(.ftree__edit) {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px 0 6px;
  position: relative;
}
/* Narrow sidebar + inline rename: #495 lets the tree grow wider than the
   panel (width: max-content). Once the tree has been scrolled sideways, the
   row being renamed would otherwise start off-screen and lose its indent, so
   pin it to the scrollport's left edge while an edit is active. `left: 0`
   keeps the row's own paddingLeft (the depth indent) visible. */
.ftree--editing :deep(.ftree__edit) {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-sidebar, var(--bg));
}
/* The input must never contribute its intrinsic width to the max-content
   calculation of .ftree__list — that is what used to widen the whole tree on
   rename and make the horizontal scroll jump. */
.ftree--editing :deep(.ftree__edit-input) {
  width: 0;
}
.ftree__body > .ftree__edit {
  margin: 0 var(--sp-2);
}
:deep(.ftree__edit .ftree__icon) {
  color: var(--text-3);
}
:deep(.ftree__edit-input) {
  flex: 1;
  min-width: 0;
  height: 22px;
  margin-left: 2px;
  padding: 0 5px;
  font: inherit;
  font-size: 13px;
  border: 0;
  border-radius: var(--r-xs);
  background: var(--bg);
  color: var(--text);
  outline: none;
  box-shadow: 0 0 0 2px var(--accent-ring);
}
.ftree__confirm-msg {
  margin: 0;
  font-size: 13px;
  color: var(--text);
  line-height: 1.5;
  word-break: break-word;
}
.ftree__confirm-list {
  margin: var(--sp-2) 0 0;
  padding: 6px 10px;
  list-style: none;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 6px;
  max-height: 140px;
  overflow-y: auto;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.6;
}
.ftree__confirm-more {
  color: var(--text-3);
  font-style: italic;
}
.ftree__confirm-note {
  margin: var(--sp-2) 0 0;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.5;
}
@media (prefers-reduced-motion: reduce) {
  .ftree__menu {
    animation: none;
  }
}
</style>

<style>
/* Window lost focus: the selection turns neutral, as in Finder / Notes
   (spec §1). Unscoped so it outranks the scoped selected-row rule. */
:root.window-inactive .ftree__item--selected,
:root.window-inactive .ftree__item--selected:hover {
  background: var(--select-inactive);
  color: var(--text);
}
:root.window-inactive .ftree__item--selected .ftree__icon,
:root.window-inactive .ftree__item--selected .ftree__caret {
  color: var(--text-3);
}
/* #361 — drag feedback that must live outside the scoped block: the ghost is
   teleported to <body>, and the cursor override has to beat the rows' own
   `cursor: pointer` on every element for the length of the drag. */
html.solomd-tree-dragging,
html.solomd-tree-dragging * {
  cursor: grabbing !important;
}
html.solomd-tree-drag-invalid,
html.solomd-tree-drag-invalid * {
  cursor: not-allowed !important;
}
.ftree-ghost {
  position: fixed;
  top: 0;
  left: 0;
  z-index: var(--z-toast, 3000);
  pointer-events: none;
  user-select: none;
  will-change: transform;
  max-width: min(320px, calc(100vw - 16px));
  padding: 6px 10px;
  border-radius: var(--r-md, 8px);
  background: var(--bg-pop);
  color: var(--text);
  border: var(--bd-hair);
  box-shadow: var(--sh-pop);
  font-size: 12px;
  line-height: 1.35;
}
.ftree-ghost--invalid {
  border-color: var(--danger);
}
.ftree-ghost__name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 600;
}
.ftree-ghost__icon {
  flex-shrink: 0;
  color: var(--text-3);
}
.ftree-ghost__label,
.ftree-ghost__action {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ftree-ghost__action {
  margin-top: 2px;
  color: var(--text-2);
}
.ftree-ghost--invalid .ftree-ghost__action {
  color: var(--danger);
}


/* Global (not scoped): the rows are rendered by FileTreeNode via h(), and
   these must also reach them. Touch screens: no long-press callout or text selection on rows (iOS would
   offer "Copy / Look Up" instead of our menu), and a "⋯" button per row. */
.ftree__more { display: none; }
@media (pointer: coarse) {
  .ftree__item {
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
  .ftree__more {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-left: auto;
    min-width: 32px;
    height: 28px;
    padding: 0 6px;
    border: none;
    background: none;
    color: var(--text-3);
    line-height: 1;
    border-radius: 6px;
    flex-shrink: 0;
  }
  .ftree__more:active { background: var(--fill-1); }
}

.ftree__quicklook {
  max-height: 62vh;
  overflow-y: auto;
  padding: 4px 2px;
}
.ftree__quicklook-img-wrap {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 8px;
}
.ftree__quicklook-img {
  max-width: 100%;
  max-height: 55vh;
  border-radius: 6px;
  object-fit: contain;
}
.ftree__quicklook-md {
  font-size: 14px;
  line-height: 1.65;
  color: var(--text);
}
.ftree__quicklook-text {
  margin: 0;
  padding: 10px 12px;
  background: var(--bg-elev);
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.ftree__storage-perm {
  margin: 6px 10px 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 10%, var(--bg-elev));
  border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ftree__storage-perm-text {
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-2);
}
.ftree__storage-perm-btn {
  align-self: flex-start;
  padding: 4px 10px;
  border-radius: 6px;
  border: none;
  background: var(--accent);
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ftree__batch {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ftree__batch-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-2);
}
.ftree__batch-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.55;
  resize: vertical;
  min-height: 130px;
}
.ftree__batch-textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 20%, transparent);
}
.ftree__batch-err {
  margin: 0;
  font-size: 12px;
  color: var(--danger, #dc2626);
}
</style>
