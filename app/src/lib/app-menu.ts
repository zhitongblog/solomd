/**
 * The application menu, as data (bug/C1).
 *
 * SoloMD has two menu bars: the native one (macOS menubar, Linux window menu —
 * built in Rust, runner.rs) and the in-app one in the Windows title bar
 * (Toolbar.vue; Windows runs frameless). They used to be two hand-written
 * lists that drifted apart — different items, and accelerators baked in as
 * factory defaults. Now both render this one tree:
 *
 *   文件 · 编辑 · 段落 · 格式 · 导航 · 视图 · 帮助
 *
 * plus the macOS app menu and Window menu, which macOS requires. Every item
 * carries the *action id* whose binding it shows, so the label always reads
 * the chord in effect right now — rebind ⌘B in Settings and the menu follows.
 *
 * Pure: no Vue, no stores, no i18n instance. The caller passes `t`, the
 * overrides and the bits of state the check marks reflect.
 */
import {
  combosFor,
  formatCombo,
  normalizeCombo,
  toTauriAccelerator,
  type KeyOverrides,
} from './keybindings';
import {
  aiRewriteCommandGroups,
  type AiRewriteShortcut,
} from './ai-rewrite-shortcuts';

export type MenuPlatform = 'mac' | 'windows' | 'linux';

export type PredefinedRole =
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
  | 'about' | 'services' | 'hide' | 'hideOthers' | 'showAll' | 'quit'
  | 'minimize' | 'maximize' | 'closeWindow';

export interface MenuItemNode {
  type: 'item';
  /** What a click dispatches (App.vue `dispatchMenuAction`). */
  id: string;
  label: string;
  /** Bindable action whose chord the item shows; defaults to `id`. */
  action?: string;
  /** A chord that is not a rebindable action (the Windows edit keys). */
  fixedShortcut?: string;
  /** macOS-only fixed accelerator, Tauri spelling (preview zoom: ⌃⌘=). */
  fixedNativeAccel?: string;
  /** Show the chord but never put it on a native menu item (see below). */
  noNativeAccel?: boolean;
  /** #884 — single access-key character shown as "(&X)" beside the label. */
  mnemonic?: string;
  checked?: boolean;
  enabled?: boolean;
}
export interface MenuSubmenuNode {
  type: 'submenu';
  id: string;
  label: string;
  /** #884 — access-key character for the submenu title itself. */
  mnemonic?: string;
  items: MenuNode[];
}
export interface MenuPredefinedNode {
  type: 'predefined';
  role: PredefinedRole;
  label?: string;
}
export type MenuNode = MenuItemNode | MenuSubmenuNode | MenuPredefinedNode | { type: 'sep' };

export interface TopMenu {
  id: string;
  label: string;
  items: MenuNode[];
}

export interface MenuState {
  autoSave: boolean;
  viewMode: string;
  focusMode: boolean;
  typewriter: boolean;
  spellCheck: boolean;
  livePreview: boolean;
  fitWidth: boolean;
  dark: boolean;
  theme: string;
  /** Word wrap / line numbers (editor). */
  wordWrap: boolean;
  lineNumbers: boolean;
  /** Auto-commit on save (history). */
  autoGit: boolean;
  /** #604 — Keep window floating above other windows. */
  alwaysOnTop: boolean;
  /** Top toolbar hidden / Markdown formatting bar visible. */
  toolbarHidden?: boolean;
  formatBar?: boolean;
  /** Right-sidebar / left-sidebar pane visibility, for the 面板 check marks. */
  panes: {
    outline: boolean;
    inspector: boolean;
    backlinks: boolean;
    relationships: boolean;
    neighborhood: boolean;
    tags: boolean;
    tasks: boolean;
    snippets?: boolean;
    types: boolean;
    history: boolean;
    savedViews: boolean;
    agent: boolean;
  };
}

