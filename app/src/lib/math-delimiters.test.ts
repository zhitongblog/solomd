import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';

import {
  classifyDisplayMathLine,
  endsWithUnescapedCloseBracket,
  endsWithUnescapedDoubleDollars,
  findUnescapedCloseBrackets,
  findUnescapedDoubleDollars,
  isEscapedLinkContinuation,
} from './math-delimiters.ts';
import { md, normalizeLatexDelimiters, renderMarkdown } from './markdown.ts';
import { loadKatex } from './render-deps.ts';
import { inlineMathSpans, liveBlocksExtension } from './cm-live-blocks.ts';
import { inlineMathSyntax, matchInlineMathInLine } from './cm-inline-math.ts';
import { splitPlainMarkdownBlocks } from './plain-blocks.ts';
import { findMathSpanAt, numberEquations } from './equations.ts';

function collectMathWidgets(doc: string, cursorLine = 1): Array<{ fromLine: number; toLine: number }> {
  const anchor =
    doc.split('\n').slice(0, cursorLine - 1).join('\n').length + (cursorLine > 1 ? 1 : 0);
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, addKeymap: false }),
      liveBlocksExtension(),
    ],
    selection: { anchor },
  });
  const hits: Array<{ fromLine: number; toLine: number }> = [];
  for (const set of state.facet(EditorView.decorations)) {
    set.between(0, doc.length, (from, to, deco) => {
      const widget = (deco.spec as { widget?: { constructor: { name: string } } }).widget;
      if (widget?.constructor.name === 'MathWidget') {
        hits.push({
          fromLine: state.doc.lineAt(from).number,
          toLine: state.doc.lineAt(to).number,
        });
      }
    });
  }
  return hits;
}

describe('math-delimiters helpers', () => {
  it('detects unescaped $$ and \\] while respecting backslash escapes', () => {
    assert.deepEqual(findUnescapedDoubleDollars('math$$ extra'), [4]);
    assert.deepEqual(findUnescapedDoubleDollars('a\\$$'), []);
    assert.deepEqual(findUnescapedDoubleDollars('a\\\\$$'), [3]);
    assert.deepEqual(findUnescapedDoubleDollars('a\\$1$$'), [4]);
    assert.deepEqual(findUnescapedDoubleDollars('a$$ and $$b$$'), [1, 8, 11]);

    assert.deepEqual(findUnescapedCloseBrackets('x+1\\] extra'), [3]);
    assert.deepEqual(findUnescapedCloseBrackets('a\\\\]'), []);
    assert.deepEqual(findUnescapedCloseBrackets('a\\\\\\]'), [3]);
    assert.deepEqual(findUnescapedCloseBrackets('a \\\\[1em]'), []);
  });

  it('classifies single-line, multi-line opener, and non-block lines accurately', () => {
    assert.equal(classifyDisplayMathLine('$$E = mc^2$$'), 'single');
    assert.equal(classifyDisplayMathLine('$$a + \\$$$'), 'single');
    assert.equal(classifyDisplayMathLine('$$a + \\\\$$'), 'single');
    assert.equal(classifyDisplayMathLine('\\[E = mc^2\\]'), 'single');
    assert.equal(classifyDisplayMathLine('\\[c_1 + [d_2]\\]'), 'single');

    assert.equal(classifyDisplayMathLine('$$'), 'open');
    assert.equal(classifyDisplayMathLine('$$\\begin{aligned}'), 'open');
    assert.equal(classifyDisplayMathLine('\\['), 'open');
    assert.equal(classifyDisplayMathLine('\\[\\begin{aligned}'), 'open');

    assert.equal(classifyDisplayMathLine('$$math$$ extra'), null);
    assert.equal(classifyDisplayMathLine('$$x$$ and $$y$$'), null);
    assert.equal(classifyDisplayMathLine('$$$$'), null);
    assert.equal(classifyDisplayMathLine('$$$$ extra'), null);
    assert.equal(classifyDisplayMathLine('$$$ price'), null);
    assert.equal(classifyDisplayMathLine('$$a$$$'), null);
    assert.equal(classifyDisplayMathLine('$$   $$'), null);
    assert.equal(classifyDisplayMathLine('\\[foo\\](https://example.com)'), null);
    assert.equal(classifyDisplayMathLine('\\[x+1\\] extra'), null);
    assert.equal(classifyDisplayMathLine('\\[a\\] and \\[b\\]'), null);
    assert.equal(classifyDisplayMathLine('\\[\\]'), null);
  });

  it('detects escaped markdown link continuations without crossing newlines', () => {
    assert.equal(isEscapedLinkContinuation('\\[foo\\](https://example.com)', 7), true);
    assert.equal(isEscapedLinkContinuation('\\[foo\\]()', 7), true);
    assert.equal(isEscapedLinkContinuation('\\[foo\\] extra', 7), false);
    assert.equal(isEscapedLinkContinuation('\\[foo\\](unclosed\nnext)', 7), false);
  });
});

