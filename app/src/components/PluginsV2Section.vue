<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { useSettingsStore } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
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
  savePluginConfig,
  setCustomRegistryUrl,
  setPluginSecret,
  setUnzooEndpoint,
  uninstallPluginV2,
  type InstalledPluginV2Info,
  type PluginRegistryEntry,
  type UnzooStatus,
} from '../lib/plugin-v2';

const settings = useSettingsStore();
const toasts = useToastsStore();
const isZh = computed(() => (settings.language || '').startsWith('zh'));

const installed = ref<InstalledPluginV2Info[]>([]);
const loadingInstalled = ref(false);
const expandedPluginId = ref<string | null>(null);
const draftConfigs = ref<Record<string, Record<string, unknown>>>({});
const draftSecrets = ref<Record<string, Record<string, string>>>({});
const savingConfigId = ref<string | null>(null);

const marketplaceOpen = ref(false);
const loadingRegistry = ref(false);
const registryEntries = ref<PluginRegistryEntry[]>([]);
const registrySource = ref('');
const registryError = ref('');
const installingId = ref<string | null>(null);
const customRegistryInput = ref(getCustomRegistryUrl());

const unzoo = ref<UnzooStatus | null>(null);
const unzooEndpointInput = ref(getUnzooEndpoint());
const checkingUnzoo = ref(false);

