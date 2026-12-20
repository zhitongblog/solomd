# SoloMD v5.6.5 推广与发行实战包（参考 Motty 增长飞轮）

> 当前基线数据（2026-12-20）：**1,975 GitHub Stars · 150 Forks · 158,796+ GitHub Release 下载量 · 5 端全覆盖（macOS / Windows / Linux / iOS / Android）**。
>
> **冲榜策略核心**：不要分散零星发帖。挑一个**周二～周四上午 10:00（北京时间）** 或 **周末上午**，在 48 小时内集中联动投放 **HelloGitHub + 阮一峰周刊 + LINUX DO + V2EX + 少数派/小众软件 + Show HN + Reddit**，把单日新增 Star 拉过 150–300 门槛，撬动 GitHub Trending 与 Trendshift 的免费自然流量，随后把 HelloGitHub / Trendshift 徽章反挂回 `README.md` 顶部形成长期复利。

---

## 一、官方包管理器 & 基础设施一键动作（本周完成）

### 1. 提交 Homebrew 官方主库 Cask（`brew install --cask solomd`）
SoloMD 已有 1,975 Stars，远超 Homebrew 官方 75 Star 收录门槛。严格符合 `brew audit --new --cask` 规范的公式已生成在 `packaging/homebrew/solomd.rb`。

```bash
# 1. Fork 或同步 zhitongblog/homebrew-cask，将 packaging/homebrew/solomd.rb 复制到 Casks/s/solomd.rb
gh repo fork Homebrew/homebrew-cask --clone=false || true
git clone --depth 1 https://github.com/zhitongblog/homebrew-cask.git /tmp/homebrew-cask
cd /tmp/homebrew-cask
git remote add upstream https://github.com/Homebrew/homebrew-cask.git || true
git fetch upstream master --depth 1
git checkout -b add-solomd-5.6.5 upstream/master
cp /Volumes/Dev/code/notebook/packaging/homebrew/solomd.rb Casks/s/solomd.rb
git add Casks/s/solomd.rb
git commit -m "solomd 5.6.5 (new cask)"
git push -u origin add-solomd-5.6.5
gh pr create --repo Homebrew/homebrew-cask \
  --head zhitongblog:add-solomd-5.6.5 \
  --title "solomd 5.6.5 (new cask)" \
  --body "Local-first, MIT-licensed Markdown editor built with Tauri 2 + Rust (1,975+ stars, 158k+ downloads, signed & notarized universal DMG)."
```

### 2. 开启 Cloudflare R2 全球下载镜像（`dl.solomd.app`，彻底摆脱 Gitee 1 GB 限制）
Workflow `.github/workflows/mirror-r2.yml` 与脚本 `scripts/mirror-r2-release.mjs` 已就位，只需在 Cloudflare 控制台创建一个 R2 桶（绑定自定义域名 `dl.solomd.app`），然后在 GitHub 仓库 `Settings → Secrets and variables → Actions` 添加 4 个 Secret：
- `R2_ENDPOINT`：`https://<你的 Cloudflare Account ID>.r2.cloudflarestorage.com`
- `R2_BUCKET`：`solomd-releases`
- `R2_ACCESS_KEY_ID` & `R2_SECRET_ACCESS_KEY`

配好后在 Actions 手动触发一次 `Mirror Release to Cloudflare R2`（输入 `v5.6.5`），之后每次发版都会自动零流量费同步全部资产并更新 `releases/latest.json`。

### 3. 开启自动化 Tap/Bucket 同步 Secret（可选）
在 GitHub Actions Secrets 填入：
- `HOMEBREW_TAP_TOKEN`（对 `zhitongblog/homebrew-solomd` 与 `zhitongblog/homebrew-tap` 有 `contents: write`）
- `SCOOP_BUCKET_TOKEN`（对 `zhitongblog/scoop-bucket` 有 `contents: write`）
- `CNB_TOKEN`（CNB 国内镜像 Token）

### 4. 免费开源 Windows 代码签名（消除 SmartScreen 蓝屏拦截）
前往 <https://about.signpath.io/product/open-source> 为 `zhitongblog/solomd` 申请免费 OSS 签名证书，审核通过后接入 `.github/workflows/release.yml` 签名 `.msi` 与 `SoloMD.exe`。

---

## 二、中文高转化社区投稿文案（直接复制发布）

