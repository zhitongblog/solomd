/**
 * #986 — Shared snippet executor used by both `SnippetsPanel.vue` and global
 * keyboard shortcuts (`useShortcuts.ts`), so bound text & script snippet chords
 * work seamlessly even while the Snippets right-sidebar panel is closed.
 */
import { ref } from 'vue';
import { useSettingsStore } from '../stores/settings';
import { useCloudSyncStore } from '../stores/cloudSync';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useToastsStore } from '../stores/toasts';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useWorkspaceStore } from '../stores/workspace';
import { getOsVersionString, getSoloMdVersion } from '../lib/app-env';
import { useI18n } from '../i18n';
import {
  expandSnippet,
  extractFirstH1Title,
  loadSnippets,
  promoteSnippetOnUse,
  saveSnippets,
  snippetTypeOf,
  toInsertMarkdownPayload,
  type SnippetItem,
} from '../lib/snippets';
import {
  basenameOfPath,
  buildSnippetScriptContext,
  createSnippetRuntime,
  type SnippetScriptHost,
} from '../lib/snippet-script';
import { createDomSnippetHost } from '../lib/snippet-host';

// Module-level running lock so panel clicks & shortcut triggers cannot overlap scripts.
const runningScriptId = ref<string | null>(null);

export function useSnippetRunner() {
  const settings = useSettingsStore();
  const tabs = useTabsStore();
  const tiles = useTilesStore();
  const toasts = useToastsStore();
  const wsIndex = useWorkspaceIndexStore();
  const workspace = useWorkspaceStore();
  const { t } = useI18n();

  function resolvePrevNextBasenames(
    activePath: string | undefined,
    keepExt = false,
  ): { prev: string; next: string } {
    if (!activePath) return { prev: '', next: '' };
    const norm = (p: string) => p.replace(/\\/g, '/');
    const cur = norm(activePath);
    const parent = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '';
    const siblings = wsIndex.entries
      .filter((e) => {
        const ep = norm(e.path);
        const eParent = ep.includes('/') ? ep.slice(0, ep.lastIndexOf('/')) : '';
        return eParent === parent;
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const idx = siblings.findIndex((e) => norm(e.path) === cur);
    if (idx < 0) return { prev: '', next: '' };
    const stripExt = (n: string) => (keepExt ? n : n.replace(/\.[^.]+$/, ''));
    return {
      prev: idx > 0 ? stripExt(siblings[idx - 1].name) : '',
      next: idx + 1 < siblings.length ? stripExt(siblings[idx + 1].name) : '',
    };
  }

  function callEditorFromScript(method: string, args?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      let timer = 0;
      function cleanup() {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener('solomd:script-editor-response', onResponse);
      }
      function onResponse(ev: Event) {
        const detail = ((ev as CustomEvent).detail ?? {}) as {
          id?: string;
          ok?: boolean;
          result?: unknown;
          error?: string;
        };
        if (detail.id !== id) return;
        cleanup();
        if (detail.ok) resolve(detail.result);
        else reject(new Error(String(detail.error || 'Editor call failed')));
      }
      window.addEventListener('solomd:script-editor-response', onResponse);
      timer = window.setTimeout(() => {
        cleanup();
        reject(new Error('Editor did not respond'));
      }, 800);
      window.dispatchEvent(
        new CustomEvent('solomd:script-editor-call', {
          detail: { id, paneId: tiles.focusedPaneId, method, args },
        }),
      );
    });
  }

  function scriptVaultName(): string {
    const folder = workspace.currentFolder || '';
    if (!folder) return '';
    if (folder.startsWith('saf:')) {
      return workspace.safName || workspace.safVaults?.[folder]?.name || '';
    }
    return basenameOfPath(folder);
  }

  function scriptLanguageOf(fileName: string): string {
    const dot = fileName.lastIndexOf('.');
    if (dot < 0) return 'markdown';
    const ext = fileName.slice(dot + 1).toLowerCase();
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown';
    return ext || 'markdown';
  }

  async function resolveCurrentSelection(explicitSelection?: string): Promise<string> {
    if (explicitSelection) return explicitSelection;
    try {
      const state = (await callEditorFromScript('getState')) as {
        selection?: { text?: string };
      } | null;
      if (state?.selection?.text) return state.selection.text;
    } catch {
      /* fallback below */
    }
    return typeof window !== 'undefined' ? (window.getSelection()?.toString() ?? '') : '';
  }

  async function runScriptSnippet(item: SnippetItem, explicitSelection?: string): Promise<void> {
    if (runningScriptId.value) {
      toasts.info(t('snippets.scriptBusy'));
      return;
    }
    runningScriptId.value = item.id;
    let completed = false;
    try {
      const active = tabs.activeTab;
      const fileName = active?.fileName || basenameOfPath(active?.filePath || '');
      const { prev, next } = resolvePrevNextBasenames(active?.filePath, true);
      const selection = await resolveCurrentSelection(explicitSelection);
      let deviceId = (settings.deviceId || '').trim();
      if (!deviceId) {
        try {
          deviceId = (await useCloudSyncStore().ensureDeviceId()) || '';
        } catch {
          deviceId = '';
        }
      }
      let version = '';
      let os = '';
      try {
        version = await getSoloMdVersion();
      } catch {
        version = '';
      }
      try {
        os = await getOsVersionString();
      } catch {
        os = '';
      }
      const ctx = buildSnippetScriptContext({
        version,
        os,
        fileName,
        path: active?.filePath || '',
        title: active ? extractFirstH1Title(active.content) : '',
        prevFile: prev,
        nextFile: next,
        deviceId,
        vaultName: scriptVaultName(),
        selection,
        language: scriptLanguageOf(fileName),
      });
      const zh = settings.language === 'zh';
      const baseHost = createDomSnippetHost({
        zh,
        notify: (message, type, duration) => {
          if (type === 'success') toasts.success(message, duration ?? 2200);
          else if (type === 'warning') toasts.warning(message, duration ?? 3500);
          else if (type === 'error') toasts.error(message, duration ?? 5000);
          else toasts.info(message, duration ?? 2800);
        },
      });
      const host: SnippetScriptHost = {
        ...baseHost,
        callEditor: callEditorFromScript,
        runCommand: (id) => {
          window.dispatchEvent(new CustomEvent('solomd:menu-action', { detail: id }));
        },
      };
      const runtime = createSnippetRuntime(host, ctx);
      try {
        await runtime.run(item.content);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toasts.error(t('snippets.scriptError', { name: item.name, error: message }));
        host.log('error', `[${item.name}] ${message}`, false);
      }
      completed = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toasts.error(t('snippets.scriptError', { name: item.name, error: message }));
    } finally {
      runningScriptId.value = null;
    }
    if (completed) {
      const promoted = promoteSnippetOnUse(loadSnippets(), item.id);
      saveSnippets(promoted);
    }
  }

  async function insertSnippet(item: SnippetItem, explicitSelection?: string): Promise<void> {
    const active = tabs.activeTab;
    const snapTabId = active?.id;
    const snapPaneId = tiles.focusedPaneId;
    const fileName = active?.fileName || '';
    const filebase = fileName.replace(/\.[^.]+$/, '');
    const title = active ? extractFirstH1Title(active.content) : '';
    const { prev, next } = resolvePrevNextBasenames(active?.filePath);
    const sel =
      explicitSelection ||
      (item.content.includes('%%') || item.content.includes('${sel}')
        ? await resolveCurrentSelection()
        : '');

    const version = item.content.includes('${version}') ? await getSoloMdVersion().catch(() => '') : '';
    const winver = item.content.includes('${winver}') ? await getOsVersionString().catch(() => '') : '';
    // Re-check live tab after awaits so slow IPC never inserts stale data into a switched tab.
    if (snapTabId && tabs.activeTab?.id !== snapTabId) return;
    const expanded = expandSnippet(item.content, {
      selection: sel,
      filebase,
      title,
      filebaseprev: prev,
      filebasenext: next,
      uuid: settings.deviceId,
      version,
      winver,
    });
    const payload = toInsertMarkdownPayload(expanded);
    window.dispatchEvent(
      new CustomEvent('solomd:insert-markdown', {
        detail: { snippet: payload, paneId: snapPaneId },
      }),
    );

    const promoted = promoteSnippetOnUse(loadSnippets(), item.id);
    saveSnippets(promoted);
  }

  function executeSnippet(item: SnippetItem, explicitSelection?: string): Promise<void> {
    if (snippetTypeOf(item) === 'script') {
      return runScriptSnippet(item, explicitSelection);
    }
    return insertSnippet(item, explicitSelection);
  }

  return {
    runningScriptId,
    insertSnippet,
    runScriptSnippet,
    executeSnippet,
  };
}