export interface MenuContext {
  t: (key: string, params?: Record<string, string | number>) => string;
  overrides: KeyOverrides;
  /** Which menu bar is being built: decides the app/Window menus, Quit, Settings. */
  platform: MenuPlatform;
  /** Whether chords are spelled ⌘⇧K (true) or Ctrl+Shift+K. */
  macKeys: boolean;
  recent: string[];
  themes: { value: string; label: string }[];
  state: MenuState;
  /** App Store builds ship without AI rewrite. */
  aiAvailable: boolean;
  /** #884 — user-defined quick commands for the AI rewrite submenu. */
  aiShortcuts?: AiRewriteShortcut[];
  /** Mac App Store builds may not check for updates themselves. */
  updateCheckAvailable: boolean;
  /** Git history / GitHub sync need libgit2, which Android does not ship. */
  gitAvailable: boolean;
}

const sep = { type: 'sep' } as const;

/** Basename for the recent-files submenu (paths can be either separator). */
function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export const RECENT_LIMIT = 10;
export const VIEW_MODES = ['edit', 'split', 'liveEdit', 'preview', 'mindmap', 'reading'] as const;

/**
 * #884 — submenu under 编辑 → AI 改写选中文字: preset commands, then the
 * user's quick commands, then 自定义提示词…. Each entry carries an access key
 * (mnemonic) so native menus and the in-app menubar can expose it.
 */
function aiRewriteSubmenu(ctx: MenuContext): MenuNode[] {
  const { presets, shortcuts, custom } = aiRewriteCommandGroups(ctx.t, ctx.aiShortcuts);
  const nodes: MenuNode[] = [];
  for (const c of presets) {
    nodes.push({ type: 'item', id: c.commandId, label: c.label, mnemonic: c.mnemonic });
  }
  if (shortcuts.length) {
    nodes.push(sep);
    for (const c of shortcuts) {
      nodes.push({
        type: 'item',
        id: c.commandId,
        label: c.label,
        ...(c.mnemonic ? { mnemonic: c.mnemonic } : {}),
      });
    }
  }
  nodes.push(sep);
  nodes.push({ type: 'item', id: custom.commandId, label: custom.label, mnemonic: custom.mnemonic });
  return nodes;
}

