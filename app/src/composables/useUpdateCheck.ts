import { ref } from 'vue';
import { checkForUpdate, downloadAndInstallUpdate } from '../lib/check-update';
import { appendLocalLog } from '../lib/app-log';
import {
  clearUpgradeRestorePending,
  markUpgradeRestorePending,
} from '../lib/upgrade-restore';
import { useToastsStore } from '../stores/toasts';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useSettingsStore } from '../stores/settings';
import { useFiles } from './useFiles';
import { useI18n } from '../i18n';
import type { Tab } from '../types';

/** Shared so the Settings button and Help → Check for Updates show one state. */
const checking = ref(false);

/** Count open tabs that currently have unsaved changes (saved files or non-empty untitled drafts). */
export function countUnsavedTabs(
  tabsList: ReadonlyArray<Pick<Tab, 'id' | 'filePath' | 'content' | 'savedContent'>>,
  isDirty: (id: string) => boolean,
): number {
  return tabsList.filter((tab) =>
    tab.filePath ? isDirty(tab.id) : tab.content !== tab.savedContent,
  ).length;
}

function flushAndPersistUpgradeSession(cleanVer?: string): void {
  const tabs = useTabsStore();
  const tiles = useTilesStore();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('solomd:flush-content-sync'));
  }
  tabs.persist();
  tiles.persist();
  if (cleanVer) {
    markUpgradeRestorePending(cleanVer);
  }
}

async function startDownloadAndInstall(cleanVer: string, isZh: boolean): Promise<void> {
  const toasts = useToastsStore();
  const tabs = useTabsStore();
  const settings = useSettingsStore();
  const files = useFiles();
  const autoRelaunch = settings.autoRelaunchAfterUpdate !== false;

  // Discussion #816 — Snapshot active tabs, cursor positions, and split-pane layout
  // BEFORE downloading/invoking the installer so a fast process exit can never race.
  flushAndPersistUpgradeSession(cleanVer);
  appendLocalLog(`开始下载新版本 v${cleanVer}`);

  const initMsg = isZh
    ? `正在下载更新 v${cleanVer}…`
    : `Downloading update v${cleanVer}…`;
  const toastId = toasts.push(initMsg, 'info', 0);

  const ok = await downloadAndInstallUpdate(
    cleanVer,
    (p) => {
      const item = toasts.items.find((it) => it.id === toastId);
      if (!item) return;
      const pct = p.percent != null ? ` ${p.percent}%` : '';
      const src = p.source ? ` (${p.source})` : '';
      item.message = isZh
        ? `正在下载更新 v${cleanVer}${pct}${src}…`
        : `Downloading update v${cleanVer}${pct}${src}…`;
    },
    { autoRelaunch },
  );

  toasts.resolve(toastId);
  if (ok === 'cancelled') {
    appendLocalLog(`已取消下载新版本 v${cleanVer}`);
    clearUpgradeRestorePending();
    toasts.info(isZh ? `已取消下载 v${cleanVer} 更新` : `Cancelled downloading v${cleanVer}`, 4000);
  } else if (ok) {
    appendLocalLog(`新版本 v${cleanVer} 下载完成`);
    // Re-flush in case the user typed while the installer was downloading.
    flushAndPersistUpgradeSession(cleanVer);
    const isPortable = ok === 'portable';
    const stillDirty = countUnsavedTabs(tabs.tabs, (id) => tabs.isDirty(id));
    if (stillDirty > 0) {
      toasts.push(
        isZh
          ? `v${cleanVer} ${
              isPortable
                ? autoRelaunch
                  ? '便携版下载完成，正在原地替换并重启'
                  : '便携版下载完成，正在原地替换'
                : autoRelaunch
                  ? '下载完成，正在启动安装程序（完成后将自动重启并恢复现场）'
                  : '下载完成，正在启动安装程序'
            }（仍有 ${stillDirty} 个未保存文档）`
          : `v${cleanVer} ${
              isPortable
                ? autoRelaunch
                  ? 'portable update ready — replacing in place and restarting'
                  : 'portable update ready — replacing in place'
                : autoRelaunch
                  ? 'downloaded — launching installer (will relaunch and restore session automatically)'
                  : 'downloaded — launching installer'
            } (${stillDirty} unsaved document(s))`,
        'warning',
        0,
        () => { void files.saveAll(); },
        { actionLabel: isZh ? '保存全部文档' : 'Save All' },
      );
    } else {
      toasts.success(
        isZh
          ? isPortable
            ? autoRelaunch
              ? `v${cleanVer} 便携版下载完成，正在原地替换并自动重启恢复上次状态…`
              : `v${cleanVer} 便携版下载完成，正在原地替换…`
            : autoRelaunch
              ? `v${cleanVer} 下载完成，安装完成后将自动重启并恢复当前打开状态…`
              : `v${cleanVer} 下载完成，正在启动安装程序…`
          : isPortable
            ? autoRelaunch
              ? `v${cleanVer} portable update ready — replacing in place and relaunching…`
              : `v${cleanVer} portable update ready — replacing in place…`
            : autoRelaunch
              ? `v${cleanVer} downloaded — launching installer; SoloMD will relaunch and restore your session automatically…`
              : `v${cleanVer} downloaded — launching installer…`,
        5000,
      );
    }
  } else {
    appendLocalLog(`新版本 v${cleanVer} 下载未完成或已取消`);
    clearUpgradeRestorePending();
    // #896 — never fail silently: report that the installer couldn't start
    // and that the release page was opened for a manual download.
    toasts.error(
      isZh
        ? `v${cleanVer} 更新未完成：下载或启动安装程序失败，已打开发布页面，可手动下载安装`
        : `Update v${cleanVer} did not start: download or installer launch failed. Opened the release page for manual installation.`,
      8000,
    );
  }
}

