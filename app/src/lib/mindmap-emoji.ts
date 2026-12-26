/**
 * #947 — Curated cross-platform Emoji icon library & leading-icon helpers for Mindmap nodes.
 *
 * Intentionally excludes Regional Indicator country flag glyphs (e.g. 🇨🇳/🇺🇸),
 * which Windows renders as broken two-letter Latin codes instead of flag icons.
 */

export interface MindmapEmojiCategory {
  id: string;
  labelZh: string;
  labelEn: string;
  icon: string;
  items: readonly string[];
}

export const MINDMAP_EMOJI_STORAGE_KEY = 'solomd.mindmap.emojiCategories.v1';
export const MINDMAP_EMOJI_UPDATED_EVENT = 'solomd:mindmap-emoji-updated';

export const MINDMAP_EMOJI_CATEGORIES: readonly MindmapEmojiCategory[] = [
  {
    id: 'status',
    labelZh: '状态',
    labelEn: 'Status',
    icon: '⭐',
    items: [
      '⭐', '🔥', '✅', '❌', '⚠️', '❗', '❓', '💡',
      '🎯', '📌', '🔖', '🏁', '🚀', '⚡', '🔔', '🔒',
      '🔓', '⏳', '⌛', '🆕', '🆗', '🔴', '🟠', '🟡',
      '🟢', '🔵', '🟣', '⚫', '⚪', '💎', '🏆', '🥇',
    ],
  },
  {
    id: 'numbers',
    labelZh: '序号',
    labelEn: 'Numbers',
    icon: '1️⃣',
    items: [
      '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣',
      '9️⃣', '🔟', '0️⃣', '#️⃣', '①', '②', '③', '④',
      '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '🅰️', '🅱️',
    ],
  },
  {
    id: 'work',
    labelZh: '办公',
    labelEn: 'Work',
    icon: '📝',
    items: [
      '📝', '📄', '📁', '📂', '📊', '📈', '📉', '📅',
      '📆', '🗂️', '📋', '📎', '✏️', '🖊️', '📚', '📖',
      '🎓', '💻', '🖥️', '⌨️', '📱', '🔧', '⚙️', '🧪',
      '🔬', '🧭', '🗺️', '💼', '🧩', '📦', '🛡️', '🔑',
    ],
  },
  {
    id: 'people',
    labelZh: '表情',
    labelEn: 'Faces',
    icon: '😊',
    items: [
      '😀', '😄', '😊', '🤔', '😎', '🥳', '😅', '😢',
      '😡', '👍', '👎', '👏', '🙌', '🤝', '🙏', '💪',
      '👀', '🧠', '👤', '👥', '👨‍💻', '👩‍💻', '🎉', '🎊',
    ],
  },
  {
    id: 'symbols',
    labelZh: '符号',
    labelEn: 'Symbols',
    icon: '➡️',
    items: [
      '➡️', '⬅️', '⬆️', '⬇️', '↗️', '↘️', '🔄', '🔁',
      '➕', '➖', '✖️', '➗', '✔️', '☑️', '▪️', '▫️',
      '🔶', '🔷', '🔸', '🔹', '🔺', '🔻', '💬', '💭',
      '🔗', '🏷️', '📍', '✨',
    ],
  },
  {
    id: 'life',
    labelZh: '生活',
    labelEn: 'Life',
    icon: '🌱',
    items: [
      '🌟', '☀️', '🌙', '☁️', '🌈', '🌱', '🌿', '🌳',
      '🌸', '🍀', '🍎', '☕', '🍵', '🎵', '🎨', '📷',
      '🎬', '✈️', '🚗', '🏠', '🏢', '🌍', '❤️', '🧡',
      '💛', '💚', '💙', '💜',
    ],
  },
];

/**
 * Matches ONE leading emoji / symbol icon at the very beginning of a node label:
 * - Keycap sequences (`1️⃣`, `#️⃣`)
 * - Standard Emoji / Extended_Pictographic (including optional variation selector
 *   `\uFE0F`, skin tone modifiers, and ZWJ sequences like `👨‍💻`)
 * - Circled numbers (`①`..`⑩`)
 * - Single-codepoint geometric/arrow dingbats (`✔️`, `➡️`, etc.)
 *
 * Intentionally does NOT match ASCII letters, digits, CJK characters, or punctuation.
 */