/** Build the whole menu bar for one platform. */
export function buildAppMenu(ctx: MenuContext): TopMenu[] {
  const { t, platform, state } = ctx;
  const mac = platform === 'mac';
  const native = platform !== 'windows';
  const item = (id: string, label: string, extra: Partial<MenuItemNode> = {}): MenuItemNode => ({
    type: 'item', id, label, ...extra,
  });
  const fmt = (kind: string) => item(`fmt.${kind}`, t(`cmd.fmt.${kind}`));

  // Edit keys: the native menus use the OS's own items (they drive the
  // focused field's real undo stack); the Windows menubar drives them itself.
  // muda has no Undo/Redo on GTK (its predefined undo/redo are "Unsupported"
  // on Linux and silently vanish), so Linux gets ordinary items that App.vue
  // routes to the focused editor's history. They carry no native accelerator:
  // a GTK accelerator would swallow Ctrl+Z before the webview sees it, and
  // the keys already work there.
  const nativeEditRole = (role: PredefinedRole) =>
    native && !(platform === 'linux' && (role === 'undo' || role === 'redo'));
  const editKey = (role: PredefinedRole, id: string, label: string, chord: string): MenuNode =>
    nativeEditRole(role)
      ? { type: 'predefined', role, label }
      : item(id, label, { fixedShortcut: chord, ...(native ? { noNativeAccel: true } : {}) });

  const recentItems: MenuNode[] = ctx.recent.length
    ? [
        ...ctx.recent.slice(0, RECENT_LIMIT).map((p, i) => item(`recent.open:${i}`, baseName(p))),
        sep,
        item('recent.clear', t('toolbar.clearRecent')),
      ]
    : [item('recent.none', t('toolbar.noRecent'), { enabled: false })];

  // ---- 文件 File ----
  const file: MenuNode[] = [
    item('file.new', t('menubar.newMd')),
    item('file.newText', t('menubar.newText')),
    item('file.newInFolder', t('cmd.file.newInFolder')),
    item('file.newFromTemplate', t('types.templateLabel')),
    item('window.new', t('menubar.newWindow')),
    item('capture.quick', t('menubar.quickCapture')),
    sep,
    item('file.open', t('menubar.openFile')),
    item('file.openFolder', t('menubar.openFolder')),
    { type: 'submenu', id: 'recent', label: t('menubar.openRecent'), items: recentItems },
    {
      type: 'submenu',
      id: 'daily',
      label: t('menubar.daily'),
      items: [
        item('daily.openToday', t('menubar.dailyToday')),
        item('daily.openYesterday', t('menubar.dailyYesterday')),
        item('daily.openTomorrow', t('menubar.dailyTomorrow')),
      ],
    },
    sep,
    item('file.save', t('menubar.save')),
    item('file.saveAs', t('menubar.saveAs')),
    item('file.saveAll', t('menubar.saveAll')),
    item('file.autoSave', t('menubar.autoSave'), { checked: state.autoSave }),
    sep,
    item('file.import', t('menubar.importDocs')),
    item('image.uploadLocalImages', t('menubar.uploadLocalImages')),
    item('image.consolidateLocalImages', t('imageConsolidate.menuLabel')),
    item('workspace.cleanUnusedAssets', t('unusedAssets.title')),
    item('publish.open', t('publish.menuLabel')),
    {
      type: 'submenu',
      id: 'export',
      label: t('toolbar.export'),
      items: [
        item('export.html', t('toolbar.exportHtml')),
        item('export.docx', t('toolbar.exportDocx')),
        // "PDF (text)" IS the system-print route (C1 listed it twice).
        item('export.pdfPrint', t('toolbar.exportPdfPrint')),
        item('export.pdf', t('toolbar.exportPdf')),
        item('export.image', t('toolbar.exportImage')),
        item('export.custom', t('toolbar.exportCustom')),
        sep,
        // Pandoc-based: they tell the user when Pandoc is not installed.
        item('export.epub', t('cmd.export.epub')),
        item('export.odt', t('cmd.export.odt')),
        item('export.latex', t('cmd.export.latex')),
        item('export.rtf', t('cmd.export.rtf')),
        item('export.pandocCustom', t('cmd.export.pandocCustom')),
        sep,
        item('export.copyHtml', t('cmd.export.copyHtml')),
        item('export.copyWord', t('cmd.export.copyWord')),
        item('export.copyMd', t('cmd.export.copyMd')),
        item('export.copyPlain', t('cmd.export.copyPlain')),
        item('export.copyImage', t('cmd.export.copyImage')),
      ],
    },
    item('file.print', t('menubar.print')),
    sep,
    {
      type: 'submenu',
      id: 'inbox',
      label: t('menubar.inbox'),
      items: [
        item('inbox.open', t('menubar.inboxOpen')),
        item('inbox.toggle', t('cmd.inbox.toggle')),
        item('inbox.organizeAndAdvance', t('menubar.inboxOrganizeAndAdvance')),
      ],
    },
    // Android has no libgit2: every history / sync command would only fail.
    ...(ctx.gitAvailable
      ? [{
          type: 'submenu' as const,
          id: 'syncHistory',
          label: t('menubar.syncHistory'),
          items: [
            item('sync.pullNow', t('menubar.syncPull')),
            item('sync.pushNow', t('menubar.syncPush')),
            item('sync.copyShareLink', t('menubar.copyShareLink')),
            item('note.copyGitUrl', t('menubar.copyGitUrl')),
            sep,
            item('history.commitNow', t('menubar.historyCommitNow')),
            item('history.initWorkspace', t('menubar.historyInit')),
            item('history.toggleAutoGit', t('menubar.autoCommit'), { checked: state.autoGit }),
            sep,
            item('sync.webdavPush', t('menubar.webdavPush')),
            item('sync.webdavPull', t('menubar.webdavPull')),
            item('sync.webdavSettings', t('menubar.webdavSettings')),
          ],
        }]
      : []),
    sep,
    item('file.openExternal', t('menubar.openExternal')),
    // macOS keeps Settings in the app menu (HIG); everywhere else it is File.
    ...(mac ? [] : [sep, item('settings.open', t('menubar.settings'))]),
    sep,
    item('file.closeTab', t('menubar.closeTab')),
    item('tab.reopenClosed', t('cmd.tab.reopenClosed')),
    // Quit is the app menu's on macOS.
    ...(mac ? [] : [sep, item('file.exit', t('menubar.exit'), { fixedShortcut: platform === 'windows' ? 'Alt+F4' : undefined })]),
  ];

  // ---- 编辑 Edit ----
  const edit: MenuNode[] = [
    editKey('undo', 'edit.undo', t('menubar.undo'), 'Ctrl+Z'),
    editKey('redo', 'edit.redo', t('menubar.redo'), 'Ctrl+Y'),
    sep,
    editKey('cut', 'edit.cut', t('menubar.cut'), 'Ctrl+X'),
    editKey('copy', 'edit.copy', t('menubar.copy'), 'Ctrl+C'),
    editKey('paste', 'edit.paste', t('menubar.paste'), 'Ctrl+V'),
    sep,
    editKey('selectAll', 'edit.selectAll', t('menubar.selectAll'), 'Ctrl+A'),
    sep,
    // No native accelerator on purpose: a native accelerator wins over the
    // webview, and ⌘F has to reach whichever find is focused (the editor's,
    // the preview's, the settings search box). The webview handles both.
    item('edit.find', t('menubar.find'), { action: 'editor.find', noNativeAccel: true }),
    item('edit.replace', t('menubar.replace'), { action: 'editor.replace', noNativeAccel: true }),
    sep,
    {
      type: 'submenu',
      id: 'case',
      label: t('menubar.caseMenu'),
      items: [
        item('editor.caseCycle', t('cmd.editor.caseCycle')),
        sep,
        item('editor.caseUpper', t('menubar.caseUpper')),
        item('editor.caseLower', t('menubar.caseLower')),
        item('editor.caseTitle', t('menubar.caseTitle')),
      ],
    },
    sep,
    item('editor.selectWord', t('cmd.editor.selectWord')),
    item('editor.deleteWord', t('cmd.editor.deleteWord')),
    item('editor.selectLine', t('cmd.editor.selectLine')),
    item('editor.jumpToSelection', t('cmd.editor.jumpToSelection')),
    sep,
    item('editor.selectNextOccurrence', t('cmd.editor.selectNextOccurrence')),
    item('editor.selectAllOccurrences', t('cmd.editor.selectAllOccurrences')),
    item('editor.addCursorAbove', t('cmd.editor.addCursorAbove')),
    item('editor.addCursorBelow', t('cmd.editor.addCursorBelow')),
    sep,
    // AI first, then plain text processing — two different kinds of command.
    // #884 — the rewrite commands live in a submenu so the path is
    // menu → submenu item instead of menu → overlay → button.
    ...(ctx.aiAvailable
      ? [{
          type: 'submenu' as const,
          id: 'editor.aiRewrite',
          label: t('cmd.editor.aiRewrite'),
          mnemonic: 'A',
          items: aiRewriteSubmenu(ctx),
        }]
      : []),
    item('clean.aiArtifacts', t('toolbar.cleanAiMarks')),
    sep,
    item('clean.stripMarkdown', t('menubar.stripMarkdown')),
    item('format.markdown', t('cmd.format.markdown')),
    sep,
    {
      type: 'submenu',
      id: 'chinese',
      label: t('menubar.chinese'),
      items: [
        item('proofread.cjk', t('cmd.proofread.cjk')),
        sep,
        item('cn.s2t', t('menubar.cnS2t')),
        item('cn.t2s', t('menubar.cnT2s')),
        item('cn.copyPinyin', t('menubar.cnCopyPinyin')),
      ],
    },
  ];

  // ---- 段落 Paragraph ----
  const paragraph: MenuNode[] = [
    fmt('h1'), fmt('h2'), fmt('h3'), fmt('h4'), fmt('h5'), fmt('h6'),
    sep,
    item('heading.promote', t('cmd.heading.promote')),
    item('heading.demote', t('cmd.heading.demote')),
    item('heading.paragraph', t('cmd.heading.paragraph')),
    item('heading.autoNumber', t('cmd.heading.autoNumber')),
    sep,
    // In chord order: ⌘⌥7 / 8 / 9.
    fmt('ol'), fmt('ul'), fmt('task'),
    sep,
    fmt('quote'), fmt('codeblock'),
    sep,
    item('editor.tableEditor', t('cmd.editor.tableEditor')),
    item('editor.formulaEditor', t('cmd.editor.formulaEditor')),
    sep,
    // "Insert …" here, "Edit current …" above: the menu has both, so each
    // label says which one it is.
    item('insert.table', t('menubar.insertTable')),
    item('insert.mathBlock', t('menubar.insertMathBlock')),
    item('insert.mermaid', t('menubar.insertMermaid')),
    item('insert.hr', t('menubar.insertDivider')),
  ];

  // ---- 格式 Format ----
  const format: MenuNode[] = [
    fmt('bold'), fmt('italic'), fmt('underline'), fmt('strike'), fmt('highlight'),
    sep,
    fmt('code'),
    item('insert.mathInline', t('toolbar.insertMathInline')),
    sep,
    fmt('link'),
    item('editor.insertImage', t('toolbar.insertImage')),
    item('editor.insertImageUrl', t('toolbar.insertNetworkImage')),
  ];

  // ---- 导航 Navigate ----
  const navigate: MenuNode[] = [
    item('palette.open', t('menubar.palette')),
    item('quickSwitcher.open', t('cmd.quickSwitcher.open')),
    item('search.global', t('menubar.globalSearch')),
    sep,
    item('tab.prev', t('cmd.tab.prev')),
    item('tab.next', t('cmd.tab.next')),
    sep,
    item('tile.splitRight', t('cmd.tile.splitRight')),
    item('tile.splitDown', t('cmd.tile.splitDown')),
    item('tile.focusNext', t('cmd.tile.focusNext')),
    item('tile.focusPrev', t('cmd.tile.focusPrev')),
    item('tile.closePane', t('cmd.tile.closePane')),
    sep,
    item('bases.open', t('menubar.bases')),
    item('views.create', t('menubar.newSavedView')),
    item('type.create', t('menubar.newType')),
    item('tags.refresh', t('cmd.tags.refresh')),
  ];

  // ---- 视图 View ----
  const modeLabel: Record<string, string> = {
    edit: t('toolbar.viewSource'),
    split: t('toolbar.viewSplit'),
    liveEdit: t('toolbar.viewLive'),
    preview: t('toolbar.viewPreview'),
    mindmap: t('toolbar.viewMindmap'),
    reading: t('toolbar.viewReading'),
  };
  const view: MenuNode[] = [
    {
      type: 'submenu',
      id: 'viewMode',
      label: t('toolbar.viewMode'),
      items: VIEW_MODES.map((m) =>
        item(`view.mode:${m}`, modeLabel[m], {
          checked: state.viewMode === m,
          // Reading, preview, and mindmap modes have their own toggle chords; the others
          // are reached by cycling.
          action:
            m === 'reading'
              ? 'view.toggleReading'
              : m === 'preview'
                ? 'view.togglePreview'
                : m === 'mindmap'
                  ? 'view.toggleMindmap'
                  : undefined,
          // The item sets the mode, the chord toggles it — the native menu
          // must not run "set reading/preview/mindmap" on the toggle key.
          noNativeAccel: m === 'reading' || m === 'preview' || m === 'mindmap',
        }),
      ),
    },
    item('view.toggleLiveEdit', t('menubar.toggleLiveEdit')),
    item('view.cycleView', t('menubar.cycleView')),
    item('view.slideshow', t('cmd.view.slideshow')),
    sep,
    item('view.toggleFileTree', t('menubar.toggleFileTree')),
    item('view.toggleRightSidebar', t('menubar.toggleRightSidebar')),
    {
      type: 'submenu',
      id: 'panes',
      label: t('menubar.panes'),
      items: [
        item('view.toggleOutline', t('menubar.paneOutline'), { checked: state.panes.outline }),
        item('view.toggleInspector', t('menubar.paneInspector'), { checked: state.panes.inspector }),
        item('view.toggleBacklinks', t('menubar.paneBacklinks'), { checked: state.panes.backlinks }),
        item('view.relationships', t('menubar.paneRelationships'), { checked: state.panes.relationships }),
        item('view.toggleNeighborhood', t('menubar.paneNeighborhood'), { checked: state.panes.neighborhood }),
        item('view.toggleTagsPanel', t('menubar.paneTags'), { checked: state.panes.tags }),
        item('view.toggleTasksPanel', t('menubar.paneTasks'), { checked: state.panes.tasks }),
        item('view.toggleSnippets', t('menubar.paneSnippets'), { checked: !!state.panes.snippets }),
        item('view.toggleTypesPanel', t('menubar.paneTypes'), { checked: state.panes.types }),
        item('view.toggleHistoryPanel', t('menubar.paneHistory'), { checked: state.panes.history }),
        item('views.toggle', t('menubar.paneSavedViews'), { checked: state.panes.savedViews }),
        // App Store builds ship without AI.
        ...(ctx.aiAvailable ? [item('view.toggleAgentPanel', t('menubar.paneAgent'), { checked: state.panes.agent })] : []),
        sep,
        item('view.resetSidebarPanes', t('menubar.resetSidebarPanes')),
      ],
    },
    sep,
    {
      type: 'submenu',
      id: 'fold',
      label: t('menubar.foldMenu'),
      items: [
        // One level deep on purpose: the Windows title-bar menu (Toolbar.vue)
        // opens a single submenu beside its row, not a cascade.
        item('fold.toggle', t('menubar.foldToggle')),
        item('fold.all', t('menubar.foldAll')),
        sep,
        ...[1, 2, 3, 4, 5, 6].map((n) => item(`fold.level${n}`, t('menubar.foldLevelN', { n }))),
        sep,
        item('fold.codeBlocks', t('menubar.foldCodeBlocks')),
        item('fold.unfoldCodeBlocks', t('menubar.unfoldCodeBlocks')),
        sep,
        item('fold.none', t('menubar.unfoldAll')),
      ],
    },
    sep,
    item('view.toggleFocusMode', t('menubar.focusMode'), { checked: state.focusMode }),
    item('view.toggleTypewriter', t('menubar.typewriterMode'), { checked: state.typewriter }),
    item('pomodoro.startLast', t('cmd.pomodoro.startLast')),
    item('pomodoro.open', t('menubar.writingSession')),
    sep,
    // The editor's own settings, then the preview's.
    item('view.toggleSpellCheck', t('menubar.spellCheck'), { checked: state.spellCheck }),
    item('view.toggleWrap', t('menubar.wordWrap'), { checked: state.wordWrap }),
    item('view.toggleLineNumbers', t('menubar.lineNumbers'), { checked: state.lineNumbers }),
    sep,
    item('view.toggleLivePreview', t('toolbar.livePreviewToggle'), { checked: state.livePreview }),
    item('view.toggleFitWidth', t('toolbar.fitWidth'), { checked: state.fitWidth }),
    sep,
    item('view.darkMode', t('menubar.darkMode'), { checked: state.dark }),
    {
      type: 'submenu',
      id: 'theme',
      label: t('menubar.theme'),
      items: [
        ...ctx.themes.map((th) => item(`theme.set:${th.value}`, th.label, { checked: state.theme === th.value })),
        sep,
        item('theme.customCss', t('menubar.customCss')),
        item('theme.clearCustomCss', t('menubar.clearCustomCss')),
      ],
    },
    // The toolbar is chrome, not a pane: it sits with the appearance items.
    item('view.toggleToolbar', t('menubar.toggleToolbar'), { checked: !state.toolbarHidden }),
    item('view.toggleFormatBar', t('settings.formatBar'), { checked: !!state.formatBar }),
    item('view.toggleAlwaysOnTop', t('menubar.alwaysOnTop'), { checked: state.alwaysOnTop }),
    sep,
    {
      type: 'submenu',
      id: 'zoom',
      label: t('menubar.zoom'),
      items: [
        item('view.zoomUiIn', t('menubar.uiZoomIn')),
        item('view.zoomUiOut', t('menubar.uiZoomOut')),
        item('view.zoomUiReset', t('menubar.uiZoomReset')),
        sep,
        item('view.zoomEditorIn', t('menubar.editorZoomIn')),
        item('view.zoomEditorOut', t('menubar.editorZoomOut')),
        item('view.zoomEditorReset', t('menubar.editorZoomReset')),
        sep,
        // ⌃⌘ = / - / 0 exists only on macOS ("Mod" cannot say ⌘ and ⌃).
        item('view.zoomPreviewIn', t('menubar.previewZoomIn'), mac ? { fixedShortcut: '⌃⌘=', fixedNativeAccel: 'CmdOrCtrl+Control+=' } : {}),
        item('view.zoomPreviewOut', t('menubar.previewZoomOut'), mac ? { fixedShortcut: '⌃⌘-', fixedNativeAccel: 'CmdOrCtrl+Control+-' } : {}),
        item('view.zoomPreviewReset', t('menubar.previewZoomReset'), mac ? { fixedShortcut: '⌃⌘0', fixedNativeAccel: 'CmdOrCtrl+Control+0' } : {}),
      ],
    },
  ];

  // ---- 帮助 Help ----
  const help: MenuNode[] = [
    item('help.markdown', t('menubar.mdHelp')),
    item('help.shortcuts', t('menubar.helpShortcuts')),
    item('help.cli', t('menubar.helpCli')),
    {
      type: 'submenu',
      id: 'help.welcomeTour',
      label: t('menubar.welcomeTour'),
      items: [
        item('help.tourWelcome', t('menubar.tourWelcome')),
        item('help.tourSyntax', t('menubar.tourSyntax')),
        item('help.tourLiveEdit', t('menubar.tourLiveEdit')),
        item('help.tourSlideshow', t('menubar.tourSlideshow')),
      ],
    },
    sep,
    item('help.openLogDir', t('menubar.openLogDir')),
    item('help.exportLogs', t('menubar.exportLogs')),
    ...(ctx.updateCheckAvailable ? [sep, item('help.checkUpdate', t('menubar.checkUpdate'))] : []),
    sep,
    // Inside Help the context is clear, so Windows / Linux say just "About"
    // (user feedback 2026-10-14); macOS keeps the HIG "About SoloMD".
    item('help.about', mac ? t('menubar.about') : t('menubar.aboutShort')),
  ];

  const menus: TopMenu[] = [
    { id: 'file', label: t('menubar.file'), items: file },
    { id: 'edit', label: t('menubar.edit'), items: edit },
    { id: 'paragraph', label: t('menubar.paragraph'), items: paragraph },
    { id: 'format', label: t('menubar.format'), items: format },
    { id: 'navigate', label: t('menubar.navigate'), items: navigate },
    { id: 'view', label: t('menubar.view'), items: view },
    { id: 'help', label: t('menubar.help'), items: help },
  ];
  if (!mac) return menus;

  // macOS: the first menu is the app menu (About / Settings / Quit by HIG,
  // and without it ⌘Q does nothing — #31), and Window sits before Help.
  const appMenu: TopMenu = {
    id: 'app',
    label: 'SoloMD',
    items: [
      // Without a label macOS falls back to its own English "About SoloMD".
      { type: 'predefined', role: 'about', label: t('menubar.about') },
      sep,
      item('settings.open', t('menubar.settings')),
      sep,
      { type: 'predefined', role: 'services', label: t('menubar.services') },
      sep,
      { type: 'predefined', role: 'hide', label: t('menubar.hide') },
      { type: 'predefined', role: 'hideOthers', label: t('menubar.hideOthers') },
      { type: 'predefined', role: 'showAll', label: t('menubar.showAll') },
      sep,
      { type: 'predefined', role: 'quit', label: t('menubar.quit') },
    ],
  };
  const windowMenu: TopMenu = {
    id: 'window',
    label: t('menubar.window'),
    items: [
      { type: 'predefined', role: 'minimize', label: t('menubar.minimize') },
      { type: 'predefined', role: 'maximize', label: t('menubar.maximize') },
      sep,
      { type: 'predefined', role: 'closeWindow', label: t('menubar.close') },
    ],
  };
  return [appMenu, ...menus.slice(0, 6), windowMenu, menus[6]];
}

