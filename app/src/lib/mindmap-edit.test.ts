import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMarkmapChild,
  addMarkmapSibling,
  cleanMarkmapLabel,
  findMarkmapFences,
  getMarkmapNode,
  markmapPathKey,
  moveMarkmapSibling,
  navigateMarkmapSelection,
  parseMarkmapTree,
  removeMarkmapNode,
  replaceMarkmapFence,
  serializeMarkmapTree,
  updateMarkmapLabel,
} from './mindmap-edit.ts';
import { layoutMarkmapTree, renderMarkmapSvg } from './markmap-render.ts';

const SAMPLE = [
  '# Project',
  '- Design',
  '  - Wireframes',
  '  - Colors',
  '- Build',
  '  - API',
  '- Ship',
].join('\n');

test('#887: serializeMarkmapTree round-trips through parseMarkmapTree', () => {
  const tree = parseMarkmapTree(SAMPLE);
  const md = serializeMarkmapTree(tree);
  assert.equal(md.replace(/\s+/g, ' '), '# Project - Design - Wireframes - Colors - Build - API - Ship');
  const again = parseMarkmapTree(md);
  assert.deepEqual(again, tree);
});

test('#887: serializeMarkmapTree falls back for blank labels and cleans whitespace', () => {
  const md = serializeMarkmapTree({
    label: '  ',
    children: [{ label: ' A \n B ', children: [{ label: '', children: [] }] }],
  });
  assert.equal(md, '# Untitled\n- A B\n  - Untitled');
  assert.equal(cleanMarkmapLabel(42), '');
  assert.equal(cleanMarkmapLabel('  x   y  '), 'x y');
});

test('#887: updateMarkmapLabel is immutable and ignores empty/no-op edits', () => {
  const tree = parseMarkmapTree(SAMPLE);
  assert.equal(updateMarkmapLabel(tree, [0], '   '), tree);
  assert.equal(updateMarkmapLabel(tree, [0], 'Design'), tree);
  assert.equal(updateMarkmapLabel(tree, [9], 'Ghost'), tree);
  const next = updateMarkmapLabel(tree, [0, 1], '  Palette ');
  assert.notEqual(next, tree);
  assert.equal(next.children[0].children[1].label, 'Palette');
  assert.equal(tree.children[0].children[1].label, 'Colors');
});

test('#887: addMarkmapChild appends a child and returns its path', () => {
  const tree = parseMarkmapTree(SAMPLE);
  const res = addMarkmapChild(tree, [1], 'Tests');
  assert.deepEqual(res.path, [1, 1]);
  assert.equal(getMarkmapNode(res.tree, res.path)?.label, 'Tests');
  assert.equal(getMarkmapNode(tree, [1])?.children.length, 1);
  const blank = addMarkmapChild(tree, [], '   ');
  assert.equal(getMarkmapNode(blank.tree, blank.path)?.label, 'Topic');
});

test('#887: addMarkmapSibling inserts after the node, refuses the root', () => {
  const tree = parseMarkmapTree(SAMPLE);
  assert.equal(addMarkmapSibling(tree, [], 'Nope'), null);
  const res = addMarkmapSibling(tree, [0], 'Research');
  assert.ok(res);
  assert.deepEqual(res.path, [1]);
  assert.deepEqual(
    res.tree.children.map((c) => c.label),
    ['Design', 'Research', 'Build', 'Ship'],
  );
  assert.deepEqual(getMarkmapNode(res.tree, [1])?.children, []);
});

test('#887: removeMarkmapNode deletes subtree and selects a neighbour', () => {
  const tree = parseMarkmapTree(SAMPLE);
  assert.equal(removeMarkmapNode(tree, []), null);
  const res = removeMarkmapNode(tree, [0]);
  assert.ok(res);
  assert.deepEqual(res.nextPath, [0]);
  assert.deepEqual(
    res.tree.children.map((c) => c.label),
    ['Build', 'Ship'],
  );
  const last = removeMarkmapNode(tree, [2]);
  assert.ok(last);
  assert.deepEqual(last.nextPath, [1]);
  const only = removeMarkmapNode(parseMarkmapTree('# R\n- A'), [0]);
  assert.ok(only);
  assert.deepEqual(only.nextPath, []);
});

test('#887: moveMarkmapSibling reorders within siblings only', () => {
  const tree = parseMarkmapTree(SAMPLE);
  assert.equal(moveMarkmapSibling(tree, [], 1), null);
  assert.equal(moveMarkmapSibling(tree, [0], -1), null);
  const moved = moveMarkmapSibling(tree, [0], 1);
  assert.ok(moved);
  assert.deepEqual(moved.path, [1]);
  assert.deepEqual(
    moved.tree.children.map((c) => c.label),
    ['Build', 'Design', 'Ship'],
  );
  const back = moveMarkmapSibling(moved.tree, [1], -1);
  assert.ok(back);
  assert.deepEqual(
    back.tree.children.map((c) => c.label),
    ['Design', 'Build', 'Ship'],
  );
});

