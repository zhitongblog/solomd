<template>
  <div class="snippets-panel">
    <PanelHeader :title="t('snippets.title')" :count="filteredSnippets.length" @close="settings.toggleSnippetsPanel()">
      <button
        class="rp-icon-btn snippets-panel__io-btn"
        type="button"
        :title="t('snippets.importJson')"
        :aria-label="t('snippets.importJson')"
        @click="importSnippetsJson"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 2.5v7.5" />
          <path d="M5 7.5 8 10.5l3-3" />
          <path d="M2.5 11.5v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1.5" />
        </svg>
      </button>
      <button
        class="rp-icon-btn snippets-panel__io-btn"
        type="button"
        :title="t('snippets.exportJson')"
        :aria-label="t('snippets.exportJson')"
        @click="exportSnippetsJson"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 10V2.5" />
          <path d="M5 5.5 8 2.5l3 3" />
          <path d="M2.5 11.5v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1.5" />
        </svg>
      </button>
      <button
        class="rp-icon-btn"
        type="button"
        :title="t('snippets.add')"
        :aria-label="t('snippets.add')"
        @click="openCreate"
      >
        +
      </button>
    </PanelHeader>

    <div class="snippets-panel__toolbar">
      <input
        v-model="query"
        class="snippets-panel__input"
        type="search"
        :placeholder="t('snippets.searchPlaceholder')"
      />
      <button
        type="button"
        class="snippets-panel__new-btn"
        :title="t('snippets.add')"
        @click="openCreate"
      >
        + {{ t('snippets.add') }}
      </button>
    </div>

    <div class="snippets-panel__list" @contextmenu.prevent.stop="openBlankCtx($event)">
      <div
        v-for="item in filteredSnippets"
        :key="item.id"
        class="snippets-panel__item"
        :class="{ 'is-pinned': item.pinned, 'is-script': snippetTypeOf(item) === 'script' }"
        :title="snippetTypeOf(item) === 'script' ? t('snippets.dblClickRunHint') : t('snippets.dblClickHint')"
        @dblclick="onItemDblClick(item)"
        @contextmenu.prevent.stop="openCtx($event, item)"
      >
        <div class="snippets-panel__item-head">
          <span class="snippets-panel__item-name">{{ item.name }}</span>
          <kbd v-if="item.shortcut" class="snippets-panel__item-kbd" :title="formatSnippetShortcut(item.shortcut, isMac)">{{ formatSnippetShortcut(item.shortcut, isMac) }}</kbd>
          <span v-if="snippetTypeOf(item) === 'script'" class="snippets-panel__item-script">{{ t('snippets.scriptBadge') }}</span>
          <span v-if="item.pinned" class="snippets-panel__item-pin">{{ t('snippets.pinned') }}</span>
          <span v-if="item.category" class="snippets-panel__item-cat">{{ item.category }}</span>
        </div>
        <pre class="snippets-panel__item-preview">{{ previewText(item.content) }}</pre>
      </div>

      <div v-if="filteredSnippets.length === 0" class="snippets-panel__empty">
        {{ t('snippets.empty') }}
      </div>
    </div>

    <!-- Right-click context menu (#726, #738 viewport-clamped, #874 access keys & pin grouping) -->
    <Teleport to="body">
      <div
        v-if="ctxMenu"
        ref="ctxMenuEl"
        class="snippets-panel__ctx"
        role="menu"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
      >
        <template v-if="ctxMenu.item">
          <button
            v-if="snippetTypeOf(ctxMenu.item) === 'script'"
            data-accesskey="R"
            :disabled="!!runningScriptId"
            @click="runScriptSnippet(ctxMenu.item); ctxMenu = null"
          >
            <span>{{ t('snippets.runScript') }}<span v-if="!isMobile()" class="ctx-acc">(<u>R</u>)</span></span>
          </button>
          <button v-else data-accesskey="I" @click="insertSnippet(ctxMenu.item); ctxMenu = null">
            <span>{{ t('snippets.insert') }}<span v-if="!isMobile()" class="ctx-acc">(<u>I</u>)</span></span>
          </button>
          <button data-accesskey="E" @click="openEdit(ctxMenu.item); ctxMenu = null">
            <span>{{ t('snippets.edit') }}<span v-if="!isMobile()" class="ctx-acc">(<u>E</u>)</span></span>
          </button>
          <button data-accesskey="C" @click="duplicateSnippet(ctxMenu.item); ctxMenu = null">
            <span>{{ t('snippets.duplicate') }}<span v-if="!isMobile()" class="ctx-acc">(<u>C</u>)</span></span>
          </button>
          <button class="danger" data-accesskey="D" @click="removeSnippet(ctxMenu.item); ctxMenu = null">
            <span>{{ t('snippets.delete') }}<span v-if="!isMobile()" class="ctx-acc">(<u>D</u>)</span></span>
          </button>
          <div class="snippets-panel__ctx-sep" />
        </template>
        <button data-accesskey="A" @click="openCreate(); ctxMenu = null">
          <span>+ {{ t('snippets.add') }}<span v-if="!isMobile()" class="ctx-acc">(<u>A</u>)</span></span>
        </button>
        <div class="snippets-panel__ctx-sep" />
        <button @click="importSnippetsJson(); ctxMenu = null">{{ t('snippets.importJson') }}</button>
        <button @click="exportSnippetsJson(); ctxMenu = null">{{ t('snippets.exportJson') }}</button>
        <button v-if="snippetsFilePath" @click="revealSnippetsConfig(); ctxMenu = null">{{ t('snippets.revealConfigFile') }}</button>
        <template v-if="ctxMenu.item">
          <div class="snippets-panel__ctx-sep" />
          <button data-accesskey="T" @click="togglePin(ctxMenu.item); ctxMenu = null">
            <span>{{ ctxMenu.item.pinned ? t('snippets.unpin') : t('snippets.pin') }}<span v-if="!isMobile()" class="ctx-acc">(<u>T</u>)</span></span>
          </button>
        </template>
      </div>
    </Teleport>

    <!-- Add / Edit modal (#745 i18n keys, #931 do not dismiss on backdrop click) -->
    <Teleport to="body">
      <div
        v-if="editorOpen"
        class="snippets-panel__modal-mask"
      >
        <div
          class="snippets-panel__modal"
          role="dialog"
          aria-modal="true"
          :aria-label="editingId ? t('snippets.editTitle') : t('snippets.addTitle')"
          :style="modalStyle"
        >
        <header class="snippets-panel__modal-head" @pointerdown="onModalDragStart">
          <h4>{{ editingId ? t('snippets.editTitle') : t('snippets.addTitle') }}</h4>
          <button class="snippets-panel__close" @pointerdown.stop @click="editorOpen = false">×</button>
        </header>
        <div class="snippets-panel__modal-body">
          <div class="snippets-panel__meta-grid">
            <div class="snippets-panel__field">
              <span>{{ t('snippets.typeLabel') }}</span>
              <div class="snippets-panel__type-toggle" role="radiogroup" :aria-label="t('snippets.typeLabel')">
                <button
                  type="button"
                  role="radio"
                  :aria-checked="draftType === 'text'"
                  class="snippets-panel__type-btn"
                  :class="{ 'is-active': draftType === 'text' }"
                  @click="draftType = 'text'"
                >
                  {{ t('snippets.typeText') }}
                </button>
                <button
                  type="button"
                  role="radio"
                  :aria-checked="draftType === 'script'"
                  class="snippets-panel__type-btn"
                  :class="{ 'is-active': draftType === 'script' }"
                  @click="draftType = 'script'"
                >
                  {{ t('snippets.typeScript') }}
                </button>
              </div>
            </div>
            <label class="snippets-panel__field">
              <span>{{ t('snippets.nameLabel') }}</span>
              <input v-model="draftName" type="text" :placeholder="t('snippets.namePlaceholder')" />
            </label>
            <label class="snippets-panel__field">
              <span>{{ t('snippets.categoryLabel') }}</span>
              <input v-model="draftCategory" type="text" placeholder="Alert / HTML / Meta / Script" />
            </label>
            <div class="snippets-panel__field">
              <span>{{ settings.language === 'zh' ? '组合快捷键（可选，支持 Ctrl / Alt / Shift / Win + 键）' : 'Shortcut (optional, Ctrl / Alt / Shift / Meta + key)' }}</span>
              <div class="snippets-panel__shortcut-row">
                <button
                  type="button"
                  class="snippets-panel__shortcut-rec"
                  :class="{ 'is-recording': recordingShortcut }"
                  data-snippet-shortcut-recorder="true"
                  @click="startShortcutRecord"
                  @blur="stopShortcutRecord"
                >
                  <template v-if="recordingShortcut">
                    {{ settings.language === 'zh' ? '请按下组合键（Esc 取消，Backspace 清除）…' : 'Press shortcut (Esc cancel, Backspace clear)…' }}
                  </template>
                  <template v-else-if="draftShortcut">
                    {{ formatSnippetShortcut(draftShortcut, isMac) }}
                  </template>
                  <template v-else>
                    {{ settings.language === 'zh' ? '点击录制快捷键…' : 'Click to record shortcut…' }}
                  </template>
                </button>
                <button
                  v-if="draftShortcut"
                  type="button"
                  class="snippets-panel__shortcut-clear"
                  @click="clearDraftShortcut"
                >
                  {{ settings.language === 'zh' ? '清除' : 'Clear' }}
                </button>
              </div>
              <div v-if="shortcutError" class="snippets-panel__shortcut-warn">{{ shortcutError }}</div>
              <div v-else-if="draftShortcutConflict" class="snippets-panel__shortcut-warn">
                {{
                  settings.language === 'zh'
                    ? `与片段「${draftShortcutConflict.name}」快捷键冲突（保存后将替换或请重新录制）`
                    : `Conflicts with snippet "${draftShortcutConflict.name}"`
                }}
              </div>
              <div v-else-if="draftAppKeybindingConflict" class="snippets-panel__shortcut-warn">
                {{
                  settings.language === 'zh'
                    ? `与内置快捷键「${draftAppKeybindingConflict}」冲突（内置命令会优先触发，建议换一个组合键）`
                    : `Conflicts with built-in shortcut "${draftAppKeybindingConflict}" (built-in command takes precedence)`
                }}
              </div>
            </div>
          </div>
          <div class="snippets-panel__field snippets-panel__field--code">
            <span>{{ draftType === 'script' ? t('snippets.scriptContentLabel') : t('snippets.contentLabel') }}</span>
            <div
              ref="codeEditorHost"
              class="snippets-panel__code-editor"
              :class="{ 'is-script': draftType === 'script' }"
            />
          </div>
          <div v-if="draftType === 'script'" class="snippets-panel__vars snippets-panel__script-help">
            <div class="snippets-panel__vars-label">{{ t('snippets.scriptDocsHint') }}</div>
            <div class="snippets-panel__script-actions">
              <button type="button" class="snippets-panel__var-chip" @click="appendVarToken(SNIPPET_SCRIPT_EXAMPLE)">
                {{ t('snippets.insertExample') }}
              </button>
              <button type="button" class="snippets-panel__var-chip" @click="exportScriptApiDocs">
                {{ settings.language === 'zh' ? '下载完整 API 文档 (.md)' : 'Download API Docs (.md)' }}
              </button>
            </div>
            <details class="snippets-panel__docs">
              <summary>{{ t('snippets.apiDocs') }}</summary>
              <pre class="snippets-panel__docs-body">{{ scriptDocsText }}</pre>
            </details>
          </div>
          <div v-else class="snippets-panel__vars">
            <div class="snippets-panel__vars-label">{{ t('snippets.varsHint') }}</div>
            <div class="snippets-panel__var-chips">
              <button
                v-for="v in SNIPPET_VARIABLES"
                :key="v.token"
                type="button"
                class="snippets-panel__var-chip"
                :title="settings.language === 'zh' ? v.descZh : v.descEn"
                @click="appendVarToken(v.token)"
              >
                {{ v.token }}
              </button>
            </div>
          </div>
        </div>
        <footer class="snippets-panel__modal-foot">
          <button class="btn-secondary" @click="editorOpen = false">{{ t('snippets.cancel') }}</button>
          <button class="btn-primary" :disabled="!draftName.trim() || !draftContent" @click="saveDraft">
            {{ t('snippets.save') }}
          </button>
        </footer>
        <div class="snippets-panel__resize-e" @pointerdown="onModalResizeStart($event, 'e')" />
        <div class="snippets-panel__resize-s" @pointerdown="onModalResizeStart($event, 's')" />
        <div class="snippets-panel__resize-se" @pointerdown="onModalResizeStart($event, 'se')" />
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers, placeholder as cmPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { oneDark } from '@codemirror/theme-one-dark';
import { activeKeyActions, conflictFor } from '../lib/keybindings';
import { clampContextMenuPosition } from '../lib/context-menu-position';
import { isMobile, usesCommandKey } from '../lib/platform';
import { themeFamily } from '../lib/themes';
import { confirm as tauriConfirm, open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import PanelHeader from './panel/PanelHeader.vue';
import { useSettingsStore } from '../stores/settings';
import { useCloudSyncStore } from '../stores/cloudSync';
import { useToastsStore } from '../stores/toasts';
import { useSnippetRunner } from '../composables/useSnippetRunner';
import { revealInFileManager } from '../lib/reveal-in-file-manager';
import { useI18n } from '../i18n';
import {
  SNIPPETS_UPDATED_EVENT,
  SNIPPET_VARIABLES,
  eventToSnippetShortcut,
  findSnippetShortcutConflict,
  formatSnippetShortcut,
  loadSnippets,
  mergeImportedSnippets,
  normalizeSnippetShortcut,
  parseImportedSnippetsJson,
  pinSnippet,
  saveSnippets,
  serializeSnippetsJson,
  snippetTypeOf,
  sortSnippets,
  syncSnippetsWithDisk,
  unpinSnippet,
  type SnippetItem,
  type SnippetType,
} from '../lib/snippets';
import {
  SNIPPET_SCRIPT_API_DOCS_EN,
  SNIPPET_SCRIPT_API_DOCS_ZH,
  SNIPPET_SCRIPT_EXAMPLE,
  buildSnippetScriptApiMarkdown,
} from '../lib/snippet-script-docs';

const props = defineProps<{
  selectionText?: string;
}>();

const settings = useSettingsStore();
const toasts = useToastsStore();
const { t } = useI18n();
const isMac = usesCommandKey();
const {
  runningScriptId,
  insertSnippet: runInsertSnippet,
  runScriptSnippet: runScriptSnippetImpl,
} = useSnippetRunner();

const snippets = ref<SnippetItem[]>(loadSnippets());
const snippetsFilePath = ref<string | null>(null);
const query = ref('');
const ctxMenu = ref<{ x: number; y: number; item: SnippetItem | null } | null>(null);
const ctxMenuEl = ref<HTMLElement | null>(null);

const editorOpen = ref(false);
const editingId = ref<string | null>(null);
const draftName = ref('');
const draftCategory = ref('');
const draftType = ref<SnippetType>('text');
const draftShortcut = ref('');
const recordingShortcut = ref(false);
const shortcutError = ref('');
const draftContent = ref('');
const draftShortcutConflict = computed(() =>
  draftShortcut.value
    ? findSnippetShortcutConflict(snippets.value, draftShortcut.value, editingId.value)
    : undefined,
);
const draftAppKeybindingConflict = computed(() => {
  const norm = normalizeSnippetShortcut(draftShortcut.value);
  if (!norm) return '';
  const parts = norm.split('+');
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  // Built-in keybindings use `Mod` (Meta on macOS, Ctrl elsewhere) and do not combine Ctrl+Meta.
  if (mods.has('Ctrl') && mods.has('Meta')) return '';
  if (isMac && mods.has('Ctrl')) return '';
  if (!isMac && mods.has('Meta')) return '';
  const kbParts: string[] = [];
  if ((isMac && mods.has('Meta')) || (!isMac && mods.has('Ctrl'))) kbParts.push('Mod');
  if (mods.has('Alt')) kbParts.push('Alt');
  if (mods.has('Shift')) kbParts.push('Shift');
  kbParts.push(key);
  const actionId = conflictFor(kbParts.join('+'), '', settings.keybindings);
  if (!actionId) return '';
  const action = activeKeyActions().find((a) => a.id === actionId);
  return action?.label || actionId;
});
const codeEditorHost = ref<HTMLElement | null>(null);
let codeEditorView: EditorView | null = null;
const codeLangCompartment = new Compartment();
const codeThemeCompartment = new Compartment();
const codePlaceholderCompartment = new Compartment();

// #919 — Persist snippet dialog size & position in localStorage.
const SNIPPET_MODAL_BOUNDS_KEY = 'solomd.snippetDialog.bounds';
const MODAL_MIN_W = 460;
const MODAL_MIN_H = 420;
const MODAL_DEFAULT_W = 640;
const MODAL_DEFAULT_H = 560;

interface SnippetModalBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clampModalBounds(b: SnippetModalBounds): SnippetModalBounds {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const maxW = Math.max(320, vw - 24);
  const maxH = Math.max(320, vh - 24);
  const width = Math.round(Math.min(Math.max(b.width, Math.min(MODAL_MIN_W, maxW)), maxW));
  const height = Math.round(Math.min(Math.max(b.height, Math.min(MODAL_MIN_H, maxH)), maxH));
  const left = Math.round(Math.min(Math.max(b.left, 12), Math.max(12, vw - width - 12)));
  const top = Math.round(Math.min(Math.max(b.top, 12), Math.max(12, vh - height - 12)));
  return { left, top, width, height };
}

function loadModalBounds(): SnippetModalBounds {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const fallback: SnippetModalBounds = {
    width: Math.min(MODAL_DEFAULT_W, vw - 32),
    height: Math.min(MODAL_DEFAULT_H, vh - 48),
    left: Math.round((vw - Math.min(MODAL_DEFAULT_W, vw - 32)) / 2),
    top: Math.round((vh - Math.min(MODAL_DEFAULT_H, vh - 48)) / 2),
  };
  try {
    const raw = localStorage.getItem(SNIPPET_MODAL_BOUNDS_KEY);
    if (!raw) return clampModalBounds(fallback);
    const parsed = JSON.parse(raw) as Partial<SnippetModalBounds>;
    if (
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height) &&
      Number.isFinite(parsed.left) &&
      Number.isFinite(parsed.top)
    ) {
      return clampModalBounds(parsed as SnippetModalBounds);
    }
  } catch {
    /* ignore */
  }
  return clampModalBounds(fallback);
}

function saveModalBounds(b: SnippetModalBounds): void {
  try {
    localStorage.setItem(SNIPPET_MODAL_BOUNDS_KEY, JSON.stringify(b));
  } catch {
    /* ignore */
  }
}

const modalBounds = ref<SnippetModalBounds>(loadModalBounds());
const modalStyle = computed<Record<string, string>>(() => ({
  position: 'fixed',
  left: `${modalBounds.value.left}px`,
  top: `${modalBounds.value.top}px`,
  width: `${modalBounds.value.width}px`,
  height: `${modalBounds.value.height}px`,
}));

let modalInteractMode: null | 'drag' | 'e' | 's' | 'se' = null;
let modalInteractStart = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };

function onModalInteractMove(e: PointerEvent) {
  if (!modalInteractMode) return;
  if ((e.buttons & 1) === 0) {
    stopModalInteract();
    return;
  }
  const dx = e.clientX - modalInteractStart.x;
  const dy = e.clientY - modalInteractStart.y;
  const b = { ...modalInteractStart };
  if (modalInteractMode === 'drag') {
    modalBounds.value = clampModalBounds({
      left: b.left + dx,
      top: b.top + dy,
      width: b.width,
      height: b.height,
    });
  } else {
    const nextW = modalInteractMode === 'e' || modalInteractMode === 'se' ? b.width + dx : b.width;
    const nextH = modalInteractMode === 's' || modalInteractMode === 'se' ? b.height + dy : b.height;
    modalBounds.value = clampModalBounds({
      left: b.left,
      top: b.top,
      width: nextW,
      height: nextH,
    });
  }
}

function stopModalInteract() {
  if (!modalInteractMode) return;
  modalInteractMode = null;
  window.removeEventListener('pointermove', onModalInteractMove);
  window.removeEventListener('pointerup', stopModalInteract);
  window.removeEventListener('pointercancel', stopModalInteract);
  window.removeEventListener('blur', stopModalInteract);
  saveModalBounds(modalBounds.value);
}

function onModalDragStart(e: PointerEvent) {
  if (e.button !== 0) return;
  e.preventDefault();
  modalInteractMode = 'drag';
  modalInteractStart = { x: e.clientX, y: e.clientY, ...modalBounds.value };
  window.addEventListener('pointermove', onModalInteractMove);
  window.addEventListener('pointerup', stopModalInteract);
  window.addEventListener('pointercancel', stopModalInteract);
  window.addEventListener('blur', stopModalInteract);
}

function onModalResizeStart(e: PointerEvent, dir: 'e' | 's' | 'se') {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  modalInteractMode = dir;
  modalInteractStart = { x: e.clientX, y: e.clientY, ...modalBounds.value };
  window.addEventListener('pointermove', onModalInteractMove);
  window.addEventListener('pointerup', stopModalInteract);
  window.addEventListener('pointercancel', stopModalInteract);
  window.addEventListener('blur', stopModalInteract);
}

function snippetEditorLangExt(type: SnippetType) {
  return type === 'script' ? javascript() : markdown();
}

function snippetEditorThemeExt() {
  return themeFamily(settings.theme) === 'dark'
    ? oneDark
    : syntaxHighlighting(defaultHighlightStyle, { fallback: true });
}

function snippetEditorPlaceholderExt(type: SnippetType) {
  return cmPlaceholder(type === 'script' ? t('snippets.scriptPlaceholder') : t('snippets.contentPlaceholder'));
}

function destroySnippetCodeEditor() {
  if (codeEditorView) {
    codeEditorView.destroy();
    codeEditorView = null;
  }
}

function mountSnippetCodeEditor() {
  destroySnippetCodeEditor();
  const host = codeEditorHost.value;
  if (!host) return;
  const state = EditorState.create({
    doc: draftContent.value,
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      history(),
      indentOnInput(),
      bracketMatching(),
      EditorView.lineWrapping,
      keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
      codeLangCompartment.of(snippetEditorLangExt(draftType.value)),
      codeThemeCompartment.of(snippetEditorThemeExt()),
      codePlaceholderCompartment.of(snippetEditorPlaceholderExt(draftType.value)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          draftContent.value = update.state.doc.toString();
        }
      }),
      EditorView.theme({
        '&': { height: '100%', fontSize: '12.5px', fontFamily: 'var(--font-mono, monospace)' },
        '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono, monospace)' },
        '.cm-content': { padding: '8px 0', minHeight: '160px' },
        '.cm-gutters': { borderRight: '1px solid var(--border)', backgroundColor: 'transparent' },
      }),
    ],
  });
  codeEditorView = new EditorView({ state, parent: host });
}

