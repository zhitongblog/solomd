/**
 * Deep RTL & Arabic directionality helpers (#853 follow-up).
 *
 * Keeps locale directionality (`ar`, `he`, `fa`, `ur`) and automatic BiDi
 * content detection pure and shared across `i18n/index.ts`, HTML/PDF exports,
 * and unit tests.
 */

export const RTL_LOCALES: ReadonlySet<string> = new Set(['ar', 'he', 'fa', 'ur']);

export function isRtlLocale(lang?: string | null): boolean {
  if (!lang || typeof lang !== 'string') return false;
  const base = lang.trim().toLowerCase().split(/[-_]/)[0];
  return RTL_LOCALES.has(base);
}

export function htmlDirFor(lang?: string | null): 'rtl' | 'ltr' {
  return isRtlLocale(lang) ? 'rtl' : 'ltr';
}

// Arabic (U+0600-06FF, U+0750-077F, U+08A0-08FF, Presentation Forms), Hebrew (U+0590-05FF)
const STRONG_RTL_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const STRONG_LTR_RE = /[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

/**
 * Strip code fences, inline code, HTML tags, and URLs, then determine whether
 * the prose of a Markdown/HTML document is predominantly Right-to-Left (e.g. Arabic).
 */
export function detectRtlContent(raw: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');

  const rtlCount = (cleaned.match(STRONG_RTL_RE) ?? []).length;
  if (rtlCount < 4) return false;
  const ltrCount = (cleaned.match(STRONG_LTR_RE) ?? []).length;
  return rtlCount >= ltrCount;
}
