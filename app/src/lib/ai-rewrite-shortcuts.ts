/**
 * #884 — Quick commands (自定义快捷命令) for AI rewrite, plus the shared
 * menu / picker command catalog used by the app menu, the right-click
 * context menu, the selection bubble, and the AI rewrite overlay.
 *
 * A quick command is a saved `{ title, prompt }` pair the user adds from the
 * custom-prompt dialog. It shows up as an entry in the "AI 改写" submenus and
 * sends its `prompt` to the provider with the selected text.
 */

export interface AiRewriteShortcut {
  id: string;
  title: string;
  prompt: string;
}

export const AI_SHORTCUTS_MAX = 20;
export const AI_SHORTCUT_TITLE_MAX = 60;

export type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Preset rewrite commands exposed as submenu entries, with their access keys. */
export const AI_REWRITE_MENU_ACTIONS: ReadonlyArray<{
  actionId: string;
  labelKey: string;
  mnemonic: string;
}> = [
  { actionId: 'rewrite', labelKey: 'ai.rewrite', mnemonic: 'R' },
  { actionId: 'shorten', labelKey: 'ai.shorten', mnemonic: 'S' },
  { actionId: 'expand', labelKey: 'ai.expand', mnemonic: 'X' },
  { actionId: 'translateEn', labelKey: 'ai.translateEn', mnemonic: 'E' },
  { actionId: 'translateZh', labelKey: 'ai.translateZh', mnemonic: 'Z' },
  { actionId: 'explain', labelKey: 'ai.explain', mnemonic: 'P' },
];

export const AI_REWRITE_CUSTOM_MNEMONIC = 'C';

export function aiRewritePresetCommandId(actionId: string): string {
  return `ai.rewrite.${actionId}`;
}

export function aiRewriteShortcutCommandId(shortcutId: string): string {
  return `ai.rewrite.shortcut.${shortcutId}`;
}

export const AI_REWRITE_CUSTOM_COMMAND_ID = 'ai.rewrite.custom';

export type ParsedAiRewriteCommand =
  | { kind: 'preset'; actionId: string }
  | { kind: 'shortcut'; shortcutId: string }
  | { kind: 'custom' };

/** Inverse of the command-id helpers above; null for anything else. */
export function parseAiRewriteCommandId(id: string): ParsedAiRewriteCommand | null {
  if (id === AI_REWRITE_CUSTOM_COMMAND_ID) return { kind: 'custom' };
  if (!id.startsWith('ai.rewrite.')) return null;
  const rest = id.slice('ai.rewrite.'.length);
  if (!rest) return null;
  if (rest.startsWith('shortcut.')) {
    const shortcutId = rest.slice('shortcut.'.length);
    return shortcutId ? { kind: 'shortcut', shortcutId } : null;
  }
  return { kind: 'preset', actionId: rest };
}

export interface AiRewriteCommand {
  /** Dispatch / menu id: ai.rewrite.<preset> | ai.rewrite.shortcut.<id> | ai.rewrite.custom */
  commandId: string;
  kind: 'preset' | 'shortcut' | 'custom';
  label: string;
  /** Access key shown beside the label (single ASCII char), or '' when none. */
  mnemonic: string;
  /** Preset action id, or 'custom' for quick commands / the custom prompt entry. */
  actionId: string;
  /** Prompt to prefill for quick commands. */
  prompt?: string;
  /** True when picking the command should start the rewrite right away. */
  autoStart: boolean;
}

export interface AiRewriteCommandGroups {
  presets: AiRewriteCommand[];
  shortcuts: AiRewriteCommand[];
  custom: AiRewriteCommand;
}

/** Quick commands get digit access keys 1–9 in menu order. */
export function aiRewriteShortcutMnemonic(index: number): string {
  return index >= 0 && index < 9 ? String(index + 1) : '';
}

