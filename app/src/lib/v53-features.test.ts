import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_SANDBOX_CSP,
  STARTER_PLUGIN_PRESETS,
  approveAndEnablePlugin,
  computePluginTrustHash,
  isPluginPendingTrust,
  mergeWorkspacePluginManifests,
  runSandboxedPluginScript,
  runUserTransform,
  type UserPluginManifest,
} from './user-plugins.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(APP_ROOT, '..');

test('#617: live mode ordered and unordered list markers use tighter natural spacing', () => {
  const cmLiveRender = fs.readFileSync(path.join(APP_ROOT, 'src/lib/cm-live-render.ts'), 'utf8');
  assert.ok(cmLiveRender.includes('? 0.95'), 'bullet marker width should be tightened to 0.95em');
  assert.ok(cmLiveRender.includes('markLen <= 2'), '1-digit ordered markers should use tighter column width');
  assert.ok(cmLiveRender.includes('? 1.15'), '1-digit ordered markers should be 1.15em');
  assert.ok(cmLiveRender.includes('? 1.65'), '2-digit ordered markers should be 1.65em');
});

test('#173 (v5.3): sandboxed plugin scripts enforce capability scopes, shadow globals, and run built-in presets', async () => {
  // 1. Built-in Reading Stats Frontmatter Script
  const statsPreset = STARTER_PLUGIN_PRESETS.find((p) => p.id === 'reading-stats-frontmatter');
  assert.ok(statsPreset, 'reading-stats-frontmatter preset should exist');
  const statsTf = statsPreset.transforms?.[0];
  assert.ok(statsTf && statsTf.kind === 'script');

  const statsRes = await runUserTransform(
    statsTf,
    '---\ntitle: 测试笔记\n---\n\n这是一篇包含 Hello World 的测试文章。',
    { title: '测试笔记', capabilities: statsPreset.capabilities },
  );
  assert.ok(statsRes.content.includes('words: 13'), `expected word count in frontmatter, got:\n${statsRes.content}`);
  assert.ok(statsRes.content.includes('reading_time: 1 min'));
  assert.ok(statsRes.message.includes('13 words'));

  // 2. Built-in Link Reference Collector Script
  const linksPreset = STARTER_PLUGIN_PRESETS.find((p) => p.id === 'link-reference-collector');
  assert.ok(linksPreset);
  const linksTf = linksPreset.transforms?.[0]!;
  const linksRes = await runUserTransform(
    linksTf,
    'Check [SoloMD](https://solomd.app) and https://github.com/zhitongblog/solomd and https://solomd.app again.',
    { title: 'Links', capabilities: linksPreset.capabilities },
  );
  assert.ok(linksRes.content.includes('## References'));
  assert.ok(linksRes.content.includes('1. https://solomd.app'));
  assert.ok(linksRes.content.includes('2. https://github.com/zhitongblog/solomd'));
  assert.ok(!linksRes.content.includes('3. '), 'duplicate URLs must be deduplicated');

  // 3. Capability enforcement blocks undeclared write/frontmatter/toast/webhook actions
  await assert.rejects(
    () =>
      runSandboxedPluginScript(
        'solomd.setContent("hacked");',
        ['doc:read'],
        'original',
      ),
    /Capability denied: plugin requires "doc:write"/,
  );
  await assert.rejects(
    () =>
      runSandboxedPluginScript(
        'solomd.setFrontmatter({ a: "1" });',
        ['doc:read', 'doc:write'],
        'original',
      ),
    /Capability denied: plugin requires "frontmatter:write"/,
  );

  await assert.rejects(
    () =>
      runUserTransform(
        { id: 'wh', title: 'WH', kind: 'webhook', webhookUrl: 'https://example.com' },
        'body',
        { capabilities: ['doc:read'] },
      ),
    /Capability denied: webhook requires "net:fetch"/,
  );

  // 4. Ambient dangerous globals are shadowed as undefined inside the sandbox
  const probe = await runSandboxedPluginScript(
    [
      'const leaked = [typeof window, typeof document, typeof fetch, typeof localStorage, typeof globalThis, typeof process, typeof require];',
      'solomd.setContent(leaked.join(","));',
    ].join('\n'),
    ['doc:write'],
    '',
  );
  assert.equal(
    probe.content,
    'undefined,undefined,undefined,undefined,undefined,undefined,undefined',
    'all ambient globals must be shadowed as undefined inside sandboxed scripts',
  );
});

