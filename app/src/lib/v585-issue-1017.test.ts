/**
 * Regression tests for #1017 — switching between documents in the same tab
 * strip must remember each document's own scroll position and outline line.
 *
 * Root cause: Preview.vue treated the source change of a tab switch as an
 * external same-tab reload, captured the still-mounted outgoing article's
 * reading anchor under the incoming tab id, and then restored that anchor on
 * the incoming document. The outline's preview topline was also not cleared
 * on tab switch, so it carried the previous document's heading over.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  isSameTabReload,
  previewScrollMemory,
  tabCaretMemory,
  tabTopLineMemory,
  tabViewportAnchorMemory,
} from './scroll-memory.ts';

const SRC_DIR = path.resolve(import.meta.dirname, '..');

function readSource(rel: string): string {
  return fs.readFileSync(path.resolve(SRC_DIR, rel), 'utf8');
}

test('#1017 — isSameTabReload distinguishes same-tab reloads from tab switches', () => {
  assert.equal(isSameTabReload('tab-a', 'tab-a'), true);
  assert.equal(isSameTabReload('tab-a', 'tab-b'), false);
  assert.equal(isSameTabReload(undefined, 'tab-b'), false);
  assert.equal(isSameTabReload('tab-a', undefined), false);
});

test('#1017 — per-tab scroll/caret/anchor memories stay isolated between documents', () => {
  const ids = ['tab-1017-a', 'tab-1017-b'];
  for (const id of ids) {
    tabCaretMemory.delete(id);
    previewScrollMemory.delete(id);
    tabTopLineMemory.delete(id);
    tabViewportAnchorMemory.delete(id);
  }
  try {
    tabCaretMemory.set('tab-1017-a', { caret: 1200, scrollTop: 520, anchorPos: 1200, anchorViewportTop: 90 });
    tabCaretMemory.set('tab-1017-b', { caret: 40, scrollTop: 12, anchorPos: 40, anchorViewportTop: 8 });
    previewScrollMemory.set('tab-1017-a', 1180);
    previewScrollMemory.set('tab-1017-b', 64);
    tabTopLineMemory.set('tab-1017-a', 88);
    tabTopLineMemory.set('tab-1017-b', 5);
    tabViewportAnchorMemory.set('tab-1017-a', { line: 88, offsetTop: 42 });
    tabViewportAnchorMemory.set('tab-1017-b', { line: 5, offsetTop: 8 });

    assert.deepEqual(tabCaretMemory.get('tab-1017-a'), {
      caret: 1200,
      scrollTop: 520,
      anchorPos: 1200,
      anchorViewportTop: 90,
    });
    assert.equal(previewScrollMemory.get('tab-1017-a'), 1180);
    assert.equal(tabTopLineMemory.get('tab-1017-b'), 5);
    assert.deepEqual(tabViewportAnchorMemory.get('tab-1017-b'), { line: 5, offsetTop: 8 });
  } finally {
    for (const id of ids) {
      tabCaretMemory.delete(id);
      previewScrollMemory.delete(id);
      tabTopLineMemory.delete(id);
      tabViewportAnchorMemory.delete(id);
    }
  }
});

test('#1017 — Preview does not capture the outgoing tab anchor on a tab switch', () => {
  const src = readSource('components/Preview.vue');
  assert.ok(src.includes('isSameTabReload,'), 'Preview must import isSameTabReload');

  const sourceWatch = src.slice(
    src.indexOf('() => [props.source, props.tabId] as const,'),
    src.indexOf('watch(html, async () => {'),
  );
  assert.ok(sourceWatch.length > 0, 'Preview must watch source together with tabId');
  assert.match(
    sourceWatch,
    /if \(!isSameTabReload\(prevTabId, nextTabId\)\) \{[\s\S]*?pendingSourceReloadAnchor = null;[\s\S]*?return;/,
    'tab switch must discard the reload anchor instead of capturing the old DOM',
  );
  assert.ok(
    sourceWatch.indexOf('isSameTabReload(prevTabId, nextTabId)') <
      sourceWatch.indexOf('capturePreviewReadingAnchor()'),
    'tab-change guard must run before capturePreviewReadingAnchor',
  );

  const tabIdWatch = src.slice(
    src.indexOf('() => props.tabId,'),
    src.indexOf('// #820 — Capture the user'),
  );
  assert.ok(
    tabIdWatch.includes('pendingSourceReloadAnchor = null;'),
    'tabId watcher must clear any pending reload anchor',
  );

  assert.match(
    src,
    /if \(reloadAnchor && reloadAnchor\.tabId === activeTabId && props\.tabId === activeTabId && !userScrolledDuringRender\)/,
    'post-render anchor restore must verify the tab is still active',
  );
});

test('#1017 — outline preview topline resets on tab switch and ignores stale tab events', () => {
  const app = readSource('App.vue');
  const switchWatch = app.slice(
    app.indexOf('watch([() => tabs.activeId, () => tiles.focusedPaneId]'),
    app.indexOf('const outlineLine = computed('),
  );
  assert.ok(switchWatch.includes('previewTopLine.value = null;'), 'tab switch must clear previewTopLine');

  const pane = readSource('components/PaneContent.vue');
  assert.ok(
    pane.includes("detail: { line, paneId: props.paneId, tabId: props.tab?.id }"),
    'preview-topline event must identify the tab that emitted it',
  );
  assert.match(
    app,
    /if \(tabId && tabId !== tabs\.activeId\) return;/,
    'App must ignore preview-topline events from an inactive tab',
  );
});

test('#1017 — Editor content watcher does not re-pin outgoing scroll on plain editor tab switch', () => {
  const editor = readSource('components/Editor.vue');
  const contentWatch = editor.slice(
    editor.indexOf('() => props.tab.content,'),
    editor.indexOf('() => [settings.theme, !!settings.customCssPath]'),
  );
  assert.ok(
    contentWatch.includes("if ((next || '').replace(/\\r\\n?/g, '\\n') === plainText.value) return;"),
    'plain editor content sync must no-op when the tab switch already loaded this document',
  );
  assert.ok(
    contentWatch.indexOf("=== plainText.value) return;") <
      contentWatch.indexOf('syncPlainEditorFromStore(next, true)'),
    'no-op guard must run before syncPlainEditorFromStore',
  );
});

test('#1017 — Outline re-centers the active heading on tab switch even at the same index', () => {
  const outline = readSource('components/Outline.vue');
  assert.match(
    outline,
    /watch\(\[activeIndex, \(\) => activeMarkdownTab\.value\?\.id\], async \(\) => \{/,
    'Outline auto-scroll watcher must also react to the active tab id',
  );
});
