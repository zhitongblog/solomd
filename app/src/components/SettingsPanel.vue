<script setup lang="ts">
import { useAppMenu } from '../composables/useAppMenu';
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { getVersion } from '@tauri-apps/api/app';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { shortcutLabel } from '../lib/keybindings';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore, type AppLanguage, type ScrollbarStyle } from '../stores/settings';
import { useCloudSyncStore } from '../stores/cloudSync';
import { useTabsStore } from '../stores/tabs';
import { useToastsStore } from '../stores/toasts';
import { useWorkspaceStore } from '../stores/workspace';
import { useRagStore } from '../stores/rag';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { themeOptions, themeFamily } from '../lib/themes';
import { useI18n } from '../i18n';
import { winTitleBar } from '../lib/chrome';
import { quickCaptureError } from '../lib/quick-capture-status';
import { previewGithubImagePath } from '../lib/image-upload';
import {
  CODE_FONT_PRESETS,
  clearFontAvailabilityCache,
  formatFontOptionLabel,
  isFontStackInstalled,
} from '../lib/font-availability';
import PluginsV2Section from './PluginsV2Section.vue';
import type { MermaidRenderStyle } from '../lib/mermaid-lazy';

function openToolbarCustomize() {
  // #644 — Close Settings first so ToolbarCustomizeModal (same DsModal z-index,
  // mounted earlier in <body> via Toolbar.vue) is never hidden behind Settings.
  emit('close');
  window.dispatchEvent(new CustomEvent('solomd:open-toolbar-customize'));
}
function openPublishFromSettings() {
  emit('close');
  window.dispatchEvent(new CustomEvent('solomd:open-publish-modal'));
}

function openUnusedAssetsModal() {
  emit('close');
  window.dispatchEvent(new CustomEvent('solomd:open-unused-assets'));
}

const ghImagePreview = computed(() =>
  previewGithubImagePath(
    {
      ghImageRepo: settings.ghImageRepo,
      ghImageBranch: settings.ghImageBranch,
      ghImagePathPrefix: settings.ghImagePathPrefix,
      ghImageDirTemplate: settings.ghImageDirTemplate,
      ghImageFilenameTemplate: settings.ghImageFilenameTemplate,
      ghImageCdn: settings.ghImageCdn,
    },
    'screenshot.png',
  ),
);
import {
  activeKeyActions,
  combosFor,
  conflictFor,
  eventToCombo,
  formatCombo,
  normalizeCombo,
  interceptedBindings,
  filterKeyActions,
  STANDARD_EDITING_CHORDS,
  WRITER_PRESET,
  writerPresetActive,
  VSCODE_PRESET,
  vscodePresetActive,
  typoraPreset,
  presetActive,
  KEY_CATEGORIES,
  planPreset,
  type KeyActionDef,
  type KeyCombo,
} from '../lib/keybindings';
import { usesCommandKey } from '../lib/platform';
import { isMasBuild } from '../lib/check-update';
import { useUpdateCheck } from '../composables/useUpdateCheck';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { useFiles } from '../composables/useFiles';
import { useDailyNotes } from '../composables/useDailyNotes';
import AISettings from './AISettings.vue';
import CitationPickerSettings from './CitationPickerSettings.vue';
import CaptureEndpointSettings from './CaptureEndpointSettings.vue';
import RestApiSettings from './RestApiSettings.vue';
import CostMeterSettings from './CostMeterSettings.vue';
import IntegrationsSettings from './IntegrationsSettings.vue';
// v4.0 Pillar 2 — Agent Recipes panel. Mounted under the existing
// "Integrations" category so users find Recipes alongside CLI / MCP /
// AI rewrite — i.e. the cluster of "things SoloMD talks to" rather
// than a brand-new top-level category.
import RecipesSettings from './RecipesSettings.vue';
import GithubSyncSettings from './GithubSyncSettings.vue';
import WebdavSyncSettings, { type SyncSubTab } from './WebdavSyncSettings.vue';
import CloudFolderBanner from './CloudFolderBanner.vue';
import ProxySettings from './ProxySettings.vue';
import LanguageToolSettings from './LanguageToolSettings.vue';
import ThemeMarketplace from './ThemeMarketplace.vue';
import SupportDialog from './SupportDialog.vue';
import { supporterRecord, badgeInfo, initSupporterState } from '../lib/supporter';
import { isIOS, isMobile, hasGitBackend, isWindowsEditorRuntime, resolveWindowsEditorEngine } from '../lib/platform';
import type { WindowsEditorEngine } from '../lib/platform';
import { loadCustomTheme } from '../lib/custom-theme';
import { openPath } from '@tauri-apps/plugin-opener';
import { DsModal } from '../ui';
import Icons from './Icons.vue';
import { getDict } from '../i18n';
import { flatten, englishFallbackNeedles, blockMatches, searchableBlockText, normalize, queryMatcher } from '../lib/settings-search';
import {
  approveAndEnablePlugin,
  computePluginTrustHash,
  getUserPlugins,
  isPluginPendingTrust,
  saveUserPlugins,
  STARTER_PLUGIN_PRESETS,
  syncWorkspacePlugins,
  writePluginToWorkspace,
  type UserPluginManifest,
} from '../lib/user-plugins';
import type { Theme } from '../types';

const props = defineProps<{
  open: boolean;
  initialSection?: string | null;
  initialSyncBranch?: string | null;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const isMobilePlatform = isIOS();
// Quick capture needs an OS-level hotkey and a second window — neither exists
// on Android or iOS, so the whole section stays off phones (isIOS alone would
// still show it on Android).
const isPhoneOrTablet = isMobile();
const masBuild = isMasBuild();
/**
 * #230 — the whole git-backed surface (version history, GitHub sync, proxy,
 * recipes) is compiled out of the Android binary. Rendering those panels there
 * only produced `Command … not found` errors the moment the user touched them.
 */
const gitBackend = hasGitBackend();
// What "Automatic" resolves to on this machine's WebView2 (shown in its label).
const autoEngineName = computed(() =>
  resolveWindowsEditorEngine('auto') === 'codemirror'
    ? t('settings.windowsEditorEngineNameCodeMirror')
    : t('settings.windowsEditorEngineNameNative'),
);

const { t, lang } = useI18n();
const supportModalOpen = ref(false);
const isZhLocale = computed(() => String(lang.value || '').startsWith('zh'));
const userPlugins = ref<UserPluginManifest[]>(getUserPlugins());

function refreshUserPlugins() {
  userPlugins.value = getUserPlugins();
}

function toggleUserPlugin(id: string) {
  const target = userPlugins.value.find((p) => p.id === id);
  if (target && !target.enabled && isPluginPendingTrust(target)) {
    trustAndEnableUserPlugin(id);
    return;
  }
  const next = userPlugins.value.map((p) =>
    p.id === id ? { ...p, enabled: !p.enabled } : p,
  );
  saveUserPlugins(next);
  userPlugins.value = next;
}

function trustAndEnableUserPlugin(id: string) {
  const target = userPlugins.value.find((p) => p.id === id);
  if (!target) return;
  const caps = (target.capabilities || []).join(', ') || 'default';
  const msg = isZhLocale.value
    ? `确认信任并启用工作区插件「${target.name}」吗？\n该插件包含脚本或 Webhook 动作（声明权限：${caps}）。请仅在信任该工作区来源时启用。`
    : `Trust and enable workspace plugin "${target.name}"?\nThis plugin contains script or webhook actions (declared capabilities: ${caps}). Only approve plugins from workspaces you trust.`;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(msg)) {
    return;
  }
  const next = userPlugins.value.map((p) =>
    p.id === id ? approveAndEnablePlugin(p) : p,
  );
  saveUserPlugins(next);
  userPlugins.value = next;
}

function removeUserPlugin(id: string) {
  const next = userPlugins.value.filter((p) => p.id !== id);
  saveUserPlugins(next);
  userPlugins.value = next;
}

async function installStarterPlugin(preset: UserPluginManifest) {
  const installed: UserPluginManifest = {
    ...preset,
    enabled: true,
    source: 'local',
    trustRequired: false,
    trustedHash: computePluginTrustHash(preset),
  };
  const cur = getUserPlugins();
  const idx = cur.findIndex((p) => p.id === preset.id);
  const next = idx >= 0
    ? cur.map((p, i) => (i === idx ? installed : p))
    : [...cur, installed];
  saveUserPlugins(next);
  userPlugins.value = next;
  const wsFolder = useWorkspaceStore().currentFolder;
  if (wsFolder) {
    try {
      await writePluginToWorkspace(wsFolder, preset);
    } catch {}
  }
}

async function rescanWorkspacePlugins() {
  const wsFolder = useWorkspaceStore().currentFolder;
  if (wsFolder) {
    userPlugins.value = await syncWorkspacePlugins(wsFolder);
  } else {
    refreshUserPlugins();
  }
}
const activeSupporterBadge = computed(() => badgeInfo(supporterRecord.value.active, isZhLocale.value));
void initSupporterState();
// #180 — the chord in this sentence comes from the user's bindings, not from
// a literal baked into the translation.
const macChord = usesCommandKey();
const kbSettings = useSettingsStore();
function withChord(key: string, actionId: string): string {
  return t(key, { key: shortcutLabel(actionId, kbSettings.keybindings, macChord) || '—' });
}

// v3.0 — left-side category nav. Settings was a 30+ item single scroll;
// split into 6 groups so the user navigates by category, not by scroll.
type SettingsCategory = 'basics' | 'writing' | 'sync' | 'integrations' | 'plugins' | 'export' | 'keys' | 'advanced';
type BasicsSubTab = 'appearance' | 'typography' | 'editor' | 'preview' | 'layout' | 'navigation';
type PluginsSubTab = 'installed' | 'marketplace' | 'lightweight';
const activeCategory = ref<SettingsCategory>('basics');
const activeBasicsBranch = ref<BasicsSubTab>('appearance');
const activePluginsBranch = ref<PluginsSubTab>(IS_APP_STORE_BUILD ? 'lightweight' : 'installed');
const pluginsBranches = computed<Array<{ id: PluginsSubTab; label: string }>>(() => {
  const zh = isZhLocale.value;
  const items: Array<{ id: PluginsSubTab; label: string }> = [];
  if (!IS_APP_STORE_BUILD) {
    items.push(
      { id: 'installed', label: zh ? '插件配置' : 'Plugins Config' },
      { id: 'marketplace', label: zh ? '插件市场' : 'Marketplace' },
    );
  }
  items.push({ id: 'lightweight', label: zh ? '轻量级插件' : 'Lightweight Plugins' });
  return items;
});
const basicsBranches = computed<Array<{ id: BasicsSubTab; label: string }>>(() => {
  const zh = isZhLocale.value;
  return [
    { id: 'appearance', label: zh ? '基础与外观' : 'Appearance' },
    { id: 'typography', label: zh ? '字体与排版' : 'Typography' },
    { id: 'editor', label: zh ? '编辑器' : 'Editor' },
    { id: 'preview', label: zh ? '渲染与预览' : 'Rendering' },
    { id: 'layout', label: zh ? '布局' : 'Layout' },
    { id: 'navigation', label: zh ? '导航栏' : 'Navigation' },
  ];
});
const activeSyncBranch = ref<SyncSubTab>(gitBackend ? 'git' : 'cloud_api');
const syncBranches = computed<Array<{ id: SyncSubTab; label: string }>>(() => {
  const zh = isZhLocale.value;
  const items: Array<{ id: SyncSubTab; label: string }> = [];
  // #555 — "先有库，再有同步": Vault Management is a setup/management page,
  // so it leads the tab bar instead of sitting between the sync-action tabs.
  items.push({ id: 'vaults', label: zh ? '笔记库管理' : 'Vault Management' });
  if (gitBackend) {
    items.push({ id: 'git', label: zh ? 'Git 同步' : 'Git Sync' });
  }
  items.push(
    { id: 'cloud_api', label: zh ? '网盘直连 API' : 'Direct Cloud API' },
    { id: 'local_vault', label: zh ? '本地网盘目录' : 'Local Cloud Folder' },
    { id: 'webdav', label: zh ? 'WebDAV 同步' : 'WebDAV Sync' },
    { id: 'history', label: zh ? '历史版本快照' : 'Version Snapshots' },
  );
  return items;
});
// #144 — all six category pages share the single scrolling `.settings__body`
// (pages are toggled via CSS display), so one page's scrollTop leaked into
// every other page. Reset to top on each category switch.
const bodyEl = ref<HTMLElement | null>(null);
watch([activeCategory, activeBasicsBranch, activeSyncBranch, activePluginsBranch], () => {
  bodyEl.value?.scrollTo({ top: 0 });
});
// ---------------------------------------------------------------------------
// #180 — shortcut editor.
//
// Recording listens in the CAPTURE phase: the chord being recorded is usually
// one the app itself binds (that is the whole point), and on the bubble phase
// the global handler would have run the action before we saw the key.
// ---------------------------------------------------------------------------
const recordingAction = ref<string | null>(null);
const recordError = ref<string | null>(null);
const recordConflict = ref<{
  combo: KeyCombo;
  targetId: string;
  ownerId: string;
  ownerLabel: string;
} | null>(null);
const highlightedKeyId = ref<string | null>(null);
const macKeys = usesCommandKey();

/** Sixty rows is past what anyone scans — filter by name, id or chord. */
const keyQuery = ref('');
const keyGroups = computed(() => {
  const hits = filterKeyActions(activeKeyActions(), keyQuery.value, actionLabel, settings.keybindings, macKeys);
  return KEY_CATEGORIES
    .map((key) => ({ key, items: hits.filter((a) => a.category === key) }))
    .filter((g) => g.items.length > 0);
});

/**
 * Each command under the name its menu item carries (useAppMenu
 * `shortcutNamer`), else the palette's translation, else the table's English
 * label for the handful of UI-only actions neither knows.
 */
const appMenu = useAppMenu();
const shortcutName = computed(() => appMenu.shortcutNamer());
function actionLabel(action: KeyActionDef): string {
  return shortcutName.value(action.id, action.label);
}

function actionCombos(action: KeyActionDef): string[] {
  return combosFor(action.id, settings.keybindings).map((c) => formatCombo(c, macKeys));
}
function isCustomised(action: KeyActionDef): boolean {
  // `in` is tracked by Vue's reactivity; `hasOwnProperty` is not (for a key
  // that doesn't exist yet), which would leave Reset disabled after a rebind.
  return action.id in settings.keybindings;
}
/**
 * Shortcuts another program takes over before SoloMD sees them — AMD
 * Software's global hotkeys own most of the Ctrl+Shift row, Microsoft Pinyin
 * takes one more. Nothing can be detected at runtime (the chord never
 * arrives), so the panel names them and offers somewhere else to put the
 * commands. Empty on every platform but Windows, and empty once the user has
 * moved them.
 */
const intercepted = computed(() => interceptedBindings(settings.keybindings));
const interceptedIds = computed(() => new Set(intercepted.value.map((b) => b.action.id)));

function interceptionFor(action: KeyActionDef) {
  return intercepted.value.find((b) => b.action.id === action.id) ?? null;
}

function applyHotkeyCompatPreset(): void {
  const moves = intercepted.value;
  for (const b of moves) settings.setKeybinding(b.action.id, b.alternative);
  toasts.success(t('settings.keysCompatApplied', { count: String(moves.length) }));
}

/**
 * #296 — ⌘B for bold is opt-in, not the default: it has toggled the file tree
 * since 1.0. The preset is a swap of two bindings, offered as one button so
 * nobody has to work out that freeing ⌘B means rebinding something else first.
 */
const writerPresetOn = computed(() => writerPresetActive(settings.keybindings));
const writerPresetKeys = computed(() => ({
  bold: formatCombo(WRITER_PRESET['fmt.bold'], macKeys),
  tree: formatCombo(WRITER_PRESET['view.toggleFileTree'], macKeys),
}));
function applyWriterPreset(): void {
  for (const [id, combo] of Object.entries(WRITER_PRESET)) settings.setKeybinding(id, combo);
  toasts.success(t('settings.keysWriterApplied', writerPresetKeys.value));
}
function undoWriterPreset(): void {
  for (const id of Object.keys(WRITER_PRESET)) settings.setKeybinding(id, undefined);
}

// #692 — VS Code-style shortcut preset (Ctrl/Cmd+Shift+P = Command Palette, Ctrl/Cmd+B = Bold).
const vscodePresetOn = computed(() => vscodePresetActive(settings.keybindings));
const vscodePresetKeys = computed(() => ({
  palette: formatCombo(VSCODE_PRESET['palette.open'], macKeys),
  bold: formatCombo(VSCODE_PRESET['fmt.bold'], macKeys),
  tree: formatCombo(VSCODE_PRESET['view.toggleFileTree'], macKeys),
}));
function applyVscodePreset(): void {
  for (const [id, combo] of Object.entries(VSCODE_PRESET)) settings.setKeybinding(id, combo);
  toasts.success(
    isZhLocale.value
      ? `已切换为 VS Code 快捷键方案（${vscodePresetKeys.value.palette} 命令面板，${vscodePresetKeys.value.bold} 加粗）`
      : `Applied VS Code shortcuts (${vscodePresetKeys.value.palette} Palette, ${vscodePresetKeys.value.bold} Bold)`,
  );
}
function undoVscodePreset(): void {
  for (const id of Object.keys(VSCODE_PRESET)) settings.setKeybinding(id, undefined);
}

/**
 * B4 — the tester's full Typora / Word remap, as one button. Factory defaults
 * stay as they are (most people never hit the AMD clash, and ⌘B / ⌘E / ⌘D
 * have meant what they mean here for years); this is the opt-in.
 */
const typora = typoraPreset();
const typoraOn = computed(() => presetActive(typora, settings.keybindings));
const typoraKeys = computed(() => {
  const k = (id: string) => {
    const v = typora[id];
    const first = Array.isArray(v) ? v[0] : v;
    return first ? formatCombo(normalizeCombo(first), macKeys) : '—';
  };
  return {
    bold: k('fmt.bold'),
    up: k('heading.promote'),
    down: k('heading.demote'),
    para: k('heading.paragraph'),
    word: k('editor.selectWord'),
    live: k('view.toggleLiveEdit'),
    count: String(Object.keys(typora).length),
  };
});
function applyTyporaPreset(): void {
  const { apply, skipped } = planPreset(typora, settings.keybindings);
  for (const [id, value] of Object.entries(apply)) {
    settings.setKeybinding(id, Array.isArray(value) ? [...value] : value);
  }
  let msg = t('settings.keysTyporaApplied', { count: String(Object.keys(apply).length) });
  if (skipped.length) msg += ' ' + t('settings.keysTyporaSkipped', { count: String(skipped.length) });
  toasts.success(msg);
}
function undoTyporaPreset(): void {
  for (const id of Object.keys(typora)) settings.setKeybinding(id, undefined);
}

function startRecording(actionId: string): void {
  recordError.value = null;
  recordConflict.value = null;
  recordingAction.value = actionId;
  window.addEventListener('keydown', onRecordKey, true);
}
function stopRecording(): void {
  recordingAction.value = null;
  recordError.value = null;
  recordConflict.value = null;
  window.removeEventListener('keydown', onRecordKey, true);
}
function replaceConflictingBinding(): void {
  const c = recordConflict.value;
  if (!c) return;
  settings.setKeybinding(c.ownerId, null);
  settings.setKeybinding(c.targetId, c.combo);
  stopRecording();
}
function revealConflictingBinding(): void {
  const c = recordConflict.value;
  if (!c) return;
  const ownerId = c.ownerId;
  stopRecording();
  keyQuery.value = '';
  highlightedKeyId.value = ownerId;
  void nextTick(() => {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(ownerId) : ownerId.replace(/"/g, '\\"');
    const row = bodyEl.value?.querySelector<HTMLElement>(`[data-kb-id="${escaped}"]`);
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  window.setTimeout(() => {
    if (highlightedKeyId.value === ownerId) highlightedKeyId.value = null;
  }, 2400);
}
function resetKeybindingSafe(action: KeyActionDef): void {
  const defaults = action.defaults ?? [];
  for (const def of defaults) {
    const clash = conflictFor(def, action.id, settings.keybindings);
    if (clash) {
      const other = activeKeyActions().find((a) => a.id === clash);
      const ownerLabel = other ? actionLabel(other) : clash;
      toasts.warning(
        t('settings.keysConflict', {
          combo: formatCombo(def, macKeys),
          action: ownerLabel,
        }),
      );
      return;
    }
  }
  settings.setKeybinding(action.id, undefined);
}
function onRecordKey(e: KeyboardEvent): void {
  const id = recordingAction.value;
  if (!id) return;
  e.preventDefault();
  // Immediate: no other window capture listener may act on the chord either.
  e.stopImmediatePropagation();
  if (e.key === 'Escape') {
    stopRecording();
    return;
  }
  const combo = eventToCombo(e);
  if (!combo) return; // a bare modifier — keep waiting for the real key
  const norm = normalizeCombo(combo);
  // #913 / #914 — Reject bare unmodified keys and Shift-only keys (except F1-F12)
  // plus standard OS clipboard/undo chords so users cannot break typing or Paste.
  const hasModifier = /\b(Mod|Ctrl|Alt|Meta)\+/.test(norm);
  const isFnKey = /^(?:Shift\+)?F([1-9]|1[0-2])$/.test(norm);
  if (!hasModifier && !isFnKey) {
    recordConflict.value = null;
    recordError.value = isZhLocale.value
      ? `请搭配 Ctrl / Cmd / Alt 组合键（单键「${formatCombo(norm, macKeys)}」会干扰正常打字）`
      : `Include Ctrl / Cmd / Alt ("${formatCombo(norm, macKeys)}" alone would block typing)`;
    return;
  }
  if (STANDARD_EDITING_CHORDS.includes(norm)) {
    recordConflict.value = null;
    recordError.value = isZhLocale.value
      ? `「${formatCombo(norm, macKeys)}」为系统标准编辑快捷键（复制/粘贴/撤销），不可覆盖`
      : `"${formatCombo(norm, macKeys)}" is a reserved standard editing shortcut (Copy/Paste/Undo)`;
    return;
  }
  const clash = conflictFor(norm, id, settings.keybindings);
  if (clash) {
    const other = activeKeyActions().find((a) => a.id === clash);
    const ownerLabel = other ? actionLabel(other) : clash;
    recordConflict.value = { combo: norm, targetId: id, ownerId: clash, ownerLabel };
    recordError.value = t('settings.keysConflict', {
      combo: formatCombo(norm, macKeys),
      action: ownerLabel,
    });
    return; // stay armed so the next chord or Replace button resolves it
  }
  settings.setKeybinding(id, norm);
  stopRecording();
}
watch(() => props.open, (isOpen) => {
  if (!isOpen && recordingAction.value) stopRecording();
});
watch(activeCategory, () => {
  if (recordingAction.value) stopRecording();
});
onUnmounted(stopRecording);

const categories: { id: SettingsCategory; icon: string; labelKey: string }[] = [
  { id: 'basics', icon: 'settings', labelKey: 'settings.catBasics' },
  { id: 'writing', icon: 'pencil', labelKey: 'settings.catWriting' },
  { id: 'sync', icon: 'cloud', labelKey: 'settings.catSync' },
  { id: 'integrations', icon: 'plug', labelKey: 'settings.catIntegrations' },
  { id: 'plugins', icon: 'sparkles', labelKey: 'settings.catPlugins' },
  { id: 'export', icon: 'export', labelKey: 'settings.catExport' },
  { id: 'keys', icon: 'keyboard', labelKey: 'settings.catKeys' },
  { id: 'advanced', icon: 'wrench', labelKey: 'settings.catAdvanced' },
];
const activeCategoryLabelKey = computed(
  () => categories.find((c) => c.id === activeCategory.value)?.labelKey ?? 'settings.title',
);

// Shared with Help → Check for Updates (composables/useUpdateCheck.ts).
const { checking: checkingUpdate, manualCheckUpdate } = useUpdateCheck();
const appVersion = ref('');
onMounted(() => {
  void getVersion()
    .then((v) => {
      appVersion.value = v;
    })
    .catch(() => {});
});
async function copyAppVersion() {
  if (!appVersion.value) return;
  const text = `v${appVersion.value}`;
  await copyWithToast(text, isZhLocale.value ? `已复制版本号 ${text}` : `Copied version ${text}`);
}
async function copyDeviceId() {
  const id = settings.deviceId;
  if (!id) return;
  await copyWithToast(id, isZhLocale.value ? '已复制设备 ID' : 'Copied Device ID');
}
async function copyWithToast(text: string, okMessage: string) {
  try {
    await writeText(text);
    toasts.success(okMessage);
  } catch {
    try {
      await navigator.clipboard?.writeText(text);
      toasts.success(okMessage);
    } catch {
      /* ignore */
    }
  }
}

const settingDefault = ref(false);

async function setAsDefault() {
  settingDefault.value = true;
  try {
    const msg = await invoke<string>('set_as_default_markdown_editor');
    toasts.success(msg);
  } catch (e) {
    toasts.error(String(e));
  } finally {
    settingDefault.value = false;
  }
}

// Deep-link support: callers (toolbar AI button, RAG empty state, sync auth
// expiry guide, etc.) pass `initial-section` (and optionally `initial-sync-branch`)
// to land directly on the target category and Sync sub-tab.
const VALID_CATEGORIES = new Set<SettingsCategory>([
  'basics', 'writing', 'sync', 'integrations', 'plugins', 'export', 'keys', 'advanced',
]);
const VALID_SYNC_BRANCHES = new Set<SyncSubTab>([
  'git', 'vaults', 'cloud_api', 'local_vault', 'webdav', 'history',
]);
function applyInitialDeepLink() {
  const target = props.initialSection;
  if (target && VALID_CATEGORIES.has(target as SettingsCategory)) {
    activeCategory.value = target as SettingsCategory;
  }
  const branch = props.initialSyncBranch;
  if (branch && VALID_SYNC_BRANCHES.has(branch as SyncSubTab)) {
    activeCategory.value = 'sync';
    activeSyncBranch.value = branch as SyncSubTab;
  }
}
watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    // #812 — Ensure the Settings Device ID matches backend sync log UUID.
    void useCloudSyncStore().ensureDeviceId().catch(() => {});
    applyInitialDeepLink();
  },
);
watch(
  () => [props.initialSection, props.initialSyncBranch] as const,
  () => {
    if (props.open) applyInitialDeepLink();
  },
);

const settings = useSettingsStore();
// #328/#344 — the editor-engine choice only exists where there are two
// editors, i.e. Windows (and the ?forcePlain dev hook).
const windowsEditorRuntime = isWindowsEditorRuntime();

// ---------------------------------------------------------------------------
// #352 — search across every category.
//
// Filtering works on what is rendered: each top-level `[data-cat]` block of
// the body is matched against its own text, so nothing has to be listed a
// second time. English keywords also work in a translated UI (see
// lib/settings-search.ts). While a query is active the category pages are
// switched off (no data-active-cat) and the matches are shown grouped under
// their category headings, in category order (CSS `order`).
// ---------------------------------------------------------------------------
const searchQuery = ref('');
const searchInput = ref<HTMLInputElement | null>(null);
const searching = computed(() => normalize(searchQuery.value).length > 0);
const searchHitCount = ref(0);
const catsWithHits = ref<Set<string>>(new Set());
const catOrder = new Map(categories.map((c, i) => [c.id as string, i]));
let flatCache: { lang: string; rawCur: unknown; en: Map<string, string>; cur: Map<string, string> } | null = null;

function dictsFor(lang: string) {
  const rawCur = lang === 'en' ? getDict('en') : getDict(lang);
  if (!flatCache || flatCache.lang !== lang || flatCache.rawCur !== rawCur) {
    const en = flatten(getDict('en'));
    flatCache = { lang, rawCur, en, cur: lang === 'en' ? en : flatten(rawCur) };
  }
  return flatCache;
}

const HIGHLIGHT = 'settings-search';
function clearHighlight() {
  (globalThis as any).CSS?.highlights?.delete?.(HIGHLIGHT);
}
/** Mark the matched words with the CSS Custom Highlight API — no DOM edits,
 *  so Vue's text nodes are left alone. Skipped where unsupported.
 *  A block that contains the typed query gets only the query marked; the
 *  English-fallback needles (whole translated sentences) are marked only in
 *  blocks that matched through them alone, or the page turns into a wall of
 *  orange. */
function highlight(blocks: HTMLElement[], query: string, fallback: string[]) {
  const registry = (globalThis as any).CSS?.highlights;
  const HighlightCtor = (globalThis as any).Highlight;
  if (!registry || !HighlightCtor) return;
  const ranges: Range[] = [];
  const hasQuery = queryMatcher(query);
  for (const b of blocks) {
    const needles = hasQuery(b.textContent || '') ? [query] : fallback;
    const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode()) && ranges.length < 500) {
      const parent = (node as Text).parentElement;
      if (parent?.closest('select, option, textarea')) continue;
      const text = (node.nodeValue || '').toLowerCase();
      for (const n of needles) {
        // Same rule as the matcher: Latin needles only at the start of a word.
        const latin = /^[a-z0-9 ._+#-]+$/.test(n);
        let i = n ? text.indexOf(n) : -1;
        while (i >= 0 && ranges.length < 500) {
          if (!latin || i === 0 || !/[a-z0-9]/.test(text[i - 1])) {
            const r = document.createRange();
            r.setStart(node, i);
            r.setEnd(node, i + n.length);
            ranges.push(r);
          }
          i = text.indexOf(n, i + n.length);
        }
      }
    }
  }
  registry.set(HIGHLIGHT, new HighlightCtor(...ranges));
}