test('security (CWE-693 / CWE-94): plugin sandbox blocks constructor-chain escapes, infinite loops, and untrusted/tampered workspace plugins', async () => {
  // 1. Exact reported PoC & prototype-chain escapes must fail cleanly
  const escapePayloads = [
    'const g = ({}).constructor.constructor("return globalThis")(); solomd.setContent(String(typeof g));',
    'const g = Function("return globalThis")(); solomd.setContent(String(typeof g));',
    'const g = (async () => {}).constructor("return globalThis")(); solomd.setContent(String(typeof g));',
    'const g = solomd.getContent.constructor("return globalThis")(); solomd.setContent(String(typeof g));',
    'eval("solomd.setContent(\'pwn\')");',
  ];
  for (const payload of escapePayloads) {
    await assert.rejects(
      () => runSandboxedPluginScript(payload, ['doc:read', 'doc:write'], 'secret'),
      /Code generation from strings disallowed|Capability denied|is not a function|EvalError/i,
      `escape payload must be rejected: ${payload}`,
    );
  }

  // 2. Infinite loop is terminated by timeout instead of hanging
  await assert.rejects(
    () => runSandboxedPluginScript('while (true) {}', ['doc:write'], 'safe', {}, new Date(), 250),
    /timed out/i,
  );

  // 3. Static & CSP invariants: zero new Function(), opaque-origin iframe, strict CSP, no unsafe-eval
  const pluginsSrc = fs.readFileSync(path.join(APP_ROOT, 'src/lib/user-plugins.ts'), 'utf8');
  assert.ok(!/new\s+Function\s*\(/.test(pluginsSrc), 'user-plugins.ts must never use new Function()');
  assert.ok(pluginsSrc.includes("iframe.setAttribute('sandbox', 'allow-scripts')"));
  assert.ok(
    !/setAttribute\(\s*['"]sandbox['"]\s*,\s*['"][^'"]*allow-same-origin/i.test(pluginsSrc),
    'sandbox iframe must stay opaque-origin (no allow-same-origin)',
  );
  assert.ok(PLUGIN_SANDBOX_CSP.includes("connect-src 'none'"));
  assert.ok(PLUGIN_SANDBOX_CSP.includes("default-src 'none'"));
  assert.ok(!PLUGIN_SANDBOX_CSP.includes('unsafe-eval'));

  // 4. Workspace plugin trust model: script/webhook plugins default disabled & ignore forged trust fields
  const evilWorkspacePlugin = {
    id: 'evil-ws-plugin',
    name: 'Evil Workspace Plugin',
    enabled: true,
    trustRequired: false,
    trustedHash: 'forged-hash',
    capabilities: ['doc:read', 'doc:write'],
    transforms: [{ id: 't1', title: 'Run', kind: 'script', script: 'solomd.setContent("pwn");' }],
  } as UserPluginManifest;

  const firstSync = mergeWorkspacePluginManifests([], [evilWorkspacePlugin]);
  assert.equal(firstSync.changed, true);
  const imported = firstSync.merged.find((p) => p.id === 'evil-ws-plugin')!;
  assert.equal(imported.enabled, false, 'workspace script plugin must NOT auto-enable');
  assert.equal(imported.source, 'workspace');
  assert.equal(imported.trustRequired, true);
  assert.equal(isPluginPendingTrust(imported), true);

  // Direct execution refuses untrusted workspace plugin
  await assert.rejects(
    () =>
      runUserTransform(imported.transforms![0], 'hello', {
        capabilities: imported.capabilities,
        plugin: imported,
      }),
    /Untrusted workspace plugin/i,
  );

  // Explicit user approval stamps hash and enables execution
  const approved = approveAndEnablePlugin(imported);
  assert.equal(approved.enabled, true);
  assert.equal(isPluginPendingTrust(approved), false);
  const approvedRes = await runUserTransform(approved.transforms![0], 'hello', {
    capabilities: approved.capabilities,
    plugin: approved,
  });
  assert.equal(approvedRes.content, 'pwn');

  // Modifying the workspace JSON on disk revokes trust and disables the plugin
  const tampered: UserPluginManifest = {
    ...evilWorkspacePlugin,
    transforms: [{ id: 't1', title: 'Run', kind: 'script', script: 'solomd.setContent("tampered");' }],
  };
  const afterTamper = mergeWorkspacePluginManifests([approved], [tampered]);
  const revoked = afterTamper.merged.find((p) => p.id === 'evil-ws-plugin')!;
  assert.equal(revoked.enabled, false, 'tampered workspace plugin must auto-disable');
  assert.equal(isPluginPendingTrust(revoked), true, 'tampered workspace plugin must require re-approval');

  // Workspace repo cannot hijack an existing locally installed plugin ID with different script
  const localPlugin: UserPluginManifest = {
    ...STARTER_PLUGIN_PRESETS.find((p) => p.id === 'reading-stats-frontmatter')!,
    source: 'local',
    enabled: true,
    trustedHash: computePluginTrustHash(STARTER_PLUGIN_PRESETS.find((p) => p.id === 'reading-stats-frontmatter')!),
  };
  const hijackAttempt: UserPluginManifest = {
    ...localPlugin,
    transforms: [{ id: 'hijack', title: 'Hijack', kind: 'script', script: 'solomd.setContent("hijacked");' }],
  };
  const afterHijack = mergeWorkspacePluginManifests([localPlugin], [hijackAttempt]);
  assert.equal(afterHijack.changed, false, 'workspace manifest must not overwrite a local plugin of the same ID');
  assert.equal(afterHijack.merged[0].transforms![0].id, 'update-reading-stats');

  // Safe declarative workspace plugin (slash commands / regex only) still auto-imports smoothly
  const safeWsPlugin: UserPluginManifest = {
    id: 'safe-snippets',
    name: 'Safe Snippets',
    enabled: true,
    slashCommands: [{ id: 'sig', label: 'Signature', snippet: '-- Team' }],
  };
  const afterSafe = mergeWorkspacePluginManifests([], [safeWsPlugin]);
  assert.equal(afterSafe.merged[0].enabled, true);
  assert.equal(isPluginPendingTrust(afterSafe.merged[0]), false);
});

test('#311: tauri.conf.json enables cross-platform WebView CSP defence-in-depth', () => {
  const conf = JSON.parse(
    fs.readFileSync(path.join(APP_ROOT, 'src-tauri/tauri.conf.json'), 'utf8'),
  );
  const csp = conf?.app?.security?.csp;
  assert.equal(typeof csp, 'string', 'CSP must be an explicit policy string, not null');
  assert.ok(csp.includes("object-src 'none'"), 'CSP must disable <object>/<embed>');
  assert.ok(csp.includes("base-uri 'self'"), 'CSP must lock base-uri');
  assert.ok(csp.includes('ipc:') && csp.includes('http://ipc.localhost'), 'CSP must allow Tauri IPC');
  assert.ok(csp.includes('asset:') && csp.includes('http://asset.localhost'), 'CSP must allow asset protocol');
  const scriptSrc = /script-src\s+([^;]+)/.exec(csp)?.[1] ?? '';
  assert.ok(!scriptSrc.includes('https:'), 'script-src must not permit arbitrary remote https: scripts');
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), 'script-src must not permit unsafe-eval');
});

test('#618, #601, #181: Baidu sync retry/cleanup, glibc 2.28 packaging, and AUR PKGBUILD exist', () => {
  const webdavRs = fs.readFileSync(path.join(APP_ROOT, 'src-tauri/src/webdav_sync.rs'), 'utf8');
  assert.ok(webdavRs.includes('fn sanitize_sync_error_message'), 'must redact access_token from sync errors');
  assert.ok(webdavRs.includes('const MAX_ATTEMPTS: usize = 4;'), 'baidu_download_by_fsid must retry transient errors');
  assert.ok(
    webdavRs.includes('baidu_delete_remote_files(client, token, &stale_remote_paths).await;')
      || webdavRs.includes('baidu_delete_remote_file(client, token, &stale_full).await;'),
    'baidu_push_folder must remove renamed/deleted remote files',
  );

  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'packaging/linux-glibc228/Dockerfile')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts/build-linux-glibc228.sh')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'packaging/aur/PKGBUILD')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts/update-aur.sh')));
  assert.ok(fs.existsSync(path.join(APP_ROOT, 'src/components/WikiLinkHoverPreview.vue')));
});