export async function runDirectUpdateInstall(version: string): Promise<void> {
  const toasts = useToastsStore();
  const tabs = useTabsStore();
  const files = useFiles();
  const { lang } = useI18n();
  const isZh = lang.value === 'zh';
  const cleanVer = version.replace(/^v/, '');

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('solomd:flush-content-sync'));
  }
  tabs.persist();

  const dirtyCount = countUnsavedTabs(tabs.tabs, (id) => tabs.isDirty(id));
  if (dirtyCount > 0) {
    toasts.push(
      isZh
        ? `升级到 v${cleanVer} 前有 ${dirtyCount} 个未保存文档，建议先保存`
        : `${dirtyCount} unsaved document(s) open before updating to v${cleanVer}`,
      'warning',
      0,
      undefined,
      {
        actions: [
          {
            label: isZh ? '保存全部并升级' : 'Save All & Update',
            run: () => {
              void (async () => {
                await files.saveAll();
                tabs.persist();
                await startDownloadAndInstall(cleanVer, isZh);
              })();
            },
          },
          {
            label: isZh ? '直接升级' : 'Update Anyway',
            run: () => {
              void startDownloadAndInstall(cleanVer, isZh);
            },
          },
        ],
      },
    );
    return;
  }

  await startDownloadAndInstall(cleanVer, isZh);
}

/**
 * "Check for updates now" — Settings → Advanced and, since bug/C1, the Help
 * menu. One implementation so the two can never report differently.
 */
export function useUpdateCheck() {
  const toasts = useToastsStore();
  const { t } = useI18n();

  async function manualCheckUpdate(): Promise<void> {
    if (checking.value) return;
    checking.value = true;
    appendLocalLog('检查更新...');
    try {
      const r = await checkForUpdate();
      if (r.error) {
        appendLocalLog('检查更新失败');
        // Both solomd.app proxy + GitHub/Gitee direct failed (offline / DNS / etc).
        // Don't lie to the user with "up to date" — show a real error.
        toasts.error(t('settings.updateCheckFailed'));
      } else if (r.hasUpdate && r.latest) {
        const cleanVer = r.latest.replace(/^v/, '');
        appendLocalLog(`发现新版本 v${cleanVer}`);
        await runDirectUpdateInstall(r.latest);
      } else {
        appendLocalLog('检查更新完成：当前已是最新版本');
        toasts.info(t('settings.upToDate'));
      }
    } catch (e) {
      appendLocalLog(`检查更新异常：${String(e)}`);
      toasts.error(String(e));
    } finally {
      checking.value = false;
    }
  }

  return { checking, manualCheckUpdate };
}
