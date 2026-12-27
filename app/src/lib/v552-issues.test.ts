import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SNIPPET_VARIABLES,
  expandSnippet,
  formatSnippetDeviceUuid,
} from './snippets.ts';
import {
  isLocalImagePath,
  loadLocalImageDataUrl,
  resolveImageFallbackPaths,
  rewriteImageUrls,
} from './image-resolve.ts';
import {
  UPGRADE_RESTORE_KEY,
  UPGRADE_RESTORE_TTL_MS,
  clearUpgradeRestorePending,
  consumeUpgradeRestorePending,
  hasUpgradeRestorePending,
  markUpgradeRestorePending,
} from './upgrade-restore.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('#810 — Auto-upload resolved conflict working copy to cloud', () => {
  it('dispatches conflict-resolved workspace-mutated event and offers manual upload button in SyncConflictModal.vue', () => {
    const modal = readFileSync(resolve(appSrc, 'components/SyncConflictModal.vue'), 'utf8');
    assert.match(modal, /source:\s*'conflict-resolved'/);
    assert.match(modal, /solomd:workspace-mutated/);
    assert.match(modal, /solomd:trigger-sync-push/);
    assert.match(modal, /hasAutoSyncEnabled/);
    assert.match(modal, /pushResolvedToCloud/);
  });

  it('wires conflict-resolved fast push, upload toast notification, manual trigger-sync-push, and AutoGit commit', () => {
    const ghSync = readFileSync(resolve(appSrc, 'composables/useGithubSync.ts'), 'utf8');
    const autoCommit = readFileSync(resolve(appSrc, 'composables/useAutoCommit.ts'), 'utf8');
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    assert.match(ghSync, /pendingConflictUploadNotify/);
    assert.match(ghSync, /detail\?\.source === 'conflict-resolved'/);
    assert.match(ghSync, /solomd:trigger-sync-push/);
    assert.match(ghSync, /totalCloudUploaded/);
    assert.match(autoCommit, /detail\?\.source !== 'conflict-resolved'/);
    assert.match(syncRs, /fn invalidate_local_hash_cache_entry/);
    assert.match(syncRs, /issue_810_conflict_resolve_invalidates_hash_cache_and_pushes_merged_copy_to_pc_b/);
  });
});

describe('#811 — Built-in ${uuid} snippet variable for uppercase current Device ID', () => {
  it('formats device IDs as 8-char uppercase and handles short/empty values cleanly', () => {
    assert.equal(
      formatSnippetDeviceUuid('bfb82b66-1234-4abc-9def-0123456789ab'),
      'BFB82B66',
    );
    assert.equal(formatSnippetDeviceUuid('  a1b2c3d4  '), 'A1B2C3D4');
    assert.equal(formatSnippetDeviceUuid('abcd'), 'ABCD');
    assert.equal(formatSnippetDeviceUuid(''), '');
    assert.equal(formatSnippetDeviceUuid(undefined), '');
  });

  it('expands ${uuid} in uppercase alongside other built-in variables and exposes it in SNIPPET_VARIABLES', () => {
    const entry = SNIPPET_VARIABLES.find((v) => v.token === '${uuid}');
    assert.ok(entry, 'SNIPPET_VARIABLES must include ${uuid}');
    assert.match(entry.descZh, /设备\s*ID/);
    assert.match(entry.descEn, /device ID/i);

    const expanded = expandSnippet(
      '> [${date} ${time} · ${uuid}] %%@@',
      {
        selection: '同步测试水印',
        filebase: 'sync-test',
        title: 'Sync Test',
        filebaseprev: '',
        filebasenext: '',
        uuid: 'c9e4a1f0-7890-4123-8456-abcdef012345',
        now: new Date(2026, 11, 7, 9, 30, 5),
      },
    );
    assert.equal(expanded.text, '> [2026-12-07 09:30:05 · C9E4A1F0] 同步测试水印');
    assert.equal(expanded.cursorOffset, expanded.text.length);

    // Missing uuid expands cleanly to empty string rather than leaving literal ${uuid}
    const emptyUuid = expandSnippet('ID=${uuid}', {
      selection: '',
      filebase: '',
      title: '',
      filebaseprev: '',
      filebasenext: '',
    });
    assert.equal(emptyUuid.text, 'ID=');
  });

  it('passes settings.deviceId from useSnippetRunner.ts into expandSnippet', () => {
    const runner = readFileSync(resolve(appSrc, 'composables/useSnippetRunner.ts'), 'utf8');
    assert.match(runner, /uuid:\s*settings\.deviceId/);
  });
});