function applySearch() {
  const body = bodyEl.value;
  if (!body) return;
  const blocks = Array.from(body.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !!el.dataset.cat,
  );
  if (!searching.value) {
    for (const b of blocks) {
      delete b.dataset.match;
      b.style.order = '';
    }
    clearCurrentHit();
    hitEls = [];
    searchHitCount.value = 0;
    catsWithHits.value = new Set();
    clearHighlight();
    return;
  }
  const q = searchQuery.value;
  const { en, cur } = dictsFor(settings.language);
  const needles = englishFallbackNeedles(q, en, cur);
  const cats = new Set<string>();
  const hits: HTMLElement[] = [];
  for (const b of blocks) {
    const cat = b.dataset.cat!;
    const match = blockMatches(searchableBlockText(b.textContent, b.dataset.searchKeywords), q, needles);
    b.dataset.match = match ? '1' : '0';
    b.style.order = String((catOrder.get(cat) ?? 99) * 2 + 1);
    if (match) {
      cats.add(cat);
      const subRows = Array.from(b.querySelectorAll<HTMLElement>('.kb-row, .kb-clash'));
      const matchingSubRows = subRows.filter((row) => blockMatches(row.textContent || '', q, needles));
      if (matchingSubRows.length > 0) {
        for (const row of matchingSubRows) {
          row.dataset.cat = cat;
          hits.push(row);
        }
      } else {
        hits.push(b);
      }
    }
  }
  // Display order is category order (CSS `order`), then document order —
  // the stepper walks them in the order the user sees them. sort() is stable.
  hits.sort((a, b) => (catOrder.get(a.dataset.cat!) ?? 99) - (catOrder.get(b.dataset.cat!) ?? 99));
  // A re-filter caused by a setting appearing/disappearing (MutationObserver)
  // keeps the current match if it is still one; a new query starts over.
  const prev = currentHit.value >= 0 ? hitEls[currentHit.value] : null;
  hitEls = hits;
  const keep = prev ? hits.indexOf(prev) : -1;
  if (keep < 0) prev?.removeAttribute('data-hit-current');
  currentHit.value = keep;
  searchHitCount.value = hits.length;
  catsWithHits.value = cats;
  highlight(hits, normalize(q), needles);
}

// #352 follow-up — step through the matches one at a time (buttons, and
// Enter / Shift+Enter in the search box). The current match gets a
// `data-hit-current` ring and a short accent pulse (`data-hit-flash`); data
// attributes rather than classes so Vue's class patching never drops them.
let hitEls: HTMLElement[] = [];
const currentHit = ref(-1);
let flashTimer: ReturnType<typeof setTimeout> | null = null;

function clearCurrentHit() {
  for (const el of bodyEl.value?.querySelectorAll('[data-hit-current]') ?? []) {
    el.removeAttribute('data-hit-current');
    el.removeAttribute('data-hit-flash');
  }
  currentHit.value = -1;
}

function findFirstMatchRect(root: HTMLElement, rawQuery: string): DOMRect | null {
  const q = normalize(rawQuery);
  if (!q) return null;
  const { en, cur } = dictsFor(settings.language);
  const fallback = englishFallbackNeedles(rawQuery, en, cur);
  const hasQuery = queryMatcher(q);
  const needles = hasQuery(root.textContent || '') ? [q] : fallback;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const parent = (node as Text).parentElement;
    if (parent?.closest('select, option, textarea')) continue;
    const text = (node.nodeValue || '').toLowerCase();
    for (const n of needles) {
      const latin = /^[a-z0-9 ._+#-]+$/.test(n);
      let idx = n ? text.indexOf(n) : -1;
      while (idx >= 0) {
        if (!latin || idx === 0 || !/[a-z0-9]/.test(text[idx - 1])) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + n.length);
          const rect = range.getBoundingClientRect();
          if (rect.height > 0) return rect;
        }
        idx = text.indexOf(n, idx + n.length);
      }
    }
  }
  return null;
}

function stepHit(dir: 1 | -1) {
  const n = hitEls.length;
  const body = bodyEl.value;
  if (!n || !body) return;
  const from = currentHit.value;
  const i = from < 0 ? (dir === 1 ? 0 : n - 1) : (from + dir + n) % n;
  if (from >= 0) {
    hitEls[from].removeAttribute('data-hit-current');
    hitEls[from].removeAttribute('data-hit-flash');
  }
  const el = hitEls[i];
  currentHit.value = i;
  el.setAttribute('data-hit-current', '');
  // Restart the pulse even when stepping onto the same element (n === 1).
  el.removeAttribute('data-hit-flash');
  void el.offsetWidth;
  el.setAttribute('data-hit-flash', '');
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.removeAttribute('data-hit-flash'), 1450);
  // Scroll only the one container that actually scrolls (scrollIntoView
  // would also nudge the modal/page). Centre the match; if a container block
  // is taller than the viewport, locate the first matched text range inside
  // it so the match itself always lands in the visible viewport (#465).
  const sc = scrollerOf(body);
  const b = sc.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  // In the phone layout the search bar sits inside the scroller, pinned
  // (sticky) to its top — the visible area starts below it.
  const bar = searchInput.value?.parentElement;
  const barH = bar && sc !== body && sc.contains(bar) ? bar.offsetHeight : 0;
  const visH = b.height - barH;
  const targetRect = r.height + 48 >= visH ? (findFirstMatchRect(el, searchQuery.value) ?? r) : r;
  const offset = targetRect.top - b.top + sc.scrollTop - barH;
  const top =
    targetRect.height + 48 < visH
      ? offset - (visH - targetRect.height) / 2
      : offset - 28;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  sc.scrollTo({ top: Math.max(0, top), behavior: reduced ? 'auto' : 'smooth' });
}

/** The element that scrolls the settings. On desktop that is the body
 *  itself; in the phone layout the body grows to its content and the
 *  dialog's own body (`.ds-modal__body`) scrolls instead. */
function scrollerOf(body: HTMLElement): HTMLElement {
  for (let el: HTMLElement | null = body; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
    if (el.classList.contains('ds-modal__panel')) break;
  }
  return body;
}

/** Enter / Shift+Enter in the search box. Ignored mid-composition: with a
 *  Chinese/Japanese IME, Enter commits the text and must not also jump. */
function onSearchEnter(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  stepHit(e.shiftKey ? -1 : 1);
}

/** While searching, the category rail lists only categories with a match.
 *  With no match at all the full list stays, so the rail (a chip row on a
 *  phone) is never blank and the user can still jump to a category. */
function navVisible(id: string) {
  return !searching.value || searchHitCount.value === 0 || catsWithHits.value.has(id);
}

// Blocks appear and disappear with settings (v-if), so re-filter on changes.
let bodyObserver: MutationObserver | null = null;
watch(
  [searchQuery, () => props.open, () => settings.language, () => getDict(settings.language)],
  async () => {
    await nextTick();
    clearCurrentHit(); // a new query (or language) starts stepping over
    applySearch();
    bodyObserver?.disconnect();
    bodyObserver = null;
    if (props.open && searching.value && bodyEl.value) {
      bodyObserver = new MutationObserver(() => applySearch());
      bodyObserver.observe(bodyEl.value, { childList: true });
    }
    if (searching.value && bodyEl.value) scrollerOf(bodyEl.value).scrollTo({ top: 0 });
  },
);

// 5.0 — System-Settings cards. Consecutive one-row settings of the page share
// one card, separated by hairlines; a block that carries its own group title
// (<h3>) or is a whole sub-panel (AISettings, GithubSyncSettings, …) gets a
// card of its own. Which blocks are visible depends on the category, the
// search and a dozen v-ifs, so the card edges are worked out from what is
// actually rendered: `data-gs` (group start) / `data-ge` (group end).
// While searching every match is its own card.
function markGroups() {
  const body = bodyEl.value;
  if (!body) return;
  const blocks = Array.from(body.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !!el.dataset.cat,
  );
  const visible = blocks.filter((b) => b.getClientRects().length > 0);
  const standalone = (b: HTMLElement) =>
    searching.value || b.tagName !== 'SECTION' || b.firstElementChild?.tagName === 'H3';
  for (const b of blocks) {
    if (!visible.includes(b)) {
      delete b.dataset.gs;
      delete b.dataset.ge;
      delete b.dataset.gfirst;
    }
  }
  visible.forEach((b, i) => {
    const prev = visible[i - 1];
    const next = visible[i + 1];
    const solo = standalone(b);
    if (i === 0) b.dataset.gfirst = '';
    else delete b.dataset.gfirst;
    if (!prev || solo || standalone(prev)) b.dataset.gs = '';
    else delete b.dataset.gs;
    if (!next || solo || standalone(next)) b.dataset.ge = '';
    else delete b.dataset.ge;
  });
}
let groupObserver: MutationObserver | null = null;
watch(
  [() => props.open, activeCategory, activeBasicsBranch, activeSyncBranch, activePluginsBranch, searchQuery, () => settings.language],
  async () => {
    await nextTick();
    markGroups();
    groupObserver?.disconnect();
    groupObserver = null;
    if (props.open && bodyEl.value) {
      groupObserver = new MutationObserver(() => markGroups());
      groupObserver.observe(bodyEl.value, { childList: true });
    }
  },
  { immediate: true },
);
onUnmounted(() => groupObserver?.disconnect());

function pickCategory(id: SettingsCategory) {
  searchQuery.value = '';
  activeCategory.value = id;
}

function pickSyncBranch(branch: SyncSubTab) {
  searchQuery.value = '';
  activeCategory.value = 'sync';
  activeSyncBranch.value = branch;
}

function pickBasicsBranch(branch: BasicsSubTab) {
  searchQuery.value = '';
  activeCategory.value = 'basics';
  activeBasicsBranch.value = branch;
}

function pickPluginsBranch(branch: PluginsSubTab) {
  searchQuery.value = '';
  activeCategory.value = 'plugins';
  activePluginsBranch.value = branch;
}

/** Esc clears a query before it closes the dialog, and ⌘F / Ctrl+F jumps to
 *  the search box. Window capture runs before DsModal's document-capture
 *  Escape handler (and the app's global shortcuts). */
function onSearchKeys(e: KeyboardEvent) {
  if (!props.open) return;
  // A chord being recorded is the recorder's (onRecordKey), ⌘F and Esc too.
  // Both listen on window in the capture phase and this one was added first
  // (when the panel opened), so it used to take ⌘F before the recorder saw it.
  if (recordingAction.value) return;
  if (e.key === 'Escape' && searchQuery.value) {
    e.preventDefault();
    e.stopImmediatePropagation();
    searchQuery.value = '';
    searchInput.value?.focus();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    e.stopImmediatePropagation();
    searchInput.value?.focus();
    searchInput.value?.select();
  }
}
watch(
  () => props.open,
  async (open) => {
    if (open) {
      window.addEventListener('keydown', onSearchKeys, true);
      // DsModal focuses the first control, which is now the search box. On a
      // phone that would raise the keyboard over a dialog the user opened to
      // browse, so give the focus back there.
      await nextTick();
      setTimeout(() => {
        if (document.documentElement.classList.contains('narrow-viewport')) searchInput.value?.blur();
      }, 0);
    } else {
      window.removeEventListener('keydown', onSearchKeys, true);
      searchQuery.value = '';
      clearHighlight();
    }
  },
  { immediate: true },
);
onUnmounted(() => {
  window.removeEventListener('keydown', onSearchKeys, true);
  bodyObserver?.disconnect();
  if (flashTimer) clearTimeout(flashTimer);
  clearHighlight();
});


// #246 — dictionaries actually present, so the picker can't offer a language
// that would fail to load. `spellcheck_list_dicts` scans
// `<config>/dictionaries/` and always includes the bundled en_US.
const spellDicts = ref<string[]>(['en_US']);
async function refreshSpellDicts() {
  try {
    spellDicts.value = await invoke<string[]>('spellcheck_list_dicts');
  } catch {
    spellDicts.value = ['en_US'];
  }
}
/** Create + reveal the folder — nobody should have to guess where the OS puts
 *  app_config_dir(). Re-scans on return so a just-added pair shows up. */
async function openDictsFolder() {
  try {
    const dir = await invoke<string>('spellcheck_dicts_dir');
    await openPath(dir);
    setTimeout(refreshSpellDicts, 1500);
  } catch (e) {
    toasts.error(`${e}`);
  }
}
void refreshSpellDicts();
const tabs = useTabsStore();
const toasts = useToastsStore();
const dailyNotes = useDailyNotes();
const dailyNotesTemplatePlaceholder = '# {{date}} ({{day}})\n\n← {{previous}} | {{next}} →\n\n## Today\n- [ ] \n\n## Notes\n';
const dailyNotesTemplateHint = computed(() =>
  lang.value === 'zh'
    ? '可用变量：{{date}}（日期）、{{day}}（星期）、{{week}}（周数）、{{previous}}（前一天链接）、{{next}}（后一天链接）。留空则使用默认模板。'
    : 'Tokens: {{date}}, {{day}}, {{week}}, {{previous}}, {{next}}. Leave empty to use the built-in default template.',
);
const organizingDaily = ref(false);
async function organizeDailyNotes() {
  if (organizingDaily.value) return;
  organizingDaily.value = true;
  try {
    const res = await dailyNotes.organizeDailyNotes();
    if (res.moved > 0) {
      toasts.success(t('settings.dailyNotesOrganizeDone', { count: res.moved }));
    }
    if (res.failed > 0) {
      toasts.error(t('settings.dailyNotesOrganizeFailed', { count: res.failed }));
    }
    if (res.moved === 0 && res.failed === 0) {
      toasts.info(t('settings.dailyNotesOrganizeNone'));
    }
  } catch (e) {
    toasts.error(t('settings.dailyNotesOrganizeFailed', { count: 0, error: String(e) }));
  } finally {
    organizingDaily.value = false;
  }
}
const workspace = useWorkspaceStore();
const files = useFiles();
const rag = useRagStore();

// #282 — a custom CSS theme takes the palette over completely (see the note
// beside the theme dropdown). Name it from the file rather than the
// marketplace manifest: the manifest is a network fetch that only happens
// once the marketplace modal is opened, and a hand-picked .css file has no
// manifest entry at all.
const customThemeName = computed(() => {
  const path = settings.customCssPath;
  if (!path) return '';
  const base = path.split(/[\\/]/).pop() || path;
  return base.replace(/\.css$/i, '');
});

async function onToggleRagEnabled() {
  settings.toggleRagEnabled();
  if (settings.ragEnabled && workspace.currentFolder) {
    // Kick off the indexer the moment the user opts in. spawn_blocking
    // on the Rust side keeps the UI thread free.
    await rag.setEnabled(workspace.currentFolder, true);
  } else {
    await rag.setEnabled(workspace.currentFolder, false);
  }
  if (rag.lastError) {
    toasts.error(`RAG: ${rag.lastError}`);
  }
}

async function onReindexNow() {
  if (!workspace.currentFolder) return;
  await rag.reindex(workspace.currentFolder);
  if (rag.lastError) {
    toasts.error(`RAG reindex failed: ${rag.lastError}`);
  } else {
    toasts.success(t('toast.reindexed', { n: rag.status?.indexed_files ?? 0 }));
  }
}

function onToggleOutlineGlobal() {
  settings.toggleOutline();
  // Apply the new default to all currently-open markdown tabs so the toggle
  // feels immediate, not just prospective for future tabs.
  tabs.setShowOutlineAll(settings.showOutline);
}

async function pickCustomCss() {
  const themesDir = await invoke<string>('theme_get_dir').catch(() => undefined);
  const path = await openFileDialog({
    multiple: false,
    defaultPath: themesDir || (await files.filePickerStartDir()),
    filters: [{ name: 'CSS', extensions: ['css'] }],
  });
  if (path && typeof path === 'string') {
    settings.setCustomCssPath(path);
    toasts.success(t('settings.customCssLoaded'));
  }
}

async function pickDefaultExportDir() {
  const path = await openFileDialog({
    directory: true,
    multiple: false,
    defaultPath: settings.defaultExportDir || (await files.filePickerStartDir()),
  });
  if (path && typeof path === 'string') {
    settings.setDefaultExportDir(path);
  }
}

/** #553 — pick a .docx whose styles / theme / page setup Word exports reuse. */
async function pickDocxReferenceDoc() {
  const path = await openFileDialog({
    multiple: false,
    directory: false,
    defaultPath: settings.docxReferenceDoc || (await files.filePickerStartDir()),
    filters: [{ name: 'Word Document', extensions: ['docx'] }],
  });
  if (path && typeof path === 'string') {
    settings.setDocxReferenceDoc(path);
  }
}

// Re-read the current custom CSS file from disk and re-apply it. Useful when
// the user edits the .css file outside the app.
const isCssRefreshing = ref(false);
// One full revolution of the 0.7s spin animation. Reading a local .css file is
// near-instant, so without a floor the spinner would show for a single frame
// and the click would read as "nothing happened".
const CSS_REFRESH_MIN_MS = 700;
async function refreshCustomCss() {
  if (!settings.customCssPath || isCssRefreshing.value) return;
  const startedAt = Date.now();
  isCssRefreshing.value = true;
  try {
    // loadCustomTheme *removes* the theme when the file can't be read, so a
    // blanket success toast would claim a reload while wiping the user's CSS.
    const applied = await loadCustomTheme(settings.customCssPath);
    if (applied) toasts.success(t('settings.customCssReloaded'));
    else toasts.error(t('settings.customCssReloadFailed'));
  } finally {
    // Stop on a whole revolution so the icon never freezes mid-rev. At least
    // one full turn — Math.ceil alone yields 0 for a sub-millisecond read,
    // which would skip the spin entirely.
    const elapsed = Date.now() - startedAt;
    const revs = Math.max(1, Math.ceil(elapsed / CSS_REFRESH_MIN_MS));
    const remaining = revs * CSS_REFRESH_MIN_MS - elapsed;
    if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
    isCssRefreshing.value = false;
  }
}

// v2.5: theme marketplace modal — opened from the Custom CSS section.
const themeMarketplaceOpen = ref(false);
function openThemeMarketplace() {
  themeMarketplaceOpen.value = true;
}

const fontCheckTick = ref(0);
const baseFontFamilies = [
  // Common Chinese writing faces (cross-platform stacks so KaiTi/SongTi/FangSong/HeiTi work on Windows, macOS & Linux)
  { label: '宋体 (SimSun / Songti)', value: '"Songti SC", "SimSun", "STSong", "Noto Serif CJK SC", serif' },
  { label: '楷体 (KaiTi / Kaiti)', value: '"Kaiti SC", "KaiTi", "STKaiti", "LXGW WenKai", serif' },
  { label: '仿宋 (FangSong)', value: '"STFangsong", "FangSong", "FangSong_GB2312", serif' },
  { label: '黑体 (SimHei / Heiti)', value: '"Heiti SC", "SimHei", "PingFang SC", "Microsoft YaHei", sans-serif' },
  { label: '幼圆 / 圆体 (YouYuan / Yuanti)', value: '"Yuanti SC", "YouYuan", "PingFang SC", sans-serif' },
  { label: '华文中宋 (STZhongsong)', value: '"STZhongsong", "Songti SC", "SimSun", serif' },
  { label: '苹方 (PingFang SC)', value: 'PingFang SC' },
  { label: '微软雅黑 (Microsoft YaHei)', value: 'Microsoft YaHei' },
  { label: 'Noto Sans CJK SC (思源黑体)', value: 'Noto Sans CJK SC' },
  { label: 'Noto Serif CJK SC (思源宋体)', value: 'Noto Serif CJK SC' },
  { label: 'HarmonyOS Sans SC (鸿蒙黑体)', value: 'HarmonyOS Sans SC' },
  { label: 'MiSans (小米兰亭)', value: 'MiSans' },
  { label: 'Source Han Sans (思源黑体)', value: 'Source Han Sans SC' },
  { label: 'Source Han Serif (思源宋体)', value: 'Source Han Serif SC' },
  // Writing-friendly CJK faces (open source, install separately if missing)
  { label: 'LXGW WenKai 霞鹜文楷', value: 'LXGW WenKai' },
  { label: 'LXGW Bright 霞鹜新晨宋', value: 'LXGW Bright' },
  { label: 'TsangerJinKai 仓耳今楷', value: 'TsangerJinKai03 W04' },
  // Proportional — for prose / long-form writing
  { label: 'System Sans (系统默认无衬线)', value: '-apple-system, "Segoe UI", system-ui, sans-serif', alwaysAvailable: true },
  { label: 'Georgia (Serif)', value: 'Georgia' },
  { label: 'Times New Roman (Serif)', value: 'Times New Roman' },
  { label: 'Roboto', value: 'Roboto' },
  // Monospace — for code-heavy editing
  { label: 'JetBrains Mono', value: 'JetBrains Mono' },
  { label: 'SF Mono', value: 'SF Mono' },
  { label: 'Menlo', value: 'Menlo' },
  { label: 'Consolas', value: 'Consolas' },
  { label: 'Fira Code', value: 'Fira Code' },
];
const localDiscoveredFonts = ref<Array<{ label: string; value: string; alwaysAvailable?: boolean }>>([]);
const fontFamilies = computed(() => {
  void fontCheckTick.value;
  const zh = isZhLocale.value;
  const localSet = new Set(localDiscoveredFonts.value.map((f) => f.value.toLowerCase()));
  const existing = new Set(baseFontFamilies.map((f) => f.value.toLowerCase()));
  const extras = localDiscoveredFonts.value
    .filter((f) => !existing.has(f.value.toLowerCase()))
    .map((f) => ({ ...f, alwaysAvailable: true }));
  return [...baseFontFamilies, ...extras].map((f) => {
    const installed =
      Boolean(f.alwaysAvailable) ||
      localSet.has(f.value.toLowerCase()) ||
      isFontStackInstalled(f.value, false);
    return {
      ...f,
      installed,
      displayLabel: formatFontOptionLabel(f.label, installed, zh),
    };
  });
});
const fontFamilyPresetValues = computed(() => new Set(fontFamilies.value.map((f) => f.value)));

