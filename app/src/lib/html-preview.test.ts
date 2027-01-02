import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canUseHtmlPreviewProtocol,
  htmlPreviewSrc,
  htmlSandboxAttr,
  parseHtmlExtraOrigins,
} from './html-preview.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, '..');
const TAURI_ROOT = path.resolve(SRC_ROOT, '../src-tauri');

describe('#859 — dedicated solomd-html protocol for HTML previews', () => {
  it('maps tokens onto the platform-specific custom-protocol URL', () => {
    assert.equal(
      htmlPreviewSrc('abc123', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'),
      'http://solomd-html.localhost/abc123',
    );
    assert.equal(
      htmlPreviewSrc('abc123', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'),
      'solomd-html://localhost/abc123',
    );
    assert.equal(
      htmlPreviewSrc('abc123', 'Mozilla/5.0 (X11; Linux x86_64)'),
      'solomd-html://localhost/abc123',
    );
  });

  it('only uses the protocol on desktop Tauri builds; mobile/browser keep srcdoc', () => {
    assert.equal(canUseHtmlPreviewProtocol(true, false), true);
    assert.equal(canUseHtmlPreviewProtocol(true, true), false);
    assert.equal(canUseHtmlPreviewProtocol(false, false), false);
  });

  it('never grants allow-same-origin', () => {
    assert.equal(htmlSandboxAttr(false), '');
    assert.equal(htmlSandboxAttr(true), 'allow-scripts');
    assert.doesNotMatch(htmlSandboxAttr(true), /same-origin/);
  });

  it('allows the scheme in frame-src without widening script-src', () => {
    const conf = JSON.parse(
      fs.readFileSync(path.join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'),
    ) as { app: { security: { csp: string } } };
    const csp = conf.app.security.csp;
    assert.match(csp, /frame-src [^;]*solomd-html:/);
    assert.match(csp, /frame-src [^;]*http:\/\/solomd-html\.localhost/);
    assert.match(csp, /script-src 'self' 'unsafe-inline' blob:;/);
    assert.doesNotMatch(csp, /script-src [^;]*solomd-html/);
  });

  it('registers the protocol, commands, and per-file persisted toggle', () => {
    const libRs = fs.readFileSync(path.join(TAURI_ROOT, 'src/lib.rs'), 'utf8');
    const runnerRs = fs.readFileSync(path.join(TAURI_ROOT, 'src/runner.rs'), 'utf8');
    for (const src of [libRs, runnerRs]) {
      assert.match(src, /register_uri_scheme_protocol\("solomd-html"/);
      assert.match(src, /html_preview::html_preview_register/);
      assert.match(src, /html_preview::html_preview_release/);
    }

    const htmlPreview = fs.readFileSync(
      path.join(SRC_ROOT, 'components/HtmlPreview.vue'),
      'utf8',
    );
    assert.match(htmlPreview, /invoke<string>\('html_preview_register'/);
    assert.match(htmlPreview, /invoke\('html_preview_release'/);
    assert.match(htmlPreview, /settings\.htmlPreviewAllowScripts\?\.\[props\.filePath\]/);
    assert.match(htmlPreview, /settings\.setHtmlPreviewAllowScripts/);
    assert.doesNotMatch(htmlPreview, /allowScripts\.value = false/);
    assert.match(htmlPreview, /:src="previewSrc"/);
    assert.match(htmlPreview, /:srcdoc="previewSrcdoc"/);

    const pane = fs.readFileSync(path.join(SRC_ROOT, 'components/PaneContent.vue'), 'utf8');
    const reading = fs.readFileSync(path.join(SRC_ROOT, 'components/ReadingView.vue'), 'utf8');
    assert.match(pane, /<HtmlPreview[\s\S]*?:file-path="tab\.filePath"/);
    assert.match(reading, /<HtmlPreview[\s\S]*?:file-path="tab\.filePath"/);

    const settings = fs.readFileSync(path.join(SRC_ROOT, 'stores/settings.ts'), 'utf8');
    assert.match(settings, /htmlPreviewAllowScripts: Record<string, boolean>/);
    assert.match(settings, /setHtmlPreviewAllowScripts\(filePath: string, allow: boolean\)/);
    assert.match(settings, /typeof v === 'boolean'\) merged\.htmlPreviewAllowScripts\[k\] = v/);
  });
});

describe('#1029 — per-document local-service access for trusted HTML', () => {
  it('parses extra origins, keeping only scheme://host[:port] entries', () => {
    assert.deepEqual(
      parseHtmlExtraOrigins('https://api.example.com, http://localhost:3000  wss://ws.example.com:443'),
      ['https://api.example.com', 'http://localhost:3000', 'wss://ws.example.com:443'],
    );
    assert.deepEqual(parseHtmlExtraOrigins('ftp://example.com javascript:alert(1) bad origin'), []);
    assert.deepEqual(parseHtmlExtraOrigins(''), []);
  });

  it('persists per-file local access and requires scripts before widening connect-src', () => {
    const settings = fs.readFileSync(path.join(SRC_ROOT, 'stores/settings.ts'), 'utf8');
    assert.match(settings, /htmlPreviewLocalAccess: Record<string, \{ enabled: boolean; origins: string\[\] \}>/);
    assert.match(settings, /setHtmlPreviewLocalAccess\(filePath: string, enabled: boolean, origins: string\[\]\)/);

    const htmlPreview = fs.readFileSync(
      path.join(SRC_ROOT, 'components/HtmlPreview.vue'),
      'utf8',
    );
    assert.match(htmlPreview, /allowLocalAccess: localAccessEnabled\.value/);
    assert.match(htmlPreview, /extraOrigins: localOrigins\.value/);
    assert.match(htmlPreview, /window\.confirm\(msg\)/);
    assert.doesNotMatch(
      htmlPreview.replace(/\/\/[^\n]*/g, '').replace(/<!--[\s\S]*?-->/g, ''),
      /allow-same-origin/,
    );

    const rust = fs.readFileSync(path.join(TAURI_ROOT, 'src/html_preview.rs'), 'utf8');
    assert.match(rust, /LOCAL_CONNECT_SRC/);
    assert.match(rust, /http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\* ws:\/\/localhost:\* ws:\/\/127\.0\.0\.1:\*/);
    assert.match(rust, /allow_scripts && allow_local_access/);
    assert.match(rust, /fn normalize_connect_origin/);
  });
});
