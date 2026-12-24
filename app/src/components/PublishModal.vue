<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { useTabsStore } from '../stores/tabs';
import { useWorkspaceStore } from '../stores/workspace';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import {
  getUnzooStatus,
  launchUnzooBrowser,
  listInstalledPluginsV2,
  type InstalledPluginV2Info,
  type PluginPublisherSpec,
  type UnzooStatus,
} from '../lib/plugin-v2';
import {
  executePublish,
  extractLocalImageRefs,
  extractNotePublishMeta,
  preparePublishPayload,
  recordPublishInFrontmatter,
  type PublishResult,
} from '../lib/publish-pipeline';

interface PublisherOption {
  key: string;
  plugin: InstalledPluginV2Info;
  publisher: PluginPublisherSpec;
}

const open = defineModel<boolean>({ required: true });
const tabs = useTabsStore();
const workspace = useWorkspaceStore();
const settings = useSettingsStore();
const toasts = useToastsStore();

const isZh = computed(() => (settings.language || '').startsWith('zh'));

const loading = ref(false);
const publishing = ref(false);
const launchingUnzoo = ref(false);
const plugins = ref<InstalledPluginV2Info[]>([]);
const unzoo = ref<UnzooStatus | null>(null);
const selectedKey = ref('');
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
const tagsInput = ref('');
const publishMode = ref<'draft' | 'publish'>('draft');
const writeBackFrontmatter = ref(true);

const progressPercent = ref(0);
const progressMessage = ref('');
const publishResult = ref<PublishResult | null>(null);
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

const activeOption = computed<PublisherOption | null>(() => {
  if (!publisherOptions.value.length) return null;
  return (
    publisherOptions.value.find((o) => o.key === selectedKey.value) ??
    publisherOptions.value[0]
  );
});

const needsUnzoo = computed(() => {
  const t = activeOption.value?.publisher.transport;
  return t === 'unzoo-plugin' || t === 'unzoo-flow';
});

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

const existingPostId = computed(() => {
  const tab = activeTab.value;
  const pubId = activeOption.value?.publisher.id;
  if (!tab || !pubId) return undefined;
  const meta = extractNotePublishMeta(tab.content || '', tab.fileName);
  const slug = pubId.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  return meta.existingPostIds[slug];
});

const missingRequiredFields = computed(() => {
  const opt = activeOption.value;
  if (!opt) return [];
  const missing: string[] = [];
  for (const field of opt.plugin.manifest.config?.fields ?? []) {
    if (!field.required) continue;
    if (field.type === 'secret') {
      if (!opt.plugin.configuredSecrets.includes(field.key)) {
        missing.push(field.label);
      }
    } else {
      const val = opt.plugin.configValues?.[field.key];
      if (val === undefined || val === null || String(val).trim() === '') {
        missing.push(field.label);
      }
    }
  }
  return missing;
});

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
  errorMsg.value = '';
  progressPercent.value = 0;
  progressMessage.value = '';
}

