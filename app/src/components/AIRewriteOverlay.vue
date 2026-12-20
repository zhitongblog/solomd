<script setup lang="ts">
/**
 * AIRewriteOverlay — v2.0 F4 inline AI rewrite floating panel.
 *
 * Triggered by the `solomd:ai-rewrite-open` custom event (dispatched from
 * `cm-ai-rewrite.ts` on Cmd-J). Lets the user pick an action (rewrite /
 * shorten / expand / translate / explain / custom prompt), streams the
 * proposed text from the chosen provider, and emits accept / cancel events
 * back to App.vue.
 *
 * Streaming flow:
 *   1. User opens overlay (selection captured in `range`).
 *   2. User picks an action; we call `ai_rewrite` (returns request_id).
 *   3. We listen for `solomd://ai-chunk` / `-done` / `-error` events,
 *      filtering by request_id, and append chunks to `proposed`.
 *   4. Accept (Cmd+Enter) → dispatch `solomd:ai-rewrite-accept`.
 *      Reject (Esc) → dispatch `solomd:ai-rewrite-cancel`.
 *      Re-roll → cancel + restart with same action.
 *
 * Provider config (provider id, model, base URL, key-presence) is supplied
 * by the parent so this component never reaches into the settings store
 * directly.
 */

import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { actionById, providerById, type AIAction, type ProviderId } from '../lib/ai-providers';
import {
  AI_SHORTCUTS_MAX,
  aiRewriteCommandGroups,
  deriveAiRewriteShortcutTitle,
  flattenAiRewriteCommands,
  type AiRewriteCommand,
} from '../lib/ai-rewrite-shortcuts';
import {
  AI_REWRITE_OPEN_EVENT,
  AI_REWRITE_ACCEPT_EVENT,
  AI_REWRITE_CANCEL_EVENT,
  computeAiPopupPosition,
  resolveAiPickerMnemonicKey,
  type AIRewriteAnchorRect,
  type AIRewriteOpenDetail,
  type AIRewriteAcceptDetail,
} from '../lib/cm-ai-rewrite';
import { useI18n } from '../i18n';
import { useSettingsStore } from '../stores/settings';
import { stripReasoningBlocks } from '../lib/ai-assistant';

const { t } = useI18n();
const settingsStore = useSettingsStore();

const props = defineProps<{
  /** Whether AI rewrite is enabled in settings. If false, we silently ignore opens. */
  enabled: boolean;
  /** Current provider id (openai / anthropic / ollama). */
  provider: ProviderId;
  /** Selected model. */
  model: string;
  /** Optional base URL override. */
  baseUrl?: string;
  /** Whether the user has stored a key for the current provider. */
  hasKey: boolean;
}>();

const emit = defineEmits<{
  (e: 'open-settings', section?: string): void;
}>();

// --- State ----------------------------------------------------------------

interface Range {
  selection: string;
  from: number;
  to: number;
}

const open = ref(false);
const range = ref<Range | null>(null);
const action = ref<AIAction | null>(null);
const customPrompt = ref('');
const proposed = ref('');
const streaming = ref(false);
const streamingError = ref<string | null>(null);
const requestId = ref<string | null>(null);
const sentBanner = ref(false);

// #884 — quick commands (自定义快捷命令) and the custom-prompt dialog state.
const shortcutTitle = ref('');
const selectedShortcutId = ref('');
const shortcutList = computed(() => settingsStore.aiRewriteShortcuts || []);
const pickerCommands = computed<AiRewriteCommand[]>(() =>
  flattenAiRewriteCommands(aiRewriteCommandGroups(t, settingsStore.aiRewriteShortcuts)),
);
const showResult = computed(
  () =>
    !!action.value &&
    (!action.value.custom || !!proposed.value || streaming.value || !!streamingError.value),
);

