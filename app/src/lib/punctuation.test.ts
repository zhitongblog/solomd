import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPunctuation } from './punctuation.ts';

test('punctuation: zh target converts common ASCII punctuation', () => {
  assert.equal(
    convertPunctuation('Hello, world! How are you? (fine): yes; ok.', 'zh'),
    'Hello， world！ How are you？ （fine）： yes； ok。',
  );
  assert.equal(convertPunctuation('"quoted" and \'single\'', 'zh'), '“quoted” and ‘single’');
  assert.equal(convertPunctuation('list [a] (b)', 'zh'), 'list 【a】 （b）');
});

test('punctuation: en target converts full-width punctuation', () => {
  assert.equal(
    convertPunctuation('你好，世界！这是（测试）：“引号”；结束。', 'en'),
    '你好,世界!这是(测试):"引号";结束.',
  );
  assert.equal(convertPunctuation('甲、乙【丙】‘单’', 'en'), '甲,乙[丙]\'单\'');
});

test('punctuation: decimal numbers, times, ordered lists and file names stay intact', () => {
  assert.equal(convertPunctuation('Version 3.14, ratio 1,000 at 12:30', 'zh'), 'Version 3.14， ratio 1,000 at 12:30');
  assert.equal(convertPunctuation('1. first item\n2. second item', 'zh'), '1. first item\n2. second item');
  assert.equal(convertPunctuation('See foo.md and a.b.com today.', 'zh'), 'See foo.md and a.b.com today。');
});

test('punctuation: code fences, inline code, math and front matter are preserved', () => {
  const src = [
    '---',
    'title: "demo: test"',
    '---',
    'Text, with `a, b; c` and $x = 1, y = 2$ here.',
    '```js',
    'const a = { x: 1, y: "z" };',
    '```',
    'End.',
  ].join('\n');
  const out = convertPunctuation(src, 'zh');
  assert.ok(out.includes('title: "demo: test"'));
  assert.ok(out.includes('`a, b; c`'));
  assert.ok(out.includes('$x = 1, y = 2$'));
  assert.ok(out.includes('const a = { x: 1, y: "z" };'));
  assert.ok(out.includes('Text， with `a, b; c` and $x = 1, y = 2$ here。'));
  assert.ok(out.endsWith('End。'));
});

test('punctuation: markdown links, urls, html tags, checkboxes and tables are preserved', () => {
  const src = [
    '- [ ] task, item',
    'Visit https://example.com/a?b=1&c=2, ok.',
    'See [Docs, guide](https://example.com/x?a=1&b=2) and <a href="x,y">tag</a>.',
    '| a | b |',
    '| :--- | ---: |',
    '| 1,2 | ok? |',
  ].join('\n');
  const out = convertPunctuation(src, 'zh');
  assert.ok(out.includes('- [ ] task， item'));
  assert.ok(out.includes('https://example.com/a?b=1&c=2'));
  assert.ok(out.includes('[Docs, guide](https://example.com/x?a=1&b=2)'));
  assert.ok(out.includes('<a href="x,y">tag</a>'));
  assert.ok(out.includes('| :--- | ---: |'));
  assert.ok(out.includes('| 1,2 | ok？ |'));
});

test('punctuation: apostrophes in English contractions are not turned into curly quotes', () => {
  assert.equal(convertPunctuation("don't stop", 'zh'), "don't stop");
  assert.equal(convertPunctuation("it's 'quoted'", 'zh'), "it's ‘quoted’");
});

test('punctuation: empty input and idempotence', () => {
  assert.equal(convertPunctuation('', 'zh'), '');
  const once = convertPunctuation('Hello, world! (ok)', 'zh');
  assert.equal(convertPunctuation(once, 'zh'), once);
  const en = convertPunctuation('你好，世界！（好的）', 'en');
  assert.equal(convertPunctuation(en, 'en'), en);
});
