import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPinia, setActivePinia } from 'pinia';
import { unzipSync, strFromU8 } from 'fflate';
import { EditorSelection, EditorState } from '@codemirror/state';

import { useTabsStore } from '../stores/tabs.ts';
import { displayTabTooltip } from './tab-title.ts';
import { findSupSubSpans } from './html-live-render.ts';
import { KEY_ACTIONS, filterKeyActions } from './keybindings.ts';
import { cleanAIArtifacts } from './clean-ai.ts';
import { renderMarkdown } from './markdown.ts';
import { prepareHtmlNavSidebar } from './html-export.ts';
import { markdownToDocxBlob } from './docx-export.ts';
import { populatePdfOutline } from './pdf-export.ts';
import { computeAutoCloseFence } from './fence-languages.ts';
import {
  computeWindowsPunctCaretOffset,
  createWindowsPunctuationCaretGuard,
  shouldInterceptWindowsCjkPunctuation,
} from './cm-ime-guard.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, '..');

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

// =========================================================================
// #768 — .textpack edit/save preserves .textpack filename, path, and metadata
// =========================================================================

test('#768 tabs store preserves .textpack fileName, deduplicates by textpackPath, and records real path on close', () => {
  setActivePinia(createPinia());
  const tabs = useTabsStore();

  const realArchive = 'D:\\工作文件\\0909（实盘验证）_笔记.textpack';
  const tempExtracted = 'C:\\Users\\demo\\AppData\\Local\\Temp\\solomd-textpack\\0909（实盘验证）_笔记_abc123\\0909（实盘验证）_笔记.md';
  const tempWorkDir = 'C:\\Users\\demo\\AppData\\Local\\Temp\\solomd-textpack\\0909（实盘验证）_笔记_abc123';

  const tab = tabs.openFromDisk({
    filePath: tempExtracted,
    content: '# 初稿',
    fileName: '0909（实盘验证）_笔记.textpack',
    textpackPath: realArchive,
    textpackWorkDir: tempWorkDir,
  });

  assert.equal(tab.fileName, '0909（实盘验证）_笔记.textpack');
  assert.equal(tab.textpackPath, realArchive);
  assert.equal(tab.textpackWorkDir, tempWorkDir);
  assert.equal(displayTabTooltip(tab), realArchive, 'tooltip must show real .textpack path, never temp .md');

  // Re-opening the same .textpack focuses the existing tab instead of duplicating
  const reopened = tabs.openFromDisk({
    filePath: tempExtracted + '.other.md',
    content: '# 初稿',
    fileName: '0909（实盘验证）_笔记.textpack',
    textpackPath: realArchive,
    textpackWorkDir: tempWorkDir,
  });
  assert.equal(reopened.id, tab.id);

  // Editing & marking saved must NOT flip the tab name to `.md`!
  tabs.setContent(tab.id, '# 修改后的内容');
  assert.notEqual(tab.content, tab.savedContent);
  tabs.markSaved(tab.id, tempExtracted, '# 修改后的内容');
  assert.equal(tab.content, tab.savedContent);
  assert.equal(tab.fileName, '0909（实盘验证）_笔记.textpack');
  assert.equal(tab.textpackPath, realArchive);

  // Renaming the `.textpack` archive updates textpackPath & fileName while keeping temp work `.md`
  const renamedArchive = 'D:\\工作文件\\0910（实盘验证）_笔记.textpack';
  tabs.renamePath(tab.id, renamedArchive);
  assert.equal(tab.textpackPath, renamedArchive);
  assert.equal(tab.fileName, '0910（实盘验证）_笔记.textpack');
  assert.equal(tab.filePath, tempExtracted);
  assert.equal(tab.language, 'markdown');

  // Closing the tab pushes the real .textpack path to recentlyClosed for Ctrl+Shift+T
  tabs.closeTab(tab.id);
  const closed = tabs.popClosedTab();
  assert.equal(closed?.filePath, renamedArchive);
});

