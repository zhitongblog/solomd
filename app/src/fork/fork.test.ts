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

test('every fork CSS rule is prefixed with #solomd-fork', () => {
  const css = read('/src/fork/theme.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = css
    .split('}')
    .map((block) => block.split('{')[0].trim())
    .filter(Boolean);
  assert.ok(selectors.length > 0, 'theme.css has no rules');
  for (const sel of selectors) {
    assert.match(sel, /^#solomd-fork(?:[.[:# ]|$)/, `unprefixed selector: ${sel}`);
  }
});

test('AGENTS.md still points at the contract', () => {
  assert.match(readFileSync(repo + 'AGENTS.md', 'utf8'), /docs\/fork\.md/);
});

test('the fork sends no telemetry and shows no telemetry switch', () => {
  assert.match(read('/src/lib/telemetry.ts'), /FORK_TELEMETRY_ENABLED/);
  assert.match(read('/src/components/SettingsPanel.vue'), /FORK_TELEMETRY_ENABLED/);
  assert.match(read('src/fork/index.ts'), /FORK_TELEMETRY_ENABLED = false/);
});

test('the fork does not nag about upstream releases', () => {
  assert.match(read('/src/lib/check-update.ts'), /FORK_UPDATE_CHECK_ENABLED/);
});

test('version sites agree (bump-version.sh keeps them in step)', () => {
  const want = (p: string, re: RegExp) => {
    const m = readFileSync(p, 'utf8').match(re);
    assert.ok(m, `no version in ${p}`);
    return m![1];
  };
  const conf = want(`${repo}app/src-tauri/tauri.conf.json`, /"version"\s*:\s*"([^"]+)"/);
  const pkg = want(`${repo}app/package.json`, /"version"\s*:\s*"([^"]+)"/);
  const cargo = want(`${repo}app/src-tauri/Cargo.toml`, /^version\s*=\s*"([^"]+)"/m);
  assert.equal(pkg, conf, 'package.json disagrees with tauri.conf.json');
  assert.equal(cargo, conf, 'Cargo.toml disagrees with tauri.conf.json');
});
