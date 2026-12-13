<script setup lang="ts">
/**
 * v4.0 pillar 1 — Inline Agent Panel.
 *
 * Right-side first-class panel: chat-with-vault routed through the existing
 * 14-provider AI stack via the `ai_chat` Tauri command. This commit lights
 * up the multi-turn chat loop (input → streamed reply → history). MCP tool
 * calls, [[citation]] parsing, and per-run persistence land in subsequent
 * commits on `feat/v4-panel`.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useWorkspaceStore } from '../stores/workspace';
import {
  useSettingsStore,
  type AiAssistantMode,
  type ThinkingEffort,
} from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useToastsStore } from '../stores/toasts';
import { useWorkspaceIndexStore, type IndexEntry } from '../stores/workspaceIndex';
import { useAgentPanelStore, type AgentMessage } from '../stores/agentPanel';
import { PROVIDERS, providerById, type ProviderId } from '../lib/ai-providers';
import {
  buildModeSystemPrompt,
  buildQuickModelOptions,
  detectAtMentionQuery,
  extractApplicableMarkdown,
  filterMentionCandidates,
  formatAssistantDisplayMarkdown,
  stripReasoningBlocks,
} from '../lib/ai-assistant';
import { renderMarkdown } from '../lib/markdown';
import { sanitizeRenderedHtml } from '../lib/sanitize-html';
import { openRenderedLink } from '../lib/link-open';
import { useFiles } from '../composables/useFiles';
import { useI18n } from '../i18n';
import '../styles/panels.css';
import Icons from './Icons.vue';

const emit = defineEmits<{
  (e: 'open-settings', section?: string): void;
  (e: 'close'): void;
}>();

const workspace = useWorkspaceStore();
const settings = useSettingsStore();
const tabs = useTabsStore();
const tiles = useTilesStore();
const toasts = useToastsStore();
const workspaceIndex = useWorkspaceIndexStore();
const agent = useAgentPanelStore();
const files = useFiles();
const { t } = useI18n();

const draft = ref('');
const errorMsg = ref<string | null>(null);
const messagesRef = ref<HTMLUListElement | null>(null);
const inputRef = ref<HTMLTextAreaElement | null>(null);
const isZh = computed(() => (settings.language || '').startsWith('zh'));

// --- #849: Multi-model quick switcher + provider key discovery -----------
const hasKeyByProvider = ref<Record<string, boolean>>({});
const ollamaDetected = ref(false);

async function refreshConfiguredProviders(): Promise<void> {
  await Promise.all(
    PROVIDERS.map(async (p) => {
      if (p.id === 'ollama') {
        try {
          const url = settings.aiBaseUrls?.ollama || p.defaultBaseUrl || 'http://localhost:11434';
          const d = await invoke<{ ok: boolean; models: string[] }>('ollama_detect', { baseUrl: url });
          ollamaDetected.value = Boolean(d?.ok && d.models?.length > 0);
        } catch {
          ollamaDetected.value = false;
        }
        return;
      }
      try {
        hasKeyByProvider.value[p.id] = await invoke<boolean>('ai_has_key', { provider: p.id });
      } catch {
        hasKeyByProvider.value[p.id] = false;
      }
    }),
  );
}

const quickModelOptions = computed(() =>
  buildQuickModelOptions({
    savedProfiles: settings.aiSavedProfiles || [],
    activeProvider: settings.aiProvider,
    activeModel: settings.aiModel,
    activeBaseUrl: settings.aiBaseUrl,
    activeProfileId: settings.aiActiveProfileId || '',
    aiModels: settings.aiModels || {},
    aiBaseUrls: settings.aiBaseUrls || {},
    hasKeyByProvider: hasKeyByProvider.value,
    ollamaAvailable: ollamaDetected.value,
  }),
);

const activeQuickModelKey = computed(() => {
  if (settings.aiActiveProfileId) {
    const k = `profile:${settings.aiActiveProfileId}`;
    if (quickModelOptions.value.some((o) => o.key === k)) return k;
  }
  const pk = `provider:${settings.aiProvider}`;
  if (quickModelOptions.value.some((o) => o.key === pk)) return pk;
  return quickModelOptions.value[0]?.key || pk;
});

function onQuickModelChange(ev: Event): void {
  const val = (ev.target as HTMLSelectElement).value;
  if (val === '__manage__') {
    // Restore select visual value and open Settings -> Integrations
    (ev.target as HTMLSelectElement).value = activeQuickModelKey.value;
    onOpenAiSettings();
    return;
  }
  if (val.startsWith('profile:')) {
    settings.activateAiProfile(val.slice('profile:'.length));
  } else if (val.startsWith('provider:')) {
    const pid = val.slice('provider:'.length);
    settings.setAiProvider(pid);
    const cfg = providerById(pid as ProviderId);
    if (!settings.aiModel && cfg?.defaultModel) {
      settings.setAiModel(cfg.defaultModel);
    }
  }
}

function onThinkingChange(ev: Event): void {
  settings.setAiThinkingEffort((ev.target as HTMLSelectElement).value as ThinkingEffort);
}

function setMode(mode: AiAssistantMode): void {
  settings.setAiAssistantMode(mode);
  if (mode === 'edit') {
    if (activeTabSelection.value) {
      attachSelection.value = true;
    } else if (tabs.activeTab) {
      includeActiveNote.value = true;
    }
  }
}

// --- #849: Live Editor Selection & @Note Mentions ------------------------
const attachSelection = ref(true);
const activeTabSelection = computed(() => {
  const sel = agent.lastEditorSelection;
  const tab = tabs.activeTab;
  if (!sel || !tab || sel.tabId !== tab.id || !sel.text.trim()) return null;
  return sel;
});

watch(
  () => activeTabSelection.value?.updatedAt,
  (ts) => {
    if (ts) attachSelection.value = true;
  },
);

interface AttachedNoteRef {
  path: string;
  stem: string;
  name: string;
}

const attachedNotes = ref<AttachedNoteRef[]>([]);
const mentionOpen = ref(false);
const mentionQuery = ref('');
const mentionRange = ref<{ start: number; end: number } | null>(null);
const mentionIdx = ref(0);

const attachedPathSet = computed(() => new Set(attachedNotes.value.map((n) => n.path)));

const mentionCandidates = computed<IndexEntry[]>(() => {
  if (!mentionOpen.value) return [];
  return filterMentionCandidates(
    workspaceIndex.entries,
    mentionQuery.value,
    attachedPathSet.value,
    8,
  );
});

function updateMentionAutocomplete(): void {
  const el = inputRef.value;
  if (!el || !workspace.currentFolder || workspaceIndex.entries.length === 0) {
    mentionOpen.value = false;
    return;
  }
  const hit = detectAtMentionQuery(draft.value, el.selectionStart ?? draft.value.length);
  if (!hit) {
    mentionOpen.value = false;
    mentionRange.value = null;
    return;
  }
  mentionQuery.value = hit.query;
  mentionRange.value = { start: hit.start, end: hit.end };
  mentionIdx.value = 0;
  mentionOpen.value = mentionCandidates.value.length > 0;
}

function pickMentionNote(entry: IndexEntry): void {
  if (!attachedPathSet.value.has(entry.path)) {
    attachedNotes.value = [
      ...attachedNotes.value,
      { path: entry.path, stem: entry.stem, name: entry.name },
    ];
  }
  if (mentionRange.value) {
    const { start, end } = mentionRange.value;
    const before = draft.value.slice(0, start);
    const after = draft.value.slice(end);
    const token = `@[[${entry.stem}]] `;
    draft.value = `${before}${token}${after.replace(/^\s/, '')}`;
    const nextPos = before.length + token.length;
    void nextTick(() => {
      const el = inputRef.value;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  }
  mentionOpen.value = false;
  mentionRange.value = null;
}

function removeAttachedNote(path: string): void {
  attachedNotes.value = attachedNotes.value.filter((n) => n.path !== path);
}

function triggerAtPickerButton(): void {
  const el = inputRef.value;
  if (!el) return;
  const needSpace = draft.value.length > 0 && !/\s$/.test(draft.value);
  draft.value += `${needSpace ? ' ' : ''}@`;
  void nextTick(() => {
    el.focus();
    const end = draft.value.length;
    el.setSelectionRange(end, end);
    updateMentionAutocomplete();
  });
}

/** Toggle: include the active note's content as additional context on each
 *  send. Persisted across sessions in localStorage. Off by default — costs
 *  tokens, and not every chat is about the active doc. */
