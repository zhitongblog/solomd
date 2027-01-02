/**
 * Regression tests for #457: the block-decoration scans (raw HTML blocks,
 * <img> lines, tables, math) must stay inert INSIDE fenced code.
 *
 * The scans are line-based; a ```vue fence whose template holds
 * `<div>…</div>` had its middle replaced by an HtmlBlockWidget and rendered
 * as real HTML in live edit (the preview was always fine — markdown-it keeps
 * fence content literal). Same reveal model as ever: cursor inside the block
 * reveals source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';

import {
  bindDomTableCellEditor,
  externalSearchHighlightExtension,
  externalSearchQueryField,
  findTableCellOffsetInLine,
  liveBlocksExtension,
  setExternalSearchQueryEffect,
  toggleMermaidFoldEffect,
  toggleTableFoldEffect,
} from './cm-live-blocks.ts';
import { openSearchPanel, search } from '@codemirror/search';
import { dragAwareExtension, dragStartEffect, dragEndEffect } from './cm-drag-aware.ts';
import { extractImageReferenceDefinitions, findMarkdownImagesInLine } from './md-image-url.ts';

interface Found {
  from: number;
  to: number;
  widgetName: string;
  widget: any;
}

/** All block-widget decorations with cursor parked on `cursorLine` (1-based). */
function widgets(doc: string, cursorLine = 1): Found[] {
  const anchor = doc.split('\n').slice(0, cursorLine - 1).join('\n').length + (cursorLine > 1 ? 1 : 0);
  const state = EditorState.create({
    doc,
    // The fence guard reads the lezer tree (FencedCode nodes), so the state
    // needs the same markdown language the editor runs.
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension(),
    ],
    selection: { anchor },
  });
  const found: Found[] = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, doc.length, (from, to, deco) => {
      const widget = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
      if (widget) found.push({ from, to, widgetName: widget.constructor.name, widget });
    });
  }
  return found;
}

const lineOf = (doc: string, pos: number) => doc.slice(0, pos).split('\n').length;

test('a <div> pair inside a ```vue fence is left alone (#457)', () => {
  const doc = [
    '```vue',
    '<script setup>',
    'const a = 1;',
    '</script>',
    '',
    '<template>',
    '  <div class="app">',
    '    <p>hi</p>',
    '  </div>',
    '</template>',
    '```',
  ].join('\n');
  // line 10 = "  </div>" (last line of the fenced div pair)
  const lastFenceLine = 10;
  const hits = widgets(doc).filter((w) => lineOf(doc, w.from) <= lastFenceLine);
  assert.deepEqual(hits, [], `fence interior was replaced: ${JSON.stringify(hits)}`);
});

test('the same <div> pair outside a fence still collapses to HtmlBlockWidget', () => {
  const doc = ['intro', '', '<div class="app">', '  <p>hi</p>', '</div>', ''].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'HtmlBlockWidget');
  assert.equal(hits.length, 1, 'raw HTML block should still collapse');
  assert.equal(lineOf(doc, hits[0].from), 3);
  assert.equal(lineOf(doc, hits[0].to), 5);
});

test('cursor inside the raw HTML block still reveals its source', () => {
  const doc = ['<div class="app">', '  <p>hi</p>', '</div>', ''].join('\n');
  const hits = widgets(doc, 2).filter((w) => w.widgetName === 'HtmlBlockWidget');
  assert.deepEqual(hits, []);
});

test('a GFM table inside a fence is not replaced by TableWidget', () => {
  const doc = [
    '```text',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '```',
  ].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'TableWidget');
  assert.deepEqual(hits, []);
});

test('a table outside a fence still collapses to TableWidget', () => {
  const doc = ['intro', '', '| a | b |', '|---|---|', '| 1 | 2 |', ''].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'TableWidget');
  assert.equal(hits.length, 1);
});

test('a table inside a blockquote collapses to TableWidget in live edit (#480)', () => {
  const doc = [
    'intro',
    '',
    '> | Header | Header |',
    '> | --- | --- |',
    '> | cell | cell |',
    '',
  ].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'TableWidget');
  assert.equal(hits.length, 1);
  assert.equal(lineOf(doc, hits[0].from), 3);
  assert.equal(lineOf(doc, hits[0].to), 5);
});

test('block math inside a fence is not replaced by MathWidget', () => {
  const doc = ['```text', '$$', 'E=mc^2', '$$', '```', ''].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'MathWidget');
  assert.deepEqual(hits, []);
});

test('a ```mermaid fence outside other fences still renders', () => {
  const doc = ['intro', '', '```mermaid', 'graph TD; A-->B;', '```', ''].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'MermaidWidget');
  assert.equal(hits.length, 1);
});

test('an unclosed fence keeps everything after it inert', () => {
  const doc = ['```html', '<div class="app">', '  <p>hi</p>', '</div>', ''].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'HtmlBlockWidget');
  assert.deepEqual(hits, []);
});

test('a fence indented inside list items is still a fence to the scans', () => {
  const doc = [
    '- outer:',
    '    - inner:',
    '        ```vue',
    '        <div class="app">',
    '        </div>',
    '        ```',
  ].join('\n');
  const hits = widgets(doc).filter((w) => w.widgetName === 'HtmlBlockWidget');
  assert.deepEqual(hits, []);
});