watch(editorOpen, (open) => {
  if (open) {
    modalBounds.value = clampModalBounds(loadModalBounds());
    void nextTick(() => mountSnippetCodeEditor());
  } else {
    stopShortcutRecord();
    stopModalInteract();
    destroySnippetCodeEditor();
  }
});

watch(draftType, (nextType) => {
  if (!codeEditorView) return;
  codeEditorView.dispatch({
    effects: [
      codeLangCompartment.reconfigure(snippetEditorLangExt(nextType)),
      codePlaceholderCompartment.reconfigure(snippetEditorPlaceholderExt(nextType)),
    ],
  });
});

watch(
  () => settings.theme,
  () => {
    if (!codeEditorView) return;
    codeEditorView.dispatch({
      effects: codeThemeCompartment.reconfigure(snippetEditorThemeExt()),
    });
  },
);
const scriptDocsText = computed(() =>
  settings.language === 'zh' ? SNIPPET_SCRIPT_API_DOCS_ZH : SNIPPET_SCRIPT_API_DOCS_EN,
);

const filteredSnippets = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return snippets.value;
  return snippets.value.filter(
    (s) =>
      s.name.toLowerCase().includes(q) ||
      (s.category || '').toLowerCase().includes(q) ||
      s.content.toLowerCase().includes(q),
  );
});

