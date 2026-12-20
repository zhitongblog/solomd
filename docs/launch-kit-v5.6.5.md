# SoloMD v5.6.5 二次增长与发行实战包（2k → 5k+ Star 路线）

> 当前基线数据（2026-12-20）：**1,975 GitHub Stars · 150 Forks · 158,796+ GitHub Release 下载量 · 5 端全覆盖（macOS / Windows / Linux / iOS / Android）**。
>
> **背景说明**：阮一峰《科技爱好者周刊》、Show HN、少数派、小众软件此前在早期版本已发过冷启动。从 2,000 Star 冲向 5,000+ Star，核心不再是重复发“我做了一款 Markdown 编辑器”，而是打通 **① 存量 15.8 万下载用户转化 ② 尚未打透的 HelloGitHub / LINUX DO 阵地 ③ 官方商店与 Awesome 榜单长尾流量 ④ 硬核工程复盘文章 + 短视频强视觉演示**。

---

## 一、官方包管理器 & 基础设施一键动作（本周完成）

### 1. 提交 Homebrew 官方主库 Cask（`brew install --cask solomd`）
SoloMD 已有 1,975 Stars，远超 Homebrew 官方 75 Star 收录门槛。严格通过 `brew style`、`brew audit --cask --new --strict --online`、`brew livecheck` 与 `brew install/uninstall` 全部检查的公式已更新至 `packaging/homebrew/solomd.rb`（并已推送到 `zhitongblog/homebrew-cask:add-solomd-5.6.5`）。
> 注意：`zhitongblog` 账号因 v0.1.x 早期连续提 PR 目前处于 Homebrew org block 状态（`GraphQL: User is blocked`），需通过 Homebrew Discussions 申诉解封，或由社区独立用户提交 `Casks/s/solomd.rb`。

### 1b. 已提交的外部榜单与推荐通道（2026-12-20）
- **HelloGitHub 月刊推荐**：https://github.com/521xueweihan/HelloGitHub/issues/5153
- **jaywcjlove/awesome-mac（80k+ Stars，5 语种 README）**：https://github.com/jaywcjlove/awesome-mac/pull/6326
- **dkhamsing/open-source-ios-apps（54k+ Stars，iPhone & iPad）**：https://github.com/dkhamsing/open-source-ios-apps/pull/2660
- **serhii-londar/open-source-mac-os-apps（45k+ Stars）**：https://github.com/serhii-londar/open-source-mac-os-apps/pull/3134
- **punkpeye/awesome-mcp-servers（99k+ Stars）**：https://github.com/punkpeye/awesome-mcp-servers/pull/15034
- **yzfly/Awesome-MCP-ZH（7.9k+ Stars，中文 MCP 生态）**：https://github.com/yzfly/Awesome-MCP-ZH/pull/1801
- **0PandaDEV/awesome-windows（3.3k+ Stars）**：https://github.com/0PandaDEV/awesome-windows/pull/403
- **tehtbl/awesome-note-taking（1k+ Stars，开源笔记专榜）**：https://github.com/tehtbl/awesome-note-taking/pull/244
- **microsoft/winget-pkgs**：https://github.com/microsoft/winget-pkgs/pull/512299 （已合入）
- **rust-unofficial/awesome-rust**：已收录（PR #2387 已合入）

### 1c. 已上线双语硬核工程复盘博客（可直接投 HN / Lobste.rs / LINUX DO / V2EX）
- **English (HN / Lobste.rs / Reddit)**：https://solomd.app/blog/v5-6-engineering-notes/
- **中文（LINUX DO / V2EX / 掘金 / 知乎）**：https://solomd.app/zh/blog/v5-6-engineering-notes/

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

