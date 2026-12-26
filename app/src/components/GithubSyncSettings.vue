<script setup lang="ts">
/**
 * GithubSyncSettings — v2.6 Settings → GitHub sync panel.
 *
 * Three states:
 *   1. No PAT          → "Connect with GitHub" + token input + help link
 *   2. PAT, not linked → repo picker + "Create new vault repo" button
 *   3. Linked          → status, auto-push toggle, auto-pull interval,
 *                        manual push/pull buttons, unlink, switch repo
 *
 * Lives inside SettingsPanel.vue under the AutoGit section so the
 * "version history → GitHub backup" story reads top-down.
 */
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { open as openDialog, confirm as tauriConfirm } from '@tauri-apps/plugin-dialog';
import { useGithubSyncStore, classifyPushError, classifyPullError, syncFolderKey } from '../stores/githubSync';
import { useSettingsStore, isPathInsideFolder, type GitSyncTarget } from '../stores/settings';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';

const sync = useGithubSyncStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const workspaceIndex = useWorkspaceIndexStore();
const toasts = useToastsStore();
const { t } = useI18n();
const isZhLocale = computed(() => (settings.language || '').toLowerCase().startsWith('zh'));

const PAT_HELP_URL =
  'https://github.com/settings/tokens/new?scopes=repo&description=SoloMD%20sync';
const GITEE_PAT_HELP_URL =
  'https://gitee.com/profile/personal_access_tokens/new';

const tokenInput = ref('');
const tokenSaving = ref(false);
const newRepoName = ref('');
const newRepoPrivate = ref(true);
const creatingRepo = ref(false);
const linking = ref(false);
const showAdvanced = ref(false);

// v2.6.3 / #602 — multi-provider + first-class Gitee (码云) + E2EE state
const providerChoice = ref<'github' | 'gitee' | 'gitlab' | 'codeberg' | 'gitea' | 'custom'>('github');
const isGiteaFamily = computed(() => providerChoice.value === 'gitea' || providerChoice.value === 'codeberg');
const isGitee = computed(() => providerChoice.value === 'gitee');
const giteaCloneUrl = ref('');
const giteeTokenInput = ref('');
const giteeTokenSaving = ref(false);
const giteeRepoName = ref('');
const giteeRepoPrivate = ref(true);
const giteeCreatingRepo = ref(false);
const giteeCloneUrl = ref('');
// Gitee IKEQJ5 — GitLab and custom HTTPS remotes have no repo-list API to
// browse, so pasting a clone URL is the ONLY way to link one. There was no
// field for it: picking "Custom HTTPS git URL" led to a token box and then an
// empty panel, while the hint right above it told the user to paste a clone
// link. This is the field that hint was talking about.
const manualCloneUrl = ref('');
const enableE2ee = ref(false);
const passphraseInput = ref('');
const passphraseSaving = ref(false);
const decrypting = ref(false);
// Gitea sub-state for the multi-step setup flow within the not-linked card.
const giteaStep = ref<'url' | 'token' | 'ready'>('url');
const giteaUrlInput = ref('');
const giteaUrlValidating = ref(false);
const giteaTokenInput = ref('');
const giteaTokenSaving = ref(false);
const giteaRepoName = ref('');
const giteaRepoPrivate = ref(true);
const giteaCreatingRepo = ref(false);
const giteaLinking = ref(false);
const commitMsg = ref('');
// v3.0 note: proxy URL UI lives in its own ProxySettings.vue card, sibling
// to this one in the Sync category. We don't store proxy state here anymore.

// v3.0 — upgrade-to-E2EE flow for an already-linked plaintext workspace.
// Shown only when sync.status.linked && !sync.status.encrypted.
const upgradePassphrase = ref('');
const upgradeConfirm = ref('');
const upgradeAcknowledged = ref(false);
const upgrading = ref(false);
const upgradeOpen = ref(false);

// #877 — Per-folder multi-target Git sync drafts (one plaintext URL/commit per target).
interface GitTargetDraft {
  remoteUrl: string;
  provider: string;
  encrypted: boolean;
  commitMsg: string;
  busy: '' | 'link' | 'push' | 'pull' | 'unlink';
}
const targetDrafts = reactive<Record<string, GitTargetDraft>>({});
const newTargetInput = ref('');

function ensureTargetDraft(id: string): GitTargetDraft {
  if (!targetDrafts[id]) {
    targetDrafts[id] = {
      remoteUrl: '',
      provider: 'github',
      encrypted: false,
      commitMsg: '',
      busy: '',
    };
  }
  return targetDrafts[id];
}

watch(
  () => settings.gitSyncTargets.map((x) => x.id).join('|'),
  () => {
    for (const target of settings.gitSyncTargets) ensureTargetDraft(target.id);
  },
  { immediate: true },
);

function gitTargetStatus(localPath: string) {
  return sync.targetStatuses[syncFolderKey(localPath)] ?? null;
}

function targetRelativeLabel(localPath: string): string {
  const root = workspace.currentFolder;
  if (!root) return localPath;
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const normPath = localPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normPath.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
    return normPath.slice(normRoot.length + 1);
  }
  return localPath;
}

const topLevelFolders = computed(() => {
  const root = workspace.currentFolder;
  if (!root) return [];
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const names = new Set<string>();
  for (const entry of workspaceIndex.entries) {
    const p = (entry.path || '').replace(/\\/g, '/');
    if (!p.toLowerCase().startsWith(normRoot + '/')) continue;
    const rel = p.slice(normRoot.length + 1);
    const slash = rel.indexOf('/');
    if (slash > 0) names.add(rel.slice(0, slash));
  }
  return [...names].sort((a, b) => a.localeCompare(b));
});

function resolveTargetFolderInput(raw: string): string | null {
  const root = workspace.currentFolder;
  const trimmed = raw.trim();
  if (!root || !trimmed) return null;
  const isAbsolute =
    /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\\\');
  const full = isAbsolute
    ? trimmed
    : `${root.replace(/[\\/]+$/, '')}/${trimmed.replace(/^[\\/]+/, '')}`;
  if (!isPathInsideFolder(full, root)) return null;
  const normFull = full.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (normFull === normRoot) return null;
  return full.replace(/\\/g, '/').replace(/\/+$/, '');
}

async function refreshGitTargetStatuses(): Promise<void> {
  if (!workspace.currentFolder) return;
  const targets = settings.gitSyncTargets.filter((x) => x.localPath?.trim());
  await Promise.all(targets.map((x) => sync.refreshTargetStatus(x.localPath)));
}

function addGitTargetPath(raw: string): void {
  const targetPath = resolveTargetFolderInput(raw);
  if (!targetPath) {
    toasts.warning(
      isZhLocale.value
        ? '请选择当前工作区内的子文件夹（不要选工作区根目录）'
        : 'Choose a subfolder inside the current workspace (not the workspace root)',
    );
    return;
  }
  settings.addGitSyncTarget(targetPath);
  for (const target of settings.gitSyncTargets) ensureTargetDraft(target.id);
  newTargetInput.value = '';
  void refreshGitTargetStatuses();
  toasts.success(
    isZhLocale.value
      ? `已添加同步目录：${targetRelativeLabel(targetPath)}`
      : `Added sync folder: ${targetRelativeLabel(targetPath)}`,
  );
}

async function pickGitTargetFolder(): Promise<void> {
  try {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      defaultPath: workspace.currentFolder || undefined,
      title: isZhLocale.value
        ? '选择要独立绑定 Git 仓库的工作区子文件夹'
        : 'Select a workspace subfolder for its own Git remote',
    });
    if (typeof picked === 'string' && picked.trim()) addGitTargetPath(picked.trim());
  } catch (e) {
    toasts.error(String(e));
  }
}

