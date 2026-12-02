import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inlineLocalImages,
  resolveImageFallbackPaths,
  resolveImagePath,
  stripOverlappingTrailingSegments,
} from './image-resolve.ts';
import { rewriteMarkdownForTextBundle } from './textbundle.ts';
import { buildStandaloneHtml } from './html-export.ts';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import {
  getRememberedWidgetHeight,
  inlineMathSpans,
  liveBlocksExtension,
  rememberWidgetHeight,
} from './cm-live-blocks.ts';
import { buildDecorations } from './cm-live-render.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '../..');
const srcRoot = path.resolve(__dirname, '..');

test('#764: Linux deb/rpm desktop template passes %F and declares text/markdown + text/plain', () => {
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(appRoot, 'src-tauri/tauri.conf.json'), 'utf8'),
  );
  assert.equal(tauriConf.bundle?.linux?.deb?.desktopTemplate, 'linux/SoloMD.desktop.hbs');
  assert.equal(tauriConf.bundle?.linux?.rpm?.desktopTemplate, 'linux/SoloMD.desktop.hbs');

  const assocMimes = (tauriConf.bundle?.fileAssociations ?? []).map((a: { mimeType?: string }) => a.mimeType);
  assert.ok(assocMimes.includes('text/markdown'), 'fileAssociations should include text/markdown');
  assert.ok(assocMimes.includes('text/plain'), 'fileAssociations should include text/plain');

  const tpl = fs.readFileSync(path.join(appRoot, 'src-tauri/linux/SoloMD.desktop.hbs'), 'utf8');
  assert.match(tpl, /^Exec=\{\{exec\}\}\s+%[fFuU]$/m);
  assert.match(tpl, /MimeType=.*text\/markdown.*text\/plain/);
});

test('#766: Markdown renderStyle setting lives under Basics > Rendering (data-basics="preview")', () => {
  const settingsPanel = fs.readFileSync(path.join(srcRoot, 'components/SettingsPanel.vue'), 'utf8');
  const sectionRe = /<section\s+data-cat="basics"\s+data-basics="([^"]+)"[^>]*>[\s\S]*?<\/section>/g;
  let foundIn: string | null = null;
  for (const m of settingsPanel.matchAll(sectionRe)) {
    if (m[0].includes("t('settings.renderStyle')")) {
      foundIn = m[1];
      break;
    }
  }
  assert.equal(foundIn, 'preview', 'renderStyle should be placed in data-basics="preview"');
});

test('#767: standalone HTML export aligns blockquote lists and suppresses bullet dots on task lists', async () => {
  const sampleMd = [
    '> 普通文本',
    '> 1. 有序列表1',
    '> 2. 有序列表2',
    '>',
    '> - 无序列表1',
    '> - 无序列表2',
    '>',
    '> - [ ] 任务列表1',
    '> - [ ] 任务列表2',
    '',
    '- 无序列表1',
    '- [ ] 任务列表1',
  ].join('\n');

  const html = await buildStandaloneHtml({ content: sampleMd, title: 'Lists' });
  assert.ok(html.includes('blockquote ul.contains-task-list { padding-left: 1.5em; }'));
  assert.ok(!html.includes('blockquote ul.contains-task-list { padding-left: 0; }'));
  assert.match(html, /li\.task-list-item[\s\S]*?list-style-type:\s*none;/);
  assert.match(html, /ul\.contains-task-list > li:not\(\.task-list-item\)[\s\S]*?list-style-type:\s*disc;/);
  assert.ok(html.includes('class="task-list-item"'));
});

