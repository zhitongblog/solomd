#!/usr/bin/env node
/**
 * Generate crisp 1200x630 bilingual Open Graph / social share cards for SoloMD:
 *   - web/public/og-image.png    (English)
 *   - web/public/og-image-zh.png (Chinese)
 *
 * Uses headless Google Chrome over CDP (zero external npm dependencies).
 *
 * Usage:
 *   node web/scripts/generate-og-images.mjs [--out-dir <dir>]
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.SOLOMD_REPO_ROOT || path.resolve(__dirname, '..', '..');
const DEFAULT_OUT = path.join(REPO_ROOT, 'web', 'public');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

function parseArgs(argv) {
  let outDir = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    }
  }
  return { outDir };
}

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Google Chrome / Chromium not found. Set CHROME_PATH env var.');
}

function readDataUri(absPath, mime) {
  const buf = fs.readFileSync(absPath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function resolveScreenshot(lang) {
  const candidates =
    lang === 'zh'
      ? [
          path.join(REPO_ROOT, 'app-store', 'v5', 'screenshots-raw', 'macos', 'zh-Hans', '04-dark.png'),
          path.join(REPO_ROOT, 'web', 'public', 'v5', 'mac-split-dark.webp'),
          path.join(REPO_ROOT, 'web', 'public', 'demo', 'solomd-hero.png'),
        ]
      : [
          path.join(REPO_ROOT, 'app-store', 'v5', 'screenshots-raw', 'macos', 'en-US', '04-dark.png'),
          path.join(REPO_ROOT, 'web', 'public', 'v5', 'en', 'mac-split-dark.webp'),
          path.join(REPO_ROOT, 'web', 'public', 'demo', 'solomd-hero.png'),
        ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const mime = p.endsWith('.webp') ? 'image/webp' : 'image/png';
      return readDataUri(p, mime);
    }
  }
  throw new Error(`No desktop screenshot found for lang=${lang}`);
}

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="46" height="46">
  <rect width="1024" height="1024" rx="220" fill="#181512"/>
  <rect x="18" y="18" width="988" height="988" rx="204" fill="none" stroke="rgba(255,159,64,0.34)" stroke-width="24"/>
  <g fill="#FF9F40">
    <path d="M332 210H456L332 824H208Z"/>
    <path d="M596 210H720L596 824H472Z"/>
    <path d="M158 354H846L820 482H132Z"/>
    <path d="M110 574H798L772 702H84Z"/>
  </g>
  <path d="M512 434 590 512 512 590 434 512Z" fill="#181512"/>
  <path d="M512 454 570 512 512 570 454 512Z" fill="#FFF9EF"/>
  <path d="M512 478 546 512 512 546 478 512Z" fill="#FF9F40"/>
  <circle cx="512" cy="512" r="10" fill="#FFF9EF"/>
</svg>`;

const SPECS = {
  en: {
    file: 'og-image.png',
    badge: 'FREE · OPEN SOURCE · MIT',
    titleLine1: 'The calm, native',
    titleAccent: 'Markdown editor.',
    subtitle:
      'Typora-style Live WYSIWYG, 5-platform free encrypted sync, Mindmap View, local AI & MCP, and 28-platform publishing.',
    pills: ['~14 MB Native', '5 Platforms', '0 Subscriptions', '28 Publishers'],
    platforms: 'macOS · Windows · Linux · iOS · Android',
  },
  zh: {
    file: 'og-image-zh.png',
    badge: '永久免费开源 · MIT 协议',
    titleLine1: '克制、原生的',
    titleAccent: '全平台 Markdown 编辑器',
    subtitle:
      '所见即所得实时编辑 · 五端免费加密同步 · 双向思维导图<br/>本地 AI / MCP · 28 平台插件一键分发',
    pills: ['~14 MB 原生极速', '五端通用', '0 订阅无账号', '28 平台分发'],
    platforms: 'macOS · Windows · Linux · iOS · Android',
  },
};

function renderHtml(lang, screenshotUri) {
  const s = SPECS[lang];
  const isZh = lang === 'zh';
  return `<!doctype html>
<html lang="${isZh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #11100E;
    color: #FAF6F0;
    font-family: ${isZh
      ? '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, sans-serif'
      : '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Segoe UI", sans-serif'};
    -webkit-font-smoothing: antialiased;
  }
  .canvas {
    position: relative;
    width: 1200px;
    height: 630px;
    background:
      radial-gradient(680px 520px at 14% 18%, rgba(255, 159, 64, 0.16), transparent 68%),
      radial-gradient(620px 520px at 88% 85%, rgba(255, 159, 64, 0.10), transparent 65%),
      linear-gradient(135deg, #13110F 0%, #191512 52%, #11100E 100%);
    padding: 44px 44px 42px 52px;
    display: flex;
    align-items: stretch;
    gap: 32px;
  }
  .canvas::after {
    content: "";
    position: absolute;
    inset: 16px;
    border-radius: 22px;
    border: 1px solid rgba(255, 240, 220, 0.08);
    pointer-events: none;
  }
  .left {
    width: 520px;
    flex: 0 0 520px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
    z-index: 2;
    padding: 6px 0;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .brand-name {
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #FFF9F2;
  }
  .badge {
    margin-left: 6px;
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(255, 159, 64, 0.14);
    border: 1px solid rgba(255, 159, 64, 0.36);
    color: #FFB463;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: ${isZh ? '0.04em' : '0.08em'};
  }
  .hero {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  h1 {
    font-size: ${isZh ? '43px' : '50px'};
    line-height: ${isZh ? '1.18' : '1.08'};
    font-weight: 800;
    letter-spacing: ${isZh ? '-0.02em' : '-0.035em'};
    color: #FFFBF5;
  }
  h1 .accent {
    display: block;
    color: #FF9F40;
    margin-top: 4px;
  }
  .subtitle {
    font-size: ${isZh ? '18px' : '18px'};
    line-height: 1.56;
    color: rgba(245, 238, 228, 0.76);
    font-weight: 400;
    max-width: 500px;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
  }
  .pill {
    padding: 6px 12px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.055);
    border: 1px solid rgba(255, 240, 220, 0.12);
    color: #F4EDE4;
    font-size: 13.5px;
    font-weight: 600;
  }
  .footer {
    display: flex;
    align-items: center;
    gap: 14px;
    padding-top: 10px;
    border-top: 1px solid rgba(255, 240, 220, 0.10);
  }
  .domain {
    font-size: 20px;
    font-weight: 700;
    color: #FF9F40;
    letter-spacing: -0.01em;
  }
  .dot { color: rgba(255, 240, 220, 0.28); }
  .platforms {
    font-size: 14.5px;
    color: rgba(245, 238, 228, 0.62);
    font-weight: 500;
  }
  .right {
    flex: 1;
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2;
  }
  .shot-frame {
    position: relative;
    width: 556px;
    height: 350px;
    border-radius: 14px;
    overflow: hidden;
    border: 1px solid rgba(255, 235, 210, 0.18);
    box-shadow:
      0 26px 64px rgba(0, 0, 0, 0.70),
      0 0 80px rgba(255, 159, 64, 0.11);
    background: #1B1B1B;
  }
  .shot-frame img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center center;
    transform: scale(1.082);
    display: block;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="left">
      <div class="brand-row">
        ${LOGO_SVG}
        <span class="brand-name">SoloMD</span>
        <span class="badge">${s.badge}</span>
      </div>

      <div class="hero">
        <h1>
          ${s.titleLine1}
          <span class="accent">${s.titleAccent}</span>
        </h1>
        <p class="subtitle">${s.subtitle}</p>
        <div class="pills">
          ${s.pills.map((p) => `<span class="pill">${p}</span>`).join('')}
        </div>
      </div>

      <div class="footer">
        <span class="domain">solomd.app</span>
        <span class="dot">·</span>
        <span class="platforms">${s.platforms}</span>
      </div>
    </div>

    <div class="right">
      <div class="shot-frame">
        <img src="${screenshotUri}" alt="SoloMD desktop screenshot" />
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDebuggerUrl(port, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error('Timed out waiting for headless Chrome CDP');
}

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          ws.close();
        },
      });
    });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', reject);
  });
}

async function main() {
  const { outDir } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(outDir, { recursive: true });

  const chromePath = findChrome();
  const pages = {
    en: renderHtml('en', resolveScreenshot('en')),
    zh: renderHtml('zh', resolveScreenshot('zh')),
  };

  const server = http.createServer((req, res) => {
    const key = req.url?.includes('zh') ? 'zh' : 'en';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pages[key]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const httpPort = server.address().port;
  const cdpPort = 19222 + Math.floor(Math.random() * 1000);

  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      `--remote-debugging-port=${cdpPort}`,
      '--window-size=1200,630',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let cdp = null;
  try {
    const wsUrl = await waitForDebuggerUrl(cdpPort);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 630,
      deviceScaleFactor: 1,
      mobile: false,
    });

    for (const lang of ['en', 'zh']) {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/${lang}` });
      await sleep(700);
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: 1200, height: 630, scale: 1 },
      });
      const outPath = path.join(outDir, SPECS[lang].file);
      fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
      console.log(`✅ Generated ${outPath} (${fs.statSync(outPath).size} bytes)`);
    }
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGTERM');
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
