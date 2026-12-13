import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isHtmlFileName,
  isHtmlTab,
  htmlSandboxAttr,
  shouldShowHtmlEditor,
  shouldShowHtmlPreview,
} from './html-preview.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

test('#783: Cargo.lock pins tao >= 0.37.3 (fixes Windows 150% DPI +43px height growth)', () => {
  const lock = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  const match = lock.match(/name = "tao"\r?\nversion = "(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(match, 'tao entry must exist in Cargo.lock');
  const [, major, minor, patch] = match.map(Number);
  assert.ok(
    major > 0 || minor > 37 || (minor === 37 && patch >= 3),
    `Expected tao >= 0.37.3, got ${major}.${minor}.${patch}`,
  );
});

test('#788: macOS external Magic Trackpad tap-to-click guards in FileTree, PaneTabBar, Toolbar, App', () => {
  const fileTree = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'FileTree.vue'), 'utf8');
  assert.ok(fileTree.includes('DRAG_THRESHOLD = 8'), 'FileTree drag threshold should be >= 8px Euclidean');
  assert.ok(fileTree.includes('DRAG_HOLD_MS = 80'), 'FileTree should require hold or fast threshold before drag');
  assert.ok(fileTree.includes('(e.buttons & 1) === 0'), 'FileTree must abort phantom drag when mouse button is up');

  const tabBar = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'PaneTabBar.vue'), 'utf8');
  assert.ok(tabBar.includes('DRAG_THRESHOLD = 8'), 'PaneTabBar drag threshold should be >= 8px Euclidean');
  assert.ok(tabBar.includes('(e.buttons & 1) === 0'), 'PaneTabBar must abort phantom drag when mouse button is up');

  const toolbar = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'Toolbar.vue'), 'utf8');
  assert.ok(toolbar.includes('DROPDOWN_OPEN_GUARD_MS'), 'Toolbar must guard freshly opened menus from trailing trackpad events');
  assert.ok(toolbar.includes('onTapControlUp'), 'Toolbar must provide tap-to-click pointerup fallback');
  assert.ok(toolbar.includes('.seg, .toolbar__actions, .dropdown'), 'Toolbar titlebar drag target check must exclude control groups');
  assert.ok(toolbar.includes('-webkit-user-drag: none'), 'Toolbar segmented buttons should disable webkit drag');

  const app = fs.readFileSync(path.join(repoRoot, 'src', 'App.vue'), 'utf8');
  assert.ok(app.includes('(m.buttons & 1) === 0'), 'App pane reorder must abort if button already released');
});

test('#785: standalone .html/.htm detection, view modes, and strict sandbox without allow-same-origin', () => {
  assert.equal(isHtmlFileName('demo.html'), true);
  assert.equal(isHtmlFileName('INDEX.HTM'), true);
  assert.equal(isHtmlFileName('/tmp/page.html'), true);
  assert.equal(isHtmlFileName('note.md'), false);
  assert.equal(isHtmlFileName('notes.txt'), false);

  assert.equal(isHtmlTab({ fileName: 'page.html', filePath: '/a/page.html' }), true);
  assert.equal(isHtmlTab({ fileName: 'page.md', filePath: '/a/page.md' }), false);

  // Strict sandbox invariant: NEVER include allow-same-origin
  assert.equal(htmlSandboxAttr(false), '');
  assert.equal(htmlSandboxAttr(true), 'allow-scripts');
  assert.equal(htmlSandboxAttr(false).includes('allow-same-origin'), false);
  assert.equal(htmlSandboxAttr(true).includes('allow-same-origin'), false);

  // View modes for standalone HTML tabs
  assert.equal(shouldShowHtmlEditor('edit'), true);
  assert.equal(shouldShowHtmlPreview('edit'), false);
  assert.equal(shouldShowHtmlEditor('liveEdit'), true);
  assert.equal(shouldShowHtmlPreview('liveEdit'), true);
  assert.equal(shouldShowHtmlEditor('split'), true);
  assert.equal(shouldShowHtmlPreview('split'), true);
  assert.equal(shouldShowHtmlEditor('preview'), false);
  assert.equal(shouldShowHtmlPreview('preview'), true);
  assert.equal(shouldShowHtmlEditor('reading'), false);
  assert.equal(shouldShowHtmlPreview('reading'), true);

  // Source check: HtmlPreview template/code uses sandboxed iframe srcdoc and never allow-same-origin
  // #859 — the iframe may also load from the solomd-html protocol; srcdoc stays as the fallback.
  const htmlPreview = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'HtmlPreview.vue'), 'utf8');
  const htmlPreviewNoComments = htmlPreview.replace(/\/\/[^\n]*/g, '').replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(htmlPreviewNoComments.includes(':src="previewSrc"'));
  assert.ok(htmlPreviewNoComments.includes(':srcdoc="previewSrcdoc"'));
  assert.ok(htmlPreviewNoComments.includes(':sandbox="sandboxAttr"'));
  assert.ok(!htmlPreviewNoComments.includes('allow-same-origin'));
});