test('#768: Obsidian vault-root-relative embeds deduplicate overlapping folder prefixes and provide fallbacks', async () => {
  const noteFile = 'C:/Users/demo/Documents/Obsidian Vault/Netdisk AI Notes Importer/note.md';
  const imgSrc = 'Netdisk AI Notes Importer/attachments/0909（实盘验证）_笔记-73b9a24d.jpg';

  // Primary path must NOT double `Netdisk AI Notes Importer`
  const resolved = resolveImagePath(imgSrc, null, noteFile);
  assert.equal(
    resolved,
    'C:/Users/demo/Documents/Obsidian Vault/Netdisk AI Notes Importer/attachments/0909（实盘验证）_笔记-73b9a24d.jpg',
  );
  assert.equal(
    stripOverlappingTrailingSegments('C:/Vault/A/B', 'A/B/assets/pic.png'),
    'C:/Vault/A/B/assets/pic.png',
  );

  // Sibling vault folder fallback (e.g. `![[attachments/pic.jpg]]` from `Vault/Notes/sub/a.md`)
  const fallbacks = resolveImageFallbackPaths(
    'attachments/pic.jpg',
    null,
    'C:/Vault/Notes/sub/a.md',
    'C:/Vault',
  );
  assert.ok(fallbacks.includes('C:/Vault/attachments/pic.jpg'));
  assert.ok(fallbacks.includes('C:/Vault/Notes/attachments/pic.jpg'));

  // inlineLocalImages tries fallback candidates when primary note-dir path is missing
  const inlined = await inlineLocalImages(
    '<img src="attachments/pic.jpg" alt="">',
    null,
    'C:/Vault/Notes/a.md',
    async (p) => (p === 'C:/Vault/attachments/pic.jpg' ? new Uint8Array([0xff, 0xd8, 0xff]) : null),
  );
  assert.match(inlined, /data:image\/jpeg;base64,/);

  // TextPack export rewrites Obsidian `![[...]]` wikilink image embeds and collects them as assets
  const md = [
    '### 1. 问财选股',
    '![[Netdisk AI Notes Importer/attachments/0909（实盘验证）_笔记-73b9a24d.jpg]]',
    '![[attachments/chart.png|300]]',
    '![[NotAnImageNote]]',
  ].join('\n');
  const { rewrittenMarkdown, assets } = rewriteMarkdownForTextBundle(md);
  assert.equal(assets.length, 2);
  assert.equal(assets[0].rawPath, 'Netdisk AI Notes Importer/attachments/0909（实盘验证）_笔记-73b9a24d.jpg');
  assert.equal(assets[1].rawPath, 'attachments/chart.png');
  assert.ok(rewrittenMarkdown.includes('![](assets/'));
  assert.ok(rewrittenMarkdown.includes('![|300](assets/chart.png)'));
  assert.ok(rewrittenMarkdown.includes('![[NotAnImageNote]]'), 'non-image wikilink embeds stay untouched');
});

