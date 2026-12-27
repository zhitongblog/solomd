import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOC_DEFS, docsHref, getDocsLocale, type DocSlug } from '../data/docs';
import type { Lang } from '../i18n/translations';
import {
  normalizeHeadingText,
  uniqueHeadingId,
  type DocsSearchIndex,
  type SearchDocEntry,
  type SearchFaqItem,
  type SearchHeading,
  type SearchSection,
} from './docs-search-shared';

function findContentDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src/docs-content'),
    path.resolve(process.cwd(), 'web/src/docs-content'),
  ];
  try {
    candidates.unshift(fileURLToPath(new URL('../docs-content', import.meta.url)));
  } catch {
    // import.meta.url is not a file URL in some runtimes; fall back to cwd.
  }
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`docs-content directory not found (tried ${candidates.join(', ')})`);
  return found;
}

function findComponentsDir(): string {
  const contentDir = findContentDir();
  return path.resolve(contentDir, '..', 'components');
}

function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    const lower = code.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'nbsp') return ' ';
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return m;
  });
}

function sliceBalanced(source: string, openIndex: number, openChar: string, closeChar: string): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return '';
}

function stripBalancedBraces(input: string): string {
  let out = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        out += ch;
        if (i + 1 < input.length) out += input[i + 1];
        i += 1;
      } else {
        if (ch === quote) quote = null;
        out += ch;
      }
      continue;
    }
    if (depth > 0) {
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      continue;
    }
    if (ch === '{') {
      depth = 1;
      continue;
    }
    out += ch;
  }
  return depth > 0 ? out.replace(/\{[^}]*$/, '') : out;
}

function unescapeJsString(value: string): string {
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\(['"`\\])/g, '$1');
}

function htmlToText(html: string): string {
  const withBreaks = html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ');
  return decodeEntities(withBreaks).replace(/\u00a0/g, ' ');
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function extractQuotedStrings(block: string): string[] {
  const out: string[] = [];
  const re = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block))) {
    const raw = m[1] ?? m[2] ?? '';
    const value = normalizeText(unescapeJsString(raw));
    if (value) out.push(value);
  }
  return out;
}