describe('#1025 — preview mode handles same-line $$...$$ + trailing text and \\[...\\](...) without swallowing document', () => {
  it('renders $$math$$ extra followed by normal paragraphs with zero katex-error', async () => {
    await loadKatex();
    const doc = '$$math$$ extra\n\nNormal paragraph\n\nSecond paragraph';
    const html = renderMarkdown(doc);

    assert.equal(html.includes('katex-error'), false, `unexpected katex-error: ${html}`);
    assert.match(html, /class="katex"/);
    assert.ok(html.includes('extra'), 'trailing text on the same line should be preserved');
    assert.match(html, /<p data-source-line="3">Normal paragraph<\/p>/);
    assert.match(html, /<p data-source-line="5">Second paragraph<\/p>/);
    assert.equal(
      /<p\b[^>]*>[^]*?<p\b[^>]*class="katex-block"/.test(html),
      false,
      'inline display math should not emit invalid nested <p> inside <p>',
    );
  });

  it('handles $$math$$ with no space before trailing text, trailing spaces only, multiple $$ pairs, and $$$/$$$$', async () => {
    await loadKatex();

    const noSpace = renderMarkdown('$$math$$extra\n\nNormal paragraph');
    assert.equal(noSpace.includes('katex-error'), false);
    assert.match(noSpace, /class="katex"/);
    assert.match(noSpace, /<p data-source-line="3">Normal paragraph<\/p>/);

    const trailingSpaces = renderMarkdown('$$E = mc^2$$   \n\nNormal paragraph');
    assert.equal(trailingSpaces.includes('katex-error'), false);
    assert.match(trailingSpaces, /class="md-math-block" data-source-line="1"/);
    assert.match(trailingSpaces, /<p data-source-line="3">Normal paragraph<\/p>/);

    const multi = renderMarkdown('$$x$$ and $$y$$\n\nNormal paragraph');
    assert.equal(multi.includes('katex-error'), false);
    assert.equal((multi.match(/class="katex"/g) || []).length, 2);
    assert.match(multi, /<p data-source-line="3">Normal paragraph<\/p>/);

    for (const edge of ['$$$$ extra\n\nNormal paragraph', '$$$ price\n\nNormal paragraph', '$$a$$$\n\nNormal paragraph']) {
      const html = renderMarkdown(edge);
      assert.equal(html.includes('katex-error'), false, `katex-error for ${JSON.stringify(edge)}: ${html}`);
      assert.match(html, /<p data-source-line="3">Normal paragraph<\/p>/, `lost paragraph for ${JSON.stringify(edge)}`);
    }
  });

  it('keeps escaped markdown link \\[...\\](...) as plain text instead of converting to $$...$$', async () => {
    await loadKatex();
    const doc = [
      '\\[章节_1\\](https://example.com)',
      '',
      'Normal paragraph',
      '',
      '\\[',
      'E = mc^2',
      '\\]',
    ].join('\n');

    const normalized = normalizeLatexDelimiters(doc);
    assert.equal(normalized.includes('$$章节_1$$'), false, 'escaped link must not become $$...$$');

    const html = renderMarkdown(doc);
    assert.equal(html.includes('katex-error'), false, `unexpected katex-error: ${html}`);
    assert.ok(html.includes('[章节_1]'), 'escaped brackets should render as literal [章节_1]');
    assert.match(html, /<p data-source-line="3">Normal paragraph<\/p>/);
    assert.match(html, /class="md-math-block" data-source-line="5"/);
    assert.match(html, /class="katex"/);
  });

  it('handles \\[x+1\\] extra, escaped link + \\[x+1\\] on the same line, \\(f\\)(x), and [\\[a+b\\]](url)', async () => {
    await loadKatex();

    const bracketTrailing = renderMarkdown('\\[x+1\\] extra\n\nNormal paragraph\n\n\\[\na = b\n\\]');
    assert.equal(bracketTrailing.includes('katex-error'), false);
    assert.equal((bracketTrailing.match(/class="katex"/g) || []).length, 2);
    assert.match(bracketTrailing, /<p data-source-line="3">Normal paragraph<\/p>/);

    const mixedLine = renderMarkdown('\\[foo\\](bar) and \\[x+1\\]\n\nNormal paragraph');
    assert.equal(mixedLine.includes('katex-error'), false);
    assert.ok(mixedLine.includes('[foo](bar)'));
    assert.equal((mixedLine.match(/class="katex"/g) || []).length, 1);
    assert.match(mixedLine, /<p data-source-line="3">Normal paragraph<\/p>/);

    const inlineParen = renderMarkdown('\\(f\\)(x)');
    assert.equal(inlineParen.includes('katex-error'), false);
    assert.match(inlineParen, /class="katex"/);
    assert.ok(inlineParen.includes('(x)'));

    const realLinkWithMath = renderMarkdown('[\\[a+b\\]](https://example.com)');
    assert.equal(realLinkWithMath.includes('katex-error'), false);
    assert.match(realLinkWithMath, /<a href="https:\/\/example\.com">/);
    assert.match(realLinkWithMath, /class="katex"/);
  });

  it('preserves standard single-line, multi-line, blockquote, and list math', async () => {
    await loadKatex();
    const doc = [
      '$$',
      '\\begin{aligned}',
      'a &= b',
      '\\end{aligned}',
      '$$',
      '',
      '> $$math$$ extra',
      '>',
      '> Quote paragraph',
      '',
      '- $$x$$ item',
      '',
      'After list',
    ].join('\n');
    const html = renderMarkdown(doc);
    assert.equal(html.includes('katex-error'), false);
    assert.match(html, /class="md-math-block" data-source-line="1"/);
    assert.match(html, /<blockquote[^>]*>[\s\S]*Quote paragraph[\s\S]*<\/blockquote>/);
    assert.match(html, /<p data-source-line="13">After list<\/p>/);
  });
});

