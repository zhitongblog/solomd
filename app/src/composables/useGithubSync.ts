/**
 * v2.6 — auto-push + auto-pull glue.
 *
 * Runs alongside `useAutoCommit`:
 *   - On `solomd:saved` (after AutoGit has committed), if the workspace is
 *     linked AND `auto_push` is on, push to GitHub.
 *   - On a fixed interval (`auto_pull_minutes`), pull.
 *
 * Both push and pull surface toasts. `quiet` is intentionally not an
 * option here — silent failures were the v2.2 footgun and we don't repeat
 * the mistake in v2.6.
 */
import { watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { confirm as tauriConfirm } from '@tauri-apps/plugin-dialog';
import {
  useGithubSyncStore,
  isGithubAuthError,
  classifyPushError,
  syncFolderKey,
} from '../stores/githubSync';
import { useWorkspaceStore } from '../stores/workspace';
import {
  useSettingsStore,
  resolveSyncTargetFolder,
  resolveGitSyncTargetFolder,
} from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';
import { hasGitBackend } from '../lib/platform';
import { requestSyncConflictGuard } from '../lib/conflict-warning';
import {
  classifySyncAuthIssue,
  clearSyncAuthIssue,
  hasPromptedSyncAuthIssue,
  markSyncAuthIssuePrompted,
  openSyncSettingsForIssue,
  reportSyncAuthIssue,
  type SyncIssueChannel,
} from '../lib/sync-auth-guide';

export function useGithubSync() {
  const sync = useGithubSyncStore();
  const workspace = useWorkspaceStore();
  const settings = useSettingsStore();
  const tabs = useTabsStore();
  const toasts = useToastsStore();
  const { t } = useI18n();

  /**
   * Turn a sync failure into a toast. Classifies error type for actionable
   * messages instead of raw API text.
   */
  function reportSyncError(e: unknown, fallbackKey: string): void {
    if (isGithubAuthError(e)) {
      const wasInvalid = sync.tokenInvalid || sync.giteeTokenInvalid;
      if (sync.status?.provider === 'gitee') {
        sync.giteeTokenInvalid = true;
      } else {
        sync.tokenInvalid = true;
      }
      const expKey = sync.status?.provider === 'gitea' ? 'githubSync.giteaTokenExpired' : 'githubSync.tokenExpired';
      if (!wasInvalid) toasts.error(t(expKey), 6000);
      return;
    }
    const pushType = classifyPushError(e);
    if (pushType === 'protected-branch') {
      toasts.warning(t('githubSync.pushBlockedByBranchProtection'), 6000);
      return;
    }
    if (pushType === 'non-fast-forward') {
      toasts.warning(t('githubSync.pushRejectedPullFirst'), 6000);
      return;
    }
    toasts.error(`${t(fallbackKey)}: ${e}`);
  }

  let listening = false;
  let pulling = false;
  let pulltimer: ReturnType<typeof setInterval> | null = null;
  // Debounce auto-push so a flurry of saves coalesces into one push.
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  // #810 — Surface an explicit confirmation toast when a conflict-resolution push uploads changes.
  let pendingConflictUploadNotify = false;
  // #834 — Track why the next auto-push was queued so sync logs record exact trigger causes.
  let pendingPushTriggerReason = '自动同步上传';
  // #835 — Prevent overlapping guided re-auth dialogs across simultaneous push/pull triggers.
  let authGuideDialogActive = false;
  // #877 — Pending pushes for registered per-folder Git targets and their cloud folder.
  let pendingPushCloudFolder: string | null = null;
  let pendingLegacyPush: { folder: string; sourcePath?: string; triggerReason: string } | null = null;
  const pendingGitTargets = new Set<string>();
  const pullingTargets = new Set<string>();
  let targetPullTimer: ReturnType<typeof setInterval> | null = null;
  const lastTargetPullAt: Record<string, number> = {};

  async function handleSyncAuthIssue(
    channel: SyncIssueChannel,
    err: unknown,
    provider?: string,
  ): Promise<boolean> {
    const issue = classifySyncAuthIssue(channel, err, provider);
    if (!issue) return false;
    reportSyncAuthIssue(issue);
    if (authGuideDialogActive || hasPromptedSyncAuthIssue(issue.key)) {
      return true;
    }
    markSyncAuthIssuePrompted(issue.key);
    authGuideDialogActive = true;
    try {
      const isZh = settings.language === 'zh';
      const title = isZh ? issue.titleZh : issue.titleEn;
      const body = isZh ? issue.detailZh : issue.detailEn;
      const okLabel = isZh ? issue.actionLabelZh : issue.actionLabelEn;
      const cancelLabel = isZh ? '稍后处理' : 'Later';
      const goFix = await tauriConfirm(body, {
        title,
        kind: 'warning',
        okLabel,
        cancelLabel,
      }).catch(() => window.confirm(`${title}\n\n${body}`));
      if (goFix) {
        openSyncSettingsForIssue(issue);
      }
    } finally {
      authGuideDialogActive = false;
    }
    return true;
  }

  function formatMutationTriggerReason(source?: string): string {
    switch (source) {
      case 'conflict-resolved':
        return '冲突合并触发自动上传';
      case 'rename-file':
        return '文件改名触发自动上传';
      case 'rename-dir':
        return '文件夹改名触发自动上传';
      case 'move-file':
        return '文件移动触发自动上传';
      case 'move-dir':
        return '文件夹移动触发自动上传';
      case 'move-batch':
        return '批量移动触发自动上传';
      case 'delete-file':
        return '删除文件触发自动上传';
      case 'delete-dir':
        return '删除文件夹触发自动上传';
      case 'delete-batch':
        return '批量删除触发自动上传';
      case 'tree-sort':
        return '目录排序变更触发自动上传';
      case 'file-create':
        return '新建文件触发自动上传';
      case 'clean-unused-assets':
        return '清理未引用资源触发自动上传';
      default:
        return '工作区变动触发自动上传';
    }
  }

  async function refreshIfLinked(folder: string | null): Promise<void> {
    if (!folder) return;
    await sync.refreshStatus(folder);
  }

  /** Return the provider-specific i18n key for a toast message. */
  function syncToast(key: string, provider?: string): string {
    const gitea: Record<string, string> = {
      pushedToast: 'giteaPushedToast',
      pulledToast: 'giteaPulledToast',
    };
    const actual = provider === 'gitea' ? (gitea[key] ?? key) : key;
    return `githubSync.${actual}`;
  }

  /** #877 — Push one registered per-folder Git target if linked and auto_push is on. */
  async function pushGitTargetIfWanted(
    targetFolder: string,
    opts?: { forceAllConfigured?: boolean; triggerReason?: string },
  ): Promise<void> {
    if (!hasGitBackend()) return;
    const forceAll = Boolean(opts?.forceAllConfigured);
    const status = await sync.refreshTargetStatus(targetFolder);
    if (!status?.linked) return;
    if (!forceAll && !status.auto_push) return;
    try {
      await sync.pushTarget(targetFolder);
      toasts.success(t(syncToast('pushedToast', status.provider)));
    } catch (e) {
      reportSyncError(e, 'githubSync.pushFailed');
    }
  }

  /** #877 — Pull one registered per-folder Git target, skipping dirty trees. */
  async function pullGitTargetIfWanted(targetFolder: string): Promise<boolean> {
    if (!hasGitBackend()) return false;
    if (pullingTargets.has(targetFolder)) return false;
    const status = await sync.refreshTargetStatus(targetFolder);
    if (!status?.linked || status.dirty) return false;
    pullingTargets.add(targetFolder);
    try {
      const r = await sync.pullTarget(targetFolder);
      if (r.kind === 'fast_forward' || r.kind === 'merged') {
        toasts.success(t(syncToast('pulledToast', status.provider)));
        return true;
      }
      if (r.kind === 'conflicts') {
        toasts.warning(t('githubSync.pullConflicts', { n: String(r.conflicts.length) }));
      }
      return false;
    } catch (e) {
      reportSyncError(e, 'githubSync.pullFailed');
      return false;
    } finally {
      pullingTargets.delete(targetFolder);
    }
  }

  /** #877 — Pull all enabled registered Git targets. `respectInterval` limits
   *  timer ticks to targets whose auto_pull_minutes has elapsed. */
  async function pullGitTargetsIfWanted(opts?: { respectInterval?: boolean }): Promise<boolean> {
    if (!hasGitBackend()) return false;
    let pulledAny = false;
    const currentKey = workspace.currentFolder ? syncFolderKey(workspace.currentFolder) : '';
    const targets = settings.gitSyncTargets.filter((t) => t.enabled && t.localPath?.trim());
    for (const target of targets) {
      const key = syncFolderKey(target.localPath);
      if (currentKey && key === currentKey) continue;
      if (opts?.respectInterval) {
        const st = sync.targetStatuses[key];
        const minutes = st?.auto_pull_minutes ?? 0;
        if (!st?.linked || minutes <= 0) continue;
        const last = lastTargetPullAt[key] ?? 0;
        if (Date.now() - last < minutes * 60_000) continue;
      }
      lastTargetPullAt[key] = Date.now();
      if (await pullGitTargetIfWanted(target.localPath)) pulledAny = true;
    }
    return pulledAny;
  }

  async function refreshRegisteredTargetStatuses(): Promise<void> {
    if (!hasGitBackend()) return;
    const targets = settings.gitSyncTargets.filter((t) => t.enabled && t.localPath?.trim());
    await Promise.all(targets.map((t) => sync.refreshTargetStatus(t.localPath)));
  }

  let pushConflictPromptActive = false;

  /**
   * #728 — When multi-device overwrite protection blocks a push, surface a
   * blocking confirmation dialog so the user cannot miss it and can pull
   * immediately to merge conflicts.
   */
  async function handlePushConflictError(
    label: string,
    err: unknown,
    channel?: SyncIssueChannel,
    provider?: string,
  ): Promise<void> {
    const msg = String((err as Error)?.message ?? err);
    if (!msg.includes('检测到多端并发修改') && !/concurrent modification/i.test(msg)) {
      if (channel && (await handleSyncAuthIssue(channel, err, provider))) {
        return;
      }
      toasts.warning(`${label}: ${msg}`);
      return;
    }
    if (pushConflictPromptActive) return;
    pushConflictPromptActive = true;
    try {
      const isZh = settings.language === 'zh';
      const question = isZh
        ? '是否立即从云端同步下载并处理冲突？'
        : 'Pull from cloud now to merge conflicts?';
      const guarded = await requestSyncConflictGuard({
        title: isZh ? '同步冲突保护' : 'Sync Conflict Protection',
        rawMessage: msg,
        question,
        okLabel: isZh ? '立即同步下载' : 'Pull Now',
        cancelLabel: isZh ? '稍后处理' : 'Later',
        isZh,
      });
      const promptMsg = `${msg}\n\n${question}`;
      const ok =
        guarded !== null
          ? guarded
          : await tauriConfirm(promptMsg, {
              title: isZh ? '同步冲突保护' : 'Sync Conflict Protection',
              kind: 'warning',
              okLabel: isZh ? '立即同步下载' : 'Pull Now',
              cancelLabel: isZh ? '稍后处理' : 'Later',
            }).catch(() => window.confirm(promptMsg));
      if (ok) {
        await pullAllEnabledSyncs('推送冲突保护确认后立即同步下载');
      }
    } finally {
      pushConflictPromptActive = false;
    }
  }

  /** #729 — Immediately open the Conflict & Snapshot Manager if a pull surfaced conflicts. */
  function openConflictModalIfDetected(message?: string): void {
    if (message && /(?:冲突|conflict)/i.test(message)) {
      window.dispatchEvent(new CustomEvent('solomd:open-sync-conflicts'));
    }
  }

  async function pushIfWanted(
    targetFolderOverride?: string | null,
    opts?: {
      forceAllConfigured?: boolean;
      notifyOnUpload?: boolean;
      triggerReason?: string;
      /** #877 — Path that triggered this push, used to route to a registered folder target. */
      sourcePath?: string;
      /** #877 — Explicit registered Git target folders to push (replaces legacy root Git). */
      gitTargets?: string[];
      /** #877 — Cloud-only pass: skip Git pushes entirely. */
      skipGit?: boolean;
    },
  ): Promise<void> {
    const folder =
      targetFolderOverride ??
      resolveSyncTargetFolder(
        tabs.activeTab?.filePath,
        workspace.currentFolder,
        settings.syncVaults,
        settings.syncOnlyRegisteredVaults,
      );
    const forceAll = Boolean(opts?.forceAllConfigured);
    const notifyOnUpload = Boolean(opts?.notifyOnUpload) || pendingConflictUploadNotify;
    const triggerReason = opts?.triggerReason || pendingPushTriggerReason || '自动同步上传';
    pendingConflictUploadNotify = false;
    pendingPushTriggerReason = '自动同步上传';
    if (!folder) return;

    let postPushPullNeeded = false;
    let totalCloudUploaded = 0;
    let hadPushError = false;
    let ranAnyCloudBackend = false;
    const canAutoPostPushPull = () => Date.now() - lastPostPushPullAt >= 5000;

    if (
      settings.webdavEnabled &&
      (forceAll || settings.webdavAutoSync) &&
      settings.webdavUrl.trim()
    ) {
      ranAnyCloudBackend = true;
      try {
        const res = await invoke<{ uploaded?: number; remote_updates_available?: number }>('webdav_push_workspace', {
          workspace: folder,
          url: settings.webdavUrl,
          username: settings.webdavUsername,
          password: settings.webdavPassword,
          remotePath: settings.webdavRemotePath || '/SoloMD',
          encrypted: settings.webdavEncrypted,
          passphrase: settings.webdavPassphrase,
          autoWorkspaceSubdir: settings.webdavAutoSubdir,
          categorizeFiles: settings.webdavCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('webdav');
        totalCloudUploaded += res?.uploaded ?? 0;
        if ((res?.remote_updates_available ?? 0) > 0 && canAutoPostPushPull()) {
          postPushPullNeeded = true;
        }
      } catch (e) {
        hadPushError = true;
        await handlePushConflictError('WebDAV', e, 'webdav');
      }
    }

    if (
      (forceAll || settings.cloudVaultAutoSync) &&
      settings.cloudVaultDir.trim() &&
      (!settings.cloudVaultEncrypted || settings.cloudVaultPassphrase.trim())
    ) {
      ranAnyCloudBackend = true;
      try {
        const res = await invoke<{ uploaded?: number; remote_updates_available?: number }>('cloud_vault_push_workspace', {
          workspace: folder,
          vaultDir: settings.cloudVaultDir,
          passphrase: settings.cloudVaultPassphrase,
          encrypted: settings.cloudVaultEncrypted,
          autoWorkspaceSubdir: settings.cloudVaultAutoSubdir,
          categorizeFiles: settings.cloudVaultCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('local_vault');
        totalCloudUploaded += res?.uploaded ?? 0;
        if ((res?.remote_updates_available ?? 0) > 0 && canAutoPostPushPull()) {
          postPushPullNeeded = true;
        }
      } catch (e) {
        hadPushError = true;
        await handlePushConflictError('Cloud Vault', e, 'local_vault');
      }
    }

    const effectiveApiToken =
      settings.cloudApiProvider === 'r2'
        ? settings.cloudR2Endpoint.trim() &&
          settings.cloudR2Bucket.trim() &&
          settings.cloudR2AccessKeyId.trim() &&
          settings.cloudR2SecretAccessKey.trim()
          ? JSON.stringify({
              endpoint: settings.cloudR2Endpoint.trim(),
              bucket: settings.cloudR2Bucket.trim(),
              access_key_id: settings.cloudR2AccessKeyId.trim(),
              secret_access_key: settings.cloudR2SecretAccessKey.trim(),
            })
          : ''
        : settings.cloudApiToken.trim();

    if (
      (forceAll || settings.cloudApiAutoSync) &&
      effectiveApiToken &&
      ((settings.cloudApiSyncMode === 'folder' && !settings.cloudApiEncrypted) ||
        settings.cloudApiPassphrase.trim())
    ) {
      ranAnyCloudBackend = true;
      try {
        const res = await invoke<{ uploaded?: number; remote_updates_available?: number }>('cloud_api_push_workspace', {
          workspace: folder,
          provider: settings.cloudApiProvider,
          accessToken: effectiveApiToken,
          remotePath: settings.cloudApiRemotePath || '/SoloMD',
          passphrase: settings.cloudApiPassphrase,
          syncMode: settings.cloudApiSyncMode,
          encrypted: settings.cloudApiEncrypted,
          autoWorkspaceSubdir: settings.cloudApiAutoSubdir,
          categorizeFiles: settings.cloudApiCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('cloud_api');
        totalCloudUploaded += res?.uploaded ?? 0;
        if ((res?.remote_updates_available ?? 0) > 0 && canAutoPostPushPull()) {
          postPushPullNeeded = true;
        }
      } catch (e) {
        hadPushError = true;
        await handlePushConflictError('Cloud API', e, 'cloud_api', settings.cloudApiProvider);
      }
    }

    // #916 — Notify FileTree whenever any cloud push ran (even if one backend
    // errored, because `snapshot_workspace_tree_order_for_push` already updated
    // `.solomd/order.json` on disk). Only notify snapshot panels when files uploaded.
    if (ranAnyCloudBackend) {
      window.dispatchEvent(new CustomEvent('solomd:tree-order-synced', { detail: { workspace: folder } }));
      if (!hadPushError && totalCloudUploaded > 0) {
        window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
      }
    }

    // #810 — Give explicit confirmation when a conflict-resolution or manual modal push finishes.
    if (notifyOnUpload && !hadPushError) {
      const isZh = settings.language?.startsWith('zh');
      if (totalCloudUploaded > 0) {
        toasts.success(
          isZh
            ? `已将修复后的工作副本同步上传到云端（更新 ${totalCloudUploaded} 个文件）`
            : `Uploaded resolved working copy to cloud (${totalCloudUploaded} file(s))`,
        );
      } else if (forceAll && ranAnyCloudBackend) {
        toasts.info(isZh ? '云端已是最新，无需上传' : 'Cloud is already up to date');
      }
    }

    // #777 — After a clean push succeeds, if the cloud manifest reported newer
    // or added/removed files from other devices, run a follow-up pull right away
    // to shrink the multi-device inconsistency window.
    if (postPushPullNeeded) {
      lastPostPushPullAt = Date.now();
      await pullAllEnabledSyncs('同步上传后检测变更自动下载');
    }

    if (opts?.skipGit || !hasGitBackend()) return;

    // #877 — Explicit per-folder targets queued from save/mutation events.
    if (opts?.gitTargets) {
      for (const targetFolder of opts.gitTargets) {
        await pushGitTargetIfWanted(targetFolder, {
          forceAllConfigured: forceAll,
          triggerReason,
        });
      }
      return;
    }

    // #877 — Route files inside a registered main folder to that folder's Git
    // remote instead of falling through to the legacy workspace-root sync.
    const sourcePath = opts?.sourcePath ?? tabs.activeTab?.filePath ?? tabs.activeTab?.textpackPath ?? folder;
    const registeredTarget = resolveGitSyncTargetFolder(sourcePath, settings.gitSyncTargets);
    if (registeredTarget) {
      await pushGitTargetIfWanted(registeredTarget, {
        forceAllConfigured: forceAll,
        triggerReason,
      });
      return;
    }

    if (!sync.status?.linked) return;
    if (!forceAll && !sync.status?.auto_push) return;
    try {
      await sync.push(folder);
      toasts.success(t(syncToast('pushedToast')));
    } catch (e) {
      reportSyncError(e, 'githubSync.pushFailed');
    }
  }

  function hasAnyAutoCloudSyncConfigured(): boolean {
    if (settings.webdavEnabled && settings.webdavAutoSync && settings.webdavUrl.trim()) {
      return true;
    }
    if (
      settings.cloudVaultAutoSync &&
      settings.cloudVaultDir.trim() &&
      (!settings.cloudVaultEncrypted || settings.cloudVaultPassphrase.trim())
    ) {
      return true;
    }
    const r2Ready =
      settings.cloudR2Endpoint.trim() &&
      settings.cloudR2Bucket.trim() &&
      settings.cloudR2AccessKeyId.trim() &&
      settings.cloudR2SecretAccessKey.trim();
    const hasApiCred =
      settings.cloudApiProvider === 'r2' ? Boolean(r2Ready) : Boolean(settings.cloudApiToken.trim());
    if (
      settings.cloudApiAutoSync &&
      hasApiCred &&
      ((settings.cloudApiSyncMode === 'folder' && !settings.cloudApiEncrypted) ||
        settings.cloudApiPassphrase.trim())
    ) {
      return true;
    }
    return false;
  }

  /** #877 — Queue per-folder target pushes (plus at most one cloud/legacy pass)
   *  on a shared debounce timer so rapid saves coalesce without dropping a target. */
  function schedulePush(
    folder: string | null,
    sourcePath: string | undefined,
    triggerReason: string,
    delayMs: number,
  ): void {
    const registeredTarget = resolveGitSyncTargetFolder(sourcePath, settings.gitSyncTargets);
    if (registeredTarget) {
      pendingGitTargets.add(registeredTarget);
    } else if (folder) {
      pendingLegacyPush = { folder, sourcePath, triggerReason };
    }
    if (folder) pendingPushCloudFolder = folder;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      const cloudFolder = pendingPushCloudFolder;
      const targets = [...pendingGitTargets];
      const legacy = pendingLegacyPush;
      const reason = pendingPushTriggerReason || triggerReason;
      pendingPushCloudFolder = null;
      pendingLegacyPush = null;
      pendingGitTargets.clear();
      pendingPushTriggerReason = '自动同步上传';
      if (targets.length > 0) {
        if (cloudFolder && hasAnyAutoCloudSyncConfigured() && !legacy) {
          void pushIfWanted(cloudFolder, { triggerReason: reason, skipGit: true });
        }
        for (const targetFolder of targets) {
          void pushGitTargetIfWanted(targetFolder, { triggerReason: reason });
        }
      }
      if (legacy) {
        void pushIfWanted(legacy.folder, {
          triggerReason: legacy.triggerReason || reason,
          sourcePath: legacy.sourcePath,
        });
      } else if (targets.length === 0 && cloudFolder) {
        void pushIfWanted(cloudFolder, { triggerReason: reason, skipGit: true });
      }
    }, delayMs);
  }

  function onSaved(e?: Event): void {
    const detail = (e as CustomEvent<{ filePath?: string; path?: string }> | undefined)?.detail;
    const savedFile =
      detail?.filePath || detail?.path || tabs.activeTab?.textpackPath || tabs.activeTab?.filePath;
    const folder = resolveSyncTargetFolder(
      savedFile,
      workspace.currentFolder,
      settings.syncVaults,
      settings.syncOnlyRegisteredVaults,
    );
    const registeredTarget = resolveGitSyncTargetFolder(savedFile, settings.gitSyncTargets);
    if (!folder && !registeredTarget) return;
    if (folder && savedFile && settings.autoSnapshotOnSave) {
      void invoke('sync_save_file_snapshot', {
        workspace: folder,
        filePath: savedFile,
        label: settings.language === 'zh' ? '自动保存快照' : 'Auto-save snapshot',
        maxVersions: settings.syncMaxVersions,
      }).then(() => {
        window.dispatchEvent(new CustomEvent('solomd:snapshot-saved'));
      }).catch(() => {});
    }
    pendingPushTriggerReason = '文件保存触发自动上传';
    if (folder && hasAnyAutoCloudSyncConfigured()) {
      void invoke('sync_mark_pending_push', {
        workspace: folder,
        reason: pendingPushTriggerReason,
      }).catch(() => {});
    }
    // 5s debounce: AutoGit has just committed; give the user a moment in
    // case they ⌘S three more times before going to lunch.
    schedulePush(folder ?? registeredTarget, savedFile, pendingPushTriggerReason, 5000);
  }

  /**
   * #775 / #810 — File/folder move, rename, delete, or conflict resolution triggers
   * a fast cloud sync push so other devices learn about structural changes and
   * repaired working copies quickly instead of pulling stale versions.
   */
  function onWorkspaceMutated(e?: Event): void {
    const detail = (
      e as CustomEvent<{ path?: string; workspace?: string; source?: string }> | undefined
    )?.detail;
    const mutatedPath = detail?.path;
    const isConflictResolved = detail?.source === 'conflict-resolved';
    const pathForRouting = mutatedPath || tabs.activeTab?.textpackPath || tabs.activeTab?.filePath;
    const folder = resolveSyncTargetFolder(
      pathForRouting,
      detail?.workspace || workspace.currentFolder,
      settings.syncVaults,
      settings.syncOnlyRegisteredVaults,
    );
    const registeredTarget = resolveGitSyncTargetFolder(pathForRouting, settings.gitSyncTargets);
    if (!folder && !registeredTarget) return;
    if (isConflictResolved) {
      pendingConflictUploadNotify = true;
    }
    pendingPushTriggerReason = formatMutationTriggerReason(detail?.source);
    if (folder && hasAnyAutoCloudSyncConfigured()) {
      void invoke('sync_mark_pending_push', {
        workspace: folder,
        reason: pendingPushTriggerReason,
      }).catch(() => {});
    }
    schedulePush(
      folder ?? registeredTarget,
      pathForRouting,
      pendingPushTriggerReason,
      isConflictResolved ? 1000 : 1500,
    );
  }

  async function pullCurrentWorkspaceIfWanted(): Promise<boolean> {
    if (pulling) return false;
    const folder = workspace.currentFolder;
    if (!folder) return false;
    if (!sync.status?.linked) return false;
    if (sync.status.dirty) {
      // Pulling onto a dirty tree would let libgit2 cancel the merge — and
      // would also confuse the user about which version is theirs. Wait
      // until AutoGit catches up.
      return false;
    }
    pulling = true;
    try {
      const r = await sync.pull(folder);
      if (r.kind === 'fast_forward' || r.kind === 'merged') {
        toasts.success(t(syncToast('pulledToast')));
        return true;
      } else if (r.kind === 'conflicts') {
        toasts.warning(t('githubSync.pullConflicts', { n: String(r.conflicts.length) }));
        // The conflict panel surfaces in the History panel when
        // `sync.status.has_conflicts` is true.
      }
    } catch (e) {
      reportSyncError(e, 'githubSync.pullFailed');
    } finally {
      pulling = false;
    }
    return false;
  }

  async function pullIfWanted(): Promise<boolean> {
    let pulledAny = false;
    if (await pullCurrentWorkspaceIfWanted()) pulledAny = true;
    if (await pullGitTargetsIfWanted()) pulledAny = true;
    if (pulledAny) {
      // Notify the rest of the app that files changed under us so the
      // workspace index, file tree, and active editor reload from disk.
      window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
    }
    return pulledAny;
  }

  function rescheduleTimer(): void {
    if (pulltimer) {
      clearInterval(pulltimer);
      pulltimer = null;
    }
    const minutes = sync.status?.auto_pull_minutes ?? 0;
    if (!sync.status?.linked || minutes <= 0) return;
    pulltimer = setInterval(() => {
      void (async () => {
        if (await pullCurrentWorkspaceIfWanted()) {
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
        }
      })();
    }, minutes * 60_000);
  }

  /** #877 — Periodic auto-pull for registered per-folder Git targets. */
  function rescheduleTargetTimer(): void {
    if (targetPullTimer) {
      clearInterval(targetPullTimer);
      targetPullTimer = null;
    }
    const intervals = settings.gitSyncTargets
      .filter((t) => t.enabled && t.localPath?.trim())
      .map((t) => sync.targetStatuses[syncFolderKey(t.localPath)]?.auto_pull_minutes ?? 0)
      .filter((m) => m > 0);
    if (intervals.length === 0) return;
    const minutes = Math.min(...intervals);
    targetPullTimer = setInterval(() => {
      void (async () => {
        if (await pullGitTargetsIfWanted({ respectInterval: true })) {
          window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
        }
      })();
    }, minutes * 60_000);
  }

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let startupPullTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastHeartbeatAt = Date.now();
  let lastPostPushPullAt = 0;
  let lastHiddenAt: number | null = null;
  let startupPullDone = false;

  /**
   * #673 / #701 — Pull all enabled sync backends (Git, WebDAV, Cloud Vault, Cloud API)
   * on app startup and whenever the machine reconnects to the network so multi-device
   * edits stay in sync automatically.
   */
  let pullingAll = false;
  async function pullAllEnabledSyncs(triggerReason = '自动同步下载'): Promise<void> {
    if (pullingAll) return;
    const folder = workspace.currentFolder;
    if (!folder) return;
    pullingAll = true;
    try {
      await pullAllEnabledSyncsInner(folder, triggerReason);
    } finally {
      pullingAll = false;
    }
  }

  async function pullAllEnabledSyncsInner(folder: string, triggerReason: string): Promise<void> {
    let pulledAny = false;

    if (hasGitBackend()) {
      if (await pullCurrentWorkspaceIfWanted()) pulledAny = true;
      if (await pullGitTargetsIfWanted()) pulledAny = true;
    }

    if (settings.webdavEnabled && settings.webdavAutoSync && settings.webdavUrl.trim()) {
      try {
        const res = await invoke<{ downloaded?: number; message?: string }>('webdav_pull_workspace', {
          workspace: folder,
          url: settings.webdavUrl,
          username: settings.webdavUsername,
          password: settings.webdavPassword,
          remotePath: settings.webdavRemotePath || '/SoloMD',
          encrypted: settings.webdavEncrypted,
          passphrase: settings.webdavPassphrase,
          autoWorkspaceSubdir: settings.webdavAutoSubdir,
          categorizeFiles: settings.webdavCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('webdav');
        if ((res?.downloaded ?? 0) > 0) pulledAny = true;
        openConflictModalIfDetected(res?.message);
      } catch (e) {
        openConflictModalIfDetected(String(e));
        await handleSyncAuthIssue('webdav', e);
      }
    }

    if (
      settings.cloudVaultAutoSync &&
      settings.cloudVaultDir.trim() &&
      (!settings.cloudVaultEncrypted || settings.cloudVaultPassphrase.trim())
    ) {
      try {
        const res = await invoke<{ downloaded?: number; message?: string }>('cloud_vault_pull_workspace', {
          workspace: folder,
          vaultDir: settings.cloudVaultDir,
          passphrase: settings.cloudVaultPassphrase,
          encrypted: settings.cloudVaultEncrypted,
          autoWorkspaceSubdir: settings.cloudVaultAutoSubdir,
          categorizeFiles: settings.cloudVaultCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('local_vault');
        if ((res?.downloaded ?? 0) > 0) pulledAny = true;
        openConflictModalIfDetected(res?.message);
      } catch (e) {
        openConflictModalIfDetected(String(e));
        await handleSyncAuthIssue('local_vault', e);
      }
    }

    const effectiveApiToken =
      settings.cloudApiProvider === 'r2'
        ? settings.cloudR2Endpoint.trim() &&
          settings.cloudR2Bucket.trim() &&
          settings.cloudR2AccessKeyId.trim() &&
          settings.cloudR2SecretAccessKey.trim()
          ? JSON.stringify({
              endpoint: settings.cloudR2Endpoint.trim(),
              bucket: settings.cloudR2Bucket.trim(),
              access_key_id: settings.cloudR2AccessKeyId.trim(),
              secret_access_key: settings.cloudR2SecretAccessKey.trim(),
            })
          : ''
        : settings.cloudApiToken.trim();
    if (
      settings.cloudApiAutoSync &&
      effectiveApiToken &&
      ((settings.cloudApiSyncMode === 'folder' && !settings.cloudApiEncrypted) ||
        settings.cloudApiPassphrase.trim())
    ) {
      try {
        const res = await invoke<{ downloaded?: number; message?: string }>('cloud_api_pull_workspace', {
          workspace: folder,
          provider: settings.cloudApiProvider,
          accessToken: effectiveApiToken,
          remotePath: settings.cloudApiRemotePath || '/SoloMD',
          passphrase: settings.cloudApiPassphrase,
          syncMode: settings.cloudApiSyncMode,
          encrypted: settings.cloudApiEncrypted,
          autoWorkspaceSubdir: settings.cloudApiAutoSubdir,
          categorizeFiles: settings.cloudApiCategorizeFiles,
          maxVersions: settings.syncMaxVersions,
          triggerReason,
        });
        clearSyncAuthIssue('cloud_api');
        if ((res?.downloaded ?? 0) > 0) pulledAny = true;
        openConflictModalIfDetected(res?.message);
      } catch (e) {
        openConflictModalIfDetected(String(e));
        await handleSyncAuthIssue('cloud_api', e, settings.cloudApiProvider);
      }
    }

    if (pulledAny) {
      window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
    }
  }

  async function resumePendingPushThenPull(reason: string): Promise<void> {
    const folder = resolveSyncTargetFolder(
      undefined,
      workspace.currentFolder,
      settings.syncVaults,
      settings.syncOnlyRegisteredVaults,
    );
    if (folder) {
      const hasPending = await invoke<boolean>('sync_has_pending_push', { workspace: folder }).catch(
        () => false,
      );
      if (hasPending) {
        if (pushTimer) {
          clearTimeout(pushTimer);
          pushTimer = null;
        }
        await pushIfWanted(folder, {
          triggerReason: '网络恢复后继续未完成的同步上传',
        });
      }
    }
    await pullAllEnabledSyncs(reason);
  }

  function scheduleStartupPull(): void {
    if (startupPullDone || !workspace.currentFolder) return;
    if (startupPullTimer) clearTimeout(startupPullTimer);
    startupPullTimer = setTimeout(() => {
      startupPullTimer = null;
      if (startupPullDone || !workspace.currentFolder) return;
      startupPullDone = true;
      const settledFolder = workspace.currentFolder;
      void resumePendingPushThenPull('客户端启动自动同步下载').finally(() => {
        window.dispatchEvent(
          new CustomEvent('solomd:startup-sync-settled', {
            detail: { workspace: settledFolder },
          }),
        );
      });
    }, 2000);
  }

  function onNetworkOnline(reason = '网络恢复后自动同步下载'): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void resumePendingPushThenPull(reason);
    }, 2500);
  }

  /**
   * #711 — Windows laptops waking from lid-close sleep/hibernate often do NOT
   * fire the browser `online` event. Detect wake via both a 30s clock-jump
   * heartbeat (>60s wall-clock jump) and `visibilitychange` after >=60s hidden,
   * mapping wake directly onto the same debounced `onNetworkOnline()` pull.
   */
  function onVisibilityChange(): void {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      lastHiddenAt = Date.now();
    } else if (document.visibilityState === 'visible') {
      const now = Date.now();
      const sleptMs = lastHiddenAt ? now - lastHiddenAt : 0;
      lastHiddenAt = null;
      if (sleptMs >= 60_000 || now - lastHeartbeatAt >= 60_000) {
        lastHeartbeatAt = now;
        onNetworkOnline('休眠唤醒后自动同步下载');
      }
    }
  }

  function onTriggerSyncPull(e?: Event): void {
    const detail = (e as CustomEvent<{ reason?: string }> | undefined)?.detail;
    void pullAllEnabledSyncs(detail?.reason || '客户端触发同步下载');
  }

  function onTriggerSyncPush(e?: Event): void {
    const detail = (e as CustomEvent<{ workspace?: string; source?: string }> | undefined)?.detail;
    const target = resolveSyncTargetFolder(
      undefined,
      detail?.workspace || workspace.currentFolder,
      settings.syncVaults,
      settings.syncOnlyRegisteredVaults,
    );
    void pushIfWanted(target ?? detail?.workspace ?? workspace.currentFolder, {
      forceAllConfigured: true,
      notifyOnUpload: true,
      sourcePath: detail?.workspace || tabs.activeTab?.filePath || tabs.activeTab?.textpackPath,
      triggerReason:
        detail?.source === 'conflict-modal'
          ? '冲突修复窗口手工触发同步上传'
          : detail?.source === 'rename-guard'
            ? '改名前同步提示触发立即上传'
            : '客户端触发同步上传',
    });
  }

  const onWindowOnline = () => onNetworkOnline('网络恢复后自动同步下载');

  function start(): void {
    if (listening) return;
    listening = true;
    lastHeartbeatAt = Date.now();
    window.addEventListener('solomd:saved', onSaved as EventListener);
    window.addEventListener('solomd:workspace-mutated', onWorkspaceMutated as EventListener);
    window.addEventListener('solomd:trigger-sync-pull', onTriggerSyncPull as EventListener);
    window.addEventListener('solomd:trigger-sync-push', onTriggerSyncPush as EventListener);
    window.addEventListener('online', onWindowOnline);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (wakeHeartbeatTimer) clearInterval(wakeHeartbeatTimer);
    wakeHeartbeatTimer = setInterval(() => {
      const now = Date.now();
      const gap = now - lastHeartbeatAt;
      lastHeartbeatAt = now;
      if (gap >= 60_000) {
        onNetworkOnline('休眠唤醒后自动同步下载');
      }
    }, 30_000);

    // #701 — Run one routine pull on app startup once the workspace folder is
    // loaded, covering Git, WebDAV, Local Cloud Folder, and Cloud Drive API.
    watch(
      () => workspace.currentFolder,
      (f) => {
        if (f && !startupPullDone) scheduleStartupPull();
      },
      { immediate: true },
    );

    // #230 — no libgit2 in the Android binary, so git push/pull is desktop/iOS
    // only; WebDAV, Local Cloud Folder & Cloud Drive API auto-sync above still
    // run on all platforms.
    if (!hasGitBackend()) return;

    // Whenever workspace changes, refresh the linked status. Whenever
    // the auto-pull interval changes, reschedule the timer.
    watch(
      () => workspace.currentFolder,
      (f) => {
        void refreshIfLinked(f);
        void refreshRegisteredTargetStatuses();
      },
      { immediate: true },
    );
    watch(
      () => [sync.status?.linked, sync.status?.auto_pull_minutes],
      () => rescheduleTimer(),
      { immediate: true },
    );
    // #877 — Refresh registered per-folder Git targets whenever the target
    // list changes, and keep their auto-pull timers in sync with cached status.
    watch(
      () => settings.gitSyncTargets.map((t) => `${t.localPath}:${t.enabled ? '1' : '0'}`).join('|'),
      () => {
        void refreshRegisteredTargetStatuses();
        rescheduleTargetTimer();
      },
      { immediate: true },
    );
    watch(
      () =>
        Object.values(sync.targetStatuses)
          .map((st) => `${st?.linked ? 1 : 0}:${st?.auto_pull_minutes ?? 0}`)
          .join(','),
      () => rescheduleTargetTimer(),
      { immediate: true },
    );
  }

  function stop(): void {
    if (!listening) return;
    listening = false;
    window.removeEventListener('solomd:saved', onSaved as EventListener);
    window.removeEventListener('solomd:workspace-mutated', onWorkspaceMutated as EventListener);
    window.removeEventListener('solomd:trigger-sync-pull', onTriggerSyncPull as EventListener);
    window.removeEventListener('solomd:trigger-sync-push', onTriggerSyncPush as EventListener);
    window.removeEventListener('online', onWindowOnline);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (wakeHeartbeatTimer) {
      clearInterval(wakeHeartbeatTimer);
      wakeHeartbeatTimer = null;
    }
    if (pulltimer) {
      clearInterval(pulltimer);
      pulltimer = null;
    }
    if (targetPullTimer) {
      clearInterval(targetPullTimer);
      targetPullTimer = null;
    }
    pendingGitTargets.clear();
    pendingLegacyPush = null;
    pendingPushCloudFolder = null;
    pullingTargets.clear();
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (startupPullTimer) {
      clearTimeout(startupPullTimer);
      startupPullTimer = null;
    }
  }

  /** Command-palette entry: pull right now, regardless of timer. */
  async function pullNow(): Promise<void> {
    await pullIfWanted();
  }

  /** Command-palette entry: push right now, even if auto_push is off. */
  async function pushNow(commitMessage?: string): Promise<void> {
    const folder = workspace.currentFolder;
    if (!folder) {
      toasts.warning(t('history.noFolder'));
      return;
    }
    // #877 — If the active document lives in a registered main folder, push
    // that folder's own Git remote instead of requiring a root-level link.
    const activePath = tabs.activeTab?.textpackPath || tabs.activeTab?.filePath || folder;
    const registeredTarget = resolveGitSyncTargetFolder(activePath, settings.gitSyncTargets);
    if (hasGitBackend() && registeredTarget) {
      const status = await sync.refreshTargetStatus(registeredTarget);
      if (status?.linked) {
        try {
          await sync.pushTarget(registeredTarget, commitMessage);
          toasts.success(t(syncToast('pushedToast', status.provider)));
        } catch (e) {
          reportSyncError(e, 'githubSync.pushFailed');
        }
        return;
      }
    }
    if (!sync.status?.linked) {
      const key = sync.status?.provider === 'gitea' ? 'githubSync.giteaNotLinked' : 'githubSync.notLinked';
      toasts.warning(t(key));
      return;
    }
    try {
      await sync.push(folder, commitMessage);
      toasts.success(t(syncToast('pushedToast')));
    } catch (e) {
      reportSyncError(e, 'githubSync.pushFailed');
    }
  }

  return { start, stop, pullNow, pushNow };
}
