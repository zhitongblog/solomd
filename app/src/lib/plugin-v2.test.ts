import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractLocalImageRefs,
  extractNotePublishMeta,
  markdownToPlainText,
  preparePublishPayload,
  recordPublishInFrontmatter,
  replaceImageRefsInCopy,
} from './publish-pipeline.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.resolve(__dirname, '..');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(APP_SRC, rel), 'utf8');
}

describe('Plugin System v2 & Publish Pipeline (#932)', () => {
  it('extracts Frontmatter metadata, inline & bullet tags, and previously recorded platform post IDs', () => {
    const md = [
      '---',
      'title: "SoloMD 插件体系实战"',
      'summary: "多平台一键发帖 + Unzoo 自动化"',
      'tags:',
      '  - SoloMD',
      '  - Markdown',
      'published_cnblogs_id: "18429910"',
      '---',
      '',
      '# 备用标题',
      '',
      '正文第一段内容。',
    ].join('\n');

    const meta = extractNotePublishMeta(md, 'fallback.md');
    assert.equal(meta.title, 'SoloMD 插件体系实战');
    assert.equal(meta.summary, '多平台一键发帖 + Unzoo 自动化');
    assert.deepEqual(meta.tags, ['SoloMD', 'Markdown']);
    assert.equal(meta.existingPostIds.cnblogs, '18429910');
    assert.ok(!meta.bodyWithoutFrontmatter.includes('published_cnblogs_id'));
  });

  it('extracts local Markdown, Obsidian ![[...]], and HTML images while skipping external URLs and code fences', () => {
    const md = [
      '# 演示',
      '![封面](./assets/cover.png "title")',
      '![图2](<./assets/my chart.png>)',
      '![[diagram.webp|架构图]]',
      '<img src="../shared/logo.jpg" />',
      '![远程](https://example.com/remote.png)',
      '```md',
      '![假图](./inside-fence.png)',
      '```',
    ].join('\n');

    const assets = extractLocalImageRefs(
      md,
      '/Users/demo/vault/posts/intro.md',
      '/Users/demo/vault',
    );
    assert.equal(assets.length, 4);
    assert.equal(assets[0].localPath, '/Users/demo/vault/posts/assets/cover.png');
    assert.equal(assets[1].localPath, '/Users/demo/vault/posts/assets/my chart.png');
    assert.equal(assets[1].encodedOriginalRef, './assets/my%20chart.png');
    assert.equal(assets[2].localPath, '/Users/demo/vault/posts/diagram.webp');
    assert.equal(assets[2].mimeType, 'image/webp');
    assert.equal(assets[3].localPath, '/Users/demo/vault/shared/logo.jpg');

    // Standalone note opened outside workspaceRoot still resolves images in its own folder,
    // while parent traversal outside both workspaceRoot and noteDir remains blocked.
    const outsideAssets = extractLocalImageRefs(
      '![cover](./cover.png)\n![escape](../secret.png)',
      '/tmp/standalone-demo/post.md',
      '/Users/demo/vault',
    );
    assert.equal(outsideAssets.length, 1);
    assert.equal(outsideAssets[0].localPath, '/tmp/standalone-demo/cover.png');

    // Non-image files & workspace traversal must be rejected
    const evilMd = '![key](../../../../.ssh/id_rsa)\n![secret](/etc/passwd)\n![doc](./notes.txt)';
    assert.equal(
      extractLocalImageRefs(evilMd, '/Users/demo/vault/posts/intro.md', '/Users/demo/vault').length,
      0,
    );
  });

  it('replaceImageRefsInCopy rewrites image URLs only in prose, preserves fences, and handles $& safely', () => {
    const original =
      '![封面](./assets/cover.png)\n![[diagram.webp|架构图]]\n<img src="./a.jpg">\n```md\n![keep](./assets/cover.png)\n```';
    const copy = replaceImageRefsInCopy(original, {
      './assets/cover.png': 'https://cdn.example.com/$&/1.png',
      'diagram.webp': 'https://cdn.example.com/2.webp',
      './a.jpg': 'https://cdn.example.com/3.jpg',
    });
    assert.equal(
      copy,
      '![封面](https://cdn.example.com/$&/1.png)\n![架构图](https://cdn.example.com/2.webp)\n<img src="https://cdn.example.com/3.jpg">\n```md\n![keep](./assets/cover.png)\n```',
    );
    // Original string remains untouched
    assert.ok(original.includes('./assets/cover.png'));
  });

  it('markdownToPlainText strips frontmatter, headings, images, and inline formatting cleanly', () => {
    const md = '---\ntitle: t\n---\n# 标题\n\n这是**加粗**与[链接](https://solomd.app)以及![图](./a.png)。';
    const plain = markdownToPlainText(md);
    assert.equal(plain, '标题\n\n这是加粗与链接 (https://solomd.app)以及。');
  });

  it('preparePublishPayload builds markdown/html/plainText/assets and recordPublishInFrontmatter updates YAML safely', () => {
    const src = '# 测试文章\n\n你好 **世界** ![图](./pic.png)';
    const payload = preparePublishPayload({
      markdown: src,
      docFilePath: '/vault/demo.md',
      title: '测试文章',
      summary: '',
      tags: ['SoloMD'],
      publishMode: 'draft',
    });
    assert.equal(payload.publishMode, 'draft');
    assert.equal(payload.assets.length, 1);
    assert.ok(payload.html.includes('<strong>世界</strong>'));
    assert.equal(payload.coverImagePath, '/vault/pic.png');

    const withFm = recordPublishInFrontmatter(
      src,
      'cnblogs',
      { postId: '9981', url: 'https://www.cnblogs.com/demo/p/9981.html' },
      new Date('2026-12-24T00:00:00.000Z'),
    );
    assert.match(withFm, /published_cnblogs_id: 9981/);
    assert.match(withFm, /published_cnblogs_url: "https:\/\/www\.cnblogs\.com\/demo\/p\/9981\.html"/);
    assert.ok(withFm.endsWith(src));

    // Re-recording updates existing keys in place without duplicating
    const updated = recordPublishInFrontmatter(
      withFm,
      'cnblogs',
      { postId: '9982', url: 'https://www.cnblogs.com/demo/p/9982.html' },
      new Date('2026-12-24T01:00:00.000Z'),
    );
    assert.equal((updated.match(/published_cnblogs_id:/g) ?? []).length, 1);
    assert.match(updated, /published_cnblogs_id: 9982/);
  });

  it('enforces sandbox isolation (no allow-same-origin), draft-first UI default, and zero platform code in main repo', () => {
    const pluginV2 = readSrc('lib/plugin-v2.ts');
    const modal = readSrc('components/PublishModal.vue');
    assert.ok(pluginV2.includes("setAttribute('sandbox', 'allow-scripts')"));
    assert.ok(!/setAttribute\(['"]sandbox['"],\s*['"][^'"]*allow-same-origin/.test(pluginV2));
    assert.match(modal, /publishMode = ref<'draft' \| 'publish'>\('draft'\)/);
    assert.ok(!modal.includes("settings.theme === 'dark'"));
  });

  it('exposes prominent Publish & Plugins entries and App-Store-safe Unzoo download guidance', () => {
    const toolbar = readSrc('components/Toolbar.vue');
    const settingsPanel = readSrc('components/SettingsPanel.vue');
    const pluginsSection = readSrc('components/PluginsV2Section.vue');
    const modal = readSrc('components/PublishModal.vue');

    // Top-right Export dropdown exposes Publish entry (desktop non-App-Store only)
    assert.ok(toolbar.includes("t('publish.menuLabel')"));
    assert.ok(toolbar.includes("solomd:open-publish-modal"));
    assert.ok(toolbar.includes('!isMobile() && !IS_APP_STORE_BUILD'));

    // Settings sidebar exposes dedicated "plugins" category with CSS visibility rules
    assert.ok(settingsPanel.includes("labelKey: 'settings.catPlugins'"));
    assert.ok(settingsPanel.includes('data-active-cat="plugins"'));
    assert.ok(modal.includes("detail: { section: 'plugins' }"));

    // Unzoo download guidance & "why Unzoo" explanation exist, fail-closed on App Store builds,
    // and use theme-safe primary button foreground tokens across all 5 dark themes
    assert.ok(pluginsSection.includes('https://unzoo.ai/download?from=solomd'));
    assert.ok(pluginsSection.includes('IS_APP_STORE_BUILD'));
    assert.ok(pluginsSection.includes('canShowUnzooDownload'));
    assert.ok(pluginsSection.includes('pv2-why-unzoo'));
    assert.ok(pluginsSection.includes('var(--accent-fg, #fff)'));
    assert.ok(modal.includes('https://unzoo.ai/download?from=solomd'));
    assert.ok(modal.includes('IS_APP_STORE_BUILD'));
    assert.ok(modal.includes('canShowUnzooDownload'));
    assert.ok(modal.includes('pub-why-unzoo'));
    assert.ok(modal.includes('var(--accent-fg, #fff)'));
  });
});