test('#768 useFiles and tab bars route reveal/recent/copy/saveAs through textpackPath', () => {
  const useFilesSrc = fs.readFileSync(path.join(SRC_ROOT, 'composables', 'useFiles.ts'), 'utf8');
  assert.match(useFilesSrc, /const recordedPath = tab\.textpackPath \|\| path;/);
  assert.match(useFilesSrc, /const checkPath = tab\.textpackPath \|\| path;/);
  assert.match(useFilesSrc, /repackTabTextpack\(/);

  const tabBarSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'TabBar.vue'), 'utf8');
  assert.match(tabBarSrc, /textpackPath \|\| list\[idx\]\?\.filePath/);

  const paneTabBarSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'PaneTabBar.vue'), 'utf8');
  assert.match(paneTabBarSrc, /textpackPath \|\| list\[idx\]\?\.filePath/);
});

// =========================================================================
// #770 — Zero RegExp lookbehind in runtime source (Safari 15 / macOS 12 compat)
// =========================================================================

test('#770 no runtime source file under app/src uses RegExp lookbehind (?<= or (?<!', () => {
  const files = walkFiles(SRC_ROOT, ['.ts', '.vue']).filter((f) => !f.endsWith('.test.ts'));
  const offenders: string[] = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    // Match regex literals containing (?<= or (?<! outside comments
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      if (/\(\?<[=!]/.test(line)) {
        offenders.push(`${path.relative(SRC_ROOT, file)}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `Found Safari <16.4 incompatible lookbehind regexes:\n${offenders.join('\n')}`);
});

test('#770 lookbehind-free rewrites preserve exact runtime semantics', () => {
  // html-live-render.ts: sup/sub spans still respect escaped ^/~ and skip inline math
  const line = 'H~2~O and x^2^ and \\^not^ and $a^2 + b~1~$';
  const spans = findSupSubSpans(line);
  assert.deepEqual(
    spans.map((s) => `${s.kind}:${line.slice(s.contentFrom, s.contentTo)}`),
    ['sub:2', 'sup:2'],
  );

  // keybindings.ts: searching by mac symbol chords splits modifiers cleanly
  const found = filterKeyActions(KEY_ACTIONS, '⌘s', (a) => a.id, {}, true);
  assert.ok(found.some((a) => a.id === 'file.save'), '⌘s should match file.save');

  // clean-ai.ts: strips Perplexity-style inline citation markers cleanly
  const cleaned = cleanAIArtifacts('Hello world [1] [2] and more [3].');
  assert.equal(cleaned, 'Hello world and more.');
});

// =========================================================================
// #771 — Slideshow renders Mermaid diagrams instead of raw source
// =========================================================================

test('#771 Slideshow.vue wires renderMermaidCached on mount and slideTheme changes', () => {
  const src = fs.readFileSync(path.join(SRC_ROOT, 'components', 'Slideshow.vue'), 'utf8');
  assert.match(src, /renderMermaidCached/);
  assert.match(src, /async function renderSlideMermaid\(/);
  assert.match(src, /await renderSlideMermaid\(slidesRef\.value\)/);
  assert.match(src, /watch\(slideTheme,\s*\(\)\s*=>\s*\{[\s\S]*?renderSlideMermaid\(slidesRef\.value\)/);
});

// =========================================================================
// #772 — Headings inside blockquotes / <details> are excluded from export outlines
// =========================================================================

test('#772 [TOC] and HTML nav sidebar ignore headings nested inside blockquotes', () => {
  const md = [
    '# SoloMD',
    '',
    '[TOC]',
    '',
    '> ### 🤖 由 Claude 开发与维护',
    '> SoloMD 的所有代码均由 Claude 完成。',
    '',
    '## 安装指南',
    '',
    '正文段落。',
  ].join('\n');

  const html = renderMarkdown(md);
  // [TOC] must include SoloMD and 安装指南, NOT the blockquote heading
  const tocMatch = html.match(/<nav class="md-toc"[\s\S]*?<\/nav>/);
  assert.ok(tocMatch, 'expected rendered [TOC]');
  assert.ok(tocMatch[0].includes('安装指南'));
  assert.ok(!tocMatch[0].includes('由 Claude 开发与维护'), '[TOC] must ignore blockquote headings');

  // HTML export sidebar (both with [TOC] and without [TOC]) must also exclude blockquote headings
  const mdNoToc = md.replace('[TOC]', '');
  const nav = prepareHtmlNavSidebar(renderMarkdown(mdNoToc), 'SoloMD');
  assert.ok(nav.navTreeHtml.includes('安装指南'));
  assert.ok(!nav.navTreeHtml.includes('由 Claude 开发与维护'), 'HTML export nav must ignore blockquote headings');
});

test('#772 print-pages, pdf-export, and docx-export all guard against blockquote/details headings', async () => {
  const printSrc = fs.readFileSync(path.join(SRC_ROOT, 'lib', 'print-pages.ts'), 'utf8');
  assert.match(printSrc, /el\.closest\('[^']*blockquote, details'\)/);

  const pdfSrc = fs.readFileSync(path.join(SRC_ROOT, 'lib', 'pdf-export.ts'), 'utf8');
  assert.match(pdfSrc, /el\.closest\('[^']*blockquote, details'\)/);

  // Real DOCX XML verification: direct & nested blockquote headings are rendered as bold paragraphs, NOT Heading3/Heading4
  const md = [
    '# SoloMD',
    '',
    '> ### 🤖 由 Claude 开发与维护',
    '> SoloMD 的所有代码均由 Claude 完成。',
    '> - #### 列表内嵌引用标题',
    '',
    '## 安装指南',
  ].join('\n');
  const blob = await markdownToDocxBlob(md, 'SoloMD');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const xml = strFromU8(unzipSync(bytes)['word/document.xml']);
  assert.ok(xml.includes('Heading1'), 'top-level H1 keeps Word Heading1 style');
  assert.ok(xml.includes('Heading2'), 'top-level H2 keeps Word Heading2 style');
  assert.ok(!xml.includes('Heading3'), 'blockquote H3 must NOT be emitted as Word Heading3');
  assert.ok(!xml.includes('Heading4'), 'list-in-blockquote H4 must NOT be emitted as Word Heading4');
  assert.ok(xml.includes('由 Claude 开发与维护'), 'blockquote heading text is still preserved');
  assert.ok(xml.includes('列表内嵌引用标题'), 'nested blockquote heading text is still preserved');
});

// =========================================================================
// #773 — PDF Catalog emits /PageMode /UseOutlines so viewers auto-open bookmarks
// =========================================================================

test('#773 populatePdfOutline writes /PageMode /UseOutlines into PDF Catalog', () => {
  const reqFromApp = createRequire(import.meta.url);
  const reqFromHtml2Pdf = createRequire(reqFromApp.resolve('html2pdf.js'));
  const { jsPDF } = reqFromHtml2Pdf('jspdf');
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  doc.text('Chapter 1', 15, 20);
  doc.addPage();
  doc.text('Chapter 2', 15, 20);

  populatePdfOutline(doc.outline as any, [
    { level: 1, text: '第一章 概览', pageNumber: 1, topMm: 10 },
    { level: 2, text: '1.1 细节', pageNumber: 2, topMm: 15 },
  ]);

  const rawPdf = doc.output();
  assert.ok(rawPdf.includes('/Outlines'), 'expected /Outlines in PDF catalog');
  assert.ok(rawPdf.includes('/PageMode /UseOutlines'), 'expected /PageMode /UseOutlines in PDF catalog');
  // Calling output() a second time must not duplicate /PageMode
  const rawPdf2 = doc.output();
  const matches = rawPdf2.match(/\/PageMode \/UseOutlines/g) ?? [];
  assert.equal(matches.length, 1, 'should emit /PageMode /UseOutlines exactly once');
});

// =========================================================================
// #774 — Toolbar menu mutex, ```lang + Enter auto-close fence, code-block style
// =========================================================================

test('#774 computeAutoCloseFence auto-closes opening fences and respects closing/existing fences', () => {
  // Basic ```sql + Enter
  const r1 = computeAutoCloseFence('```sql', 6);
  assert.deepEqual(r1, { insert: '\n\n```', caretDelta: 1 });

  // Indented fence preserves indentation
  const r2 = computeAutoCloseFence('  ```python', 11);
  assert.deepEqual(r2, { insert: '\n  \n  ```', caretDelta: 3 });

  // Bare ``` + Enter also closes
  const r3 = computeAutoCloseFence('```', 3);
  assert.deepEqual(r3, { insert: '\n\n```', caretDelta: 1 });

  // 4-backtick opener closes with 4 backticks
  const r4 = computeAutoCloseFence('````md', 6);
  assert.deepEqual(r4, { insert: '\n\n````', caretDelta: 1 });

  // Closing fence inside an already-open block must NOT auto-insert another fence!
  const inside = '```sql\nSELECT 1;\n```';
  assert.equal(computeAutoCloseFence(inside, inside.length), null);

  // Pressing Enter at the end of an EXISTING closed block's opener must NOT duplicate ```
  const existing = '```sql\nSELECT 1;\n```';
  assert.equal(computeAutoCloseFence(existing, 6), null);

  // Caret in the middle of the opener line must NOT fire
  assert.equal(computeAutoCloseFence('```sql', 4), null);
});

test('#774 Toolbar.vue uses per-instance menu mutex ID, dispatches close-menus, and avoids cross-toolbar popstate race', () => {
  const toolbarSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'Toolbar.vue'), 'utf8');
  assert.match(toolbarSrc, /const toolbarInstanceId = /);
  assert.doesNotMatch(toolbarSrc, /except:\s*'toolbar'/);
  assert.match(toolbarSrc, /if \(except !== toolbarInstanceId\) closeAllDropdowns\(\);/);
  assert.match(toolbarSrc, /history\.pushState\(\{ solomdMenu: toolbarInstanceId \}/);
  assert.match(toolbarSrc, /onSiblingMenuHistoryBack/);
});

test('#774 bare ``` + Enter creates plain code block instead of inserting mermaid in both editors', () => {
  const cmSrc = fs.readFileSync(path.join(SRC_ROOT, 'lib', 'cm-fence-completion.ts'), 'utf8');
  assert.match(cmSrc, /userNavigatedPopup/);
  assert.match(cmSrc, /closeCompletion\(view\)/);

  const editorSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'Editor.vue'), 'utf8');
  assert.match(editorSrc, /acUserNavigated/);
  assert.match(editorSrc, /event\.key === 'Enter' && acKind === 'fence' && !acQuery && !acUserNavigated/);
});

// =========================================================================
// #775, #776, #777 — Multi-device sync: immediate move/delete push,
// conflict-free order.json merge, and automatic follow-up pull after push
// =========================================================================

test('#775 & #777 FileTree emits workspace-mutated on move/rename/delete and useGithubSync triggers fast push + post-push auto-pull', () => {
  const treeSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'FileTree.vue'), 'utf8');
  const mutatedDispatches = treeSrc.match(/solomd:workspace-mutated/g) ?? [];
  assert.ok(mutatedDispatches.length >= 4, 'FileTree must dispatch workspace-mutated on move, batch move, rename, and delete');

  const syncSrc = fs.readFileSync(path.join(SRC_ROOT, 'composables', 'useGithubSync.ts'), 'utf8');
  assert.match(syncSrc, /solomd:workspace-mutated/);
  assert.match(syncSrc, /remote_updates_available/);
  assert.match(syncSrc, /if \(postPushPullNeeded\)/);
  assert.match(syncSrc, /await pullAllEnabledSyncs\(\)/);

  const settingsSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'WebdavSyncSettings.vue'), 'utf8');
  assert.ok((settingsSrc.match(/remote_updates_available/g) ?? []).length >= 6, 'all 3 manual push handlers check remote_updates_available');
});

