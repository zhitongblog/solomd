/**
 * Pure search & category filtering for the SoloMD v2 Plugin Marketplace.
 *
 * Keeps region/transport classification and query matching deterministic and
 * unit-testable as the official marketplace scales (28+ publishers).
 */
import type { PluginRegistryEntry } from './plugin-v2';

export type MarketplaceFilterCategory =
  | 'all'
  | 'global'
  | 'china'
  | 'openapi'
  | 'unzoo'
  | 'installed'
  | 'available';

export type MarketplaceRegion = 'china' | 'global';

const CHINA_PLUGIN_ID_PATTERNS: readonly RegExp[] = [
  /wechat/i,
  /xiaohongshu/i,
  /zhihu/i,
  /juejin/i,
  /toutiao/i,
  /fanqie/i,
  /weibo/i,
  /csdn/i,
  /tencent[-_]?cloud/i,
  /cnblogs/i,
  /bilibili/i,
  /jianshu/i,
  /segmentfault/i,
  /oschina/i,
  /yuque/i,
];

const CHINA_DOMAIN_PATTERNS: readonly RegExp[] = [
  /\.cn$/i,
  /(^|\.)weixin\.qq\.com$/i,
  /(^|\.)xiaohongshu\.com$/i,
  /(^|\.)zhihu\.com$/i,
  /(^|\.)juejin\.cn$/i,
  /(^|\.)toutiao\.com$/i,
  /(^|\.)fanqienovel\.com$/i,
  /(^|\.)weibo\.com$/i,
  /(^|\.)csdn\.net$/i,
  /(^|\.)cloud\.tencent\.com$/i,
  /(^|\.)cnblogs\.com$/i,
];

export function classifyPluginRegion(entry: Pick<PluginRegistryEntry, 'id' | 'allowedDomains'>): MarketplaceRegion {
  if (CHINA_PLUGIN_ID_PATTERNS.some((re) => re.test(entry.id))) {
    return 'china';
  }
  const domains = entry.allowedDomains ?? [];
  if (domains.some((d) => CHINA_DOMAIN_PATTERNS.some((re) => re.test(d.trim())))) {
    return 'china';
  }
  return 'global';
}

export function matchesMarketplaceQuery(
  entry: PluginRegistryEntry,
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const haystacks = [
    entry.id,
    entry.name,
    entry.description ?? '',
    entry.author ?? '',
    ...(entry.allowedDomains ?? []),
    ...(entry.capabilities ?? []),
    entry.requiresUnzoo ? 'unzoo browser' : 'openapi api',
    classifyPluginRegion(entry) === 'china' ? 'china cn 国内 中文' : 'global overseas 海外 国际',
  ];
  return haystacks.some((h) => h.toLowerCase().includes(q));
}

export function matchesMarketplaceCategory(
  entry: PluginRegistryEntry,
  category: MarketplaceFilterCategory,
  installedVersions: ReadonlyMap<string, string>,
): boolean {
  switch (category) {
    case 'all':
      return true;
    case 'global':
      return classifyPluginRegion(entry) === 'global';
    case 'china':
      return classifyPluginRegion(entry) === 'china';
    case 'openapi':
      return !entry.requiresUnzoo;
    case 'unzoo':
      return Boolean(entry.requiresUnzoo);
    case 'installed':
      return installedVersions.has(entry.id);
    case 'available':
      return installedVersions.get(entry.id) !== entry.version;
  }
}

export function filterMarketplaceEntries(
  entries: readonly PluginRegistryEntry[],
  opts: {
    query: string;
    category: MarketplaceFilterCategory;
    installedVersions: ReadonlyMap<string, string>;
  },
): PluginRegistryEntry[] {
  return entries.filter(
    (entry) =>
      matchesMarketplaceCategory(entry, opts.category, opts.installedVersions) &&
      matchesMarketplaceQuery(entry, opts.query),
  );
}

export function countMarketplaceCategories(
  entries: readonly PluginRegistryEntry[],
  installedVersions: ReadonlyMap<string, string>,
): Record<MarketplaceFilterCategory, number> {
  const counts: Record<MarketplaceFilterCategory, number> = {
    all: entries.length,
    global: 0,
    china: 0,
    openapi: 0,
    unzoo: 0,
    installed: 0,
    available: 0,
  };
  for (const entry of entries) {
    if (classifyPluginRegion(entry) === 'china') counts.china += 1;
    else counts.global += 1;
    if (entry.requiresUnzoo) counts.unzoo += 1;
    else counts.openapi += 1;
    if (installedVersions.has(entry.id)) counts.installed += 1;
    if (installedVersions.get(entry.id) !== entry.version) counts.available += 1;
  }
  return counts;
}
