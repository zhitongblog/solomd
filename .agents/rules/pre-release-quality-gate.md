---
trigger: always_on
description: Mandatory 4-Layer Watchdog Gate (Static Invariants + Adversarial Code Review + Automated Verification + Regression Flywheel) for SoloMD
---

# SoloMD Four-Layer Quality Watchdog ("四层看门机制")

Before declaring **ANY** feature or bugfix batch complete, committing, or cutting a release, you MUST pass **ALL FOUR LAYERS** below. Never rely solely on "the happy path compiles".

---

## Layer 1 — Automated Static Invariants & Golden Corpus (`npm run gate:static`)

Run `cd app && node scripts/quality-gate.mjs --static` (cross-platform: Windows / macOS / Linux). It enforces zero-drift invariants automatically:

1. **Tauri IPC Contract**: Every frontend `invoke('cmd')` MUST exist in Rust `generate_handler![]` (`runner.rs` / `lib.rs`), and shared commands MUST keep `lib.rs` ↔ `runner.rs` parity.
2. **Event Bus Closure**: Every `window.dispatchEvent(new CustomEvent('solomd:...'))` MUST have at least one active listener in `src/` (eliminates silent dead-event bugs like typos or renamed handlers).
3. **All 5 Dark Themes**: NEVER hardcode `settings.theme === 'dark'`. Always use `themeFamily(settings.theme) === 'dark'`.
4. **Sandbox Security**: NEVER put `allow-same-origin` on rendered HTML preview `<iframe>`s.
5. **35-Locale i18n Integrity, Lazy Splitting & LF Normalization**: All `app/src/i18n/*.ts` files MUST keep LF line endings and complete keys across all locales; only `en` is statically imported into the entry bundle, while all other locales stay dynamically code-split.
6. **Golden Markdown Corpus Smoke Test**: Every `.md` file in `app/src/assets/welcome/` and `testfile/` MUST render via `renderMarkdown()` with **0 `.katex-error`**, **0 `\u200B` leaks in `href`/`src`**, and **0 parser throws** (including `parseNoteMindmap`).
7. **Bundle Size & Performance Budget Gate (Regular Automated Test)**:
   - Entry JS bundle (`dist/assets/index-*.js`) MUST stay `<= 3.50 MB` and Entry CSS `<= 450 KB` with all non-English locale packs verified as separate lazy chunks (`quality-gate.mjs` Stage 4).
   - Frontend stress benchmarks (`app/src/lib/perf-bench.test.ts` + `perf-guards.test.ts`) and Rust 1,000-note scaling benchmark (`workspace_index::tests::scan_entries_scales_linearly_on_1000_notes_with_junk_dirs`) run automatically inside every `npm run gate`.
   - Before major desktop releases or performance fixes, run the runtime CPU/RAM smoke probe (`cd app && npm run perf:smoke -- --attach` or `--win-host Alex@DESKTOP-ACJIQDA.local`) confirming idle CPU `<= 2.0%` and SoloMD process-tree WorkingSet `<= 360 MB`.

---

## Layer 2 — Mandatory Independent Adversarial Code Review (Before Declaring Done)

The author context MUST NOT self-certify a multi-file change. After implementing changes, spawn an independent read-only adversarial Code Review subagent over the full `git diff` targeting SoloMD's 6 highest-frequency hidden bug classes:

1. **Async / Timer Races**:
   - Re-check live tab state (`id`, `filePath`, cleanliness) AFTER every `await` (e.g. `read_file`, clipboard, sync) and flush debounced editor edits (`solomd:flush-content-sync`) first.
   - Guard delayed `rAF` / `setTimeout` scroll/focus callbacks with a monotonic sequence counter + `tab.id` check + `onBeforeUnmount` cleanup.
2. **Data Loss & Lifecycle Integrity**:
   - Never let repeat-close safety valves bypass `UnsavedDialog` when IPC is alive.
   - Never destroy an active interactive widget (tldraw / mindmap / table editor) mid-edit via unstable `WidgetType.eq()`.
   - Never let auxiliary windows overwrite main window's split layout (`tiles.persist()`).
   - Whole-note structured views (e.g. Mindmap View) MUST mutate only exact heading/list line ranges and NEVER drop frontmatter, prose, tables, code blocks, or LaTeX.
