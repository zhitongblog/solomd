# Security Policy / 安全政策

## ⚠️ Official Identity & Anti-Malware Notice / 官方身份与防投毒声明

- **Official Maintainer Account**: Only trust replies and release artifacts from **`@zhitongblog`** (Repository Owner).
- **Never run unknown commands from issue comments**: Maintainers will **never** ask you to paste obfuscated PowerShell (`iex`, `irm`), `curl | sh`, or third-party executables from comments to "fix" an issue. See [#846](https://github.com/zhitongblog/solomd/issues/846).
- **Verify Downloads**: Every official release on GitHub Releases ships with `SHA256SUMS.txt`. macOS `.dmg` packages are Apple Developer ID signed & notarized.

---

## Supported Versions / 受支持版本

Security fixes are delivered continuously to the latest `v5.x` release across macOS, Windows, Linux, iOS, and Android. Please upgrade to the latest release from [solomd.app](https://solomd.app) or [GitHub Releases](https://github.com/zhitongblog/solomd/releases).

---

## Reporting a Vulnerability / 报告安全漏洞

Please **do not** disclose unpatched security vulnerabilities in public GitHub issues.

Instead, report them privately via either channel:

1. **GitHub Private Security Advisory** (preferred):
   [Report a vulnerability](https://github.com/zhitongblog/solomd/security/advisories/new)
2. **Direct Email**:
   `slushy@139.com` (Subject prefix: `[SoloMD Security]`)

### What to Include / 报告内容建议
- Affected SoloMD version and OS/platform
- Steps to reproduce or proof of concept
- Potential security impact (e.g., sandbox escape, XSS in Markdown/HTML preview, path traversal, credential leak in logs/sync)

### Response Timeline / 响应承诺
- **Acknowledgement**: Within **48 hours**
- **Fix & Coordinated Disclosure**: Critical issues (HTML preview sandbox escape, token/key leakage, RCE) are prioritized for an immediate patch release, with full credit on our Release Notes and [solomd.app/thanks](https://solomd.app/thanks) (unless you prefer to remain anonymous).
