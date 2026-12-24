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
  /^(?:[#*0-9]\uFE0F?\u20E3|[\u2460-\u2473]|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*))(?:\uFE0F)?/u;

export function extractLeadingEmoji(text: string): string | null {
  const trimmed = String(text ?? '').trimStart();
  const match = LEADING_ICON_RE.exec(trimmed);
  return match ? match[0] : null;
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
  const iconMatch = LEADING_ICON_RE.exec(body);
  if (!iconMatch) return raw;
  const rest = body.slice(iconMatch[0].length).replace(/^[ \t]+/, '');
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
