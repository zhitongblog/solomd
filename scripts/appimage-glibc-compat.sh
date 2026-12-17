#!/usr/bin/env bash
#
# #882 — Make the glibc 2.28 AppImage actually runnable on glibc 2.28 hosts.
#
# Why this exists
# ---------------
# cargo-zigbuild pins the SoloMD and solomd-mcp executables to GLIBC <= 2.28,
# but Tauri's linuxdeploy step copies the *build host's* GTK / WebKitGTK /
# GLib / Cairo / ICU / ... libraries (Ubuntu 22.04, linked against glibc
# 2.32-2.35 and GLIBCXX_3.4.30) into the AppImage. On UOS 20 / Kylin /
# Debian 10 (glibc 2.28) the AppImage therefore dies before SoloMD starts:
#
#   SoloMD: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.34' not found
#           (required by /tmp/.mount_SoloMDxxxxxx/usr/lib/libgdk-3.so.0)
#
# WebKitGTK 4.1 does not exist in any glibc 2.28 distribution, so "unbundle
# the libraries and use the system's" is not an option — the bundled stack
# has to come along, together with a loader/libc that can load it.
#
# What this script does
# ---------------------
#   1. stages the build host's glibc + C++ runtime (ld-linux, libc, libm,
#      libpthread, ..., libstdc++, libgcc_s) under runtime/compat/ inside the
#      AppDir;
#   2. replaces tauri-bundler's AppRun with a small /bin/sh launcher that
#      keeps the classic AppRun environment (incl. apprun-hooks from
#      linuxdeploy-plugin-gtk) and, when the host glibc is older than the
#      bundled one, execs SoloMD through the bundled loader:
#        ld-linux --library-path runtime/compat/lib:usr/lib usr/bin/SoloMD
#      On hosts whose glibc is >= the bundled one the system loader is used,
#      exactly as before;
#   3. wraps every other bundled ELF executable (WebKitWebProcess,
#      WebKitNetworkProcess, solomd-mcp, ...) in a tiny /bin/sh shim that
#      runs <name>.bin through the same bundled loader. This keeps WebKit's
#      helper processes and the MCP sidecar on the same runtime as the
#      bundled libraries they link against;
#   4. the bundled libc is only ever passed via `--library-path`, never
#      exported in LD_LIBRARY_PATH, so host programs started by the app
#      (xdg-open, git, ...) keep using the host's own glibc.
#
# The squashfs is unpacked and repacked with the same compressor/block size
# as tauri-bundler produced, ELF runtime bytes are preserved verbatim.
#
# Usage: scripts/appimage-glibc-compat.sh <file.AppImage> [more.AppImage ...]
#
# Must run on the same machine/container that built the AppImage (it copies
# the matching loader and libc from the build host).

set -euo pipefail

WORKDIRS=""
cleanup() { for d in $WORKDIRS; do rm -rf "$d"; done; }
trap cleanup EXIT

if [ $# -eq 0 ]; then
  echo "usage: $0 <file.AppImage> [...]" >&2
  exit 2
fi

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: $1 is required but not installed" >&2
    exit 1
  }
}
need unsquashfs
need mksquashfs
need python3

elf_end() {
  python3 - "$1" <<'PY'
import struct, sys
with open(sys.argv[1], 'rb') as f:
    h = f.read(64)
if h[:4] != b'\x7fELF':
    raise SystemExit('not an ELF: %s' % sys.argv[1])
shoff = struct.unpack_from('<Q', h, 0x28)[0]
shentsize = struct.unpack_from('<H', h, 0x3a)[0]
shnum = struct.unpack_from('<H', h, 0x3c)[0]
print(shoff + shentsize * shnum)
PY
}

elf_arch() {
  python3 - "$1" <<'PY'
import struct, sys
with open(sys.argv[1], 'rb') as f:
    h = f.read(64)
if h[:4] != b'\x7fELF' or h[4] != 2 or h[5] != 1:
    raise SystemExit('error: %s is not a 64-bit little-endian ELF' % sys.argv[1])
machine = struct.unpack_from('<H', h, 0x12)[0]
arch = {62: 'amd64', 183: 'arm64'}.get(machine)
if not arch:
    raise SystemExit('error: unsupported ELF machine %d in %s' % (machine, sys.argv[1]))
print(arch)
PY
}

