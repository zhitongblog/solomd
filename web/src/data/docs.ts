import type { Lang } from '../i18n/translations';
import { DOCS_I18N } from './docs-i18n';

export const DOC_CATEGORIES = [
  { id: 'start', icon: '🚀' },
  { id: 'writing', icon: '✍️' },
  { id: 'files', icon: '📁' },
  { id: 'sync', icon: '☁️' },
  { id: 'automation', icon: '🤖' },
  { id: 'visual', icon: '🎨' },
] as const;

export type CategoryId = (typeof DOC_CATEGORIES)[number]['id'];

export const DOC_DEFS = [
  { slug: 'getting-started', category: 'start' },
  { slug: 'feature-map', category: 'start', badge: 'new' },
  { slug: 'linux', category: 'start' },
  { slug: 'editor', category: 'writing' },
  { slug: 'markdown-syntax', category: 'writing' },
  { slug: 'shortcuts', category: 'writing', badge: 'updated' },
  { slug: 'settings', category: 'writing', badge: 'updated' },
  { slug: 'workspace', category: 'files' },
  { slug: 'images', category: 'files' },
  { slug: 'export', category: 'files' },
  { slug: 'sync', category: 'sync' },
  { slug: 'icloud', category: 'sync' },
  { slug: 'ai', category: 'automation' },
  { slug: 'mcp', category: 'automation' },
  { slug: 'cli', category: 'automation' },
  { slug: 'snippets-scripts', category: 'automation', badge: 'new' },
  { slug: 'plugins-publish', category: 'automation', badge: 'new' },
  { slug: 'drawing-diagrams', category: 'visual', badge: 'new' },
] as const satisfies readonly { slug: string; category: CategoryId; badge?: 'new' | 'updated' }[];

export type DocSlug = (typeof DOC_DEFS)[number]['slug'];
export type DocDef = (typeof DOC_DEFS)[number];

export const DOC_SLUGS: DocSlug[] = DOC_DEFS.map((d) => d.slug);
export const DOC_CATEGORY_IDS: CategoryId[] = DOC_CATEGORIES.map((c) => c.id);

export function findDoc(slug: string): DocDef | undefined {
  return DOC_DEFS.find((d) => d.slug === slug);
}

export function docsInCategory(category: CategoryId): DocDef[] {
  return DOC_DEFS.filter((d) => d.category === category);
}

export const TASK_DEFS = [
  { id: 'featureMap', slug: 'feature-map', icon: '🧭' },
  { id: 'publish', slug: 'plugins-publish', icon: '🚀' },
  { id: 'sync', slug: 'sync', icon: '☁️' },
  { id: 'export', slug: 'export', icon: '📄' },
  { id: 'draw', slug: 'drawing-diagrams', icon: '🎨' },
  { id: 'ai', slug: 'ai', icon: '✨' },
  { id: 'shortcuts', slug: 'shortcuts', icon: '⌨️' },
  { id: 'snippets', slug: 'snippets-scripts', icon: '⚡' },
  { id: 'images', slug: 'images', icon: '🖼️' },
] as const;

export type TaskId = (typeof TASK_DEFS)[number]['id'];

export interface DocsLocaleMessages {
  meta: { title: string; description: string };
  ui: Record<
    | 'navDocs'
    | 'home'
    | 'heroKicker'
    | 'heroTitle'
    | 'heroLead'
    | 'searchPlaceholder'
    | 'searchButton'
    | 'searchLabel'
    | 'searchTitle'
    | 'searchLead'
    | 'searchHint'
    | 'searchDocs'
    | 'allCategories'
    | 'startHere'
    | 'startHereLead'
    | 'findTask'
    | 'findTaskLead'
    | 'allDocs'
    | 'readGuide'
    | 'newBadge'
    | 'updatedBadge'
    | 'onThisPage'
    | 'prev'
    | 'next'
    | 'backToDocs'
    | 'browseDocs'
    | 'browseMenu'
    | 'close'
    | 'filterCategory'
    | 'resultsFor'
    | 'resultsCount'
    | 'noResults'
    | 'noResultsHint'
    | 'searchEmpty'
    | 'searchEmptyHint'
    | 'searchLoading'
    | 'searchError'
    | 'clear'
    | 'stillNeedHelp'
    | 'stillNeedHelpText'
    | 'openIssue'
    | 'askGithub'
    | 'languageNotice'
    | 'relatedDocs',
    string
  >;
  categories: Record<CategoryId, string>;
  tasks: Record<TaskId, string>;
  docs: Record<DocSlug, { title: string; lead: string; keywords?: string }>;
}

export function getDocsLocale(lang: Lang): DocsLocaleMessages {
  return DOCS_I18N[lang] ?? DOCS_I18N.en;
}

export function docsBase(lang: Lang): string {
  if (lang === 'zh') return '/zh/docs/';
  if (OTHER_LANGS.includes(lang)) return `/${lang}/docs/`;
  return '/docs/';
}

export function docsHomeHref(lang: Lang): string {
  return docsBase(lang);
}

export function docsHref(lang: Lang, slug: string): string {
  return `${docsBase(lang)}${slug}/`;
}

export function docsSearchHref(lang: Lang, query?: string, category?: string): string {
  const base = `${docsBase(lang)}search/`;
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (category) params.set('category', category);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function docsSearchIndexUrl(lang: Lang): string {
  return `${docsBase(lang)}search-index.json`;
}

/** Languages that get their docs pages from the dynamic `[lang]` routes (all 33 non-en/zh languages). */
export const OTHER_LANGS: Lang[] = [
  'zh-tw',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
  'pt',
  'it',
  'pl',
  'nl',
  'tr',
  'sv',
  'uk',
  'ru',
  'ar',
  'vi',
  'id',
  'th',
  'hi',
  'cs',
  'he',
  'no',
  'da',
  'fi',
  'ca',
  'ro',
  'hu',
  'el',
  'sk',
  'ms',
  'hr',
  'fa',
  'ur',
];
