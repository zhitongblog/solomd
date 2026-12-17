#!/usr/bin/env bash
#
# #875 — Add AppImage update metadata and .zsync support.
#
# tauri-bundler ships bare AppImages: the desktop entry has no X-AppImage-*
# keys, the runtime ELF carries no Update Information, and no .zsync file is
# published next to the release asset. AppImage managers (AppManager, Gear
# Lever) and AppImageUpdate therefore cannot discover new releases.
#
# This script post-processes each AppImage in place:
#   1. patches the AppDir's desktop entry with
#        X-AppImage-Homepage / X-AppImage-Name / X-AppImage-Version /
#        X-AppImage-Arch / X-AppImage-UpdateURL / X-AppImage-UpdateInformation
#      (version and zsync asset pattern are derived from the file name, so
#      they can never drift from what was actually built);
#   2. embeds the same Update Information into the runtime's `.upd_info` ELF
#      section (that is what AppImageUpdate reads);
#   3. writes `<name>.AppImage.zsync` next to the image with `zsyncmake`, with
#      the download URL set to the bare AppImage file name so the zsync file
#      resolves relative to its location on the GitHub release page.
#
# Update Information uses the GitHub Releases transport:
#   gh-releases-zsync|<owner>|<repo>|latest|<asset glob>.zsync
#
# Usage: scripts/appimage-update-metadata.sh <file.AppImage> [more.AppImage ...]
#
# Environment overrides:
#   SOLOMD_GITHUB_REPO   owner/repo for update info (default: zhitongblog/solomd)
#   SOLOMD_APPIMAGE_HOMEPAGE  X-AppImage-Homepage / X-AppImage-UpdateURL
#   SOLOMD_APPIMAGE_VERSION   override the version parsed from the file name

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
need zsyncmake
need python3

REPO_SLUG="${SOLOMD_GITHUB_REPO:-zhitongblog/solomd}"
REPO_OWNER="${REPO_SLUG%%/*}"
REPO_NAME="${REPO_SLUG#*/}"
if [ -z "$REPO_OWNER" ] || [ -z "$REPO_NAME" ] || [ "$REPO_OWNER" = "$REPO_SLUG" ]; then
  echo "error: SOLOMD_GITHUB_REPO must be owner/repo (got '$REPO_SLUG')" >&2
  exit 1
fi
HOMEPAGE="${SOLOMD_APPIMAGE_HOMEPAGE:-https://github.com/${REPO_OWNER}/${REPO_NAME}}"
UPDATE_URL="$HOMEPAGE"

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

# Prints "<version> <asset-glob> <x-appimage-arch>" derived from the file name
# and ELF machine header.
derive_meta() {
  python3 - "$1" "${SOLOMD_APPIMAGE_VERSION:-}" "${REPO_NAME}" <<'PY'
import json, os, re, struct, sys

img, override, repo_name = sys.argv[1], sys.argv[2], sys.argv[3]
base = os.path.basename(img)

version = override.strip()
if not version:
    m = re.search(r'_(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)_', base)
    if m:
        version = m.group(1)
if not version:
    pkg = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'app', 'package.json')
    try:
        with open(pkg, encoding='utf-8') as f:
            version = str(json.load(f).get('version', '')).strip()
    except OSError:
        version = ''
if not version:
    raise SystemExit('error: cannot determine version for %s (set SOLOMD_APPIMAGE_VERSION)' % base)

# Asset glob for gh-releases-zsync: swap the version we found for '*'.
zsync_glob = base.replace(version, '*', 1) if version and version in base else base
zsync_glob += '.zsync'

with open(img, 'rb') as f:
    h = f.read(64)
if h[:4] != b'\x7fELF' or h[4] != 2 or h[5] != 1:
    raise SystemExit('error: %s is not a 64-bit little-endian ELF' % img)
machine = struct.unpack_from('<H', h, 0x12)[0]
arch = {62: 'x86_64', 183: 'aarch64', 40: 'armhf', 3: 'i386'}.get(machine)
if not arch:
    raise SystemExit('error: unsupported ELF machine %d in %s' % (machine, img))

print(version, zsync_glob, arch)
PY
}