test('#506: Live mode renders standalone, list-item, blockquote, linked, bracket-alt, and reference images', () => {
  const doc = [
    'intro',
    '',
    '![plain](https://pics0.baidu.com/feed/1.jpeg?token=abc&amp;s=def)',
    '- ![in-list](https://example.com/2.png)',
    '1. ![[图1] bracket-alt](https://example.com/3(a).png)',
    '> ![in-quote](<https://example.com/4 b.png>)',
    '[![badge](https://bj.bcebos.com/v1/wenxin/5.svg?x=1&amp;y=2)](https://yiyan.baidu.com)',
    '![ref-img][id1]',
    '',
    '[id1]: https://example.com/6.png?a=1&amp;b=2',
  ].join('\n');
  const hits = widgets(doc, 1).filter((w) => w.widgetName === 'ImageWidget');
  assert.equal(hits.length, 6, `expected 6 ImageWidgets, got ${JSON.stringify(hits)}`);
  assert.deepEqual(
    hits.map((h) => lineOf(doc, h.from)),
    [3, 4, 5, 6, 7, 8],
  );
  // Verify HTML-escaped `&amp;` in Baidu Wenxin URLs is decoded to `&` just like markdown-it in Preview mode
  assert.equal(hits[0].widget.src, 'https://pics0.baidu.com/feed/1.jpeg?token=abc&s=def');
  assert.equal(hits[4].widget.src, 'https://bj.bcebos.com/v1/wenxin/5.svg?x=1&y=2');
  assert.equal(hits[5].widget.src, 'https://example.com/6.png?a=1&b=2');
});

test('#506: findMarkdownImagesInLine handles escaped URLs, spaces in image paths, and preserves Windows paths', () => {
  const escaped = findMarkdownImagesInLine('![文心图](https://example.com/a\\_b\\&c\\(1\\).png?k=1&amp;v=2)');
  assert.equal(escaped.length, 1);
  assert.equal(escaped[0].src, 'https://example.com/a_b&c(1).png?k=1&v=2');

  const spaced = findMarkdownImagesInLine('![空格路径](https://example.com/my folder/pic 1.png)');
  assert.equal(spaced.length, 1);
  assert.equal(spaced[0].src, 'https://example.com/my folder/pic 1.png');

  const winLocal = findMarkdownImagesInLine('![本地图片](D:\\notes\\assets\\pic.png)');
  assert.equal(winLocal.length, 1);
  assert.equal(winLocal[0].src, 'D:\\notes\\assets\\pic.png');

  const refs = extractImageReferenceDefinitions([
    '  [wenxin-1]: <https://pics0.baidu.com/feed/a.jpg?token=1&amp;s=2> "百度配图"',
  ]);
  const refResolved = findMarkdownImagesInLine('段落中的配图 ![配图][WENXIN-1] 结束', refs);
  assert.equal(refResolved.length, 1);
  assert.equal(refResolved[0].src, 'https://pics0.baidu.com/feed/a.jpg?token=1&s=2');
});

test('#506: ImageWidget.toDOM sets referrerpolicy="no-referrer" BEFORE assigning img.src', () => {
  const doc = 'intro\n\n![baidu](https://pics0.baidu.com/feed/test.jpg)';
  const hits = widgets(doc, 1).filter((w) => w.widgetName === 'ImageWidget');
  assert.equal(hits.length, 1);

  const ops: string[] = [];
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    createElement(tag: string) {
      const attrs: Record<string, string> = {};
      let _src = '';
      let _refPolicy = '';
      return {
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        classList: { add() {} },
        children: [] as any[],
        setAttribute(k: string, v: string) {
          attrs[k] = v;
          if (k === 'referrerpolicy') ops.push(`attr:referrerpolicy=${v}`);
        },
        getAttribute(k: string) {
          return attrs[k] ?? null;
        },
        set referrerPolicy(v: string) {
          _refPolicy = v;
          ops.push(`prop:referrerPolicy=${v}`);
        },
        get referrerPolicy() {
          return _refPolicy;
        },
        set src(v: string) {
          _src = v;
          ops.push(`prop:src=${v}`);
        },
        get src() {
          return _src;
        },
        appendChild(child: any) {
          this.children.push(child);
        },
        querySelectorAll() {
          return [];
        },
      };
    },
  };
  try {
    hits[0].widget.toDOM();
  } finally {
    (globalThis as any).document = prevDoc;
  }
  const attrIdx = ops.indexOf('attr:referrerpolicy=no-referrer');
  const propIdx = ops.indexOf('prop:referrerPolicy=no-referrer');
  const srcIdx = ops.indexOf('prop:src=https://pics0.baidu.com/feed/test.jpg');
  assert.ok(attrIdx >= 0 && propIdx >= 0 && srcIdx >= 0, `unexpected ops: ${JSON.stringify(ops)}`);
  assert.ok(attrIdx < srcIdx && propIdx < srcIdx, `referrerpolicy must be set before src: ${JSON.stringify(ops)}`);
});

