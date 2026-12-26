#!/usr/bin/env bash
# Build glibc 2.28-compatible Linux AppImage / .deb bundles for UOS 20, Kylin,
# Zhaoxin/Phytium (amd64 & aarch64), and Debian 10 machines (#601).
#
# Uses Ubuntu 22.04's GNOME/WebKit2GTK 4.1 headers (required by Tauri v2)
# together with `cargo-zigbuild` so both `SoloMD` and `solomd-mcp` link
# strictly against GLIBC <= 2.28 symbol versions.
#
# Usage:
#   ./scripts/build-linux-glibc228.sh                 # Docker build for current host arch
#   ./scripts/build-linux-glibc228.sh amd64           # Docker build for x86_64
#   ./scripts/build-linux-glibc228.sh arm64           # Docker build for aarch64
#   ./scripts/build-linux-glibc228.sh all             # Docker build for both amd64 and arm64
#   ./scripts/build-linux-glibc228.sh --native [arch] # Native build on Ubuntu 22.04 host (used in CI)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GLIBC_VER="${SOLOMD_GLIBC_VERSION:-2.28}"

MODE="docker"
if [[ "${1:-}" == "--native" ]]; then
  MODE="native"
  shift
fi
REQ_ARCH="${1:-auto}"

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "Unsupported host arch: $(uname -m)" >&2; exit 1 ;;
  esac
}

arch_to_triple() {
  case "$1" in
    amd64) echo "x86_64-unknown-linux-gnu" ;;
    arm64) echo "aarch64-unknown-linux-gnu" ;;
    *) echo "Unsupported arch: $1" >&2; exit 1 ;;
  esac
}

arch_to_gnu_libdir() {
  case "$1" in
    amd64) echo "/usr/lib/x86_64-linux-gnu" ;;
    arm64) echo "/usr/lib/aarch64-linux-gnu" ;;
    *) echo "Unsupported arch: $1" >&2; exit 1 ;;
  esac
}

verify_max_glibc() {
  local BIN="$1"
  local MAX_MINOR="${GLIBC_VER#2.}"
  if [[ ! -f "$BIN" ]]; then
    echo "ERROR: expected binary not found: $BIN" >&2
    exit 1
  fi
  if ! command -v readelf >/dev/null 2>&1; then
    echo "WARN: readelf not installed; skipping glibc symbol audit for $BIN" >&2
    return 0
  fi
  local VERSIONS BAD HIGHEST
  VERSIONS="$(readelf --version-info "$BIN" 2>/dev/null | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sort -Vu || true)"
  HIGHEST="$(printf '%s\n' "$VERSIONS" | tail -n 1)"
  BAD="$(printf '%s\n' "$VERSIONS" | awk -F'[_.]' -v max="$MAX_MINOR" 'NF >= 3 && ($2 > 2 || ($2 == 2 && $3 > max)) { print }' || true)"
  if [[ -n "$BAD" ]]; then
    echo "ERROR: $BIN requires glibc newer than ${GLIBC_VER}:" >&2
    echo "$BAD" >&2
    exit 1
  fi
  echo "OK: $BIN max glibc symbol = ${HIGHEST:-none} (ceiling: GLIBC_${GLIBC_VER})"
}

build_native() {
  local ARCH="$1"
  local TRIPLE GNU_LIBDIR VERSION RUNNER_WRAPPER
  TRIPLE="$(arch_to_triple "$ARCH")"
  GNU_LIBDIR="$(arch_to_gnu_libdir "$ARCH")"
  VERSION="$(node -p "require('$ROOT/app/package.json').version" 2>/dev/null || python3 -c "import json; print(json.load(open('$ROOT/app/package.json'))['version'])")"

  export PATH="/usr/local/bin:$HOME/.local/bin:$HOME/.local/local/bin:$PATH"
  export SOLOMD_GLIBC_VERSION="$GLIBC_VER"
  export APPIMAGE_EXTRACT_AND_RUN=1
  export PKG_CONFIG_ALLOW_CROSS=1
  if [[ -d "$GNU_LIBDIR" ]]; then
    export LIBRARY_PATH="${GNU_LIBDIR}${LIBRARY_PATH:+:$LIBRARY_PATH}"
  fi
  # Host shared libraries on Ubuntu 22.04 (e.g. libgmodule-2.0.so, liblzma.so)
  # reference GLIBC_2.34 symbols internally while zigbuild links SoloMD against
  # a GLIBC 2.28 stub libc; allow unresolved symbols inside transitive .so deps
  # (SoloMD itself is audited strictly by verify_max_glibc right after build).
  export RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }-C link-arg=-Wl,--allow-shlib-undefined"

  if ! cargo-zigbuild --version; then
    echo "ERROR: cargo-zigbuild not working on PATH ($PATH). Install via: sudo python3 -m pip install cargo-zigbuild" >&2
    exit 1
  fi

  echo "==> Building SoloMD v${VERSION} for ${TRIPLE}.${GLIBC_VER} (${ARCH})"
  pnpm --dir "$ROOT/app" install --frozen-lockfile

  # Pre-build the MCP sidecar targeting glibc ${GLIBC_VER} (Tauri build.rs checks it at compile time)
  bash "$ROOT/scripts/build-mcp-sidecar.sh" "$TRIPLE"
  verify_max_glibc "$ROOT/app/src-tauri/binaries/solomd-mcp-${TRIPLE}"

  # Wrapper passed to `tauri build --runner` so Tauri keeps the standard target
  # directory (`target/<triple>/release`) while cargo-zigbuild pins `.2.28`.
  RUNNER_WRAPPER="$(mktemp /tmp/solomd-zigbuild-runner.XXXXXX.sh)"
  # RETURN traps also fire when the *calling* function returns, where this
  # `local` no longer exists; under `set -u` that was an unbound-variable
  # failure that turned a successful build red (v5.5.5). Default it.
  trap 'rm -f "${RUNNER_WRAPPER:-}"' RETURN
  cat > "$RUNNER_WRAPPER" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
