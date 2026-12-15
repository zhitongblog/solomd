#!/usr/bin/env bash
# Rehearse an upstream sync: merge the tag into a throwaway branch, print what
# conflicts, undo everything. Never touches main, never leaves the tree dirty.
# The conflict list is the honest measure of this fork's health (docs/fork.md).
#
#   scripts/sync-upstream.sh            # newest upstream tag
#   scripts/sync-upstream.sh v5.6.1     # a specific tag
set -euo pipefail
cd "$(dirname "$0")/.."

UPSTREAM_URL="https://github.com/zhitongblog/solomd"
BRANCH="fork-sync-rehearsal"

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
git fetch upstream --tags --prune

TAG="${1:-$(git ls-remote --tags --refs --sort=-v:refname upstream 'v*' | awk 'NR==1{sub(".*/","",$2); print $2}')}"
[ -n "$TAG" ] || { echo "no vX.Y.Z tags on upstream" >&2; exit 1; }

CURRENT="$(git rev-parse --abbrev-ref HEAD)"
git diff --quiet && git diff --cached --quiet || { echo "commit or stash first" >&2; exit 1; }

cleanup() {
  git merge --abort 2>/dev/null || true
  git checkout -q "$CURRENT" 2>/dev/null || true
  git branch -D "$BRANCH" >/dev/null 2>&1 || true
}
trap cleanup EXIT

git branch -D "$BRANCH" >/dev/null 2>&1 || true
git checkout -q -b "$BRANCH"

if git merge --no-commit --no-ff "$TAG" >/tmp/fork-sync-merge.log 2>&1; then
  echo "clean merge onto $TAG — no conflicts"
else
  echo "conflicts merging $TAG:"
  git diff --name-only --diff-filter=U | sed 's/^/  /'
  echo
  echo "outside the fork file set (docs/fork.md §1) => someone edited upstream code:"
  ALLOW='^(app/src/fork/.+|(app/index\.html|app/src/main\.ts|app/src/lib/(telemetry|check-update)\.ts|app/src/components/(SettingsPanel|TelemetryBanner)\.vue|app/src/stores/themes\.ts|\.github/workflows/(mirror-atomgit|mirror-gitee|download-stats|indexnow)\.yml|scripts/(bump-version|sync-upstream)\.sh|docs/fork\.md|AGENTS\.md))$'
  MARKED=$(git diff --name-only --diff-filter=U | grep -vE "$ALLOW" || true)
  if [ -n "$MARKED" ]; then echo "$MARKED" | sed 's/^/  /'; else echo "  none"; fi
fi

cleanup
trap - EXIT
git status --short
