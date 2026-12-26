import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clampIconSelection,
  cloneDefaultEmojiCategories,
  moveIconWithSelection,
  removeIconFromCategory,
} from './mindmap-emoji.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMP = join(HERE, '..', 'components');

describe('v5.7.2 — #970 Shared icon manager toolbar & continuous reorder selection', () => {
  it('moves the selected icon continuously while keeping selection attached to the moved icon', () => {
    const initial = [
      { ...cloneDefaultEmojiCategories()[0], id: 'custom', items: ['🅰️', '🅱️', '🅾️', '⭐'] },
    ];

    // Select index 1 (🅱️), move right twice in a row -> index 2 -> index 3
    let state = moveIconWithSelection(initial, 'custom', 1, 1);
    assert.equal(state.nextIndex, 2);
    assert.deepEqual(state.categories[0].items, ['🅰️', '🅾️', '🅱️', '⭐']);

    state = moveIconWithSelection(state.categories, 'custom', state.nextIndex, 1);
    assert.equal(state.nextIndex, 3);
    assert.deepEqual(state.categories[0].items, ['🅰️', '🅾️', '⭐', '🅱️']);

    // Moving past the right boundary is a no-op and preserves index 3
    state = moveIconWithSelection(state.categories, 'custom', state.nextIndex, 1);
    assert.equal(state.nextIndex, 3);
    assert.deepEqual(state.categories[0].items, ['🅰️', '🅾️', '⭐', '🅱️']);

    // Move left once -> index 2
    state = moveIconWithSelection(state.categories, 'custom', state.nextIndex, -1);
    assert.equal(state.nextIndex, 2);
    assert.deepEqual(state.categories[0].items, ['🅰️', '🅾️', '🅱️', '⭐']);
  });

  it('clamps selection index cleanly across deletions and empty categories', () => {
    assert.equal(clampIconSelection(0, 0), null);
    assert.equal(clampIconSelection(3, null), null);
    assert.equal(clampIconSelection(3, -1), null);
    assert.equal(clampIconSelection(3, 1), 1);
    assert.equal(clampIconSelection(3, 5), 2);

    const cats = [{ ...cloneDefaultEmojiCategories()[0], id: 'custom', items: ['🔥', '🎯', '🚀'] }];
    const afterDelLast = removeIconFromCategory(cats, 'custom', 2);
    assert.equal(clampIconSelection(afterDelLast[0].items.length, 2), 1);
    const afterDelAll = removeIconFromCategory(
      removeIconFromCategory(afterDelLast, 'custom', 1),
      'custom',
      0,
    );
    assert.equal(clampIconSelection(afterDelAll[0].items.length, 0), null);
  });

  it('removes per-chip operation buttons in favor of a single shared toolbar', () => {
    const panel = readFileSync(join(COMP, 'MindmapEmojiPanel.vue'), 'utf8');
    assert.doesNotMatch(panel, /mm-emgr__chip-ops/);
    assert.match(panel, /mm-emgr__ops-bar/);
    assert.match(panel, /data-emgr-action="move-left"/);
    assert.match(panel, /data-emgr-action="move-right"/);
    assert.match(panel, /data-emgr-action="delete"/);
    assert.match(panel, /moveIconWithSelection/);
  });
});

describe('v5.7.2 — #971 Secondary delete confirmation with Enter/Space & IME guard', () => {
  it('renders an in-modal alertdialog confirming deletion and supporting Enter/Space/Escape/Tab trap', () => {
    const panel = readFileSync(join(COMP, 'MindmapEmojiPanel.vue'), 'utf8');
    assert.match(panel, /role="alertdialog"/);
    assert.match(panel, /data-emgr-confirm="cancel"/);
    assert.match(panel, /data-emgr-confirm="ok"/);
    assert.match(panel, /e\.isComposing \|\| e\.keyCode === 229 \|\| e\.repeat/);
    assert.match(panel, /e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey/);
    assert.match(panel, /e\.key === 'Tab'/);
    assert.match(panel, /e\.key === 'Enter' \|\| e\.key === ' ' \|\| e\.code === 'Space'/);
    assert.match(panel, /confirmDialogRef\.value\.contains\(target\)/);
    assert.match(panel, /cancelDeleteSelectedIcon/);
    assert.match(panel, /confirmDeleteSelectedIcon/);
    assert.match(panel, /selectedIconValue\.value !== prevIcon/);
    // Escape inside confirmation closes only the confirmation dialog, not the manager modal
    const confirmStart = panel.indexOf('if (confirmDeleteOpen.value)');
    assert.ok(confirmStart >= 0, 'confirmDeleteOpen guard must exist');
    let depth = 0;
    let confirmEnd = confirmStart;
    for (let i = panel.indexOf('{', confirmStart); i < panel.length; i++) {
      if (panel[i] === '{') depth++;
      else if (panel[i] === '}') {
        depth--;
        if (depth === 0) {
          confirmEnd = i + 1;
          break;
        }
      }
    }
    const confirmBlock = panel.slice(confirmStart, confirmEnd);
    assert.match(confirmBlock, /cancelDeleteSelectedIcon\(\)/);
    assert.doesNotMatch(confirmBlock, /managerOpen\.value = false/);
  });
});