describe('#1025 — multi-surface parity (Live Edit, Plain-Block Editor, Source, Equations, CLI/MCP export)', () => {
  it('CodeMirror Live Edit does not swallow paragraphs between $$math$$ extra and a later $$ block', () => {
    const doc = [
      '$$math$$ extra',
      '',
      'Normal paragraph',
      '',
      '$$',
      'E = mc^2',
      '$$',
    ].join('\n');
    const widgets = collectMathWidgets(doc, 1);
    assert.deepEqual(widgets, [{ fromLine: 5, toLine: 7 }]);

    const escapedDoc = [
      '\\[foo\\](https://example.com)',
      '',
      'Normal paragraph',
      '',
      '\\[',
      'E = mc^2',
      '\\]',
    ].join('\n');
    assert.deepEqual(collectMathWidgets(escapedDoc, 1), [{ fromLine: 5, toLine: 7 }]);
  });

  it('inlineMathSpans, matchInlineMathInLine, and findMathSpanAt skip escaped links \\[...\\](...)', () => {
    assert.deepEqual(inlineMathSpans('\\[foo\\](https://example.com)'), []);
    assert.deepEqual(
      inlineMathSpans('\\[foo\\](bar) and \\[x+1\\]').map((s) => s.tex),
      ['x+1'],
    );
    assert.equal(matchInlineMathInLine('\\[foo\\](https://example.com)', 0), -1);
    assert.equal(matchInlineMathInLine('\\[x+1\\] extra', 0), 7);
    assert.equal(matchInlineMathInLine('$$math$$ extra', 0), 8);
    assert.equal(findMathSpanAt('\\[foo\\](https://example.com)', 3), null);
  });

  it('Windows Plain-Block Editor keeps $$math$$ extra and \\[foo\\](url) separate from subsequent blocks', () => {
    const blocks1 = splitPlainMarkdownBlocks('$$math$$ extra\n\nNormal paragraph');
    assert.equal(blocks1.length, 3);
    assert.equal(blocks1[0].text, '$$math$$ extra');
    assert.equal(blocks1[2].text, 'Normal paragraph');

    const blocks2 = splitPlainMarkdownBlocks('\\[foo\\](https://example.com)\n\nNormal paragraph');
    assert.equal(blocks2.length, 3);
    assert.equal(blocks2[0].text, '\\[foo\\](https://example.com)');
    assert.equal(blocks2[2].text, 'Normal paragraph');
  });

  it('numberEquations ignores $$math$$ extra and still numbers subsequent display blocks', () => {
    const doc = [
      '$$math$$ extra',
      '',
      'Normal paragraph',
      '',
      '$$',
      'E = mc^2 \\label{e1}',
      '$$',
      '',
      'See \\eqref{e1}.',
    ].join('\n');
    const { text, refs } = numberEquations(doc);
    assert.deepEqual(refs, [{ label: 'e1', display: '1' }]);
    assert.ok(text.includes('$$math$$ extra\n\nNormal paragraph\n\n<a id="eq-e1"></a>'));
    assert.ok(text.includes('See [(1)](#eq-e1).'));
  });

  it('headless CLI / MCP exporter (solomd-export.mjs) handles $$math$$ extra cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solomd-math-export-'));
    try {
      const inPath = path.join(tmpDir, 'note.md');
      const outPath = path.join(tmpDir, 'note.html');
      fs.writeFileSync(inPath, '$$math$$ extra\n\nNormal paragraph\n', 'utf8');
      const scriptPath = path.resolve(import.meta.dirname, '../../scripts/solomd-export.mjs');
      execFileSync(process.execPath, [scriptPath, inPath, '--format', 'html', '--output', outPath], {
        stdio: 'pipe',
      });
      const html = fs.readFileSync(outPath, 'utf8');
      assert.equal(html.includes('katex-error'), false, 'CLI HTML export must have zero katex-error');
      assert.match(html, /class="katex"/);
      assert.match(html, /<p>Normal paragraph<\/p>/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adversarial regressions: inlineMathSpans $$...$$ + $$$a$, findMathSpanAt $$$/$$$$, escaped \\\\] and \\$$ blocks, and $$a$$$', async () => {
    await loadKatex();

    // 1. Live Edit inlineMathSpans handles same-line $$...$$ + trailing text and rejects $$$a$ / $$a$$$
    assert.deepEqual(inlineMathSpans('$$math$$ extra'), [
      { start: 0, end: 8, tex: 'math', display: true },
    ]);
    assert.deepEqual(
      inlineMathSpans('$$x$$ and $$y$$').map((s) => s.tex),
      ['x', 'y'],
    );
    assert.deepEqual(inlineMathSpans('$$$a$'), []);
    assert.deepEqual(inlineMathSpans('$$$$ extra'), []);
    assert.deepEqual(inlineMathSpans('$$a$$$'), []);

    // 2. matchInlineMathInLine rejects $$a$$$ (3+ closing $)
    assert.equal(matchInlineMathInLine('$$a$$$', 0), -1);

    // 3. findMathSpanAt does not swallow paragraphs on $$$ or emit empty span on $$$$
    const tripleDoc = '$$$ price\n\nNormal paragraph\n\n$$\nE = mc^2\n$$';
    assert.equal(findMathSpanAt(tripleDoc, tripleDoc.indexOf('Normal')), null);
    const eqSpan = findMathSpanAt(tripleDoc, tripleDoc.indexOf('E = mc^2'));
    assert.ok(eqSpan && eqSpan.display && eqSpan.body === 'E = mc^2');
    assert.equal(findMathSpanAt('$$$$ extra\n\nNormal', 1), null);

    // 4. normalizeLatexDelimitersWithMap respects escaped \\] in single-line and multi-line \[...\] blocks
    assert.equal(endsWithUnescapedCloseBracket('a + \\\\]'), false);
    assert.equal(endsWithUnescapedCloseBracket('a + \\\\\\]'), true);
    const escapedBracketBlock = ['\\[a + \\\\]', 'b = c', '\\]', '', 'Normal'].join('\n');
    const htmlBracket = renderMarkdown(escapedBracketBlock);
    assert.match(htmlBracket, /class="md-math-block" data-source-line="1"/);
    assert.match(htmlBracket, /<p data-source-line="5">Normal<\/p>/);

    // 5. Multi-line $$ block with escaped \$$ on line 1 does not bail out and swallow later paragraphs
    const escapedDollarBlock = ['$$a + \\$$ + \\$$', 'b = c', '$$', '', 'Para'].join('\n');
    const htmlDollar = renderMarkdown(escapedDollarBlock);
    assert.match(htmlDollar, /class="md-math-block" data-source-line="1"/);
    assert.match(htmlDollar, /<p data-source-line="5">Para<\/p>/);
  });

  it('delimiter parity regressions: empty $$ blocks, $$a$$$ + later $$, and math_block tok.map guard', async () => {
    await loadKatex();

    // 1. findMathSpanAt consumes empty display blocks ($$\n$$ and $$   $$) without
    // turning their closing $$ into a new opener that swallows following paragraphs.
    for (const emptyDoc of [
      '$$\n$$\n\nNormal paragraph\n\n$$\nE = mc^2\n$$',
      '$$   $$\n\nNormal paragraph\n\n$$\nE = mc^2\n$$',
    ]) {
      assert.equal(findMathSpanAt(emptyDoc, emptyDoc.indexOf('Normal')), null);
      const eq = findMathSpanAt(emptyDoc, emptyDoc.indexOf('E = mc^2'));
      assert.ok(eq && eq.display && eq.body === 'E = mc^2', `broken pairing for ${JSON.stringify(emptyDoc)}`);
    }

    // 2. findMathSpanAt aborts a candidate $$ span on 3+ consecutive `$` ($$a$$$)
    // instead of skipping `$$$` and swallowing paragraphs up to the next `$$`.
    const tripleCloseDoc = '$$a$$$\n\nNormal paragraph\n\n$$\nE = mc^2\n$$';
    assert.equal(findMathSpanAt(tripleCloseDoc, tripleCloseDoc.indexOf('Normal')), null);
    const afterTriple = findMathSpanAt(tripleCloseDoc, tripleCloseDoc.indexOf('E = mc^2'));
    assert.ok(afterTriple && afterTriple.display && afterTriple.body === 'E = mc^2');

    const sameLineTriple = '$$a$$$ and $$b$$';
    assert.equal(findMathSpanAt(sameLineTriple, sameLineTriple.indexOf('and')), null);
    const bSpan = findMathSpanAt(sameLineTriple, sameLineTriple.indexOf('b'));
    assert.ok(bSpan && bSpan.display && bSpan.body === 'b');

    // 3. inlineMathSpans consumes empty `$$   $$` and aborts on `$$a$$$` without
    // stealing `and` or breaking the following `$$x$$` / `$$b$$`.
    assert.deepEqual(inlineMathSpans('$$   $$ and $$x$$'), [
      { start: 12, end: 17, tex: 'x', display: true },
    ]);
    assert.deepEqual(inlineMathSpans('$$a$$$ and $$b$$'), [
      { start: 11, end: 16, tex: 'b', display: true },
    ]);
    // Escaped `\$` immediately before closing `$$` still closes cleanly.
    assert.deepEqual(inlineMathSpans('$$a + \\$$$'), [
      { start: 0, end: 10, tex: 'a + \\$', display: true },
    ]);

    // 4. matchInlineMathInLine & Lezer inlineMathSyntax agree on `$$   $$ and $$x$$`
    // and `$$a$$$ and $$b$$` (never matching `$$ and $$` or `$$a$$$ and $$`).
    assert.equal(matchInlineMathInLine('$$   $$ and $$x$$', 0), -1);
    assert.equal(matchInlineMathInLine('$$   $$ and $$x$$', 5), -1);
    assert.equal(matchInlineMathInLine('$$   $$ and $$x$$', 12), 17);
    assert.equal(matchInlineMathInLine('$$a$$$ and $$b$$', 0), -1);
    assert.equal(matchInlineMathInLine('$$a$$$ and $$b$$', 11), 16);

    const parseInlineMathNodes = (doc: string): string[] => {
      const state = EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage, extensions: [inlineMathSyntax] })],
      });
      const out: string[] = [];
      syntaxTree(state).iterate({
        enter: (n) => {
          if (n.name === 'InlineMath') out.push(doc.slice(n.from, n.to));
        },
      });
      return out;
    };
    assert.deepEqual(parseInlineMathNodes('$$   $$ and $$x$$'), ['$$x$$']);
    assert.deepEqual(parseInlineMathNodes('$$a$$$ and $$b$$'), ['$$b$$']);

    // 5. md.renderer.rules.math_block checks `!tok.map` (not `!line`), so a block
    // math_block whose env maps to source line 0 stays `<p class="katex-block">`
    // instead of being rewritten into an inline `<span>`.
    const blockNoLineHtml = md.render('$$\nE = mc^2\n$$\n', { solomdLineMap: [0] });
    assert.match(blockNoLineHtml, /<p class="katex-block">/);
    assert.equal(/<span class="katex-block">/.test(blockNoLineHtml), false);

    const inlineDisplayHtml = renderMarkdown('$$math$$ extra');
    assert.match(inlineDisplayHtml, /<span class="katex-block">/);

    // 6. Multi-line display-math closers ignore escaped `\$$` / `\\]` and trailing `\] extra`
    // across Live Edit, Plain-Block Editor, and equation numbering.
    assert.equal(endsWithUnescapedDoubleDollars('$$'), true);
    assert.equal(endsWithUnescapedDoubleDollars('a + \\$$'), false);
    assert.equal(endsWithUnescapedDoubleDollars('a + \\$$$'), true);
    assert.equal(endsWithUnescapedDoubleDollars('a + \\\\$$'), true);
    assert.equal(endsWithUnescapedDoubleDollars('a + $$$'), false);
    assert.equal(endsWithUnescapedDoubleDollars('a + $$$$'), false);

    const escapedCloserDoc = [
      '$$',
      'a + \\$$',
      'b = c \\label{e1}',
      '$$',
      '',
      'Normal paragraph',
      '',
      '$$',
      'E = mc^2 \\label{e2}',
      '$$',
    ].join('\n');
    assert.deepEqual(collectMathWidgets(escapedCloserDoc, 6), [
      { fromLine: 1, toLine: 4 },
      { fromLine: 8, toLine: 10 },
    ]);
    assert.deepEqual(
      numberEquations(escapedCloserDoc).refs.map((r) => r.label),
      ['e1', 'e2'],
    );
    const plainEscaped = splitPlainMarkdownBlocks(escapedCloserDoc);
    assert.equal(plainEscaped[0].text, '$$\na + \\$$\nb = c \\label{e1}\n$$');
    assert.equal(plainEscaped[2].text, 'Normal paragraph');
    assert.equal(plainEscaped[4].text, '$$\nE = mc^2 \\label{e2}\n$$');

    const escapedBracketMulti = ['\\[', 'a + \\\\]', 'b = c', '\\]'].join('\n');
    assert.deepEqual(collectMathWidgets(escapedBracketMulti, 1), []);
    assert.deepEqual(collectMathWidgets(`${escapedBracketMulti}\n\nTail`, 6), [
      { fromLine: 1, toLine: 4 },
    ]);

    // 7. Backslash-pair handling in inlineMathSpans & replaceInlineLatexOnLine:
    // `$$a + \\$$$ and $$b$$` must not render `and` as display math.
    assert.deepEqual(inlineMathSpans('$$a + \\\\$$$ and $$b$$'), [
      { start: 16, end: 21, tex: 'b', display: true },
    ]);
    assert.deepEqual(inlineMathSpans('\\\\$$x$$'), [
      { start: 2, end: 7, tex: 'x', display: true },
    ]);
    assert.deepEqual(inlineMathSpans('\\\\$x$'), [
      { start: 2, end: 5, tex: 'x' },
    ]);
    assert.deepEqual(inlineMathSpans('\\\\\\[x+1\\]'), [
      { start: 2, end: 9, tex: 'x+1', display: true },
    ]);

    // 8. Preview `math_inline_block` handles `$$a + \$$$ extra`, `$$a + \$$$ and $$b$$`,
    // `$$a + \\$$ extra`, and `$$   $$ and $$x$$` with zero katex-error.
    const escDollarInline = renderMarkdown('$$a + \\$$$ and $$b$$');
    assert.equal(escDollarInline.includes('katex-error'), false, escDollarInline);
    assert.equal((escDollarInline.match(/class="katex"/g) || []).length, 2);

    const escBackslashInline = renderMarkdown('$$a + \\\\$$ extra');
    assert.equal(escBackslashInline.includes('katex-error'), false, escBackslashInline);
    assert.equal((escBackslashInline.match(/class="katex"/g) || []).length, 1);

    const emptyPairInline = renderMarkdown('$$   $$ and $$x$$');
    assert.equal(emptyPairInline.includes('katex-error'), false, emptyPairInline);
    assert.equal((emptyPairInline.match(/class="katex"/g) || []).length, 1);

    // 9. findMathSpanAt ignores empty `\[   \]` / `\[\n\]` blocks just like `$$   $$` / `$$\n$$`.
    assert.equal(findMathSpanAt('\\[   \\]', 3), null);
    assert.equal(findMathSpanAt('\\[\n\\]', 2), null);
    const afterEmptyBracket = findMathSpanAt('\\[   \\] and \\[x\\]', 14);
    assert.ok(afterEmptyBracket && afterEmptyBracket.display && afterEmptyBracket.body === 'x');
  });
});
