import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const readApp = (rel: string) => fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');

describe('#1012 — Unzoo single-instance reuse and new-tab publishing', () => {
  it('PublishModal defaults to active browser profile instead of auto-selecting profiles[0]', () => {
    const modal = readApp('src/components/PublishModal.vue');
    assert.match(modal, /const selectedProfilePath = ref\(''\);/);
    assert.equal(
      /selectedProfilePath\.value\s*=\s*uz\.profiles\[0\]/.test(modal),
      false,
      'PublishModal must not auto-select profiles[0], which forces /api/v1/profiles/launch on every publish',
    );
    assert.match(modal, /if \(selectedProfilePath\.value && uz\?\.connected && uz\.profiles\.length > 0\)/);
    assert.match(modal, /if \(launchingUnzoo\.value\) return;/);
  });

  it('PluginsV2Section guards duplicate Unzoo launches and forwards configured endpoint', () => {
    const section = readApp('src/components/PluginsV2Section.vue');
    assert.match(section, /const launchingUnzoo = ref\(false\);/);
    assert.match(section, /if \(launchingUnzoo\.value\) return;/);
    assert.match(section, /await launchUnzooBrowser\(unzooEndpointInput\.value\);/);
    assert.match(section, /:disabled="launchingUnzoo"/);

    const pluginV2 = readApp('src/lib/plugin-v2.ts');
    assert.match(pluginV2, /export async function launchUnzooBrowser\(endpoint\?: string\)/);
    assert.match(pluginV2, /invoke<string>\('unzoo_launch',\s*\{\s*endpoint:\s*endpoint \?\? getUnzooEndpoint\(\)/);
  });

  it('Rust unzoo_bridge checks live instance/profile state before launching and avoids duplicate processes', () => {
    const rust = readApp('src-tauri/src/unzoo_bridge.rs');
    assert.match(rust, /pub async fn unzoo_launch\(app: AppHandle, endpoint: Option<String>\)/);
    assert.match(rust, /is_unzoo_status_connected\(&status_val\)/);
    assert.match(rust, /acquire_launch_cooldown\(/);
    assert.match(rust, /acquire_unzoo_endpoint_lock\(/);
    assert.match(rust, /fn decide_profile_reuse\(/);
    assert.match(rust, /async fn prepare_unzoo_profile_reuse_locked\(/);
    assert.match(rust, /prepare_unzoo_profile_reuse_locked\(\s*&client,\s*&base,\s*req_profile,\s*false,\s*&endpoint_guard/);
    assert.match(rust, /prepare_unzoo_profile_reuse_locked\(\s*&client,\s*&base,\s*trimmed,\s*true,\s*&endpoint_guard/);
  });
});
