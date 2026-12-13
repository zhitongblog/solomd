import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compactExcalidrawSceneJson,
  excalidrawLangCodeFor,
  findExcalidrawFences,
  isExcalidrawPath,
  isExcalidrawTab,
  isStandaloneExcalidrawFile,
  parseExcalidrawScene,
  renderExcalidrawSvg,
  replaceExcalidrawFence,
} from './excalidraw.ts';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Gitee #IK9BC3: isExcalidrawPath & isStandaloneExcalidrawFile detect .excalidraw variants', () => {
  assert.equal(isExcalidrawPath('diagram.excalidraw'), true);
  assert.equal(isExcalidrawPath('_assets/arch.excalidraw.png'), true);
  assert.equal(isExcalidrawPath('_assets/arch.excalidraw.svg'), true);
  assert.equal(isExcalidrawPath('notes.md'), false);

  assert.equal(isStandaloneExcalidrawFile('diagram.excalidraw'), true);
  assert.equal(isStandaloneExcalidrawFile('diagram.excalidraw.json'), true);
  assert.equal(isStandaloneExcalidrawFile('diagram.excalidraw.png'), false);
  assert.equal(isExcalidrawTab({ fileName: 'flow.excalidraw', filePath: '/vault/flow.excalidraw' }), true);
  assert.equal(isExcalidrawTab({ fileName: 'flow.md', filePath: '/vault/flow.md' }), false);
});

test('Gitee #IK9BC3: parseExcalidrawScene and renderExcalidrawSvg render shapes, arrows, rotation, and text', () => {
  const raw = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'r1',
        type: 'rectangle',
        x: 10,
        y: 20,
        width: 120,
        height: 60,
        strokeColor: '#1e1e1e',
        backgroundColor: '#a5d8ff',
        strokeStyle: 'dashed',
      },
      { id: 't1', type: 'text', x: 30, y: 40, width: 80, text: '架构模块 A', fontSize: 16, textAlign: 'center' },
      { id: 'a1', type: 'arrow', x: 130, y: 50, points: [[0, 0], [80, 0]] },
    ],
  });
  const scene = parseExcalidrawScene(raw);
  assert.ok(scene);
  assert.equal(scene.elements.length, 3);

  const svg = renderExcalidrawSvg(raw);
  assert.ok(svg.startsWith('<svg class="solomd-excalidraw"'));
  assert.ok(svg.includes('<rect x="10" y="20"'));
  // Default #1e1e1e ink maps to currentColor for crisp contrast across all 5 dark themes + light themes
  assert.ok(svg.includes('stroke="currentColor"'));
  assert.ok(svg.includes('stroke-dasharray="8 6"'));
  assert.ok(svg.includes('text-anchor="middle"'));
  assert.ok(svg.includes('架构模块 A'));
  assert.match(svg, /marker-end="url\(#excalidraw-arrow-[a-z0-9]+\)"/);

  // Custom non-white canvas background preserves explicit background rect and #1e1e1e ink
  const customBgSvg = renderExcalidrawSvg(
    JSON.stringify({
      type: 'excalidraw',
      version: 2,
      appState: { viewBackgroundColor: '#fff9db' },
      elements: [{ id: 'r2', type: 'rectangle', x: 0, y: 0, width: 80, height: 40, strokeColor: '#1e1e1e' }],
    }),
  );
  assert.ok(customBgSvg.includes('fill="#fff9db"'));
  assert.ok(customBgSvg.includes('stroke="#1e1e1e"'));
});

test('findExcalidrawFences & replaceExcalidrawFence splice Excalidraw blocks cleanly by id or index', () => {
  const doc = [
    '# Title',
    '',
    '```excalidraw',
    '{"type":"excalidraw","elements":[{"id":"a","type":"rectangle","x":0,"y":0}]}',
    '```',
    '',
    '- List item:',
    '  ```excalidraw id="ex-second"',
    '  {}',
    '  ```',
    '',
    'Footer',
  ].join('\n');

  const fences = findExcalidrawFences(doc);
  assert.equal(fences.length, 2);
  assert.equal(fences[0].boardId, '');
  assert.equal(fences[1].boardId, 'ex-second');
  assert.equal(fences[1].indent, '  ');

  const nextSecond = JSON.stringify({ type: 'excalidraw', version: 2, elements: [{ id: 'b', type: 'ellipse', x: 10, y: 10 }] }, null, 2);
  const updated = replaceExcalidrawFence(doc, { fenceIndex: 0, boardId: 'ex-second' }, nextSecond);
  assert.ok(updated.includes('# Title\n\n```excalidraw\n{"type":"excalidraw","elements":[{"id":"a","type":"rectangle","x":0,"y":0}]}\n```'));
  assert.ok(updated.includes('  ```excalidraw id="ex-second"\n  {\n    "type": "excalidraw"'));
  assert.ok(updated.endsWith('\n\nFooter'));
});

