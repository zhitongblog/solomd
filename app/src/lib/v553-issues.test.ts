import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ONE_SHOT_SORT_MODES, oneShotSortedNames, type SortableEntry } from './tree-sort.ts';
import { computeMinimalTextChange, findNearestAnchorLine } from './external-reload-scroll.ts';
import { countMarkdownHeadings, parsePngLogicalWidth, withPdfToc } from './pdf-options.ts';
import { loadLocalImageDataUrl, normalizePath, resolveImagePath, resolveImageSrc } from './image-resolve.ts';
import {
  DEFAULT_DAILY_NOTES_FORMAT,
  dailyNoteLeafStem,
  formatDailyFilename,
} from './daily-notes.ts';
import { parseConflictWarningMessage } from './conflict-warning.ts';
import {
  classifySyncAuthIssue,
  clearSyncAuthIssue,
  getActiveSyncAuthIssue,
  reportSyncAuthIssue,
  resetSyncAuthGuideStateForTests,
} from './sync-auth-guide.ts';
import {
  extractBlockIds,
  findBlockIdLine,
  isAbsoluteLocalPath,
  parseWikilinkTarget,
} from './obsidian-wikilinks.ts';
import { renderMarkdown } from './markdown.ts';
import { findHtmlBlockEnd } from './html-live-render.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('#817, #818 & #821 — Sync move/rename conflict reconciliation, shard listall, and live-dir rename guard', () => {
  it('wires blocked-push manifest guard, listall shard capture, folder-rename order snapshot, and live-dir guard', () => {
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    const treeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');

    // #817 / #818 — 0-upload conflict-blocked push must never clobber cloud manifest or local_base
    assert.match(syncRs, /if !conflict_blocked\.is_empty\(\) && uploaded == 0 && remote_deleted_count == 0/);
    // #817 / #818 — listall must capture per-device shard manifests too
    assert.match(syncRs, /shard_metas_from_listall/);
    // #817 / #818 — record_push_renames disambiguates identical-SHA files without target collision
    assert.match(syncRs, /used_targets/);
    // #817 — unique same-leaf cross-dir move fallback in find_remote_rename_target
    assert.match(syncRs, /leaf_matches\.len\(\) == 1/);
    // #818 — FileTree snapshots manual child order and awaits saveManualOrder before workspace-mutated
    assert.match(treeVue, /renamedNodeBefore\?\.children\?\.length/);
    assert.match(treeVue, /await saveManualOrder\(\);/);
    // #821 — check_remote_updates_under_path checks remote_dir_still_live & filters stale local_base
    assert.match(syncRs, /let remote_dir_still_live =/);
    assert.match(syncRs, /live_local_base[\s\S]*?\.retain\(/);
  });
});

describe('#819 — One-shot 1-level folder sort in FileTree context menu', () => {
  it('sorts direct children by name, created, and modified while keeping folders before files', () => {
    const entries: SortableEntry[] = [
      { name: 'note-10.md', is_dir: false, created: 300, modified: 100 },
      { name: 'note-2.md', is_dir: false, created: 100, modified: 500 },
      { name: 'note-1.md', is_dir: false, created: 200, modified: 200 },
      { name: 'sub-b', is_dir: true, created: 200, modified: 100 },
      { name: 'sub-a', is_dir: true, created: 100, modified: 400 },
    ];

    assert.deepEqual(ONE_SHOT_SORT_MODES, [
      'name-asc',
      'name-desc',
      'created-asc',
      'created-desc',
      'modified-desc',
    ]);
    assert.deepEqual(oneShotSortedNames(entries, 'name-asc'), [
      'sub-a',
      'sub-b',
      'note-1.md',
      'note-2.md',
      'note-10.md',
    ]);
    assert.deepEqual(oneShotSortedNames(entries, 'name-desc'), [
      'sub-b',
      'sub-a',
      'note-10.md',
      'note-2.md',
      'note-1.md',
    ]);
    assert.deepEqual(oneShotSortedNames(entries, 'created-asc'), [
      'sub-a',
      'sub-b',
      'note-2.md',
      'note-1.md',
      'note-10.md',
    ]);
    assert.deepEqual(oneShotSortedNames(entries, 'modified-desc'), [
      'sub-a',
      'sub-b',
      'note-2.md',
      'note-1.md',
      'note-10.md',
    ]);
  });

  it('wires 1-level non-recursive Sort submenu in FileTree.vue without changing global sortMode', () => {
    const treeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');
    assert.match(treeVue, /async function sortFolderDirectChildrenOnce/);
    assert.match(treeVue, /ONE_SHOT_SORT_MODES/);
    assert.match(treeVue, /ftree__ctx-submenu/);
    assert.match(treeVue, /data-accesskey="S"/);
  });
});

