import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EditorState } from '@codemirror/state';
import { renderMarkdown, stripOutlineFormatting } from './markdown';
import { inlineMathSpans } from './cm-live-blocks';
import { findMathSpanAt } from './equations';
import { convertMarkdownChinese } from './chinese-convert';
import { renderExcalidrawSvg } from './excalidraw';
import { scanFencedCodeBlocks } from './cm-heading-fold';
import {
  addMarkmapChildren,
  parsePastedMindmapLines,
  removeMarkmapNodes,
} from './mindmap-edit';
import { buildSnippetWindowSrcdoc } from './snippet-script';
import { splitPlainMarkdownBlocks } from './plain-blocks';
import {
  createTextPackArchive,
  extractTextPackArchive,
  rewriteMarkdownForTextBundle,
} from './textbundle';
import { applyCellEdit } from './table-cell-edit';
import { charOffsetToLine } from './semantic-search';
import { convertTypedPunctuationChar } from './punctuation';
import {
  parseSha256Sums,
  renderHomebrewCask,
  renderScoopManifest,
} from '../../../scripts/render-package-manifests.mjs';
import {
  addChildNoteMindmapNode,
  addSiblingNoteMindmapNode,
  deleteNoteMindmapNodes,
  layoutNoteMindmap,
  moveNoteMindmapSibling,
  parseNoteMindmap,
  relevelNoteMindmapNode,
  renameNoteMindmapNode,
  renderNoteMindmapSvg,
  toggleNoteMindmapTask,
} from './note-mindmap';

test('#911: table nested inside nested list item renders as HTML <table>', () => {
  const md = [
    '- R1 水手和船的预订关系表',
    '',
    '- sid 水手编号 bid 船编号 day 预定日期',
    '',
    '- ',
    '',
    '  - | sid  | bid  | day      |',
    '    | ---- | ---- | -------- |',
    '    | 22   | 101  | 10/10/96 |',
    '    | 58   | 103  | 11/12/96 |',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /<table\b/, 'Expected nested list table to render as <table>');
  assert.match(html, /<th\b[^>]*>sid<\/th>/);
  assert.match(html, /<td\b[^>]*>10\/10\/96<\/td>/);
});