test('scroll stability: block widgets remember measured heights and use lightweight cm-measure instead of full relayout', () => {
  const cmBlocks = fs.readFileSync(path.join(srcRoot, 'lib/cm-live-blocks.ts'), 'utf8');

  // trackImageHeights and PlantumlWidget must use scheduleMeasure(), never scheduleRelayout()
  const trackFn = cmBlocks.slice(
    cmBlocks.indexOf('function trackImageHeights('),
    cmBlocks.indexOf('class ImageWidget extends WidgetType'),
  );
  assert.ok(trackFn.includes('scheduleMeasure()'), 'trackImageHeights should schedule a lightweight measure');
  assert.ok(!trackFn.includes('scheduleRelayout()'), 'trackImageHeights must not trigger full-doc relayout');

  const plantumlCls = cmBlocks.slice(
    cmBlocks.indexOf('class PlantumlWidget extends WidgetType'),
    cmBlocks.indexOf('class MarkmapWidget extends WidgetType'),
  );
  assert.ok(plantumlCls.includes('scheduleMeasure()'));
  assert.ok(!plantumlCls.includes('solomd:cm-relayout'));

  // relayout plugin handles solomd:cm-measure with view.requestMeasure() only
  assert.match(cmBlocks, /addEventListener\('solomd:cm-measure',\s*this\.onMeasure\)/);
  assert.match(cmBlocks, /this\.onMeasure\s*=\s*\(\)\s*=>\s*\{\s*view\.requestMeasure\(\);/);

  // Real widget decoration test: ImageWidget reflects remembered height & explicit height
  const imgUrl = 'https://example.com/long-note-diagram.png';
  assert.equal(getRememberedWidgetHeight(`img:${imgUrl}::`), -1);
  assert.equal(rememberWidgetHeight(`img:${imgUrl}::`, 420.4), true);
  assert.equal(getRememberedWidgetHeight(`img:${imgUrl}::`), 420);

  const state = EditorState.create({
    doc: `Paragraph 1\n\n![diagram](${imgUrl})\n\n![sized](https://example.com/sized.png =400x260)\n\nParagraph 2`,
    selection: { anchor: 0 },
    extensions: [liveBlocksExtension({ imageRoot: () => null })],
  });
  const decos = state.facet(EditorView.decorations);
  const heights: number[] = [];
  for (const d of decos) {
    if (typeof d === 'function') continue;
    d.between(0, state.doc.length, (_from, _to, val) => {
      const widget = (val.spec as { widget?: { estimatedHeight?: number } }).widget;
      if (widget && typeof widget.estimatedHeight === 'number') {
        heights.push(widget.estimatedHeight);
      }
    });
  }
  assert.ok(heights.includes(420), `expected ImageWidget to expose remembered estimatedHeight 420, got ${JSON.stringify(heights)}`);
  assert.ok(heights.includes(260), `expected ImageWidget with explicit height to expose estimatedHeight 260, got ${JSON.stringify(heights)}`);
});

test('tab switch & scroll restore: Editor.vue and PaneContent.vue prevent caret drift, blank renders, and scroll snap-back', () => {
  const editorSrc = fs.readFileSync(path.join(srcRoot, 'components/Editor.vue'), 'utf8');
  const paneSrc = fs.readFileSync(path.join(srcRoot, 'components/PaneContent.vue'), 'utf8');

  // 1. saveCurrentTabCaret preserves previous scroll snapshot when hidden (clientHeight === 0)
  const saveFn = editorSrc.slice(
    editorSrc.indexOf('function saveCurrentTabCaret('),
    editorSrc.indexOf('// #377 — Bidirectional hover block highlight'),
  );
  assert.ok(saveFn.includes('if (clientHeight === 0)'), 'saveCurrentTabCaret must guard hidden CodeMirror scrollDOM');
  assert.ok(saveFn.includes('prev?.scrollTop ?? 0'), 'saveCurrentTabCaret must preserve previous scrollTop when hidden');

  // 2. restoreCodeMirrorScroll cancels tracked timers, detects user scroll delta, calls requestMeasure, and never reasserts at deadline
  const restoreCmFn = editorSrc.slice(
    editorSrc.indexOf('function restoreCodeMirrorScroll('),
    editorSrc.indexOf('let cancelPlainScrollRestore:'),
  );
  assert.ok(restoreCmFn.includes('view.requestMeasure()'), 'restoreCodeMirrorScroll must trigger view.requestMeasure()');
  assert.ok(restoreCmFn.includes("dom.addEventListener('scroll', onScroll"), 'restoreCodeMirrorScroll must cancel on user scroll delta');
  assert.ok(restoreCmFn.includes('for (const id of timers.splice(0)) clearTimeout(id);'), 'stop() must cancel all pending timers');
  assert.ok(restoreCmFn.includes('scheduleTimer(stop, 1200);'), 'hard cap must stop cleanly without reasserting scroll');

  // 3. watch(() => props.tab.content) normalizes CRLF before comparing against CM6 LF doc
  const contentWatch = editorSrc.slice(
    editorSrc.indexOf('() => props.tab.content,'),
    editorSrc.indexOf('() => [settings.theme,'),
  );
  assert.ok(
    contentWatch.includes(".replace(/\\r\\n?/g, '\\n')") &&
      contentWatch.includes('view.state.doc.toString() !== normalized'),
    'content watcher must normalize CRLF before full-doc replace',
  );

  // 4. PaneContent.vue onMounted does not clobber Editor.vue tabCaretMemory in editor modes
  const paneMount = paneSrc.slice(
    paneSrc.indexOf('onMounted(() => {'),
    paneSrc.indexOf('onBeforeUnmount(() => {'),
  );
  assert.ok(
    paneMount.includes('if (isEditorMode && tabCaretMemory.has(tabId)) return;'),
    'PaneContent onMounted must defer to Editor.vue when tabCaretMemory exists',
  );

  // 5. Windows plainParsedBlocks reuseKey includes renderDepsVersion so KaTeX load always re-renders
  assert.ok(
    editorSrc.includes('const renderEnvSig = `${renderDepsVersion.value}:'),
    'plainParsedBlocks reuseKey must include renderDepsVersion',
  );
});

test('LaTeX stability: no overlapping live-render decorations on inline math, heuristic MathWidget estimatedHeight, and unclosed $$ guard', () => {
  const docText = [
    '第一行普通文字',
    '',
    '测试 $\\{x\\}$ 和 \\(a + b\\) 以及 $x_1$ 与 $x_2$ 还有 $a < b$ 和 $c > d$ 以及 $x^2$ 与 $y^2$',
    '',
    '$$',
    '\\begin{aligned}',
    'a_1 + b_2 &= \\frac{1}{2} \\\\',
    'c_3 + d_4 &= \\sum_{i=1}^n x_i \\\\',
    'e_5 &= f_6',
    '\\end{aligned}',
    '$$',
    '',
    '$$',
    '# Heading breaks unclosed math',
    'Body after heading',
  ].join('\n');

  const state = EditorState.create({
    doc: docText,
    selection: { anchor: 0 },
    extensions: [
      markdown({ extensions: [GFM] }),
      liveBlocksExtension({ imageRoot: () => null }),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);

  // 1. cm-live-render must emit ZERO decorations overlapping any inline math span on line 3
  const line3 = state.doc.line(3);
  const mathRanges = inlineMathSpans(line3.text).map((s) => ({
    from: line3.from + s.start,
    to: line3.from + s.end,
  }));
  assert.ok(mathRanges.length >= 6, `expected >= 6 inline math spans on line 3, got ${mathRanges.length}`);

  const fakeView = {
    state,
    visibleRanges: [{ from: 0, to: state.doc.length }],
  } as unknown as EditorView;
  const renderDeco = buildDecorations(fakeView, false, false);
  const overlapping: Array<{ from: number; to: number; text: string }> = [];
  renderDeco.between(line3.from, line3.to, (from, to) => {
    if (mathRanges.some((m) => from < m.to && to > m.from)) {
      overlapping.push({ from, to, text: docText.slice(from, to) });
    }
  });
  assert.deepEqual(
    overlapping,
    [],
    `cm-live-render must not emit overlapping decorations inside inline math spans, found: ${JSON.stringify(overlapping)}`,
  );

  // 2. MathWidget exposes a realistic pre-mount estimatedHeight (>= 120px for 3-row aligned math)
  //    AND the unclosed `$$` before `# Heading` must NOT swallow the heading/body below it.
  const blockDecos = state.facet(EditorView.decorations).filter((d) => typeof d !== 'function');
  const mathBlockDecos: Array<{ from: number; to: number; est: number }> = [];
  for (const d of blockDecos) {
    d.between(0, state.doc.length, (from, to, val) => {
      const spec = val.spec as { block?: boolean; widget?: { estimatedHeight?: number } };
      if (spec.block && spec.widget && typeof spec.widget.estimatedHeight === 'number') {
        mathBlockDecos.push({ from, to, est: spec.widget.estimatedHeight });
      }
    });
  }
  assert.equal(mathBlockDecos.length, 1, 'only the closed aligned $$ block should become a MathWidget');
  assert.ok(
    mathBlockDecos[0].est >= 120,
    `expected multi-line aligned MathWidget pre-mount estimatedHeight >= 120, got ${mathBlockDecos[0].est}`,
  );
  const headingPos = docText.indexOf('# Heading breaks unclosed math');
  assert.ok(mathBlockDecos[0].to < headingPos, 'unclosed $$ must not swallow subsequent headings');
});
