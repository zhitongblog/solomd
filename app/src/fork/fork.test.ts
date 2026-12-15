/**
 * The invariants in docs/fork.md, enforced. File-content checks only — no
 * dependencies, so `node --test` runs them without a pnpm install.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../..', import.meta.url));
const read = (p: string) => readFileSync(app + p, 'utf8');
const repo = fileURLToPath(new URL('../../..', import.meta.url));

test('the specificity anchor exists on <html>', () => {
  assert.match(read('/index.html'), /<html[^>]*\bid="solomd-fork"/);
});

test('fork CSS loads after every app stylesheet', () => {
  const main = read('/src/main.ts');
  const fork = main.indexOf("'./fork/theme.css'");
  assert.ok(fork > -1, 'fork/theme.css is not imported by main.ts');
  for (const earlier of ["'./styles/main.css'", "'./styles/hljs-theme.css'"]) {
    assert.ok(main.indexOf(earlier) < fork, `${earlier} must load before fork CSS`);
  }
});

function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

test('every fork CSS rule is prefixed with #solomd-fork, avoids !important, and yields to custom themes', () => {
  const css = read('/src/fork/theme.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /!important/i, 'fork CSS must not use !important');

  // Extract selector headers before each `{`, skipping @-rule headers like @media.
  const headers = [...css.matchAll(/([^{};]+)\{/g)]
    .map((m) => m[1].trim())
    .filter((h) => h && !h.startsWith('@'));
  assert.ok(headers.length > 0, 'theme.css has no rules');

  for (const header of headers) {
    for (const sel of splitTopLevelCommas(header)) {
      assert.match(sel, /^#solomd-fork(?:[.[:# ]|$)/, `unprefixed selector: ${sel}`);
      if (!sel.includes(' ')) {
        assert.match(
          sel,
          /:not\(\[data-custom-theme\]\)/,
          `root token block must yield to marketplace/custom themes: ${sel}`,
        );
      }
    }
  }
});

test('AGENTS.md still points at the contract', () => {
  assert.match(readFileSync(repo + 'AGENTS.md', 'utf8'), /docs\/fork\.md/);
});

test('the fork sends no telemetry and hides all telemetry UI', () => {
  assert.match(read('/src/lib/telemetry.ts'), /FORK_TELEMETRY_ENABLED/);
  assert.match(read('/src/components/SettingsPanel.vue'), /FORK_TELEMETRY_ENABLED/);
  assert.match(read('/src/components/TelemetryBanner.vue'), /FORK_TELEMETRY_ENABLED/);
  assert.match(read('/src/fork/index.ts'), /FORK_TELEMETRY_ENABLED = false/);
});

test('the fork disables update checks, startup checks, and update UI', () => {
  const update = read('/src/lib/check-update.ts');
  assert.match(read('/src/fork/index.ts'), /FORK_UPDATE_CHECK_ENABLED = false/);
  assert.match(update, /isMasBuild\s*=\s*\(\):\s*boolean\s*=>\s*MAS_BUILD\s*\|\|\s*!FORK_UPDATE_CHECK_ENABLED/);
  assert.match(update, /checkForUpdateOnStartup[\s\S]{0,160}!FORK_UPDATE_CHECK_ENABLED/);
  assert.match(update, /checkForUpdate\(\)[\s\S]{0,200}!FORK_UPDATE_CHECK_ENABLED/);
});

test('theme manifest endpoint is wired through FORK_ENDPOINTS', () => {
  assert.match(read('/src/stores/themes.ts'), /FORK_ENDPOINTS\.themeManifest/);
});

test('upstream-only GitHub workflows skip on forks', () => {
  for (const wf of [
    'mirror-atomgit.yml',
    'mirror-gitee.yml',
    'download-stats.yml',
    'indexnow.yml',
  ]) {
    assert.match(
      readFileSync(`${repo}.github/workflows/${wf}`, 'utf8'),
      /if:\s*github\.repository == 'zhitongblog\/solomd'/,
      `${wf} must guard on upstream repository`,
    );
  }
});

test('version sites agree (bump-version.sh keeps them in step)', () => {
  const want = (p: string, re: RegExp) => {
    const m = readFileSync(p, 'utf8').match(re);
    assert.ok(m, `no version in ${p}`);
    return m![1];
  };
  const conf = want(`${repo}app/src-tauri/tauri.conf.json`, /"version"\s*:\s*"([^"]+)"/);
  const checks: [string, RegExp][] = [
    ['app/package.json', /"version"\s*:\s*"([^"]+)"/],
    ['app/src-tauri/Cargo.toml', /^version\s*=\s*"([^"]+)"/m],
    ['mcp-server/Cargo.toml', /^version\s*=\s*"([^"]+)"/m],
    ['mcp-server/mcpb/manifest.json', /"version"\s*:\s*"([^"]+)"/],
    ['scripts/solomd', /^SOLOMD_VERSION="([^"]+)"/m],
  ];
  for (const [rel, re] of checks) {
    assert.equal(want(repo + rel, re), conf, `${rel} disagrees with tauri.conf.json`);
  }
});
