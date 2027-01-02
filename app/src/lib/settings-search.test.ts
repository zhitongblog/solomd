import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  blockMatches,
  englishFallbackNeedles,
  flatten,
  needleOf,
  normalize,
  searchableBlockText,
} from './settings-search.ts';

const en = flatten({
  settings: {
    windowsEditorEngine: 'Editor engine',
    windowsEditorEngineHint: 'CodeMirror adds syntax colouring; some IMEs may drop characters.',
    vimMode: 'Vim mode',
    pdfToc: 'Start the PDF with a table of contents',
    count: 'Showing {n} items',
  },
});
const zh = flatten({
  settings: {
    windowsEditorEngine: '编辑器引擎',
    windowsEditorEngineHint: 'CodeMirror 带语法着色；部分输入法可能丢字。',
    vimMode: 'Vim 模式',
    pdfToc: '在 PDF 开头插入目录页',
    count: '共 {n} 项',
  },
});

test('normalize folds case and whitespace', () => {
  assert.equal(normalize('  Vim\n  MODE '), 'vim mode');
});

test('flatten keys nested strings by dotted path', () => {
  assert.equal(en.get('settings.vimMode'), 'Vim mode');
  assert.equal(en.size, 5);
});

test('needleOf cuts at the first placeholder and drops tiny snippets', () => {
  assert.equal(needleOf('Showing {n} items'), 'showing');
  assert.equal(needleOf('共 {n} 项'), null);
  assert.equal(needleOf('PDF'), null);
});

test('an English keyword finds the translated setting', () => {
  const needles = englishFallbackNeedles('IME', en, zh);
  assert.deepEqual(needles, ['codemirror 带语法着色；部分输入法可能丢字。']);
  assert.ok(blockMatches('编辑器引擎 CodeMirror 带语法着色；部分输入法可能丢字。', 'IME', needles));
  assert.ok(!blockMatches('Vim 模式', 'IME', needles));
});

test('an English keyword only matches at the start of a word', () => {
  const dict = flatten({ a: { t: 'Autosave time', i: 'Input method (IME) fixes' } });
  const zhDict = flatten({ a: { t: '自动保存时间', i: '输入法（IME）修复' } });
  assert.deepEqual(englishFallbackNeedles('ime', dict, zhDict), ['输入法（ime）修复']);
});

test('the rendered text still matches directly, in any language', () => {
  assert.ok(blockMatches('在 PDF 开头插入目录页', '目录', []));
  assert.ok(blockMatches('Vim 模式', 'vim', []));
});

test('an English UI gets no fallback needles', () => {
  assert.deepEqual(englishFallbackNeedles('ime', en, en), []);
});

test('Latin queries in rendered text also start at a word', () => {
  assert.ok(!blockMatches('Font: Times New Roman', 'ime', []));
  assert.ok(blockMatches('Font: Times New Roman', 'time', []));
  assert.ok(blockMatches('字体 Times New Roman', 'roman', []));
  assert.ok(blockMatches('默认字体（预览样式表）', '样式', []));
});

test('an empty query matches everything', () => {
  assert.ok(blockMatches('anything', '  ', []));
});

test('searchableBlockText appends optional keywords without altering plain text', () => {
  assert.equal(searchableBlockText('启动时恢复上次的标签页和分屏', undefined), '启动时恢复上次的标签页和分屏');
  assert.equal(searchableBlockText('启动时恢复上次的标签页和分屏', '   '), '启动时恢复上次的标签页和分屏');
  assert.equal(
    searchableBlockText('启动时恢复上次的标签页和分屏', 'restore session 恢复会话'),
    '启动时恢复上次的标签页和分屏 restore session 恢复会话',
  );
});

test('#1009: restoreSession and perWorkspaceTabs are discoverable by documented keywords and docs match UI', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const panel = fs.readFileSync(path.join(repoRoot, 'app/src/components/SettingsPanel.vue'), 'utf8');

  assert.match(panel, /searchableBlockText\(b\.textContent,\s*b\.dataset\.searchKeywords\)/);

  const sections = [...panel.matchAll(/<section\b([^>]*)>((?:(?!<\/section>)[\s\S])*?)<\/section>/g)];
  const findAdvancedSection = (settingKey: string) => {
    const found = sections.find((m) => m[2].includes(settingKey));
    assert.ok(found, `SettingsPanel must render a <section> for ${settingKey}`);
    const attrs = found[1];
    assert.match(attrs, /data-cat="advanced"/, `${settingKey} must live under data-cat="advanced"`);
    assert.doesNotMatch(attrs, /\bv-(?:if|show)=/, `${settingKey} must not be conditionally hidden`);
    const kwMatch = attrs.match(/data-search-keywords="([^"]+)"/);
    assert.ok(kwMatch, `${settingKey} must expose data-search-keywords`);
    return kwMatch[1];
  };

  const restoreKeywords = findAdvancedSection('settings.restoreSession');
  const restoreText = searchableBlockText(
    '启动时恢复上次的标签页和分屏 关闭后，每次启动都是空白，不会自动打开之前的文档。',
    restoreKeywords,
  );
  for (const q of ['恢复会话', '会话', 'restore session', 'session']) {
    assert.ok(blockMatches(restoreText, q, []), `restoreSession should match query "${q}"`);
  }

  const perWsKeywords = findAdvancedSection('settings.perWorkspaceTabs');
  const perWsText = searchableBlockText(
    '标签页按文件夹隔离 开启（默认）：每个文件夹记住自己打开的标签页。',
    perWsKeywords,
  );
  for (const q of ['按工作区记住标签页', '按工作区', '工作区', 'per-workspace', 'per workspace', 'workspace']) {
    assert.ok(blockMatches(perWsText, q, []), `perWorkspaceTabs should match query "${q}"`);
  }

  const reloadKeywords = findAdvancedSection('settings.autoReloadExternalChanges');
  const reloadText = searchableBlockText(
    '自动刷新被外部修改的文件 默认开启：当其他程序修改了你正在打开的文件时，SoloMD 会原地刷新内容。',
    reloadKeywords,
  );
  for (const q of ['自动重载外部改动', '自动重载', 'auto-reload', 'auto reload']) {
    assert.ok(blockMatches(reloadText, q, []), `autoReloadExternalChanges should match query "${q}"`);
  }

  const zhDoc = fs.readFileSync(path.join(repoRoot, 'web/src/docs-content/zh/settings.astro'), 'utf8');
  assert.ok(zhDoc.includes('启动时恢复上次的标签页和分屏'));
  assert.ok(zhDoc.includes('标签页按文件夹隔离'));
  assert.ok(zhDoc.includes('设置 → 高级'));

  const enDoc = fs.readFileSync(path.join(repoRoot, 'web/src/docs-content/en/settings.astro'), 'utf8');
  assert.ok(enDoc.includes('Restore previous tabs and panes on startup'));
  assert.ok(enDoc.includes('Scope tabs to the current folder'));
  assert.ok(enDoc.includes('Settings → Advanced'));

  const llmsFull = fs.readFileSync(path.join(repoRoot, 'web/public/llms-full.txt'), 'utf8');
  assert.ok(llmsFull.includes('Restore previous tabs and panes on startup (Settings → Advanced'));
  assert.ok(llmsFull.includes('Scope tabs to the current folder (Settings → Advanced'));
});