async function refreshState() {
  const seq = ++refreshSeq;
  loading.value = true;
  errorMsg.value = '';
  try {
    const [installed, uz] = await Promise.all([
      listInstalledPluginsV2(),
      getUnzooStatus().catch(() => null),
    ]);
    if (unmounted || !open.value || seq !== refreshSeq) return;
    plugins.value = installed;
    unzoo.value = uz;
    if (!selectedKey.value && publisherOptions.value.length > 0) {
      selectedKey.value = publisherOptions.value[0].key;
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
      if (open.value) void refreshState();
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

async function handlePublish() {
  const opt = activeOption.value;
  const tab = tabs.activeTab;
  if (!opt || !tab || publishing.value) return;
  if (missingRequiredFields.value.length > 0) {
    errorMsg.value = isZh.value
      ? `请先在「设置 → 插件」中配置必填项：${missingRequiredFields.value.join('、')}`
      : `Please configure required plugin fields in Settings -> Plugins: ${missingRequiredFields.value.join(', ')}`;
    return;
  }

  // Flush any debounced editor content before reading tab.content
  window.dispatchEvent(new CustomEvent('solomd:flush-content-sync'));
  const liveTabId = tab.id;
  const liveContent = tab.content || '';
  const tags = tagsInput.value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const payload = preparePublishPayload({
    markdown: liveContent,
    docFilePath: tab.filePath,
    workspaceRoot: workspace.currentFolder,
    title: title.value,
    summary: summary.value,
    tags,
    publishMode: publishMode.value,
    existingPostId: existingPostId.value,
    unzooProfilePath: selectedProfilePath.value || undefined,
  });

  publishing.value = true;
  publishAbort = new AbortController();
  errorMsg.value = '';
  publishResult.value = null;
  progressPercent.value = 5;
  progressMessage.value = isZh.value ? '正在准备发布副本与素材…' : 'Preparing publish copy & assets…';

  try {
    const res = await executePublish({
      plugin: opt.plugin,
      publisher: opt.publisher,
      payload,
      unzooStatus: unzoo.value,
      signal: publishAbort.signal,
      onProgress: (pct, msg) => {
        progressPercent.value = Math.max(0, Math.min(100, pct));
        progressMessage.value = msg;
      },
      onToast: (msg) => toasts.info(msg),
    });
    progressPercent.value = 100;
    progressMessage.value = res.message;
    publishResult.value = res;

    if (
      res.success &&
      writeBackFrontmatter.value &&
      (res.postId || res.url) &&
      res.channel !== 'fallback'
    ) {
      const currentTab = tabs.tabs.find((t) => t.id === liveTabId);
      if (currentTab && currentTab.content === liveContent) {
        const updated = recordPublishInFrontmatter(liveContent, opt.publisher.id, {
          postId: res.postId,
          url: res.url,
        });
        if (updated !== liveContent) {
          tabs.setContent(liveTabId, updated);
        }
      }
    }

    if (res.success) {
      toasts.success(res.message);
    } else {
      errorMsg.value = res.message;
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    publishing.value = false;
    publishAbort = null;
  }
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
    } else {
      publishAbort?.abort();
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
});
onBeforeUnmount(() => {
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
    <div v-if="open" class="pub-overlay" role="dialog" aria-modal="true" :aria-label="isZh ? '发布到社交平台 / 博客' : 'Publish to Social / Blog'">
      <div class="pub-dialog">
        <header class="pub-header">
          <div>
            <h2 class="pub-title">{{ isZh ? '发布到社交平台 / 博客' : 'Publish to Social / Blog' }}</h2>
            <p class="pub-subtitle">
              {{ isZh ? '插件化多平台发布 · 绝不改动本地原稿图片路径 · 默认草稿箱模式' : 'Plugin-powered publishing · Never mutates local image paths · Draft-first by default' }}
            </p>
          </div>
          <button
            type="button"
            class="pub-close"
            :disabled="publishing"
            :aria-label="isZh ? '关闭' : 'Close'"
            @click="open = false"
          >
            ✕
          </button>
        </header>

        <div class="pub-body">
          <div v-if="loading" class="pub-empty">
            {{ isZh ? '正在读取已安装的发布插件与 Unzoo 状态…' : 'Loading installed publisher plugins & Unzoo status…' }}
          </div>

          <div v-else-if="publisherOptions.length === 0" class="pub-empty">
            <p v-if="IS_APP_STORE_BUILD" style="margin: 0;">
              {{ isZh
                ? 'App Store 沙盒版不支持外部发布插件，请使用「导出 → 复制为 HTML / 富文本」粘贴至目标平台。'
                : 'External publisher plugins are unavailable in the App Store sandboxed edition. Use Export → Copy as HTML / Word instead.' }}
            </p>
            <template v-else>
              <p style="margin: 0 0 10px;">
                {{ isZh
                  ? '尚未安装任何发布插件。所有社交媒体/博客发布器均托管在独立插件仓库，按需安装并支持独立热更新。'
                  : 'No publisher plugins installed yet. All social/blog publishers live in the standalone plugin registry for instant updates.' }}
              </p>
              <button type="button" class="pub-btn pub-btn--primary" @click="openPluginSettings">
                {{ isZh ? '前往「设置 → 插件与发布」安装发布插件' : 'Open Settings → Plugins & Publish' }}
              </button>
            </template>
          </div>

          <template v-else>
            <!-- Platform selector -->
            <div class="pub-section">
              <div class="pub-section__head">
                <label class="pub-label">{{ isZh ? '目标平台' : 'Target Platform' }}</label>
                <button type="button" class="pub-link-btn" @click="openPluginSettings">
                  {{ isZh ? '管理插件 / 配置账号' : 'Manage Plugins & Accounts' }}
                </button>
              </div>
              <div class="pub-platforms">
                <button
                  v-for="opt in publisherOptions"
                  :key="opt.key"
                  type="button"
                  class="pub-platform-card"
                  :class="{ 'pub-platform-card--active': activeOption?.key === opt.key }"
                  :disabled="publishing"
                  @click="selectedKey = opt.key; publishResult = null; errorMsg = ''"
                >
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

            <!-- Missing config warning -->
            <div v-if="missingRequiredFields.length > 0" class="pub-warn-box">
              <span>
                {{ isZh
                  ? `该插件缺少必填配置：${missingRequiredFields.join('、')}`
                  : `Missing required plugin configuration: ${missingRequiredFields.join(', ')}` }}
              </span>
              <button type="button" class="pub-link-btn" @click="openPluginSettings">
                {{ isZh ? '去配置 →' : 'Configure →' }}
              </button>
            </div>

            <!-- Metadata fields -->
            <div class="pub-grid">
              <div class="pub-field">
                <label class="pub-label">{{ isZh ? '标题' : 'Title' }}</label>
                <input v-model="title" type="text" class="pub-input" />
              </div>
              <div class="pub-field">
                <label class="pub-label">{{ isZh ? '标签（逗号分隔）' : 'Tags (comma separated)' }}</label>
                <input v-model="tagsInput" type="text" class="pub-input" placeholder="SoloMD, Markdown" />
              </div>
            </div>

            <div class="pub-field">
              <label class="pub-label">{{ isZh ? '摘要' : 'Summary' }}</label>
              <textarea v-model="summary" rows="2" class="pub-input pub-textarea" />
            </div>

            <!-- Assets & publish mode -->
            <div class="pub-meta-row">
              <span class="pub-chip">
                {{ isZh
                  ? `检测到 ${detectedAssets.length} 张本地图片（仅在发布副本中处理，原稿不动）`
                  : `${detectedAssets.length} local image(s) detected (original note untouched)` }}
              </span>
              <span v-if="existingPostId" class="pub-chip pub-chip--accent">
                {{ isZh ? `将更新已有文章 #${existingPostId}` : `Will update post #${existingPostId}` }}
              </span>
            </div>

            <div class="pub-mode-row">
              <label class="pub-radio">
                <input v-model="publishMode" type="radio" value="draft" />
                <span>{{ isZh ? '仅存为草稿箱（推荐，可先预览防风控）' : 'Save to Drafts (Recommended)' }}</span>
              </label>
              <label class="pub-radio">
                <input v-model="publishMode" type="radio" value="publish" />
                <span>{{ isZh ? '立即正式发布' : 'Publish Immediately' }}</span>
              </label>
            </div>

            <label class="pub-check">
              <input v-model="writeBackFrontmatter" type="checkbox" />
              <span>{{ isZh ? '发布成功后将文章 ID 与链接记录到笔记 Frontmatter' : 'Record post ID & URL in note Frontmatter after publishing' }}</span>
            </label>

            <!-- Progress -->
            <div v-if="publishing || progressPercent > 0" class="pub-progress">
              <div class="pub-progress__bar">
                <div class="pub-progress__fill" :style="{ width: `${progressPercent}%` }" />
              </div>
              <span class="pub-progress__text">{{ progressMessage }}</span>
            </div>

            <!-- Error -->
            <div v-if="errorMsg" class="pub-error">{{ errorMsg }}</div>

            <!-- Result card -->
            <div v-if="publishResult" class="pub-result" :class="publishResult.success ? 'pub-result--ok' : 'pub-result--err'">
              <div class="pub-result__head">
                <strong>{{ publishResult.message }}</strong>
                <button
                  v-if="publishResult.url"
                  type="button"
                  class="pub-btn pub-btn--primary"
                  @click="openExternalLink(publishResult.url!)"
                >
                  {{ isZh ? '在浏览器打开 →' : 'Open in Browser →' }}
                </button>
              </div>
              <ul v-if="publishResult.steps && publishResult.steps.length > 0" class="pub-steps">
                <li v-for="(st, idx) in publishResult.steps" :key="idx">
                  <span class="pub-step-badge" :class="`pub-step-badge--${st.status}`">{{ st.status }}</span>
                  <code>{{ st.step }}</code>
                  <span v-if="st.detail" class="pub-step-detail">{{ st.detail }}</span>
                </li>
              </ul>
            </div>
          </template>
        </div>

        <footer class="pub-footer">
          <button v-if="publishing" type="button" class="pub-btn" @click="cancelPublish">
            {{ isZh ? '取消发布' : 'Cancel' }}
          </button>
          <button v-else type="button" class="pub-btn" @click="open = false">
            {{ isZh ? '关闭' : 'Close' }}
          </button>
          <button
            v-if="publisherOptions.length > 0"
            type="button"
            class="pub-btn pub-btn--primary"
            :disabled="publishing || !activeTab"
            @click="handlePublish"
          >
            {{
              publishing
                ? (isZh ? '发布中…' : 'Publishing…')
                : publishMode === 'draft'
                  ? (isZh ? `推送到 ${activeOption?.publisher.name || ''} 草稿箱` : `Send Draft to ${activeOption?.publisher.name || ''}`)
                  : (isZh ? `立即发布到 ${activeOption?.publisher.name || ''}` : `Publish to ${activeOption?.publisher.name || ''}`)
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
