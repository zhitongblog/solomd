/**
 * user-plugins.ts — Lightweight User Extensions & Declarative Scripts (#173)
 *
 * Allows users to extend Prodigy Brain without compiling source code via declarative
 * JSON plugin manifests stored in localStorage (`solomd.userPlugins.v1`) and/or
 * `<workspace>/.solomd/plugins/*.json`:
 *   1. Custom `/` Slash Commands (with `${date}`, `${time}`, `${datetime}`,
 *      `${cursor}`, `${selection}`, `${uuid}` placeholders).
 *   2. Custom Text Transforms (Regex find/replace pipelines or Template wrappers
 *      registered directly in the Command Palette `Cmd/Ctrl+P`).
 *   3. Custom Webhook / HTTP Publishers (POST/PUT current note markdown +
 *      metadata to a custom blog API, webhook, or automation endpoint).
 */

import { invoke } from '@tauri-apps/api/core';
import type { SlashBlock } from './slash-blocks';

export type PluginCapability =
  | 'doc:read'
  | 'doc:write'
  | 'frontmatter:read'
  | 'frontmatter:write'
  | 'ui:toast'
  | 'net:fetch';

export const ALL_PLUGIN_CAPABILITIES: readonly PluginCapability[] = [
  'doc:read',
  'doc:write',
  'frontmatter:read',
  'frontmatter:write',
  'ui:toast',
  'net:fetch',
];

export interface UserPluginSlashCommand {
  id: string;
  icon?: string;
  label: string;
  hint?: string;
  snippet: string;
  keywords?: string[];
}

export interface UserPluginTransform {
  id: string;
  title: string;
  hint?: string;
  kind: 'regex' | 'template' | 'webhook' | 'script';
  /** For kind === 'regex': regular expression pattern */
  find?: string;
  /** For kind === 'regex': replacement string */
  replace?: string;
  /** For kind === 'regex': regex flags (default 'gm') */
  flags?: string;
  /** For kind === 'template': template using ${content}, ${title}, ${date}, ${time} */
  template?: string;
  /** For kind === 'webhook': HTTP endpoint to POST/PUT note payload */
  webhookUrl?: string;
  method?: 'POST' | 'PUT';
  headers?: Record<string, string>;
  /** For kind === 'script' (#173 v5.3): sandboxed JS body receiving capability-scoped `solomd` API */
  script?: string;
}

export interface UserPluginManifest {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  /** #173 v5.3 — Declared capability scopes required by scripts / webhooks in this plugin. */
  capabilities?: PluginCapability[];
  slashCommands?: UserPluginSlashCommand[];
  transforms?: UserPluginTransform[];
  /** Where this plugin manifest originated ('workspace' manifests require explicit trust for script/webhook). */
  source?: 'local' | 'workspace';
  /** Deterministic content fingerprint approved by the user when trusting a workspace plugin. */
  trustedHash?: string;
  /** True when a workspace-discovered plugin with script/webhook awaits explicit user trust approval. */
  trustRequired?: boolean;
}

const STORAGE_KEY = 'solomd.userPlugins.v1';
const PLUGIN_SCRIPT_TIMEOUT_MS = 3000;
const MAX_PLUGIN_TOASTS = 16;
const MAX_PLUGIN_TOAST_LEN = 500;
const MAX_PLUGIN_OPS = 256;

/**
 * Returns true if a plugin manifest contains executable JS (`script`),
 * outbound network triggers (`webhook`), or declares `net:fetch`.
 * Workspace-discovered plugins matching this require explicit user approval.
 */
