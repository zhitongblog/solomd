/**
 * Regression tests for #1023 — Live mode must not render math inside indented
 * code blocks as formulas (across CodeMirror Live Edit, Pure WYSIWYG, Lezer
 * Source/Live inline math grammar, Windows Plain-Block Editor, Preview mode,
 * and equation numbering).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';

import { liveBlocksExtension } from './cm-live-blocks.ts';
import { inlineMathSyntax } from './cm-inline-math.ts';
import { splitPlainMarkdownBlocks } from './plain-blocks.ts';
import {
  CODE_LINE_FENCE_BODY,
  CODE_LINE_FENCE_OPEN,
  CODE_LINE_INDENTED,
  CODE_LINE_NONE,
  renderMarkdown,
  scanMarkdownCodeLines,
} from './markdown.ts';
import { collectLabels, numberEquations } from './equations.ts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKatex } from './render-deps.ts';

interface FoundWidget {
  from: number;
  to: number;
  line: number;
  endLine: number;
  name: string;
}

function collectWidgets(
  doc: string,
  opts: { cursorLine?: number; pureWysiwyg?: boolean } = {},
): FoundWidget[] {
  const cursorLine = opts.cursorLine ?? 1;
  const lines = doc.split('\n');
  const anchor =
    lines.slice(0, cursorLine - 1).join('\n').length + (cursorLine > 1 ? 1 : 0);
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [inlineMathSyntax], addKeymap: false }),
      liveBlocksExtension({
        keepSource: () => false,
        pureWysiwyg: () => Boolean(opts.pureWysiwyg),
      }),
    ],
    selection: { anchor },
  });
  const out: FoundWidget[] = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, doc.length, (from, to, deco) => {
      const widget = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
      if (widget) {
        out.push({
          from,
          to,
          line: state.doc.lineAt(from).number,
          endLine: state.doc.lineAt(Math.min(to, doc.length)).number,
          name: widget.constructor.name,
        });
      }
    });
  }
  return out;
}

describe('#1023 — indented code blocks keep math and markdown literal in Live mode', () => {
  it('exact #1023 repro: fenced and 4-space indented $$...$$ and \\[...\\] produce zero MathWidget/InlineMathWidget', async () => {
    await loadKatex();
    const doc = [
      'Fenced code block:',
      '',
      '```',
      '$$E = mc^2$$',
      '```',
      '',
      'Indented code block:',
      '',
      '    $$E = mc^2$$',
      '',
      'Another indented code block:',
      '',
      '    \\[E = mc^2\\]',
    ].join('\n');

    for (const pureWysiwyg of [false, true]) {
      const found = collectWidgets(doc, { cursorLine: 1, pureWysiwyg }).filter(
        (w) => w.name === 'MathWidget' || w.name === 'InlineMathWidget',
      );
      assert.deepEqual(
        found,
        [],
        `expected no math widgets (pureWysiwyg=${pureWysiwyg}), got: ${JSON.stringify(found)}`,
      );
    }

    // Preview parity: all three render as code with zero KaTeX output
    const html = renderMarkdown(doc);
    assert.equal(html.includes('katex'), false, html);
    assert.equal((html.match(/<code\b/g) || []).length, 3, html);
  });

  it('multi-line display math, inline math, tabs, nested containers, and >3KB docs stay inert inside indented code', () => {
    const padding = Array.from({ length: 120 }, (_, idx) => `Paragraph line ${idx}: plain filler prose text.`).join('\n\n');
    const doc = [
      'Intro',
      '',
      '    $$',
      '    E = mc^2',
      '    $$',
      '',
      '    \\[',
      '    a^2 + b^2 = c^2',
      '    \\]',
      '',
      '\t$$\\alpha + \\beta$$',
      '  \t\\[\\gamma + \\delta\\]',
      '    $x + y$ and \\(u + v\\)',
      '',
      '- item',
      '',
      '      $$E = mc^2$$',
      '      \\[a + b\\]',
      '',
      '10. tenth',
      '',
      '        $$E = mc^2$$',
      '',
      '>     $$E = mc^2$$',
      '>     \\[a + b\\]',
      '>     $x + y$',
      '',
      '    <div>',
      '    html in indented code',
      '    </div>',
      '',
      '    ![alt](https://example.com/pic.png)',
      '    [TOC]',
      '    ![[OtherNote]]',
      '',
      '    ```mermaid',
      '    graph TD; A-->B;',
      '    ```',
      '',
      padding,
      '',
      '    $$E = mc^2$$',
      '    \\[a + b\\]',
      '    $far_down$',
    ].join('\n');

    assert.ok(doc.length > 4000, 'test doc must exceed Lezer initial synchronous parse horizon');
    const found = collectWidgets(doc, { cursorLine: 1 });
    assert.deepEqual(
      found,
      [],
      `indented code blocks must emit zero live widgets, got: ${JSON.stringify(found)}`,
    );
  });

  it('unclosed delimiters or fake ``` inside indented code do not suppress or merge subsequent real math', () => {
    const doc = [
      'Intro',
      '',
      '    ```',
      '    $$E = mc^2$$',
      '',
      '    $$',
      '',
      '    \\[',
      '',
      'Real math below:',
      '',
      '$$a + b$$',
      '',
      '\\[c + d\\]',
    ].join('\n');

    const mathWidgets = collectWidgets(doc, { cursorLine: 1 }).filter(
      (w) => w.name === 'MathWidget',
    );
    assert.deepEqual(
      mathWidgets.map((w) => w.line),
      [12, 14],
    );
  });

  it('positive controls: 3-space math, paragraph continuations, list/blockquote math, CJK indent, multi-line indented body, and 4-space tables still work', () => {
    const doc = [
      'Intro',
      '',
      '   $$E = mc^2$$',
      '',
      '   \\[a + b\\]',
      '',
      'Paragraph continuation:',
      '    $$p_1$$',
      '    \\[p_2\\]',
      '',
      '- list item',
      '',
      '    $$l_1$$',
      '',
      '    \\[l_2\\]',
      '',
      '>    $$q_1$$',
      '',
      '\u3000\u3000\u3000\u3000$$cjk$$',
      '',
      '$$',
      '    aligned_1 = 1',
      '$$',
      '',
      '\\[',
      '    aligned_2 = 2',
      '\\]',
      '',
      '    | Col A | Col B |',
      '    | --- | --- |',
      '    | 1 | 2 |',
      '',
      '    $$after_table_code$$',
      '',
      '    Code before table:',
      '    | x | y |',
      '    |---|---|',
      '    | 1 | 2 |',
    ].join('\n');

    const all = collectWidgets(doc, { cursorLine: 1 });
    const mathLines = all.filter((w) => w.name === 'MathWidget').map((w) => w.line);
    const inlineMathLines = all.filter((w) => w.name === 'InlineMathWidget').map((w) => w.line);
    const tableLines = all.filter((w) => w.name === 'TableWidget').map((w) => w.line);

    assert.deepEqual(mathLines, [3, 5, 8, 9, 13, 15, 19, 21, 25]);
    assert.deepEqual(inlineMathLines, [17]);
    // Line 29 is the standalone 4-space indented pipe table (#793); line 33
    // (`    $$after_table_code$$`) is NOT a MathWidget; line 36 (`    | x | y |`
    // inside a non-table indented code block) is NOT a TableWidget.
    assert.deepEqual(tableLines, [29]);
  });

  it('Lezer inlineMathSyntax never emits InlineMath inside indented CodeBlock nodes', () => {
    const doc = [
      'Indented:',
      '',
      '    $$E = mc^2$$',
      '    \\[a + b\\]',
      '    $x + y$ and \\(u + v\\)',
      '',
      'Real math: $z = 1$ and \\(w = 2\\)',
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage, extensions: [inlineMathSyntax], addKeymap: false })],
    });
    const inlineMathLines: number[] = [];
    syntaxTree(state).iterate({
      enter: (node) => {
        if (node.name === 'InlineMath') {
          inlineMathLines.push(state.doc.lineAt(node.from).number);
        }
      },
    });
    assert.deepEqual(inlineMathLines, [7, 7]);
  });

  it('Windows Plain-Block Editor keeps indented code blocks intact and paragraph continuations grouped', async () => {
    await loadKatex();

    const indentedDoc = [
      'Intro',
      '',
      '    code line 1',
      '    $$E = mc^2$$',
      '    \\[a + b\\]',
      '    $$',
      '    ```',
      '',
      'After paragraph',
    ].join('\n');

    const blocks = splitPlainMarkdownBlocks(indentedDoc);
    assert.deepEqual(
      blocks.map((b) => b.text),
      [
        'Intro',
        '',
        '    code line 1\n    $$E = mc^2$$\n    \\[a + b\\]\n    $$\n    ```',
        '',
        'After paragraph',
      ],
    );
    const codeHtml = renderMarkdown(blocks[2].text);
    assert.equal(codeHtml.includes('katex'), false, codeHtml);
    assert.match(codeHtml, /<pre\b[^>]*><code\b[^>]*>/);

    // 4-space continuation immediately after a paragraph stays in the paragraph block
    const paraContDoc = 'Formula below:\n    $$E = mc^2$$\n';
    const paraBlocks = splitPlainMarkdownBlocks(paraContDoc);
    assert.equal(paraBlocks[0].text, 'Formula below:\n    $$E = mc^2$$');
    assert.match(renderMarkdown(paraBlocks[0].text), /class="katex"/);
  });

  it('scanMarkdownCodeLines classifies fences, indented code, and indented pipe tables accurately', () => {
    const doc = [
      '```js',
      'const x = 1;',
      '```',
      '',
      '    $$E = mc^2$$',
      '',
      '    | A |',
      '    | --- |',
      '    | 1 |',
      '',
      '$$real$$',
    ].join('\n');
    assert.deepEqual(Array.from(scanMarkdownCodeLines(doc)), [
      CODE_LINE_FENCE_OPEN,
      CODE_LINE_FENCE_BODY,
      CODE_LINE_FENCE_BODY,
      CODE_LINE_NONE,
      CODE_LINE_INDENTED,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
    ]);
  });

  it('numberEquations and renderMarkdown never rewrite \\label or \\eqref inside indented code blocks', async () => {
    await loadKatex();
    const doc = [
      'Code sample:',
      '',
      '    $$\\label{eq:code} E = mc^2$$',
      '    See \\eqref{eq:real}',
      '',
      '$$\\label{eq:real} a^2 + b^2 = c^2$$',
      '',
      'Ref in prose: \\eqref{eq:real}',
    ].join('\n');

    const res = numberEquations(doc, scanMarkdownCodeLines(doc));
    assert.deepEqual(res.refs, [{ label: 'eq:real', display: '1' }]);
    assert.ok(res.text.includes('    $$\\label{eq:code} E = mc^2$$'));
    assert.ok(res.text.includes('    See \\eqref{eq:real}'));
    assert.ok(res.text.includes('Ref in prose: [(1)](#eq-eq:real)'));

    // Standalone numberEquations (without explicit skipLines) also protects top-level indented code
    const standalone = numberEquations(doc);
    assert.deepEqual(standalone.refs, [{ label: 'eq:real', display: '1' }]);
    assert.ok(standalone.text.includes('    $$\\label{eq:code} E = mc^2$$'));
    assert.ok(standalone.text.includes('    See \\eqref{eq:real}'));

    const html = renderMarkdown(doc);
    assert.equal(html.includes('id="eq-eq:code"'), false, html);
    assert.ok(html.includes('id="eq-eq:real"'), html);
  });

  it('adversarial review regressions: standalone equations/collectLabels, diagram fences after paragraph, plain-blocks list/paragraph/table edge cases, and CodeBlock interior gaps', () => {
    // 1. Standalone collectLabels/numberEquations: indented ``` and 4-backtick fence
    const fakeFenceEq = [
      'Intro',
      '',
      '    ```',
      '',
      '$$\\label{eq:real} a^2 + b^2 = c^2$$',
      '',
      'See \\eqref{eq:real}',
    ].join('\n');
    assert.deepEqual(collectLabels(fakeFenceEq), [{ label: 'eq:real', display: '1' }]);
    assert.ok(numberEquations(fakeFenceEq).text.includes('See [(1)](#eq-eq:real)'));

    const fourTickFence = [
      '````md',
      '```',
      '$$\\label{eq:fake} x = 1$$',
      '```',
      '````',
      '',
      '$$\\label{eq:real} y = 2$$',
    ].join('\n');
    assert.deepEqual(collectLabels(fourTickFence), [{ label: 'eq:real', display: '1' }]);

    // 2. Standalone equations: list-indented equation, indented code after $$/table, blockquote indented code
    assert.deepEqual(
      collectLabels('- item\n\n    $$\\label{eq:list} x = 1$$'),
      [{ label: 'eq:list', display: '1' }],
    );
    const afterSingleEq = '$$\\label{eq:a} x = 1$$\n    See \\eqref{eq:a}';
    assert.ok(numberEquations(afterSingleEq).text.includes('    See \\eqref{eq:a}'));
    const afterTableEq = '| A | B |\n| --- | --- |\n| 1 | 2 |\n    $$\\label{eq:code} b = 2$$';
    assert.deepEqual(collectLabels(afterTableEq), []);
    const bqCodeEq = '$$\\label{eq:r} x = 1$$\n\n>     \\eqref{eq:r}';
    assert.ok(numberEquations(bqCodeEq).text.includes('>     \\eqref{eq:r}'));

    // Editor.vue wires scanMarkdownCodeLines into collectLabels
    const here = dirname(fileURLToPath(import.meta.url));
    const editorVue = readFileSync(join(here, '..', 'components', 'Editor.vue'), 'utf8');
    assert.match(editorVue, /collectLabels\(source,\s*scanMarkdownCodeLines\(source\)\)/);

    // 3. Diagram fence as 4-space paragraph continuation must NOT emit MermaidWidget
    const paraDiagram = [
      'Here is a paragraph:',
      '    ```mermaid',
      '    graph TD; A-->B;',
      '    ```',
    ].join('\n');
    const paraDiagramWidgets = collectWidgets(paraDiagram, { cursorLine: 1 }).filter(
      (w) => w.name === 'MermaidWidget' || w.name === 'MermaidFoldToggleWidget',
    );
    assert.deepEqual(paraDiagramWidgets, []);

    // 4. Plain-blocks: unclosed $$ / ``` inside list-indented code does not swallow later paragraphs
    const listCodeMath = '- item\n\n      $$\n\nAfter list 1\n\nAfter list 2';
    const listBlocks = splitPlainMarkdownBlocks(listCodeMath).map((b) => b.text);
    assert.ok(listBlocks.includes('After list 1'), JSON.stringify(listBlocks));
    assert.ok(listBlocks.includes('After list 2'), JSON.stringify(listBlocks));

    const listCodeFence = '- item\n\n      ```js\n      const x = 1;\n\nParagraph outside list';
    const listFenceBlocks = splitPlainMarkdownBlocks(listCodeFence).map((b) => b.text);
    assert.ok(listFenceBlocks.includes('Paragraph outside list'), JSON.stringify(listFenceBlocks));

    // 5. Plain-blocks: paragraph absorbing 4-space $$ opener keeps closing $$ together
    const paraMathClose = 'Para\n    $$\na = 1\n$$\n\nNormal after';
    assert.deepEqual(
      splitPlainMarkdownBlocks(paraMathClose).map((b) => b.text),
      ['Para\n    $$\na = 1\n$$', '', 'Normal after'],
    );

    // 6. Plain-blocks: non-chunk-start indented pipe table stays inside indented code block
    const midCodeTable = '    Code before table:\n    | x | y |\n    |---|---|\n    | 1 | 2 |';
    assert.deepEqual(
      splitPlainMarkdownBlocks(midCodeTable).map((b) => b.text),
      [midCodeTable],
    );

    // 7. Plain-blocks: column-0 table does not absorb trailing 4-space indented code with `|`
    const tableThenIndentedPipe = '| A | B |\n| --- | --- |\n| 1 | 2 |\n    $$|x| = 1$$';
    assert.deepEqual(
      splitPlainMarkdownBlocks(tableThenIndentedPipe).map((b) => b.text),
      ['| A | B |\n| --- | --- |\n| 1 | 2 |', '    $$|x| = 1$$'],
    );

    // 8. scanMarkdownCodeLines rejects non-table prefixes (`# comment | $x$`) and splits interior table gaps cleanly
    const prefixedPipe = '    # comment | $x + y$\n    | --- | --- |';
    assert.deepEqual(Array.from(scanMarkdownCodeLines(prefixedPipe)), [
      CODE_LINE_INDENTED,
      CODE_LINE_INDENTED,
    ]);
    assert.deepEqual(collectWidgets(prefixedPipe, { cursorLine: 1 }), []);

    const sandwichedTable = [
      '    code before',
      '',
      '    | A | B |',
      '    | --- | --- |',
      '    | 1 | 2 |',
      '',
      '    code after',
    ].join('\n');
    assert.deepEqual(Array.from(scanMarkdownCodeLines(sandwichedTable)), [
      CODE_LINE_INDENTED,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_NONE,
      CODE_LINE_INDENTED,
    ]);
    const liveRenderSrc = readFileSync(join(here, 'cm-live-render.ts'), 'utf8');
    assert.match(liveRenderSrc, /for \(const \[startLine, endLine\] of codeSegments\)/);
  });
});