host_glibc_version() {
  local v=""
  if command -v getconf >/dev/null 2>&1; then
    v="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
    case "$v" in
      "glibc "*) v="${v#glibc }" ;;
      *) v="" ;;
    esac
  fi
  if [ -z "$v" ] && command -v ldd >/dev/null 2>&1; then
    v="$(ldd --version 2>/dev/null | head -n 1 || true)"
    v="$(printf '%s\n' "$v" | sed -n 's/.* \([0-9][0-9]*\.[0-9][0-9]*\)[^0-9]*$/\1/p')"
  fi
  case "$v" in [0-9]*.[0-9]*) ;; *) v="" ;; esac
  if [ -z "$v" ]; then
    echo "error: cannot determine the build host's glibc version" >&2
    exit 1
  fi
  printf '%s\n' "$v"
}

copy_compat_runtime() {
  local appdir="$1" arch="$2"
  local multiarch loader_name
  case "$arch" in
    amd64)
      multiarch="x86_64-linux-gnu"
      loader_name="ld-linux-x86-64.so.2"
      ;;
    arm64)
      multiarch="aarch64-linux-gnu"
      loader_name="ld-linux-aarch64.so.1"
      ;;
    *)
      echo "error: unsupported arch: $arch" >&2
      exit 1
      ;;
  esac

  local compat="$appdir/runtime/compat"
  mkdir -p "$compat/lib"

  local loader=""
  local cand
  for cand in "/lib/$multiarch/$loader_name" "/usr/lib/$multiarch/$loader_name" \
              "/lib64/$loader_name" "/lib/$loader_name"; do
    if [ -e "$cand" ]; then
      loader="$cand"
      break
    fi
  done
  [ -n "$loader" ] || {
    echo "error: $loader_name not found on build host (is this a glibc host?)" >&2
    exit 1
  }
  cp -L "$loader" "$compat/$loader_name"
  chmod 755 "$compat/$loader_name"

  local lib src
  for lib in libc.so.6 libm.so.6 libmvec.so.1 libpthread.so.0 libdl.so.2 \
             librt.so.1 libresolv.so.2 libutil.so.1 libanl.so.1 libnsl.so.1 \
             libgcc_s.so.1 libstdc++.so.6; do
    src=""
    for cand in "/lib/$multiarch/$lib" "/usr/lib/$multiarch/$lib" \
                "/lib64/$lib" "/usr/lib64/$lib" "/lib/$lib" "/usr/lib/$lib"; do
      if [ -e "$cand" ]; then
        src="$cand"
        break
      fi
    done
    if [ -z "$src" ]; then
      case "$lib" in
        libc.so.6 | libm.so.6)
          echo "error: required $lib not found on build host" >&2
          exit 1
          ;;
        *)
          continue
          ;;
      esac
    fi
    cp -L "$src" "$compat/lib/$lib"
  done

  if [ ! -e "$compat/lib/libstdc++.so.6" ] && command -v gcc >/dev/null 2>&1; then
    src="$(gcc -print-file-name=libstdc++.so.6 2>/dev/null || true)"
    if [ -n "$src" ] && [ -e "$src" ]; then
      cp -L "$src" "$compat/lib/libstdc++.so.6"
    fi
  fi

  [ -e "$compat/lib/libc.so.6" ] || {
    echo "error: libc.so.6 was not staged into $compat/lib" >&2
    exit 1
  }
  printf '%s\n' "$LOADER_NAME"
}

write_apprun() {
  local dest="$1" bundled_glibc="$2" loader_name="$3" main_exe="$4"
  sed -e "s|@BUNDLED_GLIBC@|$bundled_glibc|g" \
      -e "s|@LOADER@|$loader_name|g" \
      -e "s|@MAIN_EXE@|$main_exe|g" > "$dest" <<'APPRUN'
#!/bin/sh
# SoloMD AppImage AppRun (generated by scripts/appimage-glibc-compat.sh, #882).
# tauri-bundler's stock AppRun execs usr/bin/SoloMD through the host loader,
# which cannot load the bundled Ubuntu 22.04 GTK/WebKit stack on glibc 2.28
# hosts. This launcher keeps the classic AppRun environment and, when the host
# glibc is older than the bundled runtime, runs SoloMD through the bundled
# loader + glibc shipped under runtime/compat instead.

APPDIR="${APPDIR:-}"
if [ -z "$APPDIR" ]; then
  DIR="${0%/*}"
  case "$DIR" in "$0") DIR=.;; esac
  APPDIR=$(CDPATH= cd -- "$DIR" && pwd)