export function aiRewriteCommandGroups(
  t: Translate,
  shortcuts: readonly AiRewriteShortcut[] | undefined,
): AiRewriteCommandGroups {
  const presets: AiRewriteCommand[] = AI_REWRITE_MENU_ACTIONS.map((a) => ({
    commandId: aiRewritePresetCommandId(a.actionId),
    kind: 'preset',
    label: t(a.labelKey),
    mnemonic: a.mnemonic,
    actionId: a.actionId,
    autoStart: true,
  }));
  const shortcutCommands: AiRewriteCommand[] = (shortcuts ?? []).map((s, i) => ({
    commandId: aiRewriteShortcutCommandId(s.id),
    kind: 'shortcut',
    label: s.title,
    mnemonic: aiRewriteShortcutMnemonic(i),
    actionId: 'custom',
    prompt: s.prompt,
    autoStart: true,
  }));
  const custom: AiRewriteCommand = {
    commandId: AI_REWRITE_CUSTOM_COMMAND_ID,
    kind: 'custom',
    label: t('ai.customPrompt'),
    mnemonic: AI_REWRITE_CUSTOM_MNEMONIC,
    actionId: 'custom',
    autoStart: false,
  };
  return { presets, shortcuts: shortcutCommands, custom };
}

/** Flattened order shown in the submenus / picker: presets, quick commands, custom. */
export function flattenAiRewriteCommands(groups: AiRewriteCommandGroups): AiRewriteCommand[] {
  return [...groups.presets, ...groups.shortcuts, groups.custom];
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function cleanPrompt(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function makeAiRewriteShortcutId(): string {
  return `airw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Title shown when the user leaves the title blank: first line, clipped. */
export function deriveAiRewriteShortcutTitle(prompt: string, maxLen = 16): string {
  const firstLine = prompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  if (!firstLine) return '';
  return firstLine.length > maxLen ? `${firstLine.slice(0, maxLen)}…` : firstLine;
}

/** Persisted-blob sanitation for settings.load(); drops malformed entries. */
export function normalizeAiRewriteShortcuts(raw: unknown): AiRewriteShortcut[] {
  if (!Array.isArray(raw)) return [];
  const out: AiRewriteShortcut[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const prompt = cleanPrompt(rec.prompt);
    if (!prompt) continue;
    let id = cleanText(rec.id);
    if (!id || seen.has(id)) id = makeAiRewriteShortcutId();
    while (seen.has(id)) id = makeAiRewriteShortcutId();
    seen.add(id);
    const title = cleanText(rec.title).slice(0, AI_SHORTCUT_TITLE_MAX) || deriveAiRewriteShortcutTitle(prompt);
    out.push({ id, title, prompt });
    if (out.length >= AI_SHORTCUTS_MAX) break;
  }
  return out;
}

/**
 * Add a quick command. Re-adding the same title replaces its prompt instead of
 * creating a duplicate. Returns null when the prompt is empty or the list is
 * full (and the title is new).
 */
export function addAiRewriteShortcut(
  shortcuts: readonly AiRewriteShortcut[],
  title: string,
  prompt: string,
): { list: AiRewriteShortcut[]; added: AiRewriteShortcut | null; duplicate: boolean } {
  const trimmedPrompt = cleanPrompt(prompt);
  if (!trimmedPrompt) return { list: [...shortcuts], added: null, duplicate: false };
  const resolvedTitle =
    cleanText(title).slice(0, AI_SHORTCUT_TITLE_MAX) || deriveAiRewriteShortcutTitle(trimmedPrompt);
  const existingIdx = shortcuts.findIndex((s) => s.title === resolvedTitle);
  if (existingIdx >= 0) {
    const updated: AiRewriteShortcut = { ...shortcuts[existingIdx], prompt: trimmedPrompt };
    const list = [...shortcuts];
    list[existingIdx] = updated;
    return { list, added: updated, duplicate: true };
  }
  if (shortcuts.length >= AI_SHORTCUTS_MAX) {
    return { list: [...shortcuts], added: null, duplicate: false };
  }
  const entry: AiRewriteShortcut = { id: makeAiRewriteShortcutId(), title: resolvedTitle, prompt: trimmedPrompt };
  return { list: [...shortcuts, entry], added: entry, duplicate: false };
}

export function removeAiRewriteShortcut(
  shortcuts: readonly AiRewriteShortcut[],
  id: string,
): AiRewriteShortcut[] {
  return shortcuts.filter((s) => s.id !== id);
}
