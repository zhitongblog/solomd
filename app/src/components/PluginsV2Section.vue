<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { writeText as writeClipboardTextPlugin } from '@tauri-apps/plugin-clipboard-manager';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { useI18n } from '../i18n';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import {
  createPublishLogSession,
  extractRedactedErrorSnippet,
  inferPublishConfigHint,
  redactPublishText,
  redactPublishUrl,
  validatePublisherConfig,
  type ConfigValidationIssue,
  type PublishLogEntry,
} from '../lib/publish-diagnostics';
import {
  buildSubmitPluginUrl,
  classifyPluginRegion,
  countMarketplaceCategories,
  filterMarketplaceEntries,
  PLUGINS_AI_GUIDE_URL,
  PLUGINS_SUBMIT_SKILL_URL,
  PLUGINS_WANTED_URL,
  safeCreatorHomepageUrl,
  type MarketplaceFilterCategory,
} from '../lib/plugin-marketplace-filter';
import {
  deletePluginSecret,
  fetchPluginRegistry,
  getCustomRegistryUrl,
  getUnzooEndpoint,
  getUnzooStatus,
  installPluginFromFile,
  installPluginFromUrl,
  launchUnzooBrowser,
  linkDevPluginDir,
  listInstalledPluginsV2,
  pluginHttpRequest,
  readPluginEntry,
  runSandboxedAsyncPlugin,
  savePluginConfig,
  setCustomRegistryUrl,
  setPluginSecret,
  setUnzooEndpoint,
  uninstallPluginV2,
  type InstalledPluginV2Info,
  type PluginPublisherSpec,
  type PluginRegistryEntry,
  type UnzooStatus,
} from '../lib/plugin-v2';

const props = withDefaults(
  defineProps<{
    /** #968 — Scope rendering when Settings shows separate sub-tabs for plugins. */
    activeTab?: 'all' | 'installed' | 'marketplace';
  }>(),
  { activeTab: 'all' },
);

const emit = defineEmits<{
  (e: 'open-marketplace'): void;
}>();

const settings = useSettingsStore();
const toasts = useToastsStore();
const { t } = useI18n();
const isZh = computed(() => (settings.language || '').startsWith('zh'));

interface PluginTestResultState {
  ok: boolean;
  message: string;
  hint?: string;
  logs?: PublishLogEntry[];
  report?: string;
}

const installed = ref<InstalledPluginV2Info[]>([]);
const loadingInstalled = ref(false);
const expandedPluginId = ref<string | null>(null);
const draftConfigs = ref<Record<string, Record<string, unknown>>>({});
const draftSecrets = ref<Record<string, Record<string, string>>>({});
const attemptedSubmitById = ref<Record<string, boolean>>({});
const savingConfigId = ref<string | null>(null);
const testingPluginId = ref<string | null>(null);
const testResults = ref<Record<string, PluginTestResultState>>({});
const testSeqById: Record<string, number> = {};
let activeTestController: AbortController | null = null;

const marketplaceOpen = ref(false);
const loadingRegistry = ref(false);
const registryEntries = ref<PluginRegistryEntry[]>([]);
const registrySource = ref('');
const registryError = ref('');
const installingId = ref<string | null>(null);
const batchInstallProgress = ref<{ done: number; total: number; currentName: string } | null>(null);
const customRegistryInput = ref(getCustomRegistryUrl());
const marketplaceSearch = ref('');
const marketplaceCategory = ref<MarketplaceFilterCategory>('all');

const unzoo = ref<UnzooStatus | null>(null);
const unzooEndpointInput = ref(getUnzooEndpoint());
const checkingUnzoo = ref(false);

let unmounted = false;
let refreshSeq = 0;
let unzooSeq = 0;
let launchTimer: ReturnType<typeof setTimeout> | null = null;

const isAppStoreRestricted = computed(
  () => IS_APP_STORE_BUILD || Boolean(unzoo.value?.appStoreRestricted),
);
const canLaunchUnzoo = computed(
  () => !isAppStoreRestricted.value && Boolean(unzoo.value) && !unzoo.value!.connected && Boolean(unzoo.value!.installedPath),
);
const canShowUnzooDownload = computed(
  () => !isAppStoreRestricted.value && Boolean(unzoo.value) && !unzoo.value!.connected && !unzoo.value!.installedPath,
);

async function refreshInstalled() {
  const seq = ++refreshSeq;
  loadingInstalled.value = true;
  try {
    const list = await listInstalledPluginsV2();
    if (unmounted || seq !== refreshSeq) return;
    const nextDrafts: Record<string, Record<string, unknown>> = {};
    const nextSecrets: Record<string, Record<string, string>> = { ...draftSecrets.value };
    for (const pl of list) {
      const id = pl.manifest.id;
      const existingDraft = draftConfigs.value[id];
      const merged: Record<string, unknown> = {};
      for (const f of pl.manifest.config?.fields ?? []) {
        if (f.type === 'secret') continue;
        if (existingDraft && existingDraft[f.key] !== undefined && expandedPluginId.value === id) {
          merged[f.key] = existingDraft[f.key];
        } else {
          merged[f.key] =
            pl.configValues[f.key] !== undefined ? pl.configValues[f.key] : (f.default ?? '');
        }
      }
      nextDrafts[id] = merged;
      if (!nextSecrets[id]) nextSecrets[id] = {};
    }
    draftConfigs.value = nextDrafts;
    draftSecrets.value = nextSecrets;
    installed.value = list;
  } catch (err) {
    if (!unmounted) toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    if (!unmounted && seq === refreshSeq) loadingInstalled.value = false;
  }
}

async function refreshUnzoo() {
  const seq = ++unzooSeq;
  checkingUnzoo.value = true;
  try {
    setUnzooEndpoint(unzooEndpointInput.value);
    const status = await getUnzooStatus(unzooEndpointInput.value);
    if (unmounted || seq !== unzooSeq) return;
    unzoo.value = status;
  } catch (err) {
    if (unmounted || seq !== unzooSeq) return;
    unzoo.value = null;
    toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    if (!unmounted && seq === unzooSeq) checkingUnzoo.value = false;
  }
}