fi
export APPDIR

BUNDLED_GLIBC="@BUNDLED_GLIBC@"
MAIN_EXE="@MAIN_EXE@"
COMPAT_LOADER="$APPDIR/runtime/compat/@LOADER@"
COMPAT_LIBPATH="$APPDIR/runtime/compat/lib:$APPDIR/usr/lib"

# Detect the host glibc before touching LD_LIBRARY_PATH, so host tools
# (getconf, ldd, hooks) never pick up libraries bundled in usr/lib.
host_glibc=""
if command -v getconf >/dev/null 2>&1; then
  host_glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
  case "$host_glibc" in
    "glibc "*) host_glibc=${host_glibc#glibc } ;;
    *) host_glibc="" ;;
  esac
fi
if [ -z "$host_glibc" ] && command -v ldd >/dev/null 2>&1; then
  host_glibc=$(ldd --version 2>/dev/null | head -n 1 || true)
  host_glibc=$(printf '%s\n' "$host_glibc" | sed -n 's/.* \([0-9][0-9]*\.[0-9][0-9]*\)[^0-9]*$/\1/p')
fi
case "$host_glibc" in [0-9]*.[0-9]*) ;; *) host_glibc="" ;; esac

use_compat=0
if [ -x "$COMPAT_LOADER" ] && [ -e "$APPDIR/runtime/compat/lib/libc.so.6" ]; then
  if [ -z "$host_glibc" ]; then
    use_compat=1
  else
    h_major=${host_glibc%%.*}
    h_minor=${host_glibc#*.}
    h_minor=${h_minor%%.*}
    case "$h_minor" in *[!0-9]* | "") h_minor=0 ;; esac
    b_major=${BUNDLED_GLIBC%%.*}
    b_minor=${BUNDLED_GLIBC#*.}
    if [ "${h_major:-0}" -lt "$b_major" ] 2>/dev/null; then
      use_compat=1
    elif [ "${h_major:-0}" -eq "$b_major" ] && [ "${h_minor:-0}" -lt "$b_minor" ] 2>/dev/null; then
      use_compat=1
    fi
  fi
fi

# Keep relative user arguments (e.g. `./SoloMD_*.AppImage ./note.md`) working
# after the chdir into usr/ below.
orig_pwd="${OWD:-$PWD}"
i=0
n=$#
while [ "$i" -lt "$n" ]; do
  arg=$1
  shift
  i=$((i + 1))
  case "$arg" in
    -*) ;;
    /*) ;;
    *) if [ -e "$orig_pwd/$arg" ]; then arg="$orig_pwd/$arg"; fi ;;
  esac
  set -- "$@" "$arg"
done

export PATH="$APPDIR/usr/bin:$APPDIR/usr/sbin:$PATH"
[ -n "${XDG_DATA_DIRS:-}" ] || export XDG_DATA_DIRS="/usr/local/share:/usr/share"
export XDG_DATA_DIRS="$APPDIR/usr/share:$XDG_DATA_DIRS"
export PYTHONDONTWRITEBYTECODE=1

# Hooks written by linuxdeploy-plugin-gtk (GTK/GIO/PixBuf env vars). Sourced
# before LD_LIBRARY_PATH is exported because they shell out to host tools.
for hook in "$APPDIR"/apprun-hooks/*.sh; do
  [ -r "$hook" ] || continue
  . "$hook"
done

export LD_LIBRARY_PATH="$APPDIR/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
[ -n "${GSETTINGS_SCHEMA_DIR:-}" ] || export GSETTINGS_SCHEMA_DIR="$APPDIR/usr/share/glib-2.0/schemas"
[ -n "${GST_PLUGIN_SYSTEM_PATH_1_0:-}" ] || export GST_PLUGIN_SYSTEM_PATH_1_0="$APPDIR/usr/lib/gstreamer-1.0"

# libwebkit2gtk locates WebKitWebProcess and its injected bundle relative to
# usr/ (`././lib/...`), so the working directory must be $APPDIR/usr.
cd "$APPDIR/usr" || exit 1

if [ "$use_compat" = 1 ]; then
  # The WebKit helper shims are shell scripts, which bubblewrap cannot launch.
  export WEBKIT_FORCE_SANDBOX=0
  export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1
  exec "$COMPAT_LOADER" --library-path "$COMPAT_LIBPATH" "$APPDIR/$MAIN_EXE" "$@"
fi
exec "$APPDIR/$MAIN_EXE" "$@"
APPRUN
  chmod 755 "$dest"
}

write_wrapper() {
  local path="$1" rel_root="$2" loader_name="$3"
  local name
  name="$(basename "$path")"
  cat > "$path" <<EOF
#!/bin/sh
# SoloMD AppImage compat wrapper (#882): run $name through the bundled glibc loader.
DIR=\${0%/*}
case "\$DIR" in "\$0") DIR=.;; esac
DIR=\$(CDPATH= cd -- "\$DIR" && pwd)
ROOT=\$(CDPATH= cd -- "\$DIR/$rel_root" && pwd)
if [ -x "\$ROOT/runtime/compat/$loader_name" ] && [ -e "\$ROOT/runtime/compat/lib/libc.so.6" ]; then
  exec "\$ROOT/runtime/compat/$loader_name" --library-path "\$ROOT/runtime/compat/lib:\$ROOT/usr/lib" "\$DIR/$name.bin" "\$@"
fi
exec "\$DIR/$name.bin" "\$@"
EOF
  chmod 755 "$path"
}

# Resolve the main executable and its AppDir-relative path from the root
# desktop entry's Exec= line (same source the stock AppRun uses).
resolve_main_exe() {
  python3 - "$1" <<'PY'
import glob, os, sys

appdir = os.path.realpath(sys.argv[1])
desktops = sorted(glob.glob(os.path.join(appdir, '*.desktop')))
exe = ''
for desktop in desktops:
    try:
        lines = open(desktop, encoding='utf-8', errors='replace').read().splitlines()
    except OSError:
        continue
    for line in lines:
        if line.startswith('Exec='):
            exe = line[5:].strip().strip('"').split()[0] if line[5:].strip() else ''
            break
    if exe:
        break

candidates = []
if exe:
    if exe.startswith('/usr/'):
        candidates.append(os.path.join(appdir, exe.lstrip('/')))
    elif exe.startswith('/'):
        candidates.append(os.path.join(appdir, exe.lstrip('/')))
    elif '/' in exe:
        candidates.append(os.path.join(appdir, 'usr', exe))
    else:
        candidates.append(os.path.join(appdir, 'usr', 'bin', exe))
candidates.append(os.path.join(appdir, 'usr', 'bin', 'SoloMD'))

for cand in candidates:
    if os.path.isfile(cand) and not os.path.islink(cand):
        with open(cand, 'rb') as f:
            if f.read(4) == b'\x7fELF':
                print(os.path.relpath(os.path.realpath(cand), appdir))
                raise SystemExit(0)
raise SystemExit('error: cannot locate the main executable inside the AppDir')
PY
}

# Lists bundled ELF executables that should be wrapped (everything except the
# main binary, AppRun, *.bin payloads and runtime/compat itself).
list_wrap_targets() {
  python3 - "$1" "$2" <<'PY'
import os, sys

appdir = os.path.realpath(sys.argv[1])
main_real = os.path.realpath(sys.argv[2])
compat_dir = os.path.join(appdir, 'runtime', 'compat')
for root, dirs, files in os.walk(appdir):
    dirs[:] = sorted(d for d in dirs if os.path.join(root, d) != compat_dir)
    for fn in sorted(files):
        p = os.path.join(root, fn)
        if os.path.islink(p) or not os.path.isfile(p):
            continue
        if not os.access(p, os.X_OK):
            continue
        rel = os.path.relpath(p, appdir)
        if rel == 'AppRun' or rel.endswith('.bin') or os.path.realpath(p) == main_real:
            continue
        with open(p, 'rb') as f:
            head = f.read(5)
        if head[:4] != b'\x7fELF':
            continue
        print(rel)
PY
}

process_one() {
  local img="$1"
  [ -f "$img" ] || { echo "error: no such file: $img" >&2; exit 1; }

  local off
  off="$(elf_end "$img")"
  python3 -c "
import sys
f = open(sys.argv[1], 'rb'); f.seek(int(sys.argv[2]))
raise SystemExit(0 if f.read(4) == b'hsqs' else 'no squashfs at offset ' + sys.argv[2])
" "$img" "$off"

  local arch
  arch="$(elf_arch "$img")"

  local glibc_ver
  glibc_ver="$(host_glibc_version)"

  local work
  work="$(mktemp -d)"
  WORKDIRS="$WORKDIRS $work"
  local appdir="$work/AppDir"

  local super comp bs
  super="$(unsquashfs -s -o "$off" "$img")"
  comp="$(printf '%s\n' "$super" | sed -n 's/^Compression *//p' | head -1)"
  bs="$(printf '%s\n' "$super" | sed -n 's/^Block size *//p' | head -1)"
  [ -n "$comp" ] && [ -n "$bs" ] || { echo "error: cannot read superblock of $img" >&2; exit 1; }

  unsquashfs -q -n -o "$off" -d "$appdir" "$img" >/dev/null

  local loader_name=""
  case "$arch" in
    amd64) loader_name="ld-linux-x86-64.so.2" ;;
    arm64) loader_name="ld-linux-aarch64.so.1" ;;
  esac

  copy_compat_runtime "$appdir" "$arch" >/dev/null
  printf '%s\n' "$glibc_ver" > "$appdir/runtime/compat/GLIBC_VERSION"

  local main_exe
  main_exe="$(resolve_main_exe "$appdir")"
  local main_path="$appdir/$main_exe"
  [ -f "$main_path" ] || { echo "error: main executable missing: $main_exe" >&2; exit 1; }

  write_apprun "$appdir/AppRun" "$glibc_ver" "$loader_name" "$main_exe"

  local wrapped=0
  local rel
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    local path="$appdir/$rel"
    [ -e "$path.bin" ] && continue
    local dir rel_root
    dir="$(dirname "$path")"
    rel_root="$(python3 -c "import os,sys; print(os.path.relpath(sys.argv[1], sys.argv[2]))" "$appdir" "$dir")"
    mv "$path" "$path.bin"
    write_wrapper "$path" "$rel_root" "$loader_name"
    wrapped=$((wrapped + 1))
  done < <(list_wrap_targets "$appdir" "$main_path")

  mksquashfs "$appdir" "$work/fs.squashfs" \
    -noappend -no-progress -quiet \
    -comp "$comp" -b "$bs" \
    -all-root -no-xattrs -mkfs-time 0 >/dev/null

  cat <(head -c "$off" "$img") "$work/fs.squashfs" > "$work/new.AppImage"
  chmod +x "$work/new.AppImage"

  # --- verify before overwriting anything ---------------------------------
  local noff
  noff="$(elf_end "$work/new.AppImage")"
  [ "$noff" = "$off" ] || {
    echo "error: runtime length changed ($off -> $noff)" >&2
    exit 1
  }

  unsquashfs -q -n -o "$noff" -d "$work/check" "$work/new.AppImage" >/dev/null
  [ -e "$work/check/runtime/compat/lib/libc.so.6" ] || {
    echo "error: compat libc missing from rebuild" >&2
    exit 1
  }
  [ -x "$work/check/runtime/compat/$loader_name" ] || {
    echo "error: compat loader missing from rebuild" >&2
    exit 1
  }
  head -n 1 "$work/check/AppRun" | grep -q '^#!/bin/sh$' || {
    echo "error: AppRun is not the compat launcher script" >&2
    exit 1
  }
  grep -q -- '--library-path' "$work/check/AppRun" || {
    echo "error: AppRun does not launch through the bundled loader" >&2
    exit 1
  }
  [ "$(head -c 4 "$work/check/$main_exe" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] || {
    echo "error: main executable is no longer an ELF binary" >&2
    exit 1
  }
  local rel
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    head -n 1 "$work/check/$rel" | grep -q '^#!/bin/sh$' || {
      echo "error: helper wrapper missing for $rel" >&2
      exit 1
    }
    [ "$(head -c 4 "$work/check/$rel.bin" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] || {
      echo "error: wrapped payload missing for $rel" >&2
      exit 1
    }
    rm -f "$work/check/$rel" "$work/check/$rel.bin"
  done < <(list_wrap_targets "$work/check" "$work/check/$main_exe")

  cat "$work/new.AppImage" > "$img"
  chmod +x "$img"

  echo "$(basename "$img"): bundled glibc $glibc_ver runtime for $arch ($loader_name)"
  echo "$(basename "$img"): AppRun -> compat launcher, main=$main_exe, wrapped $wrapped helper executables"
}

for f in "$@"; do
  process_one "$f"
done