function chooseCommand(cmd: AiRewriteCommand): void {
  if (cmd.kind === 'preset') {
    const a = actionById(cmd.actionId);
    if (a) void startAction(a);
    return;
  }
  const custom = actionById('custom');
  if (!custom) return;
  action.value = custom;
  if (cmd.kind === 'shortcut' && cmd.prompt) {
    customPrompt.value = cmd.prompt;
    if (cmd.autoStart) void startAction(custom);
  }
}

function addShortcutFromPrompt(): void {
  const prompt = customPrompt.value.trim();
  if (!prompt) return;
  const title = shortcutTitle.value.trim() || deriveAiRewriteShortcutTitle(prompt);
  const added = settingsStore.addAiRewriteShortcut(title, prompt);
  if (added) {
    selectedShortcutId.value = added.id;
    shortcutTitle.value = '';
  }
}

function removeSelectedShortcut(): void {
  const id = selectedShortcutId.value;
  if (!id) return;
  settingsStore.removeAiRewriteShortcut(id);
  selectedShortcutId.value = '';
}

// #634 / #643 — Persist the 15 most-recent custom rewrite prompts.
const PROMPT_HISTORY_KEY = 'solomd.aiRewritePromptHistory';
const MAX_PROMPT_HISTORY = 15;
const promptHistory = ref<string[]>(loadPromptHistory());
const historyOpen = ref(false);

function loadPromptHistory(): string[] {
  try {
    const raw = localStorage.getItem(PROMPT_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX_PROMPT_HISTORY);
  } catch {
    return [];
  }
}

function recordPromptHistory(prompt: string): void {
  const trimmed = prompt.trim();
  if (!trimmed) return;
  const next = [trimmed, ...promptHistory.value.filter((p) => p !== trimmed)].slice(
    0,
    MAX_PROMPT_HISTORY,
  );
  promptHistory.value = next;
  try {
    localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(next));
  } catch {
    /* quota / private mode */
  }
}

function pickHistoryPrompt(p: string): void {
  customPrompt.value = p;
  historyOpen.value = false;
}