const INCLUDE_ACTIVE_NOTE_KEY = 'solomd:agent-include-active-note';
const includeActiveNote = ref(false);
try {
  includeActiveNote.value = localStorage.getItem(INCLUDE_ACTIVE_NOTE_KEY) === '1';
} catch {
  /* localStorage unavailable — defaults to false */
}
watch(includeActiveNote, (v) => {
  try {
    localStorage.setItem(INCLUDE_ACTIVE_NOTE_KEY, v ? '1' : '0');
  } catch {
    /* best-effort */
  }
});

/** Per-message ceiling for active-note injection. 8 KB ≈ ~2k tokens, which
 *  keeps the prompt reasonable on small-context models. */
const ACTIVE_NOTE_CHAR_LIMIT = 8192;

/**
 * Default system prompt the panel injects before each chat. Kept generic
 * here; the next commit on `feat/v4-panel` adds vault-aware context (RAG
 * snippets + active note path) before the user's message.
 */
const SYSTEM_PROMPT =
  'You are a helpful writing and research assistant inside SoloMD, a local-first markdown editor. The user is chatting with you about their notes. Be concise and accurate. Use markdown formatting in replies when helpful. If the user asks about specific notes you have not been shown, ask which note they mean rather than fabricating content.';

/**
 * Build a workspace-context system message describing where the user is.
 * The agent gets vault path, active file, total note count — enough to
 * answer "what file am I editing?" without yet having tool calls. The next
 * commit on `feat/v4-panel` adds an explicit "include active note content"
 * toggle and the commit after that adds proper MCP tool calls.
 */
function buildVaultContext(): string {
  const folder = workspace.currentFolder;
  if (!folder) return '';
  const activeFile = tabs.activeTab?.filePath || '(no active file)';
  const noteCount = workspaceIndex.entries.length;
  const lines = [
    `User's vault is at: ${folder}`,
    `Active file: ${activeFile}`,
  ];
  if (noteCount > 0) {
    lines.push(`Workspace contains ${noteCount} indexed note${noteCount === 1 ? '' : 's'}.`);
  }
  return lines.join('\n');
}

/**
 * Active-note context block — opt-in via the panel header toggle. Returns an
 * empty string if the toggle is off, no folder is open, no active markdown
 * tab, or the tab is unsaved/empty. Truncates to ACTIVE_NOTE_CHAR_LIMIT to
 * keep prompts bounded.
 */
function buildActiveNoteContext(): string {
  if (!includeActiveNote.value) return '';
  const tab = tabs.activeTab;
  if (!tab) return '';
  const content = (tab.content || '').trim();
  if (!content) return '';
  const truncated =
    content.length > ACTIVE_NOTE_CHAR_LIMIT
      ? content.slice(0, ACTIVE_NOTE_CHAR_LIMIT) + '\n…(truncated)'
      : content;
  const path = tab.filePath || tab.fileName || '(untitled)';
  return `Active note content (${path}):\n\`\`\`markdown\n${truncated}\n\`\`\``;
}

function buildSelectionContext(): string {
  const sel = activeTabSelection.value;
  if (!sel || !attachSelection.value) return '';
  const text = sel.text.length > ACTIVE_NOTE_CHAR_LIMIT
    ? sel.text.slice(0, ACTIVE_NOTE_CHAR_LIMIT) + '\n…(truncated)'
    : sel.text;
  return `Selected passage in active note (${sel.fileName}, chars ${sel.from}..${sel.to}):\n\`\`\`markdown\n${text}\n\`\`\``;
}

async function buildAttachedNotesContext(notes: AttachedNoteRef[]): Promise<string> {
  if (!notes.length) return '';
  const blocks: string[] = [];
  for (const n of notes) {
    try {
      const openTab = tabs.tabs.find((t) => t.filePath === n.path);
      let body = '';
      if (openTab) {
        body = openTab.content || '';
      } else {
        const res = await invoke<{ content: string }>('read_file', { path: n.path });
        body = res?.content || '';
      }
      const trimmed = body.trim();
      if (!trimmed) continue;
      const truncated =
        trimmed.length > ACTIVE_NOTE_CHAR_LIMIT
          ? trimmed.slice(0, ACTIVE_NOTE_CHAR_LIMIT) + '\n…(truncated)'
          : trimmed;
      blocks.push(`Referenced note [[${n.stem}]] (${n.name}):\n\`\`\`markdown\n${truncated}\n\`\`\``);
    } catch {
      /* ignore unreadable referenced file */
    }
  }
  return blocks.join('\n\n');
}

const hasFolder = computed(() => !!workspace.currentFolder);
const aiConfigured = computed(() => settings.aiEnabled);

