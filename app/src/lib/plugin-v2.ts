/**
 * plugin-v2.ts — SoloMD Plugin System v2 Frontend Runtime & Registry Client.
 *
 * Complements the legacy v1 single-JSON `user-plugins.ts` with:
 * - Installed package & local dev-link discovery via `plugin_host.rs`
 * - Remote marketplace registry (`plugins.solomd.app/registry.json` with GitHub raw fallback)
 * - Capability-scoped async opaque-origin iframe + Web Worker sandbox with host-mediated RPC
 *   (`solomd.http.request`, `solomd.assets.readBase64`, `solomd.progress`, `solomd.toast`)
 * - Unzoo Browser local gateway bridge (`unzoo_bridge.rs`)
 *
 * Security invariants:
 * - Plugin scripts run in `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`) + Worker
 *   under `connect-src 'none'` and zero `unsafe-eval`.
 * - Plaintext `secret` config values NEVER enter the frontend or sandbox JS; Rust `plugin_host`
 *   injects `${secret.<key>}` directly into outbound requests after checking `allowedDomains`.
 */

import { invoke } from '@tauri-apps/api/core';

export const DEFAULT_PLUGIN_REGISTRY_URLS = [
  'https://plugins.solomd.app/registry.json',
  'https://solomd-plugins.pages.dev/registry.json',
  'https://raw.githubusercontent.com/zhitongblog/solomd-plugins/main/registry.json',
] as const;

const REGISTRY_CUSTOM_URL_KEY = 'solomd.pluginRegistryUrl.v1';
const UNZOO_ENDPOINT_KEY = 'solomd.unzooEndpoint.v1';

export interface PluginPermissionsV2 {
  allowedDomains: string[];
  allowedUnzooPlugins: string[];
}

export interface PluginConfigFieldV2 {
  key: string;
  label: string;
  type: 'string' | 'textarea' | 'secret' | 'boolean' | 'select' | 'number';
  required?: boolean;
  placeholder?: string;
  description?: string;
  options?: string[];
  default?: unknown;
}

export type PublisherTransport = 'openapi' | 'unzoo-plugin' | 'unzoo-flow';

export interface PluginPublisherSpec {
  id: string;
  name: string;
  description?: string;
  transport: PublisherTransport;
  supportsDraft?: boolean;
  supportsUpdate?: boolean;
  supportsPlatformImageUpload?: boolean;
  /** True when the plugin supports read-only `payload.mode === 'test'` connection checks. */
  supportsConnectionTest?: boolean;
  contentFormat?: 'markdown' | 'html' | 'plainText';
  /** Relative path to JS entrypoint for `openapi` transport (e.g. `main.js`). */
  entry?: string;
  /** Unzoo native plugin id for `unzoo-plugin` transport (e.g. `xiaohongshu-publisher`). */
  unzooPluginId?: string;
  /** Relative path to declarative flow JSON for `unzoo-flow` (or fallback from `unzoo-plugin`). */
  flowEntry?: string;
  /** Publish URL shown for Channel C fallback when Unzoo is unavailable. */
  publishUrl?: string;
}

export interface PluginManifestV2 {
  manifestVersion: number;
  id: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  homepage?: string;
  category?: string;
  minAppVersion?: string;
  icon?: string;
  requiresUnzoo?: boolean;
  capabilities: string[];
  permissions: PluginPermissionsV2;
  config: { fields: PluginConfigFieldV2[] };
  publishers?: PluginPublisherSpec[];
  slashCommands?: unknown[];
  transforms?: unknown[];
  commands?: unknown[];
}

export interface InstalledPluginV2Info {
  manifest: PluginManifestV2;
  source: 'installed' | 'dev-link';
  rootDir: string;
  configValues: Record<string, unknown>;
  configuredSecrets: string[];
}

export interface PluginRegistryEntry {
  id: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  category?: string;
  requiresUnzoo?: boolean;
  capabilities?: string[];
  allowedDomains?: string[];
  downloadUrl: string;
  sha256: string;
  minAppVersion?: string;
}

export interface PluginRegistryIndex {
  schemaVersion: number;
  updatedAt: string;
  plugins: PluginRegistryEntry[];
}

