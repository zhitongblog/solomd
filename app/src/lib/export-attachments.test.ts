import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PDF_ATTACHMENT_SENTINEL_PREFIX,
  attachmentDownloadName,
  attachmentMimeForPath,
  inlineLocalAttachmentsInHtml,
  isLocalAttachmentHref,
  preparePdfAttachmentLinks,
  toFileUrl,
} from './export-attachments.ts';
import { buildStandaloneHtml } from './html-export.ts';
import { buildMergedBookMarkdown } from './merged-book.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');

describe('export-attachments — HTML & PDF linked attachment embedding', () => {
  test('classifies local attachment hrefs and excludes anchors, URI schemes, directories, and Markdown notes', () => {
    for (const ok of ['_assets/report.pdf', './files/中文 表格 (1).xlsx', 'D:%5Cnotes%5Cdata.zip', 'file:///Users/alice/spec.docx', '_assets/manual.pdf#page=2']) {
      assert.equal(isLocalAttachmentHref(ok), true, ok);
    }
    for (const skip of ['', '#heading-1', 'https://example.com/file.pdf', '//example.com/file.pdf', 'mailto:a@b.com', 'javascript:alert(1)', 'data:text/plain;base64,QQ==', 'obsidian://open?vault=notes', 'zotero://select/items/1', './other-note.md', '../chapter2.markdown#sec', './subfolder/']) {
      assert.equal(isLocalAttachmentHref(skip), false, skip);
    }
    assert.equal(attachmentMimeForPath('/tmp/report.pdf'), 'application/pdf');
    assert.equal(attachmentMimeForPath('C:/docs/sheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(attachmentMimeForPath('/tmp/archive.zip'), 'application/zip');
    assert.equal(attachmentMimeForPath('/tmp/file.unknownext'), 'application/octet-stream');
    assert.equal(attachmentDownloadName('C:\\docs\\中文 报告 (1).pdf?v=2#p1'), '中文 报告 (1).pdf');
    assert.equal(toFileUrl('/vault/report #1?.pdf'), 'file:///vault/report%20%231%3F.pdf');
  });

  test('embeds small single-use attachments inline as Base64 data URIs with download attribute', async () => {
    const csvBytes = new TextEncoder().encode('col1,col2\n1,2\n');
    const html = '<p><a href="_assets/report.csv">下载报表</a></p><p><a href="./other.md">另一篇</a></p><p><a href="https://example.com/a.pdf">远程</a></p>';
    const res = await inlineLocalAttachmentsInHtml(html, null, '/vault/notes/demo.md', {
      readBytes: async (p) => (p === '/vault/notes/_assets/report.csv' ? csvBytes : null),
    });
    assert.equal(res.embeddedCount, 1);
    assert.equal(res.storeScriptHtml, '');
    assert.ok(res.html.includes(`href="data:text/csv;base64,${Buffer.from(csvBytes).toString('base64')}"`));
    assert.ok(res.html.includes('download="report.csv"') && res.html.includes('data-solomd-attachment="inline"'));
    assert.ok(res.html.includes('href="./other.md"') && res.html.includes('href="https://example.com/a.pdf"'));
  });

  test('deduplicates repeated links and large files into a single JSON store script', async () => {
    const payload = new Uint8Array(64).fill(65);
    const html = '<p><a href="files/big.bin">1</a></p><p><a href="files/big.bin">2</a></p><p><a href="files/large.zip">3</a></p>';
    const res = await inlineLocalAttachmentsInHtml(html, null, 'C:\\Vault\\note.md', {
      inlineThresholdBytes: 32,
      readBytes: async (p) => (p === 'C:/Vault/files/big.bin' || p === 'C:/Vault/files/large.zip' ? payload : null),
    });
    assert.equal(res.embeddedCount, 2);
    assert.ok(res.storeScriptHtml.includes('id="solomd-attachments-data"'));
    assert.ok(res.html.includes('href="#solomd-attachment-att-1"') && res.html.includes('href="#solomd-attachment-att-2"'));
    assert.equal(res.storeScriptHtml.split(Buffer.from(payload).toString('base64')).length - 1, 2);
  });

  test('skips attachments exceeding per-file or total size limits gracefully', async () => {
    const ok = new Uint8Array(20).fill(1), huge = new Uint8Array(50).fill(2);
    const html = '<p><a href="a.bin">A</a></p><p><a href="huge.bin">H</a></p><p><a href="b.bin">B</a></p>';
    const res = await inlineLocalAttachmentsInHtml(html, null, '/vault/n.md', {
      maxFileBytes: 30,
      maxTotalBytes: 35,
      readBytes: async (p) => (p === '/vault/huge.bin' ? huge : p === '/vault/a.bin' || p === '/vault/b.bin' ? ok : null),
    });
    assert.equal(res.embeddedCount, 1);
    assert.deepEqual(res.skipped.map((s) => s.reason), ['too-large', 'budget-exceeded']);
    assert.ok(res.html.includes('href="huge.bin"') && res.html.includes('href="b.bin"'));
  });

  test('buildStandaloneHtml embeds local attachments with download script and respects embedAttachments=false', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.4\n%%EOF\n');
    const md = '# 发布文档\n\n请下载 [规格书 (v1).pdf](_assets/规格书%20(v1).pdf) 查看详情。\n';
    const expectedPath = '/vault/docs/_assets/规格书 (v1).pdf';

    const withEmbed = await buildStandaloneHtml({
      content: md, title: '发布文档', filePath: '/vault/docs/spec.md', withNav: true, lang: 'zh',
      readBytes: async (p) => (p === expectedPath ? pdfBytes : null),
    });
    assert.ok(withEmbed.includes('download="规格书 (v1).pdf"'));
    assert.ok(withEmbed.includes(`data:application/pdf;base64,${Buffer.from(pdfBytes).toString('base64')}`));
    assert.ok(withEmbed.includes('triggerBlobDownload'));
    assert.ok(withEmbed.includes("!inPageAnchor.hasAttribute('data-solomd-attachment')"));

    const withoutEmbed = await buildStandaloneHtml({
      content: md, title: '发布文档', filePath: '/vault/docs/spec.md', embedAttachments: false,
      readBytes: async (p) => (p === expectedPath ? pdfBytes : null),
    });
    assert.ok(!withoutEmbed.includes('data-solomd-attachment') && withoutEmbed.includes('file:///vault/docs/_assets/'));
  });

  test('preparePdfAttachmentLinks rewrites existing local links to sentinel URIs and deduplicates', async () => {
    const html = '<p><a href="_assets/data.xlsx">1</a></p><p><a href="_assets/data.xlsx">2</a></p><p><a href="_assets/missing.zip">3</a></p><p><a href="./note.md">4</a></p><p><a href="https://solomd.app">5</a></p>';
    const res = await preparePdfAttachmentLinks(html, null, 'D:\\Work\\doc.md', {
      filesExist: async (paths) => paths.map((p) => p === 'D:/Work/_assets/data.xlsx'),
    });
    assert.equal(res.attachments.length, 1);
    assert.deepEqual(res.attachments[0], {
      index: 0, name: 'data.xlsx', path: 'D:/Work/_assets/data.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fallbackUrl: 'file:///D:/Work/_assets/data.xlsx',
    });
    assert.equal(res.html.split(`${PDF_ATTACHMENT_SENTINEL_PREFIX}0`).length - 1, 2);
    assert.ok(res.html.includes('href="_assets/missing.zip"') && res.html.includes('href="./note.md"') && res.html.includes('href="https://solomd.app"'));
  });

  test('hardening: skips comments, forces active web MIMEs to store, preserves $& filenames, rewrites merged-book links, and checks IPC parity', async () => {
    const htmlPayload = new TextEncoder().encode('<script>alert(1)</script>');
    const okPayload = new TextEncoder().encode('ok');
    const rawHtml = '<!-- <a href="_assets/hidden.pdf">c</a> --><p><a href="_assets/page.html">H</a></p><p><a href="_assets/price_$&_2026.txt" download="old">D</a></p>';
    const res = await inlineLocalAttachmentsInHtml(rawHtml, null, '/vault/n.md', {
      readBytes: async (p) => (p === '/vault/_assets/page.html' ? htmlPayload : p.startsWith('/vault/_assets/') ? okPayload : null),
    });
    assert.equal(res.embeddedCount, 2);
    assert.ok(!res.html.includes('data:text/html') && res.storeScriptHtml.includes('"application/octet-stream"'));
    assert.equal(res.storeScriptHtml.split('</script>').length - 1, 1);
    assert.ok(res.html.includes('download="price_$&amp;_2026.txt"'));

    const merged = buildMergedBookMarkdown('Book', [
      { relDir: 'Chapter1', baseName: 's1', content: '# Sec 1\n\nDownload [spec](./files/spec.pdf), call `callbacks[0](err)`, math $T[k](x)$, code `[raw](./files/x.pdf)`, and [next](./s2.md).\n' },
    ]);
    assert.ok(merged.includes('[spec](Chapter1/files/spec.pdf)') && merged.includes('[next](./s2.md)'));
    assert.ok(merged.includes('`callbacks[0](err)`') && merged.includes('$T[k](x)$') && merged.includes('`[raw](./files/x.pdf)`'));

    const traversal = await inlineLocalAttachmentsInHtml(
      '<p><a href="../../../../etc/passwd">p</a><a href="file:///etc/hosts">h</a><a data-href="ignored" href="_assets/ok.csv" data-title="x" target="_blank">ok</a></p>',
      null, '/vault/notes/demo.md', { workspaceFolderOverride: '/vault', readBytes: async () => okPayload },
    );
    assert.equal(traversal.embeddedCount, 1);
    assert.ok(traversal.html.includes('href="../../../../etc/passwd"') && traversal.html.includes('href="file:///etc/hosts"'));
    assert.ok(traversal.html.includes('download="ok.csv"') && traversal.html.includes('data-href="ignored"') && !traversal.html.includes('target="_blank"'));

    const hashRes = await inlineLocalAttachmentsInHtml(
      '<p><a href="_assets/Report%20%231.pdf#page=2">R</a></p>',
      null, '/Users/alice/C# Notes/doc.md',
      { workspaceFolderOverride: '/Users/alice/C# Notes', readBytes: async (p) => (p === '/Users/alice/C# Notes/_assets/Report #1.pdf' ? okPayload : null) },
    );
    assert.equal(hashRes.embeddedCount, 1);
    assert.ok(hashRes.html.includes('download="Report #1.pdf"') && hashRes.html.includes('data:application/pdf;base64,'));

    const libRs = fs.readFileSync(path.join(APP_ROOT, 'src-tauri/src/lib.rs'), 'utf8');
    const runnerRs = fs.readFileSync(path.join(APP_ROOT, 'src-tauri/src/runner.rs'), 'utf8');
    assert.ok(libRs.includes('commands::embed_pdf_attachments,') && runnerRs.includes('commands::embed_pdf_attachments,'));
  });
});
