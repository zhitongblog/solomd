#!/usr/bin/env node
/**
 * Generate crisp 1200x630 bilingual product-intro / Open Graph cards AND
 * competitor comparison cards for SoloMD v5.8.0:
 *   - web/public/og-image.png        (English product intro card)
 *   - web/public/og-image-zh.png     (Chinese product intro card)
 *   - web/public/comparison-en.png   (English comparison card)
 *   - web/public/comparison-zh.png   (Chinese comparison card)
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

function resolveScreenshots(lang) {
  const baseDir = lang === 'zh'
    ? path.join(REPO_ROOT, 'web', 'public', 'v5')
    : path.join(REPO_ROOT, 'web', 'public', 'v5', 'en');
  const mainPath = path.join(baseDir, 'mac-dark.webp');
  const mindmapPath = path.join(baseDir, 'mac-mindmap-dark.webp');
  if (!fs.existsSync(mainPath)) throw new Error(`Missing ${mainPath}`);
  if (!fs.existsSync(mindmapPath)) throw new Error(`Missing ${mindmapPath}`);
  return {
    mainUri: readDataUri(mainPath, 'image/webp'),
    mindmapUri: readDataUri(mindmapPath, 'image/webp'),
  };
}

function logoSvg(size = 46) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="${size}" height="${size}">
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
}

const OG_SPECS = {
  en: {
    file: 'og-image.png',
    badge: 'v5.8 · FREE · OPEN SOURCE · MIT',
    titleLine1: 'The calm, native',
    titleAccent: 'Markdown editor.',
    subtitle:
      'Pure WYSIWYG editing, one-click lossless Mindmap View, 5-platform free E2EE sync, 9-format export, local AI & 16-tool MCP.',
    pills: ['~14 MB Native', 'Whole-Note Mindmap', '5-Platform E2EE Sync', '35 Languages'],
    mindmapTag: 'One-click Mindmap View',
    platforms: 'macOS · Windows · Linux · iOS · Android',
  },
  zh: {
    file: 'og-image-zh.png',
    badge: 'v5.8 · 永久免费开源 · MIT 协议',
    titleLine1: '克制、原生的',
    titleAccent: '全平台 Markdown 编辑器',
    subtitle:
      '纯正所见即所得 · 整篇无损思维导图 · 五端免费加密同步<br/>9 格式免 Pandoc 直出 · 本地 AI / MCP · 28 平台发布',
    pills: ['~14 MB 原生极速', '整篇无损脑图', '五端免费同步', '35 种语言'],
    mindmapTag: '整篇文档 · 秒变脑图',
    platforms: 'macOS · Windows · Linux · iOS · Android',
  },
};

function renderOgHtml(lang, { mainUri, mindmapUri }) {
  const s = OG_SPECS[lang];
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
      radial-gradient(700px 520px at 14% 18%, rgba(255, 159, 64, 0.16), transparent 68%),
      radial-gradient(640px 520px at 86% 84%, rgba(88, 166, 255, 0.11), transparent 65%),
      linear-gradient(135deg, #13110F 0%, #191512 52%, #11100E 100%);
    padding: 42px 42px 40px 50px;
    display: flex;
    align-items: stretch;
    gap: 28px;
  }
  .canvas::after {
    content: "";
    position: absolute;
    inset: 14px;
    border-radius: 22px;
    border: 1px solid rgba(255, 240, 220, 0.08);
    pointer-events: none;
  }
  .left {
    width: 506px;
    flex: 0 0 506px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
    z-index: 3;
    padding: 4px 0;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 13px;
  }
  .brand-name {
    font-size: 27px;
    font-weight: 750;
    letter-spacing: -0.02em;
    color: #FFF9F2;
  }
  .badge {
    margin-left: 4px;
    padding: 5px 11px;
    border-radius: 999px;
    background: rgba(255, 159, 64, 0.14);
    border: 1px solid rgba(255, 159, 64, 0.36);
    color: #FFB463;
    font-size: 11.5px;
    font-weight: 700;
    letter-spacing: ${isZh ? '0.03em' : '0.06em'};
  }
  .hero {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  h1 {
    font-size: ${isZh ? '42px' : '48px'};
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
    font-size: 17px;
    line-height: 1.58;
    color: rgba(245, 238, 228, 0.78);
    font-weight: 400;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 2px;
  }
  .pill {
    padding: 6px 11px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 240, 220, 0.13);
    color: #F4EDE4;
    font-size: 13px;
    font-weight: 600;
  }
  .footer {
    display: flex;
    align-items: center;
    gap: 13px;
    padding-top: 10px;
    border-top: 1px solid rgba(255, 240, 220, 0.10);
  }
  .domain {
    font-size: 20px;
    font-weight: 750;
    color: #FF9F40;
    letter-spacing: -0.01em;
  }
  .dot { color: rgba(255, 240, 220, 0.28); }
  .platforms {
    font-size: 14px;
    color: rgba(245, 238, 228, 0.64);
    font-weight: 500;
  }
  .right {
    flex: 1;
    position: relative;
    z-index: 2;
  }
  .shot-back {
    position: absolute;
    top: 10px;
    left: 0;
    width: 492px;
    height: 302px;
    border-radius: 13px;
    overflow: hidden;
    border: 1px solid rgba(255, 235, 210, 0.16);
    box-shadow: 0 24px 56px rgba(0, 0, 0, 0.62);
    background: #1B1B1B;
  }
  .shot-back img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: left top;
    display: block;
  }
  .shot-front {
    position: absolute;
    right: 0;
    bottom: 12px;
    width: 468px;
    height: 288px;
    border-radius: 13px;
    overflow: hidden;
    border: 1.5px solid rgba(255, 159, 64, 0.45);
    box-shadow:
      0 28px 66px rgba(0, 0, 0, 0.78),
      0 0 60px rgba(255, 159, 64, 0.14);
    background: #1B1B1B;
  }
  .shot-front img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: right top;
    display: block;
  }
  .shot-chip {
    position: absolute;
    right: 12px;
    bottom: 10px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(18, 16, 14, 0.88);
    border: 1px solid rgba(255, 159, 64, 0.42);
    color: #FFB463;
    font-size: 11.5px;
    font-weight: 700;
    backdrop-filter: blur(8px);
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="left">
      <div class="brand-row">
        ${logoSvg(46)}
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
      <div class="shot-back">
        <img src="${mainUri}" alt="SoloMD Live WYSIWYG" />
      </div>
      <div class="shot-front">
        <img src="${mindmapUri}" alt="SoloMD Whole-Note Mindmap View" />
        <span class="shot-chip">✦ ${s.mindmapTag}</span>
      </div>
    </div>
  </div>
</body>
</html>`;
}

const COMP_SPECS = {
  zh: {
    file: 'comparison-zh.png',
    title: 'Markdown 编辑器横向对比',
    subtitle: '2026 主流桌面与跨平台 Markdown 编辑器 · SoloMD v5.8',
    headers: ['核心能力', 'SoloMD v5.8', 'Typora', 'MarkText', 'Obsidian'],
    rows: [
      ['安装包体积', { text: '~14 MB 原生', kind: 'win' }, { text: '~80 MB', kind: 'mid' }, { text: '~90 MB', kind: 'mid' }, { text: '~250 MB', kind: 'bad' }],
      ['授权与价格', { text: '永久免费开源 MIT', kind: 'win' }, { text: '$14.99 闭源', kind: 'mid' }, { text: '免费（已停更）', kind: 'bad' }, { text: '闭源 / 同步 $48/年', kind: 'bad' }],
      ['纯正所见即所得 + 整篇脑图', { text: '✓ 一键无损切换', kind: 'yes' }, { text: '仅编辑', kind: 'mid' }, { text: '仅编辑', kind: 'mid' }, { text: '需装插件', kind: 'mid' }],
      ['五端免费加密同步', { text: '✓ Win/Mac/Linux/iOS/Android', kind: 'yes' }, { text: '✗', kind: 'no' }, { text: '✗', kind: 'no' }, { text: '$48/年', kind: 'bad' }],
      ['9 格式免 Pandoc 导出', { text: '✓ PDF/Word/HTML/MDZ', kind: 'yes' }, { text: '需装 Pandoc', kind: 'mid' }, { text: '基础导出', kind: 'mid' }, { text: '需装插件', kind: 'mid' }],
      ['本地 AI · MCP · 28 平台发布', { text: '✓ 内置 · 35 种语言', kind: 'yes' }, { text: '✗', kind: 'no' }, { text: '✗', kind: 'no' }, { text: '需装插件', kind: 'mid' }],
    ],
  },
  en: {
    file: 'comparison-en.png',
    title: 'Markdown Editor Comparison',
    subtitle: '2026 Cross-Platform Markdown Editors · SoloMD v5.8',
    headers: ['Capability', 'SoloMD v5.8', 'Typora', 'MarkText', 'Obsidian'],
    rows: [
      ['Installer Size', { text: '~14 MB Native', kind: 'win' }, { text: '~80 MB', kind: 'mid' }, { text: '~90 MB', kind: 'mid' }, { text: '~250 MB', kind: 'bad' }],
      ['Pricing & License', { text: '100% Free · MIT', kind: 'win' }, { text: '$14.99 Closed', kind: 'mid' }, { text: 'Free (Stalled)', kind: 'bad' }, { text: 'Closed / $48/yr Sync', kind: 'bad' }],
      ['Pure WYSIWYG + Mindmap', { text: '✓ One-Click Lossless', kind: 'yes' }, { text: 'Editor Only', kind: 'mid' }, { text: 'Editor Only', kind: 'mid' }, { text: 'Plugins Needed', kind: 'mid' }],
      ['5-Platform Free E2EE Sync', { text: '✓ Mac/Win/Linux/iOS/Android', kind: 'yes' }, { text: '✗', kind: 'no' }, { text: '✗', kind: 'no' }, { text: '$48/yr Paid', kind: 'bad' }],
      ['9-Format Export (No Pandoc)', { text: '✓ PDF/Word/HTML/MDZ', kind: 'yes' }, { text: 'Needs Pandoc', kind: 'mid' }, { text: 'Basic Only', kind: 'mid' }, { text: 'Plugins Needed', kind: 'mid' }],
      ['Local AI · MCP · 28 Publishers', { text: '✓ Built-in · 35 Locales', kind: 'yes' }, { text: '✗', kind: 'no' }, { text: '✗', kind: 'no' }, { text: 'Plugins Needed', kind: 'mid' }],
    ],
  },
};

function renderComparisonHtml(lang) {
  const s = COMP_SPECS[lang];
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
      radial-gradient(640px 440px at 50% 0%, rgba(255, 159, 64, 0.12), transparent 68%),
      linear-gradient(180deg, #151310 0%, #100F0D 100%);
    padding: 32px 46px 26px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .head {
    text-align: center;
  }
  .head h1 {
    font-size: 34px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #FFFBF5;
  }
  .head p {
    margin-top: 6px;
    font-size: 15px;
    color: rgba(245, 238, 228, 0.62);
  }
  .table-wrap {
    border-radius: 16px;
    overflow: hidden;
    border: 1px solid rgba(255, 240, 220, 0.12);
    background: rgba(255, 255, 255, 0.025);
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  th, td {
    padding: 13px 16px;
    font-size: 14.5px;
    text-align: center;
    border-bottom: 1px solid rgba(255, 240, 220, 0.08);
  }
  tr:last-child td { border-bottom: none; }
  th:first-child, td:first-child {
    text-align: left;
    width: 24%;
    padding-left: 22px;
    color: rgba(245, 238, 228, 0.85);
    font-weight: 600;
  }
  th:nth-child(2), td:nth-child(2) {
    width: 28%;
    background: rgba(255, 159, 64, 0.10);
    border-left: 1px solid rgba(255, 159, 64, 0.25);
    border-right: 1px solid rgba(255, 159, 64, 0.25);
  }
  thead th {
    background: rgba(255, 255, 255, 0.04);
    font-size: 15.5px;
    font-weight: 750;
    color: #F6EFE7;
    padding: 15px 16px;
  }
  thead th:nth-child(2) {
    background: rgba(255, 159, 64, 0.20);
    color: #FFB463;
  }
  .win { color: #FFF8EF; font-weight: 700; }
  .yes { color: #4ADE80; font-weight: 700; }
  .mid { color: rgba(245, 238, 228, 0.68); font-weight: 500; }
  .bad { color: #F87171; font-weight: 600; }
  .no { color: #F87171; font-size: 16px; font-weight: 700; }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 6px;
  }
  .foot-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 17px;
    font-weight: 750;
    color: #FFF9F2;
  }
  .foot-url {
    font-size: 17px;
    font-weight: 700;
    color: #FF9F40;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="head">
      <h1>${s.title}</h1>
      <p>${s.subtitle}</p>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>${s.headers.map((h) => `<th>${h}</th>`).join('')}</tr>
        </thead>
        <tbody>
          ${s.rows
            .map(
              ([label, ...cells]) =>
                `<tr><td>${label}</td>${cells
                  .map((c) => `<td class="${c.kind}">${c.text}</td>`)
                  .join('')}</tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="foot">
      <div class="foot-brand">${logoSvg(28)}<span>SoloMD</span></div>
      <span class="foot-url">solomd.app</span>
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
  const routes = {
    '/og-en': { file: OG_SPECS.en.file, html: renderOgHtml('en', resolveScreenshots('en')) },
    '/og-zh': { file: OG_SPECS.zh.file, html: renderOgHtml('zh', resolveScreenshots('zh')) },
    '/comp-en': { file: COMP_SPECS.en.file, html: renderComparisonHtml('en') },
    '/comp-zh': { file: COMP_SPECS.zh.file, html: renderComparisonHtml('zh') },
  };

  const server = http.createServer((req, res) => {
    const item = routes[req.url || '/og-en'] || routes['/og-en'];
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(item.html);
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

    for (const [route, item] of Object.entries(routes)) {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}${route}` });
      await sleep(700);
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: 1200, height: 630, scale: 1 },
      });
      const outPath = path.join(outDir, item.file);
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