type StateKey = 'no-ai' | 'ready';
const stateKey = computed<StateKey>(() => {
  if (!aiConfigured.value) return 'no-ai';
  return 'ready';
});

const canSend = computed(() => draft.value.trim().length > 0 && !agent.isStreaming);

function onOpenAiSettings() {
  emit('open-settings', 'integrations');
}

/** Whether the Insert button on an assistant message can do anything —
 *  there must be a focused editor pane and an active markdown tab in it.
 *  Used to grey out the button when the user is on the file tree, in
 *  Settings, or has no note open. */
const canInsertIntoEditor = computed(() => {
  if (!tiles.focusedPaneId) return false;
  return !!tabs.activeTab;
});

/** Copy a finished assistant reply to the clipboard (without <think> noise). */
async function copyAssistantMessage(content: string) {
  if (!content) return;
  const clean = stripReasoningBlocks(content) || content;
  try {
    await navigator.clipboard.writeText(clean);
    toasts.success(t('agent.msgCopied'));
  } catch (e) {
    toasts.error(`copy failed: ${e}`);
  }
}

/** Insert a finished assistant reply into the focused editor pane.
 *  Reuses the existing `solomd:insert-markdown` event that PaneContent
 *  already listens for — replaces the current selection if any, else
 *  inserts at the cursor; the caret lands at the end of the inserted
 *  text. */
function applyAssistantMessage(
  msg: AgentMessage,
  mode: 'insert' | 'replace-selection' | 'replace-all' | 'append',
) {
  if (!msg.content) return;
  const paneId = tiles.focusedPaneId;
  const activeTab = tabs.activeTab;
  if (!paneId || !activeTab) {
    toasts.warning(t('agent.msgInsertNoEditor'));
    return;
  }
  const unwrapFence =
    settings.aiAssistantMode === 'edit' ||
    mode === 'replace-selection' ||
    mode === 'replace-all';
  const snippet = extractApplicableMarkdown(msg.content, unwrapFence);
  if (!snippet) return;

  if (mode === 'replace-selection') {
    const captured = msg.selectionTarget;
    if (captured && captured.tabId === activeTab.id) {
      window.dispatchEvent(
        new CustomEvent('solomd:insert-markdown', {
          detail: {
            snippet,
            paneId,
            mode: 'replace-range',
            replaceFrom: captured.from,
            replaceTo: captured.to,
          },
        }),
      );
      toasts.success(isZh.value ? '已替换选中文本（支持 Ctrl+Z 撤销）' : 'Selection replaced (Ctrl+Z to undo)');
      return;
    }
    const liveSel = activeTabSelection.value;
    if (liveSel && liveSel.tabId === activeTab.id) {
      window.dispatchEvent(
        new CustomEvent('solomd:insert-markdown', {
          detail: {
            snippet,
            paneId,
            mode: 'replace-range',
            replaceFrom: liveSel.from,
            replaceTo: liveSel.to,
          },
        }),
      );
      toasts.success(isZh.value ? '已替换选中文本（支持 Ctrl+Z 撤销）' : 'Selection replaced (Ctrl+Z to undo)');
      return;
    }
  }

  window.dispatchEvent(
    new CustomEvent('solomd:insert-markdown', {
      detail: { snippet, paneId, mode },
    }),
  );
  if (mode === 'replace-all') {
    toasts.success(isZh.value ? '已应用到整篇笔记（支持 Ctrl+Z 撤销）' : 'Applied to entire note (Ctrl+Z to undo)');
  } else if (mode === 'append') {
    toasts.success(isZh.value ? '已追加到笔记末尾' : 'Appended to end of note');
  } else {
    toasts.success(t('agent.msgInserted'));
  }
}

function canReplaceSelectionFor(msg: AgentMessage): boolean {
  if (!canInsertIntoEditor.value) return false;
  const tab = tabs.activeTab;
  if (!tab) return false;
  if (msg.selectionTarget && msg.selectionTarget.tabId === tab.id) return true;
  return Boolean(activeTabSelection.value && activeTabSelection.value.tabId === tab.id);
}

function autoscroll() {
  void nextTick(() => {
    const el = messagesRef.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

async function send() {
  const prompt = draft.value.trim();
  if (!prompt || agent.isStreaming) return;
  errorMsg.value = null;
  mentionOpen.value = false;

  const selSnap = attachSelection.value ? activeTabSelection.value : null;
  const selectionTarget = selSnap
    ? {
        tabId: selSnap.tabId,
        from: selSnap.from,
        to: selSnap.to,
        originalText: selSnap.text,
      }
    : undefined;
  const notesToRead = [...attachedNotes.value];

  // Push user message + empty assistant placeholder. Chunks stream into the
  // placeholder via the `solomd://ai-chunk` listener below.
  agent.addMessage({ role: 'user', content: prompt, selectionTarget });
  agent.addMessage({ role: 'assistant', content: '', selectionTarget });
  draft.value = '';
  autoscroll();

  const activeProfile = settings.aiActiveProfileId
    ? settings.aiSavedProfiles.find((p) => p.id === settings.aiActiveProfileId) || null
    : null;
  const cfg = providerById(settings.aiProvider as ProviderId);
  const apiFormat = activeProfile?.apiFormat || cfg?.apiFormat || 'openai';
  const model = activeProfile?.model || settings.aiModel || cfg?.defaultModel || '';
  const baseUrl =
    activeProfile?.baseUrl ||
    settings.aiBaseUrl ||
    settings.aiBaseUrls?.[settings.aiProvider] ||
    cfg?.defaultBaseUrl ||
    null;
  const keySlot = activeProfile?.keySlot || null;

  // Compose conversation: system + history (excluding the empty placeholder).
  const history = agent.messages
    .slice(0, -1)
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, content: m.content }));

  const ctx = buildVaultContext();
  const noteCtx = buildActiveNoteContext();
  const selCtx = buildSelectionContext();
  const mentionedCtx = await buildAttachedNotesContext(notesToRead);
  const modePrompt = buildModeSystemPrompt(settings.aiAssistantMode, Boolean(selCtx));
  const systemParts = [SYSTEM_PROMPT, modePrompt];
  if (ctx) systemParts.push(ctx);
  if (noteCtx) systemParts.push(noteCtx);
  if (selCtx) systemParts.push(selCtx);
  if (mentionedCtx) systemParts.push(mentionedCtx);
  const messages = [
    { role: 'system', content: systemParts.join('\n\n') },
    ...history,
  ];

  // Enable vault tools only in Agent mode when a workspace folder is open.
  const enableTools = hasFolder.value && settings.aiAssistantMode === 'agent';

  const requestId =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  agent.currentRunId = requestId;
  agent.isStreaming = true;
  try {
    await invoke<string>('ai_chat', {
      request: {
        provider: settings.aiProvider,
        api_format: apiFormat,
        model,
        messages,
        base_url: baseUrl,
        tools: enableTools ? null : [],
        allow_write: enableTools ? settings.agentAllowWrite : false,
        tool_loop_cap: settings.agentToolLoopCap,
        workspace: workspace.currentFolder || null,
        request_id: requestId,
        key_slot: keySlot,
        thinking_effort: settings.aiThinkingEffort,
      },
    });
  } catch (err) {
    agent.isStreaming = false;
    agent.currentRunId = null;
    errorMsg.value = String(err);
    // Drop the empty placeholder when the request never reached the wire.
    const last = agent.messages[agent.messages.length - 1];
    if (last && last.role === 'assistant' && last.content === '') {
      agent.messages.pop();
    }
  }
}

