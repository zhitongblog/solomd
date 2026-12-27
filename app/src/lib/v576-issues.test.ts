import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  eventToSnippetShortcut,
  findSnippetByShortcut,
  findSnippetShortcutConflict,
  formatSnippetShortcut,
  isForbiddenSnippetShortcut,
  mergeImportedSnippets,
  normalizeSnippetShortcut,
  parseImportedSnippetsJson,
  serializeSnippetsJson,
  type SnippetItem,
} from './snippets.ts';
import { detectRtlContent, detectRtlLang, htmlDirFor, isRtlLocale } from './rtl.ts';
import { HTML_TEMPLATE } from './html-export.ts';

const SRC_DIR = resolve(import.meta.dirname, '..');

test('#988: MindmapEmojiPanel uses single-row horizontal scrollable category bar with left/right arrows & wheel scroll', () => {
  const vue = readFileSync(resolve(SRC_DIR, 'components/MindmapEmojiPanel.vue'), 'utf8');
  assert.ok(vue.includes('class="mm-emoji__tabs-bar"'));
  assert.ok(vue.includes('@wheel.prevent="onTabsWheel"'));
  assert.ok(vue.includes('data-mm-tab-scroll="left"'));
  assert.ok(vue.includes('data-mm-tab-scroll="right"'));
  assert.ok(vue.includes(':disabled="!canScrollTabsLeft"'));
  assert.ok(vue.includes(':disabled="!canScrollTabsRight"'));
  assert.match(vue, /\.mm-emoji__tabs\s*\{[\s\S]*?flex-wrap:\s*nowrap;[\s\S]*?overflow-x:\s*auto;/);
  assert.ok(vue.includes('tabsResizeObserver?.disconnect()'));
});

test('#987: Settings Plugins page relocates Publish to top-right green button & moves local/dev install into Marketplace tab', () => {
  const settingsVue = readFileSync(resolve(SRC_DIR, 'components/SettingsPanel.vue'), 'utf8');
  const pluginsVue = readFileSync(resolve(SRC_DIR, 'components/PluginsV2Section.vue'), 'utf8');

  assert.ok(settingsVue.includes('data-testid="settings-publish-btn"'));
  assert.ok(settingsVue.includes("isZhLocale ? '发布...' : 'Publish...'"));
  assert.ok(settingsVue.includes('.settings__publish-btn'));

  // Action bar hidden in tabbed Installed view; archive/dev-link live in Marketplace tab
  assert.ok(pluginsVue.includes('v-if="props.activeTab === \'all\'" class="pv2-actions"'));
  assert.ok(pluginsVue.includes('data-testid="pv2-install-archive-btn"'));
  assert.ok(pluginsVue.includes('data-testid="pv2-link-dev-btn"'));
  assert.match(pluginsVue, /\.pv2-endpoint-row\s*>\s*\.pv2-muted\s*\{[\s\S]*?white-space:\s*nowrap;/);
});

test('#986: snippet shortcut normalization, IME-safe event parsing, formatting, conflict detection & JSON round-trip', () => {
  assert.equal(normalizeSnippetShortcut('alt+ctrl+shift+k'), 'Ctrl+Alt+Shift+K');
  assert.equal(normalizeSnippetShortcut('Win+Alt+1'), 'Meta+Alt+1');
  assert.equal(normalizeSnippetShortcut('Shift+A'), ''); // Shift-only forbidden
  assert.equal(normalizeSnippetShortcut('A'), ''); // Bare key forbidden

  assert.equal(isForbiddenSnippetShortcut('Ctrl+C'), true);
  assert.equal(isForbiddenSnippetShortcut('Ctrl+V'), true);
  assert.equal(isForbiddenSnippetShortcut('Meta+Z'), true);
  assert.equal(isForbiddenSnippetShortcut('Ctrl+Alt+1'), false);

  // Supports Ctrl, Alt, Shift, Win/Meta + character keys
  assert.equal(
    eventToSnippetShortcut({
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
      key: '1',
      code: 'Digit1',
      isComposing: false,
      keyCode: 49,
    }),
    'Ctrl+Alt+1',
  );
  assert.equal(
    eventToSnippetShortcut({
      ctrlKey: false,
      metaKey: true,
      altKey: true,
      shiftKey: true,
      key: 'k',
      code: 'KeyK',
      isComposing: false,
      keyCode: 75,
    }),
    'Meta+Alt+Shift+K',
  );
  // Windows CJK IME sends key === 'Process', keyCode === 229 with physical e.code
  assert.equal(
    eventToSnippetShortcut({
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
      key: 'Process',
      code: 'KeyS',
      isComposing: false,
      keyCode: 229,
    }),
    'Ctrl+Alt+S',
  );
  // Rejects active IME composition & forbidden OS chords
  assert.equal(
    eventToSnippetShortcut({
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
      key: 's',
      code: 'KeyS',
      isComposing: true,
      keyCode: 229,
    }),
    null,
  );
  assert.equal(
    eventToSnippetShortcut({
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      key: 'c',
      code: 'KeyC',
      isComposing: false,
      keyCode: 67,
    }),
    null,
  );

  assert.equal(formatSnippetShortcut('Meta+Alt+Shift+K', false), 'Win+Alt+Shift+K');
  assert.equal(formatSnippetShortcut('Ctrl+Meta+Alt+K', true), '⌃⌘⌥K');

  const items: SnippetItem[] = [
    { id: 's1', name: 'Bold Callout', content: '> **%%**@@', updatedAt: 1, shortcut: 'Ctrl+Alt+1' },
    { id: 's2', name: 'Format Script', type: 'script', content: 'return;', updatedAt: 2, shortcut: 'Meta+Alt+2' },
  ];
  assert.equal(findSnippetByShortcut(items, 'alt+ctrl+1')?.id, 's1');
  assert.equal(findSnippetByShortcut(items, 'Win+Alt+2')?.id, 's2');
  assert.equal(findSnippetShortcutConflict(items, 'Ctrl+Alt+1', 's1'), undefined);
  assert.equal(findSnippetShortcutConflict(items, 'Ctrl+Alt+1', 's2')?.id, 's1');

  const json = serializeSnippetsJson(items);
  const parsed = parseImportedSnippetsJson(json);
  assert.ok(parsed);
  assert.equal(parsed[0].shortcut, 'Ctrl+Alt+1');
  assert.equal(parsed[1].shortcut, 'Meta+Alt+2');

  // mergeImportedSnippets deduplicates colliding shortcuts across distinct IDs
  const merged = mergeImportedSnippets(
    [{ id: 'existing-1', name: 'Existing', content: 'A', updatedAt: 1, shortcut: 'Ctrl+Alt+1' }],
    [{ id: 'imported-2', name: 'Imported', content: 'B', updatedAt: 2, shortcut: 'Ctrl+Alt+1' }],
    'merge',
  );
  const mergedImported = merged.items.find((s) => s.id === 'imported-2');
  assert.equal(mergedImported?.shortcut, undefined);

  // Verify global execution works even when SnippetsPanel is closed
  const shortcutsTs = readFileSync(resolve(SRC_DIR, 'composables/useShortcuts.ts'), 'utf8');
  assert.ok(shortcutsTs.includes('useSnippetRunner'));
  assert.ok(shortcutsTs.includes('snippetRunner.executeSnippet(hitSnippet)'));
});

test('#853 deep Arabic RTL support: locale directionality, BiDi detection, RTL stylesheet & HTML/PDF export', () => {
  assert.equal(isRtlLocale('ar'), true);
  assert.equal(isRtlLocale('ar-EG'), true);
  assert.equal(isRtlLocale('en'), false);
  assert.equal(isRtlLocale('zh'), false);
  assert.equal(htmlDirFor('ar'), 'rtl');
  assert.equal(htmlDirFor('en'), 'ltr');

  // Arabic prose (even with embedded English code blocks) detects RTL
  assert.equal(
    detectRtlContent('# مرحباً بكم في SoloMD\n\nهذا نص عربي للتجربة مع كود:\n\n```js\nconst hello = "world";\n```\n'),
    true,
  );
  // English / Chinese docs stay LTR
  assert.equal(detectRtlContent('# Hello World\n\nThis is an English note with العربية mention.'), false);
  assert.equal(detectRtlContent('# 你好世界\n\n这是一篇中文笔记。'), false);

  // Standalone HTML export sets dir="rtl" and lang="ar" for Arabic documents
  const arHtml = HTML_TEMPLATE('ملاحظة', '<p>مرحباً بكم في محرر ماركداون الحديث</p>');
  assert.match(arHtml, /<html lang="ar" dir="rtl">/);
  assert.ok(arHtml.includes('SF Arabic'));
  assert.ok(arHtml.includes('direction: ltr; unicode-bidi: isolate;'));

  const enHtml = HTML_TEMPLATE('Note', '<p>Hello world in English</p>');
  assert.match(enHtml, /<html lang="en">/);
  assert.ok(!enHtml.includes('dir="rtl"'));

  // RTL stylesheet covers BiDi prose, LTR code/math isolation, high-specificity menu/seg thumb RTL mirror, and OS chrome guards
  const rtlCss = readFileSync(resolve(SRC_DIR, 'styles/rtl.css'), 'utf8');
  assert.ok(rtlCss.includes('unicode-bidi: plaintext'));
  assert.ok(rtlCss.includes(':root:not(#_)[dir="rtl"]'));
  assert.ok(rtlCss.includes('transform: translateX(calc(var(--seg-i) * -100%))'));
  assert.ok(rtlCss.includes('.rp-seg__thumb'));
  assert.ok(rtlCss.includes(':root:not(#_)[dir="rtl"] .sb__inset'));
  assert.ok(rtlCss.includes(':root:not(#_)[dir="rtl"] .toolbar--mac'));
  assert.ok(rtlCss.includes(':root:not(#_)[dir="rtl"] .win-controls'));
});

test('global 35-locale i18n, 4-RTL (ar/he/fa/ur), Info.plist & 39/39 Apple App Store coverage', () => {
  assert.equal(isRtlLocale('he'), true);
  assert.equal(isRtlLocale('iw'), true);
  assert.equal(isRtlLocale('fa'), true);
  assert.equal(isRtlLocale('ur'), true);
  assert.equal(htmlDirFor('he'), 'rtl');
  assert.equal(htmlDirFor('fa'), 'rtl');
  assert.equal(htmlDirFor('ur'), 'rtl');
  assert.equal(detectRtlLang('# שלום עולם\n\nזהו טקסט בעברית לבדיקת כיווניות.\n'), 'he');
  assert.equal(detectRtlLang('# مرحباً بالعالم\n\nهذا نص عربي للتجربة.\n'), 'ar');
  // Hindi / Thai prose quoting a short Arabic or Hebrew word must remain LTR
  assert.equal(detectRtlLang('यह एक हिंदी दस्तावेज़ है जिसमें مرحبا शब्द का उल्लेख है।'), null);
  assert.equal(detectRtlLang('นี่คือเอกสารภาษาไทยที่มีคำว่า שלום อยู่ด้วย'), null);

  const heHtml = HTML_TEMPLATE('הערה', '<p>שלום עולם בעורך מארקדאון מודרני</p>');
  assert.match(heHtml, /<html lang="he" dir="rtl">/);

  const infoPlist = readFileSync(resolve(SRC_DIR, '../src-tauri/Info.plist'), 'utf8');
  for (const code of [
    'zh-Hant', 'ru', 'ar', 'he', 'vi', 'id', 'th', 'hi', 'cs', 'nb', 'da', 'fi',
    'ca', 'ro', 'hu', 'el', 'sk', 'ms', 'hr', 'fa', 'ur',
  ]) {
    assert.ok(infoPlist.includes(`<string>${code}</string>`), `Info.plist missing CFBundleLocalizations entry: ${code}`);
  }

  const sharedPath = resolve(SRC_DIR, '../../app-store/v5/shared.json');
  const shared = JSON.parse(readFileSync(sharedPath, 'utf8')) as Record<string, { name: string; subtitle: string; keywords: string; promotionalText: string }>;
  assert.equal(Object.keys(shared).length, 39, `expected all 39 official Apple App Store locales, got ${Object.keys(shared).length}`);
  for (const [loc, entry] of Object.entries(shared)) {
    assert.ok(entry.name.length <= 30, `App Store ${loc} name > 30`);
    assert.ok(entry.subtitle.length <= 30, `App Store ${loc} subtitle > 30`);
    assert.ok(entry.keywords.length <= 100, `App Store ${loc} keywords > 100`);
    assert.ok(entry.promotionalText.length <= 170, `App Store ${loc} promotionalText > 170`);
  }
});
