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
import { parseNoteMindmap, renderNoteMindmapSvg } from './note-mindmap.ts';
import {
  MINDMAP_EMOJI_CATEGORIES,
  extractLeadingEmoji,
  hasLeadingEmoji,
  prependLeadingEmoji,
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
    assert.match(toolbar, /remove-icon/);
    assert.match(toolbar, /图标面板/);
    assert.match(toolbar, /删除图标/);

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