test('#504: findTableCellOffsetInLine locates exact column offsets in Markdown table rows', () => {
  const line = '| Name | Description | `a | b` | Value |';
  // col 0 ("Name"): start (clickRatio=0) vs end (clickRatio=1)
  assert.equal(findTableCellOffsetInLine(line, 0, 0), line.indexOf('Name'));
  assert.equal(findTableCellOffsetInLine(line, 0, 1), line.indexOf('Name') + 'Name'.length);
  // col 1 ("Description")
  assert.equal(findTableCellOffsetInLine(line, 1, 0), line.indexOf('Description'));
  assert.equal(findTableCellOffsetInLine(line, 1, 1), line.indexOf('Description') + 'Description'.length);
  // col 2 ("`a | b`" — inner pipe inside backticks is ignored!)
  assert.equal(findTableCellOffsetInLine(line, 2, 0), line.indexOf('`a | b`'));
  // col 3 ("Value")
  assert.equal(findTableCellOffsetInLine(line, 3, 0), line.indexOf('Value'));
  assert.equal(findTableCellOffsetInLine(line, 3, 1), line.indexOf('Value') + 'Value'.length);

  // Empty cells, escaped pipes, and blockquote prefixes
  const edgeLine = '> | A\\|B |  | 第三列 |';
  assert.equal(findTableCellOffsetInLine(edgeLine, 0, 0), edgeLine.indexOf('A\\|B'));
  // Empty cell (col 1) lands between the two pipes
  const secondPipe = edgeLine.indexOf('|', edgeLine.indexOf('A\\|B') + 4);
  const thirdPipe = edgeLine.indexOf('|', secondPipe + 1);
  const emptyCellPos = findTableCellOffsetInLine(edgeLine, 1, 0.5);
  assert.ok(emptyCellPos > secondPipe && emptyCellPos <= thirdPipe);
  assert.equal(findTableCellOffsetInLine(edgeLine, 2, 0), edgeLine.indexOf('第三列'));

  // Outer-pipeless GFM table row (T08-6)
  const noOuterPipe = '无首尾管道 | 2 | 3';
  assert.equal(findTableCellOffsetInLine(noOuterPipe, 0, 0), 0);
  assert.equal(findTableCellOffsetInLine(noOuterPipe, 1, 0), noOuterPipe.indexOf('2'));
  assert.equal(findTableCellOffsetInLine(noOuterPipe, 2, 0), noOuterPipe.indexOf('3'));
});

test('#500: liveBlocksExtension renders outer-pipeless tables, header-only tables, 1-2 dash delimiters, and splits adjacent tables', () => {
  const doc = [
    'cursor line',
    '',
    'A | B | C',
    '--- | :---: | ---',
    '无首尾管道 | 2 | 3',
    '',
    '| 空表 | 只有表头 |',
    '| :--- | ---: |',
    '',
    '| 变体A | 变体B | 变体C |',
    '| :-- | --: | :-: |',
    '| 1 | 2 | 3 |',
    '',
    '| 表一 | 列 |',
    '| --- | --- |',
    '| A | 1 |',
    '| 表二 | 列 |',
    '| --- | --- |',
    '| B | 2 |',
  ].join('\n');
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension(),
    ],
    selection: { anchor: 0 },
  });
  const tableRanges: Array<[number, number]> = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, state.doc.length, (from, to, deco) => {
      const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
      if (w?.constructor.name === 'TableWidget') {
        tableRanges.push([state.doc.lineAt(from).number, state.doc.lineAt(to).number]);
      }
    });
  }
  assert.deepEqual(tableRanges, [
    [3, 5],   // T08-6 outer-pipeless table
    [7, 8],   // T08-5 header-only table
    [10, 12], // T08-7 2-dash delimiter table
    [14, 16], // T09-5 adjacent table 1
    [17, 19], // T09-5 adjacent table 2
  ]);
});

test('#500: liveBlocksExtension ignores tables inside fenced code blocks past 4KB and dedents 4-space list tables', () => {
  const padding = Array.from({ length: 120 }, (_, i) => `Paragraph line ${i + 1} with filler text to exceed 4KB initial Lezer parse budget.`).join('\n\n');
  const doc = [
    'cursor line',
    '',
    '- 列表项二',
    '',
    '    | 列A | 列B |',
    '    | --- | --- |',
    '    | 缩进 | 4 空格 |',
    '',
    padding,
    '',
    '```markdown',
    '| 假表格 | 列 |',
    '| --- | --- |',
    '| 应保持 | 源码文本 |',
    '```',
  ].join('\n');
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension(),
    ],
    selection: { anchor: 0 },
  });
  const tableWidgets: Array<{ fromLine: number; source: string }> = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, state.doc.length, (from, _to, deco) => {
      const w = (deco.spec as { widget?: { constructor: { name: string }; source?: string } }).widget;
      if (w?.constructor.name === 'TableWidget') {
        tableWidgets.push({ fromLine: state.doc.lineAt(from).number, source: w.source ?? '' });
      }
    });
  }
  // Only the list-indented table at line 5 should become a TableWidget; the fenced table past 4KB must stay code.
  assert.equal(tableWidgets.length, 1);
  assert.equal(tableWidgets[0].fromLine, 5);
});

test('liveBlocksExtension stays frozen while dragging and flushes on dragEndEffect', () => {
  const doc = ['intro', '', '- ![img](https://example.com/a.png)', '', 'outro'].join('\n');
  let state = EditorState.create({
    doc,
    extensions: [
      dragAwareExtension(),
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension(),
    ],
    selection: { anchor: 0 },
  });

  const countImageWidgets = (s: EditorState) => {
    let n = 0;
    for (const set of s.facet(EditorView.decorations)) {
      set.between(0, s.doc.length, (_from, _to, deco) => {
        const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
        if (w?.constructor.name === 'ImageWidget') n++;
      });
    }
    return n;
  };

  assert.equal(countImageWidgets(state), 1);

  // Start dragging and select across the entire document (covering line 3)
  state = state.update({ effects: dragStartEffect.of(null) }).state;
  state = state.update({ selection: { anchor: 0, head: doc.length } }).state;
  // While dragging, the image widget must NOT unmount mid-drag
  assert.equal(countImageWidgets(state), 1);

  // Releasing the pointer dispatches dragEndEffect and reveals the selected block source
  state = state.update({ effects: dragEndEffect.of(null) }).state;
  assert.equal(countImageWidgets(state), 0);
});

