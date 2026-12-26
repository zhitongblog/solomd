import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SYNTHETIC_PAIRED_ARROW_LEFT_WINDOW_MS,
  shouldSwallowSyntheticPairedArrowLeft,
} from './cm-ime-guard';
import { hasSpellableLetters, wordAt } from './spell-suggest';
import {
  CODE_FONT_PRESETS,
  extractConcreteFontFamilies,
  formatFontOptionLabel,
} from './font-availability';
import {
  collectCollapsedIdsForLevel,
  formatFoldLevelLabel,
} from './mindmap-toolbar';
import { layoutMarkmapTree } from './markmap-render';
import {
  markmapPathKey,
  navigateMarkmapSelection,
  parseMarkmapTree,
} from './mindmap-edit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

describe('v5.6.9 — #961 Windows IME auto-paired quote synthetic ArrowLeft guard', () => {
  it('swallows unmodified ArrowLeft within 120ms when caret is inside just-inserted quote pair', () => {
    const snap = { pos: 6, at: 1000 };
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft('ArrowLeft', false, true, 6, snap, 1020),
      true,
    );
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft(
        'ArrowLeft',
        false,
        true,
        6,
        snap,
        1000 + SYNTHETIC_PAIRED_ARROW_LEFT_WINDOW_MS,
      ),
      true,
    );
    // Past the 120ms IME window -> normal user navigation passes through
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft(
        'ArrowLeft',
        false,
        true,
        6,
        snap,
        1000 + SYNTHETIC_PAIRED_ARROW_LEFT_WINDOW_MS + 1,
      ),
      false,
    );
    // Modified ArrowLeft (Shift+Left) or different key / position passes through
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft('ArrowLeft', true, true, 6, snap, 1010),
      false,
    );
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft('ArrowRight', false, true, 6, snap, 1010),
      false,
    );
    assert.equal(
      shouldSwallowSyntheticPairedArrowLeft('ArrowLeft', false, true, 7, snap, 1010),
      false,
    );
  });
});

describe('v5.6.9 — #958 Unicode / Cyrillic spellcheck word extraction', () => {
  it('wordAt extracts Russian Cyrillic and CJK-adjacent Latin/Cyrillic words while skipping pure CJK', () => {
    const line = 'Привет карова и Москва 中文 test-word';
    const ruWord = wordAt(line, 9);
    assert.ok(ruWord);
    assert.equal(ruWord.word, 'карова');
    assert.equal(line.slice(ruWord.from, ruWord.to), 'карова');

    const cjkIdx = line.indexOf('中文');
    assert.equal(wordAt(line, cjkIdx), null);

    const enIdx = line.indexOf('test-word') + 2;
    assert.equal(wordAt(line, enIdx)?.word, 'test-word');

    // CJK-adjacent without spaces: must still extract Latin & Cyrillic tokens cleanly
    const adjacent = '使用teh工具和中文карова测试';
    assert.equal(wordAt(adjacent, adjacent.indexOf('teh') + 1)?.word, 'teh');
    assert.equal(wordAt(adjacent, adjacent.indexOf('карова') + 2)?.word, 'карова');

    // Pure-CJK line skips Rust IPC completely; Cyrillic & Latin lines pass pre-filter
    assert.equal(hasSpellableLetters('这是一段纯中文测试文本，没有英文或俄文。'), false);
    assert.equal(hasSpellableLetters('中文 карова'), true);
    assert.equal(hasSpellableLetters('使用teh工具'), true);
  });

  it('cm-spellcheck pre-filter uses shared hasSpellableLetters helper', () => {
    const src = readSrc('lib/cm-spellcheck.ts');
    assert.ok(src.includes('hasSpellableLetters(text)'));
    assert.ok(!src.includes('!/[A-Za-z]/.test(text)'));
  });
});

describe('v5.6.9 — #960 NoteEmbedWidget drag-selection & #957 table inline code', () => {
  it('shields NoteEmbedWidget native drag selection & copy from collapsing back to ![[...]]', () => {
    const blocks = readSrc('lib/cm-live-blocks.ts');
    const stableClick = readSrc('lib/cm-stable-click.ts');
    const preserveFocus = readSrc('lib/cm-preserve-focus.ts');

    assert.ok(blocks.includes('noteEmbedSelectionShield'));
    assert.ok(blocks.includes('noteEmbedCopyGuard'));
    assert.ok(blocks.includes('embedEditSourceAnnotation'));
    assert.ok(blocks.includes("body.style.userSelect = 'text'"));
    assert.ok(stableClick.includes('.cm-live-block--note-embed'));
    assert.ok(preserveFocus.includes('.cm-live-block--note-embed'));
  });

  it('styles inline code inside rendered live tables, note embeds, and HTML blocks', () => {
    const blocks = readSrc('lib/cm-live-blocks.ts');
    assert.ok(
      blocks.includes(
        '.cm-live-block--table :not(pre) > code, .cm-live-block--note-embed :not(pre) > code, .cm-live-block--html :not(pre) > code',
      ),
    );
    assert.ok(blocks.includes("color: 'var(--md-code, var(--text))'"));
    assert.ok(blocks.includes("background: 'var(--md-code-bg, var(--bg-elev))'"));
  });
});

