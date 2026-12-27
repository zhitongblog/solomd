/**
 * #888 — Script snippets runtime. A `script` snippet executes as JavaScript
 * (sync or async) with a small, documented API: context values, editor
 * read/write helpers, menu command dispatch, dialogs, logging, progress bars,
 * and a custom HTML window with two-way messaging.
 *
 * This module is pure (no Vue / Tauri imports): SnippetsPanel supplies a host
 * implementation that talks to the editor, dialogs, and toasts.
 */

export interface SnippetScriptContext {
  version: string;
  platform: string;
  os: string;
  fileName: string;
  fileNameBase: string;
  title: string;
  prevFile: string;
  nextFile: string;
  deviceId: string;
  path: string;
  vaultName: string;
  selection: string;
  language: string;
}

export interface SnippetMsgBoxOptions {
  title?: string;
  message: string;
  type?: 'info' | 'warning' | 'error' | 'question' | 'success';
  buttons?: string[];
  defaultId?: number;
}

export interface SnippetMsgBoxResult {
  ok: boolean;
  buttonIndex: number;
  button: string;
  cancelled: boolean;
}

export interface SnippetPromptOptions {
  title?: string;
  message: string;
  defaultValue?: string;
  placeholder?: string;
}

export interface SnippetNotifyOptions {
  type?: 'info' | 'success' | 'warning' | 'error';
  duration?: number;
}

export type SnippetWindowCloseReason = 'submit' | 'cancel' | 'escape' | 'close';

export interface SnippetWindowOptions {
  title?: string;
  html: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  data?: unknown;
  /** Called for every message posted by the window; `reply` posts back to it. */
  onMessage?: (message: unknown, reply: (data: unknown) => void) => void;
}

export interface SnippetWindowResult {
  ok: boolean;
  data: unknown;
  reason: SnippetWindowCloseReason;
}

export interface SnippetWindowBaseHandle {
  postMessage(data: unknown): void;
  closed: Promise<SnippetWindowResult>;
}