// #956 — Code font preset dropdown with installed-status badge + custom fallback.
const codeFontFamilies = computed(() => {
  void fontCheckTick.value;
  const zh = isZhLocale.value;
  return CODE_FONT_PRESETS.map((f) => {
    const installed = isFontStackInstalled(f.value, Boolean(f.alwaysAvailable));
    const baseLabel =
      f.value === ''
        ? (zh ? '系统默认等宽 (System Mono)' : 'System Default Monospace')
        : f.label;
    return {
      ...f,
      installed,
      displayLabel: formatFontOptionLabel(baseLabel, installed, zh),
    };
  });
});
const codeFontPresetValues = computed(() => new Set(codeFontFamilies.value.map((f) => f.value)));
const inCustomCodeFontMode = ref(!codeFontPresetValues.value.has(settings.codeFontFamily));
const customCodeFontFamily = ref(
  inCustomCodeFontMode.value ? settings.codeFontFamily : '',
);
const codeFontSelectValue = computed(() =>
  inCustomCodeFontMode.value ? '__custom__' : settings.codeFontFamily,
);
function onSelectCodeFontFamily(v: string) {
  if (v === '__custom__') {
    inCustomCodeFontMode.value = true;
    return;
  }
  inCustomCodeFontMode.value = false;
  customCodeFontFamily.value = '';
  settings.setCodeFontFamily(v);
}
function onCustomCodeFontInput(v: string) {
  customCodeFontFamily.value = v;
  settings.setCodeFontFamily(v.trim());
}
watch(
  () => settings.codeFontFamily,
  (val) => {
    if (codeFontPresetValues.value.has(val)) {
      if (val !== '' || !inCustomCodeFontMode.value) {
        inCustomCodeFontMode.value = false;
        customCodeFontFamily.value = '';
      }
    } else {
      inCustomCodeFontMode.value = true;
      customCodeFontFamily.value = val;
    }
  },
);
// Track custom-mode independently of settings.fontFamily so selecting
// "自定义…" reveals the input even before user types anything.
const inCustomMode = ref(!fontFamilyPresetValues.value.has(settings.fontFamily));
const customFontFamily = ref(
  inCustomMode.value ? settings.fontFamily : ''
);
async function refreshLocalFonts(force = false) {
  const { discoverLocalFontFiles } = await import('../lib/custom-font');
  const files = await discoverLocalFontFiles(undefined, force);
  const seen = new Set<string>();
  const list: Array<{ label: string; value: string }> = [];
  for (const f of files) {
    const key = f.family.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ label: `${f.family} (${f.name})`, value: f.family });
  }
  localDiscoveredFonts.value = list;
  if (fontFamilyPresetValues.value.has(settings.fontFamily)) {
    inCustomMode.value = false;
  }
}
void refreshLocalFonts(false);
watch(
  () => props.open,
  (open) => {
    if (open) {
      clearFontAvailabilityCache();
      fontCheckTick.value += 1;
      if (codeFontPresetValues.value.has(settings.codeFontFamily)) {
        inCustomCodeFontMode.value = false;
        customCodeFontFamily.value = '';
      } else {
        inCustomCodeFontMode.value = true;
        customCodeFontFamily.value = settings.codeFontFamily;
      }
      void refreshLocalFonts(true);
    }
  },
);
function onSelectFontFamily(v: string) {
  if (v === '__custom__') {
    inCustomMode.value = true;
    return;
  }
  inCustomMode.value = false;
  customFontFamily.value = '';
  settings.setFontFamily(v);
}
function onCustomFontInput(v: string) {
  customFontFamily.value = v;
  if (v.trim()) settings.setFontFamily(v.trim());
}
const fontFileInput = ref<HTMLInputElement | null>(null);
function triggerFontFilePick() {
  fontFileInput.value?.click();
}
async function onFontFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const { persistPickedFontFile } = await import('../lib/custom-font');
    const buf = await file.arrayBuffer();
    const cleanFamily = await persistPickedFontFile(file.name, buf);
    clearFontAvailabilityCache();
    fontCheckTick.value += 1;
    await refreshLocalFonts(true);
    inCustomMode.value = !fontFamilyPresetValues.value.has(cleanFamily);
    customFontFamily.value = inCustomMode.value ? cleanFamily : '';
    settings.setFontFamily(cleanFamily);
    toasts.success(
      settings.language === 'zh'
        ? `已加载并保存字体：${cleanFamily}`
        : `Loaded & saved font: ${cleanFamily}`,
    );
  } catch (err) {
    toasts.error(String(err));
  } finally {
    input.value = '';
  }
}
const fontFamilySelectValue = computed(() =>
  inCustomMode.value ? '__custom__' : settings.fontFamily
);

// ---- v2.5 F3: PDF / print export defaults ---------------------------------

const pdfMmRangeError = ref(false);
function onCustomMmChange(
  field:
    | 'customWidthMm'
    | 'customHeightMm'
    | 'customMarginTopMm'
    | 'customMarginRightMm'
    | 'customMarginBottomMm'
    | 'customMarginLeftMm',
  raw: string,
) {
  const n = Number(raw);
  // Width/height accept 50–500 mm; margins 5–100 mm. Out-of-range silently
  // clamps (the store also clamps) but flag the error inline so the user
  // sees feedback if they mistype "500" into a 5–100 field.
  const isMargin = field.startsWith('customMargin');
  const min = isMargin ? 5 : 50;
  const max = isMargin ? 100 : 500;
  if (!Number.isFinite(n) || n < min || n > max) {
    pdfMmRangeError.value = true;
  } else {
    pdfMmRangeError.value = false;
  }
  // Forward what we have — the store clamps to the safe range, so a typo
  // won't produce a half-page-wide margin.
  settings.setPdfDefaults({ [field]: n } as any);
}

// PDF font select: the dropdown uses the same `fontFamilies` list as the
// editor; the empty value means "inherit / use stylesheet default."
const pdfFontSelectValue = computed(() =>
  fontFamilyPresetValues.value.has(settings.pdfDefaults.fontFamily)
    ? settings.pdfDefaults.fontFamily
    : settings.pdfDefaults.fontFamily
      ? '__custom_pdf__'
      : ''
);
function onSelectPdfFont(v: string) {
  if (v === '__custom_pdf__') return;
  settings.setPdfDefaults({ fontFamily: v });
}
</script>