async function stop() {
  const id = agent.currentRunId;
  if (id) {
    try {
      await invoke('ai_cancel', { requestId: id });
    } catch {
      /* best-effort */
    }
  }
  agent.isStreaming = false;
  agent.currentRunId = null;
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (mentionOpen.value && mentionCandidates.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionIdx.value = (mentionIdx.value + 1) % mentionCandidates.value.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionIdx.value =
        (mentionIdx.value - 1 + mentionCandidates.value.length) % mentionCandidates.value.length;
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const target = mentionCandidates.value[mentionIdx.value];
      if (target) pickMentionNote(target);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      mentionOpen.value = false;
      return;
    }
  }
  if (e.key === 'Enter') {
    const wantsSend = !e.shiftKey || e.metaKey || e.ctrlKey;
    if (wantsSend && canSend.value) {
      e.preventDefault();
      void send();
    }
  }
}

// --- Streaming event listeners ------------------------------------------
let unlistenChunk: UnlistenFn | null = null;
let unlistenDone: UnlistenFn | null = null;
let unlistenError: UnlistenFn | null = null;
let unlistenToolCall: UnlistenFn | null = null;
let unlistenToolResult: UnlistenFn | null = null;
let unlistenRunStarted: UnlistenFn | null = null;

onMounted(async () => {
  void refreshConfiguredProviders();
  unlistenChunk = await listen<{ request_id: string; chunk: string }>(
    'solomd://ai-chunk',
    (e) => {
      if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
      agent.appendToLastAssistant(e.payload.chunk);
      autoscroll();
    },
  );
  unlistenDone = await listen<{ request_id: string; full_text: string }>(
    'solomd://ai-done',
    (e) => {
      if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
      // Drop any trailing empty assistant bubble (happens when the final
      // turn was just text we already streamed but the loop appended an
      // extra placeholder for a tool result that never came).
      const last = agent.messages[agent.messages.length - 1];
      if (last && last.role === 'assistant' && last.content === '') {
        agent.messages.pop();
      }
      agent.isStreaming = false;
      agent.currentRunId = null;
    },
  );
  unlistenError = await listen<{ request_id: string; error: string }>(
    'solomd://ai-error',
    (e) => {
      if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
      agent.isStreaming = false;
      agent.currentRunId = null;
      // Drop the empty assistant placeholder so the error banner sits
      // where the bubble would have been, instead of an empty bubble +
      // a banner below it.
      const last = agent.messages[agent.messages.length - 1];
      if (last && last.role === 'assistant' && last.content === '') {
        agent.messages.pop();
      }
      if (e.payload.error !== 'cancelled') {
        errorMsg.value = e.payload.error;
      }
    },
  );

  // v4.0 — tool-call events. Insert a `tool` placeholder card on call,
  // fill the result when it lands.
  unlistenToolCall = await listen<{
    request_id: string;
    run_id: string;
    tool_call_id: string;
    tool: string;
    args: Record<string, unknown>;
  }>('solomd://ai-tool-call', (e) => {
    if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
    agent.insertToolCall({
      toolCallId: e.payload.tool_call_id,
      name: e.payload.tool,
      args: e.payload.args,
      runId: e.payload.run_id,
    });
    autoscroll();
  });
  unlistenToolResult = await listen<{
    request_id: string;
    run_id: string;
    tool_call_id: string;
    result: unknown;
    error?: string;
  }>('solomd://ai-tool-result', (e) => {
    if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
    let resultStr: string;
    try {
      resultStr =
        typeof e.payload.result === 'string'
          ? e.payload.result
          : JSON.stringify(e.payload.result, null, 2);
    } catch {
      resultStr = String(e.payload.result);
    }
    agent.completeToolCall({
      toolCallId: e.payload.tool_call_id,
      result: resultStr,
      error: e.payload.error,
    });
    autoscroll();
  });
  unlistenRunStarted = await listen<{ request_id: string; run_id: string }>(
    'solomd://ai-run-started',
    (e) => {
      if (!agent.currentRunId || e.payload.request_id !== agent.currentRunId) return;
      agent.currentPersistRunId = e.payload.run_id;
    },
  );
});

onBeforeUnmount(() => {
  unlistenChunk?.();
  unlistenDone?.();
  unlistenError?.();
  unlistenToolCall?.();
  unlistenToolResult?.();
  unlistenRunStarted?.();
  unlistenChunk = unlistenDone = unlistenError = null;
  unlistenToolCall = unlistenToolResult = unlistenRunStarted = null;
});

// --- Markdown rendering (#558) -------------------------------------------
// Assistant replies arrived as Markdown and were shown as plain text, so
// `**bold**`, lists, code fences and tables were all visible as punctuation.
// Render them through the same renderer the preview pane uses, then sanitise:
// `renderMarkdown` runs with `html: true` (notes are allowed inline HTML), and
// an answer can quote a note the user did not write.
const mdCache = new Map<string, string>();
function assistantHtml(content: string): string {
  const src = content || '';
  const cacheKey = `${isZh.value ? 'zh:' : 'en:'}${src}`;
  const hit = mdCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const displayMd = formatAssistantDisplayMarkdown(src, isZh.value);
  const html = sanitizeRenderedHtml(renderMarkdown(displayMd));
  if (mdCache.size > 40) mdCache.clear();
  mdCache.set(cacheKey, html);
  return html;
}

/**
 * Clicks inside a rendered reply. Wikilinks go through this panel's own
 * resolver (it strips `.md` and falls back to stem/substring, which is what an
 * LLM-written `[[note.md]]` needs); everything else — external URLs, file
 * links — takes the shared preview path.
 */
