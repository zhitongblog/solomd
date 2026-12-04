---
trigger: always_on
description: Mandatory pre-commit & pre-release bug prediction audit and quality gate for SoloMD (synced across Windows & macOS via Git)
---

# SoloMD Pre-Release Quality Gate & Bug Prediction Audit

Before finishing any bugfix/feature batch or cutting a release (especially before switching to Mac to run `./scripts/release.sh`), **ALWAYS** perform this adversarial self-audit and verification gate. Never rely solely on "the happy path compiles".

## 1. Adversarial Bug Prediction Checklist (Audit Your Own Diff First)

Review `git diff` line by line against SoloMD's highest-frequency regression classes:

1. **Multi-Device Sync State Machine (`webdav_sync.rs`, `useGithubSync.ts`, `WebdavSyncSettings.vue`, `FileTree.vue`)**
   - **No local artifacts leaked to cloud**: Ensure conflict copies (`* (冲突副本 *).*`), temp files, `.lnk` files, and internal metadata are excluded by `should_sync_file` and never uploaded.
   - **No UI freeze on slow/offline networks**: Every pre-action cloud check (e.g. pre-rename freshness check) MUST have a hard timeout (`<= 4s`), fail open gracefully (push-time conflict protection remains the backstop), and be scoped strictly via `resolveSyncTargetFolder(...)` so unregistered folders incur zero network overhead.
   - **No dual-live ("多活") or resurrection**: Any change touching push/pull/rename/delete MUST add a Rust state-machine unit test simulating two workspaces (`PC A` + `PC B`): `edit/rename/delete -> concurrent edit -> push blocked -> pull reconciled -> push clean`.

2. **All 5 Dark Themes & Print / Export Canvas**
   - **Never hardcode `settings.theme === 'dark'`**: SoloMD has 5 dark themes (`dark`, `nord`, `solarized-dark`, `monokai`, `dracula`). Always use `themeFamily(settings.theme) === 'dark'`.
   - **Print / PDF page margins**: Chromium/WebView2 paints `@page` margins from `<html>`'s `color-scheme` and background canvas, not just `<body>`. Any light-print rule MUST override both `html` and `body` (`color-scheme: light !important; background: #ffffff !important`) and `@page { background: #ffffff }`.

3. **Cross-Platform WebView & Input Differences (Windows / macOS / Linux)**
   - **Windows (WebView2)**: Verify non-integer DPI (125%/150%), `usePlainWindowsEditor`, frameless titlebar hit-testing, and `PrintToPdf`.
   - **macOS (WKWebView)**: Guard custom pointer drags with Euclidean threshold (`>= 8px`) + hold/fast threshold + `(e.buttons & 1) === 0` abort + `@pointercancel` cleanup so external Magic Trackpad tap-to-click never turns into phantom drags or drops `click` events.
   - **Linux (WebKitGTK)**: Preserve glibc 2.28 compatibility and respect installation package type (`.deb` / `.rpm` / `.flatpak` / `.AppImage`).

4. **Release Asset Filenames & Updater Parity**
   - Whenever touching updater download logic, build scripts, or website download links, ALWAYS cross-check exact filenames against the previous GitHub Release via:
     ```bash
     gh release view --json assets --jq '.assets[].name'
     ```
     Double-check architecture/separator quirks (`amd64.deb` vs `arm64.deb` vs `x86_64.rpm` vs `aarch64.rpm` vs `amd64.AppImage` vs `aarch64.AppImage` vs `x86_64.flatpak` vs `x64_en-US.msi`).

5. **Security & Sandboxing**
   - Any rendered user HTML preview (`HtmlPreview.vue`) MUST use `<iframe srcdoc sandbox="">` (or opt-in `sandbox="allow-scripts"`) and MUST **NEVER** include `allow-same-origin`.

## 2. Mandatory Automated Verification Gate

Before committing or running `./scripts/release.sh` (on Windows or Mac), ALL of the following MUST pass with **0 errors and 0 warnings**:

- **GitHub Issue Re-check**: `gh issue list --repo zhitongblog/solomd --state open --limit 15` (confirm no newly reported critical regression slipped in).
- **Rust Unit Tests**: `cd app/src-tauri && cargo test --lib`
- **Rust Binary Check (target platform)**: `cd app/src-tauri && cargo check --bin SoloMD`
- **Full Frontend Unit Tests** (includes `lib.rs` ↔ `runner.rs` Tauri command parity & 15-locale i18n parity):
  - macOS / Linux: `./scripts/pre-release-gate.sh` (runs all checks in one command)
  - Windows: run `node --test --experimental-strip-types --import ./scripts/test-register.mjs` over all `app/src/**/*.test.ts` + `npm run build`
- **Production Typecheck & Bundle**: `cd app && npm run build` (`vue-tsc --noEmit && vite build`)