describe('#820 — Preserve scroll position & reading anchor on AI / external document reload', () => {
  it('computes minimal diff slices without touching unmodified regions', () => {
    assert.equal(computeMinimalTextChange('hello', 'hello'), null);

    const prev = '# Title\n\nIntro paragraph.\n\n## Section 2\nBody here.\n';
    const next = '# Title\n\nIntro paragraph (revised by AI).\n\n## Section 2\nBody here.\n';
    const change = computeMinimalTextChange(prev, next);
    assert.ok(change);
    const applied = prev.slice(0, change.from) + change.insert + prev.slice(change.to);
    assert.equal(applied, next);
    // Prefix includes `# Title\n\nIntro paragraph` and suffix preserves `\n\n## Section 2\nBody here.\n`
    assert.ok(change.from >= 20, `expected common prefix preserved, got from=${change.from}`);
    assert.ok(change.to <= prev.indexOf('## Section 2'), `expected suffix preserved, got to=${change.to}`);
  });

  it('locates shifted or lightly edited anchor lines near the previous reading position', () => {
    const lines = [
      '# Doc',
      'AI inserted line 1',
      'AI inserted line 2',
      'AI inserted line 3',
      '## Chapter 3: Architecture',
      'Detailed paragraph about sync engine.',
      'Closing thoughts.',
    ];
    // Anchor shifted down by 3 lines due to AI insertions above
    assert.equal(findNearestAnchorLine(lines, 2, '## Chapter 3: Architecture'), 5);
    // Lightly edited paragraph still matches by prefix
    assert.equal(
      findNearestAnchorLine(lines, 6, 'Detailed paragraph about sync engine and shards.'),
      6,
    );
    // Completely rewritten line falls back to clamped target line rather than jumping to line 1
    assert.equal(findNearestAnchorLine(lines, 5, 'Completely unrelated old sentence'), 5);
  });

  it('wires minimal-diff & reading-anchor scroll restoration in Editor.vue and Preview.vue', () => {
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    const previewVue = readFileSync(resolve(appSrc, 'components/Preview.vue'), 'utf8');
    assert.match(editorVue, /computeMinimalTextChange\(currentDoc, normalized\)/);
    assert.match(editorVue, /findNearestAnchorLine\(/);
    assert.match(editorVue, /prevLiveHostScroll/);
    assert.match(editorVue, /prevTextareaScroll/);
    assert.match(previewVue, /capturePreviewReadingAnchor/);
    assert.match(previewVue, /restorePreviewReadingAnchor/);
  });
});

describe('Windows updater — custom-path MSI detection & Chinese/Unicode path support', () => {
  it('avoids false portable detection on custom MSI paths and uses UTF-16LE PowerShell -EncodedCommand', () => {
    const commandsRs = readFileSync(resolve(appSrc, '../src-tauri/src/commands.rs'), 'utf8');
    assert.match(commandsRs, /fn is_windows_portable_install_with_registry/);
    assert.match(commandsRs, /fn windows_registered_install_dirs/);
    assert.match(commandsRs, /fn encode_windows_powershell_script/);
    assert.match(commandsRs, /fn spawn_windows_powershell_helper/);
    assert.match(commandsRs, /"-EncodedCommand"/);
    assert.match(commandsRs, /Test-Path -LiteralPath/);
    assert.match(commandsRs, /Copy-Item -LiteralPath/);
    assert.match(commandsRs, /custom_directory_windows_msi_is_not_misdetected_as_portable/);
  });
});

describe('Upgraded Unused Images & Attachments Cleaner — multi-dir scan, thumbnails & fast entry points', () => {
  it('wires custom/Obsidian/loose-image scanning, thumbnails, File menu, FileTree context menu, Writing settings, and zh command title', () => {
    const modalVue = readFileSync(resolve(appSrc, 'components/UnusedAssetsModal.vue'), 'utf8');
    const appMenuTs = readFileSync(resolve(appSrc, 'lib/app-menu.ts'), 'utf8');
    const treeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');
    const settingsVue = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');
    const zhTs = readFileSync(resolve(appSrc, 'i18n/zh.ts'), 'utf8');
    const commandsRs = readFileSync(resolve(appSrc, '../src-tauri/src/commands.rs'), 'utf8');

    assert.match(modalVue, /extraAssetDirs/);
    assert.match(modalVue, /includeWorkspaceImages/);
    assert.match(modalVue, /allowWorkspaceImages/);
    assert.match(modalVue, /convertFileSrc/);
    assert.match(modalVue, /unused-assets-lightbox/);
    assert.match(appMenuTs, /item\('workspace\.cleanUnusedAssets'/);
    assert.match(treeVue, /openUnusedAssetsCleanup/);
    assert.match(settingsVue, /<section data-cat="writing">[\s\S]*?openUnusedAssetsModal/);
    assert.match(zhTs, /cleanUnusedAssets:\s*"清理未引用的图片与附件…"/);
    assert.match(commandsRs, /fn scan_unused_assets_with_options/);
    assert.match(commandsRs, /unused_assets_upgraded_scans_per_file_obsidian_custom_and_loose_images_safely/);
  });
});

describe('SettingsPanel — always-visible app version & quick check-update in nav footer + Advanced', () => {
  it('fetches app version via getVersion() and renders it in the left nav footer and Advanced update card', () => {
    const settingsVue = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');
    assert.match(settingsVue, /import \{ getVersion \} from '@tauri-apps\/api\/app';/);
    assert.match(settingsVue, /class="settings__nav-version-row"/);
    assert.match(settingsVue, /SoloMD v\{\{ appVersion \}\}/);
    assert.match(settingsVue, /当前版本：SoloMD v\$\{appVersion\}/);
  });
});

describe('#822 — MDZip producer.application preservation, symlink preservation & Apple org.mdzip.mdz UTI', () => {
  it('wires symlink notice in useFiles.ts and declares org.mdzip.mdz across tauri.conf.json, Info.plist, and ios-project-overlay.yml', () => {
    const useFilesTs = readFileSync(resolve(appSrc, 'composables/useFiles.ts'), 'utf8');
    const tauriConf = readFileSync(resolve(appSrc, '../src-tauri/tauri.conf.json'), 'utf8');
    const infoPlist = readFileSync(resolve(appSrc, '../src-tauri/Info.plist'), 'utf8');
    const iosOverlay = readFileSync(resolve(appSrc, '../src-tauri/ios-project-overlay.yml'), 'utf8');

    assert.match(useFilesTs, /symlink_count/);
    assert.match(tauriConf, /"contentTypes":\s*\[\s*"org\.mdzip\.mdz"\s*\]/);
    assert.match(infoPlist, /<key>UTImportedTypeDeclarations<\/key>[\s\S]*?<string>org\.mdzip\.mdz<\/string>/);
    assert.match(iosOverlay, /UTImportedTypeDeclarations:[\s\S]*?UTTypeIdentifier:\s*org\.mdzip\.mdz/);
    assert.match(iosOverlay, /CFBundleTypeName:\s*MDZip Document[\s\S]*?-\s*org\.mdzip\.mdz/);
  });
});

describe('#823 — Compact PDF export for single-heading notes & Retina 144 DPI PNG screenshots', () => {
  it('skips auto-inserting a full-page TOC for 0 or 1 heading notes while keeping it for 2+ headings or explicit [TOC]', () => {
    const singleHeading = [
      '## 满填充透明背景二维码生成',
      '',
      '前几天项目上线的时候发现一个问题。',
      '',
      '![qr](./qr.png)',
    ].join('\n');
    assert.equal(countMarkdownHeadings(singleHeading), 1);
    assert.equal(withPdfToc(singleHeading), singleHeading);

    // Headings inside fenced code blocks must not inflate the heading count
    const oneHeadingPlusCode = '# Only Real Title\n\n```md\n## Not A Heading\n### Also Code\n```\n';
    assert.equal(countMarkdownHeadings(oneHeadingPlusCode), 1);
    assert.equal(withPdfToc(oneHeadingPlusCode), oneHeadingPlusCode);

    // Explicit [TOC] is always preserved even on a 1-heading note
    const explicitToc = '[TOC]\n\n# Single\n';
    assert.equal(withPdfToc(explicitToc), explicitToc);

    // Multi-section notes (2+ headings) still get auto [TOC]
    const multiSection = '# Guide\n\n## Setup\n\n## Usage\n';
    assert.equal(countMarkdownHeadings(multiSection), 3);
    assert.ok(withPdfToc(multiSection).startsWith('[TOC]\n\n'));
  });

  it('computes logical CSS width from HiDPI PNG pHYs chunk (144 DPI macOS Retina -> 2x scale)', () => {
    // Build a minimal PNG header (signature + IHDR 614x718 + pHYs 5669 px/m = 144 DPI)
    const buf = new Uint8Array(8 + 25 + 21);
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const dv = new DataView(buf.buffer);
    // IHDR chunk at offset 8 (len=13, type='IHDR', width=614, height=718)
    dv.setUint32(8, 13, false);
    buf.set([0x49, 0x48, 0x44, 0x52], 12);
    dv.setUint32(16, 614, false);
    dv.setUint32(20, 718, false);
    // pHYs chunk at offset 33 (len=9, type='pHYs', ppuX=5669, ppuY=5669, unit=1)
    dv.setUint32(33, 9, false);
    buf.set([0x70, 0x48, 0x59, 0x73], 37);
    dv.setUint32(41, 5669, false);
    dv.setUint32(45, 5669, false);
    buf[49] = 1;

    assert.equal(parsePngLogicalWidth(buf), 307);
    const dataUrl = `data:image/png;base64,${Buffer.from(buf).toString('base64')}`;
    assert.equal(parsePngLogicalWidth(dataUrl), 307);

    // Standard 72 DPI (2835 px/m) should NOT be scaled
    dv.setUint32(41, 2835, false);
    assert.equal(parsePngLogicalWidth(buf), null);
  });

  it('keeps PDF images at natural proportional scale (no forced Retina 50% downscaling) and syncs TOC toggle across Settings & Export Dialog', () => {
    const printOverlayTs = readFileSync(resolve(appSrc, 'lib/print-overlay.ts'), 'utf8');
    const pdfExportTs = readFileSync(resolve(appSrc, 'lib/pdf-export.ts'), 'utf8');
    const mainCss = readFileSync(resolve(appSrc, 'styles/main.css'), 'utf8');
    const settingsTs = readFileSync(resolve(appSrc, 'stores/settings.ts'), 'utf8');
    const exportDialogVue = readFileSync(resolve(appSrc, 'components/CustomExportDialog.vue'), 'utf8');

    // #823 follow-up — must NOT forcibly halve Retina PNGs in print/PDF output
    assert.doesNotMatch(printOverlayTs, /applyRetinaPdfImageSizing\(/);
    assert.doesNotMatch(pdfExportTs, /applyRetinaPdfImageSizing\(/);
    // Keep proportional max-width / max-height / break-inside page-fit rules
    assert.match(mainCss, /body\.solomd-printing \.solomd-print-content img[\s\S]*?width:\s*auto;[\s\S]*?max-height:\s*230mm;[\s\S]*?break-inside:\s*avoid;/);
    // TOC option in Export Dialog & Settings PDF defaults stay bidirectionally synced
    assert.match(settingsTs, /setPdfDefaults[\s\S]*?if \(typeof patch\.toc === 'boolean'\)[\s\S]*?this\.exportIncludeTocPage = this\.pdfDefaults\.toc;/);
    assert.match(exportDialogVue, /settings\.setExportIncludeTocPage/);
  });
});

describe('#833 — Prevent partial push before pull from resurrecting remotely deleted empty folders', () => {
  it('wires 3-way directory merge and dir_tombstones reconciliation in webdav_sync.rs', () => {
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    assert.match(syncRs, /fn merge_synced_dirs_for_push\([\s\S]*?remote_dir_tombstones:\s*&BTreeMap<String, i64>/);
    assert.match(syncRs, /fn reconcile_dir_tombstones_for_push\(/);
    assert.match(syncRs, /issue_833_partial_push_before_pull_must_not_resurrect_remotely_deleted_folder/);
  });
});

describe('#834 & #835 — Sync trigger-reason/failure logging, Baidu errno=-6 fast-fail & StatsPill watchdog', () => {
  it('wires Baidu auth error fast-fail, BFS fallback deadline, trigger_reason & terminal failure progress across Rust and Vue', () => {
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    const ghSyncTs = readFileSync(resolve(appSrc, 'composables/useGithubSync.ts'), 'utf8');
    const commandsTs = readFileSync(resolve(appSrc, 'composables/useCommands.ts'), 'utf8');
    const settingsVue = readFileSync(resolve(appSrc, 'components/WebdavSyncSettings.vue'), 'utf8');
    const statsPillVue = readFileSync(resolve(appSrc, 'components/StatsPill.vue'), 'utf8');

    // #835 — Baidu errno=-6/110/111 auth error fast-fail & BFS timeout
    assert.match(syncRs, /fn baidu_auth_error_message\(errno:\s*i64/);
    assert.match(syncRs, /BFS_FALLBACK_TIMEOUT_SECS/);
    assert.match(syncRs, /fn finalize_sync_command_result\(/);
    assert.match(syncRs, /issue_835_baidu_auth_error_detection_and_terminal_failure_logging/);
    // #835 — StatsPill safety watchdog & failure label
    assert.match(statsPillVue, /cloudSyncStaleTimer/);
    assert.match(statsPillVue, /同步下载失败/);
    // #834 — Trigger reason logged in Rust & passed by all frontend sync triggers
    assert.match(syncRs, /fn log_sync_trigger_reason\(/);
    assert.match(ghSyncTs, /文件保存触发自动上传/);
    assert.match(ghSyncTs, /客户端启动自动同步下载/);
    assert.match(ghSyncTs, /handleSyncAuthIssue/);
    assert.match(commandsTs, /客户端手工执行同步上传/);
    assert.match(commandsTs, /客户端手工执行同步下载/);
    assert.match(settingsVue, /设置页手工执行同步上传/);
    assert.match(settingsVue, /设置页手工执行同步下载/);
    assert.match(settingsVue, /webdav-sync__auth-guide/);
    assert.match(statsPillVue, /stats-pill__auth-alert/);
  });

  it('classifies OAuth expiry, R2/WebDAV auth failure, passphrase mismatch, and missing vault dir accurately', () => {
    resetSyncAuthGuideStateForTests();

    const baidu = classifySyncAuthIssue(
      'cloud_api',
      '百度网盘授权已过期或失效（errno=-6 Invalid Bduss）',
      'baidu',
    );
    assert.equal(baidu?.kind, 'oauth_expired');
    assert.equal(baidu?.channel, 'cloud_api');
    assert.match(baidu?.titleZh ?? '', /百度网盘授权已过期/);

    const onedrive = classifySyncAuthIssue(
      'cloud_api',
      'OneDrive API error: InvalidAuthenticationToken (HTTP 401)',
      'onedrive',
    );
    assert.equal(onedrive?.kind, 'oauth_expired');
    assert.match(onedrive?.titleZh ?? '', /OneDrive授权已过期/);

    const r2 = classifySyncAuthIssue('cloud_api', 'HTTP 403 InvalidAccessKeyId', 'r2');
    assert.equal(r2?.kind, 'credentials_invalid');
    assert.match(r2?.titleZh ?? '', /Cloudflare R2/);

    const webdav = classifySyncAuthIssue('webdav', 'HTTP 401 Unauthorized', undefined);
    assert.equal(webdav?.kind, 'credentials_invalid');
    assert.equal(webdav?.channel, 'webdav');

    const passErr = classifySyncAuthIssue('webdav', '解密失败：加密口令不匹配');
    assert.equal(passErr?.kind, 'passphrase_mismatch');

    const vaultDir = classifySyncAuthIssue('local_vault', '本地网盘同步目录不存在');
    assert.equal(vaultDir?.kind, 'vault_dir_missing');

    // Conflicts and transient network blips must NOT be misclassified as auth issues
    assert.equal(
      classifySyncAuthIssue('cloud_api', '检测到多端并发修改，为避免覆盖请先拉取', 'baidu'),
      null,
    );
    assert.equal(classifySyncAuthIssue('cloud_api', 'error sending request: timed out', 'baidu'), null);

    // State lifecycle: report -> active -> clear
    assert.ok(baidu);
    reportSyncAuthIssue(baidu);
    assert.equal(getActiveSyncAuthIssue()?.key, baidu.key);
    clearSyncAuthIssue('webdav');
    assert.equal(getActiveSyncAuthIssue()?.key, baidu.key);
    clearSyncAuthIssue('cloud_api');
    assert.equal(getActiveSyncAuthIssue(), null);
  });
});

describe('#836 — Unclosed CommonMark Type-6 HTML blocks, GitHub callouts in Live Edit & blockquote-nested code blocks', () => {
  it('recognizes unclosed styled/structured HTML blocks in Live Edit and auto-closes orphaned container tags in Preview', () => {
    const bannerLines = [
      `<div style='background: #113362; padding: 12px; display: table; width: 100%'>`,
      ` <dt style="background: #4198C7; color: #FFFFFF; float: left;">Readme</dt>`,
      ` <dt style="background: #307195; color: #FFFFFF; float: left;">>_Web Terminal</dt>`,
      `  <dt style="color: #FFFFFF; float: right;"><b>参考答案</b></dt>`,
      ``,
      `1. 切换 kubernetes 集群`,
    ];
    assert.equal(findHtmlBlockEnd(bannerLines, 0), 3);
    // Bare incomplete stub with plain text must still return null
    assert.equal(findHtmlBlockEnd(['<div>', 'missing close'], 0), null);

    const rendered = renderMarkdown(bannerLines.join('\n'));
    const opens = (rendered.match(/<div\b/gi) ?? []).length;
    const closes = (rendered.match(/<\/div>/gi) ?? []).length;
    assert.equal(opens, closes, `expected balanced <div> tags, got ${opens} open vs ${closes} close`);
    assert.match(rendered, /参考答案<\/b><\/dt>\s*<\/div><\/div><ol/);
  });

  it('drops stray empty <p></p> after callout marker in Preview and wires callouts + blockquote-nested fences in cm-live-render.ts', () => {
    const calloutMd = [
      '> [!tip]',
      '>',
      '> [Kubernetes 文档](https://kubernetes.io/zh-cn/docs/)',
    ].join('\n');
    const html = renderMarkdown(calloutMd);
    assert.match(html, /class="md-callout md-callout--tip"/);
    assert.doesNotMatch(html, /<p[^>]*><\/p>/);
    assert.match(html, /Kubernetes 文档/);

    const liveRenderTs = readFileSync(resolve(appSrc, 'lib/cm-live-render.ts'), 'utf8');
    assert.match(liveRenderTs, /class CalloutLabelWidget extends WidgetType/);
    assert.match(liveRenderTs, /cm-md-callout--tip/);
    assert.match(liveRenderTs, /overlapsCalloutMarker/);
    assert.match(liveRenderTs, /let inBlockquote =/);
    assert.match(liveRenderTs, /\.cm-md-quote-line\.cm-md-fenced-line/);
  });
});

describe('#824 — Unified daily app log filename & local lifecycle/operation logging', () => {
  it('removes _sync_ from daily log filename, registers append_app_log, and logs startup/network/update/rename/move/delete/save events', () => {
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    const commandsRs = readFileSync(resolve(appSrc, '../src-tauri/src/commands.rs'), 'utf8');
    const libRs = readFileSync(resolve(appSrc, '../src-tauri/src/lib.rs'), 'utf8');
    const runnerRs = readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8');
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    const updateCheck = readFileSync(resolve(appSrc, 'composables/useUpdateCheck.ts'), 'utf8');
    const fileTree = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');

    assert.match(syncRs, /format!\("solomd\(\{dev_id\}\)_\{date_key\}\.log"\)/);
    assert.match(syncRs, /pub fn append_app_log\(/);
    assert.match(syncRs, /SoloMD开始启动/);
    assert.match(syncRs, /改名冲突查询：/);
    assert.match(syncRs, /冲突原因：/);
    assert.match(libRs, /webdav_sync::append_app_log/);
    assert.match(runnerRs, /webdav_sync::append_app_log/);

    assert.match(commandsRs, /文件保存：/);
    assert.match(commandsRs, /改名成功：/);
    assert.match(commandsRs, /移动：`/);
    assert.match(commandsRs, /pub fn fs_move_with_workspace[\s\S]*?移动：`/);
    assert.match(commandsRs, /删除文件：/);
    assert.match(commandsRs, /删除文件夹：/);
    assert.match(commandsRs, /文件夹连带删除文件：/);

    assert.match(appVue, /SoloMD启动就绪/);
    assert.match(appVue, /网络中断/);
    assert.match(appVue, /网络连接恢复/);
    assert.match(updateCheck, /检查更新\.\.\./);
    assert.match(updateCheck, /发现新版本 v/);
    assert.match(updateCheck, /开始下载新版本 v/);
    assert.match(updateCheck, /下载完成/);
    assert.match(fileTree, /改名准备：/);
  });
});

describe('#814 — Hardened local image rendering on Windows', () => {
  it('strips Windows extended-length verbatim path prefixes and reuses cached IPC data URLs', async () => {
    assert.equal(normalizePath('\\\\?\\D:\\notes\\./xxx.png'), 'D:/notes/xxx.png');
    assert.equal(normalizePath('\\\\?\\UNC\\fileserver\\share\\docs\\./xxx.png'), '//fileserver/share/docs/xxx.png');
    assert.equal(
      resolveImagePath('./xxx.png', null, '\\\\?\\C:\\Users\\demo\\notes\\post.md'),
      'C:/Users/demo/notes/xxx.png',
    );

    const pngPath = 'C:/Users/demo/notes/cached-814.png';
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const dataUrl = await loadLocalImageDataUrl(pngPath, async (p) => (p === pngPath ? pngBytes : null));
    assert.equal(dataUrl, 'data:image/png;base64,iVBORw==');
    assert.equal(
      resolveImageSrc('./cached-814.png', null, 'C:\\Users\\demo\\notes\\post.md'),
      'data:image/png;base64,iVBORw==',
    );
  });

  it('binds onerror before setting img.src in live blocks and refreshes Live Edit on tab.filePath changes', () => {
    const liveBlocks = readFileSync(resolve(appSrc, 'lib/cm-live-blocks.ts'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');

    const onerrorIdx = liveBlocks.indexOf('img.onerror = handleImageError;');
    const setSrcIdx = liveBlocks.indexOf('img.src = this.src;');
    assert.ok(onerrorIdx > 0 && setSrcIdx > onerrorIdx, 'img.onerror must be bound before img.src');
    assert.match(liveBlocks, /else if \(img\.complete && img\.naturalWidth === 0\)/);
    assert.match(editorVue, /watch\(\s*\(\) => props\.tab\.filePath,/);
  });
});

describe('#830 — Daily notes organized into two-level YYYY/MM folders', () => {
  it('defaults to YYYY/MM/YYYY-MM-DD.md with zero-padded month and extracts leaf wikilink stem', () => {
    assert.equal(DEFAULT_DAILY_NOTES_FORMAT, 'YYYY/MM/YYYY-MM-DD.md');
    const feb = new Date(2026, 1, 5); // 2026-02-05
    const oct = new Date(2026, 9, 21); // 2026-10-21
    const febPath = formatDailyFilename(feb, DEFAULT_DAILY_NOTES_FORMAT);
    const octPath = formatDailyFilename(oct, DEFAULT_DAILY_NOTES_FORMAT);
    assert.equal(febPath, '2026/02/2026-02-05.md');
    assert.equal(octPath, '2026/10/2026-10-21.md');
    assert.ok(febPath < octPath, 'two-digit month must sort February before October');
    assert.equal(dailyNoteLeafStem(febPath), '2026-02-05');
  });
});

describe('#829 — Structured SyncConflictGuardModal & Conflict Fix Confirmation dialog', () => {
  it('parses bulleted conflict reasons, multi-file newer-cloud lists, and rename guards into 2-column rows', () => {
    const bulletMsg =
      '检测到多端并发修改，已阻止覆盖或产生双份重复文件：\n' +
      '• 冲突类型：同名文件冲突｜云端已存在其他设备新建的「01 测试文件夹/02 同步目录-2/同步测试文件_2_2.md」，已阻止覆盖\n' +
      '请先执行「从网盘下载」合并冲突后再上传';
    const parsed1 = parseConflictWarningMessage(bulletMsg, true);
    assert.match(parsed1.headline, /检测到多端并发修改/);
    assert.match(parsed1.advice, /先执行同步下载/);
    assert.equal(parsed1.items.length, 1);
    assert.equal(parsed1.items[0].reason, '同名文件冲突');
    assert.equal(parsed1.items[0].path, '01 测试文件夹/02 同步目录-2/同步测试文件_2_2.md');

    const newerMsg =
      '检测到多端并发修改，已阻止覆盖云端较新版本：a.md、dir/b.md。请先执行「从网盘下载」合并冲突后再上传（其余 2 个无冲突文件已正常上传）';
    const parsed2 = parseConflictWarningMessage(newerMsg, true);
    assert.equal(parsed2.items.length, 2);
    assert.equal(parsed2.items[0].path, 'a.md');
    assert.equal(parsed2.items[1].path, 'dir/b.md');
    assert.equal(parsed2.footerNote, '其余 2 个无冲突文件已正常上传');

    const guardModal = readFileSync(resolve(appSrc, 'components/SyncConflictGuardModal.vue'), 'utf8');
    const conflictModal = readFileSync(resolve(appSrc, 'components/SyncConflictModal.vue'), 'utf8');
    assert.match(guardModal, /冲突原因/);
    assert.match(guardModal, /文件\(夹\)路径/);
    assert.match(conflictModal, /同步冲突修复确认/);
    assert.match(conflictModal, /新内容写入：/);
  });
});

describe('#825 — Obsidian ^blockid anchors, [[note#^blockid]], [[note#heading]], and absolute-path wikilinks', () => {
  it('parses workspace & absolute-path wikilinks with headings/block IDs and finds ^blockid lines outside code fences', () => {
    const p1 = parseWikilinkTarget('note#^my-id|Custom');
    assert.deepEqual(p1, {
      target: 'note',
      heading: '^my-id',
      blockId: 'my-id',
      alias: 'Custom',
      isAbsolutePath: false,
    });

    const p2 = parseWikilinkTarget('C:/Users/me/notes/note.md#^blk-2');
    assert.equal(p2.isAbsolutePath, true);
    assert.equal(p2.target, 'C:/Users/me/notes/note.md');
    assert.equal(p2.blockId, 'blk-2');

    const p3 = parseWikilinkTarget('/Users/me/notes/note.md#Section One');
    assert.equal(p3.isAbsolutePath, true);
    assert.equal(p3.target, '/Users/me/notes/note.md');
    assert.equal(p3.heading, 'Section One');

    assert.equal(isAbsoluteLocalPath('C:\\Users\\me\\a.md'), true);
    assert.equal(isAbsoluteLocalPath('folder/note'), false);

    const md = [
      '# Title',
      '```md',
      'ignored line ^fake-id',
      '```',
      'Target paragraph text ^my-id',
      '- Bullet item ^list-1',
    ].join('\n');
    const blocks = extractBlockIds(md);
    assert.deepEqual(
      blocks.map((b) => [b.id, b.line]),
      [
        ['my-id', 5],
        ['list-1', 6],
      ],
    );
    assert.equal(findBlockIdLine(md, '^my-id'), 5);
    assert.equal(findBlockIdLine(md, 'fake-id'), null);

    const rendered = renderMarkdown('Paragraph ^my-id\n\nSee [[note#^my-id]] and 2^10^');
    assert.match(rendered, /data-block-id="my-id"/);
    assert.match(rendered, /data-wikilink-target="note"/);
    assert.match(rendered, /data-wikilink-heading="\^my-id"/);
    assert.match(rendered, /<sup>10<\/sup>/);
  });
});

describe('#831 & #832 — Complete scrollable conflict file list & Space/Enter confirm shortcut', () => {
  it('parses all 10+ conflicting files without truncation and handles repair/folder-update lists (#831)', () => {
    const files = Array.from({ length: 10 }, (_, i) => `dir/file_${i + 1}.md`);
    const msg = `检测到多端并发修改，已阻止覆盖云端较新版本：${files.join('、')}，共 10 个文件。请先执行「从网盘下载」合并冲突后再上传`;
    const parsed = parseConflictWarningMessage(msg, true);
    assert.equal(parsed.items.length, 10);
    assert.deepEqual(
      parsed.items.map((it) => it.path),
      files,
    );
    assert.equal(parsed.footerNote, '共涉及 10 个冲突文件');

    const repairMsg = `检测到云端存在其他设备的较新更新（${files.join('、')}，共 10 个文件），为避免冲突与覆盖风险，修复性上传已终止。`;
    const parsedRepair = parseConflictWarningMessage(repairMsg, true);
    assert.equal(parsedRepair.items.length, 10);

    const guardModal = readFileSync(resolve(appSrc, 'components/SyncConflictGuardModal.vue'), 'utf8');
    assert.match(guardModal, /overflow-y:\s*auto/);
  });

  it('autofocuses Confirm and supports Space/Enter confirmation in SyncConflictModal (#832)', () => {
    const conflictModal = readFileSync(resolve(appSrc, 'components/SyncConflictModal.vue'), 'utf8');
    assert.match(conflictModal, /onResolveConfirmKeyCapture/);
    assert.match(conflictModal, /data-autofocus/);
    assert.match(conflictModal, /data-scm-confirm-cancel/);
    assert.match(conflictModal, /e\.key === ' '[\s\S]*?e\.code === 'Space'/);
  });
});

describe('#848 — /toc inserts a table of contents; paragraph on Mod+Alt+0', () => {
  it('offers [TOC] in the slash popup and binds Convert to Paragraph', async () => {
    const { SLASH_BLOCKS } = await import('./slash-blocks.ts');
    const toc = SLASH_BLOCKS.find((b) => b.id === 'toc');
    assert.ok(toc, 'slash popup should offer a toc block');
    assert.equal(toc!.snippet, '[TOC]\n${cursor}');
    assert.ok(toc!.keywords?.includes('目录'));

    const { KEY_ACTIONS, resolveBindings } = await import('./keybindings.ts');
    assert.deepEqual(
      KEY_ACTIONS.find((a) => a.id === 'heading.paragraph')?.defaults,
      ['Mod+Alt+0'],
    );
    assert.equal(resolveBindings({}, 'windows').get('Mod+Alt+0'), 'heading.paragraph');
  });
});

describe('#855 — Mod+U underlines inside the CodeMirror pane', () => {
  it('binds the chord in the editor keymap and swallows the webview default', () => {
    const editor = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.match(editor, /key:\s*'Mod-u'/);
    assert.match(editor, /applyFormatKind\('underline'\)/);
    assert.match(editor, /key:\s*'Mod-u',[\s\S]{0,200}?preventDefault:\s*true/);
  });

  it('filters historyKeymap through cmKeyOwnedByApp so undoSelection does not shadow Mod-u', async () => {
    const editor = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    // historyKeymap binds Mod-u to undoSelection; spreading it raw in the static
    // keymap ahead of our Mod-u binding caused Ctrl+U to collapse selection and
    // jump the caret back to the line end instead of underlining.
    assert.match(editor, /\[\.\.\.defaultKeymap,\s*\.\.\.searchKeymap,\s*\.\.\.historyKeymap\]/);
    const staticKeymapMatch = editor.match(/baseKeymapCompartment\.of\(baseKeymap\(\)\),[\s\S]*?keymap\.of\(\[([\s\S]*?)\]\)/);
    assert.ok(staticKeymapMatch, 'expected static keymap.of([...]) after baseKeymapCompartment');
    assert.doesNotMatch(
      staticKeymapMatch[1],
      /\.\.\.historyKeymap/,
      'unfiltered historyKeymap must not sit in the static keymap where its Mod-u shadows underline',
    );

    const { historyKeymap } = await import('@codemirror/commands');
    const { cmKeyOwnedByApp } = await import('./keybindings.ts');
    assert.ok(
      historyKeymap.some((b) => b.key === 'Mod-u'),
      'sanity check: @codemirror/commands historyKeymap defines Mod-u (undoSelection)',
    );
    for (const platform of ['windows', 'mac', 'linux'] as const) {
      const filtered = historyKeymap.filter((b) => !cmKeyOwnedByApp(b, {}, platform));
      assert.equal(
        filtered.some((b) => b.key === 'Mod-u'),
        false,
        `Mod-u from historyKeymap must be filtered out on ${platform} while fmt.underline owns Mod+U`,
      );
      assert.equal(
        filtered.some((b) => b.key === 'Mod-z'),
        true,
        `Mod-z undo must remain active on ${platform}`,
      );
      const rebound = historyKeymap.filter(
        (b) => !cmKeyOwnedByApp(b, { 'fmt.underline': ['Mod+Alt+U'] }, platform),
      );
      assert.equal(
        rebound.some((b) => b.key === 'Mod-u'),
        true,
        `Mod-u from historyKeymap should be restored on ${platform} when fmt.underline is rebound`,
      );
    }
  });
});