<template>
  <DsModal
    :model-value="open"
    :title="t('settings.title')"
    width="984px"
    resizable
    draggable
    :min-width="760"
    :min-height="460"
    persist-key="solomd.settingsModalBounds"
    class="settings-modal"
    @update:model-value="emit('close')"
  >
      <div class="settings__search">
        <input
          ref="searchInput"
          v-model="searchQuery"
          type="search"
          class="settings__search-input"
          :placeholder="t('settings.searchPlaceholder')"
          :aria-label="t('settings.searchPlaceholder')"
          spellcheck="false"
          autocomplete="off"
          @keydown.enter="onSearchEnter"
        />
        <template v-if="searching">
          <span class="settings__search-steps">
            <button
              type="button"
              class="settings__search-step"
              :disabled="searchHitCount === 0"
              :title="t('settings.searchPrev')"
              :aria-label="t('settings.searchPrev')"
              @click="stepHit(-1)"
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
            </button>
            <button
              type="button"
              class="settings__search-step"
              :disabled="searchHitCount === 0"
              :title="t('settings.searchNext')"
              :aria-label="t('settings.searchNext')"
              @click="stepHit(1)"
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
            </button>
          </span>
          <span
            class="settings__search-count"
            aria-live="polite"
            :title="currentHit >= 0 ? t('settings.searchPosition', { i: currentHit + 1, n: searchHitCount }) : undefined"
          >
            <template v-if="currentHit >= 0">
              <span aria-hidden="true">{{ currentHit + 1 }}/{{ searchHitCount }}</span>
              <span class="settings__sr-only">{{ t('settings.searchPosition', { i: currentHit + 1, n: searchHitCount }) }}</span>
            </template>
            <template v-else>{{ t('settings.searchCount', { n: searchHitCount }) }}</template>
          </span>
        </template>
      </div>
      <div class="settings__layout">
        <!-- v3.0 — left-side category nav. Click switches the right-side
             content panel; only one category visible at a time. -->
        <nav class="settings__nav">
          <template v-for="c in categories" :key="c.id">
            <button
              v-show="navVisible(c.id)"
              class="settings__nav-item"
              :class="{ 'settings__nav-item--active': !searching && activeCategory === c.id }"
              @click="pickCategory(c.id)"
            >
              <Icons class="settings__nav-icon" :name="c.icon" :size="16" />
              <span class="settings__nav-label">{{ t(c.labelKey) }}</span>
            </button>
          </template>
          <div class="settings__nav-supporter-wrap">
            <button
              type="button"
              class="settings__nav-item settings__nav-supporter"
              :class="{ 'settings__nav-supporter--active': Boolean(activeSupporterBadge) }"
              @click="supportModalOpen = true"
            >
              <Icons class="settings__nav-icon settings__nav-supporter-icon" name="heart" :size="16" />
              <span class="settings__nav-label">
                {{
                  activeSupporterBadge
                    ? `${activeSupporterBadge.icon} ${activeSupporterBadge.label}`
                    : t('about.sponsor')
                }}
              </span>
              <span class="settings__nav-supporter-pill">
                {{
                  activeSupporterBadge
                    ? (isZhLocale ? '已点亮' : 'Active')
                    : (isZhLocale ? '✨ 徽章' : '✨ Badge')
                }}
              </span>
            </button>
            <div v-if="appVersion" class="settings__nav-version-row">
              <button
                type="button"
                class="settings__nav-version"
                :title="isZhLocale ? '点击复制版本号' : 'Click to copy version'"
                @click="copyAppVersion"
              >
                SoloMD v{{ appVersion }}
              </button>
              <button
                v-if="!isMobilePlatform && !masBuild"
                type="button"
                class="settings__nav-update-btn"
                :disabled="checkingUpdate"
                :title="t('settings.checkUpdate')"
                @click="manualCheckUpdate"
              >
                {{ checkingUpdate ? '…' : (isZhLocale ? '检查更新' : 'Update') }}
              </button>
            </div>
          </div>
        </nav>
      <div
        ref="bodyEl"
        class="settings__body"
        :data-active-cat="searching ? undefined : activeCategory"
        :data-active-basics="searching ? undefined : activeBasicsBranch"
        :data-active-plugins="searching ? undefined : activePluginsBranch"
        :data-searching="searching ? '' : undefined"
      >
        <div v-if="!searching" class="settings__page-head">
          <h2 class="settings__page-title">{{ t(activeCategoryLabelKey) }}</h2>
          <button
            v-if="activeCategory === 'plugins' && !IS_APP_STORE_BUILD"
            type="button"
            class="settings__publish-btn"
            data-testid="settings-publish-btn"
            @click="openPublishFromSettings"
          >
            {{ isZhLocale ? '发布...' : 'Publish...' }}
          </button>
        </div>
        <!-- #668 — Sub-tabs for the Basics category so 50+ settings stay organized -->
        <nav
          v-if="!searching && activeCategory === 'basics'"
          class="settings__sync-subnav"
          role="tablist"
          aria-label="General settings navigation"
        >
          <button
            v-for="sub in basicsBranches"
            :key="sub.id"
            type="button"
            role="tab"
            class="settings__sync-subnav-tab"
            :class="{ 'settings__sync-subnav-tab--active': activeBasicsBranch === sub.id }"
            :aria-selected="activeBasicsBranch === sub.id"
            @click="pickBasicsBranch(sub.id)"
          >
            {{ sub.label }}
          </button>
        </nav>
        <!-- #528 — Single top-level Sync category tab bar right below the page title -->
        <nav
          v-if="!searching && activeCategory === 'sync'"
          class="settings__sync-subnav"
          role="tablist"
          aria-label="Sync mode navigation"
        >
          <button
            v-for="sub in syncBranches"
            :key="sub.id"
            type="button"
            role="tab"
            class="settings__sync-subnav-tab"
            :class="{ 'settings__sync-subnav-tab--active': activeSyncBranch === sub.id }"
            :aria-selected="activeSyncBranch === sub.id"
            @click="pickSyncBranch(sub.id)"
          >
            {{ sub.label }}
          </button>
        </nav>
        <!-- #968 — Separate Plugins sub-tabs (Config / Marketplace / Lightweight) -->
        <nav
          v-if="!searching && activeCategory === 'plugins' && pluginsBranches.length > 1"
          class="settings__sync-subnav"
          role="tablist"
          aria-label="Plugins navigation"
        >
          <button
            v-for="sub in pluginsBranches"
            :key="sub.id"
            type="button"
            role="tab"
            class="settings__sync-subnav-tab"
            :class="{ 'settings__sync-subnav-tab--active': activePluginsBranch === sub.id }"
            :aria-selected="activePluginsBranch === sub.id"
            @click="pickPluginsBranch(sub.id)"
          >
            {{ sub.label }}
          </button>
        </nav>
        <template v-if="searching">
          <h2
            v-for="(c, i) in categories"
            v-show="catsWithHits.has(c.id)"
            :key="'sg-' + c.id"
            class="settings__search-group"
            :style="{ order: i * 2 }"
          ><Icons class="settings__search-group-icon" :name="c.icon" :size="14" />{{ t(c.labelKey) }}</h2>
          <p v-if="searchHitCount === 0" class="settings__search-empty">
            {{ t('settings.searchEmpty', { q: searchQuery.trim() }) }}
          </p>
        </template>
        <section data-cat="basics" data-basics="appearance">
          <label>{{ t('settings.language') }}</label>
          <select
            :value="settings.language"
            @change="settings.setLanguage(($event.target as HTMLSelectElement).value as AppLanguage)"
          >
            <option value="en">English</option>
            <option value="zh">简体中文</option>
            <option value="zh-TW">繁體中文</option>
            <option value="ja">日本語</option>
            <option value="ko">한국어</option>
            <option value="de">Deutsch</option>
            <option value="fr">Français</option>
            <option value="es">Español</option>
            <option value="pt">Português</option>
            <option value="it">Italiano</option>
            <option value="pl">Polski</option>
            <option value="nl">Nederlands</option>
            <option value="tr">Türkçe</option>
            <option value="sv">Svenska</option>
            <option value="no">Norsk</option>
            <option value="da">Dansk</option>
            <option value="fi">Suomi</option>
            <option value="cs">Čeština</option>
            <option value="uk">Українська</option>
            <option value="ru">Русский</option>
            <option value="ar">العربية</option>
            <option value="he">עברית</option>
            <option value="fa">فارسی</option>
            <option value="ur">اردو</option>
            <option value="vi">Tiếng Việt</option>
            <option value="id">Bahasa Indonesia</option>
            <option value="ms">Bahasa Melayu</option>
            <option value="th">ภาษาไทย</option>
            <option value="hi">हिन्दी</option>
            <option value="ca">Català</option>
            <option value="ro">Română</option>
            <option value="hu">Magyar</option>
            <option value="el">Ελληνικά</option>
            <option value="sk">Slovenčina</option>
            <option value="hr">Hrvatski</option>
          </select>
        </section>

        <section data-cat="basics" data-basics="appearance">
          <label>{{ t('settings.theme') }}</label>
          <select
            :value="settings.followSystemTheme ? 'system' : settings.theme"
            @change="settings.setTheme(($event.target as HTMLSelectElement).value as Theme | 'system')"
          >
            <option v-for="th in themeOptions(t)" :key="th.value" :value="th.value">{{ th.label }}</option>
          </select>
          <div style="margin-top:10px;">
            <label style="display:block;margin-bottom:4px;">{{ t('settings.mermaidStyle') }}</label>
            <select
              :value="settings.mermaidStyle"
              @change="settings.setMermaidStyle(($event.target as HTMLSelectElement).value as MermaidRenderStyle)"
            >
              <option value="soft">{{ t('settings.mermaidStyleSoft') }}</option>
              <option value="sharp">{{ t('settings.mermaidStyleSharp') }}</option>
              <option value="native">{{ t('settings.mermaidStyleNative') }}</option>
            </select>
          </div>
          <div class="settings__custom-colors" style="display:flex;align-items:center;gap:12px;margin-top:8px;flex-wrap:wrap;font-size:12px;">
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '背景色' : 'Background' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customBgDark || '#1e1e1e') : (settings.customBgLight || '#ffffff')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customBgDark: ($event.target as HTMLInputElement).value } : { customBgLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '文字色' : 'Text' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customTextDark || '#d4d4d4') : (settings.customTextLight || '#1f2328')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customTextDark: ($event.target as HTMLInputElement).value } : { customTextLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '高亮色' : 'Highlight' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customHighlightDark || '#ffd43b') : (settings.customHighlightLight || '#ffd400')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customHighlightDark: ($event.target as HTMLInputElement).value } : { customHighlightLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '当前行色' : 'Active line' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customActiveLineDark || '#e07b39') : (settings.customActiveLineLight || '#e07b39')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customActiveLineDark: ($event.target as HTMLInputElement).value } : { customActiveLineLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '代码块底色' : 'Code BG' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customCodeBgDark || '#24262a') : (settings.customCodeBgLight || '#f3f4f6')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customCodeBgDark: ($event.target as HTMLInputElement).value } : { customCodeBgLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span>{{ settings.language === 'zh' ? '引用块底色' : 'Quote BG' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customQuoteBgDark || '#2b2722') : (settings.customQuoteBgLight || '#fcf8f1')"
                style="width:24px;height:24px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customQuoteBgDark: ($event.target as HTMLInputElement).value } : { customQuoteBgLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <button
              v-if="settings.customBgLight || settings.customTextLight || settings.customBgDark || settings.customTextDark || settings.customHighlightLight || settings.customHighlightDark || settings.customActiveLineLight || settings.customActiveLineDark || settings.customCodeBgLight || settings.customCodeBgDark || settings.customQuoteBgLight || settings.customQuoteBgDark"
              type="button"
              class="hint-btn"
              @click="settings.resetCustomThemeColors()"
            >
              {{ settings.language === 'zh' ? '恢复默认配色' : 'Reset colors' }}
            </button>
          </div>
          <!-- #282 — the reporter picked "Dark (One Dark)" and the app stayed
               light (his screenshots read #e6e5e0, which is Soft UI's --bg to
               the byte). It was doing exactly what it was told: 14 of the 15
               marketplace themes declare their palette for `:root,
               :root[data-theme="light"], :root[data-theme="dark"]` in one
               rule, and custom-theme.ts injects them after the app bundle —
               so they win in BOTH slots and this dropdown stops changing a
               single colour. Nothing said so: the custom-CSS control lives
               under Advanced, three categories from here. Say it where the
               choice is made, and make undoing it one click. -->
          <p v-if="customThemeName" class="setting-hint setting-hint--warn">
            {{ t('settings.customThemeOverrides', { name: customThemeName }) }}
            <button type="button" class="hint-btn" @click="settings.setCustomCssPath('')">
              {{ t('settings.customThemeDisable') }}
            </button>
          </p>
        </section>

        <!-- #694 / #713 — Custom CSS Theme placed directly below Theme in Basics -> Appearance -->
        <section data-cat="basics" data-basics="appearance">
          <label>{{ t('settings.customCss') }}</label>
          <div class="row" style="gap: 8px; align-items: center; flex-wrap: wrap;">
            <button @click="pickCustomCss">{{ t('settings.pickCss') }}</button>
            <button v-if="!IS_APP_STORE_BUILD" @click="openThemeMarketplace">{{ t('themes.browseBtn') }}</button>
            <button v-if="settings.customCssPath" @click="settings.setCustomCssPath('')">{{ t('settings.clear') }}</button>
          </div>
          <div v-if="settings.customCssPath" class="css-path-row" style="font-size: 11px; color: var(--text-faint); word-break: break-all; margin-top: 4px;">
            <span>{{ settings.customCssPath }}</span>
            <button type="button" class="refresh-css-btn" :title="t('settings.refreshCss')" :aria-label="t('settings.refreshCss')" :disabled="isCssRefreshing" @click="refreshCustomCss">
              <svg :class="{ 'is-spinning': isCssRefreshing }" xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
          </div>
          <p v-if="!IS_APP_STORE_BUILD" class="setting-hint">{{ t('themes.browseHint') }}</p>
        </section>

        <!-- Supporter micro-guide card on the first page (Option A) -->
        <div
          data-cat="basics" data-basics="appearance"
          class="settings__supporter-guide"
          :class="{ 'settings__supporter-guide--active': Boolean(activeSupporterBadge) }"
        >
          <div class="settings__supporter-guide-main">
            <div class="settings__supporter-guide-title">
              <span class="settings__supporter-guide-sparkle">✨</span>
              <span>
                {{
                  activeSupporterBadge
                    ? (isZhLocale ? '感谢你支持 SoloMD 独立开发' : 'Thank you for supporting SoloMD')
                    : (isZhLocale ? '喜欢 SoloMD？' : 'Enjoying SoloMD?')
                }}
              </span>
              <span v-if="activeSupporterBadge" class="settings__supporter-guide-tag">
                {{ activeSupporterBadge.icon }} {{ activeSupporterBadge.label }}
              </span>
            </div>
            <p class="settings__supporter-guide-desc">
              {{
                activeSupporterBadge
                  ? (isZhLocale
                      ? '你的专属「✨ 支持者」徽章已永久点亮，再次感谢你的认可与鼓励。'
                      : 'Your exclusive "✨ Supporter" badge is permanently active. Thank you for helping keep SoloMD independent.')
                  : (isZhLocale
                      ? 'SoloMD 坚持本地优先、永久免费无广告。请开发者喝杯咖啡，即可永久点亮专属「✨ 支持者」徽章。'
                      : 'SoloMD is local-first, free forever, and ad-free. Buy the developer a coffee to permanently unlock your "✨ Supporter" badge.')
              }}
            </p>
          </div>
          <button
            type="button"
            class="settings__supporter-guide-btn"
            @click="supportModalOpen = true"
          >
            <Icons class="settings__supporter-guide-heart" name="heart" :size="14" />
            <span>
              {{
                activeSupporterBadge
                  ? (isZhLocale ? '查看支持者徽章' : 'View Badge')
                  : (isZhLocale ? '支持独立开发' : 'Support SoloMD')
              }}
            </span>
          </button>
        </div>

        <section data-cat="basics" data-basics="typography">
          <label>{{ t('settings.fontFamily') }}</label>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <select
              :value="fontFamilySelectValue"
              style="flex:1;min-width:180px;"
              @change="onSelectFontFamily(($event.target as HTMLSelectElement).value)"
            >
              <option
                v-for="f in fontFamilies"
                :key="f.label"
                :value="f.value"
                :style="f.installed ? undefined : 'color: var(--text-muted);'"
              >
                {{ f.displayLabel }}
              </option>
              <option value="__custom__">{{ t('settings.customFont') }}</option>
            </select>
            <button type="button" class="hint-btn" @click="triggerFontFilePick">
              {{ settings.language === 'zh' ? '选择字体文件…' : 'Browse font file…' }}
            </button>
            <input
              ref="fontFileInput"
              type="file"
              accept=".ttf,.otf,.woff2,.woff,.ttc"
              style="display:none;"
              @change="onFontFilePicked"
            />
          </div>
          <input
            v-if="fontFamilySelectValue === '__custom__'"
            type="text"
            :placeholder="t('settings.customFontPlaceholder')"
            :value="customFontFamily"
            @input="onCustomFontInput(($event.target as HTMLInputElement).value)"
            class="settings__field settings__field--sub"
          />
          <p class="setting-hint">{{ t('settings.fontFamilyHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>{{ t('settings.codeFontFamily') }}</label>
          <select
            :value="codeFontSelectValue"
            class="settings__field"
            @change="onSelectCodeFontFamily(($event.target as HTMLSelectElement).value)"
          >
            <option
              v-for="f in codeFontFamilies"
              :key="f.label"
              :value="f.value"
              :style="f.installed ? undefined : 'color: var(--text-muted);'"
            >
              {{ f.displayLabel }}
            </option>
            <option value="__custom__">{{ t('settings.customFont') }}</option>
          </select>
          <input
            v-if="codeFontSelectValue === '__custom__'"
            type="text"
            :placeholder="t('settings.codeFontFamilyPlaceholder')"
            :value="customCodeFontFamily"
            @input="onCustomCodeFontInput(($event.target as HTMLInputElement).value)"
            class="settings__field settings__field--sub"
          />
          <p class="setting-hint">{{ t('settings.codeFontFamilyHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>{{ t('settings.fontSize') }}: {{ settings.fontSize }}px</label>
          <input
            type="range"
            min="10"
            max="28"
            :value="settings.fontSize"
            @input="settings.setFontSize(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>
            {{ t('settings.lineHeight') }}: {{ (settings.lineHeight || 1.8).toFixed(2) }}
            <button
              v-if="Math.abs((settings.lineHeight || 1.8) - 1.8) > 0.001"
              type="button"
              class="link-button"
              style="margin-left: 8px;"
              @click="settings.resetLineHeight()"
            >
              {{ t('settings.globalZoomReset') }}
            </button>
          </label>
          <input
            type="range"
            min="1.2"
            max="2.6"
            step="0.05"
            :value="settings.lineHeight || 1.8"
            @input="settings.setLineHeight(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>
            {{ t('settings.paragraphSpacing') }}: {{ (settings.paragraphSpacing ?? 0.9).toFixed(2) }}em
            <button
              v-if="Math.abs((settings.paragraphSpacing ?? 0.9) - 0.9) > 0.001"
              type="button"
              class="link-button"
              style="margin-left: 8px;"
              @click="settings.resetParagraphSpacing()"
            >
              {{ t('settings.globalZoomReset') }}
            </button>
          </label>
          <input
            type="range"
            min="0"
            max="2"
            step="0.05"
            :value="settings.paragraphSpacing ?? 0.9"
            @input="settings.setParagraphSpacing(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>
            {{ t('settings.letterSpacing') }}: {{ (settings.letterSpacing ?? 0.02).toFixed(2) }}em
            <button
              v-if="Math.abs((settings.letterSpacing ?? 0.02) - 0.02) > 0.001"
              type="button"
              class="link-button"
              style="margin-left: 8px;"
              @click="settings.resetLetterSpacing()"
            >
              {{ t('settings.globalZoomReset') }}
            </button>
          </label>
          <input
            type="range"
            min="-0.02"
            max="0.15"
            step="0.01"
            :value="settings.letterSpacing ?? 0.02"
            @input="settings.setLetterSpacing(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            {{ settings.language === 'zh' ? '图片、图表、公式对齐方式' : 'Images, Diagrams & Math Alignment' }}
          </label>
          <div class="settings__field settings__field--seg" style="display:flex;gap:6px;justify-content:flex-end;">
            <button
              v-for="opt in (['left', 'center', 'right'] as const)"
              :key="opt"
              type="button"
              class="settings-seg-btn"
              :class="{ 'is-active': settings.editorMediaAlign === opt }"
              :style="settings.editorMediaAlign === opt ? 'padding:4px 12px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:#fff;font-size:12px;cursor:pointer;' : 'padding:4px 12px;border-radius:6px;border:1px solid var(--border);background:var(--fill-1);color:var(--text-2);font-size:12px;cursor:pointer;'"
              @click="settings.setEditorMediaAlign(opt)"
            >
              {{
                opt === 'left'
                  ? (settings.language === 'zh' ? '居左' : 'Left')
                  : opt === 'center'
                    ? (settings.language === 'zh' ? '居中' : 'Center')
                    : (settings.language === 'zh' ? '居右' : 'Right')
              }}
            </button>
          </div>
          <p class="setting-hint">
            {{
              settings.language === 'zh'
                ? '对实时编辑、预览与阅读模式生效（自定义导出可独立设置）。'
                : 'Applies to Live Edit, Preview, and Reading modes (Custom Export has its own override).'
            }}
          </p>
        </section>

        <section data-cat="basics" data-basics="typography">
          <label>
            <input
              type="checkbox"
              :checked="settings.docxFirstLineIndent"
              @change="settings.toggleDocxFirstLineIndent()"
            />
            {{ settings.language === 'zh' ? '正文自动增加段落前置空格（Word 导出首行缩进 2 字符）' : 'Auto First-Line Paragraph Indent (DOCX Export)' }}
          </label>
          <p class="setting-hint">
            {{
              settings.language === 'zh'
                ? '开启后导出 .docx 时自动为每个正文段落设置首行缩进 2 个中文字符（标题、列表、代码块与图片不受影响）。'
                : 'Automatically indents the first line of body paragraphs by 2 CJK chars when exporting to Word (.docx).'
            }}
          </p>
        </section>

        <section data-cat="basics" data-basics="appearance">
          <label>{{ t('settings.uiFontSize') }}: {{ settings.uiFontSize }}px</label>
          <input
            type="range"
            min="10"
            max="20"
            :value="settings.uiFontSize"
            @input="settings.setUiFontSize(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="appearance">
          <label>
            {{ t('settings.globalZoom') }}:
            {{ Math.round((settings.globalZoom || 1) * 100) }}%
          </label>
          <input
            type="range"
            min="0.75"
            max="2.5"
            step="0.05"
            :value="settings.globalZoom"
            @input="settings.setGlobalZoom(+($event.target as HTMLInputElement).value)"
          />
          <p class="setting-hint">
            {{ t('settings.globalZoomHint') }}
            <button
              type="button"
              class="link-button"
              style="margin-left: 8px;"
              @click="settings.resetZoom()"
            >
              {{ t('settings.globalZoomReset') }}
            </button>
          </p>
          <label>
            <input
              type="checkbox"
              :checked="settings.wheelZoomEnabled"
              @change="settings.toggleWheelZoom()"
            />
            {{ t('settings.wheelZoom') }}
          </label>
          <p class="setting-hint">{{ t('settings.wheelZoomHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.wordWrap" @change="settings.toggleWordWrap()" />
            {{ t('settings.wordWrap') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.showLineNumbers" @change="settings.toggleLineNumbers()" />
            {{ t('settings.lineNumbers') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>{{ t('settings.scrollbarStyle') }}</label>
          <select
            :value="settings.scrollbarStyle"
            @change="settings.setScrollbarStyle(($event.target as HTMLSelectElement).value as ScrollbarStyle)"
          >
            <option value="slim">{{ t('settings.scrollbarStyleSlim') }}</option>
            <option value="classic">{{ t('settings.scrollbarStyleClassic') }}</option>
            <option value="auto-hide">{{ t('settings.scrollbarStyleAutoHide') }}</option>
            <option value="hidden">{{ t('settings.scrollbarStyleHidden') }}</option>
          </select>
          <div class="hint">{{ t('settings.scrollbarStyleHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.showEditorMinimap" @change="settings.toggleEditorMinimap()" />
            {{ t('settings.showEditorMinimap') }}
          </label>
          <div class="hint">{{ t('settings.showEditorMinimapHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>{{ t('settings.minimapWidth') }}: {{ settings.minimapWidth }}px</label>
          <input
            type="range"
            min="48"
            max="140"
            step="4"
            :value="settings.minimapWidth"
            :disabled="!settings.showEditorMinimap && !settings.showPreviewMinimap"
            @input="settings.setMinimapWidth(+($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.sourceLineNumbers" @change="settings.toggleSourceLineNumbers()" />
            {{ t('settings.sourceLineNumbers') }}
          </label>
          <div class="hint">{{ t('settings.sourceLineNumbersHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.solidCursor" @change="settings.toggleSolidCursor()" />
            {{ t('settings.solidCursor') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.viewMode === 'liveEdit' || (settings.viewMode === 'split' && settings.livePreview)" @change="settings.toggleLivePreview()" />
            {{ t('settings.livePreview') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.alwaysShowMarkers" @change="settings.toggleAlwaysShowMarkers()" />
            {{ t('settings.alwaysShowMarkers') }}
          </label>
          <div class="hint">{{ t('settings.alwaysShowMarkersHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.hideActiveLineMarkers"
              :disabled="settings.alwaysShowMarkers"
              @change="settings.toggleHideActiveLineMarkers()"
            />
            {{ isZhLocale ? '纯粹所见即所得（始终隐藏 # / ** 等语法标记）' : 'Pure WYSIWYG (keep all Markdown syntax hidden at all times)' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '开启后，鼠标悬停、点击、移动光标或拖动选中文本时均不显示 #、**、图片语法、链接 URL 及「源码」按钮，体验如同 Typora 的纯粹所见即所得模式。'
              : 'When enabled, hovering, clicking, moving the cursor, or selecting text keeps #, **, image syntax, link URLs, and source buttons completely hidden — just like Typora.' }}
          </div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.hideBlankLinesInLiveEdit"
              @change="settings.toggleHideBlankLinesInLiveEdit()"
            />
            {{ isZhLocale ? '实时模式下隐藏空行（贴近最终排版效果）' : 'Collapse blank lines in Live Edit (WYSIWYG layout)' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '开启后，实时模式下非光标所在空行将自动折叠为紧凑段距（光标移入该空行时自动展开以便编辑，不影响源码与导出）。'
              : 'When enabled, inactive blank lines in Live Edit collapse into compact paragraph gaps (moving the cursor onto a blank line expands it for editing; source text and exports are unchanged).' }}
          </div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.tableToolbarFollowCell"
              @change="settings.toggleTableToolbarFollowCell()"
            />
            {{ isZhLocale ? '表格工具栏跟随活动单元格' : 'Table toolbar follows the active cell' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '开启后，编辑表格时工具栏会悬浮在当前单元格上方（而不是固定在整个表格正上方），鼠标操作距离更短。默认关闭，避免快速移动时干扰写作。'
              : 'When enabled, the floating table toolbar anchors to the cell you are editing instead of the center of the whole table, keeping it within easy mouse reach. Off by default so fast keyboard navigation stays calm.' }}
          </div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.chartClickToZoom"
              @change="settings.toggleChartClickToZoom()"
            />
            {{ isZhLocale ? '点击图表弹出图片放大窗口' : 'Click a chart to open the zoom overlay' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '默认关闭：鼠标经过图表时不再显示放大图标，单击也不会弹出放大窗口。仍可右键图表选择「图片放大(Z)」或「复制为图片(G)」。开启后单击图表即可放大查看。'
              : 'Off by default: hovering no longer shows a zoom icon and clicking a chart does not open the overlay. Use the chart right-click menu ("Zoom image" / "Copy as image") instead. Turn on to restore click-to-zoom.' }}
          </div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.punctuationAutoConvertOnType"
              @change="settings.togglePunctuationAutoConvertOnType()"
            />
            {{ isZhLocale ? '输入时自动转换中英文标点' : 'Convert punctuation automatically while typing' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '默认关闭。开启后，在正文中打字输入标点会自动按下方目标风格转换，并自动跳过代码块、行内代码、数学公式、URL、小数与 Markdown 语法。'
              : 'Off by default. When enabled, punctuation typed in prose is converted to the target style below while skipping code blocks, math, URLs, decimals, and Markdown syntax.' }}
          </div>
          <label style="margin-top:8px;">
            <input
              type="checkbox"
              :checked="settings.punctuationAutoConvert"
              @change="settings.togglePunctuationAutoConvert()"
            />
            {{ isZhLocale ? '粘贴时自动转换中英文标点' : 'Convert punctuation automatically when pasting' }}
          </label>
          <div class="hint">
            {{ isZhLocale
              ? '默认关闭。开启后，粘贴文本会自动转换为下方选择的标点风格（中文或英文）；也可选中文本后按 Ctrl+Alt+;（Mac 上 Cmd+Alt+;）手动转换。'
              : 'Off by default. When enabled, pasted text is converted to the punctuation style selected below; you can also convert the selection manually with Ctrl+Alt+; (Cmd+Alt+; on macOS).' }}
          </div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:6px;">
            <span style="font-size:12px;">{{ isZhLocale ? '目标标点风格' : 'Target punctuation style' }}</span>
            <select
              :value="settings.punctuationTarget"
              @change="settings.setPunctuationTarget(($event.target as HTMLSelectElement).value as 'zh' | 'en')"
            >
              <option value="zh">{{ isZhLocale ? '中文标点（，。；：？！""（）【】）' : 'Chinese punctuation' }}</option>
              <option value="en">{{ isZhLocale ? '英文标点 (,.;:?!""()[])' : 'English punctuation' }}</option>
            </select>
          </div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.collapseBlockSource" @change="settings.toggleCollapseBlockSource()" />
            {{ t('settings.collapseBlockSource') }}
          </label>
          <div class="hint">{{ t('settings.collapseBlockSourceHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <label style="margin:0;">
              <input type="checkbox" :checked="settings.highlightCurrentLine" @change="settings.toggleHighlightCurrentLine()" />
              {{ t('settings.highlightCurrentLine') }}
            </label>
            <label
              v-if="settings.highlightCurrentLine"
              style="display:inline-flex;align-items:center;gap:6px;margin:0;font-size:12px;cursor:pointer;"
            >
              <span>{{ settings.language === 'zh' ? '自定义颜色' : 'Custom color' }}</span>
              <input
                type="color"
                :value="themeFamily(settings.theme) === 'dark' ? (settings.customActiveLineDark || '#e07b39') : (settings.customActiveLineLight || '#e07b39')"
                style="width:22px;height:22px;padding:0;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;"
                @input="settings.setCustomThemeColors(themeFamily(settings.theme) === 'dark' ? { customActiveLineDark: ($event.target as HTMLInputElement).value } : { customActiveLineLight: ($event.target as HTMLInputElement).value })"
              />
            </label>
            <button
              v-if="settings.highlightCurrentLine && (settings.customActiveLineLight || settings.customActiveLineDark)"
              type="button"
              class="hint-btn"
              @click="settings.setCustomThemeColors({ customActiveLineLight: '', customActiveLineDark: '' })"
            >
              {{ settings.language === 'zh' ? '恢复默认' : 'Reset' }}
            </button>
          </div>
          <div class="hint">{{ t('settings.highlightCurrentLineHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.tabTitleFromFirstLine" @change="settings.toggleTabTitleFromFirstLine()" />
            {{ t('settings.tabTitleFromFirstLine') }}
          </label>
          <div class="hint">{{ t('settings.tabTitleFromFirstLineHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.confirmSaveMissingFile" @change="settings.toggleConfirmSaveMissingFile()" />
            {{ t('settings.confirmSaveMissingFile') }}
          </label>
          <div class="hint">{{ t('settings.confirmSaveMissingFileHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>{{ isZhLocale ? '列表内粘贴多行文本' : 'Multi-line paste in lists' }}</label>
          <select
            :value="settings.listMultiLinePasteMode"
            @change="settings.setListMultiLinePasteMode(($event.target as HTMLSelectElement).value as 'softBreak' | 'listItems')"
          >
            <option value="softBreak">
              {{ isZhLocale ? '对齐为软换行（默认）' : 'Align as soft breaks (default)' }}
            </option>
            <option value="listItems">
              {{ isZhLocale ? '每行转为同级列表项' : 'Convert each line to a sibling list item' }}
            </option>
          </select>
          <div class="hint">
            {{ isZhLocale
              ? '在列表项内粘贴多行纯文本时，默认从第 2 行起自动缩进为软换行续行；切换为“每行转为同级列表项”后会自动补齐 - / 递增编号（表格和代码块仍保持原样缩进）。'
              : 'When pasting multi-line text inside a list item, lines 2+ align as soft breaks by default. Switch to sibling list items to prefix each line with - or incrementing numbers (tables and fenced code blocks stay intact).' }}
          </div>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            {{ t('settings.renderStyle') }}
            <select
              :value="settings.renderStyle"
              @change="settings.setRenderStyle(($event.target as HTMLSelectElement).value as 'default' | 'github')"
            >
              <option value="default">{{ t('settings.renderStyleDefault') }}</option>
              <option value="github">{{ t('settings.renderStyleGithub') }}</option>
            </select>
          </label>
          <div class="hint">{{ t('settings.renderStyleHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input type="checkbox" :checked="settings.autoNumberHeadings" @change="settings.toggleAutoNumberHeadings()" />
            {{ t('settings.autoNumberHeadings') }}
          </label>
          <div class="hint">{{ t('settings.autoNumberHeadingsHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input type="checkbox" :checked="settings.showPdfPageBreaks" @change="settings.toggleShowPdfPageBreaks()" />
            {{ t('settings.showPdfPageBreaks') }}
          </label>
          <div class="hint">{{ t('settings.showPdfPageBreaksHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input type="checkbox" :checked="settings.showPreviewMinimap" @change="settings.togglePreviewMinimap()" />
            {{ t('settings.showPreviewMinimap') }}
          </label>
          <div class="hint">{{ t('settings.showPreviewMinimapHint') }}</div>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>
            <input type="checkbox" :checked="settings.showOutline" @change="onToggleOutlineGlobal()" />
            {{ t('settings.showOutline') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>{{ t('settings.outlineSide') }}</label>
          <select
            :value="settings.outlineSide"
            @change="settings.setOutlineSide(($event.target as HTMLSelectElement).value as 'left' | 'right')"
          >
            <option value="left">{{ t('settings.outlineSideLeft') }}</option>
            <option value="right">{{ t('settings.outlineSideRight') }}</option>
          </select>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>{{ t('settings.outlineMarker') }}</label>
          <select
            :value="settings.outlineMarker"
            @change="settings.setOutlineMarker(($event.target as HTMLSelectElement).value as 'jump' | 'number' | 'none')"
          >
            <option value="jump">{{ t('settings.outlineMarkerJump') }}</option>
            <option value="number">{{ t('settings.outlineMarkerNumber') }}</option>
            <option value="none">{{ t('settings.outlineMarkerNone') }}</option>
          </select>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>
            <input type="checkbox" :checked="settings.previewFitWidth" @change="settings.togglePreviewFitWidth()" />
            {{ t('settings.previewFitWidth') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>{{ t('settings.previewMaxWidth') }}: {{ settings.previewMaxWidth }}px</label>
          <input
            type="range"
            min="480"
            max="1600"
            step="20"
            :value="settings.previewMaxWidth"
            :disabled="settings.previewFitWidth"
            @input="settings.setPreviewMaxWidth(+($event.target as HTMLInputElement).value)"
          />
          <p class="setting-hint">{{ t('settings.previewMaxWidthHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input type="checkbox" :checked="settings.limitEditorWidth" @change="settings.toggleLimitEditorWidth()" />
            {{ t('settings.limitEditorWidth') || 'Limit editor width (readable column)' }}
          </label>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.codeBlockLineNumbers"
              @change="settings.toggleCodeBlockLineNumbers()"
            />
            {{ t('settings.codeBlockLineNumbers') }}
          </label>
          <p class="setting-hint">{{ t('settings.codeBlockLineNumbersHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.foldingEnabled"
              @change="settings.toggleFolding()"
            />
            {{ t('settings.folding') }}
          </label>
          <p class="setting-hint">{{ t('settings.foldingHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.showPreviewHeadingFold"
              :disabled="!settings.foldingEnabled"
              @change="settings.togglePreviewHeadingFold()"
            />
            {{ t('settings.previewHeadingFold') }}
          </label>
          <p class="setting-hint">{{ t('settings.previewHeadingFoldHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.codeBlockWrap"
              @change="settings.toggleCodeBlockWrap()"
            />
            {{ t('settings.codeBlockWrap') }}
          </label>
          <p class="setting-hint">{{ t('settings.codeBlockWrapHint') }}</p>
        </section>

        <!-- #751 — Opt-in local fenced code block execution (default OFF) -->
        <section data-cat="basics" data-basics="editor">
          <label>
            <input
              type="checkbox"
              :checked="settings.codeBlockRunEnabled"
              @change="settings.toggleCodeBlockRunEnabled()"
            />
            {{ t('settings.codeBlockRunEnabled') }}
          </label>
          <p class="setting-hint">{{ t('settings.codeBlockRunEnabledHint') }}</p>
          <div v-if="settings.codeBlockRunEnabled" class="setting-subrow" style="display:flex;gap:16px;margin-top:8px;flex-wrap:wrap;">
            <label style="display:flex;align-items:center;gap:6px;">
              <span>{{ t('settings.codeBlockRunTimeout') }}</span>
              <input
                type="number"
                min="1"
                max="60"
                style="width:68px;"
                :value="settings.codeBlockRunTimeoutSec"
                @change="settings.setCodeBlockRunTimeoutSec(Number(($event.target as HTMLInputElement).value))"
              />
            </label>
            <label style="display:flex;align-items:center;gap:6px;">
              <span>{{ t('settings.codeBlockRunMaxLines') }}</span>
              <input
                type="number"
                min="10"
                max="2000"
                step="10"
                style="width:76px;"
                :value="settings.codeBlockRunMaxLines"
                @change="settings.setCodeBlockRunMaxLines(Number(($event.target as HTMLInputElement).value))"
              />
            </label>
          </div>
        </section>

        <!-- #759 — Clean up unreferenced images & attachments under _assets/ -->
        <section data-cat="basics" data-basics="editor">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div>
              <strong>{{ t('unusedAssets.title') }}</strong>
              <p class="setting-hint" style="margin:2px 0 0;">{{ t('unusedAssets.subtitle') }}</p>
            </div>
            <button
              type="button"
              class="btn"
              @click="openUnusedAssetsModal"
            >
              {{ t('unusedAssets.openBtn') }}
            </button>
          </div>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerFullNames"
              @change="settings.toggleExplorerFullNames()"
            />
            {{ t('settings.explorerFullNames') }}
          </label>
          <p class="setting-hint">{{ t('settings.explorerFullNamesHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerDoubleClickFolders"
              @change="settings.toggleExplorerDoubleClickFolders()"
            />
            {{ t('settings.explorerDoubleClickFolders') }}
          </label>
          <p class="setting-hint">{{ t('settings.explorerDoubleClickFoldersHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerFollowActive"
              @change="settings.toggleExplorerFollowActive()"
            />
            {{ t('settings.explorerFollowActive') }}
          </label>
          <p class="setting-hint">{{ t('settings.explorerFollowActiveHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerShowHidden"
              @change="settings.toggleExplorerShowHidden()"
            />
            {{ t('settings.explorerShowHidden') }}
          </label>
          <p class="setting-hint">{{ t('settings.explorerShowHiddenHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>
            <input
              type="checkbox"
              :checked="settings.splitLiveSync"
              @change="settings.toggleSplitLiveSync()"
            />
            {{ t('settings.splitLiveSync') }}
          </label>
          <p class="setting-hint">{{ t('settings.splitLiveSyncHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>
            <input
              type="checkbox"
              :checked="settings.distinctSplitPanes"
              @change="settings.toggleDistinctSplitPanes()"
            />
            {{ t('settings.distinctSplitPanes') }}
          </label>
          <p class="setting-hint">{{ t('settings.distinctSplitPanesHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input
              type="checkbox"
              :checked="settings.markdownHardBreaks"
              @change="settings.toggleMarkdownHardBreaks()"
            />
            {{ t('settings.markdownHardBreaks') }}
          </label>
          <p class="setting-hint">{{ t('settings.markdownHardBreaksHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input
              type="checkbox"
              :checked="settings.smartQuotes"
              @change="settings.toggleSmartQuotes()"
            />
            {{ t('settings.smartQuotes') }}
          </label>
          <p class="setting-hint">{{ t('settings.smartQuotesHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input
              type="checkbox"
              :checked="settings.markdownAutoNumberHeadings"
              @change="settings.toggleMarkdownAutoNumberHeadings()"
            />
            {{ t('settings.markdownAutoNumberHeadings') }}
          </label>
          <p class="setting-hint">{{ t('settings.markdownAutoNumberHeadingsHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="preview">
          <label>
            <input
              type="checkbox"
              :checked="settings.plantumlEnabled"
              @change="settings.togglePlantuml()"
            />
            {{ t('settings.plantuml') }}
          </label>
          <p class="setting-hint">{{ t('settings.plantumlHint') }}</p>
          <input
            v-if="settings.plantumlEnabled"
            type="text"
            :value="settings.plantumlServer"
            :placeholder="'https://www.plantuml.com/plantuml'"
            spellcheck="false"
            style="margin-top: 6px; width: 100%"
            @change="settings.setPlantumlServer(($event.target as HTMLInputElement).value)"
          />
        </section>

        <section data-cat="basics" data-basics="appearance">
          <label>
            <input
              type="checkbox"
              :checked="settings.readingByDefaultOnMobile"
              @change="settings.toggleReadingByDefaultOnMobile()"
            />
            {{ t('reading.readingByDefaultOnMobile') }}
          </label>
          <p class="setting-hint">{{ t('reading.readingByDefaultOnMobileHint') }}</p>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input type="checkbox" :checked="settings.showFileTree" @change="settings.toggleFileTree()" />
            {{ t('settings.showFileTree') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerDoubleClickFiles"
              @change="settings.toggleExplorerDoubleClickFiles()"
            />
            {{ settings.language === 'zh' ? '双击打开文件树中的文件（单击仅选中）' : 'Double-click to open files in file tree' }}
          </label>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input
              type="checkbox"
              :checked="settings.explorerShowFolderCount"
              @change="settings.toggleExplorerShowFolderCount()"
            />
            {{ settings.language === 'zh' ? '显示文件夹内的子项数量' : 'Show item count on folders in file tree' }}
          </label>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>
            <input type="checkbox" :checked="settings.showBacklinks" @change="settings.toggleBacklinks()" />
            {{ t('settings.showBacklinks') }}
          </label>
        </section>

        <section data-cat="basics" data-basics="layout">
          <label>
            <input type="checkbox" :checked="settings.showTagsPanel" @change="settings.toggleTagsPanel()" />
            {{ t('settings.showTagsPanel') }}
          </label>
          <label style="margin-top: 6px;">
            <input type="checkbox" :checked="settings.showSnippetsPanel" @change="settings.toggleSnippetsPanel()" />
            {{ settings.language === 'zh' ? '显示右侧栏「代码片段」面板（支持内置变量与 :::alert-* 模板）' : 'Show Snippets panel in right sidebar (built-in variables & templates)' }}
          </label>
        </section>

        <section v-if="!isMobile()" data-cat="basics" data-basics="layout">
          <label v-if="winTitleBar">
            <input type="checkbox" :checked="settings.mergeMenuAndTabBar" @change="settings.toggleMergeMenuAndTabBar()" />
            {{ settings.language === 'zh' ? '菜单栏与标签栏合并（将打开的标签页合并到顶栏同一行，释放垂直编辑空间）' : 'Merge Menu Bar & Tab Bar (place open tabs in the top titlebar row to save vertical space)' }}
          </label>
          <label :style="winTitleBar ? 'margin-top: 6px;' : undefined">
            <input type="checkbox" :checked="settings.separateTabBarRow" @change="settings.toggleSeparateTabBarRow()" />
            {{ settings.language === 'zh' ? '独立标签栏行（将标签页置于顶栏下方独立一行）' : 'Separate Tab Bar Row (show tabs in a dedicated row below header)' }}
          </label>
          <label style="margin-top: 6px;">
            <input type="checkbox" :checked="settings.hideMenuBar" @change="settings.toggleHideMenuBar()" />
            {{ settings.language === 'zh' ? '隐藏顶部窗口菜单栏（Windows 标题栏中的 文件/编辑/段落 等菜单）' : 'Hide top in-window menu bar (File / Edit / Paragraph on Windows)' }}
          </label>
        </section>

        <!-- #975 — Sidebar density & visibility toggles -->
        <section data-cat="basics" data-basics="layout">
          <label>
            <input type="checkbox" :checked="settings.showSidebarRecent" @change="settings.toggleShowSidebarRecent()" />
            {{ settings.language === 'zh' ? '侧边栏显示「最近」文档入口' : 'Show "Recent" entry in left sidebar' }}
          </label>
          <label v-if="!isMobile()" style="margin-top: 6px;">
            <input type="checkbox" :checked="settings.showSidebarFooterSettings" @change="settings.toggleShowSidebarFooterSettings()" />
            {{ settings.language === 'zh' ? '在侧边栏底部保留独立设置栏（关闭时设置入口收进侧边栏顶部，释放底部高度）' : 'Keep dedicated Settings button row at sidebar bottom (when off, Settings sits in sidebar header)' }}
          </label>
        </section>

        <!-- #694 — Toolbar visibility & layout controls grouped in Basics -> Layout -->
        <section v-if="!isMobile()" data-cat="basics" data-basics="layout">
          <label>
            <input type="checkbox" :checked="settings.toolbarHidden" @change="settings.toggleToolbarHidden()" />
            {{ t('settings.toolbarHidden') }}
          </label>
          <p class="setting-hint">{{ withChord('settings.toolbarHiddenHint', 'view.toggleToolbar') }}</p>
          <label>
            <input type="checkbox" :checked="settings.toolbarShowLabels" @change="settings.toggleToolbarShowLabels()" />
            {{ settings.language === 'zh' ? '顶部工具栏按钮显示文字标签（搜索 / 导出 / 侧栏 / 更多）' : 'Show text labels on top toolbar buttons (Search / Export / Sidebar / More)' }}
          </label>
          <label v-if="winTitleBar" :style="settings.mergeMenuAndTabBar ? 'opacity: 0.65;' : undefined">
            <input
              type="checkbox"
              :checked="settings.toolbarInTitlebar || settings.mergeMenuAndTabBar"
              :disabled="settings.mergeMenuAndTabBar"
              @change="settings.toggleToolbarInTitlebar()"
            />
            {{ t('toolbarCustom.dockInTitlebar') }}
          </label>
          <div style="margin-top: 6px;">
            <button type="button" class="btn-secondary" @click="openToolbarCustomize">
              {{ t('toolbarCustom.title') }}
            </button>
          </div>
        </section>

        <!-- #671 — Window position restore behavior when partially off-screen -->
        <section v-if="!isMobile()" data-cat="basics" data-basics="layout">
          <label>{{ settings.language === 'zh' ? '窗口位置恢复策略' : 'Window Position Restore' }}</label>
          <select
            :value="settings.windowRestoreMode"
            @change="settings.setWindowRestoreMode(($event.target as HTMLSelectElement).value as 'clamp' | 'keep' | 'center')"
          >
            <option value="clamp">{{ settings.language === 'zh' ? '超出屏幕时直接居中（无跳动）' : 'Center before showing if off-screen (no jump)' }}</option>
            <option value="keep">{{ settings.language === 'zh' ? '始终保留上次关闭时的原位置' : 'Always keep exact last position' }}</option>
            <option value="center">{{ settings.language === 'zh' ? '每次启动始终居中' : 'Always center on launch' }}</option>
          </select>
        </section>

        <!-- #672 / #702 — Tab Groups & Auto-Open Sibling Files -->
        <section data-cat="basics" data-basics="navigation">
          <label>
            <input type="checkbox" :checked="settings.autoGroupTabsByFolder" @change="settings.toggleAutoGroupTabsByFolder()" />
            {{ settings.language === 'zh' ? '按所在目录自动归类标签组（浏览器风格可折叠标签组）' : 'Auto-group tabs by parent folder (collapsible tab groups)' }}
          </label>
        </section>

        <section data-cat="basics" data-basics="navigation">
          <label>{{ settings.language === 'zh' ? '打开文件时自动打开同目录其他文件' : 'Auto-open sibling files in same folder' }}</label>
          <select
            :value="settings.autoOpenSiblingFiles"
            @change="settings.setAutoOpenSiblingFiles(($event.target as HTMLSelectElement).value as 'off' | 'all' | 'folders')"
          >
            <option value="off">{{ settings.language === 'zh' ? '关闭' : 'Off' }}</option>
            <option value="all">{{ settings.language === 'zh' ? '全局启用（自动归入目录标签组）' : 'Enabled globally (grouped by folder)' }}</option>
            <option value="folders">{{ settings.language === 'zh' ? '仅在指定文件夹启用' : 'Only in specific folders' }}</option>
          </select>
          <input
            v-if="settings.autoOpenSiblingFiles === 'folders'"
            type="text"
            style="grid-column: 1 / -1; margin-top: 6px;"
            :value="settings.autoOpenSiblingFolders"
            :placeholder="settings.language === 'zh' ? '输入文件夹路径，多个用逗号分隔' : 'Comma-separated folder paths'"
            @change="settings.setAutoOpenSiblingFolders(($event.target as HTMLInputElement).value)"
          />
          <input
            v-if="settings.autoOpenSiblingFiles !== 'off'"
            type="text"
            style="grid-column: 1 / -1; margin-top: 6px;"
            :value="settings.autoOpenSiblingExtensions"
            :placeholder="settings.language === 'zh' ? '自动打开的文件后缀（默认 .md,.markdown,.txt）' : 'File extensions (default .md,.markdown,.txt)'"
            @change="settings.setAutoOpenSiblingExtensions(($event.target as HTMLInputElement).value)"
          />
        </section>

        <section v-if="isMobile()" data-cat="basics" data-basics="appearance">
          <label>
            <input type="checkbox" :checked="settings.mobileHideStatusBar" @change="settings.toggleMobileHideStatusBar()" />
            {{ settings.language === 'zh' ? '隐藏顶部状态栏留白（全屏紧凑模式）' : 'Hide top status bar inset (compact full-screen mode)' }}
          </label>
        </section>

        <!-- 5.0 — the floating format bar over a selection. Desktop only:
             phones and tablets use the bar above the keyboard instead. -->
        <section v-if="!isMobile()" data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.selectionBubble" @change="settings.toggleSelectionBubble()" />
            {{ t('settings.selectionBubble') }}
          </label>
          <p class="setting-hint">{{ t('settings.selectionBubbleHint') }}</p>
          <label style="margin-top: 8px;">
            <input type="checkbox" :checked="settings.formatBar || settings.showFormattingBar" @change="settings.toggleFormattingBar()" />
            {{ settings.language === 'zh' ? '显示顶部常驻格式工具栏（加粗、标题、列表、表格等）' : 'Show persistent top formatting toolbar (Bold, Headings, Lists, Table, etc.)' }}
          </label>
        </section>

        <section data-cat="writing">
          <h3 class="settings__group-title">
            {{ t('writingStats.settingsHeading') }}
          </h3>
          <label>
            <input
              type="checkbox"
              :checked="settings.showWritingStats"
              @change="settings.toggleWritingStats()"
            />
            {{ t('writingStats.showInStatusBar') }}
          </label>
          <label style="margin-top: 6px;">
            <input
              type="checkbox"
              :checked="settings.showWorkspaceDailyTotal"
              @change="settings.toggleWorkspaceDailyTotal()"
              :disabled="!settings.showWritingStats"
            />
            {{ t('writingStats.showWorkspaceDailyTotal') }}
          </label>
          <p class="setting-hint">
            {{ t('writingStats.frontMatterHint') }}
          </p>
        </section>

        <!-- #230 — Android has no libgit2, so the whole Sync tab would be a
             row of buttons that answer "Command … not found". Say so plainly
             instead of shipping dead controls. -->
        <section v-if="!gitBackend" data-cat="sync">
          <h3 class="settings__group-title">
            {{ t('settings.catSync') }}
          </h3>
          <p class="setting-hint">
            {{ t('settings.syncUnsupportedAndroid') }}
          </p>
        </section>

        <section v-if="gitBackend" v-show="searching || activeSyncBranch === 'git'" data-cat="sync">
          <h3 class="settings__group-title">
            {{ t('settings.versionHistoryHeading') }}
          </h3>
          <label>
            <input type="checkbox" :checked="settings.autoGitEnabled" @change="settings.toggleAutoGit()" />
            {{ t('settings.autoGitEnabled') }}
          </label>
          <p class="setting-hint">
            {{ withChord('settings.autoGitHelp', 'file.save') }}
          </p>
          <label v-if="settings.autoGitEnabled" style="margin-top: 6px;">
            <input type="checkbox" :checked="settings.autoGitAiMessage" @change="settings.toggleAutoGitAiMessage()" />
            {{ settings.language === 'zh' ? '使用 AI 自动生成 Git 提交信息摘要（需启用 AI 助手，失败时自动回退为时间戳）' : 'Use AI to summarize changes for AutoGit commit messages (falls back to timestamp)' }}
          </label>
        </section>

        <!-- v2.6.1 cloud-folder banner. Self-hides if the workspace isn't
             inside a known cloud-sync folder. -->
        <div v-if="gitBackend" v-show="searching || activeSyncBranch === 'git'" data-cat="sync"><CloudFolderBanner /></div>

        <!-- v2.6 GitHub sync — sits right under AutoGit since it pushes the
             same commits AutoGit produces; reads top-down as one story. -->
        <div v-if="gitBackend" v-show="searching || activeSyncBranch === 'git'" data-cat="sync"><GithubSyncSettings /></div>

        <!-- v3.0 — proxy URL (network-level, applies to libgit2 push/pull
             across GitHub / GitLab / Gitea). Pulled out of GithubSyncSettings
             so users hitting timeouts find it at the top of the Sync tab. -->
        <div v-if="gitBackend" v-show="searching || activeSyncBranch === 'git'" data-cat="sync"><ProxySettings /></div>

        <!-- #458 / #524 / #525 — Cloud API, Local Cloud Folder, WebDAV, and Version Snapshots. -->
        <div v-show="searching || activeSyncBranch !== 'git'" data-cat="sync">
          <WebdavSyncSettings
            v-model:active-tab="activeSyncBranch"
            :searching="searching"
            :include-git-tab="gitBackend"
          />
        </div>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.spellcheckEnabled" @change="settings.toggleSpellcheckEnabled()" />
            {{ t('settings.spellcheckEnabled') }}
          </label>
          <!-- #246 — only en_US ships with the app; anything the user drops in
               `<config>/dictionaries/` shows up here. Without this the checker
               flagged every word for non-English writers. It belongs to the
               Hunspell checkbox: it used to hang off the browser spell-check
               toggle below, so ticking this box revealed nothing. -->
          <div v-if="settings.spellcheckEnabled" class="ghs-row" style="align-items:center; gap:8px; margin-top:6px;">
            <span>{{ t('settings.spellcheckLang') }}</span>
            <select
              class="ghs-select"
              :value="settings.spellcheckLang"
              @focus="refreshSpellDicts"
              @change="settings.setSpellcheckLang(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="code in spellDicts" :key="code" :value="code">{{ code }}</option>
            </select>
            <button type="button" class="link-button" @click="openDictsFolder">
              {{ t('settings.spellcheckAddDict') }}
            </button>
          </div>
          <p v-if="settings.spellcheckEnabled" class="setting-hint">{{ t('settings.spellcheckLangHint') }}</p>
        </section>

        <!-- LanguageTool grammar / style checking — right under Hunspell,
             which steps back while LanguageTool handles spelling. -->
        <div data-cat="writing"><LanguageToolSettings /></div>

        <section data-cat="integrations">
          <h3 class="settings__group-title">
            {{ t('rag.settingsHeading') }}
          </h3>
          <label>
            <input
              type="checkbox"
              :checked="settings.ragEnabled"
              @change="onToggleRagEnabled()"
            />
            {{ t('rag.enable') }}
          </label>
          <p class="setting-hint">
            {{ t('rag.enableHint') }}
          </p>
          <div
            v-if="settings.ragEnabled && workspace.currentFolder"
            style="margin-top: 8px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap;"
          >
            <span class="settings__unit">
              <template v-if="rag.status?.ready">
                {{ t('rag.statusReady', {
                  indexed: String(rag.status.indexed_files),
                  total: String(rag.status.total_files),
                  chunks: String(rag.status.total_chunks),
                  backend: rag.status.backend,
                }) }}
              </template>
              <template v-else>
                {{ t('rag.statusEmpty') }}
              </template>
            </span>
            <button
              :disabled="rag.indexing"
              @click="onReindexNow"
              style="font-size: 11px; padding: 4px 10px;"
            >
              {{ rag.indexing ? t('rag.indexing') : t('rag.reindexNow') }}
            </button>
          </div>
        </section>

        <section v-if="!isPhoneOrTablet" data-cat="integrations">
          <label>
            <input
              type="checkbox"
              :checked="settings.quickCaptureEnabled"
              @change="settings.toggleQuickCapture()"
            />
            {{ t('settings.quickCapture') }}
          </label>
          <p class="setting-hint">{{ t('settings.quickCaptureHint') }}</p>
          <input
            type="text"
            :value="settings.quickCaptureShortcut"
            :disabled="!settings.quickCaptureEnabled"
            spellcheck="false"
            placeholder="CmdOrCtrl+Alt+Shift+M"
            @change="settings.setQuickCaptureShortcut(($event.target as HTMLInputElement).value)"
            class="settings__field settings__field--sub"
          />
          <p v-if="quickCaptureError" class="setting-hint" style="color: var(--danger);">
            {{ t('settings.quickCaptureFailed', { error: quickCaptureError }) }}
          </p>
        </section>

        <PluginsV2Section
          v-if="!IS_APP_STORE_BUILD"
          :active-tab="searching ? 'all' : (activePluginsBranch === 'marketplace' ? 'marketplace' : 'installed')"
          @open-marketplace="pickPluginsBranch('marketplace')"
        />

        <section data-cat="plugins" data-plugins="lightweight">
          <h3 class="settings__group-title">
            {{ isZhLocale ? '轻量扩展与自定义脚本 (.solomd/plugins)' : 'User Extensions & Custom Scripts (.solomd/plugins)' }}
          </h3>
          <p class="setting-hint">
            {{ isZhLocale
              ? '无需重新编译即可添加自定义「/」斜杠命令、文本转换规则（正则/模板）、权限隔离沙箱脚本与 Webhook 发布动作。支持保存在本地或工作区 .solomd/plugins/*.json。'
              : 'Extend SoloMD with declarative JSON manifests for custom "/" slash commands, regex/template transforms, capability-scoped sandboxed scripts, and webhook publishers.' }}
          </p>
          <div style="display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0;">
            <button
              v-for="preset in STARTER_PLUGIN_PRESETS"
              :key="preset.id"
              type="button"
              style="font-size: 11px; padding: 4px 10px;"
              @click="installStarterPlugin(preset)"
            >
              + {{ isZhLocale ? `安装预设：${preset.name}` : `Install: ${preset.name}` }}
            </button>
            <button
              v-if="workspace.currentFolder"
              type="button"
              style="font-size: 11px; padding: 4px 10px;"
              @click="rescanWorkspacePlugins()"
            >
              ↻ {{ isZhLocale ? '扫描工作区 .solomd/plugins' : 'Scan .solomd/plugins' }}
            </button>
          </div>
          <div v-if="userPlugins.length > 0" style="display: flex; flex-direction: column; gap: 6px; margin-top: 8px;">
            <div
              v-for="pl in userPlugins"
              :key="pl.id"
              style="display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px;"
            >
              <label style="margin: 0; display: flex; align-items: center; gap: 8px; flex: 1;">
                <input
                  type="checkbox"
                  :checked="pl.enabled && !isPluginPendingTrust(pl)"
                  :disabled="isPluginPendingTrust(pl)"
                  @change="toggleUserPlugin(pl.id)"
                />
                <span>
                  <strong>{{ pl.name }}</strong>
                  <span
                    v-if="isPluginPendingTrust(pl)"
                    style="display: inline-block; margin-left: 6px; font-size: 10px; padding: 1px 6px; border-radius: 4px; background: rgba(217, 119, 6, 0.14); color: #b45309; border: 1px solid rgba(217, 119, 6, 0.35);"
                  >
                    {{ isZhLocale ? '工作区插件 · 需信任批准' : 'Workspace · Trust required' }}
                  </span>
                  <span v-if="pl.description" class="setting-hint" style="display: block; margin: 2px 0 0;">
                    {{ pl.description }}
                  </span>
                  <span
                    v-if="pl.capabilities && pl.capabilities.length > 0"
                    style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px;"
                  >
                    <code
                      v-for="cap in pl.capabilities"
                      :key="cap"
                      style="font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--bg-elev); border: 1px solid var(--border); color: var(--text-muted);"
                    >
                      {{ cap }}
                    </code>
                  </span>
                </span>
              </label>
              <button
                v-if="isPluginPendingTrust(pl)"
                type="button"
                style="font-size: 11px; padding: 2px 8px;"
                @click="trustAndEnableUserPlugin(pl.id)"
              >
                {{ isZhLocale ? '信任并启用' : 'Trust & Enable' }}
              </button>
              <button
                type="button"
                style="font-size: 11px; padding: 2px 8px;"
                @click="removeUserPlugin(pl.id)"
              >
                {{ isZhLocale ? '移除' : 'Remove' }}
              </button>
            </div>
          </div>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.defaultExportDir') }}</label>
          <div style="display: flex; gap: 8px; align-items: center;">
            <input
              type="text"
              :value="settings.defaultExportDir"
              :placeholder="t('settings.defaultExportDirPlaceholder')"
              spellcheck="false"
              @change="settings.setDefaultExportDir(($event.target as HTMLInputElement).value)"
              class="settings__field"
              style="flex: 1;"
            />
            <button type="button" @click="pickDefaultExportDir">
              {{ t('settings.defaultExportDirBrowse') }}
            </button>
            <button
              v-if="settings.defaultExportDir"
              type="button"
              @click="settings.setDefaultExportDir('')"
            >
              {{ t('settings.defaultExportDirClear') }}
            </button>
          </div>
          <p class="setting-hint">{{ t('settings.defaultExportDirHint') }}</p>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.docxPreset') }}</label>
          <select
            :value="settings.docxPreset"
            @change="settings.setDocxPreset(($event.target as HTMLSelectElement).value as 'plain' | 'report' | 'academic')"
          >
            <option value="plain">{{ t('settings.docxPresetPlain') }}</option>
            <option value="report">{{ t('settings.docxPresetReport') }}</option>
            <option value="academic">{{ t('settings.docxPresetAcademic') }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.docxPresetHint') }}</p>
        </section>

        <!-- #553 — a user-owned .docx as a Word reference template. Also
             exposed in the Custom Export dialog when DOCX is selected. -->
        <section data-cat="export">
          <label>{{ isZhLocale ? '自定义 Word 模板 (.docx)' : 'Custom Word Template (.docx)' }}</label>
          <div style="display: flex; gap: 8px; align-items: center;">
            <input
              type="text"
              :value="settings.docxReferenceDoc"
              :placeholder="isZhLocale ? '可选：选择自己的 .docx 模板' : 'Optional: pick your own .docx template'"
              spellcheck="false"
              class="settings__field"
              style="flex: 1;"
              @change="settings.setDocxReferenceDoc(($event.target as HTMLInputElement).value)"
            />
            <button type="button" @click="pickDocxReferenceDoc">
              {{ isZhLocale ? '浏览…' : 'Browse…' }}
            </button>
            <button
              v-if="settings.docxReferenceDoc"
              type="button"
              @click="settings.setDocxReferenceDoc('')"
            >
              {{ isZhLocale ? '清除' : 'Clear' }}
            </button>
          </div>
          <p class="setting-hint">
            {{ isZhLocale
              ? '导出 Word 时套用该模板的字体、标题/正文样式、主题配色与页面尺寸页边距；不套用页眉页脚和图片。适用于「文件 → 导出 → Word」及自定义/批量导出。'
              : 'Word exports reuse this template’s fonts, heading/body styles, theme colours and page size/margins. Headers, footers and images are not carried over. Applies to File → Export → Word and Custom/Batch Export.' }}
          </p>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.printTheme') }}</label>
          <select
            :value="settings.printTheme"
            @change="settings.setPrintTheme(($event.target as HTMLSelectElement).value as 'light' | 'dark' | 'follow')"
          >
            <option value="light">{{ t('settings.printThemeLight') }}</option>
            <option value="dark">{{ t('settings.printThemeDark') }}</option>
            <option value="follow">{{ t('settings.printThemeFollow') }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.printThemeHint') }}</p>
        </section>

        <!-- v2.5 F3: PDF / print export defaults. #347 — the heading sits right
             above its controls; it used to be separated from them by the
             Word template and print theme, and read as an empty section. -->
        <section data-cat="export">
          <h3 class="settings__group-title">
            {{ t('settings.pdfDefaults.heading') }}
          </h3>
          <p class="setting-hint">{{ t('settings.pdfDefaults.headingHint') }}</p>
        </section>

        <section data-cat="export">
          <label>
            <input type="checkbox" :checked="settings.showPdfPageBreaks" @change="settings.toggleShowPdfPageBreaks()" />
            {{ t('settings.showPdfPageBreaks') }}
          </label>
          <p class="setting-hint">{{ t('settings.showPdfPageBreaksHint') }}</p>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.pdfDefaults.pageSize') }}</label>
          <select
            :value="settings.pdfDefaults.pageSize"
            @change="settings.setPdfDefaults({ pageSize: ($event.target as HTMLSelectElement).value as any })"
          >
            <option value="Auto">{{ t('settings.pdfDefaults.pageSizeAuto') }}</option>
            <option value="A4">A4 (210 × 297 mm)</option>
            <option value="A5">A5 (148 × 210 mm)</option>
            <option value="Letter">{{ t('settings.pdfDefaults.letter') }} (8.5 × 11 in)</option>
            <option value="Legal">{{ t('settings.pdfDefaults.legal') }} (8.5 × 14 in)</option>
            <option value="Custom">{{ t('settings.pdfDefaults.custom') }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.pdfDefaults.pageSizeHint') }}</p>
          <div
            v-if="settings.pdfDefaults.pageSize === 'Custom'"
            class="row"
            style="gap: 6px; align-items: center; margin-top: 6px;"
          >
            <input
              type="number"
              min="50"
              max="500"
              step="1"
              :value="settings.pdfDefaults.customWidthMm"
              @input="onCustomMmChange('customWidthMm', ($event.target as HTMLInputElement).value)"
              class="settings__field settings__field--num"
              :aria-label="t('settings.pdfDefaults.widthMm')"
            />
            <span class="settings__unit">×</span>
            <input
              type="number"
              min="50"
              max="500"
              step="1"
              :value="settings.pdfDefaults.customHeightMm"
              @input="onCustomMmChange('customHeightMm', ($event.target as HTMLInputElement).value)"
              class="settings__field settings__field--num"
              :aria-label="t('settings.pdfDefaults.heightMm')"
            />
            <span class="settings__unit">mm</span>
          </div>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.pdfDefaults.margin') }}</label>
          <select
            :value="settings.pdfDefaults.margin"
            @change="settings.setPdfDefaults({ margin: ($event.target as HTMLSelectElement).value as any })"
          >
            <option value="Narrow">{{ t('settings.pdfDefaults.marginNarrow') }} (10 mm)</option>
            <option value="Normal">{{ t('settings.pdfDefaults.marginNormal') }} (15 mm)</option>
            <option value="Wide">{{ t('settings.pdfDefaults.marginWide') }} (25 mm)</option>
            <option value="Custom">{{ t('settings.pdfDefaults.custom') }}</option>
          </select>
          <div
            v-if="settings.pdfDefaults.margin === 'Custom'"
            style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px; margin-top: 6px;"
          >
            <label class="settings__mm">
              <span class="settings__mm-label">{{ t('settings.pdfDefaults.marginTop') }}</span>
              <input
                type="number" min="5" max="100" step="1"
                :value="settings.pdfDefaults.customMarginTopMm"
                @input="onCustomMmChange('customMarginTopMm', ($event.target as HTMLInputElement).value)"
                class="settings__field settings__field--num"
              />
              <span class="settings__unit">mm</span>
            </label>
            <label class="settings__mm">
              <span class="settings__mm-label">{{ t('settings.pdfDefaults.marginRight') }}</span>
              <input
                type="number" min="5" max="100" step="1"
                :value="settings.pdfDefaults.customMarginRightMm"
                @input="onCustomMmChange('customMarginRightMm', ($event.target as HTMLInputElement).value)"
                class="settings__field settings__field--num"
              />
              <span class="settings__unit">mm</span>
            </label>
            <label class="settings__mm">
              <span class="settings__mm-label">{{ t('settings.pdfDefaults.marginBottom') }}</span>
              <input
                type="number" min="5" max="100" step="1"
                :value="settings.pdfDefaults.customMarginBottomMm"
                @input="onCustomMmChange('customMarginBottomMm', ($event.target as HTMLInputElement).value)"
                class="settings__field settings__field--num"
              />
              <span class="settings__unit">mm</span>
            </label>
            <label class="settings__mm">
              <span class="settings__mm-label">{{ t('settings.pdfDefaults.marginLeft') }}</span>
              <input
                type="number" min="5" max="100" step="1"
                :value="settings.pdfDefaults.customMarginLeftMm"
                @input="onCustomMmChange('customMarginLeftMm', ($event.target as HTMLInputElement).value)"
                class="settings__field settings__field--num"
              />
              <span class="settings__unit">mm</span>
            </label>
          </div>
          <p v-if="pdfMmRangeError" class="setting-hint" style="color: var(--danger, #d12);">
            {{ t('settings.pdfDefaults.mmRangeError') }}
          </p>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.pdfDefaults.fontFamily') }}</label>
          <select
            :value="pdfFontSelectValue"
            @change="onSelectPdfFont(($event.target as HTMLSelectElement).value)"
          >
            <option value="">{{ t('settings.pdfDefaults.fontInherit') }}</option>
            <option v-for="f in fontFamilies" :key="f.label" :value="f.value">{{ f.label }}</option>
          </select>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.pdfDefaults.fontSize') }}: {{ settings.pdfDefaults.fontSize }}pt</label>
          <input
            type="range"
            min="9"
            max="16"
            step="1"
            :value="settings.pdfDefaults.fontSize"
            @input="settings.setPdfDefaults({ fontSize: +($event.target as HTMLInputElement).value })"
          />
        </section>

        <section data-cat="export">
          <label>
            <input
              type="checkbox"
              :checked="settings.pdfDefaults.footer"
              @change="settings.setPdfDefaults({ footer: ($event.target as HTMLInputElement).checked })"
            />
            {{ t('settings.pdfDefaults.footer') }}
          </label>
        </section>

        <section data-cat="export">
          <label>
            <input
              type="checkbox"
              :checked="settings.pdfDefaults.toc"
              @change="settings.setPdfDefaults({ toc: ($event.target as HTMLInputElement).checked })"
            />
            {{ t('settings.pdfDefaults.toc') }}
          </label>
        </section>

        <section data-cat="export">
          <label>{{ t('settings.pdfDefaults.codeTheme') }}</label>
          <select
            :value="settings.pdfDefaults.codeTheme"
            @change="settings.setPdfDefaults({ codeTheme: ($event.target as HTMLSelectElement).value as any })"
          >
            <option value="preview">{{ t('settings.pdfDefaults.codeThemePreview') }}</option>
            <option value="light">{{ t('settings.pdfDefaults.codeThemeLight') }}</option>
            <option value="dark">{{ t('settings.pdfDefaults.codeThemeDark') }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.pdfDefaults.frontmatterHint') }}</p>
        </section>

        <section data-cat="export">
          <label>
            <input
              type="checkbox"
              :checked="settings.exportHtmlWithNav"
              @change="settings.toggleExportHtmlWithNav()"
            />
            {{ isZhLocale ? '添加书签栏内容（HTML包含搜索面板）' : 'Include bookmark sidebar (HTML includes search panel)' }}
          </label>
          <p class="setting-hint">
            {{ isZhLocale
              ? '开启后，导出的 PDF 会自动嵌入原生左侧书签大纲树（/Outlines），导出的单文件 HTML 会附带左侧多标签页「导航栏（书签树）」与「全局搜索」面板。'
              : 'Embeds a native PDF bookmark outline tree (/Outlines) and adds a left navigation + full-text search sidebar to standalone HTML exports.' }}
          </p>
          <label style="margin-top: 8px;">
            <input
              type="checkbox"
              :checked="settings.exportIncludeTocPage"
              @change="settings.toggleExportIncludeTocPage()"
            />
            {{ isZhLocale ? '添加目录页（文档开头的目录含页码）' : 'Include Table of Contents page at start of document (with page numbers)' }}
          </label>
          <p class="setting-hint">
            {{ isZhLocale
              ? '开启后，导出的 PDF、Word (.docx)、HTML、EPUB、ODT、LaTeX、RTF 会在文档开头生成可点击跳转的目录页（PDF 含右侧虚线引导与真实页码）。'
              : 'Generates a clickable Table of Contents page at the start of exported PDF (with dotted leaders and page numbers), Word (.docx), HTML, EPUB, ODT, LaTeX, and RTF documents.' }}
          </p>
          <label style="margin-top: 8px;">
            <input
              type="checkbox"
              :checked="settings.exportEmbedAttachments"
              @change="settings.toggleExportEmbedAttachments()"
            />
            {{ isZhLocale ? '导出 HTML / PDF 时嵌入链接附件（支持点击下载）' : 'Embed linked attachments in HTML / PDF exports (click to download)' }}
          </label>
          <p class="setting-hint">
            {{ isZhLocale
              ? '开启后，导出 HTML 会将本地附件以 Base64 内嵌并支持点击直接下载；导出 PDF 会将附件写入原生 PDF 嵌入式附件并把正文链接转为可点击的附件批注（单文件上限 25 MB，总计 100 MB）。'
              : 'Embeds local linked attachments into standalone HTML as Base64 click-to-download links and into PDF as native EmbeddedFiles + clickable FileAttachment annotations (up to 25 MB per file, 100 MB total).' }}
          </p>
        </section>

        <section data-cat="export">
          <label>
            <input
              type="checkbox"
              :checked="settings.imageExportBranding"
              @change="settings.toggleImageExportBranding()"
            />
            {{ t('settings.imageExportBranding') }}
          </label>
          <p class="setting-hint">{{ t('settings.imageExportBrandingHint') }}</p>
        </section>

        <section data-cat="writing">
          <label>{{ t('settings.attachmentMode') }}</label>
          <select
            :value="settings.attachmentMode"
            @change="settings.setAttachmentMode(($event.target as HTMLSelectElement).value as 'shared' | 'per-file' | 'custom' | 'base64')"
          >
            <option value="shared">{{ t('settings.attachmentModeShared') }}</option>
            <option value="per-file">{{ t('settings.attachmentModePerFile') }}</option>
            <option value="custom">{{ t('settings.attachmentModeCustom') }}</option>
            <option value="base64">{{ settings.language === 'zh' ? '内联 Base64（直接嵌入文档，单文件免外部图库）' : 'Inline Base64 (embed directly in .md file)' }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.attachmentModeHint') }}</p>
        </section>

        <section data-cat="writing">
          <label>{{ settings.language === 'zh' ? '粘贴图片保存格式' : 'Pasted Image Format' }}</label>
          <select
            :value="settings.pastedImageFormat"
            @change="settings.setPastedImageFormat(($event.target as HTMLSelectElement).value as 'png' | 'webp' | 'jpg')"
          >
            <option value="png">{{ settings.language === 'zh' ? 'PNG（默认，无损清晰）' : 'PNG (Default, lossless)' }}</option>
            <option value="webp">{{ settings.language === 'zh' ? 'WebP（推荐，体积更小、加载更快）' : 'WebP (Smaller file size, faster)' }}</option>
            <option value="jpg">{{ settings.language === 'zh' ? 'JPG（高压缩比，透明背景自动填白）' : 'JPG (Compact, white background)' }}</option>
          </select>
          <p class="setting-hint">
            {{ settings.language === 'zh'
              ? '剪贴板截图粘贴到文档时自动转换为所选格式保存（GIF 动图与 SVG 矢量图保持原格式不变）。'
              : 'Automatically converts pasted screenshots/bitmaps to the chosen format (animated GIF and vector SVG stay unchanged).' }}
          </p>
        </section>

        <section data-cat="writing" v-if="settings.attachmentMode === 'shared'">
          <label>{{ t('settings.assetsDirName') }}</label>
          <input
            type="text"
            :value="settings.assetsDirName"
            @change="settings.setAssetsDirName(($event.target as HTMLInputElement).value)"
            placeholder="_assets"
            class="settings__field"
          />
          <p class="setting-hint">{{ t('settings.assetsDirNameHint') }}</p>
        </section>

        <section data-cat="writing" v-if="settings.attachmentMode === 'custom'">
          <label>{{ t('settings.attachmentCustomPath') }}</label>
          <input
            type="text"
            :value="settings.attachmentCustomPath"
            @change="settings.setAttachmentCustomPath(($event.target as HTMLInputElement).value)"
            placeholder="./images/${filename}/"
            class="settings__field"
          />
          <p class="setting-hint">{{ t('settings.attachmentCustomPathHint') }}</p>
        </section>

        <section data-cat="writing">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div>
              <strong>{{ t('unusedAssets.title') }}</strong>
              <p class="setting-hint" style="margin:2px 0 0;">{{ t('unusedAssets.subtitle') }}</p>
            </div>
            <button
              type="button"
              class="btn"
              @click="openUnusedAssetsModal"
            >
              {{ t('unusedAssets.openBtn') }}
            </button>
          </div>
        </section>

        <!-- 图床 / image upload (external image hosting) — like Typora / MarkText.
             Instead of (or alongside) copying a pasted image locally, upload it
             to an image host and insert the returned URL. -->
        <section data-cat="writing">
          <label>{{ t('settings.imageUploaderSection') }}</label>
          <select
            :value="settings.imageUploader"
            @change="settings.setImageUpload({ imageUploader: ($event.target as HTMLSelectElement).value as 'none' | 'picgo' | 'command' | 'smms' | 's3' | 'github' })"
          >
            <option value="none">{{ t('settings.imageUploaderNone') }}</option>
            <option value="picgo">{{ t('settings.imageUploaderPicgo') }}</option>
            <option value="command">{{ t('settings.imageUploaderCommand') }}</option>
            <option value="smms">{{ t('settings.imageUploaderSmms') }}</option>
            <option value="s3">{{ t('settings.imageUploaderS3') }}</option>
            <option value="github">{{ t('settings.imageUploaderGithub') }}</option>
          </select>
        </section>

        <template v-if="settings.imageUploader !== 'none'">
          <section data-cat="writing">
            <label>
              <input
                type="checkbox"
                :checked="settings.imageUploadOnPaste"
                @change="settings.setImageUpload({ imageUploadOnPaste: ($event.target as HTMLInputElement).checked })"
              />
              {{ t('settings.imageUploadOnPaste') }}
            </label>
            <p class="setting-hint">{{ t('settings.imageUploadOnPasteHint') }}</p>
          </section>
          <section data-cat="writing">
            <label>
              <input
                type="checkbox"
                :checked="settings.imageUploadKeepLocal"
                @change="settings.setImageUpload({ imageUploadKeepLocal: ($event.target as HTMLInputElement).checked })"
              />
              {{ t('settings.imageUploadKeepLocal') }}
            </label>
            <p class="setting-hint">{{ t('settings.imageUploadKeepLocalHint') }}</p>
          </section>

          <!-- PicGo -->
          <section data-cat="writing" v-if="settings.imageUploader === 'picgo'">
            <label>{{ t('settings.picgoEndpoint') }}</label>
            <input
              class="img-field"
              type="text"
              :value="settings.picgoEndpoint"
              @change="settings.setImageUpload({ picgoEndpoint: ($event.target as HTMLInputElement).value })"
              placeholder="http://127.0.0.1:36677/upload"
            />
            <p class="setting-hint">{{ t('settings.picgoEndpointHint') }}</p>
          </section>

          <!-- Custom command -->
          <section data-cat="writing" v-if="settings.imageUploader === 'command'">
            <label>{{ t('settings.imageUploadCommand') }}</label>
            <input
              class="img-field"
              type="text"
              :value="settings.imageUploadCommand"
              @change="settings.setImageUpload({ imageUploadCommand: ($event.target as HTMLInputElement).value })"
              placeholder="picgo upload {path}"
            />
            <p class="setting-hint">{{ t('settings.imageUploadCommandHint') }}</p>
          </section>

          <!-- SM.MS -->
          <section data-cat="writing" v-if="settings.imageUploader === 'smms'">
            <label>{{ t('settings.smmsToken') }}</label>
            <input
              class="img-field"
              type="password"
              :value="settings.smmsToken"
              @change="settings.setImageUpload({ smmsToken: ($event.target as HTMLInputElement).value })"
            />
            <p class="setting-hint">{{ t('settings.smmsTokenHint') }}</p>
          </section>

          <!-- S3-compatible -->
          <template v-if="settings.imageUploader === 's3'">
            <section data-cat="writing">
              <label>{{ t('settings.s3Endpoint') }}</label>
              <input class="img-field" type="text" :value="settings.s3Endpoint" @change="settings.setImageUpload({ s3Endpoint: ($event.target as HTMLInputElement).value })" placeholder="https://s3.amazonaws.com" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3Region') }}</label>
              <input class="img-field" type="text" :value="settings.s3Region" @change="settings.setImageUpload({ s3Region: ($event.target as HTMLInputElement).value })" placeholder="us-east-1" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3Bucket') }}</label>
              <input class="img-field" type="text" :value="settings.s3Bucket" @change="settings.setImageUpload({ s3Bucket: ($event.target as HTMLInputElement).value })" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3AccessKeyId') }}</label>
              <input class="img-field" type="text" :value="settings.s3AccessKeyId" @change="settings.setImageUpload({ s3AccessKeyId: ($event.target as HTMLInputElement).value })" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3SecretAccessKey') }}</label>
              <input class="img-field" type="password" :value="settings.s3SecretAccessKey" @change="settings.setImageUpload({ s3SecretAccessKey: ($event.target as HTMLInputElement).value })" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3PathPrefix') }}</label>
              <input class="img-field" type="text" :value="settings.s3PathPrefix" @change="settings.setImageUpload({ s3PathPrefix: ($event.target as HTMLInputElement).value })" placeholder="images/" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.s3CustomDomain') }}</label>
              <input class="img-field" type="text" :value="settings.s3CustomDomain" @change="settings.setImageUpload({ s3CustomDomain: ($event.target as HTMLInputElement).value })" placeholder="https://cdn.example.com" />
            </section>
            <section data-cat="writing">
              <label>
                <input type="checkbox" :checked="settings.s3UsePathStyle" @change="settings.setImageUpload({ s3UsePathStyle: ($event.target as HTMLInputElement).checked })" />
                {{ t('settings.s3UsePathStyle') }}
              </label>
            </section>
          </template>

          <!-- GitHub repo + CDN -->
          <template v-if="settings.imageUploader === 'github'">
            <section data-cat="writing">
              <label>{{ t('settings.ghImageRepo') }}</label>
              <input class="img-field" type="text" :value="settings.ghImageRepo" @change="settings.setImageUpload({ ghImageRepo: ($event.target as HTMLInputElement).value })" placeholder="owner/repo" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImageBranch') }}</label>
              <input class="img-field" type="text" :value="settings.ghImageBranch" @change="settings.setImageUpload({ ghImageBranch: ($event.target as HTMLInputElement).value })" placeholder="main" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImageToken') }}</label>
              <input class="img-field" type="password" :value="settings.ghImageToken" @change="settings.setImageUpload({ ghImageToken: ($event.target as HTMLInputElement).value })" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImagePathPrefix') }}</label>
              <input class="img-field" type="text" :value="settings.ghImagePathPrefix" @input="settings.setImageUpload({ ghImagePathPrefix: ($event.target as HTMLInputElement).value })" placeholder="images/" />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImageDirTemplate') }}</label>
              <input
                class="img-field"
                type="text"
                :value="settings.ghImageDirTemplate"
                @input="settings.setImageUpload({ ghImageDirTemplate: ($event.target as HTMLInputElement).value })"
                placeholder="images/{y}/{m}/"
              />
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImageFilenameTemplate') }}</label>
              <input
                class="img-field"
                type="text"
                :value="settings.ghImageFilenameTemplate"
                @input="settings.setImageUpload({ ghImageFilenameTemplate: ($event.target as HTMLInputElement).value })"
                placeholder="{y}{m}{d}{h}{i}{s}{ms}-{origin}"
              />
              <p class="setting-hint">{{ t('settings.ghImageTemplateHint') }}</p>
              <div class="gh-template-preview">
                <span class="gh-template-preview__label">{{ t('settings.ghImageTemplatePreview') }}</span>
                <code class="gh-template-preview__code">{{ ghImagePreview.key }}</code>
                <code class="gh-template-preview__url">{{ ghImagePreview.url }}</code>
              </div>
            </section>
            <section data-cat="writing">
              <label>{{ t('settings.ghImageCdn') }}</label>
              <select
                :value="settings.ghImageCdn"
                @change="settings.setImageUpload({ ghImageCdn: ($event.target as HTMLSelectElement).value as 'raw' | 'jsdelivr' })"
              >
                <option value="jsdelivr">{{ t('settings.ghImageCdnJsdelivr') }}</option>
                <option value="raw">{{ t('settings.ghImageCdnRaw') }}</option>
              </select>
            </section>
          </template>
        </template>

        <section data-cat="keys">
          <p class="setting-hint" style="margin-top:0;">{{ t('settings.keysHint') }}</p>
          <div v-if="intercepted.length" class="kb-clash">
            <p class="kb-clash__title">⚠ {{ t('settings.keysInterceptedTitle') }}</p>
            <p class="kb-clash__body">{{ t('settings.keysInterceptedBody') }}</p>
            <ul class="kb-clash__list">
              <li v-for="b in intercepted" :key="b.action.id">
                <kbd class="kb-chip">{{ formatCombo(b.combo, macKeys) }}</kbd>
                {{ actionLabel(b.action) }}
                <span class="kb-clash__source">— {{ b.source }}</span>
                <span class="kb-clash__arrow">→</span>
                <kbd class="kb-chip">{{ formatCombo(b.alternative, macKeys) }}</kbd>
              </li>
            </ul>
            <button class="kb-btn kb-btn--wide" @click="applyHotkeyCompatPreset()">
              {{ t('settings.keysApplyCompat') }}
            </button>
          </div>
          <div class="kb-clash kb-clash--neutral">
            <p class="kb-clash__title">{{ t('settings.keysWriterTitle') }}</p>
            <p class="kb-clash__body">{{ t('settings.keysWriterBody', writerPresetKeys) }}</p>
            <button v-if="!writerPresetOn" class="kb-btn kb-btn--wide" @click="applyWriterPreset()">
              {{ t('settings.keysWriterApply', writerPresetKeys) }}
            </button>
            <button v-else class="kb-btn kb-btn--wide" @click="undoWriterPreset()">
              ✓ {{ t('settings.keysWriterUndo') }}
            </button>
          </div>
          <div class="kb-clash kb-clash--neutral" data-preset="vscode">
            <p class="kb-clash__title">{{ isZhLocale ? 'VS Code 风格快捷键方案' : 'VS Code Shortcut Preset' }}</p>
            <p class="kb-clash__body">
              {{
                isZhLocale
                  ? `将 ${vscodePresetKeys.palette} 设为命令面板、${vscodePresetKeys.bold} 设为加粗、${vscodePresetKeys.tree} 设为切换侧栏。`
                  : `Bind ${vscodePresetKeys.palette} to Command Palette, ${vscodePresetKeys.bold} to Bold, and ${vscodePresetKeys.tree} to Toggle Sidebar.`
              }}
            </p>
            <button v-if="!vscodePresetOn" class="kb-btn kb-btn--wide" @click="applyVscodePreset()">
              {{ isZhLocale ? '一键应用 VS Code 风格快捷键' : 'Apply VS Code Preset' }}
            </button>
            <button v-else class="kb-btn kb-btn--wide" @click="undoVscodePreset()">
              ✓ {{ isZhLocale ? '已应用 VS Code 风格（点击还原）' : 'VS Code Preset Active (Undo)' }}
            </button>
          </div>
          <div class="kb-clash kb-clash--neutral" data-preset="typora">
            <p class="kb-clash__title">{{ t('settings.keysTyporaTitle') }}</p>
            <p class="kb-clash__body">{{ t('settings.keysTyporaBody', typoraKeys) }}</p>
            <button v-if="!typoraOn" class="kb-btn kb-btn--wide" @click="applyTyporaPreset()">
              {{ t('settings.keysTyporaApply') }}
            </button>
            <button v-else class="kb-btn kb-btn--wide" @click="undoTyporaPreset()">
              ✓ {{ t('settings.keysTyporaUndo') }}
            </button>
          </div>
          <label class="kb-hints-toggle">
            <input type="checkbox" :checked="settings.formatHints" @change="settings.toggleFormatHints()" />
            {{ t('settings.formatHints') }}
          </label>
          <input
            v-model="keyQuery"
            class="kb-search"
            type="search"
            :placeholder="t('settings.keysSearch')"
          />
          <p v-if="!keyGroups.length" class="setting-hint">{{ t('settings.keysNoMatch') }}</p>
          <div v-for="group in keyGroups" :key="group.key" class="kb-group">
            <h4 class="kb-group__title">{{ t('settings.keysCat' + group.key.charAt(0).toUpperCase() + group.key.slice(1)) }}</h4>
            <div
              v-for="action in group.items"
              :key="action.id"
              :data-kb-id="action.id"
              class="kb-row-wrap"
              :class="{ 'kb-row-wrap--flash': highlightedKeyId === action.id }"
            >
              <div class="kb-row">
                <span class="kb-row__label">{{ actionLabel(action) }}</span>
                <span class="kb-row__combos">
                  <template v-if="recordingAction === action.id">
                    <kbd class="kb-chip kb-chip--recording">{{ t('settings.keysRecording') }}</kbd>
                  </template>
                  <template v-else-if="actionCombos(action).length">
                    <kbd
                      v-for="c in actionCombos(action)"
                      :key="c"
                      class="kb-chip"
                      :class="{ 'kb-chip--intercepted': interceptedIds.has(action.id) }"
                      :title="
                        interceptedIds.has(action.id)
                          ? t('settings.keysInterceptedBy', { source: interceptionFor(action)?.source || '' })
                          : undefined
                      "
                    >{{ c }}<span v-if="interceptedIds.has(action.id)" class="kb-chip__warn">⚠</span></kbd>
                  </template>
                  <span v-else class="kb-row__unbound">{{ t('settings.keysUnbound') }}</span>
                </span>
                <span class="kb-row__actions">
                  <button
                    class="kb-btn"
                    :disabled="recordingAction !== null && recordingAction !== action.id"
                    @click="recordingAction === action.id ? stopRecording() : startRecording(action.id)"
                  >{{ recordingAction === action.id ? t('settings.keysCancel') : t('settings.keysChange') }}</button>
                  <button class="kb-btn" @click="settings.setKeybinding(action.id, null); if (recordingAction === action.id) stopRecording()">{{ t('settings.keysUnbind') }}</button>
                  <button
                    class="kb-btn"
                    :disabled="!isCustomised(action)"
                    @click="resetKeybindingSafe(action)"
                  >{{ t('settings.keysReset') }}</button>
                </span>
              </div>
              <div v-if="recordingAction === action.id && recordError" class="kb-error-inline">
                <span class="kb-error-inline__msg">{{ recordError }}</span>
                <span v-if="recordConflict" class="kb-error-inline__actions">
                  <button type="button" class="kb-btn kb-btn--primary" @click="replaceConflictingBinding">
                    {{ isZhLocale ? '替换原绑定' : 'Replace' }}
                  </button>
                  <button type="button" class="kb-btn" @click="revealConflictingBinding">
                    {{ isZhLocale ? '定位冲突项' : 'Reveal' }}
                  </button>
                </span>
              </div>
            </div>
          </div>
          <button class="kb-btn kb-btn--wide" @click="settings.resetKeybindings()">{{ t('settings.keysResetAll') }}</button>
        </section>

        <section v-if="settings.dailyNotesEnabled" data-cat="advanced">
          <label>{{ t('settings.dailyNotesFolder') }}</label>
          <input
            type="text"
            :value="settings.dailyNotesFolder"
            @input="settings.setDailyNotesFolder(($event.target as HTMLInputElement).value)"
            placeholder="Daily"
            class="settings__field"
          />
        </section>

        <section v-if="settings.dailyNotesEnabled" data-cat="advanced">
          <label>{{ t('settings.dailyNotesFormat') }}</label>
          <input
            type="text"
            :value="settings.dailyNotesFormat"
            @input="settings.setDailyNotesFormat(($event.target as HTMLInputElement).value)"
            placeholder="YYYY/MM/YYYY-MM-DD.md"
            class="settings__field"
          />
          <div class="settings__preset-chips">
            <button
              type="button"
              class="settings__preset-chip"
              :class="{ 'is-active': settings.dailyNotesFormat === 'YYYY/MM/YYYY-MM-DD.md' }"
              @click="settings.setDailyNotesFormat('YYYY/MM/YYYY-MM-DD.md')"
            >
              {{ lang === 'zh' ? '按年/月归类（YYYY/MM/YYYY-MM-DD.md）' : 'Year/Month (YYYY/MM/YYYY-MM-DD.md)' }}
            </button>
            <button
              type="button"
              class="settings__preset-chip"
              :class="{ 'is-active': settings.dailyNotesFormat === 'YYYY/YYYY-MM-DD.md' }"
              @click="settings.setDailyNotesFormat('YYYY/YYYY-MM-DD.md')"
            >
              {{ lang === 'zh' ? '按年归类（YYYY/YYYY-MM-DD.md）' : 'Year (YYYY/YYYY-MM-DD.md)' }}
            </button>
            <button
              type="button"
              class="settings__preset-chip"
              :class="{ 'is-active': settings.dailyNotesFormat === 'YYYY-MM-DD.md' }"
              @click="settings.setDailyNotesFormat('YYYY-MM-DD.md')"
            >
              {{ lang === 'zh' ? '平铺目录（YYYY-MM-DD.md）' : 'Flat (YYYY-MM-DD.md)' }}
            </button>
          </div>
          <div class="settings__preset-chips" style="margin-top: 8px;">
            <button
              type="button"
              class="settings__preset-chip"
              :disabled="organizingDaily"
              @click="organizeDailyNotes"
            >
              {{ t('settings.dailyNotesOrganize') }}
            </button>
          </div>
          <p class="setting-hint">{{ t('settings.dailyNotesOrganizeHint') }}</p>
        </section>

        <section v-if="settings.dailyNotesEnabled" data-cat="advanced">
          <label for="daily-notes-template">{{ t('settings.dailyNotesTemplate') }}</label>
          <textarea
            id="daily-notes-template"
            class="settings__field settings__textarea"
            rows="6"
            :value="settings.dailyNotesTemplate"
            :placeholder="dailyNotesTemplatePlaceholder"
            @input="settings.setDailyNotesTemplate(($event.target as HTMLTextAreaElement).value)"
          />
          <p class="setting-hint">{{ dailyNotesTemplateHint }}</p>
        </section>

        <div data-cat="export"><CitationPickerSettings /></div>

        <!-- App Store builds strip the AI / Agent / Recipes / CostMeter
             surface under Guideline 3.1.1 (BYOK API keys unlocking paid
             functionality). The GitHub Developer ID build keeps them. -->
        <div v-if="!IS_APP_STORE_BUILD" data-cat="integrations"><AISettings
          :enabled="settings.aiEnabled"
          :provider="(settings.aiProvider as any)"
          :model="settings.aiModel"
          :base-url="settings.aiBaseUrl"
          @update:enabled="settings.toggleAiEnabled()"
          @update:provider="(v: string) => settings.setAiProvider(v)"
          @update:model="(v: string) => settings.setAiModel(v)"
          @update:baseUrl="(v: string) => settings.setAiBaseUrl(v)"
        /></div>

        <!-- v4.0: BYOK cost meter — sits under AI so users see "your spend"
             right below "your provider key". -->
        <div v-if="!IS_APP_STORE_BUILD" data-cat="integrations"><CostMeterSettings /></div>

        <!-- v2.4: Integrations (CLI + MCP). -->
        <div data-cat="integrations"><IntegrationsSettings /></div>

        <!-- v4.0 Pillar 2: Agent Recipes. -->
        <!-- #230 — recipe_runner is desktop/iOS only (git-backed receipts). -->
        <div v-if="!IS_APP_STORE_BUILD && gitBackend" data-cat="integrations"><RecipesSettings /></div>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.spellCheck" @change="settings.toggleSpellCheck()" />
            {{ t('settings.spellCheck') }}
          </label>
        </section>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.focusMode" @change="settings.toggleFocusMode()" />
            {{ t('settings.focusMode') }}
          </label>
        </section>

        <section data-cat="writing">
          <h3 class="settings__group-title">
            {{ t('pomodoro.settingsHeading') }}
          </h3>
          <!-- bug/C2 — the "show controls in toolbar" switch went with the
               toolbar chevron it controlled; sessions now start from the
               command palette ("Writing Session (Pomodoro)…") or the chord. -->
          <label>
            <input
              type="checkbox"
              :checked="settings.pomodoroAutoEngageFocus"
              @change="settings.togglePomodoroAutoEngageFocus()"
            />
            {{ t('pomodoro.autoEngageFocus') }}
          </label>
          <p class="setting-hint">
            {{ t('pomodoro.autoEngageFocusHint') }}
          </p>
          <label style="display: block; margin-top: 4px;">{{ t('pomodoro.defaultDuration') }}</label>
          <select
            :value="String(settings.pomodoroDefaultMinutes)"
            @change="(e) => {
              const v = (e.target as HTMLSelectElement).value;
              if (v === 'custom') return;
              settings.setPomodoroDefaultMinutes(parseInt(v, 10));
            }"
            style="margin-top: 4px;"
          >
            <option value="25">25 {{ t('pomodoro.minShort') }}</option>
            <option value="50">50 {{ t('pomodoro.minShort') }}</option>
            <option value="90">90 {{ t('pomodoro.minShort') }}</option>
          </select>
          <input
            type="number"
            min="1"
            max="600"
            :value="settings.pomodoroDefaultMinutes"
            @input="settings.setPomodoroDefaultMinutes(parseInt(($event.target as HTMLInputElement).value, 10) || 25)"
            :aria-label="t('pomodoro.customDurationLabel')"
            class="settings__field settings__field--num" style="margin-left: 8px;"
          />
        </section>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.typewriterMode" @change="settings.toggleTypewriterMode()" />
            {{ t('settings.typewriterMode') }}
          </label>
        </section>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.vimMode" @change="settings.toggleVimMode()" />
            {{ t('settings.vimMode') }}
          </label>
          <div v-if="settings.vimMode" style="margin-top: 8px; padding-left: 20px; display: flex; flex-direction: column; gap: 8px;">
            <label>
              <input type="checkbox" :checked="settings.vimAutoSwitchIm" @change="settings.toggleVimAutoSwitchIm()" />
              {{
                settings.language === 'zh'
                  ? '自动切换输入法（退回命令模式自动切为英文，进入插入模式恢复原输入法）'
                  : 'Auto-switch input method (ASCII in Normal mode, restore previous IME in Insert mode)'
              }}
            </label>
            <div style="display: flex; flex-direction: column; gap: 4px;">
              <span style="font-size: 12px; color: var(--text-muted);">
                {{
                  settings.language === 'zh'
                    ? '自定义 Vimrc 键位映射（每行一条，支持 map / nmap / imap / vmap / nnoremap / inoremap / vnoremap / noremap）：'
                    : 'Custom Vimrc key mappings (one per line: map / nmap / imap / vmap / nnoremap / inoremap / vnoremap / noremap):'
                }}
              </span>
              <textarea
                :value="settings.vimrc"
                rows="3"
                placeholder="inoremap jj <Esc>&#10;nnoremap H ^&#10;nnoremap L $"
                style="font-family: var(--font-mono, monospace); font-size: 12px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); resize: vertical;"
                @input="settings.setVimrc(($event.target as HTMLTextAreaElement).value)"
              />
            </div>
          </div>
        </section>

        <section v-if="windowsEditorRuntime" data-cat="writing">
          <label>{{ t('settings.windowsEditorEngine') }}</label>
          <select
            :value="settings.vimMode ? 'codemirror' : settings.windowsEditorEngine"
            :disabled="settings.vimMode"
            @change="settings.setWindowsEditorEngine(($event.target as HTMLSelectElement).value as WindowsEditorEngine)"
          >
            <option value="auto">{{ t('settings.windowsEditorEngineAuto', { current: autoEngineName }) }}</option>
            <option value="native">{{ t('settings.windowsEditorEngineNative') }}</option>
            <option value="codemirror">{{ t('settings.windowsEditorEngineCodeMirror') }}</option>
          </select>
          <p class="setting-hint">
            {{ settings.vimMode ? t('settings.windowsEditorEngineVimHint') : t('settings.windowsEditorEngineHint') }}
          </p>
        </section>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.slashCommandsEnabled" @change="settings.toggleSlashCommandsEnabled()" />
            {{ t('settings.slashCommandsEnabled') }}
          </label>
        </section>

        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.fenceLanguageSuggestions" @change="settings.toggleFenceLanguageSuggestions()" />
            {{ t('settings.fenceLanguageSuggestions') }}
          </label>
        </section>

        <!-- Daily notes ("Today / 今日" button toggle) -->
        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.dailyNotesEnabled" @change="settings.toggleDailyNotes()" />
            {{ t('settings.dailyNotesEnabled') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.dailyNotesEnabledHint') }}
          </div>
        </section>

        <!-- v4.6 F6 — Inbox workflow -->
        <section data-cat="writing">
          <label>
            <input type="checkbox" :checked="settings.inboxWorkflowEnabled" @change="settings.toggleInboxWorkflow()" />
            {{ t('inbox.workflowSetting') }}
          </label>
          <div class="setting-hint">
            {{ t('inbox.workflowSettingHint') }}
          </div>
          <label v-if="settings.inboxWorkflowEnabled" style="margin-top: 8px;">
            <input type="checkbox" :checked="settings.autoAdvanceInboxAfterOrganize" @change="settings.toggleAutoAdvanceInbox()" />
            {{ t('inbox.autoAdvanceSetting') }}
          </label>
          <div v-if="settings.inboxWorkflowEnabled" class="setting-hint">
            {{ t('inbox.autoAdvanceSettingHint') }}
          </div>
        </section>

        <!-- #571 — Auto-update workspace links on rename / move -->
        <section data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.autoUpdateLinksOnRename" @change="settings.toggleAutoUpdateLinksOnRename()" />
            {{ t('settings.autoUpdateLinksOnRename') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.autoUpdateLinksOnRenameHint') }}
          </div>
        </section>

        <section
          data-cat="advanced"
          data-search-keywords="restore session 恢复会话 還原工作階段"
        >
          <label>
            <input type="checkbox" :checked="settings.restoreSession" @change="settings.toggleRestoreSession()" />
            {{ t('settings.restoreSession') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.restoreSessionHint') }}
          </div>
        </section>

        <section data-cat="advanced">
          <label>{{ t('settings.startupViewMode') }}</label>
          <select
            :value="settings.startupViewMode ?? ''"
            @change="settings.setStartupViewMode((($event.target as HTMLSelectElement).value || null) as any)"
          >
            <option value="">{{ t('settings.startupViewModeLastUsed') }}</option>
            <option value="edit">{{ t('toolbar.viewSource') }}</option>
            <option value="liveEdit">{{ t('toolbar.viewLive') }}</option>
            <option value="split">{{ t('toolbar.viewSplit') }}</option>
            <option value="preview">{{ t('toolbar.viewPreview') }}</option>
            <option value="mindmap">{{ t('toolbar.viewMindmap') }}</option>
            <option value="reading">{{ t('toolbar.viewReading') }}</option>
          </select>
          <p class="setting-hint">{{ t('settings.startupViewModeHint') }}</p>
        </section>

        <section
          data-cat="advanced"
          data-search-keywords="per-workspace tabs per workspace tabs workspace tabs 按工作区记住标签页 工作区标签页 依工作區記住分頁"
        >
          <label>
            <input type="checkbox" :checked="settings.perWorkspaceTabs" @change="settings.togglePerWorkspaceTabs()" />
            {{ t('settings.perWorkspaceTabs') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.perWorkspaceTabsHint') }}
          </div>
        </section>

        <section
          data-cat="advanced"
          data-search-keywords="auto-reload auto reload external changes 自动重载外部改动 自動重新載入外部變更"
        >
          <label>
            <input type="checkbox" :checked="settings.autoReloadExternalChanges" @change="settings.toggleAutoReloadExternalChanges()" />
            {{ t('settings.autoReloadExternalChanges') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.autoReloadExternalChangesHint') }}
          </div>
        </section>

        <section data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.autoSaveOnBlur" @change="settings.toggleAutoSaveOnBlur()" />
            {{ t('settings.autoSaveOnBlur') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.autoSaveOnBlurHint') }}
          </div>
        </section>

        <section v-if="!isMobilePlatform" data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.openFileInNewWindow" @change="settings.toggleOpenFileInNewWindow()" />
            {{ t('settings.openFileInNewWindow') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.openFileInNewWindowHint') }}
          </div>
        </section>

        <section data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.revealInFileTreeOnOpen" @change="settings.toggleRevealInFileTreeOnOpen()" />
            {{ t('settings.revealInFileTreeOnOpen') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.revealInFileTreeOnOpenHint') }}
          </div>
        </section>

        <section data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.openLinkedFilesExternally" @change="settings.toggleOpenLinkedFilesExternally()" />
            {{ t('settings.openLinkedFilesExternally') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.openLinkedFilesExternallyHint') }}
          </div>
        </section>

        <section data-cat="advanced">
          <label>{{ isZhLocale ? '设备 ID' : 'Device ID' }}</label>
          <div class="settings__device-id-row">
            <code class="settings__device-id">{{ settings.deviceId || '—' }}</code>
            <button type="button" :disabled="!settings.deviceId" @click="copyDeviceId">
              {{ isZhLocale ? '复制' : 'Copy' }}
            </button>
          </div>
          <div class="setting-hint">
            {{
              isZhLocale
                ? '用于同步日志排查与 ${deviceId} 片段变量，不包含个人信息。'
                : 'Used for sync-log diagnostics and the ${deviceId} snippet variable. Contains no personal information.'
            }}
          </div>
        </section>

        <section v-if="!isMobilePlatform && !masBuild" data-cat="advanced">
          <div v-if="appVersion" class="setting-hint" style="margin-top: 0; margin-bottom: 8px; font-weight: 500;">
            {{ isZhLocale ? `当前版本：SoloMD v${appVersion}` : `Current version: SoloMD v${appVersion}` }}
          </div>
          <label>
            <input type="checkbox" :checked="settings.autoCheckUpdate" @change="settings.toggleAutoCheckUpdate()" />
            {{ t('settings.autoCheckUpdate') }}
          </label>
          <label style="margin-top: 6px;">
            <input
              type="checkbox"
              :checked="settings.autoRelaunchAfterUpdate"
              @change="settings.toggleAutoRelaunchAfterUpdate()"
            />
            {{
              settings.language?.startsWith('zh')
                ? '升级安装完成后自动重启并恢复上次打开的文档与状态'
                : 'Automatically relaunch and restore open tabs & state after update'
            }}
          </label>
          <div class="row" style="gap: 8px; align-items: center; margin-top: 8px;">
            <button :disabled="checkingUpdate" @click="manualCheckUpdate">
              {{ checkingUpdate ? t('settings.checkingUpdate') : t('settings.checkUpdate') }}
            </button>
          </div>
        </section>

        <!-- App Store builds send no usage data at all (lib/telemetry.ts), so
             there is no switch to show. -->
        <section v-if="!IS_APP_STORE_BUILD" data-cat="advanced">
          <label>
            <input type="checkbox" :checked="settings.telemetryEnabled" @change="settings.toggleTelemetry()" />
            {{ t('settings.telemetry') }}
          </label>
          <div class="setting-hint">
            {{ t('settings.telemetryHint') }}
          </div>
        </section>

        <section v-if="!IS_APP_STORE_BUILD && !isMobile" data-cat="advanced">
          <label>DevTools</label>
          <div class="row" style="gap: 8px; align-items: center; flex-wrap: wrap;">
            <button type="button" @click="invoke('open_devtools_window').catch(() => {})">DevTools (F12)</button>
          </div>
        </section>

        <section data-cat="advanced">
          <label>{{ t('settings.fileAssoc') }}</label>
          <div class="row" style="gap: 8px; align-items: center;">
            <button
              class="primary-btn"
              :disabled="settingDefault"
              @click="setAsDefault"
            >
              {{ settingDefault ? t('settings.settingDefault') : t('settings.setDefault') }}
            </button>
          </div>
          <div class="setting-hint">
            {{ t('settings.setDefaultHint') }}
          </div>
        </section>

        <!-- v2.4 Integrations: HTTP capture endpoint. -->
        <div data-cat="integrations"><CaptureEndpointSettings /></div>

        <!-- v4.0: Public REST API for non-MCP clients. -->
        <div data-cat="integrations"><RestApiSettings /></div>
      </div>
      </div>
    <!-- v2.5: theme marketplace modal. Lives outside settings__body so it
         overlays the entire viewport; it self-teleports to body so closing
         settings (which unmounts DsModal) closes it too. -->
    <ThemeMarketplace
      :open="themeMarketplaceOpen"
      @close="themeMarketplaceOpen = false"
    />
    <SupportDialog
      :open="supportModalOpen"
      @close="supportModalOpen = false"
    />
  </DsModal>
</template>

<style scoped>
/* ── 5.0 Settings (spec §6): macOS System Settings feel ───────────────────
 * 220px navigation with 16px line icons (rows 30px / radius 7, selected
 * --accent-soft + --accent-text); content: a 20/620 page title, then group
 * cards (--bg-elev, radius 10) whose rows are split by hairlines — label on
 * the left, control on the right, help text 12px --text-3 underneath.
 * Card edges come from markGroups() (data-gs / data-ge). */

/* #180 shortcut editor */
.kb-clash {
  border: var(--bd-hair);
  border-color: color-mix(in srgb, var(--warning) 45%, transparent);
  background: color-mix(in srgb, var(--warning) 8%, transparent);
  border-radius: var(--r-md);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}
/* Same box, no alarm: an offer rather than a warning (#296). */
.kb-hints-toggle {
  margin: 2px 0 4px;
}
.kb-search {
  margin-bottom: 4px;
}
.kb-clash--neutral {
  border-color: var(--hairline);
  background: var(--bg);
}
.kb-clash__title {
  margin: 0;
  font-weight: 600;
  font-size: 13px;
}
.kb-clash__body {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
}
.kb-clash__list {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.kb-clash__source {
  color: var(--text-3);
}
.kb-clash__arrow {
  color: var(--text-3);
  padding: 0 2px;
}
.kb-chip--intercepted {
  color: var(--warning);
}
.kb-chip__warn {
  margin-left: 3px;
  font-size: 10px;
}
.kb-group {
  margin-bottom: 6px;
}
.kb-group__title {
  margin: 14px 0 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-3);
}
.kb-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 34px;
  border-bottom: var(--bd-hair);
}
.kb-group .kb-row:last-child {
  border-bottom: 0;
}
.kb-row__label { flex: 1; min-width: 0; font-size: 13px; }
.kb-row__combos { display: flex; gap: 6px; flex-shrink: 0; }
.kb-row__unbound { font-size: 12px; color: var(--text-3); }
/* Chords read as text, not keycaps (same rule as the menus). */
.kb-chip {
  font: 12px/1.6 var(--font-ui, inherit);
  letter-spacing: 0.02em;
  padding: 0 6px;
  border: 0;
  border-radius: var(--r-xs);
  background: var(--fill-1);
  color: var(--text-2);
  white-space: nowrap;
}
.kb-chip--recording {
  background: var(--accent-soft);
  color: var(--accent-text);
}
.kb-row__actions { display: flex; gap: 2px; flex-shrink: 0; }
.kb-btn {
  height: 24px;
  font-size: 12px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  cursor: default;
}
.kb-btn:hover:not(:disabled) { color: var(--text); background: var(--fill-1); }
.kb-btn:disabled { opacity: 0.35; }
.kb-btn--wide {
  height: 28px;
  margin-top: 4px;
  padding: 0 12px;
  font-weight: 560;
  color: var(--text);
  background: var(--fill-1);
  border-radius: var(--r-md);
}
.kb-btn--wide:hover:not(:disabled) { background: var(--fill-2); }
.kb-error { color: var(--danger); font-size: 12px; margin: 8px 0 0; }
.kb-row-wrap { border-radius: 6px; transition: background 0.25s ease; }
.kb-row-wrap--flash { background: color-mix(in srgb, var(--accent) 16%, transparent); }
.kb-error-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin: 2px 0 6px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, var(--bg));
  color: var(--danger);
  font-size: 12px;
}
.kb-error-inline__actions { display: inline-flex; gap: 6px; }
.kb-btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.kb-btn--primary:hover:not(:disabled) { opacity: 0.9; color: #fff; }

/* ── shell ───────────────────────────────────────────────────────────── */
/* DsModal frame overrides live in the unscoped <style> block at the end of
   this file: the overlay is teleported, so a scoped selector cannot reach
   it. */
.settings__layout {
  flex: 1;
  display: flex;
  min-height: 0;
  height: 100%;
}
.settings__nav {
  width: 220px;
  flex-shrink: 0;
  box-sizing: border-box;
  border-right: var(--bd-hair);
  background: var(--bg-sidebar);
  display: flex;
  flex-direction: column;
  padding: 12px 10px;
  gap: 2px;
  overflow-y: auto;
}
.settings__nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  height: 30px;
  min-height: 30px;
  padding: 0 10px;
  font-family: inherit;
  font-size: var(--ui-font-size, 13px);
  font-weight: 450;
  color: var(--text);
  background: transparent;
  border: none;
  border-radius: 7px;
  cursor: default;
  text-align: left;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.settings__nav-item:hover {
  background: var(--fill-1);
}
.settings__nav-item--active,
.settings__nav-item--active:hover {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 560;
}
.settings__nav-item--active::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 6px;
  bottom: 6px;
  width: 3px;
  border-radius: var(--r-full);
  background: var(--accent);
}
.settings__nav-icon {
  flex: none;
  color: var(--text-2);
}
.settings__nav-item--active .settings__nav-icon {
  color: var(--accent-text);
}
.settings__nav-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings__nav-supporter-wrap {
  margin-top: auto;
  padding-top: 8px;
  border-top: var(--bd-hair);
}
.settings__nav-supporter {
  width: 100%;
  height: 34px;
  min-height: 34px;
  padding: 0 10px;
  background: color-mix(in srgb, var(--accent) 8%, var(--fill-1));
  border: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border, rgba(128, 128, 128, 0.16)));
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
}
.settings__nav-supporter:hover {
  background: color-mix(in srgb, var(--accent) 14%, var(--fill-1));
  border-color: color-mix(in srgb, var(--accent) 36%, var(--border, rgba(128, 128, 128, 0.25)));
}
.settings__nav-supporter .settings__nav-supporter-icon {
  color: var(--accent);
}
.settings__nav-supporter-pill {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--accent-text);
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
}
.settings__nav-supporter--active {
  background: color-mix(in srgb, var(--accent) 12%, var(--fill-1));
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
}
.settings__nav-version-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 8px;
  padding: 2px 4px 0;
}
.settings__nav-version {
  border: none;
  background: transparent;
  padding: 2px 4px;
  border-radius: 5px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-3);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.settings__nav-version:hover {
  color: var(--text-1, var(--text));
  background: var(--fill-1);
}
.settings__nav-update-btn {
  border: none;
  background: transparent;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--accent-text, var(--accent));
  cursor: pointer;
  flex-shrink: 0;
}
.settings__nav-update-btn:hover:not(:disabled) {
  background: var(--fill-1);
  text-decoration: underline;
}
.settings__nav-update-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.settings__supporter-guide {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin: 12px 0;
  padding: 13px 16px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 5%, var(--bg-elev, var(--fill-1)));
  border: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border, rgba(128, 128, 128, 0.18)));
}
.settings__body[data-active-cat="basics"] > .settings__supporter-guide[data-cat="basics"] {
  display: flex;
}
.settings__supporter-guide-main {
  min-width: 0;
  flex: 1;
}
.settings__supporter-guide-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 3px;
}
.settings__supporter-guide-sparkle {
  font-size: 14px;
  line-height: 1;
}
.settings__supporter-guide-tag {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  color: var(--accent-text);
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
}
.settings__supporter-guide-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-2);
}
.settings__supporter-guide-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border-radius: 8px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--accent-strong-fg);
  background: var(--accent-strong);
  border: none;
  box-shadow: 0 2px 6px color-mix(in srgb, var(--accent) 25%, transparent);
  cursor: pointer;
  transition: filter 0.15s ease, transform 0.12s ease;
}
.settings__supporter-guide-btn:hover {
  filter: brightness(1.06);
}
.settings__supporter-guide-btn:active {
  transform: translateY(1px);
}
.settings__supporter-guide-heart {
  color: inherit;
  flex-shrink: 0;
}
@media (max-width: 640px) {
  .settings__supporter-guide {
    flex-direction: column;
    align-items: flex-start;
  }
}
.settings__nav-sublist {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 1px 0 4px 16px;
  padding-left: 8px;
  border-left: 1.5px solid var(--border, rgba(128, 128, 128, 0.22));
}
.settings__nav-subitem {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 26px;
  min-height: 26px;
  padding: 0 8px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 430;
  color: var(--text-2);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: default;
  text-align: left;
}
.settings__nav-subitem:hover {
  background: var(--fill-1);
  color: var(--text);
}
.settings__nav-subitem--active,
.settings__nav-subitem--active:hover {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 520;
}
.settings__nav-subitem-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
  flex-shrink: 0;
}
.settings__nav-subitem--active .settings__nav-subitem-dot {
  opacity: 1;
}
.settings__sync-subnav {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  margin-bottom: 10px;
  border-radius: var(--r-md);
  background: var(--fill-1);
  border: var(--bd-hair);
}
.settings__sync-subnav-tab {
  flex: 1 1 auto;
  padding: 6px 10px;
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
  cursor: default;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
  text-align: center;
  white-space: nowrap;
}
.settings__sync-subnav-tab:hover {
  color: var(--text);
  background: var(--fill-1);
}
.settings__sync-subnav-tab--active {
  background: var(--bg);
  color: var(--accent-text, var(--accent));
  border-color: var(--hairline);
  box-shadow: var(--sh-thumb);
  font-weight: 600;
}

/* v3.0 — single-source-of-truth visibility: each section/component
   gets data-cat="basics|writing|sync|integrations|export|keys|advanced",
   the body's data-active-cat determines which subset renders. Saves
   wrapping every section in v-if.

   Every id in the `categories` array above needs a line in the show-list
   below, or its page renders blank — the hide rule catches it and nothing
   brings it back. That is how #180's `keys` page shipped empty. */
.settings__body[data-active-cat] > [data-cat] {
  display: none;
}
.settings__body[data-active-cat="basics"] > [data-cat="basics"],
.settings__body[data-active-cat="writing"] > [data-cat="writing"],
.settings__body[data-active-cat="sync"] > [data-cat="sync"],
.settings__body[data-active-cat="integrations"] > [data-cat="integrations"],
.settings__body[data-active-cat="plugins"] > [data-cat="plugins"],
.settings__body[data-active-cat="export"] > [data-cat="export"],
.settings__body[data-active-cat="keys"] > [data-cat="keys"],
.settings__body[data-active-cat="advanced"] > [data-cat="advanced"] {
  display: block;
}
.settings__body[data-active-cat="basics"] > section[data-cat="basics"],
.settings__body[data-active-cat="writing"] > section[data-cat="writing"],
.settings__body[data-active-cat="sync"] > section[data-cat="sync"],
.settings__body[data-active-cat="integrations"] > section[data-cat="integrations"],
.settings__body[data-active-cat="plugins"] > section[data-cat="plugins"],
.settings__body[data-active-cat="export"] > section[data-cat="export"],
.settings__body[data-active-cat="keys"] > section[data-cat="keys"],
.settings__body[data-active-cat="advanced"] > section[data-cat="advanced"],
.settings__body[data-searching] > section[data-cat] {
  display: grid;
}

.settings__body[data-active-cat="basics"][data-active-basics="appearance"] > [data-cat="basics"]:not([data-basics="appearance"]),
.settings__body[data-active-cat="basics"][data-active-basics="typography"] > [data-cat="basics"]:not([data-basics="typography"]),
.settings__body[data-active-cat="basics"][data-active-basics="editor"] > [data-cat="basics"]:not([data-basics="editor"]),
.settings__body[data-active-cat="basics"][data-active-basics="preview"] > [data-cat="basics"]:not([data-basics="preview"]),
.settings__body[data-active-cat="basics"][data-active-basics="layout"] > [data-cat="basics"]:not([data-basics="layout"]),
.settings__body[data-active-cat="basics"][data-active-basics="navigation"] > [data-cat="basics"]:not([data-basics="navigation"]),
.settings__body[data-active-cat="plugins"][data-active-plugins="installed"] > [data-cat="plugins"]:not([data-plugins="v2"]),
.settings__body[data-active-cat="plugins"][data-active-plugins="marketplace"] > [data-cat="plugins"]:not([data-plugins="v2"]),
.settings__body[data-active-cat="plugins"][data-active-plugins="lightweight"] > [data-cat="plugins"]:not([data-plugins="lightweight"]) {
  display: none !important;
}

/* ── search (#975 symmetric top/bottom padding) ────────────────────────── */
.settings__search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 24px 10px;
  border-bottom: var(--bd-hair);
}
.settings__search-input {
  flex: 0 1 340px;
  min-width: 0;
  height: 30px;
  box-sizing: border-box;
  padding: 0 10px;
  font: inherit;
  font-size: 13px;
  color: var(--text);
  background: var(--fill-1);
  box-shadow: var(--sh-well);
  border: 0;
  border-radius: var(--r-md);
  outline: none;
  transition: background-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.settings__search-input::placeholder {
  color: var(--text-3);
}
.settings__search-input:focus {
  background: var(--bg);
  box-shadow: var(--ring);
}
.settings__search-count {
  font-size: 12px;
  color: var(--text-3);
  white-space: nowrap;
}
.settings__search-steps {
  display: inline-flex;
  gap: 2px;
  flex-shrink: 0;
}
.settings__search-step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  color: var(--text-2);
  background: transparent;
  border: 0;
  border-radius: var(--r-sm);
  cursor: default;
}
.settings__search-step:hover:not(:disabled) {
  color: var(--text);
  background: var(--fill-1);
}
.settings__search-step:disabled {
  opacity: 0.4;
}
:root.narrow-viewport .settings__search-step {
  width: 36px;
  height: 36px;
}
/* Phone: the whole dialog body scrolls, so without this the search box and
   its previous/next buttons scroll away the moment you step to a match.
   Sticky offsets are measured inside the scroller's padding; the negative
   top (DsModal's body padding) pins it to the visible edge instead of
   leaving a strip of settings showing above it. */
:root.narrow-viewport .settings__search {
  position: sticky;
  top: calc(-1 * var(--sp-5, 24px));
  z-index: 2;
  padding-top: 8px;
  background: var(--bg);
}
.settings__sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
/* Stepping through matches: an accent ring on the current match, and a
   multi-pulse blink when it is reached (#465). Descendant selector so
   individual `.kb-row` / `.kb-clash` items inside `section[data-cat="keys"]`
   highlight and flash too. Reduced motion keeps the ring only. */
.settings__body[data-searching] [data-hit-current] {
  box-shadow: 0 0 0 2px var(--accent-ring);
  border-radius: var(--r-sm);
}
.settings__body[data-searching] [data-hit-flash] {
  animation: settings-hit-pulse 1.35s ease-in-out;
}
@keyframes settings-hit-pulse {
  0%, 100% {
    box-shadow: 0 0 0 2px var(--accent-ring);
  }
  20%, 60% {
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 45%, transparent);
    background-color: color-mix(in srgb, var(--accent) 16%, var(--bg-elev));
  }
  40%, 80% {
    box-shadow: 0 0 0 2px var(--accent-ring);
  }
}
@media (prefers-reduced-motion: reduce) {
  .settings__body[data-searching] [data-hit-flash] {
    animation: none;
  }
}
/* Search mode: every category's blocks are candidates; only matches show. */
.settings__body[data-searching] > [data-cat]:not([data-match="1"]) {
  display: none;
}
.settings__search-group {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
  margin: 16px 0 6px;
}
.settings__search-group:first-child {
  margin-top: 0;
}
.settings__search-group-icon {
  color: var(--text-3);
}
.settings__search-empty {
  order: -1;
  color: var(--text-3);
  font-size: 13px;
  margin: 24px 0;
  text-align: center;
}

/* ── content ─────────────────────────────────────────────────────────── */
.settings__body {
  flex: 1;
  min-width: 0;
  padding: 20px 28px 32px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0;
  background: var(--bg);
}
.settings__page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 0 16px;
}
.settings__page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 620;
  letter-spacing: -0.01em;
  line-height: 1.25;
  color: var(--text);
}
/* #987 — Prominent green Publish button at top-right of Plugins & Publish page */
.settings__publish-btn {
  flex: 0 0 auto;
  height: 30px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--r-md);
  background: #16a34a;
  color: #ffffff;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.24), 0 2px 6px rgba(22, 163, 74, 0.32);
  cursor: pointer;
  transition: filter var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out);
}
.settings__publish-btn:hover {
  filter: brightness(1.07);
}
.settings__publish-btn:active {
  filter: brightness(0.95);
  transform: scale(0.97);
}

.settings__body > * {
  flex-shrink: 0;
}
/* Every visible block is a tactile card row with hairline edges. */
.settings__body > [data-cat] {
  box-sizing: border-box;
  background: var(--bg-elev);
  padding: 11px 15px;
  border-top: var(--bd-hair);
  border-left: var(--bd-hair);
  border-right: var(--bd-hair);
}
.settings__body > [data-cat][data-gs] {
  border-top: var(--bd-hair);
  border-top-left-radius: var(--r-lg);
  border-top-right-radius: var(--r-lg);
  margin-top: 16px;
  box-shadow: inset 0 1px 0 color-mix(in srgb, #ffffff 12%, transparent);
}
.settings__body > [data-cat][data-gfirst] {
  margin-top: 0;
}
.settings__body[data-searching] > [data-cat][data-gs] {
  margin-top: 8px;
}
.settings__body > [data-cat][data-ge] {
  border-bottom: var(--bd-hair);
  border-bottom-left-radius: var(--r-lg);
  border-bottom-right-radius: var(--r-lg);
  box-shadow: var(--sh-1);
}
/* Whole sub-panels (AI, GitHub sync, proxy, …) get room inside their card. */
.settings__body > div[data-cat] {
  padding: 14px 16px;
}
.settings__body > div[data-cat]:empty {
  display: none !important;
}

/* A row: label left, control right; anything else spans the row. */
.settings__body > section {
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 16px;
  row-gap: 4px;
  min-height: 24px;
}
/* #426: Guard label column from collapsing to 0px on narrow iPad Split View /
   Stage Manager windows by giving both label and control flexible bounds. */
.settings__body > section:has(> label:first-child:not(:has(input, select, textarea)) + :is(select, input:not([type='checkbox']):not([type='radio']), .settings__field)) {
  grid-template-columns: minmax(120px, 1fr) minmax(130px, 240px);
}
.settings__body > section > * {
  grid-column: 1 / -1;
  min-width: 0;
}
.settings__body > section > label {
  font-size: var(--ui-font-size, 13px);
  line-height: 1.4;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 8px;
}
/* A plain caption label ("Theme", "Font size: 16px") is the row's label. */
.settings__body > section > label:first-child:not(:has(input, select, textarea)) {
  grid-column: 1;
}
/* …and the control right after it sits on the right of the same line. */
.settings__body > section > label:first-child:not(:has(input, select, textarea)) + select,
.settings__body > section > label:first-child:not(:has(input, select, textarea)) + input:not([type='checkbox']):not([type='radio']),
.settings__body > section > label:first-child:not(:has(input, select, textarea)) + .settings__field {
  grid-column: 2;
  grid-row: 1;
  width: 100%;
  max-width: 240px;
  justify-self: end;
}
.settings__body > section > label:first-child:not(:has(input, select, textarea)) + input[type='range'] {
  width: 100%;
  max-width: 200px;
}

/* Checkbox rows: the text on the left, a switch on the right. */
.settings__body > section > label:has(> input[type='checkbox']),
.kb-hints-toggle {
  justify-content: space-between;
  flex-direction: row-reverse;
  gap: 16px;
  cursor: default;
  min-height: 24px;
}
.settings__body > section > label:has(> input[type='checkbox']) + label:has(> input[type='checkbox']) {
  padding-top: 6px;
  margin-top: 4px;
  border-top: var(--bd-hair);
}

/* Group title inside a card (e.g. "Writing statistics", "Version history"). */
.settings__group-title {
  margin: 2px 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

/* Help text */
.setting-hint,
.hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-3);
}
.settings__body > section > label + .setting-hint,
.settings__body > section > label + .hint {
  margin-top: -2px;
}
.setting-hint a {
  color: var(--accent-text);
  text-decoration: none;
}
.setting-hint a:hover {
  text-decoration: underline;
}
/* #282 — "your theme choice is not reaching the screen" is not a footnote;
   it explains why the control right above it looks broken. */
.setting-hint--warn {
  margin-top: 6px;
  color: var(--text-2);
}
.hint-btn,
.link-button {
  padding: 0;
  margin-left: 4px;
  font: inherit;
  font-size: 12px;
  color: var(--accent-text);
  background: none;
  border: none;
  cursor: default;
}
.hint-btn:hover,
.link-button:hover {
  background: none;
  text-decoration: underline;
}
.css-path-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-3);
  word-break: break-all;
  margin-top: 4px;
}
.css-path-row > span {
  min-width: 0;
}
.refresh-css-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  flex-shrink: 0;
  border: none;
  border-radius: var(--r-xs);
  background: transparent;
  color: var(--text-2);
  cursor: default;
}
.refresh-css-btn:hover {
  background: var(--fill-1);
  color: var(--text);
}
.refresh-css-btn svg.is-spinning {
  animation: refresh-css-spin 0.7s linear infinite;
}
@keyframes refresh-css-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* ── controls (tokens; same look as ui/DsInput / DsButton) ────────────── */
.settings__field,
.img-field,
.kb-search,
select {
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  font: inherit;
  font-size: var(--ui-font-size, 13px);
  color: var(--text);
  background: var(--fill-1);
  border: 0;
  border-radius: var(--r-sm);
  outline: none;
}
.settings__field,
.img-field,
.kb-search {
  width: 100%;
}
.settings__field::placeholder,
.img-field::placeholder,
.kb-search::placeholder {
  color: var(--text-3);
}
.settings__field:focus,
.img-field:focus,
.kb-search:focus,
select:focus {
  background: var(--bg);
  box-shadow: var(--ring);
}
.settings__field--sub {
  margin-top: 4px;
}
.settings__field--num {
  width: 76px;
  font-variant-numeric: tabular-nums;
}
/* #717 — Segmented button rows share the inline right-hand grid slot of
   .settings__field without inheriting text-input background/padding/height. */
.settings__field--seg {
  height: auto;
  padding: 0;
  background: transparent;
  border-radius: 0;
}
select {
  width: 100%;
  appearance: none;
  -webkit-appearance: none;
  padding-right: 26px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='gray' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='8 10 12 6 16 10'/%3E%3Cpolyline points='8 14 12 18 16 14'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  cursor: default;
}
select:hover:not(:focus) {
  background-color: var(--fill-2);
}
.settings__unit {
  font-size: 12px;
  color: var(--text-3);
}
.settings__mm {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.settings__mm-label {
  min-width: 56px;
  color: var(--text-2);
}
/* Slider: a hairline-thin track with a round white knob, AppKit style. */
input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 18px;
  margin: 0;
  background: transparent;
  cursor: default;
}
input[type='range']::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: var(--r-full);
  background: var(--fill-2);
}
input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 16px;
  height: 16px;
  margin-top: -6px;
  border-radius: var(--r-full);
  background: var(--knob);
  box-shadow: var(--sh-thumb), 0 0 0 var(--hair-w) var(--hairline);
}
input[type='range']:focus-visible {
  outline: none;
}
input[type='range']:focus-visible::-webkit-slider-thumb {
  box-shadow: var(--ring);
}
input[type='range']:disabled {
  opacity: 0.4;
}

/* Switch: a checkbox drawn as an AppKit-style toggle. Still a real checkbox
   (keyboard, label click, :checked), only painted differently. */
.settings__body > section input[type='checkbox'],
.kb-hints-toggle input[type='checkbox'] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  flex: none;
  width: 30px;
  height: 18px;
  margin: 0;
  border-radius: var(--r-full);
  background: var(--fill-2);
  box-shadow: inset 0 0 0 var(--hair-w) var(--hairline);
  transition: background-color var(--dur-fast) var(--ease);
  cursor: default;
}
.settings__body > section input[type='checkbox']::before,
.kb-hints-toggle input[type='checkbox']::before {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: var(--r-full);
  background: var(--knob);
  box-shadow: var(--sh-thumb);
  transition: transform var(--dur) var(--ease-out);
}
.settings__body > section input[type='checkbox']:checked,
.kb-hints-toggle input[type='checkbox']:checked {
  background: var(--accent);
  box-shadow: none;
}
.settings__body > section input[type='checkbox']:checked::before,
.kb-hints-toggle input[type='checkbox']:checked::before {
  transform: translateX(12px);
}
.settings__body > section input[type='checkbox']:focus-visible,
.kb-hints-toggle input[type='checkbox']:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.settings__body > section input[type='checkbox']:disabled {
  opacity: 0.4;
}
.settings__body > section label:has(> input[type='checkbox']:disabled) {
  color: var(--text-3);
}
@media (prefers-reduced-motion: reduce) {
  .settings__body > section input[type='checkbox'],
  .settings__body > section input[type='checkbox']::before {
    transition: none;
  }
}

/* Buttons inside the settings rows: secondary by default, primary when
   marked as such. */
.row {
  display: flex;
  gap: 8px;
}
.settings__body > section button:not([class]),
.row button {
  height: 28px;
  padding: 0 12px;
  font: inherit;
  font-size: 13px;
  font-weight: 560;
  color: var(--text);
  background: var(--fill-1);
  border: 0;
  border-radius: var(--r-md);
  cursor: default;
}
.settings__body > section button:not([class]):hover:not(:disabled),
.row button:hover:not(:disabled) {
  background: var(--fill-2);
}
.row button.active {
  background: var(--accent-soft);
  color: var(--accent-text);
}
.row .primary-btn {
  background: var(--accent-strong);
  color: var(--accent-strong-fg);
}
.row .primary-btn:hover:not(:disabled) {
  background: var(--accent-strong);
  filter: brightness(1.06);
}
.settings__body > section button:focus-visible,
.row button:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}

@media (pointer: coarse) {
  select,
  .settings__field,
  .img-field,
  .kb-search {
    height: 40px;
    font-size: 15px;
  }
}

/* Phone: one column — label above control. */
:root.narrow-viewport .settings__body > section {
  grid-template-columns: minmax(0, 1fr);
}
:root.narrow-viewport .settings__body > section > * {
  grid-column: 1 / -1 !important;
  grid-row: auto !important;
}
:root.narrow-viewport .settings__body > section > label:first-child:not(:has(input, select, textarea)) + select,
:root.narrow-viewport .settings__body > section > label:first-child:not(:has(input, select, textarea)) + input,
:root.narrow-viewport .settings__body > section > label:first-child:not(:has(input, select, textarea)) + .settings__field {
  width: 100%;
}
</style>

<style>
/* DsModal is teleported to <body> and forwards `class="settings-modal"` to
   its overlay; scoped selectors cannot reach it, so the frame overrides are
   global but namespaced. Zero the body padding so the nav + content columns
   fill the panel edge-to-edge. */
.ds-modal.settings-modal .ds-modal__panel {
  background: var(--bg);
  border-radius: var(--r-md);
}
:root:not(.narrow-viewport) .ds-modal.settings-modal .ds-modal__panel {
  height: clamp(480px, 68vh, 660px);
  max-height: calc(100% - 32px);
}
.ds-modal.settings-modal .ds-modal__head {
  padding-bottom: 10px;
  border-bottom: var(--bd-hair);
}
:root.narrow-viewport .ds-modal.settings-modal .ds-modal__head {
  padding-top: max(16px, calc(env(safe-area-inset-top, 0px) + 10px));
}
.ds-modal.settings-modal .ds-modal__body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  padding: 0;
  display: flex;
  flex-direction: column;
}
:root.narrow-viewport .ds-modal.settings-modal .ds-modal__body {
  overflow-y: auto;
}

/* Sub-panels (AISettings, GithubSyncSettings, ProxySettings, Integrations…)
   carry their own scoped styles from the 4.x era — bordered white boxes,
   11px buttons, native-looking fields. Inside the settings cards they get
   the 5.0 controls: --fill-1 fields with a focus ring, 28px secondary /
   primary buttons, hairline cards. Only the look is touched, never widths
   or layout, so each panel keeps its own arrangement. */
.ds-modal.settings-modal .settings__body > div[data-cat] :is(
  input[type='text'],
  input[type='password'],
  input[type='number'],
  input[type='url'],
  input[type='email'],
  input[type='search'],
  input:not([type]),
  select,
  textarea
) {
  box-sizing: border-box;
  min-height: 28px;
  padding: 4px 8px;
  font-family: inherit;
  font-size: 13px;
  color: var(--text);
  background-color: var(--fill-1);
  border: 0;
  border-radius: var(--r-sm);
  outline: none;
  box-shadow: none;
}
.ds-modal.settings-modal .settings__body > div[data-cat] select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 26px;
  min-width: 0;
  max-width: 260px;
  text-overflow: ellipsis;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none' stroke='%238a8a8e' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'><path d='M3 4.5l3 3 3-3'/></svg>");
  background-repeat: no-repeat;
  background-position: right 8px center;
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(input, select, textarea)::placeholder {
  color: var(--text-3);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(input, select, textarea):focus {
  background-color: var(--bg);
  box-shadow: var(--ring);
}
.ds-modal.settings-modal .settings__body > div[data-cat] input[type='checkbox'],
.ds-modal.settings-modal .settings__body > div[data-cat] input[type='radio'] {
  accent-color: var(--accent);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button']):not([class*='--link']):not([class*='close']) {
  min-height: 28px;
  padding: 0 12px;
  font-family: inherit;
  font-size: 13px;
  font-weight: 560;
  color: var(--text);
  background: var(--fill-1);
  border: 0;
  border-radius: var(--r-md);
  cursor: default;
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button']):not([class*='--link']):not([class*='close']):hover:not(:disabled) {
  background: var(--fill-2);
  border-color: transparent;
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button'])[class*='--primary'],
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button'])[class*='--primary']:hover:not(:disabled) {
  background: var(--accent-strong);
  color: var(--accent-strong-fg);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button'])[class*='--danger'] {
  color: var(--danger);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button'])[class*='--small'] {
  min-height: 24px;
  padding: 0 8px;
  font-size: 12px;
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(button[class*='btn'], button[class*='-button'])[class*='--ghost'] {
  background: transparent;
  color: var(--text-2);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(.ghs-card, .ic-card) {
  background: var(--bg);
  border: var(--bd-hair);
  border-radius: var(--r-lg);
}
.ds-modal.settings-modal .settings__body > div[data-cat] :is(h3, h4) {
  text-align: left;
}
.ds-modal.settings-modal .settings__body > div[data-cat].settings__supporter-guide {
  padding: 13px 16px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 5%, var(--bg-elev, var(--fill-1)));
  border: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border, rgba(128, 128, 128, 0.18)));
}
.ds-modal.settings-modal .settings__body > div[data-cat] button.settings__supporter-guide-btn:not([class*='--link']):not([class*='close']) {
  height: 34px;
  min-height: 34px;
  padding: 0 14px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--accent-strong-fg);
  background: var(--accent-strong);
  border: 0;
  border-radius: 8px;
  box-shadow: 0 2px 6px color-mix(in srgb, var(--accent) 25%, transparent);
  cursor: pointer;
}
.ds-modal.settings-modal .settings__body > div[data-cat] button.settings__supporter-guide-btn:not([class*='--link']):not([class*='close']):hover:not(:disabled) {
  background: var(--accent-strong);
  filter: brightness(1.06);
}
.settings__device-id-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.settings__device-id {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-2);
  user-select: text;
  overflow-wrap: anywhere;
}
.ds-modal.settings-modal .settings__preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.ds-modal.settings-modal .settings__preset-chip {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-soft, var(--bg));
  color: var(--text-2);
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}
.ds-modal.settings-modal .settings__preset-chip:hover {
  border-color: var(--accent);
  color: var(--text);
}
.ds-modal.settings-modal .settings__preset-chip.is-active {
  border-color: var(--accent);
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  font-weight: 600;
}
.ds-modal.settings-modal .gh-template-preview {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-soft, var(--bg-elev));
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ds-modal.settings-modal .gh-template-preview__label {
  font-size: 11px;
  color: var(--text-faint, var(--text-3));
}
.ds-modal.settings-modal .gh-template-preview__code {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text);
  word-break: break-all;
}
.ds-modal.settings-modal .gh-template-preview__url {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint, var(--text-3));
  word-break: break-all;
}
</style>
