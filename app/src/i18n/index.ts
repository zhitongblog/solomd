/**
 * App-level i18n. Lightweight: no library, just a translations map + a
 * reactive `t()` function driven by the settings store's `language` field.
 *
 * Performance: only `en` (the universal fallback) is statically imported into
 * the main entry chunk. All 34 other locale packs (~5 MB total) are split into
 * individual dynamic chunks and loaded on demand (preloaded for the active
 * language before app mount in `main.ts` so there is zero English flash).
 */

import { computed, ref, watchEffect } from 'vue';
import { useSettingsStore } from '../stores/settings';
import { htmlDirFor, isRtlLocale } from '../lib/rtl';
export { htmlDirFor, isRtlLocale };
import { en } from './en';

type Dict = Record<string, unknown>;

const LOCALE_LOADERS: Record<string, () => Promise<Dict>> = {
  zh: () => import('./zh').then((m) => m.zh as Dict),
  'zh-TW': () => import('./zh-TW').then((m) => m.zhTW as Dict),
  ja: () => import('./ja').then((m) => m.ja as Dict),
  ko: () => import('./ko').then((m) => m.ko as Dict),
  de: () => import('./de').then((m) => m.de as Dict),
  fr: () => import('./fr').then((m) => m.fr as Dict),
  es: () => import('./es').then((m) => m.es as Dict),
  pt: () => import('./pt').then((m) => m.pt as Dict),
  it: () => import('./it').then((m) => m.it as Dict),
  pl: () => import('./pl').then((m) => m.pl as Dict),
  nl: () => import('./nl').then((m) => m.nl as Dict),
  tr: () => import('./tr').then((m) => m.tr as Dict),
  sv: () => import('./sv').then((m) => m.sv as Dict),
  uk: () => import('./uk').then((m) => m.uk as Dict),
  ru: () => import('./ru').then((m) => m.ru as Dict),
  ar: () => import('./ar').then((m) => m.ar as Dict),
  vi: () => import('./vi').then((m) => m.vi as Dict),
  id: () => import('./id').then((m) => m.id as Dict),
  th: () => import('./th').then((m) => m.th as Dict),
  hi: () => import('./hi').then((m) => m.hi as Dict),
  cs: () => import('./cs').then((m) => m.cs as Dict),
  he: () => import('./he').then((m) => m.he as Dict),
  no: () => import('./no').then((m) => m.no as Dict),
  da: () => import('./da').then((m) => m.da as Dict),
  fi: () => import('./fi').then((m) => m.fi as Dict),
  ca: () => import('./ca').then((m) => m.ca as Dict),
  ro: () => import('./ro').then((m) => m.ro as Dict),
  hu: () => import('./hu').then((m) => m.hu as Dict),
  el: () => import('./el').then((m) => m.el as Dict),
  sk: () => import('./sk').then((m) => m.sk as Dict),
  ms: () => import('./ms').then((m) => m.ms as Dict),
  hr: () => import('./hr').then((m) => m.hr as Dict),
  fa: () => import('./fa').then((m) => m.fa as Dict),
  ur: () => import('./ur').then((m) => m.ur as Dict),
};

const loadedDicts = new Map<string, Dict>([['en', en as Dict]]);
const inflightLoads = new Map<string, Promise<void>>();
/** Monotonic reactive revision bumped whenever a lazy locale finishes loading. */
const localeVersion = ref(0);

/** True when `lang` is already available synchronously in memory. */
export function isLocaleLoaded(lang: string): boolean {
  return loadedDicts.has(lang);
}

/**
 * Load the dictionary chunk for `lang` if it is not already in memory.
 * Concurrent calls for the same locale share one promise; unknown locales
 * resolve immediately and fall back to English.
 */
export function ensureLocaleLoaded(lang: string): Promise<void> {
  if (!lang || loadedDicts.has(lang)) return Promise.resolve();
  if (!Object.prototype.hasOwnProperty.call(LOCALE_LOADERS, lang)) return Promise.resolve();
  const loader = LOCALE_LOADERS[lang];
  if (!loader) return Promise.resolve();
  const existing = inflightLoads.get(lang);
  if (existing) return existing;
  const p = loader()
    .then((dict) => {
      if (dict && typeof dict === 'object') {
        loadedDicts.set(lang, dict);
        localeVersion.value += 1;
      }
    })
    .catch((err) => {
      console.warn(`[i18n] failed to load locale "${lang}"`, err);
    })
    .finally(() => {
      inflightLoads.delete(lang);
    });
  inflightLoads.set(lang, p);
  return p;
}

/** The raw dictionaries, for features that search translations (#352 settings
 *  search looks an English keyword up in `en` and matches the translation). */
export function getDict(lang: string): unknown {
  void localeVersion.value;
  const dict = loadedDicts.get(lang);
  if (dict) return dict;
  if (lang && lang !== 'en') void ensureLocaleLoaded(lang);
  return en;
}

export function useI18n() {
  const settings = useSettingsStore();
  const dict = computed(() => {
    void localeVersion.value;
    const lang = settings.language;
    const loaded = loadedDicts.get(lang);
    if (loaded) return loaded;
    if (lang && lang !== 'en') void ensureLocaleLoaded(lang);
    return en;
  });

  function lookup(d: any, parts: string[]): string | undefined {
    let cur: any = d;
    for (const p of parts) {
      if (cur == null) return undefined;
      cur = cur[p];
    }
    return typeof cur === 'string' ? cur : undefined;
  }

  function t(key: string, params?: Record<string, string | number>): string {
    const parts = key.split('.');
    // v4.3.5: try active language first, then fall back to English, then to
    // the raw key. Previously missing keys returned the key itself, which
    // made any partially-translated feature look broken in non-en/zh locales.
    let str = lookup(dict.value, parts) ?? lookup(en, parts) ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
      }
    }
    return str;
  }

  return { t, lang: computed(() => settings.language) };
}

/** BCP 47 tag for `<html lang>`; normalize Simplified Chinese and Norwegian Bokmål. */
export function htmlLangFor(lang: string): string {
  if (lang === 'zh') return 'zh-CN';
  if (lang === 'zh-TW') return 'zh-TW';
  if (lang === 'no') return 'nb';
  return lang || 'en';
}

/**
 * K4 — keep `<html lang>` on the UI language. index.html ships "en", so a
 * Chinese UI was tagged English: WebKit picked Japanese-style glyphs for
 * shared Han code points, and hyphenation followed English rules. Called once
 * per window (main.ts) after Pinia is installed, so the slideshow and
 * quick-capture windows follow too.
 */
export function followHtmlLang(): void {
  const settings = useSettingsStore();
  watchEffect(() => {
    const lang = settings.language;
    if (lang && lang !== 'en') void ensureLocaleLoaded(lang);
    const dir = htmlDirFor(lang);
    document.documentElement.lang = htmlLangFor(lang);
    document.documentElement.dir = dir;
    document.documentElement.dataset.dir = dir;
  });
}
