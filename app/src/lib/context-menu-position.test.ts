import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampContextMenuPosition } from './context-menu-position.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '..');

test('#738: keeps context menu at cursor when it fits inside the viewport', () => {
  const pos = clampContextMenuPosition(200, 150, 180, 260, 1440, 900);
  assert.deepEqual(pos, { x: 200, y: 150 });
});

test('#738: flips leftward when right-clicking on the right sidebar rail', () => {
  // Window width 1280, user right-clicks at x=1260 (right sidebar), menu is 180x320.
  const pos = clampContextMenuPosition(1260, 200, 180, 320, 1280, 800);
  assert.equal(pos.x, 1080); // 1260 - 180 = 1080, fully inside [8, 1092]
  assert.equal(pos.y, 200);
  assert.ok(pos.x + 180 <= 1280 - 8);
});

test('#738: flips upward and leftward when right-clicking near bottom-right corner', () => {
  const pos = clampContextMenuPosition(1270, 780, 190, 300, 1280, 800);
  assert.equal(pos.x, 1080); // 1270 - 190 = 1080
  assert.equal(pos.y, 480); // 780 - 300 = 480
  assert.ok(pos.x >= 8 && pos.x + 190 <= 1280 - 8);
  assert.ok(pos.y >= 8 && pos.y + 300 <= 800 - 8);
});

test('#738: clamps to margin when menu is taller or wider than space on either side', () => {
  const pos = clampContextMenuPosition(100, 100, 200, 400, 240, 420);
  assert.deepEqual(pos, { x: 8, y: 8 });
});

test('#738 & #760: right sidebar and panel context menus use clampContextMenuPosition, and FileTree normalizes order.json keys', () => {
  for (const rel of [
    'App.vue',
    'components/SnippetsPanel.vue',
    'components/PaneTabBar.vue',
    'components/TabBar.vue',
    'components/ViewsPanel.vue',
    'components/PomodoroPill.vue',
  ]) {
    const src = fs.readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.match(src, /clampContextMenuPosition/, `${rel} should clamp context menu coordinates to viewport`);
  }
  const treeSrc = fs.readFileSync(path.join(srcRoot, 'components/FileTree.vue'), 'utf8');
  assert.match(treeSrc, /k\.replace\(\/\\\\\/g,\s*'\/'\)/, 'FileTree should normalize nested order.json folder keys');
});
