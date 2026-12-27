#!/usr/bin/env node
/**
 * Capture up-to-date, pixel-sharp real SoloMD screenshots directly from `app/dist/`
 * using headless Chrome over CDP + `cwebp`, replacing all 22 images in `web/public/v5/`
 * (both ZH and EN) plus `web/public/demo/solomd-hero.{png,webp}`.
 *
 * Usage:
 *   node scripts/capture-web-screenshots.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'app', 'dist');
const WEB_V5 = path.join(ROOT, 'web', 'public', 'v5');
const WEB_DEMO = path.join(ROOT, 'web', 'public', 'demo');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TMP_DIR = '/tmp/solomd-web-shots';

if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  console.error('ERROR: app/dist/index.html not found. Run `pnpm --dir app build` first.');
  process.exit(1);
}

fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(path.join(WEB_V5, 'en'), { recursive: true });
fs.mkdirSync(WEB_DEMO, { recursive: true });

// ── Rich demo content (ZH & EN) ─────────────────────────────────────────────
const DEMO_CONTENT = {
  zh: {
    folder: '/笔记',
    tabs: [
      {
        id: 'tab-kyoto',
        name: '京都三日.md',
        filePath: '/笔记/旅行/京都三日.md',
        content: `# 京都三日

三天的行程——寺院、咖啡，还有一点雨。

## 第一天 · 东山

- [x] 清水寺开门就到，避开人潮
- [x] 沿二年坂、三年坂慢慢走下来
- [ ] 傍晚去八坂塔看日落

> 山川之美，是可以走进去的一首诗。

## 预算

| 项目 | 日元 | 备注 |
| --- | ---: | --- |
| JR Pass | 5,000 | 两天 |
| 寺院门票 | 2,400 | 六处 |
| 咖啡 | 3,200 | 值得 |

## 行李清单

\`\`\`python
essentials = ["雨伞", "好走的鞋", "IC 卡"]
for item in essentials:
    print(f"带上：{item}")
\`\`\`

每天步程 $d \\approx 18\\,\\text{km}$，记得早点睡。
`,
      },
      {
        id: 'tab-writing',
        name: '写作这回事.md',
        filePath: '/笔记/读书笔记/写作这回事.md',
        content: '# 写作这回事\n\n好的写作是清晰的思考。\n',
      },
      {
        id: 'tab-weekly',
        name: '产品周报.md',
        filePath: '/笔记/工作/产品周报.md',
        content: '# 产品周报\n\n- 完成 v5.8.0 全球化与性能优化\n',
      },
    ],
    tree: {
      '/笔记': [
        { name: '读书笔记', path: '/笔记/读书笔记', is_dir: true },
        { name: '工作', path: '/笔记/工作', is_dir: true },
        { name: '旅行', path: '/笔记/旅行', is_dir: true },
        { name: 'Daily', path: '/笔记/Daily', is_dir: true },
        { name: '灵感.md', path: '/笔记/灵感.md', is_dir: false },
      ],
      '/笔记/旅行': [
        { name: '京都三日.md', path: '/笔记/旅行/京都三日.md', is_dir: false },
      ],
      '/笔记/读书笔记': [
        { name: '写作这回事.md', path: '/笔记/读书笔记/写作这回事.md', is_dir: false },
      ],
      '/笔记/工作': [
        { name: '产品周报.md', path: '/笔记/工作/产品周报.md', is_dir: false },
      ],
      '/笔记/Daily': [],
    },
    bubblePhrase: '是可以走进去的一首诗',
    mindmapContent: `# 京都三日

## 第一天 · 东山

- [x] 清水寺早起避开人潮
- [x] 二年坂与三年坂慢走
- [ ] 八坂塔看日落

## 第二天 · 岚山

- [x] 岚山竹林小径清晨散步
- [ ] 天龙寺庭院赏枫
- [ ] 渡月桥河畔发呆

## 咖啡与美食

- % Arabica 岚山店手冲
- 锦市场抹茶甜点
- 先斗町居酒屋晚餐

## 行李与交通

- JR Pass 与 ICOCA 卡
- 折叠伞与好走的鞋
- 轻便相机与备用电池
`,
  },
  en: {
    folder: '/Notes',
    tabs: [
      {
        id: 'tab-kyoto',
        name: 'Kyoto in Three Days.md',
        filePath: '/Notes/Travel/Kyoto in Three Days.md',
        content: `# Kyoto in Three Days

Three days — temples, pour-over coffee, and a little rain.

## Day One · Higashiyama

- [x] Arrive at Kiyomizu-dera right at opening
- [x] Stroll slowly down Ninenzaka and Sannenzaka
- [ ] Catch sunset by Yasaka Pagoda

> A quiet mountain path is a poem you can walk inside.

## Budget

| Item | JPY | Notes |
| --- | ---: | --- |
| JR Pass | 5,000 | Two days |
| Temple tickets | 2,400 | Six sites |
| Coffee | 3,200 | Worth it |

## Packing List

\`\`\`python
essentials = ["umbrella", "good shoes", "IC card"]
for item in essentials:
    print(f"Pack: {item}")
\`\`\`

Daily walk $d \\approx 18\\,\\text{km}$ — turn in early.
`,
      },
      {
        id: 'tab-writing',
        name: 'On Writing.md',
        filePath: '/Notes/Reading/On Writing.md',
        content: '# On Writing\n\nClear writing is clear thinking.\n',
      },
      {
        id: 'tab-weekly',
        name: 'Product Weekly.md',
        filePath: '/Notes/Work/Product Weekly.md',
        content: '# Product Weekly\n\n- Shipped v5.8.0 with 35 languages & 61% smaller bundle\n',
      },
    ],
    tree: {
      '/Notes': [
        { name: 'Reading', path: '/Notes/Reading', is_dir: true },
        { name: 'Work', path: '/Notes/Work', is_dir: true },
        { name: 'Travel', path: '/Notes/Travel', is_dir: true },
        { name: 'Daily', path: '/Notes/Daily', is_dir: true },
        { name: 'Ideas.md', path: '/Notes/Ideas.md', is_dir: false },
      ],
      '/Notes/Travel': [
        { name: 'Kyoto in Three Days.md', path: '/Notes/Travel/Kyoto in Three Days.md', is_dir: false },
      ],
      '/Notes/Reading': [
        { name: 'On Writing.md', path: '/Notes/Reading/On Writing.md', is_dir: false },
      ],
      '/Notes/Work': [
        { name: 'Product Weekly.md', path: '/Notes/Work/Product Weekly.md', is_dir: false },
      ],
      '/Notes/Daily': [],
    },
    bubblePhrase: 'a poem you can walk inside',
    mindmapContent: `# Kyoto in Three Days

## Day One · Higashiyama

- [x] Kiyomizu-dera at opening
- [x] Stroll Ninenzaka & Sannenzaka
- [ ] Sunset by Yasaka Pagoda

## Day Two · Arashiyama

- [x] Morning walk in Bamboo Grove
- [ ] Tenryu-ji Zen Garden
- [ ] Afternoon by Togetsukyo Bridge

## Coffee & Food

- % Arabica pour-over by the river
- Matcha sweets at Nishiki Market
- Dinner along Pontocho Alley

## Packing & Transit

- JR Pass & ICOCA transit card
- Compact umbrella & walking shoes
- Lightweight camera & spare battery
`,
  },
};

// ── Static server for app/dist ──────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      let fp = path.join(DIST_DIR, rel);
      if (!fp.startsWith(DIST_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
        fp = path.join(DIST_DIR, 'index.html');
      }
      const ext = path.extname(fp).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fp).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

// ── Minimal CDP client ──────────────────────────────────────────────────────
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function launchChrome() {
  const userDataDir = path.join(TMP_DIR, 'chrome-profile-' + Date.now());
  fs.mkdirSync(userDataDir, { recursive: true });
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const wsBase = await new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        proc.stderr.off('data', onData);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => reject(new Error(`Chrome exited early (${code}): ${buf}`)));
  });
  const port = new URL(wsBase).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  return { proc, cdp, userDataDir };
}

function buildInitScript({ lang, theme, viewMode, showFileTree, formatBar, isMacTraffic, isWin, isPhone, isPad, selectPhrase, overrideFirstContent }) {
  const demo = DEMO_CONTENT[lang];
  const tabsData = demo.tabs.map((t, idx) =>
    idx === 0 && overrideFirstContent ? { ...t, content: overrideFirstContent } : t,
  );
  const filesMap = {};
  for (const t of tabsData) filesMap[t.filePath] = t.content;
  filesMap[demo.folder + (lang === 'zh' ? '/灵感.md' : '/Ideas.md')] =
    lang === 'zh' ? '# 灵感\n\n随时记下一闪而过的念头。\n' : '# Ideas\n\nCapture fleeting thoughts here.\n';

  const settingsPayload = {
    theme,
    followSystemTheme: false,
    language: lang,
    viewMode,
    fontSize: 16,
    lineHeight: 1.8,
    paragraphSpacing: 0.9,
    letterSpacing: 0.02,
    wordWrap: true,
    showLineNumbers: false,
    scrollbarStyle: 'slim',
    showEditorMinimap: false,
    v580EditorMinimapDefaultOffMigrated: true,
    showPreviewMinimap: false,
    formatBar: !!formatBar,
    showFormattingBar: !!formatBar,
    v535FormatBarDefaultOnMigrated: true,
    selectionBubble: true,
    showFileTree: !!showFileTree,
    fileTreeWidth: lang === 'en' ? 264 : 248,
    fileTreeDefaultDesktopMigrated: true,
    hideActiveLineMarkers: !selectPhrase,
    highlightCurrentLine: !!selectPhrase,
    rightSidebarHidden: true,
    showOutline: false,
    showAgentPanel: false,
    v4AgentPanelMigrated: true,
    v491MobileLayoutMigrated: true,
    v503SourceModeMigrated: true,
    v507HighlightLineMigrated: true,
    smartQuotesOptInMigrated: true,
    restoreSession: true,
    perWorkspaceTabs: true,
    hasSeenWelcome: true,
    telemetryNoticeAck: true,
    sidebarShowRecent: true,
  };

  const tabsState = {
    tabs: tabsData.map((t) => ({
      id: t.id,
      fileName: t.name,
      filePath: t.filePath,
      content: t.content,
      savedContent: t.content,
      encoding: 'utf-8',
      hadBom: false,
      dirty: false,
      language: 'markdown',
    })),
    activeId: demo.tabs[0].id,
    groups: [],
  };

  const workspaceState = {
    recentFiles: demo.tabs.map((t) => t.filePath),
    recentFolders: [demo.folder],
    currentFolder: demo.folder,
    safTreeUri: null,
    safName: null,
    safVaults: {},
    virtualItems: [],
  };

  const expandedFolders = [demo.folder + (lang === 'zh' ? '/旅行' : '/Travel')];

  return `
  (function() {
    const TREE = ${JSON.stringify(demo.tree)};
    const FILES = ${JSON.stringify(filesMap)};
    const SETTINGS = ${JSON.stringify(settingsPayload)};
    const TABS = ${JSON.stringify(tabsState)};
    const WS = ${JSON.stringify(workspaceState)};
    const EXPANDED = ${JSON.stringify(expandedFolders)};
    const IS_PAD = ${JSON.stringify(!!isPad)};

    if (IS_PAD) {
      try {
        Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
      } catch {}
    }

    window.__shotErrors = [];
    window.__unmockedCmds = [];
    window.addEventListener('error', (e) => window.__shotErrors.push('ERR: ' + (e.error?.stack || e.message)));
    window.addEventListener('unhandledrejection', (e) => window.__shotErrors.push('REJ: ' + (e.reason?.stack || String(e.reason))));
    const origErr = console.error;
    console.error = function(...a) {
      window.__shotErrors.push('CERR: ' + a.map(x => x?.stack || String(x)).join(' ').slice(0, 320));
      return origErr.apply(this, a);
    };

    try {
      localStorage.clear();
      localStorage.setItem('solomd.settings.v1', JSON.stringify(SETTINGS));
      localStorage.setItem('solomd.workspace.v1', JSON.stringify(WS));
      localStorage.setItem('solomd.tabs.v1', JSON.stringify(TABS));
      localStorage.setItem('solomd.tabs.v1::' + WS.currentFolder, JSON.stringify(TABS));
      localStorage.setItem('solomd.filetree.expanded.v1', JSON.stringify(EXPANDED));
      localStorage.setItem('solomd.starPrompt', JSON.stringify({ dismissed: true, count: 99 }));
      localStorage.setItem('solomd.welcome.shown.v1', '1');
    } catch {}

    // Lightweight Tauri v2 mock so the real SoloMD Vue app runs cleanly in headless Chrome
    const listeners = new Map();
    let cbId = 1;
    const INDEX_ENTRIES = TABS.tabs.map((t, i) => ({
      path: t.filePath,
      name: t.fileName,
      stem: t.fileName.replace(/\.md$/i, ''),
      mtime: Math.floor(Date.now() / 1000) - i * 3600,
      size: t.content.length,
      frontmatter: null,
      wikilinks: [],
      tags: ${JSON.stringify(lang === 'zh' ? ['旅行', '随笔'] : ['travel', 'notes'])}.slice(0, i === 0 ? 2 : 1),
      headings: [],
      tasks: [],
      summary: '',
      title: null,
      relationships: {},
    }));
    const INDEX_TAGS = ${JSON.stringify(
      lang === 'zh'
        ? [
            { tag: '旅行', count: 3, files: ['/笔记/旅行/京都三日.md'] },
            { tag: '读书', count: 5, files: ['/笔记/读书笔记/写作这回事.md'] },
            { tag: '随笔', count: 4, files: ['/笔记/灵感.md'] },
          ]
        : [
            { tag: 'travel', count: 3, files: ['/Notes/Travel/Kyoto in Three Days.md'] },
            { tag: 'reading', count: 5, files: ['/Notes/Reading/On Writing.md'] },
            { tag: 'notes', count: 4, files: ['/Notes/Ideas.md'] },
          ],
    )};
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main', windowLabel: 'main' },
      },
      plugins: {
        path: {
          sep: ${JSON.stringify(isWin ? '\\' : '/')},
          delimiter: ${JSON.stringify(isWin ? ';' : ':')},
        },
      },
      transformCallback(fn) {
        const id = cbId++;
        listeners.set(id, fn);
        return id;
      },
      unregisterCallback(id) {
        listeners.delete(id);
      },
      convertFileSrc(p) { return p; },
      async invoke(cmd, args = {}) {
        if (cmd === 'list_dir') {
          const p = (args.path || '').replace(/\\/+$/, '');
          return TREE[p] || [];
        }
        if (cmd === 'fs_dir_exists' || cmd === 'fs_exists') return true;
        if (cmd === 'read_file') {
          const p = args.path || '';
          if (p in FILES) return { content: FILES[p], encoding: 'utf-8', had_bom: false };
          throw new Error('not found: ' + p);
        }
        if (cmd === 'get_app_version') return '5.8.0';
        if (cmd === 'device_id_get_or_create') return 'demo-device-580';
        if (cmd === 'drain_pending_opens') return [];
        if (cmd === 'ai_has_key') return false;
        if (cmd === 'github_has_token') return false;
        if (cmd === 'github_sync_status') return { configured: false };
        if (cmd === 'git_workspace_status') return { is_repo: false, branch: '', ahead: 0, behind: 0, dirty: false, modified: [], untracked: [], staged: [] };
        if (cmd === 'cloud_folder_detect') return [];
        if (cmd === 'workspace_index_init' || cmd === 'workspace_index_scan' || cmd === 'workspace_index_get' || cmd === 'workspace_index_rescan') {
          return { entries: INDEX_ENTRIES, tasks: [], tags: INDEX_TAGS, backlinks: {}, relationships: {} };
        }
        if (cmd === 'workspace_index_files') return INDEX_ENTRIES;
        if (cmd === 'workspace_index_tags') return INDEX_TAGS;
        if (cmd === 'workspace_index_tasks' || cmd === 'workspace_index_backlinks') return [];
        if (cmd === 'session_list_others') return [];
        if (cmd === 'read_snippets_file') return [];
        if (cmd === 'sync_has_pending_push') return false;
        if (cmd === 'rag_index_status') return { indexed: 0, total: 0, ready: false };
        if (cmd === 'fs_list_extensions' || cmd === 'fs_dirs_with_extensions' || cmd === 'fs_list_dirs') return [];
        if (cmd === 'list_installed_plugins_v2') return [];
        if (cmd === 'sync_macos_titlebar') return 80;
        if (cmd === 'plugin:event|listen') return cbId++;
        if (cmd === 'plugin:event|unlisten') return null;
        if (cmd === 'plugin:window|is_maximized') return false;
        if (cmd === 'plugin:window|is_fullscreen') return false;
        if (cmd === 'plugin:os|platform') return ${JSON.stringify(isWin ? 'windows' : isPhone || isPad ? 'ios' : 'macos')};
        if (cmd === 'list_system_fonts') return [];
        if (cmd === 'plugin:webview|set_webview_zoom' || cmd === 'set_menu_spec' || cmd === 'save_language_preference' || cmd === 'plugin:window|set_always_on_top' || cmd === 'capture_set_workspace' || cmd === 'rest_set_workspace' || cmd === 'quick_capture_set_shortcut' || cmd === 'watch_file' || cmd === 'ios_restore_folder' || cmd === 'plugin:deep-link|get_current' || cmd === 'append_app_log' || cmd === 'take_update_outcome') {
          return null;
        }
        window.__unmockedCmds.push(cmd);
        return null;
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };

    // Inject authentic macOS traffic-light dots when emulating overlay titlebar in headless Chrome
    if (${JSON.stringify(!!isMacTraffic)}) {
      window.addEventListener('DOMContentLoaded', () => {
        const box = document.createElement('div');
        box.id = 'shot-mac-lights';
        box.style.cssText = 'position:fixed;top:17px;left:16px;display:flex;gap:8px;z-index:99999;pointer-events:none;';
        for (const [bg, bd] of [['#ff5f57','#e0443e'],['#febc2e','#d89e24'],['#28c840','#1aab29']]) {
          const d = document.createElement('span');
          d.style.cssText = 'width:12px;height:12px;border-radius:50%;background:' + bg + ';box-shadow:inset 0 0 0 0.5px ' + bd + ';';
          box.appendChild(d);
        }
        document.body.appendChild(box);
      });
    }
    if (${JSON.stringify(!selectPhrase)}) {
      window.addEventListener('DOMContentLoaded', () => {
        const st = document.createElement('style');
        st.textContent = '.cm-activeLine { background: transparent !important; }';
        document.head.appendChild(st);
      });
    }
  })();
  `;
}

async function captureShot(cdp, baseUrl, opts) {
  const {
    outWebp,
    outPng,
    width,
    height,
    dpr = 2,
    finalW,
    finalH,
    ua,
    lang,
    theme,
    viewMode,
    showFileTree,
    formatBar = false,
    isMacTraffic = false,
    isWin = false,
    isPhone = false,
    isPad = false,
    selectPhrase = null,
    overrideFirstContent = null,
    cropRect = null,
    urlQuery = '',
  } = opts;

  if (process.env.ONLY_SHOT) {
    const key = path.relative(WEB_V5, outWebp || '');
    const allow = process.env.ONLY_SHOT.split(',').map((s) => s.trim()).filter(Boolean);
    if (!allow.some((a) => key.includes(a))) return;
  }

  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: !!(isPhone || isPad),
  });
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: theme === 'dark' ? 'dark' : 'light' }],
  });

  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: buildInitScript({
      lang,
      theme,
      viewMode,
      showFileTree,
      formatBar,
      isMacTraffic,
      isWin,
      isPhone,
      isPad,
      selectPhrase,
      overrideFirstContent,
    }),
  });

  try {
    await cdp.send('Page.navigate', { url: `${baseUrl}/${urlQuery}` });
    // Wait for Vue + CodeMirror + KaTeX + lazy locale chunk to finish mounting
    await new Promise((r) => setTimeout(r, 2400));

    // Debug check for sidebar / tabs
    const diag = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({
        w: window.innerWidth,
        sb: !!document.querySelector('.left-stack, [data-testid="sidebar"], aside.sb'),
        sbW: (document.querySelector('.left-stack, [data-testid="sidebar"], aside.sb')?.getBoundingClientRect().width) || 0,
        lsShowTree: JSON.parse(localStorage.getItem('solomd.settings.v1') || '{}').showFileTree,
        tabs: Array.from(document.querySelectorAll('.tab__name, .pane-tab__name, .tab')).map(e => e.textContent?.trim()).filter(Boolean).slice(0, 5),
        narrow: document.documentElement.classList.contains('narrow-viewport'),
        appClasses: document.querySelector('.app')?.className || '',
        scrim: !!document.querySelector('.workspace__scrim'),
        unmocked: [...new Set(window.__unmockedCmds || [])],
        errs: window.__shotErrors || [],
      })`,
      returnByValue: true,
    });
    if (process.env.DEBUG_SHOTS) console.log('   diag:', diag?.result?.value);

    // On iPhone mobile mode, click into Recent -> active note so the phone editor screen opens
    if (isPhone) {
      await cdp.send('Runtime.evaluate', {
        expression: `(function(){
          const clickMatch = (sel, words) => {
            for (const el of document.querySelectorAll(sel)) {
              const t = (el.textContent || '').trim();
              if (words.some(w => t.includes(w))) { el.click(); return true; }
            }
            return false;
          };
          if (!clickMatch('button, .ft-row, .tree-row, [role="treeitem"], .sb__row', ['京都三日', 'Kyoto'])) {
            clickMatch('button, .sb__card, .sb__tile, div', ['最近', 'Recent']);
          }
        })()`,
      });
      await new Promise((r) => setTimeout(r, 600));
      await cdp.send('Runtime.evaluate', {
        expression: `(function(){
          for (const el of document.querySelectorAll('button, li, .ft-row, .tree-row, .sb__row, .sb__recent-item')) {
            const t = (el.textContent || '').trim();
            if (t.includes('京都三日') || t.includes('Kyoto')) { el.click(); break; }
          }
        })()`,
      });
      await new Promise((r) => setTimeout(r, 900));
      // Dismiss any transient "Opened ..." toast so the bottom of the phone editor is clean
      await cdp.send('Runtime.evaluate', {
        expression: `document.querySelectorAll('.toast, .toasts').forEach(el => el.remove())`,
      });
      await new Promise((r) => setTimeout(r, 200));
    }

    // Expand Travel / 旅行 folder in sidebar if collapsed so active file is visible
    if (showFileTree && !isPhone) {
      await cdp.send('Runtime.evaluate', {
        expression: `(function(){
          const rows = Array.from(document.querySelectorAll('.ftree .row, .ftree [role="treeitem"], .tree-row, .ft-row, .ft-item'));
          const targetFile = ${JSON.stringify(lang === 'zh' ? '京都三日' : 'Kyoto in Three Days')};
          const hasFileInTree = rows.some(r => (r.textContent || '').includes(targetFile));
          if (!hasFileInTree) {
            for (const r of rows) {
              const txt = (r.textContent || '').trim();
              if (txt === '旅行' || txt === 'Travel' || txt.startsWith('旅行') || txt.startsWith('Travel')) {
                r.click();
                break;
              }
            }
          }
        })()`,
      });
      await new Promise((r) => setTimeout(r, 600));
    }

    // For selection-bubble shot: use real CDP mouse drag across the target phrase's client rects
    if (selectPhrase) {
      const rectRes = await cdp.send('Runtime.evaluate', {
        expression: `(function(){
          const cm = document.querySelector('.cm-content');
          if (!cm) return null;
          const walker = document.createTreeWalker(cm, NodeFilter.SHOW_TEXT);
          const phrase = ${JSON.stringify(selectPhrase)};
          let node;
          while ((node = walker.nextNode())) {
            const idx = (node.nodeValue || '').indexOf(phrase);
            if (idx >= 0) {
              const range = document.createRange();
              range.setStart(node, idx);
              range.setEnd(node, idx + phrase.length);
              const r = range.getBoundingClientRect();
              return JSON.stringify({ x1: r.left + 2, x2: r.right - 2, y: r.top + r.height / 2 });
            }
          }
          return null;
        })()`,
        returnByValue: true,
      });
      if (rectRes?.result?.value) {
        const { x1, x2, y } = JSON.parse(rectRes.result.value);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y, button: 'left', clickCount: 1 });
        for (let step = 1; step <= 6; step++) {
          const mx = x1 + ((x2 - x1) * step) / 6;
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y, buttons: 1 });
          await new Promise((r) => setTimeout(r, 35));
        }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y, button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 650));
      }
    } else {
      // Blur editor so cursor doesn't reveal raw markdown markers on hero shots
      await cdp.send('Runtime.evaluate', {
        expression: `(function(){
          if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
          }
          window.getSelection()?.removeAllRanges();
        })()`,
      });
      await new Promise((r) => setTimeout(r, 350));
    }

    const shotParams = { format: 'png' };
    if (cropRect) {
      shotParams.clip = { ...cropRect, scale: 1 };
    }
    const { data } = await cdp.send('Page.captureScreenshot', shotParams);
    const rawPng = path.join(TMP_DIR, path.basename(outWebp || outPng) + '.raw.png');
    fs.writeFileSync(rawPng, Buffer.from(data, 'base64'));

    // Resize to exact target dimensions with Lanczos for crisp website layout
    const sizedPng = path.join(TMP_DIR, path.basename(outWebp || outPng) + '.sized.png');
    execFileSync('python3', [
      '-c',
      `from PIL import Image; im = Image.open(${JSON.stringify(rawPng)}).convert('RGB'); im = im.resize((${finalW}, ${finalH}), Image.Resampling.LANCZOS); im.save(${JSON.stringify(sizedPng)}, 'PNG', optimize=True)`,
    ]);

    if (outPng) {
      fs.copyFileSync(sizedPng, outPng);
    }
    if (outWebp) {
      execFileSync('cwebp', ['-q', '88', '-m', '6', '-quiet', sizedPng, '-o', outWebp]);
    }
    const kb = Math.round(fs.statSync(outWebp || outPng).size / 1024);
    console.log(`  OK  ${path.relative(ROOT, outWebp || outPng)} (${finalW}x${finalH}, ${kb} KB)`);
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function main() {
  const { server, port } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  const { proc, cdp, userDataDir } = await launchChrome();

  const MAC_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const WIN_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const IPAD_UA =
    'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const IPHONE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

  try {
    for (const lang of ['zh', 'en']) {
      const dir = lang === 'zh' ? WEB_V5 : path.join(WEB_V5, 'en');
      console.log(`\n==> Capturing SoloMD v5.8.0 screenshots (${lang.toUpperCase()})`);

      // 1. Hero light & dark (2400x1474)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-light.webp'),
        outPng: lang === 'en' ? path.join(WEB_DEMO, 'solomd-hero.png') : null,
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 2400,
        finalH: 1474,
        ua: MAC_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
      });
      if (lang === 'en') {
        execFileSync('cwebp', [
          '-q',
          '88',
          '-m',
          '6',
          '-quiet',
          path.join(WEB_DEMO, 'solomd-hero.png'),
          '-o',
          path.join(WEB_DEMO, 'solomd-hero.webp'),
        ]);
      }

      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-dark.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 2400,
        finalH: 1474,
        ua: MAC_UA,
        lang,
        theme: 'dark',
        viewMode: 'liveEdit',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
      });

      // 2. Focus / quieter window (sidebar hidden, 1600x983)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-focus.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        isMacTraffic: true,
      });
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-focus-dark.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'dark',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        isMacTraffic: true,
      });

      // 3. Selection bubble close-up (1680x850)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-bubble.webp'),
        width: 1080,
        height: 680,
        dpr: 2,
        finalW: 1680,
        finalH: 850,
        cropRect: { x: 120, y: 120, width: 840, height: 425 },
        ua: MAC_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        selectPhrase: DEMO_CONTENT[lang].bubblePhrase,
      });
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-bubble-dark.webp'),
        width: 1080,
        height: 680,
        dpr: 2,
        finalW: 1680,
        finalH: 850,
        cropRect: { x: 120, y: 120, width: 840, height: 425 },
        ua: MAC_UA,
        lang,
        theme: 'dark',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        selectPhrase: DEMO_CONTENT[lang].bubblePhrase,
      });

      // 4. Split view (Source + Preview side by side, 1600x983)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-split.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'light',
        viewMode: 'split',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
      });
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-split-dark.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'dark',
        viewMode: 'split',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
      });

      // 4b. Whole-note Mindmap view (light & dark, 1600x983)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-mindmap.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'light',
        viewMode: 'mindmap',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
        overrideFirstContent: DEMO_CONTENT[lang].mindmapContent,
      });
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'mac-mindmap-dark.webp'),
        width: 1200,
        height: 737,
        dpr: 2,
        finalW: 1600,
        finalH: 983,
        ua: MAC_UA,
        lang,
        theme: 'dark',
        viewMode: 'mindmap',
        showFileTree: true,
        formatBar: false,
        isMacTraffic: true,
        overrideFirstContent: DEMO_CONTENT[lang].mindmapContent,
      });

      // 5. Windows 11 custom titlebar (1496x815)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'windows-light.webp'),
        width: 1280,
        height: 697,
        dpr: 2,
        finalW: 1496,
        finalH: 815,
        ua: WIN_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: true,
        formatBar: false,
        isWin: true,
        urlQuery: '?forceWinChrome=1',
      });

      // 6. iPad portrait (951x1368) — sidebar hidden so no overlay scrim dims the page
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'ipad-portrait.webp'),
        width: 768,
        height: 1105,
        dpr: 2,
        finalW: 951,
        finalH: 1368,
        ua: IPAD_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        isPad: true,
      });

      // 7. iPhone editor (627x1363)
      await captureShot(cdp, baseUrl, {
        outWebp: path.join(dir, 'phone-editor.webp'),
        width: 390,
        height: 848,
        dpr: 2,
        finalW: 627,
        finalH: 1363,
        ua: IPHONE_UA,
        lang,
        theme: 'light',
        viewMode: 'liveEdit',
        showFileTree: false,
        formatBar: false,
        isPhone: true,
      });
    }
    console.log('\n✅ All 26 v5.8.0 website screenshots + demo hero updated!');
  } finally {
    cdp.close();
    proc.kill('SIGTERM');
    server.close();
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
