#!/usr/bin/env bash
# Rewrite the version sites from one argument. tauri.conf.json is canonical:
# the app shows that string (getVersion()), so the rest follow it.
#
#   scripts/bump-version.sh 5.7.0
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: $0 <version>   e.g. $0 5.7.0" >&2; exit 2; }
V="$1"
echo "$V" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "bad version: $V" >&2; exit 2; }
cd "$(dirname "$0")/.."

python3 - "$V" <<'PY'
import re, sys
v = sys.argv[1]
JSON = r'(?m)^(\s*"version"\s*:\s*")[^"]*(")'
TOML = r'(?m)^(\s*version\s*=\s*")[^"]*(")'
CLI = r'(?m)^(SOLOMD_VERSION=")[^"]*(")'
targets = [
    ('app/src-tauri/tauri.conf.json', JSON),
    ('app/package.json', JSON),
    ('mcp-server/mcpb/manifest.json', JSON),
    ('app/src-tauri/Cargo.toml', TOML),
    ('mcp-server/Cargo.toml', TOML),
    ('scripts/solomd', CLI),
]
for path, pat in targets:
    try:
        src = open(path, encoding='utf-8').read()
    except FileNotFoundError:
        print(f'skip (absent): {path}')
        continue
    new, n = re.subn(pat, lambda m: f'{m.group(1)}{v}{m.group(2)}', src, count=1)
    if n == 0:
        print(f'WARN: no version field matched in {path}', file=sys.stderr)
        continue
    open(path, 'w', encoding='utf-8').write(new)
    print(f'{path} -> {v}')
PY

if command -v cargo >/dev/null 2>&1; then
  (cd app/src-tauri && cargo update -p solomd --offline --quiet)
  (cd mcp-server && cargo update -p solomd-mcp --offline --quiet)
  echo "Cargo.lock files updated"
else
  echo "WARN: cargo not found; run 'cargo update -p solomd --offline' and 'cargo update -p solomd-mcp --offline'" >&2
fi

echo
echo "Then: git tag v$V && git push origin main --tags"