test('#904: :::alert-xxx, :::xxx, and [!INFO/SUCCESS/DANGER] callouts render properly', () => {
  const md = [
    ':::alert-warning 自定义警告',
    '警告内容',
    ':::',
    '',
    ':::tip',
    '提示内容',
    ':::',
    '',
    '> [!INFO]',
    '> 信息内容',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /md-callout--warning/);
  assert.match(html, /md-callout--has-custom-title/);
  assert.match(html, /md-callout__custom-title">自定义警告/);
  assert.match(html, /md-callout--tip/);
  assert.match(html, /md-callout--note/);
});

test('#910 comment: Traditional/Simplified conversion preserves Markdown & MDZ image paths', () => {
  const fakeT2S = (s: string) =>
    s
      .replace(/圖/g, '图')
      .replace(/體/g, '体')
      .replace(/說/g, '说')
      .replace(/檔/g, '档')
      .replace(/測/g, '测')
      .replace(/試/g, '试');

  const md = [
    '---',
    'imageRoot: 資產/圖片',
    '---',
    '',
    '這是繁體測試說明：',
    '![繁體說明](assets/繁體圖片_測試.png "圖片說明")',
    '<img src="assets/繁體圖片_測試.png" alt="說明" />',
    '![[繁體圖片_測試.png|圖片說明]]',
    '[ref]: assets/繁體檔名.png',
    '```js',
    'const s = "繁體代碼";',
    '```',
  ].join('\n');

  const out = convertMarkdownChinese(md, fakeT2S);
  assert.ok(out.includes('imageRoot: 資產/圖片'), 'YAML frontmatter must be preserved');
  assert.ok(out.includes('這是繁体测试说明'), 'Body prose must be converted');
  assert.ok(
    out.includes('![繁体说明](assets/繁體圖片_測試.png "图片说明")'),
    'Markdown image path must stay verbatim while alt/title convert',
  );
  assert.ok(
    out.includes('<img src="assets/繁體圖片_測試.png"'),
    'HTML img src path must stay verbatim',
  );
  assert.ok(
    out.includes('![[繁體圖片_測試.png|图片说明]]'),
    'Obsidian embed filename must stay verbatim while alias converts',
  );
  assert.ok(
    out.includes('[ref]: assets/繁體檔名.png'),
    'Reference definition URL must stay verbatim',
  );
  assert.ok(out.includes('const s = "繁體代碼";'), 'Fenced code block must stay verbatim');
});

test('LaTeX: adjacent ASCII digit/letter ($n$ after 4.1.1) and space-padded inline math ($ (x,y)$)', async () => {
  // Warm lazy KaTeX loader so full KaTeX HTML is emitted.
  const { loadKatex } = await import('./render-deps');
  await loadKatex();
  const html = renderMarkdown('#### 4.1.1$n$次方根与分数指数幂\n\n有序数对$ (x,y)$ 叫做坐标');
  assert.doesNotMatch(html, /4\.1\.1\$n\$/, '4.1.1$n$ must render as KaTeX, not literal $n$');
  assert.match(html, /class="katex"/);

  const spans = inlineMathSpans('有序数对$ (x,y)$ 叫做向量$\\vec{a}$的坐标');
  assert.equal(spans.length, 2);
  assert.equal(spans[0].tex, '(x,y)');
  assert.equal(spans[1].tex, '\\vec{a}');

  // Currency false positives remain rejected.
  const currency = inlineMathSpans('The item costs $5 and $10 today.');
  assert.equal(currency.length, 0);
});

test('LaTeX: stray empty inline $$ does not break subsequent $$ blocks in findMathSpanAt', () => {
  const doc = [
    '如果$a^x=N$，那么数$x$叫做以$$为底$N$的对数',
    '正文段落',
    '$$',
    '\\begin{cases} x = 1 \\\\ y = 2 \\end{cases}',
    '$$',
  ].join('\n');
  const targetOffset = doc.indexOf('\\begin{cases}');
  const span = findMathSpanAt(doc, targetOffset);
  assert.ok(span, 'Expected findMathSpanAt to locate real display math block after stray $$');
  assert.equal(span.display, true);
  assert.match(span.body, /\\begin\{cases\}/);
});

test('LaTeX: Outline strips $...$ and \\(...\\) delimiters cleanly', () => {
  assert.equal(stripOutlineFormatting('4.1.1$n$次方根与分数指数幂'), '4.1.1n次方根与分数指数幂');
  assert.equal(stripOutlineFormatting('加法 \\(a+b\\)'), '加法 a+b');
});

test('LaTeX: testfile/codex agents.md renders with zero raw $n$ heading failures and zero katex-error', () => {
  const testFile = path.resolve(process.cwd(), '../testfile/codex agents.md');
  if (!fs.existsSync(testFile)) return;
  const content = fs.readFileSync(testFile, 'utf8');
  const html = renderMarkdown(content);
  assert.doesNotMatch(html, /class="katex-error"/, 'testfile/codex agents.md must have zero KaTeX parse errors');
  assert.doesNotMatch(html, /4\.1\.1\$n\$/, 'Line 230 heading 4.1.1$n$ must render as KaTeX');
  assert.doesNotMatch(html, /\\\(a\+b\\\)/, 'Line 63 \\(a+b\\) must render as KaTeX');

  const alignOffset = content.indexOf('\\begin{align*}');
  assert.ok(alignOffset > 0);
  const alignSpan = findMathSpanAt(content, alignOffset);
  assert.ok(alignSpan && alignSpan.display, 'findMathSpanAt must locate \\begin{align*} after L272 stray $$');
});

test('#891: Excalidraw SVG uses tighter padding and exposes 1.5x PDF scaling custom property', () => {
  const scene = JSON.stringify({
    type: 'excalidraw',
    elements: [
      { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 200, height: 100, strokeColor: '#000' },
    ],
  });
  const svg = renderExcalidrawSvg(scene);
  assert.match(svg, /viewBox="-8 -8 216 116"/);
  assert.match(svg, /--excalidraw-pdf-w:324px/);
});

test('Content folding: scanFencedCodeBlocks detects fenced code blocks with language and range', () => {
  const state = EditorState.create({
    doc: [
      '# Title',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
      '',
      '~~~python',
      'print(42)',
      '~~~',
    ].join('\n'),
  });
  const blocks = scanFencedCodeBlocks(state.doc);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].lang, 'ts');
  assert.equal(blocks[0].startLine, 2);
  assert.equal(blocks[0].endLine, 5);
  assert.equal(blocks[1].lang, 'python');
  assert.equal(blocks[1].startLine, 7);
  assert.equal(blocks[1].endLine, 9);
});

test('#908: Mindmap paste-lines-as-children and batch multi-node delete', () => {
  const lines = parsePastedMindmapLines('- Alpha\n  1. Beta\n\n* [x] Gamma');
  assert.deepEqual(lines, ['Alpha', 'Beta', 'Gamma']);

  const root = { label: 'Root', children: [{ label: 'Keep', children: [] }] };
  const added = addMarkmapChildren(root, [], lines);
  assert.ok(added);
  assert.equal(added.tree.children.length, 4);
  assert.deepEqual(added.addedPaths, [[1], [2], [3]]);

  // Batch delete ignores root [] and removes selected nodes without index drift.
  const removed = removeMarkmapNodes(added.tree, [[], [1], [3]]);
  assert.ok(removed);
  assert.deepEqual(
    removed.tree.children.map((c) => c.label),
    ['Keep', 'Beta'],
  );
});

