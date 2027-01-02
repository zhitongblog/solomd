<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { writeText as writeClipboardTextPlugin } from '@tauri-apps/plugin-clipboard-manager';
import { openUrl } from '@tauri-apps/plugin-opener';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { providerById } from '../lib/ai-providers';
import { useTabsStore } from '../stores/tabs';
import { useWorkspaceStore } from '../stores/workspace';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';
import {
  getUnzooStatus,
  launchUnzooBrowser,
  listInstalledPluginsV2,
  type InstalledPluginV2Info,
  type PluginPublisherSpec,
  type UnzooStatus,
} from '../lib/plugin-v2';
import {
  validatePublisherConfig,
  type ConfigValidationIssue,
} from '../lib/publish-diagnostics';
import {
  executePublish,
  extractLocalImageRefs,
  extractNotePublishMeta,
  extractSummarySource,
  normalizeAiSummary,
  preparePublishPayload,
  recordPublishInFrontmatter,
  type PublishResult,
} from '../lib/publish-pipeline';

interface PublisherOption {
  key: string;
  plugin: InstalledPluginV2Info;
  publisher: PluginPublisherSpec;
}

interface BatchPlatformState {
  key: string;
  name: string;
  transport: PluginPublisherSpec['transport'];
  status: 'queued' | 'running' | 'success' | 'failed';
  percent: number;
  message: string;
  result?: PublishResult;
}

const SELECTED_KEYS_STORAGE = 'solomd.publishSelectedKeys.v1';

