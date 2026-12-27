import type { DocSlug } from './docs';
import type { Lang } from '../i18n/translations';

// English (18 complete guides)
import EnAi from '../docs-content/en/ai.astro';
import EnCli from '../docs-content/en/cli.astro';
import EnDrawingDiagrams from '../docs-content/en/drawing-diagrams.astro';
import EnEditor from '../docs-content/en/editor.astro';
import EnExport from '../docs-content/en/export.astro';
import EnFeatureMap from '../docs-content/en/feature-map.astro';
import EnGettingStarted from '../docs-content/en/getting-started.astro';
import EnIcloud from '../docs-content/en/icloud.astro';
import EnImages from '../docs-content/en/images.astro';
import EnLinux from '../docs-content/en/linux.astro';
import EnMarkdownSyntax from '../docs-content/en/markdown-syntax.astro';
import EnMcp from '../docs-content/en/mcp.astro';
import EnPluginsPublish from '../docs-content/en/plugins-publish.astro';
import EnSettings from '../docs-content/en/settings.astro';
import EnShortcuts from '../docs-content/en/shortcuts.astro';
import EnSnippetsScripts from '../docs-content/en/snippets-scripts.astro';
import EnSync from '../docs-content/en/sync.astro';
import EnWorkspace from '../docs-content/en/workspace.astro';

// Simplified Chinese (18 complete guides — also serves zh-tw native shell)
import ZhAi from '../docs-content/zh/ai.astro';
import ZhCli from '../docs-content/zh/cli.astro';
import ZhDrawingDiagrams from '../docs-content/zh/drawing-diagrams.astro';
import ZhEditor from '../docs-content/zh/editor.astro';
import ZhExport from '../docs-content/zh/export.astro';
import ZhFeatureMap from '../docs-content/zh/feature-map.astro';
import ZhGettingStarted from '../docs-content/zh/getting-started.astro';
import ZhIcloud from '../docs-content/zh/icloud.astro';
import ZhImages from '../docs-content/zh/images.astro';
import ZhLinux from '../docs-content/zh/linux.astro';
import ZhMarkdownSyntax from '../docs-content/zh/markdown-syntax.astro';
import ZhMcp from '../docs-content/zh/mcp.astro';
import ZhPluginsPublish from '../docs-content/zh/plugins-publish.astro';
import ZhSettings from '../docs-content/zh/settings.astro';
import ZhShortcuts from '../docs-content/zh/shortcuts.astro';
import ZhSnippetsScripts from '../docs-content/zh/snippets-scripts.astro';
import ZhSync from '../docs-content/zh/sync.astro';
import ZhWorkspace from '../docs-content/zh/workspace.astro';

// Native translated core 3 entry guides for JA, KO, AR (Option B)
import JaGettingStarted from '../docs-content/ja/getting-started.astro';
import JaFeatureMap from '../docs-content/ja/feature-map.astro';
import JaPluginsPublish from '../docs-content/ja/plugins-publish.astro';

import KoGettingStarted from '../docs-content/ko/getting-started.astro';
import KoFeatureMap from '../docs-content/ko/feature-map.astro';
import KoPluginsPublish from '../docs-content/ko/plugins-publish.astro';

import ArGettingStarted from '../docs-content/ar/getting-started.astro';
import ArFeatureMap from '../docs-content/ar/feature-map.astro';
import ArPluginsPublish from '../docs-content/ar/plugins-publish.astro';

export const EN_DOC_CONTENT: Record<DocSlug, any> = {
  'getting-started': EnGettingStarted,
  'feature-map': EnFeatureMap,
  linux: EnLinux,
  editor: EnEditor,
  'markdown-syntax': EnMarkdownSyntax,
  shortcuts: EnShortcuts,
  settings: EnSettings,
  workspace: EnWorkspace,
  images: EnImages,
  export: EnExport,
  sync: EnSync,
  icloud: EnIcloud,
  ai: EnAi,
  mcp: EnMcp,
  cli: EnCli,
  'snippets-scripts': EnSnippetsScripts,
  'plugins-publish': EnPluginsPublish,
  'drawing-diagrams': EnDrawingDiagrams,
};

export const ZH_DOC_CONTENT: Record<DocSlug, any> = {
  'getting-started': ZhGettingStarted,
  'feature-map': ZhFeatureMap,
  linux: ZhLinux,
  editor: ZhEditor,
  'markdown-syntax': ZhMarkdownSyntax,
  shortcuts: ZhShortcuts,
  settings: ZhSettings,
  workspace: ZhWorkspace,
  images: ZhImages,
  export: ZhExport,
  sync: ZhSync,
  icloud: ZhIcloud,
  ai: ZhAi,
  mcp: ZhMcp,
  cli: ZhCli,
  'snippets-scripts': ZhSnippetsScripts,
  'plugins-publish': ZhPluginsPublish,
  'drawing-diagrams': ZhDrawingDiagrams,
};

const NATIVE_OVERRIDES: Partial<Record<Lang, Partial<Record<DocSlug, any>>>> = {
  ja: {
    'getting-started': JaGettingStarted,
    'feature-map': JaFeatureMap,
    'plugins-publish': JaPluginsPublish,
  },
  ko: {
    'getting-started': KoGettingStarted,
    'feature-map': KoFeatureMap,
    'plugins-publish': KoPluginsPublish,
  },
  ar: {
    'getting-started': ArGettingStarted,
    'feature-map': ArFeatureMap,
    'plugins-publish': ArPluginsPublish,
  },
};

export function resolveDocContent(lang: Lang, slug: DocSlug): { Component: any; hasNativeContent: boolean } {
  if (lang === 'zh' || lang === 'zh-tw') {
    return { Component: ZH_DOC_CONTENT[slug], hasNativeContent: true };
  }
  if (lang === 'en') {
    return { Component: EN_DOC_CONTENT[slug], hasNativeContent: true };
  }
  const override = NATIVE_OVERRIDES[lang]?.[slug];
  if (override) {
    return { Component: override, hasNativeContent: true };
  }
  return { Component: EN_DOC_CONTENT[slug], hasNativeContent: false };
}
