#!/usr/bin/env node
/**
 * Install SoloMD local Git `pre-push` hook so every `git push` automatically
 * runs the fast Watchdog gate (`node app/scripts/quality-gate.mjs --fast`:
 * static invariants + golden corpus + all frontend tests + vue-tsc).
 *
 * Usage: node scripts/install-git-hooks.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(REPO_DIR, '.git', 'hooks');
const PRE_PUSH_PATH = path.join(HOOKS_DIR, 'pre-push');

const HOOK_CONTENT = `#!/usr/bin/env sh
# Auto-installed by scripts/install-git-hooks.mjs
# Runs SoloMD fast Watchdog gate before pushing. Bypass only in emergencies with --no-verify.
set -e
echo "==> [SoloMD pre-push] Running Watchdog gate (--fast)..."
node app/scripts/quality-gate.mjs --fast
`;

if (!fs.existsSync(HOOKS_DIR)) {
  console.error(`Git hooks directory not found at ${HOOKS_DIR}`);
  process.exit(1);
}

fs.writeFileSync(PRE_PUSH_PATH, HOOK_CONTENT, { encoding: 'utf8', mode: 0o755 });
console.log(`Installed pre-push hook at ${PRE_PUSH_PATH}`);
