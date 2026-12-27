## Summary / 变更说明

<!-- Briefly describe what this PR changes and why. / 简要说明本次改动的内容与目的 -->

- 

## Related Issue / 关联 Issue

<!-- e.g. Fixes #123 / Closes #456 -->
- 

## Checklist / 提交前自检

- [ ] Ran `cd app && npm run gate:static` (Tauri IPC parity, event bus closure, dark theme `themeFamily()`, i18n keys & golden Markdown corpus)
- [ ] Ran `cd app && npm test` and `cd app && npm run build` with 0 errors
- [ ] If Rust code was modified, ran `cd app/src-tauri && cargo check --bin SoloMD && cargo test --lib`
- [ ] Verified both Light and Dark themes (using `themeFamily(settings.theme) === 'dark'`, never hardcoding `=== 'dark'`)
- [ ] Added/updated a minimal unit test if fixing a bug

## Credit / 贡献者鸣谢

- Merged PRs are automatically credited on [solomd.app/thanks](https://solomd.app/thanks) and the README All Contributors wall! Feel free to note your preferred display name below if different from your GitHub username.
