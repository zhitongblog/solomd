# SoloMD Agent Guidelines

These rules apply to AI agents working on SoloMD (`/Volumes/Dev/code/notebook`).

## Repository Layout

- `app/`: Tauri v2 desktop app & Vue 3 frontend (`pnpm`, `app/pnpm-lock.yaml`).
- `app/src-tauri/`: Rust backend for the desktop/mobile app (`SoloMD` binary).
- `web/`: Official website (`solomd.app`, `pnpm`).
- `mcp-server/`: MCP server package.
- `app-store/`, `fastlane/`, `packaging/`: Store metadata and packaging configs.

## Core Conventions

1. **All 5 Dark Themes**: Never check `settings.theme === 'dark'`. Always use `themeFamily(settings.theme) === 'dark'`.
2. **i18n (35 locales)**: Keep `app/src/i18n/*.ts` files in **LF** line endings and preserve key parity across all locales. Only `en` is statically imported; all other locales must stay dynamically code-split.
3. **Tauri IPC Parity**: Every frontend `invoke('cmd')` must be registered in Rust `generate_handler![]` across both `lib.rs` and `runner.rs` (for shared commands).
4. **Iframe / Security**: Never add `<iframe ... allow-same-origin>` sandbox escapes. Do not introduce ZWSP (`\u200B`) leaks in `href`/`src` attributes.
5. **One Bug = One Regression Test**: Every bug fix should include a minimal regression test under `app/src/lib/` or `app/src-tauri/src/`.
6. **Keep Changes Minimal & Scoped**: Do not touch unrelated files, release notes, or store metadata unless the task explicitly asks for it.

## Verification & Quality Gate

Always ensure dependencies exist in a fresh git worktree before running checks:

```bash
cd app && ([ -d node_modules ] || pnpm install --frozen-lockfile) && node scripts/quality-gate.mjs --fast
```

Available checks in `app/`:
- `node scripts/quality-gate.mjs --static`: Fast static invariants & golden Markdown corpus check.
- `bash scripts/run-tests.sh`: Full frontend unit & perf benchmark suite (`node:test`).
- `node scripts/quality-gate.mjs --fast`: Static invariants + corpus + unit tests + `vue-tsc`.
- `pnpm run build`: TypeScript check + production Vite bundle.

If you modify Rust code under `app/src-tauri/`:
```bash
cd app/src-tauri
mkdir -p ../dist binaries
[ -f ../dist/index.html ] || echo '<!doctype html>' > ../dist/index.html
touch "binaries/solomd-mcp-$(rustc -vV | sed -n 's/^host: //p')"
cargo test --lib && cargo test --bin SoloMD
```

## Notes

- Official reference: `CONTRIBUTING.md` and `.github/workflows/tests.yml`.
- Never merge directly or open non-draft PRs; submit work as a draft PR after checks pass.