function previewText(content: string): string {
  const oneLine = content.replace(/\s+/g, ' ').trim();
  return oneLine.length > 90 ? oneLine.slice(0, 90) + '…' : oneLine;
}

function onItemDblClick(item: SnippetItem) {
  if (snippetTypeOf(item) === 'script') {
    void runScriptSnippet(item);
    return;
  }
  void insertSnippet(item);
}

function runScriptSnippet(item: SnippetItem) {
  return runScriptSnippetImpl(item, props.selectionText);
}

function insertSnippet(item: SnippetItem) {
  return runInsertSnippet(item, props.selectionText);
}

function onRecordShortcutKeydown(e: KeyboardEvent) {
  if (!recordingShortcut.value) return;
  if (e.isComposing || (e.keyCode === 229 && !e.code)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.key === 'Escape') {
    stopShortcutRecord();
    return;
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'Backspace' || e.key === 'Delete')) {
    clearDraftShortcut();
    stopShortcutRecord();
    return;
  }
  if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') {
    return;
  }
  const combo = eventToSnippetShortcut(e);
  if (!combo) {
    shortcutError.value =
      settings.language === 'zh'
        ? '请使用 Ctrl / Alt / Win + 字符键组合（禁止单独按键、纯 Shift 组合或系统复制/粘贴/撤销快捷键）'
        : 'Use Ctrl / Alt / Meta + key (no bare keys, Shift-only keys, or OS copy/paste/undo chords)';
    return;
  }
  shortcutError.value = '';
  draftShortcut.value = combo;
  stopShortcutRecord();
}

