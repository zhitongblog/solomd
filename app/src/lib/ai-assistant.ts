import { PROVIDERS, providerById, type ProviderId } from './ai-providers';
import type { AiAssistantMode, SavedAiModelProfile } from '../stores/settings';

export interface QuickModelOption {
  /** Selector value: either `profile:<id>` or `provider:<id>`. */
  key: string;
  kind: 'profile' | 'provider';
  label: string;
  provider: string;
  model: string;
  baseUrl?: string;
  keySlot?: string;
}

export interface MentionCandidate {
  path: string;
  name: string;
  stem: string;
  title?: string | null;
}

/**
 * Strip leading `<think>...</think>` or `<thinking>...</thinking>` blocks
 * emitted by reasoning models (DeepSeek-R1, QwQ, local Ollama reasoners, etc.)
 * before applying an assistant reply into the user's markdown note.
 */
export function stripReasoningBlocks(raw: string): string {
  if (!raw) return '';
  let out = raw.replace(/^\s*<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>\s*/gi, '');
  // Also strip any stray closed think blocks later if they appear at top-level
  out = out.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>\n?/gi, '');
  // Strip an unclosed trailing <think>... if cancelled mid-thought
  out = out.replace(/^\s*<(?:think|thinking)>[\s\S]*$/i, '');
  return out.trim();
}

/**
 * Convert `<think>...</think>` (and live streaming unclosed `<think>...`) into a
 * native collapsible `<details class="agent-think">` block so chain-of-thought
 * reasoning is neatly expandable instead of spilling raw into the reply body.
 */
export function formatAssistantDisplayMarkdown(raw: string, isZh = false): string {
  if (!raw) return '';
  const summaryDone = isZh ? '💭 思考过程' : '💭 Thinking';
  const summaryLive = isZh ? '💭 正在思考…' : '💭 Thinking…';

  // Closed <think>...</think> blocks -> collapsed <details>
  let formatted = raw.replace(
    /<(think|thinking)>([\s\S]*?)<\/\1>/gi,
    (_m, _tag, body: string) => {
      const trimmed = body.trim();
      if (!trimmed) return '';
      return `<details class="agent-think">\n<summary>${summaryDone}</summary>\n\n${trimmed}\n\n</details>\n\n`;
    },
  );

  // Unclosed <think>... while streaming -> open <details open>
  formatted = formatted.replace(
    /^\s*<(think|thinking)>([\s\S]*)$/i,
    (_m, _tag, body: string) => {
      const trimmed = body.trim();
      return `<details class="agent-think" open>\n<summary>${summaryLive}</summary>\n\n${trimmed || '…'}\n\n</details>`;
    },
  );

  return formatted;
}

/**
 * Prepare assistant reply text for direct insertion / replacement in a note.
 * - Always strips `<think>...</think>` blocks.
 * - When `unwrapOuterMarkdownFence` is true (e.g. in Edit mode where an LLM
 *   often wraps the rewritten passage in a single ```markdown ... ``` fence),
 *   unwraps a single outer ```markdown / ```md / ``` fence if and only if it
 *   spans the entire response.
 */