export function pluginRequiresTrust(plugin: UserPluginManifest): boolean {
  if (Array.isArray(plugin.capabilities) && plugin.capabilities.includes('net:fetch')) {
    return true;
  }
  if (Array.isArray(plugin.transforms)) {
    for (const tf of plugin.transforms) {
      if (tf && (tf.kind === 'script' || tf.kind === 'webhook')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compute a stable FNV-1a 64-bit hex fingerprint over all security-relevant
 * fields of a plugin manifest so any disk modification in `.solomd/plugins/`
 * invalidates prior trust approval.
 */
export function computePluginTrustHash(plugin: UserPluginManifest): string {
  const canonical = JSON.stringify({
    id: plugin.id,
    capabilities: Array.isArray(plugin.capabilities) ? [...plugin.capabilities].sort() : [],
    transforms: Array.isArray(plugin.transforms)
      ? plugin.transforms.map((tf) => ({
          id: tf.id,
          kind: tf.kind,
          find: tf.find ?? null,
          replace: tf.replace ?? null,
          flags: tf.flags ?? null,
          template: tf.template ?? null,
          webhookUrl: tf.webhookUrl ?? null,
          method: tf.method ?? null,
          headers: tf.headers
            ? Object.keys(tf.headers)
                .sort()
                .map((k) => [k, tf.headers![k]])
            : null,
          script: tf.script ?? null,
        }))
      : [],
    slashCommands: Array.isArray(plugin.slashCommands)
      ? plugin.slashCommands.map((c) => ({ id: c.id, snippet: c.snippet }))
      : [],
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i++) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** True when a workspace plugin contains active script/webhook code not yet approved for its current hash. */
export function isPluginPendingTrust(plugin: UserPluginManifest): boolean {
  if (!pluginRequiresTrust(plugin)) return false;
  if (plugin.trustRequired) return true;
  if (plugin.source === 'workspace') {
    return plugin.trustedHash !== computePluginTrustHash(plugin);
  }
  return false;
}

/** Mark a plugin as explicitly trusted by the user for its current content hash and enable it. */
export function approveAndEnablePlugin(plugin: UserPluginManifest): UserPluginManifest {
  return {
    ...plugin,
    enabled: true,
    trustRequired: false,
    trustedHash: computePluginTrustHash(plugin),
  };
}

export const STARTER_PLUGIN_PRESETS: UserPluginManifest[] = [
  {
    id: 'callout-pack',
    name: 'GitHub Alerts & Callouts Pack',
    version: '1.0.0',
    description: 'Adds /note, /tip, /important, /warning, and /caution slash commands.',
    enabled: true,
    slashCommands: [
      {
        id: 'note',
        icon: 'ℹ',
        label: 'Callout: Note',
        hint: '> [!NOTE]',
        snippet: '> [!NOTE]\n> ${cursor}',
        keywords: ['note', 'callout', 'alert', 'info'],
      },
      {
        id: 'tip',
        icon: '💡',
        label: 'Callout: Tip',
        hint: '> [!TIP]',
        snippet: '> [!TIP]\n> ${cursor}',
        keywords: ['tip', 'callout', 'alert', 'hint'],
      },
      {
        id: 'warning',
        icon: '⚠',
        label: 'Callout: Warning',
        hint: '> [!WARNING]',
        snippet: '> [!WARNING]\n> ${cursor}',
        keywords: ['warning', 'callout', 'alert', 'warn'],
      },
    ],
  },
  {
    id: 'timestamp-meeting-pack',
    name: 'Timestamps & Meeting Notes Pack',
    version: '1.0.0',
    description: 'Adds /now, /today, /meeting slash commands and a date-header transform.',
    enabled: true,
    slashCommands: [
      {
        id: 'today',
        icon: '📅',
        label: 'Insert Today Date',
        hint: 'YYYY-MM-DD',
        snippet: '${date}${cursor}',
        keywords: ['date', 'today', 'riqi'],
      },
      {
        id: 'now',
        icon: '🕒',
        label: 'Insert Current Timestamp',
        hint: 'YYYY-MM-DD HH:mm',
        snippet: '${datetime}${cursor}',
        keywords: ['now', 'time', 'timestamp', 'shijian'],
      },
      {
        id: 'meeting',
        icon: '📋',
        label: 'Meeting Notes Template',
        hint: '## Meeting (${date})',
        snippet:
          '## Meeting Notes (${date})\n\n- **Attendees**: ${cursor}\n- **Agenda**:\n  1. \n- **Action Items**:\n  - [ ] ',
        keywords: ['meeting', 'minutes', 'agenda', 'huiyi'],
      },
    ],
    transforms: [
      {
        id: 'prepend-date-stamp',
        title: 'Plugin: Prepend Last-Updated Stamp',
        hint: 'Insert > Updated: YYYY-MM-DD HH:mm at top of note',
        kind: 'template',
        template: '> Updated: ${datetime}\n\n${content}',
      },
    ],
  },
  {
    id: 'reading-stats-frontmatter',
    name: 'Reading Stats Frontmatter Script (v5.3)',
    version: '1.0.0',
    description: 'Sandboxed script that counts CJK + Latin words and updates words / reading_time in YAML frontmatter.',
    enabled: true,
    capabilities: ['doc:read', 'frontmatter:read', 'frontmatter:write', 'ui:toast'],
    transforms: [
      {
        id: 'update-reading-stats',
        title: 'Plugin: Update Word Count & Reading Time in Frontmatter',
        hint: 'Sandboxed script (doc:read, frontmatter:write)',
        kind: 'script',
        script: [
          'const raw = solomd.getContent();',
          'const body = raw.replace(/^---\\r?\\n[\\s\\S]*?\\r?\\n---\\r?\\n?/, "");',
          'const cjk = (body.match(/[\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]/g) || []).length;',
          'const latin = (body.replace(/[\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]/g, " ").match(/[A-Za-z0-9_]+/g) || []).length;',
          'const words = cjk + latin;',
          'const mins = Math.max(1, Math.ceil(words / 300));',
          'solomd.setFrontmatter({ words: String(words), reading_time: mins + " min" });',
          'solomd.toast("Updated frontmatter: " + words + " words · ~" + mins + " min");',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'link-reference-collector',
    name: 'Link Reference Collector Script (v5.3)',
    version: '1.0.0',
    description: 'Sandboxed script that extracts all unique external URLs into a ## References appendix.',
    enabled: true,
    capabilities: ['doc:read', 'doc:write', 'ui:toast'],
    transforms: [
      {
        id: 'collect-links',
        title: 'Plugin: Collect External Links into ## References',
        hint: 'Sandboxed script (doc:read, doc:write)',
        kind: 'script',
        script: [
          'const src = solomd.getContent();',
          'const urls = Array.from(new Set((src.match(/https?:\\/\\/[^\\s)\\]>"\']+/g) || [])));',
          'if (urls.length === 0) { solomd.toast("No external links found."); return; }',
          'const block = "\\n\\n## References\\n\\n" + urls.map((u, i) => (i + 1) + ". " + u).join("\\n") + "\\n";',
          'const cleaned = src.replace(/\\n\\n## References\\n[\\s\\S]*$/, "");',
          'solomd.setContent(cleaned + block);',
          'solomd.toast("Collected " + urls.length + " unique link(s).");',
        ].join('\n'),
      },
    ],
  },
];

export function formatDynamicTokens(raw: string, now: Date = new Date()): string {
  if (!raw.includes('${')) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = now.getFullYear();
  const mm = pad(now.getMonth() + 1);
  const dd = pad(now.getDate());
  const hh = pad(now.getHours());
  const min = pad(now.getMinutes());
  const dateStr = `${yyyy}-${mm}-${dd}`;
  const timeStr = `${hh}:${min}`;
  const datetimeStr = `${dateStr} ${timeStr}`;
  return raw
    .split('${date}').join(dateStr)
    .split('${time}').join(timeStr)
    .split('${datetime}').join(datetimeStr);
}

let memoryFallbackPlugins: string | null = null;

function readRawStorage(): string | null {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      return localStorage.getItem(STORAGE_KEY);
    }
  } catch {
    /* Node 25 without --localstorage-file throws SecurityError */
  }
  return memoryFallbackPlugins;
}

function writeRawStorage(val: string): void {
  memoryFallbackPlugins = val;
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(STORAGE_KEY, val);
    }
  } catch {
    /* ignore storage quota or Node SecurityError */
  }
}

export function getUserPlugins(): UserPluginManifest[] {
  try {
    const raw = readRawStorage();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is UserPluginManifest =>
        p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string',
    );
  } catch {
    return [];
  }
}

export function saveUserPlugins(plugins: UserPluginManifest[]): void {
  writeRawStorage(JSON.stringify(plugins));
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('solomd:user-plugins-updated'));
    }
  } catch {
    /* ignore */
  }
}

export function getActiveUserSlashBlocks(): SlashBlock[] {
  const plugins = getUserPlugins();
  const out: SlashBlock[] = [];
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.enabled || isPluginPendingTrust(plugin) || !Array.isArray(plugin.slashCommands)) continue;
    for (const cmd of plugin.slashCommands) {
      if (!cmd.id || !cmd.label || typeof cmd.snippet !== 'string') continue;
      const blockId = `plugin_${plugin.id}_${cmd.id}`;
      if (seen.has(blockId)) continue;
      seen.add(blockId);
      out.push({
        id: cmd.id,
        icon: cmd.icon || '⚡',
        label: cmd.label,
        hint: cmd.hint || plugin.name,
        snippet: formatDynamicTokens(cmd.snippet),
        keywords: cmd.keywords ?? [cmd.id, plugin.id],
      });
    }
  }
  return out;
}