function startShortcutRecord() {
  if (recordingShortcut.value) return;
  shortcutError.value = '';
  recordingShortcut.value = true;
  window.addEventListener('keydown', onRecordShortcutKeydown, true);
}

function stopShortcutRecord() {
  if (!recordingShortcut.value) return;
  recordingShortcut.value = false;
  window.removeEventListener('keydown', onRecordShortcutKeydown, true);
}

function clearDraftShortcut() {
  draftShortcut.value = '';
  shortcutError.value = '';
}

/** #857 — insert an unpinned snippet at the top of the unpinned block. */
function insertUnpinned(items: SnippetItem[], item: SnippetItem): SnippetItem[] {
  const at = items.findIndex((s) => !s.pinned);
  const next = items.slice();
  next.splice(at < 0 ? next.length : at, 0, item);
  return next;
}

function togglePin(item: SnippetItem) {
  snippets.value = item.pinned
    ? unpinSnippet(snippets.value, item.id)
    : pinSnippet(snippets.value, item.id);
  saveSnippets(snippets.value);
}

function openCreate() {
  editingId.value = null;
  draftName.value = '';
  draftCategory.value = '';
  draftType.value = 'text';
  draftShortcut.value = '';
  shortcutError.value = '';
  stopShortcutRecord();
  draftContent.value = '';
  editorOpen.value = true;
}