test('#888: buildSnippetWindowSrcdoc injects window.solomdWindow before user <script> tags', () => {
  const html = '<!doctype html><html><head><title>T</title></head><body><script>window.solomdWindow.onMessage(()=>{});</script></body></html>';
  const out = buildSnippetWindowSrcdoc(html);
  const bridgeIdx = out.indexOf('window.solomdWindow =');
  const userScriptIdx = out.indexOf('window.solomdWindow.onMessage');
  assert.ok(bridgeIdx > 0 && userScriptIdx > bridgeIdx, 'Bridge must precede user <script>');
});

test('#904 Windows Plain-Block splitter keeps :::alert-xxx container with blank lines intact', () => {
  const src = ':::alert-warning 提示\n第一段\n\n- 列表项\n:::\n\n后续正文';
  const blocks = splitPlainMarkdownBlocks(src);
  assert.ok(blocks[0].text.startsWith(':::alert-warning'));
  assert.ok(blocks[0].text.endsWith(':::'), 'Callout container must stay in a single block');
});

test('TextBundle/MDZ rewriter preserves image filenames containing parentheses and spaces', () => {
  const md = '![shot](_assets/Screenshot (1).png)';
  const { rewrittenMarkdown, assets } = rewriteMarkdownForTextBundle(md);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].rawPath, '_assets/Screenshot (1).png');
  assert.match(rewrittenMarkdown, /^!\[shot\]\(assets\/Screenshot/);
});

test('Code Review regression: markdown inline-LaTeX normalizer does not inject ZWSP into URLs or image paths', () => {
  const md = [
    'API: https://api.example.com/v1/items?$select=id&$top=10',
    '![img](assets/foo$1$bar.png)',
    '<a href="https://example.com/?a=$1&b=$2">link</a>',
  ].join('\n\n');
  const html = renderMarkdown(md);
  assert.ok(!html.includes('\u200B'), 'URLs, image destinations, and HTML tags must never get ZWSP injected');
  assert.ok(html.includes('?$select=id&amp;$top=10') || html.includes('?$select=id&$top=10'));
  assert.ok(html.includes('assets/foo$1$bar.png'));
});

test('Code Review regression: inlineMathSpans rejects prose env-var false positives while matching $ (x,y)$', () => {
  const envProse = inlineMathSpans('In bash, $HOME/bin and $PATH/lib are directories.');
  assert.equal(envProse.length, 0, 'Multi-word prose between two $VAR tokens must not be treated as inline math');

  const spacedMath = inlineMathSpans('坐标点$ (x,y)$ 与向量 $ \\vec{v} $');
  assert.equal(spacedMath.length, 2);
  assert.equal(spacedMath[0].tex, '(x,y)');
  assert.equal(spacedMath[1].tex, '\\vec{v}');
});

test('Code Review regression: applyCellEdit preserves list prefix on #911 list-nested table', () => {
  const md = [
    '  - | sid | bid |',
    '    | --- | --- |',
    '    | 1   | 2   |',
  ].join('\n');
  const edited = applyCellEdit(md, 0, 0, '99');
  assert.ok(edited, 'applyCellEdit should produce an edit for list-nested table');
  const lines = edited.split('\n');
  assert.ok(lines[0].startsWith('  - |'), `Header must preserve list bullet prefix, got: ${lines[0]}`);
  assert.ok(lines[1].startsWith('    |'), `Delimiter row must preserve continuation indent, got: ${lines[1]}`);
  assert.ok(lines[2].startsWith('    |') && lines[2].includes('99'), `Body row must preserve indent and updated value, got: ${lines[2]}`);
});

test('Code Review regression: chinese-convert handles nested sentinels and unencoded spaces in image paths', () => {
  const fakeT2S = (s: string) => s.replace(/繁/g, '简').replace(/體/g, '体').replace(/圖/g, '图').replace(/說/g, '说');
  const md = [
    '<img src="assets/[[繁體]].png" alt="說明" />',
    '![繁體說明](assets/繁體 圖片.png)',
  ].join('\n');
  const out = convertMarkdownChinese(md, fakeT2S);
  assert.ok(!out.includes('\uE000'), 'Must never leak sentinel placeholders');
  assert.ok(out.includes('src="assets/[[繁體]].png"'), 'Nested-bracket HTML src must survive verbatim');
  assert.ok(out.includes('![简体说明](assets/繁體 圖片.png)'), 'Unencoded-space image path must survive verbatim while alt converts');
});

test('Code Review regression: extractTextPackArchive wraps rewritten asset paths containing spaces in angle brackets', () => {
  const zip = createTextPackArchive('![shot](<assets/My Shot.png>)', {
    'My Shot.png': new Uint8Array([1, 2, 3]),
  });
  const extracted = extractTextPackArchive(zip, '/tmp/pack/my folder/_assets');
  assert.ok(
    extracted.markdown.includes('![shot](</tmp/pack/my folder/_assets/My Shot.png>)'),
    `Expected angle-bracketed path with spaces, got: ${extracted.markdown}`,
  );
});