const LEADING_ICON_RE =
  /^(?:[#*0-9]\uFE0F?\u20E3|[\u2460-\u2473]|[\u{1F1E6}-\u{1F1FF}]{2}|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)|[\u2190-\u21FF\u2300-\u27BF\u2B00-\u2BFF])(?:\uFE0F)?/u;

function matchCustomCatalogLeadingIcon(trimmed: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(MINDMAP_EMOJI_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const tokens: string[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || !Array.isArray((entry as Record<string, unknown>).items)) continue;
      for (const item of (entry as Record<string, unknown>).items as unknown[]) {
        if (typeof item === 'string' && item.trim()) tokens.push(item.trim());
      }
    }
    if (tokens.length === 0) return null;
    // Match longest custom tokens first; require trailing whitespace or EOL so
    // custom symbols/short labels never slice into normal words.
    tokens.sort((a, b) => b.length - a.length);
    for (const tok of tokens) {
      if (trimmed.startsWith(tok)) {
        const after = trimmed.slice(tok.length);
        if (after.length === 0 || /^[ \t]/.test(after)) {
          return tok;
        }
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

export function extractLeadingEmoji(text: string): string | null {
  const trimmed = String(text ?? '').trimStart();
  const match = LEADING_ICON_RE.exec(trimmed);
  if (match) return match[0];
  return matchCustomCatalogLeadingIcon(trimmed);
}

export function hasLeadingEmoji(text: string): boolean {
  return extractLeadingEmoji(text) !== null;
}

/**
 * #947 — Remove ONLY a leading emoji icon (and immediate horizontal spaces after it).
 * Any emojis appearing in the middle or end of the node text are preserved untouched.
 */
export function stripLeadingEmoji(text: string): string {
  const raw = String(text ?? '');
  const leadSpaceMatch = /^([ \t]*)/.exec(raw);
  const leadSpace = leadSpaceMatch ? leadSpaceMatch[1] : '';
  const body = raw.slice(leadSpace.length);
  const icon = extractLeadingEmoji(body);
  if (!icon) return raw;
  const rest = body.slice(icon.length).replace(/^[ \t]+/, '');
  return leadSpace + rest;
}

/**
 * #947 — Apply an emoji icon to the start of a node label.
 * If the label already starts with an emoji icon, replaces that leading icon;
 * otherwise prepends `${emoji} ` while preserving any existing text and middle/trailing emojis.
 */
export function prependLeadingEmoji(text: string, emoji: string): string {
  const icon = String(emoji ?? '').trim();
  if (!icon) return String(text ?? '');
  const stripped = stripLeadingEmoji(text).trimStart();
  if (!stripped) return icon;
  return `${icon} ${stripped}`;
}

// ---------------------------------------------------------------------------
// #965 — Custom Emoji Categories & Icons Manager (pure helpers + persistence)
// ---------------------------------------------------------------------------

export function cloneDefaultEmojiCategories(): MindmapEmojiCategory[] {
  return MINDMAP_EMOJI_CATEGORIES.map((c) => ({
    ...c,
    items: [...c.items],
  }));
}

/**
 * Split a user-entered string of emoji/symbol characters into grapheme clusters
 * (preserving ZWJ sequences like 👨‍💻 and keycaps like 1️⃣), trimming spaces
 * and deduplicating tokens in input order.
 */
export function parseEmojiTokens(raw: string): string[] {
  const src = String(raw ?? '').trim();
  if (!src) return [];
  const pieces: string[] = [];
  const SegCtor = (Intl as unknown as { Segmenter?: new (loc?: string, opts?: { granularity: string }) => { segment: (s: string) => Iterable<{ segment: string }> } }).Segmenter;
  if (typeof SegCtor === 'function') {
    const seg = new SegCtor(undefined, { granularity: 'grapheme' });
    for (const part of seg.segment(src)) {
      const tok = part.segment.trim();
      if (tok) pieces.push(tok);
    }
  } else {
    for (const part of src.split(/\s+/)) {
      const tok = part.trim();
      if (tok) pieces.push(tok);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of pieces) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

export function addIconsToCategory(
  categories: readonly MindmapEmojiCategory[],
  catId: string,
  rawInput: string,
): MindmapEmojiCategory[] {
  const tokens = parseEmojiTokens(rawInput);
  if (tokens.length === 0) return categories.map((c) => ({ ...c, items: [...c.items] }));
  return categories.map((c) => {
    if (c.id !== catId) return { ...c, items: [...c.items] };
    const existing = new Set(c.items);
    const added = tokens.filter((t) => !existing.has(t));
    return { ...c, items: [...c.items, ...added] };
  });
}

export function removeIconFromCategory(
  categories: readonly MindmapEmojiCategory[],
  catId: string,
  index: number,
): MindmapEmojiCategory[] {
  return categories.map((c) => {
    if (c.id !== catId) return { ...c, items: [...c.items] };
    if (index < 0 || index >= c.items.length) return { ...c, items: [...c.items] };
    const next = [...c.items];
    next.splice(index, 1);
    return { ...c, items: next };
  });
}

export function moveIconInCategory(
  categories: readonly MindmapEmojiCategory[],
  catId: string,
  index: number,
  delta: -1 | 1,
): MindmapEmojiCategory[] {
  return categories.map((c) => {
    if (c.id !== catId) return { ...c, items: [...c.items] };
    const target = index + delta;
    if (index < 0 || index >= c.items.length || target < 0 || target >= c.items.length) {
      return { ...c, items: [...c.items] };
    }
    const next = [...c.items];
    const tmp = next[index];
    next[index] = next[target];
    next[target] = tmp;
    return { ...c, items: next };
  });
}

/**
 * #970 / #971 — Keep the icon manager's selected index valid after deletions,
 * category switches, or external refreshes (returns null when empty).
 */
export function clampIconSelection(length: number, index: number | null): number | null {
  if (length <= 0 || index === null || index < 0) return null;
  return Math.min(index, length - 1);
}

/**
 * #970 — Move an icon left/right while returning the updated selection index so
 * consecutive moves keep following the same icon.
 */
export function moveIconWithSelection(
  categories: readonly MindmapEmojiCategory[],
  catId: string,
  index: number,
  delta: -1 | 1,
): { categories: MindmapEmojiCategory[]; nextIndex: number } {
  const cat = categories.find((c) => c.id === catId);
  const target = index + delta;
  if (!cat || index < 0 || index >= cat.items.length || target < 0 || target >= cat.items.length) {
    return { categories: categories.map((c) => ({ ...c, items: [...c.items] })), nextIndex: index };
  }
  return {
    categories: moveIconInCategory(categories, catId, index, delta),
    nextIndex: target,
  };
}

export function addEmojiCategory(
  categories: readonly MindmapEmojiCategory[],
  rawLabel: string,
  rawIcon = '✨',
): { categories: MindmapEmojiCategory[]; createdId: string | null } {
  const label = String(rawLabel ?? '').trim().slice(0, 24);
  if (!label) {
    return { categories: categories.map((c) => ({ ...c, items: [...c.items] })), createdId: null };
  }
  const iconTokens = parseEmojiTokens(rawIcon);
  const icon = iconTokens[0] || '✨';
  const baseSlug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'custom';
  const existingIds = new Set(categories.map((c) => c.id));
  let id = `custom-${baseSlug}`;
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `custom-${baseSlug}-${suffix++}`;
  }
  const next: MindmapEmojiCategory[] = [
    ...categories.map((c) => ({ ...c, items: [...c.items] })),
    { id, labelZh: label, labelEn: label, icon, items: [] },
  ];
  return { categories: next, createdId: id };
}

export function removeEmojiCategory(
  categories: readonly MindmapEmojiCategory[],
  catId: string,
): MindmapEmojiCategory[] {
  if (categories.length <= 1) {
    return categories.map((c) => ({ ...c, items: [...c.items] }));
  }
  const filtered = categories.filter((c) => c.id !== catId);
  if (filtered.length === 0) {
    return categories.map((c) => ({ ...c, items: [...c.items] }));
  }
  return filtered.map((c) => ({ ...c, items: [...c.items] }));
}

export function loadMindmapEmojiCategories(): MindmapEmojiCategory[] {
  try {
    const raw = localStorage.getItem(MINDMAP_EMOJI_STORAGE_KEY);
    if (!raw) return cloneDefaultEmojiCategories();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return cloneDefaultEmojiCategories();
    const valid: MindmapEmojiCategory[] = [];
    const seenIds = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String((entry as Record<string, unknown>).id ?? '').trim();
      const labelZh = String((entry as Record<string, unknown>).labelZh ?? '').trim();
      const labelEn = String((entry as Record<string, unknown>).labelEn ?? '').trim() || labelZh;
      const icon = String((entry as Record<string, unknown>).icon ?? '✨').trim() || '✨';
      const rawItems = (entry as Record<string, unknown>).items;
      if (!id || !labelZh || seenIds.has(id) || !Array.isArray(rawItems)) continue;
      seenIds.add(id);
      const items = rawItems
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter((x) => x.length > 0);
      valid.push({ id, labelZh, labelEn, icon, items });
    }
    return valid.length > 0 ? valid : cloneDefaultEmojiCategories();
  } catch {
    return cloneDefaultEmojiCategories();
  }
}

export function saveMindmapEmojiCategories(categories: readonly MindmapEmojiCategory[]): void {
  let persisted = false;
  try {
    localStorage.setItem(MINDMAP_EMOJI_STORAGE_KEY, JSON.stringify(categories));
    persisted = true;
  } catch {
    /* ignore storage quota errors */
  }
  if (persisted && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MINDMAP_EMOJI_UPDATED_EVENT));
  }
}

export function resetMindmapEmojiCategories(): MindmapEmojiCategory[] {
  try {
    localStorage.removeItem(MINDMAP_EMOJI_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MINDMAP_EMOJI_UPDATED_EVENT));
  }
  return cloneDefaultEmojiCategories();
}