function openEdit(item: SnippetItem) {
  editingId.value = item.id;
  draftName.value = item.name;
  draftCategory.value = item.category || '';
  draftType.value = snippetTypeOf(item);
  draftShortcut.value = normalizeSnippetShortcut(item.shortcut);
  shortcutError.value = '';
  stopShortcutRecord();
  draftContent.value = item.content;
  editorOpen.value = true;
}

function duplicateSnippet(item: SnippetItem) {
  const { pinned: _pinned, pinnedAt: _pinnedAt, shortcut: _shortcut, ...rest } = item;
  const copy: SnippetItem = {
    ...rest,
    id: `snip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: `${item.name} (Copy)`,
    updatedAt: Date.now(),
  };
  snippets.value = insertUnpinned(snippets.value, copy);
  saveSnippets(snippets.value);
}

function saveDraft() {
  const name = draftName.value.trim();
  if (!name || !draftContent.value) return;
  stopShortcutRecord();
  const nextType = draftType.value === 'script' ? ('script' as const) : undefined;
  const nextShortcut = normalizeSnippetShortcut(draftShortcut.value) || undefined;
  if (editingId.value) {
    snippets.value = snippets.value.map((s) => {
      if (s.id === editingId.value) {
        const { type: _oldType, shortcut: _oldShortcut, ...rest } = s;
        return {
          ...rest,
          ...(nextType ? { type: nextType } : {}),
          ...(nextShortcut ? { shortcut: nextShortcut } : {}),
          name,
          category: draftCategory.value.trim() || undefined,
          content: draftContent.value,
          updatedAt: Date.now(),
        };
      }
      // Clear duplicate shortcut on any other snippet so bindings remain unique.
      if (nextShortcut && normalizeSnippetShortcut(s.shortcut) === nextShortcut) {
        const { shortcut: _dup, ...rest } = s;
        return rest;
      }
      return s;
    });
  } else {
    const created: SnippetItem = {
      id: `snip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      category: draftCategory.value.trim() || undefined,
      ...(nextType ? { type: nextType } : {}),
      ...(nextShortcut ? { shortcut: nextShortcut } : {}),
      content: draftContent.value,
      updatedAt: Date.now(),
    };
    const cleaned = nextShortcut
      ? snippets.value.map((s) => {
          if (normalizeSnippetShortcut(s.shortcut) === nextShortcut) {
            const { shortcut: _dup, ...rest } = s;
            return rest;
          }
          return s;
        })
      : snippets.value;
    snippets.value = insertUnpinned(cleaned, created);
  }
  saveSnippets(snippets.value);
  editorOpen.value = false;
}