test('Code Review regression: charOffsetToLine counts Unicode scalar offsets (emoji surrogate pairs)', () => {
  const text = '🚀第一行\n🔥第二行\n第三行';
  // Rust chars().count(): '🚀'(0) '第'(1) '一'(2) '行'(3) '\n'(4) '🔥'(5) '第'(6) '二'(7) '行'(8) '\n'(9) '第'(10)
  assert.equal(charOffsetToLine(text, 0), 1);
  assert.equal(charOffsetToLine(text, 5), 2);
  assert.equal(charOffsetToLine(text, 10), 3);
});

test('#909: parseNoteMindmap builds whole-note hierarchy while skipping frontmatter, code fences, and display math', () => {
  const md = [
    '---',
    'title: 架构笔记',
    '---',
    '',
    '# 系统设计',
    '',
    '这是引言段落。',
    '',
    '## 模块一',
    '```python',
    '# 这不是标题',
    '- 这也不是列表',
    '```',
    '- [ ] 完成接口设计',
    '  - 细化参数校验',
    '',
    '## 模块二',
    '$$',
    '# 数学块内忽略',
    '$$',
    '正文保留内容。',
  ].join('\n');

  const tree = parseNoteMindmap(md, 'design.md');
  assert.equal(tree.isVirtualRoot, false, 'Single H1 should unwrap as direct root');
  assert.equal(tree.root.label, '系统设计');
  assert.equal(tree.root.children.length, 2);
  assert.equal(tree.root.children[0].label, '模块一');
  assert.equal(tree.root.children[0].hasBody, true, 'Fenced code block marks section as having body');
  assert.equal(tree.root.children[0].children.length, 1, 'Code fence # and - must be skipped');
  assert.equal(tree.root.children[0].children[0].checked, false);
  assert.equal(tree.root.children[0].children[0].children[0].label, '细化参数校验');
  assert.equal(tree.root.children[1].label, '模块二');
  assert.equal(tree.root.children[1].children.length, 0);
});

test('#909: whole-note mindmap edits (rename, add child/sibling, move, relevel, toggle task, delete) are 100% lossless', () => {
  const md = [
    '---',
    'tags: [plan]',
    '---',
    '',
    '# 项目规划',
    '',
    '## 阶段 A',
    '阶段 A 的关键正文与表格：',
    '| 列1 | 列2 |',
    '| --- | --- |',
    '| 1   | 2   |',
    '- [ ] 任务 A1',
    '',
    '## 阶段 B',
    '阶段 B 的关键代码：',
    '```ts',
    'export const ok = true;',
    '```',
  ].join('\n');

  // 1. Rename preserves prefix & body
  let tree = parseNoteMindmap(md);
  const renamed = renameNoteMindmapNode(md, tree.root.children[0], '阶段 A（修订）', tree);
  assert.ok(renamed);
  assert.ok(renamed.markdown.includes('## 阶段 A（修订）'));
  assert.ok(renamed.markdown.includes('阶段 A 的关键正文与表格：'));
  assert.ok(renamed.markdown.includes('export const ok = true;'));

  // 2. Move sibling swaps entire sections including tables & code blocks!
  tree = parseNoteMindmap(renamed.markdown);
  const moved = moveNoteMindmapSibling(renamed.markdown, tree.root, 1, -1);
  assert.ok(moved);
  const idxB = moved.markdown.indexOf('## 阶段 B');
  const idxCode = moved.markdown.indexOf('export const ok = true;');
  const idxA = moved.markdown.indexOf('## 阶段 A（修订）');
  const idxTable = moved.markdown.indexOf('| 列1 | 列2 |');
  assert.ok(idxB < idxCode && idxCode < idxA && idxA < idxTable, 'Entire section bodies must travel with their headings');

  // 3. Toggle task checkbox in place
  tree = parseNoteMindmap(moved.markdown);
  const taskNode = tree.root.children[1].children[0];
  const toggled = toggleNoteMindmapTask(moved.markdown, taskNode);
  assert.ok(toggled && toggled.markdown.includes('- [x] 任务 A1'));

  // 4. Add child & add sibling preserve all existing prose
  tree = parseNoteMindmap(toggled.markdown);
  const withChild = addChildNoteMindmapNode(toggled.markdown, tree.root.children[0], '子模块 B1', tree);
  assert.ok(withChild && withChild.markdown.includes('### 子模块 B1'));
  assert.ok(withChild.markdown.includes('export const ok = true;'));

  tree = parseNoteMindmap(withChild.markdown);
  const withSibling = addSiblingNoteMindmapNode(withChild.markdown, tree.root.children[0], '阶段 C', tree);
  assert.ok(withSibling && withSibling.markdown.includes('## 阶段 C'));

  // 5. Demote heading subtree shifts heading & child heading while skipping fenced code
  tree = parseNoteMindmap(withSibling.markdown);
  const demoted = relevelNoteMindmapNode(withSibling.markdown, tree.root.children[0], 1);
  assert.ok(demoted && demoted.markdown.includes('### 阶段 B') && demoted.markdown.includes('#### 子模块 B1'));

  // 6. Delete section removes only that section, leaving frontmatter & siblings intact
  tree = parseNoteMindmap(demoted.markdown);
  const deleted = deleteNoteMindmapNodes(demoted.markdown, [tree.root.children[1]]);
  assert.ok(deleted);
  assert.ok(deleted.markdown.includes('tags: [plan]'));
  assert.ok(!deleted.markdown.includes('## 阶段 C'));

  // 7. Collapsed layout & SVG export
  tree = parseNoteMindmap(md);
  const collapsed = new Set<string>([tree.root.children[0].id]);
  const { items } = layoutNoteMindmap(tree.root, collapsed);
  const stageA = items.find((it) => it.node.id === tree.root.children[0].id);
  assert.ok(stageA && stageA.hiddenCount === 1);
  const svg = renderNoteMindmapSvg(tree.root, collapsed);
  assert.match(svg, /^<svg\b[\s\S]*<\/svg>$/);
});