test('#561: standalone image keeps source line visible and ImageWidget mounted below even when cursor enters the line', () => {
  const doc = ['intro', '', '![img](https://example.com/a.png)', '<img src="https://example.com/b.png">', 'outro'].join('\n');
  for (const cursorLine of [1, 3, 4, 5]) {
    const all = widgets(doc, cursorLine);
    const imgHits = all.filter((w) => w.widgetName === 'ImageWidget');
    const htmlHits = all.filter((w) => w.widgetName === 'HtmlBlockWidget');
    assert.equal(imgHits.length, 1, `expected ImageWidget on cursorLine=${cursorLine}`);
    assert.equal(imgHits[0].from, imgHits[0].to, 'ImageWidget should be a point widget below the source line');
    assert.equal(lineOf(doc, imgHits[0].from), 3);
    assert.equal(htmlHits.length, 1, `expected HtmlBlockWidget for <img> on cursorLine=${cursorLine}`);
    assert.equal(htmlHits[0].from, htmlHits[0].to, 'HtmlBlockWidget for <img> should be a point widget below the source line');
    assert.equal(lineOf(doc, htmlHits[0].from), 4);
  }
});

test('#500: liveBlocksExtension keeps GFM tables rendered when cursor is inside unless keepSource is enabled', () => {
  const doc = ['| 列A | 列B |', '| --- | --- |', '| 1 | 2 |'].join('\n');
  const countTableWidgets = (s: EditorState) => {
    let n = 0;
    for (const set of s.facet(EditorView.decorations)) {
      set.between(0, s.doc.length, (_from, _to, deco) => {
        const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
        if (w?.constructor.name === 'TableWidget') n++;
      });
    }
    return n;
  };

  let keepSource = false;
  const stateInside = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => keepSource }),
    ],
    selection: { anchor: 2 }, // Cursor right inside header row!
  });
  assert.equal(countTableWidgets(stateInside), 1);

  keepSource = true;
  const stateKeepSource = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => keepSource }),
    ],
    selection: { anchor: 2 },
  });
  assert.equal(countTableWidgets(stateKeepSource), 0);
});

test('#372: liveBlocksExtension renders MermaidWidget below the fence when cursor is inside or keepSource is enabled', () => {
  const doc = ['```mermaid', 'graph TD', '  A --> B', '```'].join('\n');
  const getMermaidRanges = (s: EditorState) => {
    const out: Array<{ from: number; to: number }> = [];
    for (const set of s.facet(EditorView.decorations)) {
      set.between(0, s.doc.length, (from, to, deco) => {
        const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
        if (w?.constructor.name === 'MermaidWidget') out.push({ from, to });
      });
    }
    return out;
  };

  // Cursor inside the mermaid fence: renders as a block widget right below the closing fence (from === to === doc.length)
  const stateInside = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => false }),
    ],
    selection: { anchor: 12 },
  });
  assert.deepEqual(getMermaidRanges(stateInside), [{ from: doc.length, to: doc.length }]);

  // keepSource = true: also renders as a block widget below the closing fence
  const stateKeepSource = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => true }),
    ],
    selection: { anchor: 0 },
  });
  assert.deepEqual(getMermaidRanges(stateKeepSource), [{ from: doc.length, to: doc.length }]);

  // #530: toggling fold collapses lines 2..4 while keeping line 1 (` ```mermaid `) visible
  const collapsedState = stateKeepSource.update({
    effects: toggleMermaidFoldEffect.of({ line: 1, collapsed: true }),
  }).state;
  assert.deepEqual(getMermaidRanges(collapsedState), [
    { from: collapsedState.doc.line(2).from, to: doc.length },
  ]);

  const expandedState = collapsedState.update({
    effects: toggleMermaidFoldEffect.of({ line: 1, collapsed: false }),
  }).state;
  assert.deepEqual(getMermaidRanges(expandedState), [{ from: doc.length, to: doc.length }]);
});