export function extractApplicableMarkdown(
  raw: string,
  unwrapOuterMarkdownFence = false,
): string {
  const cleaned = stripReasoningBlocks(raw);
  if (!unwrapOuterMarkdownFence || !cleaned) return cleaned;

  const match = cleaned.match(/^(`{3,4}|~{3,4})(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n\1\s*$/i);
  if (!match) return cleaned;
  const inner = match[2];
  // Ensure the matched closing fence wasn't actually closed earlier in the middle
  const fence = match[1];
  const innerLines = inner.split(/\r?\n/);
  const hasPrematureClose = innerLines.some((line) => line.trim() === fence);
  if (hasPrematureClose) return cleaned;
  return inner;
}

/**
 * Build the unified quick-switcher options list for the AI Assistant header:
 * 1. User's explicitly saved model profiles (`aiSavedProfiles`)
 * 2. Configured providers (those with a stored API key in keychain, or local
 *    Ollama when detected/selected, plus the currently active provider) that
 *    aren't already covered by an identical `(provider, model, baseUrl)` profile.
 */
export function buildQuickModelOptions(params: {
  savedProfiles: SavedAiModelProfile[];
  activeProvider: string;
  activeModel: string;
  activeBaseUrl: string;
  activeProfileId: string;
  aiModels: Record<string, string>;
  aiBaseUrls: Record<string, string>;
  hasKeyByProvider: Record<string, boolean>;
  ollamaAvailable?: boolean;
}): QuickModelOption[] {
  const out: QuickModelOption[] = [];
  const seenProviderModel = new Set<string>();

  for (const p of params.savedProfiles || []) {
    const sig = `${p.provider}::${p.model}::${p.baseUrl || ''}`;
    seenProviderModel.add(sig);
    out.push({
      key: `profile:${p.id}`,
      kind: 'profile',
      label: p.name || `${p.provider} · ${p.model}`,
      provider: p.provider,
      model: p.model,
      baseUrl: p.baseUrl,
      keySlot: p.keySlot,
    });
  }

  for (const cfg of PROVIDERS) {
    const isCurrent = cfg.id === params.activeProvider;
    const isConfigured =
      isCurrent ||
      Boolean(params.hasKeyByProvider[cfg.id]) ||
      (cfg.id === 'ollama' && Boolean(params.ollamaAvailable)) ||
      (cfg.id === 'openai-compat' && Boolean(params.aiBaseUrls?.[cfg.id]));
    if (!isConfigured) continue;

    const model =
      (isCurrent && params.activeModel.trim()) ||
      params.aiModels?.[cfg.id]?.trim() ||
      cfg.defaultModel;
    if (!model) continue;
    const baseUrl =
      (isCurrent ? params.activeBaseUrl : params.aiBaseUrls?.[cfg.id]) ||
      cfg.defaultBaseUrl ||
      '';
    const sig = `${cfg.id}::${model}::${baseUrl}`;
    if (seenProviderModel.has(sig) && params.activeProfileId) {
      continue;
    }
    const shortProvider = cfg.label.split(' (')[0].split(' / ')[0].trim();
    out.push({
      key: `provider:${cfg.id}`,
      kind: 'provider',
      label: `${shortProvider} · ${model}`,
      provider: cfg.id,
      model,
      baseUrl,
    });
  }

  // Fallback if nothing matched yet (e.g. fresh provider with empty model)
  if (out.length === 0) {
    const cfg = providerById(params.activeProvider as ProviderId);
    const model = params.activeModel || cfg?.defaultModel || 'default';
    const shortProvider = (cfg?.label || params.activeProvider).split(' (')[0].trim();
    out.push({
      key: `provider:${params.activeProvider}`,
      kind: 'provider',
      label: `${shortProvider} · ${model}`,
      provider: params.activeProvider,
      model,
      baseUrl: params.activeBaseUrl || cfg?.defaultBaseUrl || '',
    });
  }

  return out;
}

/**
 * Detect an active `@query` mention token immediately before `cursorOffset`.
 * Triggered at start-of-input or after whitespace/punctuation, avoiding email
 * addresses (`foo@bar`).
 */
export function detectAtMentionQuery(
  text: string,
  cursorOffset: number,
): { start: number; end: number; query: string } | null {
  if (!text || cursorOffset <= 0 || cursorOffset > text.length) return null;
  const before = text.slice(0, cursorOffset);
  const match = before.match(/(?:^|[\s([{"'，。！？、：；])@([^\s@`[\]]{0,60})$/);
  if (!match) return null;
  const query = match[1] ?? '';
  const start = cursorOffset - query.length - 1;
  if (start < 0 || text[start] !== '@') return null;
  return { start, end: cursorOffset, query };
}

/**
 * Filter and rank workspace notes for `@note` mention autocomplete.
 */
export function filterMentionCandidates<T extends MentionCandidate>(
  entries: readonly T[],
  query: string,
  excludePaths: ReadonlySet<string> = new Set(),
  limit = 10,
): T[] {
  const q = query.trim().toLowerCase();
  const scored: { item: T; score: number }[] = [];
  for (const e of entries) {
    if (excludePaths.has(e.path)) continue;
    const stem = (e.stem || '').toLowerCase();
    const title = (e.title || '').toLowerCase();
    const name = (e.name || '').toLowerCase();
    const path = (e.path || '').toLowerCase();
    if (!q) {
      scored.push({ item: e, score: 10 });
      continue;
    }
    let score = 0;
    if (stem === q || title === q) score = 100;
    else if (stem.startsWith(q) || title.startsWith(q)) score = 80;
    else if (stem.includes(q) || title.includes(q) || name.includes(q)) score = 50;
    else if (path.includes(q)) score = 25;
    if (score > 0) scored.push({ item: e, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.stem.localeCompare(b.item.stem));
  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Mode-specific system prompt instruction appended to the base assistant prompt.
 */
export function buildModeSystemPrompt(mode: AiAssistantMode, hasSelection: boolean): string {
  if (mode === 'edit') {
    return hasSelection
      ? 'Current mode: EDIT SELECTION. The user wants to rewrite, polish, translate, or transform the provided editor selection (or draft new text to replace it). Output ONLY the final replacement Markdown text directly so it can be applied 1-click into the document — do NOT wrap your answer in conversational filler like "Here is the revised version:" unless the user explicitly asks a question.'
      : 'Current mode: EDIT NOTE. The user wants to draft or revise Markdown content for the active note. Output clean, ready-to-apply Markdown directly without conversational preamble unless asked.';
  }
  if (mode === 'ask') {
    return 'Current mode: ASK (Q&A). Answer questions, summarize, brainstorm, and analyze the provided note/selection context concisely using Markdown. Do not modify files directly.';
  }
  return 'Current mode: AGENT. You may answer questions, analyze referenced notes, use workspace tools when a vault folder is open, and generate Markdown blocks ready to insert or replace into the editor.';
}