test('#909 Code Review regressions: root protected, code blank lines untouched, unindented fence not absorbed, level safety', () => {
  const md = [
    '# Root H1',
    '',
    '## Section 1',
    '- Item A',
    '',
    '```python',
    'def f():',
    '    pass',
    '',
    '',
    'def g():',
    '    pass',
    '```',
    '',
    '### Deep H3',
    '## Section 2',
    '##### H5',
    '###### H6 child',
  ].join('\n');

  const tree = parseNoteMindmap(md);
  // 1. Unwrapped H1 root cannot be deleted
  assert.equal(deleteNoteMindmapNodes(md, [tree.root], tree.root), null);

  // 2. Deleting list item A must NOT absorb unindented ```python fence OR collapse its PEP-8 double blank lines
  const itemA = tree.root.children[0].children[0];
  const delA = deleteNoteMindmapNodes(md, [itemA], tree.root);
  assert.ok(delA);
  assert.ok(delA.markdown.includes('def f():\n    pass\n\n\ndef g():'), 'Double blank lines inside code block must remain untouched');

  // 3. Relevel refuses demoting H5 that has an H6 descendant (would flatten hierarchy)
  const sec2 = tree.root.children[1];
  const h5 = sec2.children[0];
  assert.equal(relevelNoteMindmapNode(md, h5, 1), null, 'Demoting H5 with H6 child must be refused');
});

test('Typing-time punctuation auto-convert (default off): converts prose & protects code/math/URLs/decimals/Markdown syntax', () => {
  // Prose zh target
  assert.equal(convertTypedPunctuationChar('你好', 2, ',', 'zh'), '，');
  assert.equal(convertTypedPunctuationChar('你好', 2, '.', 'zh'), '。');
  assert.equal(convertTypedPunctuationChar('你好', 2, '?', 'zh'), '？');
  assert.equal(convertTypedPunctuationChar('他说', 2, '"', 'zh'), '“');
  assert.equal(convertTypedPunctuationChar('他说“你好', 5, '"', 'zh'), '”');
  assert.equal(convertTypedPunctuationChar('你好', 2, '()', 'zh'), '（）');

  // Prose en target (including paired CJK IME outputs)
  assert.equal(convertTypedPunctuationChar('hello', 5, '，', 'en'), ',');
  assert.equal(convertTypedPunctuationChar('hello', 5, '。', 'en'), '.');
  assert.equal(convertTypedPunctuationChar('hello', 5, '（）', 'en'), '()');
  assert.equal(convertTypedPunctuationChar('hello', 5, '【】', 'en'), '[]');

  // Protected contexts must return null
  assert.equal(convertTypedPunctuationChar('3', 1, '.', 'zh'), null, 'Decimal point must stay ASCII');
  assert.equal(convertTypedPunctuationChar('12', 2, ':', 'zh'), null, 'Time colon must stay ASCII');
  assert.equal(convertTypedPunctuationChar('https', 5, ':', 'zh'), null, 'URL scheme colon must stay ASCII');
  assert.equal(convertTypedPunctuationChar('https://a.com/x', 15, '?', 'zh'), null, 'URL query ? must stay ASCII');
  assert.equal(convertTypedPunctuationChar('`const a', 8, ',', 'zh'), null, 'Inline code must stay untouched');
  assert.equal(convertTypedPunctuationChar('$x + y', 6, ',', 'zh'), null, 'Inline math must stay untouched');
  assert.equal(convertTypedPunctuationChar('```js\nfoo', 9, ';', 'zh'), null, 'Fenced code must stay untouched');
  assert.equal(convertTypedPunctuationChar('- ', 2, '[', 'zh'), null, 'Task checkbox [ must stay ASCII');
  assert.equal(convertTypedPunctuationChar('[link]', 6, '(', 'zh'), null, 'Markdown link ( must stay ASCII');
  assert.equal(convertTypedPunctuationChar('!', 1, '[', 'zh'), null, 'Markdown image ![ must stay ASCII');
  assert.equal(convertTypedPunctuationChar('don', 3, "'", 'zh'), null, 'English apostrophe must stay ASCII');
});