let unmounted = false;
let refreshSeq = 0;
let launchTimer: ReturnType<typeof setTimeout> | null = null;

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
  checkingUnzoo.value = true;
  try {
    setUnzooEndpoint(unzooEndpointInput.value);
    unzoo.value = await getUnzooStatus(unzooEndpointInput.value);
  } catch (err) {
    unzoo.value = null;
    toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    checkingUnzoo.value = false;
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

async function loadMarketplace() {
  marketplaceOpen.value = true;
  loadingRegistry.value = true;
  registryError.value = '';
  try {
    setCustomRegistryUrl(customRegistryInput.value);
    const { index, sourceUrl } = await fetchPluginRegistry();
    registryEntries.value = index.plugins;
    registrySource.value = sourceUrl;
  } catch (err) {
    registryError.value = err instanceof Error ? err.message : String(err);
  } finally {
    loadingRegistry.value = false;
  }
}

async function handleInstallFromRegistry(entry: PluginRegistryEntry) {
  installingId.value = entry.id;
  try {
    const info = await installPluginFromUrl(entry.downloadUrl, entry.sha256);
    toasts.success(
      isZh.value
        ? `已安装插件：${info.manifest.name} v${info.manifest.version}`
        : `Installed ${info.manifest.name} v${info.manifest.version}`,
    );
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    installingId.value = null;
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
  try {
    await uninstallPluginV2(pluginId);
    if (expandedPluginId.value === pluginId) expandedPluginId.value = null;
    toasts.info(isZh.value ? '已卸载插件并清理密钥' : 'Plugin uninstalled and secrets cleared');
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

async function handleSavePluginForm(pl: InstalledPluginV2Info) {
  const id = pl.manifest.id;
  savingConfigId.value = id;
  try {
    await savePluginConfig(id, draftConfigs.value[id] ?? {});
    const secretInputs = draftSecrets.value[id] ?? {};
    for (const [key, val] of Object.entries(secretInputs)) {
      if (val && val.trim()) {
        await setPluginSecret(id, key, val.trim());
        secretInputs[key] = '';
      }
    }
    toasts.success(isZh.value ? '插件配置已保存（密钥已加密存入系统钥匙串）' : 'Plugin configuration saved');
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  } finally {
    savingConfigId.value = null;
  }
}

async function handleClearSecret(pluginId: string, key: string) {
  try {
    await deletePluginSecret(pluginId, key);
    toasts.info(isZh.value ? '已清除密钥' : 'Secret cleared');
    await refreshInstalled();
  } catch (err) {
    toasts.error(err instanceof Error ? err.message : String(err));
  }
}

function openPublishModal() {
  window.dispatchEvent(new CustomEvent('solomd:open-publish-modal'));
}

function installedVersionOf(id: string): string | null {
  return installed.value.find((p) => p.manifest.id === id)?.manifest.version ?? null;
}

onMounted(() => {
  void refreshInstalled();
  void refreshUnzoo();
});
onBeforeUnmount(() => {
  unmounted = true;
  if (launchTimer !== null) {
    clearTimeout(launchTimer);
    launchTimer = null;
  }
});
</script>

<template>
  <section data-cat="integrations" class="pv2-section">
    <h3 class="settings__group-title">
      {{ isZh ? '插件生态 v2 与社交媒体发布（独立插件仓 + Unzoo 整合）' : 'Plugin Ecosystem v2 & Social Publishers (Standalone Registry + Unzoo)' }}
    </h3>
    <p class="setting-hint">
      {{ isZh
        ? '社交媒体发布器等外部插件独立托管于 zhitongblog/solomd-plugins（支持 SHA-256 校验、系统钥匙串密钥注入与域名白名单）。高风控平台（小红书/今日头条/知乎/掘金/番茄）可无缝对接本地 Unzoo Browser。'
        : 'External plugins (including social/blog publishers) live in the standalone zhitongblog/solomd-plugins repository with SHA-256 verification, OS Keychain secret injection, domain allowlists, and optional local Unzoo Browser automation.' }}
    </p>

    <!-- Action bar -->
    <div class="pv2-actions">
      <button type="button" class="pv2-btn pv2-btn--primary" @click="loadMarketplace">
        {{ isZh ? '浏览在线插件市场' : 'Browse Plugin Marketplace' }}
      </button>
      <button type="button" class="pv2-btn" @click="handleInstallFromArchive">
        {{ isZh ? '安装本地 .solomd-plugin…' : 'Install .solomd-plugin…' }}
      </button>
      <button type="button" class="pv2-btn" @click="handleLinkDevFolder">
        {{ isZh ? '挂载本地开发目录…' : 'Link Local Dev Folder…' }}
      </button>
      <button type="button" class="pv2-btn" @click="openPublishModal">
        {{ isZh ? '打开发布弹窗' : 'Open Publish Dialog' }}
      </button>
    </div>

    <!-- Unzoo Browser integration box -->
    <div class="pv2-card pv2-unzoo">
      <div class="pv2-card__row">
        <div class="pv2-status">
          <span class="pv2-dot" :class="unzoo?.connected ? 'pv2-dot--ok' : 'pv2-dot--idle'" />
          <strong>Unzoo Browser</strong>
          <span class="pv2-muted">
            <template v-if="unzoo?.connected">
              {{ isZh ? `已连接 (${unzoo.version || 'v2'}) · ${unzoo.profiles.length} 个账号配置 · ${unzoo.plugins.length} 个原生插件` : `Connected (${unzoo.version || 'v2'}) · ${unzoo.profiles.length} profile(s) · ${unzoo.plugins.length} plugin(s)` }}
            </template>
            <template v-else-if="unzoo?.appStoreRestricted">
              {{ isZh ? 'App Store 沙盒版仅支持 OpenAPI 类发布插件' : 'App Store edition supports OpenAPI publishers only' }}
            </template>
            <template v-else>
              {{ isZh ? '未运行（小红书 / 今日头条 / 知乎 / 掘金自动填表与传图可选安装）' : 'Not running (optional for Xiaohongshu / Toutiao / Zhihu browser automation)' }}
            </template>
          </span>
        </div>
        <div class="pv2-inline-btns">
          <button
            v-if="!unzoo?.connected && unzoo?.installedPath && !unzoo?.appStoreRestricted"
            type="button"
            class="pv2-btn"
            @click="handleLaunchUnzoo"
          >
            {{ isZh ? '启动 Unzoo' : 'Launch Unzoo' }}
          </button>
          <button type="button" class="pv2-btn" :disabled="checkingUnzoo" @click="refreshUnzoo">
            {{ checkingUnzoo ? '…' : (isZh ? '重新检测' : 'Check') }}
          </button>
        </div>
      </div>
      <div v-if="!unzoo?.appStoreRestricted" class="pv2-endpoint-row">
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

    <!-- Online Marketplace drawer -->
    <div v-if="marketplaceOpen" class="pv2-card">
      <div class="pv2-card__row" style="margin-bottom: 8px;">
        <strong>{{ isZh ? '在线插件市场' : 'Plugin Marketplace' }}</strong>
        <div class="pv2-inline-btns">
          <input
            v-model="customRegistryInput"
            type="text"
            class="pv2-input"
            style="width: 220px;"
            :placeholder="isZh ? '自定义 registry.json 地址（可选）' : 'Custom registry.json URL (optional)'"
            spellcheck="false"
          />
          <button type="button" class="pv2-btn" :disabled="loadingRegistry" @click="loadMarketplace">
            ↻
          </button>
          <button type="button" class="pv2-btn" @click="marketplaceOpen = false">✕</button>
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
        <div v-for="entry in registryEntries" :key="entry.id" class="pv2-item">
          <div class="pv2-item__info">
            <div>
              <strong>{{ entry.name }}</strong>
              <span class="pv2-tag">v{{ entry.version }}</span>
              <span v-if="entry.requiresUnzoo" class="pv2-tag pv2-tag--accent">Unzoo</span>
            </div>
            <p v-if="entry.description" class="pv2-desc">{{ entry.description }}</p>
            <div v-if="entry.allowedDomains && entry.allowedDomains.length" class="pv2-caps">
              <code v-for="d in entry.allowedDomains" :key="d">{{ d }}</code>
            </div>
          </div>
          <button
            type="button"
            class="pv2-btn pv2-btn--primary"
            :disabled="installingId !== null"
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

    <!-- Installed v2 plugins -->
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
            <button type="button" class="pv2-btn" @click="handleUninstall(pl)">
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
                style="flex: 1;"
                :placeholder="pl.configuredSecrets.includes(field.key) ? '••••••••（留空保持不变）' : (field.placeholder || '')"
                autocomplete="off"
              />
              <button
                v-if="pl.configuredSecrets.includes(field.key)"
                type="button"
                class="pv2-btn"
                @click="handleClearSecret(pl.manifest.id, field.key)"
              >
                {{ isZh ? '清除' : 'Clear' }}
              </button>
            </div>

            <label v-else-if="field.type === 'boolean'" style="display: inline-flex; align-items: center; gap: 6px; font-size: 12px;">
              <input
                v-model="draftConfigs[pl.manifest.id][field.key]"
                type="checkbox"
              />
              <span>{{ field.description || field.label }}</span>
            </label>

            <select
              v-else-if="field.type === 'select'"
              v-model="draftConfigs[pl.manifest.id][field.key]"
              class="pv2-input"
            >
              <option v-for="opt in field.options || []" :key="opt" :value="opt">{{ opt }}</option>
            </select>

            <textarea
              v-else-if="field.type === 'textarea'"
              v-model="(draftConfigs[pl.manifest.id][field.key] as string)"
              rows="3"
              class="pv2-input"
              :placeholder="field.placeholder || ''"
            />

            <input
              v-else
              v-model="(draftConfigs[pl.manifest.id][field.key] as string)"
              :type="field.type === 'number' ? 'number' : 'text'"
              class="pv2-input"
              :placeholder="field.placeholder || ''"
              spellcheck="false"
            />
          </div>

          <div style="display: flex; justify-content: flex-end; margin-top: 8px;">
            <button
              type="button"
              class="pv2-btn pv2-btn--primary"
              :disabled="savingConfigId === pl.manifest.id"
              @click="handleSavePluginForm(pl)"
            >
              {{ savingConfigId === pl.manifest.id ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存配置' : 'Save Config') }}
            </button>
          </div>
        </div>
      </div>
    </div>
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
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  cursor: pointer;
}
.pv2-btn:hover:not(:disabled) {
  background: var(--fill-1);
}
.pv2-btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.pv2-card {
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elev, var(--bg));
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
.pv2-dot--idle {
  background: #94a3b8;
}
.pv2-endpoint-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.pv2-inline-btns {
  display: flex;
  align-items: center;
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
.pv2-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.pv2-item__info {
  flex: 1;
  min-width: 0;
}
.pv2-desc {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--text-2);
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
</style>
