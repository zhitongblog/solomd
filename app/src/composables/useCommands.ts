import { createTypeRequested } from '../lib/create-type-request';
import { FORMAT_KINDS } from '../lib/md-format';
import { invoke } from '@tauri-apps/api/core';
import { useFiles } from './useFiles';
import { useSettingsStore } from '../stores/settings';
import { shortcutLabel } from '../lib/keybindings';
import { isMobile, usesCommandKey } from '../lib/platform';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useExport } from './useExport';
import { useToastsStore } from '../stores/toasts';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { openNewWindow } from '../lib/new-window';
import { open as openFileDialog, confirm as confirmDialog } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import {
  classifySyncAuthIssue,
  clearSyncAuthIssue,
  openSyncSettingsForIssue,
  reportSyncAuthIssue,
  type SyncIssueChannel,
} from '../lib/sync-auth-guide';
// opencc-js + pinyin-pro are dictionaries, not code; loading them at startup
// cost every launch for a command most users never run.
const loadChineseConvert = () => import('../lib/chinese-convert');
import { cleanAIArtifacts, stripMarkdownToPlain } from '../lib/clean-ai';
import { openWelcomeTour, openWelcomeTourDoc } from '../lib/welcome-tour';
import { formatMarkdown } from '../lib/markdown-format';
import { openPath } from '@tauri-apps/plugin-opener';
import { useDailyNotes } from './useDailyNotes';
import { usePandocExport } from './usePandocExport';
import { useBasesView } from './useBasesView';
import { useInboxView } from './useInboxView';
import { useInbox } from './useInbox';
import { useSavedViews } from './useSavedViews';
import { useAutoCommit } from './useAutoCommit';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useGitHistoryStore } from '../stores/gitHistory';
import { useWorkspaceStore } from '../stores/workspace';
import { requestNewFileInTree } from './useFileTreeNewFile';
import { useGithubSyncStore } from '../stores/githubSync';
import { useGithubSync } from './useGithubSync';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { hasGitBackend } from '../lib/platform';
import { getUserPlugins, isPluginPendingTrust, runUserTransform } from '../lib/user-plugins';

export interface Command {
  id: string;
  title: string;
  hint?: string;
  shortcut?: string;
  run: () => void | Promise<void>;
}