test('Distribution manifest renderer generates valid Homebrew Cask and Scoop JSON from SHA256SUMS.txt', () => {
  const shaDmg = 'a'.repeat(64);
  const shaX64 = 'b'.repeat(64);
  const shaArm = 'c'.repeat(64);
  const sums = parseSha256Sums(
    [
      `${shaDmg}  SoloMD_5.6.3_universal.dmg`,
      `${shaX64}  SoloMD_5.6.3_x64-portable.zip`,
      `${shaArm}  SoloMD_5.6.3_arm64-portable.zip`,
    ].join('\n'),
  );
  assert.equal(sums.get('SoloMD_5.6.3_universal.dmg'), shaDmg);

  const cask = renderHomebrewCask({ version: '5.6.3', dmgSha256: shaDmg });
  assert.ok(cask.includes('version "5.6.3"'));
  assert.ok(cask.includes(`sha256 "${shaDmg}"`));
  assert.ok(cask.includes('SoloMD_#{version}_universal.dmg'));

  const scoop = JSON.parse(
    renderScoopManifest({ version: '5.6.3', x64Sha256: shaX64, arm64Sha256: shaArm }),
  );
  assert.equal(scoop.version, '5.6.3');
  assert.equal(scoop.architecture['64bit'].hash, shaX64);
  assert.equal(scoop.architecture.arm64.hash, shaArm);
  assert.equal(scoop.bin, 'SoloMD.exe');
});

test('#918: snippet script runtime compiles via blob: ES module under Tauri strict CSP (no unsafe-eval)', async () => {
  const { buildSnippetScriptModuleSource, runSnippetScriptSource } = await import('./snippet-script.ts');
  const modSrc = buildSnippetScriptModuleSource('async function main(api, ctx) { return ctx.fileName; } // eof');
  assert.ok(modSrc.startsWith('export default async function (api, solomd, ctx) {'));
  assert.ok(modSrc.includes("return typeof main === 'function' ? await main(api, ctx) : undefined;"));

  // Verify the compiled source uses blob: dynamic import in browser/WebView before any Node fallback
  const runtimeSrc = fs.readFileSync(new URL('./snippet-script.ts', import.meta.url), 'utf8');
  assert.ok(
    runtimeSrc.includes("new Blob([moduleSource], { type: 'text/javascript' })") &&
      runtimeSrc.includes('import(/* @vite-ignore */ url)'),
    'snippet-script.ts must execute user scripts via blob: module import in WebView to satisfy Tauri CSP',
  );

  // Verify Node fallback execution still works for both main(api, ctx) and top-level return
  let replaced = '';
  const api = { editor: { replaceSelection: async (v: string) => { replaced = v; } } };
  const ctx = {
    version: '5.6.3',
    platform: 'Windows',
    os: 'windows',
    fileName: 'note.md',
    fileNameBase: 'note',
    title: 'Note',
    prevFile: '',
    nextFile: '',
    deviceId: 'dev1',
    path: '/note.md',
    vaultName: 'vault',
    selection: '',
    language: 'zh',
  };
  const out = await runSnippetScriptSource(
    'async function main(api, ctx) { return "ok:" + ctx.fileName; }',
    api,
    ctx,
    () => false,
  );
  assert.equal(out, 'ok:note.md');
  assert.equal(replaced, 'ok:note.md');
});

test('#917: global tasks mindmap keeps H1-H3, skips H4-H6, nests subtasks, and supports balanced & right layouts', async () => {
  const { buildGlobalTasksMindmapTree, layoutTaskMindmap } = await import('./tasks-mindmap.ts');
  const tree = buildGlobalTasksMindmapTree(
    [
      {
        path: '/ws/alpha.md',
        fileName: 'alpha.md',
        content: [
          '---',
          'title: Alpha',
          '---',
          '# Project A',
          '## Phase 1',
          '### Sprint 1',
          '#### Deep H4 (must be skipped)',
          '##### Deep H5 (must be skipped)',
          '- [ ] Parent task',
          '  - [ ] Child subtask 1',
          '    - [x] Grandchild subtask',
          '  - [ ] Child subtask 2',
          '## Empty Section (no tasks, must be pruned)',
          'Just prose here.',
        ].join('\n'),
      },
      {
        path: '/ws/beta.md',
        fileName: 'beta.md',
        content: ['- [ ] Standalone task in beta'].join('\n'),
      },
    ],
    '全局任务',
  );

  assert.equal(tree.label, '全局任务');
  assert.equal(tree.children.length, 2);
  assert.equal(tree.children[0].label, 'alpha');
  // Empty Section pruned -> only Project A remains under alpha
  assert.equal(tree.children[0].children.length, 1);
  const h1 = tree.children[0].children[0];
  assert.equal(h1.label, 'Project A');
  const h2 = h1.children[0];
  assert.equal(h2.label, 'Phase 1');
  const h3 = h2.children[0];
  assert.equal(h3.label, 'Sprint 1');
  // H4 & H5 skipped -> Parent task attaches directly under H3
  assert.equal(h3.children.length, 1);
  const parentTask = h3.children[0];
  assert.equal(parentTask.kind, 'task');
  assert.equal(parentTask.label, 'Parent task');
  assert.equal(parentTask.children.length, 2);
  assert.equal(parentTask.children[0].label, 'Child subtask 1');
  assert.equal(parentTask.children[0].children[0].label, 'Grandchild subtask');
  assert.equal(parentTask.children[0].children[0].done, true);

  // Right layout puts all level-1 branches on the right side (side === 1)
  const rightLayout = layoutTaskMindmap(tree, 'right');
  const rightL1 = rightLayout.nodes.filter((n) => n.depth === 1);
  assert.ok(rightL1.every((n) => n.side === 1), 'right layout places all notes on right side');

  // Balanced layout splits level-1 branches across both right (1) and left (-1) sides
  const balancedLayout = layoutTaskMindmap(tree, 'balanced');
  const balL1 = balancedLayout.nodes.filter((n) => n.depth === 1);
  assert.ok(balL1.some((n) => n.side === 1) && balL1.some((n) => n.side === -1), 'balanced layout splits notes across left & right');
});