export interface SnippetWindowHandle extends SnippetWindowBaseHandle {
  then<TResult1 = SnippetWindowResult, TResult2 = never>(
    onfulfilled?: ((value: SnippetWindowResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<SnippetWindowResult | TResult>;
  finally(onfinally?: (() => void) | null): Promise<SnippetWindowResult>;
}

export interface SnippetProgressController {
  update(value: number, message?: string): void;
  done(message?: string): void;
}

export interface SnippetScriptHost {
  callEditor(method: string, args?: unknown): Promise<unknown>;
  runCommand(id: string): void | Promise<void>;
  msgBox(opts: SnippetMsgBoxOptions): Promise<SnippetMsgBoxResult>;
  confirm(message: string, opts?: Omit<SnippetMsgBoxOptions, 'message'>): Promise<boolean>;
  prompt(opts: SnippetPromptOptions): Promise<string | null>;
  notify(message: string, opts?: SnippetNotifyOptions): void;
  log(level: string, message: string, toFile: boolean): void | Promise<void>;
  openWindow(opts: SnippetWindowOptions): SnippetWindowBaseHandle;
  progress(title: string, max?: number): SnippetProgressController;
}

export interface SnippetEditorSnapshot {
  text: string;
  cursor: { pos: number; line: number; column: number };
  selection: { anchor: number; head: number; from: number; to: number; text: string };
  lineCount: number;
  line: { number: number; from: number; to: number; text: string };
  paragraph: { from: number; to: number; text: string };
}

export interface SnippetScriptRuntime {
  api: Record<string, any>;
  context: SnippetScriptContext;
  run(source: string): Promise<unknown>;
  mutated(): boolean;
}

function clampNumber(value: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function lineSpansOf(text: string): Array<{ from: number; to: number; text: string }> {
  const spans: Array<{ from: number; to: number; text: string }> = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    const end = idx < 0 ? text.length : idx;
    spans.push({ from: start, to: end, text: text.slice(start, end) });
    if (idx < 0) break;
    start = idx + 1;
  }
  return spans;
}

export function lineInfoAtPos(text: string, pos: number): { line: number; from: number; to: number; text: string } {
  const src = String(text ?? '');
  const clamped = clampNumber(pos, 0, src.length);
  const spans = lineSpansOf(src);
  let idx = spans.findIndex((s) => clamped >= s.from && clamped <= s.to);
  if (idx < 0) idx = spans.length - 1;
  return { line: idx + 1, from: spans[idx].from, to: spans[idx].to, text: spans[idx].text };
}

export function lineInfoByNumber(text: string, lineNumber: number): { line: number; from: number; to: number; text: string } {
  const src = String(text ?? '');
  const spans = lineSpansOf(src);
  const idx = clampNumber(lineNumber, 1, spans.length) - 1;
  return { line: idx + 1, from: spans[idx].from, to: spans[idx].to, text: spans[idx].text };
}

export function paragraphRangeAtPos(text: string, pos: number): { from: number; to: number; text: string } {
  const src = String(text ?? '');
  const clamped = clampNumber(pos, 0, src.length);
  const spans = lineSpansOf(src);
  let idx = spans.findIndex((s) => clamped >= s.from && clamped <= s.to);
  if (idx < 0) idx = spans.length - 1;
  if (!spans[idx].text.trim()) return { from: spans[idx].from, to: spans[idx].to, text: spans[idx].text };
  let a = idx;
  while (a > 0 && spans[a - 1].text.trim()) a--;
  let b = idx;
  while (b + 1 < spans.length && spans[b + 1].text.trim()) b++;
  return {
    from: spans[a].from,
    to: spans[b].to,
    text: src.slice(spans[a].from, spans[b].to),
  };
}

export function buildScriptEditorSnapshot(
  text: string,
  anchor: number,
  head: number,
): SnippetEditorSnapshot {
  const src = String(text ?? '');
  const a = clampNumber(anchor, 0, src.length);
  const h = clampNumber(head, 0, src.length);
  const from = Math.min(a, h);
  const to = Math.max(a, h);
  const line = lineInfoAtPos(src, h);
  return {
    text: src,
    cursor: { pos: h, line: line.line, column: h - line.from + 1 },
    selection: { anchor: a, head: h, from, to, text: src.slice(from, to) },
    lineCount: lineSpansOf(src).length,
    line: { number: line.line, from: line.from, to: line.to, text: line.text },
    paragraph: paragraphRangeAtPos(src, h),
  };
}

export function detectScriptPlatform(ua?: string): string {
  const raw =
    typeof ua === 'string'
      ? ua
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  const s = raw.toLowerCase();
  if (s.includes('android')) return 'Android';
  if (/iphone|ipad|ipod/.test(s)) return 'iOS';
  if (s.includes('windows')) return 'Windows';
  if (/macintosh|mac os x/.test(s)) return 'macOS';
  if (s.includes('linux')) return 'Linux';
  return '';
}

export function basenameOfPath(raw: string): string {
  const parts = String(raw ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function buildSnippetScriptContext(input: {
  version?: string;
  os?: string;
  ua?: string;
  fileName?: string;
  path?: string;
  title?: string;
  prevFile?: string;
  nextFile?: string;
  deviceId?: string;
  vaultName?: string;
  selection?: string;
  language?: string;
}): SnippetScriptContext {
  const fileName = String(input.fileName ?? '').trim();
  const path = String(input.path ?? '');
  return {
    version: String(input.version ?? ''),
    platform: detectScriptPlatform(input.ua),
    os: String(input.os ?? ''),
    fileName,
    fileNameBase: fileName.replace(/\.[^.]+$/, ''),
    title: String(input.title ?? ''),
    prevFile: String(input.prevFile ?? ''),
    nextFile: String(input.nextFile ?? ''),
    deviceId: String(input.deviceId ?? ''),
    path,
    vaultName: String(input.vaultName ?? '') || basenameOfPath(path.replace(/[\\/][^\\/]*$/, '')),
    selection: String(input.selection ?? ''),
    language: String(input.language ?? ''),
  };
}

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === 'undefined') return 'undefined';
  if (typeof value === 'symbol' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatScriptLogArgs(args: unknown[]): string {
  return args.map(formatLogArg).join(' ');
}

export function formatScriptLogLine(level: string, message: string, at: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  return `[${stamp}] [${String(level || 'info').toUpperCase()}] ${message}`;
}

/**
 * #918 — Wrap snippet script source as an ES module so it can be compiled and
 * executed via a `blob:` module URL (`import(blobUrl)`). Tauri's production CSP
 * (`script-src 'self' 'unsafe-inline' blob:`) intentionally omits `'unsafe-eval'`,
 * which blocks `new Function` / `AsyncFunction`, whereas `blob:` is explicitly
 * permitted across WebView2, WKWebView, WebKitGTK, and Android WebView.
 */
export function buildSnippetScriptModuleSource(source: string): string {
  return `export default async function (api, solomd, ctx) {\n${String(source ?? '')}\n;return typeof main === 'function' ? await main(api, ctx) : undefined;\n}\n`;
}

type CompiledSnippetFn = (
  api: Record<string, any>,
  solomd: Record<string, any>,
  ctx: SnippetScriptContext,
) => Promise<any>;

async function compileSnippetScript(source: string): Promise<CompiledSnippetFn> {
  const canUseBlobModule =
    typeof document !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function';

  if (canUseBlobModule) {
    const moduleSource = buildSnippetScriptModuleSource(source);
    const blob = new Blob([moduleSource], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      const mod = (await import(/* @vite-ignore */ url)) as { default?: CompiledSnippetFn };
      if (typeof mod?.default !== 'function') {
        throw new Error('Failed to load snippet script module');
      }
      return mod.default;
    } finally {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
  }

  // Non-browser fallback (e.g. Node.js unit test runner where `import('blob:...')`
  // is not supported). Never reached in the Tauri WebView.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => CompiledSnippetFn;
  const body = `${String(source ?? '')}\n;return typeof main === 'function' ? await main(api, ctx) : undefined;`;
  return new AsyncFunction('api', 'solomd', 'ctx', body);
}

/**
 * Compile + execute a script snippet. `main(api, ctx)` is invoked when defined
 * (`async function main` or plain `function main`); otherwise the script body
 * runs as top-level statements. Both styles may use `await`. When `main`
 * returns a string and the script made no editor mutation itself, the string
 * replaces the current selection automatically.
 */
export async function runSnippetScriptSource(
  source: string,
  api: Record<string, any>,
  context: SnippetScriptContext,
  isMutated: () => boolean,
): Promise<unknown> {
  const fn = await compileSnippetScript(source);
  const result = await fn(api, api, { ...context });
  if (typeof result === 'string' && !isMutated()) {
    await api.editor.replaceSelection(result);
    return result;
  }
  return result;
}

export function createSnippetRuntime(
  host: SnippetScriptHost,
  context: SnippetScriptContext,
): SnippetScriptRuntime {
  let contentMutated = false;

  const readState = () => host.callEditor('getState') as Promise<SnippetEditorSnapshot>;
  const mutate = (method: string, args?: unknown) => {
    contentMutated = true;
    return host.callEditor(method, args);
  };

  const editor = {
    getState: () => readState(),
    getCursor: async () => (await readState()).cursor,
    getSelection: async () => (await readState()).selection,
    getSelectedText: async () => (await readState()).selection.text,
    getText: async (range?: { from?: number; to?: number }) => {
      const state = await readState();
      const text = state.text ?? '';
      if (!range) return text;
      const from = clampNumber(range.from ?? 0, 0, text.length);
      const to = clampNumber(range.to ?? from, from, text.length);
      return text.slice(from, to);
    },
    getDocument: async () => (await readState()).text,
    getLineCount: async () => (await readState()).lineCount,
    getLineText: async (line: number) => {
      const state = await readState();
      const lines = String(state.text ?? '').split('\n');
      const n = clampNumber(line, 1, Math.max(1, lines.length));
      return lines[n - 1] ?? '';
    },
    getCurrentLine: async () => (await readState()).line?.text ?? '',
    getParagraph: async () => (await readState()).paragraph?.text ?? '',
    insertText: (text: string) => mutate('insertAtCursor', { text: String(text ?? '') }),
    replaceSelection: (text: string) => mutate('replaceSelection', { text: String(text ?? '') }),
    replaceRange: (from: number, to: number, text: string) =>
      mutate('replaceRange', { from, to, text: String(text ?? '') }),
    replaceAll: (text: string) => mutate('replaceAll', { text: String(text ?? '') }),
    selectRange: (from: number, to?: number) =>
      host.callEditor('selectRange', { from, to: to ?? from }),
    selectLine: (line?: number) =>
      host.callEditor('selectLine', line == null ? {} : { line }),
    selectParagraph: () => host.callEditor('selectParagraph', {}),
    setCursor: (pos: number) => host.callEditor('setCursor', { pos }),
    focus: () => host.callEditor('focus', {}),
  };

  const commands = {
    run: async (id: string) => {
      const cmd = String(id ?? '').trim();
      if (!cmd) throw new Error('commands.run: command id is required');
      await host.runCommand(cmd);
      return true;
    },
  };

  const resolveMsgBox = (
    input: string | SnippetMsgBoxOptions,
    options?: Omit<SnippetMsgBoxOptions, 'message'>,
  ): SnippetMsgBoxOptions =>
    typeof input === 'string'
      ? { ...(options || {}), message: input }
      : { ...(input || { message: '' }) };

  const dialog = {
    msgBox: (input: string | SnippetMsgBoxOptions, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox(resolveMsgBox(input, options)),
    alert: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox({ ...(options || {}), message: String(message ?? ''), type: options?.type ?? 'info' }),
    confirm: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.confirm(String(message ?? ''), options),
    prompt: (message: string, options?: Omit<SnippetPromptOptions, 'message'>) =>
      host.prompt({ ...(options || {}), message: String(message ?? '') }),
    info: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox({ ...(options || {}), message: String(message ?? ''), type: 'info' }),
    success: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox({ ...(options || {}), message: String(message ?? ''), type: 'success' }),
    warning: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox({ ...(options || {}), message: String(message ?? ''), type: 'warning' }),
    error: (message: string, options?: Omit<SnippetMsgBoxOptions, 'message'>) =>
      host.msgBox({ ...(options || {}), message: String(message ?? ''), type: 'error' }),
    notify: (message: string, options?: SnippetNotifyOptions) =>
      host.notify(String(message ?? ''), options),
  };

  const makeLog = (level: string) => (...args: unknown[]) =>
    Promise.resolve(host.log(level, formatScriptLogArgs(args), false));
  const log: Record<string, any> = makeLog('info');
  log.info = makeLog('info');
  log.warn = makeLog('warn');
  log.error = makeLog('error');
  log.debug = makeLog('debug');
  log.file = (...args: unknown[]) =>
    Promise.resolve(host.log('info', formatScriptLogArgs(args), true));

  const progress = {
    start: (title = 'Progress', max?: number) => host.progress(String(title ?? ''), max),
  };

  const windowApi = {
    open: (opts: SnippetWindowOptions): SnippetWindowHandle => {
      const handle = host.openWindow(opts || { html: '' });
      const closed = handle.closed;
      return {
        postMessage: (data: unknown) => handle.postMessage(data),
        closed,
        then: (onfulfilled, onrejected) => closed.then(onfulfilled, onrejected),
        catch: (onrejected) => closed.catch(onrejected),
        finally: (onfinally) => closed.finally(onfinally),
      };
    },
  };

  const api: Record<string, any> = {
    context: { ...context },
    commands,
    runCommand: commands.run,
    editor,
    dialog,
    log,
    progress,
    window: windowApi,
  };

  return {
    api,
    context: { ...context },
    run: (source: string) => runSnippetScriptSource(source, api, context, () => contentMutated),
    mutated: () => contentMutated,
  };
}

/** Normalize a message posted by the custom-window iframe into a result. */
export function snippetWindowResultFromMessage(
  msg: any,
): { kind: 'result'; result: SnippetWindowResult } | { kind: 'message'; data: unknown } | null {
  if (!msg || typeof msg !== 'object' || msg.__solomdWindow !== true) return null;
  switch (msg.type) {
    case 'submit':
      return { kind: 'result', result: { ok: true, data: msg.data, reason: 'submit' } };
    case 'cancel':
      return { kind: 'result', result: { ok: false, data: msg.data, reason: 'cancel' } };
    case 'close':
      return { kind: 'result', result: { ok: false, data: msg.data, reason: 'close' } };
    case 'escape':
      return { kind: 'result', result: { ok: false, data: undefined, reason: 'escape' } };
    case 'message':
      return { kind: 'message', data: msg.data };
    default:
      return null;
  }
}

/**
 * Wrap a custom window's HTML in a srcdoc document that exposes the
 * `window.solomdWindow` bridge (postMessage / onMessage / submit / cancel /
 * close) and reports Esc as a cancel-with-reason-escape.
 */
export function buildSnippetWindowSrcdoc(html: string): string {
  const bridge = `<script>(function(){
  var queue = [], listeners = [];
  function emit(data) {
    if (!listeners.length) { queue.push(data); return; }
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](data); } catch (err) { setTimeout(function(){ throw err; }, 0); }
    }
  }
  function send(type, data) {
    try { parent.postMessage({ __solomdWindow: true, type: type, data: data }, '*'); } catch (e) {}
  }
  window.solomdWindow = {
    postMessage: function(data) { send('message', data); },
    send: function(data) { send('message', data); },
    onMessage: function(cb) {
      if (typeof cb !== 'function') return;
      listeners.push(cb);
      while (queue.length) { try { cb(queue.shift()); } catch (e) {} }
    },
    submit: function(data) { send('submit', data); },
    cancel: function(data) { send('cancel', data); },
    close: function(data) { send('close', data); }
  };
  window.addEventListener('message', function(ev) {
    var d = ev.data;
    if (!d || d.__solomdHost !== true) return;
    if (d.type === 'message') emit(d.data);
  });
  window.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape') { ev.preventDefault(); send('escape'); }
  });
})();<\/script>`;
  const src = String(html ?? '');
  // Inject bridge BEFORE user scripts so inline <script> blocks inside <body>
  // always see `window.solomdWindow` immediately on parse, while keeping
  // scriptless HTML fragments (`<div>plain</div>`) prefixed cleanly.
  if (/<head\b[^>]*>/i.test(src)) return src.replace(/<head\b[^>]*>/i, (m) => `${m}${bridge}`);
  if (/<body\b[^>]*>/i.test(src)) return src.replace(/<body\b[^>]*>/i, (m) => `${m}${bridge}`);
  if (/<script\b/i.test(src)) return src.replace(/<script\b/i, (m) => `${bridge}${m}`);
  if (/<\/html>/i.test(src)) return src.replace(/<\/html>/i, `${bridge}</html>`);
  return `${src}${bridge}`;
}

/** Re-exported so hosts/tests can use the standard snapshot shape. */
export type { SnippetEditorSnapshot as SnippetEditorState };
