/**
 * F3 Daily Notes — open or create a daily note file for any date.
 *
 * Workflow:
 *   1. Resolve `<workspace>/<dailyNotesFolder>/<formatted>.md`.
 *   2. If the file already exists, open it.
 *   3. Otherwise materialize the configured template (or the built-in
 *      `defaultDailyTemplate` if the user left the setting empty), write it,
 *      then open the new file in the current window.
 *
 * We rely on `write_binary_file` to create the file because it also creates
 * any missing parent directory (which `write_file` does not). For an
 * existence check we attempt `read_file` first — cheaper than wiring a
 * dedicated `file_exists` Tauri command and good enough for daily notes.
 *
 * The settings fields (`dailyNotesFolder`, `dailyNotesFormat`,
 * `dailyNotesTemplate`) are read from `useSettingsStore`. The parent harness
 * is responsible for adding them — see SUMMARY.md for the contract.
 */

import { invoke } from '@tauri-apps/api/core';
import { sep } from '@tauri-apps/api/path';
import { useFiles } from './useFiles';
import { useWorkspaceStore } from '../stores/workspace';
import { useSettingsStore, resolveSyncTargetFolder } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';
import {
  DEFAULT_DAILY_NOTES_FORMAT,
  formatDailyFilename,
  dailyNoteLeafStem,
  applyTemplate,
  defaultDailyTemplate,
  planDailyNoteMoves,
} from '../lib/daily-notes';
import {
  isSafPath,
  fromSafPath,
  toSafPath,
  safEnsureSubdir,
  safList,
  safCreate,
  safWrite,
} from '../lib/saf-fs';

const DEFAULT_FOLDER = 'Daily';
const DEFAULT_FORMAT = DEFAULT_DAILY_NOTES_FORMAT;

interface DailySettings {
  dailyNotesFolder: string;
  dailyNotesFormat: string;
  dailyNotesTemplate: string;
}

/**
 * Pluck Daily-Notes settings off the settings store, defaulting whatever
 * isn't there yet (the parent harness adds these fields, but this composable
 * also has to function before that's wired up).
 */
function readDailySettings(): DailySettings {
  const s = useSettingsStore() as unknown as Record<string, unknown>;
  const folder = typeof s.dailyNotesFolder === 'string' ? s.dailyNotesFolder : '';
  const format = typeof s.dailyNotesFormat === 'string' ? s.dailyNotesFormat : '';
  const template = typeof s.dailyNotesTemplate === 'string' ? s.dailyNotesTemplate : '';
  return {
    dailyNotesFolder: folder.trim() || DEFAULT_FOLDER,
    dailyNotesFormat: format.trim() || DEFAULT_FORMAT,
    dailyNotesTemplate: template,
  };
}

function joinPath(...parts: string[]): string {
  // `sep()` is a string accessor on @tauri-apps/api/path. On macOS/Linux it's
  // '/', on Windows '\\'. Normalize inner `/` segments too so formats like
  // `YYYY/MM/YYYY-MM-DD.md` (#830) never produce mixed separators on Windows.
  const s = sep();
  return parts
    .filter((p) => !!p)
    .map((p, i) => {
      const cleaned =
        i === 0
          ? p.replace(/[/\\]+$/g, '')
          : p.replace(/^[/\\]+/g, '').replace(/[/\\]+$/g, '');
      return i === 0 ? cleaned : cleaned.replace(/[/\\]+/g, s);
    })
    .join(s);
}

function shiftDate(date: Date, days: number): Date {
  const d = new Date(date.getTime());
  d.setDate(d.getDate() + days);
  return d;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await invoke('read_file', { path });
    return true;
  } catch {
    return false;
  }
}