test('#782 / #786 / #787: UI wiring for repair upload and pre-rename cloud guard', () => {
  const syncUi = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'WebdavSyncSettings.vue'), 'utf8');
  assert.ok(syncUi.includes('repairMissing: isRepair'), 'WebdavSyncSettings must pass repairMissing to push commands');
  assert.ok(syncUi.includes('修复性上传'), 'WebdavSyncSettings must expose Repair Upload button');
  assert.ok(syncUi.includes('修复性上传已终止'), 'confirmPushConflict must offer immediate Pull when repair upload is aborted by newer cloud updates');

  const fileTree = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'FileTree.vue'), 'utf8');
  assert.ok(fileTree.includes('sync_check_remote_updates_for_path'), 'FileTree must check remote freshness before renaming');
  assert.ok(fileTree.includes('solomd:trigger-sync-pull'), 'FileTree must offer 1-click Pull when rename is blocked');

  const githubSync = fs.readFileSync(path.join(repoRoot, 'src', 'composables', 'useGithubSync.ts'), 'utf8');
  assert.ok(githubSync.includes('solomd:trigger-sync-pull'), 'useGithubSync must listen for solomd:trigger-sync-pull');
});

test('#790: dark mode light PDF print forces light color-scheme & white @page canvas on html and uses themeFamily', () => {
  const overlay = fs.readFileSync(path.join(repoRoot, 'src', 'lib', 'print-overlay.ts'), 'utf8');
  assert.ok(overlay.includes("solomd-printing--light"), 'print-overlay must toggle solomd-printing--light on html/body');
  assert.ok(overlay.includes('color-scheme: light !important'), 'light print must override dark root color-scheme');
  assert.ok(overlay.includes('@page { background: #ffffff; }'), 'light print must force white @page margin canvas');

  const mainCss = fs.readFileSync(path.join(repoRoot, 'src', 'styles', 'main.css'), 'utf8');
  assert.ok(
    mainCss.includes('html.solomd-printing.solomd-printing--light'),
    'main.css @media print must force white canvas on html.solomd-printing--light',
  );

  const useExport = fs.readFileSync(path.join(repoRoot, 'src', 'composables', 'useExport.ts'), 'utf8');
  assert.ok(
    useExport.includes("themeFamily(settings.theme) === 'dark'"),
    'useExport must detect all dark themes via themeFamily(), not only settings.theme === "dark"',
  );
  assert.ok(
    !useExport.includes("settings.theme === 'dark'"),
    'useExport should not hardcode settings.theme === "dark"',
  );
});

test('#789: Linux updater detects installation type (deb/rpm/flatpak/AppImage) before downloading', () => {
  const commands = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'src', 'commands.rs'), 'utf8');
  assert.ok(commands.includes('enum LinuxPackageKind'), 'commands.rs must model LinuxPackageKind');
  assert.ok(commands.includes('fn detect_linux_package_kind'), 'commands.rs must detect dpkg/rpm/flatpak/AppImage');
  assert.ok(commands.includes('SoloMD_{clean_ver}_amd64.deb'), 'deb x86_64 asset name must match release');
  assert.ok(commands.includes('SoloMD_{clean_ver}_arm64.deb'), 'deb arm64 asset name must match release');
  assert.ok(commands.includes('SoloMD-{clean_ver}-1.x86_64.rpm'), 'rpm x86_64 asset name must match release');
  assert.ok(commands.includes('SoloMD-{clean_ver}-1.aarch64.rpm'), 'rpm aarch64 asset name must match release');
});
