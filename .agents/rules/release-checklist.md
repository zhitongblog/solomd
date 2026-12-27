---
trigger: always_on
description: Mandatory end-to-end SoloMD release checklist — never stop after ./scripts/release.sh
---

# SoloMD Mandatory Release Checklist

When the user asks to `release` a new version (e.g. `X.Y.Z`), **NEVER** consider the release finished after merely running `./scripts/release.sh X.Y.Z` or pushing the Git tag!

 Why:
1. `./scripts/release.sh X.Y.Z` only bumps the version and triggers GitHub Actions (`release.yml`), which builds Windows + Linux + Clipper + MCP Linux/Win and creates a **Draft** GitHub Release (`draft: true`).
2. Meanwhile, pushing `web/` with `VERSION = 'X.Y.Z'` updates `solomd.app` download links immediately via Cloudflare Pages. If the GitHub Release remains a **Draft** or lacks the locally built macOS `.dmg` and Android `.apk` assets, **all download buttons on `solomd.app` will 404**!

## Required End-to-End Steps for Every Release (`vX.Y.Z`)

0. **Pre-Release Quality Gate & Adversarial Bug Audit (Mandatory Before Tagging!)**:
   - Follow `.agents/rules/pre-release-quality-gate.md` to audit the diff against high-risk regression classes (sync state machine & conflict-copy exclusion, 4s network timeouts, all 5 dark themes via `themeFamily()`, print `@page` canvas, macOS Trackpad pointer guards, exact Release asset filenames).
   - Run the one-command local verification gate on Mac (verifies macOS Rust compilation, all Rust tests, all frontend tests including `lib.rs`/`runner.rs` command parity & 15-locale i18n parity, and `npm run build`):
     ```bash
     ./scripts/pre-release-gate.sh
     ```
   - Re-check newly opened GitHub issues before cutting the tag:
     ```bash
     gh issue list --repo zhitongblog/solomd --state open --limit 15
     ```
   - Only proceed to Step 1 when all tests, typechecks, and `cargo check --bin SoloMD` pass with **0 errors**.

1. **Commit Code Changes Only (DO NOT Update `web/` Yet!)**:
   - Commit all `app/`, `mcp-server/`, and `scripts/` changes so the working tree is clean.
   - **CRITICAL**: Do **NOT** bump `VERSION` in `web/` before Step 6! Pushing `web/` to `main` early will cause Cloudflare Pages (or any early build) to point `solomd.app` download buttons at `vX.Y.Z` before the GitHub Release and Gitee mirror assets exist.

2. **Bump Version & Push Tag**:
   - Run `./scripts/release.sh X.Y.Z` to bump `app/package.json`, `app/src-tauri/Cargo.toml`, `app/src-tauri/tauri.conf.json`, `mcp-server/Cargo.toml`, `mcp-server/mcpb/manifest.json`, and `scripts/solomd`, tag `vX.Y.Z`, and push to `origin`.