function removeHistoryPrompt(p: string): void {
  const next = promptHistory.value.filter((item) => item !== p);
  promptHistory.value = next;
  try {
    localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

const proposedRef = ref<HTMLDivElement | null>(null);
const dialogRef = ref<HTMLDivElement | null>(null);

// #920 — Anchor the AI rewrite dialog near the active selection (context-menu style).
const anchorRect = ref<AIRewriteAnchorRect | null>(null);
const popupPos = ref<{ left: number; top: number } | null>(null);

function captureFallbackSelectionAnchor(): AIRewriteAnchorRect | null {
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) {
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function updatePopupPosition(): void {
  const anchor = anchorRect.value;
  const el = dialogRef.value;
  if (!anchor || !el) {
    popupPos.value = null;
    return;
  }
  const rect = el.getBoundingClientRect();
  const width = rect.width || Math.min(720, window.innerWidth * 0.92);
  const height = rect.height || 260;
  popupPos.value = computeAiPopupPosition(
    anchor,
    { width, height },
    { width: window.innerWidth, height: window.innerHeight },
  );
}

const dialogStyle = computed<Record<string, string>>(() => {
  if (!popupPos.value) return {} as Record<string, string>;
  return {
    position: 'fixed',
    left: `${popupPos.value.left}px`,
    top: `${popupPos.value.top}px`,
    margin: '0',
  };
});

/**
 * Local mirror of "does this provider have a key in keychain?". The
 * `hasKey` prop is set in App.vue by a watchEffect that only fires on
 * aiEnabled / aiProvider change, so it goes stale right after a save
 * in Settings (the keychain has the key, but the prop is still false
 * — and the action buttons stay gated). We refresh this every time
 * the overlay opens, which is cheap and authoritative.
 */
const liveHasKey = ref(false);

const providerLabel = computed(
  () => providerById(props.provider)?.label || props.provider,
);

// Local runtimes (Ollama, a self-hosted OpenAI-compatible server) have no
// key to miss — `keyless` on the provider config is the single source of
// truth, mirrored by `ai_proxy::is_keyless_provider` on the Rust side.
const needsKey = computed(
  () => !providerById(props.provider)?.keyless && !liveHasKey.value,
);

async function refreshLiveHasKey(): Promise<void> {
  try {
    const activeProf = settingsStore.aiActiveProfileId
      ? settingsStore.aiSavedProfiles.find((p) => p.id === settingsStore.aiActiveProfileId) || null
      : null;
    liveHasKey.value = await invoke<boolean>('ai_has_key', {
      provider: props.provider,
      keySlot: activeProf?.keySlot || null,
    });
  } catch {
    liveHasKey.value = false;
  }
}

// --- Open / close ----------------------------------------------------------

function reset(): void {
  proposed.value = '';
  streamingError.value = null;
  sentBanner.value = false;
}

function close(): void {
  cancelStream();
  open.value = false;
  range.value = null;
  anchorRect.value = null;
  popupPos.value = null;
  action.value = null;
  customPrompt.value = '';
  shortcutTitle.value = '';
  selectedShortcutId.value = '';
  historyOpen.value = false;
  reset();
}

function onOpenEvent(ev: Event): void {
  const ce = ev as CustomEvent<AIRewriteOpenDetail>;
  const detail = ce.detail;
  if (!detail || !detail.selection) return;
  if (!props.enabled) return;
  range.value = { selection: detail.selection, from: detail.from, to: detail.to };
  anchorRect.value = detail.anchor ?? captureFallbackSelectionAnchor();
  popupPos.value = null;
  action.value = null;
  customPrompt.value = '';
  shortcutTitle.value = '';
  selectedShortcutId.value = '';
  historyOpen.value = false;
  reset();
  open.value = true;
  // #920 — Move focus out of the editor into the dialog immediately so a CJK
  // IME cannot intercept picker access keys and leak text into the document.
  void nextTick(() => {
    updatePopupPosition();
    if (!action.value) {
      dialogRef.value?.focus({ preventScroll: true });
    }
  });
  // Authoritative key check first — the prop can be stale right after the
  // user adds a key in Settings, and auto-started commands check needsKey.
  void (async () => {
    await refreshLiveHasKey();
    if (!open.value || !range.value) return;
    if (detail.actionId && detail.actionId !== 'custom') {
      const preset = actionById(detail.actionId);
      if (preset && !preset.custom) void startAction(preset);
      return;
    }
    if (detail.actionId === 'custom') {
      const custom = actionById('custom');
      if (!custom) return;
      action.value = custom;
      if (typeof detail.prompt === 'string') customPrompt.value = detail.prompt;
      if (detail.autoStart && customPrompt.value.trim()) void startAction(custom);
    }
    // No actionId (plain shortcut / toolbar button): leave the command picker.
  })();
}

function onKeydown(ev: KeyboardEvent): void {
  if (!open.value) return;
  if (ev.key === 'Escape') {
    if (ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    onReject();
    return;
  }
  // #884 — Alt+Enter runs the custom prompt dialog's 改写 button.
  if (ev.altKey && ev.key === 'Enter') {
    if (action.value?.custom && !streaming.value && customPrompt.value.trim()) {
      ev.preventDefault();
      void startAction(action.value);
    }
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
    if (proposed.value && !streaming.value && !streamingError.value) {
      ev.preventDefault();
      onAccept();
    }
    return;
  }
  // #884 / #920 — shortcut → shortcut: with the command picker open, the
  // access-key letter (R / S / X / E / Z / P / C / 1–9) runs the matching
  // command, even when a CJK IME is active (`ev.key === 'Process'` / `keyCode === 229`).
  if (!needsKey.value && !action.value && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    const key = resolveAiPickerMnemonicKey(ev);
    if (key) {
      const hit = pickerCommands.value.find((c) => c.mnemonic && c.mnemonic.toUpperCase() === key);
      if (hit) {
        ev.preventDefault();
        ev.stopPropagation();
        chooseCommand(hit);
      }
    }
  }
}

// --- Streaming -------------------------------------------------------------

let unlistenChunk: UnlistenFn | null = null;
let unlistenDone: UnlistenFn | null = null;
let unlistenError: UnlistenFn | null = null;

async function ensureListeners(): Promise<void> {
  if (unlistenChunk) return;
  unlistenChunk = await listen<{ request_id: string; chunk: string }>(
    'solomd://ai-chunk',
    (e) => {
      console.log('[ai] chunk', e.payload.request_id, JSON.stringify(e.payload.chunk).slice(0, 80));
      if (!requestId.value || e.payload.request_id !== requestId.value) return;
      proposed.value += e.payload.chunk;
      autoscroll();
    },
  );
  unlistenDone = await listen<{ request_id: string; full_text: string }>(
    'solomd://ai-done',
    (e) => {
      console.log('[ai] done', e.payload.request_id, 'full length=', e.payload.full_text?.length);
      if (!requestId.value || e.payload.request_id !== requestId.value) return;
      if (e.payload.full_text && e.payload.full_text.length >= proposed.value.length) {
        proposed.value = e.payload.full_text;
      }
      streaming.value = false;
      requestId.value = null;
    },
  );
  unlistenError = await listen<{ request_id: string; error: string }>(
    'solomd://ai-error',
    (e) => {
      console.warn('[ai] error event', e.payload);
      if (!requestId.value || e.payload.request_id !== requestId.value) return;
      if (e.payload.error !== 'cancelled') {
        streamingError.value = e.payload.error;
      }
      streaming.value = false;
      requestId.value = null;
    },
  );
}

function autoscroll(): void {
  void nextTick(() => {
    const el = proposedRef.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

async function startAction(a: AIAction): Promise<void> {
  console.log('[ai] startAction', a.id, {
    hasRange: !!range.value,
    needsKey: needsKey.value,
    liveHasKey: liveHasKey.value,
    provider: props.provider,
    model: props.model,
    baseUrl: props.baseUrl,
  });
  if (!range.value) {
    streamingError.value = 'No selection captured — close and re-select text.';
    streaming.value = false;
    sentBanner.value = false;
    action.value = a;
    return;
  }
  if (needsKey.value) {
    streamingError.value =
      `No API key found in keychain for "${props.provider}". Open AI Settings, paste your key, click Save & verify.`;
    streaming.value = false;
    sentBanner.value = false;
    action.value = a;
    return;
  }
  if (a.custom && !customPrompt.value.trim()) {
    action.value = a;
    return;
  }
  if (a.custom) {
    recordPromptHistory(customPrompt.value);
    historyOpen.value = false;
  }
  action.value = a;
  reset();
  streaming.value = true;
  sentBanner.value = true;
  await ensureListeners();
  // Mint the request id on the frontend so we can wire `requestId.value`
  // BEFORE invoking the command. Same race fix as AgentPanel — a fast
  // backend failure (404 / wrong key / unreachable host) can emit
  // `solomd://ai-error` before `await invoke(...)` resolves; without a
  // pre-set `requestId.value`, the error listener's id-match check drops
  // the event and the overlay hangs on "Rewriting…" with no feedback.
  const newRequestId =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  requestId.value = newRequestId;
  try {
    const userPrompt = a.custom ? customPrompt.value.trim() : a.user;
    const cfg = providerById(props.provider);
    const activeProf = settingsStore.aiActiveProfileId
      ? settingsStore.aiSavedProfiles.find((p) => p.id === settingsStore.aiActiveProfileId) || null
      : null;
    const payload = {
      provider: props.provider,
      api_format: activeProf?.apiFormat || cfg?.apiFormat || 'openai',
      model: props.model || cfg?.defaultModel || '',
      system: a.system,
      user: userPrompt,
      selection: range.value.selection,
      base_url: props.baseUrl || settingsStore.aiBaseUrls?.[props.provider] || cfg?.defaultBaseUrl || null,
      request_id: newRequestId,
      key_slot: activeProf?.keySlot || null,
      thinking_effort: settingsStore.aiThinkingEffort,
    };
    console.log('[ai] invoke ai_rewrite', payload);
    await invoke<string>('ai_rewrite', { request: payload });
    console.log('[ai] ai_rewrite returned request_id', newRequestId);
  } catch (err) {
    console.error('[ai] ai_rewrite invoke threw', err);
    streaming.value = false;
    requestId.value = null;
    streamingError.value = String(err);
  }
}

async function cancelStream(): Promise<void> {
  const id = requestId.value;
  if (id) {
    try {
      await invoke('ai_cancel', { requestId: id });
    } catch {
      /* best-effort */
    }
  }
  streaming.value = false;
  requestId.value = null;
}

async function onReroll(): Promise<void> {
  if (!action.value) return;
  await cancelStream();
  await startAction(action.value);
}

function onAccept(): void {
  if (!range.value || !proposed.value) return;
  const detail: AIRewriteAcceptDetail = {
    from: range.value.from,
    to: range.value.to,
    replacement: stripReasoningBlocks(proposed.value) || proposed.value,
  };
  window.dispatchEvent(new CustomEvent(AI_REWRITE_ACCEPT_EVENT, { detail }));
  close();
}

function onReject(): void {
  window.dispatchEvent(new CustomEvent(AI_REWRITE_CANCEL_EVENT));
  close();
}

function onSetKey(): void {
  // Close the overlay before opening Settings — otherwise the overlay
  // sits on top of the Settings dialog and the user has to dismiss it
  // manually before they can configure anything.
  close();
  // AI settings live under the `integrations` category — pass the
  // section so the Settings panel jumps there directly instead of
  // landing on the default `basics` tab. (Same fix as the toolbar
  // AI button's "Enable AI rewrite first" path.)
  emit('open-settings', 'integrations');
}

watch(
  () => props.provider,
  () => {
    // Provider changed mid-overlay; clear any in-flight stream.
    if (streaming.value) cancelStream();
  },
);

watch(
  [() => action.value, () => showResult.value, () => needsKey.value],
  () => {
    if (!open.value) return;
    void nextTick(() => updatePopupPosition());
  },
);

onMounted(() => {
  window.addEventListener(AI_REWRITE_OPEN_EVENT, onOpenEvent as EventListener);
  window.addEventListener('keydown', onKeydown, true);
  // Initial sync — keeps the gate truthful even before the first open.
  void refreshLiveHasKey();
});

onBeforeUnmount(() => {
  window.removeEventListener(AI_REWRITE_OPEN_EVENT, onOpenEvent as EventListener);
  window.removeEventListener('keydown', onKeydown, true);
  cancelStream();
  unlistenChunk?.();
  unlistenDone?.();
  unlistenError?.();
  unlistenChunk = unlistenDone = unlistenError = null;
});
</script>

<template>
  <div v-if="open" class="ai-overlay__backdrop" :class="{ 'ai-overlay__backdrop--anchored': !!popupPos }" @click.self="onReject">
    <div ref="dialogRef" class="ai-overlay" :style="dialogStyle" tabindex="-1" role="dialog" aria-label="AI rewrite">
      <header class="ai-overlay__head">
        <span class="ai-overlay__title">{{ t('ai.rewrite') }}</span>
        <button class="ai-overlay__close" @click="onReject" aria-label="Close">×</button>
      </header>

      <!-- No-key CTA --------------------------------------------------- -->
      <div v-if="needsKey" class="ai-overlay__nokey">
        <p>{{ t('ai.noKey') }}</p>
        <button class="ai-overlay__btn ai-overlay__btn--primary" @click="onSetKey">
          {{ t('ai.setKey') }}
        </button>
      </div>

      <!-- Command picker (#884) ---------------------------------------- -->
      <div v-else-if="!action" class="ai-overlay__picker">
        <button
          v-for="c in pickerCommands"
          :key="c.commandId"
          class="ai-overlay__action"
          :data-ai="c.commandId"
          @click="chooseCommand(c)"
        >
          <span class="ai-overlay__action-label">{{ c.label }}</span>
          <span v-if="c.mnemonic" class="ai-overlay__kbd">({{ c.mnemonic }})</span>
        </button>
      </div>

      <!-- Custom prompt dialog (#884) ---------------------------------- -->
      <div v-else-if="action.custom && !showResult" class="ai-overlay__picker">
        <div class="ai-overlay__custom">
          <div class="ai-overlay__custom-head">
            <label class="ai-overlay__label">{{ t('ai.customPromptLabel') }}</label>
            <div class="ai-overlay__history-wrap">
              <button
                type="button"
                class="ai-overlay__history-btn"
                :disabled="promptHistory.length === 0"
                :aria-expanded="historyOpen"
                @click="historyOpen = !historyOpen"
              >
                {{ t('ai.promptHistory') || 'History' }} ({{ promptHistory.length }}) ▾
              </button>
              <div
                v-if="historyOpen && promptHistory.length > 0"
                class="ai-overlay__history-menu"
                role="listbox"
              >
                <div
                  v-for="(item, idx) in promptHistory"
                  :key="idx"
                  class="ai-overlay__history-item"
                  role="option"
                  :title="item"
                  @click="pickHistoryPrompt(item)"
                >
                  <span class="ai-overlay__history-text">{{ item }}</span>
                  <button
                    type="button"
                    class="ai-overlay__history-del"
                    aria-label="Remove"
                    @click.stop="removeHistoryPrompt(item)"
                  >×</button>
                </div>
              </div>
            </div>
          </div>
          <textarea
            v-model="customPrompt"
            class="ai-overlay__textarea"
            rows="3"
            :placeholder="t('ai.customPrompt')"
          ></textarea>
          <div class="ai-overlay__custom-actions">
            <button
              type="button"
              class="ai-overlay__btn ai-overlay__btn--primary"
              data-action="run-custom"
              :disabled="!customPrompt.trim() || streaming"
              @click="startAction(action)"
            >
              {{ t('ai.rewrite') }}
              <span class="ai-overlay__kbd">Alt+↵</span>
            </button>
          </div>
          <div class="ai-overlay__shortcut-add">
            <input
              v-model="shortcutTitle"
              type="text"
              class="ai-overlay__input"
              maxlength="60"
              :placeholder="t('ai.shortcutTitle')"
              @keydown.enter.prevent="addShortcutFromPrompt"
            />
            <button
              type="button"
              class="ai-overlay__btn"
              data-action="add-shortcut"
              :disabled="!customPrompt.trim() || shortcutList.length >= AI_SHORTCUTS_MAX"
              @click="addShortcutFromPrompt"
            >
              {{ t('ai.addShortcut') }}
            </button>
          </div>
          <div class="ai-overlay__shortcut-list-wrap">
            <div class="ai-overlay__custom-head">
              <label class="ai-overlay__label">
                {{ t('ai.shortcutList') }} ({{ shortcutList.length }})
              </label>
              <button
                type="button"
                class="ai-overlay__btn ai-overlay__btn--small"
                data-action="delete-shortcut"
                :disabled="!selectedShortcutId"
                @click="removeSelectedShortcut"
              >
                {{ t('ai.deleteShortcut') }}
              </button>
            </div>
            <div v-if="shortcutList.length === 0" class="ai-overlay__shortcut-empty">
              {{ t('ai.noShortcuts') }}
            </div>
            <div v-else class="ai-overlay__shortcut-list" role="listbox">
              <button
                v-for="s in shortcutList"
                :key="s.id"
                type="button"
                class="ai-overlay__shortcut-item"
                :class="{ 'ai-overlay__shortcut-item--active': selectedShortcutId === s.id }"
                role="option"
                :aria-selected="selectedShortcutId === s.id"
                :title="s.prompt"
                @click="selectedShortcutId = s.id"
              >
                <span class="ai-overlay__shortcut-name">{{ s.title }}</span>
                <span class="ai-overlay__shortcut-prompt">{{ s.prompt }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Streaming view ----------------------------------------------- -->
      <div v-else class="ai-overlay__diff">
        <div
          v-if="streaming && !streamingError"
          class="ai-overlay__banner ai-overlay__banner--live"
        >
          <span class="ai-overlay__spinner" aria-hidden="true"></span>
          <span>{{ t('ai.sending', { provider: providerLabel }) }}</span>
        </div>
        <div
          v-else-if="!streaming && !streamingError && proposed"
          class="ai-overlay__banner ai-overlay__banner--done"
        >
          ✓ {{ t('ai.proposed') }}
        </div>
        <div v-if="streamingError" class="ai-overlay__error">
          {{ streamingError }}
        </div>
        <div class="ai-overlay__columns">
          <div class="ai-overlay__col">
            <div class="ai-overlay__col-head">{{ t('ai.original') }}</div>
            <div class="ai-overlay__col-body ai-overlay__col-body--orig">
              {{ range?.selection }}
            </div>
          </div>
          <div class="ai-overlay__col">
            <div class="ai-overlay__col-head">{{ t('ai.proposed') }}</div>
            <div ref="proposedRef" class="ai-overlay__col-body ai-overlay__col-body--prop">
              <span v-if="proposed">{{ proposed }}</span>
              <span v-else-if="streaming" class="ai-overlay__placeholder">{{ t('ai.empty') }}</span>
              <span v-else class="ai-overlay__placeholder">{{ t('ai.empty') }}</span>
              <span v-if="streaming" class="ai-overlay__cursor">▌</span>
            </div>
          </div>
        </div>

        <div class="ai-overlay__buttons">
          <button class="ai-overlay__btn" @click="onReject">
            {{ t('ai.reject') }}
            <span class="ai-overlay__kbd">Esc</span>
          </button>
          <button
            class="ai-overlay__btn"
            :disabled="streaming"
            @click="onReroll"
          >
            {{ t('ai.reroll') }}
          </button>
          <button
            class="ai-overlay__btn ai-overlay__btn--primary"
            :disabled="streaming || !proposed || !!streamingError"
            @click="onAccept"
          >
            {{ t('ai.accept') }}
            <span class="ai-overlay__kbd">⌘↵</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ai-overlay__backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
  z-index: 1100;
  backdrop-filter: blur(3px);
}
.ai-overlay__backdrop--anchored {
  background: rgba(0, 0, 0, 0.14);
  backdrop-filter: none;
}
.ai-overlay {
  background: var(--bg-elev);
  width: min(560px, 92vw);
  max-height: 76vh;
  border-radius: 12px;
  border: 1px solid var(--border);
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  outline: none;
}
.ai-overlay__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}
.ai-overlay__title {
  font-weight: 600;
  font-size: 13px;
  color: var(--text);
}
.ai-overlay__close {
  background: transparent;
  border: none;
  font-size: 20px;
  color: var(--text-faint);
  cursor: pointer;
  padding: 0 6px;
  line-height: 1;
}
.ai-overlay__close:hover { color: var(--text); }

.ai-overlay__nokey {
  padding: 24px;
  text-align: center;
}
.ai-overlay__nokey p {
  color: var(--text-muted);
  font-size: 13px;
  margin: 0 0 14px;
}

.ai-overlay__picker {
  padding: 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ai-overlay__action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.ai-overlay__action:hover {
  border-color: var(--accent);
  background: var(--bg-hover);
}
.ai-overlay__action--active {
  border-color: var(--accent);
  background: var(--bg-hover);
}
.ai-overlay__custom {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
}
.ai-overlay__label {
  font-size: 11px;
  color: var(--text-muted);
}
.ai-overlay__textarea {
  width: 100%;
  resize: vertical;
  font: inherit;
  font-size: 12px;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px;
}
.ai-overlay__custom-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ai-overlay__shortcut-add {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}
.ai-overlay__input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 12px;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
}
.ai-overlay__input:focus {
  outline: none;
  border-color: var(--accent);
}
.ai-overlay__shortcut-list-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  border-top: 1px solid var(--border);
  padding-top: 8px;
}
.ai-overlay__shortcut-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
}
.ai-overlay__shortcut-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.ai-overlay__shortcut-item:hover {
  background: var(--fill-1);
}
.ai-overlay__shortcut-item--active {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.ai-overlay__shortcut-name {
  flex-shrink: 0;
  font-weight: 600;
}
.ai-overlay__shortcut-prompt {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
}
.ai-overlay__shortcut-empty {
  padding: 6px 2px;
  font-size: 12px;
  color: var(--text-muted);
}
.ai-overlay__btn--small {
  padding: 3px 9px;
  font-size: 11.5px;
}

.ai-overlay__custom-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ai-overlay__history-wrap {
  position: relative;
}
.ai-overlay__history-btn {
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.ai-overlay__history-btn:hover:not(:disabled) {
  background: var(--fill-1);
  color: var(--text);
}
.ai-overlay__history-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.ai-overlay__history-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 40;
  width: 320px;
  max-height: 240px;
  overflow-y: auto;
  background: var(--bg-elev, var(--bg));
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  padding: 4px;
}
.ai-overlay__history-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text);
}
.ai-overlay__history-item:hover {
  background: var(--fill-1);
}
.ai-overlay__history-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ai-overlay__history-del {
  flex-shrink: 0;
  border: 0;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0 4px;
}
.ai-overlay__history-del:hover {
  color: var(--danger, #dc2626);
}
.ai-overlay__diff {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
  min-height: 0;
}
.ai-overlay__banner {
  font-size: 12px;
  color: var(--text-muted);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  gap: 10px;
}
.ai-overlay__banner--live {
  background: rgba(99, 102, 241, 0.08);
  border-color: rgba(99, 102, 241, 0.4);
  color: var(--accent, #6366f1);
  font-weight: 500;
}
.ai-overlay__banner--done {
  background: rgba(16, 185, 129, 0.08);
  border-color: rgba(16, 185, 129, 0.4);
  color: #059669;
  font-weight: 500;
}
.ai-overlay__spinner {
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: ai-overlay-spin 0.7s linear infinite;
  flex-shrink: 0;
}
@keyframes ai-overlay-spin {
  to { transform: rotate(360deg); }
}
.ai-overlay__error {
  font-size: 12px;
  color: #dc2626;
  background: rgba(220, 38, 38, 0.08);
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 6px;
  padding: 8px 10px;
  white-space: pre-wrap;
  word-break: break-word;
}

.ai-overlay__columns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  flex: 1;
  min-height: 160px;
  overflow: hidden;
}
.ai-overlay__col {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  min-width: 0;
}
.ai-overlay__col-head {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.ai-overlay__col-body {
  flex: 1;
  overflow: auto;
  padding: 10px;
  font-family: var(--font-mono, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.ai-overlay__col-body--orig {
  text-decoration: line-through;
  color: var(--text-muted);
}
.ai-overlay__col-body--prop {
  color: var(--text);
}
.ai-overlay__placeholder {
  color: var(--text-faint);
  font-style: italic;
}
.ai-overlay__cursor {
  display: inline-block;
  margin-left: 1px;
  animation: ai-overlay-blink 1s steps(2, start) infinite;
  color: var(--accent);
}
@keyframes ai-overlay-blink {
  to { visibility: hidden; }
}

.ai-overlay__buttons {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding-top: 4px;
}
.ai-overlay__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.ai-overlay__btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--bg-hover);
}
.ai-overlay__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ai-overlay__btn--primary {
  background: var(--accent, #6366f1);
  border-color: var(--accent, #6366f1);
  color: #fff;
}
.ai-overlay__btn--primary:hover:not(:disabled) {
  filter: brightness(1.05);
}
.ai-overlay__kbd {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  opacity: 0.75;
}
</style>