describe('#812 — Unify Settings Device ID, ${uuid} snippet variable, and Sync Log UUID', () => {
  it('syncs backend device_id_get_or_create into settings.deviceId via cloudSync.ensureDeviceId()', () => {
    const settingsTs = readFileSync(resolve(appSrc, 'stores/settings.ts'), 'utf8');
    const cloudSyncTs = readFileSync(resolve(appSrc, 'stores/cloudSync.ts'), 'utf8');
    const settingsPanel = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');
    const snippetsPanel = readFileSync(resolve(appSrc, 'components/SnippetsPanel.vue'), 'utf8');
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');

    assert.match(settingsTs, /setDeviceId\(id:\s*string\)/);
    assert.match(cloudSyncTs, /device_id_get_or_create/);
    assert.match(cloudSyncTs, /useSettingsStore\(\)\.setDeviceId\(this\.deviceId\)/);
    assert.match(settingsPanel, /useCloudSyncStore\(\)\.ensureDeviceId\(\)/);
    assert.match(snippetsPanel, /useCloudSyncStore\(\)\.ensureDeviceId\(\)/);
    // Sync log short ID also uses the exact same backend `device_id_get_or_create` first 8 chars
    assert.match(syncRs, /device_id_get_or_create\(\)/);
    assert.match(syncRs, /\.take\(8\)/);
  });
});