patch_desktop() {
  python3 - "$@" <<'PY'
import re, sys

path = sys.argv[1]
homepage, version, arch, update_url, update_info = sys.argv[2:7]

with open(path, encoding='utf-8') as f:
    raw = f.read()
lines = raw.splitlines()

name = ''
for line in lines:
    m = re.match(r'^Name\s*=\s*(.+?)\s*$', line)
    if m and m.group(1):
        name = m.group(1)
        break
if not name:
    name = 'SoloMD'

keys = [
    'X-AppImage-Homepage',
    'X-AppImage-Name',
    'X-AppImage-Version',
    'X-AppImage-Arch',
    'X-AppImage-UpdateURL',
    'X-AppImage-UpdateInformation',
]
values = {
    'X-AppImage-Homepage': homepage,
    'X-AppImage-Name': name,
    'X-AppImage-Version': version,
    'X-AppImage-Arch': arch,
    'X-AppImage-UpdateURL': update_url,
    'X-AppImage-UpdateInformation': update_info,
}
lines = [l for l in lines if not any(l.startswith(k + '=') for k in keys)]

try:
    start = next(i for i, l in enumerate(lines) if l.strip() == '[Desktop Entry]')
except StopIteration:
    lines.insert(0, '[Desktop Entry]')
    start = 0
end = len(lines)
for i in range(start + 1, len(lines)):
    if lines[i].startswith('['):
        end = i
        break

block = [f'{k}={values[k]}' for k in keys]
# Keep one blank line between the original section and the appended keys only
# when the section already ends with a separator; otherwise append directly so
# the keys stay inside [Desktop Entry].
out = lines[:end] + block + lines[end:]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
PY
}