### 1. HelloGitHub 提交（https://github.com/521xueweihan/HelloGitHub/issues/new）
- **项目名称**：SoloMD
- **项目地址**：https://github.com/zhitongblog/solomd
- **项目语言**：Rust / TypeScript / Vue
- **推荐理由**：
  > 一款免费开源（MIT）、安装包仅约 15 MB 的五端本地优先 Markdown 编辑器与知识库（macOS / Windows / Linux / iOS / Android），基于 Tauri 2 + Rust + CodeMirror 6 构建，不依赖 Electron。
  > 兼顾 Typora 式的纯粹所见即所得与 Obsidian 式的本地双链知识库：支持整篇笔记无损思维导图视图、全局任务思维导图、内置 tldraw/Excalidraw 交互白板、Markmap 图形编辑、全模式内容折叠与文档缩略图；自带免安装 Pandoc 的 9 格式统一导出（PDF/Word/HTML/MDZip 等）与五端免费端到端加密同步（iCloud/坚果云 WebDAV/百度网盘服务端 MOVE/按文件夹多 Git 仓库）；还内置零配置本地 AI（Ollama/LM Studio）与 16 工具 MCP Server，可直接让 Claude Code / Cursor 读写本地笔记库。累计下载超 15 万次，持续高频迭代至 v5.6.5。

### 2. 阮一峰《科技爱好者周刊》自荐（https://github.com/ruanyf/weekly/issues/new）
- **标题**：`自荐工具：SoloMD — 15 MB 开源五端 Markdown 编辑器（无损思维导图 + 白板 + 免费加密同步 + 内置 MCP）`
- **正文**：
  > 自荐一款我持续维护的 MIT 开源本地优先 Markdown 编辑器 **SoloMD**（https://github.com/zhitongblog/solomd ，官网 https://solomd.app/zh ）。
  >
  > 用 Tauri 2 + Rust + Vue 3 + CodeMirror 6 构建，Windows 安装包约 14 MB、macOS 通用包约 30 MB，覆盖 macOS / Windows / Linux（含信创 glibc 2.28）/ iOS / Android 五端，所有笔记以纯 `.md` 文件存在本地文件夹里，无账号、无订阅。
  >
  > 相比传统编辑器，最新 v5.6.5 补齐了几项高频刚需：
  > 1. **5 种视图模式**：纯粹所见即所得、实时编辑、分屏源码、阅读模式，以及直接把整篇笔记转为可交互编辑的**无损思维导图视图**（同时保留 Frontmatter、表格、代码块与 LaTeX）和全库**全局任务思维导图**。
  > 2. **内置白板与全模式折叠**：原生支持 tldraw / Excalidraw 白板、Markmap 图形编辑器、Mermaid/KaTeX、标题与代码块折叠及文档缩略图。
  > 3. **免费五端加密同步**：支持 iCloud、坚果云/Nextcloud WebDAV、百度网盘（支持服务端 MOVE 重命名免重复上传）、S3/R2 以及按文件夹绑定不同 Git 仓库，支持 Argon2id + XChaCha20-Poly1305 端到端加密。
  > 4. **9 格式直出导出 + 本地 AI / MCP**：核心格式无需装 Pandoc 即可导出矢量 PDF、原生 MathML Word (`.docx`)、独立 HTML 与 MDZip (`.mdz`)；内置 OPR 本地模型自动探测和 16 工具 `solomd-mcp`，支持 Claude Code / Cursor 直接读写笔记库。

### 3. LINUX DO / V2EX（分享创造）深度发帖模板
- **标题建议**：
  - LINUX DO：`[开源自荐] SoloMD v5.6.5：15MB 非 Electron 五端 Markdown 编辑器 —— 整篇笔记无损导图 + 白板 + 免费 WebDAV/百度网盘/Git 加密同步 + 内置 MCP`
  - V2EX：`SoloMD v5.6.5 发布：15MB 开源免费替代 Typora + Obsidian，五端加密同步 + 整篇笔记思维导图 + 内置 MCP`
