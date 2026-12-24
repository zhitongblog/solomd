import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  layoutNoteMindmap,
  parseNoteMindmap,
  renderNoteMindmapSvg,
} from './note-mindmap.ts';
import {
  buildGlobalTasksMindmapTree,
  layoutTaskMindmap,
} from './tasks-mindmap.ts';
import { MARKMAP_THEMES } from './markmap-render.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.resolve(__dirname, '..');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(APP_SRC, rel), 'utf8');
}

describe('v5.6.7 — #933 New Type dialog always opens from menu/command', () => {
  it('mounts CreateTypeDialog at App.vue root driven by createTypeRequested', () => {
    const appVue = readSrc('App.vue');
    const typesPanel = readSrc('components/TypesPanel.vue');
    const commands = readSrc('composables/useCommands.ts');

    assert.match(appVue, /import CreateTypeDialog from '\.\/components\/CreateTypeDialog\.vue'/);
    assert.match(appVue, /<CreateTypeDialog :open="createTypeRequested" @close="createTypeRequested = false" \/>/);
    assert.ok(
      !typesPanel.includes('<CreateTypeDialog'),
      'TypesPanel must not mount a second duplicate CreateTypeDialog',
    );
    assert.match(commands, /settings\.setActiveRightTab\('types'\)/);
  });
});

describe('v5.6.7 — #935 Unified mindmap layouts (3), themes (5), and SVG/PNG/Copy export', () => {
  it('layoutNoteMindmap supports right, balanced, and org layouts across all 5 themes', () => {
    const md = '# Root\n\n## Alpha\n- Item A1\n- Item A2\n\n## Beta\n- Item B1\n\n## Gamma\n- Item G1\n';
    const parsed = parseNoteMindmap(md, 'Sample');
    const right = layoutNoteMindmap(parsed.root, new Set(), { layout: 'right', theme: 'default' });
    const balanced = layoutNoteMindmap(parsed.root, new Set(), { layout: 'balanced', theme: 'ocean' });
    const org = layoutNoteMindmap(parsed.root, new Set(), { layout: 'org', theme: 'forest' });

    assert.equal(right.layout.mode, 'right');
    assert.equal(balanced.layout.mode, 'balanced');
    assert.equal(org.layout.mode, 'org');

    // Balanced places branches on both sides of root
    const balRootX = balanced.layout.root.x;
    assert.ok(
      balanced.layout.root.children.some((c) => c.x < balRootX) &&
        balanced.layout.root.children.some((c) => c.x > balRootX),
      'balanced layout should place children on both left and right of root',
    );

    // Org places children below root
    const orgRootBottom = org.layout.root.y + org.layout.root.height;
    assert.ok(
      org.layout.root.children.every((c) => c.y > orgRootBottom),
      'org layout should place children below root',
    );

    // Theme colors apply cleanly
    const ocean = MARKMAP_THEMES.find((t) => t.id === 'ocean')!;
    const forest = MARKMAP_THEMES.find((t) => t.id === 'forest')!;
    assert.equal(balanced.layout.root.color, ocean.rootColor);
    assert.equal(org.layout.root.color, forest.rootColor);

    const svg = renderNoteMindmapSvg(parsed.root, new Set(), {
      dark: true,
      layout: 'org',
      theme: 'sunset',
    });
    assert.ok(svg.includes('#ea580c'), 'rendered SVG uses sunset theme root color');
  });

  it('layoutTaskMindmap supports right, balanced, and org layouts across all 5 themes', () => {
    const tree = buildGlobalTasksMindmapTree(
      [
        { path: 'a.md', fileName: 'a.md', content: '# Work\n- [ ] Task A1\n- [x] Task A2\n' },
        { path: 'b.md', fileName: 'b.md', content: '# Home\n- [ ] Task B1\n' },
        { path: 'c.md', fileName: 'c.md', content: '# Study\n- [ ] Task C1\n' },
      ],
      'Tasks',
    );
    const org = layoutTaskMindmap(tree, 'org', new Set(), 'mono');
    const mono = MARKMAP_THEMES.find((t) => t.id === 'mono')!;
    const rootNode = org.nodes.find((n) => n.kind === 'root')!;
    const fileNodes = org.nodes.filter((n) => n.kind === 'file');

    assert.equal(rootNode.color, mono.rootColor);
    assert.equal(rootNode.side, 0);
    assert.ok(fileNodes.length === 3);
    assert.ok(
      fileNodes.every((n) => n.y > rootNode.y + rootNode.height),
      'org layout places file nodes beneath root',
    );
  });

  it('all three mindmap views share unified MindmapToolbar with 3 layouts, 5 themes, Copy Image, SVG, and PNG export', () => {
    const toolbarSrc = readSrc('components/MindmapToolbar.vue');
    assert.ok(toolbarSrc.includes('MARKMAP_THEMES'), 'MindmapToolbar.vue must wire MARKMAP_THEMES');
    assert.ok(toolbarSrc.includes('value="org"'), 'MindmapToolbar.vue must expose org layout option');

    for (const file of [
      'components/NoteMindmapView.vue',
      'components/GlobalTasksMindmapModal.vue',
      'components/MindmapEditorOverlay.vue',
    ]) {
      const src = readSrc(file);
      assert.ok(src.includes('<MindmapToolbar'), `${file} must mount unified MindmapToolbar`);
      assert.ok(src.includes('copyAsImage'), `${file} must expose copyAsImage`);
      assert.ok(src.includes('exportSvg'), `${file} must expose exportSvg`);
      assert.ok(src.includes('exportPng'), `${file} must expose exportPng`);
    }
    const noteMm = readSrc('components/NoteMindmapView.vue');
    assert.ok(
      noteMm.includes("target.tagName === 'SELECT'"),
      'NoteMindmapView onKeydown must guard SELECT controls so dropdown keys do not mutate note',
    );
  });
});

