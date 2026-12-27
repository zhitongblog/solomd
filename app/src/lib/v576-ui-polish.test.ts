import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  shouldCollapseMergedHeader,
  shouldTeleportTabsToTitlebar,
} from './layout-chrome.ts';
import {
  buildSubmitPluginUrl,
  classifyPluginRegion,
  countMarketplaceCategories,
  filterMarketplaceEntries,
  safeCreatorHomepageUrl,
} from './plugin-marketplace-filter.ts';
import type { PluginRegistryEntry } from './plugin-v2.ts';

const SRC_DIR = resolve(import.meta.dirname, '..');
const TAURI_SRC_DIR = resolve(SRC_DIR, '../src-tauri/src');

function makeEntry(
  id: string,
  opts: Partial<PluginRegistryEntry> = {},
): PluginRegistryEntry {
  return {
    id,
    name: opts.name ?? id,
    version: opts.version ?? '1.0.0',
    description: opts.description ?? '',
    downloadUrl: `https://plugins.solomd.app/packages/${id}.solomd-plugin`,
    sha256: '0'.repeat(64),
    requiresUnzoo: opts.requiresUnzoo ?? false,
    allowedDomains: opts.allowedDomains ?? [],
    capabilities: opts.capabilities ?? ['publisher'],
  };
}

test('#975 layout-chrome: shouldTeleportTabsToTitlebar requires Windows + merged + desktop + single pane', () => {
  assert.equal(
    shouldTeleportTabsToTitlebar({
      winTitleBar: true,
      mergeMenuAndTabBar: true,
      separateTabBarRow: false,
      isNarrow: false,
      isSinglePane: true,
    }),
    true,
  );
  // macOS / Linux native titlebar never merges into #titlebar-tabs
  assert.equal(
    shouldTeleportTabsToTitlebar({
      winTitleBar: false,
      mergeMenuAndTabBar: true,
      separateTabBarRow: false,
      isNarrow: false,
      isSinglePane: true,
    }),
    false,
  );
  // Split panes keep per-pane tab strips
  assert.equal(
    shouldTeleportTabsToTitlebar({
      winTitleBar: true,
      mergeMenuAndTabBar: true,
      separateTabBarRow: false,
      isNarrow: false,
      isSinglePane: false,
    }),
    false,
  );
  // Separate tab bar row overrides merged titlebar
  assert.equal(
    shouldTeleportTabsToTitlebar({
      winTitleBar: true,
      mergeMenuAndTabBar: true,
      separateTabBarRow: true,
      isNarrow: false,
      isSinglePane: true,
    }),
    false,
  );
  // Narrow / mobile viewport never merges
  assert.equal(
    shouldTeleportTabsToTitlebar({
      winTitleBar: true,
      mergeMenuAndTabBar: true,
      separateTabBarRow: false,
      isNarrow: true,
      isSinglePane: true,
    }),
    false,
  );
});

test('#975 layout-chrome: shouldCollapseMergedHeader stays active across split panes on Windows', () => {
  assert.equal(
    shouldCollapseMergedHeader({
      winTitleBar: true,
      mergeMenuAndTabBar: true,
      separateTabBarRow: false,
      isNarrow: false,
    }),
    true,
  );
  assert.equal(
    shouldCollapseMergedHeader({
      winTitleBar: true,
      mergeMenuAndTabBar: false,
      separateTabBarRow: false,
      isNarrow: false,
    }),
    false,
  );
});

