import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  eventToCombo,
  normalizeCombo,
  resolveBindings,
  setLayoutMapForTest,
} from './keybindings.ts';
import { extractHrefFragment, localPathFromHref } from './link-open.ts';
import { ALLOWED_URI_REGEXP } from './sanitize-html.ts';

const SRC_DIR = resolve(import.meta.dirname, '..');

function keyEv(partial: Partial<KeyboardEvent> & { altGraph?: boolean }): KeyboardEvent {
  const { altGraph, ...rest } = partial;
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    getModifierState: (state: string) => state === 'AltGraph' && Boolean(altGraph),
    ...rest,
  } as KeyboardEvent;
}

test('#1004: Ctrl+S and Ctrl+Shift+S work on Cyrillic, Ukrainian, and Greek keyboard layouts', () => {
  const prev = new Map<string, string>([['KeyS', 'ы']]);
  setLayoutMapForTest(prev);
  try {
    const winBindings = resolveBindings({}, 'windows');

    // Russian Cyrillic layout: physical S produces 'ы' / 'Ы'
    const ctrlS = eventToCombo(keyEv({ key: 'ы', code: 'KeyS', ctrlKey: true }));
    assert.equal(ctrlS, 'Mod+S');
    assert.equal(winBindings.get(normalizeCombo(ctrlS!)), 'file.save');

    const ctrlShiftS = eventToCombo(
      keyEv({ key: 'Ы', code: 'KeyS', ctrlKey: true, shiftKey: true }),
    );
    assert.equal(ctrlShiftS, 'Mod+Shift+S');
    assert.equal(winBindings.get(normalizeCombo(ctrlShiftS!)), 'file.saveAs');

    // Ctrl+C resolves to Mod+C so STANDARD_EDITING_CHORDS leaves native copy intact
    assert.equal(eventToCombo(keyEv({ key: 'с', code: 'KeyC', ctrlKey: true })), 'Mod+C');

    // Ukrainian layout: physical S produces 'і'
    assert.equal(eventToCombo(keyEv({ key: 'і', code: 'KeyS', ctrlKey: true })), 'Mod+S');

    // Greek layout: physical S produces 'σ'
    assert.equal(eventToCombo(keyEv({ key: 'σ', code: 'KeyS', ctrlKey: true })), 'Mod+S');
  } finally {
    setLayoutMapForTest(null);
  }

  // AltGr printable symbols on European layouts must NOT coerce into app shortcuts
  assert.notEqual(
    eventToCombo(
      keyEv({ key: 'ł', code: 'KeyL', ctrlKey: true, altKey: true, altGraph: true }),
    ),
    'Mod+Alt+L',
  );
  assert.notEqual(
    eventToCombo(
      keyEv({ key: 'µ', code: 'KeyM', ctrlKey: true, altKey: true, altGraph: true }),
    ),
    'Mod+Alt+M',
  );

  // German QWERTZ layout swap must stay intact (ASCII event.key still wins)
  setLayoutMapForTest(new Map<string, string>([['KeyZ', 'y'], ['KeyY', 'z']]));
  try {
    assert.equal(eventToCombo(keyEv({ key: 'y', code: 'KeyZ', ctrlKey: true })), 'Mod+Y');
    assert.equal(eventToCombo(keyEv({ key: 'z', code: 'KeyY', ctrlKey: true })), 'Mod+Z');
  } finally {
    setLayoutMapForTest(null);
  }

  // Windows Plain-Block Editor (plainModLetter) also resolves non-Latin layouts
  const editorVue = readFileSync(resolve(SRC_DIR, 'components/Editor.vue'), 'utf8');
  assert.match(
    editorVue,
    /function plainModLetter[\s\S]*?if \(\/\^Key\[A-Z\]\$\/\.test\(event\.code\)\)[\s\S]*?layoutLetterForCode\(event\.code\)\.toLowerCase\(\)/,
  );
});