export function applyUserTransformSync(
  transform: UserPluginTransform,
  content: string,
  meta: { title?: string; filePath?: string | null } = {},
  now: Date = new Date(),
): string {
  if (transform.kind === 'regex') {
    if (!transform.find) return content;
    const re = new RegExp(transform.find, transform.flags || 'gm');
    const replacement = formatDynamicTokens(transform.replace ?? '', now);
    return content.replace(re, replacement);
  }
  if (transform.kind === 'template') {
    const tpl = transform.template ?? '${content}';
    return formatDynamicTokens(tpl, now)
      .split('${title}')
      .join(meta.title || 'Untitled')
      .split('${path}')
      .join(meta.filePath || '')
      .split('${content}')
      .join(content);
  }
  return content;
}

function parseSimpleFrontmatter(content: string): {
  entries: Record<string, string>;
  hasBlock: boolean;
  body: string;
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!m) return { entries: {}, hasBlock: false, body: content };
  const entries: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      entries[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return { entries, hasBlock: true, body: content.slice(m[0].length) };
}

function applyFrontmatterPatch(content: string, patch: Record<string, string>): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  const formatVal = (v: string) => (/[:#\n]/.test(v) ? JSON.stringify(v) : v);
  if (!m) {
    const lines = Object.entries(patch).map(([k, v]) => `${k}: ${formatVal(String(v))}`);
    return `---\n${lines.join('\n')}\n---\n\n${content}`;
  }
  const existingLines = m[1].split(/\r?\n/);
  const remaining = new Map(Object.entries(patch).map(([k, v]) => [k, String(v)]));
  const nextLines = existingLines.map((line) => {
    const kv = /^(\s*)([A-Za-z0-9_-]+)(\s*:\s*).*$/.exec(line);
    if (kv && remaining.has(kv[2])) {
      const val = remaining.get(kv[2])!;
      remaining.delete(kv[2]);
      return `${kv[1]}${kv[2]}: ${formatVal(val)}`;
    }
    return line;
  });
  for (const [k, v] of remaining.entries()) {
    nextLines.push(`${k}: ${formatVal(v)}`);
  }
  return `---\n${nextLines.join('\n')}\n---\n${content.slice(m[0].length)}`;
}

type SandboxOp =
  | { op: 'setContent'; value: string }
  | { op: 'setFrontmatter'; patch: Record<string, string> };

interface SandboxInput {
  capabilities: PluginCapability[];
  content: string | null;
  title: string | null;
  filePath: string | null;
  frontmatter: Record<string, string> | null;
  now: { date: string; time: string; datetime: string; iso: string };
}

interface SandboxOutcome {
  ok: boolean;
  ops?: SandboxOp[];
  toasts?: string[];
  error?: string;
}

/**
 * Strict Content-Security-Policy enforced inside the opaque-origin plugin
 * sandbox iframe and inherited by its nested Blob Web Worker:
 * - No `'unsafe-eval'` (blocks `eval`, `new Function`, and `constructor.constructor` escapes)
 * - `connect-src 'none'` (blocks `fetch`, XHR, WebSocket, EventSource, sendBeacon)
 * - `default-src 'none'` (blocks images, frames, objects, forms, stylesheets, fonts)
 */
export const PLUGIN_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; font-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';";

function generateSandboxNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Host-side replay and strict capability validation of operations returned
 * from an untrusted sandbox execution. Even if untrusted code bypassed the
 * in-sandbox wrapper, host-side input filtering prevents unauthorized reads
 * and this replay prevents unauthorized writes or toasts.
 */
function replaySandboxOutcome(
  outcome: SandboxOutcome,
  capSet: Set<PluginCapability>,
  originalContent: string,
): { content: string; toasts: string[] } {
  if (!outcome || typeof outcome !== 'object') {
    throw new Error('Plugin sandbox returned an invalid response');
  }
  if (!outcome.ok) {
    throw new Error(outcome.error || 'Plugin script execution failed');
  }
  const requireCap = (cap: PluginCapability) => {
    if (!capSet.has(cap)) {
      throw new Error(`Capability denied: plugin requires "${cap}"`);
    }
  };
  let currentContent = originalContent;
  const rawOps = Array.isArray(outcome.ops) ? outcome.ops : [];
  if (rawOps.length > MAX_PLUGIN_OPS) {
    throw new Error(`Plugin exceeded maximum mutation count (${MAX_PLUGIN_OPS})`);
  }
  for (const item of rawOps) {
    if (!item || typeof item !== 'object') continue;
    if (item.op === 'setContent') {
      requireCap('doc:write');
      if (typeof item.value !== 'string') {
        throw new Error('solomd.setContent expects a string');
      }
      currentContent = item.value;
    } else if (item.op === 'setFrontmatter') {
      requireCap('frontmatter:write');
      if (!item.patch || typeof item.patch !== 'object') {
        throw new Error('solomd.setFrontmatter expects an object');
      }
      const normalized: Record<string, string> = {};
      for (const [k, v] of Object.entries(item.patch)) {
        if (/^[A-Za-z0-9_-]+$/.test(k)) {
          normalized[k] = String(v);
        }
      }
      currentContent = applyFrontmatterPatch(currentContent, normalized);
    }
  }
  const toasts: string[] = [];
  const rawToasts = Array.isArray(outcome.toasts) ? outcome.toasts : [];
  if (rawToasts.length > 0) {
    requireCap('ui:toast');
    for (const msg of rawToasts.slice(0, MAX_PLUGIN_TOASTS)) {
      if (typeof msg === 'string' && msg.trim()) {
        toasts.push(msg.trim().slice(0, MAX_PLUGIN_TOAST_LEN));
      }
    }
  }
  return { content: currentContent, toasts };
}

/**
 * Shared pure-JS sandbox runtime injected into the isolated Web Worker (or
 * opaque-origin iframe fallback when Worker creation fails in a non-IPC frame).
 * Contains zero references to host globals and never calls `eval`/`new Function`.
 */
function buildWorkerBootstrapSource(
  workerNonce: string,
  input: SandboxInput,
  userBlobUrl: string,
): string {
  return `"use strict";
(function () {
  var __post = self.postMessage.bind(self);
  var __importScripts = self.importScripts.bind(self);
  var __close = typeof self.close === "function" ? self.close.bind(self) : function () {};
  var __nonce = ${JSON.stringify(workerNonce)};
  var __input = ${JSON.stringify(input)};
  var __userUrl = ${JSON.stringify(userBlobUrl)};

  var capSet = new Set(Array.isArray(__input.capabilities) ? __input.capabilities : []);
  function requireCap(cap) {
    if (!capSet.has(cap)) {
      throw new Error('Capability denied: plugin requires "' + cap + '"');
    }
  }
  function parseFm(src) {
    var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
    if (!m) return {};
    var entries = Object.create(null);
    var lines = m[1].split(/\\r?\\n/);
    for (var i = 0; i < lines.length; i++) {
      var kv = /^\\s*([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/.exec(lines[i]);
      if (kv) entries[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
    return entries;
  }
  function applyFm(src, patch) {
    var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
    var fmt = function (v) { return /[:#\\n]/.test(v) ? JSON.stringify(v) : v; };
    var keys = Object.keys(patch);
    if (!m) {
      var lines = keys.map(function (k) { return k + ": " + fmt(String(patch[k])); });
      return "---\\n" + lines.join("\\n") + "\\n---\\n\\n" + src;
    }
    var existing = m[1].split(/\\r?\\n/);
    var remaining = new Map(keys.map(function (k) { return [k, String(patch[k])]; }));
    var next = existing.map(function (line) {
      var kv = /^(\\s*)([A-Za-z0-9_-]+)(\\s*:\\s*).*$/.exec(line);
      if (kv && remaining.has(kv[2])) {
        var val = remaining.get(kv[2]);
        remaining.delete(kv[2]);
        return kv[1] + kv[2] + ": " + fmt(val);
      }
      return line;
    });
    remaining.forEach(function (v, k) { next.push(k + ": " + fmt(v)); });
    return "---\\n" + next.join("\\n") + "\\n---\\n" + src.slice(m[0].length);
  }

  var currentContent = typeof __input.content === "string" ? __input.content : null;
  var currentFm = __input.frontmatter && typeof __input.frontmatter === "object"
    ? Object.assign({}, __input.frontmatter)
    : null;
  var ops = [];
  var toasts = [];

  var api = Object.freeze({
    getContent: function () {
      requireCap("doc:read");
      return currentContent === null ? "" : currentContent;
    },
    getTitle: function () {
      requireCap("doc:read");
      return __input.title || "Untitled";
    },
    getFilePath: function () {
      requireCap("doc:read");
      return __input.filePath || null;
    },
    getFrontmatter: function () {
      requireCap("frontmatter:read");
      if (currentContent !== null) return Object.assign({}, parseFm(currentContent));
      return currentFm ? Object.assign({}, currentFm) : {};
    },
    setContent: function (next) {
      requireCap("doc:write");
      if (typeof next !== "string") throw new Error("solomd.setContent expects a string");
      currentContent = next;
      ops.push({ op: "setContent", value: next });
    },
    setFrontmatter: function (patch) {
      requireCap("frontmatter:write");
      if (!patch || typeof patch !== "object") throw new Error("solomd.setFrontmatter expects an object");
      var normalized = {};
      var ks = Object.keys(patch);
      for (var i = 0; i < ks.length; i++) {
        var k = ks[i];
        if (/^[A-Za-z0-9_-]+$/.test(k)) normalized[k] = String(patch[k]);
      }
      if (currentContent !== null) currentContent = applyFm(currentContent, normalized);
      if (currentFm !== null) Object.assign(currentFm, normalized);
      ops.push({ op: "setFrontmatter", patch: normalized });
    },
    toast: function (msg) {
      requireCap("ui:toast");
      if (typeof msg === "string" && msg.trim()) toasts.push(msg.trim());
    },
    now: function () {
      return Object.assign({}, __input.now);
    },
  });

  var taken = false;
  Object.defineProperty(globalThis, "__solomd_take_api", {
    value: function () {
      if (taken) return undefined;
      taken = true;
      return api;
    },
    writable: false,
    configurable: false,
    enumerable: false,
  });

  // Defense-in-depth: strip ambient worker network/storage/messaging globals
  // before running user code (on top of opaque origin + connect-src 'none' + no unsafe-eval).
  var strip = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "caches", "indexedDB", "importScripts", "postMessage"];
  for (var i = 0; i < strip.length; i++) {
    try {
      Object.defineProperty(globalThis, strip[i], { value: undefined, writable: false, configurable: false });
    } catch (_) {
      try { globalThis[strip[i]] = undefined; } catch (_2) {}
    }
  }

  try {
    __importScripts(__userUrl);
    __post({ nonce: __nonce, ok: true, ops: ops, toasts: toasts });
  } catch (err) {
    __post({ nonce: __nonce, ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    __close();
  }
})();
`;
}

function buildSandboxIframeSrcdoc(nonce: string): string {
  // Static trusted bootstrap only — untrusted plugin script is NEVER interpolated into HTML.
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${PLUGIN_SANDBOX_CSP}">
</head>
<body>
<script>
"use strict";
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var handled = false;
  window.addEventListener("message", function (ev) {
    if (handled || ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || msg.type !== "solomd-sandbox-exec" || msg.nonce !== NONCE) return;
    handled = true;

    var userWrapped =
      '"use strict";\\n' +
      '(function(solomd, window, document, globalThis, self, fetch, XMLHttpRequest, WebSocket, localStorage, sessionStorage, indexedDB, process, require, importScripts, postMessage, caches, navigator) {\\n' +
      '"use strict";\\n' +
      String(msg.script || "") +
      '\\n})(__solomd_take_api());\\n';

    var userBlobUrl = "";
    var workerBlobUrl = "";
    var finished = false;
    var timer = null;
    var worker = null;

    function finish(payload) {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (worker) { try { worker.terminate(); } catch (_) {} }
      if (workerBlobUrl) { try { URL.revokeObjectURL(workerBlobUrl); } catch (_) {} }
      if (userBlobUrl) { try { URL.revokeObjectURL(userBlobUrl); } catch (_) {} }
      window.parent.postMessage(Object.assign({ type: "solomd-sandbox-result", nonce: NONCE }, payload), "*");
    }

    try {
      var workerNonce = String(msg.workerNonce || NONCE);
      userBlobUrl = URL.createObjectURL(new Blob([userWrapped], { type: "application/javascript" }));
      var workerSrc = String(msg.workerBootstrapPrefix || "")
        .replace("__SOLOMD_USER_BLOB_URL__", JSON.stringify(userBlobUrl));
      workerBlobUrl = URL.createObjectURL(new Blob([workerSrc], { type: "application/javascript" }));
      worker = new Worker(workerBlobUrl);
      var timeoutMs = Number(msg.timeoutMs) || 3000;
      timer = setTimeout(function () {
        finish({ ok: false, error: "Plugin script timed out after " + timeoutMs + "ms" });
      }, timeoutMs);
      worker.onmessage = function (we) {
        var wd = we && we.data;
        if (!wd || wd.nonce !== workerNonce) return;
        finish({ ok: !!wd.ok, ops: wd.ops, toasts: wd.toasts, error: wd.error });
      };
      worker.onerror = function (we) {
        finish({ ok: false, error: String((we && we.message) || "Plugin worker error") });
      };
    } catch (workerErr) {
      // Fail closed if ANY host/Tauri IPC bridge is present in this frame.
      var hasIpcBridge =
        typeof window.__TAURI_INTERNALS__ !== "undefined" ||
        typeof window.__TAURI__ !== "undefined" ||
        !!(window.chrome && window.chrome.webview) ||
        !!(window.webkit && window.webkit.messageHandlers);
      if (hasIpcBridge) {
        finish({ ok: false, error: "Plugin sandbox isolation failed: " + String(workerErr && workerErr.message ? workerErr.message : workerErr) });
        return;
      }
      // Older WKWebView fallback: execute via external blob <script> inside this
      // opaque-origin, connect-src 'none', non-IPC, no-unsafe-eval iframe.
      try {
        var input = msg.input || {};
        var capSet = new Set(Array.isArray(input.capabilities) ? input.capabilities : []);
        var requireCap = function (cap) {
          if (!capSet.has(cap)) throw new Error('Capability denied: plugin requires "' + cap + '"');
        };
        var parseFm = function (src) {
          var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
          if (!m) return {};
          var entries = Object.create(null);
          var lines = m[1].split(/\\r?\\n/);
          for (var i = 0; i < lines.length; i++) {
            var kv = /^\\s*([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/.exec(lines[i]);
            if (kv) entries[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
          }
          return entries;
        };
        var applyFm = function (src, patch) {
          var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
          var fmt = function (v) { return /[:#\\n]/.test(v) ? JSON.stringify(v) : v; };
          var keys = Object.keys(patch);
          if (!m) {
            return "---\\n" + keys.map(function (k) { return k + ": " + fmt(String(patch[k])); }).join("\\n") + "\\n---\\n\\n" + src;
          }
          var existing = m[1].split(/\\r?\\n/);
          var remaining = new Map(keys.map(function (k) { return [k, String(patch[k])]; }));
          var next = existing.map(function (line) {
            var kv = /^(\\s*)([A-Za-z0-9_-]+)(\\s*:\\s*).*$/.exec(line);
            if (kv && remaining.has(kv[2])) {
              var val = remaining.get(kv[2]);
              remaining.delete(kv[2]);
              return kv[1] + kv[2] + ": " + fmt(val);
            }
            return line;
          });
          remaining.forEach(function (v, k) { next.push(k + ": " + fmt(v)); });
          return "---\\n" + next.join("\\n") + "\\n---\\n" + src.slice(m[0].length);
        };
        var cur = typeof input.content === "string" ? input.content : null;
        var curFm = input.frontmatter && typeof input.frontmatter === "object" ? Object.assign({}, input.frontmatter) : null;
        var ops = [];
        var toasts = [];
        var api = Object.freeze({
          getContent: function () { requireCap("doc:read"); return cur === null ? "" : cur; },
          getTitle: function () { requireCap("doc:read"); return input.title || "Untitled"; },
          getFilePath: function () { requireCap("doc:read"); return input.filePath || null; },
          getFrontmatter: function () { requireCap("frontmatter:read"); return cur !== null ? Object.assign({}, parseFm(cur)) : (curFm ? Object.assign({}, curFm) : {}); },
          setContent: function (next) { requireCap("doc:write"); if (typeof next !== "string") throw new Error("solomd.setContent expects a string"); cur = next; ops.push({ op: "setContent", value: next }); },
          setFrontmatter: function (patch) {
            requireCap("frontmatter:write");
            if (!patch || typeof patch !== "object") throw new Error("solomd.setFrontmatter expects an object");
            var norm = {};
            Object.keys(patch).forEach(function (k) { if (/^[A-Za-z0-9_-]+$/.test(k)) norm[k] = String(patch[k]); });
            if (cur !== null) cur = applyFm(cur, norm);
            if (curFm !== null) Object.assign(curFm, norm);
            ops.push({ op: "setFrontmatter", patch: norm });
          },
          toast: function (m) { requireCap("ui:toast"); if (typeof m === "string" && m.trim()) toasts.push(m.trim()); },
          now: function () { return Object.assign({}, input.now); },
        });
        var taken = false;
        Object.defineProperty(window, "__solomd_take_api", {
          value: function () { if (taken) return undefined; taken = true; return api; },
          writable: false, configurable: false, enumerable: false,
        });
        var caughtErr = null;
        window.addEventListener("error", function (errEv) {
          caughtErr = String((errEv && errEv.message) || "Plugin script error");
        });
        var sc = document.createElement("script");
        sc.src = userBlobUrl;
        sc.onload = function () {
          if (caughtErr) finish({ ok: false, error: caughtErr });
          else finish({ ok: true, ops: ops, toasts: toasts });
        };
        sc.onerror = function () {
          finish({ ok: false, error: caughtErr || "Plugin script load failed" });
        };
        document.body.appendChild(sc);
      } catch (fbErr) {
        finish({ ok: false, error: String(fbErr && fbErr.message ? fbErr.message : fbErr) });
      }
    }
  });
  window.parent.postMessage({ type: "solomd-sandbox-ready", nonce: NONCE }, "*");
})();
</script>
</body>
</html>`;
}

async function executeInBrowserSandbox(
  script: string,
  input: SandboxInput,
  timeoutMs: number,
): Promise<SandboxOutcome> {
  const nonce = generateSandboxNonce();
  const workerNonce = generateSandboxNonce();
  // Build worker bootstrap source with a placeholder for the iframe-created blob URL
  const workerBootstrapPrefix = buildWorkerBootstrapSource(
    workerNonce,
    input,
    '__PLACEHOLDER__',
  ).replace(JSON.stringify('__PLACEHOLDER__'), '__SOLOMD_USER_BLOB_URL__');

  return new Promise<SandboxOutcome>((resolve, reject) => {
    const iframe = document.createElement('iframe');
    // Opaque origin: allow-scripts ONLY (explicitly NO allow-same-origin)
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.referrerPolicy = 'no-referrer';
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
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

    const done = (outcome: SandboxOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onMessage = (event: MessageEvent) => {
      // Strictly verify the message came from our opaque-origin sandbox iframe
      if (event.source !== iframe.contentWindow) return;
      if (event.origin !== 'null') return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.nonce !== nonce) return;

      if (data.type === 'solomd-sandbox-ready') {
        iframe.contentWindow?.postMessage(
          {
            type: 'solomd-sandbox-exec',
            nonce,
            workerNonce,
            script,
            input,
            workerBootstrapPrefix,
            timeoutMs,
          },
          '*',
        );
        return;
      }
      if (data.type === 'solomd-sandbox-result') {
        done({
          ok: Boolean(data.ok),
          ops: Array.isArray(data.ops) ? data.ops : undefined,
          toasts: Array.isArray(data.toasts) ? data.toasts : undefined,
          error: typeof data.error === 'string' ? data.error : undefined,
        });
      }
    };

    window.addEventListener('message', onMessage);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Plugin script timed out after ${timeoutMs}ms`));
    }, timeoutMs + 1000);

    iframe.srcdoc = buildSandboxIframeSrcdoc(nonce);
    (document.body || document.documentElement).appendChild(iframe);
  });
}