async function removeSnippet(item: SnippetItem) {
  // #746 — confirm before deleting a snippet so accidental clicks cannot lose data.
  const msg = t('snippets.confirmDelete', { name: item.name });
  let approved = false;
  try {
    approved = await tauriConfirm(msg, {
      title: t('snippets.delete'),
      kind: 'warning',
    });
  } catch {
    approved = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(msg)
      : true;
  }
  if (!approved) return;
  snippets.value = snippets.value.filter((s) => s.id !== item.id);
  saveSnippets(snippets.value);
}

function appendVarToken(token: string) {
  if (codeEditorView) {
    const sel = codeEditorView.state.selection.main;
    codeEditorView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: token },
      selection: { anchor: sel.from + token.length },
    });
    codeEditorView.focus();
  } else {
    draftContent.value += token;
  }
}

function openCtxMenuAt(rawX: number, rawY: number, item: SnippetItem | null) {
  window.dispatchEvent(new CustomEvent('solomd:close-menus', { detail: { except: 'snippets-ctx' } }));
  const est = clampContextMenuPosition(rawX, rawY, 175, item ? 290 : 120, window.innerWidth, window.innerHeight);
  ctxMenu.value = { x: est.x, y: est.y, item };
  void nextTick(() => {
    const el = ctxMenuEl.value;
    if (!el || !ctxMenu.value) return;
    const r = el.getBoundingClientRect();
    const clamped = clampContextMenuPosition(rawX, rawY, r.width, r.height, window.innerWidth, window.innerHeight);
    ctxMenu.value = { ...ctxMenu.value, x: clamped.x, y: clamped.y };
  });
}

function openCtx(e: MouseEvent, item: SnippetItem) {
  openCtxMenuAt(e.clientX, e.clientY, item);
}

function openBlankCtx(e: MouseEvent) {
  openCtxMenuAt(e.clientX, e.clientY, null);
}

function closeCtx() {
  ctxMenu.value = null;
}

function onGlobalPointerDown(e: MouseEvent) {
  if (!ctxMenu.value) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.snippets-panel__ctx')) return;
  ctxMenu.value = null;
}

function onGlobalCloseMenus(e: Event) {
  const except = (e as CustomEvent<{ except?: string }>).detail?.except;
  if (except !== 'snippets-ctx') ctxMenu.value = null;
}

function onCtxMenuKeydown(e: KeyboardEvent) {
  if (recordingShortcut.value) return;
  if (e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') {
    if (ctxMenu.value) {
      e.preventDefault();
      e.stopPropagation();
      ctxMenu.value = null;
      return;
    }
    if (editorOpen.value) {
      e.preventDefault();
      e.stopPropagation();
      editorOpen.value = false;
      return;
    }
  }
  if (!ctxMenu.value) return;
  let key = '';
  if (e.key && /^[a-zA-Z]$/.test(e.key)) {
    key = e.key.toUpperCase();
  } else if (e.code && /^Key[A-Z]$/.test(e.code)) {
    key = e.code.slice(3);
  }
  if (!key) return;
  const btn = ctxMenuEl.value?.querySelector<HTMLButtonElement>(
    `button[data-accesskey="${key}"]:not(:disabled)`,
  );
  if (btn) {
    e.preventDefault();
    e.stopPropagation();
    btn.click();
  }
}

async function exportScriptApiDocs() {
  const md = buildSnippetScriptApiMarkdown(settings.language || 'zh');
  const defaultName = settings.language === 'zh'
    ? 'SoloMD-脚本片段API参考手册.md'
    : 'SoloMD-Script-API-Reference.md';
  let targetPath: string | null = null;
  try {
    targetPath = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
  } catch {
    // Non-Tauri browser preview fallback
    try {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = defaultName;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toasts.error(String(err));
    }
    return;
  }
  if (!targetPath) return;
  try {
    await invoke('write_file', { path: targetPath, content: md, encoding: 'UTF-8' });
    const savedName = targetPath.split(/[\\/]/).pop() || defaultName;
    toasts.success(
      settings.language === 'zh'
        ? `已导出脚本 API 文档：${savedName}`
        : `Exported Script API docs: ${savedName}`,
    );
  } catch (e) {
    toasts.error(String(e));
  }
}