- **正文要点**（务必配 2–3 张真实截图：`web/public/v5/mac-light.webp`、`mac-dark.webp`、`mac-split.webp`）：
  > 断断续续迭代到 v5.6.5、GitHub 下载量过了 15 万，专门来和大家汇报一下进展，也收集一波真实吐槽。
  >
  > **为什么要做 SoloMD？**
  > 写 Markdown 一直有个纠结：Typora 写起来舒服但收费且没双链/同步/移动端；Obsidian 生态强但 Electron 吃内存、官方同步 $96/年、中文和导出 Word/PDF 得装一堆插件。所以我用 Tauri 2 + Rust + Vue 3 + CodeMirror 6 做了个全内置的 MIT 开源方案：
  >
  > - **轻量原生**：Win 安装包 ~14MB、Linux ~16MB（含 glibc 2.28 兼容版）、Mac 双架构公证包 ~30MB，iOS/Android App Store & Google Play 均已上架。
  > - **最新 v5.6.x 几个比较好玩的更新**：
  >   - **整篇笔记无损思维导图（`⌘⌥⇧V`）**：把任意一篇笔记直接变成可折叠/就地编辑的导图，改完写回只动对应标题/列表行，绝不破坏 Frontmatter、表格、代码块和公式；任务面板也加了**全局任务思维导图**。
  >   - **免费多端加密同步**：坚果云/群晖 WebDAV、百度网盘、OneDrive、S3/R2、Git（支持同一工作区下不同子文件夹绑不同仓库），WebDAV 和百度网盘重命名文件夹直接走服务端 `MOVE`，不用重新上传几百 MB 附件。
  >   - **全模式内容折叠 + 文档缩略图 + tldraw/Excalidraw 白板 + MDZip (`.mdz`)**。
  >   - **零配置本地 AI & 内置 MCP Server**：自动发现本机 Ollama / LM Studio，自带 16 工具 `solomd-mcp` 给 Claude Code / Cursor 用；支持写 JavaScript 脚本片段（CSP 沙箱安全执行，带 CodeMirror 6 编辑框）。
  >
  > **安装方式**：
  > - macOS：`brew install --cask zhitongblog/solomd/solomd` 或 Mac App Store
  > - Windows：`winget install zhitongblog.SoloMD` / `scoop bucket add extras && scoop install solomd`
  > - 国内高速镜像：AtomGit / Gitee（在 GitHub README 顶部有直链）
  >
  > 开源地址：https://github.com/zhitongblog/solomd
  > 官网与完整帮助中心：https://solomd.app/zh
  >
  > 欢迎大家拍砖，同步冲突、大文档性能、Linux 兼容或任何顺手度问题直接提 Issue，我都会跟进修复！

---

## 三、海外开发者社区发帖文案（Show HN / Reddit）

### 1. Hacker News (`Show HN`)
- **Title**: `Show HN: SoloMD – 15 MB open-source local-first Markdown editor (Tauri/Rust, E2EE sync, mindmap, MCP)`
- **URL**: `https://github.com/zhitongblog/solomd`
- **First comment** (crucial on HN — authentic, technical, zero hype):
  > Hi HN, I'm the author of SoloMD (MIT, Tauri 2 + Rust + Vue 3 + CodeMirror 6).
  >
  > I wanted Typora's calm single-pane live editing together with Obsidian's plain-folder vault, without Electron overhead (~14 MB Windows MSI, ~16 MB Linux deb/rpm, ~30 MB notarized macOS universal DMG, plus native iOS and Android apps) and without paying $96/yr for sync or configuring Pandoc/plugins for basic exports.
  >
  > A few engineering choices that might be interesting to folks here:
  > - **Lossless whole-note mindmap view**: edits in the mindmap view patch only the exact heading/list line ranges in the source Markdown so frontmatter, fenced code blocks, tables, and LaTeX stay byte-for-byte untouched.
  > - **Client-side E2EE sync on your own storage**: Argon2id + XChaCha20-Poly1305 sharded sync over WebDAV (with server-side `MOVE` on folder renames), S3/R2, iCloud, or per-folder Git remotes (`libgit2` vendored). No SoloMD servers.
  > - **Strict CSP & security**: API keys live in OS keychains, HTML preview iframes never get `allow-same-origin`, and user JS script snippets compile via `blob:` ES modules with zero `'unsafe-eval'`.
  > - **Bundled 16-tool MCP server (`solomd-mcp`)**: lets Claude Code, Cursor, or Codex search/edit your local vault with multi-vault federation.
  >
  > Happy to answer questions on Tauri/WKWebView/WebView2 quirks, CJK IME handling in CodeMirror 6, or sync conflict resolution!

### 2. Reddit (`r/opensource`, `r/Markdown`, `r/ObsidianMD`, `r/selfhosted`)
- **Title**: `SoloMD v5.6.5 (MIT, ~15 MB, Tauri/Rust) — Local-first Markdown editor across 5 platforms with lossless whole-note mindmap, tldraw/Excalidraw whiteboards, free WebDAV/Git E2EE sync, 9-format export & bundled MCP`
- **Body**: Attach 2–3 real screenshots (`mac-light.webp`, `mac-dark.webp`, `mac-split.webp`) + link to GitHub & `solomd.app/compare/vs-obsidian`, highlight **MIT open-source**, **plain `.md` files**, **zero subscription**, **WebDAV/NAS/Nextcloud E2EE sync**, and **native mobile apps**.