export interface PluginMultipartFile {
  field: string;
  localPath: string;
  fileName?: string;
  mimeType?: string;
}

export interface PluginHttpRequest {
  pluginId: string;
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  bodyFilePath?: string;
  multipartFields?: Record<string, string>;
  multipartFiles?: PluginMultipartFile[];
  timeoutMs?: number;
}

export interface PluginHttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
}

export interface UnzooProfileInfo {
  id: string;
  name: string;
  path?: string | null;
}

export interface UnzooPluginInfo {
  id: string;
  name: string;
  version?: string | null;
  description?: string | null;
  enabled: boolean;
}

export interface UnzooStatus {
  connected: boolean;
  version?: string | null;
  endpoint: string;
  installedPath?: string | null;
  appStoreRestricted: boolean;
  profiles: UnzooProfileInfo[];
  plugins: UnzooPluginInfo[];
  error?: string | null;
}

export interface UnzooStepOutcome {
  step: string;
  status: 'ok' | 'skipped' | 'failed';
  detail?: string | null;
}

export interface UnzooRunResult {
  success: boolean;
  status: 'draft_ready' | 'published' | 'need_login' | 'failed';
  message: string;
  url?: string | null;
  steps: UnzooStepOutcome[];
  rawData?: unknown;
}

// ---------------------------------------------------------------------------
// Local preferences (registry URL & Unzoo endpoint)
// ---------------------------------------------------------------------------

export function getCustomRegistryUrl(): string {
  try {
    return localStorage.getItem(REGISTRY_CUSTOM_URL_KEY) || '';
  } catch {
    return '';
  }
}

export function setCustomRegistryUrl(url: string): void {
  try {
    const trimmed = url.trim();
    if (!trimmed) localStorage.removeItem(REGISTRY_CUSTOM_URL_KEY);
    else localStorage.setItem(REGISTRY_CUSTOM_URL_KEY, trimmed);
  } catch {
    /* ignore */
  }
}

export function getUnzooEndpoint(): string {
  try {
    return localStorage.getItem(UNZOO_ENDPOINT_KEY) || 'http://127.0.0.1:9399';
  } catch {
    return 'http://127.0.0.1:9399';
  }
}