GLIBC="${SOLOMD_GLIBC_VERSION:-2.28}"
SUBCMD="${1:-}"
if [[ "$SUBCMD" == "build" || "$SUBCMD" == "zigbuild" ]]; then
  shift
  ARGS=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        shift
        T="${1:-}"
        if [[ "$T" == *-linux-gnu ]]; then
          T="${T}.${GLIBC}"
        fi
        ARGS+=(--target "$T")
        ;;
      --target=*-linux-gnu)
        ARGS+=("${1}.${GLIBC}")
        ;;
      *)
        ARGS+=("$1")
        ;;
    esac
    shift
  done
  exec cargo zigbuild "${ARGS[@]}"
fi
exec cargo "$@"
EOF
  chmod +x "$RUNNER_WRAPPER"

  pnpm --dir "$ROOT/app" tauri build \
    --runner "$RUNNER_WRAPPER" \
    --target "$TRIPLE" \
    --bundles appimage,deb

  local MAIN_BIN="$ROOT/app/src-tauri/target/${TRIPLE}/release/SoloMD"
  verify_max_glibc "$MAIN_BIN"
  verify_max_glibc "$ROOT/app/src-tauri/binaries/solomd-mcp-${TRIPLE}"

  mkdir -p "$ROOT/dist-linux-glibc228"
  local BUNDLE_ROOT="$ROOT/app/src-tauri/target/${TRIPLE}/release/bundle"
  if [[ ! -d "$BUNDLE_ROOT" ]]; then
    BUNDLE_ROOT="$ROOT/app/src-tauri/target/release/bundle"
  fi

  local APPIMAGE_OUT="$ROOT/dist-linux-glibc228/SoloMD_${VERSION}_${ARCH}-glibc228.AppImage"
  local DEB_OUT="$ROOT/dist-linux-glibc228/SoloMD_${VERSION}_${ARCH}-glibc228.deb"
  local COPIED_AI=0 COPIED_DEB=0

  shopt -s nullglob
  for f in "$BUNDLE_ROOT"/appimage/*.AppImage; do
    cp -f "$f" "$APPIMAGE_OUT"
    COPIED_AI=1
  done
  for f in "$BUNDLE_ROOT"/deb/*.deb; do
    cp -f "$f" "$DEB_OUT"
    COPIED_DEB=1
  done

  if [[ "$COPIED_AI" -eq 0 || "$COPIED_DEB" -eq 0 ]]; then
    echo "ERROR: missing expected bundle outputs in $BUNDLE_ROOT (appimage=$COPIED_AI, deb=$COPIED_DEB)" >&2
    exit 1
  fi

  # #875 / #882 — AppImage post-processing. Order matters: the compat runtime
  # and .DirIcon repair change the image bytes, and the update metadata /
  # .zsync must describe the final image.
  bash "$ROOT/scripts/fix-appimage-diricon.sh" "$APPIMAGE_OUT"
  bash "$ROOT/scripts/appimage-glibc-compat.sh" "$APPIMAGE_OUT"
  bash "$ROOT/scripts/appimage-update-metadata.sh" "$APPIMAGE_OUT"

  ls -lh "$ROOT/dist-linux-glibc228/"
}

build_docker() {
  local ARCH="$1"
  local PLATFORM="linux/${ARCH}"
  local IMAGE="solomd-linux-glibc228:ubuntu2204-${ARCH}"
  local VERSION
  VERSION="$(node -p "require('$ROOT/app/package.json').version" 2>/dev/null || python3 -c "import json; print(json.load(open('$ROOT/app/package.json'))['version'])")"

  echo "==> Building glibc ${GLIBC_VER} Docker image for ${PLATFORM} (SoloMD v${VERSION})"
  docker build \
    --platform "$PLATFORM" \
    --build-arg "TARGETARCH=${ARCH}" \
    -t "$IMAGE" \
    -f "$ROOT/packaging/linux-glibc228/Dockerfile" \
    "$ROOT/packaging/linux-glibc228"

  docker run --rm --platform "$PLATFORM" \
    -e "SOLOMD_GLIBC_VERSION=${GLIBC_VER}" \
    -e "APPIMAGE_EXTRACT_AND_RUN=1" \
    -v "$ROOT:/workspace" \
    -w /workspace \
    "$IMAGE" \
    bash scripts/build-linux-glibc228.sh --native "$ARCH"
}

run_one() {
  if [[ "$MODE" == "native" ]]; then
    build_native "$1"
  else
    build_docker "$1"
  fi
}

if [[ "$REQ_ARCH" == "all" ]]; then
  run_one "amd64"
  run_one "arm64"
elif [[ "$REQ_ARCH" == "auto" ]]; then
  run_one "$(detect_arch)"
elif [[ "$REQ_ARCH" == "amd64" || "$REQ_ARCH" == "arm64" ]]; then
  run_one "$REQ_ARCH"
else
  echo "Usage: $0 [--native] [amd64|arm64|all]" >&2
  exit 1
fi