export function useDailyNotes() {
  const files = useFiles();
  const workspace = useWorkspaceStore();
  const toasts = useToastsStore();
  const { lang, t } = useI18n();

  /**
   * Resolve `(folder, fullPath, filename)` for a given date based on current
   * settings + workspace folder. Returns null if there is no workspace open.
   */
  function resolveDailyPath(date: Date): {
    folder: string;
    filename: string;
    fullPath: string;
  } | null {
    const ws = workspace.currentFolder;
    if (!ws) return null;
    const cfg = readDailySettings();
    const filename = formatDailyFilename(date, cfg.dailyNotesFormat);
    const dir = joinPath(ws, cfg.dailyNotesFolder);
    const fullPath = joinPath(dir, filename);
    return { folder: dir, filename, fullPath };
  }

  async function openDateNote(date: Date): Promise<void> {
    const resolved = resolveDailyPath(date);
    if (!resolved) {
      toasts.warning('Open a folder first to use daily notes.');
      return;
    }
    const { fullPath, filename } = resolved;

    const cfg = readDailySettings();
    const tmpl = cfg.dailyNotesTemplate.trim()
      ? cfg.dailyNotesTemplate
      : defaultDailyTemplate(lang.value === 'zh' ? 'zh' : 'en');
    const prevStem = dailyNoteLeafStem(
      formatDailyFilename(shiftDate(date, -1), cfg.dailyNotesFormat),
    );
    const nextStem = dailyNoteLeafStem(
      formatDailyFilename(shiftDate(date, 1), cfg.dailyNotesFormat),
    );
    const body = applyTemplate(tmpl, date, prevStem, nextStem);

    // #502 — Android SAF vault support: create the daily notes subfolder (and
    // any date-formatted path segments in `filename`) via ContentResolver.
    const ws = workspace.currentFolder;
    if (ws && isSafPath(ws) && workspace.safTreeUri) {
      try {
        const treeUri = workspace.safTreeUri;
        const rootDocId = fromSafPath(ws);
        const relFile = filename.replace(/\\/g, '/').replace(/^\/+/, '');
        const lastSlash = relFile.lastIndexOf('/');
        const extraSubdir = lastSlash >= 0 ? relFile.slice(0, lastSlash) : '';
        const baseFileName = lastSlash >= 0 ? relFile.slice(lastSlash + 1) : relFile;
        const combinedSubdir = [cfg.dailyNotesFolder, extraSubdir]
          .filter((s) => s && s.trim())
          .join('/');
        const dirDocId = await safEnsureSubdir(treeUri, rootDocId, combinedSubdir);
        const children = await safList(treeUri, dirDocId);
        const existing = children.find(
          (c) => !c.is_dir && c.name.toLowerCase() === baseFileName.toLowerCase(),
        );
        if (existing) {
          await files.openPath(existing.path, { bypassNewWindow: true });
          return;
        }
        const newDocId = await safCreate(treeUri, dirDocId, baseFileName);
        await safWrite(treeUri, newDocId, body);
        await files.openPath(toSafPath(newDocId), { bypassNewWindow: true });
      } catch (e) {
        toasts.error(t('toast.createFileFailed', { name: filename, error: String(e) }));
      }
      return;
    }

    if (await fileExists(fullPath)) {
      await files.openPath(fullPath, { bypassNewWindow: true });
      return;
    }

    // #830 — Compatibility fallback: if using nested `YYYY/MM/...` folders and
    // a legacy flat note already exists directly under `<dailyNotesFolder>/`,
    // open it instead of creating a duplicate for the same date.
    const normalizedRel = filename.replace(/\\/g, '/');
    if (normalizedRel.includes('/')) {
      const legacyLeaf = normalizedRel.split('/').pop() || '';
      if (legacyLeaf) {
        const legacyPath = joinPath(resolved.folder, legacyLeaf);
        if (legacyPath !== fullPath && (await fileExists(legacyPath))) {
          await files.openPath(legacyPath, { bypassNewWindow: true });
          return;
        }
      }
    }

    try {
      // `write_binary_file` is used here (rather than `write_file`) because
      // it creates missing parent directories for us.
      const bytes = Array.from(new TextEncoder().encode(body));
      await invoke('write_binary_file', { path: fullPath, data: bytes });
    } catch (e) {
      toasts.error(t('toast.createFileFailed', { name: filename, error: String(e) }));
      return;
    }

    await files.openPath(fullPath, { bypassNewWindow: true });
  }

  async function openTodayNote(): Promise<void> {
    return openDateNote(new Date());
  }

  async function openYesterday(): Promise<void> {
    return openDateNote(shiftDate(new Date(), -1));
  }

  async function openTomorrow(): Promise<void> {
    return openDateNote(shiftDate(new Date(), 1));
  }

  /**
   * #850 — move legacy flat `YYYY-MM-DD.md` notes in the daily folder into
   * the year/month folders the current format describes. Runs once per
   * workspace after opening (App.vue) and on demand from Settings.
   */
  async function organizeDailyNotes(): Promise<{
    moved: number;
    failed: number;
    skipped: number;
  }> {
    const resolved = resolveDailyPath(new Date());
    const ws = workspace.currentFolder;
    if (!resolved || !ws || isSafPath(ws) || ws.startsWith('content://')) {
      return { moved: 0, failed: 0, skipped: 0 };
    }
    const cfg = readDailySettings();
    let entries: Array<{ name: string; is_dir: boolean }>;
    try {
      entries = await invoke<Array<{ name: string; is_dir: boolean }>>('list_dir', {
        path: resolved.folder,
        showHidden: false,
      });
    } catch {
      return { moved: 0, failed: 0, skipped: 0 };
    }
    const moves = planDailyNoteMoves(
      entries.map((e) => ({ name: e.name, isDir: e.is_dir })),
      cfg.dailyNotesFormat,
    );
    if (moves.length === 0) {
      return { moved: 0, failed: 0, skipped: 0 };
    }

    // Mark pending push BEFORE moving any files if this vault has cloud auto-sync
    // enabled so a concurrent/reconnect cloud pull never mistakes the moved-away
    // flat `Daily/YYYY-MM-DD.md` paths for missing local files and re-downloads them.
    const settings = useSettingsStore();
    const syncFolder = resolveSyncTargetFolder(
      resolved.folder,
      ws,
      settings.syncVaults,
      settings.syncOnlyRegisteredVaults,
    );
    const hasAutoCloud =
      Boolean(syncFolder) &&
      ((settings.webdavEnabled && settings.webdavAutoSync && Boolean(settings.webdavUrl.trim())) ||
        (settings.cloudVaultAutoSync && Boolean(settings.cloudVaultDir.trim())) ||
        (settings.cloudApiAutoSync &&
          (settings.cloudApiProvider === 'r2'
            ? Boolean(settings.cloudR2Endpoint.trim() && settings.cloudR2Bucket.trim())
            : Boolean(settings.cloudApiToken.trim()))));
    if (syncFolder && hasAutoCloud) {
      await invoke('sync_mark_pending_push', {
        workspace: syncFolder,
        reason: '日记按年月目录自动归档',
      }).catch(() => {});
    }

    let moved = 0;
    let failed = 0;
    let skipped = 0;
    for (const move of moves) {
      const from = joinPath(resolved.folder, move.from);
      const parts = move.to.split('/');
      const to = joinPath(resolved.folder, move.to);
      try {
        // Avoid colliding if the organized target file already exists on disk.
        const existingTarget = await invoke<{ content: string }>('read_file', { path: to })
          .then((r) => r.content)
          .catch(() => null);
        if (existingTarget !== null) {
          const flatContent = await invoke<{ content: string }>('read_file', { path: from })
            .then((r) => r.content)
            .catch(() => null);
          if (flatContent !== null && flatContent === existingTarget) {
            // Byte-identical duplicate left behind by an interrupted pull: clean up the flat duplicate.
            await invoke('fs_delete', { path: from }).catch(() => {});
            moved += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        await invoke('fs_create_dir', {
          path: joinPath(resolved.folder, ...parts.slice(0, -1)),
        }).catch(() => {});
        await invoke('fs_rename', {
          from,
          to,
          workspaceRoot: ws,
          updateLinks: true,
        });
        moved += 1;
      } catch {
        failed += 1;
      }
    }
    if (moved > 0) {
      void import('../stores/workspaceIndex')
        .then(({ useWorkspaceIndexStore }) => useWorkspaceIndexStore().rescan())
        .catch(() => {});
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('solomd:workspace-mutated', {
            detail: { path: resolved.folder, workspace: ws, source: 'rename' },
          }),
        );
        window.dispatchEvent(new CustomEvent('solomd:remote-pulled'));
      }
    }
    return { moved, failed, skipped };
  }

  return {
    openDateNote,
    openTodayNote,
    openYesterday,
    openTomorrow,
    organizeDailyNotes,
    resolveDailyPath,
  };
}
