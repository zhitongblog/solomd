#!/usr/bin/env node
/**
 * SoloMD Automated Quality Gate ("Watchdog" / 看门狗)
 *
 * Cross-platform (Windows / macOS / Linux) pre-commit & pre-release gate that
 * catches SoloMD's highest-frequency regression classes before code ever ships:
 *
 *   [1] Static Invariants:
 *       - No hardcoded `settings.theme === 'dark'` (must use `themeFamily(...)` for all 5 dark themes)
 *       - No `<iframe ... allow-same-origin>` sandbox escapes
 *       - No CRLF pollution in `src/i18n/*.ts`
 *       - Tauri IPC contract: every `invoke('cmd')` in `src/` exists in Rust (`runner.rs` or `lib.rs`)
 *       - Event bus closure: every `solomd:*` CustomEvent dispatched has at least one listener
 *   [2] Golden Markdown Corpus Smoke Test:
 *       - Renders all built-in welcome docs (and optional `../testfile/*.md`) via `renderMarkdown`
 *       - Asserts 0 `.katex-error`, 0 ZWSP (`\u200B`) leaks in `href`/`src` attributes, 0 throws
 *   [3] Full Frontend Unit Test Suite (`node --test` across `src/**\/*.test.ts`, incl. perf guards & benchmarks)
 *   [4] TypeScript Typecheck, Production Bundle & Bundle Size Budget Gate (entry JS <= 3.5 MB, CSS <= 450 KB, lazy i18n split)
 *   [5] Rust Desktop Binary Check & Unit Tests (`cargo check --bin SoloMD && cargo check --bin SoloMD --tests && cargo test --lib`)
 *
 * Usage:
 *   node scripts/quality-gate.mjs              # Full gate (all 5 stages)
 *   node scripts/quality-gate.mjs --fast       # Stages 1 + 2 + 3 + vue-tsc (for pre-push / quick check)
 *   node scripts/quality-gate.mjs --static     # Stages 1 + 2 only (fast static & corpus invariants)
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_DIR = path.resolve(__dirname, '..');
const REPO_DIR = path.resolve(APP_DIR, '..');
const SRC_DIR = path.join(APP_DIR, 'src');
const RUST_SRC_DIR = path.join(APP_DIR, 'src-tauri', 'src');

const args = new Set(process.argv.slice(2));
const MODE_STATIC_ONLY = args.has('--static') || args.has('--static-only');
const MODE_FAST = args.has('--fast');

const errors = [];
const warnings = [];

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') continue;
      walkFiles(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(REPO_DIR, p).replace(/\\/g, '/');
}

function runStep(label, cmd, cmdArgs, cwd) {
  console.log(`\n==> ${label}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx'),
  });
  if (res.status !== 0) {
    errors.push(`${label} failed with exit code ${res.status ?? 1}`);
    return false;
  }
  return true;
}

function checkStaticInvariants() {
  console.log('==> [1/5] Static Invariant Audit (Themes, Sandbox, i18n LF, Tauri IPC, Event Bus)');
  const sourceFiles = walkFiles(
    SRC_DIR,
    (_full, name) => (name.endsWith('.ts') || name.endsWith('.vue')) && !name.endsWith('.test.ts'),
  );

  // 1a. Theme check: forbid `settings.theme === 'dark'` or `settings.theme !== 'dark'`
  const darkHardcodeRe = /\bsettings\.theme\s*[!=]==?\s*['"]dark['"]/g;
  // 1b. Sandbox check: forbid `allow-same-origin` on iframes
  const iframeSandboxRe = /<iframe\b[^>]*allow-same-origin/gi;

  // 1c. Tauri IPC & CustomEvent registries
  const invokedCommands = new Map(); // cmd -> [{ file, line }]
  const dispatchedEvents = new Map(); // event -> [{ file, line }]
  const listenedEvents = new Set();

  // Read Rust command registrations from lib.rs & runner.rs
  const rustCommands = new Set();
  for (const rustFile of ['lib.rs', 'runner.rs']) {
    const p = path.join(RUST_SRC_DIR, rustFile);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    // Match `module::cmd_name,` or bare `cmd_name,` inside invoke_handler![...]
    const handlerBlocks = text.match(/tauri::generate_handler!\[[\s\S]*?\]/g) ?? [];
    for (const block of handlerBlocks) {
      for (const m of block.matchAll(/([a-z0-9_]+)\s*,/g)) {
        rustCommands.add(m[1]);
      }
    }
    // Also collect Rust-emitted `solomd://` events so frontend listeners aren't misread
    for (const m of text.matchAll(/["'](solomd:\/\/[a-z0-9_:-]+)["']/g)) {
      listenedEvents.add(m[1]);
    }
  }

  // Known Tauri plugin commands (prefixed with `plugin:...`) or intentionally optional/dynamic commands
  const IPC_ALLOWLIST = new Set([
    // Plugin commands are filtered by `:` below; keep this set strictly empty unless justified.
  ]);

  // Events deliberately emitted for external scripts / optional plugins / tests
  const EVENT_ALLOWLIST = new Set([
    'solomd:saved',
    'solomd:workspace-mutated',
    'solomd:user-plugins-updated', // public broadcast for optional user plugin UI / extensions
  ]);

  for (const file of sourceFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split(/\r?\n/);

    // Check CRLF in i18n files
    if (rel(file).startsWith('app/src/i18n/') && raw.includes('\r\n')) {
      errors.push(`[i18n-lf] CRLF line endings detected in ${rel(file)} — normalize to LF`);
    }

    // Check iframe allow-same-origin
    if (iframeSandboxRe.test(raw)) {
      errors.push(`[security-sandbox] Forbidden allow-same-origin on <iframe> in ${rel(file)}`);
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Skip single-line comments
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

      if (darkHardcodeRe.test(line)) {
        errors.push(
          `[dark-theme] Hardcoded settings.theme === 'dark' at ${rel(file)}:${i + 1} — use themeFamily(settings.theme) === 'dark'`,
        );
      }
      darkHardcodeRe.lastIndex = 0;

      // #918 — Tauri production CSP omits `'unsafe-eval'`, so `eval()`, `new Function()`,
      // and `new AsyncFunction()` crash in the packaged desktop app (even when passing
      // in Node tests and `vite dev`). Only `snippet-script.ts`'s Node-only test fallback
      // is allowlisted; browser code must use `blob:` module imports.
      if (
        /\b(?:eval\s*\(|new\s+(?:Async)?Function\s*\()/.test(line) &&
        rel(file) !== 'app/src/lib/snippet-script.ts'
      ) {
        errors.push(
          `[csp-unsafe-eval] Forbidden eval()/new Function() at ${rel(file)}:${i + 1} — blocked by Tauri CSP (use blob: module import)`,
        );
      }

      // Collect `invoke('cmd_name'` or `invoke<Type>('cmd_name'`
      for (const m of line.matchAll(/\binvoke(?:<[^>]*>)?\(\s*['"]([a-z0-9_:-]+)['"]/g)) {
        const cmd = m[1];
        if (cmd.includes(':')) continue; // Tauri plugin command (e.g. plugin:fs|...)
        if (IPC_ALLOWLIST.has(cmd)) continue;
        if (!invokedCommands.has(cmd)) invokedCommands.set(cmd, []);
        invokedCommands.get(cmd).push({ file: rel(file), line: i + 1 });
      }

      // Collect dispatched `solomd:*` events
      for (const m of line.matchAll(/new\s+(?:CustomEvent|Event)\(\s*['"](solomd:[a-z0-9_-]+)['"]/g)) {
        const ev = m[1];
        if (!dispatchedEvents.has(ev)) dispatchedEvents.set(ev, []);
        dispatchedEvents.get(ev).push({ file: rel(file), line: i + 1 });
      }

      // Collect listened `solomd:*` events (including variable/const table lookups)
      for (const m of line.matchAll(/['"](solomd:[a-z0-9_-]+)['"]/g)) {
        const ev = m[1];
        if (
          line.includes('addEventListener') ||
          line.includes('removeEventListener') ||
          line.includes('listen') ||
          line.includes('const ') ||
          line.includes('EVENT')
        ) {
          listenedEvents.add(ev);
        }
      }
    }
  }

  // Verify every invoked Tauri command is registered in Rust
  for (const [cmd, locs] of invokedCommands.entries()) {
    if (!rustCommands.has(cmd)) {
      const first = locs[0];
      errors.push(
        `[tauri-ipc] Frontend invokes unregistered Rust command '${cmd}' at ${first.file}:${first.line}`,
      );
    }
  }

  // Verify every dispatched `solomd:*` event has at least one listener somewhere
  for (const [ev, locs] of dispatchedEvents.entries()) {
    if (EVENT_ALLOWLIST.has(ev)) continue;
    if (!listenedEvents.has(ev)) {
      const first = locs[0];
      errors.push(
        `[orphan-event] CustomEvent '${ev}' dispatched at ${first.file}:${first.line} has NO listener in src/`,
      );
    }
  }

  // Verify no Vue <script setup> references `props.*` before `const props = defineProps(...)`
  // (TDZ crash on mount when watch(() => props.x, ...) runs synchronously before defineProps).
  for (const file of sourceFiles) {
    if (!file.endsWith('.vue')) continue;
    const content = fs.readFileSync(file, 'utf8');
    const setupMatch = content.match(/<script\s+setup[^>]*>([\s\S]*?)<\/script>/);
    if (!setupMatch) continue;
    const body = setupMatch[1];
    const defMatch = body.match(/\bconst\s+(\w+)\s*=\s*(?:withDefaults\s*\(\s*)?defineProps\b/);
    if (!defMatch) continue;
    const propVar = defMatch[1];
    const before = body.slice(0, defMatch.index);
    const useRe = new RegExp(`\\b${propVar}\\.`);
    const hit = before.match(useRe);
    if (hit) {
      errors.push(
        `[vue-props-tdz] ${rel(file)} references '${propVar}.' before 'const ${propVar} = defineProps(...)' (causes ReferenceError on mount)`,
      );
    }
  }

  // Verify sanitize-html.ts ALLOWED_URI_REGEXP preserves markdown-it percent-encoded
  // Windows drive paths (`D:%5C...`) while still rejecting dangerous schemes (#1000).
  const sanitizePath = path.join(APP_DIR, 'src', 'lib', 'sanitize-html.ts');
  if (fs.existsSync(sanitizePath)) {
    const sanitizeSrc = fs.readFileSync(sanitizePath, 'utf8');
    const reMatch = sanitizeSrc.match(/ALLOWED_URI_REGEXP\s*=\s*\n?\s*(\/(.+)\/([a-z]*))\s*;/);
    if (!reMatch) {
      errors.push('[sanitize-win-uri] Could not locate ALLOWED_URI_REGEXP in app/src/lib/sanitize-html.ts');
    } else {
      const uriRe = new RegExp(reMatch[2], reMatch[3]);
      if (!uriRe.test('D:%5Cdata%5Cfoo.md') || !uriRe.test('d:%5cdata%5cfoo.md')) {
        errors.push(
          '[sanitize-win-uri] ALLOWED_URI_REGEXP must allow percent-encoded Windows backslash paths (D:%5C...)',
        );
      }
      if (
        uriRe.test('javascript:alert(1)') ||
        uriRe.test('vbscript:msgbox(1)') ||
        uriRe.test('data:text/html,<script>')
      ) {
        errors.push(
          '[sanitize-win-uri] ALLOWED_URI_REGEXP must reject javascript:, vbscript:, and data:text/html',
        );
      }
    }
  }

  // Verify Windows WiX MSI template preserves non-advertised file associations,
  // dedicated file_icon.ico DefaultIcon entries, .md ShellNew, ICE69 component
  // isolation, and Handlebars \\{{ escaping.
  const wixTemplatePath = path.join(APP_DIR, 'src-tauri', 'wix', 'main.wxs');
  if (fs.existsSync(wixTemplatePath)) {
    const wixSrc = fs.readFileSync(wixTemplatePath, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    if (!wixSrc.includes('icons\\file_icon.ico') || !wixSrc.includes('DefaultIcon')) {
      errors.push(
        '[wix-file-icon] app/src-tauri/wix/main.wxs must write DefaultIcon pointing to [INSTALLDIR]icons\\file_icon.ico for file associations',
      );
    }
    if (!wixSrc.includes('Advertise="no"') || !wixSrc.includes('TargetFile="Path"')) {
      errors.push(
        '[wix-file-assoc] app/src-tauri/wix/main.wxs must use non-advertised ProgId/Extension with TargetFile="Path"',
      );
    }
    if (!wixSrc.includes('Software\\Classes\\.md\\ShellNew')) {
      errors.push(
        '[wix-shellnew] app/src-tauri/wix/main.wxs must register .md\\ShellNew for Explorer "New -> Markdown Document"',
      );
    }
    const badEscapes = wixSrc.match(/(?<!\\)\\\{\{/g);
    if (badEscapes) {
      errors.push(
        `[wix-handlebars-escape] app/src-tauri/wix/main.wxs contains ${badEscapes.length} single-backslash \\{{ expression(s); use \\\\{{ so Handlebars does not eat the backslash`,
      );
    }
    const regCompMatch = wixSrc.match(/<Component\s+Id="RegistryEntries"[\s\S]*?<\/Component>/);
    if (regCompMatch) {
      // Strip optional deep_link_protocols block (unused on desktop) before checking ICE69
      const regBody = regCompMatch[0].replace(
        /\{\{#each deep_link_protocols[\s\S]*?\{\{\/each~?\}\}/g,
        '',
      );
      if (/\[[!#]Path\]/.test(regBody)) {
        errors.push(
          '[wix-ice69] Component RegistryEntries must not reference [!Path]/[#Path] across features; place those entries in Component Path',
        );
      }
    }
  }

  // Verify App Store & Google Play metadata invariants (limits, keyword hygiene,
  // zero stale V5.7 tags, and zero Apple/localized-Files-app/double-WebDAV leaks).
  const ascDir = path.join(REPO_DIR, 'app-store', 'v5');
  const sharedJsonPath = path.join(ascDir, 'shared.json');
  if (fs.existsSync(sharedJsonPath)) {
    const shared = JSON.parse(fs.readFileSync(sharedJsonPath, 'utf8'));
    const cjkLocales = new Set(['zh-Hans', 'zh-Hant', 'ja', 'ko']);
    for (const [loc, entry] of Object.entries(shared)) {
      const name = entry.name ?? '';
      const subtitle = entry.subtitle ?? '';
      const kw = entry.keywords ?? '';
      const promo = entry.promotionalText ?? '';
      if (name.length === 0 || name.length > 30) {
        errors.push(`[store-metadata] ASC ${loc} name len=${name.length} (must be 1..30)`);
      }
      if (subtitle.length === 0 || subtitle.length > 30) {
        errors.push(`[store-metadata] ASC ${loc} subtitle len=${subtitle.length} (must be 1..30)`);
      }
      if (kw.length === 0 || kw.length > 100) {
        errors.push(`[store-metadata] ASC ${loc} keywords len=${kw.length} (must be 1..100)`);
      }
      if (/[\s，、]/.test(kw) || /^,|,$|,,/.test(kw)) {
        errors.push(`[store-metadata] ASC ${loc} keywords must use comma-separated tokens without spaces/empty slots`);
      }
      const terms = kw.split(',').filter(Boolean);
      const seen = new Set();
      const nsLower = `${name} ${subtitle}`.toLowerCase();
      // Include \p{M} combining marks so Hindi matras & Thai tone marks stay intact.
      const nsTokens = new Set(nsLower.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
      for (const t of terms) {
        const tl = t.toLowerCase();
        if (seen.has(tl)) {
          errors.push(`[store-metadata] ASC ${loc} duplicate keyword '${t}'`);
        }
        seen.add(tl);
        const isCjkTerm = cjkLocales.has(loc) && /[^\x00-\x7f]/.test(tl);
        if (isCjkTerm ? nsLower.includes(tl) : nsTokens.has(tl)) {
          errors.push(`[store-metadata] ASC ${loc} keyword '${t}' duplicates name/subtitle`);
        }
      }
      if (promo.length === 0 || promo.length > 170) {
        errors.push(`[store-metadata] ASC ${loc} promotionalText len=${promo.length} (must be 1..170)`);
      }
      for (const prefix of ['ios', 'macos']) {
        const mdPath = path.join(ascDir, `${prefix}.${loc}.md`);
        if (!fs.existsSync(mdPath)) {
          errors.push(`[store-metadata] Missing app-store/v5/${prefix}.${loc}.md`);
          continue;
        }
        const desc = fs.readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n').trim();
        if (desc.length === 0 || desc.length > 4000) {
          errors.push(`[store-metadata] ASC ${prefix}.${loc}.md len=${desc.length} (must be 1..4000)`);
        }
        if (/\b(?:V5\.[0-7]|v5\.[0-7])\b/.test(desc)) {
          errors.push(`[store-metadata] ASC ${prefix}.${loc}.md contains stale v5.0–5.7 version tag`);
        }
      }
    }
  }

  const playListingsDir = path.join(REPO_DIR, 'app-store', 'google-play', 'listings');
  if (fs.existsSync(playListingsDir)) {
    const appleLeakRe = /(?<![A-Za-z])(?:iPhone|iPad|iCloud)/i;
    const localizedFilesLeakRe =
      /(?:der\s+Dateien-App|l['’]app\s+Fichiers|de\s+la\s+app\s+Archivos|la\s+app\s+Archivos|nell['’]app\s+File\b|「ファイル」\s*App|파일\s*앱|in\s+de\s+app\s+Bestanden|w\s+aplikacji\s+Pliki|no\s+app\s+Arquivos|в\s+приложении\s*«Файлы»|i\s+appen\s+Filer|Dosyalar\s+uygulamasındaki|у\s+застосунку\s*«Файли»|appen\s+Arkiver|Files\s*ऐप|aplikasi\s+File\b|aplica[cç][aã]o\s+Ficheiros|แอปไฟล์\s*\(Files\)|ứng\s+dụng\s+Tệp|「文件」\s*App|「檔案」\s*App|تطبيق\s*«الملفات»|באפליקציית\s*קבצים|aplikaci\s+Soubory|Tiedostot-sovelluksessa|Filer-appen|a\s+l['’]app\s+Arxius|în\s+aplicația\s+Fișiere|a\s+Fájlok\s+appban|στην\s+εφαρμογή\s+Αρχεία|aplikácii\s+Súbory|aplikasi\s+Fail|aplikaciji\s+Datoteke)/i;
    const doubleWebdavRe = /\bWebDAV\s*[,،、・·و]\s*WebDAV\b/i;
    const grammarBadRe =
      /(?:\bthe\s+device\s+storage\b|\bde\s+le\s+stockage\s+local\b|\bde\s+el\s+almacenamiento\s+local\b|Android\s+위한|\bmuistiinpanoille\s+Android\.|\bmunkaterület\s+Android\.)/i;
    const playLimits = [
      ['title.txt', 30],
      ['short_description.txt', 80],
      ['full_description.txt', 4000],
    ];
    for (const entry of fs.readdirSync(playListingsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const [fname, maxLen] of playLimits) {
        const fp = path.join(playListingsDir, entry.name, fname);
        if (!fs.existsSync(fp)) {
          errors.push(`[store-metadata] Missing Google Play file ${entry.name}/${fname}`);
          continue;
        }
        const text = fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n').trim();
        if (text.length === 0 || text.length > maxLen) {
          errors.push(`[store-metadata] Google Play ${entry.name}/${fname} len=${text.length} limit=${maxLen}`);
        }
        if (appleLeakRe.test(text)) {
          errors.push(`[store-metadata] Google Play ${entry.name}/${fname} leaks Apple platform term`);
        }
        if (localizedFilesLeakRe.test(text)) {
          errors.push(`[store-metadata] Google Play ${entry.name}/${fname} leaks localized Apple Files app`);
        }
        if (doubleWebdavRe.test(text)) {
          errors.push(`[store-metadata] Google Play ${entry.name}/${fname} has doubled WebDAV artifact`);
        }
        if (grammarBadRe.test(text)) {
          errors.push(`[store-metadata] Google Play ${entry.name}/${fname} has broken adaptation grammar`);
        }
      }
    }
  }

  // Verify Rust source files never rely on `Path::is_relative()`, which returns
  // `true` on Windows for rooted paths (`/Users/...`, `\Users\...`) and
  // drive-relative paths (`C:foo`). Inspect `Component` variants instead.
  const rustFiles = walkFiles(RUST_SRC_DIR, (_full, name) => name.endsWith('.rs'));
  for (const rfile of rustFiles) {
    const rawRust = fs
      .readFileSync(rfile, 'utf8')
      // Preserve line count while stripping /* ... */ block comments
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    const rlines = rawRust.split(/\r?\n/);
    for (let i = 0; i < rlines.length; i += 1) {
      const codeOnly = rlines[i]
        .replace(/\/\/.*$/, '')
        .replace(/"(?:\\.|[^"\\])*"/g, '""');
      if (/(?:\.|Path(?:Buf)?::)is_relative\s*\(/.test(codeOnly)) {
        errors.push(
          `[rust-win-relative] Avoid Path::is_relative() at ${rel(rfile)}:${i + 1} — on Windows "/foo" and "C:foo" report is_relative() == true; validate Component variants instead`,
        );
      }
    }
  }

  console.log(
    `    Checked ${sourceFiles.length} source files | ${invokedCommands.size} Tauri IPC commands | ${dispatchedEvents.size} custom events`,
  );
}

