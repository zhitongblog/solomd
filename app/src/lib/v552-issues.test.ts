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
