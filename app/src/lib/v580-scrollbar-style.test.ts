import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import {
  useSettingsStore,
  SETTINGS_STORAGE_KEY,
  SCROLLBAR_STYLES,
  isScrollbarStyle,
  type ScrollbarStyle,
} from '../stores/settings';

const SRC_ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

function installMockStorage() {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  return store;
}

describe('configurable scrollbar style & default-off editor minimap', () => {
  beforeEach(() => {
    installMockStorage();
    setActivePinia(createPinia());
  });

  it('defaults scrollbarStyle to slim, validates all 4 styles, and rejects invalid values', () => {
    assert.deepEqual([...SCROLLBAR_STYLES], ['slim', 'classic', 'auto-hide', 'hidden']);
    assert.equal(isScrollbarStyle('slim'), true);
    assert.equal(isScrollbarStyle('classic'), true);
    assert.equal(isScrollbarStyle('auto-hide'), true);
    assert.equal(isScrollbarStyle('hidden'), true);
    assert.equal(isScrollbarStyle('chunky'), false);
    assert.equal(isScrollbarStyle(null), false);

    const settings = useSettingsStore();
    assert.equal(settings.scrollbarStyle, 'slim');

    for (const style of SCROLLBAR_STYLES) {
      settings.setScrollbarStyle(style);
      assert.equal(settings.scrollbarStyle, style);
      setActivePinia(createPinia());
      const reloaded = useSettingsStore();
      assert.equal(reloaded.scrollbarStyle, style);
    }

    settings.setScrollbarStyle('bogus' as ScrollbarStyle);
    assert.equal(settings.scrollbarStyle, 'slim');
  });

  it('falls back to slim when persisted scrollbarStyle is corrupt', () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ scrollbarStyle: 'not-a-style' }),
    );
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    assert.equal(settings.scrollbarStyle, 'slim');
  });

  it('defaults showEditorMinimap to off and migrates pre-v5.8.0 saved true once without clobbering later opt-in', () => {
    // 1. Fresh install defaults off
    const fresh = useSettingsStore();
    assert.equal(fresh.showEditorMinimap, false);
    assert.equal(fresh.v580EditorMinimapDefaultOffMigrated, true);

    // 2. Legacy saved settings without migration flag clear stale true once
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ showEditorMinimap: true }),
    );
    setActivePinia(createPinia());
    const migrated = useSettingsStore();
    assert.equal(migrated.showEditorMinimap, false);
    assert.equal(migrated.v580EditorMinimapDefaultOffMigrated, true);

    // 3. Explicit user opt-in after migration persists across reloads
    migrated.toggleEditorMinimap();
    assert.equal(migrated.showEditorMinimap, true);
    setActivePinia(createPinia());
    const optedIn = useSettingsStore();
    assert.equal(optedIn.showEditorMinimap, true);
  });

  it('scrollbars.css defines all 4 styles with :where() zero ancestor specificity and Chromium WebView2 safety', () => {
    const css = read('styles/scrollbars.css');
    const codeOnly = css.replace(/\/\*[\s\S]*?\*\//g, '');

    assert.match(codeOnly, /::-webkit-scrollbar\s*\{/);
    assert.match(codeOnly, /:where\(:root\[data-scrollbar='classic'\]\)\s+::-webkit-scrollbar\s*\{/);
    assert.match(codeOnly, /:where\(:root\[data-scrollbar='auto-hide'\]\)\s+::-webkit-scrollbar-thumb\s*\{/);
    assert.match(codeOnly, /:where\(:root\[data-scrollbar='auto-hide'\]\)\s+\.solomd-scrolling::-webkit-scrollbar-thumb/);
    assert.match(codeOnly, /:where\(:root\[data-scrollbar='hidden'\]\)\s+::-webkit-scrollbar\s*\{/);

    // Horizontal tab/nav strips that hide scrollbars must also hide ::-webkit-scrollbar so `classic` never leaks a 12px track on WebKit.
    assert.match(read('components/ReadingView.vue'), /\.reading-view__tabs::-webkit-scrollbar\s*\{\s*display:\s*none;/);
    assert.match(read('styles/main.css'), /:root\.narrow-viewport\s+\.settings__nav::-webkit-scrollbar\s*\{\s*display:\s*none;/);

    // Never leak raw hex colors in scrollbar styling (must follow all 5 dark themes + light themes via tokens).
    assert.doesNotMatch(codeOnly, /#[0-9a-fA-F]{3,8}\b/);

    // Never set scrollbar-color or scrollbar-width outside the hidden block (WebView2 >=121 disables ::-webkit-scrollbar).
    assert.doesNotMatch(codeOnly, /scrollbar-color\s*:/);
    const widthMatches = [...codeOnly.matchAll(/scrollbar-width\s*:/g)];
    assert.equal(widthMatches.length, 1);
    assert.match(codeOnly, /:where\(:root\[data-scrollbar='hidden'\]\)\s+\*\s*\{\s*scrollbar-width:\s*none;/);
  });

  it('App.vue syncs data-scrollbar and attaches/cleans auto-hide scroll listener cleanly', () => {
    const app = read('App.vue');
    assert.match(app, /document\.documentElement\.setAttribute\('data-scrollbar', style\)/);
    assert.match(app, /window\.addEventListener\('scroll', onAutoHideScroll, \{ capture: true, passive: true \}\)/);
    assert.match(app, /window\.removeEventListener\('scroll', onAutoHideScroll, true\)/);
    assert.match(app, /onBeforeUnmount\(\(\) => \{\s*stopAutoHideScrollListener\(\);/);
  });

  it('SettingsPanel.vue wires scrollbarStyle selector and i18n minimap labels', () => {
    const panel = read('components/SettingsPanel.vue');
    assert.match(panel, /:value="settings\.scrollbarStyle"/);
    assert.match(panel, /settings\.setScrollbarStyle\(/);
    assert.match(panel, /t\('settings\.scrollbarStyleSlim'\)/);
    assert.match(panel, /t\('settings\.scrollbarStyleClassic'\)/);
    assert.match(panel, /t\('settings\.scrollbarStyleAutoHide'\)/);
    assert.match(panel, /t\('settings\.scrollbarStyleHidden'\)/);
    assert.match(panel, /t\('settings\.showEditorMinimap'\)/);
    assert.match(panel, /t\('settings\.showPreviewMinimap'\)/);
    assert.match(panel, /t\('settings\.minimapWidth'\)/);
  });

  it('all 35 locale packs define every scrollbarStyle and minimap i18n key', () => {
    const i18nDir = path.join(SRC_ROOT, 'i18n');
    const locales = fs
      .readdirSync(i18nDir)
      .filter((f) => f.endsWith('.ts') && f !== 'index.ts');
    assert.equal(locales.length, 35);
    const requiredKeys = [
      'scrollbarStyle',
      'scrollbarStyleHint',
      'scrollbarStyleSlim',
      'scrollbarStyleClassic',
      'scrollbarStyleAutoHide',
      'scrollbarStyleHidden',
      'showEditorMinimap',
      'showEditorMinimapHint',
      'minimapWidth',
      'showPreviewMinimap',
      'showPreviewMinimapHint',
    ];
    for (const file of locales) {
      const text = fs.readFileSync(path.join(i18nDir, file), 'utf8');
      for (const key of requiredKeys) {
        assert.match(text, new RegExp(`\\b${key}:\\s*`), `${file} missing settings.${key}`);
      }
    }
  });
});