test('compactExcalidrawSceneJson strips deleted elements and unreferenced binary files', () => {
  const raw = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'img-keep', type: 'image', x: 0, y: 0, fileId: 'f-keep', isDeleted: false },
      { id: 'img-del', type: 'image', x: 0, y: 0, fileId: 'f-gone', isDeleted: true },
    ],
    appState: {
      viewBackgroundColor: '#fffce8',
      gridModeEnabled: true,
      scrollX: 999,
      scrollY: -400,
    },
    files: {
      'f-keep': { id: 'f-keep', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA' },
      'f-gone': { id: 'f-gone', mimeType: 'image/png', dataURL: 'data:image/png;base64,BBBB' },
    },
  });

  const compacted = JSON.parse(compactExcalidrawSceneJson(raw));
  assert.equal(compacted.elements.length, 1);
  assert.equal(compacted.elements[0].id, 'img-keep');
  assert.equal(compacted.appState.viewBackgroundColor, '#fffce8');
  assert.equal(compacted.appState.gridModeEnabled, true);
  assert.equal(compacted.appState.scrollX, undefined);
  assert.ok(compacted.files['f-keep']);
  assert.equal(compacted.files['f-gone'], undefined);
});

test('excalidrawLangCodeFor maps SoloMD locales to Excalidraw locale codes', () => {
  assert.equal(excalidrawLangCodeFor('zh'), 'zh-CN');
  assert.equal(excalidrawLangCodeFor('en'), 'en');
  assert.equal(excalidrawLangCodeFor('ja'), 'ja-JP');
  assert.equal(excalidrawLangCodeFor('ko'), 'ko-KR');
  assert.equal(excalidrawLangCodeFor('de'), 'de-DE');
  assert.equal(excalidrawLangCodeFor('uk'), 'uk-UA');
});

test('Interactive Excalidraw editor plugin is lazy-loaded and wired across all editing & preview modes', () => {
  const appVue = fs.readFileSync(path.join(SRC_ROOT, 'App.vue'), 'utf8');
  const overlayVue = fs.readFileSync(path.join(SRC_ROOT, 'components/ExcalidrawOverlay.vue'), 'utf8');
  const fileViewVue = fs.readFileSync(path.join(SRC_ROOT, 'components/ExcalidrawFileView.vue'), 'utf8');
  const editorVue = fs.readFileSync(path.join(SRC_ROOT, 'components/Editor.vue'), 'utf8');
  const previewVue = fs.readFileSync(path.join(SRC_ROOT, 'components/Preview.vue'), 'utf8');
  const cmLive = fs.readFileSync(path.join(SRC_ROOT, 'lib/cm-live-blocks.ts'), 'utf8');
  const runtime = fs.readFileSync(path.join(SRC_ROOT, 'lib/excalidraw-runtime.ts'), 'utf8');

  assert.ok(appVue.includes('<ExcalidrawOverlay />'), 'App.vue must mount ExcalidrawOverlay');
  assert.ok(runtime.includes("import('@excalidraw/excalidraw')"), 'excalidraw-runtime must lazy-import @excalidraw/excalidraw');
  assert.ok(overlayVue.includes("themeFamily(settings.theme) === 'dark'"), 'ExcalidrawOverlay must use themeFamily() for all 5 dark themes');
  assert.ok(fileViewVue.includes("themeFamily(settings.theme) === 'dark'"), 'ExcalidrawFileView must use themeFamily() for all 5 dark themes');
  assert.ok(cmLive.includes('solomd:excalidraw-open'), 'CodeMirror ExcalidrawWidget must dispatch solomd:excalidraw-open');
  assert.ok(editorVue.includes('solomd:excalidraw-open'), 'Windows Plain Editor must dispatch solomd:excalidraw-open');
  assert.ok(previewVue.includes('solomd:excalidraw-open'), 'Preview pane must dispatch solomd:excalidraw-open');
});
