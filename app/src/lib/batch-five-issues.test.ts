import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { isPermissionOrReadonlySaveError, mimeTypeForSave, pickAndroidSaveUri } from './android-save.ts';
import { liveBlocksExtension } from './cm-live-blocks.ts';
import { findHtmlBlockEnd, findInlineSvgSpans, LIVE_HTML_BLOCK_TAGS, maskInlineCode } from './html-live-render.ts';
import { resolveImagePath } from './image-resolve.ts';
import { renderMarkdown } from './markdown.ts';
import { splitPlainMarkdownBlocks } from './plain-blocks.ts';

test('[455ae87c] Android secondary user /storage/emulated/10 image paths normalize to SAF primary path', () => {
  assert.equal(resolveImagePath('/storage/emulated/10/Documents/Notes/_assets/pic.png', null, 'saf:primary:Documents/Notes/daily.md'), 'saf:primary:Documents/Notes/_assets/pic.png');
});

test('[16bb60c5] Android Downloads save helper resolves MIME types, uses saf_create_document, and detects DownloadStorageProvider Permission Denial', async () => {
  assert.equal(mimeTypeForSave('report.pdf'), 'application/pdf');
  assert.equal(mimeTypeForSave('note.md'), 'text/markdown');
  assert.equal(mimeTypeForSave('untitled', [{ name: 'HTML', extensions: ['html'] }]), 'text/html');
  assert.equal(mimeTypeForSave('noext'), '*/*');
  assert.equal(isPermissionOrReadonlySaveError('java.lang.SecurityException: Permission Denial: writing com.android.providers.downloads.DownloadStorageProvider uri content://com.android.providers.downloads.documents/document/msf:42'), true);
  assert.equal(isPermissionOrReadonlySaveError('IPC serialization error'), false);
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const uri = await pickAndroidSaveUri('export.pdf', [{ name: 'PDF', extensions: ['pdf'] }], (async (cmd: string, args?: Record<string, unknown>) => { calls.push({ cmd, args: args ?? {} }); return 'content://com.android.providers.downloads.documents/document/msf%3A99'; }) as any, (async () => 'fallback-should-not-run') as any);
  assert.equal(uri, 'content://com.android.providers.downloads.documents/document/msf%3A99');
  assert.deepEqual(calls, [{ cmd: 'saf_create_document', args: { fileName: 'export.pdf', mimeType: 'application/pdf' } }]);
  assert.equal(await pickAndroidSaveUri('dup.pdf', [{ name: 'PDF', extensions: ['pdf'] }], (async () => { throw new Error('save dialog already active'); }) as any, (async () => 'fallback-should-not-run') as any), null);
  assert.equal(await pickAndroidSaveUri('note.md', [{ name: 'Markdown', extensions: ['md'] }], (async () => { throw new Error('SAF is Android-only'); }) as any, (async () => 'content://fallback/note.md') as any), 'content://fallback/note.md');
});

test('[e4765c3d] Live mode recognizes block & inline SVG, groups Plain-Block SVG, sanitizes, and wires click-to-edit', () => {
  assert.ok(LIVE_HTML_BLOCK_TAGS.includes('svg'));
  assert.equal(findHtmlBlockEnd(['<svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>'], 0), 0);
  assert.equal(findHtmlBlockEnd(['<svg width="24" height="24" />'], 0), 0);
  assert.equal(findHtmlBlockEnd(['<svg viewBox="0 0 100 100">', '  <circle cx="50" cy="50" r="40" />', '</svg>', 'After'], 0), 2);
  assert.equal(findHtmlBlockEnd(['<svg', '  xmlns="http://www.w3.org/2000/svg"', '  viewBox="0 0 120 60"', '>', '  <rect width="120" height="60" />', '</svg>'], 0), 5);
  assert.equal(findHtmlBlockEnd(['<svg>', '  <svg aria-label="a > b" />', '</svg>'], 0), 2);
  assert.equal(findHtmlBlockEnd(['<svg width="16" height="16"><circle/></svg> **Status**'], 0), null);
  assert.equal(findHtmlBlockEnd(['<svg viewBox="0 0 100 100">', '  <circle cx="50" cy="50" r="40"/>'], 0), null);
  assert.equal(findHtmlBlockEnd(['<div>a</div><div>b', '</div>'], 0), 1);
  assert.equal(findHtmlBlockEnd(['<div/><div>b', '</div>'], 0), 1);
  const line = 'Status `<svg><rect/></svg>` ok: <svg aria-label="a > b"><svg><rect/></svg><circle cx="4" cy="4" r="2"/></svg> tail';
  const spans = findInlineSvgSpans(maskInlineCode(line));
  assert.equal(spans.length, 1);
  assert.equal(line.slice(spans[0].from, spans[0].to), '<svg aria-label="a > b"><svg><rect/></svg><circle cx="4" cy="4" r="2"/></svg>');
  const blocks = splitPlainMarkdownBlocks('# Title\n\n<svg viewBox="0 0 40 40">\n  <circle cx="20" cy="20" r="15" />\n</svg>\n\nAfter');
  assert.equal(blocks.find((b) => b.text.startsWith('<svg'))?.text, '<svg viewBox="0 0 40 40">\n  <circle cx="20" cy="20" r="15" />\n</svg>');
  const html = renderMarkdown('<svg viewBox="0 0 40 40" onload="alert(1)"><script>alert(2)</script><circle cx="20" cy="20" r="15"/></svg>');
  assert.match(html, /<svg\b/);
  assert.doesNotMatch(html, /<script|\bonload=/i);
  const multiLineSvg = renderMarkdown('<svg\n  xmlns="http://www.w3.org/2000/svg"\n  viewBox="0 0 120 60"\n>\n\n    <rect width="120" height="60" />\n</svg>');
  assert.match(multiLineSvg, /<svg[\s\S]*<rect\b[\s\S]*<\/svg>/);
  assert.doesNotMatch(multiLineSvg, /&lt;svg|<pre>|<code|<br/i);
  const liveBlocksSrc = fs.readFileSync(path.resolve(import.meta.dirname, 'cm-live-blocks.ts'), 'utf8');
  assert.match(liveBlocksSrc, /cm-live-block--svg[\s\S]*sanitizeRenderedHtml\(this\.source\)|sanitizeRenderedHtml\(this\.source\)[\s\S]*cm-live-block--svg/);
  assert.match(liveBlocksSrc, /view\.posAtDOM\(wrap\)/);
  // Pure WYSIWYG exit from the bottom half of a >120-line `<svg>` block must restore its widget.
  const longSvg = ['# Top', '<svg viewBox="0 0 10 10">', ...Array.from({ length: 150 }, (_, i) => `  <circle cx="${i}" cy="5" r="1"/>`), '</svg>', 'After'].join('\n');
  const hasSvgWidget = (st: EditorState) => {
    let found = false;
    for (const decos of st.facet(EditorView.decorations)) if (typeof decos !== 'function') decos.between(0, st.doc.length, (_f, _t, d) => { if ((d.spec as any).widget?.isSvgBlock) found = true; });
    return found;
  };
  let state = EditorState.create({ doc: longSvg, selection: { anchor: 0 }, extensions: [liveBlocksExtension({ pureWysiwyg: () => true })] });
  assert.equal(hasSvgWidget(state), true);
  state = state.update({ selection: { anchor: state.doc.line(145).from } }).state;
  assert.equal(hasSvgWidget(state), false);
  state = state.update({ selection: { anchor: state.doc.line(state.doc.lines).from } }).state;
  assert.equal(hasSvgWidget(state), true);
});