test('#1002: SnippetsPanel uses container-responsive 2-column grid for metadata controls and logical text alignment', () => {
  const vue = readFileSync(resolve(SRC_DIR, 'components/SnippetsPanel.vue'), 'utf8');
  assert.ok(vue.includes('class="snippets-panel__meta-grid"'));
  assert.match(vue, /\.snippets-panel__modal-body\s*\{[\s\S]*?container-type:\s*inline-size;/);
  assert.match(vue, /\.snippets-panel__meta-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(vue, /@container\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.snippets-panel__meta-grid\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.match(vue, /\.snippets-panel__field\s*\{[\s\S]*?min-width:\s*0;/);
  assert.match(vue, /\.snippets-panel__field input\s*\{[\s\S]*?height:\s*30px;/);
  assert.match(vue, /\.snippets-panel__shortcut-rec\s*\{[\s\S]*?text-align:\s*start;/);
});

test('#1001: Toolbar text labels remain active when docked in the titlebar and collapse before clipping', () => {
  const vue = readFileSync(resolve(SRC_DIR, 'components/Toolbar.vue'), 'utf8');
  assert.doesNotMatch(vue, /toolbarShowLabels\s*&&\s*(?:!isNarrow\s*&&\s*)?!dockInTitlebar/);
  assert.match(vue, /'toolbar--with-labels':\s*settings\.toolbarShowLabels\s*&&\s*!isNarrow,/);
  assert.match(
    vue,
    /\.toolbar__dock-wrap--in-titlebar\.toolbar--with-labels\s*:deep\(\.icon-btn\)\s*\{[\s\S]*?width:\s*auto;/,
  );
  assert.match(
    vue,
    /@media\s*\(max-width:\s*1280px\)[\s\S]*?toolbar__dock-wrap--in-titlebar\.toolbar--with-labels\s+\.icon-btn__label/,
  );
  assert.match(
    vue,
    /@media\s*\(max-width:\s*1080px\)[\s\S]*?toolbar__dock-wrap--in-titlebar\.toolbar--with-labels\s+:deep\(\.icon-btn__label\)/,
  );
});

test('#1000: ALLOWED_URI_REGEXP preserves markdown-it percent-encoded Windows paths while blocking dangerous schemes', () => {
  assert.equal(ALLOWED_URI_REGEXP.test('D:%5Cdata%5Cfoo.md'), true);
  assert.equal(ALLOWED_URI_REGEXP.test('d:%5cdata%5cfoo.md#%E6%A0%87%E9%A2%98'), true);
  assert.equal(ALLOWED_URI_REGEXP.test('D:\\data\\foo.md'), true);
  assert.equal(ALLOWED_URI_REGEXP.test('D:/data/foo.md'), true);
  assert.equal(ALLOWED_URI_REGEXP.test('%5C%5Cserver%5Cshare%5Cfile.md'), true);
  assert.equal(ALLOWED_URI_REGEXP.test('file:///D:/data/foo.md'), true);

  assert.equal(ALLOWED_URI_REGEXP.test('javascript:alert(1)'), false);
  assert.equal(ALLOWED_URI_REGEXP.test('vbscript:msgbox(1)'), false);
  assert.equal(ALLOWED_URI_REGEXP.test('data:text/html,<script>alert(1)</script>'), false);
});

test('#1000: localPathFromHref parses Windows, percent-encoded, UNC, POSIX, and file:// links without truncating %3F or double-decoding', () => {
  assert.deepEqual(
    localPathFromHref('D:%5Cdata%5C%E4%B8%AA%E4%BA%BA%E7%AC%94%E8%AE%B0%5C2026-11-02.md'),
    { path: 'D:\\data\\个人笔记\\2026-11-02.md', anchor: undefined },
  );
  assert.deepEqual(
    localPathFromHref('D:\\data\\个人笔记\\2026-11-02.md#标题'),
    { path: 'D:\\data\\个人笔记\\2026-11-02.md', anchor: '标题' },
  );
  assert.deepEqual(
    localPathFromHref('D:%5Cdata%5C%E4%B8%AA%E4%BA%BA%E7%AC%94%E8%AE%B0%5C2026-11-02.md#%E6%A0%87%E9%A2%98'),
    { path: 'D:\\data\\个人笔记\\2026-11-02.md', anchor: '标题' },
  );
  assert.deepEqual(
    localPathFromHref('file:///D:/data/2026-11-02.md#%E6%A0%87%E9%A2%98'),
    { path: 'D:\\data\\2026-11-02.md', anchor: '标题' },
  );
  assert.deepEqual(
    localPathFromHref('%5C%5Cserver%5Cshare%5Cdoc.pdf'),
    { path: '\\\\server\\share\\doc.pdf', anchor: undefined },
  );
  assert.deepEqual(
    localPathFromHref('/Users/alex/Notes/doc.md#Intro'),
    { path: '/Users/alex/Notes/doc.md', anchor: 'Intro' },
  );
  // Percent-encoded `%3F` stays in filename; raw `?query` is stripped before decoding
  assert.deepEqual(
    localPathFromHref('/tmp/foo%3Fbar.md'),
    { path: '/tmp/foo?bar.md', anchor: undefined },
  );
  assert.deepEqual(
    localPathFromHref('/tmp/foo.md?v=1#foo%2520bar'),
    { path: '/tmp/foo.md', anchor: 'foo%20bar' },
  );
  assert.equal(localPathFromHref('https://solomd.app/docs'), null);
  assert.equal(localPathFromHref('//cdn.example.com/a.js'), null);
  assert.equal(localPathFromHref('./relative/note.md#sec'), null);

  assert.deepEqual(extractHrefFragment('notes/a.md#%E6%A0%87%E9%A2%98'), {
    pathPart: 'notes/a.md',
    anchor: '标题',
  });

  // Verify PaneContent skips double-decoding when detail.decoded is true and checks targetPath
  const paneVue = readFileSync(resolve(SRC_DIR, 'components/PaneContent.vue'), 'utf8');
  assert.ok(paneVue.includes('if (!detail.decoded)'));
  assert.ok(paneVue.includes('detail.targetPath'));
  // Verify link-open allocates sequence before awaiting openLinkedFile and guards opened === true
  const linkOpenTs = readFileSync(resolve(SRC_DIR, 'lib/link-open.ts'), 'utf8');
  assert.match(linkOpenTs, /const seq = beginAnchorJump\(\);[\s\S]*?openLinkedFile[\s\S]*?opened !== true \|\| seq !== pendingAnchorJumpSeq/);
});
