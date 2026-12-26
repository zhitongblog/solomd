import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { KEY_ACTIONS, cmKeyOwnedByApp, resolveBindings } from './keybindings.ts';
import { setTreeSelection, sourceFolderFor, treeSelection } from './new-file-target.ts';
import { buildLineMatcher, searchTextLines } from './saf-search.ts';
import { charOffsetToLine, semanticSearchText } from './semantic-search.ts';
import { renderTldrawSnapshotSvg } from './tldraw-markdown.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('v5.6.1 post-release regression suite (#855, #850, #863, #868, #869, #870, #871, #872)', () => {
  it('#855 follow-up: Editor.vue filters historyKeymap via cmKeyOwnedByApp so undoSelection never steals Mod+U underline', () => {
    const editorSrc = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.equal(cmKeyOwnedByApp({ key: 'Mod-u' }, {}, 'windows'), true);
    assert.match(
      editorSrc,
      /\[\.\.\.defaultKeymap,\s*\.\.\.searchKeymap,\s*\.\.\.historyKeymap\][\s\S]{0,360}!cmKeyOwnedByApp\(b,\s*overrides\)/,
    );
    assert.doesNotMatch(editorSrc, /\.\.\.historyKeymap,\s*\/\/ CodeMirror redoes/);
  });

  it('#850 follow-up: Daily Notes auto-organize waits for startup sync settle and marks pending push before moving files', () => {
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    const syncComposable = readFileSync(resolve(appSrc, 'composables/useGithubSync.ts'), 'utf8');
    const dailyComposable = readFileSync(resolve(appSrc, 'composables/useDailyNotes.ts'), 'utf8');

    assert.match(syncComposable, /solomd:startup-sync-settled/);
    assert.match(appVue, /solomd:startup-sync-settled/);
    assert.match(dailyComposable, /sync_mark_pending_push/);
    assert.match(dailyComposable, /solomd:workspace-mutated/);
  });

  it('#871: active line highlight uses 4-corner rounded ::after pill behind prose and Preview removes duplicate left border', () => {
    const themesSrc = readFileSync(resolve(appSrc, 'lib/themes.ts'), 'utf8');
    const previewSrc = readFileSync(resolve(appSrc, 'components/Preview.vue'), 'utf8');

    assert.match(themesSrc, /isolation:\s*'isolate'/);
    assert.match(themesSrc, /::after/);
    assert.match(themesSrc, /bottom:\s*'var\(--cm-line-para-pad,\s*0px\)'/);
    assert.match(themesSrc, /borderRadius:\s*'4px'/);

    const previewHostBlock = previewSrc.match(/\.preview-host\s*\{[^}]*\}/);
    assert.ok(previewHostBlock, 'expected .preview-host rule in Preview.vue');
    assert.doesNotMatch(previewHostBlock[0], /border-left\s*:/);
  });

  it('#870: renderTldrawSnapshotSvg renders geo/note/arrow/draw/text shapes to standalone SVG and export pipelines wire tldraw', () => {
    const snapshot = JSON.stringify({
      store: {
        'page:page': { id: 'page:page', typeName: 'page', name: 'Page 1', index: 'a1' },
        'shape:box1': {
          id: 'shape:box1',
          typeName: 'shape',
          type: 'geo',
          parentId: 'page:page',
          index: 'a1',
          x: 40,
          y: 30,
          rotation: 0,
          props: {
            geo: 'rectangle',
            w: 180,
            h: 80,
            color: 'blue',
            fill: 'semi',
            text: 'Architecture Box',
          },
        },
        'shape:arrow1': {
          id: 'shape:arrow1',
          typeName: 'shape',
          type: 'arrow',
          parentId: 'page:page',
          index: 'a2',
          x: 220,
          y: 70,
          rotation: 0,
          props: {
            color: 'black',
            start: { x: 0, y: 0 },
            end: { x: 120, y: 0 },
            arrowheadEnd: 'arrow',
          },
        },
      },
    });

    const svg = renderTldrawSnapshotSvg(snapshot);
    assert.ok(svg && svg.startsWith('<svg'), 'expected valid SVG output');
    assert.match(svg!, /Architecture Box/);
    assert.match(svg!, /<rect /);
    assert.match(svg!, /marker-end="url\(#tldraw-arrow-/);

    const diagramExport = readFileSync(resolve(appSrc, 'lib/diagram-export.ts'), 'utf8');
    const docxExport = readFileSync(resolve(appSrc, 'lib/docx-export.ts'), 'utf8');
    const pdfExport = readFileSync(resolve(appSrc, 'lib/pdf-export.ts'), 'utf8');
    const imageExport = readFileSync(resolve(appSrc, 'lib/image-export.ts'), 'utf8');
    assert.match(diagramExport, /language-tldraw/);
    assert.match(docxExport, /tldrawToPng/);
    assert.match(pdfExport, /renderTldrawBlocksInContainer/);
    assert.match(imageExport, /renderTldrawBlocksInContainer/);
  });

  it('#863 follow-up: PaneTabBar context menu uses unique mnemonic letter access keys (C/L/R/O/S/A/…) instead of 1..9 digits', () => {
    const paneTabBar = readFileSync(resolve(appSrc, 'components/PaneTabBar.vue'), 'utf8');
    const keys = [...paneTabBar.matchAll(/data-accesskey="([A-Z])"/g)].map((m) => m[1]);
    assert.ok(keys.length >= 18, `expected >=18 mnemonic access keys, got ${keys.length}`);
    assert.equal(new Set(keys).size, keys.length, `duplicate access keys found: ${keys.join(',')}`);
    for (const expected of ['C', 'L', 'R', 'O', 'S', 'A']) {
      assert.ok(keys.includes(expected), `missing expected tab menu access key (${expected})`);
    }
    assert.doesNotMatch(paneTabBar, /data-accesskey="[0-9]"/);
  });

  it('#869 & #868: F3/Shift+F3 bind to Find Next/Prev, Escape never closes docked Search Panel, and semantic/regex/whole-word search helpers work', () => {
    const bindings = resolveBindings({}, 'windows');
    assert.equal(bindings.get('F3'), 'editor.findNext');
    assert.equal(bindings.get('Shift+F3'), 'editor.findPrev');
    assert.ok(KEY_ACTIONS.some((a) => a.id === 'editor.findNext'));
    assert.ok(KEY_ACTIONS.some((a) => a.id === 'editor.findPrev'));

    // App.vue onEsc must not close docked right-sidebar Search Panel (#869)
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    const onEscMatch = appVue.match(/function onEsc\(e: KeyboardEvent\)\s*\{[\s\S]*?\n\}/);
    assert.ok(onEscMatch, 'expected onEsc in App.vue');
    assert.doesNotMatch(onEscMatch[0], /searchOpen\.value\s*=\s*false/);

    // GlobalSearch.vue must not emit('close') on Escape and must render filename-only via baseName
    const globalSearch = readFileSync(resolve(appSrc, 'components/GlobalSearch.vue'), 'utf8');
    assert.match(globalSearch, /baseName\(file\)/);
    assert.match(globalSearch, /toggleFileCollapse\(file\)/);
    assert.match(globalSearch, /solomd:tree-selection-changed/);

    // Semantic search finds synonym/related paragraphs ("发布" -> "上线与部署流程")
    const doc = [
      '---',
      'title: Demo',
      '---',
      '# 第一章 基础语法',
      '这里介绍 Markdown 标题与列表写法。',
      '',
      '## 2.4 生产环境打包上线与部署流程',
      '完成构建后将安装包分发到客户端渠道。',
    ].join('\n');
    const semHits = semanticSearchText(doc, '发布');
    assert.ok(semHits.length >= 1, 'expected semantic match for 发布 against 上线/部署/分发');
    assert.equal(semHits[0].line >= 7, true);
    assert.equal(charOffsetToLine('line1\nline2\nline3', 7), 2);

    // Whole-word + regex + case-sensitive line matcher
    const wwMatcher = buildLineMatcher('API', { caseSensitive: true, wholeWord: true })!;
    assert.equal(wwMatcher('API endpoint'), true);
    assert.equal(wwMatcher('支持API调用'), true);
    assert.equal(wwMatcher('RAPID fire'), false);
    assert.equal(wwMatcher('api lower'), false);
    const reHits = searchTextLines('note.md', 'v5.6.0\nv5.6.1\nother', 'v5\\.6\\.[0-9]+', { regex: true });
    assert.equal(reHits.length, 2);

    // Tree selection folder scoping (#868 note 4)
    setTreeSelection({ path: 'D:\\Vault\\02 办公自动化\\note.md', isDir: false });
    assert.equal(sourceFolderFor(treeSelection()), 'D:\\Vault\\02 办公自动化');
    setTreeSelection(null);
  });

  it('UI custom quote/code colors override custom CSS themes and all 17 theme files declare --md-quote-bg', async () => {
    const { readdirSync } = await import('node:fs');
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    assert.doesNotMatch(appVue, /customQuoteBg\s*&&\s*!settings\.customCssPath/);
    assert.doesNotMatch(appVue, /customCodeBg\s*&&\s*!settings\.customCssPath/);
    assert.match(appVue, /solomd-ui-color-overrides/);

    const themesDir = resolve(appSrc, '../../web/public/themes');
    const cssFiles = readdirSync(themesDir).filter((f) => f.endsWith('.css'));
    assert.equal(cssFiles.length, 17);
    for (const file of cssFiles) {
      const css = readFileSync(resolve(themesDir, file), 'utf8');
      assert.match(css, /--md-quote-bg:\s*[^;]+;/, `${file} missing --md-quote-bg`);
      assert.match(css, /--md-quote-border:\s*[^;]+;/, `${file} missing --md-quote-border`);
    }
  });

  it('#873: right-sidebar pane toggles uncheck immediately in vertical tab mode even when another tab is active', async () => {
    const { createPinia, setActivePinia } = await import('pinia');
    setActivePinia(createPinia());
    const { useSettingsStore } = await import('../stores/settings.ts');
    const settings = useSettingsStore();

    settings.rightSidebarLayout = 'tabs';
    settings.rightSidebarHidden = false;
    settings.activeRightTab = 'outline';
    settings.showBacklinks = true;

    // Clicking checked "✓ 反向链接" while viewing "大纲" must immediately uncheck/hide it
    settings.toggleBacklinks();
    assert.equal(settings.showBacklinks, false);
    assert.equal(settings.activeRightTab, 'outline');

    // Clicking unchecked "反向链接" must enable it AND switch activeRightTab to 'backlinks'
    settings.toggleBacklinks();
    assert.equal(settings.showBacklinks, true);
    assert.equal(settings.activeRightTab, 'backlinks');
  });

  it('#874: SnippetsPanel context menu has mnemonic access keys R/I/E/C/D/A/T with Pin moved to bottom group', () => {
    const panel = readFileSync(resolve(appSrc, 'components/SnippetsPanel.vue'), 'utf8');
    const keys = [...panel.matchAll(/data-accesskey="([A-Z])"/g)].map((m) => m[1]);
    assert.deepEqual(keys, ['R', 'I', 'E', 'C', 'D', 'A', 'T']);
    // Import / Export / Reveal must NOT have access keys, and Pin (T) must sit after revealSnippetsConfig
    const revealPos = panel.indexOf('revealSnippetsConfig()');
    const pinPos = panel.indexOf('data-accesskey="T"');
    assert.ok(revealPos > 0 && pinPos > revealPos, 'Pin to Top (T) must be positioned at the bottom after revealSnippetsConfig');
  });
});