async function executeInNodeVmSandbox(
  script: string,
  input: SandboxInput,
  timeoutMs: number,
): Promise<SandboxOutcome> {
  const vmSpec = 'node:' + 'vm';
  const vm = (await import(/* @vite-ignore */ vmSpec)) as {
    createContext: (
      sandbox: Record<string, unknown>,
      options?: { codeGeneration?: { strings?: boolean; wasm?: boolean } },
    ) => unknown;
    runInContext: (code: string, ctx: unknown, options?: { timeout?: number }) => unknown;
  };

  // Zero host-realm objects or functions cross into the vm context: input is
  // passed as a JSON primitive string and output is returned as a JSON string.
  // Combined with `codeGeneration: { strings: false, wasm: false }`, every
  // constructor chain (`({}).constructor.constructor`, `solomd.getContent.constructor`,
  // `(async()=>{}).constructor`, `eval`, `Function`) stays inside the locked vm realm.
  const ctx = vm.createContext(
    {
      __solomd_input_json: JSON.stringify(input),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );

  const runnerCode = `"use strict";
(function () {
  var __input = JSON.parse(__solomd_input_json);
  var capSet = new Set(Array.isArray(__input.capabilities) ? __input.capabilities : []);
  function requireCap(cap) {
    if (!capSet.has(cap)) {
      throw new Error('Capability denied: plugin requires "' + cap + '"');
    }
  }
  function parseFm(src) {
    var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
    if (!m) return {};
    var entries = Object.create(null);
    var lines = m[1].split(/\\r?\\n/);
    for (var i = 0; i < lines.length; i++) {
      var kv = /^\\s*([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/.exec(lines[i]);
      if (kv) entries[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
    return entries;
  }
  function applyFm(src, patch) {
    var m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?/.exec(src);
    var fmt = function (v) { return /[:#\\n]/.test(v) ? JSON.stringify(v) : v; };
    var keys = Object.keys(patch);
    if (!m) {
      var lines = keys.map(function (k) { return k + ": " + fmt(String(patch[k])); });
      return "---\\n" + lines.join("\\n") + "\\n---\\n\\n" + src;
    }
    var existing = m[1].split(/\\r?\\n/);
    var remaining = new Map(keys.map(function (k) { return [k, String(patch[k])]; }));
    var next = existing.map(function (line) {
      var kv = /^(\\s*)([A-Za-z0-9_-]+)(\\s*:\\s*).*$/.exec(line);
      if (kv && remaining.has(kv[2])) {
        var val = remaining.get(kv[2]);
        remaining.delete(kv[2]);
        return kv[1] + kv[2] + ": " + fmt(val);
      }
      return line;
    });
    remaining.forEach(function (v, k) { next.push(k + ": " + fmt(v)); });
    return "---\\n" + next.join("\\n") + "\\n---\\n" + src.slice(m[0].length);
  }

  var currentContent = typeof __input.content === "string" ? __input.content : null;
  var currentFm = __input.frontmatter && typeof __input.frontmatter === "object"
    ? Object.assign({}, __input.frontmatter)
    : null;
  var ops = [];
  var toasts = [];

  var api = Object.freeze(Object.assign(Object.create(null), {
    getContent: function () {
      requireCap("doc:read");
      return currentContent === null ? "" : currentContent;
    },
    getTitle: function () {
      requireCap("doc:read");
      return __input.title || "Untitled";
    },
    getFilePath: function () {
      requireCap("doc:read");
      return __input.filePath || null;
    },
    getFrontmatter: function () {
      requireCap("frontmatter:read");
      if (currentContent !== null) return Object.assign({}, parseFm(currentContent));
      return currentFm ? Object.assign({}, currentFm) : {};
    },
    setContent: function (next) {
      requireCap("doc:write");
      if (typeof next !== "string") throw new Error("solomd.setContent expects a string");
      currentContent = next;
      ops.push({ op: "setContent", value: next });
    },
    setFrontmatter: function (patch) {
      requireCap("frontmatter:write");
      if (!patch || typeof patch !== "object") throw new Error("solomd.setFrontmatter expects an object");
      var normalized = {};
      var ks = Object.keys(patch);
      for (var i = 0; i < ks.length; i++) {
        var k = ks[i];
        if (/^[A-Za-z0-9_-]+$/.test(k)) normalized[k] = String(patch[k]);
      }
      if (currentContent !== null) currentContent = applyFm(currentContent, normalized);
      if (currentFm !== null) Object.assign(currentFm, normalized);
      ops.push({ op: "setFrontmatter", patch: normalized });
    },
    toast: function (msg) {
      requireCap("ui:toast");
      if (typeof msg === "string" && msg.trim()) toasts.push(msg.trim());
    },
    now: function () {
      return Object.assign({}, __input.now);
    },
  }));

  (function(solomd, window, document, globalThis, self, fetch, XMLHttpRequest, WebSocket, localStorage, sessionStorage, indexedDB, process, require) {
"use strict";
${script}
  })(api);

  return JSON.stringify({ ok: true, ops: ops, toasts: toasts });
})();`;

  try {
    const raw = vm.runInContext(runnerCode, ctx, { timeout: timeoutMs });
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Plugin sandbox returned non-string result' };
    }
    return JSON.parse(raw) as SandboxOutcome;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * #173 (v5.3) — Capability-scoped isolated plugin script runner.
 *
 * Security model (CWE-693 / CWE-94 fix):
 * 1. Never runs plugin code in the privileged main WebView realm or via `new Function`.
 * 2. In WebView/browser: runs inside an opaque-origin `<iframe sandbox="allow-scripts">`
 *    hosting a Dedicated Web Worker under a strict `connect-src 'none'` / no-`unsafe-eval`
 *    CSP, with zero access to Tauri IPC (`__TAURI_INTERNALS__`), DOM, storage, or network.
 * 3. Host-side least-privilege input filtering & output replay enforce declared
 *    `PluginCapability` scopes even if untrusted code tampers with its own sandbox realm.
 */
export async function runSandboxedPluginScript(
  script: string,
  capabilities: PluginCapability[],
  content: string,
  meta: { title?: string; filePath?: string | null } = {},
  now: Date = new Date(),
  timeoutMs: number = PLUGIN_SCRIPT_TIMEOUT_MS,
): Promise<{ content: string; toasts: string[] }> {
  const capSet = new Set<PluginCapability>(capabilities);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;

  const canDocRead = capSet.has('doc:read');
  const canFmRead = capSet.has('frontmatter:read');
  const input: SandboxInput = {
    capabilities: Array.from(capSet),
    content: canDocRead ? content : null,
    title: canDocRead ? (meta.title || 'Untitled') : null,
    filePath: canDocRead ? (meta.filePath ?? null) : null,
    frontmatter: canFmRead ? { ...parseSimpleFrontmatter(content).entries } : null,
    now: {
      date: dateStr,
      time: timeStr,
      datetime: `${dateStr} ${timeStr}`,
      iso: now.toISOString(),
    },
  };

  let outcome: SandboxOutcome;
  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    outcome = await executeInBrowserSandbox(script, input, timeoutMs);
  } else if (
    typeof process !== 'undefined' &&
    Boolean((process as { versions?: { node?: string } }).versions?.node)
  ) {
    outcome = await executeInNodeVmSandbox(script, input, timeoutMs);
  } else {
    throw new Error('Isolated plugin sandbox runtime is unavailable');
  }

  return replaySandboxOutcome(outcome, capSet, content);
}

export async function runUserTransform(
  transform: UserPluginTransform,
  content: string,
  meta: {
    title?: string;
    filePath?: string | null;
    capabilities?: PluginCapability[];
    plugin?: UserPluginManifest;
  } = {},
): Promise<{ content: string; message: string }> {
  if (meta.plugin && isPluginPendingTrust(meta.plugin)) {
    throw new Error(
      `Untrusted workspace plugin "${meta.plugin.name}": explicit user approval required in Settings`,
    );
  }
  if (transform.kind === 'script') {
    if (!transform.script?.trim()) {
      throw new Error('Script body is missing in plugin configuration');
    }
    const caps = meta.capabilities ?? ['doc:read', 'doc:write', 'ui:toast'];
    const result = await runSandboxedPluginScript(transform.script, caps, content, meta);
    return {
      content: result.content,
      message: result.toasts[result.toasts.length - 1] || `Ran script "${transform.title}"`,
    };
  }
  if (transform.kind === 'webhook') {
    if (meta.capabilities && !meta.capabilities.includes('net:fetch')) {
      throw new Error('Capability denied: webhook requires "net:fetch"');
    }
    if (!transform.webhookUrl) {
      throw new Error('Webhook URL is missing in plugin configuration');
    }
    const resp = await fetch(transform.webhookUrl, {
      method: transform.method || 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(transform.headers || {}),
      },
      body: JSON.stringify({
        title: meta.title || 'Untitled',
        filePath: meta.filePath || null,
        content,
        timestamp: new Date().toISOString(),
      }),
    });
    if (!resp.ok) {
      throw new Error(`Webhook HTTP ${resp.status}`);
    }
    return {
      content,
      message: `Published to ${transform.webhookUrl} (HTTP ${resp.status})`,
    };
  }
  const next = applyUserTransformSync(transform, content, meta);
  return {
    content: next,
    message: `Applied "${transform.title}"`,
  };
}