describe('#813 — FileTree delete confirmation modal responds to Space and Enter', () => {
  it('focuses Delete button, guards onTreeKey with deleteModalOpen, and confirms on Space/Enter unless Cancel/Close is focused', () => {
    const treeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');
    assert.match(treeVue, /if \(editing\.value \|\| deleteModalOpen\.value\) return;/);
    assert.match(treeVue, /if \(deleteModalOpen\.value\) \{[\s\S]*?e\.key === 'Enter'[\s\S]*?e\.key === ' '[\s\S]*?e\.code === 'Space'[\s\S]*?\[data-delete-cancel\], \.ds-modal__close[\s\S]*?void confirmDelete\(\);/);
    assert.match(treeVue, /<DsButton variant="ghost" data-delete-cancel @click="deleteTargets = \[\]">/);
    assert.match(treeVue, /<DsButton variant="danger" data-autofocus @click="confirmDelete">/);
  });
});

describe('#814 — Local ./image fallback under imageRoot and IPC binary fallback when asset:// fails', () => {
  it('keeps note-directory fallback for ./xxx.png even when imageRoot is set, and loads local PNG via IPC fallback', async () => {
    const note = 'C:/Users/demo/notes/doc.md';
    const fallbacks = resolveImageFallbackPaths('./xxx.png', 'assets', note);
    assert.deepEqual(fallbacks, ['C:/Users/demo/notes/xxx.png']);

    const rewritten = rewriteImageUrls('<img src="./xxx.png" alt="text">', 'assets', note);
    assert.match(rewritten, /data-solomd-local-src="C:\/Users\/demo\/notes\/assets\/xxx\.png"/);
    assert.match(rewritten, /data-solomd-fallback-paths="\[&quot;C:\/Users\/demo\/notes\/xxx\.png&quot;\]"/);

    assert.equal(isLocalImagePath('C:/Users/demo/notes/xxx.png'), true);
    assert.equal(isLocalImagePath('https://example.com/xxx.png'), false);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const tried: string[] = [];
    const dataUrl = await loadLocalImageDataUrl(
      ['C:/Users/demo/notes/assets/xxx.png', 'C:/Users/demo/notes/xxx.png'],
      async (p) => {
        tried.push(p);
        return p === 'C:/Users/demo/notes/xxx.png' ? pngBytes : null;
      },
    );
    assert.deepEqual(tried, ['C:/Users/demo/notes/assets/xxx.png', 'C:/Users/demo/notes/xxx.png']);
    assert.ok(dataUrl?.startsWith('data:image/png;base64,'));

    const liveBlocks = readFileSync(resolve(appSrc, 'lib/cm-live-blocks.ts'), 'utf8');
    assert.match(liveBlocks, /loadLocalImageDataUrl\(localCandidates\)/);
  });
});

describe('#815 — Virtual Workspace rows do not clip or overlap multi-line repo subtitle', () => {
  it('overrides fixed 30px .sb__row height for .sb__virtual-item rows in Sidebar.vue', () => {
    const sidebar = readFileSync(resolve(appSrc, 'components/Sidebar.vue'), 'utf8');
    assert.match(sidebar, /\.sb__virtual-item \.sb__row\s*\{[\s\S]*?height:\s*auto;[\s\S]*?min-height:\s*30px;/);
    assert.match(sidebar, /\.sb__virtual-item \.sb__row-main\s*\{[\s\S]*?height:\s*auto;/);
    assert.match(sidebar, /\.sb__virtual-sub\s*\{[\s\S]*?line-height:\s*1\.25;/);
  });
});

describe('Discussion #816 — Auto-relaunch and one-shot session restore after update', () => {
  it('marks, validates TTL, and consumes the one-shot upgrade-restore marker in localStorage', () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      const t0 = 1_700_000_000_000;
      clearUpgradeRestorePending();
      assert.equal(hasUpgradeRestorePending(t0), false);

      markUpgradeRestorePending('v5.5.2', t0);
      assert.ok(store.has(UPGRADE_RESTORE_KEY));
      // Non-destructive check stays true for both tabs.ts and tiles.ts hydration
      assert.equal(hasUpgradeRestorePending(t0 + 60_000), true);
      assert.equal(hasUpgradeRestorePending(t0 + 60_000), true);

      // Consuming clears the one-shot flag so subsequent launches obey settings.restoreSession
      assert.equal(consumeUpgradeRestorePending(t0 + 60_000), true);
      assert.equal(hasUpgradeRestorePending(t0 + 60_000), false);
      assert.equal(consumeUpgradeRestorePending(t0 + 60_000), false);

      // Expired marker is auto-cleared
      markUpgradeRestorePending('5.5.2', t0);
      assert.equal(hasUpgradeRestorePending(t0 + UPGRADE_RESTORE_TTL_MS + 1), false);
      assert.equal(store.has(UPGRADE_RESTORE_KEY), false);
    } finally {
      if (prevStorage === undefined) delete (globalThis as any).localStorage;
      else (globalThis as any).localStorage = prevStorage;
    }
  });

  it('wires autoRelaunchAfterUpdate toggle, pre-upgrade tabs+tiles persist, and Windows MSI relaunch helper', () => {
    const settingsTs = readFileSync(resolve(appSrc, 'stores/settings.ts'), 'utf8');
    const settingsPanel = readFileSync(resolve(appSrc, 'components/SettingsPanel.vue'), 'utf8');
    const tabsTs = readFileSync(resolve(appSrc, 'stores/tabs.ts'), 'utf8');
    const tilesTs = readFileSync(resolve(appSrc, 'stores/tiles.ts'), 'utf8');
    const appVue = readFileSync(resolve(appSrc, 'App.vue'), 'utf8');
    const updateCheck = readFileSync(resolve(appSrc, 'composables/useUpdateCheck.ts'), 'utf8');
    const checkUpdate = readFileSync(resolve(appSrc, 'lib/check-update.ts'), 'utf8');
    const commandsRs = readFileSync(resolve(appSrc, '../src-tauri/src/commands.rs'), 'utf8');

    assert.match(settingsTs, /autoRelaunchAfterUpdate:\s*true/);
    assert.match(settingsTs, /toggleAutoRelaunchAfterUpdate\(\)/);
    assert.match(settingsPanel, /settings\.autoRelaunchAfterUpdate/);
    assert.match(tabsTs, /hasUpgradeRestorePending\(\)/);
    assert.match(tilesTs, /hasUpgradeRestorePending\(\)/);
    assert.match(appVue, /consumeUpgradeRestorePending\(\)/);
    assert.match(updateCheck, /flushAndPersistUpgradeSession/);
    assert.match(updateCheck, /autoRelaunch:\s*settings\.autoRelaunchAfterUpdate !== false|const autoRelaunch = settings\.autoRelaunchAfterUpdate !== false/);
    assert.match(checkUpdate, /autoRelaunch:\s*opts\?\.autoRelaunch \?\? true/);
    assert.match(commandsRs, /fn build_windows_msi_update_script/);
    assert.match(commandsRs, /auto_relaunch:\s*Option<bool>/);
  });
});