function onMessageClick(e: MouseEvent) {
  const anchor = (e.target as HTMLElement | null)?.closest?.('a');
  if (!anchor) return;
  if (anchor.classList.contains('md-wikilink')) {
    e.preventDefault();
    const target = anchor.getAttribute('data-wikilink-target') || '';
    const heading = anchor.getAttribute('data-wikilink-heading') || undefined;
    void openWikilink(target, heading);
    return;
  }
  openRenderedLink(anchor, e, null);
}

// --- Wikilink handling --------------------------------------------------
async function openWikilink(target: string, heading?: string) {
  // Resolve via the workspace index (Rust-backed). The store's `resolve()`
  // does stem → title → substring fallback so partial matches still open.
  // LLMs frequently emit `[[name.md]]` even though the canonical wikilink
  // form is bare-stem; strip a trailing `.md`/`.markdown`/`.mdown` so the
  // resolver's stem index hits.
  if (!target) return;
  const cleaned = target.replace(/\.(md|markdown|mdown)$/i, '');
  const path = await workspaceIndex.resolve(cleaned);
  if (!path) {
    errorMsg.value = `Could not resolve [[${target}]] in this workspace`;
    return;
  }
  await files.openPath(path, { bypassNewWindow: true });
  // Heading anchors are captured but not jumped to yet — `Editor.vue`
  // doesn't expose a scroll-to-heading API. Reserved for follow-up.
  void heading;
}

/**
 * Compact one-line summary of an args object for the collapsed card head.
 * Strings are rendered with quotes; longer values are abbreviated.
 */
function formatArgsInline(args: Record<string, unknown>): string {
  if (!args || typeof args !== 'object') return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    let repr: string;
    if (typeof v === 'string') {
      const trimmed = v.length > 60 ? v.slice(0, 57) + '…' : v;
      repr = JSON.stringify(trimmed);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      repr = String(v);
    } else {
      try {
        const s = JSON.stringify(v);
        repr = s.length > 40 ? s.slice(0, 37) + '…' : s;
      } catch {
        repr = '…';
      }
    }
    parts.push(`${k}: ${repr}`);
  }
  let line = parts.join(', ');
  if (line.length > 96) line = line.slice(0, 93) + '…';
  return line;
}

// Reset transient error when the panel falls out of `ready` state.
watch(stateKey, (k) => {
  if (k !== 'ready') errorMsg.value = null;
  else void refreshConfiguredProviders();
});
watch(
  () => [settings.aiProvider, settings.aiSavedProfiles.length],
  () => void refreshConfiguredProviders(),
);
</script>