describe('v5.7.2 — #972 OpenAPI publisher connection test button', () => {
  it('adds supportsConnectionTest to PluginPublisherSpec and wires safe read-only test mode in PluginsV2Section', () => {
    const lib = readFileSync(join(HERE, 'plugin-v2.ts'), 'utf8');
    assert.match(lib, /supportsConnectionTest\?:\s*boolean;/);

    const vue = readFileSync(join(COMP, 'PluginsV2Section.vue'), 'utf8');
    assert.match(vue, /p\.transport === 'openapi' && p\.supportsConnectionTest === true/);
    assert.match(vue, /data-testid="plugin-test-btn"/);
    assert.match(vue, /mode:\s*'test'/);
    assert.match(vue, /allowedAssetPaths:\s*new Set<string>\(\)/);
    assert.match(vue, /Asset reads are disabled during connection tests/);
    assert.match(vue, /activeTestController/);
    assert.match(vue, /signal:\s*controller\.signal/);
    assert.match(vue, /if \(testingPluginId\.value === pluginId\)/);
    assert.match(vue, /testSeqById/);
    assert.match(vue, /pv2-test-result--ok/);
    assert.match(vue, /pv2-test-result--err/);

    const host = readFileSync(join(HERE, '../../src-tauri/src/plugin_host.rs'), 'utf8');
    assert.match(host, /let body = scrub\(String::from_utf8_lossy\(&bytes\)\.into_owned\(\)\);/);
  });
});

describe('v5.7.2 — #973 Windows sidebar collapse row & aligned section headers', () => {
  it('folds the Windows/Linux collapse toggle onto the search row while keeping macOS inset and phone touch height', () => {
    const sb = readFileSync(join(COMP, 'Sidebar.vue'), 'utf8');
    assert.match(sb, /v-else-if="props\.macInset"/);
    assert.match(sb, /sb__search-wrap--win/);
    assert.match(sb, /sb__collapse-inline/);
    assert.doesNotMatch(sb, /sb__inset--win/);
    assert.match(sb, /\.sb--phone \.sb__virtual-head\s*\{[\s\S]*?height:\s*auto;[\s\S]*?min-height:\s*44px;/);
  });

  it('aligns Virtual Workspace and Folders section headings to 16px left offset and uniform UI font size', () => {
    const sb = readFileSync(join(COMP, 'Sidebar.vue'), 'utf8');
    assert.match(sb, /\.sb__virtual\s*\{[\s\S]*?position:\s*sticky;[\s\S]*?left:\s*0;[\s\S]*?padding:\s*0 var\(--sp-2\);/);
    assert.match(sb, /\.sb__virtual-head\s*\{[\s\S]*?height:\s*28px;[\s\S]*?padding:\s*0 2px 0 8px;/);
    assert.match(sb, /\.sb__section-label\s*\{[\s\S]*?font-size:\s*var\(--ui-font-size,\s*13px\);/);

    const ft = readFileSync(join(COMP, 'FileTree.vue'), 'utf8');
    assert.match(ft, /\.ftree__section\s*\{[\s\S]*?height:\s*28px;[\s\S]*?margin:\s*var\(--sp-1\) var\(--sp-2\) 2px;/);
    assert.match(ft, /\.ftree__ws\s*\{[\s\S]*?height:\s*28px;[\s\S]*?padding:\s*0 8px;/);
    assert.match(ft, /\.ftree__section-label\s*\{[\s\S]*?font-size:\s*var\(--ui-font-size,\s*13px\);/);
  });
});