async function checkGoldenCorpus() {
  console.log('\n==> [2/5] Golden Markdown Corpus Smoke Test (LaTeX, Tables, Callouts, URLs)');
  const corpusDirs = [
    path.join(SRC_DIR, 'assets', 'welcome'),
    path.join(REPO_DIR, 'testfile'),
  ];
  const mdFiles = [];
  for (const d of corpusDirs) {
    walkFiles(d, (_f, name) => name.endsWith('.md'), mdFiles);
  }
  if (mdFiles.length === 0) {
    warnings.push('No golden corpus markdown files found');
    return;
  }

  // Run corpus check in a child Node process using the same TS strip-types + register hook as tests
  const checkerCode = `
    import fs from 'node:fs';
    import { renderMarkdown } from './src/lib/markdown.ts';
    import { loadKatex } from './src/lib/render-deps.ts';
    import { parseNoteMindmap } from './src/lib/note-mindmap.ts';

    await loadKatex();
    const files = JSON.parse(process.argv[1]);
    let failed = 0;
    for (const file of files) {
      const md = fs.readFileSync(file, 'utf8');
      const html = renderMarkdown(md);
      const katexErrors = (html.match(/class="katex-error"/g) || []).length;
      if (katexErrors > 0) {
        console.error('[corpus-katex] ' + file + ' produced ' + katexErrors + ' .katex-error element(s)');
        failed++;
      }
      const attrZwsp = html.match(/(?:href|src)="[^"]*\\u200B[^"]*"/g);
      if (attrZwsp) {
        console.error('[corpus-zwsp] ' + file + ' leaked ZWSP into URL/src attribute: ' + attrZwsp[0]);
        failed++;
      }
      // Also verify whole-note mindmap parser never throws on real documents
      parseNoteMindmap(md, file);
    }
    console.log('    Verified ' + files.length + ' real Markdown documents (0 katex-error, 0 URL ZWSP leaks, 0 parser throws)');
    if (failed > 0) process.exit(1);
  `;

  const res = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      './scripts/test-register.mjs',
      '--input-type=module',
      '-e',
      checkerCode,
      JSON.stringify(mdFiles),
    ],
    { cwd: APP_DIR, stdio: 'inherit' },
  );
  if (res.status !== 0) {
    errors.push('Golden Markdown corpus smoke test failed');
  }
}