export function setUnzooEndpoint(url: string): void {
  try {
    const trimmed = url.trim();
    if (!trimmed) localStorage.removeItem(UNZOO_ENDPOINT_KEY);
    else localStorage.setItem(UNZOO_ENDPOINT_KEY, trimmed);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Tauri IPC wrappers
// ---------------------------------------------------------------------------

export async function listInstalledPluginsV2(): Promise<InstalledPluginV2Info[]> {
  return invoke<InstalledPluginV2Info[]>('plugin_list_installed');
}

export async function installPluginFromUrl(
  url: string,
  expectedSha256?: string,
): Promise<InstalledPluginV2Info> {
  return invoke<InstalledPluginV2Info>('plugin_install_from_url', {
    url,
    expectedSha256: expectedSha256 || null,
  });
}

export async function installPluginFromFile(
  archivePath: string,
  expectedSha256?: string,
): Promise<InstalledPluginV2Info> {
  return invoke<InstalledPluginV2Info>('plugin_install_from_file', {
    archivePath,
    expectedSha256: expectedSha256 || null,
  });
}

export async function linkDevPluginDir(dirPath: string): Promise<InstalledPluginV2Info> {
  return invoke<InstalledPluginV2Info>('plugin_link_dev_dir', { dirPath });
}

export async function unlinkDevPluginDir(dirPath: string): Promise<void> {
  await invoke('plugin_unlink_dev_dir', { dirPath });
}

export async function uninstallPluginV2(pluginId: string): Promise<void> {
  await invoke('plugin_uninstall', { pluginId });
}

export async function readPluginEntry(pluginId: string, relativePath: string): Promise<string> {
  return invoke<string>('plugin_read_entry', { pluginId, relativePath });
}

export async function savePluginConfig(
  pluginId: string,
  values: Record<string, unknown>,
): Promise<void> {
  await invoke('plugin_save_config', { pluginId, values });
}

export async function setPluginSecret(
  pluginId: string,
  key: string,
  value: string,
): Promise<void> {
  await invoke('plugin_set_secret', { pluginId, key, value });
}

export async function deletePluginSecret(pluginId: string, key: string): Promise<void> {
  await invoke('plugin_delete_secret', { pluginId, key });
}

export async function readPluginAssetBase64(path: string): Promise<string> {
  return invoke<string>('plugin_read_asset_base64', { path });
}

export async function pluginHttpRequest(req: PluginHttpRequest): Promise<PluginHttpResponse> {
  return invoke<PluginHttpResponse>('plugin_http_request', { req });
}

export async function getUnzooStatus(endpoint?: string): Promise<UnzooStatus> {
  return invoke<UnzooStatus>('unzoo_status', {
    endpoint: endpoint ?? getUnzooEndpoint(),
  });
}

export async function launchUnzooBrowser(): Promise<string> {
  return invoke<string>('unzoo_launch');
}

export async function runUnzooPlugin(
  solomdPluginId: string,
  unzooPluginId: string,
  input: Record<string, unknown>,
  endpoint?: string,
): Promise<UnzooRunResult> {
  return invoke<UnzooRunResult>('unzoo_run_plugin', {
    endpoint: endpoint ?? getUnzooEndpoint(),
    solomdPluginId,
    unzooPluginId,
    input,
  });
}

export async function runUnzooFlow(
  solomdPluginId: string,
  flow: Record<string, unknown>,
  payload: Record<string, unknown>,
  endpoint?: string,
): Promise<UnzooRunResult> {
  return invoke<UnzooRunResult>('unzoo_run_flow', {
    endpoint: endpoint ?? getUnzooEndpoint(),
    solomdPluginId,
    flow,
    payload,
  });
}

// ---------------------------------------------------------------------------
// Marketplace registry fetch (dual mirror + 4s timeout per source)
// ---------------------------------------------------------------------------

export async function fetchPluginRegistry(): Promise<{
  index: PluginRegistryIndex;
  sourceUrl: string;
}> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Offline: cannot fetch plugin registry');
  }
  const custom = getCustomRegistryUrl();
  const validCustom =
    custom && /^https:\/\/[^/\s]+/i.test(custom) && !/^https:\/\/(?:localhost|127\.|\[::1\])/i.test(custom)
      ? custom
      : '';
  const urls = validCustom
    ? [validCustom, ...DEFAULT_PLUGIN_REGISTRY_URLS]
    : [...DEFAULT_PLUGIN_REGISTRY_URLS];

  let lastErr: Error | null = null;
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(url, {
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) {
        lastErr = new Error(`Registry HTTP ${resp.status} (${url})`);
        continue;
      }
      const data = (await resp.json()) as PluginRegistryIndex;
      if (data && Array.isArray(data.plugins)) {
        return { index: data, sourceUrl: url };
      }
      lastErr = new Error(`Malformed registry JSON (${url})`);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr ?? new Error('Failed to fetch plugin registry');
}

// ---------------------------------------------------------------------------
// Async Capability-Scoped Sandbox Runner for v2 Publisher Plugins (`main.js`)
// ---------------------------------------------------------------------------

export interface SandboxRpcHandlers {
  httpRequest: (req: Omit<PluginHttpRequest, 'pluginId'>) => Promise<PluginHttpResponse>;
  readAssetBase64: (localPath: string) => Promise<string>;
  onProgress?: (percent: number, message: string) => void;
  onToast?: (message: string) => void;
}

const SANDBOX_V2_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function makeNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildAsyncWorkerBootstrap(
  workerNonce: string,
  payloadJson: string,
  configJson: string,
  capabilitiesJson: string,
): string {
  // Worker bootstrap isolates internal RPC state inside a closure and loads user code
  // from a separate Blob URL via __importScripts so user scripts can NEVER break out
  // of an interpolated IIFE to reach __rpc / __caps / __nonce.
  return `"use strict";
(function () {
  var __post = self.postMessage.bind(self);
  var __importScripts = self.importScripts.bind(self);
  var __close = typeof self.close === "function" ? self.close.bind(self) : function () {};
  var __nonce = ${JSON.stringify(workerNonce)};
  var __payload = ${payloadJson};
  var __config = ${configJson};
  var __caps = new Set(${capabilitiesJson});
  var __userUrl = __SOLOMD_USER_BLOB_URL__;
  var __pending = new Map();
  var __rpcSeq = 0;

  self.onmessage = function (ev) {
    var d = ev && ev.data;
    if (!d || d.nonce !== __nonce || d.type !== "rpc-reply") return;
    var entry = __pending.get(d.id);
    if (!entry) return;
    __pending.delete(d.id);
    if (d.ok) entry.resolve(d.result);
    else entry.reject(new Error(d.error || "RPC error"));
  };

  function __rpc(method, args) {
    return new Promise(function (resolve, reject) {
      var id = ++__rpcSeq;
      __pending.set(id, { resolve: resolve, reject: reject });
      __post({ nonce: __nonce, type: "rpc-call", id: id, method: method, args: args });
    });
  }

  function requireCap(cap) {
    if (!__caps.has(cap)) throw new Error('Capability denied: plugin requires "' + cap + '"');
  }

  var api = Object.freeze({
    config: Object.freeze(Object.assign({}, __config)),
    payload: __payload,
    http: Object.freeze({
      request: function (opts) {
        requireCap("http:request");
        return __rpc("http.request", opts);
      },
    }),
    assets: Object.freeze({
      readBase64: function (localPath) {
        requireCap("assets:read");
        return __rpc("assets.readBase64", { localPath: localPath });
      },
    }),
    progress: function (percent, message) {
      __post({ nonce: __nonce, type: "progress", percent: Number(percent) || 0, message: String(message || "") });
    },
    toast: function (message) {
      __post({ nonce: __nonce, type: "toast", message: String(message || "") });
    },
  });

  var __runner = null;
  var __taken = false;
  Object.defineProperty(globalThis, "__solomd_register_entry", {
    value: function (fn) {
      if (__taken || typeof fn !== "function") return;
      __taken = true;
      __runner = fn;
    },
    writable: false,
    configurable: false,
    enumerable: false,
  });

  var strip = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "caches", "indexedDB", "importScripts", "postMessage"];
  for (var i = 0; i < strip.length; i++) {
    try { Object.defineProperty(globalThis, strip[i], { value: undefined, writable: false, configurable: false }); }
    catch (_) { try { globalThis[strip[i]] = undefined; } catch (_2) {} }
  }

  try {
    __importScripts(__userUrl);
  } catch (loadErr) {
    __post({ nonce: __nonce, type: "done", ok: false, error: String(loadErr && loadErr.message ? loadErr.message : loadErr) });
    __close();
    return;
  }

  Promise.resolve()
    .then(function () {
      if (typeof __runner !== "function") return null;
      return __runner(api);
    })
    .then(function (result) {
      __post({ nonce: __nonce, type: "done", ok: true, result: result ?? null });
      __close();
    })
    .catch(function (err) {
      __post({ nonce: __nonce, type: "done", ok: false, error: String(err && err.message ? err.message : err) });
      __close();
    });
})();
`;
}

function buildAsyncSandboxIframe(nonce: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_V2_CSP}">
</head>
<body>
<script>
"use strict";
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var worker = null;
  var workerUrl = "";
  var userUrl = "";
  var workerNonce = "";
  var finished = false;

  function finish(payload) {
    if (finished) return;
    finished = true;
    if (worker) { try { worker.terminate(); } catch (_) {} }
    if (workerUrl) { try { URL.revokeObjectURL(workerUrl); } catch (_) {} }
    if (userUrl) { try { URL.revokeObjectURL(userUrl); } catch (_) {} }
    window.parent.postMessage(Object.assign({ type: "v2-done", nonce: NONCE }, payload), "*");
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || msg.nonce !== NONCE) return;
    if (msg.type === "v2-rpc-reply" && worker) {
      worker.postMessage({ nonce: workerNonce, type: "rpc-reply", id: msg.id, ok: msg.ok, result: msg.result, error: msg.error });
      return;
    }
    if (msg.type === "v2-start" && !worker) {
      try {
        workerNonce = String(msg.workerNonce || NONCE);
        var wrappedUser =
          '"use strict";\\n' +
          '__solomd_register_entry(async function (solomd, window, document, globalThis, self, fetch, XMLHttpRequest, WebSocket, localStorage, sessionStorage, indexedDB, process, require, importScripts, postMessage, caches, navigator) {\\n' +
          '"use strict";\\n' +
          String(msg.userScript || "") +
          '\\n});\\n';
        userUrl = URL.createObjectURL(new Blob([wrappedUser], { type: "application/javascript" }));
        var finalWorkerSrc = String(msg.workerBootstrapPrefix || "").replace(
          "__SOLOMD_USER_BLOB_URL__",
          JSON.stringify(userUrl),
        );
        workerUrl = URL.createObjectURL(new Blob([finalWorkerSrc], { type: "application/javascript" }));
        worker = new Worker(workerUrl);
        worker.onmessage = function (we) {
          var wd = we && we.data;
          if (!wd || wd.nonce !== workerNonce) return;
          if (wd.type === "rpc-call") {
            window.parent.postMessage({ type: "v2-rpc-call", nonce: NONCE, id: wd.id, method: wd.method, args: wd.args }, "*");
          } else if (wd.type === "progress") {
            window.parent.postMessage({ type: "v2-progress", nonce: NONCE, percent: wd.percent, message: wd.message }, "*");
          } else if (wd.type === "toast") {
            window.parent.postMessage({ type: "v2-toast", nonce: NONCE, message: wd.message }, "*");
          } else if (wd.type === "done") {
            finish({ ok: !!wd.ok, result: wd.result, error: wd.error });
          }
        };
        worker.onerror = function (we) {
          finish({ ok: false, error: String((we && we.message) || "Plugin worker error") });
        };
        worker.onmessageerror = function () {
          finish({ ok: false, error: "Plugin worker message serialization error" });
        };
      } catch (err) {
        finish({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    }
  });
  window.parent.postMessage({ type: "v2-ready", nonce: NONCE }, "*");
})();
</script>
</body>
</html>`;
}

const MAX_PLUGIN_RPC_CALLS = 64;

export function makeSafeHttpPhaseLabel(method: unknown, rawUrl: unknown): string {
  const m = String(method || 'GET').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'GET';
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.host) return `rpc:http.request (${m} ${u.host})`;
  } catch {
    /* ignore invalid URLs so raw strings are never leaked */
  }
  return `rpc:http.request (${m})`;
}

export function createPhaseTracker(initialPhase = 'waiting-iframe-ready') {
  let basePhase = initialPhase;
  const activeRpcs = new Map<unknown, string>();
  return {
    setBase(next: string) {
      basePhase = next;
    },
    startRpc(id: unknown, label: string) {
      activeRpcs.set(id, label);
    },
    endRpc(id: unknown) {
      activeRpcs.delete(id);
    },
    current(): string {
      if (activeRpcs.size === 0) return basePhase;
      return Array.from(activeRpcs.values()).join(', ');
    },
  };
}

/**
 * Execute an async v2 plugin script inside an opaque-origin iframe + Worker
 * with host-side capability enforcement, allowedAssetPaths checks on ALL
 * file reads/uploads, RPC rate limiting, and AbortSignal teardown.
 */
export async function runSandboxedAsyncPlugin(
  scriptSource: string,
  options: {
    pluginId: string;
    capabilities: string[];
    config: Record<string, unknown>;
    payload: unknown;
    allowedAssetPaths: Set<string>;
    rpc: SandboxRpcHandlers;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<unknown> {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    throw new Error('Browser sandbox environment is required for v2 plugin execution');
  }
  const capSet = new Set(options.capabilities);
  const nonce = makeNonce();
  const workerNonce = makeNonce();
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 90_000, 5_000), 180_000);
  const workerBootstrapPrefix = buildAsyncWorkerBootstrap(
    workerNonce,
    JSON.stringify(options.payload),
    JSON.stringify(options.config),
    JSON.stringify(options.capabilities),
  );

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Publish cancelled'));
      return;
    }

    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.referrerPolicy = 'no-referrer';
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');

    let settled = false;
    let rpcCalls = 0;
    const phaseTracker = createPhaseTracker('waiting-iframe-ready');
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      options.signal?.removeEventListener('abort', onAbort);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        iframe.remove();
      } catch {
        /* ignore */
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Publish cancelled'));
    };

    iframe.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Plugin sandbox iframe failed to load'));
    };

    const onMessage = async (event: MessageEvent) => {
      if (settled) return;
      if (event.source !== iframe.contentWindow) return;
      if (event.origin !== 'null') return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.nonce !== nonce) return;

      if (data.type === 'v2-ready') {
        phaseTracker.setBase('worker-running');
        iframe.contentWindow?.postMessage(
          { type: 'v2-start', nonce, workerNonce, workerBootstrapPrefix, userScript: scriptSource },
          '*',
        );
        return;
      }
      if (data.type === 'v2-progress') {
        if (capSet.has('ui:progress')) {
          options.rpc.onProgress?.(Number(data.percent) || 0, String(data.message || '').slice(0, 300));
        }
        return;
      }
      if (data.type === 'v2-toast') {
        if (capSet.has('ui:toast')) {
          options.rpc.onToast?.(String(data.message || '').slice(0, 300));
        }
        return;
      }
      if (data.type === 'v2-rpc-call') {
        const callId = data.id;
        try {
          rpcCalls += 1;
          if (rpcCalls > MAX_PLUGIN_RPC_CALLS) {
            throw new Error(`Plugin exceeded maximum RPC call quota (${MAX_PLUGIN_RPC_CALLS})`);
          }
          let result: unknown;
          if (data.method === 'http.request') {
            if (!capSet.has('http:request')) {
              throw new Error('Capability denied: plugin requires "http:request"');
            }
            const reqArgs = (data.args || {}) as Omit<PluginHttpRequest, 'pluginId'>;
            // Enforce allowedAssetPaths + assets:read on EVERY file upload path (bodyFilePath & multipartFiles)!
            const uploadPaths: string[] = [];
            if (reqArgs.bodyFilePath) uploadPaths.push(String(reqArgs.bodyFilePath));
            if (Array.isArray(reqArgs.multipartFiles)) {
              for (const mf of reqArgs.multipartFiles) {
                if (mf && mf.localPath) uploadPaths.push(String(mf.localPath));
              }
            }
            if (uploadPaths.length > 0) {
              if (!capSet.has('assets:read')) {
                throw new Error('Capability denied: plugin requires "assets:read" to upload files');
              }
              for (const p of uploadPaths) {
                if (!options.allowedAssetPaths.has(p)) {
                  throw new Error('Asset upload denied: path is not referenced by the active document');
                }
              }
            }
            phaseTracker.startRpc(callId, makeSafeHttpPhaseLabel(reqArgs.method, reqArgs.url));
            result = await options.rpc.httpRequest(reqArgs);
          } else if (data.method === 'assets.readBase64') {
            if (!capSet.has('assets:read')) {
              throw new Error('Capability denied: plugin requires "assets:read"');
            }
            const localPath = String(data.args?.localPath || '');
            if (!options.allowedAssetPaths.has(localPath)) {
              throw new Error('Asset access denied: path is not referenced by the active document');
            }
            phaseTracker.startRpc(callId, 'rpc:assets.readBase64');
            result = await options.rpc.readAssetBase64(localPath);
          } else {
            throw new Error(`Unsupported plugin RPC method: ${String(data.method)}`);
          }
          if (!settled) {
            iframe.contentWindow?.postMessage(
              { type: 'v2-rpc-reply', nonce, id: callId, ok: true, result },
              '*',
            );
          }
        } catch (err) {
          if (!settled) {
            iframe.contentWindow?.postMessage(
              {
                type: 'v2-rpc-reply',
                nonce,
                id: callId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              },
              '*',
            );
          }
        } finally {
          phaseTracker.endRpc(callId);
        }
        return;
      }
      if (data.type === 'v2-done') {
        if (settled) return;
        settled = true;
        cleanup();
        if (data.ok) resolve(data.result);
        else reject(new Error(typeof data.error === 'string' ? data.error : 'Plugin execution failed'));
      }
    };

    window.addEventListener('message', onMessage);
    options.signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Plugin script timed out after ${Math.round(timeoutMs / 1000)}s (phase: ${phaseTracker.current()})`));
    }, timeoutMs);

    iframe.srcdoc = buildAsyncSandboxIframe(nonce);
    (document.body || document.documentElement).appendChild(iframe);
  });
}
