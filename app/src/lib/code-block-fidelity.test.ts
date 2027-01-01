/**
 * Regression tests: nothing rewrites the inside of a code block.
 *
 * Every markdown preprocessing pass we run before markdown-it (table
 * delimiter repair, numbered headings, list re-indentation, inline-HTML
 * unwrapping) is line- or regex-based, which is exactly the shape of bug that
 * eats source code: a competitor shipped a release where `==` inside a C++
 * block was read as highlight syntax and swallowed the rest of the line.
 * These assertions pin the boundary — code in, same code out.
 *
 * Run from `app/`:  node src/lib/code-block-fidelity.selftest.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderMarkdown, preprocessMarkdown, normalizeLatexDelimiters } from './markdown';
import { loadKatex } from './render-deps';

/** The text markdown-it put inside <code>, HTML-entities decoded. */
function codeText(html: string): string {
  const m = /<code[^>]*>([\s\S]*?)<\/code>/.exec(html);
  assert.ok(m, `no <code> element in:\n${html}`);
  return m![1]
    .replace(/<[^>]+>/g, '') // syntax-highlight spans
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function fenced(body: string, lang = 'cpp'): string {
  return '```' + lang + '\n' + body + '\n```\n';
}

test('C++ with == and << survives verbatim', () => {
  const body = [
    '#include <iostream>',
    'int main() {',
    '  if (a == b && c != d) {',
    '    std::cout << "x==y" << std::endl;',
    '  }',
    '  return 0;',
    '}',
  ].join('\n');
  assert.equal(codeText(renderMarkdown(fenced(body))).trimEnd(), body);
});

test('highlight, strikethrough, sub/sup and emphasis markers are inert in code', () => {
  const body = [
    'a ==b== c',
    'x ~~y~~ z',
    'H~2~O and x^2^',
    '**not bold** and *not italic*',
    '限制：**中文粗体** 也不该被解析',
  ].join('\n');
  assert.equal(codeText(renderMarkdown(fenced(body, 'text'))).trimEnd(), body);
});

test('markdown-looking lines in code are not re-indented or renumbered', () => {
  const body = [
    '# not a heading',
    '## also not',
    '- item',
    '    - deep item',
    '1. one',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
  ].join('\n');
  assert.equal(codeText(renderMarkdown(fenced(body, 'md'))).trimEnd(), body);
  // The preprocessing passes must leave the fenced region byte-identical.
  const doc = '# Real heading\n\n' + fenced(body, 'md');
  assert.ok(preprocessMarkdown(doc).includes(body));
});

test('a broken table inside code is not repaired', () => {
  // normalizeTableDelimiters rewrites `|--|--|` rows in prose; inside a fence
  // the sample table has to stay exactly as typed or the doc is lying.
  const body = ['| a | b |', '|--|--|', '| 1 | 2 |'].join('\n');
  const doc = fenced(body, 'markdown');
  assert.equal(codeText(renderMarkdown(doc)).trimEnd(), body);
});

test('inline code is inert too', () => {
  const html = renderMarkdown('Use `a == b` and `~~x~~` here.\n');
  assert.match(html, /<code>a == b<\/code>/);
  assert.match(html, /<code>~~x~~<\/code>/);
  assert.doesNotMatch(html, /<s>|<mark>/);
});

test('tilde fences hold the same guarantees', () => {
  const body = ['a ==b==', '```', 'still inside', '```'].join('\n');
  const html = renderMarkdown('~~~text\n' + body + '\n~~~\n');
  assert.equal(codeText(html).trimEnd(), body);
});

test('== still means highlight in prose', () => {
  // The fix must not cost the feature: outside code, markdown-it-mark works.
  assert.match(renderMarkdown('a ==b== c\n'), /<mark>b<\/mark>/);
});

test('indented code blocks keep their content', () => {
  const html = renderMarkdown('text\n\n    a ==b== c\n    x ~~y~~ z\n');
  const code = codeText(html);
  assert.ok(code.includes('a ==b== c'), code);
  assert.ok(code.includes('x ~~y~~ z'), code);
});

test('indented code blocks preserve \\[...\\], \\(...\\), and $...$ verbatim in preview mode', async () => {
  await loadKatex();

  // Exact repro: 4-space indented lines containing \[...\] and \(...\) at top of file.
  const repro = '    \\[a + b\\]\n    \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(repro), repro);
  const reproHtml = renderMarkdown(repro);
  assert.equal(codeText(reproHtml).trimEnd(), '\\[a + b\\]\n\\(x + y\\)');
  assert.equal(reproHtml.includes('katex'), false, reproHtml);

  // Tab indentation (1 tab, or spaces + tab expanding to 4 columns) and multi-line \[...\].
  const tabDoc = [
    '\t\\[a + b\\]',
    '  \t\\(x + y\\)',
    '',
    '    \\[',
    '    c = d',
    '    \\]',
    '    foo$n$bar',
  ].join('\n');
  assert.equal(normalizeLatexDelimiters(tabDoc), tabDoc);
  const tabHtml = renderMarkdown(tabDoc);
  const tabCode = codeText(tabHtml);
  assert.equal(tabCode.includes('\u200B'), false, 'must not inject ZWSP around $...$ inside indented code');
  assert.equal(
    tabCode.trimEnd(),
    ['\\[a + b\\]', '\\(x + y\\)', '', '\\[', 'c = d', '\\]', 'foo$n$bar'].join('\n'),
  );

  // Indented code block containing ``` must not open an unclosed fence and suppress later math.
  const fenceLike = '    ```\n    \\[code\\]\n\nReal math: \\(x + 1\\)\n';
  assert.equal(normalizeLatexDelimiters(fenceLike), '    ```\n    \\[code\\]\n\nReal math: $x + 1$\n');
  const fenceLikeHtml = renderMarkdown(fenceLike);
  assert.equal(codeText(fenceLikeHtml).trimEnd(), '```\n\\[code\\]');
  assert.match(fenceLikeHtml, /class="katex"/);

  // Indented code after heading, thematic break, display math, and table.
  const afterBlocks = [
    '# Heading',
    '    \\[after_h1\\]',
    '',
    '---',
    '    \\(after_hr\\)',
    '',
    '\\[E = mc^2\\]',
    '    \\[after_math\\]',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '    \\(after_table\\)',
  ].join('\n');
  const afterBlocksNorm = normalizeLatexDelimiters(afterBlocks);
  assert.ok(afterBlocksNorm.includes('    \\[after_h1\\]'));
  assert.ok(afterBlocksNorm.includes('    \\(after_hr\\)'));
  assert.ok(afterBlocksNorm.includes('$$E = mc^2$$'));
  assert.ok(afterBlocksNorm.includes('    \\[after_math\\]'));
  assert.ok(afterBlocksNorm.includes('    \\(after_table\\)'));
});

test('indented code skip respects CommonMark containers (paragraphs, lists, blockquotes, tables)', async () => {
  await loadKatex();

  // 3-space indent is NOT an indented code block -> still converts to math.
  const threeSpaces = '   \\[a + b\\]\n\n   \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(threeSpaces), '   $$a + b$$\n\n   $x + y$\n');

  // 4-space continuation immediately after a paragraph cannot interrupt a paragraph.
  const paraCont = 'Formula below:\n    \\(x + y\\)\n    \\[a + b\\]\n';
  assert.equal(normalizeLatexDelimiters(paraCont), 'Formula below:\n    $x + y$\n    $$a + b$$\n');
  const paraContHtml = renderMarkdown(paraCont);
  assert.equal(paraContHtml.includes('<pre'), false, paraContHtml);
  assert.match(paraContHtml, /class="katex"/);

  // Full-width CJK ideographic spaces (\u3000) are paragraph indentation, not indented code.
  const cjkIndent = '\u3000\u3000\u3000\u3000\\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(cjkIndent), '\u3000\u3000\u3000\u3000$x + y$\n');

  // Lists: 4 spaces under `- item` or `10. item` is list content (not code),
  // while 6 spaces under `- item`, 8 spaces under `10. item`, or `-     code` IS indented code.
  const listMath = '- item\n\n    \\[a + b\\]\n\n10. tenth\n\n    \\(x + y\\)\n';
  assert.equal(
    normalizeLatexDelimiters(listMath),
    '- item\n\n    $$a + b$$\n\n10. tenth\n\n    $x + y$\n',
  );
  const listCode = '- item\n\n      \\[a + b\\]\n      \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(listCode), listCode);
  assert.equal(codeText(renderMarkdown(listCode)).trimEnd(), '\\[a + b\\]\n\\(x + y\\)');

  const ord10Code = '10. tenth\n\n        \\[a + b\\]\n';
  assert.equal(normalizeLatexDelimiters(ord10Code), ord10Code);
  assert.equal(codeText(renderMarkdown(ord10Code)).trimEnd(), '\\[a + b\\]');

  const firstLineListCode = '-     \\[a + b\\]\n      \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(firstLineListCode), firstLineListCode);
  assert.equal(codeText(renderMarkdown(firstLineListCode)).trimEnd(), '\\[a + b\\]\n\\(x + y\\)');

  // Blockquotes: `>    ` (3 cols after `> `) is math; `>     ` (4 cols after `> `) is code.
  const bqMath = '>    \\[a + b\\]\n';
  assert.equal(normalizeLatexDelimiters(bqMath), '>    $$a + b$$\n');
  const bqCode = '>     \\[a + b\\]\n>     \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(bqCode), bqCode);
  assert.equal(codeText(renderMarkdown(bqCode)).trimEnd(), '\\[a + b\\]\n\\(x + y\\)');

  const bqParaCont = '> para\n>     \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(bqParaCont), '> para\n>     $x + y$\n');
  const bqAfterBlank = '> para\n>\n>     \\(x + y\\)\n';
  assert.equal(normalizeLatexDelimiters(bqAfterBlank), bqAfterBlank);

  // 4-space indented pipe table keeps inline math working in preprocessMarkdown / renderMarkdown (#793).
  const indentedTable = '    | Col |\n    | --- |\n    | \\(x + y\\) |\n';
  assert.equal(
    preprocessMarkdown(indentedTable),
    '| Col |\n| --- |\n| $x + y$ |\n',
  );
  const tableHtml = renderMarkdown(indentedTable);
  assert.match(tableHtml, /<table/);
  assert.match(tableHtml, /class="katex"/);

  // Multi-line \[...\] display math with 4-space indented inner lines still converts cleanly.
  const alignedMath = '\\[\n    a = b + c\n\\]\n';
  assert.equal(normalizeLatexDelimiters(alignedMath), '$$\n    a = b + c\n$$\n');
  const alignedHtml = renderMarkdown(alignedMath);
  assert.match(alignedHtml, /class="md-math-block"/);
  assert.match(alignedHtml, /class="katex"/);

  // Adversarial CommonMark edge cases (must match markdown-it's exact block structure):
  // 1. List terminated directly by heading/HR/fence or top-level blockquote before indented code.
  assert.equal(codeText(renderMarkdown('- item\n# Heading\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');
  assert.equal(codeText(renderMarkdown('- item\n\n> quote\n\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');

  // 2. Multi-paragraph footnote continuation (4-space indent is footnote body, not code).
  const footnoteHtml = renderMarkdown('See[^1].\n\n[^1]: First para.\n\n    Second para \\(x + y\\) and \\[a + b\\].\n');
  assert.match(footnoteHtml, /class="katex"/);
  assert.equal(footnoteHtml.includes('<pre'), false, footnoteHtml);

  // 3. Blockquotes inside lists (indented & fenced code blocks inside nested blockquotes).
  assert.equal(codeText(renderMarkdown('10. tenth\n\n    >     \\[code\\]\n')).trimEnd(), '\\[code\\]');
  assert.equal(codeText(renderMarkdown('10. tenth\n\n    > ```\n    > \\[code\\]\n    > ```\n')).trimEnd(), '\\[code\\]');
  assert.equal(codeText(renderMarkdown('- >     \\[code\\]\n')).trimEnd(), '\\[code\\]');

  // 4. Empty list markers / Setext H2 `-` / empty list item + blank line.
  assert.equal(codeText(renderMarkdown('My Heading\n-\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');
  assert.match(renderMarkdown('Paragraph\n*\n      \\(x + y\\)\n'), /class="katex"/);
  assert.equal(codeText(renderMarkdown('-\n\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');

  // 5. Fenced code closing indent (6-space ``` does not close 3-space ```) & unclosed list fence.
  const nestedFenceHtml = renderMarkdown('   ```\n      ```\n   \\(still inside fence!\\)\n');
  assert.ok(codeText(nestedFenceHtml).includes('\\(still inside fence!\\)'), nestedFenceHtml);
  const unclosedListFenceHtml = renderMarkdown('- item\n  ```\n  code\n\nReal math: \\(x + y\\)\n');
  assert.match(unclosedListFenceHtml, /class="katex"/);

  // 6. Tables inside blockquotes / lists vs indented-code tables inside blockquotes.
  assert.ok(
    codeText(renderMarkdown('>     | a | b |\n>     | --- | --- |\n>     | \\(x + y\\) | 2 |\n')).includes('\\(x + y\\)'),
  );
  assert.ok(
    codeText(renderMarkdown('> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n    | \\(x + y\\) | 3 |\n')).includes('\\(x + y\\)'),
  );
  assert.match(renderMarkdown('- | a | b |\n  | --- | --- |\n  | 1 | 2 |\n\n    \\(x + y\\)\n'), /class="katex"/);

  // 7. Blockquote list indented code & CJK no-space ordered list.
  assert.equal(codeText(renderMarkdown('> - parent\n>\n>       - \\[code\\]\n')).trimEnd(), '- \\[code\\]');
  assert.match(renderMarkdown('1.第一项\n\n    \\(x + y\\)\n'), /class="katex"/);

  // 8. Link reference definitions, multi-line HTML comments, setext after blockquote, bare :::.
  assert.equal(codeText(renderMarkdown('[foo]: https://example.com\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');
  assert.equal(codeText(renderMarkdown('<!--\ncomment\n-->\n    \\(x + y\\)\n')).trimEnd(), '\\(x + y\\)');
  assert.match(renderMarkdown('> quote\n===\n    \\(x + y\\)\n'), /class="katex"/);
  assert.match(renderMarkdown(':::\n    \\(x + y\\)\n'), /class="katex"/);

  // 9. YAML front matter containing \[...\] is preserved and does not corrupt subsequent indented code.
  const fmDoc = '---\ntitle: "\\[not math\\]"\n---\n    \\[code\\]\n';
  const fmHtml = renderMarkdown(fmDoc);
  assert.ok(fmHtml.includes('\\[not math\\]') || fmHtml.includes('[not math]'), fmHtml);
  assert.equal(codeText(fmHtml).trimEnd(), '\\[code\\]');

  // 10. Cross-container \[ ... \] does not pair across list boundaries and swallow later paragraphs.
  const crossContainer = '- item\n  \\[\n  a + b\n\nNot math.\n\n\\]\n\nRest of doc is normal text!\n';
  const crossHtml = renderMarkdown(crossContainer);
  assert.equal(crossHtml.includes('katex-error'), false, crossHtml);
  assert.match(crossHtml, /<p data-source-line="9">Rest of doc is normal text!<\/p>/);

  // 11. Single-line \[a + `b`\] followed immediately by indented code preserves the indented code.
  assert.equal(
    codeText(renderMarkdown('\\[a + `b`\\]\n    \\(code\\)\n')).trimEnd(),
    '\\(code\\)',
  );

  // 12. Tab-indented inner line inside multi-line \[...\] under `10. ` stays inside the list container.
  const tabInnerMath = '10. tenth\n\n    \\[\n\ta + b\n    \\]\n';
  assert.equal(normalizeLatexDelimiters(tabInnerMath), '10. tenth\n\n    $$\n\ta + b\n    $$\n');
  const tabInnerMathHtml = renderMarkdown(tabInnerMath);
  assert.equal(tabInnerMathHtml.includes('katex-error'), false, tabInnerMathHtml);
  assert.match(tabInnerMathHtml, /class="md-math-block"/);
  assert.match(tabInnerMathHtml, /class="katex"/);

  // 13. Multi-line \[...\] in 4-space paragraph continuations (top-level, list item, footnote, lazy blockquote)
  // and full-width CJK space (\u3000) indentation still converts consistently with single-line \[...\] and \(...\).
  const paraContMulti = 'Formula below:\n    \\[\n    a + b\n    \\]\n';
  assert.equal(
    normalizeLatexDelimiters(paraContMulti),
    'Formula below:\n    $$\n    a + b\n    $$\n',
  );
  const paraContMultiHtml = renderMarkdown(paraContMulti);
  assert.equal(paraContMultiHtml.includes('<pre'), false, paraContMultiHtml);
  assert.equal(paraContMultiHtml.includes('katex-error'), false, paraContMultiHtml);
  assert.match(paraContMultiHtml, /class="katex"/);

  const listParaContMulti = '- item\n      \\[\n      a + b\n      \\]\n';
  assert.equal(
    normalizeLatexDelimiters(listParaContMulti),
    '- item\n      $$\n      a + b\n      $$\n',
  );
  const listParaContMultiHtml = renderMarkdown(listParaContMulti);
  assert.equal(listParaContMultiHtml.includes('<pre'), false, listParaContMultiHtml);
  assert.equal(listParaContMultiHtml.includes('katex-error'), false, listParaContMultiHtml);
  assert.match(listParaContMultiHtml, /class="katex"/);

  const listCodeMulti = '- item\n\n      \\[\n      a + b\n      \\]\n';
  assert.equal(normalizeLatexDelimiters(listCodeMulti), listCodeMulti);
  assert.equal(codeText(renderMarkdown(listCodeMulti)).trimEnd(), '\\[\na + b\n\\]');

  const cjkMulti = '\u3000\u3000\\[\n\u3000\u3000a + b\n\u3000\u3000\\]\n';
  assert.equal(
    normalizeLatexDelimiters(cjkMulti),
    '\u3000\u3000$$\n\u3000\u3000a + b\n\u3000\u3000$$\n',
  );
  const cjkMultiHtml = renderMarkdown(cjkMulti);
  assert.equal(cjkMultiHtml.includes('<pre'), false, cjkMultiHtml);
  assert.equal(cjkMultiHtml.includes('katex-error'), false, cjkMultiHtml);
  assert.match(cjkMultiHtml, /class="katex"/);

  const cjkMultiInlineContent = '公式如下：\n\u3000\u3000\\[ a +\n\u3000\u3000b \\]\n';
  const cjkMultiInlineHtml = renderMarkdown(cjkMultiInlineContent);
  assert.equal(cjkMultiInlineHtml.includes('katex-error'), false, cjkMultiInlineHtml);
  assert.match(cjkMultiInlineHtml, /class="katex"/);

  const fnParaContMulti = 'See[^1].\n\n[^1]: First line\n        \\[\n        a + b\n        \\]\n';
  const fnParaContMultiHtml = renderMarkdown(fnParaContMulti);
  assert.equal(fnParaContMultiHtml.includes('<pre'), false, fnParaContMultiHtml);
  assert.equal(fnParaContMultiHtml.includes('katex-error'), false, fnParaContMultiHtml);
  assert.match(fnParaContMultiHtml, /class="katex"/);

  const bqLazyMulti = '> quote\n    \\[\n    a + b\n    \\]\n';
  const bqLazyMultiHtml = renderMarkdown(bqLazyMulti);
  assert.equal(bqLazyMultiHtml.includes('<pre'), false, bqLazyMultiHtml);
  assert.equal(bqLazyMultiHtml.includes('katex-error'), false, bqLazyMultiHtml);
  assert.match(bqLazyMultiHtml, /class="katex"/);

  const bqLazySingle = '> quote\n    \\[a + b\\]\n';
  const bqLazySingleHtml = renderMarkdown(bqLazySingle);
  assert.equal(bqLazySingleHtml.includes('<pre'), false, bqLazySingleHtml);
  assert.equal(bqLazySingleHtml.includes('katex-error'), false, bqLazySingleHtml);
  assert.match(bqLazySingleHtml, /class="katex"/);

  // Guard: blockquote `> \[` (not converted as multi-line block) must not hide
  // a subsequent indented code block inside the blockquote from skipLines.
  const bqBracketThenCode = '> \\[\n>\n>     \\(code\\)\n>\n> \\]\n';
  assert.equal(codeText(renderMarkdown(bqBracketThenCode)).trimEnd(), '\\(code\\)');

  // Guard: an unclosed 4-space continuation `\[` must NOT pair across a blank line
  // with a `\]` inside a subsequent indented code block.
  const unclosedParaBeforeCode = 'Formula below:\n    \\[\n    unclosed\n\n    \\]\n';
  assert.equal(normalizeLatexDelimiters(unclosedParaBeforeCode), unclosedParaBeforeCode);
  assert.equal(codeText(renderMarkdown(unclosedParaBeforeCode)).trimEnd(), '\\]');

  // Guard: an unclosed `\[` at top level (0-3 spaces) or list/footnote content indent
  // (e.g. Pandoc escaped bracket `\[1] citation`) must NOT pair across a blank line
  // with `\[a + b\]` or `\]` inside a subsequent indented code block.
  for (const unclosedBeforeCode of [
    '\\[1] citation\n\n    \\[a + b\\]\n    \\(x + y\\)\n',
    '\\[1] citation\n\n    \\]\n',
    '\\[1] citation\n\n    foo()\n    \\]\n',
    '   \\[1] citation\n\n    \\[a + b\\]\n',
    '   \\[1] citation\n\n    \\]\n',
    '\\[\n\n    \\[a + b\\]\n',
    '\\[\n\n    \\]\n',
    '\\[1] citation\n\n\t\\[a + b\\]\n\t\\]\n',
    '- item\n\n  \\[1] citation\n\n      \\[a + b\\]\n      \\(x + y\\)\n',
    '- item\n\n  \\[1] citation\n\n      \\]\n',
    '10. item\n\n    \\[1] citation\n\n        \\[a + b\\]\n',
    '10. item\n\n    \\[1] citation\n\n        \\]\n',
    'See[^1].\n\n[^1]: First para.\n\n    \\[1] citation\n\n        \\]\n',
  ]) {
    assert.equal(
      normalizeLatexDelimiters(unclosedBeforeCode),
      unclosedBeforeCode,
      `indented code was rewritten for:\n${unclosedBeforeCode}`,
    );
    const html = renderMarkdown(unclosedBeforeCode);
    assert.equal(html.includes('katex'), false, `unexpected katex for:\n${unclosedBeforeCode}\n${html}`);
    assert.match(html, /<pre\b[^>]*><code\b/, `expected indented code block for:\n${unclosedBeforeCode}\n${html}`);
    assert.ok(codeText(html).includes('\\]'), `expected verbatim \\] in code for:\n${unclosedBeforeCode}\n${html}`);
  }

  // Guard: an unclosed `\[` must NOT pair across a fenced code block inside a blockquote
  // (`> ``` `) or on a list marker line (`- ``` `, `1. ``` `, `> - ``` `), with or without
  // a blank line, nor leave the closing fence orphaned as an unclosed opener.
  for (const unclosedBeforeContainerFence of [
    '\\[1] citation\n\n> ```\n> \\[a + b\\]\n> \\]\n> ```\n\nAfter: \\(x + y\\)\n',
    '\\[1] citation\n> ```\n> \\]\n> ```\n\nAfter: \\(x + y\\)\n',
    '\\[1] citation\n\n- ```\n  \\[a + b\\]\n  \\]\n  ```\n\nAfter: \\(x + y\\)\n',
    '\\[1] citation\n- ```\n  \\]\n  ```\n\nAfter: \\(x + y\\)\n',
    '\\[1] citation\n\n1. ~~~\n   \\]\n   ~~~\n\nAfter: \\(x + y\\)\n',
    '\\[1] citation\n\n> - ```\n>   \\]\n>   ```\n\nAfter: \\(x + y\\)\n',
  ]) {
    const norm = normalizeLatexDelimiters(unclosedBeforeContainerFence);
    assert.equal(
      norm,
      unclosedBeforeContainerFence.replace('\\(x + y\\)', '$x + y$'),
      `container fence corrupted for:\n${unclosedBeforeContainerFence}`,
    );
    const html = renderMarkdown(unclosedBeforeContainerFence);
    assert.equal(html.includes('katex-error'), false, html);
    assert.match(html, /<pre\b[^>]*><code\b/, html);
    assert.match(html, /class="katex"/, `trailing math swallowed by broken fence:\n${html}`);
    assert.ok(codeText(html).includes('\\]'), html);
  }

  // Guard: unclosed `\[` + indented code (or blockquote/list fence) + later real multi-line `\[...\]`
  // + immediately following indented code block must preserve all code blocks and still render real math.
  const mixedUnclosedAndReal = [
    '\\[1] citation',
    '',
    '    \\[a + b\\]',
    '    \\]',
    '',
    '\\[',
    'x + y',
    '\\]',
    '    \\(after_math\\)',
    '',
  ].join('\n');
  assert.equal(
    normalizeLatexDelimiters(mixedUnclosedAndReal),
    [
      '\\[1] citation',
      '',
      '    \\[a + b\\]',
      '    \\]',
      '',
      '$$',
      'x + y',
      '$$',
      '    \\(after_math\\)',
      '',
    ].join('\n'),
  );
  const mixedHtml = renderMarkdown(mixedUnclosedAndReal);
  assert.equal(mixedHtml.includes('katex-error'), false, mixedHtml);
  assert.match(mixedHtml, /class="md-math-block"/);
  assert.equal((mixedHtml.match(/<pre\b[^>]*><code\b/g) || []).length, 2, mixedHtml);

  // Guard: unclosed `\[` before a single-line `\[a + b\]` (with/without blank line or in
  // 4-space continuation) or before `> quote\n> \]` does not swallow the later block.
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n\\[a + b\\]\n'),
    '\\[1] citation\n\n$$a + b$$\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\\[a + b\\]\n'),
    '\\[1] citation\n$$a + b$$\n',
  );
  assert.equal(
    normalizeLatexDelimiters('Para:\n    \\[1] citation\n    \\[a + b\\]\n'),
    'Para:\n    \\[1] citation\n    $$a + b$$\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n> quote\n> \\]\n'),
    '\\[1] citation\n\n> quote\n> \\]\n',
  );

  // Multi-line `\[...\]` immediately followed (no blank line) by indented code containing `\[` / `\]`.
  const multiThenIndentedCode = '\\[\na + b\n\\]\n    \\[after_math\\]\n    \\]\n';
  assert.equal(
    normalizeLatexDelimiters(multiThenIndentedCode),
    '$$\na + b\n$$\n    \\[after_math\\]\n    \\]\n',
  );
  const multiThenCodeHtml = renderMarkdown(multiThenIndentedCode);
  assert.equal(multiThenCodeHtml.includes('katex-error'), false, multiThenCodeHtml);
  assert.equal(codeText(multiThenCodeHtml).trimEnd(), '\\[after_math\\]\n\\]');

  // Guard: outdented/lazy-continuation `\[ ... \]` in lists or footnotes must NOT fall back to
  // block-level `$$` (which would swallow rest of doc to EOF or turn a trailing indented line into code).
  for (const outdentedInContainer of [
    '- item\n\n  \\[\na + b\n  \\]\n\nRest of doc!\n',
    '- item\n\n  \\[\n  a + b\nc + d \\]\n\nRest of doc!\n',
    'See[^1].\n\n[^1]: First.\n\n    \\[\na + b\n    \\]\n\nRest of doc!\n',
  ]) {
    assert.equal(normalizeLatexDelimiters(outdentedInContainer), outdentedInContainer);
    const html = renderMarkdown(outdentedInContainer);
    assert.equal(html.includes('katex-error'), false, html);
    assert.match(html, /<p data-source-line="\d+">Rest of doc!<\/p>/, html);
  }
  const outdentedBeforeIndented = '- item\n\n  \\[\n  a + b\n\\]\n      \\(code\\)\n';
  assert.equal(renderMarkdown(outdentedBeforeIndented).includes('<pre'), false);

  // Guard: `< blkIndent` multi-line `\[ ... \]` directly after a list item or footnote terminates
  // the container cleanly (matching `$$`), keeping a following indented code block verbatim and
  // supporting blank lines inside the math block.
  for (const afterListOrFn of [
    '- item\n\\[\na + b\n\\]\n    \\(code\\)\n',
    '1. one\n\\[\na + b\n\\]\n    \\(code\\)\n',
    'See[^1].\n\n[^1]: First\n\\[\na + b\n\\]\n    \\(code\\)\n',
    '- item\n \\[\n a + b\n \\]\n    \\(code\\)\n',
  ]) {
    const html = renderMarkdown(afterListOrFn);
    assert.equal(html.includes('katex-error'), false, html);
    assert.match(html, /class="md-math-block"/, html);
    assert.equal(codeText(html).trimEnd(), '\\(code\\)');
  }
  const afterListBlankMath = '- item\n\\[\na + b\n\nc + d\n\\]\n';
  const afterListBlankHtml = renderMarkdown(afterListBlankMath);
  assert.equal(afterListBlankHtml.includes('katex-error'), false, afterListBlankHtml);
  assert.match(afterListBlankHtml, /class="md-math-block"/);

  // Guard: legitimate multi-line `\[ ... \]` containing a blank line followed by 4-space / tab
  // indented LaTeX lines (without code delimiters) still renders as a single math block.
  for (const indentedBlankMath of [
    '\\[\n\\begin{aligned}\n    a &= 1 \\\\\n\n    b &= 2\n\\end{aligned}\n\\]\n',
    '\\[\n\n    a + b\n\n\\]\n',
    '\\[\na = 1\n\n\tb = 2\n\\]\n',
    '- item\n\n  \\[\n      a = 1\n\n      b = 2\n  \\]\n',
  ]) {
    const html = renderMarkdown(indentedBlankMath);
    assert.equal(html.includes('<pre'), false, `should not turn math into code:\n${html}`);
    assert.equal(html.includes('katex-error'), false, html);
    assert.match(html, /class="md-math-block"/, html);
  }

  // Guard: unclosed `\[` must NOT swallow blank-line-separated blockquotes, lists, HTML blocks,
  // `:::note` callouts, or footnote definitions.
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n> quote\n> a + b \\]\n'),
    '\\[1] citation\n\n> quote\n> a + b \\]\n',
  );
  const unclosedBeforeListMath = '\\[1] citation\n\n- item \\]\n\n    \\(real math\\)\n';
  assert.equal(
    normalizeLatexDelimiters(unclosedBeforeListMath),
    '\\[1] citation\n\n- item \\]\n\n    $real math$\n',
  );
  const unclosedBeforeListMathHtml = renderMarkdown(unclosedBeforeListMath);
  assert.equal(unclosedBeforeListMathHtml.includes('<pre'), false, unclosedBeforeListMathHtml);
  assert.match(unclosedBeforeListMathHtml, /class="katex"/);
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n- item\n  \\]\n'),
    '\\[1] citation\n\n- item\n  \\]\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n<!--\n\\]\n-->\n\nAfter\n'),
    '\\[1] citation\n\n<!--\n\\]\n-->\n\nAfter\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n<pre>\ncode\n\\]\n</pre>\n'),
    '\\[1] citation\n\n<pre>\ncode\n\\]\n</pre>\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n:::note\ntext\n\\]\n:::\n'),
    '\\[1] citation\n\n:::note\ntext\n\\]\n:::\n',
  );
  assert.equal(
    normalizeLatexDelimiters('\\[1] citation\n\n::::note\ntext\n\\]\n::::\n'),
    '\\[1] citation\n\n::::note\ntext\n\\]\n::::\n',
  );
  assert.equal(
    normalizeLatexDelimiters('See[^1].\n\n\\[1] citation\n\n[^1]: foo \\]\n'),
    'See[^1].\n\n\\[1] citation\n\n[^1]: foo \\]\n',
  );
  // Indented code block containing `$` between an unclosed `\[` and a later `\]` is preserved.
  const unclosedBeforeDollarCode = '\\[1] citation\n\n    const p = foo$n$bar;\n\nSome text \\]\n';
  assert.equal(normalizeLatexDelimiters(unclosedBeforeDollarCode), unclosedBeforeDollarCode);
  assert.equal(codeText(renderMarkdown(unclosedBeforeDollarCode)).trimEnd(), 'const p = foo$n$bar;');

  // Guard: `:::note` callout does not falsely trigger `inBlockquote`, so 4-space continuation
  // multi-line math containing a `>` inequality inside a callout still renders.
  const calloutIneqMath = ':::note\nFormula:\n    \\[\n    a + b\n    > c + d\n    \\]\n:::\n';
  const calloutIneqHtml = renderMarkdown(calloutIneqMath);
  assert.equal(calloutIneqHtml.includes('<pre'), false, calloutIneqHtml);
  assert.equal(calloutIneqHtml.includes('katex-error'), false, calloutIneqHtml);
  assert.match(calloutIneqHtml, /class="katex"/);

  // Guard: a lazy blockquote `    \[` must NOT close on a `> \]` line (which would emit
  // an empty `>` line and turn the closing `    $$` into a top-level indented code block),
  // both at top-level and inside nested containers (lists/footnotes at col >= 4).
  const bqCrossPrefix = '> quote\n    \\[\n    a + b\n>     \\]\n';
  assert.equal(normalizeLatexDelimiters(bqCrossPrefix), bqCrossPrefix);
  assert.equal(renderMarkdown(bqCrossPrefix).includes('<pre'), false);

  const nestedBqCrossPrefix = '10. item\n\n    > quote\n        \\[\n        a + b\n    > \\]\n\nAfter paragraph\n';
  assert.equal(normalizeLatexDelimiters(nestedBqCrossPrefix), nestedBqCrossPrefix);
  assert.equal(renderMarkdown(nestedBqCrossPrefix).includes('<pre'), false);

  // Legitimate LaTeX inequality `> c + d` inside a non-blockquote 4-space continuation still renders.
  const ineqParaCont = 'Formula:\n    \\[\n    a + b\n    > c + d\n    \\]\n';
  const ineqHtml = renderMarkdown(ineqParaCont);
  assert.equal(ineqHtml.includes('<pre'), false, ineqHtml);
  assert.equal(ineqHtml.includes('katex-error'), false, ineqHtml);
  assert.match(ineqHtml, /class="katex"/);

  // CRLF line endings stay consistent in direct normalizeLatexDelimiters calls.
  const crlfDoc = '    \\[code\\]\r\n    \\(x\\)\r\n\r\n\\[a + b\\]\r\n\r\n\\[\r\nc + d\r\n\\]\r\n';
  assert.equal(
    normalizeLatexDelimiters(crlfDoc),
    '    \\[code\\]\r\n    \\(x\\)\r\n\r\n$$a + b$$\r\n\r\n$$\r\nc + d\r\n$$\r\n',
  );

  // CRLF multi-line \[...\] with content on the opening (and closing) line.
  const crlfInlineOpen = '\\[ a + b\r\nc + d\r\n\\]\r\n';
  assert.equal(
    normalizeLatexDelimiters(crlfInlineOpen),
    '$$\r\na + b\r\nc + d\r\n$$\r\n',
  );
  const crlfInlineOpenIndented = '  \\[ a + b\r\n  c + d \\]\r\n';
  assert.equal(
    normalizeLatexDelimiters(crlfInlineOpenIndented),
    '  $$\r\n  a + b\r\n  c + d \r\n  $$\r\n',
  );
  const crlfInlineOpenNoEofNewline = '\\[ a + b\r\nc + d \\]';
  assert.equal(
    normalizeLatexDelimiters(crlfInlineOpenNoEofNewline),
    '$$\r\na + b\r\nc + d \r\n$$',
  );
  const crlfWhitespaceOpen = '\\[   \r\na + b\r\n\\]\r\n';
  assert.equal(
    normalizeLatexDelimiters(crlfWhitespaceOpen),
    '$$\r\na + b\r\n$$\r\n',
  );
  const crlfInlineOpenHtml = renderMarkdown(crlfInlineOpen);
  assert.equal(crlfInlineOpenHtml.includes('katex-error'), false, crlfInlineOpenHtml);
  assert.match(crlfInlineOpenHtml, /class="md-math-block"/);
  assert.match(crlfInlineOpenHtml, /class="katex"/);

  // Linear-time guard: thousands of unclosed `\[` lines (e.g. Pandoc escaped brackets)
  // must stay fast instead of degrading to O(N^2) in solomdBracketMathScan or inlineEnds.
  const manyUnclosed = '\\[1] citation\n\n'.repeat(2000);
  const t0 = performance.now();
  assert.equal(normalizeLatexDelimiters(manyUnclosed), manyUnclosed);
  assert.ok(performance.now() - t0 < 500, 'unclosed \\[ lines should run in linear time');

  const manyUnclosedBeforeCode = `${'\\[1] citation\n\n'.repeat(2000)}    \\]\n`;
  const t0b = performance.now();
  assert.equal(normalizeLatexDelimiters(manyUnclosedBeforeCode), manyUnclosedBeforeCode);
  assert.ok(performance.now() - t0b < 500, 'unclosed \\[ before indented \\] should run in linear time');

  const manyParaUnclosed = `Para:\n${'    \\[1] citation\n'.repeat(2000)}`;
  const t1 = performance.now();
  assert.equal(normalizeLatexDelimiters(manyParaUnclosed), manyParaUnclosed);
  assert.ok(performance.now() - t1 < 500, 'unclosed 4-space \\[ lines should run in linear time');
});

test('#537: non-language prose on the opening fence line is preserved as the first line of code', () => {
  const doc = '```{内容写在这里 预览就不显示任何内容}\n{第二行才能预览}\n```';
  const html = renderMarkdown(doc);
  const code = codeText(html);
  assert.ok(code.includes('{内容写在这里 预览就不显示任何内容}'), `missing line 1 in:\n${code}`);
  assert.ok(code.includes('{第二行才能预览}'), `missing line 2 in:\n${code}`);
  // Real language identifiers still act as info strings and do not leak into code body
  const jsDoc = '```javascript\nconst x = 1;\n```';
  const jsCode = codeText(renderMarkdown(jsDoc));
  assert.ok(!jsCode.includes('javascript'));
  assert.ok(jsCode.includes('const x = 1;'));
});