function runFrontendTests() {
  const testFiles = walkFiles(SRC_DIR, (_f, name) => name.endsWith('.test.ts')).sort();
  return runStep(
    `[3/5] Frontend Unit Tests (${testFiles.length} test files)`,
    process.execPath,
    ['--test', '--experimental-strip-types', '--import', './scripts/test-register.mjs', ...testFiles],
    APP_DIR,
  );
}

const ENTRY_JS_BUDGET_BYTES = 3.5 * 1024 * 1024;
const ENTRY_CSS_BUDGET_BYTES = 450 * 1024;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractTagAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

function checkBundleBudgets() {
  const distDir = path.join(APP_DIR, 'dist');
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    errors.push('[bundle-budget] dist/index.html missing after build');
    return;
  }
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const entryJsMatches = [];
  for (const m of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = m[0];
    const type = extractTagAttr(tag, 'type').toLowerCase();
    const src = extractTagAttr(tag, 'src');
    if (type === 'module' && src.endsWith('.js')) entryJsMatches.push(src);
  }
  const entryCssMatches = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const relVal = extractTagAttr(tag, 'rel').toLowerCase().split(/\s+/);
    const href = extractTagAttr(tag, 'href');
    if (relVal.includes('stylesheet') && href.endsWith('.css')) entryCssMatches.push(href);
  }

  if (entryJsMatches.length === 0) {
    errors.push('[bundle-budget] Could not locate entry module script in dist/index.html');
    return;
  }
  if (entryCssMatches.length === 0) {
    errors.push('[bundle-budget] Could not locate entry stylesheet link in dist/index.html');
    return;
  }

  let totalEntryJs = 0;
  for (const href of entryJsMatches) {
    const filePath = path.join(distDir, href.replace(/^\/+/, ''));
    if (!fs.existsSync(filePath)) {
      errors.push(`[bundle-budget] Entry JS missing on disk: ${href}`);
      continue;
    }
    totalEntryJs += fs.statSync(filePath).size;
  }

  let totalEntryCss = 0;
  for (const href of entryCssMatches) {
    const filePath = path.join(distDir, href.replace(/^\/+/, ''));
    if (!fs.existsSync(filePath)) {
      errors.push(`[bundle-budget] Entry CSS missing on disk: ${href}`);
      continue;
    }
    totalEntryCss += fs.statSync(filePath).size;
  }

  // Verify every non-English SoloMD locale pack was code-split into its own
  // Vite chunk (exact `<loc>-<8-char-hash>.js` and >= 50 KB so Excalidraw's
  // small regional locale chunks like `ar-SA-*.js` can never false-pass).
  const assetsDir = path.join(distDir, 'assets');
  const assetFiles = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
  const localeFiles = fs
    .readdirSync(path.join(SRC_DIR, 'i18n'))
    .filter((f) => f.endsWith('.ts') && f !== 'index.ts' && f !== 'en.ts')
    .map((f) => f.slice(0, -3));
  const MIN_SOLOMD_LOCALE_BYTES = 50 * 1024;
  const missingLazyChunks = localeFiles.filter((loc) => {
    const exactRe = new RegExp(`^${escapeRegExp(loc)}-[A-Za-z0-9_-]{8}\\.js$`);
    return !assetFiles.some((af) => {
      if (!exactRe.test(af)) return false;
      try {
        return fs.statSync(path.join(assetsDir, af)).size >= MIN_SOLOMD_LOCALE_BYTES;
      } catch {
        return false;
      }
    });
  });

  const jsMb = (totalEntryJs / (1024 * 1024)).toFixed(2);
  const jsBudgetMb = (ENTRY_JS_BUDGET_BYTES / (1024 * 1024)).toFixed(2);
  const cssKb = (totalEntryCss / 1024).toFixed(1);
  const cssBudgetKb = (ENTRY_CSS_BUDGET_BYTES / 1024).toFixed(0);
  console.log(
    `    Bundle Budget: Entry JS ${jsMb} MB / ${jsBudgetMb} MB | Entry CSS ${cssKb} KB / ${cssBudgetKb} KB | Lazy i18n chunks ${localeFiles.length - missingLazyChunks.length}/${localeFiles.length}`,
  );

  if (totalEntryJs > ENTRY_JS_BUDGET_BYTES) {
    errors.push(
      `[bundle-budget] Entry JS bundle (${jsMb} MB) exceeded ${jsBudgetMb} MB ceiling — check for accidental eager imports of locales or heavy libraries`,
    );
  }
  if (totalEntryCss > ENTRY_CSS_BUDGET_BYTES) {
    errors.push(
      `[bundle-budget] Entry CSS bundle (${cssKb} KB) exceeded ${cssBudgetKb} KB ceiling`,
    );
  }
  if (missingLazyChunks.length > 0) {
    errors.push(
      `[bundle-budget] ${missingLazyChunks.length} locale pack(s) were not code-split into lazy chunks: ${missingLazyChunks.slice(0, 8).join(', ')}`,
    );
  }
}