async function exportSnippetsJson() {
  const json = serializeSnippetsJson(snippets.value);
  try {
    const targetPath = await saveDialog({
      defaultPath: 'solomd-snippets.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!targetPath) return;
    await invoke('write_file', { path: targetPath, content: json, encoding: 'UTF-8' });
    toasts.success(t('snippets.exportSuccess', { count: snippets.value.length }));
  } catch (e) {
    toasts.error(t('snippets.exportFailed', { error: String(e) }));
  }
}

async function importSnippetsJson() {
  try {
    const selected = await openDialog({
      multiple: false,
      directory: false,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    const filePath = Array.isArray(selected) ? selected[0] : selected;
    if (!filePath) return;
    const rawRes = await invoke<string | { content?: string }>('read_file', { path: filePath });
    const raw = typeof rawRes === 'string' ? rawRes : (rawRes?.content ?? '');
    const imported = parseImportedSnippetsJson(raw);
    if (!imported) {
      toasts.error(t('snippets.importInvalid'));
      return;
    }
    const merged = mergeImportedSnippets(snippets.value, imported, 'merge');
    if (merged.added === 0 && merged.updated === 0) {
      toasts.info(t('snippets.importNoChanges'));
      return;
    }
    snippets.value = sortSnippets(merged.items);
    saveSnippets(snippets.value);
    toasts.success(t('snippets.importSuccess', { added: merged.added, updated: merged.updated }));
  } catch (e) {
    toasts.error(t('snippets.importFailed', { error: String(e) }));
  }
}

async function revealSnippetsConfig() {
  if (!snippetsFilePath.value) return;
  try {
    await revealInFileManager(snippetsFilePath.value);
  } catch {
    /* ignore */
  }
}

function onSnippetsUpdatedExternal() {
  snippets.value = loadSnippets();
}

onMounted(() => {
  // #812 — Ensure `${uuid}` snippet variable uses the same backend Device ID as sync logs.
  void useCloudSyncStore().ensureDeviceId().catch(() => {});
  // Sync with `<app_config_dir>/snippets.json` so copying snippets.json across machines works automatically.
  void syncSnippetsWithDisk(snippets.value)
    .then((res) => {
      snippetsFilePath.value = res.filePath;
      if (res.loadedFromDisk) {
        snippets.value = res.items;
      }
    })
    .catch(() => {});
  window.addEventListener(SNIPPETS_UPDATED_EVENT, onSnippetsUpdatedExternal);
  window.addEventListener('mousedown', onGlobalPointerDown, true);
  window.addEventListener('contextmenu', onGlobalPointerDown, true);
  window.addEventListener('keydown', onCtxMenuKeydown, true);
  window.addEventListener('click', closeCtx);
  window.addEventListener('solomd:close-menus', onGlobalCloseMenus);
});

onBeforeUnmount(() => {
  stopShortcutRecord();
  stopModalInteract();
  destroySnippetCodeEditor();
  window.removeEventListener(SNIPPETS_UPDATED_EVENT, onSnippetsUpdatedExternal);
  window.removeEventListener('mousedown', onGlobalPointerDown, true);
  window.removeEventListener('contextmenu', onGlobalPointerDown, true);
  window.removeEventListener('keydown', onCtxMenuKeydown, true);
  window.removeEventListener('click', closeCtx);
  window.removeEventListener('solomd:close-menus', onGlobalCloseMenus);
});
</script>

<style scoped>
.snippets-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  font-size: 13px;
}
.snippets-panel__toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 6px;
  border-bottom: 1px solid var(--border);
}
.snippets-panel__input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-size: 12px;
}
.snippets-panel__new-btn {
  flex-shrink: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--fg);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.snippets-panel__new-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.snippets-panel__list {
  flex: 1;
  overflow-y: auto;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.snippets-panel__item {
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 6px 9px;
  background: var(--bg);
  cursor: pointer;
  transition: border-color 0.15s ease;
}
.snippets-panel__item:hover {
  border-color: var(--accent);
}
.snippets-panel__item.is-pinned {
  background: color-mix(in srgb, var(--accent) 7%, var(--bg));
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
}
.snippets-panel__item.is-script {
  background: color-mix(in srgb, #0d9488 9%, var(--bg));
  border-color: color-mix(in srgb, #0d9488 38%, var(--border));
}
.snippets-panel__item.is-script:hover {
  border-color: #0d9488;
}
.snippets-panel__item-script {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 99px;
  background: color-mix(in srgb, #0d9488 16%, transparent);
  color: #0f766e;
  flex-shrink: 0;
}
:root[data-theme='dark'] .snippets-panel__item-script {
  color: #5eead4;
}
.snippets-panel__item-pin {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 99px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
  flex-shrink: 0;
}
.snippets-panel__item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 2px;
}
.snippets-panel__item-name {
  font-weight: 600;
  color: var(--fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.snippets-panel__item-cat {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--bg-soft);
  color: var(--fg-muted);
  flex-shrink: 0;
}
.snippets-panel__item-preview {
  margin: 0;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.snippets-panel__ctx-sep {
  height: 1px;
  margin: 3px 4px;
  background: var(--border);
}
.snippets-panel__empty {
  text-align: center;
  padding: 24px 12px;
  color: var(--fg-muted);
}
.snippets-panel__ctx {
  position: fixed;
  z-index: 2000;
  background: var(--bg-elevated, var(--bg));
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 4px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  min-width: 120px;
}
.snippets-panel__ctx button {
  text-align: left;
  border: none;
  background: transparent;
  color: var(--fg);
  padding: 6px 10px;
  border-radius: 5px;
  cursor: pointer;
  font-size: 12px;
}
.snippets-panel__ctx button:hover,
.snippets-panel__ctx button:focus-visible {
  background: var(--bg-hover);
  color: var(--accent);
  outline: none;
}
.snippets-panel__ctx button.danger:hover {
  color: var(--danger, #e53935);
}
.snippets-panel__ctx button.danger {
  color: var(--danger, #e53935);
}
.snippets-panel__ctx .ctx-acc {
  margin-left: 2px;
  opacity: 0.85;
}
.snippets-panel__ctx .ctx-acc u {
  text-underline-offset: 2px;
}
.snippets-panel__modal-mask {
  position: fixed;
  inset: 0;
  z-index: 2100;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
}
.snippets-panel__modal {
  position: relative;
  min-width: min(460px, calc(100vw - 24px));
  min-height: min(420px, calc(100vh - 24px));
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
}
.snippets-panel__modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  cursor: grab;
  user-select: none;
}
.snippets-panel__modal-head:active {
  cursor: grabbing;
}
.snippets-panel__modal-head h4 {
  margin: 0;
  font-size: 14px;
}
.snippets-panel__close {
  border: none;
  background: transparent;
  color: var(--fg-muted);
  font-size: 18px;
  cursor: pointer;
}
.snippets-panel__modal-body {
  flex: 1;
  min-height: 0;
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  container-type: inline-size;
}
/* #1002 — compact 2-column layout for snippet metadata controls */
.snippets-panel__meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
  align-items: end;
}
@container (max-width: 520px) {
  .snippets-panel__meta-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.snippets-panel__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  font-size: 12px;
}
.snippets-panel__field > span {
  line-height: 1.35;
}
.snippets-panel__field--code {
  flex: 1;
  min-height: 180px;
}
.snippets-panel__code-editor {
  flex: 1;
  min-height: 160px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
  color: var(--fg);
  overflow: hidden;
}
.snippets-panel__code-editor.is-script {
  background: color-mix(in srgb, #0d9488 5%, var(--bg-soft));
  border-color: color-mix(in srgb, #0d9488 35%, var(--border));
}
.snippets-panel__resize-e {
  position: absolute;
  top: 40px;
  right: 0;
  bottom: 14px;
  width: 6px;
  cursor: ew-resize;
}
.snippets-panel__resize-s {
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 0;
  height: 6px;
  cursor: ns-resize;
}
.snippets-panel__resize-se {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
}
.snippets-panel__resize-se::after {
  content: '';
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 7px;
  height: 7px;
  border-right: 2px solid var(--fg-muted);
  border-bottom: 2px solid var(--fg-muted);
  opacity: 0.5;
}
.snippets-panel__field input,
.snippets-panel__field textarea {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 7px 9px;
  background: var(--bg-soft);
  color: var(--fg);
  font-size: 12px;
  font-family: inherit;
}
.snippets-panel__field input {
  height: 30px;
  box-sizing: border-box;
  padding: 0 9px;
}
.snippets-panel__field textarea {
  font-family: var(--font-mono, monospace);
  resize: vertical;
}
.snippets-panel__field textarea.is-script {
  background: color-mix(in srgb, #0d9488 6%, var(--bg-soft));
  border-color: color-mix(in srgb, #0d9488 35%, var(--border));
}
.snippets-panel__type-toggle {
  display: flex;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-soft);
  width: fit-content;
}
.snippets-panel__type-btn {
  border: none;
  background: transparent;
  color: var(--fg-muted);
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 5px;
  cursor: pointer;
}
.snippets-panel__type-btn.is-active {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.snippets-panel__script-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.snippets-panel__docs {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
  padding: 6px 8px;
  font-size: 12px;
}
.snippets-panel__docs summary {
  cursor: pointer;
  color: var(--fg);
  user-select: none;
}
.snippets-panel__docs-body {
  margin: 8px 0 0;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11px;
  line-height: 1.5;
  color: var(--fg-muted);
  font-family: var(--font-mono, monospace);
}
.snippets-panel__vars-label {
  font-size: 11px;
  color: var(--fg-muted);
  margin-bottom: 6px;
}
.snippets-panel__var-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.snippets-panel__var-chip {
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--fg);
  cursor: pointer;
}
.snippets-panel__var-chip:hover {
  border-color: var(--accent);
}
.snippets-panel__modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--border);
}
.btn-secondary,
.btn-primary {
  padding: 6px 14px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}
.btn-secondary {
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--fg);
}
.btn-primary {
  border: none;
  background: var(--accent);
  color: #fff;
}
.btn-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.snippets-panel__item-kbd {
  flex: 0 0 auto;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--fill-1, rgba(127, 127, 127, 0.1));
  color: var(--text-2, var(--text-muted));
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  line-height: 1.35;
  white-space: nowrap;
}
.snippets-panel__shortcut-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.snippets-panel__shortcut-rec {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  text-align: start;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.snippets-panel__shortcut-rec:hover {
  border-color: var(--accent);
}
.snippets-panel__shortcut-rec.is-recording {
  border-color: var(--accent);
  background: var(--accent-soft, rgba(224, 123, 57, 0.12));
  color: var(--accent-text, var(--accent));
  box-shadow: var(--ring);
}
.snippets-panel__shortcut-clear {
  flex: 0 0 auto;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elev, var(--bg));
  color: var(--text-2, var(--text));
  font-size: 12px;
  cursor: pointer;
}
.snippets-panel__shortcut-clear:hover {
  background: var(--fill-1);
  color: var(--text);
}
.snippets-panel__shortcut-warn {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--danger, #d64545);
}
</style>