### 2. 尚未打透的国内高转化阵地：LINUX DO（主帖 + 挂 README 徽章）& B 站/小红书 30 秒演示
- **LINUX DO 标题**：`[开源大版本] SoloMD v5.6.5：从 15 万下载迭代到 5.6 —— 整篇笔记无损思维导图 + 白板 + WebDAV/百度网盘服务端 MOVE + 16 工具 MCP`
- **B 站 / 小红书 30 秒强视觉演示脚本**（比图文转化高 5–10 倍）：
  1. `0–5s`：展示 15 MB 秒开 + 纯粹所见即所得无语法闪烁。
  2. `5–13s`：按 `⌘⌥⇧V` 把一整篇带公式/代码块的长文档瞬间切成**无损思维导图视图**，改节点回写源码不丢公式表格。
  3. `13–20s`：行内嵌入 **Excalidraw / tldraw 白板**（按 `Esc` 退出）+ **Excel 复制直接贴出 Markdown 表格**。
  4. `20–26s`：一键导出带可编辑 MathML 公式的 Word / 带侧边搜索栏的独立 HTML + 坚果云/百度网盘/Git 免费五端加密同步。
  5. `26–30s`：GitHub MIT 完全免费开源，评论区置顶链接。

### 3. V2EX（分享创造 / 二次大版本复盘）发帖模板
- **标题建议**：`SoloMD 做到 v5.6.5（15.8 万次下载）的一些工程复盘：无损整篇思维导图、多端加密同步服务端 MOVE 与内置 MCP`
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

## 三、海外二次爆发打法（硬核工程文章 + 垂类痛点 + Awesome 榜单）

### 1. 硬核工程文章（发 `solomd.app/blog/` 后投 HN / Lobste.rs — 非 Show HN）
成熟项目上 HN 首页最稳的不是再发一次 Show HN，而是发一篇解决真实工程难题的技术复盘（文末自然附 GitHub 链接）：
- **选题 A**：*Running User JS Snippets Under Strict Tauri CSP (`blob:` ES Modules, Zero `unsafe-eval`)*
- **选题 B**：*Lessons from 158k Downloads Building Client-Side E2EE Multi-Device Sync (Sharded Manifests, Server-Side WebDAV `MOVE` & Offline Folder Renames)*
- **选题 C**：*Building a Lossless Whole-Note Mindmap View Over Raw Markdown Without Breaking Frontmatter, Tables, or LaTeX*

### 2. 垂类精准社区（按痛点切入，不发泛泛介绍）
- **`r/selfhosted` & `r/privacy`**：主打 **“Free client-side Argon2id + XChaCha20-Poly1305 E2EE WebDAV/NAS/S3/Git sync across 5 platforms (no $96/yr cloud subscription)”**。
- **`r/ClaudeAI` & `r/LocalLLaMA`**：主打 **“Giving Claude Code / Cursor / local Ollama direct 16-tool MCP access to a 15 MB local Markdown vault”**。
- **`r/ObsidianMD` & `r/Markdown`**：主打 **“Lossless Whole-Note Mindmap View + built-in tldraw/Excalidraw + native DOCX MathML export without Pandoc”**。

### 3. 高权重 Awesome Lists（长期自然 Star 流量）
- `tauri-apps/awesome-tauri`
- `punkpeye/awesome-mcp-servers` & `modelcontextprotocol/servers`
- `mundimark/awesome-markdown`
- `awesome-selfhosted/awesome-selfhosted`（WebDAV / E2EE 客户端）

### 4. 存量 15.8 万下载用户转化（最大增量池）
当前 158,796 次下载对应 1,975 Stars（转化率仅 **1.2%**）。将下载→Star 转化提升至 3% 即可新增 **+2,800 Stars**：
- 在应用内「更新完成提示 / 关于页」加一个克制、可关闭的一行入口：`喜欢 SoloMD？去 GitHub 点个 Star ⭐ 帮助更多人发现它`（不弹窗打扰）。
- 在 README 顶部挂稳 QQ/微信用户群徽章，把零散下载用户沉淀为活跃核心群，每次大版本发版形成口碑裂变。