test('Windows 10 CRLF and all 8 table forms render as <table> in Preview, CodeMirror Live Edit, and parseTable', async () => {
  const { renderMarkdown } = await import('./markdown.ts');
  const { parseTable } = await import('./markdown-table.ts');

  const lfDoc = [
    '# Windows 10 表格渲染全场景测试文档',
    '',
    '## 1. 标准 GFM 表格（左/中/右对齐）',
    '| 功能模块 | 支持状态 | 快捷键 |',
    '| :--- | :---: | ---: |',
    '| 实时表格渲染 | 已支持 | `Ctrl+E` |',
    '| 单元格内联编辑 | 已支持 | `Tab` / `Enter` |',
    '',
    '## 2. 无首尾管道符表格',
    '字段名 | 类型 | 说明',
    '--- | :---: | ---',
    'id | number | 主键 ID',
    'title | string | 笔记标题',
    '',
    '## 3. 紧跟段落文字无空行的表格',
    '下方表格紧跟在本段文字后（中间无空行）：',
    '| 平台 | 默认引擎 | 推荐设置 |',
    '| --- | --- | --- |',
    '| Windows 10 | Auto / CodeMirror | 设置 → 书写 → 编辑器引擎 |',
    '',
    '## 4. 列表项内嵌套的 4 空格缩进表格（含连续两个缩进表格）',
    '- 列表项说明：',
    '',
    '    | 阶段 | 负责人 |',
    '    | --- | --- |',
    '    | 开发 | 张三 |',
    '',
    '    | 阶段 | 负责人 |',
    '    | --- | --- |',
    '    | 测试 | 李四 |',
    '',
    '## 5. 有序列表下紧跟的无缩进表格',
    '1. 第一季度汇总：',
    '| 月份 | 完成率 |',
    '| --- | --- |',
    '| 1月 | 100% |',
    '',
    '## 6. 顶层 4 空格缩进表格',
    '    | 缩进列A | 缩进列B |',
    '    | --- | --- |',
    '    | 顶层4空格 | 正常渲染为表格 |',
    '',
    '## 7. 引用块内表格',
    '> | 引用列1 | 引用列2 |',
    '> | --- | --- |',
    '> | 引用内容A | 引用内容B |',
    '',
    '## 8. 含转义管道符、行内代码与列数容错的表格',
    '| 表达式 | 含义 | 示例 |',
    '| --- | --- | --- | --- |',
    '| `a \\| b` | 按位或 \\| 管道 | **通过** |',
  ].join('\n');

  // Simulate Windows 10 CRLF line endings
  const crlfDoc = lfDoc.replace(/\n/g, '\r\n');

  // 1) Preview / Reading mode (renderMarkdown) on CRLF document:
  // All 9 tables (including the 2 consecutive 4-space tables in section 4) must render as <table>, NEVER <pre><code>
  const html = renderMarkdown(crlfDoc);
  const tableCount = (html.match(/<table\b/g) || []).length;
  assert.equal(tableCount, 9, `expected all 9 tables to render as <table> in Preview, got ${tableCount}`);
  assert.equal(html.includes('<pre><code>'), false, 'no table should fall back to an indented <pre><code> block');

  // 2) CodeMirror Live Edit mode (liveBlocksExtension) on document:
  const state = EditorState.create({
    doc: lfDoc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => false }),
    ],
    selection: { anchor: 0 },
  });
  const cmTableWidgets: number[] = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, state.doc.length, (from, _to, deco) => {
      const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
      if (w?.constructor.name === 'TableWidget') {
        cmTableWidgets.push(state.doc.lineAt(from).number);
      }
    });
  }
  assert.equal(
    cmTableWidgets.length,
    9,
    `expected all 9 tables to collapse to TableWidget in CodeMirror Live Edit, got ${cmTableWidgets.length} at lines ${JSON.stringify(cmTableWidgets)}`,
  );

  // 3) parseTable on CRLF and indented tables:
  assert.notEqual(parseTable('    | 缩进列A | 缩进列B |\r\n    | --- | --- |\r\n    | 1 | 2 |'), null);
  assert.notEqual(parseTable('> | 引用列1 | 引用列2 |\r\n> | --- | --- |\r\n> | 1 | 2 |'), null);
});

test('toggleTableFoldEffect expands and folds table source code independently of alwaysShowMarkers', () => {
  const doc = ['# 标题', '- 列表项', '', '| 列A | 列B |', '| --- | --- |', '| 1 | 2 |'].join('\n');
  const getWidgets = (s: EditorState) => {
    const names: string[] = [];
    for (const set of s.facet(EditorView.decorations)) {
      set.between(0, s.doc.length, (_from, _to, deco) => {
        const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
        if (w) names.push(w.constructor.name);
      });
    }
    return names;
  };

  // Default (collapseBlockSource = true -> keepSource = false): table is folded into TableWidget
  const initial = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => false }),
    ],
    selection: { anchor: 0 },
  });
  assert.deepEqual(getWidgets(initial), ['TableWidget']);

  // Click "</> 源码" on the table (line 4): expands table source and mounts TableFoldToggleWidget
  const expanded = initial.update({
    effects: toggleTableFoldEffect.of({ line: 4, collapsed: false }),
  }).state;
  assert.deepEqual(getWidgets(expanded), ['TableFoldToggleWidget']);

  // Click "−" on line 4: folds table source back into TableWidget
  const refolded = expanded.update({
    effects: toggleTableFoldEffect.of({ line: 4, collapsed: true }),
  }).state;
  assert.deepEqual(getWidgets(refolded), ['TableWidget']);
});

test('#536: Mermaid and PlantUML stay collapsed when cursor touches fence boundaries and only expand manually via toggleMermaidFoldEffect', () => {
  const doc = [
    '# Title',
    '',
    '```mermaid',
    'graph TD; A-->B;',
    '```',
    '',
    '```plantuml',
    '@startuml',
    'Alice -> Bob: Hi',
    '@enduml',
    '```',
  ].join('\n');

  const collect = (s: EditorState) => {
    const out: Array<{ name: string; from: number; to: number }> = [];
    for (const set of s.facet(EditorView.decorations)) {
      set.between(0, s.doc.length, (from, to, deco) => {
        const w = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
        if (w) out.push({ name: w.constructor.name, from, to });
      });
    }
    return out;
  };

  // Cursor on opening fence line 3 (` ```mermaid `): Mermaid stays collapsed (from < to)
  const onFenceStart = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({
        keepSource: () => false,
        getPlantuml: () => ({ enabled: true, server: 'https://www.plantuml.com/plantuml' }),
      }),
    ],
    selection: { anchor: doc.split('\n').slice(0, 2).join('\n').length + 1 },
  });
  const decosAtStart = collect(onFenceStart);
  const mermaidAtStart = decosAtStart.find((d) => d.name === 'MermaidWidget');
  const plantumlAtStart = decosAtStart.find((d) => d.name === 'PlantumlWidget');
  assert.ok(mermaidAtStart && mermaidAtStart.from < mermaidAtStart.to, 'Mermaid must stay collapsed when cursor is on opening fence line');
  assert.ok(plantumlAtStart && plantumlAtStart.from < plantumlAtStart.to, 'PlantUML must stay collapsed by default');

  // Manually expand Mermaid (line 3) and PlantUML (line 7) via `+` button:
  const manuallyExpanded = onFenceStart.update({
    effects: [
      toggleMermaidFoldEffect.of({ line: 3, collapsed: false }),
      toggleMermaidFoldEffect.of({ line: 7, collapsed: false }),
    ],
  }).state;
  const decosExpanded = collect(manuallyExpanded);
  const mermaidExpanded = decosExpanded.find((d) => d.name === 'MermaidWidget');
  const plantumlExpanded = decosExpanded.find((d) => d.name === 'PlantumlWidget');
  assert.ok(mermaidExpanded && mermaidExpanded.from === mermaidExpanded.to, 'Mermaid renders as block widget below closing fence when expanded');
  assert.ok(plantumlExpanded && plantumlExpanded.from === plantumlExpanded.to, 'PlantUML renders as block widget below closing fence when expanded');
});