function extractFaq(fm: string): { items: SearchFaqItem[]; block: string } {
  const decl = fm.match(/const\s+FAQ\b[^=]*=\s*\[/);
  if (!decl || decl.index === undefined) return { items: [], block: '' };
  const bracketIndex = decl.index + decl[0].lastIndexOf('[');
  const inner = sliceBalanced(fm, bracketIndex, '[', ']');
  const items: SearchFaqItem[] = [];
  const itemRe = /\{\s*q:\s*(['"])((?:\\.|(?!\1)[^\\])*?)\1\s*,\s*a:\s*(['"])((?:\\.|(?!\3)[^\\])*?)\3\s*,?\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(inner))) {
    const q = normalizeText(unescapeJsString(m[2]));
    const a = normalizeText(unescapeJsString(m[4]));
    if (q && a) items.push({ q, a });
  }
  return { items, block: fm.slice(bracketIndex, bracketIndex + inner.length + 2) };
}

function extractFrontmatterExtra(fm: string, faqBlock: string): string {
  let rest = fm;
  if (faqBlock) rest = rest.replace(faqBlock, ' ');
  rest = rest.replace(/^\s*import\s.*$/gm, ' ');
  rest = rest.replace(/^\s*(interface|type)\s.*$/gm, ' ');
  const values = extractQuotedStrings(rest).filter((v) => {
    if (v.length < 2) return false;
    if (v.startsWith('.') || v.startsWith('/')) return false;
    if (v === 'en' || v === 'zh') return false;
    return true;
  });
  return values.join(' | ');
}

function extractArrayPair(fm: string, declName: string): { zh: string; en: string } {
  const idx = fm.indexOf(`const ${declName}`);
  if (idx < 0) return { zh: '', en: '' };
  const questionIdx = fm.indexOf('?', idx);
  if (questionIdx < 0) return { zh: '', en: '' };
  const firstStart = fm.indexOf('[', questionIdx);
  if (firstStart < 0) return { zh: '', en: '' };
  const first = sliceBalanced(fm, firstStart, '[', ']');
  const colonIdx = fm.indexOf(':', firstStart + first.length + 1);
  const secondStart = colonIdx >= 0 ? fm.indexOf('[', colonIdx) : -1;
  const second = secondStart >= 0 ? sliceBalanced(fm, secondStart, '[', ']') : '';
  const collect = (inner: string) =>
    extractQuotedStrings(inner)
      .filter((v) => v.length >= 2)
      .join(' | ');
  return { zh: collect(first), en: collect(second) };
}

function linuxReferenceText(contentLang: 'en' | 'zh'): string {
  const file = path.join(findComponentsDir(), 'LinuxRequirements.astro');
  if (!existsSync(file)) return '';
  const source = readFileSync(file, 'utf8');
  const fmMatch = source.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!fmMatch) return '';
  const fm = fmMatch[1];
  const rows = extractArrayPair(fm, 'rows');
  const pkgs = extractArrayPair(fm, 'pkgs');
  const parts = [rows?.[contentLang], pkgs?.[contentLang]].filter(Boolean);
  return normalizeText(parts.join(' | '));
}

interface ExtractedContent {
  headings: SearchHeading[];
  sections: SearchSection[];
  faq: SearchFaqItem[];
  faqHeading: string;
  extra: string;
}

function extractContent(source: string, slug: DocSlug, contentLang: 'en' | 'zh'): ExtractedContent {
  const fmMatch = source.match(/^---\s*\n([\s\S]*?)\n---/);
  const fm = fmMatch ? fmMatch[1] : '';
  let body = fmMatch ? source.slice(fmMatch[0].length) : source;

  const { items: faq, block: faqBlock } = extractFaq(fm);
  const faqHeadingMatch = body.match(/<CompareFaq\b[^>]*\bheading=["']([^"']+)["']/);
  const faqHeading = faqHeadingMatch ? normalizeText(decodeEntities(faqHeadingMatch[1])) : 'Frequently asked questions';

  body = body
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  // Keep the contents of inline JSX code samples (`{`...`}`) before stripping expressions.
  body = body.replace(/\{\s*`([\s\S]*?)`\s*\}/g, (_m, code: string) => ` ${unescapeJsString(code)} `);

  // Drop component invocations (CompareFaq, Giscus, LinuxRequirements).
  body = body.replace(/<(Giscus|CompareFaq|LinuxRequirements)\b[^>]*?\/>/g, ' ');
  body = stripBalancedBraces(body);

  const headings: SearchHeading[] = [];
  const sections: SearchSection[] = [];
  const seen = new Set<string>();
  const headingRe = /<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/gi;

  let current: { id: string; heading: string; level: number; chunks: string[] } | null = null;
  let lastIndex = 0;
  let introChunks: string[] = [];
  let m: RegExpExecArray | null;

  const pushChunk = (html: string) => {
    const text = normalizeText(htmlToText(html));
    if (!text) return;
    if (current) current.chunks.push(text);
    else introChunks.push(text);
  };

  while ((m = headingRe.exec(body))) {
    pushChunk(body.slice(lastIndex, m.index));
    if (current) {
      sections.push({
        id: current.id,
        heading: current.heading,
        level: current.level,
        text: normalizeText(current.chunks.join(' ')),
      });
    }
    const headingText = normalizeHeadingText(htmlToText(m[3]));
    if (!headingText) {
      current = null;
    } else {
      const level = Number(m[1]);
      const explicitId = m[2].match(/\bid=["']([^"']+)["']/);
      let id: string;
      if (explicitId && explicitId[1].trim()) {
        id = explicitId[1].trim();
        seen.add(id);
      } else {
        id = uniqueHeadingId(headingText, seen);
      }
      headings.push({ id, text: headingText, level });
      current = { id, heading: headingText, level, chunks: [] };
    }
    lastIndex = headingRe.lastIndex;
  }
  pushChunk(body.slice(lastIndex));
  if (current) {
    sections.push({
      id: current.id,
      heading: current.heading,
      level: current.level,
      text: normalizeText(current.chunks.join(' ')),
    });
  }

  let extra = extractFrontmatterExtra(fm, faqBlock);

  if (slug === 'linux') {
    const linuxText = linuxReferenceText(contentLang);
    if (linuxText) {
      sections.push({ id: '', heading: '', level: 2, text: linuxText });
      extra = normalizeText(`${extra} ${linuxText}`);
    }
  }

  if (faq.length) {
    const faqId = uniqueHeadingId(faqHeading, seen);
    headings.push({ id: faqId, text: faqHeading, level: 2 });
    sections.push({
      id: faqId,
      heading: faqHeading,
      level: 2,
      text: normalizeText(faq.map((item) => `${item.q} ${item.a}`).join(' ')),
    });
  }

  if (introChunks.length) {
    extra = normalizeText(`${extra} ${introChunks.join(' ')}`);
  }

  return { headings, sections, faq, faqHeading, extra };
}

const cache = new Map<Lang, DocsSearchIndex>();

export function buildDocsSearchIndex(lang: Lang): DocsSearchIndex {
  const cached = cache.get(lang);
  if (cached) return cached;

  const msg = getDocsLocale(lang);
  const baseDir = findContentDir();
  const contentLang: 'en' | 'zh' = lang === 'zh' || lang === 'zh-tw' ? 'zh' : 'en';
  const fallbackDir = path.join(baseDir, contentLang);

  const docs: SearchDocEntry[] = DOC_DEFS.map((def) => {
    const nativeCandidate = path.join(baseDir, lang, `${def.slug}.astro`);
    const file = existsSync(nativeCandidate)
      ? nativeCandidate
      : path.join(fallbackDir, `${def.slug}.astro`);
    const source = readFileSync(file, 'utf8');
    const meta = msg.docs[def.slug];
    const extracted = extractContent(source, def.slug, contentLang);
    const entry: SearchDocEntry = {
      slug: def.slug,
      url: docsHref(lang, def.slug),
      title: meta.title,
      lead: meta.lead,
      category: def.category,
      keywords: meta.keywords ?? '',
      headings: extracted.headings,
      sections: extracted.sections,
      faq: extracted.faq,
      extra: extracted.extra,
    };
    if ('badge' in def && def.badge) entry.badge = def.badge;
    return entry;
  });

  const index: DocsSearchIndex = {
    version: 1,
    lang,
    contentLang,
    docs,
  };
  cache.set(lang, index);
  return index;
}