/**
 * Action id → the label its top-level menu item carries.
 *
 * Settings › Shortcuts and the shortcut sheet name a command the way the menu
 * does, so one rename reaches all three places (a tester's review, bug/
 * 2026-10-07, found the same command under three names). Only top-level
 * items: inside a submenu the label leans on the submenu's name ("今天" under
 * 日记), which a flat list does not show — those keep the palette's name.
 */
export function menuLabelsByAction(menus: TopMenu[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const menu of menus) {
    for (const node of menu.items) {
      if (node.type !== 'item') continue;
      const id = node.action ?? node.id;
      if (!out.has(id)) out.set(id, node.label);
    }
  }
  return out;
}

/** The chord an item displays: the binding in effect, or its fixed chord. */
export function itemShortcut(node: MenuItemNode, ctx: Pick<MenuContext, 'overrides' | 'macKeys'>): string {
  const combos = combosFor(node.action ?? node.id, ctx.overrides);
  if (combos.length) return formatCombo(combos[0], ctx.macKeys);
  return node.fixedShortcut ?? '';
}

/**
 * Chords the native Edit menu's OS items own. An action rebound onto one of
 * them keeps working through the webview, but its menu item must not claim
 * the accelerator — the OS item would lose ⌘Z / ⌘C / ….
 */
