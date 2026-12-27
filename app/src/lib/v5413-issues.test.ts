import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preprocessMarkdown, renderMarkdown } from './markdown.ts';
import { loadRenderDeps } from './render-deps.ts';
import {
  resolveNoteAttachmentTarget,
  findConsolidatableImages,
  rewriteConsolidatedImageLinks,
} from './image-consolidate.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('#793 — GFM tables render reliably in Split/Preview after lists and headings', () => {
  const userTable = [
    '| 阶段 | 日期 | 交付物 | 验收点 |',
    '| --- | --- | --- | --- |',
    '| **A 底座与契约** | 2026-12-07 ~ 12-10 | E10 接口授权清单 + 字段映射表；**抄送节点配置 + 4 项抄送验证**；`AiPreAuditGateway` + `OcrGateway` | **抄送待办能取到 requestId、且「需批注」不阻塞归档** |',
    '| **B 旁路编排** | 2026-12-11 ~ 12-18 | 三个领域包 + 三张表；**双熔断器**；单元测试 | 用 Mock 跑通旁路；**停掉 Mock 服务，E10 流程仍全程正常** |',
  ].join('\n');

  it('renders a top-level table after a two-digit ordered list (10.) + blank line + heading as <table>, not an indented code block', () => {
    const md = `10. 前期准备事项\n\n## 排期计划\n\n${userTable}`;
    const pre = preprocessMarkdown(md);
    const headerLine = pre.split('\n').find((l) => l.includes('交付物'));
    assert.equal(headerLine?.startsWith('| '), true, `top-level table must not be indented: ${JSON.stringify(headerLine)}`);

    const html = renderMarkdown(md);
    assert.match(html, /<table\b/);
    assert.doesNotMatch(html, /<pre[^>]*><code[^>]*>\|\s*阶段/);
  });

  it('renders a column-0 table placed immediately below bullet or ordered list items without a blank line', () => {
    for (const prefix of ['- 列表条目', '1. 第一条', '10. 第十条']) {
      const html = renderMarkdown(`${prefix}\n${userTable}`);
      assert.match(html, /<table\b/, `failed for prefix: ${prefix}`);
      assert.match(html, /<th>交付物<\/th>|<th[^>]*>交付物<\/th>/);
    }
  });

  it('keeps genuinely indented tables nested inside a list item', () => {
    const md = [
      '10. 列表内嵌表格',
      '  | 阶段 | 日期 |',
      '  | --- | --- |',
      '  | A | 12-07 |',
    ].join('\n');
    const html = renderMarkdown(md);
    assert.match(html, /<ol[^>]*>[\s\S]*<li[^>]*>[\s\S]*<table\b/);
  });
});

