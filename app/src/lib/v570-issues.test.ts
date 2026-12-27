import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MARKMAP_THEMES,
  contrastTextForHex,
  isValidMarkmapThemeId,
  parseMarkmapMeta,
  renderMarkmapSvg,
} from './markmap-render.ts';
import {
  addChildNoteMindmapNode,
  addSiblingNoteMindmapNode,
  parseNoteMindmap,
  renderNoteMindmapSvg,
} from './note-mindmap.ts';
import {
  MINDMAP_EMOJI_CATEGORIES,
  addEmojiCategory,
  addIconsToCategory,
  cloneDefaultEmojiCategories,
  extractLeadingEmoji,
  hasLeadingEmoji,
  moveIconInCategory,
  parseEmojiTokens,
  prependLeadingEmoji,
  removeEmojiCategory,
  removeIconFromCategory,
  stripLeadingEmoji,
} from './mindmap-emoji.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMP = join(HERE, '..', 'components');

describe('v5.7.0 — #955 High-contrast solid mindmap themes & WCAG contrast', () => {
  it('registers all 11 mindmap themes including the 6 new solid themes', () => {
    const ids = MARKMAP_THEMES.map((t) => t.id);
    for (const id of ['default', 'ocean', 'forest', 'sunset', 'mono', 'moss', 'twilight', 'crimson', 'bauhaus', 'macaron', 'vivid']) {
      assert.ok(ids.includes(id as any), `missing theme ${id}`);
      assert.equal(isValidMarkmapThemeId(id), true);
    }
    assert.equal(isValidMarkmapThemeId('nonexistent'), false);
    assert.equal(isValidMarkmapThemeId(null), false);
    assert.equal(MARKMAP_THEMES.filter((t) => t.solid).length, 6);
  });

  it('computes dark text on bright fills and white text on deep fills', () => {
    assert.equal(contrastTextForHex('#f3d321'), '#111827'); // Vivid yellow
    assert.equal(contrastTextForHex('#e5e7eb'), '#111827'); // Bauhaus light gray
    assert.equal(contrastTextForHex('#6fd0f9'), '#111827'); // Macaron sky blue
    assert.equal(contrastTextForHex('#f2b807'), '#111827'); // Bauhaus yellow
    assert.equal(contrastTextForHex('#486aff'), '#ffffff'); // Vivid royal blue
    assert.equal(contrastTextForHex('#191959'), '#ffffff'); // Twilight navy
    assert.equal(contrastTextForHex('#265834'), '#ffffff'); // Moss deep green
    assert.equal(contrastTextForHex('#18181b'), '#ffffff'); // Bauhaus black
    assert.equal(contrastTextForHex('#aa0e1d'), '#ffffff'); // Crimson red
  });

  it('parses new theme IDs in markmap YAML frontmatter and renders solid SVG cards', () => {
    const src = `---\ntheme: vivid\n---\n# Root\n## Yellow Branch\n## Green Branch`;
    assert.equal(parseMarkmapMeta(src).theme, 'vivid');
    const svg = renderMarkmapSvg(src);
    assert.match(svg, /fill-opacity="1"/);
    assert.match(svg, /fill="#111827"/);
    assert.match(svg, /fill="#ffffff"/);

    const parsed = parseNoteMindmap('# Root\n## Child A\n## Child B', 'note.md');
    const noteSvg = renderNoteMindmapSvg(parsed.root, new Set(), { theme: 'bauhaus' });
    assert.match(noteSvg, /fill-opacity="1"/);
    assert.match(noteSvg, /fill="#ffffff"/);
  });
});

describe('v5.7.0 — #947 Emoji icon panel & leading-only strip', () => {
  it('excludes Windows-broken regional indicator country flag pairs', () => {
    const regionalIndicatorRe = /[\u{1F1E6}-\u{1F1FF}]/u;
    for (const cat of MINDMAP_EMOJI_CATEGORIES) {
      assert.ok(cat.items.length > 0, `empty category ${cat.id}`);
      for (const item of cat.items) {
        assert.equal(regionalIndicatorRe.test(item), false, `country flag leaked into ${cat.id}: ${item}`);
      }
    }
  });

  it('prepends, replaces, and strips ONLY leading emoji while preserving mid/end emojis', () => {
    assert.equal(prependLeadingEmoji('项目计划', '🚀'), '🚀 项目计划');
    assert.equal(prependLeadingEmoji('🔥 项目计划 ⭐', '🚀'), '🚀 项目计划 ⭐');
    assert.equal(stripLeadingEmoji('🔥 项目计划 ⭐'), '项目计划 ⭐');
    assert.equal(stripLeadingEmoji('项目计划 ⭐'), '项目计划 ⭐');
    assert.equal(stripLeadingEmoji('1️⃣ 第一步 🎯'), '第一步 🎯');
    assert.equal(stripLeadingEmoji('👨‍💻 研发任务'), '研发任务');
    assert.equal(stripLeadingEmoji('① 方案一'), '方案一');
    assert.equal(hasLeadingEmoji('🔥 重点'), true);
    assert.equal(hasLeadingEmoji('重点 🔥'), false);
    assert.equal(extractLeadingEmoji('1️⃣ 阶段一'), '1️⃣');
  });
});