export function useCommands(): Command[] {
  const files = useFiles();
  const settings = useSettingsStore();
  // #180 — the palette must show the chord that actually works today, not
  // the one that shipped: a rebound action would otherwise advertise a key
  // that now does something else.
  const mac = usesCommandKey();
  const kb = (actionId: string) => shortcutLabel(actionId, settings.keybindings, mac) || undefined;
  const tabs = useTabsStore();
  const tiles = useTilesStore();
  const exporter = useExport();
  const toasts = useToastsStore();
  const daily = useDailyNotes();
  const pandoc = usePandocExport();
  const bases = useBasesView();
  const inboxView = useInboxView();
  const inbox = useInbox();
  const savedViews = useSavedViews();
  const auto = useAutoCommit();
  const gh = useGitHistoryStore();
  const ws = useWorkspaceStore();
  const ghSync = useGithubSyncStore();
  const ghSyncOps = useGithubSync();

  /** #835 — Guide users directly to the right Sync settings sub-tab on auth/passphrase/dir failures. */
  async function guideManualSyncAuthError(
    channel: SyncIssueChannel,
    err: unknown,
    provider?: string,
  ): Promise<boolean> {
    const issue = classifySyncAuthIssue(channel, err, provider);
    if (!issue) return false;
    reportSyncAuthIssue(issue);
    const isZh = settings.language === 'zh';
    const title = isZh ? issue.titleZh : issue.titleEn;
    const body = isZh ? issue.detailZh : issue.detailEn;
    const okLabel = isZh ? issue.actionLabelZh : issue.actionLabelEn;
    const cancelLabel = isZh ? '稍后处理' : 'Later';
    const goFix = await confirmDialog(body, {
      title,
      kind: 'warning',
      okLabel,
      cancelLabel,
    }).catch(() => window.confirm(`${title}\n\n${body}`));
    if (goFix) {
      openSyncSettingsForIssue(issue);
    }
    return true;
  }

  /** Heading & code-block folding runs inside the focused pane (editor + preview). */
  function dispatchFold(
    action: 'toggle' | 'all' | 'none' | 'level' | 'codeBlocks' | 'unfoldCodeBlocks',
    level?: number,
  ) {
    window.dispatchEvent(
      new CustomEvent('solomd:fold', {
        detail: { action, level, paneId: tiles.focusedPaneId },
      }),
    );
  }

  /** Build a solomd.app/share/?repo=...&path=...&branch=main URL for the
   *  active tab, if it's inside a workspace linked to a public-looking
   *  GitHub remote. Returns null if any precondition fails — caller is
   *  responsible for surfacing a helpful toast. */
  function activeShareUrl(): string | null {
    const folder = ws.currentFolder;
    const tab = tabs.activeTab;
    if (!folder || !tab?.filePath) return null;
    const remote = ghSync.status?.remote_url ?? '';
    const m = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    if (!m) return null;
    // Compute file path relative to the workspace root.
    const sep = tab.filePath.includes('\\') ? '\\' : '/';
    const folderNorm = folder.endsWith(sep) ? folder : folder + sep;
    if (!tab.filePath.startsWith(folderNorm)) return null;
    const rel = tab.filePath.slice(folderNorm.length).split('\\').join('/');
    const lang = settings.language === 'zh' ? '/zh' : '';
    return `https://solomd.app${lang}/share/?repo=${m[1]}/${m[2]}&path=${encodeURIComponent(rel)}`;
  }

  /**
   * Repository-backed Git URL for the active note (Tolaria-parity "Copy Note
   * Git URL"). Builds `<host>/<owner>/<repo>/blob/<branch>/<path>` from the
   * linked remote + default branch, normalising ssh/https remotes. GitHub +
   * GitLab (which uses `/-/blob/`) are handled; other hosts fall through to the
   * GitHub-style `/blob/` path. Returns null when not in a git-linked workspace
   * or no note is open.
   */
  function activeGitUrl(): string | null {
    const folder = ws.currentFolder;
    const tab = tabs.activeTab;
    if (!folder || !tab?.filePath) return null;
    const remote = ghSync.status?.remote_url ?? '';
    // host + owner/repo from either git@host:owner/repo.git or https://host/owner/repo(.git)
    const m = remote.match(/(?:@|:\/\/)([^/:]+)[:/]([^/]+)\/(.+?)(?:\.git)?$/i);
    if (!m) return null;
    const [, host, owner, repo] = m;
    const branch = 'main';
    const sep = tab.filePath.includes('\\') ? '\\' : '/';
    const folderNorm = folder.endsWith(sep) ? folder : folder + sep;
    if (!tab.filePath.startsWith(folderNorm)) return null;
    const rel = tab.filePath
      .slice(folderNorm.length)
      .split('\\')
      .join('/')
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    const blobSeg = /gitlab/i.test(host) ? '/-/blob/' : '/blob/';
    return `https://${host}/${owner}/${repo}${blobSeg}${branch}/${rel}`;
  }

  /**
   * The active tab with the editor's last keystrokes in `content`. CodeMirror
   * syncs doc→tab.content on a 350ms debounce, so a command that reads the
   * text right after typing saw the old document — and the transforms then
   * wrote that back over what had just been typed (5.0 regression run, F-5).
   * Same flush `saveTab` does.
   */
  function freshActiveTab() {
    window.dispatchEvent(new Event('solomd:flush-content-sync'));
    return tabs.activeTab;
  }

  /** Replace the active editor's content (used for the Chinese conversion commands). */
  function transformActive(fn: (s: string) => string, successMsg: string) {
    const t = freshActiveTab();
    if (!t) {
      toasts.warning('No active document');
      return;
    }
    const next = fn(t.content);
    tabs.setContent(t.id, next);
    toasts.success(successMsg);
  }

  /** Same, for the transforms whose dictionaries are loaded on demand. */
  async function transformActiveLazy(
    pick: (m: typeof import('../lib/chinese-convert')) => (s: string) => string,
    successMsg: string,
  ) {
    transformActive(pick(await loadChineseConvert()), successMsg);
  }

  function buildUserPluginCommands(): Command[] {
    return getUserPlugins()
      .filter((p) => p.enabled && !isPluginPendingTrust(p) && Array.isArray(p.transforms))
      .flatMap((plugin) =>
        (plugin.transforms || []).map((tf) => ({
          id: `plugin.${plugin.id}.${tf.id}`,
          title: tf.title || `${plugin.name}: ${tf.id}`,
          hint: tf.hint || plugin.name,
          run: async () => {
            const t = freshActiveTab();
            if (!t) {
              toasts.warning('No active document');
              return;
            }
            try {
              const res = await runUserTransform(tf, t.content, {
                title: t.fileName,
                filePath: t.filePath,
                capabilities: plugin.capabilities,
                plugin,
              });
              if (res.content !== t.content) {
                tabs.setContent(t.id, res.content);
              }
              toasts.success(res.message);
            } catch (e) {
              toasts.error(`Plugin failed: ${e}`);
            }
          },
        })),
      );
  }

  const all: Command[] = [
    { id: 'file.new', title: 'New Markdown File', shortcut: kb('file.new'), run: () => files.newFile() },
    { id: 'file.newText', title: 'New Plain Text File', shortcut: kb('file.newText'), run: () => files.newTextFile() },
    {
      // #338 — create in the folder selected in the file tree (the selected
      // file's folder for a file), named inline like the tree's own ＋. With
      // no folder open there is no tree to name it in, so it is a plain new
      // note.
      id: 'file.newInFolder',
      title: 'New Note in Selected Folder',
      shortcut: kb('file.newInFolder'),
      run: () => {
        if (!ws.currentFolder) return void files.newFile();
        if (!settings.showFileTree) settings.toggleFileTree();
        requestNewFileInTree();
      },
    },
    {
      // #322 — New Note from Template…
      id: 'file.newFromTemplate',
      title: 'New Note from Template…',
      shortcut: kb('file.newFromTemplate'),
      run: () => {
        window.dispatchEvent(new CustomEvent('solomd:open-template-picker'));
      },
    },
    { id: 'file.open', title: 'Open File…', shortcut: kb('file.open'), run: () => files.openFile() },
    { id: 'file.save', title: 'Save', shortcut: kb('file.save'), run: () => files.saveActive() },
    { id: 'file.saveAs', title: 'Save As…', shortcut: kb('file.saveAs'), run: () => files.saveActiveAs() },
    { id: 'file.saveAll', title: 'Save All', shortcut: kb('file.saveAll'), run: () => files.saveAll() },
    {
      id: 'file.openFolder',
      title: 'Open Folder…',
      hint: 'Browse files in the sidebar',
      run: () => files.openFolder(),
    },
    { id: 'file.closeTab', title: 'Close Tab', shortcut: kb('file.closeTab'), run: () => tabs.activeId && files.closeTabSafe(tabs.activeId) },
    { id: 'tab.reopenClosed', title: 'Reopen Closed Tab', shortcut: kb('tab.reopenClosed'), run: () => void files.reopenClosedTab() },

    // v4.0.3 — Open active document in system default editor
    {
      id: 'file.openExternal',
      title: 'Open in External Editor',
      shortcut: kb('file.openExternal'),
      hint: 'Open file with system default editor',
      run: async () => {
        const tab = useTabsStore().activeTab;
        const path = tab?.filePath;
        if (!path) {
          toasts.warning('Save the file first before opening in an external editor');
          return;
        }
        try {
          await openPath(path);
        } catch (e) {
          toasts.warning(`Failed: ${e}`);
        }
      },
    },
    {
      id: 'file.copyPath',
      title: 'Copy File Path',
      shortcut: kb('file.copyPath'),
      hint: 'Copy the active document’s full file path to clipboard',
      run: async () => {
        const tab = useTabsStore().activeTab;
        const path = tab?.filePath;
        if (!path) {
          toasts.warning(settings.language === 'zh' ? '请先保存文件再复制路径' : 'Save the file first before copying its path');
          return;
        }
        try {
          await writeText(path);
          toasts.success(settings.language === 'zh' ? '文件路径已复制' : 'File path copied to clipboard');
        } catch {
          try {
            await navigator.clipboard?.writeText?.(path);
            toasts.success(settings.language === 'zh' ? '文件路径已复制' : 'File path copied to clipboard');
          } catch (e) {
            toasts.error(`${e}`);
          }
        }
      },
    },
    ...(!isMobile()
      ? [
          {
            id: 'file.openInNewWindow',
            title: 'Open in New Window',
            hint: 'Open the active document in a separate SoloMD window',
            run: () => {
              const tab = useTabsStore().activeTab;
              const path = tab?.filePath;
              if (!path) {
                toasts.warning(settings.language === 'zh' ? '请先保存文件再在新窗口中打开' : 'Save the file first before opening in a new window');
                return;
              }
              files.spawnAuxWindow(path);
            },
          },
        ]
      : []),

    { id: 'view.editor', title: 'View: Edit Only', run: () => settings.setViewMode('edit') },
    { id: 'view.split', title: 'View: Split', run: () => settings.setViewMode('split') },
    { id: 'view.preview', title: 'View: Preview Only', run: () => settings.setViewMode('preview') },
    { id: 'view.togglePreview', title: 'View: Toggle Preview Mode', shortcut: kb('view.togglePreview'), run: () => settings.togglePreviewMode() },
    { id: 'view.mindmap', title: 'View: Mindmap View', run: () => settings.setViewMode('mindmap') },
    { id: 'view.toggleMindmap', title: 'View: Toggle Mindmap View', shortcut: kb('view.toggleMindmap'), run: () => settings.toggleMindmapMode() },
    { id: 'view.cycleView', title: 'View: Cycle Mode', shortcut: kb('view.cycleView'), run: () => settings.cycleViewMode() },
    { id: 'view.toggleLiveEdit', title: 'View: Toggle Live Edit / Edit Only', shortcut: kb('view.toggleLiveEdit'), run: () => settings.toggleLiveEditSource() },
    { id: 'view.toggleOutline', title: 'View: Toggle Outline', shortcut: kb('view.toggleOutline'), run: () => { const tabs = useTabsStore(); if (tabs.activeId) tabs.toggleOutline(tabs.activeId); } },
    { id: 'view.toggleFileTree', title: 'View: Toggle File Tree', shortcut: kb('view.toggleFileTree'), run: () => settings.toggleFileTree() },
    { id: 'view.toggleRightSidebar', title: 'View: Toggle Right Sidebar', hint: 'Hide / show the Outline / Backlinks / Tags / History / Agent strip without losing per-pane preferences', shortcut: kb('view.toggleRightSidebar'), run: () => settings.toggleRightSidebar() },
    { id: 'view.toggleAgentPanel', title: 'View: Toggle Agent Panel', hint: 'Right-side chat-with-vault panel — streamed multi-turn AI with tool-call cards, persisted run history, and trace replay', run: () => settings.toggleAgentPanel() },
    { id: 'view.toggleBacklinks', title: 'View: Toggle Backlinks Pane', run: () => settings.toggleBacklinks() },
    { id: 'view.relationships', title: 'View: Toggle Relationships Pane', hint: 'Typed relationships — forward edges authored in YAML front matter plus computed inverses (Referenced by)', run: () => settings.toggleRelationships() },
    { id: 'view.toggleTagsPanel', title: 'View: Toggle Tags Pane', run: () => settings.toggleTagsPanel() },
    {
      id: 'view.toggleTasksPanel',
      title: 'View: Toggle Tasks Pane',
      hint: 'Every unfinished `- [ ]` in this workspace, grouped by file',
      run: () => settings.toggleTasksPanel(),
    },
    { id: 'view.toggleNeighborhood', title: 'View: Toggle Neighborhood Pane', hint: 'Per-note relationship explorer — frontmatter wikilink groups, inverse relationships, and backlinks; click to open, ⌘/Ctrl-click to pivot', run: () => settings.toggleNeighborhood() },
    { id: 'view.toggleTypesPanel', title: 'View: Toggle Types Pane', hint: 'Type-driven sidebar — notes with `type:<Name>` grouped into collapsible first-class sections (types-as-lenses)', run: () => settings.toggleTypesPanel() },
    { id: 'type.create', title: 'Types: New Type…', hint: 'Create a type-definition note (`type: Type`) so its members get a first-class sidebar section', run: () => { settings.rightSidebarHidden = false; if (!settings.showTypesPanel) { settings.toggleTypesPanel(); } else { settings.setActiveRightTab('types'); } createTypeRequested.value = true; } },
    { id: 'view.toggleHistoryPanel', title: 'View: Toggle History Pane', hint: 'Show / hide the per-note version history pane (does not disable Auto-Git)', run: () => settings.toggleHistoryPanel() },
    { id: 'view.toggleInspector', title: 'View: Toggle Properties Inspector', shortcut: kb('view.toggleInspector'), hint: 'Edit the active note’s YAML frontmatter as typed properties (text / number / date / status / tags / relation)', run: () => settings.toggleInspector() },
    { id: 'view.resetSidebarPanes', title: 'View: Reset Sidebar Pane Heights', hint: 'Clear stored per-pane heights so the right sidebar returns to even-share flex layout', run: () => settings.clearRightSidebarPaneHeights() },
    { id: 'view.toggleWrap', title: 'View: Toggle Word Wrap', run: () => settings.toggleWordWrap() },
    { id: 'view.toggleLineNumbers', title: 'View: Toggle Line Numbers', run: () => settings.toggleLineNumbers() },
    { id: 'view.toggleTheme', title: 'View: Toggle Theme', run: () => settings.toggleTheme() },
    { id: 'view.toggleLivePreview', title: 'View: Toggle Live Preview / Raw Source (Markdown)', run: () => settings.toggleLivePreview() },
    { id: 'view.toggleSpellCheck', title: 'View: Toggle Spell Check', run: () => settings.toggleSpellCheck() },
    { id: 'view.toggleFocusMode', title: 'View: Toggle Focus Mode', shortcut: kb('view.toggleFocusMode'), run: () => settings.toggleFocusMode() },
    { id: 'view.toggleToolbar', title: 'View: Show / Hide Toolbar Buttons', shortcut: kb('view.toggleToolbar'), run: () => settings.toggleToolbarHidden() },
    { id: 'view.toggleFormatBar', title: 'View: Show / Hide Formatting Toolbar', run: () => settings.toggleFormatBar() },
    { id: 'view.toggleMenuBar', title: 'View: Show / Hide Menu Bar', run: () => settings.toggleHideMenuBar() },
    { id: 'view.toggleTypewriter', title: 'View: Toggle Typewriter Mode', shortcut: kb('view.toggleTypewriter'), run: () => settings.toggleTypewriterMode() },
    { id: 'view.zoomUiIn', title: 'UI: Zoom In', shortcut: kb('view.zoomUiIn'), run: () => settings.zoomIn() },
    { id: 'view.zoomUiOut', title: 'UI: Zoom Out', shortcut: kb('view.zoomUiOut'), run: () => settings.zoomOut() },
    { id: 'view.zoomUiReset', title: 'UI: Reset Zoom', shortcut: kb('view.zoomUiReset'), run: () => settings.resetZoom() },
    { id: 'view.zoomEditorIn', title: 'Editor: Zoom In', shortcut: kb('view.zoomEditorIn'), run: () => settings.editorFontIn() },
    { id: 'view.zoomEditorOut', title: 'Editor: Zoom Out', shortcut: kb('view.zoomEditorOut'), run: () => settings.editorFontOut() },
    { id: 'view.zoomEditorReset', title: 'Editor: Reset Zoom', shortcut: kb('view.zoomEditorReset'), run: () => settings.resetEditorFontSize() },
    // bug/C2 — these four lost their toolbar buttons (reading-mode button,
    // fit-width toggle, the pomodoro chevron, the gear), so the palette has
    // to carry them. Settings / reading mode also have a chord.
    { id: 'view.toggleReading', title: 'View: Toggle Reading Mode', shortcut: kb('view.toggleReading'), run: () => settings.toggleReadingMode() },
    { id: 'view.toggleFitWidth', title: 'View: Toggle Preview Fit Width', run: () => settings.togglePreviewFitWidth() },
    { id: 'view.togglePdfPageBreaks', title: 'View: Toggle PDF Page-Break Reference Lines', run: () => settings.toggleShowPdfPageBreaks() },
    { id: 'view.toggleAlwaysOnTop', title: 'View: Toggle Always on Top', shortcut: kb('view.toggleAlwaysOnTop'), run: () => settings.toggleAlwaysOnTop() },
    { id: 'pomodoro.open', title: 'Writing Session (Pomodoro)…', hint: '25 / 50 / 90 minutes or a custom length', run: () => window.dispatchEvent(new CustomEvent('solomd:open-pomodoro')) },
    { id: 'settings.open', title: 'Settings', shortcut: kb('settings.open'), run: () => window.dispatchEvent(new CustomEvent('solomd:open-settings')) },

    // ---- Tile layout ----
    { id: 'tile.splitRight', title: 'Split Editor Right', shortcut: kb('tile.splitRight'), run: () => tiles.splitPane(tiles.focusedPaneId, 'horizontal') },
    { id: 'tile.splitDown', title: 'Split Editor Down', shortcut: kb('tile.splitDown'), run: () => tiles.splitPane(tiles.focusedPaneId, 'vertical') },
    { id: 'tile.closePane', title: 'Close Pane', run: () => tiles.closePane(tiles.focusedPaneId) },
    { id: 'tile.focusNext', title: 'Focus Next Pane', shortcut: kb('tile.focusNext'), run: () => tiles.focusNextPane() },
    {
      id: 'editor.cursorBack',
      title: 'Navigate Back (Cursor History)',
      shortcut: kb('editor.cursorBack'),
      run: () => window.dispatchEvent(new CustomEvent('solomd:editor-command', { detail: { cmd: 'cursorBack' } })),
    },
    {
      id: 'editor.cursorForward',
      title: 'Navigate Forward (Cursor History)',
      shortcut: kb('editor.cursorForward'),
      run: () => window.dispatchEvent(new CustomEvent('solomd:editor-command', { detail: { cmd: 'cursorForward' } })),
    },
    { id: 'tile.focusPrev', title: 'Focus Previous Pane', shortcut: kb('tile.focusPrev'), run: () => tiles.focusPrevPane() },

    {
      id: 'search.global',
      title: 'Search in Folder…',
      shortcut: kb('search.global'),
      hint: 'Search across all .md / .txt files in the open folder',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-global-search', { detail: { showOnly: true } })),
    },
    {
      id: 'editor.findNext',
      title: 'Find Next',
      shortcut: kb('editor.findNext'),
      run: () => {
        if (
          (settings.viewMode === 'preview' || settings.viewMode === 'reading') &&
          tabs.activeTab?.language === 'markdown'
        ) {
          window.dispatchEvent(
            new CustomEvent('solomd:preview-search', { detail: { paneId: tiles.focusedPaneId, step: 1 } }),
          );
          return;
        }
        window.dispatchEvent(
          new CustomEvent('solomd:editor-find', { detail: { paneId: tiles.focusedPaneId, step: 1 } }),
        );
      },
    },
    {
      id: 'editor.findPrev',
      title: 'Find Previous',
      shortcut: kb('editor.findPrev'),
      run: () => {
        if (
          (settings.viewMode === 'preview' || settings.viewMode === 'reading') &&
          tabs.activeTab?.language === 'markdown'
        ) {
          window.dispatchEvent(
            new CustomEvent('solomd:preview-search', { detail: { paneId: tiles.focusedPaneId, step: -1 } }),
          );
          return;
        }
        window.dispatchEvent(
          new CustomEvent('solomd:editor-find', { detail: { paneId: tiles.focusedPaneId, step: -1 } }),
        );
      },
    },

    {
      id: 'theme.customCss',
      title: 'Theme: Set Custom CSS File…',
      hint: 'Pick a .css file to override SoloMD styles',
      run: async () => {
        const themesDir = await invoke<string>('theme_get_dir').catch(() => undefined);
        const path = await openFileDialog({
          multiple: false,
          defaultPath: themesDir || (await files.filePickerStartDir()),
          filters: [{ name: 'CSS', extensions: ['css'] }],
        });
        if (path && typeof path === 'string') {
          settings.setCustomCssPath(path);
          toasts.success('Custom CSS theme loaded');
        }
      },
    },
    {
      id: 'theme.clearCustomCss',
      title: 'Theme: Clear Custom CSS',
      run: () => {
        settings.setCustomCssPath('');
        toasts.info('Custom CSS theme cleared');
      },
    },

    {
      id: 'cn.s2t',
      title: 'Chinese: Simplified → Traditional',
      hint: 'Convert document content',
      run: () => transformActiveLazy((m) => m.simplifiedToTraditional, 'Converted to Traditional'),
    },
    {
      id: 'cn.t2s',
      title: 'Chinese: Traditional → Simplified',
      run: () => transformActiveLazy((m) => m.traditionalToSimplified, 'Converted to Simplified'),
    },
    {
      id: 'cn.copyPinyin',
      title: 'Chinese: Copy Active Document as Pinyin',
      run: async () => {
        if (!tabs.activeTab) {
          toasts.warning('No active document');
          return;
        }
        const { pinyin } = await loadChineseConvert();
        const t = freshActiveTab();
        if (!t) return;
        await writeText(pinyin(t.content));
        toasts.success('Pinyin copied to clipboard');
      },
    },

    // v2.5 F6: CJK proofread — flag common Chinese typos in the
    // active doc. The actual panel is owned by App.vue; we dispatch
    // a custom event because useCommands has no DOM/component
    // handles (same pattern as `help.markdown` and `search.global`).
    {
      id: 'proofread.cjk',
      title: 'CJK Proofread — flag Chinese typos',
      shortcut: kb('proofread.cjk'),
      hint: 'Half-/full-width punct, 的/地/得 misuse, repeats, spacing',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-cjk-proofread')),
    },

    {
      id: 'editor.find',
      title: 'Find…',
      shortcut: kb('editor.find'),
      hint: 'Open the find & replace bar in the current editor',
      run: () =>
        window.dispatchEvent(
          new CustomEvent('solomd:editor-find', { detail: { paneId: tiles.focusedPaneId } }),
        ),
    },
    {
      id: 'editor.replace',
      title: 'Replace…',
      shortcut: kb('editor.replace'),
      hint: 'Open the find & replace bar with the caret in the replace field',
      run: () =>
        window.dispatchEvent(
          new CustomEvent('solomd:editor-find', { detail: { paneId: tiles.focusedPaneId, replace: true } }),
        ),
    },

    {
      id: 'file.import',
      title: 'Import Documents…',
      shortcut: kb('file.import'),
      hint: 'Convert Word / PDF / HTML / spreadsheets / slides / EPUB into Markdown notes in this workspace',
      run: () => void files.importDocuments(),
    },

    {
      id: 'capture.quick',
      title: 'Quick Capture…',
      hint: 'Open the small capture box and file a note straight into the Inbox',
      run: async () => {
        try {
          await invoke('quick_capture_open');
        } catch (e) {
          toasts.error(`Quick capture failed: ${e}`);
        }
      },
    },

    {
      id: 'editor.formulaEditor',
      title: 'Edit Formula…',
      shortcut: kb('editor.formulaEditor'),
      hint: 'Edit the LaTeX under the cursor with a live preview and a symbol palette, or insert a new formula',
      run: () =>
        window.dispatchEvent(
          new CustomEvent('solomd:edit-formula', { detail: { paneId: tiles.focusedPaneId } }),
        ),
    },

    {
      id: 'insert.table',
      title: 'Insert Table…',
      hint: 'Pick rows × columns from a grid or enter custom table dimensions',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-insert-table-dialog')),
    },

    {
      id: 'editor.tableEditor',
      title: 'Edit Table…',
      shortcut: kb('editor.tableEditor'),
      hint: 'Edit the table under the cursor as a grid — add / move / delete rows and columns, set alignment',
      run: () =>
        window.dispatchEvent(
          new CustomEvent('solomd:edit-table', { detail: { paneId: tiles.focusedPaneId } }),
        ),
    },

    {
      id: 'fold.toggle',
      title: 'Fold: Toggle Section at Cursor',
      shortcut: kb('fold.toggle'),
      hint: 'Collapse (or expand) the heading section the cursor is in',
      run: () => dispatchFold('toggle'),
    },
    {
      id: 'fold.all',
      title: 'Fold: Collapse All Sections',
      shortcut: kb('fold.all'),
      hint: 'Collapse every heading section in this note',
      run: () => dispatchFold('all'),
    },
    {
      id: 'fold.none',
      title: 'Fold: Expand All',
      shortcut: kb('fold.none'),
      hint: 'Expand everything that is folded, including code blocks and tables',
      run: () => dispatchFold('none'),
    },
    ...[1, 2, 3, 4, 5, 6].map((level) => ({
      id: `fold.level${level}`,
      title: `Fold: Show Down to Level ${level}`,
      hint:
        level === 1
          ? 'Collapse the whole outline — only H1 headings stay visible'
          : `Keep headings H1–H${level} visible and fold everything under them`,
      run: () => dispatchFold('level', level),
    })),
    {
      id: 'fold.codeBlocks',
      title: 'Fold: Collapse All Code Blocks',
      hint: 'Collapse every fenced code block into a compact language + line-count summary',
      run: () => dispatchFold('codeBlocks'),
    },
    {
      id: 'fold.unfoldCodeBlocks',
      title: 'Fold: Expand All Code Blocks',
      hint: 'Expand all collapsed code blocks while preserving heading folds',
      run: () => dispatchFold('unfoldCodeBlocks'),
    },

    {
      id: 'editor.insertImage',
      title: 'Insert image…',
      hint: 'Pick an image — it is copied into the note’s attachments folder and a Markdown image link is inserted',
      run: async () => {
        if (!tabs.activeTab) {
          toasts.warning('No active document');
          return;
        }
        const sel = await openFileDialog({
          multiple: false,
          defaultPath: await files.filePickerStartDir(),
          filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tiff'] }],
        });
        if (typeof sel !== 'string') return;
        window.dispatchEvent(
          new CustomEvent('solomd:insert-image-path', {
            detail: { path: sel, paneId: tiles.focusedPaneId },
          }),
        );
      },
    },

    {
      id: 'editor.insertAttachment',
      title: 'Insert attachment…',
      hint: 'Pick any file — it is copied into the note’s attachments folder and a Markdown link is inserted',
      run: async () => {
        if (!tabs.activeTab) {
          toasts.warning('No active document');
          return;
        }
        const sel = await openFileDialog({
          multiple: false,
          defaultPath: await files.filePickerStartDir(),
        });
        if (typeof sel !== 'string') return;
        window.dispatchEvent(
          new CustomEvent('solomd:insert-image-path', {
            detail: { path: sel, paneId: tiles.focusedPaneId },
          }),
        );
      },
    },

    // #296 / #274 — every formatting command, so they are discoverable from
    // the palette and not only by knowing the chord. Titles come from
    // `cmd.fmt.<kind>` in the locale files.
    ...FORMAT_KINDS.map((kind) => ({
      id: `fmt.${kind}`,
      title: `Format: ${kind}`,
      hint: 'Selection, or the word under the cursor. Run again to remove.',
      shortcut: kb(`fmt.${kind}`),
      run: () => window.dispatchEvent(new CustomEvent('solomd:format-markdown', { detail: { kind } })),
    })),

    // Gitee IK8QG3. Acts on the selection, or the word under the caret when
    // there is nothing selected. Shift+F3 cycles lower → UPPER → Title, which
    // is the Word convention most writers already have in their fingers.
    {
      id: 'editor.insertFrontmatter',
      title: 'Insert YAML Frontmatter',
      hint: 'Add or focus leading YAML metadata block (title, date, tags)',
      run: () => window.dispatchEvent(new CustomEvent('solomd:insert-frontmatter')),
    },
    {
      id: 'editor.caseCycle',
      title: 'Cycle Case (lower / UPPER / Title)',
      hint: 'Selection, or the word under the cursor',
      shortcut: kb('editor.caseCycle'),
      run: () => window.dispatchEvent(new CustomEvent('solomd:transform-case', { detail: { mode: 'cycle' } })),
    },
    {
      id: 'editor.convertPunctuation',
      title: 'Convert Punctuation of Selection',
      hint: 'Convert selected text to the Chinese / English punctuation style configured in Settings',
      shortcut: kb('editor.convertPunctuation'),
      run: () => window.dispatchEvent(new CustomEvent('solomd:editor-command', { detail: { cmd: 'convertPunctuation' } })),
    },
    // B4 — Typora-style selection and heading commands. Editor.vue applies
    // them on whichever of its three editors the active pane runs.
    ...(
      [
        ['editor.selectWord', 'Select Word', 'selectWord'],
        ['editor.deleteWord', 'Delete Word', 'deleteWord'],
        ['editor.selectLine', 'Select Line', 'selectLine'],
        ['editor.jumpToSelection', 'Jump to Selection', 'jumpToSelection'],
        ['editor.selectNextOccurrence', 'Add Next Occurrence to Selection', 'selectNextOccurrence'],
        ['editor.selectAllOccurrences', 'Select All Occurrences', 'selectAllOccurrences'],
        ['editor.addCursorAbove', 'Add Cursor Above', 'addCursorAbove'],
        ['editor.addCursorBelow', 'Add Cursor Below', 'addCursorBelow'],
        ['heading.promote', 'Increase Heading Level', 'headingPromote'],
        ['heading.demote', 'Decrease Heading Level', 'headingDemote'],
        ['heading.paragraph', 'Convert to Paragraph', 'headingParagraph'],
        ['heading.autoNumber', 'Auto-Number Headings (1 / 1.1 / 1.1.1)', 'headingAutoNumber'],
      ] as const
    ).map(([id, title, cmd]) => ({
      id,
      title,
      shortcut: kb(id),
      run: () => window.dispatchEvent(new CustomEvent('solomd:editor-command', { detail: { cmd } })),
    })),
    {
      id: 'editor.caseUpper',
      title: 'UPPERCASE',
      hint: 'Selection, or the word under the cursor',
      run: () => window.dispatchEvent(new CustomEvent('solomd:transform-case', { detail: { mode: 'upper' } })),
    },
    {
      id: 'editor.caseLower',
      title: 'lowercase',
      hint: 'Selection, or the word under the cursor',
      run: () => window.dispatchEvent(new CustomEvent('solomd:transform-case', { detail: { mode: 'lower' } })),
    },
    {
      id: 'editor.caseTitle',
      title: 'Title Case',
      hint: 'Selection, or the word under the cursor',
      run: () => window.dispatchEvent(new CustomEvent('solomd:transform-case', { detail: { mode: 'title' } })),
    },

    {
      id: 'editor.insertImageUrl',
      title: 'Image from URL…',
      hint: 'Insert a Markdown image link for an external image URL (image host / 图床)',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-image-url-dialog')),
    },

    {
      id: 'editor.drawing',
      title: 'Draw image…',
      hint: 'Open a drawing canvas (freehand + rectangle / square / circle) and insert the result as an image',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-drawing-dialog')),
    },

    {
      id: 'image.uploadLocalImages',
      title: 'Upload local images to image host…',
      hint: 'Upload every local image in this note to the configured image host and rewrite the links',
      run: () => {
        if (!tabs.activeTab) {
          toasts.warning('No active document');
          return;
        }
        window.dispatchEvent(
          new CustomEvent('solomd:upload-local-images', {
            detail: { paneId: tiles.focusedPaneId },
          }),
        );
      },
    },

    {
      id: 'image.consolidateLocalImages',
      title: 'Consolidate Note Images to Attachments Folder…',
      hint: 'Move temp images and copy external local images into this note’s configured attachments folder',
      run: () => {
        void files.consolidateActiveNoteImages();
      },
    },

    {
      id: 'format.markdown',
      title: 'Format Markdown (Prettier)',
      shortcut: kb('format.markdown'),
      hint: 'Reformat the active document — normalize lists, tables, spacing',
      run: async () => {
        const t = freshActiveTab();
        const zh = settings.language === 'zh';
        if (!t) {
          toasts.warning('No active document');
          return;
        }
        if (t.language !== 'markdown') {
          toasts.warning(zh ? '格式化仅支持 Markdown 文件' : 'Format works on Markdown files only');
          return;
        }
        try {
          const src = t.content;
          const next = await formatMarkdown(src);
          // Prettier loads on first use: anything typed while it did would be
          // overwritten by a result formatted from the older text.
          if (freshActiveTab()?.id !== t.id || t.content !== src) {
            toasts.info(zh ? '格式化期间文档已更改 — 请再次运行格式化' : 'The document changed while formatting — run Format again');
            return;
          }
          if (next === src) {
            toasts.info(zh ? '文档已是格式化状态' : 'Already formatted');
            return;
          }
          tabs.setContent(t.id, next);
          toasts.success(zh ? '格式化完成' : 'Formatted');
        } catch (e) {
          console.error('format failed', e);
          toasts.warning(zh ? '格式化失败 — 请检查语法' : 'Format failed — check syntax');
        }
      },
    },

    // ---- AI text cleanup ----
    {
      id: 'clean.aiArtifacts',
      title: 'Clean AI Artifacts (smart quotes, em-dashes, invisible chars)',
      hint: 'Strip junk Unicode that LLM chat interfaces leak into copied text',
      run: () => transformActive(cleanAIArtifacts, 'AI artifacts cleaned'),
    },
    {
      id: 'clean.stripMarkdown',
      title: 'Strip All Markdown to Plain Text',
      hint: 'Remove headings, bold, lists, code fences — leave only prose',
      run: () => transformActive(stripMarkdownToPlain, 'Stripped to plain text'),
    },

    { id: 'export.html', title: 'Export to HTML…', run: () => exporter.exportHtml() },
    { id: 'export.docx', title: 'Export to Word (DOCX)…', run: () => exporter.exportDocx() },
    // Gitee IK8QJQ — the raster/text distinction decides whether the output
    // is searchable, so it belongs in the palette too, not just the toolbar.
    { id: 'export.pdfPrint', title: 'Export to PDF (text)…', hint: 'real selectable text, via system print', shortcut: kb('export.pdfPrint'), run: () => exporter.exportPdfPrint() },
    { id: 'file.print', title: 'Print…', hint: 'Open the system print dialog', shortcut: kb('file.print'), run: () => exporter.printDocument() },
    { id: 'export.pdf', title: 'Export to PDF (image)…', hint: 'rasterised, text not selectable', run: () => exporter.exportPdf() },
    { id: 'export.image', title: 'Export to Image (PNG)…', run: () => exporter.exportImage() },
    { id: 'export.custom', title: 'Custom / Batch Export…', hint: 'export current file or entire folder to a custom directory', shortcut: kb('export.custom'), run: () => exporter.openCustomExportDialog() },
    { id: 'export.epub', title: 'Export to EPUB…', hint: 'via Pandoc', run: () => pandoc.exportTo('epub') },
    { id: 'export.odt', title: 'Export to ODT…', hint: 'via Pandoc', run: () => pandoc.exportTo('odt') },
    { id: 'export.latex', title: 'Export to LaTeX…', hint: 'via Pandoc', run: () => pandoc.exportTo('latex') },
    { id: 'export.rtf', title: 'Export to RTF…', hint: 'via Pandoc', run: () => pandoc.exportTo('rtf') },
    { id: 'export.pandocCustom', title: 'Export via Pandoc Template…', run: () => pandoc.exportTo('custom') },
    { id: 'export.copyHtml', title: 'Copy as HTML', shortcut: kb('export.copyHtml'), run: () => exporter.copyAsHtml() },
    { id: 'export.copyWord', title: 'Copy as Word', shortcut: kb('export.copyWord'), run: () => exporter.copyAsWord() },
    { id: 'export.copyPlain', title: 'Copy as Plain Text', run: () => exporter.copyAsPlainText() },
    { id: 'export.copyMd', title: 'Copy as Markdown', shortcut: kb('export.copyMd'), run: () => exporter.copyAsMarkdown() },
    { id: 'export.copyImage', title: 'Copy as Image (PNG)', run: () => exporter.copyAsImage() },
    {
      id: 'workspace.cleanUnusedAssets',
      title: 'Clean Up Unused Images & Attachments…',
      hint: 'Scan attachment folders (_assets, *.assets, assets, attachments, images, custom) & loose images for unreferenced files — 清理未引用的图片与附件',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-unused-assets')),
    },
    {
      id: 'publish.open',
      title: 'Publish to Social / Blog…',
      hint: 'Publish current note via installed plugins (CNBlogs, WeChat MP, Xiaohongshu, Toutiao, WordPress / Unzoo) — 一键发布到博客与社交平台',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-publish-modal')),
    },

    {
      id: 'daily.openToday',
      title: "Open Today's Daily Note",
      shortcut: kb('daily.openToday'),
      hint: 'Create / open today\'s note in the workspace daily folder',
      run: () => daily.openTodayNote(),
    },
    {
      id: 'daily.openYesterday',
      title: "Open Yesterday's Daily Note",
      run: () => daily.openYesterday(),
    },
    {
      id: 'daily.openTomorrow',
      title: "Open Tomorrow's Daily Note",
      run: () => daily.openTomorrow(),
    },
    {
      id: 'tags.refresh',
      title: 'Refresh Tag Index',
      run: () => useWorkspaceIndexStore().rescan(),
    },
    {
      id: 'bases.open',
      title: 'Workspace: Properties Table (Bases)',
      hint: 'Browse all notes as a sortable / filterable table',
      run: () => bases.openBases(),
    },
    {
      id: 'views.toggle',
      title: 'View: Toggle Saved Views Panel',
      hint: 'Show / hide the Saved Views section in the left sidebar',
      run: () => settings.toggleViewsPanel(),
    },
    {
      id: 'view.toggleSnippets',
      title: 'View: Toggle Snippets Panel',
      hint: 'Show / hide the Snippets panel in the sidebar',
      run: () => settings.toggleSnippetsPanel(),
    },
    {
      id: 'views.create',
      title: 'View: Create Saved View…',
      hint: 'Define a persistent filtered note list (saved to .solomd/views/)',
      run: () => savedViews.newView(),
    },
    {
      id: 'history.initWorkspace',
      title: 'History: Initialize Git History',
      hint: 'Run `git init` + initial commit of all .md/.txt files in this workspace',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning('Open a folder first');
          return;
        }
        try {
          await gh.init(ws.currentFolder);
          toasts.success('Git history initialized');
        } catch (e) {
          toasts.warning(`Init failed: ${e}`);
        }
      },
    },
    {
      id: 'history.commitNow',
      title: 'History: Save Snapshot Now',
      hint: 'Force an auto-commit immediately (skips the debounce window)',
      run: () => auto.commitNow(),
    },
    {
      id: 'history.toggleAutoGit',
      title: 'History: Toggle Auto-Commit on Save',
      run: () => settings.toggleAutoGit(),
    },

    // v2.6 — GitHub sync command-palette entries.
    {
      id: 'sync.pushNow',
      title: 'GitHub Sync: Push Now',
      hint: 'Push commits to the linked GitHub repo, even if auto-push is off',
      run: () => ghSyncOps.pushNow(),
    },
    {
      id: 'sync.pullNow',
      title: 'GitHub Sync: Pull Now',
      hint: 'Fetch + merge / fast-forward from the linked GitHub repo',
      run: () => ghSyncOps.pullNow(),
    },
    {
      id: 'sync.copyShareLink',
      title: 'GitHub Sync: Copy Share Link for This Note',
      hint: 'Public share via solomd.app/share — works only for public repos',
      run: async () => {
        const url = activeShareUrl();
        if (!url) {
          toasts.warning(
            'Open a note in a GitHub-linked workspace first, then push it.',
          );
          return;
        }
        await writeText(url);
        toasts.success('Share link copied. Note must be in a public GitHub repo to render.');
      },
    },
    {
      id: 'note.copyGitUrl',
      title: 'Copy Note Git URL',
      hint: 'Copy the repository-backed URL (host/owner/repo/blob/main/path) for the active note',
      run: async () => {
        const url = activeGitUrl();
        if (!url) {
          toasts.warning('Open a note in a Git-linked workspace first.');
          return;
        }
        await writeText(url);
        toasts.success('Git URL copied to clipboard.');
      },
    },
    {
      id: 'sync.webdavPush',
      title: 'WebDAV Sync: Upload Workspace Now',
      hint: 'Upload all notes and attachments in the current folder to the configured WebDAV server',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        if (!settings.webdavUrl.trim()) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(settings.language === 'zh' ? '请先在设置 › 同步中配置 WebDAV 服务器地址' : 'Configure your WebDAV server URL in Settings › Sync first');
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ uploaded: number }>('webdav_push_workspace', {
            workspace: ws.currentFolder,
            url: settings.webdavUrl,
            username: settings.webdavUsername,
            password: settings.webdavPassword,
            remotePath: settings.webdavRemotePath,
            encrypted: settings.webdavEncrypted,
            passphrase: settings.webdavPassphrase,
            triggerReason: '客户端手工执行同步上传',
          });
          clearSyncAuthIssue('webdav');
          window.dispatchEvent(new CustomEvent('solomd:tree-order-synced', { detail: { workspace: ws.currentFolder } }));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(
            settings.language === 'zh'
              ? `WebDAV 上传完成（共上传 ${res.uploaded} 个文件）`
              : `WebDAV upload complete (${res.uploaded} files uploaded)`,
          );
        } catch (e) {
          if (!(await guideManualSyncAuthError('webdav', e))) {
            toasts.warning(`WebDAV: ${e}`);
          }
        }
      },
    },
    {
      id: 'sync.webdavPull',
      title: 'WebDAV Sync: Download Workspace Now',
      hint: 'Download notes and attachments from the configured WebDAV server into the current folder',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        if (!settings.webdavUrl.trim()) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(settings.language === 'zh' ? '请先在设置 › 同步中配置 WebDAV 服务器地址' : 'Configure your WebDAV server URL in Settings › Sync first');
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ downloaded: number; message?: string }>('webdav_pull_workspace', {
            workspace: ws.currentFolder,
            url: settings.webdavUrl,
            username: settings.webdavUsername,
            password: settings.webdavPassword,
            remotePath: settings.webdavRemotePath,
            encrypted: settings.webdavEncrypted,
            passphrase: settings.webdavPassphrase,
            autoWorkspaceSubdir: settings.webdavAutoSubdir,
            categorizeFiles: settings.webdavCategorizeFiles,
            maxVersions: settings.syncMaxVersions,
            triggerReason: '客户端手工执行同步下载',
          });
          clearSyncAuthIssue('webdav');
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(
            res.message ||
              (settings.language === 'zh'
                ? `WebDAV 下载完成（共更新 ${res.downloaded} 个文件）`
                : `WebDAV download complete (${res.downloaded} files updated)`),
          );
          if (/(?:冲突|conflict)/i.test(res.message || '')) {
            window.dispatchEvent(new CustomEvent('solomd:open-sync-conflicts'));
          }
        } catch (e) {
          if (!(await guideManualSyncAuthError('webdav', e))) {
            toasts.warning(`WebDAV: ${e}`);
          }
        }
      },
    },
    {
      id: 'sync.webdavSettings',
      title: 'WebDAV Sync: Settings…',
      hint: 'Configure WebDAV server URL, credentials, and remote directory',
      run: () => window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } })),
    },
    {
      id: 'sync.cloudApiPush',
      title: 'Cloud Drive API: Upload to Cloud Server',
      hint: 'Upload the current workspace directly via the configured Cloud Drive API',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        const token =
          settings.cloudApiProvider === 'r2'
            ? settings.cloudR2Endpoint.trim() &&
              settings.cloudR2Bucket.trim() &&
              settings.cloudR2AccessKeyId.trim() &&
              settings.cloudR2SecretAccessKey.trim()
              ? JSON.stringify({
                  endpoint: settings.cloudR2Endpoint.trim(),
                  bucket: settings.cloudR2Bucket.trim(),
                  access_key_id: settings.cloudR2AccessKeyId.trim(),
                  secret_access_key: settings.cloudR2SecretAccessKey.trim(),
                })
              : ''
            : settings.cloudApiToken.trim();
        if (!token) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(
            settings.language === 'zh'
              ? '请先在设置 › 同步中配置网盘直连 API 凭据'
              : 'Configure your Cloud Drive API credentials in Settings › Sync first',
          );
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ uploaded: number; message: string }>('cloud_api_push_workspace', {
            workspace: ws.currentFolder,
            provider: settings.cloudApiProvider,
            accessToken: token,
            remotePath: settings.cloudApiRemotePath || '/SoloMD',
            passphrase: settings.cloudApiPassphrase,
            syncMode: settings.cloudApiSyncMode,
            encrypted: settings.cloudApiEncrypted,
            autoWorkspaceSubdir: settings.cloudApiAutoSubdir,
            categorizeFiles: settings.cloudApiCategorizeFiles,
            maxVersions: settings.syncMaxVersions,
            triggerReason: '客户端手工执行同步上传',
          });
          clearSyncAuthIssue('cloud_api');
          window.dispatchEvent(new CustomEvent('solomd:tree-order-synced', { detail: { workspace: ws.currentFolder } }));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(res.message);
        } catch (e) {
          if (!(await guideManualSyncAuthError('cloud_api', e, settings.cloudApiProvider))) {
            toasts.warning(`Cloud API: ${e}`);
          }
        }
      },
    },
    {
      id: 'sync.cloudApiPull',
      title: 'Cloud Drive API: Download from Cloud Server',
      hint: 'Download and restore the current workspace from the configured Cloud Drive API',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        const token =
          settings.cloudApiProvider === 'r2'
            ? settings.cloudR2Endpoint.trim() &&
              settings.cloudR2Bucket.trim() &&
              settings.cloudR2AccessKeyId.trim() &&
              settings.cloudR2SecretAccessKey.trim()
              ? JSON.stringify({
                  endpoint: settings.cloudR2Endpoint.trim(),
                  bucket: settings.cloudR2Bucket.trim(),
                  access_key_id: settings.cloudR2AccessKeyId.trim(),
                  secret_access_key: settings.cloudR2SecretAccessKey.trim(),
                })
              : ''
            : settings.cloudApiToken.trim();
        if (!token) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(
            settings.language === 'zh'
              ? '请先在设置 › 同步中配置网盘直连 API 凭据'
              : 'Configure your Cloud Drive API credentials in Settings › Sync first',
          );
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ downloaded: number; message: string }>('cloud_api_pull_workspace', {
            workspace: ws.currentFolder,
            provider: settings.cloudApiProvider,
            accessToken: token,
            remotePath: settings.cloudApiRemotePath || '/SoloMD',
            passphrase: settings.cloudApiPassphrase,
            syncMode: settings.cloudApiSyncMode,
            encrypted: settings.cloudApiEncrypted,
            autoWorkspaceSubdir: settings.cloudApiAutoSubdir,
            categorizeFiles: settings.cloudApiCategorizeFiles,
            maxVersions: settings.syncMaxVersions,
            triggerReason: '客户端手工执行同步下载',
          });
          clearSyncAuthIssue('cloud_api');
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(res.message);
          if (/(?:冲突|conflict)/i.test(res.message || '')) {
            window.dispatchEvent(new CustomEvent('solomd:open-sync-conflicts'));
          }
        } catch (e) {
          if (!(await guideManualSyncAuthError('cloud_api', e, settings.cloudApiProvider))) {
            toasts.warning(`Cloud API: ${e}`);
          }
        }
      },
    },
    {
      id: 'sync.cloudVaultPush',
      title: 'Local Cloud Folder: Upload to Sync Folder',
      hint: 'Upload the current workspace to the configured local cloud sync directory',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        if (!settings.cloudVaultDir.trim()) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(
            settings.language === 'zh'
              ? '请先在设置 › 同步中配置本地网盘同步目录'
              : 'Configure your local cloud sync folder in Settings › Sync first',
          );
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ uploaded: number; message: string }>('cloud_vault_push_workspace', {
            workspace: ws.currentFolder,
            vaultDir: settings.cloudVaultDir,
            passphrase: settings.cloudVaultPassphrase,
            encrypted: settings.cloudVaultEncrypted,
            autoWorkspaceSubdir: settings.cloudVaultAutoSubdir,
            categorizeFiles: settings.cloudVaultCategorizeFiles,
            maxVersions: settings.syncMaxVersions,
            triggerReason: '客户端手工执行同步上传',
          });
          clearSyncAuthIssue('local_vault');
          window.dispatchEvent(new CustomEvent('solomd:tree-order-synced', { detail: { workspace: ws.currentFolder } }));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(res.message);
        } catch (e) {
          if (!(await guideManualSyncAuthError('local_vault', e))) {
            toasts.warning(`Cloud Folder: ${e}`);
          }
        }
      },
    },
    {
      id: 'sync.cloudVaultPull',
      title: 'Local Cloud Folder: Restore from Sync Folder',
      hint: 'Restore the current workspace from the configured local cloud sync directory',
      run: async () => {
        if (!ws.currentFolder) {
          toasts.warning(settings.language === 'zh' ? '请先打开一个工作区文件夹' : 'Open a workspace folder first');
          return;
        }
        if (!settings.cloudVaultDir.trim()) {
          window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'sync' } }));
          toasts.info(
            settings.language === 'zh'
              ? '请先在设置 › 同步中配置本地网盘同步目录'
              : 'Configure your local cloud sync folder in Settings › Sync first',
          );
          return;
        }
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const res = await invoke<{ downloaded: number; message: string }>('cloud_vault_pull_workspace', {
            workspace: ws.currentFolder,
            vaultDir: settings.cloudVaultDir,
            passphrase: settings.cloudVaultPassphrase,
            encrypted: settings.cloudVaultEncrypted,
            autoWorkspaceSubdir: settings.cloudVaultAutoSubdir,
            categorizeFiles: settings.cloudVaultCategorizeFiles,
            maxVersions: settings.syncMaxVersions,
            triggerReason: '客户端手工执行同步下载',
          });
          clearSyncAuthIssue('local_vault');
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
          window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
          toasts.success(res.message);
          if (/(?:冲突|conflict)/i.test(res.message || '')) {
            window.dispatchEvent(new CustomEvent('solomd:open-sync-conflicts'));
          }
        } catch (e) {
          if (!(await guideManualSyncAuthError('local_vault', e))) {
            toasts.warning(`Cloud Folder: ${e}`);
          }
        }
      },
    },

    {
      id: 'help.welcomeTour',
      title: 'Open Welcome Tour',
      hint: 'Open in-memory tutorial tabs (Welcome, Syntax, Live Edit, Slideshow)',
      run: () => {
        openWelcomeTour();
        toasts.success(settings.language === 'zh' ? '已打开教程' : 'Welcome tour opened');
      },
    },
    {
      id: 'help.tourWelcome',
      title: 'Welcome Guide',
      hint: 'Open the Welcome tutorial document',
      run: () => openWelcomeTourDoc('welcome'),
    },
    {
      id: 'help.tourSyntax',
      title: 'Markdown Syntax Guide',
      hint: 'Open the Markdown syntax tutorial document',
      run: () => openWelcomeTourDoc('syntax'),
    },
    {
      id: 'help.tourLiveEdit',
      title: 'Live Edit Demo',
      hint: 'Open the Live Edit tutorial document',
      run: () => openWelcomeTourDoc('liveEdit'),
    },
    {
      id: 'help.tourSlideshow',
      title: 'Slideshow Mode Guide',
      hint: 'Open the Slideshow tutorial document',
      run: () => openWelcomeTourDoc('slideshow'),
    },
    {
      id: 'help.markdown',
      title: 'Markdown Cheatsheet',
      shortcut: kb('help.markdown'),
      hint: 'Quick reference for Markdown syntax',
      run: () => {
        // Triggered via App-level event since useCommands has no DOM access.
        window.dispatchEvent(new CustomEvent('solomd:open-help'));
      },
    },
    {
      id: 'view.slideshow',
      title: 'Present Slideshow',
      shortcut: kb('view.slideshow'),
      hint: 'Render the active document as a fullscreen slideshow (split on `---`)',
      run: async () => {
        const t = freshActiveTab();
        if (!t) {
          toasts.warning('No active document');
          return;
        }
        try {
          localStorage.setItem('solomd:slideshow:content', t.content || '');
          localStorage.setItem(
            'solomd:slideshow:title',
            t.fileName || 'Untitled',
          );
        } catch {}
        const label = `solomd-slideshow-${Date.now()}`;
        try {
          const win = new WebviewWindow(label, {
            url: '/?slideshow=1',
            title: 'SoloMD — Slideshow',
            width: 1200,
            height: 800,
            decorations: true,
            resizable: true,
          });
          win.once('tauri://error', (e) => console.error('slideshow window error', e));
        } catch (e) {
          console.error('failed to open slideshow', e);
          toasts.warning('Failed to open slideshow window');
        }
      },
    },
    {
      id: 'window.new',
      title: 'New Window',
      shortcut: kb('window.new'),
      run: async () => {
        try {
          await openNewWindow();
        } catch (e) {
          console.error('failed to create window', e);
          toasts.warning('Failed to open a new window');
        }
      },
    },

    // v4.6 F6 — Inbox workflow command-palette entries.
    {
      id: 'inbox.open',
      title: 'Open Inbox',
      hint: 'Review notes flagged `inbox: true` — Week / Month / All, ⌘E to organize & advance',
      run: () => {
        if (!settings.inboxWorkflowEnabled) {
          toasts.info('Enable the Inbox workflow in Settings first');
          return;
        }
        inboxView.openInbox();
      },
    },
    {
      id: 'inbox.organizeAndAdvance',
      title: 'Inbox: Mark Organized & Advance',
      shortcut: kb('inbox.toggle'),
      hint: 'Set `inbox: false` on the active note and jump to the next inbox note',
      run: () => {
        if (!settings.inboxWorkflowEnabled) {
          inbox.toggleActive();
          return;
        }
        void inbox.organizeAndAdvance();
      },
    },
  ];
  all.push(...buildUserPluginCommands());

  // App Store builds strip AI / Agent commands (Apple 3.1.1).
  const built = IS_APP_STORE_BUILD
    ? all.filter((c) => c.id !== 'view.toggleAgentPanel')
    : all;

  // #230 — Android has no libgit2, so every `history.*` / `sync.*` entry would
  // resolve to a `Command … not found`. Keep them out of the palette entirely
  // rather than letting the user find a command that can only fail.
  // Quick capture is a desktop window opened by an OS-level hotkey; neither
  // half exists on a phone, so the command would only ever fail there.
  const desktopOnly = isMobile()
    ? built.filter((c) => c.id !== 'capture.quick' && c.id !== 'view.toggleAlwaysOnTop')
    : built;
  const finalCommands = !hasGitBackend()
    ? desktopOnly.filter(
        (c) => !c.id.startsWith('history.') && !c.id.startsWith('sync.'),
      )
    : desktopOnly;
  Object.defineProperty(finalCommands, '__refreshPlugins', {
    value: () => [
      ...finalCommands.filter((c) => !c.id.startsWith('plugin.')),
      ...buildUserPluginCommands(),
    ],
    enumerable: false,
  });
  return finalCommands;
}