// =========================================================================
// #778 — Remember collapsed left sidebar on desktop across restarts
// =========================================================================

test('#778 desktop App.vue guards foldable isNarrow watcher behind isMobile() so collapsed left sidebar stays collapsed', () => {
  const appSrc = fs.readFileSync(path.join(SRC_ROOT, 'App.vue'), 'utf8');
  const start = appSrc.indexOf('watch(isNarrow, (narrow, wasNarrow) => {');
  assert.ok(start >= 0, 'watch(isNarrow) block should exist in App.vue');
  const unfoldIdx = appSrc.indexOf('if (wasNarrow && !narrow)', start);
  assert.ok(unfoldIdx > start, 'unfold branch should follow watch(isNarrow)');
  const guardSlice = appSrc.slice(start, unfoldIdx);
  assert.match(
    guardSlice,
    /if\s*\(!isMobile\(\)\)\s*return;/,
    'watch(isNarrow) must bail on desktop before toggling showFileTree so initial 0x0 -> full-size resize never re-opens it',
  );
});

// =========================================================================
// Feedback 2026-12-03 #1 — Unordered list punctuation +1 caret jump (EditContext/TSF)
// =========================================================================

test('Feedback #1 createWindowsPunctuationCaretGuard clamps EditContext +1 overshoot and drops stray select echo in unordered lists', () => {
  const initialDoc = '- 人最宝贵的是生命。不会因为碌碌无为虚度年华而悔恨';
  const insertAt = initialDoc.indexOf('虚度年华');
  assert.ok(insertAt > 2);

  let state = EditorState.create({
    doc: initialDoc,
    selection: EditorSelection.cursor(insertAt),
    extensions: [createWindowsPunctuationCaretGuard(true)],
  });

  // 1. Simulate Chromium EditContext.textupdate inserting '、' with a Windows TSF
  //    +1 overshoot selection (`insertAt + 2`, right after '虚').
  const tr1 = state.update({
    changes: { from: insertAt, to: insertAt, insert: '、' },
    selection: EditorSelection.cursor(insertAt + 2),
    userEvent: 'input.type',
  });
  state = tr1.state;
  assert.equal(state.doc.toString(), '- 人最宝贵的是生命。不会因为碌碌无为、虚度年华而悔恨');
  assert.equal(state.selection.main.head, insertAt + 1, 'caret must stay immediately after "、", before "虚"');

  // 2. Simulate a follow-up stray unattributed `select` echo (+1 char) from TSF.
  const trEcho = state.update({
    selection: EditorSelection.cursor(insertAt + 2),
    userEvent: 'select',
  });
  state = trEcho.state;
  assert.equal(state.selection.main.head, insertAt + 1, 'stray +1 select echo right after punctuation must be dropped');

  // 3. Explicit pointer/keyboard selection moves must NEVER be blocked.
  const trPointer = state.update({
    selection: EditorSelection.cursor(insertAt + 2),
    userEvent: 'select.pointer',
  });
  state = trPointer.state;
  assert.equal(state.selection.main.head, insertAt + 2, 'select.pointer must still move the caret freely');

  // 4. Auto-closing paired punctuation (`（）` / `【】` / `“”`) must park caret INSIDE the pair,
  //    even if Windows TSF / beforeinput overshot past the closing bracket (`（）|`).
  assert.equal(computeWindowsPunctCaretOffset('（）'), 1);
  assert.equal(computeWindowsPunctCaretOffset('【】'), 1);
  assert.equal(computeWindowsPunctCaretOffset('“”'), 1);
  assert.equal(computeWindowsPunctCaretOffset('、'), 1);
  assert.equal(computeWindowsPunctCaretOffset('……'), 2);
  assert.equal(shouldInterceptWindowsCjkPunctuation(true, false, 'insertFromComposition', '、'), true);

  const pairAt = state.doc.toString().indexOf('而悔恨');
  state = state.update({ selection: EditorSelection.cursor(pairAt), userEvent: 'select.pointer' }).state;
  const trPairOvershoot = state.update({
    changes: { from: pairAt, to: pairAt, insert: '（）' },
    selection: EditorSelection.cursor(pairAt + 2),
    userEvent: 'input.type.compose',
  });
  state = trPairOvershoot.state;
  assert.equal(state.selection.main.head, pairAt + 1, 'paired （） overshoot must snap inside （|）');

  // 5. Layer 1B: Windows TSF overlap replacement `[P, P+1] -> "、而"` (swallowing the next char
  //    and landing caret after `而`) must snap caret right after `、`, before `而`.
  const overlapAt = state.doc.toString().indexOf('而悔恨');
  state = state.update({ selection: EditorSelection.cursor(overlapAt), userEvent: 'select.pointer' }).state;
  const trOverlap = state.update({
    changes: { from: overlapAt, to: overlapAt + 1, insert: '、而' },
    selection: EditorSelection.cursor(overlapAt + 2),
    userEvent: 'input.type.compose',
  });
  assert.equal(trOverlap.state.selection.main.head, overlapAt + 1, 'TSF overlap replacement must keep caret before swallowed char');
});