test('intra-line selection changes (incremental Find) skip full-document block decoration rebuild', () => {
  const doc = [
    '# Heading',
    '',
    'Paragraph with alpha beta gamma delta on line 3.',
    '',
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |',
  ].join('\n');

  const line3Start = doc.indexOf('Paragraph');
  const s0 = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension({ keepSource: () => false }),
    ],
    selection: { anchor: line3Start, head: line3Start + 1 },
  });
  const decos0 = s0.facet(EditorView.decorations)[0];

  // Expanding or moving selection on the SAME line (e.g. typing `a` -> `al` -> `alpha` in Find)
  // must reuse the exact same DecorationSet without rebuilding the whole document.
  const s1 = s0.update({
    selection: { anchor: line3Start + 15, head: line3Start + 20 },
  }).state;
  const decos1 = s1.facet(EditorView.decorations)[0];
  assert.equal(decos1, decos0, 'same-line selection update should reuse existing DecorationSet');

  // Moving selection into the table on line 5 MUST rebuild and reveal the table source.
  const tableStart = doc.indexOf('| A | B |');
  const s2 = s1.update({
    selection: { anchor: tableStart + 2 },
  }).state;
  const decos2 = s2.facet(EditorView.decorations)[0];
  assert.notEqual(decos2, decos1, 'cross-line selection into table must rebuild block decorations');
});

test('TableWidget.ignoreEvent ignores selectionchange events so native cell drag-selection is preserved', () => {
  const doc = ['| 血管 | 血液 |', '| - | - |', '| 肺动脉 | 静脉血 |'].join('\n');
  const found = widgets(doc, 1).find((w) => w.widgetName === 'TableWidget');
  assert.ok(found, 'TableWidget should be created');
  assert.equal(
    found.widget.ignoreEvent({ type: 'selectionchange', target: {} } as unknown as Event),
    true,
    'selectionchange inside active cell must be ignored by CodeMirror DOMObserver',
  );
});

test('bindDomTableCellEditor returns "started" on first press and "editing" on subsequent clicks/drags inside the active cell', () => {
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  try {
    (globalThis as any).document = {
      createRange: () => ({
        selectNodeContents() {},
        collapse() {},
      }),
    };
    (globalThis as any).window = {
      getSelection: () => ({
        rangeCount: 0,
        removeAllRanges() {},
        addRange() {},
      }),
      dispatchEvent() {},
    };

    const makeCell = (text: string, cellIndex: number) => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      return {
        cellIndex,
        dataset: {} as Record<string, string>,
        innerHTML: text,
        textContent: text,
        isConnected: true,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          has: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus() {},
        contains: () => false,
        querySelectorAll: () => [],
      };
    };

    const h0 = makeCell('血管', 0);
    const h1 = makeCell('血液', 1);
    const c0 = makeCell('肺动脉', 0);
    const c1 = makeCell('静脉血', 1);
    const tHead = {} as any;
    const headRow = { parentElement: tHead, cells: [h0, h1] };
    const bodyRow = { parentElement: {}, cells: [c0, c1] };
    const table = { tHead, rows: [headRow, bodyRow] };
    const wrap = {
      dataset: {} as Record<string, string>,
      isConnected: true,
      querySelector: (sel: string) => (sel === 'table' ? table : null),
      addEventListener() {},
      contains: () => true,
    };

    let committedMarkdown = '';
    const source = ['| 血管 | 血液 |', '| --- | --- |', '| 肺动脉 | 静脉血 |'].join('\n');
    const handle = bindDomTableCellEditor(wrap as unknown as HTMLElement, {
      source,
      from: 0,
      to: source.length,
      isReadOnly: () => false,
      commitMarkdown: (md) => {
        committedMarkdown = md;
      },
      exitTable: () => {},
    });
    assert.ok(handle, 'table cell editor handle should bind');

    const fakeMouse = { clientX: 20, clientY: 10, button: 0 } as unknown as MouseEvent;
    // 1. First click into c0 starts inline editing -> returns 'started'
    const first = handle.begin(fakeMouse, c0 as unknown as HTMLTableCellElement);
    assert.equal(first, 'started');
    assert.equal(c0.getAttribute('contenteditable'), 'true');

    // 2. Subsequent click or drag inside the SAME active cell c0 -> returns 'editing'
    // so callers only stopPropagation() and do NOT preventDefault(), allowing native
    // caret repositioning and mouse-drag text selection inside the cell!
    const second = handle.begin(fakeMouse, c0 as unknown as HTMLTableCellElement);
    assert.equal(second, 'editing');

    // 3. Clicking a DIFFERENT cell c1 commits c0 and enters c1 -> returns 'started'
    c0.textContent = '肺静脉';
    const third = handle.begin(fakeMouse, c1 as unknown as HTMLTableCellElement);
    assert.equal(third, 'started');
    assert.ok(committedMarkdown.includes('肺静脉'), 'switching cells should commit edited text');
  } finally {
    (globalThis as any).document = prevDoc;
    (globalThis as any).window = prevWin;
  }
});

