import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderMarkdown } from './markdown.ts';
import { formatPlainInlineWithMarkers, renderPlainMirror, renderPlainVisibleMarkers } from './plain-markers.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('v5.6.2 post-release regression suite (#897 custom theme CSS colours)', () => {
  it('#897 live edit (CodeMirror rich mode) maps --md-link/--md-url/--md-code/--md-list/--md-hr', () => {
    const src = readFileSync(resolve(appSrc, 'lib/cm-live-render.ts'), 'utf8');
    assert.match(src, /const urlMark = Decoration\.mark\((\{ class: 'cm-md-url' \})\)/);
    assert.match(src, /\{ tag: t\.link, color: 'var\(--md-link, var\(--accent-text\)\)' \}/);
    assert.match(src, /\{ tag: t\.url, color: 'var\(--md-url, var\(--accent-text\)\)' \}/);
    assert.match(src, /\{ tag: t\.contentSeparator, color: 'var\(--md-hr, var\(--text-3\)\)' \}/);
    assert.match(src, /'\.cm-md-code span:not\(\.cm-md-marker\)':[\s\S]{0,120}var\(--md-code, var\(--text\)\)/);
    assert.match(src, /'\.cm-md-link':[\s\S]{0,120}var\(--md-link, var\(--accent-text\)\)/);
    assert.match(src, /'\.cm-md-url':[\s\S]{0,160}var\(--md-url, var\(--accent-text\)\)/);
    assert.match(src, /'\.cm-md-list-prefix':[\s\S]{0,120}var\(--md-list, var\(--text-3\)\)/);
    assert.match(src, /'\.cm-md-hr':[\s\S]{0,200}var\(--md-hr, var\(--border\)\)/);
    assert.match(src, /span\.style\.color = 'var\(--md-list, var\(--text-3\)\)'/);
    assert.match(src, /hr\.style\.borderTop = '1px solid var\(--md-hr, var\(--border\)\)'/);
  });

  it('#897 legacy live preview (markdownRichStyle/markdownPlainStyle) maps --md-link/--md-url/--md-code/--md-list/--md-hr', () => {
    const src = readFileSync(resolve(appSrc, 'lib/cm-live-preview.ts'), 'utf8');
    assert.match(src, /const codeMark = Decoration\.mark\(\{ class: 'cm-md-code' \}\)/);
    assert.match(src, /const listPrefixMark = Decoration\.mark\(\{ class: 'cm-md-list-prefix' \}\)/);
    assert.match(src, /builder\.add\(openTo, closeFrom, codeMark\)/);
    assert.match(src, /builder\.add\(node\.from, after === ' ' \? node\.to \+ 1 : node\.to, listPrefixMark\)/);
    const richStyle = src.match(/export const markdownRichStyle[\s\S]*?\n\}\);/);
    assert.ok(richStyle, 'expected markdownRichStyle block');
    assert.match(richStyle![0], /tag: t\.link, color: 'var\(--md-link, var\(--accent-text\)\)'/);
    assert.match(richStyle![0], /tag: t\.url, color: 'var\(--md-url, var\(--accent-text\)\)'/);
    assert.match(richStyle![0], /tag: t\.contentSeparator, color: 'var\(--md-hr, var\(--text-3\)\)'/);
    assert.match(src, /'\.cm-md-code, \.cm-md-code span':[\s\S]{0,120}var\(--md-code, var\(--text\)\)/);
    assert.match(src, /'\.cm-md-list-prefix, \.cm-md-list-prefix span':[\s\S]{0,120}var\(--md-list, var\(--text-3\)\)/);
    assert.match(src, /\{ tag: t\.url, color: 'var\(--md-url\)', textDecoration: 'none' \}/);
  });

  it('#897 Preview pane honours --md-link/--md-url/--md-code/--md-list/--md-hr/--md-strong/--md-em', () => {
    const src = readFileSync(resolve(appSrc, 'components/Preview.vue'), 'utf8');
    assert.match(src, /:where\(\.preview-content\) strong \{ color: var\(--md-strong, var\(--text\)\); \}/);
    assert.match(src, /:where\(\.preview-content\) em \{ color: var\(--md-em, var\(--text\)\); \}/);
    assert.match(src, /:where\(\.preview-content\) a \{[\s\S]{0,160}color: var\(--md-link, var\(--accent-text\)\)/);
    assert.match(src, /:where\(\.preview-content\) a\.md-url \{[\s\S]{0,160}color: var\(--md-url, var\(--accent-text\)\)/);
    assert.match(src, /:where\(\.preview-content\) code \{[\s\S]{0,200}color: var\(--md-code, var\(--text\)\)/);
    assert.match(src, /:where\(\.preview-content\) li::marker \{[\s\S]{0,80}color: var\(--md-list, var\(--text-3\)\)/);
    assert.match(src, /:where\(\.preview-content\) hr \{[\s\S]{0,200}border-top: 1px solid var\(--md-hr, var\(--hairline\)\)/);
  });

  it('#897 markdown-it tags bare URLs and <...> autolinks with md-url only', () => {
    const bare = renderMarkdown('Visit https://example.com today');
    assert.match(bare, /<a href="https:\/\/example\.com" class="md-url">https:\/\/example\.com<\/a>/);

    const auto = renderMarkdown('See <https://example.org>');
    assert.match(auto, /<a href="https:\/\/example\.org" class="md-url">https:\/\/example\.org<\/a>/);

    const labeled = renderMarkdown('[Docs](https://example.net)');
    assert.match(labeled, /<a href="https:\/\/example\.net">Docs<\/a>/);
    assert.doesNotMatch(labeled, /md-url/);

    const html = readFileSync(resolve(appSrc, 'lib/html-export.ts'), 'utf8');
    assert.match(html, /--link: var\(--md-link, var\(--accent-text, #0b5cad\)\);/);
    assert.match(html, /--code-bg: var\(--md-code-bg, var\(--fill-1, #f6f8fa\)\);/);
    assert.match(html, /--quote-bg: var\(--md-quote-bg, #f9fafb\);/);
    assert.match(html, /--quote-border: var\(--md-quote-border, var\(--md-h1, var\(--accent, #3d444d\)\)\);/);
    assert.match(html, /h5 \{ font-size: 1em; color: var\(--md-h5, var\(--ink-muted\)\); \}/);
    assert.match(html, /h6 \{ font-size: 1em; color: var\(--md-h6, var\(--ink-muted\)\); \}/);
    assert.match(html, /a\.md-url \{ color: var\(--md-url, var\(--link\)\); \}/);
    assert.match(html, /li::marker \{ color: var\(--md-list, var\(--ink-muted\)\); \}/);

    const pdf = readFileSync(resolve(appSrc, 'lib/pdf-export.ts'), 'utf8');
    assert.match(pdf, /:where\(\.pdf-page\) a \{[\s\S]{0,160}color: var\(--md-link, var\(--accent-text, #0b5cad\)\)/);
    assert.match(pdf, /:where\(\.pdf-page\) a\.md-url \{[\s\S]{0,160}color: var\(--md-url, var\(--md-link, var\(--accent-text, #0b5cad\)\)\)/);
    assert.match(pdf, /:where\(\.pdf-page\) h5 \{ font-size: 1em; color: var\(--md-h5, #59636e\); \}/);
    assert.match(pdf, /:where\(\.pdf-page\) h6 \{ font-size: 1em; color: var\(--md-h6, #59636e\); \}/);
    assert.match(pdf, /:where\(\.pdf-page\) strong \{ color: var\(--md-strong, var\(--text, #1f2328\)\); \}/);
    assert.match(pdf, /:where\(\.pdf-page\) em \{ color: var\(--md-em, var\(--text, #1f2328\)\); \}/);
    assert.match(pdf, /:where\(\.pdf-page\) code \{[\s\S]{0,200}background: var\(--md-code-bg, var\(--fill-1, #f6f8fa\)\)/);
    assert.match(pdf, /:where\(\.pdf-page\) blockquote \{[\s\S]{0,120}border-left: 4px solid var\(--md-quote-border, var\(--accent, #3d444d\)\)[\s\S]{0,200}background: var\(--md-quote-bg, #f9fafb\)/);
    assert.match(pdf, /:where\(\.pdf-page\) li::marker \{ color: var\(--md-list, var\(--text-muted, #59636e\)\); \}/);
    assert.match(pdf, /border-top: 1px solid var\(--md-hr, #e4e6e9\);/);
  });

  it('#897 Windows plain-block editor + always-show-markers mirror honour theme vars', () => {
    const inlineDeco = formatPlainInlineWithMarkers('[Docs](https://example.com)', true);
    assert.match(inlineDeco, /<span class="plain-md-url">https:\/\/example\.com<\/span>/);
    // Default (used by renderPlainMirror) keeps the marker-only destination shape.
    assert.doesNotMatch(formatPlainInlineWithMarkers('[Docs](https://example.com)'), /plain-md-url/);
    assert.doesNotMatch(renderPlainMirror('[Docs](https://example.com)'), /plain-md-url/);

    const listHtml = renderPlainVisibleMarkers('- item');
    assert.match(listHtml, /<span class="plain-md-marker plain-md-list-marker">- <\/span>/);
    const taskHtml = renderPlainVisibleMarkers('- [ ] task');
    assert.match(taskHtml, /<span class="plain-md-marker plain-md-list-marker">- \[ \] <\/span>/);
    const quoteHtml = renderPlainVisibleMarkers('> quote');
    assert.match(quoteHtml, /<span class="plain-md-marker">&gt; <\/span>/);
    const hrHtml = renderPlainVisibleMarkers('---');
    assert.match(hrHtml, /<span class="plain-md-marker plain-md-hr-marker">---<\/span>/);

    const editorSrc = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.match(editorSrc, /\.plain-block__render :deep\(strong\) \{[\s\S]{0,80}color: var\(--md-strong, var\(--text\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(em\) \{[\s\S]{0,80}color: var\(--md-em, var\(--text\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(a\) \{[\s\S]{0,160}color: var\(--md-link, var\(--accent-text\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(a\.md-url\) \{[\s\S]{0,160}color: var\(--md-url, var\(--accent-text\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(code\) \{[\s\S]{0,200}color: var\(--md-code, var\(--text\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(li::marker\) \{[\s\S]{0,80}color: var\(--md-list, var\(--text-3\)\)/);
    assert.match(editorSrc, /\.plain-block__render :deep\(hr\) \{[\s\S]{0,120}border-top: 1px solid var\(--md-hr, var\(--hairline\)\)/);
    assert.match(editorSrc, /:deep\(\.plain-md-marker\.plain-md-list-marker\) \{[\s\S]{0,80}color: var\(--md-list, var\(--text-faint, #888\)\)/);
    assert.match(editorSrc, /:deep\(\.plain-md-marker\.plain-md-hr-marker\) \{[\s\S]{0,80}color: var\(--md-hr, var\(--text-faint, #888\)\)/);
    assert.match(editorSrc, /:deep\(\.plain-md-url\) \{[\s\S]{0,80}color: var\(--md-url, var\(--accent-text\)\)/);
  });
});
