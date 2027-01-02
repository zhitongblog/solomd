/**
 * Regression test for #1011 — publishing to Toutiao must upload local note
 * images to the platform instead of leaving local `<img src>` paths that the
 * Toutiao ProseMirror editor strips.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const readApp = (rel: string) => fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');

describe('#1011 — Toutiao publish uploads local images through the editor', () => {
  it('forwards supportsPlatformImageUpload from the publisher manifest into the Unzoo flow payload', () => {
    const pipeline = readApp('src/lib/publish-pipeline.ts');
    assert.match(
      pipeline,
      /supportsPlatformImageUpload:\s*Boolean\(publisher\.supportsPlatformImageUpload\)/,
    );
  });

  it('uses trusted Blink uploads for hardened uploaders and falls back to DataTransfer only when the MCP tool is unavailable', () => {
    const rust = readApp('src-tauri/src/unzoo_bridge.rs');
    assert.match(rust, /supports_platform_image_upload:\s*bool/);
    assert.match(rust, /fn strip_local_img_tags\(html:\s*&str\)/);
    assert.match(rust, /async fn unzoo_mcp_tool_call\(/);
    assert.match(rust, /"\/api\/v1\/mcp\/tools\/call"/);
    assert.match(rust, /"browser_upload_trusted"/);
    assert.match(rust, /fn build_trusted_upload_args\(/);
    assert.match(rust, /fn is_mcp_tool_unavailable\(/);
    assert.match(rust, /async fn insert_image_via_editor_control\(/);
    assert.match(rust, /\.syl-toolbar-tool\.image/);
    assert.match(rust, /strip_local_img_tags\(&html\)/);
    assert.match(rust, /ul\.image-list img, \.pic-select-image-item img/);
    assert.match(rust, /textContent\.trim\(\)==='确定'/);
    // Local images must be validated before any upload attempt.
    assert.match(rust, /fn validate_upload_image_paths\(/);
    assert.match(rust, /validate_upload_media_path\(/);
  });
});
