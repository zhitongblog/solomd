# This fork

Upstream: <https://github.com/zhitongblog/solomd> (`vX.Y.Z` tags, releases via
`.github/workflows/release.yml`).

This repository is an independent product that tracks upstream as a vendor.
That only works while local changes stay in a small, named file set.

## 1. The fork file set

Local commits may touch these files and nothing else:

| Path | Why |
|---|---|
| `app/src/fork/index.ts` | Fork switches (telemetry, update check, endpoints). |
| `app/src/fork/theme.css` | The fork's look — token deltas, prefixed `#solomd-fork`. |
| `app/src/fork/fork.test.ts` | The invariants in this document, enforced. |
| `app/index.html` | `id="solomd-fork"` on `<html>`; the CSS specificity anchor. |
| `app/src/main.ts` | Imports `fork/theme.css`. |
| `app/src/lib/telemetry.ts` | One guard line: no telemetry in the fork. |
| `app/src/lib/check-update.ts` | One guard line: no upstream update nags. |
| `app/src/components/SettingsPanel.vue` | Hides the telemetry card so the UI does not lie. |
| `scripts/bump-version.sh`, `scripts/sync-upstream.sh` | Release and sync rituals. |
| `docs/fork.md`, `AGENTS.md` | The contract and the change process. |

Anything else is upstream's. If you need to edit outside the set, edit this
table in the same commit and say why. A silent out-of-set edit is the one thing
that makes the next upstream merge expensive.

## 2. CSS rules

- Every rule is prefixed with `#solomd-fork`. The id sits on `<html>`
  (`app/index.html:2`) so it applies to UI teleported to `<body>` — 27
  components do that. Specificity 1,0,0 beats Vue's scoped `[data-v-*]` rules
  at 0,2,0 with no `!important`.
- Default to **token deltas**: set `--bg`, `--accent`, `--header-h`, `--measure`
  and friends. Only reach for a component selector when a token cannot express
  the change, and list that selector here when you do.
- Fork CSS loads before a user's installed theme, so a marketplace theme still
  wins. The fork look is a baseline, not a lock.

## 3. Behaviour differences

| Behaviour | Fork | Upstream |
|---|---|---|
| Anonymous telemetry (`solomd.app/api/track`) | off, card hidden | on by default |
| Update check | off | on |
| Theme manifest | still `solomd.app/themes/index.json` | same |

Endpoints stay upstream until you host your own; they live in
`app/src/fork/index.ts`.

## 4. Rituals

**Sync upstream** (rehearsal — never rewrites history, never leaves the tree
dirty):

```bash
scripts/sync-upstream.sh v5.6.1
```

It adds the `upstream` remote if missing, fetches tags, merges the tag into a
throwaway branch, prints conflicting files, aborts, deletes the branch. Run it
before you pull, not after. Conflict count is the honest measure of this fork's
health; if it grows, the file set is drifting.

**Real sync**: `git fetch upstream --tags && git merge v5.6.1` on `main`.
Conflicts in files outside the set mean someone edited upstream's code.

**Release**: `scripts/bump-version.sh 5.7.0`, then tag. The app's displayed
version comes from `tauri.conf.json` (`getVersion()`), so that file is
canonical and the script rewrites the rest from it.

## 5. Verification

`pnpm test` in `app/` (Node ≥ 22.6, no install needed for the file-content
tests). A full `tauri build` is a release-time gate, not a per-change gate.
