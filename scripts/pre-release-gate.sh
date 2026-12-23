#!/usr/bin/env bash
#
# Pre-release verification gate for macOS / Linux.
# Run this before `./scripts/release.sh X.Y.Z` to catch platform compile errors,
# Tauri command parity drift, broken locales, or regressions before tagging.
#
# Usage: ./scripts/pre-release-gate.sh

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/6] Checking recent open GitHub issues..."
if command -v gh >/dev/null 2>&1; then
  gh issue list --repo zhitongblog/solomd --state open --limit 10 || true
else
  echo "    (gh CLI not installed — skipping remote issue check)"
fi

echo ""
echo "==> [2/6] Running Static Invariant & Golden Corpus Watchdog..."
(cd app && node scripts/quality-gate.mjs --static)

echo ""
echo "==> [3/6] Running Rust unit tests (cargo test --lib)..."
(cd app/src-tauri && cargo test --lib)

echo ""
echo "==> [4/6] Checking Rust desktop binary & tests (cargo check --bin SoloMD [--tests])..."
(cd app/src-tauri && cargo check --bin SoloMD && cargo check --bin SoloMD --tests)

echo ""
echo "==> [5/6] Running full frontend test suite..."
(cd app && bash scripts/run-tests.sh)

echo ""
echo "==> [6/6] Running TypeScript typecheck & production build (npm run build)..."
(cd app && npm run build)

echo ""
echo "✅ Pre-release quality gate PASSED! Safe to proceed with ./scripts/release.sh"
