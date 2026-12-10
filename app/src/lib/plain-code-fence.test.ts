import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseClosedCodeFence,
  rebuildCodeFenceBody,
  rebuildCodeFenceLang,
  renderPlainCodeMirror,
  resolvePlainCodeHljsLang,
} from './plain-code-fence.ts';
import { createHljs } from './hljs-setup.ts';
import { splitPlainMarkdownBlocks } from './plain-blocks.ts';
import { computeAutoCloseFence } from './fence-languages.ts';

test('parseClosedCodeFence parses closed SQL/JS/untagged fenced code blocks', () => {
  const sql = parseClosedCodeFence('```sql\nselect * from a;\n```');
  assert.ok(sql);
  assert.equal(sql.lang, 'sql');
  assert.equal(sql.body, 'select * from a;');
  assert.equal(sql.bodyStart, 7);
  assert.equal(sql.bodyEnd, 23);
  assert.equal(sql.openLine, '```sql');
  assert.equal(sql.closeLine, '```');

  const emptyBody = parseClosedCodeFence('```sql\n\n```');
  assert.ok(emptyBody);
  assert.equal(emptyBody.lang, 'sql');
  assert.equal(emptyBody.body, '');
  assert.equal(emptyBody.bodyStart, 7);

  const compact = parseClosedCodeFence('```python\n```');
  assert.ok(compact);
  assert.equal(compact.lang, 'python');
  assert.equal(compact.body, '');
  assert.equal(compact.compactTwoLine, true);

  const tilde = parseClosedCodeFence('~~~ts\nconst x = 1;\n~~~');
  assert.ok(tilde);
  assert.equal(tilde.lang, 'ts');
  assert.equal(tilde.body, 'const x = 1;');
});

test('parseClosedCodeFence returns null for unclosed fences and diagram fences', () => {
  assert.equal(parseClosedCodeFence('```sql'), null);
  assert.equal(parseClosedCodeFence('```sql\nselect 1;'), null);
  assert.equal(parseClosedCodeFence('```mermaid\ngraph TD;\n```'), null);
  assert.equal(parseClosedCodeFence('```plantuml\n@startuml\n@enduml\n```'), null);
  assert.equal(parseClosedCodeFence('```tldraw\n{}\n```'), null);
  assert.equal(parseClosedCodeFence('plain paragraph'), null);
  // Mismatched fence chars or shorter closing fence are not closed fences.
  assert.equal(parseClosedCodeFence('````sql\nselect 1;\n```'), null);
  assert.equal(parseClosedCodeFence('```sql\nselect 1;\n~~~'), null);
});

test('rebuildCodeFenceBody and rebuildCodeFenceLang preserve fence markers cleanly', () => {
  const parsed = parseClosedCodeFence('```sql\nselect 1;\n```');
  assert.ok(parsed);
  assert.equal(
    rebuildCodeFenceBody(parsed, 'select * from users\nwhere id = 1;'),
    '```sql\nselect * from users\nwhere id = 1;\n```',
  );
  assert.equal(
    rebuildCodeFenceLang(parsed, 'python'),
    '```python\nselect 1;\n```',
  );
  // Strips stray backticks/newlines from backtick fence language tags.
  assert.equal(
    rebuildCodeFenceLang(parsed, 'js`\nfoo'),
    '```jsfoo\nselect 1;\n```',
  );
});

test('renderPlainCodeMirror highlights SQL and JS live using highlight.js', () => {
  const hljs = createHljs();
  const sqlHtml = renderPlainCodeMirror('select * from a where id = 1;', 'SQL', hljs);
  assert.match(sqlHtml, /hljs-keyword[^>]*>select<\/span>/i);
  assert.match(sqlHtml, /hljs-keyword[^>]*>from<\/span>/i);
  assert.match(sqlHtml, /hljs-number[^>]*>1<\/span>/);

  // Trailing newline adds an extra newline so <pre> height matches <textarea>.
  const trailing = renderPlainCodeMirror('const x = 1;\n', 'ts', hljs);
  assert.ok(trailing.endsWith('\n\n'));
  assert.match(trailing, /hljs-keyword/);

  // Empty body emits a single newline so empty block keeps one full line height.
  assert.equal(renderPlainCodeMirror('', 'sql', hljs), '\n');

  // Escapes HTML safely when hljs is not yet loaded or language is empty.
  const escaped = renderPlainCodeMirror('if (a < b && c > d) {}', '', hljs);
  assert.equal(escaped, 'if (a &lt; b &amp;&amp; c &gt; d) {}');

  // Alias resolution.
  assert.equal(resolvePlainCodeHljsLang('MYSQL'), 'sql');
  assert.equal(resolvePlainCodeHljsLang('py title="demo.py"'), 'python');
  assert.equal(resolvePlainCodeHljsLang('sh'), 'bash');
});

test('#774 splitPlainMarkdownBlocks does not treat a tagged opener like ```SQL as a closing fence', () => {
  const doc = '```sql\n# Heading\n```SQL\nselect 1;\n```';
  const blocks = splitPlainMarkdownBlocks(doc);
  // The unclosed ```sql must NOT close on ```SQL (which carries an info string);
  // it only closes on the real bare ``` closing fence at the end.
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, doc);
});

test('#774 computeAutoCloseFence still auto-closes ```sql above an existing untagged code block', () => {
  const doc = '```sql\n\n```\nhello\n```';
  const res = computeAutoCloseFence(doc, 6);
  assert.ok(res, 'should auto-close ```sql even when a balanced untagged ``` block follows below');
  assert.equal(res.insert, '\n\n```');
  assert.equal(res.caretDelta, 1);

  // Already-closed block followed by another block must NOT double-close.
  const alreadyClosed = '```sql\nselect 1;\n```\n\n```js\nconst x = 1;\n```';
  assert.equal(computeAutoCloseFence(alreadyClosed, 6), null);
});
