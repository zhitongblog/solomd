import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertLineBlockType, detectLineBlockInfo } from './block-switcher.ts';

test('#851: detectLineBlockInfo identifies headings, lists, callouts, paragraphs and skips code fence interiors', () => {
  const doc = [
    '---',
    'title: Demo',
    '---',
    '# Heading One',
    '### Heading Three',
    'Plain paragraph',
    '- [x] Done task',
    '> [!TIP]',
    '> Tip body',
    '```ts',
    '# Not a heading inside fence',
    '```',
  ].join('\n');

  assert.equal(detectLineBlockInfo(doc, 1), null);
  assert.equal(detectLineBlockInfo(doc, 2), null);
  assert.equal(detectLineBlockInfo(doc, 4)?.badge, 'H1');
  assert.equal(detectLineBlockInfo(doc, 5)?.badge, 'H3');
  assert.equal(detectLineBlockInfo(doc, 6)?.badge, '¶');
  assert.equal(detectLineBlockInfo(doc, 7)?.kind, 'todo');
  assert.equal(detectLineBlockInfo(doc, 8)?.kind, 'callout_tip');
  assert.equal(detectLineBlockInfo(doc, 9)?.kind, 'quote');
  assert.equal(detectLineBlockInfo(doc, 10)?.kind, 'code');
  assert.equal(detectLineBlockInfo(doc, 11), null);
});

test('#851: convertLineBlockType converts cleanly between headings, paragraph, lists, and callouts', () => {
  const doc = '## Section Title\n- [ ] Write tests';

  const toH4 = convertLineBlockType(doc, 1, 'h4')!;
  assert.equal(doc.slice(0, toH4.from) + toH4.insert + doc.slice(toH4.to), '#### Section Title\n- [ ] Write tests');

  const toPara = convertLineBlockType(doc, 1, 'paragraph')!;
  assert.equal(doc.slice(0, toPara.from) + toPara.insert + doc.slice(toPara.to), 'Section Title\n- [ ] Write tests');

  const taskToBullet = convertLineBlockType(doc, 2, 'bullet')!;
  assert.equal(
    doc.slice(0, taskToBullet.from) + taskToBullet.insert + doc.slice(taskToBullet.to),
    '## Section Title\n- Write tests',
  );

  const toCallout = convertLineBlockType('Important reminder', 1, 'callout_tip')!;
  assert.equal(toCallout.insert, '> [!TIP]\n> Important reminder');
});