/**
 * Pure merge helper for workspace-discovered `.solomd/plugins/*.json` manifests.
 *
 * Security invariants:
 * - Workspace plugins with `script`, `webhook`, or `net:fetch` NEVER auto-enable:
 *   they are imported with `enabled: false`, `source: 'workspace'`, `trustRequired: true`.
 * - If a previously trusted workspace plugin's manifest changes on disk (hash mismatch),
 *   trust is automatically revoked and the plugin is disabled until re-approved.
 * - A workspace manifest can NEVER silently overwrite an existing locally installed
 *   plugin of the same `id` with different content.
 */
export function mergeWorkspacePluginManifests(
  current: UserPluginManifest[],
  discovered: UserPluginManifest[],
): { merged: UserPluginManifest[]; changed: boolean } {
  const byId = new Map<string, UserPluginManifest>(current.map((p) => [p.id, p]));
  let changed = false;

  for (const raw of discovered) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
    // Strip any attacker-supplied trust metadata from disk JSON
    const parsed: UserPluginManifest = {
      id: raw.id,
      name: raw.name,
      version: raw.version,
      description: raw.description,
      enabled: raw.enabled,
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : undefined,
      slashCommands: Array.isArray(raw.slashCommands) ? raw.slashCommands : undefined,
      transforms: Array.isArray(raw.transforms) ? raw.transforms : undefined,
    };
    const prev = byId.get(parsed.id);
    const incomingHash = computePluginTrustHash(parsed);
    const needsTrust = pluginRequiresTrust(parsed);

    if (prev) {
      const prevHash = prev.trustedHash || computePluginTrustHash(prev);
      const isSameContent = prevHash === incomingHash;
      if (isSameContent) {
        // Exact match with already-installed / already-approved manifest — keep user's state.
        continue;
      }
      if (prev.source !== 'workspace') {
        // Never allow an untrusted workspace repo to hijack a locally installed plugin ID.
        continue;
      }
      if (needsTrust) {
        // Workspace plugin content changed on disk -> revoke prior trust and force disabled.
        byId.set(parsed.id, {
          ...parsed,
          source: 'workspace',
          enabled: false,
          trustRequired: true,
          trustedHash: undefined,
        });
        changed = true;
      } else {
        byId.set(parsed.id, {
          ...parsed,
          source: 'workspace',
          enabled: prev.enabled,
          trustRequired: false,
          trustedHash: undefined,
        });
        changed = true;
      }
    } else if (needsTrust) {
      // New workspace plugin containing script/webhook/net:fetch -> disabled until explicitly trusted.
      byId.set(parsed.id, {
        ...parsed,
        source: 'workspace',
        enabled: false,
        trustRequired: true,
        trustedHash: undefined,
      });
      changed = true;
    } else {
      byId.set(parsed.id, {
        ...parsed,
        source: 'workspace',
        enabled: parsed.enabled !== false,
        trustRequired: false,
      });
      changed = true;
    }
  }

  return { merged: Array.from(byId.values()), changed };
}