<template>
  <div class="agent-panel rp">
    <header class="rp-head agent-panel__head">
      <span class="rp-title agent-panel__title">{{ t('agent.heading') }}</span>
      <span class="agent-panel__spacer" />
      <button
        v-if="stateKey === 'ready'"
        class="rp-icon-btn agent-panel__icon-btn"
        type="button"
        :title="isZh ? '多模型与 API 设置' : 'Model & API Settings'"
        :aria-label="isZh ? '多模型与 API 设置' : 'Model & API Settings'"
        @click="onOpenAiSettings"
      >
        <Icons name="settings" :size="14" />
      </button>
      <button
        v-if="agent.messages.length"
        class="rp-icon-btn agent-panel__icon-btn"
        type="button"
        :title="t('agent.clearTitle')"
        :aria-label="t('agent.clearTitle')"
        @click="agent.clear()"
      >
        <Icons name="trash" :size="14" />
      </button>
      <button
        class="rp-icon-btn"
        type="button"
        :title="t('rightSidebar.hidePane')"
        :aria-label="t('rightSidebar.hidePane')"
        @click="emit('close')"
      >
        <Icons name="close" :size="14" />
      </button>
    </header>

    <!-- #849 — Multi-Model Quick Switcher + Thinking Effort + Mode Bar -->
    <div v-if="stateKey === 'ready'" class="agent-panel__toolbar">
      <div class="agent-panel__model-bar">
        <select
          class="agent-panel__select agent-panel__select--model"
          :value="activeQuickModelKey"
          :title="isZh ? '快捷切换 AI 模型' : 'Switch AI model'"
          @change="onQuickModelChange"
        >
          <option v-for="opt in quickModelOptions" :key="opt.key" :value="opt.key">
            {{ opt.label }}
          </option>
          <option value="__manage__">⚙ {{ isZh ? '管理多模型…' : 'Manage Models…' }}</option>
        </select>
        <select
          class="agent-panel__select agent-panel__select--effort"
          :value="settings.aiThinkingEffort"
          :title="isZh ? '推理深度（Thinking Effort）' : 'Reasoning / Thinking Effort'"
          @change="onThinkingChange"
        >
          <option value="default">{{ isZh ? '思考:默认' : 'Think:Auto' }}</option>
          <option value="low">{{ isZh ? '思考:低' : 'Think:Low' }}</option>
          <option value="medium">{{ isZh ? '思考:中' : 'Think:Med' }}</option>
          <option value="high">{{ isZh ? '思考:高' : 'Think:High' }}</option>
        </select>
      </div>
      <div class="agent-panel__modes" role="tablist" :aria-label="isZh ? '助手模式' : 'Assistant mode'">
        <button
          type="button"
          class="agent-panel__mode-btn"
          :class="{ 'is-active': settings.aiAssistantMode === 'ask' }"
          :title="isZh ? '问答模式：围绕文章或选中文本提问与总结' : 'Ask mode: Q&A and summarization'"
          @click="setMode('ask')"
        >{{ isZh ? '问答' : 'Ask' }}</button>
        <button
          type="button"
          class="agent-panel__mode-btn"
          :class="{ 'is-active': settings.aiAssistantMode === 'edit' }"
          :title="isZh ? '编辑模式：直接输出可一键替换到正文的 Markdown' : 'Edit mode: generate clean Markdown ready to replace selection or note'"
          @click="setMode('edit')"
        >{{ isZh ? '改写编辑' : 'Edit' }}</button>
        <button
          type="button"
          class="agent-panel__mode-btn"
          :class="{ 'is-active': settings.aiAssistantMode === 'agent' }"
          :title="isZh ? 'Agent 模式：支持检索笔记库与调用工具协同写作' : 'Agent mode: search vault & use workspace tools'"
          @click="setMode('agent')"
        >Agent</button>
      </div>
    </div>

    <div v-if="stateKey === 'no-ai'" class="rp-empty agent-panel__empty">
      <p>{{ t('agent.empty.noAi') }}</p>
      <button class="rp-btn agent-panel__cta" type="button" @click="onOpenAiSettings">
        {{ t('agent.empty.configureAi') }}
      </button>
    </div>

    <template v-else>
      <ul ref="messagesRef" v-if="agent.messages.length" class="agent-panel__messages">
        <li
          v-for="(m, i) in agent.messages"
          :key="m.id"
          class="agent-panel__msg"
          :class="`agent-panel__msg--${m.role}`"
        >
          <!-- Tool-call card: collapsed by default. Click to expand args + result. -->
          <div v-if="m.role === 'tool' && m.tool" class="agent-panel__tool">
            <button
              class="agent-panel__tool-head"
              :class="{ 'agent-panel__tool-head--err': !!m.tool.error, 'agent-panel__tool-head--pending': !m.tool.result && !m.tool.error }"
              type="button"
              :aria-expanded="!!m.tool.expanded"
              @click="agent.toggleToolExpand(m.tool.toolCallId)"
            >
              <span class="agent-panel__tool-icon" aria-hidden="true">
                <span v-if="!m.tool.result && !m.tool.error" class="agent-panel__tool-spinner" />
                <Icons v-else-if="m.tool.error" name="info" :size="14" />
                <Icons v-else name="wrench" :size="14" />
              </span>
              <code class="agent-panel__tool-sig">{{ m.tool.name }}({{ formatArgsInline(m.tool.args) }})</code>
              <Icons
                class="agent-panel__tool-caret"
                :name="m.tool.expanded ? 'chevron-down' : 'chevron-right'"
                :size="12"
              />
            </button>
            <div v-if="m.tool.expanded" class="agent-panel__tool-body">
              <div class="agent-panel__tool-section">
                <div class="agent-panel__tool-label">args</div>
                <pre class="agent-panel__tool-pre">{{ JSON.stringify(m.tool.args, null, 2) }}</pre>
              </div>
              <div class="agent-panel__tool-section">
                <div class="agent-panel__tool-label">{{ m.tool.error ? 'error' : 'result' }}</div>
                <pre
                  class="agent-panel__tool-pre"
                  :class="{ 'agent-panel__tool-pre--err': !!m.tool.error }"
                >{{ m.tool.error || m.tool.result || '(waiting…)' }}</pre>
              </div>
            </div>
          </div>

          <!-- User / assistant / system text. Assistant text gets wikilink chips. -->
          <template v-else>
            <div class="agent-panel__msg-role">{{ m.role }}</div>
            <div class="agent-panel__msg-body">
              <div
                v-if="m.role === 'assistant'"
                class="agent-panel__md"
                @click="onMessageClick"
                v-html="assistantHtml(m.content)"
              ></div>
              <span v-else>{{ m.content }}</span>
              <span
                v-if="m.role === 'assistant' && agent.isStreaming && i === agent.messages.length - 1"
                class="agent-panel__cursor"
                aria-hidden="true"
              >▌</span>
            </div>
            <!-- v4.0: actions on completed assistant replies. The bridge
                 between "agent wrote something" and "actually editing the
                 doc" — without this the panel is just a chat tab next to
                 the editor. Hidden while the message is still streaming
                 (would copy/insert a half-finished reply) and on user
                 messages (no point copying your own prompt). -->
            <div
              v-if="m.role === 'assistant' && m.content
                && !(agent.isStreaming && i === agent.messages.length - 1)"
              class="agent-panel__msg-actions"
            >
              <button
                class="rp-btn rp-btn--sm rp-btn--ghost agent-panel__msg-action"
                type="button"
                :title="t('agent.msgCopyTitle')"
                @click="copyAssistantMessage(m.content)"
              >{{ t('agent.msgCopy') }}</button>
              <button
                v-if="canReplaceSelectionFor(m)"
                class="rp-btn rp-btn--sm rp-btn--ghost agent-panel__msg-action agent-panel__msg-action--accent"
                type="button"
                :title="isZh ? '用此回复替换编辑器中选中的片段' : 'Replace selected passage in editor'"
                @click="applyAssistantMessage(m, 'replace-selection')"
              >{{ isZh ? '替换选中' : 'Replace Selection' }}</button>
              <button
                class="rp-btn rp-btn--sm rp-btn--ghost agent-panel__msg-action"
                type="button"
                :disabled="!canInsertIntoEditor"
                :title="canInsertIntoEditor ? t('agent.msgInsertTitle') : t('agent.msgInsertNoEditor')"
                @click="applyAssistantMessage(m, 'insert')"
              >{{ t('agent.msgInsert') }}</button>
              <button
                class="rp-btn rp-btn--sm rp-btn--ghost agent-panel__msg-action"
                type="button"
                :disabled="!canInsertIntoEditor"
                :title="isZh ? '追加到当前笔记末尾' : 'Append to end of active note'"
                @click="applyAssistantMessage(m, 'append')"
              >{{ isZh ? '追加文末' : 'Append' }}</button>
              <button
                v-if="settings.aiAssistantMode === 'edit'"
                class="rp-btn rp-btn--sm rp-btn--ghost agent-panel__msg-action"
                type="button"
                :disabled="!canInsertIntoEditor"
                :title="isZh ? '用此回复替换整篇当前笔记（可 Ctrl+Z 撤销）' : 'Replace entire active note (Ctrl+Z to undo)'"
                @click="applyAssistantMessage(m, 'replace-all')"
              >{{ isZh ? '替换全文' : 'Replace Note' }}</button>
            </div>
          </template>
        </li>
      </ul>
      <div v-else class="rp-empty agent-panel__empty">
        {{ t('agent.empty.ready') }}
      </div>

      <div v-if="errorMsg" class="agent-panel__error">{{ errorMsg }}</div>

      <footer class="agent-panel__compose">
        <!-- #849 — Context chips: Active Note, Live Selection, @Referenced Notes -->
        <div class="agent-panel__ctx-bar">
          <button
            class="rp-chip agent-panel__ctx-chip"
            :class="{ 'is-active agent-panel__chip--on': includeActiveNote }"
            type="button"
            :title="t('agent.includeNoteTitle')"
            :aria-pressed="includeActiveNote"
            @click="includeActiveNote = !includeActiveNote"
          >
            <span class="agent-panel__chip-dot" :class="{ 'agent-panel__chip-dot--on': includeActiveNote }" />
            <span>{{ tabs.activeTab ? (includeActiveNote ? (tabs.activeTab.fileName || t('agent.includeNote')) : t('agent.includeNote')) : t('agent.includeNote') }}</span>
          </button>

          <button
            v-if="activeTabSelection"
            class="rp-chip agent-panel__ctx-chip"
            :class="{ 'is-active agent-panel__chip--on': attachSelection }"
            type="button"
            :title="activeTabSelection.text.slice(0, 180)"
            @click="attachSelection = !attachSelection"
          >
            <span>✂ {{ isZh ? `选中 ${activeTabSelection.lineCount} 行` : `${activeTabSelection.lineCount}L selected` }}</span>
            <span
              class="agent-panel__ctx-del"
              role="button"
              :title="isZh ? '清除选中引用' : 'Clear selection'"
              @click.stop="agent.clearEditorSelection()"
            >×</span>
          </button>

          <span
            v-for="note in attachedNotes"
            :key="note.path"
            class="rp-chip is-active agent-panel__ctx-chip agent-panel__chip--on"
            :title="note.path"
          >
            <span>@{{ note.stem }}</span>
            <button
              type="button"
              class="agent-panel__ctx-del-btn"
              :title="isZh ? '移除引用笔记' : 'Remove referenced note'"
              @click="removeAttachedNote(note.path)"
            >×</button>
          </span>

          <button
            v-if="hasFolder && workspaceIndex.entries.length > 0"
            class="rp-chip agent-panel__ctx-chip"
            type="button"
            :title="isZh ? '选择其他笔记加入上下文（也可在输入框输入 @）' : 'Reference another note (or type @ in input)'"
            @click="triggerAtPickerButton"
          >
            + @{{ isZh ? '引用笔记' : 'Note' }}
          </button>
        </div>

        <!-- @Note autocomplete popup -->
        <ul v-if="mentionOpen && mentionCandidates.length > 0" class="agent-panel__mentions" role="listbox">
          <li
            v-for="(cand, idx) in mentionCandidates"
            :key="cand.path"
            class="agent-panel__mention-item"
            :class="{ 'is-active': idx === mentionIdx }"
            role="option"
            :aria-selected="idx === mentionIdx"
            @mousedown.prevent="pickMentionNote(cand)"
          >
            <span class="agent-panel__mention-stem">{{ cand.stem }}</span>
            <span class="agent-panel__mention-path">{{ cand.name }}</span>
          </li>
        </ul>

        <textarea
          ref="inputRef"
          v-model="draft"
          class="rp-textarea agent-panel__input"
          :placeholder="
            settings.aiAssistantMode === 'edit'
              ? (isZh ? '输入修改要求（如：润色语气、精简一半、翻译为英文）…' : 'Describe how to edit selection or note…')
              : (hasFolder ? (isZh ? '输入问题或指令，输入 @ 可引用指定文章…' : 'Ask anything, or type @ to reference a note…') : t('agent.placeholder'))
          "
          rows="2"
          @input="updateMentionAutocomplete"
          @click="updateMentionAutocomplete"
          @keydown="onKeydown"
        ></textarea>
        <div class="agent-panel__compose-foot">
          <span class="agent-panel__compose-hint">
            <template v-if="agent.isStreaming">{{ t('agent.streaming') }}</template>
            <template v-else>{{ t('agent.enterToSend') }}</template>
          </span>
          <button
            v-if="agent.isStreaming"
            class="rp-btn agent-panel__send agent-panel__send--stop"
            type="button"
            @click="stop"
          >
            {{ t('agent.stop') }}
          </button>
          <button
            v-else
            class="rp-btn rp-btn--primary agent-panel__send"
            type="button"
            :disabled="!canSend"
            @click="send"
          >
            {{ t('agent.send') }}
          </button>
        </div>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.agent-panel__title {
  flex: 0 1 auto;
}
.agent-panel__beta {
  flex: 0 0 auto;
  margin-left: 6px;
  height: 18px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  border-radius: var(--r-full);
  background: var(--fill-1);
  color: var(--text-3);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  user-select: none;
  -webkit-user-select: none;
}
.agent-panel__spacer {
  flex: 1 1 auto;
}
.agent-panel__chip {
  margin-right: 2px;
}
.agent-panel__chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
  opacity: 0.6;
  flex-shrink: 0;
}
.agent-panel__chip-dot--on {
  background: var(--accent);
  opacity: 1;
}
.agent-panel__empty p {
  margin: 0;
}