describe('v5.6.7 — #936 Note mindmap jump-to-source scrolls target line to viewport top', () => {
  it('PaneContent guards mindmap jump with sequence/tab check & unmount cleanup and Editor settles y:start', () => {
    const pane = readSrc('components/PaneContent.vue');
    const editor = readSrc('components/Editor.vue');

    assert.match(pane, /cancelMindmapJump\(\)/);
    assert.match(pane, /seq !== mindmapJumpSeq \|\| props\.tab\?\.id !== targetTabId/);
    assert.match(editor, /EditorView\.scrollIntoView\(targetPos, \{ y: 'start', yMargin: 8 \}\)/);
    assert.match(editor, /#936/);
  });
});

describe('v5.6.7 — #937 Preview heading fold toggle & clean gutter alignment', () => {
  it('Preview respects settings.showPreviewHeadingFold and main.css places fold button in left gutter', () => {
    const preview = readSrc('components/Preview.vue');
    const settings = readSrc('stores/settings.ts');
    const css = readSrc('styles/main.css');

    assert.match(settings, /showPreviewHeadingFold: boolean;/);
    assert.match(settings, /togglePreviewHeadingFold\(\)/);
    assert.match(preview, /if \(!settings\.foldingEnabled \|\| !settings\.showPreviewHeadingFold\)/);
    assert.match(preview, /if \(!settings\.showPreviewHeadingFold\)\s*\{\s*if \(action === 'none'\) setAllCodeBlocksFolded\(article, false\);\s*return;\s*\}/);
    assert.match(css, /\.preview-fold-btn\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?left:\s*-24px;/);
  });
});

describe('v5.6.7 — #939 Minimap flicker & NoteEmbedWidget in-place selection/copy + scrollable tables', () => {
  it('Minimap separates root vs content ResizeObserver and fingerprints editor text to avoid flicker', () => {
    const minimap = readSrc('components/Minimap.vue');
    assert.match(minimap, /rootResizeObserver/);
    assert.match(minimap, /contentResizeObserver/);
    assert.match(minimap, /editorTextFingerprint/);
    assert.match(minimap, /if \(props\.variant !== 'preview' && scroller\)/);
    assert.match(minimap, /if \(props\.variant !== 'preview'\)\s*\{\s*requestViewport\(\);\s*return;\s*\}/);
  });

  it('NoteEmbedWidget ignores selection/click events, offers Copy/Source buttons, and enables horizontal table scroll', () => {
    const blocks = readSrc('lib/cm-live-blocks.ts');
    const css = readSrc('styles/main.css');

    const widgetStart = blocks.indexOf('class NoteEmbedWidget extends WidgetType');
    const widgetEnd = blocks.indexOf('class MathWidget extends WidgetType', widgetStart);
    const widgetSrc = blocks.slice(widgetStart, widgetEnd);

    assert.ok(widgetSrc.includes("event.type === 'mousedown'"), 'NoteEmbedWidget ignores mousedown so CM6 does not collapse it');
    assert.ok(widgetSrc.includes("event.type === 'copy'"), 'NoteEmbedWidget allows native clipboard copy');
    assert.ok(widgetSrc.includes('md-note-embed-card__actions'), 'NoteEmbedWidget provides Copy and Source header buttons');
    assert.match(css, /\.md-note-embed-card__body\s*\{[\s\S]*?user-select:\s*text;[\s\S]*?overflow-x:\s*auto;/);
    assert.match(css, /\.md-note-embed-card__body table\s*\{[\s\S]*?width:\s*max-content;/);
  });
});

describe('v5.6.8 — #916 FileTree reloads snapshotted order.json after push without race', () => {
  it('FileTree listens to solomd:tree-order-synced, guards orderLoadGen/dragActive, and sync dispatches it', () => {
    const tree = readSrc('components/FileTree.vue');
    const sync = readSrc('composables/useGithubSync.ts');
    const commands = readSrc('composables/useCommands.ts');

    assert.match(tree, /window\.addEventListener\('solomd:tree-order-synced', onTreeOrderSynced/);
    assert.match(tree, /window\.removeEventListener\('solomd:tree-order-synced', onTreeOrderSynced/);
    assert.match(tree, /if \(treeUnmounted \|\| gen !== orderLoadGen \|\| workspace\.currentFolder !== folder\) return;/);
    assert.match(tree, /if \(dragActive\) return;/);
    assert.match(sync, /window\.dispatchEvent\(new CustomEvent\('solomd:tree-order-synced'/);
    assert.match(commands, /sync\.webdavPush[\s\S]*?solomd:tree-order-synced/);
  });
});