/**
 * Load `.solomd/plugins/*.json` from the active workspace directory and merge
 * any discovered manifests into the user plugins store.
 */
export async function syncWorkspacePlugins(workspaceDir: string): Promise<UserPluginManifest[]> {
  if (!workspaceDir) return getUserPlugins();
  const sep = workspaceDir.includes('\\') ? '\\' : '/';
  const pluginsDir = `${workspaceDir.replace(/[\\/]+$/, '')}${sep}.solomd${sep}plugins`;
  try {
    const exists = await invoke<boolean>('fs_dir_exists', { path: pluginsDir });
    if (!exists) return getUserPlugins();
    const entries = await invoke<Array<{ name: string; path: string; is_dir: boolean }>>(
      'list_dir',
      { path: pluginsDir, showHidden: true },
    );
    const discovered: UserPluginManifest[] = [];
    for (const entry of entries) {
      if (entry.is_dir || !entry.name.endsWith('.json')) continue;
      try {
        const res = await invoke<{ content: string }>('read_file', { path: entry.path });
        const parsed = JSON.parse(res.content) as UserPluginManifest;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.name === 'string') {
          discovered.push(parsed);
        }
      } catch {
        /* skip malformed json */
      }
    }
    const { merged, changed } = mergeWorkspacePluginManifests(getUserPlugins(), discovered);
    if (changed) saveUserPlugins(merged);
    return merged;
  } catch {
    return getUserPlugins();
  }
}

export async function writePluginToWorkspace(
  workspaceDir: string,
  plugin: UserPluginManifest,
): Promise<string> {
  const sep = workspaceDir.includes('\\') ? '\\' : '/';
  const base = workspaceDir.replace(/[\\/]+$/, '');
  const solomdDir = `${base}${sep}.solomd`;
  const pluginsDir = `${solomdDir}${sep}plugins`;
  try {
    await invoke('fs_create_dir', { path: solomdDir });
  } catch {}
  try {
    await invoke('fs_create_dir', { path: pluginsDir });
  } catch {}
  const safeId = plugin.id.replace(/[^a-zA-Z0-9_-]/g, '-');
  const filePath = `${pluginsDir}${sep}${safeId}.json`;
  await invoke('write_file', {
    path: filePath,
    content: JSON.stringify(plugin, null, 2) + '\n',
    encoding: 'UTF-8',
    hadBom: false,
  });
  return filePath;
}
