import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../../..');

test('#1016: dropping a zip onto the editor inserts it as an attachment instead of opening it', () => {
  const appVue = fs.readFileSync(path.join(ROOT, 'app/src/App.vue'), 'utf8');
  assert.match(appVue, /const ATTACHMENT_DROP_EXTS = new Set\(\['zip'\]\);/);
  assert.match(appVue, /IMAGE_DROP_EXTS\.has\(ext\) \|\| ATTACHMENT_DROP_EXTS\.has\(ext\)/);

  // The attachment route reuses insertImageFromPath: non-image files are
  // copied into the note's attachments folder and inserted as `[name](url)`.
  const cm = fs.readFileSync(path.join(ROOT, 'app/src/lib/cm-image-paste.ts'), 'utf8');
  assert.match(cm, /if \(rawExt && !isImageExtension\(rawExt\)\)/);
  assert.match(cm, /toAttachmentMarkdownLink\(local\.insertText, filename\)/);
});

test('#1016: zip drops are routed before openPath so they never open as a tab or fail conversion', () => {
  const appVue = fs.readFileSync(path.join(ROOT, 'app/src/App.vue'), 'utf8');
  const block = appVue.slice(appVue.indexOf('onDragDropEvent'));
  const routeIdx = block.indexOf('ATTACHMENT_DROP_EXTS.has(ext)');
  const openIdx = block.indexOf('await files.openPath(path, { bypassNewWindow: true })');
  assert.ok(routeIdx >= 0 && openIdx > routeIdx, 'attachment check must precede openPath');
  assert.match(block.slice(0, openIdx), /continue;/);
});