function providerToastKey(provider: string | undefined, key: 'pushedToast' | 'pulledToast'): string {
  if (provider === 'gitea') return `githubSync.gitea${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  return `githubSync.${key}`;
}

async function linkGitTarget(target: GitSyncTarget): Promise<void> {
  const draft = ensureTargetDraft(target.id);
  const url = draft.remoteUrl.trim();
  if (!url) return;
  if (!settings.autoGitEnabled) settings.toggleAutoGit();
  draft.busy = 'link';
  try {
    const provider =
      draft.provider === 'gitea' || draft.provider === 'codeberg' ? 'gitea' : draft.provider;
    await sync.linkTarget(target.localPath, url, {
      encrypted: draft.encrypted,
      provider,
    });
    toasts.success(
      isZhLocale.value
        ? `“${target.name}”已绑定 Git 仓库`
        : `Linked "${target.name}" to Git remote`,
    );
    draft.remoteUrl = '';
    if (!draft.encrypted) {
      try {
        const pullRes = await sync.pullTarget(target.localPath);
        if (pullRes.kind === 'fast_forward' || pullRes.kind === 'merged') {
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
        }
      } catch {
        /* empty remote repo (no branch yet) — first push will seed it */
      }
    }
  } catch (e) {
    toasts.error(`${t('githubSync.linkFailed')}: ${e}`);
  } finally {
    draft.busy = '';
  }
}

async function unlinkGitTarget(target: GitSyncTarget): Promise<void> {
  const draft = ensureTargetDraft(target.id);
  draft.busy = 'unlink';
  try {
    await sync.unlinkTarget(target.localPath);
    toasts.info(
      isZhLocale.value
        ? `已解除“${target.name}”的 Git 绑定`
        : `Unlinked "${target.name}" from its Git remote`,
    );
  } catch (e) {
    toasts.error(String(e));
  } finally {
    draft.busy = '';
  }
}

async function removeGitTarget(target: GitSyncTarget): Promise<void> {
  const question = isZhLocale.value
    ? `从多目录 Git 同步列表中移除“${target.name}”？\n（不会删除本地文件或该目录的 .solomd 配置）`
    : `Remove "${target.name}" from per-folder Git sync?\n(Local files and the folder's .solomd config are kept.)`;
  const ok = await tauriConfirm(question, {
    title: isZhLocale.value ? '移除目录同步' : 'Remove folder sync',
    kind: 'warning',
    okLabel: isZhLocale.value ? '移除' : 'Remove',
    cancelLabel: isZhLocale.value ? '取消' : 'Cancel',
  }).catch(() => window.confirm(question));
  if (!ok) return;
  settings.removeGitSyncTarget(target.id);
  delete targetDrafts[target.id];
}

async function pushGitTarget(target: GitSyncTarget): Promise<void> {
  const draft = ensureTargetDraft(target.id);
  const msg = draft.commitMsg.trim();
  const status = gitTargetStatus(target.localPath);
  draft.busy = 'push';
  try {
    await sync.pushTarget(target.localPath, msg || undefined);
    draft.commitMsg = '';
    toasts.success(t(providerToastKey(status?.provider, 'pushedToast')));
  } catch (e) {
    const errType = classifyPushError(e);
    if (errType === 'protected-branch') {
      toasts.warning(t('githubSync.pushBlockedByBranchProtection'), 8000);
    } else if (errType === 'non-fast-forward') {
      toasts.warning(t('githubSync.pushRejectedPullFirst'), 8000);
    } else {
      toasts.error(`${t('githubSync.pushFailed')}: ${e}`);
    }
  } finally {
    draft.busy = '';
  }
}

async function pullGitTarget(target: GitSyncTarget): Promise<void> {
  const draft = ensureTargetDraft(target.id);
  const status = gitTargetStatus(target.localPath);
  draft.busy = 'pull';
  try {
    const r = await sync.pullTarget(target.localPath);
    if (r.kind === 'up_to_date') {
      toasts.info(t('githubSync.upToDate'));
    } else if (r.kind === 'conflicts') {
      toasts.warning(t('githubSync.pullConflicts', { n: String(r.conflicts.length) }));
    } else {
      toasts.success(t(providerToastKey(status?.provider, 'pulledToast')));
      window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
    }
  } catch (e) {
    toasts.error(`${t('githubSync.pullFailed')}: ${e}`);
  } finally {
    draft.busy = '';
  }
}

async function setGitTargetAutoPush(target: GitSyncTarget, checked: boolean): Promise<void> {
  const status = gitTargetStatus(target.localPath);
  try {
    await sync.setTargetConfig(target.localPath, checked, status?.auto_pull_minutes ?? 0);
    toasts.info(checked ? t('githubSync.autoPushOn') : t('githubSync.autoPushOff'));
  } catch (e) {
    toasts.error(String(e));
  }
}

async function setGitTargetAutoPull(target: GitSyncTarget, v: number): Promise<void> {
  const status = gitTargetStatus(target.localPath);
  try {
    await sync.setTargetConfig(
      target.localPath,
      status?.auto_push ?? true,
      Number.isFinite(v) && v >= 0 ? v : 0,
    );
  } catch (e) {
    toasts.error(String(e));
  }
}

/** Return the provider-specific i18n key for a toast/status message. */
function tSync(key: string, params?: Record<string, string | number>): string {
  const gitea: Record<string, string> = {
    pushedToast: 'giteaPushedToast',
    pulledToast: 'giteaPulledToast',
    repoCreatedToast: 'giteaRepoCreatedToast',
  };
  const actual = isGiteaFamily.value ? (gitea[key] ?? key) : key;
  return t(`githubSync.${actual}`, params);
}

async function startE2eeUpgrade() {
  upgradeOpen.value = true;
}
function cancelE2eeUpgrade() {
  upgradeOpen.value = false;
  upgradePassphrase.value = '';
  upgradeConfirm.value = '';
  upgradeAcknowledged.value = false;
}
async function commitE2eeUpgrade() {
  if (!workspace.currentFolder) return;
  if (upgradePassphrase.value.length < 8) {
    toasts.warning(t('githubSync.upgradeShortPassphrase'));
    return;
  }
  if (upgradePassphrase.value !== upgradeConfirm.value) {
    toasts.warning(t('githubSync.upgradeMismatch'));
    return;
  }
  if (!upgradeAcknowledged.value) {
    toasts.warning(t('githubSync.upgradeNotAcknowledged'));
    return;
  }
  upgrading.value = true;
  try {
    await sync.enableEncryption(workspace.currentFolder, upgradePassphrase.value);
    toasts.success(t('githubSync.upgradeDoneToast'));
    cancelE2eeUpgrade();
  } catch (e) {
    toasts.error(`${t('githubSync.upgradeFailed')}: ${e}`);
  } finally {
    upgrading.value = false;
  }
}

onMounted(async () => {
  await Promise.all([sync.refreshHasToken(), sync.refreshHasGiteeToken()]);
  if (workspace.currentFolder) {
    await sync.refreshStatus(workspace.currentFolder);
    await refreshGitTargetStatuses();
    // Sync provider choice with the linked workspace's provider so the
    // correct setup flow (GitHub / Gitee / Codeberg / Gitea) is shown.
    if (sync.status?.provider) {
      if (sync.status.provider === 'gitea' && /codeberg\.org/i.test(sync.status.remote_url ?? '')) {
        providerChoice.value = 'codeberg';
      } else if (/gitee\.com/i.test(sync.status.remote_url ?? '') && sync.status.provider === 'gitee') {
        providerChoice.value = 'gitee';
      } else {
        providerChoice.value = sync.status.provider as any;
      }
    }
  }
  // Initialize Gitea/Codeberg state when the active (or linked) provider is Gitea/Codeberg.
  if (sync.status?.provider === 'gitea' || isGiteaFamily.value) {
    await initGiteaState();
  }
  if (sync.status?.provider === 'gitee' || isGitee.value) {
    await initGiteeState();
  }
  // GitHub-specific preloading only when GitHub is the active provider.
  if (providerChoice.value === 'github' && sync.hasToken && !sync.isLinked) {
    await Promise.all([sync.refreshUser(), sync.listRepos().catch(() => {})]);
  } else if (providerChoice.value === 'github' && sync.hasToken && sync.isLinked) {
    void sync.refreshUser();
  }
});

/** Reconnect after the saved token went bad: drop the dead credential so the
 *  sign-in form reappears (the workspace ↔ repo link is kept). */
async function reconnect() {
  if (isGiteaFamily.value) {
    await sync.clearGiteaToken();
    giteaStep.value = 'token';
  } else if (isGitee.value) {
    await sync.clearGiteeToken();
  } else {
    await sync.clearToken();
  }
}

watch(
  () => workspace.currentFolder,
  async (f) => {
    manualCloneUrl.value = '';
    giteaCloneUrl.value = '';
    giteeCloneUrl.value = '';
    await sync.refreshStatus(f);
    void refreshGitTargetStatuses();
    if (!sync.isLinked && providerChoice.value === 'github' && sync.hasToken && sync.repos.length === 0) {
      void sync.listRepos().catch(() => {});
    }
  },
);

watch(
  () => providerChoice.value,
  (p) => {
    if (p === 'gitea' || p === 'codeberg') {
      void initGiteaState();
    } else if (p === 'gitee') {
      void initGiteeState();
    }
  },
);

async function saveToken() {
  const tok = tokenInput.value.trim();
  if (!tok) return;
  tokenSaving.value = true;
  try {
    await sync.setToken(tok, providerChoice.value);
    tokenInput.value = '';
    toasts.success(t('githubSync.tokenSavedToast'));
    // #229 — only GitHub tokens can be validated against api.github.com.
    // A GitLab / Gitea / ForgeJo token fails that call by definition, and the
    // catch below used to DELETE it — which made self-hosted sync impossible
    // to set up even though push/pull work fine (libgit2 + the token, no
    // provider API involved). Skip the probe for non-GitHub providers; a bad
    // token there surfaces on the first push instead.
    if (providerChoice.value !== 'github') return;
    // Pre-load repos for the picker.
    await sync.listRepos().catch((e) => {
      toasts.error(`${t('githubSync.tokenInvalid')}: ${e}`);
      // The token is bad. Clear it so the user gets a clean retry.
      void sync.clearToken();
    });
  } catch (e) {
    toasts.error(String(e));
  } finally {
    tokenSaving.value = false;
  }
}

async function clearToken() {
  if (sync.status?.linked && workspace.currentFolder) {
    await sync.unlink(workspace.currentFolder).catch(() => {});
  }
  await sync.clearToken();
  toasts.info(t('githubSync.tokenClearedToast'));
}

async function refreshRepos() {
  try {
    await sync.listRepos();
  } catch (e) {
    toasts.error(String(e));
  }
}

async function createRepo() {
  const name = newRepoName.value.trim();
  if (!name) return;
  creatingRepo.value = true;
  try {
    const repo = await sync.createRepo(name, newRepoPrivate.value);
    toasts.success(tSync('repoCreatedToast', { name: repo.full_name }));
    newRepoName.value = '';
    // Auto-link if a workspace is open.
    if (workspace.currentFolder) {
      await link(repo.clone_url);
    }
  } catch (e) {
    toasts.error(`${t('githubSync.repoCreateFailed')}: ${e}`);
  } finally {
    creatingRepo.value = false;
  }
}

async function link(remoteUrl: string) {
  if (!workspace.currentFolder) {
    toasts.warning(t('githubSync.noWorkspace'));
    return;
  }
  if (!settings.autoGitEnabled) {
    // GitHub sync only pushes commits — turning AutoGit on is a hard
    // prerequisite. Flip it on for the user instead of refusing.
    settings.toggleAutoGit();
  }
  linking.value = true;
  try {
    const targetFolder = workspace.currentFolder;
    await sync.link(targetFolder, remoteUrl, {
      encrypted: enableE2ee.value,
      provider: isGiteaFamily.value ? 'gitea' : providerChoice.value,
    });
    toasts.success(t('githubSync.linkedToast'));
    // #872 — Automatically attempt initial pull from the newly linked remote
    // repository (quietly ignoring empty brand-new remotes with no branch yet)
    // so linking an existing iOS/desktop repo populates notes immediately.
    if (!enableE2ee.value) {
      try {
        const pullRes = await sync.pull(targetFolder);
        if (pullRes.kind === 'fast_forward' || pullRes.kind === 'merged') {
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
        }
      } catch {
        /* empty remote repo (no branch yet) — first push will seed it */
      }
    }
  } catch (e) {
    toasts.error(`${t('githubSync.linkFailed')}: ${e}`);
  } finally {
    linking.value = false;
  }
}

async function linkManualClone() {
  const url = manualCloneUrl.value.trim();
  if (!url) return;
  await link(url);
  manualCloneUrl.value = '';
}

async function linkGiteaClone() {
  const url = giteaCloneUrl.value.trim();
  if (!url) return;
  await link(url);
  giteaCloneUrl.value = '';
}

async function savePassphrase() {
  if (!workspace.currentFolder) return;
  const pw = passphraseInput.value;
  if (!pw) return;
  passphraseSaving.value = true;
  try {
    await sync.setPassphrase(workspace.currentFolder, pw);
    passphraseInput.value = '';
    toasts.success(t('githubSync.passphraseSavedToast'));
  } catch (e) {
    toasts.error(`${t('githubSync.passphraseFailed')}: ${e}`);
  } finally {
    passphraseSaving.value = false;
  }
}

async function decryptNow() {
  if (!workspace.currentFolder) return;
  decrypting.value = true;
  try {
    await sync.decryptNow(workspace.currentFolder);
    toasts.success(t('githubSync.decryptedToast'));
    window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
  } catch (e) {
    toasts.error(`${t('githubSync.decryptFailed')}: ${e}`);
  } finally {
    decrypting.value = false;
  }
}

async function unlink() {
  if (!workspace.currentFolder) return;
  try {
    await sync.unlink(workspace.currentFolder);
    toasts.info(t('githubSync.unlinkedToast'));
  } catch (e) {
    toasts.error(String(e));
  }
}

const gitProgressActive = ref(false);
const gitProgressPercent = ref(0);
const gitProgressDirection = ref<'push' | 'pull' | ''>('');
const gitProgressLogs = ref<string[]>([]);
let gitProgressTimer: number | null = null;

function fmtGitLogTime(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function appendGitLog(msg: string) {
  if (!msg) return;
  gitProgressLogs.value.push(`[${fmtGitLogTime()}] ${msg}`);
  if (gitProgressLogs.value.length > 100) {
    gitProgressLogs.value.splice(0, gitProgressLogs.value.length - 100);
  }
}

function startGitProgress(dir: 'push' | 'pull', startMsg: string) {
  if (gitProgressTimer !== null) {
    window.clearInterval(gitProgressTimer);
    gitProgressTimer = null;
  }
  gitProgressActive.value = true;
  gitProgressPercent.value = 10;
  gitProgressDirection.value = dir;
  gitProgressLogs.value = [];
  appendGitLog(startMsg);
  gitProgressTimer = window.setInterval(() => {
    if (gitProgressPercent.value < 88) {
      gitProgressPercent.value = Math.min(88, gitProgressPercent.value + 7);
    }
  }, 350);
}

function finishGitProgress(ok: boolean, finalMsg: string) {
  if (gitProgressTimer !== null) {
    window.clearInterval(gitProgressTimer);
    gitProgressTimer = null;
  }
  gitProgressActive.value = false;
  if (ok) {
    gitProgressPercent.value = 100;
  }
  appendGitLog(finalMsg);
}

async function pushNow() {
  if (!workspace.currentFolder) return;
  if (!commitMsg.value.trim()) {
    toasts.warning(t('githubSync.commitMsgEmptyError'));
    return;
  }
  const msgText = commitMsg.value.trim();
  startGitProgress('push', `${t('githubSync.pushing')} (${linkedRepoLabel.value || workspace.currentFolder}) — "${msgText}"`);
  try {
    await sync.push(workspace.currentFolder, msgText);
    commitMsg.value = '';
    const okMsg = tSync('pushedToast');
    finishGitProgress(true, `✅ ${okMsg}`);
    toasts.success(okMsg);
  } catch (e) {
    const errType = classifyPushError(e);
    finishGitProgress(false, `❌ ${t('githubSync.pushFailed')}: ${e}`);
    if (errType === 'protected-branch') {
      toasts.warning(t('githubSync.pushBlockedByBranchProtection'), 8000);
    } else if (errType === 'non-fast-forward') {
      toasts.warning(t('githubSync.pushRejectedPullFirst'), 8000);
    } else {
      toasts.error(`${t('githubSync.pushFailed')}: ${e}`);
    }
  }
}

async function pullNow() {
  if (!workspace.currentFolder) return;
  startGitProgress('pull', `${t('githubSync.pulling')} (${linkedRepoLabel.value || workspace.currentFolder})…`);
  try {
    const r = await sync.pull(workspace.currentFolder);
    if (r.kind === 'up_to_date') {
      const msg = t('githubSync.upToDate');
      finishGitProgress(true, `✅ ${msg}`);
      toasts.info(msg);
    } else if (r.kind === 'conflicts') {
      const msg = t('githubSync.pullConflicts', { n: String(r.conflicts.length) });
      finishGitProgress(false, `⚠️ ${msg}`);
      toasts.warning(msg);
    } else {
      const msg = tSync('pulledToast');
      finishGitProgress(true, `✅ ${msg}`);
      toasts.success(msg);
      window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
    }
  } catch (e) {
    finishGitProgress(false, `❌ ${t('githubSync.pullFailed')}: ${e}`);
    const errType = classifyPullError(e);
    if (errType === 'auth') {
      // Handled by store.tokenInvalid flag → reconnect banner
    } else {
      toasts.error(`${t('githubSync.pullFailed')}: ${e}`);
    }
  }
}

async function setAutoPush(checked: boolean) {
  if (!workspace.currentFolder || !sync.status?.linked) return;
  try {
    await sync.setConfig(
      workspace.currentFolder,
      checked,
      sync.status.auto_pull_minutes,
    );
    toasts.info(checked ? t('githubSync.autoPushOn') : t('githubSync.autoPushOff'));
  } catch (e) {
    toasts.error(String(e));
  }
}

async function setAutoPullMinutes(v: number) {
  if (!workspace.currentFolder || !sync.status?.linked) return;
  try {
    await sync.setConfig(
      workspace.currentFolder,
      sync.status.auto_push,
      Number.isFinite(v) && v >= 0 ? v : 0,
    );
  } catch (e) {
    toasts.error(String(e));
  }
}

function openPATHelp() {
  void openUrl(PAT_HELP_URL);
}

function openGiteePATHelp() {
  void openUrl(GITEE_PAT_HELP_URL);
}

// ─── Gitee (码云) helpers (#602) ─────────────────────────────

let _initGiteeBusy = false;
async function initGiteeState() {
  if (_initGiteeBusy) return;
  _initGiteeBusy = true;
  try {
    await sync.refreshHasGiteeToken();
    if (sync.hasGiteeToken) {
      await Promise.all([
        sync.refreshGiteeUser(),
        !sync.isLinked ? sync.listGiteeRepos().catch(() => {}) : Promise.resolve(),
      ]);
    }
  } finally {
    _initGiteeBusy = false;
  }
}

async function saveGiteeToken() {
  const tok = giteeTokenInput.value.trim();
  if (!tok) return;
  giteeTokenSaving.value = true;
  try {
    await sync.setGiteeToken(tok);
    giteeTokenInput.value = '';
    toasts.success(t('githubSync.tokenSavedToast'));
    await sync.listGiteeRepos().catch((e) => {
      toasts.error(`${t('githubSync.tokenInvalid')}: ${e}`);
      void sync.clearGiteeToken();
    });
  } catch (e) {
    toasts.error(String(e));
    void sync.clearGiteeToken();
  } finally {
    giteeTokenSaving.value = false;
  }
}

async function clearGiteeToken() {
  if (sync.status?.linked && workspace.currentFolder) {
    await sync.unlink(workspace.currentFolder).catch(() => {});
  }
  await sync.clearGiteeToken();
  toasts.info(t('githubSync.tokenClearedToast'));
}

async function refreshGiteeRepos() {
  try {
    await sync.listGiteeRepos();
  } catch (e) {
    toasts.error(String(e));
  }
}

async function linkGiteeRepo(cloneUrl: string) {
  if (!workspace.currentFolder) {
    toasts.warning(t('githubSync.noWorkspace'));
    return;
  }
  if (!settings.autoGitEnabled) settings.toggleAutoGit();
  linking.value = true;
  try {
    await sync.link(workspace.currentFolder, cloneUrl, {
      encrypted: enableE2ee.value,
      provider: 'gitee',
    });
    toasts.success(t('githubSync.linkedToast'));
  } catch (e) {
    toasts.error(`${t('githubSync.linkFailed')}: ${e}`);
  } finally {
    linking.value = false;
  }
}

async function linkGiteeClone() {
  const url = giteeCloneUrl.value.trim();
  if (!url) return;
  await linkGiteeRepo(url);
  giteeCloneUrl.value = '';
}

async function createGiteeRepoAction() {
  const name = giteeRepoName.value.trim();
  if (!name) return;
  giteeCreatingRepo.value = true;
  try {
    const repo = await sync.createGiteeRepo(name, giteeRepoPrivate.value);
    toasts.success(tSync('repoCreatedToast', { name: repo.full_name }));
    giteeRepoName.value = '';
    if (workspace.currentFolder) {
      await linkGiteeRepo(repo.clone_url);
    }
  } catch (e) {
    toasts.error(`${t('githubSync.repoCreateFailed')}: ${e}`);
  } finally {
    giteeCreatingRepo.value = false;
  }
}

// ─── Gitea helpers ──────────────────────────────────────────

let _initGiteaBusy = false;
async function initGiteaState() {
  if (_initGiteaBusy) return;
  _initGiteaBusy = true;
  try {
    if (providerChoice.value === 'codeberg') {
      const codebergUrl = 'https://codeberg.org';
      giteaUrlInput.value = codebergUrl;
      await sync.setGiteaUrl(codebergUrl);
      await sync.refreshHasGiteaToken();
      if (sync.hasGiteaToken) {
        giteaStep.value = 'ready';
        await sync.listGiteaRepos(codebergUrl).catch(() => {});
      } else {
        giteaStep.value = 'token';
      }
      return;
    }
    const saved = await sync.getGiteaUrl();
    if (saved) {
      giteaUrlInput.value = saved;
      await sync.refreshHasGiteaToken();
      if (sync.hasGiteaToken) {
        giteaStep.value = 'ready';
        await sync.listGiteaRepos(saved).catch(() => {});
      } else {
        giteaStep.value = 'token';
      }
    } else {
      giteaStep.value = 'url';
    }
  } finally {
    _initGiteaBusy = false;
  }
}

async function saveGiteaUrl() {
  const url = giteaUrlInput.value.trim();
  if (!url) return;
  giteaUrlValidating.value = true;
  try {
    const valid = await sync.validateGiteaUrl(url);
    if (valid) {
      await sync.setGiteaUrl(url);
      giteaStep.value = 'token';
    } else {
      toasts.warning('Could not reach this Gitea server — check the URL');
    }
  } catch (e) {
    toasts.error(String(e));
  } finally {
    giteaUrlValidating.value = false;
  }
}

async function saveGiteaToken() {
  const tok = giteaTokenInput.value.trim();
  if (!tok) return;
  giteaTokenSaving.value = true;
  try {
    await sync.setGiteaToken(tok);
    giteaTokenInput.value = '';
    giteaStep.value = 'ready';
    toasts.success(t('githubSync.giteaTokenSavedToast'));
    await sync.listGiteaRepos(sync.giteaUrl).catch(() => {});
  } catch (e) {
    toasts.error(`${t('githubSync.giteaTokenInvalid')}: ${e}`);
    void sync.clearGiteaToken();
  } finally {
    giteaTokenSaving.value = false;
  }
}

async function clearGiteaToken() {
  if (sync.status?.linked && workspace.currentFolder) {
    await sync.unlink(workspace.currentFolder).catch(() => {});
  }
  await sync.clearGiteaToken();
  giteaStep.value = 'token';
  toasts.info(t('githubSync.giteaTokenClearedToast'));
}

async function refreshGiteaRepos() {
  try {
    await sync.listGiteaRepos(sync.giteaUrl);
  } catch (e) {
    toasts.error(String(e));
  }
}

async function linkGiteaRepo(cloneUrl: string) {
  if (!workspace.currentFolder) { toasts.warning(t('githubSync.noWorkspace')); return; }
  if (!settings.autoGitEnabled) settings.toggleAutoGit();
  giteaLinking.value = true;
  try {
    await sync.link(workspace.currentFolder, cloneUrl, {
      encrypted: enableE2ee.value,
      provider: 'gitea',
    });
    toasts.success(t('githubSync.linkedToast'));
  } catch (e) {
    toasts.error(String(e));
  } finally {
    giteaLinking.value = false;
  }
}

async function createGiteaRepoAction() {
  const name = giteaRepoName.value.trim();
  if (!name) return;
  giteaCreatingRepo.value = true;
  try {
    const repo = await sync.createGiteaRepo(sync.giteaUrl, name, giteaRepoPrivate.value);
    toasts.success(tSync('repoCreatedToast', { name: repo.full_name }));
    giteaRepoName.value = '';
    if (workspace.currentFolder) {
      await linkGiteaRepo(repo.clone_url);
    }
  } catch (e) {
    toasts.error(String(e));
  } finally {
    giteaCreatingRepo.value = false;
  }
}

function fmtAgo(ts: number | null): string {
  if (!ts) return t('githubSync.never');
  const dt = Date.now() / 1000 - ts;
  if (dt < 60) return t('githubSync.agoSec', { n: String(Math.floor(dt)) });
  if (dt < 3600) return t('githubSync.agoMin', { n: String(Math.floor(dt / 60)) });
  if (dt < 86400) return t('githubSync.agoHour', { n: String(Math.floor(dt / 3600)) });
  return t('githubSync.agoDay', { n: String(Math.floor(dt / 86400)) });
}

function repoLabelFromUrl(url: string): string {
  // Match GitHub URLs like github.com/owner/repo or github.com:owner/repo
  const gh = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (gh) return `${gh[1]}/${gh[2]}`;
  // For any other host (Gitea), extract owner/repo
  const any = url.match(/[:\/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (any) return `${any[1]}/${any[2]}`;
  return url;
}

const linkedRepoLabel = computed(() => repoLabelFromUrl(sync.status?.remote_url ?? ''));
</script>

<template>
  <section class="ghs">
    <h3 class="ghs__heading">{{ providerChoice === 'gitee' ? (settings.language === 'zh' ? 'Gitee（码云）同步' : 'Gitee sync') : providerChoice === 'codeberg' ? 'Codeberg sync' : providerChoice === 'gitea' ? 'Gitea sync' : t('githubSync.heading') }}</h3>
    <p class="ghs__intro">{{ isGitee ? (settings.language === 'zh' ? '通过 Gitee（码云）国内高速 Git 仓库直连同步你的本地知识库，无需代理。' : 'Sync your vault directly with Gitee (gitee.com) via Personal Access Token.') : isGiteaFamily ? t('githubSync.giteaIntro') : t('githubSync.intro') }}</p>

    <div class="ghs-card" style="padding: 8px 12px;">
      <div class="ghs-sub-title" style="margin-top: 0;">{{ t('githubSync.providerTitle') }}</div>
      <div class="ghs-row">
        <select v-model="providerChoice" class="ghs-select" style="flex: 1;">
          <option value="github">GitHub</option>
          <option value="gitee">{{ settings.language === 'zh' ? 'Gitee（码云，国内直连推荐）' : 'Gitee (gitee.com)' }}</option>
          <option value="gitlab">GitLab</option>
          <option value="codeberg">Codeberg</option>
          <option value="gitea">Gitea / Forgejo (self-hosted)</option>
          <option value="custom">{{ t('githubSync.customProvider') }}</option>
        </select>
      </div>
      <p v-if="providerChoice === 'gitlab' || providerChoice === 'custom'" class="ghs-help">
        {{ t('githubSync.nonGithubHint') }}
      </p>
    </div>

    <div class="ghs-keychain-hint">
      <span class="ghs-keychain-hint__icon">🔑</span>
      <div>
        <strong>{{ t('githubSync.keychainHintTitle') }}</strong>
        <p>{{ t('githubSync.keychainHintBody') }}</p>
      </div>
    </div>

    <!-- Token-expired banner: the saved PAT was rejected by the provider (401 /
         Bad credentials). Sync is paused until the user reconnects. -->
    <div v-if="sync.tokenInvalid || sync.giteaTokenInvalid || sync.giteeTokenInvalid" class="ghs-authwarn">
      <span class="ghs-authwarn__icon">⚠️</span>
      <div class="ghs-authwarn__body">
        <strong>{{ isGiteaFamily ? t('githubSync.giteaTokenExpiredTitle') : t('githubSync.tokenExpiredTitle') }}</strong>
        <p>{{ isGiteaFamily ? t('githubSync.giteaTokenExpiredBanner') : t('githubSync.tokenExpiredBanner') }}</p>
      </div>
      <button class="ghs-btn ghs-btn--primary" @click="reconnect">
        {{ t('githubSync.reconnectBtn') }}
      </button>
    </div>

    <!-- Branch protection push-blocked banner -->
    <div v-if="sync.pushErrorType === 'protected-branch' && sync.isLinked" class="ghs-authwarn" style="border-color: #b45309;">
      <span class="ghs-authwarn__icon">🛡️</span>
      <div class="ghs-authwarn__body">
        <strong>{{ t('githubSync.pushBlockedByBranchProtection') }}</strong>
        <p>Go to your Gitea/GitHub server and create a Pull Request with your changes, or remove branch protection on the repository settings.</p>
      </div>
    </div>

    <!-- ──────────────────────────────────────────────────────────────── -->
    <!-- State 1: no PAT — sign-in form                                   -->
    <!-- ──────────────────────────────────────────────────────────────── -->
    <div v-if="isGitee && !sync.hasGiteeToken" class="ghs-card">
      <div class="ghs-card__title">{{ settings.language === 'zh' ? '连接 Gitee（码云）私人令牌' : 'Connect with Gitee Personal Access Token' }}</div>
      <p class="ghs-help">
        {{ settings.language === 'zh'
          ? '粘贴 Gitee 私人令牌（勾选 projects 与 user_info 权限），保存于系统钥匙串中，即可拉取仓库列表或一键创建私有知识库。'
          : 'Paste a Gitee Personal Access Token (with projects & user_info scopes) to browse or create repositories.' }}
      </p>
      <div class="ghs-row">
        <input
          v-model="giteeTokenInput"
          type="password"
          autocomplete="off"
          spellcheck="false"
          class="ghs-input ghs-input--mono"
          :placeholder="settings.language === 'zh' ? '粘贴 Gitee 私人令牌…' : 'Paste Gitee Personal Access Token…'"
        />
      </div>
      <div class="ghs-row">
        <button class="ghs-btn ghs-btn--primary" :disabled="giteeTokenSaving || !giteeTokenInput.trim()" @click="saveGiteeToken">
          {{ giteeTokenSaving ? t('githubSync.tokenSaving') : t('githubSync.tokenSaveBtn') }}
        </button>
        <button class="ghs-btn" @click="openGiteePATHelp">
          {{ settings.language === 'zh' ? '前往 Gitee 生成私人令牌 ↗' : 'Generate Gitee Token ↗' }}
        </button>
      </div>
    </div>

    <div v-else-if="!isGiteaFamily && !isGitee && !sync.hasToken" class="ghs-card">
      <div class="ghs-card__title">{{ t('githubSync.signInTitle') }}</div>
      <p class="ghs-help">{{ t('githubSync.signInHint') }}</p>
      <p v-if="providerChoice !== 'github'" class="ghs-help">
        {{ t('githubSync.selfHostedTokenHint') }}
      </p>
      <div class="ghs-row">
        <input
          v-model="tokenInput"
          type="password"
          autocomplete="off"
          spellcheck="false"
          class="ghs-input ghs-input--mono"
          :placeholder="t('githubSync.tokenPlaceholder')"
        />
      </div>
      <div class="ghs-row">
        <button class="ghs-btn ghs-btn--primary" :disabled="tokenSaving || !tokenInput.trim()" @click="saveToken">
          {{ tokenSaving ? t('githubSync.tokenSaving') : t('githubSync.tokenSaveBtn') }}
        </button>
        <!-- The PAT help link goes to github.com/settings/tokens — only
             meaningful for GitHub. #229 -->
        <button v-if="providerChoice === 'github'" class="ghs-btn" @click="openPATHelp">
          {{ t('githubSync.tokenGetBtn') }}
        </button>
      </div>
      <p class="ghs-fineprint">{{ t('githubSync.tokenScopeHint') }}</p>
    </div>

    <!-- ─── Gitea / Codeberg: no URL / no token yet ───────────────── -->
    <div v-else-if="isGiteaFamily && (!sync.hasGiteaToken || giteaStep !== 'ready')" class="ghs-card">
      <!-- Step 1: Gitea server URL -->
      <div v-if="giteaStep === 'url'">
        <div class="ghs-card__title">{{ t('githubSync.giteaUrlTitle') }}</div>
        <p class="ghs-help">{{ t('githubSync.giteaUrlHint') }}</p>
        <div class="ghs-row">
          <input
            v-model="giteaUrlInput"
            type="text"
            class="ghs-input ghs-input--mono"
            placeholder="https://gitea.com or http://gitea.example.com:3000"
          />
          <button
            class="ghs-btn ghs-btn--primary"
            :disabled="giteaUrlValidating || !giteaUrlInput.trim()"
            @click="saveGiteaUrl"
          >
            {{ giteaUrlValidating ? t('githubSync.giteaUrlValidating') : t('githubSync.giteaUrlValidateBtn') }}
          </button>
        </div>
      </div>

      <!-- Step 2: Gitea PAT -->
      <div v-else-if="giteaStep === 'token'">
        <div class="ghs-card__title">{{ t('githubSync.giteaTokenTitle') }}</div>
        <p class="ghs-help">{{ t('githubSync.giteaTokenHint') }}</p>
        <div class="ghs-row">
          <input
            v-model="giteaTokenInput"
            type="password"
            autocomplete="off"
            spellcheck="false"
            class="ghs-input ghs-input--mono"
            :placeholder="t('githubSync.tokenPlaceholder')"
          />
        </div>
        <div class="ghs-row">
          <button
            class="ghs-btn ghs-btn--primary"
            :disabled="giteaTokenSaving || !giteaTokenInput.trim()"
            @click="saveGiteaToken"
          >
            {{ giteaTokenSaving ? t('githubSync.tokenSaving') : t('githubSync.tokenSaveBtn') }}
          </button>
          <button v-if="providerChoice !== 'codeberg'" class="ghs-btn" @click="giteaStep = 'url'">
            {{ t('githubSync.backBtn') }}
          </button>
        </div>
      </div>
    </div>

    <!-- ──────────────────────────────────────────────────────────────── -->
    <!-- State 2: PAT / token ready, no link — repo picker / create       -->
    <!-- ──────────────────────────────────────────────────────────────── -->
    <div v-else-if="!sync.isLinked" class="ghs-card">
      <div class="ghs-card__title">
        <!-- Gitea reports its own user via PR #150's REST client. `sync.user`
             comes from api.github.com, so for GitLab / custom remotes it stays
             null and "signed in as …" would be a lie (#229) — those fall back
             to a neutral title. -->
        <template v-if="isGiteaFamily">
          {{ t('githubSync.giteaSignedInAs', { user: sync.giteaUser?.login ?? '…' }) }}
        </template>
        <template v-else-if="isGitee">
          {{ t('githubSync.signedInAs', { user: sync.giteeUser?.login ?? '…' }) }}
        </template>
        <template v-else-if="providerChoice === 'github'">
          {{ t('githubSync.signedInAs', { user: sync.user?.login ?? '…' }) }}
        </template>
        <template v-else>{{ t('githubSync.tokenSavedTitle') }}</template>
      </div>

      <p v-if="!workspace.currentFolder" class="ghs-help">
        {{ t('githubSync.openFolderFirst') }}
      </p>

      <template v-else>
        <p class="ghs-help">{{ t('githubSync.linkHint') }}</p>

        <!-- E2EE toggle, applied to whichever link path the user chooses below. -->
        <div class="ghs-subblock">
          <label class="ghs-checkbox" style="margin-top: 6px;">
            <input v-model="enableE2ee" type="checkbox" />
            {{ t('githubSync.enableE2ee') }}
          </label>
          <p class="ghs-help">{{ t('githubSync.e2eeHint') }}</p>
        </div>

        <!-- Create new -->
        <div v-if="providerChoice === 'github'" class="ghs-subblock">
          <div class="ghs-sub-title">{{ t('githubSync.createNewTitle') }}</div>
          <div class="ghs-row">
            <input
              v-model="newRepoName"
              type="text"
              class="ghs-input"
              :placeholder="t('githubSync.newRepoPlaceholder')"
            />
          </div>
          <div class="ghs-row">
            <label class="ghs-checkbox">
              <input v-model="newRepoPrivate" type="checkbox" />
              {{ t('githubSync.privateRepo') }}
            </label>
          </div>
          <div class="ghs-row">
            <button
              class="ghs-btn ghs-btn--primary"
              :disabled="creatingRepo || !newRepoName.trim()"
              @click="createRepo"
            >
              {{ creatingRepo ? t('githubSync.creatingRepo') : t('githubSync.createAndLinkBtn') }}
            </button>
          </div>
        </div>

        <!-- GitLab / custom HTTPS — paste a clone URL.
             Neither has a repo-list API we can browse the way GitHub's is
             browsed, and there is no create-repo call either, so this is the
             whole flow for them. Without it the panel was a dead end. -->
        <div
          v-if="providerChoice === 'gitlab' || providerChoice === 'custom'"
          class="ghs-subblock"
        >
          <div class="ghs-sub-title">{{ t('githubSync.giteaCloneUrlTitle') }}</div>
          <div class="ghs-row">
            <input
              v-model="manualCloneUrl"
              type="text"
              class="ghs-input ghs-input--mono"
              :placeholder="providerChoice === 'gitlab'
                ? 'https://gitlab.com/owner/repo.git'
                : 'https://git.example.com/owner/repo.git'"
            />
          </div>
          <div class="ghs-row">
            <button
              class="ghs-btn ghs-btn--primary"
              :disabled="linking || !manualCloneUrl.trim()"
              @click="linkManualClone"
            >
              {{ t('githubSync.linkBtn') }}
            </button>
          </div>
        </div>

        <!-- Gitea / Codeberg — repo picker (token ready) -->
        <div v-if="isGiteaFamily && giteaStep === 'ready'" class="ghs-subblock">
          <div class="ghs-sub-title">{{ t('githubSync.giteaSignedInAs', { user: sync.giteaUser?.login ?? '…' }) }}</div>

          <!-- Create new repo on Gitea -->
          <div class="ghs-subblock" style="border: none; padding-top: 0;">
            <div class="ghs-sub-title">{{ t('githubSync.createNewTitle') }}</div>
            <div class="ghs-row">
              <input
                v-model="giteaRepoName"
                type="text"
                class="ghs-input"
                :placeholder="t('githubSync.newRepoPlaceholder')"
              />
            </div>
            <div class="ghs-row">
              <label class="ghs-checkbox">
                <input v-model="giteaRepoPrivate" type="checkbox" />
                {{ t('githubSync.privateRepo') }}
              </label>
            </div>
            <div class="ghs-row">
              <button
                class="ghs-btn ghs-btn--primary"
                :disabled="giteaCreatingRepo || !giteaRepoName.trim()"
                @click="createGiteaRepoAction"
              >
                {{ giteaCreatingRepo ? t('githubSync.creatingRepo') : t('githubSync.createAndLinkBtn') }}
              </button>
            </div>
          </div>

          <!-- Pick existing repo on Gitea -->
          <div class="ghs-subblock">
            <div class="ghs-sub-title">{{ t('githubSync.pickExistingTitle') }}</div>
            <div v-if="sync.giteaLoading" class="ghs-help">{{ t('githubSync.loadingRepos') }}</div>
            <div v-else-if="!sync.giteaRepos.length" class="ghs-help">
              {{ t('githubSync.noReposFound') }}
              <button class="ghs-btn ghs-btn--small" @click="refreshGiteaRepos">{{ t('githubSync.refreshRepos') }}</button>
            </div>
            <ul v-else class="ghs-repolist">
              <li v-for="r in sync.giteaRepos" :key="r.full_name" class="ghs-repolist__item">
                <div class="ghs-repolist__meta">
                  <span class="ghs-repolist__name">{{ r.full_name }}</span>
                  <span v-if="r.private" class="ghs-repolist__pill">{{ t('githubSync.privateBadge') }}</span>
                </div>
                <button
                  class="ghs-btn ghs-btn--small"
                  :disabled="giteaLinking"
                  @click="linkGiteaRepo(r.clone_url)"
                >
                  {{ t('githubSync.linkBtn') }}
                </button>
              </li>
            </ul>

            <!-- Paste clone URL fallback -->
            <div class="ghs-subblock">
              <div class="ghs-sub-title">{{ t('githubSync.giteaCloneUrlTitle') }}</div>
              <div class="ghs-row">
                <input
                  v-model="giteaCloneUrl"
                  type="text"
                  class="ghs-input ghs-input--mono"
                  placeholder="https://gitea.com/owner/repo.git"
                />
              </div>
              <div class="ghs-row">
                <button
                  class="ghs-btn ghs-btn--primary"
                  :disabled="linking || !giteaCloneUrl.trim()"
                  @click="linkGiteaClone"
                >
                  {{ t('githubSync.linkBtn') }}
                </button>
              </div>
            </div>
          </div>

          <div class="ghs-row">
            <button class="ghs-btn ghs-btn--ghost" @click="clearGiteaToken">
              {{ t('githubSync.signOutBtn') }}
            </button>
            <button class="ghs-btn ghs-btn--ghost" @click="refreshGiteaRepos">
              {{ t('githubSync.refreshRepos') }}
            </button>
          </div>
        </div>

        <!-- #602 — Gitee (码云): create new + pick existing + paste clone URL -->
        <div v-if="isGitee && sync.hasGiteeToken" class="ghs-subblock">
          <div class="ghs-subblock" style="border: none; padding-top: 0;">
            <div class="ghs-sub-title">{{ t('githubSync.createNewTitle') }}</div>
            <div class="ghs-row">
              <input
                v-model="giteeRepoName"
                type="text"
                class="ghs-input"
                :placeholder="t('githubSync.newRepoPlaceholder')"
              />
            </div>
            <div class="ghs-row">
              <label class="ghs-checkbox">
                <input v-model="giteeRepoPrivate" type="checkbox" />
                {{ t('githubSync.privateRepo') }}
              </label>
            </div>
            <div class="ghs-row">
              <button
                class="ghs-btn ghs-btn--primary"
                :disabled="giteeCreatingRepo || !giteeRepoName.trim()"
                @click="createGiteeRepoAction"
              >
                {{ giteeCreatingRepo ? t('githubSync.creatingRepo') : t('githubSync.createAndLinkBtn') }}
              </button>
            </div>
          </div>

          <div class="ghs-subblock">
            <div class="ghs-sub-title">{{ t('githubSync.pickExistingTitle') }}</div>
            <div v-if="sync.giteeLoading" class="ghs-help">{{ t('githubSync.loadingRepos') }}</div>
            <div v-else-if="!sync.giteeRepos.length" class="ghs-help">
              {{ t('githubSync.noReposFound') }}
              <button class="ghs-btn ghs-btn--small" @click="refreshGiteeRepos">{{ t('githubSync.refreshRepos') }}</button>
            </div>
            <ul v-else class="ghs-repolist">
              <li v-for="r in sync.giteeRepos" :key="r.full_name" class="ghs-repolist__item">
                <div class="ghs-repolist__meta">
                  <span class="ghs-repolist__name">{{ r.full_name }}</span>
                  <span v-if="r.private" class="ghs-repolist__pill">{{ t('githubSync.privateBadge') }}</span>
                </div>
                <button
                  class="ghs-btn ghs-btn--small"
                  :disabled="linking"
                  @click="linkGiteeRepo(r.clone_url)"
                >
                  {{ t('githubSync.linkBtn') }}
                </button>
              </li>
            </ul>

            <div class="ghs-subblock">
              <div class="ghs-sub-title">{{ t('githubSync.giteaCloneUrlTitle') }}</div>
              <div class="ghs-row">
                <input
                  v-model="giteeCloneUrl"
                  type="text"
                  class="ghs-input ghs-input--mono"
                  placeholder="https://gitee.com/owner/repo.git"
                />
              </div>
              <div class="ghs-row">
                <button
                  class="ghs-btn ghs-btn--primary"
                  :disabled="linking || !giteeCloneUrl.trim()"
                  @click="linkGiteeClone"
                >
                  {{ t('githubSync.linkBtn') }}
                </button>
              </div>
            </div>
          </div>

          <div class="ghs-row">
            <button class="ghs-btn ghs-btn--ghost" @click="clearGiteeToken">
              {{ t('githubSync.signOutBtn') }}
            </button>
            <button class="ghs-btn ghs-btn--ghost" @click="refreshGiteeRepos">
              {{ t('githubSync.refreshRepos') }}
            </button>
          </div>
        </div>

        <!-- Pick existing (GitHub only — repo list API is GitHub-shaped) -->
        <div v-if="providerChoice === 'github'" class="ghs-subblock">
          <div class="ghs-sub-title">{{ t('githubSync.pickExistingTitle') }}</div>
          <div v-if="sync.loading" class="ghs-help">{{ t('githubSync.loadingRepos') }}</div>
          <div v-else-if="!sync.repos.length" class="ghs-help">
            {{ t('githubSync.noReposFound') }}
            <button class="ghs-btn ghs-btn--small" @click="refreshRepos">{{ t('githubSync.refreshRepos') }}</button>
          </div>
          <ul v-else class="ghs-repolist">
            <li v-for="r in sync.repos" :key="r.full_name" class="ghs-repolist__item">
              <div class="ghs-repolist__meta">
                <span class="ghs-repolist__name">{{ r.full_name }}</span>
                <span v-if="r.private" class="ghs-repolist__pill">{{ t('githubSync.privateBadge') }}</span>
              </div>
              <button
                class="ghs-btn ghs-btn--small"
                :disabled="linking"
                @click="link(r.clone_url)"
              >
                {{ t('githubSync.linkBtn') }}
              </button>
            </li>
          </ul>
        </div>

        <div v-if="!isGiteaFamily && !isGitee" class="ghs-row">
          <button class="ghs-btn ghs-btn--ghost" @click="clearToken">
            {{ t('githubSync.signOutBtn') }}
          </button>
          <button v-if="providerChoice === 'github'" class="ghs-btn ghs-btn--ghost" @click="refreshRepos">
            {{ t('githubSync.refreshRepos') }}
          </button>
        </div>
      </template>
    </div>

    <!-- ──────────────────────────────────────────────────────────────── -->
    <!-- State 3: linked — status + actions                               -->
    <!-- ──────────────────────────────────────────────────────────────── -->
    <div v-else class="ghs-card ghs-card--linked">
      <div class="ghs-card__title">
        {{ t('githubSync.linkedTitle', { repo: linkedRepoLabel }) }}
      </div>

      <div class="ghs-status">
        <div>
          <span class="ghs-dot" :class="sync.status?.dirty ? 'ghs-dot--warn' : 'ghs-dot--ok'"></span>
          <span v-if="sync.status?.dirty">{{ t('githubSync.statusDirty') }}</span>
          <span v-else>{{ t('githubSync.statusClean') }}</span>
        </div>
        <div v-if="(sync.status?.ahead ?? 0) > 0" class="ghs-status__pill">
          ↑ {{ sync.status?.ahead }} {{ t('githubSync.ahead') }}
        </div>
        <div v-if="(sync.status?.behind ?? 0) > 0" class="ghs-status__pill">
          ↓ {{ sync.status?.behind }} {{ t('githubSync.behind') }}
        </div>
        <div v-if="sync.hasConflicts" class="ghs-status__pill ghs-status__pill--err">
          ⚠ {{ sync.status?.conflicts.length }} {{ t('githubSync.conflictsBadge') }}
        </div>
      </div>

      <div class="ghs-timestamps">
        <div>{{ t('githubSync.lastPush') }}: {{ fmtAgo(sync.status?.last_push_at ?? null) }}</div>
        <div>{{ t('githubSync.lastPull') }}: {{ fmtAgo(sync.status?.last_pull_at ?? null) }}</div>
      </div>

      <div class="ghs-row" style="margin-bottom: 8px;">
        <input
          v-model="commitMsg"
          type="text"
          class="ghs-input"
          :placeholder="t('githubSync.commitMsgPlaceholder')"
          style="flex: 1;"
        />
      </div>
      <div class="ghs-row">
        <button
          class="ghs-btn ghs-btn--primary"
          :disabled="sync.pushing || sync.pulling || sync.hasConflicts || !commitMsg.trim()"
          @click="pushNow"
        >
          {{ sync.pushing ? t('githubSync.pushing') : t('githubSync.pushNow') }}
        </button>
        <button
          class="ghs-btn"
          :disabled="sync.pushing || sync.pulling"
          @click="pullNow"
        >
          {{ sync.pulling ? t('githubSync.pulling') : t('githubSync.pullNow') }}
        </button>
      </div>

      <div
        v-if="gitProgressActive || gitProgressLogs.length > 0"
        class="ghs-progress-card"
      >
        <div class="ghs-progress-head">
          <span>
            {{
              gitProgressActive
                ? (gitProgressDirection === 'pull' ? t('githubSync.pulling') : t('githubSync.pushing'))
                : (settings.language === 'zh' ? '📋 Git 同步进度与日志' : '📋 Git Sync Progress & Log')
            }}
          </span>
          <span class="ghs-progress-pct">{{ gitProgressPercent }}%</span>
        </div>
        <div class="ghs-progress-track">
          <div
            class="ghs-progress-fill"
            :class="{ 'ghs-progress-fill--active': gitProgressActive }"
            :style="{ width: `${Math.max(2, Math.min(100, gitProgressPercent))}%` }"
          />
        </div>
        <div class="ghs-log-box">
          <div v-for="(line, i) in gitProgressLogs" :key="i" class="ghs-log-line">
            {{ line }}
          </div>
        </div>
      </div>

      <!-- v3.0 — upgrade plaintext-linked workspace to E2EE. Closed-by-default
           card; clicking expands to passphrase + confirmation form.
           This matches the user mental model: "I'm linked already, I want
           to encrypt now" — no need to unlink + relink. -->
      <div v-if="!sync.status?.encrypted && !upgradeOpen" class="ghs-upgrade-row">
        <span class="ghs-upgrade-row__icon">🔒</span>
        <div class="ghs-upgrade-row__copy">
          <strong>{{ t('githubSync.upgradeRowTitle') }}</strong>
          <p>{{ t('githubSync.upgradeRowBody') }}</p>
        </div>
        <button class="ghs-btn" @click="startE2eeUpgrade">
          {{ t('githubSync.upgradeRowBtn') }}
        </button>
      </div>

      <div v-if="!sync.status?.encrypted && upgradeOpen" class="ghs-subblock ghs-upgrade-form">
        <div class="ghs-sub-title">{{ t('githubSync.upgradeFormTitle') }}</div>
        <p class="ghs-help">{{ t('githubSync.upgradeFormBody') }}</p>
        <div class="ghs-warn">⚠ {{ t('githubSync.upgradeForcePushWarning') }}</div>
        <div class="ghs-row">
          <input
            v-model="upgradePassphrase"
            type="password"
            autocomplete="new-password"
            class="ghs-input"
            :placeholder="t('githubSync.upgradePassphrasePlaceholder')"
          />
        </div>
        <div class="ghs-row">
          <input
            v-model="upgradeConfirm"
            type="password"
            autocomplete="new-password"
            class="ghs-input"
            :placeholder="t('githubSync.upgradeConfirmPlaceholder')"
          />
        </div>
        <label class="ghs-checkbox" style="margin-top: 4px;">
          <input v-model="upgradeAcknowledged" type="checkbox" />
          {{ t('githubSync.upgradeAcknowledge') }}
        </label>
        <div class="ghs-row" style="margin-top: 4px;">
          <button class="ghs-btn ghs-btn--ghost" :disabled="upgrading" @click="cancelE2eeUpgrade">
            {{ t('githubSync.upgradeCancelBtn') }}
          </button>
          <button
            class="ghs-btn ghs-btn--primary"
            :disabled="upgrading || !upgradePassphrase || !upgradeConfirm || !upgradeAcknowledged"
            @click="commitE2eeUpgrade"
          >
            {{ upgrading ? t('githubSync.upgradeRunning') : t('githubSync.upgradeCommitBtn') }}
          </button>
        </div>
      </div>

      <!-- v2.6.3 — E2EE passphrase prompt. Only visible when this
           workspace is linked WITH encryption on. -->
      <div v-if="sync.status?.encrypted" class="ghs-subblock">
        <div class="ghs-sub-title">{{ t('githubSync.e2eeSection') }}</div>
        <p class="ghs-help">{{ t('githubSync.e2eePromptHint') }}</p>
        <div class="ghs-row">
          <input
            v-model="passphraseInput"
            type="password"
            autocomplete="new-password"
            class="ghs-input"
            :placeholder="t('githubSync.passphrasePlaceholder')"
          />
        </div>
        <div class="ghs-row">
          <button
            class="ghs-btn ghs-btn--primary"
            :disabled="passphraseSaving || !passphraseInput"
            @click="savePassphrase"
          >
            {{ passphraseSaving ? t('githubSync.passphraseSaving') : t('githubSync.passphraseSaveBtn') }}
          </button>
          <button class="ghs-btn" :disabled="decrypting" @click="decryptNow">
            {{ decrypting ? t('githubSync.decrypting') : t('githubSync.decryptBtn') }}
          </button>
        </div>
      </div>

      <details class="ghs-details" :open="showAdvanced">
        <summary @click.prevent="showAdvanced = !showAdvanced">
          {{ t('githubSync.advanced') }}
        </summary>
        <div class="ghs-advanced">
          <label class="ghs-checkbox">
            <input
              type="checkbox"
              :checked="sync.status?.auto_push ?? false"
              @change="setAutoPush(($event.target as HTMLInputElement).checked)"
            />
            {{ t('githubSync.autoPushLabel') }}
          </label>
          <p class="ghs-help">{{ t('githubSync.autoPushHint') }}</p>

          <label class="ghs-row" style="align-items: center;">
            <span class="ghs-help" style="margin-right: 8px;">{{ t('githubSync.autoPullLabel') }}:</span>
            <select
              :value="String(sync.status?.auto_pull_minutes ?? 0)"
              @change="setAutoPullMinutes(parseInt(($event.target as HTMLSelectElement).value, 10))"
              class="ghs-select"
            >
              <option value="0">{{ t('githubSync.autoPullOff') }}</option>
              <option value="5">5 {{ t('githubSync.minutes') }}</option>
              <option value="15">15 {{ t('githubSync.minutes') }}</option>
              <option value="30">30 {{ t('githubSync.minutes') }}</option>
              <option value="60">60 {{ t('githubSync.minutes') }}</option>
            </select>
          </label>
          <p class="ghs-help">{{ t('githubSync.autoPullHint') }}</p>

          <div class="ghs-row" style="margin-top: 10px;">
            <button class="ghs-btn ghs-btn--ghost" @click="unlink">
              {{ t('githubSync.unlinkBtn') }}
            </button>
            <button class="ghs-btn ghs-btn--ghost" @click="clearToken">
              {{ t('githubSync.signOutBtn') }}
            </button>
          </div>
        </div>
      </details>
    </div>

    <!-- ──────────────────────────────────────────────────────────────── -->
    <!-- #877 — Per-folder multi-target Git sync                          -->
    <!-- ──────────────────────────────────────────────────────────────── -->
    <div class="ghs-card ghs-targets-card">
      <div class="ghs-card__title">
        {{ isZhLocale ? '多目录 Git 同步（独立仓库）' : 'Per-folder Git sync (independent remotes)' }}
      </div>
      <p class="ghs-help">
        {{
          isZhLocale
            ? '把当前工作区内的多个主文件夹（例如 工作 / 个人 / 团队）分别绑定到不同的 Git 仓库；各目录独立提交、推送和拉取。绑定子目录后请勿再把工作区根目录绑定到同一批文件，避免重复同步。'
            : 'Bind multiple main folders inside the current workspace (e.g. Work / Personal / Team) to different Git remotes. Each folder commits, pushes, and pulls independently. Once you add folder targets, avoid also linking the workspace root to the same files to prevent duplicate sync.'
        }}
      </p>
      <div v-if="!workspace.currentFolder" class="ghs-help">
        {{ t('githubSync.openFolderFirst') }}
      </div>
      <template v-else>
        <div class="ghs-row">
          <input
            v-model="newTargetInput"
            type="text"
            class="ghs-input"
            :placeholder="isZhLocale ? '输入或选择工作区内的子文件夹（如 工作）' : 'Type or pick a subfolder inside the workspace (e.g. work)'"
            @keydown.enter.prevent="addGitTargetPath(newTargetInput)"
          />
          <button class="ghs-btn" type="button" @click="pickGitTargetFolder">
            {{ isZhLocale ? '选择文件夹…' : 'Choose folder…' }}
          </button>
          <button
            class="ghs-btn ghs-btn--primary"
            type="button"
            :disabled="!newTargetInput.trim()"
            @click="addGitTargetPath(newTargetInput)"
          >
            {{ isZhLocale ? '添加目录' : 'Add folder' }}
          </button>
        </div>
        <div v-if="topLevelFolders.length > 0" class="ghs-row">
          <span class="ghs-help">{{ isZhLocale ? '工作区主文件夹：' : 'Workspace folders:' }}</span>
          <button
            v-for="folderName in topLevelFolders"
            :key="folderName"
            type="button"
            class="ghs-btn ghs-btn--small"
            @click="addGitTargetPath(folderName)"
          >
            + {{ folderName }}
          </button>
        </div>
        <div v-if="settings.gitSyncTargets.length === 0" class="ghs-help">
          {{
            isZhLocale
              ? '尚未添加独立同步目录。点击上方工作区主文件夹即可快速添加。'
              : 'No independent sync folders yet. Click a workspace folder above to add it.'
          }}
        </div>

        <div v-for="target in settings.gitSyncTargets" :key="target.id" class="ghs-card ghs-target-card">
          <div class="ghs-row" style="justify-content: space-between; align-items: center;">
            <label
              class="ghs-checkbox"
              :title="isZhLocale ? '关闭后该目录不再参与自动上传/自动下载' : 'When off, this folder is excluded from auto push/pull'"
            >
              <input
                type="checkbox"
                :checked="target.enabled"
                @change="settings.toggleGitSyncTarget(target.id)"
              />
              <strong>{{ target.name }}</strong>
            </label>
            <span class="ghs-help">{{ targetRelativeLabel(target.localPath) }}</span>
          </div>

          <template v-if="gitTargetStatus(target.localPath)?.linked">
            <div class="ghs-status">
              <div>
                <span
                  class="ghs-dot"
                  :class="gitTargetStatus(target.localPath)?.dirty ? 'ghs-dot--warn' : 'ghs-dot--ok'"
                ></span>
                <span>
                  {{
                    gitTargetStatus(target.localPath)?.dirty
                      ? t('githubSync.statusDirty')
                      : t('githubSync.statusClean')
                  }}
                </span>
              </div>
              <div v-if="(gitTargetStatus(target.localPath)?.ahead ?? 0) > 0" class="ghs-status__pill">
                ↑ {{ gitTargetStatus(target.localPath)?.ahead }} {{ t('githubSync.ahead') }}
              </div>
              <div v-if="(gitTargetStatus(target.localPath)?.behind ?? 0) > 0" class="ghs-status__pill">
                ↓ {{ gitTargetStatus(target.localPath)?.behind }} {{ t('githubSync.behind') }}
              </div>
              <div
                v-if="gitTargetStatus(target.localPath)?.has_conflicts"
                class="ghs-status__pill ghs-status__pill--err"
              >
                ⚠ {{ gitTargetStatus(target.localPath)?.conflicts.length }} {{ t('githubSync.conflictsBadge') }}
              </div>
              <div v-if="gitTargetStatus(target.localPath)?.encrypted" class="ghs-status__pill">🔒 E2EE</div>
            </div>
            <div class="ghs-help" style="word-break: break-all;">
              {{ repoLabelFromUrl(gitTargetStatus(target.localPath)?.remote_url ?? '') }}
            </div>
            <div class="ghs-timestamps">
              <div>{{ t('githubSync.lastPush') }}: {{ fmtAgo(gitTargetStatus(target.localPath)?.last_push_at ?? null) }}</div>
              <div>{{ t('githubSync.lastPull') }}: {{ fmtAgo(gitTargetStatus(target.localPath)?.last_pull_at ?? null) }}</div>
            </div>
            <div class="ghs-row">
              <input
                v-model="targetDrafts[target.id].commitMsg"
                type="text"
                class="ghs-input"
                :placeholder="t('githubSync.commitMsgPlaceholder')"
                style="flex: 1;"
              />
              <button
                class="ghs-btn ghs-btn--primary"
                type="button"
                :disabled="targetDrafts[target.id].busy === 'push'"
                @click="pushGitTarget(target)"
              >
                {{ targetDrafts[target.id].busy === 'push' ? t('githubSync.pushing') : t('githubSync.pushNow') }}
              </button>
              <button
                class="ghs-btn"
                type="button"
                :disabled="targetDrafts[target.id].busy === 'pull'"
                @click="pullGitTarget(target)"
              >
                {{ targetDrafts[target.id].busy === 'pull' ? t('githubSync.pulling') : t('githubSync.pullNow') }}
              </button>
            </div>
            <div class="ghs-row">
              <label class="ghs-checkbox">
                <input
                  type="checkbox"
                  :checked="gitTargetStatus(target.localPath)?.auto_push ?? false"
                  @change="setGitTargetAutoPush(target, ($event.target as HTMLInputElement).checked)"
                />
                {{ t('githubSync.autoPushLabel') }}
              </label>
              <select
                class="ghs-select"
                :value="String(gitTargetStatus(target.localPath)?.auto_pull_minutes ?? 0)"
                :title="t('githubSync.autoPullLabel')"
                @change="setGitTargetAutoPull(target, parseInt(($event.target as HTMLSelectElement).value, 10))"
              >
                <option value="0">{{ t('githubSync.autoPullOff') }}</option>
                <option value="5">5 {{ t('githubSync.minutes') }}</option>
                <option value="15">15 {{ t('githubSync.minutes') }}</option>
                <option value="30">30 {{ t('githubSync.minutes') }}</option>
                <option value="60">60 {{ t('githubSync.minutes') }}</option>
              </select>
              <button
                class="ghs-btn ghs-btn--ghost"
                type="button"
                :disabled="targetDrafts[target.id].busy === 'unlink'"
                @click="unlinkGitTarget(target)"
              >
                {{ t('githubSync.unlinkBtn') }}
              </button>
              <button class="ghs-btn ghs-btn--ghost" type="button" @click="removeGitTarget(target)">
                {{ isZhLocale ? '移除' : 'Remove' }}
              </button>
            </div>
          </template>

          <template v-else>
            <div class="ghs-row">
              <select v-model="targetDrafts[target.id].provider" class="ghs-select">
                <option value="github">GitHub</option>
                <option value="gitee">{{ isZhLocale ? 'Gitee（码云）' : 'Gitee' }}</option>
                <option value="gitlab">GitLab</option>
                <option value="codeberg">Codeberg</option>
                <option value="gitea">Gitea / Forgejo</option>
                <option value="custom">{{ t('githubSync.customProvider') }}</option>
              </select>
              <input
                v-model="targetDrafts[target.id].remoteUrl"
                type="text"
                class="ghs-input ghs-input--mono"
                placeholder="https://github.com/owner/repo.git"
                style="min-width: 200px;"
              />
            </div>
            <div class="ghs-row">
              <label class="ghs-checkbox">
                <input v-model="targetDrafts[target.id].encrypted" type="checkbox" />
                {{ t('githubSync.enableE2ee') }}
              </label>
              <button
                class="ghs-btn ghs-btn--primary"
                type="button"
                :disabled="targetDrafts[target.id].busy === 'link' || !targetDrafts[target.id].remoteUrl.trim()"
                @click="linkGitTarget(target)"
              >
                {{
                  targetDrafts[target.id].busy === 'link'
                    ? (isZhLocale ? '绑定中…' : 'Linking…')
                    : (isZhLocale ? '绑定仓库' : 'Link remote')
                }}
              </button>
              <button class="ghs-btn ghs-btn--ghost" type="button" @click="removeGitTarget(target)">
                {{ isZhLocale ? '移除' : 'Remove' }}
              </button>
            </div>
            <p class="ghs-help">
              {{
                isZhLocale
                  ? '未绑定：请填写该目录对应的 Git 仓库克隆地址（凭据沿用上方已保存的 GitHub / Gitee / Gitea 令牌）。'
                  : "Not linked yet: enter the clone URL for this folder's Git repo (credentials reuse the GitHub / Gitee / Gitea tokens saved above)."
              }}
            </p>
          </template>
        </div>
      </template>
    </div>

    <p v-if="sync.lastError" class="ghs-error">{{ sync.lastError }}</p>
  </section>
</template>

<style scoped>
.ghs {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ghs__heading {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin: 18px 0 0;
}
.ghs__intro {
  font-size: 11px;
  color: var(--text-faint);
  margin: 0 0 4px;
  line-height: 1.5;
}
.ghs-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ghs-card--linked {
  border-color: var(--accent);
}
.ghs-targets-card {
  margin-top: 4px;
}
.ghs-target-card {
  background: var(--bg-sidebar, var(--bg-elev, var(--bg)));
}
.ghs-card__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.ghs-sub-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  margin: 8px 0 4px;
}
.ghs-subblock {
  border-top: 1px dashed var(--border);
  padding-top: 8px;
}
.ghs-help {
  font-size: 11px;
  color: var(--text-faint);
  margin: 0;
  line-height: 1.5;
}
.ghs-fineprint {
  font-size: 10px;
  color: var(--text-faint);
  margin: 0;
  line-height: 1.5;
}
.ghs-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.ghs-input {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 4px;
  font: inherit;
  font-size: 12px;
}
.ghs-input--mono {
  font-family: 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace;
  font-size: 11px;
}
.ghs-select {
  padding: 4px 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 4px;
  font: inherit;
  font-size: 12px;
}
.ghs-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
  cursor: pointer;
}
.ghs-btn {
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text);
  padding: 5px 10px;
  font-size: 11px;
  border-radius: 4px;
  cursor: pointer;
  font: inherit;
}
.ghs-btn:hover:not(:disabled) {
  background: var(--bg-active, var(--bg-elev));
}
.ghs-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ghs-btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text, #000);
}
.ghs-btn--primary:hover:not(:disabled) {
  filter: brightness(1.05);
}
.ghs-btn--ghost {
  background: transparent;
  color: var(--text-muted);
}
.ghs-btn--small {
  padding: 3px 8px;
  font-size: 10px;
}
.ghs-status {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  color: var(--text-muted);
}
.ghs-status > div {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ghs-status__pill {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 10px;
  font-size: 11px;
  color: var(--text-muted);
}
.ghs-status__pill--err {
  border-color: #d12;
  color: #d12;
}
.ghs-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}
.ghs-dot--ok {
  background: #22c55e;
}
.ghs-dot--warn {
  background: #f59e0b;
}
.ghs-timestamps {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: var(--text-faint);
}
.ghs-details {
  margin-top: 4px;
}
.ghs-details summary {
  font-size: 11px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
}
.ghs-details summary:hover {
  color: var(--text);
}
.ghs-advanced {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
}
.ghs-repolist {
  list-style: none;
  padding: 0;
  margin: 0;
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.ghs-repolist__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
}
.ghs-repolist__item:last-child {
  border-bottom: none;
}
.ghs-repolist__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ghs-repolist__name {
  color: var(--text);
  font-family: 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace;
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ghs-repolist__pill {
  font-size: 9px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.ghs-error {
  font-size: 10px;
  color: #d12;
  margin: 0;
  word-break: break-all;
}
.ghs-upgrade-row {
  display: flex;
  gap: 10px;
  align-items: center;
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 25%, transparent);
  border-radius: 6px;
  padding: 10px 12px;
  margin-top: 10px;
}
.ghs-upgrade-row__icon {
  font-size: 18px;
  line-height: 1;
}
.ghs-upgrade-row__copy {
  flex: 1;
  min-width: 0;
}
.ghs-upgrade-row__copy strong {
  display: block;
  font-size: 12px;
  color: var(--text);
  margin-bottom: 2px;
}
.ghs-upgrade-row__copy p {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
}
.ghs-upgrade-form {
  border-top: 1px dashed var(--border);
  padding-top: 10px;
  margin-top: 10px;
}
.ghs-warn {
  font-size: 11px;
  color: #b45309;
  background: rgba(245, 158, 11, 0.1);
  border-left: 3px solid #f59e0b;
  padding: 8px 10px;
  border-radius: 4px;
  line-height: 1.5;
  margin: 4px 0;
}
.ghs-keychain-hint {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 25%, transparent);
  border-radius: 6px;
  padding: 10px 12px;
  margin: 0 0 10px;
}
.ghs-keychain-hint__icon {
  font-size: 18px;
  line-height: 1;
}
.ghs-keychain-hint strong {
  display: block;
  font-size: 12px;
  color: var(--text);
  margin-bottom: 4px;
}
.ghs-keychain-hint p {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.6;
}
/* Token-expired warning banner — uses the danger hue, not the accent. */
.ghs-authwarn {
  display: flex;
  gap: 10px;
  align-items: center;
  background: color-mix(in srgb, var(--danger, #e5484d) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 35%, transparent);
  border-radius: 6px;
  padding: 10px 12px;
  margin: 0 0 12px;
}
.ghs-authwarn__icon {
  font-size: 18px;
  line-height: 1;
}
.ghs-authwarn__body {
  flex: 1;
}
.ghs-authwarn__body strong {
  display: block;
  font-size: 12px;
  color: var(--text);
  margin-bottom: 4px;
}
.ghs-authwarn__body p {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.6;
}
.ghs-progress-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated, rgba(127, 127, 127, 0.06));
}
.ghs-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text);
}
.ghs-progress-pct {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-muted);
}
.ghs-progress-track {
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.18);
  overflow: hidden;
}
.ghs-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #3b82f6);
  transition: width 0.2s ease;
}
.ghs-progress-fill--active {
  background: linear-gradient(
    90deg,
    var(--accent, #3b82f6) 0%,
    rgba(96, 165, 250, 0.95) 50%,
    var(--accent, #3b82f6) 100%
  );
  background-size: 200% 100%;
  animation: ghs-shimmer 1.5s linear infinite;
}
@keyframes ghs-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}
.ghs-log-box {
  max-height: 110px;
  overflow-y: auto;
  padding: 6px 8px;
  border-radius: 4px;
  background: var(--bg-primary, rgba(0, 0, 0, 0.12));
  border: 1px solid var(--border);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-muted);
}
.ghs-log-line {
  word-break: break-all;
}
</style>
