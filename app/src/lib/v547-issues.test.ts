import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EditorSelection } from '@codemirror/state';
import { computeSafeLineBoundaryHead, type LineBoundaryLikeView } from './cm-line-boundary.ts';
import { buildComputedStyleString } from './preview-copy.ts';
import { pruneNestedPaths, canDropAnyInto } from '../composables/useTreeDrag.ts';
import { RemoteImageCache, sniffImageMime, remoteImageCache } from './remote-image-cache.ts';
import { rewriteImageUrls } from './image-resolve.ts';
import { buildGithubMarkdownCss } from './github-markdown-style.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '..');

test('#749: computeSafeLineBoundaryHead clamps Shift+Home/Home within current logical line even if CM6 posAtCoords jumps to next line', () => {
  // Paragraph line: offsets 0..20 ("Hello paragraph line"), next line starts at 21
  const text = 'Hello paragraph line\nNext paragraph';
  const makeView = (brokenMoveTarget: number): LineBoundaryLikeView => ({
    state: {
      doc: {
        lineAt(pos: number) {
          if (pos <= 20) return { from: 0, to: 20, text: 'Hello paragraph line' };
          return { from: 21, to: text.length, text: 'Next paragraph' };
        },
        sliceString(from: number, to: number) {
          return text.slice(from, to);
        },
      },
      selection: { ranges: [EditorSelection.cursor(12)], mainIndex: 0 },
    },
    moveToLineBoundary(_start, _forward, includeWrap) {
      // Simulate CM6 bug in Live Edit: with includeWrap=true, posAtCoords lands on next line (21)
      if (includeWrap !== false) {
        return EditorSelection.cursor(brokenMoveTarget, 1);
      }
      return EditorSelection.cursor(0, 1);
    },
    dispatch() {},
  });

  // Shift+Home / Home from pos 12 when CM6 erroneously jumps to next line (21)
  const fixedHome = computeSafeLineBoundaryHead(makeView(21), EditorSelection.cursor(12), false);
  assert.equal(fixedHome.head, 0, 'Shift+Home must clamp back to start of current line (0), never next line (21)');

  // Shift+Home / Home when CM6 erroneously jumps forward within same line (18)
  const fixedForwardJump = computeSafeLineBoundaryHead(makeView(18), EditorSelection.cursor(12), false);
  assert.equal(fixedForwardJump.head, 0, 'Home must never move forward past cursor');

  // Editor.vue wires safe Home / Shift-Home / End / Shift-End bindings
  const editorVue = fs.readFileSync(path.join(srcRoot, 'components/Editor.vue'), 'utf8');
  assert.match(editorVue, /safeSelectLineBoundaryBackward/);
  assert.match(editorVue, /safeSelectLineBoundaryForward/);
});