function readRememberedKeys(): string[] {
  try {
    const raw = window.localStorage.getItem(SELECTED_KEYS_STORAGE);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function saveRememberedKeys(keys: string[]) {
  try {
    window.localStorage.setItem(SELECTED_KEYS_STORAGE, JSON.stringify(keys));
  } catch {
    /* ignore */
  }
}

const open = defineModel<boolean>({ required: true });
const dialogEl = ref<HTMLElement | null>(null);
const tabs = useTabsStore();
const workspace = useWorkspaceStore();
const settings = useSettingsStore();
const toasts = useToastsStore();
const { t } = useI18n();

const isZh = computed(() => (settings.language || '').startsWith('zh'));

const loading = ref(false);
const publishing = ref(false);
const loginWaitBanner = ref<{ platform: string; message?: string } | null>(null);
let unlistenLoginState: UnlistenFn | null = null;
const launchingUnzoo = ref(false);
const plugins = ref<InstalledPluginV2Info[]>([]);
const unzoo = ref<UnzooStatus | null>(null);
const selectedKeys = ref<string[]>([]);
const selectedProfilePath = ref('');

let launchRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let publishAbort: AbortController | null = null;
let refreshSeq = 0;
let unmounted = false;

const isAppStoreRestricted = computed(
  () => IS_APP_STORE_BUILD || Boolean(unzoo.value?.appStoreRestricted),
);
const canLaunchUnzoo = computed(
  () => !isAppStoreRestricted.value && Boolean(unzoo.value) && !unzoo.value!.connected && Boolean(unzoo.value!.installedPath),
);
const canShowUnzooDownload = computed(
  () => !isAppStoreRestricted.value && Boolean(unzoo.value) && !unzoo.value!.connected && !unzoo.value!.installedPath,
);

const title = ref('');
const summary = ref('');
const summarizing = ref(false);
const aiSummaryAvailable = computed(() => !IS_APP_STORE_BUILD && settings.aiEnabled);
const tagsInput = ref('');
const publishMode = ref<'draft' | 'publish'>('draft');
const writeBackFrontmatter = ref(true);

const progressPercent = ref(0);
const progressMessage = ref('');
const publishResult = ref<PublishResult | null>(null);
const batchStates = ref<BatchPlatformState[]>([]);
const errorMsg = ref('');

const publisherOptions = computed<PublisherOption[]>(() => {
  const out: PublisherOption[] = [];
  for (const plugin of plugins.value) {
    const pubs = plugin.manifest.publishers ?? [];
    for (const publisher of pubs) {
      out.push({
        key: `${plugin.manifest.id}::${publisher.id}`,
        plugin,
        publisher,
      });
    }
  }
  return out;
});

function configIssuesFor(opt: PublisherOption): ConfigValidationIssue[] {
  return validatePublisherConfig(opt.plugin, { locale: settings.language }).issues;
}

const selectedOptions = computed<PublisherOption[]>(() =>
  publisherOptions.value.filter((o) => selectedKeys.value.includes(o.key)),
);

const activeOption = computed<PublisherOption | null>(() => {
  if (selectedOptions.value.length > 0) return selectedOptions.value[0];
  return publisherOptions.value[0] ?? null;
});

const readyOptions = computed<PublisherOption[]>(() =>
  publisherOptions.value.filter((o) => configIssuesFor(o).length === 0),
);

const needsUnzoo = computed(() =>
  selectedOptions.value.some(
    (o) => o.publisher.transport === 'unzoo-plugin' || o.publisher.transport === 'unzoo-flow',
  ),
);

function togglePlatformKey(key: string) {
  if (publishing.value) return;
  const set = new Set(selectedKeys.value);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  selectedKeys.value = [...set];
  saveRememberedKeys(selectedKeys.value);
  publishResult.value = null;
  batchStates.value = [];
  errorMsg.value = '';
}

function selectAllReady() {
  if (publishing.value) return;
  const targets = readyOptions.value.length > 0 ? readyOptions.value : publisherOptions.value;
  selectedKeys.value = targets.map((o) => o.key);
  saveRememberedKeys(selectedKeys.value);
  publishResult.value = null;
  batchStates.value = [];
  errorMsg.value = '';
}

const activeTab = computed(() => tabs.activeTab);
const detectedAssets = computed(() => {
  const tab = activeTab.value;
  if (!tab) return [];
  const meta = extractNotePublishMeta(tab.content || '', tab.fileName);
  return extractLocalImageRefs(
    meta.bodyWithoutFrontmatter,
    tab.filePath,
    workspace.currentFolder,
  );
});

function existingPostIdFromMeta(
  existingPostIds: Record<string, string>,
  pubId: string,
): string | undefined {
  if (!pubId) return undefined;
  const slug = pubId.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  return existingPostIds[slug];
}

const existingPostEntries = computed(() => {
  const tab = activeTab.value;
  if (!tab) return [];
  const meta = extractNotePublishMeta(tab.content || '', tab.fileName);
  return selectedOptions.value
    .map((opt) => ({
      name: opt.publisher.name,
      postId: existingPostIdFromMeta(meta.existingPostIds, opt.publisher.id),
    }))
    .filter((x): x is { name: string; postId: string } => Boolean(x.postId));
});

const existingPostId = computed(() =>
  selectedOptions.value.length === 1 ? existingPostEntries.value[0]?.postId : undefined,
);

const configIssuesByPlatform = computed(() =>
  selectedOptions.value
    .map((opt) => ({ opt, issues: configIssuesFor(opt) }))
    .filter((x) => x.issues.length > 0),
);

async function copyTextReliable(text: string): Promise<void> {
  try {
    await writeClipboardTextPlugin(text);
    return;
  } catch {
    /* fall back to Web Clipboard API */
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error(isZh.value ? '当前环境无法写入剪贴板' : 'Clipboard write unavailable');
}

async function copyDiagnosticLog(report?: string) {
  if (!report) return;
  try {
    await copyTextReliable(report);
    toasts.success(t('publish.logCopiedToast'));
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

/**
 * #1013 — Ask the configured AI provider for a concise publish summary.
 * Resolves to '' when AI is unavailable, the request fails, or it times out;
 * callers keep the existing truncated summary in that case.
 */
const SUMMARY_SYSTEM_PROMPT =
  'You write concise publish summaries for blog/social posts. Reply with only a single short paragraph in the article language for the post summary — no title, no quotes, no markdown fences, no preamble.';

async function generateSummaryFromAi(text: string): Promise<string> {
  const excerpt = extractSummarySource(text);
  if (!excerpt) return '';
  const activeProf = settings.aiActiveProfileId
    ? settings.aiSavedProfiles.find((p) => p.id === settings.aiActiveProfileId) || null
    : null;
  const cfg = providerById(settings.aiProvider || '');
  const requestId = `publish-summary-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const model = activeProf?.model || settings.aiModel || cfg?.defaultModel || '';
  const baseUrl =
    activeProf?.baseUrl ||
    settings.aiBaseUrl ||
    settings.aiBaseUrls?.[settings.aiProvider] ||
    cfg?.defaultBaseUrl ||
    null;
  return new Promise<string>((resolve) => {
    let settled = false;
    let unlistenDone: (() => void) | null = null;
    let unlistenErr: (() => void) | null = null;
    const finish = (summaryText: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (unlistenDone) unlistenDone();
      if (unlistenErr) unlistenErr();
      resolve(summaryText);
    };
    const timer = setTimeout(() => finish(''), 30000);
    void (async () => {
      try {
        unlistenDone = await listen<{ request_id: string; full_text: string }>(
          'solomd://ai-done',
          (ev) => {
            if (ev.payload?.request_id !== requestId) return;
            finish(normalizeAiSummary(ev.payload.full_text || ''));
          },
        );
        unlistenErr = await listen<{ request_id: string }>('solomd://ai-error', (ev) => {
          if (ev.payload?.request_id !== requestId) return;
          finish('');
        });
        await invoke('ai_rewrite', {
          request: {
            provider: settings.aiProvider,
            api_format: activeProf?.apiFormat || cfg?.apiFormat || 'openai',
            model,
            system: SUMMARY_SYSTEM_PROMPT,
            user: 'Write a concise summary (about 1-2 sentences, under 140 characters) for the following article:',
            selection: excerpt,
            base_url: baseUrl,
            request_id: requestId,
            key_slot: activeProf?.keySlot || null,
            thinking_effort: settings.aiThinkingEffort,
          },
        });
      } catch {
        finish('');
      }
    })();
  });
}

async function generateSummary(manual = true): Promise<void> {
  if (summarizing.value || publishing.value) return;
  window.dispatchEvent(new CustomEvent('solomd:flush-content-sync'));
  const tab = tabs.activeTab;
  if (!tab) return;
  const before = summary.value;
  summarizing.value = true;
  try {
    const generated = await generateSummaryFromAi(tab.content || '');
    if (unmounted || !open.value) return;
    if (generated) {
      // manual: replace whatever is there; auto: keep user edits typed while waiting.
      if (manual || summary.value === before) summary.value = generated;
      if (manual) toasts.success(isZh.value ? '已生成摘要' : 'Summary generated');
    } else if (manual) {
      toasts.error(isZh.value ? 'AI 生成摘要失败' : 'Failed to generate summary');
    }
  } finally {
    summarizing.value = false;
  }
}

function hydrateFromActiveTab() {
  window.dispatchEvent(new CustomEvent('solomd:flush-content-sync'));
  const tab = tabs.activeTab;
  if (!tab) return;
  const meta = extractNotePublishMeta(tab.content || '', tab.fileName);
  title.value = meta.title;
  summary.value = meta.summary;
  tagsInput.value = meta.tags.join(', ');
  publishMode.value = 'draft';
  publishResult.value = null;
  batchStates.value = [];
  errorMsg.value = '';
  progressPercent.value = 0;
  progressMessage.value = '';
  // #1013 — Auto-summarize with AI when the note has no hand-written summary.
  if (aiSummaryAvailable.value && !meta.hasExplicitSummary) {
    void generateSummary(false);
  }
}

async function refreshState() {
  if (publishing.value) return;
  const seq = ++refreshSeq;
  loading.value = true;
  errorMsg.value = '';
  try {
    const [installed, uz] = await Promise.all([
      listInstalledPluginsV2(),
      getUnzooStatus().catch(() => null),
    ]);
    if (unmounted || !open.value || publishing.value || seq !== refreshSeq) return;
    plugins.value = installed;
    unzoo.value = uz;
    const validKeys = new Set(publisherOptions.value.map((o) => o.key));
    const currentValid = selectedKeys.value.filter((k) => validKeys.has(k));
    if (currentValid.length > 0) {
      selectedKeys.value = currentValid;
    } else {
      const remembered = readRememberedKeys().filter((k) => validKeys.has(k));
      if (remembered.length > 0) {
        selectedKeys.value = remembered;
      } else if (publisherOptions.value.length > 0) {
        selectedKeys.value = [publisherOptions.value[0].key];
      }
    }
    if (!selectedProfilePath.value && uz?.profiles?.length) {
      selectedProfilePath.value = uz.profiles[0].path || '';
    }
  } catch (err) {
    if (unmounted || !open.value || seq !== refreshSeq) return;
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (!unmounted && seq === refreshSeq) loading.value = false;
  }
}

async function handleLaunchUnzoo() {
  launchingUnzoo.value = true;
  errorMsg.value = '';
  try {
    await launchUnzooBrowser();
    toasts.info(isZh.value ? '正在启动 Unzoo Browser，请稍候…' : 'Launching Unzoo Browser…');
    if (launchRefreshTimer !== null) clearTimeout(launchRefreshTimer);
    launchRefreshTimer = setTimeout(() => {
      launchRefreshTimer = null;
      if (open.value && !publishing.value) void refreshState();
    }, 3000);
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    launchingUnzoo.value = false;
  }
}

const UNZOO_DOWNLOAD_URL = 'https://unzoo.ai/download?from=solomd';

function openPluginSettings() {
  open.value = false;
  window.dispatchEvent(new CustomEvent('solomd:open-settings', { detail: { section: 'plugins' } }));
}

async function openExternalLink(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    toasts.error(isZh.value ? '链接格式无效' : 'Invalid URL');
    return;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    toasts.error(isZh.value ? '已拦截非 HTTP(S) 链接' : 'Blocked non-HTTP(S) URL');
    return;
  }
  try {
    await openUrl(parsed.toString());
  } catch (err) {
    toasts.error(
      isZh.value
        ? `无法打开外部链接：${err instanceof Error ? err.message : String(err)}`
        : `Failed to open external link: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function cancelPublish() {
  publishAbort?.abort();
}

async function copyFallbackForRow(key: string) {
  const opt = publisherOptions.value.find((o) => o.key === key);
  const tab = tabs.activeTab;
  if (!opt || !tab) return;
  try {
    window.dispatchEvent(new CustomEvent('solomd:flush-content-sync'));
    const tags = tagsInput.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const payload = preparePublishPayload({
      markdown: tab.content || '',
      docFilePath: tab.filePath,
      workspaceRoot: workspace.currentFolder,
      title: title.value,
      summary: summary.value,
      tags,
      publishMode: publishMode.value,
    });
    const textToCopy =
      opt.publisher.contentFormat === 'html'
        ? payload.html
        : opt.publisher.contentFormat === 'plainText'
          ? payload.plainText
          : payload.markdown;
    await copyTextReliable(textToCopy);
    toasts.success(
      isZh.value
        ? `已复制「${opt.publisher.name}」对应格式正文到剪贴板`
        : `Copied ${opt.publisher.name} formatted content to clipboard`,
    );
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function runForTargets(targets: PublisherOption[], opts?: { preserveBatch?: boolean }) {
  const tab = tabs.activeTab;
  if (targets.length === 0 || !tab || publishing.value) return;

  const unconfigured = targets
    .map((opt) => ({ opt, issues: configIssuesFor(opt) }))
    .filter((x) => x.issues.length > 0);
  if (unconfigured.length > 0) {
    errorMsg.value = `${t('publish.missingOrInvalidConfig')}: ${unconfigured
      .map((x) => `${x.opt.publisher.name} (${x.issues.map((i) => i.message).join('; ')})`)
      .join(' | ')}`;
    return;
  }

  // Flush any debounced editor content and snapshot all mutable inputs/tab state before any await.
  window.dispatchEvent(new CustomEvent('solomd:flush-content-sync'));
  const liveTabId = tab.id;
  const liveFilePath = tab.filePath;
  const liveContent = tab.content || '';
  const liveMeta = extractNotePublishMeta(liveContent, tab.fileName);
  const snapWorkspaceRoot = workspace.currentFolder;
  const snapTitle = title.value;
  const snapSummary = summary.value;
  const snapMode = publishMode.value;
  const snapProfilePath = selectedProfilePath.value || undefined;
  const snapWriteBack = writeBackFrontmatter.value;
  const snapUnzoo = unzoo.value;
  const tags = tagsInput.value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  publishing.value = true;
  publishAbort = new AbortController();
  const signal = publishAbort.signal;
  errorMsg.value = '';
  if (!opts?.preserveBatch) {
    publishResult.value = null;
  }
  progressPercent.value = 5;
  progressMessage.value = isZh.value
    ? `正在准备发布副本与素材（共 ${targets.length} 个平台）…`
    : `Preparing publish copy & assets (${targets.length} platform(s))…`;

  if (opts?.preserveBatch && batchStates.value.length > 0) {
    for (const opt of targets) {
      const existing = batchStates.value.find((s) => s.key === opt.key);
      if (existing) {
        existing.status = 'queued';
        existing.percent = 0;
        existing.message = isZh.value ? '准备重试…' : 'Queued for retry…';
      }
    }
  } else {
    batchStates.value = targets.map((opt) => ({
      key: opt.key,
      name: opt.publisher.name,
      transport: opt.publisher.transport,
      status: 'queued',
      percent: 0,
      message: isZh.value ? '等待发布…' : 'Queued…',
    }));
  }

  const updateOverallProgress = () => {
    if (batchStates.value.length === 0) return;
    const sum = batchStates.value.reduce((acc, s) => acc + s.percent, 0);
    progressPercent.value = Math.max(5, Math.min(100, Math.round(sum / batchStates.value.length)));
  };

  const runSingle = async (opt: PublisherOption): Promise<{ opt: PublisherOption; res: PublishResult }> => {
    const entry = batchStates.value.find((s) => s.key === opt.key);
    if (signal.aborted) {
      const cancelledRes: PublishResult = {
        success: false,
        status: 'failed',
        channel: opt.publisher.transport === 'openapi' ? 'openapi' : 'unzoo-flow',
        message: isZh.value ? '已取消发布' : 'Publishing cancelled',
      };
      if (entry) {
        entry.status = 'failed';
        entry.percent = 100;
        entry.message = cancelledRes.message;
        entry.result = cancelledRes;
      }
      return { opt, res: cancelledRes };
    }
    if (entry) {
      entry.status = 'running';
      entry.percent = 10;
      entry.message = isZh.value ? '正在执行…' : 'Running…';
    }
    const payload = preparePublishPayload({
      markdown: liveContent,
      docFilePath: liveFilePath,
      workspaceRoot: snapWorkspaceRoot,
      title: snapTitle,
      summary: snapSummary,
      tags,
      publishMode: snapMode,
      existingPostId: existingPostIdFromMeta(liveMeta.existingPostIds, opt.publisher.id),
      unzooProfilePath: snapProfilePath,
    });
    try {
      const res = await executePublish({
        plugin: opt.plugin,
        publisher: opt.publisher,
        payload,
        unzooStatus: snapUnzoo,
        signal,
        locale: settings.language,
        onProgress: (pct, msg) => {
          if (unmounted || signal.aborted) return;
          if (entry) {
            entry.percent = Math.max(0, Math.min(99, pct));
            entry.message = msg;
          }
          progressMessage.value = batchStates.value.length > 1 ? `[${opt.publisher.name}] ${msg}` : msg;
          updateOverallProgress();
        },
        onToast: (msg) => {
          if (!unmounted && !signal.aborted) toasts.info(msg);
        },
      });
      if (entry) {
        entry.status = res.success ? 'success' : 'failed';
        entry.percent = 100;
        entry.message = res.message;
        entry.result = res;
      }
      if (!unmounted) updateOverallProgress();
      return { opt, res };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failRes: PublishResult = {
        success: false,
        status: 'failed',
        channel: opt.publisher.transport === 'openapi' ? 'openapi' : 'unzoo-flow',
        message: msg,
      };
      if (entry) {
        entry.status = 'failed';
        entry.percent = 100;
        entry.message = msg;
        entry.result = failRes;
      }
      if (!unmounted) updateOverallProgress();
      return { opt, res: failRes };
    }
  };

  try {
    // OpenAPI channels execute concurrently; Unzoo browser channels run serially
    // so tabs do not fight for focus or trigger anti-bot concurrency flags.
    const openApiTargets = targets.filter((t) => t.publisher.transport === 'openapi');
    const browserTargets = targets.filter((t) => t.publisher.transport !== 'openapi');

    const [openApiResults, browserResults] = await Promise.all([
      Promise.all(openApiTargets.map((opt) => runSingle(opt))),
      (async () => {
        const list: Array<{ opt: PublisherOption; res: PublishResult }> = [];
        for (const opt of browserTargets) {
          list.push(await runSingle(opt));
        }
        return list;
      })(),
    ]);

    const allResults = [...openApiResults, ...browserResults];

    // Write back all succeeded postId/url records atomically if note wasn't edited mid-flight
    // and the user did not cancel the publish run.
    if (snapWriteBack && !signal.aborted) {
      const currentTab = tabs.tabs.find((t) => t.id === liveTabId);
      if (currentTab && currentTab.content === liveContent) {
        let nextContent = liveContent;
        for (const { opt, res } of allResults) {
          if (res.success && (res.postId || res.url) && res.channel !== 'fallback') {
            nextContent = recordPublishInFrontmatter(nextContent, opt.publisher.id, {
              postId: res.postId,
              url: res.url,
            });
          }
        }
        if (nextContent !== liveContent) {
          tabs.setContent(liveTabId, nextContent);
        }
      }
    }

    if (unmounted) return;
    progressPercent.value = 100;

    if (!opts?.preserveBatch && targets.length === 1 && allResults[0]) {
      publishResult.value = allResults[0].res;
      progressMessage.value = allResults[0].res.message;
    } else {
      const okN = batchStates.value.filter((r) => r.status === 'success').length;
      const failN = batchStates.value.length - okN;
      progressMessage.value = isZh.value
        ? `批量分发完成：成功 ${okN} 个，失败 ${failN} 个`
        : `Batch publish finished: ${okN} succeeded, ${failN} failed`;
    }

    const okCount = allResults.filter((r) => r.res.success).length;
    if (okCount === allResults.length) {
      toasts.success(
        allResults.length === 1
          ? allResults[0].res.message
          : isZh.value
            ? `已全部推送至 ${okCount} 个平台！`
            : `Published to all ${okCount} platform(s)!`,
      );
    } else if (okCount > 0) {
      toasts.info(
        isZh.value
          ? `批量分发完成：成功 ${okCount}/${allResults.length} 个平台`
          : `Batch publish: ${okCount}/${allResults.length} succeeded`,
      );
    } else if (allResults.length === 1 && !publishResult.value) {
      errorMsg.value = allResults[0].res.message;
    }
  } finally {
    if (!unmounted) {
      publishing.value = false;
      loginWaitBanner.value = null;
      publishAbort = null;
    }
  }
}

async function handlePublish() {
  if (selectedOptions.value.length === 0) {
    errorMsg.value = isZh.value ? '请至少勾选一个目标平台' : 'Please select at least one platform';
    return;
  }
  await runForTargets(selectedOptions.value);
}

async function retrySinglePlatform(key: string) {
  const opt = publisherOptions.value.find((o) => o.key === key);
  if (!opt) return;
  await runForTargets([opt], { preserveBatch: true });
}

function onKeydown(e: KeyboardEvent) {
  if (!open.value) return;
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    if (publishing.value) cancelPublish();
    else open.value = false;
  }
}

watch(
  open,
  (isOpen) => {
    if (isOpen) {
      hydrateFromActiveTab();
      void refreshState();
      void nextTick(() => dialogEl.value?.focus());
    } else {
      publishAbort?.abort();
      loginWaitBanner.value = null;
      if (launchRefreshTimer !== null) {
        clearTimeout(launchRefreshTimer);
        launchRefreshTimer = null;
      }
    }
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  void listen<{ state: string; platform?: string; message?: string }>(
    'solomd://publish-login-state',
    (ev) => {
      if (unmounted) return;
      const p = ev.payload;
      if (p?.state === 'waiting') {
        loginWaitBanner.value = {
          platform: p.platform || '',
          message: p.message || '',
        };
      } else {
        loginWaitBanner.value = null;
      }
    },
  )
    .then((fn) => {
      if (unmounted) fn();
      else unlistenLoginState = fn;
    })
    .catch(() => {});
});
onBeforeUnmount(() => {
  unlistenLoginState?.();
  unlistenLoginState = null;
  unmounted = true;
  window.removeEventListener('keydown', onKeydown);
  publishAbort?.abort();
  if (launchRefreshTimer !== null) {
    clearTimeout(launchRefreshTimer);
    launchRefreshTimer = null;
  }
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="pub-overlay" role="dialog" aria-modal="true" :aria-label="t('publish.title')">
      <div ref="dialogEl" class="pub-dialog" tabindex="-1">
        <header class="pub-header">
          <div>
            <h2 class="pub-title">{{ t('publish.title') }}</h2>
            <p class="pub-subtitle">
              {{ t('publish.subtitle') }}
            </p>
          </div>
          <button
            type="button"
            class="pub-close"
            :disabled="publishing"
            :aria-label="t('publish.close')"
            @click="open = false"
          >
            ✕
          </button>
        </header>

        <div class="pub-body">
          <div v-if="loading" class="pub-empty">
            {{ t('publish.loading') }}
          </div>

          <div v-else-if="publisherOptions.length === 0" class="pub-empty">
            <p v-if="IS_APP_STORE_BUILD" style="margin: 0;">
              {{ t('publish.emptyAppStore') }}
            </p>
            <template v-else>
              <p style="margin: 0 0 10px;">
                {{ t('publish.emptyNoPlugins') }}
              </p>
              <button type="button" class="pub-btn pub-btn--primary" @click="openPluginSettings">
                {{ t('publish.openPluginSettings') }}
              </button>
            </template>
          </div>

          <template v-else>
            <!-- Platform selector (multi-select for one-click batch publish) -->
            <div class="pub-section">
              <div class="pub-section__head">
                <label class="pub-label">
                  {{ t('publish.targetPlatforms', { selected: selectedOptions.length, total: publisherOptions.length }) }}
                </label>
                <div class="pub-head-links">
                  <button
                    v-if="publisherOptions.length > 1"
                    type="button"
                    class="pub-link-btn"
                    :disabled="publishing"
                    @click="selectAllReady"
                  >
                    {{ t('publish.selectAllReady') }}
                  </button>
                  <button type="button" class="pub-link-btn" :disabled="publishing" @click="openPluginSettings">
                    {{ t('publish.managePlugins') }}
                  </button>
                </div>
              </div>
              <div class="pub-platforms">
                <button
                  v-for="opt in publisherOptions"
                  :key="opt.key"
                  type="button"
                  class="pub-platform-card"
                  :class="{ 'pub-platform-card--active': selectedKeys.includes(opt.key) }"
                  :disabled="publishing"
                  :aria-pressed="selectedKeys.includes(opt.key)"
                  @click="togglePlatformKey(opt.key)"
                >
                  <span class="pub-platform-card__check">{{ selectedKeys.includes(opt.key) ? '☑' : '☐' }}</span>
                  <span class="pub-platform-card__name">{{ opt.publisher.name }}</span>
                  <span class="pub-platform-card__tag">
                    {{ opt.publisher.transport === 'openapi' ? 'OpenAPI' : 'Unzoo' }}
                  </span>
                </button>
              </div>
            </div>

            <!-- Unzoo connection banner when needed -->
            <div v-if="needsUnzoo" class="pub-unzoo-wrap">
              <div class="pub-unzoo-bar">
                <div class="pub-unzoo-bar__status">
                  <span
                    class="pub-dot"
                    :class="unzoo?.connected ? 'pub-dot--ok' : 'pub-dot--warn'"
                  />
                  <span v-if="unzoo?.connected">
                    {{ isZh
                      ? `Unzoo Browser 已连接 (${unzoo.version || 'v2'})`
                      : `Unzoo Browser connected (${unzoo.version || 'v2'})` }}
                  </span>
                  <span v-else-if="isAppStoreRestricted">
                    {{ isZh
                      ? 'App Store 沙盒版不支持本地浏览器桥接，将使用复制 + 打开网页降级模式'
                      : 'App Store sandboxed build uses clipboard + open-page fallback mode' }}
                  </span>
                  <span v-else-if="unzoo?.installedPath">
                    {{ isZh
                      ? 'Unzoo Browser 已安装但未运行：一键启动解锁自动填表/传图，或直接降级为复制 + 打开网页'
                      : 'Unzoo Browser installed but not running: launch it for auto-fill & uploads, or use copy + open page' }}
                  </span>
                  <span v-else-if="unzoo">
                    {{ isZh
                      ? '未检测到 Unzoo Browser：免费安装即可解锁全自动填表与传图，不装也可先「复制并打开网页」'
                      : 'Unzoo Browser not installed: download free for auto-fill & image upload, or use copy + open page now' }}
                  </span>
                  <span v-else>
                    {{ isZh
                      ? '无法检测 Unzoo 状态：点击 ↻ 重试，或直接降级为「复制并打开网页」'
                      : 'Could not detect Unzoo status: click ↻ to retry, or use copy + open page' }}
                  </span>
                </div>
                <div class="pub-unzoo-bar__actions">
                  <select
                    v-if="unzoo?.connected && unzoo.profiles.length > 0"
                    v-model="selectedProfilePath"
                    class="pub-select"
                    :disabled="publishing"
                    :title="isZh ? '选择 Unzoo 多账号 Profile' : 'Select Unzoo Profile'"
                  >
                    <option value="">{{ isZh ? '当前浏览器 Profile' : 'Active Browser Profile' }}</option>
                    <option v-for="pf in unzoo.profiles" :key="pf.id" :value="pf.path || pf.id">
                      {{ pf.name }}
                    </option>
                  </select>
                  <button
                    v-if="canLaunchUnzoo"
                    type="button"
                    class="pub-btn pub-btn--primary"
                    :disabled="launchingUnzoo"
                    @click="handleLaunchUnzoo"
                  >
                    {{ launchingUnzoo ? (isZh ? '启动中…' : 'Launching…') : (isZh ? '启动 Unzoo' : 'Launch Unzoo') }}
                  </button>
                  <button
                    v-if="canShowUnzooDownload"
                    type="button"
                    class="pub-btn pub-btn--primary"
                    @click="openExternalLink(UNZOO_DOWNLOAD_URL)"
                  >
                    {{ isZh ? '免费下载 Unzoo →' : 'Download Unzoo →' }}
                  </button>
                  <button type="button" class="pub-btn" :disabled="publishing" @click="refreshState">↻</button>
                </div>
              </div>
              <details
                v-if="!isAppStoreRestricted && Boolean(unzoo) && !unzoo!.connected"
                class="pub-why-unzoo"
                :open="canShowUnzooDownload"
              >
                <summary class="pub-why-unzoo__summary">
                  {{ isZh ? '为什么需要 Unzoo Browser？（而不是内置浏览器 / Playwright）' : 'Why Unzoo Browser? (instead of bundled browser / Playwright)' }}
                </summary>
                <ul class="pub-why-unzoo__list">
                  <li>{{ isZh ? '小红书 / 知乎 / 头条 / 掘金 / 番茄不向个人开放发帖 API，必须经由浏览器填表与传图；' : 'Xiaohongshu, Zhihu, Toutiao, Juejin, and Fanqie have no public posting APIs and require a browser session;' }}</li>
                  <li>{{ isZh ? '把浏览器交给独立 Unzoo，SoloMD 始终保持 ~8MB 轻量纯净，不捆绑 300MB+ 内核；' : 'Keeping browser automation in Unzoo keeps SoloMD ~8MB light instead of bundling a 300MB+ Chromium runtime;' }}</li>
                  <li>{{ isZh ? 'Unzoo 复用真实扫码登录态 + 反检测真人轨迹 + 多账号 Profile 隔离，比 Playwright 自动化更稳、不易触发滑块风控，且 SoloMD 绝不接触你的平台密码；' : 'Unzoo reuses real logged-in profiles with anti-bot Human Mode input (far safer than Playwright/headless scripts) and SoloMD never sees your passwords;' }}</li>
                  <li>{{ isZh ? '不想安装也完全没问题：点击下方按钮可直接「复制正文 + 打开创作页」手动粘贴。' : 'Installing Unzoo is optional — clicking below still works right away via Copy + Open Creator Page.' }}</li>
                </ul>
              </details>
            </div>

            <!-- Missing or invalid config warning -->
            <div v-if="configIssuesByPlatform.length > 0" class="pub-warn-box">
              <div class="pub-warn-box__body">
                <strong>{{ t('publish.missingOrInvalidConfig') }}</strong>
                <ul class="pub-warn-box__list">
                  <li v-for="entry in configIssuesByPlatform" :key="entry.opt.key">
                    <strong>{{ entry.opt.publisher.name }}{{ isZh ? '：' : ': ' }}</strong>{{ entry.issues.map((i) => i.message).join(isZh ? '；' : '; ') }}
                  </li>
                </ul>
              </div>
              <button type="button" class="pub-link-btn" :disabled="publishing" @click="openPluginSettings">
                {{ t('publish.goFixConfig') }}
              </button>
            </div>

            <!-- Metadata fields -->
            <div class="pub-grid">
              <div class="pub-field">
                <label class="pub-label">{{ t('publish.titleField') }}</label>
                <input v-model="title" type="text" class="pub-input" :disabled="publishing" />
              </div>
              <div class="pub-field">
                <label class="pub-label">{{ t('publish.tagsField') }}</label>
                <input v-model="tagsInput" type="text" class="pub-input" placeholder="SoloMD, Markdown" :disabled="publishing" />
              </div>
            </div>

            <div class="pub-field">
              <div class="pub-label-row">
                <label class="pub-label">{{ t('publish.summaryField') }}</label>
                <button
                  v-if="aiSummaryAvailable"
                  type="button"
                  class="pub-link-btn"
                  :disabled="publishing || summarizing"
                  @click="generateSummary()"
                >
                  {{ summarizing
                    ? (isZh ? 'AI 生成摘要中…' : 'Generating summary…')
                    : (isZh ? 'AI 生成摘要' : 'AI summary') }}
                </button>
              </div>
              <textarea v-model="summary" rows="2" class="pub-input pub-textarea" :disabled="publishing" />
            </div>

            <!-- Assets & publish mode -->
            <div class="pub-meta-row">
              <span class="pub-chip">
                {{ t('publish.localImagesChip', { count: detectedAssets.length }) }}
              </span>
              <span v-if="existingPostId" class="pub-chip pub-chip--accent">
                {{ t('publish.updateExistingOne', { id: existingPostId }) }}
              </span>
              <span v-else-if="existingPostEntries.length > 0" class="pub-chip pub-chip--accent">
                {{ isZh
                  ? `将更新已有文章：${existingPostEntries.map((x) => `${x.name} #${x.postId}`).join('、')}`
                  : `Will update existing posts: ${existingPostEntries.map((x) => `${x.name} #${x.postId}`).join(', ')}` }}
              </span>
            </div>

            <div class="pub-mode-row">
              <label class="pub-radio">
                <input v-model="publishMode" type="radio" value="draft" :disabled="publishing" />
                <span>{{ t('publish.modeDraft') }}</span>
              </label>
              <label class="pub-radio">
                <input v-model="publishMode" type="radio" value="publish" :disabled="publishing" />
                <span>{{ t('publish.modePublish') }}</span>
              </label>
            </div>

            <label class="pub-check">
              <input v-model="writeBackFrontmatter" type="checkbox" :disabled="publishing" />
              <span>{{ t('publish.writeBackFrontmatter') }}</span>
            </label>

            <!-- #989 — Universal real-time login guidance banner for all Unzoo publishers -->
            <div v-if="loginWaitBanner && publishing" class="pub-login-banner" role="status">
              <strong class="pub-login-banner__title">
                {{ t('publish.loginWaitTitle', { name: loginWaitBanner.platform }) }}
              </strong>
              <p class="pub-login-banner__desc">{{ t('publish.loginWaitDesc') }}</p>
            </div>

            <!-- Progress -->
            <div v-if="publishing || progressPercent > 0" class="pub-progress">
              <div class="pub-progress__bar">
                <div class="pub-progress__fill" :style="{ width: `${progressPercent}%` }" />
              </div>
              <span class="pub-progress__text">{{ progressMessage }}</span>
            </div>

            <!-- Error -->
            <div v-if="errorMsg" class="pub-error">{{ errorMsg }}</div>

            <!-- Batch multi-platform result matrix -->
            <div v-if="batchStates.length > 1" class="pub-batch-list">
              <div
                v-for="item in batchStates"
                :key="item.key"
                class="pub-batch-row-wrap"
                :class="`pub-batch-row--${item.status}`"
              >
                <div class="pub-batch-row">
                  <div class="pub-batch-row__info">
                    <span class="pub-step-badge" :class="item.status === 'success' ? 'pub-step-badge--ok' : item.status === 'failed' ? 'pub-step-badge--failed' : 'pub-step-badge--skipped'">
                      {{
                        item.status === 'queued'
                          ? (isZh ? '排队' : 'QUEUED')
                          : item.status === 'running'
                            ? `${item.percent}%`
                            : item.status === 'success'
                              ? (isZh ? '成功' : 'OK')
                              : (isZh ? '失败' : 'FAIL')
                      }}
                    </span>
                    <strong>{{ item.name }}</strong>
                    <span class="pub-step-detail">{{ item.message }}</span>
                  </div>
                  <div class="pub-batch-row__actions">
                    <button
                      v-if="item.result?.channel === 'fallback'"
                      type="button"
                      class="pub-btn"
                      @click="copyFallbackForRow(item.key)"
                    >
                      {{ t('publish.copyBodyBtn') }}
                    </button>
                    <button
                      v-if="item.result?.diagnosticReport && item.status === 'failed'"
                      type="button"
                      class="pub-btn"
                      @click="copyDiagnosticLog(item.result.diagnosticReport)"
                    >
                      {{ t('publish.copyLogBtn') }}
                    </button>
                    <button
                      v-if="item.result?.url"
                      type="button"
                      class="pub-btn"
                      @click="openExternalLink(item.result.url!)"
                    >
                      {{ isZh ? '打开 →' : 'Open →' }}
                    </button>
                    <button
                      v-if="item.status === 'failed' && !publishing"
                      type="button"
                      class="pub-btn"
                      @click="retrySinglePlatform(item.key)"
                    >
                      {{ t('publish.retryBtn') }}
                    </button>
                  </div>
                </div>
                <div v-if="item.status === 'failed' && item.result?.configHint" class="pub-hint-row">
                  <span>{{ item.result.configHint }}</span>
                  <button type="button" class="pub-link-btn" :disabled="publishing" @click="openPluginSettings">
                    {{ t('publish.checkConfigBtn') }}
                  </button>
                </div>
                <details
                  v-if="item.result?.logs && item.result.logs.length > 0 && item.status === 'failed'"
                  class="pub-log-details"
                >
                  <summary class="pub-log-details__summary">
                    {{ t('publish.diagnosticLogTitle', { count: item.result.logs.length }) }}
                  </summary>
                  <p class="pub-log-details__note">{{ t('publish.diagnosticRedactedNote') }}</p>
                  <pre class="pub-log-pre">{{ item.result.diagnosticReport }}</pre>
                </details>
              </div>
            </div>

            <!-- Single-platform result card -->
            <div v-if="publishResult && batchStates.length <= 1" class="pub-result" :class="publishResult.success ? 'pub-result--ok' : 'pub-result--err'">
              <div class="pub-result__head">
                <strong>{{ publishResult.message }}</strong>
                <div class="pub-batch-row__actions">
                  <button
                    v-if="!publishResult.success && !publishResult.cancelled && !publishing"
                    type="button"
                    class="pub-btn"
                    @click="openPluginSettings"
                  >
                    {{ t('publish.checkConfigBtn') }}
                  </button>
                  <button
                    v-if="publishResult.url"
                    type="button"
                    class="pub-btn pub-btn--primary"
                    @click="openExternalLink(publishResult.url!)"
                  >
                    {{ t('publish.openInBrowser') }}
                  </button>
                </div>
              </div>
              <p v-if="!publishResult.success && publishResult.configHint" class="pub-hint-text">
                {{ publishResult.configHint }}
              </p>
              <ul v-if="publishResult.steps && publishResult.steps.length > 0" class="pub-steps">
                <li v-for="(st, idx) in publishResult.steps" :key="idx">
                  <span class="pub-step-badge" :class="`pub-step-badge--${st.status}`">{{ st.status }}</span>
                  <code>{{ st.step }}</code>
                  <span v-if="st.detail" class="pub-step-detail">{{ st.detail }}</span>
                </li>
              </ul>
              <details
                v-if="publishResult.logs && publishResult.logs.length > 0"
                class="pub-log-details"
                :open="!publishResult.success && !publishResult.cancelled"
              >
                <summary class="pub-log-details__summary">
                  <span>{{ t('publish.diagnosticLogTitle', { count: publishResult.logs.length }) }}</span>
                </summary>
                <div class="pub-log-details__bar">
                  <span class="pub-log-details__note">{{ t('publish.diagnosticRedactedNote') }}</span>
                  <button
                    v-if="publishResult.diagnosticReport"
                    type="button"
                    class="pub-btn"
                    data-testid="publish-copy-log-btn"
                    @click="copyDiagnosticLog(publishResult.diagnosticReport)"
                  >
                    {{ t('publish.copyLogBtn') }}
                  </button>
                </div>
                <pre class="pub-log-pre">{{ publishResult.diagnosticReport }}</pre>
              </details>
            </div>
          </template>
        </div>

        <footer class="pub-footer">
          <button v-if="publishing" type="button" class="pub-btn" @click="cancelPublish">
            {{ t('publish.cancel') }}
          </button>
          <button v-else type="button" class="pub-btn" @click="open = false">
            {{ t('publish.close') }}
          </button>
          <button
            v-if="publisherOptions.length > 0"
            type="button"
            class="pub-btn pub-btn--primary"
            :disabled="loading || publishing || !activeTab || selectedOptions.length === 0"
            @click="handlePublish"
          >
            {{
              publishing
                ? t('publish.publishing')
                : selectedOptions.length > 1
                  ? publishMode === 'draft'
                    ? t('publish.sendDraftBatchBtn', { count: selectedOptions.length })
                    : t('publish.publishBatchBtn', { count: selectedOptions.length })
                  : publishMode === 'draft'
                    ? t('publish.sendDraftBtn', { name: activeOption?.publisher.name || '' })
                    : t('publish.publishNowBtn', { name: activeOption?.publisher.name || '' })
            }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pub-overlay {
  position: fixed;
  inset: 0;
  z-index: 2100;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.pub-dialog {
  width: min(680px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--sh-pop, 0 20px 50px rgba(0, 0, 0, 0.25));
  overflow: hidden;
}
.pub-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--border);
}
.pub-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}
.pub-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-2);
}
.pub-close {
  border: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 15px;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  cursor: pointer;
}
.pub-close:hover {
  background: var(--fill-1);
  color: var(--text);
}
.pub-body {
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.pub-empty {
  padding: 24px 12px;
  text-align: center;
  color: var(--text-2);
  font-size: 13px;
}
.pub-section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.pub-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  margin-bottom: 4px;
}
.pub-label-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.pub-link-btn {
  border: 0;
  background: transparent;
  color: var(--accent-text, var(--accent));
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}
.pub-link-btn:hover {
  text-decoration: underline;
}
.pub-platforms {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pub-platform-card {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
}
.pub-platform-card--active {
  border-color: var(--accent);
  background: var(--accent-soft, rgba(37, 99, 235, 0.12));
  font-weight: 600;
}
.pub-platform-card__tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border);
  color: var(--text-2);
}
.pub-unzoo-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--fill-1));
  font-size: 12px;
}
.pub-unzoo-bar__status {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 200px;
}
.pub-unzoo-bar__actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.pub-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.pub-dot--ok {
  background: #22c55e;
}
.pub-dot--warn {
  background: #f59e0b;
}
.pub-warn-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.35);
  font-size: 12px;
}
.pub-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.pub-field {
  display: flex;
  flex-direction: column;
}
.pub-input,
.pub-select {
  width: 100%;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  font-size: 13px;
  box-sizing: border-box;
}
.pub-select {
  width: auto;
  font-size: 12px;
  padding: 4px 8px;
}
.pub-textarea {
  resize: vertical;
  font-family: inherit;
}
.pub-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.pub-chip {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--fill-1);
  color: var(--text-2);
}
.pub-chip--accent {
  background: var(--accent-soft, rgba(37, 99, 235, 0.12));
  color: var(--accent-text, var(--accent));
}
.pub-mode-row {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--fill-1);
}
.pub-radio,
.pub-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  cursor: pointer;
}
.pub-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pub-progress__bar {
  height: 6px;
  border-radius: 999px;
  background: var(--fill-1);
  overflow: hidden;
}
.pub-progress__fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}
.pub-progress__text {
  font-size: 12px;
  color: var(--text-2);
}
.pub-error {
  padding: 8px 12px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.35);
  color: var(--danger, #ef4444);
  font-size: 12.5px;
}
.pub-result {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--fill-1));
  font-size: 12.5px;
}
.pub-result--ok {
  border-color: rgba(34, 197, 94, 0.45);
}
.pub-result__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.pub-steps {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pub-steps li {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
}
.pub-step-badge {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  text-transform: uppercase;
}
.pub-step-badge--ok {
  background: rgba(34, 197, 94, 0.2);
  color: var(--text);
  border: 1px solid rgba(34, 197, 94, 0.45);
}
.pub-step-badge--skipped {
  background: var(--fill-1);
  color: var(--text-2);
}
.pub-step-badge--failed {
  background: rgba(239, 68, 68, 0.2);
  color: var(--danger, #f87171);
  border: 1px solid rgba(239, 68, 68, 0.45);
}
.pub-step-detail {
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pub-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--border);
}
.pub-btn {
  padding: 6px 14px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
}
.pub-btn:hover:not(:disabled) {
  background: var(--fill-1);
}
.pub-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.pub-btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-fg, #fff);
}
.pub-btn--primary:hover:not(:disabled) {
  filter: brightness(1.06);
}
.pub-unzoo-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pub-head-links {
  display: flex;
  align-items: center;
  gap: 12px;
}
.pub-platform-card__check {
  font-size: 13px;
  line-height: 1;
}
.pub-batch-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pub-batch-row-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--fill-1));
  font-size: 12px;
}
.pub-batch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pub-batch-row--success {
  border-color: rgba(34, 197, 94, 0.45);
}
.pub-batch-row--failed {
  border-color: rgba(239, 68, 68, 0.45);
}
.pub-login-banner {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--r-md, 8px);
  border: 1px solid var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  font-size: 12.5px;
  line-height: 1.45;
}
.pub-login-banner__title {
  color: var(--accent-text, var(--accent));
  font-size: 13px;
}
.pub-login-banner__desc {
  margin: 0;
  color: var(--text-2, var(--text-muted));
}
.pub-warn-box__body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}
.pub-warn-box__list {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pub-hint-text {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
}
.pub-hint-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-2);
  padding-top: 4px;
  border-top: 1px dashed var(--border);
}
.pub-log-details {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
  font-size: 11.5px;
}
.pub-log-details__summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text-2);
  user-select: none;
}
.pub-log-details__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 6px 0;
  flex-wrap: wrap;
}
.pub-log-details__note {
  margin: 4px 0;
  font-size: 11px;
  color: var(--text-2);
}
.pub-log-pre {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 1.45;
  max-height: 200px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}
.pub-batch-row__info {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.pub-batch-row__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.pub-why-unzoo {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: var(--bg-elev, var(--fill-1));
  font-size: 12px;
  color: var(--text-2);
}
.pub-why-unzoo__summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text);
  user-select: none;
}
.pub-why-unzoo__list {
  margin: 6px 0 2px;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  line-height: 1.5;
}
@media (max-width: 600px) {
  .pub-grid {
    grid-template-columns: 1fr;
  }
}
</style>