test('externalSearchQueryField stores Global Search query and clears on edit or Ctrl+F open', () => {
  let state = EditorState.create({
    doc: '肺动脉里流的是静脉血，肺静脉里流的是动脉血',
    extensions: [search(), externalSearchHighlightExtension()],
  });
  assert.equal(state.field(externalSearchQueryField), '');

  state = state.update({
    effects: setExternalSearchQueryEffect.of('  静脉血  '),
  }).state;
  assert.equal(state.field(externalSearchQueryField), '静脉血');

  // Selection move preserves external search highlight
  state = state.update({ selection: { anchor: 4, head: 7 } }).state;
  assert.equal(state.field(externalSearchQueryField), '静脉血');

  // Document edit clears external search highlight automatically
  state = state.update({ changes: { from: 0, to: 0, insert: '！' } }).state;
  assert.equal(state.field(externalSearchQueryField), '');

  // Opening Ctrl+F search panel also clears external search highlight
  state = state.update({ effects: setExternalSearchQueryEffect.of('动脉血') }).state;
  assert.equal(state.field(externalSearchQueryField), '动脉血');
  openSearchPanel({
    state,
    dispatch(...specs) {
      state = state.update(...specs).state;
    },
  } as unknown as EditorView);
  assert.equal(state.field(externalSearchQueryField), '');
});

test('#732: linked badge images inside <div align="center"> still render ImageWidgets when cursor is inside the HTML block', () => {
  const doc = [
    '<div align="center">',
    '',
    '# 缠论线段自动划分',
    '',
    '[![预发布](https://img.shields.io/badge/预发布-v0.1.0--rc.2-e9b45c?style=flat-square)](https://github.com/example/repo/releases/tag/v0.1.0-rc.2)',
    '[![适用平台](https://img.shields.io/badge/适用-通达信_Windows-76cbb4?style=flat-square)](#安装说明)',
    '[![开源许可](https://img.shields.io/badge/开源-MIT-8aa3c3?style=flat-square)](LICENSE)',
    '',
    '</div>',
  ].join('\n');

  // Cursor on line 1 (`<div align="center">`, default on file open):
  // HtmlBlockWidget does not replace the block, so inner badge lines must
  // still produce ImageWidgets rather than being skipped as raw text.
  const insideHits = widgets(doc, 1).filter((w) => w.widgetName === 'ImageWidget');
  assert.equal(
    insideHits.length,
    3,
    `expected 3 ImageWidgets inside <div align="center"> when cursor is on line 1, got ${insideHits.length}`,
  );
});

test('#861: clicking a TOC entry scrolls the heading to the top of the viewport', () => {
  const src = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cm-live-blocks.ts'),
    'utf8',
  );
  const from = src.indexOf('cm-live-toc__link');
  const tocClick = src.slice(from, src.indexOf('view.focus();', from));
  assert.match(tocClick, /EditorView\.scrollIntoView\(pos, \{ y: 'start', yMargin: 8 \}\)/);
  assert.doesNotMatch(tocClick, /scrollIntoView: true/);
});

