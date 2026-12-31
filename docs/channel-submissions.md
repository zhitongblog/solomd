# SoloMD Channel Submission Materials (`v5.8.3`)

Ready-to-submit manifests, verified SHA-256 digests, and store listing copy for the three highest-ROI channels not yet live.

---

## 1. Homebrew Official `homebrew-cask`

- **Manifest**: [packaging/homebrew/solomd.rb](../packaging/homebrew/solomd.rb) (updated to `v5.8.3`)
- **DMG SHA-256**: `385edb14eb54783b34e532c2d383126a35c506a4d0b906d7df68c56f776e055a`
- **Target Path in `Homebrew/homebrew-cask`**: `Casks/s/solomd.rb`

### Submission Steps
```bash
# 1. Fork Homebrew/homebrew-cask on GitHub and clone your fork
gh repo fork Homebrew/homebrew-cask --clone
cd homebrew-cask
git checkout -b solomd-5.8.3

# 2. Copy the verified cask definition
cp /Volumes/Dev/code/notebook/packaging/homebrew/solomd.rb Casks/s/solomd.rb

# 3. Run Homebrew's strict audit before opening the PR
brew audit --new --cask Casks/s/solomd.rb
brew style --fix Casks/s/solomd.rb

# 4. Commit, push, and open PR
git add Casks/s/solomd.rb
git commit -m "solomd 5.8.3 (new cask)"
git push -u origin solomd-5.8.3
gh pr create --repo Homebrew/homebrew-cask --title "solomd 5.8.3 (new cask)" \
  --body "Add SoloMD (https://solomd.app/), a free MIT-licensed local-first Markdown editor built with Tauri 2 + Rust."
```

> **Note**: Check `homebrew-cask` notability criteria (GitHub stars / forks / watchers) before submitting; SoloMD already ships a notarized Developer ID universal DMG.

---

## 2. Flathub (Official Flatpak Repository)

- **Manifest**: [packaging/flathub/app.solomd.SoloMD.yml](../packaging/flathub/app.solomd.SoloMD.yml) (updated to `v5.8.3`, both `x86_64` and `aarch64`)
- **App ID**: `app.solomd.SoloMD`
- **Deb Checksums**:
  - `SoloMD_5.8.3_amd64.deb`: `330c229842859862b99ccdfbfc7309ff7a85e78d89604fd59a5fa9180eced24f`
  - `SoloMD_5.8.3_arm64.deb`: `c9cfdcef8e9fa5291e5fa8a4270ebdf60da70526a0891670b58c1fb21a4ec4ac`
- **Metainfo & Desktop**:
  - [packaging/flathub/app.solomd.SoloMD.metainfo.xml](../packaging/flathub/app.solomd.SoloMD.metainfo.xml)
  - [packaging/flathub/app.solomd.SoloMD.desktop](../packaging/flathub/app.solomd.SoloMD.desktop)

### Submission Steps
```bash
# 1. Validate locally (Linux host or Docker)
flatpak-builder --force-clean --repo=repo build-dir packaging/flathub/app.solomd.SoloMD.yml
flatpak run org.freedesktop.appstream-glib validate packaging/flathub/app.solomd.SoloMD.metainfo.xml

# 2. Fork https://github.com/flathub/flathub and branch off `new-pr`
gh repo fork flathub/flathub --clone
cd flathub
git checkout -b app.solomd.SoloMD origin/new-pr
cp /Volumes/Dev/code/notebook/packaging/flathub/app.solomd.SoloMD.* .
git add .
git commit -m "Add app.solomd.SoloMD"
git push -u origin app.solomd.SoloMD
gh pr create --repo flathub/flathub --base new-pr --title "Add app.solomd.SoloMD" \
  --body "Local-first Markdown editor built with Tauri 2 + Rust (MIT licensed). Upstream: https://github.com/zhitongblog/solomd"
```

---

## 3. Microsoft Edge Add-ons & Chrome Web Store (`SoloMD Web Clipper`)

- **Upload Package**: `solomd-clipper-chrome.zip` from `v5.8.3` release
  - URL: `https://github.com/zhitongblog/solomd/releases/download/v5.8.3/solomd-clipper-chrome.zip`
  - SHA-256: `264f84addc4b5e4501251edd7c442d274fe9814f5e18fe5d901bbc4aa1568dfe`
- **Firefox Package** (optional): `solomd-clipper-firefox.zip`
- **Store Consoles**:
  - Microsoft Edge Add-ons (accessible directly in mainland China, zero fee): https://partner.microsoft.com/dashboard/microsoftedge/overview
  - Chrome Web Store ($5 one-time developer registration): https://chrome.google.com/webstore/devconsole
- **Privacy Policy URL**: `https://solomd.app/privacy/`
- **Support / Homepage URL**: `https://solomd.app/`

### Store Listing Copy (EN)
- **Name**: `SoloMD Web Clipper`
- **Summary (≤132 chars)**: `Save any web page or selection as clean Markdown straight into your local SoloMD vault. 100% private, no cloud account.`
- **Description**:
  > Clip articles, documentation, and highlighted text directly into clean Markdown (`.md`) files inside your local SoloMD knowledge base.
  >
  > - Converts page content to clean Markdown offline inside your browser
  > - Preserves headings, links, code blocks, lists, and tables
  > - Sends clips directly to SoloMD via `solomd://` deep link or downloads a `.md` file
  > - Zero accounts, zero tracking, MIT open source

### Store Listing Copy (ZH)
- **名称**：`SoloMD 网页剪藏`
- **简介（≤132 字）**：`一键将任意网页或选中文字转为干净的 Markdown 笔记，直接保存到本地 SoloMD 知识库。100% 离线隐私，无需登录账号。`
- **详细描述**：
  > 将文章、技术文档或选中段落一键转换为干净标准的 Markdown（`.md`），直达你的本地 SoloMD 知识库。
  >
  > - 浏览器本地完成 HTML → Markdown 转换，保留标题、代码块、表格与链接
  > - 支持通过 `solomd://` 深链直接写入 SoloMD 或导出 `.md` 文件
  > - 零账号、零跟踪、MIT 开源免费

### Permission Justifications (for Store Review)
- `activeTab`: Reads the current page's HTML only when the user clicks the clipper icon.
- `scripting`: Injects the content extraction script on demand inside the active tab to convert article markup into Markdown.
- `storage`: Saves user preferences (clip template, default folder, image handling) locally in the browser.
- `contextMenus`: Adds a "Clip selection to SoloMD" right-click menu item.
