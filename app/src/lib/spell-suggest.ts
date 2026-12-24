/**
 * Spelling suggestions for the editor's own right-click menu (#376).
 *
 * On Windows the editor shows its own context menu (#210), which replaced the
 * WebView2 menu — and with it the spelling suggestions that menu offered for
 * an underlined word. Neither the native spell checker's verdict nor its
 * suggestions are reachable from JavaScript, so the menu asks the bundled
 * Hunspell dictionary instead (`spellcheck_check` / `spellcheck_suggest`, the
 * same backend as the CodeMirror underline in `cm-spellcheck.ts`).
 *
 * Shared by every editor path: CodeMirror and both Windows textarea editors
 * find the word under the pointer themselves and hand its line text here.
 */
import { invoke } from '@tauri-apps/api/core';

/**
 * #958 — Unicode alphabetic word scanner matching `spellcheck.rs`
 * (`extract_spell_words`): supports Latin, Cyrillic (`ru_RU`, `uk_UA`), Greek,
 * Arabic, Hebrew, etc. while excluding CJK/Kana/Hangul/Thai/Lao/Myanmar/Khmer
 * so words adjacent to CJK without spaces (e.g. `使用teh工具`, `中文карова`)
 * are extracted accurately and pure-CJK lines skip Rust IPC entirely.
 */
const LETTER_RE = /^\p{L}$/u;

function isNonHunspellCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x2fff) || // CJK Radicals / Kangxi
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
    (cp >= 0x3130 && cp <= 0x318f) || // Hangul Compatibility Jamo
    (cp >= 0x31f0 && cp <= 0x31ff) || // Katakana Phonetic Extensions
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xd7b0 && cp <= 0xd7ff) || // Hangul Jamo Extended-B
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff65 && cp <= 0xffdc) || // Halfwidth Katakana & Hangul
    (cp >= 0x0e00 && cp <= 0x0eff) || // Thai & Lao
    (cp >= 0x1000 && cp <= 0x109f) || // Myanmar
    (cp >= 0x1780 && cp <= 0x17ff) || // Khmer
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Unified Ideographs Ext B–F & Compat
  );
}

export function isSpellLetter(ch: string, cp: number): boolean {
  if (isNonHunspellCodePoint(cp)) return false;
  return LETTER_RE.test(ch);
}

function isSpellInner(ch: string, cp: number): boolean {
  return ch === "'" || ch === '\u2019' || ch === '-' || isSpellLetter(ch, cp);
}

/** Fast line pre-filter shared with `cm-spellcheck.ts` so pure-CJK lines never invoke Rust. */
export function hasSpellableLetters(text: string): boolean {
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    if (isSpellLetter(text.slice(i, i + len), cp)) return true;
    i += len;
  }
  return false;
}

export interface WordSpan {
  word: string;
  from: number;
  to: number;
}

/**
 * The spell-checkable word touching `offset` in `text` (offsets in UTF-16 units),
 * with leading/trailing apostrophes and hyphens trimmed. Supports Latin, Cyrillic,
 * Greek, and other alphabetic scripts even when directly adjacent to CJK (#958).
 */
export function wordAt(text: string, offset: number): WordSpan | null {
  let edge: WordSpan | null = null;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    if (!isSpellLetter(text.slice(i, i + len), cp)) {
      i += len;
      continue;
    }
    const start = i;
    i += len;
    while (i < text.length) {
      const ncp = text.codePointAt(i)!;
      const nlen = ncp > 0xffff ? 2 : 1;
      if (isSpellInner(text.slice(i, i + nlen), ncp)) {
        i += nlen;
      } else {
        break;
      }
    }
    let to = i;
    while (to > start && (text[to - 1] === "'" || text[to - 1] === '\u2019' || text[to - 1] === '-')) {
      to--;
    }
    if (start > offset) break;
    if (offset > to) continue;
    const span = { word: text.slice(start, to), from: start, to };
    if (offset < to) return span;
    edge = span;
  }
  return edge;
}

let loadedFor: string | null = null;
let loading: Promise<boolean> | null = null;
let loadingFor: string | null = null;

/** Load the Hunspell dictionary for `lang` once; later calls are free. */
export function ensureSpellDict(lang: string): Promise<boolean> {
  const l = lang || 'en_US';
  if (loadedFor === l) return Promise.resolve(true);
  if (loading && loadingFor === l) return loading;
  loadingFor = l;
  loading = invoke('spellcheck_init', { lang: l })
    .then(() => {
      loadedFor = l;
      return true;
    })
    .catch((e) => {
      console.warn('spellcheck_init failed', e);
      return false;
    })
    .finally(() => {
      if (loadingFor === l) {
        loading = null;
        loadingFor = null;
      }
    });
  return loading;
}

export interface SpellLookup {
  word: string;
  from: number;
  to: number;
  suggestions: string[];
}

/**
 * Check the word at `offset` in `text`. Returns null when there is no word
 * there, the dictionary can't be loaded, or the word is spelled correctly —
 * in all of those cases the menu stays exactly as it was.
 */
export async function lookupMisspelling(
  text: string,
  offset: number,
  lang: string,
): Promise<SpellLookup | null> {
  const span = wordAt(text, offset);
  if (!span || span.word.length < 2) return null;
  if (!(await ensureSpellDict(lang))) return null;
  try {
    const misses = await invoke<unknown[]>('spellcheck_check', { text: span.word });
    if (!Array.isArray(misses) || misses.length === 0) return null;
    const suggestions = await invoke<string[]>('spellcheck_suggest', { word: span.word });
    return { ...span, suggestions: (suggestions ?? []).slice(0, 5) };
  } catch {
    return null;
  }
}

/** Fired after a word is added to the personal dictionary, so the CodeMirror
 *  underline drops its cached verdicts and re-checks. */
export const SPELL_DICT_CHANGED_EVENT = 'solomd:spell-dict-changed';

/** Fired when whether Hunspell should underline at all may have changed —
 *  LanguageTool took over spelling, or its server went away. */
export const SPELL_RECHECK_EVENT = 'solomd:spellcheck-recheck';

export async function addToSpellDict(word: string): Promise<void> {
  await invoke('spellcheck_add_to_dict', { word });
  window.dispatchEvent(new CustomEvent(SPELL_DICT_CHANGED_EVENT, { detail: { word } }));
}
