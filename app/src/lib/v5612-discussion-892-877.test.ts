import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { createPinia, setActivePinia } from 'pinia';
import {
  useSettingsStore,
  resolveGitSyncTargetFolder,
  type GitSyncTarget,
} from '../stores/settings.ts';
import { useGithubSyncStore, syncFolderKey } from '../stores/githubSync.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(appSrc, rel), 'utf8');

describe('#437 — Preview PageDown/PageUp advances one page minus one rendered line', () => {
  it('computes pageStep from the actual prose line-height instead of the old 0.88 viewport ratio', () => {
    const src = read('components/Preview.vue');
    assert.match(src, /const pageStep = \(\) => \{/);
    assert.match(src, /querySelector<HTMLElement>\('p, li, blockquote, td, h1, h2, h3, h4, h5, h6'\)/);
    assert.match(src, /lineHeight = fs \* 1\.6/);
    assert.match(src, /Math\.max\(lineHeight, el\.clientHeight - Math\.ceil\(lineHeight\)\)/);
    assert.match(src, /el\.scrollBy\(\{ top: Math\.round\(pageStep\(\)\), behavior: 'smooth' \}\)/);
    assert.match(src, /el\.scrollBy\(\{ top: -Math\.round\(pageStep\(\)\), behavior: 'smooth' \}\)/);
    assert.doesNotMatch(src, /el\.scrollBy\(\{ top: -?Math\.round\(el\.clientHeight \* 0\.88\)/);
  });
});

describe('#436 — Windows punctuation auto-convert keeps all multi-cursor ranges', () => {
  it('dispatches punctuation through changeByRange and maps every cursor with the punctuation offset', () => {
    const src = read('lib/cm-ime-guard.ts');
    assert.match(src, /const offset = computeWindowsPunctCaretOffset\(data\);/);
    assert.match(src, /view\.state\.changeByRange\(\(range\) => \(\{/);
    assert.match(src, /changes: \{ from: range\.from, to: range\.to, insert: data \}/);
    assert.match(src, /range: EditorSelection\.cursor\(range\.from \+ offset\)/);
    assert.match(src, /changes: spec\.changes,\s*selection: spec\.selection/);
    assert.doesNotMatch(src, /const sel = view\.state\.selection\.main;\s*const targetCaret = sel\.from \+ computeWindowsPunctCaretOffset\(data\);/);
  });
});

describe('#896 — Windows update failure / cancel is surfaced instead of silent exit', () => {
  it('Rust helper logs result= and take_update_outcome parses/consumes failed, cancelled and success', () => {
    const commands = readFileSync(resolve(appSrc, '../src-tauri/src/commands.rs'), 'utf8');
    assert.match(commands, /Write-UpdateLog \('result=' \+ \$exitCode\)/);
    assert.match(commands, /Write-UpdateLog \('result=' \+ \$\(if \(\$copyOk\)/);
    assert.match(commands, /fn windows_update_log_file\(\) -> PathBuf/);
    assert.match(commands, /pub struct UpdateOutcome/);
    assert.match(commands, /0 \| 3010 => "success"/);
    assert.match(commands, /1223 \| 1602 => "cancelled"/);
    assert.match(commands, /_ => "failed"/);
    assert.match(commands, /pub fn take_update_outcome\(\) -> Option<UpdateOutcome>/);
    assert.match(commands, /let _ = fs::remove_file\(path\);/);
    assert.match(readFileSync(resolve(appSrc, '../src-tauri/src/lib.rs'), 'utf8'), /commands::take_update_outcome/);
    assert.match(readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8'), /commands::take_update_outcome/);
  });

  it('frontend consumes the outcome on startup and toasts failure / cancel / success', () => {
    const checkUpdate = read('lib/check-update.ts');
    assert.match(checkUpdate, /export async function takeUpdateOutcome\(\): Promise<UpdateOutcome \| null>/);
    assert.match(checkUpdate, /invoke<UpdateOutcome \| null>\('take_update_outcome'\)/);
    assert.match(checkUpdate, /Promise<boolean \| 'portable' \| 'cancelled'>/);
    assert.match(checkUpdate, /if \(\/cancelled\/i\.test\(msg\)\) return 'cancelled';/);

    const updateCheck = read('composables/useUpdateCheck.ts');
    assert.match(updateCheck, /if \(ok === 'cancelled'\)/);
    assert.match(updateCheck, /clearUpgradeRestorePending\(\);/);
    assert.match(updateCheck, /更新未完成：下载或启动安装程序失败/);
    assert.match(updateCheck, /toasts\.error\(/);

    const app = read('App.vue');
    assert.match(app, /if \(!isIOS\(\)\) void notifyPreviousUpdateOutcome\(\);/);
    assert.match(app, /const outcome = await takeUpdateOutcome\(\);/);
    assert.match(app, /outcome\.status === 'failed'/);
    assert.match(app, /outcome\.status === 'cancelled'/);
    assert.match(app, /outcome\.status === 'success'/);
    assert.match(app, /安装程序返回错误代码/);
  });
});

describe('#892 — Editor / preview minimap', () => {
  it('Minimap.vue renders editor lines and preview blocks with viewport navigation and DOM observers', () => {
    const src = read('components/Minimap.vue');
    assert.match(src, /variant\?: 'editor' \| 'preview'/);
    assert.match(src, /scrollerSelector: string/);
    assert.match(src, /contentSelector\?: string/);
    assert.match(src, /function drawEditorLines\(/);
    assert.match(src, /function drawPreviewBlocks\(/);
    assert.match(src, /function updateViewport\(/);
    assert.match(src, /function onPointerDown\(/);
    assert.match(src, /function onWheel\(/);
    assert.match(src, /function onKeydown\(/);
    assert.match(src, /role="scrollbar"/);
    assert.match(src, /new ResizeObserver\(/);
    assert.match(src, /new MutationObserver\(/);
    assert.match(src, /querySelector<HTMLElement>\(props\.scrollerSelector\)/);
  });

  it('settings persist minimap defaults, toggles and clamped width', () => {
    const src = read('stores/settings.ts');
    assert.match(src, /showEditorMinimap: boolean;/);
    assert.match(src, /showPreviewMinimap: boolean;/);
    assert.match(src, /minimapWidth: number;/);
    assert.match(
      src,
      /showEditorMinimap: !isMobile\(\) && \(typeof window === 'undefined' \|\| window\.innerWidth > 900\),/,
    );
    assert.match(src, /showPreviewMinimap: false,/);
    assert.match(src, /minimapWidth: 72,/);
    assert.match(src, /merged\.minimapWidth = Number\.isFinite\(merged\.minimapWidth\)/);

    setActivePinia(createPinia());
    const settings = useSettingsStore();
    assert.equal(settings.showEditorMinimap, true);
    assert.equal(settings.showPreviewMinimap, false);
    assert.equal(settings.minimapWidth, 72);
    settings.toggleEditorMinimap();
    assert.equal(settings.showEditorMinimap, false);
    settings.togglePreviewMinimap();
    assert.equal(settings.showPreviewMinimap, true);
    settings.setMinimapWidth(20);
    assert.equal(settings.minimapWidth, 48);
    settings.setMinimapWidth(999);
    assert.equal(settings.minimapWidth, 140);
    settings.setMinimapWidth(Number.NaN);
    assert.equal(settings.minimapWidth, 140);
  });

  it('editor, preview and reading panes wire the minimap with settings and options UI', () => {
    const pane = read('components/PaneContent.vue');
    assert.match(pane, /import Minimap from '\.\/Minimap\.vue';/);
    assert.match(pane, /class="editor-stage"/);
    assert.match(pane, /class="preview-stage"/);
    assert.match(pane, /v-if="settings\.showEditorMinimap"/);
    assert.match(pane, /v-if="settings\.showPreviewMinimap"/);
    assert.match(pane, /scroller-selector="\.cm-scroller, \.plain-block-editor, \.plain-editor"/);
    assert.match(pane, /scroller-selector="\.preview-host"/);
    assert.match(pane, /content-selector="\.preview-content"/);

    const reading = read('components/ReadingView.vue');
    assert.match(reading, /class="reading-view__stage"/);
    assert.match(reading, /v-if="settings\.showPreviewMinimap"/);
    assert.match(reading, /variant="preview"/);

    const panel = read('components/SettingsPanel.vue');
    assert.match(panel, /settings\.showEditorMinimap/);
    assert.match(panel, /settings\.toggleEditorMinimap\(\)/);
    assert.match(panel, /settings\.showPreviewMinimap/);
    assert.match(panel, /settings\.togglePreviewMinimap\(\)/);
    assert.match(panel, /settings\.setMinimapWidth/);
  });
});

describe('#877 — Per-folder Git sync targets in one workspace', () => {
  const targets: GitSyncTarget[] = [
    { id: 'work', name: 'Work', localPath: 'D:\\Notes\\Work', enabled: true },
    { id: 'team', name: 'Team', localPath: 'D:\\Notes\\Work\\Team', enabled: true },
    { id: 'private', name: 'Private', localPath: 'D:\\Notes\\Private', enabled: false },
    { id: 'play', name: 'Play', localPath: 'D:\\Notes\\Play', enabled: true },
  ];

  it('routes a file to the most specific enabled target with Windows slash/case normalization', () => {
    assert.equal(resolveGitSyncTargetFolder('D:/notes/work/team/spec.md', targets), 'D:\\Notes\\Work\\Team');
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\Work\\daily.md', targets), 'D:\\Notes\\Work');
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\Work', targets), 'D:\\Notes\\Work');
    // Sibling prefix must not match "Work2".
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\Work2\\a.md', targets), null);
    // Disabled targets are ignored.
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\Private\\secret.md', targets), null);
    // Workspace-root files outside every target stay on the legacy path.
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\root.md', targets), null);
    assert.equal(resolveGitSyncTargetFolder(null, targets), null);
    assert.equal(resolveGitSyncTargetFolder('D:\\Notes\\Play\\a.md', []), null);
  });

  it('settings persist target registry with add/dedupe/rename/toggle/remove actions', () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    settings.gitSyncTargets = [];

    settings.addGitSyncTarget('D:/Notes/Work');
    assert.equal(settings.gitSyncTargets.length, 1);
    assert.equal(settings.gitSyncTargets[0].name, 'Work');
    assert.equal(settings.gitSyncTargets[0].enabled, true);

    settings.addGitSyncTarget('D:\\Notes\\work\\', '工作');
    assert.equal(settings.gitSyncTargets.length, 1);
    assert.equal(settings.gitSyncTargets[0].name, '工作');
    assert.equal(settings.gitSyncTargets[0].enabled, true);

    settings.addGitSyncTarget('D:\\Notes\\Play');
    assert.equal(settings.gitSyncTargets.length, 2);
    const id = settings.gitSyncTargets[1].id;
    settings.toggleGitSyncTarget(id);
    assert.equal(settings.gitSyncTargets[1].enabled, false);
    settings.toggleGitSyncTarget(id);
    assert.equal(settings.gitSyncTargets[1].enabled, true);
    settings.removeGitSyncTarget(id);
    assert.equal(settings.gitSyncTargets.length, 1);

    const src = read('stores/settings.ts');
    assert.match(src, /gitSyncTargets: GitSyncTarget\[\];/);
    assert.match(src, /merged\.gitSyncTargets = normalizeGitSyncTargets\(parsed\.gitSyncTargets\);/);
  });

  it('githubSync store caches per-target status and exposes target actions', () => {
    assert.equal(syncFolderKey('D:\\Notes\\Work\\'), 'd:/notes/work');
    assert.equal(syncFolderKey('D:/Notes/Work///'), 'd:/notes/work');

    setActivePinia(createPinia());
    const sync = useGithubSyncStore();
    assert.deepEqual(sync.targetStatuses, {});

    const src = read('stores/githubSync.ts');
    assert.match(src, /export function syncFolderKey\(folder: string\): string/);
    assert.match(src, /this\.targetStatuses\[syncFolderKey\(folder\)\] = this\.status;/);
    for (const method of [
      'refreshTargetStatus',
      'linkTarget',
      'setTargetConfig',
      'unlinkTarget',
      'pushTarget',
      'pullTarget',
      'enableEncryptionTarget',
    ]) {
      assert.match(src, new RegExp(`async ${method}\\(`), `missing store action ${method}`);
    }
    assert.match(src, /this\.targetStatuses\[key\] = st;/);
  });

  it('useGithubSync routes saves/mutations, debounced pushes, pull-all and auto-pull timers per target', () => {
    const src = read('composables/useGithubSync.ts');
    assert.match(src, /resolveGitSyncTargetFolder/);
    assert.match(src, /async function pushGitTargetIfWanted\(/);
    assert.match(src, /async function pullGitTargetIfWanted\(/);
    assert.match(src, /async function pullGitTargetsIfWanted\(/);
    assert.match(src, /async function refreshRegisteredTargetStatuses\(/);
    assert.match(src, /function schedulePush\(/);
    assert.match(src, /pendingGitTargets\.add\(registeredTarget\)/);
    assert.match(src, /for \(const targetFolder of targets\)/);
    assert.match(src, /skipGit: true/);
    assert.match(src, /function rescheduleTargetTimer\(\)/);
    assert.match(src, /pullGitTargetsIfWanted\(\{ respectInterval: true \}\)/);
    assert.match(src, /if \(await pullCurrentWorkspaceIfWanted\(\)\) pulledAny = true;/);
    assert.match(src, /if \(await pullGitTargetsIfWanted\(\)\) pulledAny = true;/);
    assert.match(src, /settings\.gitSyncTargets\.map\(\(t\) => `\$\{t\.localPath\}:\$\{t\.enabled \? '1' : '0'\}`\)/);
    assert.match(src, /await sync\.pushTarget\(registeredTarget, commitMessage\);/);
  });

  it('GithubSyncSettings exposes per-folder add/pick/link/push/pull/config/unlink/remove UI', () => {
    const src = read('components/GithubSyncSettings.vue');
    assert.match(src, /import \{ open as openDialog, confirm as tauriConfirm \} from '@tauri-apps\/plugin-dialog';/);
    assert.match(src, /type GitSyncTarget/);
    assert.match(src, /function resolveTargetFolderInput\(/);
    assert.match(src, /async function pickGitTargetFolder\(/);
    assert.match(src, /function addGitTargetPath\(/);
    assert.match(src, /async function linkGitTarget\(/);
    assert.match(src, /async function unlinkGitTarget\(/);
    assert.match(src, /async function removeGitTarget\(/);
    assert.match(src, /async function pushGitTarget\(/);
    assert.match(src, /async function pullGitTarget\(/);
    assert.match(src, /async function setGitTargetAutoPush\(/);
    assert.match(src, /async function setGitTargetAutoPull\(/);
    assert.match(src, /settings\.addGitSyncTarget\(targetPath\)/);
    assert.match(src, /settings\.removeGitSyncTarget\(target\.id\)/);
    assert.match(src, /settings\.toggleGitSyncTarget\(target\.id\)/);
    assert.match(src, /sync\.linkTarget\(target\.localPath, url/);
    assert.match(src, /sync\.pushTarget\(target\.localPath, msg \|\| undefined\)/);
    assert.match(src, /sync\.pullTarget\(target\.localPath\)/);
    assert.match(src, /sync\.unlinkTarget\(target\.localPath\)/);
    assert.match(src, /sync\.setTargetConfig\(target\.localPath/);
    assert.match(src, /class="ghs-card ghs-target-card"/);
    assert.match(src, /v-for="target in settings\.gitSyncTargets"/);
    assert.match(src, /draft\.provider === 'gitea' \|\| draft\.provider === 'codeberg' \? 'gitea' : draft\.provider/);
  });
});