/* --- Messages ------------------------------------------------------------ */
.agent-panel__messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  list-style: none;
  margin: 0;
  padding: 4px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.agent-panel__msg {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
/* The bubble shape already says who is speaking; the role label stays only
   for system notes, where it carries information. */
.agent-panel__msg-role {
  display: none;
}
.agent-panel__msg--system .agent-panel__msg-role {
  display: block;
  margin-bottom: 2px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--text-3);
}
.agent-panel__msg-body {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}
.agent-panel__msg--user {
  align-items: flex-end;
}
.agent-panel__msg--user .agent-panel__msg-body {
  max-width: 88%;
  padding: 7px 11px;
  border-radius: var(--r-lg);
  background: var(--fill-1);
  line-height: 1.5;
}
.agent-panel__msg--system .agent-panel__msg-body {
  font-size: 12px;
  color: var(--text-3);
}
.agent-panel__cursor {
  display: inline-block;
  margin-left: 1px;
  color: var(--accent);
  animation: agent-panel-blink 1s steps(2, start) infinite;
}
@keyframes agent-panel-blink {
  to { visibility: hidden; }
}

/* --- Tool-call cards ----------------------------------------------------- */
.agent-panel__tool {
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  background: var(--bg-elev);
  overflow: hidden;
}
.agent-panel__tool-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 30px;
  padding: 0 10px;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 12px;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease);
}
.agent-panel__tool-head:hover {
  background: var(--fill-1);
}
.agent-panel__tool-head:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--accent-ring);
}
.agent-panel__tool-head--err .agent-panel__tool-icon {
  color: var(--danger);
}
.agent-panel__tool-head--pending {
  color: var(--text-3);
}
.agent-panel__tool-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--text-3);
}
.agent-panel__tool-spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--fill-2);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: agent-panel-spin 0.8s linear infinite;
}
@keyframes agent-panel-spin {
  to { transform: rotate(360deg); }
}
.agent-panel__tool-sig {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.agent-panel__tool-caret {
  flex-shrink: 0;
  color: var(--text-3);
}
.agent-panel__tool-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 10px 10px;
}
.agent-panel__tool-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.agent-panel__tool-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--text-3);
}
.agent-panel__tool-pre {
  margin: 0;
  padding: 6px 8px;
  background: var(--bg);
  border: var(--bd-hair);
  border-radius: var(--r-sm);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow: auto;
}
.agent-panel__tool-pre--err {
  color: var(--danger);
}