test('#940: bindDomTableCellEditor inserts <br> on Shift+Enter, respects IME composition, and commits on Enter', () => {
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevNode = (globalThis as any).Node;
  const prevRaf = (globalThis as any).requestAnimationFrame;
  let handle: ReturnType<typeof bindDomTableCellEditor> = null;
  try {
    (globalThis as any).Node = { TEXT_NODE: 3 };
    (globalThis as any).requestAnimationFrame = () => 0;
    let selStart = 0;
    let selEnd = 0;
    let selRange: any = null;
    const makeRange = () => ({
      startContainer: null as any,
      startOffset: 0,
      endContainer: null as any,
      endOffset: 0,
      commonAncestorContainer: null as any,
      selectNodeContents(el: any) {
        this.commonAncestorContainer = el;
        this.startContainer = el.firstChild ?? el;
        this.startOffset = 0;
        this.endContainer = el.firstChild ?? el;
        this.endOffset = (el.textContent ?? '').length;
      },
      setStart(n: any, off: number) {
        this.startContainer = n;
        this.startOffset = off;
      },
      setEnd(n: any, off: number) {
        this.endContainer = n;
        this.endOffset = off;
      },
      collapse(toStart: boolean) {
        if (toStart) {
          this.endContainer = this.startContainer;
          this.endOffset = this.startOffset;
        } else {
          this.startContainer = this.endContainer;
          this.startOffset = this.endOffset;
        }
      },
      toString() {
        const s = this.startContainer?.data ?? this.commonAncestorContainer?.textContent ?? '';
        return s.slice(this.startOffset, this.endOffset);
      },
    });

    (globalThis as any).document = {
      createRange: makeRange,
      createTextNode: (data: string) => ({ nodeType: 3, data }),
    };
    (globalThis as any).window = {
      getSelection: () => ({
        get rangeCount() {
          return selRange ? 1 : 0;
        },
        getRangeAt: () => selRange,
        removeAllRanges() {
          selRange = null;
        },
        addRange(r: any) {
          selRange = r;
          selStart = r.startOffset;
          selEnd = r.endOffset;
        },
      }),
      dispatchEvent() {},
    };

    const makeCell = (text: string, cellIndex: number) => {
      let currentText = text;
      let textNode: any = { nodeType: 3, data: text };
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const cell = {
        cellIndex,
        dataset: {} as Record<string, string>,
        innerHTML: text,
        get textContent() {
          return currentText;
        },
        set textContent(v: string) {
          currentText = v ?? '';
          textNode = { nodeType: 3, data: currentText };
        },
        get firstChild() {
          return textNode;
        },
        appendChild(n: any) {
          textNode = n;
          currentText = n.data ?? '';
        },
        isConnected: true,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus() {},
        contains: (n: any) => n === cell || n === textNode,
        closest: () => null,
        querySelectorAll: () => [],
      };
      return cell;
    };

    const h0 = makeCell('列1', 0);
    const h1 = makeCell('列2', 1);
    const c0 = makeCell('第一行第二行', 0);
    const c1 = makeCell('', 1);
    const c2 = makeCell('下格', 0);
    const c3 = makeCell('右下', 1);
    const tHead = {} as any;
    const table = {
      tHead,
      rows: [
        { parentElement: tHead, cells: [h0, h1] },
        { parentElement: {}, cells: [c0, c1] },
        { parentElement: {}, cells: [c2, c3] },
      ],
    };
    const keydownListeners: Array<{ fn: (ev: any) => void; capture: boolean }> = [];
    const wrap = {
      dataset: {} as Record<string, string>,
      isConnected: true,
      querySelector: (sel: string) => {
        if (sel === 'table') return table;
        if (sel === '[data-row="0"][data-col="0"]') return c0;
        if (sel === '[data-row="0"][data-col="1"]') return c1;
        if (sel === '[data-row="1"][data-col="0"]') return c2;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener(type: string, fn: any, capture = false) {
        if (type === 'keydown') keydownListeners.push({ fn, capture: Boolean(capture) });
      },
      removeEventListener() {},
      contains: () => true,
    };

    let committedMarkdown = '';
    let committedFocus: { row: number; col: number } | null = null;
    let exitedDir = '';
    const source = ['| 列1 | 列2 |', '| --- | --- |', '| 第一行第二行 |  |', '| 下格 | 右下 |'].join('\n');
    handle = bindDomTableCellEditor(wrap as unknown as HTMLElement, {
      source,
      from: 100,
      to: 100 + source.length,
      isReadOnly: () => false,
      commitMarkdown: (md, focus) => {
        committedMarkdown = md;
        committedFocus = focus;
      },
      exitTable: (dir) => {
        exitedDir = dir;
      },
    });
    assert.ok(handle);

    const captureKeydown = keydownListeners.filter((l) => l.capture);

    // 0. Empty cell supports Shift+Enter cleanly
    assert.equal(handle.focusCell(0, 1, 'end'), true);
    for (const l of captureKeydown) {
      l.fn({
        key: 'Enter',
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    }
    assert.equal(c1.textContent, '<br>');
    assert.equal(selStart, 4);
    assert.equal(selEnd, 4);
    // Cancel empty cell via Escape before testing c0
    for (const l of captureKeydown) {
      l.fn({
        key: 'Escape',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    }
    assert.equal(exitedDir, 'stay');

    assert.equal(handle.focusCell(0, 0, 'end'), true);
    // Place caret between "第一行" and "第二行" (offset 3)
    const r = makeRange();
    r.commonAncestorContainer = c0.firstChild;
    r.setStart(c0.firstChild, 3);
    r.setEnd(c0.firstChild, 3);
    selRange = r;

    // 1. IME composition Shift+Enter must NOT be intercepted
    let imePrevented = false;
    for (const l of captureKeydown) {
      l.fn({
        key: 'Enter',
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: true,
        keyCode: 229,
        preventDefault: () => {
          imePrevented = true;
        },
        stopPropagation: () => {},
      });
    }
    assert.equal(imePrevented, false);
    assert.equal(c0.textContent, '第一行第二行');

    // 2. Normal Shift+Enter inserts <br> at offset 3 without committing or leaving cell
    let shiftPrevented = false;
    let shiftStopped = false;
    for (const l of captureKeydown) {
      l.fn({
        key: 'Enter',
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        preventDefault: () => {
          shiftPrevented = true;
        },
        stopPropagation: () => {
          shiftStopped = true;
        },
      });
    }
    assert.equal(shiftPrevented, true);
    assert.equal(shiftStopped, true);
    assert.equal(c0.textContent, '第一行<br>第二行');
    assert.equal(selStart, 7, 'caret should sit immediately after <br>');
    assert.equal(selEnd, 7);
    assert.equal(committedMarkdown, '', 'Shift+Enter should keep editing in-cell without committing');

    // 3. Pressing Enter commits the edited cell (with <br>) and targets row below
    for (const l of captureKeydown) {
      l.fn({
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
    }
    assert.ok(committedMarkdown.includes('第一行<br>第二行'));
    assert.deepEqual(committedFocus, { row: 1, col: 0 });
  } finally {
    handle?.destroy();
    (globalThis as any).document = prevDoc;
    (globalThis as any).window = prevWin;
    (globalThis as any).Node = prevNode;
    (globalThis as any).requestAnimationFrame = prevRaf;
  }
});
