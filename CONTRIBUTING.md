# Contributing to SoloMD / 参与贡献 SoloMD

Thank you for your interest in making SoloMD better! Whether you fix a bug, craft a theme, build a plugin, improve a translation, report an edge case, or share SoloMD with others, every contribution is credited on **[solomd.app/thanks](https://solomd.app/thanks)** and our **README All Contributors wall**.

感谢你关注并愿意一起打磨 SoloMD！无论是修复 Bug、制作主题/插件、完善翻译、深度测试，还是分享推荐，每一位贡献者都会被收录至官网 **[鸣谢墙](https://solomd.app/zh/thanks)** 与 **README 贡献者列表**。

---

## 5 Ways to Contribute / 五种参与方式

1. **Bug Reports & Feature Ideas (`🐛` / `🤔`)**: Open an issue with your OS, SoloMD version, and minimal reproduction steps.
2. **Code & Performance (`💻`)**: Pick an open issue labeled [`good first issue`](https://github.com/zhitongblog/solomd/labels/good%20first%20issue) or [`help wanted`](https://github.com/zhitongblog/solomd/labels/help%20wanted).
3. **Plugins & AI Skills (`🧩`)**: Build publishing/workflow plugins or Agent Skills — see the [Plugin Marketplace](https://solomd.app/plugins/) and [Plugin Registry Repo](https://github.com/zhitongblog/solomd-plugins).
4. **Community Themes & i18n (`🎨` / `🌍`)**: Share custom CSS themes or help polish any of our 35 locales in `app/src/i18n/`.
5. **Testing & Promotion (`📣`)**: Test beta builds across macOS / Windows / Linux / iOS / Android, or write a review/guide ([solomd.app/promote](https://solomd.app/promote)).

---

## Local Development Setup / 本地开发启动

### Prerequisites / 环境依赖
- **Node.js** 20+ & **npm** / **pnpm**
- **Rust** stable toolchain (`rustup`)
- Platform WebView dependencies required by [Tauri v2](https://v2.tauri.app/start/prerequisites/)

### Run Desktop App / 启动桌面端
```bash
cd app
npm install
npm run tauri dev
```

### Run Website (`solomd.app`) / 启动官网
```bash
pnpm --dir web install
pnpm --dir web dev
```

---

## Quality Gate (Before Opening a PR) / 提交 PR 前的质量门禁

SoloMD enforces a unified cross-platform quality gate so regressions never slip through:

```bash
cd app
npm run gate:static   # Fast static invariants (IPC parity, event bus, 5 dark themes, 35-locale i18n, golden Markdown corpus)
npm test              # Full frontend unit & perf benchmark suite
npm run build         # TypeScript check + production Vite bundle
```

If you touched Rust files under `app/src-tauri/` or `mcp-server/`:
```bash
cd app/src-tauri && cargo check --bin SoloMD && cargo test --lib
```

Or run the entire 5-stage gate in one command:
```bash
cd app && npm run gate
```

### Key Coding Conventions / 核心规范
- **All 5 Dark Themes**: Never write `settings.theme === 'dark'`. Always use `themeFamily(settings.theme) === 'dark'`.
- **i18n**: Keep `app/src/i18n/*.ts` files in **LF** line endings and preserve key parity across all 35 locales. Only `en` is statically imported; all other locales stay dynamically code-split.
- **Tauri IPC Parity**: Every frontend `invoke('cmd')` must be registered in Rust `generate_handler![]` across both `lib.rs` and `runner.rs` (for shared commands).
- **One Bug = One Regression Test**: Every bug fix should include a minimal test under `app/src/lib/` or `app/src-tauri/src/`.

---

## Community & Support / 社区与安全提醒

- **Questions & Discussions**: [GitHub Discussions](https://github.com/zhitongblog/solomd/discussions)
- **Security**: Never run untrusted terminal/PowerShell commands posted by strangers in issue comments. Official replies always come from **`@zhitongblog`** (Owner). See [SECURITY.md](SECURITY.md).
- **License**: By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
