import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyFormat,
  applyTextColor,
  TEXT_COLOR_SWATCHES,
  TEXT_COLOR_SWATCHES_DARK,
} from './md-format.ts';
import { findInlineHtmlSpans, SAFE_CSS_COLOR_RE } from './html-live-render.ts';
import { formatPlainInlineWithMarkers } from './plain-markers.ts';
import { parseNoteMindmap } from './note-mindmap.ts';
import { parseMarkmapTree } from './markmap-render.ts';
import { buildEditorFontStack } from '../stores/settings.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.resolve(__dirname, '..');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(APP_SRC, rel), 'utf8');
}

describe('v5.6.8 UX — Letter spacing setting & CJK classic font presets', () => {
  it('defaults letterSpacing to 0.02em, clamps [-0.02, 0.15], and wires --editor-letter-spacing across surfaces', () => {
    const settingsSrc = readSrc('stores/settings.ts');
    const appSrc = readSrc('App.vue');
    const editorSrc = readSrc('components/Editor.vue');
    const previewSrc = readSrc('components/Preview.vue');
    const panelSrc = readSrc('components/SettingsPanel.vue');

    assert.match(settingsSrc, /letterSpacing:\s*0\.02/);
    assert.match(settingsSrc, /setLetterSpacing\(/);
    assert.match(settingsSrc, /resetLetterSpacing\(/);
    assert.match(appSrc, /'--editor-letter-spacing'/);
    assert.match(editorSrc, /letterSpacing:\s*'var\(--editor-letter-spacing, 0\.02em\)'/);
    assert.match(editorSrc, /letter-spacing:\s*var\(--editor-letter-spacing, 0\.02em\)/);
    assert.match(previewSrc, /letter-spacing:\s*var\(--editor-letter-spacing, 0\.02em\)/);
    assert.match(panelSrc, /settings\.letterSpacing/);
  });

  it('includes Songti, KaiTi, FangSong, SimHei, Yuanti, and STZhongsong presets with valid CJK font stacks', () => {
    const panelSrc = readSrc('components/SettingsPanel.vue');
    for (const label of ['宋体', '楷体', '仿宋', '黑体', '幼圆', '华文中宋']) {
      assert.ok(panelSrc.includes(label), `SettingsPanel should offer ${label} font preset`);
    }
    const kaitiStack = buildEditorFontStack('"Kaiti SC", "KaiTi", "STKaiti", "LXGW WenKai", serif');
    assert.ok(kaitiStack.includes('"KaiTi"'));
    assert.ok(kaitiStack.endsWith(', serif'), 'serif generic should stay at end of font stack');
  });
});

describe('v5.6.8 UX — Text foreground color across Markdown, Live Edit, Plain-Block, Mindmap & FormatBar', () => {
  it('applyTextColor wraps, replaces, toggles off on same color, and clears <span style="color"> / <font color>', () => {
    const e1 = applyTextColor('hello world', 6, 11, '#e03131');
    const doc1 = 'hello ' + e1.insert;
    assert.equal(doc1, 'hello <span style="color: #e03131">world</span>');

    // Switch color in place
    const e2 = applyTextColor(doc1, e1.selFrom, e1.selTo, '#1971c2');
    const doc2 = doc1.slice(0, e2.from) + e2.insert + doc1.slice(e2.to);
    assert.equal(doc2, 'hello <span style="color: #1971c2">world</span>');

    // Re-applying exact same color unwraps
    const e3 = applyTextColor(doc2, e2.selFrom, e2.selTo, '#1971c2');
    const doc3 = doc2.slice(0, e3.from) + e3.insert + doc2.slice(e3.to);
    assert.equal(doc3, 'hello world');

    // Clearing empty color unwraps legacy <font color="...">
    const legacy = 'say <font color="#2b8a3e">green</font> now';
    const greenIdx = legacy.indexOf('green');
    const e4 = applyTextColor(legacy, greenIdx, greenIdx + 'green'.length, '');
    const doc4 = legacy.slice(0, e4.from) + e4.insert + legacy.slice(e4.to);
    assert.equal(doc4, 'say green now');

    // Command-palette default applyFormat('textColor') uses first swatch
    const e5 = applyFormat('hello world', 6, 11, 'textColor');
    assert.equal(e5.insert, `<span style="color: ${TEXT_COLOR_SWATCHES[0].color}">world</span>`);
    assert.equal(TEXT_COLOR_SWATCHES_DARK.length, TEXT_COLOR_SWATCHES.length);
  });

  it('applyTextColor preserves background-color, handles nested spans & multiline selections, and rejects unsafe CSS', () => {
    // Preserve sibling background-color declaration on replace and clear
    const combo = 'a <span style="background-color: yellow; color: #e03131">hi</span> b';
    const hiIdx = combo.indexOf('hi');
    const eReplace = applyTextColor(combo, hiIdx, hiIdx + 2, '#1971c2');
    const replaced = combo.slice(0, eReplace.from) + eReplace.insert + combo.slice(eReplace.to);
    assert.equal(replaced, 'a <span style="background-color: yellow; color: #1971c2">hi</span> b');

    const hiIdx2 = replaced.indexOf('hi');
    const eClear = applyTextColor(replaced, hiIdx2, hiIdx2 + 2, '');
    const cleared = replaced.slice(0, eClear.from) + eClear.insert + replaced.slice(eClear.to);
    assert.equal(cleared, 'a <span style="background-color: yellow">hi</span> b');

    // Does NOT falsely treat background-color-only span as a foreground color wrapper
    const bgOnly = 'a <span style="background-color: yellow">hi</span> b';
    const bgHiIdx = bgOnly.indexOf('hi');
    const eBgClear = applyTextColor(bgOnly, bgHiIdx, bgHiIdx + 2, '');
    assert.equal(bgOnly.slice(0, eBgClear.from) + eBgClear.insert + bgOnly.slice(eBgClear.to), bgOnly);

    // Nested <span>: only modifies the inner colored span
    const nested = '<span class="badge">outer <span style="color: #e03131">inner</span></span>';
    const innerIdx = nested.indexOf('inner');
    const eNested = applyTextColor(nested, innerIdx, innerIdx + 5, '#1971c2');
    assert.equal(
      nested.slice(0, eNested.from) + eNested.insert + nested.slice(eNested.to),
      '<span class="badge">outer <span style="color: #1971c2">inner</span></span>',
    );

    // Multiline selection wraps each line while preserving list/heading prefixes and toggles off cleanly
    const multi = 'first\n- second\n\n## third';
    const eMulti = applyTextColor(multi, 0, multi.length, '#e03131');
    const multiColored = eMulti.insert;
    assert.equal(
      multiColored,
      '<span style="color: #e03131">first</span>\n- <span style="color: #e03131">second</span>\n\n## <span style="color: #e03131">third</span>',
    );
    const eMultiOff = applyTextColor(multiColored, 0, multiColored.length, '#e03131');
    assert.equal(eMultiOff.insert, multi);

    // Unsafe CSS injection is rejected as no-op
    assert.equal(SAFE_CSS_COLOR_RE.test('rgb(0,0,0) url(https://evil.example)'), false);
    assert.equal(SAFE_CSS_COLOR_RE.test('red; background: url(x)'), false);
    assert.equal(SAFE_CSS_COLOR_RE.test('rgba(255, 0, 0, 0.5)'), true);
    const eUnsafe = applyTextColor('hello', 0, 5, 'rgb(0,0,0) url(x)');
    assert.equal(eUnsafe.insert, 'hello');
  });

  it('findInlineHtmlSpans & formatPlainInlineWithMarkers handle nested colored spans and strip HTML in Mindmap labels', () => {
    const line =
      '普通 <span style="color: #e03131">重点</span> 和 <font color="#1971c2">蓝字</font> 与 <span class="badge">outer <span style="color: #2b8a3e">inner</span></span>';
    const spans = findInlineHtmlSpans(line);
    assert.equal(spans.length, 3);
    assert.equal(spans[0].kind, 'span');
    assert.equal(spans[0].textColor, '#e03131');
    assert.equal(line.slice(spans[0].contentFrom, spans[0].contentTo), '重点');
    assert.equal(spans[1].kind, 'span');
    assert.equal(spans[1].textColor, '#1971c2');
    assert.equal(line.slice(spans[1].contentFrom, spans[1].contentTo), '蓝字');
    assert.equal(spans[2].textColor, '#2b8a3e');
    assert.equal(line.slice(spans[2].contentFrom, spans[2].contentTo), 'inner');

    // Windows plain-block inline markers render safe colored spans
    const plainHtml = formatPlainInlineWithMarkers('text <span style="color: #e03131">red</span>');
    assert.match(plainHtml, /<span style="color:#e03131">red<\/span>/);

    // Mindmap parsers strip inline HTML color wrappers from node labels
    const noteTree = parseNoteMindmap('# <span style="color: #e03131">Roadmap</span>\n- <font color="#1971c2">Task A</font>');
    assert.equal(noteTree.root.label, 'Roadmap');
    assert.equal(noteTree.root.children[0].label, 'Task A');
    const mmTree = parseMarkmapTree('# <span style="color: #e03131">Root</span>\n- <span style="color: #1971c2">Child</span>');
    assert.equal(mmTree.label, 'Root');
    assert.equal(mmTree.children[0].label, 'Child');
  });
});

describe('v5.6.8 UX — FormatBar order & narrow-window tabs / body visibility', () => {
  it('FormatBar places undo/redo on the far left, includes dark-aware textColor picker, and moves sub/superscript to the right', () => {
    const fbar = readSrc('components/FormatBar.vue');
    const tplStart = fbar.indexOf('<template>');
    const tpl = fbar.slice(tplStart);

    const idxUndo = tpl.indexOf("history('undo')");
    const idxRedo = tpl.indexOf("history('redo')");
    const idxBold = tpl.indexOf("format('bold')");
    const idxTextColor = tpl.indexOf('applyTextColorPick');
    const idxCodeblock = tpl.indexOf("format('codeblock')");
    const idxSub = tpl.indexOf("format('subscript')");
    const idxSup = tpl.indexOf("format('superscript')");

    assert.ok(idxUndo > 0 && idxRedo > idxUndo, 'undo and redo exist on far left');
    assert.ok(idxRedo < idxBold, 'undo/redo appear before bold');
    assert.ok(idxTextColor > idxBold, 'text color picker appears in main formatting group');
    assert.ok(idxSub > idxCodeblock && idxSup > idxSub, 'subscript and superscript appear after codeblock on the right');
    assert.match(fbar, /TEXT_COLOR_SWATCHES_DARK/);
    assert.match(fbar, /themeFamily\(settings\.theme\) === 'dark'/);
  });

  it('Toolbar compacts view-mode switch below 1060px to protect tabs and App.vue keeps desktop body visible below 600px', () => {
    const toolbar = readSrc('components/Toolbar.vue');
    const app = readSrc('App.vue');

    assert.match(toolbar, /class="dropdown seg-compact"/);
    assert.match(toolbar, /@media \(max-width: 1060px\)/);
    assert.match(toolbar, /\.toolbar__tabs\s*\{[\s\S]*?min-width:\s*clamp\(64px,\s*18vw,\s*120px\);/);
    assert.match(toolbar, /width:\s*calc\(\(100% - 4px\) \/ var\(--seg-n, 5\)\)/);
    assert.match(toolbar, /toolbar__narrow-tabs/);
    assert.match(toolbar, /'toolbar--lead':\s*!settings\.showFileTree\s*\|\|\s*isNarrow/);
    assert.match(app, /if \(!isMobile\(\) && isNarrow\.value && tabs\.activeTab\)\s*\{\s*phone\.show\('editor'\);/);
  });
});
