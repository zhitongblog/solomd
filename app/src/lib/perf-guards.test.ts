import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from './markdown';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, '..');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
}

describe('Performance & memory regression guards (9800X3D CPU/RAM audit)', () => {
  it('i18n/index.ts only statically imports en and lazy-loads all other locales', () => {
    const src = readSrc('i18n/index.ts');
    const staticLocaleImports = [...src.matchAll(/^import\s+\{[^}]+\}\s+from\s+['"]\.\/([^'"]+)['"]/gm)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      staticLocaleImports,
      ['en'],
      `Expected only 'en' to be statically imported into the entry bundle, found: ${staticLocaleImports.join(', ')}`,
    );
    assert.match(src, /export function ensureLocaleLoaded\(/);
    // Every locale file in src/i18n/*.ts (except index.ts and en.ts) must have a lazy loader entry
    const localeFiles = fs
      .readdirSync(path.join(SRC_DIR, 'i18n'))
      .filter((f) => f.endsWith('.ts') && f !== 'index.ts' && f !== 'en.ts')
      .map((f) => f.slice(0, -3));
    assert.ok(localeFiles.length >= 34, `Expected >= 34 lazy locale files, found ${localeFiles.length}`);
    for (const loc of localeFiles) {
      assert.ok(
        src.includes(`import('./${loc}')`),
        `Missing dynamic import('./${loc}') loader in src/i18n/index.ts`,
      );
    }
  });

  it('StatsPill.vue avoids backdrop-filter blur over the live editor and debounces large-doc stats', () => {
    const src = readSrc('components/StatsPill.vue');
    assert.equal(
      /backdrop-filter\s*:/i.test(src),
      false,
      'StatsPill.vue floats over the active editor and must not use backdrop-filter (causes continuous Chromium GPU readback on Windows)',
    );
    assert.match(src, /STATS_DEBOUNCE_THRESHOLD/);
    assert.match(src, /clearTimeout\(statsDebounceTimer\)/);
  });

  it('PaneContent.vue coalesces split-view pointermove hover sync via rAF and cancels on unmount', () => {
    const src = readSrc('components/PaneContent.vue');
    assert.match(src, /splitHoverRaf\s*=\s*requestAnimationFrame\(flushSplitHover\)/);
    assert.match(src, /cancelAnimationFrame\(splitHoverRaf\)/);
    assert.match(src, /getCachedPreviewElementsByLine/);
  });

  it('frontend memory caches enforce explicit byte/char budgets', () => {
    const imgSrc = readSrc('lib/image-resolve.ts');
    assert.match(imgSrc, /IMAGE_CACHE_MAX_BYTES/);
    assert.match(imgSrc, /rememberSafImageDataUrl/);

    const mmdSrc = readSrc('lib/mermaid-lazy.ts');
    assert.match(mmdSrc, /MERMAID_CACHE_MAX_CHARS/);

    const edSrc = readSrc('components/Editor.vue');
    assert.match(edSrc, /PLAIN_UNDO_MAX_CHARS/);
    assert.match(edSrc, /clearPlainUndoHistory\(\)/);
  });

  it('workspaceIndex and gitHistory stores debounce solomd://index-updated bursts', () => {
    const wsIdxSrc = readSrc('stores/workspaceIndex.ts');
    assert.match(wsIdxSrc, /scheduleRefresh\(/);
    assert.match(wsIdxSrc, /folderEpoch/);

    const gitHistSrc = readSrc('stores/gitHistory.ts');
    assert.match(gitHistSrc, /statusRefreshTimer/);
    assert.match(gitHistSrc, /statusSeq/);
    assert.match(gitHistSrc, /!this\.status\?\.initialized/);
  });

  it('renderMarkdown skips slow highlightAuto on plain/large untagged code blocks', () => {
    const bigBlock = 'const line = "hello world 12345";\n'.repeat(120); // ~3.8 KB > 2000 char auto-detect cap
    const md = `# Title\n\n\`\`\`\n${bigBlock}\`\`\`\n\n\`\`\`log\n[INFO] server started\n\`\`\`\n`;
    const t0 = performance.now();
    const html = renderMarkdown(md);
    const dt = performance.now() - t0;
    assert.match(html, /<pre\b[^>]*><code\b[^>]*>/, 'untagged block still renders safely');
    assert.ok(!html.includes('hljs-'), 'large untagged block should not run highlightAuto');
    assert.ok(html.includes('language-log'), 'explicit log block retains language class');
    assert.ok(dt < 500, `renderMarkdown took unexpectedly long: ${dt.toFixed(1)}ms`);
  });
});