test('#739: preview-copy inlines typography & block styles around tables and maps dark-theme light ink for WeChat MP paste', () => {
  const headingStyle = buildComputedStyleString(
    'H2',
    {
      fontFamily: '"PingFang SC", sans-serif',
      fontSize: '22px',
      fontWeight: '700',
      fontStyle: 'normal',
      lineHeight: '30px',
      color: 'rgb(31, 29, 26)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      marginTop: '18px',
      marginRight: '0px',
      marginBottom: '8px',
      marginLeft: '0px',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '4px',
      paddingLeft: '0px',
      textAlign: 'left',
      textDecorationLine: 'none',
      letterSpacing: 'normal',
      borderLeftWidth: '0px',
      borderLeftStyle: 'none',
      borderLeftColor: '',
      borderBottomWidth: '1px',
      borderBottomStyle: 'solid',
      borderBottomColor: 'rgb(229, 231, 235)',
      borderRadius: '0px',
      whiteSpace: 'normal',
    },
    false,
  );
  assert.match(headingStyle, /font-size:22px;/);
  assert.match(headingStyle, /font-weight:700;/);
  assert.match(headingStyle, /color:rgb\(31, 29, 26\);/);
  assert.match(headingStyle, /margin:18px 0px 8px 0px;/);
  assert.match(headingStyle, /border-bottom:1px solid rgb\(229, 231, 235\);/);

  // Dark theme pale text is mapped to crisp dark ink for white rich-text editors
  const darkP = buildComputedStyleString(
    'P',
    {
      fontFamily: 'sans-serif',
      fontSize: '16px',
      fontWeight: '400',
      fontStyle: 'normal',
      lineHeight: '28px',
      color: 'rgb(235, 235, 235)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      marginTop: '0px',
      marginRight: '0px',
      marginBottom: '12px',
      marginLeft: '0px',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      paddingLeft: '0px',
      textAlign: 'left',
      textDecorationLine: 'none',
      letterSpacing: 'normal',
      borderLeftWidth: '0px',
      borderLeftStyle: 'none',
      borderLeftColor: '',
      borderBottomWidth: '0px',
      borderBottomStyle: 'none',
      borderBottomColor: '',
      borderRadius: '0px',
      whiteSpace: 'normal',
    },
    true,
  );
  assert.match(darkP, /color:#1f1d1a;/);

  const previewVue = fs.readFileSync(path.join(srcRoot, 'components/Preview.vue'), 'utf8');
  assert.match(previewVue, /serializePreviewRangeWithTable\(range, host\.value\)/);
});

test('#745, #746, #747: SnippetsPanel uses real i18n keys across all 16 locales, confirms deletion, and guards modal backdrop drag-mouseup', () => {
  const panel = fs.readFileSync(path.join(srcRoot, 'components/SnippetsPanel.vue'), 'utf8');
  assert.doesNotMatch(panel, /t\('common\.cancel'\)|t\('common\.save'\)/);
  assert.match(panel, /t\('snippets\.cancel'\)/);
  assert.match(panel, /t\('snippets\.save'\)/);
  assert.match(panel, /tauriConfirm\(/);
  assert.match(panel, /t\('snippets\.confirmDelete'/);
  // #747 & #931: modal backdrop must never dismiss the snippet editor on outside click / drag-mouseup
  assert.doesNotMatch(panel, /@click\.self="editorOpen = false"/);
  assert.doesNotMatch(panel, /@click="onMaskClick"/);

  const i18nDir = path.join(srcRoot, 'i18n');
  const localeFiles = fs.readdirSync(i18nDir).filter((f) => f.endsWith('.ts') && f !== 'index.ts');
  assert.equal(localeFiles.length, 16);
  for (const lf of localeFiles) {
    const body = fs.readFileSync(path.join(i18nDir, lf), 'utf8');
    assert.match(body, /snippets:\s*\{[\s\S]*?save:/, `${lf} missing snippets.save`);
    assert.match(body, /snippets:\s*\{[\s\S]*?cancel:/, `${lf} missing snippets.cancel`);
    assert.match(body, /snippets:\s*\{[\s\S]*?confirmDelete:/, `${lf} missing snippets.confirmDelete`);
  }
});

test('#742 & #748 & #741: FileTree supports multi-select batch drag helpers, viewport-pinned horizontal scroll, and unified left/right menu dismissal', () => {
  // #742 pruneNestedPaths & canDropAnyInto
  const pruned = pruneNestedPaths([
    'C:\\vault\\folder\\sub.md',
    'C:\\vault\\folder',
    'C:\\vault\\other.md',
  ]);
  assert.deepEqual(pruned, ['C:\\vault\\folder', 'C:\\vault\\other.md']);
  assert.equal(canDropAnyInto(pruned, 'C:\\vault\\dest'), true);
  assert.equal(canDropAnyInto(pruned, 'C:\\vault\\folder\\inner'), false);
  assert.equal(canDropAnyInto(['C:\\vault\\dest\\a.md'], 'C:\\vault\\dest'), false);

  // #748 horizontal scrollbar anchored to .sb__scroll viewport
  const sidebarVue = fs.readFileSync(path.join(srcRoot, 'components/Sidebar.vue'), 'utf8');
  assert.match(sidebarVue, /\.sb__scroll\s*\{[\s\S]*?overflow-y:\s*auto;[\s\S]*?overflow-x:\s*auto;/);
  const ftreeVue = fs.readFileSync(path.join(srcRoot, 'components/FileTree.vue'), 'utf8');
  assert.match(ftreeVue, /\.ftree--embedded \.ftree__body\s*\{[\s\S]*?overflow-x:\s*visible;/);

  // #741 Toolbar, FileTree, EditorContextMenu, PaneTabBar all close on capture mousedown & contextmenu
  const toolbarVue = fs.readFileSync(path.join(srcRoot, 'components/Toolbar.vue'), 'utf8');
  assert.match(toolbarVue, /document\.addEventListener\('mousedown', onDocClick, true\)/);
  assert.match(toolbarVue, /document\.addEventListener\('contextmenu', onDocClick, true\)/);
  assert.match(ftreeVue, /window\.addEventListener\('mousedown', onWindowPointerDown, true\)/);
  assert.match(ftreeVue, /window\.addEventListener\('contextmenu', onWindowPointerDown, true\)/);
  const editorCtx = fs.readFileSync(path.join(srcRoot, 'components/EditorContextMenu.vue'), 'utf8');
  assert.match(editorCtx, /document\.addEventListener\('contextmenu', onDocDown, true\)/);
  const paneTabBar = fs.readFileSync(path.join(srcRoot, 'components/PaneTabBar.vue'), 'utf8');
  assert.match(paneTabBar, /document\.addEventListener\('mousedown', onDocClick, true\)/);
  assert.match(paneTabBar, /document\.addEventListener\('contextmenu', onDocClick, true\)/);
});

test('#601 & #266: glibc 2.28 Linux CI uses Ubuntu 22.04 + cargo-zigbuild with symbol audit, and Flatpak metainfo passes Ubuntu 22.04 appstreamcli', () => {
  const repoRoot = path.resolve(srcRoot, '../..');

  // #266 Flatpak metainfo: compatible with Ubuntu 22.04 appstreamcli 0.15
  const metainfo = fs.readFileSync(path.join(repoRoot, 'packaging/flatpak/app.solomd.SoloMD.metainfo.xml'), 'utf8');
  assert.match(metainfo, /<developer_name>zhitong<\/developer_name>/);
  assert.doesNotMatch(metainfo, /<developer\b/);
  assert.doesNotMatch(metainfo, /type="vcs-browser"/);

  // #601 Dockerfile: Ubuntu 22.04 (GLib >= 2.70 + libwebkit2gtk-4.1-dev) + cargo-zigbuild
  const dockerfile = fs.readFileSync(path.join(repoRoot, 'packaging/linux-glibc228/Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM ubuntu:22\.04/m);
  assert.match(dockerfile, /libwebkit2gtk-4\.1-dev/);
  assert.match(dockerfile, /cargo-zigbuild/);
  assert.match(dockerfile, /APPIMAGE_EXTRACT_AND_RUN=1/);

  // #601 build-linux-glibc228.sh & build-mcp-sidecar.sh: cargo-zigbuild + 2.28 audit + LF endings
  const buildGlibc = fs.readFileSync(path.join(repoRoot, 'scripts/build-linux-glibc228.sh'), 'utf8');
  assert.ok(!buildGlibc.includes('\r\n'), 'build-linux-glibc228.sh must use LF line endings');
  assert.match(buildGlibc, /cargo zigbuild/);
  assert.match(buildGlibc, /readelf --version-info/);
  assert.match(buildGlibc, /--native/);

  const buildSidecar = fs.readFileSync(path.join(repoRoot, 'scripts/build-mcp-sidecar.sh'), 'utf8');
  assert.ok(!buildSidecar.includes('\r\n'), 'build-mcp-sidecar.sh must use LF line endings');
  assert.match(buildSidecar, /SOLOMD_GLIBC_VERSION/);
  assert.match(buildSidecar, /cargo zigbuild --release --target/);

  const buildFlatpak = fs.readFileSync(path.join(repoRoot, 'scripts/build-flatpak.sh'), 'utf8');
  assert.ok(!buildFlatpak.includes('\r\n'), 'build-flatpak.sh must use LF line endings');

  // #601 release.yml: linux-glibc228 builds natively on ubuntu-22.04 & ubuntu-22.04-arm with cargo-zigbuild
  const releaseYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseYml, /linux-glibc228:[\s\S]*?cargo-zigbuild[\s\S]*?build-linux-glibc228\.sh --native/);
});

test('#754: RemoteImageCache deduplicates fetches, serves cached blob URLs synchronously, enforces LRU eviction, and leaves export URLs untouched', async () => {
  let fetches = 0;
  const revoked: string[] = [];
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  assert.equal(sniffImageMime(pngBytes), 'image/png');

  const cache = new RemoteImageCache({
    maxEntries: 2,
    maxBytes: 1024,
    fetcher: async () => {
      fetches += 1;
      return pngBytes;
    },
    createObjectUrl: (_bytes, mime) => `blob:test/${fetches}/${mime}`,
    revokeObjectUrl: (u) => revoked.push(u),
  });

  // Concurrent warm calls for the same URL only hit network once
  const [u1, u2] = await Promise.all([
    cache.warm('https://cdn.example.com/a.png'),
    cache.warm('https://cdn.example.com/a.png'),
  ]);
  assert.equal(fetches, 1);
  assert.equal(u1, u2);
  assert.equal(cache.get('https://cdn.example.com/a.png'), u1);

  // LRU eviction revokes oldest entry when exceeding maxEntries
  await cache.warm('https://cdn.example.com/b.png');
  // Touch a.png so b.png becomes least recently used
  cache.get('https://cdn.example.com/a.png');
  await cache.warm('https://cdn.example.com/c.png');
  assert.equal(cache.size, 2);
  assert.equal(cache.has('https://cdn.example.com/a.png'), true);
  assert.equal(cache.has('https://cdn.example.com/b.png'), false);
  assert.equal(revoked.length, 1);

  // rewriteImageUrls only substitutes cached blob URLs when useRemoteCache is true
  remoteImageCache.put('https://img.example.com/pic.png', pngBytes, 'image/png');
  try {
    const liveHtml = rewriteImageUrls('<img src="https://img.example.com/pic.png">', null, undefined, {
      useRemoteCache: true,
    });
    assert.match(liveHtml, /data-solomd-remote-src="https:\/\/img\.example\.com\/pic\.png"/);
    assert.match(liveHtml, /\ssrc="blob:/);

    const exportHtml = rewriteImageUrls('<img src="https://img.example.com/pic.png">', null, undefined);
    assert.equal(exportHtml, '<img src="https://img.example.com/pic.png">');
  } finally {
    remoteImageCache.clear();
  }
});

test('#753 & #756: Source mode line numbers and GitHub render style + exports are wired across settings & 16 locales', () => {
  // #753: Editor.vue uses effectiveShowLineNumbers (auto ON in edit/split when sourceLineNumbers=true)
  const editorVue = fs.readFileSync(path.join(srcRoot, 'components/Editor.vue'), 'utf8');
  assert.match(editorVue, /const effectiveShowLineNumbers = computed/);
  assert.match(editorVue, /settings\.sourceLineNumbers && \(settings\.viewMode === 'edit' \|\| settings\.viewMode === 'split'\)/);

  // #756: GitHub Markdown CSS preset & export wiring
  const ghCss = buildGithubMarkdownCss('.preview-content--github', { includeThemeSelectors: true });
  assert.match(ghCss, /border-bottom:\s*1px solid var\(--gh-border-muted\)/);
  assert.match(ghCss, /\[data-theme="dark"\] \.preview-content--github/);
  const htmlExport = fs.readFileSync(path.join(srcRoot, 'lib/html-export.ts'), 'utf8');
  assert.match(htmlExport, /buildGithubMarkdownCss\('body\.preview-content'\)/);
  const pdfExport = fs.readFileSync(path.join(srcRoot, 'lib/pdf-export.ts'), 'utf8');
  assert.match(pdfExport, /buildGithubMarkdownCss\('\.pdf-page'\)/);

  const settingsTs = fs.readFileSync(path.join(srcRoot, 'stores/settings.ts'), 'utf8');
  assert.match(settingsTs, /sourceLineNumbers:\s*true/);
  assert.match(settingsTs, /renderStyle:\s*'default'/);

  // All 16 locales have the new #753 & #756 settings keys
  const i18nDir = path.join(srcRoot, 'i18n');
  const localeFiles = fs.readdirSync(i18nDir).filter((f) => f.endsWith('.ts') && f !== 'index.ts');
  assert.equal(localeFiles.length, 16);
  for (const lf of localeFiles) {
    const body = fs.readFileSync(path.join(i18nDir, lf), 'utf8');
    assert.match(body, /sourceLineNumbers:/, `${lf} missing sourceLineNumbers`);
    assert.match(body, /renderStyleGithub:/, `${lf} missing renderStyleGithub`);
  }
});