const OS_EDIT_CHORDS = new Set(['Mod+Z', 'Mod+Shift+Z', 'Mod+X', 'Mod+C', 'Mod+V', 'Mod+A'].map(normalizeCombo));

// ---- Native spec (what runner.rs `set_menu_spec` builds) ----

/**
 * muda reads `&` in a label as a mnemonic marker on every platform (GTK and
 * Windows turn it into an access key, macOS strips it), so "Sync & History"
 * came out as "Sync  History" in all 15 languages. `&&` is muda's escape for
 * a literal ampersand. Labels don't use `&` as a mnemonic on purpose; the
 * #884 access keys are appended explicitly as "(&X)" from `mnemonic`.
 */
export function nativeMenuText(label: string, mnemonic?: string): string {
  const escaped = label.replace(/&/g, '&&');
  return mnemonic ? `${escaped} (&${mnemonic})` : escaped;
}

export type NativeNode =
  | { kind: 'item'; id: string; text: string; accelerator?: string; enabled: boolean }
  | { kind: 'check'; id: string; text: string; accelerator?: string; enabled: boolean; checked: boolean }
  | { kind: 'separator' }
  | { kind: 'submenu'; text: string; items: NativeNode[] }
  | { kind: 'predefined'; role: PredefinedRole; text?: string };