test('plugin-marketplace-filter: accurately classifies all 28 official solomd.publisher.* plugins', () => {
  const chinaIds = [
    'solomd.publisher.wechat-mp',
    'solomd.publisher.wechat-mp-browser',
    'solomd.publisher.wechat-mp-image-text',
    'solomd.publisher.xiaohongshu',
    'solomd.publisher.zhihu',
    'solomd.publisher.juejin',
    'solomd.publisher.toutiao',
    'solomd.publisher.fanqie',
    'solomd.publisher.weibo',
    'solomd.publisher.weibo-article',
    'solomd.publisher.csdn',
    'solomd.publisher.tencent-cloud',
    'solomd.publisher.cnblogs',
  ];
  const globalIds = [
    'solomd.publisher.x',
    'solomd.publisher.x-article',
    'solomd.publisher.instagram',
    'solomd.publisher.threads',
    'solomd.publisher.linkedin',
    'solomd.publisher.reddit',
    'solomd.publisher.hackernews',
    'solomd.publisher.devto',
    'solomd.publisher.hashnode',
    'solomd.publisher.bluesky',
    'solomd.publisher.mastodon',
    'solomd.publisher.substack',
    'solomd.publisher.medium',
    'solomd.publisher.ghost',
    'solomd.publisher.wordpress',
  ];
  assert.equal(chinaIds.length + globalIds.length, 28);

  const entries: PluginRegistryEntry[] = [
    ...chinaIds.map((id) =>
      makeEntry(id, {
        requiresUnzoo: !['solomd.publisher.wechat-mp', 'solomd.publisher.cnblogs'].includes(id),
        description: `Publish to ${id}`,
      }),
    ),
    ...globalIds.map((id) =>
      makeEntry(id, {
        requiresUnzoo: [
          'solomd.publisher.x',
          'solomd.publisher.x-article',
          'solomd.publisher.instagram',
          'solomd.publisher.threads',
          'solomd.publisher.linkedin',
          'solomd.publisher.reddit',
          'solomd.publisher.hackernews',
          'solomd.publisher.substack',
          'solomd.publisher.medium',
        ].includes(id),
        description: `Publish to ${id}`,
      }),
    ),
  ];

  for (const id of chinaIds) {
    assert.equal(classifyPluginRegion({ id }), 'china', `Expected ${id} to classify as china`);
  }
  for (const id of globalIds) {
    assert.equal(classifyPluginRegion({ id }), 'global', `Expected ${id} to classify as global`);
  }

  const installed = new Map<string, string>([
    ['solomd.publisher.x', '1.0.0'],
    ['solomd.publisher.wechat-mp', '1.0.0'],
    ['solomd.publisher.cnblogs', '0.9.0'], // outdated -> counts as both installed & available
  ]);
  const counts = countMarketplaceCategories(entries, installed);
  assert.equal(counts.all, 28);
  assert.equal(counts.china, 13);
  assert.equal(counts.global, 15);
  assert.equal(counts.openapi + counts.unzoo, 28);
  assert.equal(counts.installed, 3);
  assert.equal(counts.available, 26);

  const filteredGlobalUnzoo = filterMarketplaceEntries(entries, {
    query: 'insta',
    category: 'global',
    installedVersions: installed,
  });
  assert.deepEqual(
    filteredGlobalUnzoo.map((e) => e.id),
    ['solomd.publisher.instagram'],
  );

  const filteredInstalled = filterMarketplaceEntries(entries, {
    query: '',
    category: 'installed',
    installedVersions: installed,
  });
  assert.equal(filteredInstalled.length, 3);
});

test('macOS traffic-light HEADER_HEIGHT matches --header-h in tokens.css', () => {
  const tokensCss = readFileSync(resolve(SRC_DIR, 'styles/tokens.css'), 'utf8');
  const macChromeRs = readFileSync(resolve(TAURI_SRC_DIR, 'mac_chrome.rs'), 'utf8');

  const cssMatch = tokensCss.match(/--header-h:\s*(\d+(?:\.\d+)?)px;/);
  const rsMatch = macChromeRs.match(/const HEADER_HEIGHT:\s*f64\s*=\s*(\d+(?:\.\d+)?);/);
  assert.ok(cssMatch, 'tokens.css must declare --header-h');
  assert.ok(rsMatch, 'mac_chrome.rs must declare HEADER_HEIGHT');
  assert.equal(
    Number(cssMatch[1]),
    Number(rsMatch[1]),
    'tokens.css --header-h and mac_chrome.rs HEADER_HEIGHT must stay synchronized',
  );
});

test('all 5 built-in dark themes share elevated shadow tokens and segmented thumb styling', () => {
  const tokensCss = readFileSync(resolve(SRC_DIR, 'styles/tokens.css'), 'utf8');
  const toolbarVue = readFileSync(resolve(SRC_DIR, 'components/Toolbar.vue'), 'utf8');
  const darkThemes = ['dark', 'nord', 'solarized-dark', 'monokai', 'dracula'];

  const darkBlock = tokensCss.match(/:root:is\(\s*\[data-theme="dark"\][\s\S]*?\)\s*\{([\s\S]*?)\}/);
  assert.ok(darkBlock, 'tokens.css must define shared dark-theme block');
  for (const theme of darkThemes) {
    assert.ok(darkBlock[0].includes(`[data-theme="${theme}"]`), `tokens.css dark block missing ${theme}`);
  }
  assert.match(darkBlock[1], /--sh-pop:/);
  assert.match(darkBlock[1], /--sh-modal:/);

  const segDarkBlock = toolbarVue.match(/:root:is\(\s*\[data-theme="dark"\][\s\S]*?\)\s*\.seg__thumb/);
  assert.ok(segDarkBlock, 'Toolbar.vue must style .seg__thumb across all 5 dark themes');
  for (const theme of darkThemes) {
    assert.ok(segDarkBlock[0].includes(`[data-theme="${theme}"]`), `Toolbar.vue .seg__thumb missing ${theme}`);
  }
});