test('#920: AI rewrite picker resolves mnemonic keys under CJK IME and anchors popup near selection', async () => {
  const { resolveAiPickerMnemonicKey, computeAiPopupPosition } = await import('./cm-ai-rewrite.ts');
  // Plain Latin key
  assert.equal(resolveAiPickerMnemonicKey({ key: 'r', code: 'KeyR' }), 'R');
  // Chinese IME active: key === 'Process', keyCode === 229, physical code === 'KeyR' / 'Digit1'
  assert.equal(resolveAiPickerMnemonicKey({ key: 'Process', code: 'KeyR', keyCode: 229, isComposing: true }), 'R');
  assert.equal(resolveAiPickerMnemonicKey({ key: 'Process', code: 'Digit2', keyCode: 229, isComposing: true }), '2');
  assert.equal(resolveAiPickerMnemonicKey({ key: 'Process', code: 'Space', keyCode: 229, isComposing: true }), null);

  // Anchoring right below selection when room exists
  const below = computeAiPopupPosition(
    { left: 200, top: 150, right: 320, bottom: 175 },
    { width: 480, height: 220 },
    { width: 1280, height: 800 },
  );
  assert.equal(below.left, 200);
  assert.equal(below.top, 183);

  // Flips above selection when near bottom edge
  const above = computeAiPopupPosition(
    { left: 200, top: 650, right: 320, bottom: 675 },
    { width: 480, height: 220 },
    { width: 1280, height: 800 },
  );
  assert.equal(above.top, 422);
});

test('#922: markmap supports right/balanced/org layouts and theme palettes persisted in YAML frontmatter', async () => {
  const {
    applyMarkmapMeta,
    layoutMarkmapTree,
    markmapThemeById,
    parseMarkmapMeta,
    parseMarkmapTree,
    renderMarkmapSvg,
  } = await import('./markmap-render.ts');

  const base = '# Root\n## Branch A\n- Leaf 1\n## Branch B\n- Leaf 2\n';
  // Default meta produces clean body with no extra frontmatter
  assert.equal(applyMarkmapMeta(base, { layout: 'right', theme: 'default' }), base);

  // Non-default layout + theme round-trips cleanly through YAML frontmatter
  const withMeta = applyMarkmapMeta(base, { layout: 'balanced', theme: 'forest' });
  assert.deepEqual(parseMarkmapMeta(withMeta), { layout: 'balanced', theme: 'forest' });

  const tree = parseMarkmapTree(withMeta);
  const bal = layoutMarkmapTree(tree, { layout: 'balanced', theme: 'forest' });
  assert.equal(bal.mode, 'balanced');
  assert.equal(bal.root.color, markmapThemeById('forest').rootColor);
  assert.ok(bal.root.children.some((c) => c.side === 1) && bal.root.children.some((c) => c.side === -1));

  // Org chart places children below root (child.y > root.y + root.height)
  const org = layoutMarkmapTree(tree, { layout: 'org', theme: 'ocean' });
  assert.equal(org.mode, 'org');
  assert.ok(org.root.children.every((c) => c.y > org.root.y + org.root.height));

  // Rendered SVG honors the theme palette & layout
  const svg = renderMarkmapSvg(withMeta);
  assert.ok(svg.includes(markmapThemeById('forest').rootColor));
});

