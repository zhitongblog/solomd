import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

function luminance(hex: string): number {
  const channels = hex
    .replace('#', '')
    .match(/../g)!
    .map((x) => parseInt(x, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function cssVar(block: string, name: string): string {
  const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  assert.ok(match, `missing --${name} in token block`);
  return match[1].trim();
}

describe('UI polish — contrast, density, touch targets and design-system guard', () => {
  it('keeps token colours at WCAG AA across exact light/dark palettes', () => {
    const tokens = read('styles/tokens.css');
    const lightStart = tokens.indexOf(':root:not([data-custom-theme]):is(');
    const lightEnd = tokens.indexOf('/* ── 3b', lightStart);
    const darkStart = tokens.indexOf(':root[data-theme="dark"]:not([data-custom-theme])');
    const darkEnd = tokens.indexOf('/* Every dark built-in theme', darkStart);
    const lightBlock = lightStart >= 0 && lightEnd > lightStart ? tokens.slice(lightStart, lightEnd) : '';
    const darkBlock = darkStart >= 0 && darkEnd > darkStart ? tokens.slice(darkStart, darkEnd) : '';
    assert.ok(lightBlock.length > 0 && darkBlock.length > 0);

    const lightText3 = cssVar(lightBlock, 'text-3');
    const darkText3 = cssVar(darkBlock, 'text-3');
    for (const surface of ['#ffffff', '#f7f6f3', '#f4f3f0']) {
      assert.ok(contrast(lightText3, surface) >= 4.5, `${lightText3} on ${surface}`);
    }
    for (const surface of ['#1c1c1e', '#2c2c2f', '#232325']) {
      assert.ok(contrast(darkText3, surface) >= 4.5, `${darkText3} on ${surface}`);
    }

    assert.ok(
      contrast(cssVar(lightBlock, 'accent-strong-fg'), cssVar(lightBlock, 'accent-strong')) >= 4.5,
      'light primary button label contrast',
    );
    assert.equal(cssVar(darkBlock, 'accent-strong-fg'), '#1a1a1a');
    assert.ok(
      contrast(cssVar(darkBlock, 'accent-strong-fg'), cssVar(darkBlock, 'accent-strong')) >= 4.5,
      'dark primary button label contrast',
    );
  });

  it('uses a quiet accent tint for the active line instead of pink', () => {
    const tokens = read('styles/tokens.css');
    assert.match(tokens, /--active-line-bg: color-mix\(in srgb, var\(--accent\) 7%, transparent\)/);
    assert.match(tokens, /--active-line-bg: color-mix\(in srgb, var\(--accent\) 11%, transparent\)/);
    for (const rel of ['styles/tokens.css', 'lib/themes.ts', 'components/Editor.vue']) {
      assert.doesNotMatch(read(rel), /#f48fb1/i, `${rel} still references the legacy pink`);
    }
  });

  it('brands the supporter CTA with accent tokens and moves Device ID into Advanced', () => {
    const settings = read('components/SettingsPanel.vue');
    const guideCss = settings.slice(
      settings.indexOf('.settings__supporter-guide {'),
      settings.indexOf('.settings__nav-sublist'),
    );
    assert.ok(guideCss.length > 0);
    assert.doesNotMatch(guideCss, /#f43f5e|#e11d48|#f59e0b|!important/);
    assert.match(guideCss, /background: var\(--accent-strong\)/);
    assert.match(guideCss, /color: var\(--accent-strong-fg\)/);
    // Must beat the generic Settings card/button rules in the unscoped block.
    assert.match(
      settings,
      /\.ds-modal\.settings-modal \.settings__body > div\[data-cat\]\.settings__supporter-guide\s*\{[\s\S]*?background: color-mix\(in srgb, var\(--accent\) 5%/,
    );
    assert.match(
      settings,
      /\.ds-modal\.settings-modal \.settings__body > div\[data-cat\] button\.settings__supporter-guide-btn:not\(\[class\*='--link'\]\):not\(\[class\*='close'\]\)\s*\{[\s\S]*?background: var\(--accent-strong\)/,
    );
    const navSupporter = settings.slice(
      settings.indexOf('.settings__nav-supporter {'),
      settings.indexOf('.settings__nav-version-row'),
    );
    assert.doesNotMatch(navSupporter, /#f59e0b|#f43f5e|#b45309|#fbbf24/);
    assert.match(navSupporter, /var\(--accent\)/);

    assert.doesNotMatch(settings, /settings-modal__device-id/);
    assert.match(settings, /settings__device-id-row/);
    assert.match(settings, /copyDeviceId/);
  });

  it('keeps the active document name readable in narrow headers', () => {
    const tabbar = read('components/PaneTabBar.vue');
    assert.match(tabbar, /COMPACT_HEADER_WIDTH/);
    assert.match(tabbar, /pane-tabbar--compact/);
    assert.match(tabbar, /tabbar__current-name/);
    assert.match(tabbar, /\.tab__end \{[\s\S]*?width: 24px;[\s\S]*?height: 24px;/);

    const toolbar = read('components/Toolbar.vue');
    assert.match(toolbar, /@media \(min-width: 601px\) and \(max-width: 1023px\)/);

    const viewport = read('composables/useViewport.ts');
    const overlayQuery = viewport.slice(
      viewport.indexOf('const TABLET_OVERLAY_QUERY'),
      viewport.indexOf('const tabletOverlay'),
    );
    assert.doesNotMatch(overlayQuery, /pointer: coarse/);
  });

  it('keeps the format bar to one row and sizes small touch targets', () => {
    const formatBar = read('components/FormatBar.vue');
    assert.match(formatBar, /fbar__btn--secondary/);
    assert.match(
      formatBar,
      /@media \(max-width: 760px\)\s*\{\s*\.fbar__btn--secondary\s*\{\s*display: none;/,
    );

    const sidebar = read('components/Sidebar.vue');
    assert.match(sidebar, /v-if="phone && showPhoneCards"/);
    assert.match(sidebar, /v-if="showRecentCard"/);
    assert.match(sidebar, /\.sb--phone \.sb__search \{[\s\S]*?height: 44px;/);
    assert.match(sidebar, /\.sb--phone \.sb__primary \{[\s\S]*?height: 44px;/);
    assert.match(sidebar, /\.sb__row-tool \{[\s\S]*?width: 24px;[\s\S]*?height: 24px;/);

    const banner = read('components/TelemetryBanner.vue');
    assert.match(banner, /@media \(pointer: coarse\) \{[\s\S]*?min-height: 44px;/);

    const liveBlocks = read('lib/cm-live-blocks.ts');
    assert.match(liveBlocks, /'\.cm-table-source-btn': \{[\s\S]*?minHeight: '24px'/);
  });

  it('quiets the minimap and hides it on narrow viewports', () => {
    const minimap = read('components/Minimap.vue');
    assert.match(minimap, /@media \(max-width: 900px\)/);
    assert.doesNotMatch(minimap, /@media \(max-width: 640px\)/);
    assert.match(minimap, /color-mix\(in srgb, var\(--text\) 5%, transparent\)/);
    assert.match(minimap, /:hover \.minimap__viewport/);
    assert.match(minimap, /let alpha = 0\.42;/);

    const settings = read('stores/settings.ts');
    assert.match(
      settings,
      /showEditorMinimap: !isMobile\(\) && \(typeof window === 'undefined' \|\| window\.innerWidth > 900\),/,
    );
  });

  it('design-system guard: UI primitives consume tokens, never raw hex colours', () => {
    const uiDir = path.join(root, 'ui');
    const files = fs.readdirSync(uiDir).filter((f) => f.endsWith('.vue'));
    assert.ok(files.length > 0);
    for (const file of files) {
      const src = fs.readFileSync(path.join(uiDir, file), 'utf8');
      const styles = [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
        .map((m) => m[1])
        .join('\n')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        styles,
        /#[0-9a-fA-F]{3,8}\b/,
        `${file} uses a raw hex colour in <style>; use a design token instead`,
      );
    }
  });
});
