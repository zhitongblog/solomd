#!/usr/bin/env bash
# Build a standalone Flatpak bundle (.flatpak) or refresh the Flathub manifest (#266).
#
# Usage:
#   ./scripts/build-flatpak.sh --deb <path/to/SoloMD.deb> [--arch x86_64|aarch64]
#   ./scripts/build-flatpak.sh --update-manifest <version>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FP_DIR="$ROOT/packaging/flatpak"

if [[ "${1:-}" == "--update-manifest" ]]; then
  VER="${2:?Usage: $0 --update-manifest <version>}"
  TAG="v${VER#v}"
  VER="${VER#v}"
  SUMS="$(gh release download "$TAG" -p SHA256SUMS.txt -O -)"
  SHA_AMD64="$(echo "$SUMS" | awk -v f="SoloMD_${VER}_amd64.deb" '$2==f {print $1}')"
  SHA_ARM64="$(echo "$SUMS" | awk -v f="SoloMD_${VER}_arm64.deb" '$2==f {print $1}')"
  if [[ -z "$SHA_AMD64" || -z "$SHA_ARM64" ]]; then
    echo "Could not find amd64/arm64 .deb hashes in SHA256SUMS.txt for $TAG" >&2
    exit 1
  fi
  python3 - "$FP_DIR/app.solomd.SoloMD.yml" "$VER" "$SHA_AMD64" "$SHA_ARM64" <<'PY'
import re, sys
path, ver, sha_amd64, sha_arm64 = sys.argv[1:5]
with open(path, "r", encoding="utf-8") as f:
    text = f.read()
text = re.sub(
    r'(releases/download/v)[^/]+(/SoloMD_)[^_]+(_amd64\.deb\n\s+sha256:\s+)[0-9a-f]+',
    rf'\g<1>{ver}\g<2>{ver}\g<3>{sha_amd64}',
    text,
)
text = re.sub(
    r'(releases/download/v)[^/]+(/SoloMD_)[^_]+(_arm64\.deb\n\s+sha256:\s+)[0-9a-f]+',
    rf'\g<1>{ver}\g<2>{ver}\g<3>{sha_arm64}',
    text,
)
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
print(f"Updated {path} to v{ver} (amd64={sha_amd64[:12]}…, arm64={sha_arm64[:12]}…)")
PY
  exit 0
fi

DEB_PATH=""
ARCH=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --deb) DEB_PATH="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$DEB_PATH" || ! -f "$DEB_PATH" ]]; then
  echo "Usage: $0 --deb <path/to/SoloMD.deb> [--arch x86_64|aarch64]" >&2
  exit 1
fi

if [[ -z "$ARCH" ]]; then
  case "$(uname -m)" in
    x86_64|amd64) ARCH="x86_64" ;;
    aarch64|arm64) ARCH="aarch64" ;;
    *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;;
  esac
fi

VERSION="$(python3 -c "import json; print(json.load(open('$ROOT/app/package.json'))['version'])")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cp "$DEB_PATH" "$WORK/solomd.deb"
cp "$FP_DIR/app.solomd.SoloMD.desktop" "$WORK/"
cp "$FP_DIR/app.solomd.SoloMD.metainfo.xml" "$WORK/"

# Generate a local-file manifest so flatpak-builder works offline/in CI against the draft .deb
cat > "$WORK/app.solomd.SoloMD.yml" <<EOF
app-id: app.solomd.SoloMD
runtime: org.gnome.Platform
runtime-version: '47'
sdk: org.gnome.Sdk
command: SoloMD
appstream-compose: false

finish-args:
  - --share=ipc
  - --socket=fallback-x11
  - --socket=wayland
  - --device=dri
  - --share=network
  - --filesystem=home
  - --talk-name=org.freedesktop.Notifications
  - --talk-name=org.freedesktop.secrets

modules:
  - name: solomd
    buildsystem: simple
    build-commands:
      - mkdir -p ./solomd-extract
      - ar x solomd.deb data.tar.gz || ar x solomd.deb data.tar.xz || ar x solomd.deb data.tar.zst
      - tar -xf data.tar.* -C ./solomd-extract
      - install -Dm755 ./solomd-extract/usr/bin/SoloMD /app/bin/SoloMD
      - |
        if [ -f ./solomd-extract/usr/bin/solomd-mcp ]; then
          install -Dm755 ./solomd-extract/usr/bin/solomd-mcp /app/bin/solomd-mcp
        fi
      - install -Dm644 app.solomd.SoloMD.desktop /app/share/applications/app.solomd.SoloMD.desktop
      - install -Dm644 app.solomd.SoloMD.metainfo.xml /app/share/metainfo/app.solomd.SoloMD.metainfo.xml
      - |
        for sz in 32x32 128x128 256x256@2; do
          src="./solomd-extract/usr/share/icons/hicolor/\${sz}/apps/SoloMD.png"
          if [ -f "\$src" ]; then
            install -Dm644 "\$src" "/app/share/icons/hicolor/\${sz}/apps/app.solomd.SoloMD.png"
          fi
        done
      - rm -rf ./solomd-extract data.tar.* solomd.deb
    sources:
      - type: file
        path: solomd.deb
      - type: file
        path: app.solomd.SoloMD.desktop
      - type: file
        path: app.solomd.SoloMD.metainfo.xml
EOF

if command -v appstreamcli >/dev/null 2>&1; then
  appstreamcli validate --no-net "$WORK/app.solomd.SoloMD.metainfo.xml"
fi

mkdir -p "$ROOT/dist-flatpak"
OUT="$ROOT/dist-flatpak/SoloMD_${VERSION}_${ARCH}.flatpak"

flatpak-builder --force-clean --user --arch="$ARCH" --repo="$WORK/repo" "$WORK/build" "$WORK/app.solomd.SoloMD.yml"
flatpak build-bundle --arch="$ARCH" "$WORK/repo" "$OUT" app.solomd.SoloMD
ls -lh "$OUT"