test('#928: buildSnippetScriptApiMarkdown generates complete AI-friendly zh/en reference with commands table & examples', async () => {
  const { buildSnippetScriptApiMarkdown } = await import('./snippet-script-docs.ts');
  const zh = buildSnippetScriptApiMarkdown('zh');
  assert.ok(zh.includes('## 4. 对话框接口 `api.dialog`'));
  assert.ok(zh.includes('## 6. 自定义 HTML 窗口 `api.window.open(options)`'));
  assert.ok(zh.includes('## 7. SoloMD 原子命令 ID 全量对照表'));
  assert.ok(zh.includes('solomdWindow.onMessage') && zh.includes('file.exportPdf'));

  const en = buildSnippetScriptApiMarkdown('en');
  assert.ok(en.includes('# SoloMD Script Snippet API Reference'));
  assert.ok(en.includes('## 6. Atomic Command ID Reference'));
});

test('D01b split scroll sync: aligns 8px top margin, uses directional guard, and settles post-CM-measure drift', () => {
  const paneSrc = fs.readFileSync(new URL('../components/PaneContent.vue', import.meta.url), 'utf8');
  assert.ok(
    paneSrc.includes("const edAnchorY = editor.scrollTop > 0 ? editor.scrollTop + 8 : editor.scrollTop;"),
    'onEditorScroll must include the 8px top margin matching getViewLine() and onPreviewScroll()',
  );
  assert.ok(
    paneSrc.includes("let syncGuardOwner: 'editor' | 'preview' | null = null;") &&
      paneSrc.includes("if (syncGuardOwner === 'preview' || activePane === 'preview') return;") &&
      paneSrc.includes("if (syncGuardOwner === 'editor' || activePane === 'editor') return;"),
    'split scroll sync must use a directional syncGuardOwner so rapid scrolls in the active pane are not dropped',
  );
  assert.ok(
    paneSrc.includes('let previewSettleSeq = 0;') &&
      paneSrc.includes('cancelPreviewSettle()') &&
      paneSrc.includes('settle(3);'),
    'onPreviewScroll must run a bounded sequence-guarded post-measure settle loop and cancel it on teardown/editor scroll',
  );
  assert.ok(
    !paneSrc.includes('if (adjusted && remaining > 1)'),
    'preview settle loop must not exit early on frame 1 before CodeMirror finishes measuring newly entered wrapped blocks',
  );
});

test('#931: DsModal defaults closeOnBackdrop to false with compact header bar and interactive modals ignore outside clicks', () => {
  const dsModal = fs.readFileSync(new URL('../ui/DsModal.vue', import.meta.url), 'utf8');
  assert.match(dsModal, /closeOnBackdrop:\s*false/);
  assert.match(dsModal, /\.ds-modal__head\s*\{[\s\S]*padding:\s*12px\s+var\(--sp-5\);/);

  const noBackdropCloseFiles = [
    '../components/GlobalTasksMindmapModal.vue',
    '../components/SnippetsPanel.vue',
    '../components/AIRewriteOverlay.vue',
    '../components/CustomExportDialog.vue',
    '../components/DrawingCanvas.vue',
    '../components/FormulaEditor.vue',
    '../components/CjkProofread.vue',
    '../components/RecipesSettings.vue',
    '../components/ThemeMarketplace.vue',
    '../components/AndroidFolderPicker.vue',
  ];
  for (const rel of noBackdropCloseFiles) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(
      !/@click\.self=/.test(src) && !/@mousedown\.self=/.test(src),
      `${rel} must not dismiss on backdrop click`,
    );
  }
});

test('v5.6.6 review regressions: diagramBackground uses themeFamily across all 5 dark themes & applyMarkmapMeta preserves custom YAML keys', async () => {
  const { applyMarkmapMeta, parseMarkmapMeta } = await import('./markmap-render.ts');
  const srcWithCustomFm = '---\ntitle: Architecture\nmaxWidth: 320\nlayout: org\n---\n# Root\n- Child';
  const updated = applyMarkmapMeta(srcWithCustomFm, { layout: 'balanced', theme: 'ocean' });
  assert.ok(updated.includes('title: Architecture'), 'custom title frontmatter key must be preserved');
  assert.ok(updated.includes('maxWidth: 320'), 'custom maxWidth frontmatter key must be preserved');
  assert.deepEqual(parseMarkmapMeta(updated), { layout: 'balanced', theme: 'ocean' });
  // Resetting layout+theme to default still keeps custom frontmatter keys
  const reset = applyMarkmapMeta(updated, { layout: 'right', theme: 'default' });
  assert.ok(reset.includes('title: Architecture') && reset.includes('maxWidth: 320'));
  assert.ok(!/layout:|theme:/.test(reset));

  // Verify mermaid-export.ts uses themeFamily() rather than hardcoding data-theme === 'dark'
  const exportSrc = fs.readFileSync(new URL('./mermaid-export.ts', import.meta.url), 'utf8');
  assert.ok(exportSrc.includes('themeFamily('), 'diagramBackground must use themeFamily() for all 5 dark themes');
  assert.ok(
    !exportSrc.includes("getAttribute('data-theme') === 'dark'"),
    'diagramBackground must not hardcode only data-theme === dark',
  );
});
