import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { computeEffectiveContainerBounds, computeVerticalScrollTop } from './tree-scroll.ts';
import { shouldAllowHoverBlockBadge } from './block-switcher.ts';
import { isMissingFileError } from './saf-missing-error.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');

test('#995: computeVerticalScrollTop reveals off-screen bottom/top rows without touching horizontal scroll', () => {
  // EditRowAtRoot below the visible viewport bottom (e.g. 25 folders in root).
  assert.equal(computeVerticalScrollTop(900, 944, 100, 500, 0, 16), 460);

  // Already comfortably inside the viewport -> no scroll needed.
  assert.equal(computeVerticalScrollTop(200, 244, 100, 500, 120, 16), null);

  // Above the visible viewport top -> scroll up, clamped >= 0.
  assert.equal(computeVerticalScrollTop(60, 104, 100, 500, 200, 16), 144);
  assert.equal(computeVerticalScrollTop(20, 64, 100, 500, 10, 16), 0);

  // Very short viewport while mobile soft keyboard animates -> center vertically.
  assert.equal(computeVerticalScrollTop(400, 444, 200, 220, 50, 16), 262);

  // visualViewport clamping when layout viewport stays full height behind soft keyboard.
  const eff = computeEffectiveContainerBounds(0, 800, 0, 420);
  assert.deepEqual(eff, { top: 0, bottom: 420 });
  assert.equal(computeVerticalScrollTop(620, 664, eff.top, eff.bottom, 0, 16), 260);
  assert.deepEqual(computeEffectiveContainerBounds(40, 800, undefined, undefined), {
    top: 40,
    bottom: 800,
  });
});

test('#995: FileTree focusInlineEdit preserves preventScroll and scrolls vertically', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app/src/components/FileTree.vue'), 'utf8');
  assert.match(src, /el\.focus\(\{\s*preventScroll:\s*true\s*\}\)/);
  assert.match(src, /revealInlineEditVertically\(el\)/);
  assert.match(src, /visualViewport/);
  assert.match(src, /stopInlineEditReveal\(\)/);
});

test('#997: shouldAllowHoverBlockBadge blocks touch / non-editor phone screens while keeping fine-pointer hover', () => {
  assert.equal(shouldAllowHoverBlockBadge({ supportsFineHover: true }), true);
  assert.equal(shouldAllowHoverBlockBadge({ supportsFineHover: false }), false);
  assert.equal(
    shouldAllowHoverBlockBadge({ supportsFineHover: true, firesTouchEvents: true }),
    false,
  );
  assert.equal(
    shouldAllowHoverBlockBadge({ supportsFineHover: true, isPhoneNotEditor: true }),
    false,
  );
});

test('#997: Editor clears teleported block badge on phone view change, tab switch, scroll, and unmount', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app/src/components/Editor.vue'), 'utf8');
  assert.match(src, /function clearHoveredBlockBadge\(\)/);
  assert.match(src, /\[\(\) => phone\.view, \(\) => props\.tab\.id, \(\) => activeEditorViewMode\.value\]/);
  assert.match(src, /canShowHoverBlockBadge\(e\)/);
});

test('#998: isMissingFileError detects Android SAF and desktop missing-file errors', () => {
  assert.equal(isMissingFileError('openInputStream null'), true);
  assert.equal(isMissingFileError('Error: java.io.FileNotFoundException: No content provider'), true);
  assert.equal(isMissingFileError('No such file or directory (os error 2)'), true);
  assert.equal(isMissingFileError('ENOENT: missing note.md'), true);
  assert.equal(isMissingFileError({ message: 'openInputStream null' }), true);
  assert.equal(isMissingFileError({ cause: new Error('ENOENT') }), true);
  assert.equal(isMissingFileError('Permission denied'), false);
  assert.equal(isMissingFileError(''), false);
});

test('#998: FileTree refreshes SAF vaults on resume and useFiles refreshes + explains missing files', () => {
  const treeSrc = fs.readFileSync(path.join(ROOT, 'app/src/components/FileTree.vue'), 'utf8');
  assert.match(treeSrc, /SAF_RESUME_REFRESH_COOLDOWN_MS/);
  assert.match(treeSrc, /isSafPath\(folder\)/);

  const filesSrc = fs.readFileSync(path.join(ROOT, 'app/src/composables/useFiles.ts'), 'utf8');
  assert.match(filesSrc, /isMissingFileError\(e\)/);
  assert.match(filesSrc, /solomd:refresh-tree/);
  assert.match(filesSrc, /toast\.missingFileTitle/);
});

test('#999: iOS target enables reqwest native-tls so user-trusted private Root CAs work', () => {
  const cargoToml = fs.readFileSync(path.join(ROOT, 'app/src-tauri/Cargo.toml'), 'utf8');
  const iosSectionMatch = cargoToml.match(/\[target\.'cfg\(target_os = "ios"\)'\.dependencies\]([\s\S]*?)(\n\[|$)/);
  assert.ok(iosSectionMatch, 'missing iOS target dependencies section in Cargo.toml');
  assert.match(
    iosSectionMatch[1],
    /reqwest\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"native-tls"/,
    'iOS target must enable reqwest native-tls to trust user-installed Root CAs',
  );
});