async function handleLaunchUnzoo() {
  try {
    await launchUnzooBrowser();
    toasts.info(isZh.value ? '正在启动 Unzoo Browser…' : 'Launching Unzoo Browser…');
    if (launchTimer !== null) clearTimeout(launchTimer);
    launchTimer = setTimeout(() => {
      launchTimer = null;
      if (!unmounted) void refreshUnzoo();
    }, 3000);
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

let registrySeq = 0;

async function loadMarketplace() {
  if (batchInstallProgress.value !== null) return;
  const seq = ++registrySeq;
  marketplaceOpen.value = true;
  loadingRegistry.value = true;
  registryError.value = '';
  try {
    setCustomRegistryUrl(customRegistryInput.value);
    const { index, sourceUrl } = await fetchPluginRegistry();
    if (unmounted || seq !== registrySeq) return;
    registryEntries.value = index.plugins;
    registrySource.value = sourceUrl;
  } catch (err) {
    if (unmounted || seq !== registrySeq) return;
    registryError.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (!unmounted && seq === registrySeq) loadingRegistry.value = false;
  }
}

const UNZOO_DOWNLOAD_URL = 'https://unzoo.ai/download?from=solomd';

async function openUnzooDownload() {
  if (isAppStoreRestricted.value) return;
  try {
    await openUrl(UNZOO_DOWNLOAD_URL);
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function openExternalSafe(url?: string | null) {
  const safe = safeCreatorHomepageUrl(url);
  if (!safe) return;
  try {
    await openUrl(safe);
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function handleInstallFromRegistry(entry: PluginRegistryEntry) {
  if (installingId.value !== null || batchInstallProgress.value !== null) return;
  installingId.value = entry.id;
  try {
    const info = await installPluginFromUrl(entry.downloadUrl, entry.sha256);
    if (unmounted) return;
    if (entry.requiresUnzoo && !unzoo.value?.connected && !unzoo.value?.appStoreRestricted) {
      toasts.success(
        isZh.value
          ? `已安装 ${info.manifest.name}。安装或启动 Unzoo Browser 即可解锁自动填表与传图（不装也可走复制降级模式）。`
          : `Installed ${info.manifest.name}. Install or launch Unzoo Browser to unlock auto-fill & image uploads (or use clipboard fallback).`,
      );
    } else {
      toasts.success(
        isZh.value
          ? `已安装插件：${info.manifest.name} v${info.manifest.version}`
          : `Installed ${info.manifest.name} v${info.manifest.version}`,
      );
    }
    await refreshInstalled();
  } catch (err) {
    if (!unmounted) toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    if (!unmounted) installingId.value = null;
  }
}

const installedVersionMap = computed(() => {
  const m = new Map<string, string>();
  for (const p of installed.value) {
    m.set(p.manifest.id, p.manifest.version);
  }
  return m;
});

const uninstalledRegistryEntries = computed(() =>
  registryEntries.value.filter((entry) => installedVersionMap.value.get(entry.id) !== entry.version),
);

const marketplaceCounts = computed(() =>
  countMarketplaceCategories(registryEntries.value, installedVersionMap.value),
);

const filteredRegistryEntries = computed(() =>
  filterMarketplaceEntries(registryEntries.value, {
    query: marketplaceSearch.value,
    category: marketplaceCategory.value,
    installedVersions: installedVersionMap.value,
  }),
);

const marketplaceFilterPills = computed<Array<{ id: MarketplaceFilterCategory; label: string; count: number }>>(() => [
  { id: 'all', label: isZh.value ? '全部' : 'All', count: marketplaceCounts.value.all },
  { id: 'global', label: isZh.value ? '海外平台' : 'Global', count: marketplaceCounts.value.global },
  { id: 'china', label: isZh.value ? '国内平台' : 'China', count: marketplaceCounts.value.china },
  { id: 'openapi', label: isZh.value ? 'OpenAPI 直连' : 'OpenAPI', count: marketplaceCounts.value.openapi },
  { id: 'unzoo', label: isZh.value ? 'Unzoo 浏览器' : 'Unzoo', count: marketplaceCounts.value.unzoo },
  { id: 'installed', label: isZh.value ? '已安装' : 'Installed', count: marketplaceCounts.value.installed },
  { id: 'available', label: isZh.value ? '未安装/可更新' : 'Available', count: marketplaceCounts.value.available },
]);

function resetMarketplaceFilters() {
  marketplaceSearch.value = '';
  marketplaceCategory.value = 'all';
}

async function handleInstallAllFromRegistry() {
  const targets = [...uninstalledRegistryEntries.value];
  if (targets.length === 0 || installingId.value !== null || batchInstallProgress.value !== null) {
    return;
  }
  let okCount = 0;
  let failCount = 0;
  let firstError = '';
  let anyUnzoo = false;
  batchInstallProgress.value = { done: 0, total: targets.length, currentName: targets[0].name };
  try {
    for (let i = 0; i < targets.length; i++) {
      if (unmounted) break;
      const entry = targets[i];
      batchInstallProgress.value = { done: i, total: targets.length, currentName: entry.name };
      installingId.value = entry.id;
      try {
        await installPluginFromUrl(entry.downloadUrl, entry.sha256);
        okCount += 1;
        if (entry.requiresUnzoo) anyUnzoo = true;
      } catch (err) {
        failCount += 1;
        if (!firstError) firstError = err instanceof Error ? err.message : String(err);
        console.warn('[plugin-v2] batch install failed for', entry.id, err);
      }
    }
    if (!unmounted) {
      batchInstallProgress.value = { done: targets.length, total: targets.length, currentName: '' };
      await refreshInstalled();
      if (unmounted) return;
      if (failCount === 0) {
        toasts.success(
          isZh.value
            ? `已一键安装全部 ${okCount} 个官方插件！${anyUnzoo && !unzoo.value?.connected && !isAppStoreRestricted.value ? '（安装或启动 Unzoo Browser 即可解锁小红书/掘金/知乎等全自动填表）' : ''}`
            : `Installed all ${okCount} official plugin(s)!`,
        );
      } else if (okCount === 0) {
        toasts.error(
          isZh.value
            ? `批量安装失败（${failCount} 个）：${firstError || '请检查网络连接'}`
            : `Batch install failed (${failCount}): ${firstError || 'Check network'}`,
        );
      } else {
        toasts.info(
          isZh.value
            ? `批量安装完成：成功 ${okCount} 个，失败 ${failCount} 个`
            : `Batch install complete: ${okCount} succeeded, ${failCount} failed`,
        );
      }
    }
  } finally {
    if (!unmounted) {
      installingId.value = null;
      batchInstallProgress.value = null;
    }
  }
}

async function handleInstallFromArchive() {
  const picked = await openDialog({
    multiple: false,
    directory: false,
    filters: [{ name: 'SoloMD Plugin', extensions: ['solomd-plugin', 'zip'] }],
  });
  if (!picked || Array.isArray(picked)) return;
  try {
    const info = await installPluginFromFile(picked);
    toasts.success(
      isZh.value ? `已安装插件：${info.manifest.name}` : `Installed ${info.manifest.name}`,
    );
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function handleLinkDevFolder() {
  const picked = await openDialog({
    multiple: false,
    directory: true,
  });
  if (!picked || Array.isArray(picked)) return;
  try {
    const info = await linkDevPluginDir(picked);
    toasts.success(
      isZh.value
        ? `已挂载本地开发插件：${info.manifest.name}`
        : `Linked local dev plugin: ${info.manifest.name}`,
    );
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function handleUninstall(pl: InstalledPluginV2Info) {
  const prompt = isZh.value
    ? `确定${pl.source === 'dev-link' ? '取消挂载' : '卸载'}插件「${pl.manifest.name}」并清除其保存的钥匙串密钥？`
    : `${pl.source === 'dev-link' ? 'Unlink' : 'Uninstall'} "${pl.manifest.name}" and clear its stored Keychain secrets?`;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(prompt)) {
    return;
  }
  const pluginId = pl.manifest.id;
  testSeqById[pluginId] = (testSeqById[pluginId] ?? 0) + 1;
  if (testingPluginId.value === pluginId) {
    activeTestController?.abort();
    activeTestController = null;
    testingPluginId.value = null;
  }
  try {
    await uninstallPluginV2(pluginId);
    if (expandedPluginId.value === pluginId) expandedPluginId.value = null;
    if (pluginId in testResults.value) {
      const next = { ...testResults.value };
      delete next[pluginId];
      testResults.value = next;
    }
    toasts.info(isZh.value ? '已卸载插件并清理密钥' : 'Plugin uninstalled and secrets cleared');
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

function getTestableOpenApiPublisher(pl: InstalledPluginV2Info): PluginPublisherSpec | null {
  return (
    pl.manifest.publishers?.find(
      (p) => p.transport === 'openapi' && p.supportsConnectionTest === true,
    ) ?? null
  );
}

const validationByPluginId = computed<Record<string, ReturnType<typeof validatePublisherConfig>>>(() => {
  const map: Record<string, ReturnType<typeof validatePublisherConfig>> = {};
  for (const pl of installed.value) {
    const id = pl.manifest.id;
    map[id] = validatePublisherConfig(pl, {
      draftValues: draftConfigs.value[id] ?? {},
      draftSecrets: draftSecrets.value[id] ?? {},
      locale: settings.language,
    });
  }
  return map;
});

function validationForPlugin(pl: InstalledPluginV2Info) {
  return (
    validationByPluginId.value[pl.manifest.id] ??
    validatePublisherConfig(pl, {
      draftValues: draftConfigs.value[pl.manifest.id] ?? {},
      draftSecrets: draftSecrets.value[pl.manifest.id] ?? {},
      locale: settings.language,
    })
  );
}

function fieldIssueFor(pl: InstalledPluginV2Info, fieldKey: string): ConfigValidationIssue | null {
  const res = validationForPlugin(pl);
  const showRequired = Boolean(attemptedSubmitById.value[pl.manifest.id]);
  for (const issue of res.issues) {
    if (issue.fieldKey !== fieldKey) continue;
    if (issue.code === 'required' && !showRequired) continue;
    return issue;
  }
  return null;
}

function autoFixButtonLabel(fieldType: string, issue: ConfigValidationIssue): string {
  if (issue.suggestedLabel) return issue.suggestedLabel;
  // Defense-in-depth: never interpolate a secret value into visible DOM text.
  if (fieldType === 'secret') return isZh.value ? '一键修正' : 'Auto-fix';
  return t('publish.configAutoFixBtn', { value: issue.suggestedValue ?? '' });
}

function applySuggestedFieldValue(pl: InstalledPluginV2Info, fieldType: string, issue: ConfigValidationIssue) {
  if (issue.suggestedValue === undefined) return;
  const id = pl.manifest.id;
  if (fieldType === 'secret') {
    if (!draftSecrets.value[id]) draftSecrets.value[id] = {};
    draftSecrets.value[id][issue.fieldKey] = issue.suggestedValue;
  } else {
    if (!draftConfigs.value[id]) draftConfigs.value[id] = {};
    draftConfigs.value[id][issue.fieldKey] = issue.suggestedValue;
  }
}

async function copyTestDiagnosticLog(report?: string) {
  if (!report) return;
  try {
    try {
      await writeClipboardTextPlugin(report);
    } catch {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
      } else {
        throw new Error(isZh.value ? '当前环境无法写入剪贴板' : 'Clipboard write unavailable');
      }
    }
    toasts.success(t('publish.logCopiedToast'));
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function persistPluginForm(
  pl: InstalledPluginV2Info,
  isStale?: () => boolean,
): Promise<Record<string, unknown>> {
  const id = pl.manifest.id;
  const rawDraft = draftConfigs.value[id] ?? {};
  const configSnapshot: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawDraft)) {
    configSnapshot[k] = typeof v === 'string' ? v.trim() : v;
  }
  draftConfigs.value[id] = { ...configSnapshot };
  // Snapshot pending secrets BEFORE any await so concurrent user edits are not wiped.
  const secretEntries = Object.entries(draftSecrets.value[id] ?? {})
    .filter(([, val]) => Boolean(val && val.trim()))
    .map(([key, val]) => [key, val] as const);

  await savePluginConfig(id, configSnapshot);
  if (unmounted || isStale?.()) return configSnapshot;

  for (const [key, rawSecret] of secretEntries) {
    if (unmounted || isStale?.()) return configSnapshot;
    await setPluginSecret(id, key, rawSecret.trim());
    const liveSecrets = draftSecrets.value[id];
    if (liveSecrets && liveSecrets[key] === rawSecret) {
      liveSecrets[key] = '';
    }
  }
  return configSnapshot;
}

async function handleSavePluginForm(pl: InstalledPluginV2Info) {
  const id = pl.manifest.id;
  if (savingConfigId.value === id || testingPluginId.value === id) return;
  const validation = validationForPlugin(pl);
  const formatIssues = validation.issues.filter((i) => i.code !== 'required');
  if (formatIssues.length > 0) {
    attemptedSubmitById.value = { ...attemptedSubmitById.value, [id]: true };
    const sep = isZh.value ? '：' : ': ';
    toasts.error(`${t('publish.configFixBeforeSave')}${sep}${formatIssues[0].message}`);
    return;
  }
  savingConfigId.value = id;
  try {
    await persistPluginForm(pl);
    if (unmounted) return;
    // Clear stale test failure & validation banner after saving updated config.
    if (id in testResults.value) {
      const next = { ...testResults.value };
      delete next[id];
      testResults.value = next;
    }
    if (attemptedSubmitById.value[id]) {
      const nextAttempted = { ...attemptedSubmitById.value };
      delete nextAttempted[id];
      attemptedSubmitById.value = nextAttempted;
    }
    toasts.success(isZh.value ? '插件配置已保存（密钥已加密存入系统钥匙串）' : 'Plugin configuration saved');
    await refreshInstalled();
  } catch (err) {
    if (!unmounted) toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    if (!unmounted) savingConfigId.value = null;
  }
}

async function handleTestPluginConnection(pl: InstalledPluginV2Info) {
  const pub = getTestableOpenApiPublisher(pl);
  if (!pub) return;
  const id = pl.manifest.id;
  if (testingPluginId.value !== null || savingConfigId.value === id) return;

  const validation = validationForPlugin(pl);
  if (!validation.valid) {
    attemptedSubmitById.value = { ...attemptedSubmitById.value, [id]: true };
    const message = validation.issues.map((i) => i.message).join(isZh.value ? '；' : '; ');
    testResults.value = { ...testResults.value, [id]: { ok: false, message } };
    toasts.error(message);
    return;
  }

  // Snapshot any unsaved draft secrets for extra redaction before persistPluginForm clears them.
  const extraSecrets = Object.values(draftSecrets.value[id] ?? {})
    .map((v) => v.trim())
    .filter((v) => v.length >= 4);

  const seq = (testSeqById[id] ?? 0) + 1;
  testSeqById[id] = seq;
  const isStale = () => unmounted || seq !== testSeqById[id];
  const controller = new AbortController();
  activeTestController = controller;
  testingPluginId.value = id;

  const log = createPublishLogSession(
    {
      pluginId: id,
      pluginVersion: pl.manifest.version,
      publisherId: pub.id,
      publisherName: pub.name,
      transport: pub.transport,
      mode: 'test',
      assetCount: 0,
    },
    extraSecrets,
  );

  try {
    const configSnapshot = await persistPluginForm(pl, isStale);
    if (isStale()) return;
    await refreshInstalled();
    if (isStale()) return;
    log.info('load', `Reading plugin entrypoint ${pub.entry || 'main.js'}`);
    const script = await readPluginEntry(id, pub.entry || 'main.js');
    if (isStale()) return;
    const raw = (await runSandboxedAsyncPlugin(script, {
      pluginId: id,
      capabilities: pl.manifest.capabilities ?? [],
      config: configSnapshot,
      payload: {
        mode: 'test',
        title: '',
        markdown: '',
        html: '',
        plainText: '',
        tags: [],
        assets: [],
        publishMode: 'draft',
      },
      allowedAssetPaths: new Set<string>(),
      timeoutMs: 20_000,
      signal: controller.signal,
      rpc: {
        httpRequest: async (req) => {
          const method = (req.method || 'GET').toUpperCase();
          const safeUrl = redactPublishUrl(req.url);
          const t0 = Date.now();
          log.info('http:req', `${method} ${safeUrl}`);
          try {
            const resp = await pluginHttpRequest({
              ...req,
              pluginId: id,
              // Clamp below the 20s outer test timeout so Rust returns a clear HTTP/DNS error first.
              timeoutMs: Math.min(Math.max(Number(req.timeoutMs) || 15_000, 1_000), 15_000),
            });
            const elapsed = Date.now() - t0;
            if (!resp.ok) {
              const snippet = extractRedactedErrorSnippet(resp.body, extraSecrets);
              log.error(
                'http:res',
                `${method} ${safeUrl} failed${snippet ? ` — ${snippet}` : ''}`,
                { httpStatus: resp.status, durationMs: elapsed },
              );
            } else {
              const faultSnippet = /<name>faultString<\/name>/i.test(resp.body)
                ? extractRedactedErrorSnippet(resp.body, extraSecrets)
                : '';
              if (faultSnippet) {
                log.error('http:fault', `${method} ${safeUrl} XML-RPC fault — ${faultSnippet}`, {
                  httpStatus: resp.status,
                  durationMs: elapsed,
                });
              } else {
                log.info('http:res', `${method} ${safeUrl} OK (${resp.body.length} bytes)`, {
                  httpStatus: resp.status,
                  durationMs: elapsed,
                });
              }
            }
            return resp;
          } catch (err) {
            const elapsed = Date.now() - t0;
            log.error('http:err', `${method} ${safeUrl} — ${err instanceof Error ? err.message : String(err)}`, {
              durationMs: elapsed,
            });
            throw err;
          }
        },
        readAssetBase64: async () => {
          throw new Error('Asset reads are disabled during connection tests');
        },
        onPhase: (phase) => {
          if (!isStale()) log.info('sandbox', `phase -> ${phase}`);
        },
      },
    })) as { success?: boolean; message?: string } | null;
    if (isStale()) return;
    const ok = Boolean(raw && raw.success);
    const message = redactPublishText(
      String(
        raw?.message ||
          (ok
            ? (isZh.value ? '连接测试成功' : 'Connection test succeeded')
            : (isZh.value ? '连接测试失败' : 'Connection test failed')),
      ),
      extraSecrets,
      600,
    );
    if (ok) log.info('done', message);
    else log.error('done', message);
    const hint = ok ? undefined : inferPublishConfigHint(id, message, log.lastHttpStatus, settings.language);
    if (hint) log.info('hint', hint);
    const outcome = { success: ok, status: ok ? 'ok' : 'failed', message };
    log.persistToAppLog(outcome);
    const report = log.formatReport(outcome);
    testResults.value = { ...testResults.value, [id]: { ok, message, hint, logs: [...log.entries], report } };
    if (ok) toasts.success(message);
    else toasts.error(message);
  } catch (err) {
    if (controller.signal.aborted) {
      log.warn('cancelled', 'Connection test aborted before completion');
      log.persistToAppLog({
        success: false,
        status: 'cancelled',
        message: 'Connection test cancelled before completion',
      });
      return;
    }
    if (isStale()) return;
    const message = redactPublishText(err instanceof Error ? err.message : String(err), extraSecrets, 600);
    log.error('done', message);
    const hint = inferPublishConfigHint(id, message, log.lastHttpStatus, settings.language);
    if (hint) log.info('hint', hint);
    const outcome = { success: false, status: 'failed', message };
    log.persistToAppLog(outcome);
    const report = log.formatReport(outcome);
    testResults.value = { ...testResults.value, [id]: { ok: false, message, hint, logs: [...log.entries], report } };
    toasts.error(message);
  } finally {
    if (activeTestController === controller) {
      activeTestController = null;
    }
    if (!unmounted && testingPluginId.value === id && seq === testSeqById[id]) {
      testingPluginId.value = null;
    }
  }
}

async function handleClearSecret(pluginId: string, key: string) {
  if (testingPluginId.value === pluginId || savingConfigId.value === pluginId) return;
  try {
    await deletePluginSecret(pluginId, key);
    if (unmounted) return;
    toasts.info(isZh.value ? '已清除密钥' : 'Secret cleared');
    await refreshInstalled();
  } catch (err) {
    if (!unmounted) toasts.error(err instanceof Error ? err.message : String(err));
  }
}

function openPublishModal() {
  window.dispatchEvent(new CustomEvent('solomd:open-publish-modal'));
}

function installedVersionOf(id: string): string | null {
  return installed.value.find((p) => p.manifest.id === id)?.manifest.version ?? null;
}

const showInstalledPane = computed(() => props.activeTab !== 'marketplace');
const showMarketplacePane = computed(
  () =>
    props.activeTab === 'marketplace' ||
    (props.activeTab === 'all' && (marketplaceOpen.value || registryEntries.value.length > 0)),
);

function handleBrowseMarketplaceClick() {
  if (props.activeTab === 'installed') {
    emit('open-marketplace');
    return;
  }
  void loadMarketplace();
}

watch(
  () => props.activeTab,
  (tab) => {
    if (tab === 'marketplace' && registryEntries.value.length === 0 && !loadingRegistry.value) {
      void loadMarketplace();
    }
  },
);

onMounted(() => {
  void refreshInstalled();
  void refreshUnzoo();
  if (props.activeTab === 'marketplace') {
    void loadMarketplace();
  }
});
onBeforeUnmount(() => {
  unmounted = true;
  if (activeTestController) {
    activeTestController.abort();
    activeTestController = null;
  }
  if (launchTimer !== null) {
    clearTimeout(launchTimer);
    launchTimer = null;
  }
});
</script>

<template>
  <section data-cat="plugins" data-plugins="v2" class="pv2-section">
    <template v-if="showInstalledPane">
    <h3 class="settings__group-title">
      {{ isZh ? '插件生态 v2 与社交媒体发布（独立插件仓 + Unzoo 整合）' : 'Plugin Ecosystem v2 & Social Publishers (Standalone Registry + Unzoo)' }}
    </h3>
    <p class="setting-hint">
      {{ isZh
        ? '社交媒体发布器等外部插件独立托管于 zhitongblog/solomd-plugins（支持 SHA-256 校验、系统钥匙串密钥注入与域名白名单）。高风控平台（小红书/今日头条/知乎/掘金/番茄）可无缝对接本地 Unzoo Browser。'
        : 'External plugins (including social/blog publishers) live in the standalone zhitongblog/solomd-plugins repository with SHA-256 verification, OS Keychain secret injection, domain allowlists, and optional local Unzoo Browser automation.' }}
    </p>

    <!-- #987 — Action bar only shown in combined search mode (`activeTab === 'all'`);
         in tabbed mode, local install / dev-link live under Marketplace and Publish lives in the top-right header. -->
    <div v-if="props.activeTab === 'all'" class="pv2-actions">
      <button type="button" class="pv2-btn pv2-btn--primary" :disabled="batchInstallProgress !== null" @click="handleBrowseMarketplaceClick">
        {{ isZh ? '浏览在线插件市场' : 'Browse Plugin Marketplace' }}
      </button>
      <button type="button" class="pv2-btn" :disabled="installingId !== null || batchInstallProgress !== null" @click="handleInstallFromArchive">
        {{ isZh ? '安装本地 .solomd-plugin…' : 'Install .solomd-plugin…' }}
      </button>
      <button type="button" class="pv2-btn" :disabled="installingId !== null || batchInstallProgress !== null" @click="handleLinkDevFolder">
        {{ isZh ? '挂载本地开发目录…' : 'Link Local Dev Folder…' }}
      </button>
      <button type="button" class="pv2-btn" @click="openPublishModal">
        {{ isZh ? '发布...' : 'Publish...' }}
      </button>
    </div>

    <!-- Unzoo Browser integration box -->
    <div class="pv2-card pv2-unzoo">
      <div class="pv2-card__row">
        <div class="pv2-status">
          <span
            class="pv2-dot"
            :class="unzoo?.connected ? 'pv2-dot--ok' : unzoo?.installedPath ? 'pv2-dot--warn' : 'pv2-dot--idle'"
          />
          <strong>Unzoo Browser</strong>
          <span class="pv2-muted">
            <template v-if="unzoo?.connected">
              {{ isZh ? `已连接 (${unzoo.version || 'v2'}) · ${unzoo.profiles.length} 个账号配置 · ${unzoo.plugins.length} 个原生插件` : `Connected (${unzoo.version || 'v2'}) · ${unzoo.profiles.length} profile(s) · ${unzoo.plugins.length} plugin(s)` }}
            </template>
            <template v-else-if="isAppStoreRestricted">
              {{ isZh ? 'App Store 沙盒版仅支持 OpenAPI 类发布插件与剪贴板降级模式' : 'App Store edition supports OpenAPI publishers and clipboard fallback' }}
            </template>
            <template v-else-if="checkingUnzoo && !unzoo">
              {{ isZh ? '正在检测本机 Unzoo Browser…' : 'Checking local Unzoo Browser…' }}
            </template>
            <template v-else-if="unzoo?.installedPath">
              {{ isZh ? '已安装但未启动（启动后可解锁小红书 / 今日头条 / 知乎 / 掘金 / 番茄自动填表与传图）' : 'Installed but not running (launch to unlock Xiaohongshu / Toutiao / Zhihu / Juejin auto-fill)' }}
            </template>
            <template v-else-if="unzoo">
              {{ isZh ? '未安装（小红书 / 今日头条 / 知乎 / 掘金 / 番茄全自动填表与传图推荐，可选）' : 'Not installed (optional companion browser for Xiaohongshu / Toutiao / Zhihu / Juejin auto-publish)' }}
            </template>
            <template v-else>
              {{ isZh ? '无法连接本机 Unzoo 网关（点击「重新检测」重试）' : 'Unable to reach local Unzoo gateway (click Check to retry)' }}
            </template>
          </span>
        </div>
        <div class="pv2-inline-btns">
          <button
            v-if="canLaunchUnzoo"
            type="button"
            class="pv2-btn pv2-btn--primary"
            @click="handleLaunchUnzoo"
          >
            {{ isZh ? '启动 Unzoo' : 'Launch Unzoo' }}
          </button>
          <button
            v-if="canShowUnzooDownload"
            type="button"
            class="pv2-btn pv2-btn--primary"
            @click="openUnzooDownload"
          >
            {{ isZh ? '免费下载 Unzoo Browser →' : 'Download Unzoo Browser →' }}
          </button>
          <button type="button" class="pv2-btn" :disabled="checkingUnzoo" @click="refreshUnzoo">
            {{ checkingUnzoo ? '…' : (isZh ? '重新检测' : 'Check') }}
          </button>
        </div>
      </div>

      <!-- Why Unzoo explanation card (auto-expanded when Unzoo isn't installed; hidden on App Store) -->
      <details
        v-if="!isAppStoreRestricted && Boolean(unzoo)"
        class="pv2-why-unzoo"
        :open="canShowUnzooDownload"
      >
        <summary class="pv2-why-unzoo__summary">
          {{ isZh ? '为什么需要 Unzoo Browser？（而不是内置浏览器或 Playwright）' : 'Why use Unzoo Browser? (instead of bundled Chromium or Playwright)' }}
        </summary>
        <ul class="pv2-why-unzoo__list">
          <li>
            <strong>{{ isZh ? '主流平台不开放 API' : 'No public posting APIs' }}：</strong>
            {{ isZh
              ? '小红书、知乎、今日头条、稀土掘金、番茄小说均未对个人开放官方发帖/传图 API，只能经由浏览器填表与传图。'
              : 'Platforms like Xiaohongshu, Zhihu, Toutiao, Juejin, and Fanqie do not offer public personal publishing APIs and require real browser sessions.' }}
          </li>
          <li>
            <strong>{{ isZh ? '保持 SoloMD 轻量纯净 (~8MB)' : 'Keeps SoloMD lightweight (~8MB)' }}：</strong>
            {{ isZh
              ? '不把 300MB+ 的 Chromium / Playwright 内核硬塞进 SoloMD，不发帖的用户零体积、零内存负担。'
              : 'Avoids bundling a 300MB+ Chromium/Playwright runtime inside SoloMD so non-publishing writers pay zero bloat.' }}
          </li>
          <li>
            <strong>{{ isZh ? '真实登录态 + 抗风控 + 多账号隔离' : 'Real sessions, anti-bot safety & multi-profiles' }}：</strong>
            {{ isZh
              ? 'Unzoo 是反检测 Chromium 浏览器，直接复用你正常的扫码登录态与 Human Mode 真人轨迹（SoloMD 不碰你的平台密码），比 Playwright 自动化脚本更稳、不易触发滑块或限流，还支持多账号 Profile 隔离。'
              : 'Unzoo reuses your real logged-in browser profiles with Human Mode input (SoloMD never touches your platform passwords), avoiding headless automation bot flags and supporting isolated multi-account profiles.' }}
          </li>
          <li>
            <strong>{{ isZh ? '完全可选，绝不强绑' : 'Completely optional' }}：</strong>
            {{ isZh
              ? '博客园 / 微信公众号 / WordPress 走官方 OpenAPI，无需 Unzoo；其他平台不装 Unzoo 也能一键「复制排版 + 打开网页」手动粘贴。'
              : 'CNBlogs, WeChat MP, and WordPress work via official OpenAPI without Unzoo; other platforms still offer one-click copy + open-page fallback.' }}
          </li>
        </ul>
      </details>

      <div v-if="!isAppStoreRestricted" class="pv2-endpoint-row">
        <span class="pv2-muted">{{ isZh ? '网关地址' : 'Gateway' }}</span>
        <input
          v-model="unzooEndpointInput"
          type="text"
          class="pv2-input"
          placeholder="http://127.0.0.1:9399"
          spellcheck="false"
          @change="refreshUnzoo"
        />
      </div>
    </div>

    </template>

    <!-- Online Marketplace drawer / tab -->
    <div v-if="showMarketplacePane" class="pv2-card">
      <div class="pv2-card__row" style="margin-bottom: 8px;">
        <strong>{{ isZh ? '在线插件市场' : 'Plugin Marketplace' }}</strong>
        <div class="pv2-inline-btns">
          <button
            v-if="props.activeTab === 'marketplace'"
            type="button"
            class="pv2-btn"
            data-testid="pv2-install-archive-btn"
            :disabled="installingId !== null || batchInstallProgress !== null"
            @click="handleInstallFromArchive"
          >
            {{ isZh ? '安装本地 .solomd-plugin…' : 'Install .solomd-plugin…' }}
          </button>
          <button
            v-if="props.activeTab === 'marketplace'"
            type="button"
            class="pv2-btn"
            data-testid="pv2-link-dev-btn"
            :disabled="installingId !== null || batchInstallProgress !== null"
            @click="handleLinkDevFolder"
          >
            {{ isZh ? '挂载本地开发目录…' : 'Link Local Dev Folder…' }}
          </button>
          <input
            v-model="customRegistryInput"
            type="text"
            class="pv2-input"
            style="width: 200px;"
            :placeholder="isZh ? '自定义 registry.json 地址（可选）' : 'Custom registry.json URL (optional)'"
            spellcheck="false"
          />
          <button type="button" class="pv2-btn" :disabled="loadingRegistry || batchInstallProgress !== null" @click="loadMarketplace">
            ↻
          </button>
          <button v-if="props.activeTab === 'all'" type="button" class="pv2-btn" @click="marketplaceOpen = false">✕</button>
        </div>
      </div>
      <p v-if="registrySource" class="pv2-muted" style="margin: 0 0 8px; font-size: 11px;">
        {{ registrySource }}
      </p>
      <div v-if="loadingRegistry" class="pv2-muted">
        {{ isZh ? '正在拉取插件目录…' : 'Fetching plugin registry…' }}
      </div>
      <div v-else-if="registryError" class="pv2-err">
        {{ registryError }}
      </div>
      <div v-else class="pv2-list">
        <div v-if="registryEntries.length > 1" class="pv2-batch-bar">
          <span class="pv2-muted">
            <template v-if="batchInstallProgress">
              {{
                batchInstallProgress.done >= batchInstallProgress.total
                  ? (isZh ? `正在刷新已安装列表 (${batchInstallProgress.total}/${batchInstallProgress.total})…` : `Refreshing installed plugins (${batchInstallProgress.total}/${batchInstallProgress.total})…`)
                  : isZh
                    ? `正在批量安装 (${batchInstallProgress.done + 1}/${batchInstallProgress.total})：${batchInstallProgress.currentName}…`
                    : `Installing (${batchInstallProgress.done + 1}/${batchInstallProgress.total}): ${batchInstallProgress.currentName}…`
              }}
            </template>
            <template v-else-if="uninstalledRegistryEntries.length > 0">
              {{
                isZh
                  ? `共 ${registryEntries.length} 个官方发布器，还有 ${uninstalledRegistryEntries.length} 个未安装/可更新`
                  : `${registryEntries.length} official plugins (${uninstalledRegistryEntries.length} available to install/update)`
              }}
            </template>
            <template v-else>
              {{ isZh ? `全部 ${registryEntries.length} 个官方发布器均已是最新版本 ✓` : `All ${registryEntries.length} official plugins are up to date ✓` }}
            </template>
          </span>
          <button
            v-if="batchInstallProgress !== null || uninstalledRegistryEntries.length > 0"
            type="button"
            class="pv2-btn pv2-btn--primary"
            :disabled="installingId !== null || batchInstallProgress !== null"
            @click="handleInstallAllFromRegistry"
          >
            {{
              batchInstallProgress
                ? (isZh ? `安装中 (${batchInstallProgress.done}/${batchInstallProgress.total})…` : `Installing (${batchInstallProgress.done}/${batchInstallProgress.total})…`)
                : (isZh ? `一键安装全部 (${uninstalledRegistryEntries.length})` : `Install All (${uninstalledRegistryEntries.length})`)
            }}
          </button>
        </div>
        <!-- Search + Category Filter Pills for 28+ publishers -->
        <div v-if="registryEntries.length > 0" class="pv2-market-toolbar">
          <div class="pv2-market-search-wrap">
            <input
              v-model="marketplaceSearch"
              type="search"
              class="pv2-input pv2-market-search"
              :placeholder="isZh ? `搜索 ${registryEntries.length} 个插件（如 X、小红书、微信公众号、CSDN…）` : `Search ${registryEntries.length} publishers (X, Instagram, Substack, WeChat…)`"
              :aria-label="isZh ? '搜索插件市场' : 'Search plugin marketplace'"
              spellcheck="false"
            />
            <button
              v-if="marketplaceSearch"
              type="button"
              class="pv2-market-clear"
              :aria-label="isZh ? '清空搜索' : 'Clear search'"
              @click="marketplaceSearch = ''"
            >✕</button>
          </div>
          <div class="pv2-filter-pills" role="tablist" :aria-label="isZh ? '插件分类筛选' : 'Filter plugins'">
            <button
              v-for="pill in marketplaceFilterPills"
              :key="pill.id"
              type="button"
              role="tab"
              class="pv2-pill"
              :class="{ 'pv2-pill--active': marketplaceCategory === pill.id }"
              :aria-selected="marketplaceCategory === pill.id"
              @click="marketplaceCategory = pill.id"
            >
              <span>{{ pill.label }}</span>
              <span class="pv2-pill__count">{{ pill.count }}</span>
            </button>
          </div>
        </div>

        <div v-if="filteredRegistryEntries.length === 0" class="pv2-empty-filter">
          <div class="pv2-empty-filter__text">
            <strong>
              {{
                marketplaceSearch.trim()
                  ? (isZh ? `未找到「${marketplaceSearch.trim()}」相关插件` : `No plugin matching "${marketplaceSearch.trim()}" yet`)
                  : (isZh ? '当前筛选下暂无插件' : 'No matching plugins in this category')
              }}
            </strong>
            <span class="pv2-muted">
              {{
                isZh
                  ? 'SoloMD 插件市场开放共创：1 个 JSON/JS 或 10 行 YAML Skill 即可上架，全端热更新分发并永久署名回链。'
                  : 'Co-create with us: ship a publisher plugin or 10-line YAML Skill — auto-distributed to all users with permanent creator credit.'
              }}
            </span>
          </div>
          <div class="pv2-inline-btns">
            <button type="button" class="pv2-btn pv2-btn--xs" @click="resetMarketplaceFilters">
              {{ isZh ? '重置筛选' : 'Reset Filters' }}
            </button>
            <button
              type="button"
              class="pv2-btn pv2-btn--xs pv2-btn--primary"
              @click="openExternalSafe(buildSubmitPluginUrl(marketplaceSearch))"
            >
              {{ isZh ? '提交平台需求 / 投稿' : 'Request / Submit Plugin' }}
            </button>
            <button
              type="button"
              class="pv2-btn pv2-btn--xs"
              @click="openExternalSafe(PLUGINS_AI_GUIDE_URL)"
            >
              {{ isZh ? 'AI 3 分钟开发指南 →' : '3-Min AI Guide →' }}
            </button>
          </div>
        </div>
        <div v-else class="pv2-grid">
          <div
            v-for="entry in filteredRegistryEntries"
            :key="entry.id"
            class="pv2-item pv2-item--grid"
            :class="{ 'pv2-item--installed': installedVersionOf(entry.id) === entry.version }"
          >
            <div class="pv2-item__head">
              <div class="pv2-item__title-wrap">
                <strong class="pv2-item__name">{{ entry.name }}</strong>
                <span class="pv2-tag">v{{ entry.version }}</span>
              </div>
              <span
                v-if="installedVersionOf(entry.id) === entry.version"
                class="pv2-badge pv2-badge--ok"
              >
                {{ isZh ? '已安装 ✓' : 'Installed ✓' }}
              </span>
            </div>
            <div class="pv2-item__badges">
              <span
                class="pv2-badge"
                :class="entry.requiresUnzoo ? 'pv2-badge--unzoo' : 'pv2-badge--openapi'"
              >
                {{ entry.requiresUnzoo ? 'Unzoo' : 'OpenAPI' }}
              </span>
              <span class="pv2-badge pv2-badge--region">
                {{ classifyPluginRegion(entry) === 'china' ? (isZh ? '国内' : 'CN') : (isZh ? '海外' : 'Global') }}
              </span>
            </div>
            <div class="pv2-item__author-row">
              <button
                v-if="safeCreatorHomepageUrl(entry.homepage)"
                type="button"
                class="pv2-author pv2-author--link"
                :title="`${entry.author || 'SoloMD Official'} (${safeCreatorHomepageUrl(entry.homepage)})`"
                @click="openExternalSafe(entry.homepage)"
              >
                by {{ entry.author || 'SoloMD Official' }} ↗
              </button>
              <span
                v-else
                class="pv2-author"
                :title="entry.author || 'SoloMD Official'"
              >
                by {{ entry.author || 'SoloMD Official' }}
              </span>
            </div>
            <p v-if="entry.description" class="pv2-desc">{{ entry.description }}</p>
            <div class="pv2-item__foot">
              <div v-if="entry.allowedDomains && entry.allowedDomains.length" class="pv2-caps pv2-caps--compact">
                <code v-for="d in entry.allowedDomains.slice(0, 2)" :key="d">{{ d }}</code>
                <code v-if="entry.allowedDomains.length > 2">+{{ entry.allowedDomains.length - 2 }}</code>
              </div>
              <button
                type="button"
                class="pv2-btn"
                :class="installedVersionOf(entry.id) === entry.version ? '' : 'pv2-btn--primary'"
                :disabled="installingId !== null || batchInstallProgress !== null"
                @click="handleInstallFromRegistry(entry)"
              >
                {{
                  installingId === entry.id
                    ? (isZh ? '安装中…' : 'Installing…')
                    : installedVersionOf(entry.id) === entry.version
                      ? (isZh ? '重装' : 'Reinstall')
                      : installedVersionOf(entry.id)
                        ? (isZh ? '更新' : 'Update')
                        : (isZh ? '安装' : 'Install')
                }}
              </button>
            </div>
          </div>
        </div>

        <!-- Creator Recruitment Banner -->
        <div v-if="registryEntries.length > 0" class="pv2-recruit-banner">
          <div class="pv2-recruit-banner__copy">
            <strong>
              {{ isZh ? '🚀 招募插件与 Skill 共创者' : '🚀 Co-Create Plugins & Agent Skills' }}
            </strong>
            <span class="pv2-muted">
              {{
                isZh
                  ? '用 AI 提示词 3 分钟即可生成新平台发布器或单文件 YAML Skill；合并即享全端热更新分发、卡片永久署名回链与官网鸣谢墙。'
                  : 'Build a publisher or 10-line YAML Skill in 3 minutes with our AI prompt pack — get instant distribution, permanent card attribution, and Release Notes credit.'
              }}
            </span>
          </div>
          <div class="pv2-inline-btns">
            <button type="button" class="pv2-btn pv2-btn--xs pv2-btn--primary" @click="openExternalSafe(PLUGINS_WANTED_URL)">
              {{ isZh ? '查看认领悬赏榜' : 'Wanted List' }}
            </button>
            <button type="button" class="pv2-btn pv2-btn--xs" @click="openExternalSafe(PLUGINS_AI_GUIDE_URL)">
              {{ isZh ? 'AI 开发指南' : 'AI Guide' }}
            </button>
            <button type="button" class="pv2-btn pv2-btn--xs" @click="openExternalSafe(PLUGINS_SUBMIT_SKILL_URL)">
              {{ isZh ? '投稿 Skill' : 'Submit Skill' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Installed v2 plugins -->
    <template v-if="showInstalledPane">
    <div v-if="loadingInstalled" class="pv2-muted">
      {{ isZh ? '正在加载已安装插件…' : 'Loading installed plugins…' }}
    </div>
    <div v-else-if="installed.length > 0" class="pv2-list" style="margin-top: 8px;">
      <div v-for="pl in installed" :key="pl.manifest.id" class="pv2-card">
        <div class="pv2-card__row">
          <div class="pv2-item__info">
            <div>
              <strong>{{ pl.manifest.name }}</strong>
              <span class="pv2-tag">v{{ pl.manifest.version }}</span>
              <span v-if="pl.source === 'dev-link'" class="pv2-tag pv2-tag--accent">Dev Link</span>
              <span v-if="pl.manifest.requiresUnzoo" class="pv2-tag">Unzoo</span>
            </div>
            <p v-if="pl.manifest.description" class="pv2-desc">{{ pl.manifest.description }}</p>
            <div class="pv2-caps">
              <code v-for="cap in pl.manifest.capabilities" :key="cap">{{ cap }}</code>
              <code v-for="dom in pl.manifest.permissions.allowedDomains" :key="dom">🌐 {{ dom }}</code>
            </div>
          </div>
          <div class="pv2-inline-btns">
            <button
              v-if="pl.manifest.config?.fields?.length"
              type="button"
              class="pv2-btn"
              @click="expandedPluginId = expandedPluginId === pl.manifest.id ? null : pl.manifest.id"
            >
              {{ expandedPluginId === pl.manifest.id ? (isZh ? '收起配置' : 'Hide') : (isZh ? '配置' : 'Configure') }}
            </button>
            <button
              type="button"
              class="pv2-btn"
              :disabled="installingId !== null || batchInstallProgress !== null || savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
              @click="handleUninstall(pl)"
            >
              {{ pl.source === 'dev-link' ? (isZh ? '取消挂载' : 'Unlink') : (isZh ? '卸载' : 'Uninstall') }}
            </button>
          </div>
        </div>

        <!-- Declarative config form -->
        <div v-if="expandedPluginId === pl.manifest.id" class="pv2-form">
          <div v-for="field in pl.manifest.config.fields" :key="field.key" class="pv2-form__field">
            <label class="pv2-form__label">
              {{ field.label }}
              <span v-if="field.required" style="color: var(--danger, #ef4444);">*</span>
              <span
                v-if="field.type === 'secret' && pl.configuredSecrets.includes(field.key)"
                class="pv2-tag"
                style="margin-left: 6px;"
              >
                {{ isZh ? '已安全保存于钥匙串' : 'Saved in Keychain' }}
              </span>
            </label>

            <div v-if="field.type === 'secret'" class="pv2-inline-btns">
              <input
                v-model="draftSecrets[pl.manifest.id][field.key]"
                type="password"
                class="pv2-input"
                :class="{ 'pv2-input--invalid': Boolean(fieldIssueFor(pl, field.key)) }"
                style="flex: 1;"
                :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
                :placeholder="pl.configuredSecrets.includes(field.key) ? (isZh ? '••••••••（留空保持不变）' : '•••••••• (leave blank to keep)') : (field.placeholder || '')"
                autocomplete="off"
              />
              <button
                v-if="pl.configuredSecrets.includes(field.key)"
                type="button"
                class="pv2-btn"
                :disabled="testingPluginId === pl.manifest.id || savingConfigId === pl.manifest.id"
                @click="handleClearSecret(pl.manifest.id, field.key)"
              >
                {{ isZh ? '清除' : 'Clear' }}
              </button>
            </div>

            <label v-else-if="field.type === 'boolean'" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px;">
              <input
                v-model="draftConfigs[pl.manifest.id][field.key]"
                type="checkbox"
                :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
              />
              <span>{{ field.description || field.label }}</span>
            </label>

            <select
              v-else-if="field.type === 'select'"
              v-model="draftConfigs[pl.manifest.id][field.key]"
              class="pv2-input"
              :class="{ 'pv2-input--invalid': Boolean(fieldIssueFor(pl, field.key)) }"
              :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
            >
              <option v-for="opt in field.options || []" :key="opt" :value="opt">{{ opt }}</option>
            </select>

            <textarea
              v-else-if="field.type === 'textarea'"
              v-model="(draftConfigs[pl.manifest.id][field.key] as string)"
              rows="3"
              class="pv2-input"
              :class="{ 'pv2-input--invalid': Boolean(fieldIssueFor(pl, field.key)) }"
              :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
              :placeholder="field.placeholder || ''"
            />

            <input
              v-else
              v-model="(draftConfigs[pl.manifest.id][field.key] as string)"
              :type="field.type === 'number' ? 'number' : 'text'"
              class="pv2-input"
              :class="{ 'pv2-input--invalid': Boolean(fieldIssueFor(pl, field.key)) }"
              :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
              :placeholder="field.placeholder || ''"
              spellcheck="false"
            />
            <div v-if="fieldIssueFor(pl, field.key)" class="pv2-field-err" role="alert">
              <span>{{ fieldIssueFor(pl, field.key)!.message }}</span>
              <button
                v-if="fieldIssueFor(pl, field.key)!.suggestedValue !== undefined"
                type="button"
                class="pv2-btn pv2-btn--xs"
                :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
                @click="applySuggestedFieldValue(pl, field.type, fieldIssueFor(pl, field.key)!)"
              >
                {{ autoFixButtonLabel(field.type, fieldIssueFor(pl, field.key)!) }}
              </button>
            </div>
          </div>

          <div class="pv2-form__actions">
            <button
              v-if="getTestableOpenApiPublisher(pl)"
              type="button"
              class="pv2-btn"
              data-testid="plugin-test-btn"
              :disabled="testingPluginId !== null || savingConfigId === pl.manifest.id"
              @click="handleTestPluginConnection(pl)"
            >
              {{ testingPluginId === pl.manifest.id ? (isZh ? '测试中…' : 'Testing…') : (isZh ? '测试连接' : 'Test Connection') }}
            </button>
            <button
              type="button"
              class="pv2-btn pv2-btn--primary"
              :disabled="savingConfigId === pl.manifest.id || testingPluginId === pl.manifest.id"
              @click="handleSavePluginForm(pl)"
            >
              {{ savingConfigId === pl.manifest.id ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存配置' : 'Save Config') }}
            </button>
          </div>
          <div
            v-if="testResults[pl.manifest.id]"
            class="pv2-test-result"
            :class="testResults[pl.manifest.id].ok ? 'pv2-test-result--ok' : 'pv2-test-result--err'"
            role="status"
          >
            <div>
              <strong>{{ testResults[pl.manifest.id].ok ? (isZh ? '✓ 测试通过：' : '✓ Connected: ') : (isZh ? '✕ 测试失败：' : '✕ Failed: ') }}</strong>
              <span>{{ testResults[pl.manifest.id].message }}</span>
            </div>
            <p v-if="!testResults[pl.manifest.id].ok && testResults[pl.manifest.id].hint" class="pv2-test-hint">
              {{ testResults[pl.manifest.id].hint }}
            </p>
            <details
              v-if="testResults[pl.manifest.id].logs && testResults[pl.manifest.id].logs!.length > 0"
              class="pv2-log-details"
              :open="!testResults[pl.manifest.id].ok"
            >
              <summary class="pv2-log-details__summary">
                {{ t('publish.testLogTitle', { count: testResults[pl.manifest.id].logs!.length }) }}
              </summary>
              <div class="pv2-log-details__bar">
                <span class="pv2-muted">{{ t('publish.diagnosticRedactedNote') }}</span>
                <button
                  v-if="testResults[pl.manifest.id].report"
                  type="button"
                  class="pv2-btn pv2-btn--xs"
                  @click="copyTestDiagnosticLog(testResults[pl.manifest.id].report)"
                >
                  {{ t('publish.copyLogBtn') }}
                </button>
              </div>
              <pre class="pv2-log-pre">{{ testResults[pl.manifest.id].report }}</pre>
            </details>
          </div>
        </div>
      </div>
    </div>
    </template>
  </section>
</template>

<style scoped>
.pv2-section {
  gap: 8px;
}
.pv2-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.pv2-btn {
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--r-sm);
  border: var(--bd-hair);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), filter var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.pv2-btn:hover:not(:disabled) {
  background: var(--fill-1);
}
.pv2-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.pv2-btn--primary {
  background: var(--accent-strong, var(--accent));
  border-color: transparent;
  color: var(--accent-strong-fg, var(--accent-fg, #fff));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 1px 3px color-mix(in srgb, var(--accent) 28%, transparent);
}
.pv2-btn--primary:hover:not(:disabled) {
  background: var(--accent-strong, var(--accent));
  filter: brightness(1.06);
}
.pv2-card {
  padding: 12px 14px;
  border: var(--bd-hair);
  border-radius: var(--r-lg);
  background: var(--bg-elev, var(--bg));
  box-shadow: var(--sh-card);
}
.pv2-card__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.pv2-status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  flex-wrap: wrap;
}
.pv2-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.pv2-dot--ok {
  background: #22c55e;
}
.pv2-dot--warn {
  background: #f59e0b;
}
.pv2-dot--idle {
  background: #94a3b8;
}
.pv2-why-unzoo {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px dashed var(--border);
  background: var(--bg);
  font-size: 12px;
  color: var(--text-2);
}
.pv2-why-unzoo__summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text);
  user-select: none;
}
.pv2-why-unzoo__list {
  margin: 8px 0 2px;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  line-height: 1.5;
}
.pv2-why-unzoo__list strong {
  color: var(--text);
}
.pv2-endpoint-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.pv2-endpoint-row > .pv2-muted {
  white-space: nowrap;
  flex-shrink: 0;
}
.pv2-inline-btns {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.pv2-input {
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  width: 100%;
  box-sizing: border-box;
}
.pv2-muted {
  color: var(--text-2);
  font-size: 12px;
}
.pv2-err {
  color: var(--danger, #ef4444);
  font-size: 12px;
}
.pv2-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pv2-batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px dashed var(--accent);
  background: color-mix(in srgb, var(--accent) 7%, var(--bg));
}
.pv2-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
.pv2-market-toolbar {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pv2-market-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.pv2-market-search {
  padding-right: 28px;
}
.pv2-market-clear {
  position: absolute;
  right: 6px;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pv2-market-clear:hover {
  background: var(--fill-1);
  color: var(--text);
}
.pv2-filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.pv2-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: var(--r-full);
  border: var(--bd-hair);
  background: var(--bg);
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.pv2-pill:hover {
  background: var(--fill-1);
  color: var(--text);
}
.pv2-pill--active {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent-text, var(--accent));
  font-weight: 600;
}
.pv2-pill__count {
  font-size: 10.5px;
  opacity: 0.78;
  font-variant-numeric: tabular-nums;
}
.pv2-empty-filter {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px 14px;
  text-align: center;
  border: 1px dashed color-mix(in srgb, var(--accent) 42%, var(--border));
  border-radius: var(--r-lg);
  background: color-mix(in srgb, var(--accent) 4%, var(--bg));
}
.pv2-empty-filter__text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 440px;
  font-size: 12.5px;
}
.pv2-empty-filter .pv2-inline-btns {
  justify-content: center;
}
.pv2-item__author-row {
  display: flex;
  align-items: center;
  min-width: 0;
}
.pv2-author {
  font-size: 10.5px;
  color: var(--text-3);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.pv2-author--link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--accent-text, var(--accent));
  cursor: pointer;
  font-family: inherit;
}
.pv2-author--link:hover {
  text-decoration: underline;
}
.pv2-recruit-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 4px;
  padding: 11px 13px;
  border-radius: var(--r-lg);
  border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--border));
  background: color-mix(in srgb, var(--accent) 6%, var(--bg));
  box-shadow: var(--sh-card);
}
.pv2-recruit-banner__copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 260px;
  min-width: 0;
  font-size: 12px;
}
.pv2-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(236px, 1fr));
  gap: 8px;
}
.pv2-item--grid {
  flex-direction: column;
  align-items: stretch;
  justify-content: space-between;
  gap: 6px;
  padding: 11px 12px;
  border: var(--bd-hair);
  box-shadow: var(--sh-card);
  transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.pv2-item--grid:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  box-shadow: var(--sh-2);
  transform: translateY(-1px);
}
.pv2-item--installed {
  border-color: color-mix(in srgb, var(--success, #3a9d4e) 40%, var(--border));
  background: color-mix(in srgb, var(--success, #3a9d4e) 5%, var(--bg));
}
.pv2-item__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}
.pv2-item__title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}
.pv2-item__name {
  font-size: 12.5px;
  line-height: 1.3;
}
.pv2-item__badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.pv2-badge {
  display: inline-flex;
  align-items: center;
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--r-full);
  white-space: nowrap;
}
.pv2-badge--ok {
  background: color-mix(in srgb, var(--success, #3a9d4e) 16%, transparent);
  color: var(--success, #3a9d4e);
}
.pv2-badge--openapi {
  background: color-mix(in srgb, var(--success, #3a9d4e) 12%, transparent);
  color: var(--success, #3a9d4e);
}
.pv2-badge--unzoo {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--accent-text, var(--accent));
}
.pv2-badge--region {
  background: var(--fill-1);
  color: var(--text-2);
}
.pv2-item__foot {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  margin-top: auto;
  padding-top: 4px;
}
.pv2-caps--compact {
  margin-top: 0;
  flex: 1 1 auto;
  min-width: 0;
}
.pv2-item__info {
  flex: 1;
  min-width: 0;
}
.pv2-desc {
  margin: 2px 0 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.pv2-tag {
  display: inline-block;
  margin-left: 6px;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border);
  color: var(--text-2);
}
.pv2-tag--accent {
  border-color: var(--accent);
  color: var(--accent-text, var(--accent));
}
.pv2-caps {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 5px;
}
.pv2-caps code {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--text-2);
}
.pv2-form {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pv2-form__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pv2-form__label {
  font-size: 12px;
  font-weight: 600;
}
.pv2-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
.pv2-test-result {
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.45;
  word-break: break-word;
}
.pv2-test-result--ok {
  border: 1px solid color-mix(in srgb, #22c55e 45%, var(--border));
  background: color-mix(in srgb, #22c55e 12%, var(--bg));
  color: var(--text);
}
.pv2-test-result--err {
  border: 1px solid color-mix(in srgb, #ef4444 45%, var(--border));
  background: color-mix(in srgb, #ef4444 12%, var(--bg));
  color: var(--text);
}
.pv2-input--invalid {
  border-color: var(--danger, #ef4444);
}
.pv2-field-err {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--danger, #ef4444);
}
.pv2-btn--xs {
  font-size: 11px;
  padding: 2px 8px;
}
.pv2-test-hint {
  margin: 4px 0 0;
  font-size: 11.5px;
  color: var(--text-2);
}
.pv2-log-details {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
  font-size: 11.5px;
}
.pv2-log-details__summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text-2);
  user-select: none;
}
.pv2-log-details__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 5px 0;
  flex-wrap: wrap;
}
.pv2-log-pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  line-height: 1.45;
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}
</style>