# Write the update information string into the runtime ELF's `.upd_info`
# section. Exits 3 when the section is absent so the caller can warn and keep
# going (the desktop entry still carries X-AppImage-UpdateInformation).
patch_upd_info() {
  python3 - "$1" "$2" <<'PY'
import struct, sys

path, info = sys.argv[1], sys.argv[2]
with open(path, 'rb') as f:
    data = bytearray(f.read())
if data[:4] != b'\x7fELF' or data[4] != 2 or data[5] != 1:
    raise SystemExit('not a 64-bit little-endian ELF: %s' % path)

shoff = struct.unpack_from('<Q', data, 0x28)[0]
shentsize = struct.unpack_from('<H', data, 0x3a)[0]
shnum = struct.unpack_from('<H', data, 0x3c)[0]
shstrndx = struct.unpack_from('<H', data, 0x3e)[0]

def section(i):
    off = shoff + i * shentsize
    name, _type, _flags, _addr, offset, size = struct.unpack_from('<IIQQQQ', data, off)
    return name, offset, size

strtab_off = section(shstrndx)[1]
for i in range(shnum):
    name_off, sec_off, sec_size = section(i)
    if sec_off == 0 or sec_size == 0:
        continue
    end = data.index(b'\0', strtab_off + name_off)
    if bytes(data[strtab_off + name_off:end]) == b'.upd_info':
        payload = info.encode('utf-8') + b'\0'
        if len(payload) > sec_size:
            raise SystemExit('.upd_info section too small (%d < %d)' % (sec_size, len(payload)))
        data[sec_off:sec_off + sec_size] = payload + b'\0' * (sec_size - len(payload))
        with open(path, 'wb') as f:
            f.write(data)
        raise SystemExit(0)

print('warn: no .upd_info section in the AppImage runtime; desktop entry metadata only', file=sys.stderr)
raise SystemExit(3)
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

  local version zsync_glob arch
  read -r version zsync_glob arch <<<"$(derive_meta "$img")"
  [ -n "$version" ] && [ -n "$zsync_glob" ] && [ -n "$arch" ] || {
    echo "error: failed to derive metadata for $img" >&2
    exit 1
  }

  local update_info="gh-releases-zsync|${REPO_OWNER}|${REPO_NAME}|latest|${zsync_glob}"

  local work
  work="$(mktemp -d)"
  WORKDIRS="$WORKDIRS $work"

  local super comp bs
  super="$(unsquashfs -s -o "$off" "$img")"
  comp="$(printf '%s\n' "$super" | sed -n 's/^Compression *//p' | head -1)"
  bs="$(printf '%s\n' "$super" | sed -n 's/^Block size *//p' | head -1)"
  [ -n "$comp" ] && [ -n "$bs" ] || { echo "error: cannot read superblock of $img" >&2; exit 1; }

  unsquashfs -q -n -o "$off" -d "$work/AppDir" "$img" >/dev/null

  local desktop
  desktop="$(find "$work/AppDir" -maxdepth 1 -name '*.desktop' | sort | head -n 1)"
  [ -n "$desktop" ] || { echo "error: $img: no desktop entry at the AppDir root" >&2; exit 1; }
  # Root .desktop is usually a symlink to usr/share/applications/<name>.desktop;
  # resolve so both the symlink and the real file see the metadata.
  local desktop_real
  desktop_real="$(python3 -c "import os,sys; print(os.path.realpath(sys.argv[1]))" "$desktop")"
  patch_desktop "$desktop_real" "$HOMEPAGE" "$version" "$arch" "$UPDATE_URL" "$update_info"
  if [ "$desktop" != "$desktop_real" ] && [ ! -e "$desktop_real" ]; then
    echo "error: $img: desktop entry symlink target missing: $desktop_real" >&2
    exit 1
  fi

  head -c "$off" "$img" > "$work/runtime.bin"
  if ! patch_upd_info "$work/runtime.bin" "$update_info"; then
    echo "$(basename "$img"): warn: runtime .upd_info not patched; relying on desktop entry metadata" >&2
  fi

  mksquashfs "$work/AppDir" "$work/fs.squashfs" \
    -noappend -no-progress -quiet \
    -comp "$comp" -b "$bs" \
    -all-root -no-xattrs -mkfs-time 0 >/dev/null

  cat "$work/runtime.bin" "$work/fs.squashfs" > "$work/new.AppImage"
  chmod +x "$work/new.AppImage"

  # --- verify before overwriting anything ---------------------------------
  local noff
  noff="$(elf_end "$work/new.AppImage")"
  [ "$noff" = "$off" ] || {
    echo "error: runtime length changed ($off -> $noff)" >&2
    exit 1
  }
  unsquashfs -q -n -o "$noff" -d "$work/check" "$work/new.AppImage" >/dev/null
  python3 - "$work/check" "$version" "$arch" "$HOMEPAGE" "$UPDATE_URL" "$update_info" <<'PY'
import glob, os, sys
root, version, arch, homepage, update_url, update_info = sys.argv[1:7]
desktops = sorted(glob.glob(os.path.join(root, '*.desktop')))
if not desktops:
    raise SystemExit('rebuild has no root .desktop')
text = open(os.path.realpath(desktops[0]), encoding='utf-8').read()
for key, value in [
    ('X-AppImage-Homepage', homepage),
    ('X-AppImage-Version', version),
    ('X-AppImage-Arch', arch),
    ('X-AppImage-UpdateURL', update_url),
    ('X-AppImage-UpdateInformation', update_info),
]:
    line = '%s=%s' % (key, value)
    if line not in text.splitlines():
        raise SystemExit('rebuilt desktop entry is missing %r' % line)
if not any(l.startswith('X-AppImage-Name=') for l in text.splitlines()):
    raise SystemExit('rebuilt desktop entry is missing X-AppImage-Name')
PY
  python3 - "$work/new.AppImage" "$off" "$update_info" <<'PY'
import sys
img, off, info = sys.argv[1], int(sys.argv[2]), sys.argv[3]
with open(img, 'rb') as f:
    head = f.read(off)
if info.encode() + b'\0' not in head:
    raise SystemExit('embedded update information missing from runtime ELF')
PY

  cat "$work/new.AppImage" > "$img"
  chmod +x "$img"

  zsyncmake -u "$(basename "$img")" -o "${img}.zsync" "$img" >/dev/null

  echo "$(basename "$img"): metadata added (X-AppImage-Version=$version, X-AppImage-Arch=$arch)"
  echo "$(basename "$img"): update info  $update_info"
  echo "$(basename "$img"): wrote $(basename "$img").zsync"
}

for f in "$@"; do
  process_one "$f"
done
