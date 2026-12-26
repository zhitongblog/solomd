export interface SearchHeading {
  id: string;
  text: string;
  level: number;
}

export interface SearchSection {
  id: string;
  heading: string;
  level: number;
  text: string;
}

export interface SearchFaqItem {
  q: string;
  a: string;
}

export interface SearchDocEntry {
  slug: string;
  url: string;
  title: string;
  lead: string;
  category: string;
  badge?: 'new' | 'updated';
  keywords: string;
  headings: SearchHeading[];
  sections: SearchSection[];
  faq: SearchFaqItem[];
  extra: string;
}

export interface DocsSearchIndex {
  version: number;
  lang: string;
  contentLang: 'en' | 'zh';
  docs: SearchDocEntry[];
}

export function slugifyHeading(text: string): string {
  const slug = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

export function uniqueHeadingId(text: string, seen: Set<string>): string {
  const base = slugifyHeading(text);
  let id = base;
  let n = 2;
  while (seen.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  seen.add(id);
  return id;
}

export function normalizeHeadingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
