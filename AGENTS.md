# Working in this repository

This is a **fork** of [zhitongblog/solomd](https://github.com/zhitongblog/solomd).
Read [docs/fork.md](docs/fork.md) before changing anything — it is the contract:
the fork file set, the CSS rules, and the sync/bump rituals.

## The one rule

Local changes go in the fork file set listed in `docs/fork.md` §1. Everything
else in this tree belongs to upstream and is expected to be replaced wholesale
on the next sync.

Editing outside the set is allowed, but only when the same commit extends the
table in `docs/fork.md` §1 with the path and the reason. A silent out-of-set
edit is what makes the next upstream merge expensive.

## Process

1. Check `docs/fork.md` §1. Is the file you need in the set?
   - Yes → edit it.
   - No → prefer a seam that is already there (`app/src/fork/index.ts` switches,
     `app/src/fork/theme.css` token deltas). If no seam fits, add the path to
     §1 in the same commit.
2. Prefer token deltas over component selectors. Fork CSS rules are prefixed
   `#solomd-fork`; no `!important`.
3. `cd app && pnpm test` — `app/src/fork/fork.test.ts` enforces the invariants.
   A full `tauri build` is a release gate, not a per-change gate.
4. Commit. Sync and release are separate, deliberate actions:
   - `scripts/sync-upstream.sh [tag]` rehearses a merge and leaves nothing behind.
   - `scripts/bump-version.sh <x.y.z>` rewrites the six version sites (plus `Cargo.lock`).

## Do not

- Do not edit `app/src/components/Editor.vue`, `App.vue`, `Toolbar.vue`,
  `FileBrowser`-style upstream components, `app/src/styles/*`, `web/`,
  `app-store/`, or `packaging/` unless you first add them to `docs/fork.md` §1.
- Do not re-enable telemetry or the upstream update check without updating
  `app/src/fork/index.ts` and the table in `docs/fork.md` §3.
- Do not `git push` upstream branches or open PRs against upstream from this fork.
