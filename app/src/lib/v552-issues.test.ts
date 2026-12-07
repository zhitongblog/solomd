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

  it('passes settings.deviceId from SnippetsPanel.vue into expandSnippet', () => {
    const panel = readFileSync(resolve(appSrc, 'components/SnippetsPanel.vue'), 'utf8');
    assert.match(panel, /uuid:\s*settings\.deviceId/);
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