describe('#791 — Active-line highlight height consistency & table cell vertical centering', () => {
  it('activeLineExtension paints highlight excluding --cm-line-para-pad so blank-line neighbors share identical bar height', () => {
    const themesTs = readFileSync(resolve(appSrc, 'lib/themes.ts'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.match(themesTs, /backgroundSize:\s*'100% calc\(100% - var\(--cm-line-para-pad, 0px\)\)'/);
    assert.match(editorVue, /'--cm-line-para-pad':\s*`\$\{paraPadEm\}em`/);
    assert.match(editorVue, /--cm-line-para-pad:\s*calc\(var\(--paragraph-spacing,\s*0\.9em\)\s*\*\s*0\.45\)/);
  });

  it('table cell empty-row struts avoid inline-block + overflow:hidden baseline shift and vertically center cells', () => {
    const targets = [
      'lib/cm-live-blocks.ts',
      'components/Editor.vue',
      'components/Preview.vue',
      'lib/html-export.ts',
      'lib/image-export.ts',
      'lib/pdf-export.ts',
    ];
    for (const rel of targets) {
      const src = readFileSync(resolve(appSrc, rel), 'utf8');
      // No `th::after`/`td::after` rule should use `display: inline-block` + `overflow: hidden`
      assert.doesNotMatch(
        src,
        /td::after[\s\S]{0,160}display:\s*'?inline-block'?[\s\S]{0,120}overflow:\s*'?hidden'?/,
        `${rel} still uses inline-block + overflow:hidden on td::after`,
      );
      assert.match(
        src,
        /vertical-?align['"]?:\s*'?middle'?/i,
        `${rel} should set vertical-align: middle on table cells`,
      );
    }
  });
});

describe('#759 — Unused workspace assets cleanup modal, command & i18n wiring', () => {
  it('wires UnusedAssetsModal in App.vue, SettingsPanel.vue, useCommands.ts, and dispatches workspace-mutated for sync', () => {
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    const modalVue = readFileSync(resolve(appSrc, 'components/UnusedAssetsModal.vue'), 'utf8');
    const cmdsTs = readFileSync(resolve(appSrc, 'composables/useCommands.ts'), 'utf8');
    const settingsVue = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');
    assert.match(appVue, /UnusedAssetsModal/);
    assert.match(appVue, /solomd:open-unused-assets/);
    assert.match(cmdsTs, /workspace\.cleanUnusedAssets/);
    assert.match(settingsVue, /openUnusedAssetsModal/);
    assert.match(modalVue, /invoke<UnusedAssetsScanResult>\('scan_unused_assets'/);
    assert.match(modalVue, /invoke<CleanupAssetsResult>\('cleanup_unused_assets'/);
    assert.match(modalVue, /solomd:workspace-mutated/);
  });
});

describe('#751 — Opt-in local fenced code block runner (default OFF)', () => {
  it('defaults codeBlockRunEnabled to false and wires run_code_block across code-copy, Preview, Editor & Settings', () => {
    const settingsTs = readFileSync(resolve(appSrc, 'stores/settings.ts'), 'utf8');
    const codeCopyTs = readFileSync(resolve(appSrc, 'lib/code-copy.ts'), 'utf8');
    const previewVue = readFileSync(resolve(appSrc, 'components/Preview.vue'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    const settingsVue = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');

    assert.match(settingsTs, /codeBlockRunEnabled:\s*false/);
    assert.match(codeCopyTs, /invoke<CodeRunResult>\('run_code_block'/);
    assert.match(codeCopyTs, /RUNNABLE_CODE_LANGUAGES/);
    assert.match(previewVue, /settings\.codeBlockRunEnabled/);
    assert.match(editorVue, /settings\.codeBlockRunEnabled/);
    assert.match(settingsVue, /settings\.toggleCodeBlockRunEnabled\(\)/);
  });
});

describe('#757 (v5.5) — Sharded collaborative sync engine & shard observability UI', () => {
  it('wires sync_get_workspace_shard_info in WebdavSyncSettings.vue and registers it in both lib.rs and runner.rs', () => {
    const syncVue = readFileSync(resolve(appSrc, 'components/WebdavSyncSettings.vue'), 'utf8');
    const libRs = readFileSync(resolve(appSrc, '../src-tauri/src/lib.rs'), 'utf8');
    const runnerRs = readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8');

    assert.match(syncVue, /invoke<WorkspaceShardInfo>\('sync_get_workspace_shard_info'/);
    assert.match(syncVue, /syncShard\.badge/);
    assert.match(syncVue, /shardInfo\.shard_filename/);
    assert.match(libRs, /webdav_sync::sync_get_workspace_shard_info/);
    assert.match(runnerRs, /webdav_sync::sync_get_workspace_shard_info/);
  });

  it('provides syncShard i18n keys across all 35 locale files', () => {
    const locales = [
      'de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'sv', 'tr', 'uk', 'zh', 'zh-TW',
      'ar', 'vi', 'id', 'th', 'hi', 'cs', 'he', 'no', 'da', 'fi',
      'ca', 'ro', 'hu', 'el', 'sk', 'ms', 'hr', 'fa', 'ur',
    ];
    for (const loc of locales) {
      const src = readFileSync(resolve(appSrc, `i18n/${loc}.ts`), 'utf8');
      assert.match(src, /syncShard:\s*\{[\s\S]*badge:[\s\S]*shardLabel:[\s\S]*tooltip:[\s\S]*trackedFiles:/, `missing syncShard in ${loc}.ts`);
    }
  });
});

describe('#796 — FileTree context menu single-letter access keys', () => {
  it('assigns unique data-accesskey attributes including E (Expand) and C (Collapse) and handles Windows IME via e.code', () => {
    const ftreeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');
    const keys = [...ftreeVue.matchAll(/data-accesskey="([A-Z]+)"/g)].map((m) => m[1]);
    assert.ok(keys.includes('E'), 'Expand All Subfolders must bind access key E');
    assert.ok(keys.includes('C'), 'Collapse All Subfolders must bind access key C');
    assert.ok(keys.includes('N'), 'New File must bind access key N');
    assert.ok(keys.includes('F'), 'New Folder must bind access key F');
    assert.ok(keys.includes('R'), 'Rename must bind access key R');
    assert.ok(keys.includes('D'), 'Delete must bind access key D');
    assert.ok(keys.includes('O'), 'Reveal must bind access key O');
    assert.equal(new Set(keys).size, keys.length, `duplicate data-accesskey detected: ${keys.join(', ')}`);
    assert.match(ftreeVue, /window\.addEventListener\('keydown',\s*onWindowKeyCapture,\s*true\)/);
    assert.match(ftreeVue, /\^Key\(\[A-Z\]\)\$/);
  });
});

describe('#794 — Consolidate note images into configured attachments folder', () => {
  it('resolves per-file, shared, custom, and front-matter imageRoot attachment targets', () => {
    const perFile = resolveNoteAttachmentTarget('/Users/alice/docs/mynote.md', '# Hi', {
      attachmentMode: 'per-file',
      assetsDirName: '_assets',
      attachmentCustomPath: './images/${filename}/',
    });
    assert.equal(perFile.targetDir, '/Users/alice/docs/mynote.assets');
    assert.equal(perFile.urlPrefix, 'mynote.assets');

    const shared = resolveNoteAttachmentTarget('/Users/alice/docs/mynote.md', '# Hi', {
      attachmentMode: 'shared',
      assetsDirName: '_assets',
      attachmentCustomPath: './images/${filename}/',
    });
    assert.equal(shared.targetDir, '/Users/alice/docs/_assets');
    assert.equal(shared.urlPrefix, '_assets');

    const custom = resolveNoteAttachmentTarget('/Users/alice/docs/mynote.md', '# Hi', {
      attachmentMode: 'custom',
      assetsDirName: '_assets',
      attachmentCustomPath: './images/${filename}/',
    });
    assert.equal(custom.targetDir, '/Users/alice/docs/images/mynote');
    assert.equal(custom.urlPrefix, './images/mynote');
  });

  it('finds temp and external local images while skipping remote URLs, code fences, and already-consolidated images, and rewrites links', () => {
    const notePath = '/Users/alice/docs/mynote.md';
    const targetDir = '/Users/alice/docs/mynote.assets';
    const md = [
      '# Draft',
      '![temp](/var/folders/ab/cd/T/solomd/image-1.png "shot")',
      '![already](mynote.assets/ok.png)',
      '![remote](https://example.com/pic.png)',
      '<img src="/Users/alice/Desktop/my diagram.png" width="400">',
      '```md',
      '![code-example](/var/folders/ab/cd/T/solomd/ignored.png)',
      '```',
    ].join('\n');

    const candidates = findConsolidatableImages(md, notePath, targetDir, 'mynote.assets');
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].resolvedSourcePath, '/var/folders/ab/cd/T/solomd/image-1.png');
    assert.equal(candidates[0].isTempPath, true);
    assert.equal(candidates[1].resolvedSourcePath, '/Users/alice/Desktop/my diagram.png');
    assert.equal(candidates[1].isTempPath, false);

    const rewritten = rewriteConsolidatedImageLinks(
      md,
      candidates,
      [
        {
          source_path: '/var/folders/ab/cd/T/solomd/image-1.png',
          final_name: 'image-1.png',
          final_path: '/Users/alice/docs/mynote.assets/image-1.png',
          moved: true,
          reused: false,
          skipped_missing: false,
        },
        {
          source_path: '/Users/alice/Desktop/my diagram.png',
          final_name: 'my diagram.png',
          final_path: '/Users/alice/docs/mynote.assets/my diagram.png',
          moved: false,
          reused: false,
          skipped_missing: false,
        },
      ],
      'mynote.assets',
    );
    assert.equal(rewritten.rewrittenCount, 2);
    assert.match(rewritten.content, /!\[temp\]\(mynote\.assets\/image-1\.png "shot"\)/);
    assert.match(rewritten.content, /<img src="mynote\.assets\/my diagram\.png" width="400">/);
    assert.match(rewritten.content, /!\[code-example\]\(\/var\/folders\/ab\/cd\/T\/solomd\/ignored\.png\)/);
  });

  it('wires consolidate_note_images in useFiles, useCommands, app-menu, lib.rs, runner.rs, and all 35 locales', () => {
    const useFilesTs = readFileSync(resolve(appSrc, 'composables/useFiles.ts'), 'utf8');
    const useCommandsTs = readFileSync(resolve(appSrc, 'composables/useCommands.ts'), 'utf8');
    const appMenuTs = readFileSync(resolve(appSrc, 'lib/app-menu.ts'), 'utf8');
    const libRs = readFileSync(resolve(appSrc, '../src-tauri/src/lib.rs'), 'utf8');
    const runnerRs = readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8');

    assert.match(useFilesTs, /invoke<ConsolidateResultItem\[\]>\('consolidate_note_images'/);
    assert.match(useFilesTs, /consolidateActiveNoteImages/);
    assert.match(useCommandsTs, /id:\s*'image\.consolidateLocalImages'/);
    assert.match(appMenuTs, /image\.consolidateLocalImages/);
    assert.match(libRs, /commands::consolidate_note_images/);
    assert.match(runnerRs, /commands::consolidate_note_images/);

    const locales = [
      'de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'sv', 'tr', 'uk', 'zh', 'zh-TW',
      'ar', 'vi', 'id', 'th', 'hi', 'cs', 'he', 'no', 'da', 'fi',
      'ca', 'ro', 'hu', 'el', 'sk', 'ms', 'hr', 'fa', 'ur',
    ];
    for (const loc of locales) {
      const src = readFileSync(resolve(appSrc, `i18n/${loc}.ts`), 'utf8');
      assert.match(src, /imageConsolidate:\s*\{[\s\S]*cmdTitle:[\s\S]*promptBody:[\s\S]*doneToast:/, `missing imageConsolidate in ${loc}.ts`);
    }
  });
});

describe('Discussion #627 — Live table inline math ($C(\\nu)\\nu$) cold-open & cell-switch stability', () => {
  it('renders complex LaTeX cells like $C(\\nu)\\nu$ cleanly via KaTeX once render deps finish loading', async () => {
    await loadRenderDeps();
    const md = [
      '| 项 | 名字 | 对应高中物理 |',
      '|---|---|---|',
      '| $M\\dot\\nu$ | 惯性项 | $ma$ |',
      '| $C(\\nu)\\nu$ | 科氏/向心项 | 向心力 |',
      '| $D(\\nu)\\nu$ | 阻尼项 | 摩擦 |',
    ].join('\n');
    const html = renderMarkdown(md);
    assert.match(html, /class="katex"/);
    assert.doesNotMatch(html, /class="math-pending"/);
    assert.doesNotMatch(html, /<td>\$C\(\\nu\)\\nu\$<\/td>/);
  });

  it('prevents stacked table cell editors on rebind, upgrades math-pending cells on leave, and handles cold-open KaTeX races', () => {
    const cmLiveBlocks = readFileSync(resolve(appSrc, 'lib/cm-live-blocks.ts'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');

    // DomTableEditorHandle exposes destroy() and cleans up listeners
    assert.match(cmLiveBlocks, /destroy:\s*\(\)\s*=>\s*void/);
    assert.match(cmLiveBlocks, /if \(a\.html\.includes\('math-pending'\) && getKatex\(\)\)/);
    assert.match(cmLiveBlocks, /if \(renderDepsVersion\(\) !== lastBuiltDeps\)/);
    assert.match(cmLiveBlocks, /if \(!markdown \|\| markdown === adapter\.source\) return false;/);

    // Editor.vue includes renderDepsVersion in bindKey, calls destroy() before rebind, and attaches pointer/mousedown once
    assert.match(editorVue, /bindKey = `\$\{block\.start\}:\$\{textEnd\}:d\$\{renderDepsVersion\.value\}:\$\{block\.text\}`/);
    assert.match(editorVue, /plainTableHandles\.get\(renderEl\)\?\.destroy\(\)/);
    assert.match(editorVue, /renderEl\.dataset\.tableEventsBound !== '1'/);
  });
});

describe('#798 — MDZip (.mdz) single-file container support', () => {
  it('registers extract_mdz, update_mdz_archive, and export_mdz_archive in both lib.rs and runner.rs', () => {
    const libRs = readFileSync(resolve(appSrc, '../src-tauri/src/lib.rs'), 'utf8');
    const runnerRs = readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8');
    const mdzipRs = readFileSync(resolve(appSrc, '../src-tauri/src/mdzip.rs'), 'utf8');

    for (const cmd of ['mdzip::extract_mdz', 'mdzip::update_mdz_archive', 'mdzip::export_mdz_archive']) {
      assert.ok(libRs.includes(cmd), `lib.rs missing ${cmd}`);
      assert.ok(runnerRs.includes(cmd), `runner.rs missing ${cmd}`);
    }
    assert.match(mdzipRs, /ERR_ENTRYPOINT_MISSING/);
    assert.match(mdzipRs, /ERR_HIGH_COMPRESSION_RATIO/);
    assert.match(mdzipRs, /ERR_UNSUPPORTED_COMPRESSION/);
    assert.match(mdzipRs, /is_symlink/);
  });

  it('wires .mdz open, edit (assets/ paste routing), preserving save, export, watcher overwrite, and OS file associations', () => {
    const useFilesTs = readFileSync(resolve(appSrc, 'composables/useFiles.ts'), 'utf8');
    const useExportTs = readFileSync(resolve(appSrc, 'composables/useExport.ts'), 'utf8');
    const useWatcherTs = readFileSync(resolve(appSrc, 'composables/useFileWatcher.ts'), 'utf8');
    const customExportVue = readFileSync(resolve(appSrc, 'components/CustomExportDialog.vue'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    const tabsTs = readFileSync(resolve(appSrc, 'stores/tabs.ts'), 'utf8');
    const tauriConf = readFileSync(resolve(appSrc, '../src-tauri/tauri.conf.json'), 'utf8');
    const desktopHbs = readFileSync(resolve(appSrc, '../src-tauri/linux/SoloMD.desktop.hbs'), 'utf8');

    // Open / Save / Save As in useFiles.ts
    assert.match(useFilesTs, /else if \(ext === 'mdz'\)/);
    assert.match(useFilesTs, /invoke<\{ md_path: string; entry_point: string; title\?: string \| null \}>\('extract_mdz'/);
    assert.match(useFilesTs, /invoke\('update_mdz_archive'/);
    assert.match(useFilesTs, /invoke\('export_mdz_archive'/);
    assert.match(useFilesTs, /extensions: \['mdz'\]/);

    // Editor routes pasted/dropped images inside open .mdz / .textpack containers into assets/
    assert.match(editorVue, /getAttachmentMode: \(\) => \(props\.tab\.textpackPath \? 'shared' : settings\.attachmentMode\)/);
    assert.match(editorVue, /getAssetsDirName: \(\) => \(props\.tab\.textpackPath \? 'assets' : settings\.assetsDirName\)/);

    // Tabs recognize .mdz as markdown and handle .mdz rename cleanly
    assert.match(tabsTs, /textbundle\|mdz/);
    assert.match(tabsTs, /\\.\(textpack\|mdz\)\$/);

    // Export Center & useExport support .mdz
    assert.match(useExportTs, /if \(format === 'mdz'\)/);
    assert.match(useExportTs, /invoke\('export_mdz_archive'/);
    assert.match(customExportVue, /<option value="mdz">/);

    // FileWatcher overwrite preserves .mdz format instead of calling repack_textpack
    assert.match(useWatcherTs, /if \(\/\\\.mdz\$\/i\.test\(tab\.textpackPath\)\)/);
    assert.match(useWatcherTs, /invoke\('update_mdz_archive'/);

    // OS file associations & Linux .desktop MIME type
    assert.match(tauriConf, /"mdz"/);
    assert.match(tauriConf, /application\/vnd\.mdzip\+zip/);
    assert.match(desktopHbs, /application\/vnd\.mdzip\+zip;/);
  });
});

describe('#799 — Window size persistence & DPI-aware first-launch default sizing', () => {
  it('saves window state explicitly before closing and restores post-show on Linux with scaled initial defaults', () => {
    const runnerRs = readFileSync(resolve(appSrc, '../src-tauri/src/runner.rs'), 'utf8');
    const labelsRs = readFileSync(resolve(appSrc, '../src-tauri/src/window_labels.rs'), 'utf8');

    assert.match(runnerRs, /fn force_close_window[\s\S]*?save_window_state\(window_state_flags\(\)\)/);
    assert.match(runnerRs, /fn apply_initial_window_size/);
    assert.match(runnerRs, /#\[cfg\(target_os = "linux"\)\][\s\S]*?win\.show\(\);[\s\S]*?win\.restore_state\(window_state_flags\(\)\)/);
    assert.match(runnerRs, /if outer\.width == 0 \|\| outer\.height == 0/);
    assert.match(labelsRs, /pub fn compute_initial_window_logical_size/);
    assert.match(labelsRs, /pub fn has_saved_main_window_state_in_json/);
  });
});

describe('FileTree — #927 blank-area context menu creates at vault root', () => {
  it('targets root.path for new file / batch / folder on empty-area right-click and clears selection cleanly', () => {
    const ftreeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');

    // Blank-area right-click passes null; the menu must resolve to the vault root
    // (same rule as drag-drop destinationAt), not newEntryParent()'s selection.
    assert.match(ftreeVue, /@contextmenu\.prevent="openCtx\(\$event, null\)"/);
    assert.match(ftreeVue, /startNewFile\(ctx\.node \? ctx\.node\.path : \(root\?\.path \?\? ''\)\)/);
    assert.match(ftreeVue, /openBatchCreate\(ctx\.node \? ctx\.node\.path : \(root\?\.path \?\? ''\)\)/);
    assert.match(ftreeVue, /startNewFolder\(ctx\.node \? ctx\.node\.path : \(root\?\.path \?\? ''\)\)/);
    assert.doesNotMatch(ftreeVue, /ctx\.node \? ctx\.node\.path : newEntryParent\(\)/);

    // Blank-area right-click clears the row highlight so it doesn't look like
    // the selected folder is still the destination.
    assert.match(ftreeVue, /else \{\s*selected\.value = null;\s*multiSelected\.value = new Set\(\);\s*\}/);

    // Left-click on empty tree space drops the selection and focuses the tree,
    // while ignoring interactive controls and inline edit rows.
    assert.match(ftreeVue, /@click="onTreeBlankClick"/);
    assert.match(ftreeVue, /\.ftree__item, \.ftree__section, \.ftree__menu, \.ftree__edit, button, input, select, textarea, a/);
    assert.match(ftreeVue, /treeEl\.value\?\.focus\(\{ preventScroll: true \}\)/);

    // The section-row "+" and Ctrl+N still follow the selected folder.
    assert.match(ftreeVue, /@click\.stop="startNewFile\(newEntryParent\(\)\)"/);
    assert.match(ftreeVue, /void startNewFile\(newEntryParent\(\)\)/);
  });
});
