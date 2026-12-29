import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveImageFallbackPaths } from './image-resolve';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const readApp = (rel: string) => fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');

describe('#1005 — Windows installer does not hijack .txt default ProgId', () => {
  it('keeps text/plain for Linux/macOS (#764) while Windows WiX registers .txt only via OpenWithProgids', () => {
    const wxs = readApp('src-tauri/wix/main.wxs');
    assert.equal(wxs.includes('<Extension Id="txt"'), false, 'WiX must never claim .txt as a default Extension');
    assert.match(wxs, /<Extension Id="md" Advertise="no">/);
    assert.match(wxs, /<Extension Id="mdz" Advertise="no">/);
    assert.match(wxs, /Software\\Classes\\\.txt\\OpenWithProgids/);
    assert.match(wxs, /Name="\{\{product_name\}\}\.txt"/);
    assert.match(wxs, /<RegistryKey Key="SupportedTypes">/);

    const nsh = readApp('src-tauri/installer.nsh');
    assert.match(nsh, /\$\{OrIf\} \$0 == "Plain Text Document"/);
    assert.match(nsh, /WriteRegStr HKCU "Software\\Classes\\\.txt" "" "txtfile"/);
  });
});

describe('#1006 — Daily notes template editor UI wired in SettingsPanel', () => {
  it('exposes textarea bound to dailyNotesTemplate with real template tokens', () => {
    const panel = readApp('src/components/SettingsPanel.vue');
    assert.match(panel, /id="daily-notes-template"/);
    assert.match(panel, /:value="settings\.dailyNotesTemplate"/);
    assert.match(panel, /settings\.setDailyNotesTemplate\(/);
    for (const token of ['{{date}}', '{{day}}', '{{week}}', '{{previous}}', '{{next}}']) {
      assert.ok(panel.includes(token), `missing token hint ${token}`);
    }
  });
});

describe('#994 — Android SAF rename support end-to-end', () => {
  it('wires renameDoc in Kotlin, saf_rename in Rust/lib.rs, safRename in TS, and FileTree.vue', () => {
    const kt = readApp('src-tauri/gen/android/app/src/main/java/app/solomd/MainActivity.kt');
    assert.match(kt, /fun renameDoc\(treeUri: String, docId: String, newName: String\)/);
    assert.match(kt, /DocumentsContract\.renameDocument\(r, uri, newName\)/);

    const rs = readApp('src-tauri/src/saf_android.rs');
    assert.match(rs, /pub fn saf_rename\(/);
    assert.match(rs, /pub fn rename\(/);

    const libRs = readApp('src-tauri/src/lib.rs');
    assert.match(libRs, /saf_android::saf_rename/);

    const safFs = readApp('src/lib/saf-fs.ts');
    assert.match(safFs, /export async function safRename\(/);

    const tree = readApp('src/components/FileTree.vue');
    assert.match(tree, /if \(isSafPath\(e\.original\) && workspace\.safTreeUri\)/);
    assert.match(tree, /await safRename\(workspace\.safTreeUri, fromSafPath\(e\.original\), name\)/);
  });
});

describe('#993 — Android SAF vault-root-relative Obsidian image fallbacks', () => {
  it('resolves vault-root-relative paths under saf: and skips explicit relative prefixes', () => {
    const note = 'saf:primary:MyVault/Notes/test.md';
    const root = 'saf:primary:MyVault';

    assert.deepEqual(
      resolveImageFallbackPaths('assets/attachments/pic.jpg', null, note, root),
      ['saf:primary:MyVault/assets/attachments/pic.jpg'],
    );
    assert.deepEqual(
      resolveImageFallbackPaths('../assets/attachments/pic.jpg', null, note, root),
      [],
    );
    assert.deepEqual(
      resolveImageFallbackPaths('./pic.jpg', null, note, root),
      [],
    );

    const src = readApp('src/lib/image-resolve.ts');
    assert.match(src, /const safCandidates = candidateLocalPaths\.filter\(\(c\) => c\.startsWith\('saf:'\)\);/);
  });
});

describe('#996 — Android SAF new-note InputConnection reset guard', () => {
  it('blurs active inline input and waits briefly before opening the created SAF note', () => {
    const tree = readApp('src/components/FileTree.vue');
    assert.match(tree, /document\.activeElement\.blur\(\);/);
    assert.match(tree, /setTimeout\(resolve, 60\)/);
  });
});