test('#975 UI contracts: merged titlebar teleport, sidebar Recent/footer toggles, symmetric settings search', () => {
  const toolbarVue = readFileSync(resolve(SRC_DIR, 'components/Toolbar.vue'), 'utf8');
  const paneHostVue = readFileSync(resolve(SRC_DIR, 'components/PaneHost.vue'), 'utf8');
  const sidebarVue = readFileSync(resolve(SRC_DIR, 'components/Sidebar.vue'), 'utf8');
  const settingsVue = readFileSync(resolve(SRC_DIR, 'components/SettingsPanel.vue'), 'utf8');
  const settingsTs = readFileSync(resolve(SRC_DIR, 'stores/settings.ts'), 'utf8');

  // Merged titlebar slots & non-unmounting CSS collapse
  assert.ok(toolbarVue.includes('id="titlebar-tabs"'));
  assert.ok(toolbarVue.includes('toolbar--merged-hidden'));
  assert.ok(paneHostVue.includes("tabsInTitlebar.value ? '#titlebar-tabs' : '#header-tabs'"));

  // Sidebar Recent toggle & conditional footer collapse
  assert.ok(sidebarVue.includes('settings.showSidebarRecent'));
  assert.ok(sidebarVue.includes('settings.showSidebarFooterSettings'));
  assert.ok(sidebarVue.includes('<footer v-if="showSidebarFooter" class="sb__foot">'));

  // SettingsPanel symmetric vertical padding on .settings__search + 3 layout toggles
  assert.match(settingsVue, /\.settings__search\s*\{[\s\S]*?padding:\s*10px\s+24px\s+10px;/);
  assert.ok(settingsVue.includes('settings.toggleMergeMenuAndTabBar()'));
  assert.ok(settingsVue.includes('settings.toggleShowSidebarRecent()'));
  assert.ok(settingsVue.includes('settings.toggleShowSidebarFooterSettings()'));

  // Mutual exclusion between mergeMenuAndTabBar & separateTabBarRow (runtime + load normalization)
  assert.match(settingsTs, /toggleMergeMenuAndTabBar\(\)\s*\{[\s\S]*?this\.separateTabBarRow\s*=\s*false;/);
  assert.match(settingsTs, /toggleSeparateTabBarRow\(\)\s*\{[\s\S]*?this\.mergeMenuAndTabBar\s*=\s*false;/);
  assert.match(settingsTs, /if\s*\(merged\.mergeMenuAndTabBar\s*&&\s*merged\.separateTabBarRow\)/);

  // Review guards: DsModal IME & search Escape clear, Toolbar merged shrink + max-button rect watcher
  const dsModalVue = readFileSync(resolve(SRC_DIR, 'ui/DsModal.vue'), 'utf8');
  assert.ok(dsModalVue.includes('e.isComposing || e.keyCode === 229'));
  assert.ok(dsModalVue.includes("active.type === 'search'"));
  assert.match(toolbarVue, /\.toolbar--titlebar-merged \.titlebar__toolbar-slot\s*\{[\s\S]*?flex:\s*0 1 auto;/);
  assert.ok(toolbarVue.includes('void nextTick(reportMaxBtnRect)'));
});

test('creator recruitment helpers: safeCreatorHomepageUrl enforces public https:// and buildSubmitPluginUrl pre-fills query', () => {
  assert.equal(safeCreatorHomepageUrl('https://github.com/octocat'), 'https://github.com/octocat');
  assert.equal(safeCreatorHomepageUrl('  https://example.org/blog  '), 'https://example.org/blog');
  assert.equal(safeCreatorHomepageUrl('javascript:alert(1)'), null);
  assert.equal(safeCreatorHomepageUrl('http://insecure.example.com'), null);
  assert.equal(safeCreatorHomepageUrl('https://localhost:3000'), null);
  assert.equal(safeCreatorHomepageUrl('https://localhost.'), null);
  assert.equal(safeCreatorHomepageUrl('https://sub.localhost/test'), null);
  assert.equal(safeCreatorHomepageUrl('https://printer.local/'), null);
  assert.equal(safeCreatorHomepageUrl('https://intranet/docs'), null);
  assert.equal(safeCreatorHomepageUrl('https://127.0.0.1/'), null);
  assert.equal(safeCreatorHomepageUrl('https://169.254.169.254/latest'), null);
  assert.equal(safeCreatorHomepageUrl('https://[::1]/'), null);
  assert.equal(safeCreatorHomepageUrl('https://github.com@evil.example/'), null);
  assert.equal(safeCreatorHomepageUrl('data:text/html,hi'), null);
  assert.equal(safeCreatorHomepageUrl(''), null);

  assert.equal(
    buildSubmitPluginUrl('语雀'),
    'https://github.com/zhitongblog/solomd-plugins/issues/new?template=submit-plugin.yml&title=%5BPlugin%20Request%5D%20%E8%AF%AD%E9%9B%80',
  );
  assert.equal(
    buildSubmitPluginUrl('   '),
    'https://github.com/zhitongblog/solomd-plugins/issues/new?template=submit-plugin.yml',
  );

  const pluginsVue = readFileSync(resolve(SRC_DIR, 'components/PluginsV2Section.vue'), 'utf8');
  assert.ok(pluginsVue.includes('pv2-recruit-banner'));
  assert.ok(pluginsVue.includes('safeCreatorHomepageUrl(entry.homepage)'));
  assert.ok(pluginsVue.includes('buildSubmitPluginUrl(marketplaceSearch)'));
});