describe('v5.7.0 — #954 Hover preview, #947 toolbar/panel & Batch Publish wiring', () => {
  it('wires MindmapFoldPreview across all 3 mindmap components', () => {
    for (const file of ['NoteMindmapView.vue', 'GlobalTasksMindmapModal.vue', 'MindmapEditorOverlay.vue']) {
      const src = readFileSync(join(COMP, file), 'utf8');
      assert.match(src, /MindmapFoldPreview/, `${file} must render MindmapFoldPreview`);
      assert.match(src, /onFoldBadgeEnter/, `${file} must handle badge mouseenter`);
      assert.match(src, /scheduleHideFoldPreview/, `${file} must handle delayed mouseleave`);
      assert.match(src, /hideFoldPreviewImmediate/, `${file} must clear preview on unmount/pan/fold`);
      assert.match(src, /contrastTextForHex/, `${file} must apply WCAG contrast text for solid themes`);
    }
  });

  it('wires MindmapEmojiPanel and remove-icon in editable mindmaps and MindmapToolbar', () => {
    const toolbar = readFileSync(join(COMP, 'MindmapToolbar.vue'), 'utf8');
    assert.match(toolbar, /showEmojiPanel/);
    assert.match(toolbar, /显示\/隐藏图标面板/);
    assert.doesNotMatch(toolbar, /删除图标/);

    const emojiPanel = readFileSync(join(COMP, 'MindmapEmojiPanel.vue'), 'utf8');
    assert.match(emojiPanel, /remove-icon/);
    assert.match(emojiPanel, /删除图标/);

    for (const file of ['NoteMindmapView.vue', 'MindmapEditorOverlay.vue']) {
      const src = readFileSync(join(COMP, file), 'utf8');
      assert.match(src, /MindmapEmojiPanel/, `${file} must include MindmapEmojiPanel`);
      assert.match(src, /applyEmojiToSelected/, `${file} must apply emoji to selected node`);
      assert.match(src, /removeLeadingEmojiFromSelected/, `${file} must strip leading emoji only`);
    }
  });

  it('supports one-click install all plugins & multi-platform batch publish', () => {
    const pluginsV2 = readFileSync(join(COMP, 'PluginsV2Section.vue'), 'utf8');
    assert.match(pluginsV2, /handleInstallAllFromRegistry/);
    assert.match(pluginsV2, /一键安装全部/);

    const publishModal = readFileSync(join(COMP, 'PublishModal.vue'), 'utf8');
    assert.match(publishModal, /selectedKeys/);
    assert.match(publishModal, /selectAllReady/);
    assert.match(publishModal, /runForTargets/);
    assert.match(publishModal, /batchStates/);
  });
});

