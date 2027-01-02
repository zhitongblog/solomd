import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectLocalAttachments,
  inlineLocalAttachments,
  resolveLocalAttachmentHref,
  type BinaryReader,
} from './image-resolve.ts';
import { buildStandaloneHtml } from './html-export.ts';

const NOTE = 'D:/notes/结算/月度对账.md';

function fakeDisk(files: Record<string, Uint8Array | string>) {
  const reads: string[] = [];
  const read: BinaryReader = async (path) => {
    reads.push(path);
    const entry = files[path];
    if (entry === undefined) return null;
    return typeof entry === 'string' ? new TextEncoder().encode(entry) : entry;
  };
  return { read, reads };
}

function decodeDataUrl(url: string): { mime: string; bytes: Uint8Array } {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  assert.ok(match, `not a base64 data URL: ${url.slice(0, 50)}`);
  return { mime: match[1], bytes: new Uint8Array(Buffer.from(match[2], 'base64')) };
}

const hrefOf = (html: string): string => /<a[^>]*\bhref="([^"]*)"/.exec(html)?.[1] ?? '';

test('#1015: local attachment links are embedded as Base64 data URLs with a download attribute', async () => {
  const zipPath = 'D:/notes/结算/_assets/en it.dict.zip';
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  const { read, reads } = fakeDisk({ [zipPath]: zipBytes });
  const html = await inlineLocalAttachments(
    '<p><a href="_assets/en%20it.dict.zip">en it.dict.zip</a></p>',
    null,
    NOTE,
    read,
  );

  assert.deepEqual(reads, [zipPath]);
  const { mime, bytes } = decodeDataUrl(hrefOf(html));
  assert.equal(mime, 'application/zip');
  assert.deepEqual([...bytes], [...zipBytes]);
  assert.match(html, /download="en it\.dict\.zip"/);
  assert.doesNotMatch(html, /file:\/\/\/|tauri\.localhost/);
  // Label and surrounding markup survive.
  assert.match(html, />en it\.dict\.zip<\/a>/);
});

test('#1015: unreadable attachments, remote links, anchors and custom schemes stay untouched', async () => {
  const { read, reads } = fakeDisk({});
  const html = [
    '<a href="https://example.com/a.pdf">remote</a>',
    '<a href="#section">anchor</a>',
    '<a href="data:application/pdf;base64,AAAA">data</a>',
    '<a href="obsidian://open?vault=x">obsidian</a>',
    '<a href="vscode://file/x">vscode</a>',
    '<a href="zotero://select/items/1">zotero</a>',
    '<a href="javascript:alert(1)">js</a>',
    '<a data-href="missing.pdf" href="https://example.com/b">attr</a>',
    '<a href="missing.pdf">missing</a>',
  ].join('');
  assert.equal(await inlineLocalAttachments(html, null, NOTE, read), html);
  assert.deepEqual(reads, ['D:/notes/结算/missing.pdf']);
  assert.equal(resolveLocalAttachmentHref('obsidian://open?vault=x', null, NOTE), null);
  assert.equal(resolveLocalAttachmentHref('javascript:alert(1)', null, NOTE), null);
});

test('#1015: unknown attachment extensions fall back to application/octet-stream and keep existing download attr', async () => {
  const { read } = fakeDisk({ 'D:/notes/结算/_assets/raw.bin': new Uint8Array([9, 8, 7]) });
  const html = await inlineLocalAttachments(
    '<a download="custom.bin" href="_assets/raw.bin">raw</a>',
    null,
    NOTE,
    read,
  );
  assert.equal(decodeDataUrl(hrefOf(html)).mime, 'application/octet-stream');
  assert.match(html, /download="custom\.bin"/);
  assert.doesNotMatch(html, /download="raw\.bin"/);
});

test('#1015: absolute file:// links resolve and collect for PDF embedding', () => {
  assert.deepEqual(resolveLocalAttachmentHref('file:///D:/notes/结算/_assets/a.pdf', null, NOTE), {
    name: 'a.pdf',
    path: 'D:/notes/结算/_assets/a.pdf',
    rawPath: 'file:///D:/notes/结算/_assets/a.pdf',
  });
  const html = [
    '<a href="_assets/a.pdf">a</a>',
    '<a href="./_assets/a.pdf">a again</a>',
    '<a href="_assets/b.zip">b</a>',
  ].join('');
  assert.deepEqual(collectLocalAttachments(html, null, NOTE), [
    { name: 'a.pdf', path: 'D:/notes/结算/_assets/a.pdf' },
    { name: 'b.zip', path: 'D:/notes/结算/_assets/b.zip' },
  ]);
});

test('#1015: standalone HTML export embeds local attachments as clickable Base64 links', async () => {
  const zipPath = 'D:/notes/结算/_assets/en it.dict.zip';
  const { read } = fakeDisk({ [zipPath]: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
  const html = await buildStandaloneHtml({
    content: '# 附件\n\n[en it.dict.zip](_assets/en%20it.dict.zip)\n\n[远程](https://example.com/a.pdf)',
    title: '附件文档',
    filePath: NOTE,
    readBytes: read,
  });

  const attachmentHref = /<a[^>]*href="(data:application\/zip;base64,[^"]*)"[^>]*>/i.exec(html)?.[1];
  assert.ok(attachmentHref, 'expected embedded attachment href');
  assert.deepEqual([...decodeDataUrl(attachmentHref).bytes], [0x50, 0x4b, 0x03, 0x04]);
  assert.match(html, /download="en it\.dict\.zip"/);
  assert.match(html, /href="https:\/\/example\.com\/a\.pdf"/);
  assert.doesNotMatch(html, /href="file:\/\/\/D:\/notes/);
});