function runTypecheckOrBuild() {
  if (MODE_FAST) {
    return runStep(
      '[4/5] TypeScript Typecheck (vue-tsc --noEmit)',
      'npx',
      ['vue-tsc', '--noEmit'],
      APP_DIR,
    );
  }
  const ok = runStep(
    '[4/5] TypeScript Typecheck & Vite Production Build (npm run build)',
    'npm',
    ['run', 'build'],
    APP_DIR,
  );
  if (ok) {
    checkBundleBudgets();
  }
  return ok;
}

function runRustGate() {
  const rustDir = path.join(APP_DIR, 'src-tauri');
  const okCheck = runStep(
    '[5/5] Rust Desktop Binary Check (cargo check --bin SoloMD)',
    'cargo',
    ['check', '--bin', 'SoloMD'],
    rustDir,
  );
  if (!okCheck) return false;
  const okBinTests = runStep(
    '[5/5] Rust Desktop Binary Test Check (cargo check --bin SoloMD --tests)',
    'cargo',
    ['check', '--bin', 'SoloMD', '--tests'],
    rustDir,
  );
  if (!okBinTests) return false;
  return runStep(
    '[5/5] Rust Library Unit Tests (cargo test --lib)',
    'cargo',
    ['test', '--lib'],
    rustDir,
  );
}

async function main() {
  const started = Date.now();
  checkStaticInvariants();
  await checkGoldenCorpus();

  if (!MODE_STATIC_ONLY) {
    runFrontendTests();
    runTypecheckOrBuild();
    if (!MODE_FAST) {
      runRustGate();
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  if (warnings.length > 0) {
    console.log('\nWarnings:');
    for (const w of warnings) console.log(`  - ${w}`);
  }
  if (errors.length > 0) {
    console.error(`\n❌ Quality Gate FAILED (${errors.length} error(s) in ${elapsed}s):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`\n✅ SoloMD Quality Gate PASSED in ${elapsed}s!`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
