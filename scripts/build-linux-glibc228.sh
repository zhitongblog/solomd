#!/usr/bin/env bash
# Build glibc 2.28-compatible Linux AppImage / .deb bundles for UOS 20, Kylin,
# Zhaoxin/Phytium (amd64 & aarch64), and Debian 10 machines (#601) using Docker.
#
# Usage:
#   ./scripts/build-linux-glibc228.sh          # build for current host arch (amd64 or arm64)
#   ./scripts/build-linux-glibc228.sh amd64    # build x86_64 glibc 2.28 artifacts
#   ./scripts/build-linux-glibc228.sh arm64    # build aarch64 glibc 2.28 artifacts
#   ./scripts/build-linux-glibc228.sh all      # build both amd64 and arm64
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REQ_ARCH="${1:-auto}"

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "Unsupported host arch: $(uname -m)" >&2; exit 1 ;;
  esac
}

build_one() {
  local ARCH="$1"
  local PLATFORM="linux/${ARCH}"
  local IMAGE="solomd-linux-glibc228:buster-${ARCH}"
  local VERSION
  VERSION="$(node -p "require('$ROOT/app/package.json').version" 2>/dev/null || python3 -c "import json; print(json.load(open('$ROOT/app/package.json'))['version'])")"

  echo "==> Building glibc 2.28 Docker image for ${PLATFORM} (SoloMD v${VERSION})"
  docker build \
    --platform "$PLATFORM" \
    --build-arg "TARGETARCH=${ARCH}" \
    -t "$IMAGE" \
    -f "$ROOT/packaging/linux-glibc228/Dockerfile" \
    "$ROOT/packaging/linux-glibc228"

  docker run --rm --platform "$PLATFORM" \
    -e "SOLOMD_ARCH=${ARCH}" \
    -e "SOLOMD_VERSION=${VERSION}" \
    -v "$ROOT:/workspace" \
    -w /workspace \
    "$IMAGE" \
    bash -lc '
      set -euo pipefail
      pnpm --dir app install --frozen-lockfile
      TRIPLE="$(rustc -vV | sed -n "s/^host: //p")"
      bash scripts/build-mcp-sidecar.sh "$TRIPLE"
      pnpm --dir app tauri build --bundles appimage,deb
      mkdir -p dist-linux-glibc228
      shopt -s nullglob
      for f in app/src-tauri/target/release/bundle/appimage/*.AppImage; do
        cp "$f" "dist-linux-glibc228/SoloMD_${SOLOMD_VERSION}_${SOLOMD_ARCH}-glibc228.AppImage"
      done
      for f in app/src-tauri/target/release/bundle/deb/*.deb; do
        cp "$f" "dist-linux-glibc228/SoloMD_${SOLOMD_VERSION}_${SOLOMD_ARCH}-glibc228.deb"
      done
      ls -lh dist-linux-glibc228/
    '
}

if [[ "$REQ_ARCH" == "all" ]]; then
  build_one "amd64"
  build_one "arm64"
elif [[ "$REQ_ARCH" == "auto" ]]; then
  build_one "$(detect_arch)"
elif [[ "$REQ_ARCH" == "amd64" || "$REQ_ARCH" == "arm64" ]]; then
  build_one "$REQ_ARCH"
else
  echo "Usage: $0 [amd64|arm64|all]" >&2
  exit 1
fi