3. **Five-Surface Feature Parity**:
   - Every editing/rendering/folding/view-mode change MUST check all 5 surfaces: **CodeMirror Live Edit**, **CodeMirror Source**, **Windows Plain-Block Editor (`usePlainWindowsEditor`)**, **Preview / Reading Mode**, and **Mindmap View**.
   - Adding a `ViewMode` MUST audit `Editor.vue` (`activeEditorViewMode`), `PaneContent.vue`, `Toolbar.vue` (`.seg` `--seg-n`), `App.vue` (`showFormatBar`), `KeyboardBar.vue`, `useShortcuts.ts`, `app-menu.ts`, and `SettingsPanel.vue`.
4. **Multi-Device Sync State Machine (`webdav_sync.rs`, `useGithubSync.ts`, `FileTree.vue`)**:
   - Exclude local artifacts (`* (冲突副本 *).*`, `.lnk`, temp files) from upload.
   - Every pre-action cloud check MUST have a hard timeout (`<= 4s`), skip cleanly when offline (`navigator.onLine === false`), and scope strictly via `resolveSyncTargetFolder(...)`.
   - Encrypted mode AEAD binds `local_rel` as AAD + nonce input — never server-side `MOVE` `.enc` files without preserving decryption compatibility.
   - Any sync state-machine change MUST include a Rust unit test simulating two clients / offline rename / conflict / fallback.
5. **Shortcuts, Focus & IME Safety**:
   - Guard custom key handlers against `e.isComposing || e.keyCode === 229`.
   - Modal overlays MUST handle `Escape` even when focus stayed on the editor behind the modal, and clean up `window` listeners on `blur` + `onBeforeUnmount`.
   - Shortcut recorder MUST forbid bare unmodified keys, Shift-only typing keys, and OS clipboard/undo chords.
6. **Cross-Platform & Export Consistency**:
   - Print / PDF light mode overrides both `html` and `body` + `@page`.
   - macOS WKWebView pointer drags use `>= 8px` threshold + `(e.buttons & 1) === 0` abort + `pointercancel`.
   - Copy / Export pipelines (Preview Copy, Word Copy, HTML, PDF, DOCX, TextBundle) strip UI chrome (fold buttons, badges, copy buttons) and preserve paths containing spaces/parentheses.

---

## Layer 3 — Full Automated Gate & Git / CI Enforcement

Before committing or cutting a release, run the single unified gate command:

- **Full Gate (Windows / macOS / Linux)**:
  ```bash
  cd app && npm run gate
  ```
  Runs all 5 stages with **0 errors and 0 warnings**:
  1. Static Invariant Audit (`quality-gate.mjs`)
  2. Golden Markdown Corpus Smoke Test
  3. Full Frontend Unit Tests (`node --test` across all `src/**/*.test.ts`, including `perf-guards.test.ts` & `perf-bench.test.ts`)
  4. TypeScript Typecheck, Production Bundle & Bundle Size Budget Gate (`vue-tsc --noEmit && vite build`, entry JS `<= 3.5 MB`, lazy i18n chunk verification)
  5. Rust Desktop Check & Unit Tests (`cargo check --bin SoloMD && cargo test --lib`, including 1,000-note workspace index scaling benchmark)

- **Local Git `pre-push` Hook** (one-time install per machine):
  ```bash
  node scripts/install-git-hooks.mjs
  ```
  Automatically runs `npm run gate:fast` before every `git push`.

- **GitHub Actions CI (`.github/workflows/tests.yml`)** & **Release Script (`./scripts/pre-release-gate.sh`)**:
  Both enforce `quality-gate.mjs --static`, full frontend + Rust tests, and `npm run build` on every push/PR/release.

- **Release Asset Parity**: Whenever touching updater or release scripts, verify exact filenames via `gh release view --json assets --jq '.assets[].name'`.

---

## Layer 4 — Zero-Repeat Regression Flywheel ("一个 Bug = 一条永久守卫")

Every user-reported bug MUST produce:
1. A minimal reproduction unit test in `app/src/lib/v*.test.ts` or `app/src-tauri/src/*.rs`.
2. If the bug represents a **systemic class** (e.g., dead event, missing IPC, theme hardcode, LaTeX corpus breakage, sync race), add a permanent invariant rule to `app/scripts/quality-gate.mjs` or a golden fixture so the entire bug class can never ship a second time.
