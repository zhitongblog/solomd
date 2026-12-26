#!/usr/bin/env node
/**
 * Render Homebrew Cask (`Casks/solomd.rb`) and Scoop manifest (`bucket/solomd.json`)
 * directly from a published GitHub Release's `SHA256SUMS.txt`.
 *
 * Asset naming matches `.github/workflows/release.yml` & `scripts/build-mac.sh`:
 *   - macOS universal DMG:       SoloMD_<ver>_universal.dmg
 *   - Windows x64 portable ZIP:  SoloMD_<ver>_x64-portable.zip
 *   - Windows arm64 portable:    SoloMD_<ver>_arm64-portable.zip
 *
 * Usage:
 *   node scripts/render-package-manifests.mjs --version 5.6.3 --sums SHA256SUMS.txt --out dist-manifests
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseSha256Sums(content) {
  const map = new Map();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const sha = m[1].toLowerCase();
    const file = path.basename(m[2].trim());
    map.set(file, sha);
  }
  return map;
}

export function renderHomebrewCask({ version, dmgSha256, repo = 'zhitongblog/solomd' }) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(dmgSha256)) {
    throw new Error(`Invalid DMG SHA-256: ${dmgSha256}`);
  }
  const sha = dmgSha256.toLowerCase();
  return `cask "solomd" do
  version "${version}"
  sha256 "${sha}"

  url "https://github.com/${repo}/releases/download/v#{version}/SoloMD_#{version}_universal.dmg"
  name "SoloMD"
  desc "Local-first Markdown editor with mindmap, whiteboards, E2EE sync, and AI"
  homepage "https://solomd.app/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on :macos

  app "SoloMD.app"

  zap trash: [
    "~/Library/Application Scripts/app.solomd.quicklook",
    "~/Library/Application Support/app.solomd",
    "~/Library/Caches/app.solomd",
    "~/Library/Containers/app.solomd.quicklook",
    "~/Library/HTTPStorages/app.solomd.binarycookies",
    "~/Library/Preferences/app.solomd.plist",
    "~/Library/Saved Application State/app.solomd.savedState",
    "~/Library/WebKit/app.solomd",
  ]
end
`;
}

export function renderScoopManifest({
  version,
  x64Sha256,
  arm64Sha256,
  repo = 'zhitongblog/solomd',
}) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(x64Sha256)) {
    throw new Error(`Invalid x64 ZIP SHA-256: ${x64Sha256}`);
  }
  const arch = {
    '64bit': {
      url: `https://github.com/${repo}/releases/download/v${version}/SoloMD_${version}_x64-portable.zip`,
      hash: x64Sha256.toLowerCase(),
    },
  };
  if (arm64Sha256 && /^[0-9a-f]{64}$/i.test(arm64Sha256)) {
    arch.arm64 = {
      url: `https://github.com/${repo}/releases/download/v${version}/SoloMD_${version}_arm64-portable.zip`,
      hash: arm64Sha256.toLowerCase(),
    };
  }
  const manifest = {
    version,
    description: 'Lightweight, local-first Markdown editor and personal knowledge workspace',
    homepage: 'https://solomd.app',
    license: 'MIT',
    architecture: arch,
    bin: 'SoloMD.exe',
    shortcuts: [['SoloMD.exe', 'SoloMD']],
    checkver: {
      github: `https://github.com/${repo}`,
    },
    autoupdate: {
      architecture: {
        '64bit': {
          url: `https://github.com/${repo}/releases/download/v$version/SoloMD_$version_x64-portable.zip`,
        },
        ...(arch.arm64
          ? {
              arm64: {
                url: `https://github.com/${repo}/releases/download/v$version/SoloMD_$version_arm64-portable.zip`,
              },
            }
          : {}),
      },
      hash: {
        url: '$baseurl/SHA256SUMS.txt',
      },
    },
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const version = (opts.version || '').replace(/^v/, '').trim();
  const sumsPath = opts.sums || '';
  const outDir = opts.out || 'dist-manifests';
  const repo = opts.repo || 'zhitongblog/solomd';

  if (!version || !sumsPath) {
    console.error(
      'Usage: node scripts/render-package-manifests.mjs --version <X.Y.Z> --sums <SHA256SUMS.txt> [--out <dir>]',
    );
    process.exit(1);
  }
  const sums = parseSha256Sums(fs.readFileSync(sumsPath, 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });

  const dmgName = `SoloMD_${version}_universal.dmg`;
  const x64ZipName = `SoloMD_${version}_x64-portable.zip`;
  const arm64ZipName = `SoloMD_${version}_arm64-portable.zip`;

  const summary = { version, homebrew: false, scoop: false };

  const dmgSha = sums.get(dmgName);
  if (dmgSha) {
    const cask = renderHomebrewCask({ version, dmgSha256: dmgSha, repo });
    fs.writeFileSync(path.join(outDir, 'solomd.rb'), cask, 'utf8');
    summary.homebrew = true;
    console.log(`Rendered Homebrew Cask (${dmgName}: ${dmgSha.slice(0, 12)}…)`);
  } else {
    console.warn(`Skipping Homebrew Cask: ${dmgName} not found in ${sumsPath}`);
  }

  const x64Sha = sums.get(x64ZipName);
  const arm64Sha = sums.get(arm64ZipName);
  if (x64Sha) {
    const scoop = renderScoopManifest({
      version,
      x64Sha256: x64Sha,
      arm64Sha256: arm64Sha,
      repo,
    });
    fs.writeFileSync(path.join(outDir, 'solomd.json'), scoop, 'utf8');
    summary.scoop = true;
    console.log(
      `Rendered Scoop manifest (${x64ZipName}: ${x64Sha.slice(0, 12)}…${arm64Sha ? `, arm64: ${arm64Sha.slice(0, 12)}…` : ''})`,
    );
  } else {
    console.warn(`Skipping Scoop manifest: ${x64ZipName} not found in ${sumsPath}`);
  }

  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
}