3. **Wait for GitHub Actions `Release` Workflow to Create the Release & Build Local Assets**:
   - Build the signed & notarized macOS universal DMG locally:
     ```bash
     ./scripts/build-mac.sh
     ```
     Output: `app/src-tauri/target/universal-apple-darwin/release/bundle/dmg/SoloMD_X.Y.Z_universal.dmg`
   - Build the signed Android APKs & AAB locally:
     ```bash
     ./scripts/build-android.sh
     ```
     Outputs in `dist-android/`:
     - `SoloMD_X.Y.Z_universal.apk`
     - `SoloMD_X.Y.Z_arm64-v8a.apk`
     - `SoloMD_X.Y.Z_armeabi-v7a.apk`
     - `SoloMD_X.Y.Z_x86_64.apk`
     - `SoloMD_X.Y.Z.aab`
   - Build the Skill Pack & MCPB bundle (once CI's `solomd-mcp-win-x64.zip` and `solomd-mcp-linux-x64.tar.gz` are uploaded to `vX.Y.Z`):
     ```bash
     ./scripts/build-skill-pack.sh
     ./scripts/build-mcpb.sh X.Y.Z
     ```

4. **Upload All Local Assets & Regenerate `SHA256SUMS.txt`**:
   ```bash
   ./scripts/upload-release-assets.sh vX.Y.Z \
     app/src-tauri/target/universal-apple-darwin/release/bundle/dmg/SoloMD_X.Y.Z_universal.dmg \
     dist-android/SoloMD_X.Y.Z_universal.apk \
     dist-android/SoloMD_X.Y.Z_arm64-v8a.apk \
     dist-android/SoloMD_X.Y.Z_armeabi-v7a.apk \
     dist-android/SoloMD_X.Y.Z_x86_64.apk \
     dist-android/SoloMD_X.Y.Z.aab \
     dist/solomd-skills-vX.Y.Z.zip \
     dist/solomd-mcp-X.Y.Z.mcpb
   ./scripts/checksums.sh vX.Y.Z
   ```

5. **Publish (Undraft) the GitHub Release, Bump Package Managers & Verify Download Links**:
   - Update the release notes (always include a brief closing gratitude line thanking community contributors & anonymous WeChat/Alipay/App Store/Google Play supporters!) and set `--draft=false --latest`:
     ```bash
     gh release edit vX.Y.Z --draft=false --latest --title "SoloMD vX.Y.Z" --notes-file <notes.md>
     ```
   - Verify with `gh release view vX.Y.Z` that the release is **Published (Latest)** (NOT `Draft`) and that all assets (`.dmg`, `.msi`, `-portable.zip`, `.deb`, `.rpm`, `.AppImage`, `.apk`, `.aab`, `.mcpb`, `SHA256SUMS.txt`) are present.
   - Bump Homebrew tap, Chocolatey, Winget PR, and verify Scoop Extras:
     ```bash
     ./scripts/bump-package-managers.sh X.Y.Z
     ```

6. **Sync to Gitee & AtomGit China Mirrors, THEN Update & Deploy Website (`web/`)**:
   - First sync all release assets to Gitee & AtomGit:
     ```bash
     ./scripts/release-to-gitee.sh vX.Y.Z
     ./scripts/release-to-atomgit.sh vX.Y.Z
     ```
   - **Only AFTER GitHub Release is Published (Latest) and Gitee/AtomGit mirrors are synced**, update `web/`:
     - Add the `vX.Y.Z` changelog entry to `web/src/data/whats-new/zh.ts` and `web/src/data/whats-new/en.ts`.
     - Bump the version string in `web/src/components/Header.astro`, `web/src/components/Download.astro`, `web/src/components/Hero.astro`, `web/src/components/FactPack.astro`, `web/src/layouts/Layout.astro`, `web/src/i18n/translations.ts`, and `web/src/data/whats-new/{de,es,fr}.ts`.
     - Commit `web/`, push `main`, and deploy to Cloudflare Pages:
     ```bash
     pnpm --dir web build && (cd web && npx wrangler pages deploy dist --project-name solomd --branch main)
     ```

7. **Build, Upload & Submit to Apple App Store & Google Play (iOS — Mac App Store PAUSED While Review Pending)**:
   - Prepare localized release notes in `app-store/release-notes/X.Y.Z/` for **every locale configured in `app-store/v5/shared.json`** (all 39/39 official Apple App Store locales: `ar-SA`, `ca`, `cs`, `da`, `de-DE`, `el`, `en-AU`, `en-CA`, `en-GB`, `en-US`, `es-ES`, `es-MX`, `fi`, `fr-CA`, `fr-FR`, `he`, `hi`, `hr`, `hu`, `id`, `it`, `ja`, `ko`, `ms`, `nl-NL`, `no`, `pl`, `pt-BR`, `pt-PT`, `ro`, `ru`, `sk`, `sv`, `th`, `tr`, `uk`, `vi`, `zh-Hans`, `zh-Hant`).
   - Whenever new languages or store metadata are added, run `asc-apply-metadata.py` BEFORE `submit-for-review.sh` so App Store Connect creates the new locale listings automatically, and regenerate Google Play listings via `python3 scripts/sync-google-play-listings.py`:
     ```bash
     ./scripts/asc-apply-metadata.py --platform ios --version X.Y.Z --dir app-store/v5
     python3 scripts/sync-google-play-listings.py
     ```
   - **CRITICAL (Mac App Store Review Queue Guard)**: Do **NOT** run `build-mas.sh`, `submit-mas.sh`, or `submit-for-review.sh --platform macos` while a previous Mac App Store submission is still unapproved (`WAITING_FOR_REVIEW` / `IN_REVIEW`), because re-submitting resets Apple's macOS review queue! Standalone macOS DMG (`build-mac.sh`) and Homebrew continue releasing normally. Only submit macOS MAS again when the user explicitly confirms the previous MAS version has been approved.
   - Build, upload, and submit iOS `.ipa`:
     ```bash
     ./scripts/build-ios.sh && ./scripts/submit-ios.sh
     ./scripts/submit-for-review.sh --platform ios --version X.Y.Z --notes-dir app-store/release-notes/X.Y.Z --yes
     ```
   - Only when explicitly requested by the user after prior MAS approval, also run macOS MAS:
     ```bash
     ./scripts/asc-apply-metadata.py --platform macos --version X.Y.Z --dir app-store/v5
     ./scripts/build-mas.sh && ./scripts/submit-mas.sh
     ./scripts/submit-for-review.sh --platform macos --version X.Y.Z --notes-dir app-store/release-notes/X.Y.Z --yes
     ```

8. **Post-Release Live Website Download Verification (`solomd.app` — macOS / Windows / Linux)**:
   - After deploying `web/` to Cloudflare Pages, fetch the live download page (`https://solomd.app/` & `https://solomd.app/zh/`) and extract every `vX.Y.Z` download URL across **macOS** (`.dmg`), **Windows** (`.msi`, `-portable.zip`), and **Linux** (`.AppImage`, `.deb`, `.rpm`, `.flatpak`) on both **GitHub Releases** and **China Mirrors (Gitee / AtomGit)**.
   - Verify with `curl -fsIL` (following redirects) that **every single link returns HTTP 200** with a real non-zero `Content-Length` (> 1 MB for desktop installers), and spot-download + verify SHA256 against `SHA256SUMS.txt` on macOS, Windows, and Linux artifacts so users NEVER hit a 404 or truncated download on `solomd.app`.