// =========================================================================
// Feedback 2026-12-03 #2 & #3 — Shortcut resolution, atomic save & WiX MSI 1909/1946
// =========================================================================

test('Feedback #2 & #3 openPath resolves .lnk shortcuts and WiX MSI fixes 1909/1946 upgrade warnings', () => {
  const useFilesSrc = fs.readFileSync(path.join(SRC_ROOT, 'composables', 'useFiles.ts'), 'utf8');
  assert.match(useFilesSrc, /resolve_shortcut_path/);

  const tauriConf = JSON.parse(
    fs.readFileSync(path.resolve(SRC_ROOT, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );
  assert.equal(
    tauriConf.bundle?.windows?.wix?.template,
    'wix/main.wxs',
    'tauri.conf.json must wire custom wix/main.wxs template',
  );

  const wxs = fs
    .readFileSync(path.resolve(SRC_ROOT, '..', 'src-tauri', 'wix', 'main.wxs'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!wxs.includes('<RemoveShortcuts>Installed AND NOT UPGRADINGPRODUCTCODE</RemoveShortcuts>'), 'RemoveShortcuts must run during upgrades');
  assert.ok(!wxs.includes('System.AppUserModel.ID'), 'omit ShortcutProperty System.AppUserModel.ID to prevent Warning 1946/1909');
  assert.ok(!wxs.includes('<RemoveFolder Id="DesktopFolder"'), 'must never request removal of DesktopFolder');
  // WiX light.exe ICE38/ICE43 requires HKCU KeyPath for non-advertised shortcut components
  assert.match(wxs, /<RegistryValue\s+Root="HKCU"[^>]*Name="Start Menu Shortcut"/);
  assert.match(wxs, /<RegistryValue\s+Root="HKCU"[^>]*Name="Desktop Shortcut"/);
  assert.match(wxs, /<RegistryKey\s+Root="HKLM"[^>]*Key="Software\\\\\{\{manufacturer\}\}\\\\\{\{product_name\}\}"/);
  // #784: In Handlebars, a single `\` before `{{` escapes the mustache instead of emitting a backslash.
  assert.ok(!/[^\\]\\\{\{/.test(wxs), 'main.wxs must escape backslashes as \\\\{{ before Handlebars expressions');
});

// =========================================================================
// #780 & #781 — Responsive wide table blocks & Typora-style whole-word wrap
// =========================================================================

test('#780 & #781 live table blocks scroll horizontally within 100% width and Live Edit wraps whole words', () => {
  const blocksSrc = fs.readFileSync(path.join(SRC_ROOT, 'lib', 'cm-live-blocks.ts'), 'utf8');
  assert.match(
    blocksSrc,
    /'\.cm-live-block--table':\s*\{[\s\S]*?maxWidth:\s*'100%'[\s\S]*?overflowX:\s*'auto'[\s\S]*?\}/,
    '.cm-live-block--table must cap maxWidth to 100% and scroll horizontally inside the table block',
  );

  const editorSrc = fs.readFileSync(path.join(SRC_ROOT, 'components', 'Editor.vue'), 'utf8');
  assert.match(
    editorSrc,
    /'\.cm-content\.cm-lineWrapping':\s*\{[\s\S]*?maxWidth:\s*'100%'[\s\S]*?minWidth:\s*'0'[\s\S]*?boxSizing:\s*'border-box'/,
    '.cm-content.cm-lineWrapping must constrain width to viewport so wide widgets never lock flex-basis',
  );
  assert.match(
    editorSrc,
    /'&\.cm-live-edit \.cm-content\.cm-lineWrapping':\s*\{[\s\S]*?wordBreak:\s*'normal'[\s\S]*?overflowWrap:\s*'break-word'/,
    'Live Edit must prefer whole-word wrapping (word-break: normal + overflow-wrap: break-word)',
  );
  assert.match(
    editorSrc,
    /\.cm-host--limit-width :deep\(\.cm-editor \.cm-content\.cm-lineWrapping\)\s*\{[\s\S]*?max-width:\s*min\(100%,\s*calc\(var\(--measure\)\s*\+\s*72px\)\)/,
    'limitEditorWidth must cap at min(100%, calc(var(--measure) + 72px)) with higher specificity than .cm-lineWrapping',
  );
});