export interface NativeMenu {
  text: string;
  items: NativeNode[];
}

/**
 * The menu as runner.rs builds it. Accelerators are the bindings in effect
 * (Tauri spelling); an item whose action is unbound carries none, so a rebind
 * never leaves the old chord firing from the menu (#180). Each chord is
 * claimed once — a second item asking for it shows no accelerator.
 */
export function toNativeSpec(menus: TopMenu[], ctx: Pick<MenuContext, 'overrides'>): NativeMenu[] {
  const claimed = new Set<string>();
  const accelFor = (node: MenuItemNode): string | undefined => {
    if (node.fixedNativeAccel) {
      if (claimed.has(node.fixedNativeAccel)) return undefined;
      claimed.add(node.fixedNativeAccel);
      return node.fixedNativeAccel;
    }
    if (node.noNativeAccel) return undefined;
    const combo = combosFor(node.action ?? node.id, ctx.overrides)[0];
    if (!combo || OS_EDIT_CHORDS.has(combo)) return undefined;
    const accel = toTauriAccelerator(combo);
    if (claimed.has(accel)) return undefined;
    claimed.add(accel);
    return accel;
  };
  const convert = (nodes: MenuNode[]): NativeNode[] =>
    nodes.map((n): NativeNode => {
      if (n.type === 'sep') return { kind: 'separator' };
      if (n.type === 'predefined') {
        return { kind: 'predefined', role: n.role, ...(n.label !== undefined ? { text: nativeMenuText(n.label) } : {}) };
      }
      if (n.type === 'submenu') return { kind: 'submenu', text: nativeMenuText(n.label, n.mnemonic), items: convert(n.items) };
      const accelerator = accelFor(n);
      const base = { id: n.id, text: nativeMenuText(n.label, n.mnemonic), enabled: n.enabled !== false, ...(accelerator ? { accelerator } : {}) };
      return n.checked === undefined ? { kind: 'item', ...base } : { kind: 'check', ...base, checked: n.checked };
    });
  return menus.map((m) => ({ text: nativeMenuText(m.label), items: convert(m.items) }));
}