describe('v5.6.9 — #956 Font installation labels & code-font preset dropdown', () => {
  it('extracts concrete font families, formats missing labels, and exposes code font presets', () => {
    assert.deepEqual(
      extractConcreteFontFamilies('"Songti SC", "SimSun", serif'),
      ['Songti SC', 'SimSun'],
    );
    assert.deepEqual(
      extractConcreteFontFamilies('-apple-system, system-ui, sans-serif'),
      [],
    );
    assert.equal(formatFontOptionLabel('LXGW WenKai', true, true), 'LXGW WenKai');
    assert.equal(formatFontOptionLabel('LXGW WenKai', false, true), 'LXGW WenKai（未安装）');
    assert.equal(formatFontOptionLabel('LXGW WenKai', false, false), 'LXGW WenKai (Not installed)');
    assert.ok(CODE_FONT_PRESETS.some((p) => p.label.includes('JetBrains Mono')));
    assert.ok(CODE_FONT_PRESETS.some((p) => p.label.includes('Consolas')));

    const settingsPanel = readSrc('components/SettingsPanel.vue');
    assert.ok(settingsPanel.includes('codeFontSelectValue'));
    assert.ok(settingsPanel.includes('codeFontFamilies'));
  });
});

describe('v5.6.9 — #945/#946/#950/#951/#952/#953 Unified Mindmap UX', () => {
  it('collectCollapsedIdsForLevel folds any tree to exact depth 1..5 or expands all (null)', () => {
    const md = [
      '# Root',
      '## L1-A',
      '### L2-A',
      '#### L3-A',
      '##### L4-A',
      '## L1-B',
    ].join('\n');
    const root = parseMarkmapTree(md);

    const lvl1 = collectCollapsedIdsForLevel(root, 1, (_n, p) => markmapPathKey(p));
    assert.deepEqual([...lvl1], ['0']); // L1-A has children; L1-B is a leaf so not folded

    const lvl2 = collectCollapsedIdsForLevel(root, 2, (_n, p) => markmapPathKey(p));
    assert.deepEqual([...lvl2], ['0.0']); // L2-A folded

    const lvl3 = collectCollapsedIdsForLevel(root, 3, (_n, p) => markmapPathKey(p));
    assert.deepEqual([...lvl3], ['0.0.0']); // L3-A folded

    const all = collectCollapsedIdsForLevel(root, null, (_n, p) => markmapPathKey(p));
    assert.equal(all.size, 0);

    assert.equal(formatFoldLevelLabel(2, true), '展开 2 级');
    assert.equal(formatFoldLevelLabel(null, true), '全部展开');

    // Markmap layout & arrow navigation honor collapsedKeys (#953)
    const foldedLayout = layoutMarkmapTree(root, { collapsedKeys: lvl1 });
    assert.equal(foldedLayout.root.children[0].hasChildren, true);
    assert.equal(foldedLayout.root.children[0].children.length, 0);
    assert.equal(foldedLayout.root.children[0].hiddenCount, 3);
    assert.deepEqual(navigateMarkmapSelection(root, [0], 'right', lvl1), [0]);
  });

  it('enforces #946 node wording + checkbox grid, #950 tasks wheel/cards, #951 outline sync, and #952 zoom preservation', () => {
    const tb = readSrc('components/MindmapToolbar.vue');
    assert.ok(tb.includes("addChild: '添加子节点'"));
    assert.ok(tb.includes("addSibling: '添加同级节点'"));
    assert.ok(tb.includes("editNode: '编辑节点'"));
    assert.ok(tb.includes("delNode: '删除节点'"));
    assert.ok(tb.includes('type="checkbox"'));
    assert.ok(tb.includes('MINDMAP_FOLD_LEVELS'));

    const tasks = readSrc('components/GlobalTasksMindmapModal.vue');
    assert.ok(tasks.includes('if (e.ctrlKey || e.metaKey)'));
    assert.ok(tasks.includes('panY.value -= Math.round(e.deltaY)'));
    assert.ok(tasks.includes('class="tm-node__card"'));
    assert.ok(!tasks.includes('void nextTick(() => fitToView());'));

    const noteMm = readSrc('components/NoteMindmapView.vue');
    assert.ok(noteMm.includes("emit('select-line'"));
    assert.ok(noteMm.includes('centerAndFit(false)'));
    assert.ok(!noteMm.includes('function expandAll()'));

    const pane = readSrc('components/PaneContent.vue');
    const app = readSrc('App.vue');
    assert.ok(pane.includes('solomd:mindmap-select-line'));
    assert.ok(app.includes('solomd:mindmap-select-line'));
    assert.ok(app.includes("settings.viewMode === 'mindmap' && mindmapSelectLine.value != null"));
  });
});
