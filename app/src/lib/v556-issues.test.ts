import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, '..');

describe('#860 — Baidu stale fs_id must not abort the whole pull', () => {
  const syncRs = fs.readFileSync(
    path.resolve(SRC_ROOT, '../src-tauri/src/webdav_sync.rs'),
    'utf8',
  );
  const ghSync = fs.readFileSync(
    path.join(SRC_ROOT, 'composables/useGithubSync.ts'),
    'utf8',
  );

  it('re-resolves the fs_id and retries once when filemetas returns an empty list', () => {
    // The pull loop must not `?`-propagate a single file's download error.
    assert.doesNotMatch(
      syncRs,
      /let raw_bytes = baidu_download_by_fsid\(client, token, fs_id\)\.await\?;/,
    );
    assert.match(syncRs, /let refreshed = match server_path\.rsplit_once\('\/'\)/);
    assert.match(syncRs, /baidu_list_single_file_meta\(client, token, parent, name\)/);
    assert.match(syncRs, /\.filter\(\|meta\| meta\.fs_id != fs_id\)/);
    assert.match(syncRs, /刷新为 \{new_fs_id\} 后重试下载/);
    // The helper is now actually used, not dead code.
    assert.doesNotMatch(
      syncRs,
      /#\[allow\(dead_code\)\]\s*async fn baidu_list_single_file_meta/,
    );
  });

  it('records per-file failures, keeps pulling, and reports them in the result', () => {
    assert.match(syncRs, /let mut failed_downloads: Vec<\(String, String\)> = Vec::new\(\);/);
    assert.match(syncRs, /failed_downloads\.push\(\(local_rel\.clone\(\), reason\)\);/);
    assert.match(syncRs, /continue;\s*\}\s*\}\s*\}\s*\};/);
    assert.match(syncRs, /个文件下载失败（详见同步日志）/);
    assert.match(syncRs, /\{conflict_note\}\{failed_note\}/);
  });

  it('also opens the conflict modal when a pull throws with conflict copies present', () => {
    for (const channel of ['webdav', 'local_vault', 'cloud_api']) {
      const re = new RegExp(
        `catch \\(e\\) \\{\\s*openConflictModalIfDetected\\(String\\(e\\)\\);\\s*await handleSyncAuthIssue\\('${channel}'`,
      );
      assert.match(ghSync, re, `missing conflict-modal hook in ${channel} catch`);
    }
  });
});
