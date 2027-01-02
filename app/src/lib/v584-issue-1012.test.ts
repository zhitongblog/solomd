/**
 * Regression test for #1012 — publishing through the Unzoo channel must reuse
 * a single Unzoo Browser window per profile and open new tabs inside it,
 * instead of launching a new browser window on every publish.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const readApp = (rel: string) => fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');

describe('#1012 — Unzoo publish reuses one browser window per profile', () => {
  it('opens a new tab in the selected profile instead of launching a new profile window per publish', () => {
    const rust = readApp('src-tauri/src/unzoo_bridge.rs');
    assert.equal(
      rust.includes('"/api/v1/profiles/launch"'),
      false,
      'unzoo_run_flow must not launch a fresh profile window on every publish',
    );
    assert.match(rust, /fn build_tab_create_body\(url: &str, profile: Option<&str>\)/);
    assert.match(rust, /body\["profile_id"\] = serde_json::json!\(profile\);/);
    assert.match(rust, /build_tab_create_body\([\s\S]*?payload\.profile_path/);
  });
});