test('#887: navigateMarkmapSelection walks parent/child/siblings', () => {
  const tree = parseMarkmapTree(SAMPLE);
  assert.deepEqual(navigateMarkmapSelection(tree, [], 'right'), [0]);
  assert.deepEqual(navigateMarkmapSelection(tree, [], 'down'), [0]);
  assert.deepEqual(navigateMarkmapSelection(tree, [0], 'down'), [1]);
  assert.deepEqual(navigateMarkmapSelection(tree, [2], 'down'), [2]);
  assert.deepEqual(navigateMarkmapSelection(tree, [0], 'up'), [0]);
  assert.deepEqual(navigateMarkmapSelection(tree, [1], 'up'), [0]);
  assert.deepEqual(navigateMarkmapSelection(tree, [1], 'right'), [1, 0]);
  assert.deepEqual(navigateMarkmapSelection(tree, [1, 0], 'left'), [1]);
  assert.deepEqual(navigateMarkmapSelection(tree, [2], 'right'), [2]);
  assert.deepEqual(navigateMarkmapSelection(tree, [], 'left'), []);
  assert.equal(markmapPathKey([1, 0, 2]), '1.0.2');
});

test('#887: findMarkmapFences locates markmap/mm/tilde fences and skips unclosed ones', () => {
  const doc = [
    '# Title',
    '',
    '```markmap',
    '# Root',
    '- A',
    '- B',
    '```',
    '',
    'middle',
    '',
    '~~~mm',
    '# Second',
    '~~~',
    '',
    '```markmap',
    '# unclosed',
  ].join('\n');
  const fences = findMarkmapFences(doc);
  assert.equal(fences.length, 2);
  assert.equal(fences[0].index, 0);
  assert.equal(fences[0].body, '# Root\n- A\n- B');
  assert.equal(doc.slice(fences[0].bodyFrom, fences[0].bodyTo), '# Root\n- A\n- B');
  assert.equal(fences[1].index, 1);
  assert.equal(fences[1].body, '# Second');
  assert.equal(doc.slice(fences[1].bodyFrom, fences[1].bodyTo), '# Second');
});

test('#887: findMarkmapFences handles empty and CRLF bodies', () => {
  const empty = '```markmap\n```\n';
  const ef = findMarkmapFences(empty);
  assert.equal(ef.length, 1);
  assert.equal(ef[0].body, '');
  assert.equal(ef[0].bodyFrom, ef[0].bodyTo);

  const crlf = 'intro\r\n```markmap\r\n# Root\r\n- A\r\n```\r\ntail';
  const cf = findMarkmapFences(crlf);
  assert.equal(cf.length, 1);
  assert.equal(cf[0].body, '# Root\n- A');
});

test('#887: replaceMarkmapFence rewrites only the matched fence body', () => {
  const doc = [
    'before',
    '```markmap',
    '# Root',
    '- A',
    '```',
    'between',
    '```mm',
    '# Other',
    '```',
    'after',
  ].join('\n');
  const replaced = replaceMarkmapFence(doc, {
    fenceIndex: 1,
    expectedBody: '# Other',
    nextBody: '# Other\n- New\n\n',
  });
  assert.ok(replaced);
  assert.ok(replaced.includes('```mm\n# Other\n- New\n```\nafter'));
  assert.ok(replaced.includes('```markmap\n# Root\n- A\n```'));

  const byBody = replaceMarkmapFence(doc, {
    fenceIndex: 0,
    expectedBody: '# Other',
    nextBody: '# Changed',
  });
  assert.ok(byBody);
  assert.ok(byBody.includes('```mm\n# Changed\n```'));

  assert.equal(
    replaceMarkmapFence(doc, { fenceIndex: 1, expectedBody: '# Missing', nextBody: 'x' }),
    null,
  );
  assert.equal(replaceMarkmapFence(doc, { fenceIndex: 9, nextBody: 'x' }), null);
  assert.equal(replaceMarkmapFence('plain text', { nextBody: 'x' }), null);
});

test('#887: layoutMarkmapTree exposes node boxes and canvas bounds for the editor', () => {
  const tree = parseMarkmapTree(SAMPLE);
  const layout = layoutMarkmapTree(tree);
  assert.ok(layout.width > 0);
  assert.ok(layout.height > 0);
  assert.equal(layout.root.label, 'Project');
  assert.equal(layout.root.depth, 0);
  assert.equal(layout.root.children.length, 3);
  const designs = layout.root.children[0];
  assert.equal(designs.children.length, 2);
  // Children are laid out to the right of their parent.
  assert.ok(designs.x > layout.root.x);

  const flattened: Array<{ x: number; y: number; width: number; height: number }> = [];
  const walk = (n: typeof layout.root) => {
    flattened.push(n);
    n.children.forEach(walk);
  };
  walk(layout.root);
  for (const n of flattened) {
    assert.ok(n.x >= 0 && n.y >= 0);
    assert.ok(n.x + n.width <= layout.width + 0.001);
    assert.ok(n.y + n.height <= layout.height + 0.001);
    assert.ok(n.width > 0 && n.height > 0);
  }

  const svg = renderMarkmapSvg(SAMPLE);
  assert.ok(svg.includes(`viewBox="0 0 ${layout.width} ${layout.height}"`) || svg.includes(`width="${layout.width}"`));
});
