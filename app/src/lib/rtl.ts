/**
 * Deep RTL & Arabic directionality helpers (#853 follow-up).
 *
 * Keeps locale directionality (`ar`, `he`, `fa`, `ur`) and automatic BiDi
 * content detection pure and shared across `i18n/index.ts`, HTML/PDF exports,
 * and unit tests.
 */

export const RTL_LOCALES: ReadonlySet<string> = new Set(['ar', 'he', 'iw', 'fa', 'ur']);

export function isRtlLocale(lang?: string | null): boolean {
  if (!lang || typeof lang !== 'string') return false;
  const base = lang.trim().toLowerCase().split(/[-_]/)[0];
  return RTL_LOCALES.has(base);
}

export function htmlDirFor(lang?: string | null): 'rtl' | 'ltr' {
  return isRtlLocale(lang) ? 'rtl' : 'ltr';
}

// Arabic (U+0600-06FF, U+0750-077F, U+08A0-08FF, Presentation Forms), Hebrew (U+0590-05FF, U+FB1D-FB4F)
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const HEBREW_RE = /[\u0590-\u05FF\uFB1D-\uFB4F]/g;
// Strong LTR scripts: Latin (+ Vietnamese Ext Additional), Greek, Cyrillic, Indic/Devanagari/Thai, CJK, Hangul
const STRONG_LTR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0900-\u0E7F\u1E00-\u1EFF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

function stripNonProse(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');
}

/**
 * Determine whether the prose of a Markdown/HTML document is predominantly
 * Right-to-Left, returning `'ar'` for Arabic/Persian/Urdu or `'he'` for Hebrew,
 * or `null` for LTR content.
 */
export function detectRtlLang(raw: string): 'ar' | 'he' | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = stripNonProse(raw);
  const arCount = (cleaned.match(ARABIC_RE) ?? []).length;
  const heCount = (cleaned.match(HEBREW_RE) ?? []).length;
  const rtlCount = arCount + heCount;
  if (rtlCount < 4) return null;
  const ltrCount = (cleaned.match(STRONG_LTR_RE) ?? []).length;
  if (rtlCount < ltrCount) return null;
  return heCount > arCount ? 'he' : 'ar';
}

/**
 * Strip code fences, inline code, HTML tags, and URLs, then determine whether
 * the prose of a Markdown/HTML document is predominantly Right-to-Left (e.g. Arabic or Hebrew).
 */
export function detectRtlContent(raw: string): boolean {
  return detectRtlLang(raw) !== null;
}