/* --- Per-assistant-reply actions (Copy / Insert) ------------------------- */
.agent-panel__msg-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  margin-top: 4px;
  margin-left: -4px;
}
.agent-panel__msg-action {
  color: var(--text-3);
}
.agent-panel__msg-action--accent {
  color: var(--accent-text, var(--accent));
  font-weight: 600;
}

/* --- #849 Multi-Model Toolbar & Context Bar ------------------------------ */
.agent-panel__toolbar {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 12px 8px;
  border-bottom: var(--bd-hair);
}
.agent-panel__model-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.agent-panel__select {
  height: 26px;
  padding: 0 6px;
  border-radius: var(--r-sm);
  border: var(--bd-hair);
  background: var(--fill-1);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  outline: none;
  cursor: pointer;
}
.agent-panel__select:hover {
  background: var(--fill-2, var(--fill-1));
}
.agent-panel__select--model {
  flex: 1 1 0;
  min-width: 0;
  text-overflow: ellipsis;
}
.agent-panel__select--effort {
  flex: 0 0 auto;
  max-width: 92px;
}
.agent-panel__modes {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 3px;
  padding: 2px;
  border-radius: var(--r-md);
  background: var(--fill-1);
}
.agent-panel__mode-btn {
  height: 22px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.agent-panel__mode-btn:hover {
  color: var(--text);
}
.agent-panel__mode-btn.is-active {
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.agent-panel__compose {
  position: relative;
}
.agent-panel__ctx-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-bottom: 7px;
}
.agent-panel__ctx-chip {
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
}
.agent-panel__ctx-del,
.agent-panel__ctx-del-btn {
  margin-left: 3px;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0.7;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.agent-panel__ctx-del:hover,
.agent-panel__ctx-del-btn:hover {
  opacity: 1;
}
.agent-panel__mentions {
  list-style: none;
  margin: 0 0 6px;
  padding: 4px;
  max-height: 180px;
  overflow-y: auto;
  border: var(--bd-hair);
  border-radius: var(--r-md);
  background: var(--bg-elev, var(--bg));
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.14);
}
.agent-panel__mention-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--r-sm);
  font-size: 12px;
  cursor: pointer;
}
.agent-panel__mention-item:hover,
.agent-panel__mention-item.is-active {
  background: var(--accent-soft, var(--fill-1));
  color: var(--accent-text, var(--text));
}
.agent-panel__mention-stem {
  font-weight: 500;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-panel__mention-path {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--text-3);
}

/* --- Rendered Markdown in replies (#558) --------------------------------- */
/* `msg-body` keeps `white-space: pre-wrap` for the plain user/system text; the
   rendered reply must not inherit it, or every newline inside the generated
   HTML turns into a blank line. */
.agent-panel__md {
  white-space: normal;
  min-width: 0;
}
.agent-panel__md :deep(p) {
  margin: 0 0 0.55em;
}
.agent-panel__md :deep(p:last-child) {
  margin-bottom: 0;
}
.agent-panel__md :deep(h1),
.agent-panel__md :deep(h2),
.agent-panel__md :deep(h3),
.agent-panel__md :deep(h4),
.agent-panel__md :deep(h5),
.agent-panel__md :deep(h6) {
  margin: 0.7em 0 0.35em;
  font-weight: 600;
  line-height: 1.35;
}
.agent-panel__md :deep(h1) { font-size: 1.35em; }
.agent-panel__md :deep(h2) { font-size: 1.22em; }
.agent-panel__md :deep(h3) { font-size: 1.1em; }
.agent-panel__md :deep(h4),
.agent-panel__md :deep(h5),
.agent-panel__md :deep(h6) { font-size: 1em; }
.agent-panel__md :deep(ul),
.agent-panel__md :deep(ol) {
  margin: 0 0 0.55em;
  padding-left: 1.4em;
}
.agent-panel__md :deep(li) {
  margin: 0.15em 0;
}
.agent-panel__md :deep(li > p) {
  margin: 0;
}
.agent-panel__md :deep(code) {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: var(--r-xs);
  background: var(--fill-1);
}
.agent-panel__md :deep(pre) {
  margin: 0 0 0.6em;
  padding: 8px 10px;
  border-radius: var(--r-md);
  background: var(--fill-1);
  overflow-x: auto;
  line-height: 1.5;
}
.agent-panel__md :deep(pre code) {
  padding: 0;
  background: transparent;
  white-space: pre;
}
.agent-panel__md :deep(blockquote) {
  margin: 0 0 0.6em;
  padding-left: 10px;
  border-left: 2px solid var(--border);
  color: var(--text-2);
}
.agent-panel__md :deep(a) {
  color: var(--accent-text);
  text-decoration: none;
}
.agent-panel__md :deep(a:hover) {
  text-decoration: underline;
}
/* Wikilinks used to be separate chips; the renderer emits them as anchors, so
   they get the chip look here. */
.agent-panel__md :deep(a.md-wikilink) {
  padding: 0 5px;
  border-radius: var(--r-full);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.agent-panel__md :deep(hr) {
  margin: 0.8em 0;
  border: 0;
  border-top: 1px solid var(--border);
}
.agent-panel__md :deep(table) {
  margin: 0 0 0.6em;
  border-collapse: collapse;
  font-size: 0.95em;
  display: block;
  overflow-x: auto;
}
.agent-panel__md :deep(th),
.agent-panel__md :deep(td) {
  padding: 3px 8px;
  border: 1px solid var(--border);
  text-align: left;
}
.agent-panel__md :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: var(--r-sm);
}
.agent-panel__md :deep(details.agent-think) {
  margin: 0 0 8px;
  padding: 5px 9px;
  border-radius: var(--r-md);
  border: var(--bd-hair);
  background: var(--fill-1);
  font-size: 12px;
  color: var(--text-3);
}
.agent-panel__md :deep(details.agent-think > summary) {
  cursor: pointer;
  font-weight: 600;
  color: var(--text-2);
  user-select: none;
  -webkit-user-select: none;
}
.agent-panel__md :deep(details.agent-think[open] > summary) {
  margin-bottom: 5px;
}

.agent-panel__error {
  margin: 0 12px 8px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  border-radius: var(--r-md);
  white-space: pre-wrap;
  word-break: break-word;
}

/* --- Compose ------------------------------------------------------------- */
.agent-panel__compose {
  flex: 0 0 auto;
  padding: 10px 12px 12px;
  border-top: var(--bd-hair);
}
.agent-panel__input {
  min-height: 56px;
  max-height: 200px;
  resize: none;
}
.agent-panel__input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.agent-panel__compose-foot {
  margin-top: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.agent-panel__compose-hint {
  min-width: 0;
  font-size: 12px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.agent-panel__send {
  flex-shrink: 0;
}
</style>