describe('v5.7.1 — #962 org zoom, #963 list trait inheritance, #964 no h-scroll, #965 custom emoji manager', () => {
  it('#963: Tab (child) and Enter (sibling) inherit task-list and ordered-list traits with CommonMark indent', () => {
    const taskDoc = '# Plan\n- [x] Done task\n- [ ] Active task\n';
    const parsedTask = parseNoteMindmap(taskDoc, 'plan.md');
    const activeTask = parsedTask.root.children[1];
    const sibRes = addSiblingNoteMindmapNode(taskDoc, activeTask, 'Next task', parsedTask);
    assert.ok(sibRes && sibRes.markdown.includes('- [ ] Next task'));
    const childRes = addChildNoteMindmapNode(taskDoc, activeTask, 'Sub task', parsedTask);
    assert.ok(childRes && childRes.markdown.includes('  - [ ] Sub task'));

    const ordDoc = '# Steps\n1. First\n2. Second\n';
    const parsedOrd = parseNoteMindmap(ordDoc, 'steps.md');
    const second = parsedOrd.root.children[1];
    const ordSib = addSiblingNoteMindmapNode(ordDoc, second, 'Third', parsedOrd);
    assert.ok(ordSib && ordSib.markdown.includes('3. Third'));
    const ordChild = addChildNoteMindmapNode(ordDoc, second, 'Substep', parsedOrd);
    // CommonMark §5.2: nested ordered list under `2.` (len 2) requires 3-space indent.
    assert.ok(ordChild && ordChild.markdown.includes('   1. Substep'));

    // Heading with only list children + trailing prose attaches new list item to the list, not after prose.
    const proseDoc = '# Steps\n1. A\n2. B\n\nSome prose.\n';
    const parsedProse = parseNoteMindmap(proseDoc, 'prose.md');
    const headingChild = addChildNoteMindmapNode(proseDoc, parsedProse.root, 'C', parsedProse);
    assert.ok(headingChild);
    assert.ok(headingChild!.markdown.includes('2. B\n3. C\n\nSome prose.'));
  });

  it('#962: switching layout preserves readable zoom, anchors org root, and clamps wide right layouts', () => {
    for (const file of ['NoteMindmapView.vue', 'MindmapEditorOverlay.vue']) {
      const src = readFileSync(join(COMP, file), 'utf8');
      assert.match(src, /if \(zoom\.value < 0\.85\) zoom\.value = 1;/, `${file} must keep readable zoom on layout switch`);
      assert.match(src, /!fitToCanvas && layoutMode\.value === 'org'/, `${file} must anchor org root at top-center`);
      assert.match(src, /!fitToCanvas && layoutMode\.value === 'right'/, `${file} must keep right-layout root visible`);
    }
  });

  it('#964 & #965: emoji panel prevents overflow, isolates modal keyboard/paste, and supports custom icons', () => {
    const panel = readFileSync(join(COMP, 'MindmapEmojiPanel.vue'), 'utf8');
    assert.match(panel, /overflow-x:\s*hidden;/);
    assert.match(panel, /grid-template-columns:\s*repeat\(6,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(panel, /管理图标/);
    assert.match(panel, /data-mindmap-modal="true"/);
    assert.doesNotMatch(panel, /@keydown\.enter\.prevent/, 'must not use .prevent before IME composition guard');

    for (const file of ['NoteMindmapView.vue', 'MindmapEditorOverlay.vue']) {
      const src = readFileSync(join(COMP, file), 'utf8');
      assert.match(src, /\[data-mindmap-modal\]/, `${file} must yield keyboard/paste when icon manager modal is open`);
    }

    assert.deepEqual(parseEmojiTokens('🎯 🚀💡👨‍💻 1️⃣ 🎯'), ['🎯', '🚀', '💡', '👨‍💻', '1️⃣']);
    // Custom symbols & flag regional indicators can be extracted, replaced, and stripped cleanly
    assert.equal(hasLeadingEmoji('★ Priority task'), true);
    assert.equal(stripLeadingEmoji('★ Priority task'), 'Priority task');
    assert.equal(prependLeadingEmoji('★ Priority task', '🔥'), '🔥 Priority task');
    assert.equal(hasLeadingEmoji('🇨🇳 China'), true);
    assert.equal(stripLeadingEmoji('🇨🇳 China'), 'China');

    let cats = cloneDefaultEmojiCategories();
    const { categories: withCat, createdId } = addEmojiCategory(cats, '项目', '🚧');
    assert.ok(createdId);
    cats = addIconsToCategory(withCat, createdId!, '🚧 🛠️ ✅');
    const addedCat = cats.find((c) => c.id === createdId)!;
    assert.deepEqual(addedCat.items, ['🚧', '🛠️', '✅']);
    cats = moveIconInCategory(cats, createdId!, 2, -1);
    assert.deepEqual(cats.find((c) => c.id === createdId)!.items, ['🚧', '✅', '🛠️']);
    cats = removeIconFromCategory(cats, createdId!, 1);
    assert.deepEqual(cats.find((c) => c.id === createdId)!.items, ['🚧', '🛠️']);
    cats = removeEmojiCategory(cats, createdId!);
    assert.equal(cats.some((c) => c.id === createdId), false);
    // Refuses to remove the final remaining category
    const single = [cats[0]];
    assert.equal(removeEmojiCategory(single, single[0].id).length, 1);
  });

  it('#966: Slideshow funnels exit through single Rust teardown coordinator with capture-phase Esc & IME guard', () => {
    const slideshow = readFileSync(join(COMP, 'Slideshow.vue'), 'utf8');
    assert.match(slideshow, /if \(exiting\) return;/);
    assert.match(slideshow, /e\.isComposing \|\| e\.keyCode === 229 \|\| exiting/);
    assert.match(slideshow, /addEventListener\('keydown',\s*onKey,\s*true\)/);
    assert.match(slideshow, /@click="exitShow"/);
    assert.doesNotMatch(slideshow, /setTimeout\(r,\s*350\)/);

    const runner = readFileSync(join(HERE, '../../src-tauri/src/runner.rs'), 'utf8');
    assert.match(runner, /is_slideshow_window\(label\)/);
    assert.match(runner, /mark_slideshow_exiting\(label\)/);
    assert.match(runner, /w\.destroy\(\)/);

    // Editor-window capability must NOT expose raw window destroy to arbitrary editor views.
    const caps = readFileSync(join(HERE, '../../src-tauri/capabilities/default.json'), 'utf8');
    assert.doesNotMatch(caps, /"core:window:allow-destroy"/);
  });
});
