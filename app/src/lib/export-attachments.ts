/**
 * Local linked-attachment embedding for standalone HTML and PDF exports.
 */

import { invoke } from '@tauri-apps/api/core';
import { normalizePath, resolveImageFallbackPaths, resolveImagePath, type BinaryReader } from './image-resolve';

export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const INLINE_DATA_URI_THRESHOLD_BYTES = 1 * 1024 * 1024;
export const MAX_PDF_ATTACHMENT_COUNT = 512;
export const PDF_ATTACHMENT_SENTINEL_PREFIX = 'https://solomd-attachment.invalid/';

export interface PdfAttachmentSpec { index: number; name: string; path: string; mime: string; fallbackUrl: string }
export interface SkippedAttachment { href: string; path: string; reason: 'missing' | 'too-large' | 'budget-exceeded' | 'unreadable' }
export interface InlineAttachmentsOptions { readBytes?: BinaryReader; maxFileBytes?: number; maxTotalBytes?: number; inlineThresholdBytes?: number; workspaceFolderOverride?: string | null }
export interface InlineAttachmentsResult { html: string; embeddedCount: number; totalBytes: number; skipped: SkippedAttachment[]; storeScriptHtml: string }
export interface PreparePdfAttachmentsOptions { filesExist?: (paths: string[]) => Promise<boolean[]>; workspaceFolderOverride?: string | null }
export interface PreparePdfAttachmentsResult { html: string; attachments: PdfAttachmentSpec[] }

export const ATTACHMENT_LINK_CSS = `
  a.solomd-embedded-attachment { display: inline; text-decoration: none; border-bottom: 1px dashed var(--link, #0b5cad); padding-inline: 2px; border-radius: 3px; cursor: pointer; }
  a.solomd-embedded-attachment:hover { background: color-mix(in srgb, var(--link, #0b5cad) 10%, transparent); border-bottom-style: solid; }
  a.solomd-embedded-attachment::after { content: " \\2193"; font-size: 0.85em; opacity: 0.72; margin-inline-start: 2px; }
  @media print { a.solomd-embedded-attachment::after { content: none; } }`;

export const ATTACHMENT_DOWNLOAD_SCRIPT = `<script>
(function(){var sc=null;function gs(){if(sc!==null)return sc;var e=document.getElementById('solomd-attachments-data');try{sc=e?(JSON.parse(e.textContent||'{}')||{}):{};}catch(_){sc={};}return sc;}
function triggerBlobDownload(b64,mt,fn){var bin=atob(b64),arr=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);var u=URL.createObjectURL(new Blob([arr],{type:mt||'application/octet-stream'})),a=document.createElement('a');a.href=u;a.download=fn||'attachment';a.style.display='none';document.body.appendChild(a);a.click();document.body.removeChild(a);setTimeout(function(){try{URL.revokeObjectURL(u);}catch(_){}},60000);}
document.addEventListener('click',function(e){var l=e.target&&e.target.closest?e.target.closest('a[data-solomd-attachment]'):null;if(!l)return;var m=l.getAttribute('data-solomd-attachment')||'',fn=l.getAttribute('data-solomd-filename')||l.getAttribute('download')||'attachment',mt=l.getAttribute('data-solomd-mime')||'application/octet-stream',b64='',ok=false;
if(m==='inline'){var h=l.getAttribute('href')||'',c=h.indexOf(',');if(h.indexOf('data:')===0&&c>0){b64=h.slice(c+1);ok=true;}}else{var it=gs()[m];if(it&&typeof it.b64==='string'){b64=it.b64;if(it.mime)mt=it.mime;if(it.name)fn=it.name;ok=true;}}
if(!ok)return;try{e.preventDefault();e.stopPropagation();triggerBlobDownload(b64,mt,fn);}catch(_){}});})();
</script>`;

const ANY_URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;
const ALLOWED_LOCAL_SCHEMES = new Set(['file', 'saf']);
const MARKDOWN_NOTE_EXT_RE = /\.(?:md|markdown)$/i;
const ACTIVE_WEB_MIMES = new Set(['text/html', 'image/svg+xml', 'application/xml', 'text/xml', 'text/javascript']);
const HTML_ANCHOR_TOKEN_RE =
  /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<a\b([^>]*?)>/gi;

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip',
  tar: 'application/x-tar', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation', rtf: 'application/rtf', epub: 'application/epub+zip',
  csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', log: 'text/plain',
  json: 'application/json', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
  toml: 'text/plain', ini: 'text/plain', html: 'text/html', htm: 'text/html', css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', ts: 'text/typescript', py: 'text/x-python',
  sh: 'application/x-sh', sql: 'application/sql', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

const isDisallowedUriScheme = (v: string) => {
  const m = ANY_URI_SCHEME_RE.exec(v);
  return m !== null && !ALLOWED_LOCAL_SCHEMES.has(m[1].toLowerCase());
};
const dedupePathKey = (p: string) => (/^[a-zA-Z]:\//.test(p) ? p.toLowerCase() : p);
const decodeHtmlAttr = (v: string) =>
  v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const encodeHtmlAttr = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '>');
const stripQueryAndHash = (raw: string) => raw.split('#')[0].split('?')[0];
const decodeUriOnce = (v: string) => {
  try { return decodeURIComponent(v); } catch { try { return decodeURI(v); } catch { return v; } }
};

export function attachmentMimeForPath(filePath: string, stripUrlSuffix = true): string {
  const cleaned = stripUrlSuffix ? stripQueryAndHash(filePath) : filePath;
  const base = cleaned.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? (MIME_BY_EXT[base.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream') : 'application/octet-stream';
}

export function attachmentDownloadName(filePath: string, stripUrlSuffix = true): string {
  const cleaned = stripUrlSuffix ? stripQueryAndHash(filePath) : filePath;
  const rawBase = cleaned.replace(/\\/g, '/').split('/').pop() ?? '';
  // eslint-disable-next-line no-control-regex
  return rawBase.replace(/[\x00-\x1f/\\<>:"|?*]+/g, '_').trim() || 'attachment';
}

export function isLocalAttachmentHref(rawHref: string): boolean {
  const decoded = decodeHtmlAttr(rawHref).trim();
  if (!decoded || decoded.startsWith('#') || decoded.startsWith('//') || isDisallowedUriScheme(decoded)) {
    return false;
  }
  const pathPart = decodeUriOnce(stripQueryAndHash(decoded)).trim();
  return Boolean(pathPart) && !pathPart.endsWith('/') && !pathPart.endsWith('\\') && !MARKDOWN_NOTE_EXT_RE.test(pathPart);
}

function readWorkspaceField(field: 'currentFolder' | 'safTreeUri'): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const parsed = JSON.parse(localStorage.getItem('solomd.workspace.v1') || 'null') as Record<string, unknown> | null;
    return typeof parsed?.[field] === 'string' && parsed[field] ? (parsed[field] as string) : null;
  } catch { return null; }
}

function parentDirOfPath(filePath?: string): string | null {
  if (!filePath) return null;
  const norm = normalizePath(filePath);
  if (!norm) return null;
  if (norm.startsWith('saf:')) {
    const rest = norm.slice(4), colon = rest.indexOf(':');
    const vol = colon >= 0 ? `saf:${rest.slice(0, colon + 1)}` : 'saf:';
    const rel = colon >= 0 ? rest.slice(colon + 1) : rest;
    const slash = rel.lastIndexOf('/');
    return slash > 0 ? `${vol}${rel.slice(0, slash)}` : vol;
  }
  const slash = norm.lastIndexOf('/');
  if (slash < 0) return null;
  if (slash === 0) return '/';
  return /^[a-zA-Z]:$/.test(norm.slice(0, slash)) ? `${norm.slice(0, slash)}/` : norm.slice(0, slash);
}

export function isPathInsideRoot(candidate: string, root: string | null): boolean {
  if (!candidate || !root) return false;
  const normCand = normalizePath(candidate), normRoot = normalizePath(root);
  if (!normCand || !normRoot) return false;
  const fold = /^[a-zA-Z]:\//.test(normRoot) || normRoot.startsWith('saf:');
  const c = fold ? normCand.toLowerCase() : normCand, r = fold ? normRoot.toLowerCase() : normRoot;
  return c === r || (r.endsWith('/') || r.endsWith(':') ? c.startsWith(r) : c.startsWith(`${r}/`));
}

export function resolveAttachmentAllowedRoot(filePath?: string, workspaceFolderOverride?: string | null): string | null {
  const wsRaw = workspaceFolderOverride !== undefined ? workspaceFolderOverride : readWorkspaceField('currentFolder');
  const wsRoot = wsRaw ? normalizePath(wsRaw) : null;
  const noteDir = parentDirOfPath(filePath);
  return wsRoot && (!noteDir || isPathInsideRoot(noteDir, wsRoot)) ? wsRoot : noteDir;
}

export function resolveAttachmentCandidatePaths(
  rawHref: string, imageRoot: string | null, filePath?: string, workspaceFolderOverride?: string | null,
): string[] {
  if (!isLocalAttachmentHref(rawHref)) return [];
  const allowedRoot = resolveAttachmentAllowedRoot(filePath, workspaceFolderOverride);
  if (!allowedRoot) return [];
  const stripped = stripQueryAndHash(decodeHtmlAttr(rawHref).trim());
  const primary = stripped ? resolveImagePath(stripped, imageRoot, filePath) : '';
  if (!primary || isDisallowedUriScheme(primary)) return [];
  const candidates: string[] = [], seen = new Set<string>();
  const add = (p: string) => {
    const norm = normalizePath(p);
    if (!norm || !(norm.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(norm) || norm.startsWith('saf:')) || !isPathInsideRoot(norm, allowedRoot)) return;
    const key = dedupePathKey(norm);
    if (!seen.has(key)) { seen.add(key); candidates.push(norm); }
  };
  add(primary);
  for (const fb of resolveImageFallbackPaths(stripped, imageRoot, filePath, workspaceFolderOverride)) add(fb);
  return candidates;
}

export function toFileUrl(resolvedPath: string): string {
  const norm = resolvedPath.replace(/\\/g, '/');
  const enc = (s: string) => s.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  if (/^[a-zA-Z]:\//.test(norm)) return `file:///${norm.slice(0, 2)}/${enc(norm.slice(3))}`;
  return norm.startsWith('/') ? `file:///${enc(norm.slice(1))}` : `file://${enc(norm)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

type BoundedReadOutcome = { status: 'ok'; bytes: Uint8Array } | { status: 'size-limit' } | { status: 'missing' };

function createBoundedTauriReader(getLimitBytes: () => number, allowedRoot: string | null): (path: string) => Promise<BoundedReadOutcome> {
  return async (path: string): Promise<BoundedReadOutcome> => {
    const limit = Math.max(0, getLimitBytes());
    if (path.startsWith('saf:')) {
      const treeUri = readWorkspaceField('safTreeUri');
      if (!treeUri) return { status: 'missing' };
      try {
        const b64 = await invoke<string>('saf_read_base64', { treeUri, docId: path.slice(4) });
        if (typeof b64 !== 'string') return { status: 'missing' };
        return Math.ceil((b64.length * 3) / 4) > limit ? { status: 'size-limit' } : { status: 'ok', bytes: base64ToBytes(b64) };
      } catch { return { status: 'missing' }; }
    }
    try {
      const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('read_binary_file_raw', {
        path, maxBytes: limit, allowedRoot: allowedRoot && !allowedRoot.startsWith('saf:') ? allowedRoot : null,
      });
      if (raw instanceof Uint8Array) return { status: 'ok', bytes: raw };
      if (raw instanceof ArrayBuffer || Array.isArray(raw)) return { status: 'ok', bytes: new Uint8Array(raw) };
      return { status: 'missing' };
    } catch (err) {
      return String(err).includes('file exceeds size limit') ? { status: 'size-limit' } : { status: 'missing' };
    }
  };
}

const defaultFilesExist = (paths: string[]): Promise<boolean[]> =>
  paths.length ? invoke<boolean[]>('fs_files_exist', { paths }).catch(() => paths.map(() => false)) : Promise.resolve([]);

const formatByteSize = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;

const escapeJsonForScriptTag = (json: string) =>
  json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function shouldSkipAnchorTag(attrs: string): boolean {
  if (/(?:^|\s)data-(?:solomd-attachment|no-jump)\s*=/i.test(attrs)) return true;
  const cm = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const cls = (cm?.[1] ?? cm?.[2] ?? '').toLowerCase();
  return /\bmd-(?:toc__link|wikilink)\b/.test(cls);
}

function mergeAnchorAttributes(
  attrs: string,
  newHref: string,
  extraAttrs: Record<string, string>,
  extraClass?: string,
  stripTarget = false,
): string {
  const safeHref = `href="${encodeHtmlAttr(newHref)}"`;
  let out = attrs.replace(/(^|\s)href\s*=\s*(["'])([^"']*)\2/i, (_m, lead: string) => `${lead}${safeHref}`);
  if (stripTarget) {
    out = out.replace(/(^|\s)target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  }
  if (extraClass) {
    if (/(^|\s)class\s*=\s*(["'])([^"']*)\2/i.test(out)) {
      out = out.replace(/(^|\s)class\s*=\s*(["'])([^"']*)\2/i, (_m, lead: string, q: string, existing: string) => {
        const classes = existing.split(/\s+/).filter(Boolean);
        if (!classes.includes(extraClass)) classes.push(extraClass);
        return `${lead}class=${q}${classes.join(' ')}${q}`;
      });
    } else {
      out += ` class="${encodeHtmlAttr(extraClass)}"`;
    }
  }
  for (const [k, v] of Object.entries(extraAttrs)) {
    const attrRe = new RegExp(`(^|\\s)${k}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i');
    const rep = `${k}="${encodeHtmlAttr(v)}"`;
    out = attrRe.test(out) ? out.replace(attrRe, (_m, lead: string) => `${lead}${rep}`) : `${out} ${rep}`;
  }
  return out;
}

export async function inlineLocalAttachmentsInHtml(
  rawHtml: string, imageRoot: string | null, filePath?: string, options?: InlineAttachmentsOptions,
): Promise<InlineAttachmentsResult> {
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES;
  const inlineThresholdBytes = options?.inlineThresholdBytes ?? INLINE_DATA_URI_THRESHOLD_BYTES;
  const allowedRoot = resolveAttachmentAllowedRoot(filePath, options?.workspaceFolderOverride);
  let totalBytes = 0;
  const readAttempt: (path: string) => Promise<BoundedReadOutcome> = options?.readBytes
    ? async (p) => { const bytes = await options.readBytes!(p); return bytes === null ? { status: 'missing' } : { status: 'ok', bytes }; }
    : createBoundedTauriReader(() => Math.min(maxFileBytes, Math.max(0, maxTotalBytes - totalBytes)), allowedRoot);

  const matches = [...rawHtml.matchAll(HTML_ANCHOR_TOKEN_RE)].filter((m) => m[1] !== undefined);
  if (!matches.length) return { html: rawHtml, embeddedCount: 0, totalBytes: 0, skipped: [], storeScriptHtml: '' };

  interface Rec { id: string; path: string; name: string; mime: string; bytes: Uint8Array; refCount: number }
  const byPath = new Map<string, Rec>(), failedHrefs = new Set<string>(), skipped: SkippedAttachment[] = [];
  let nextId = 1;
  const plans: Array<{ match: RegExpExecArray; rec: Rec | null }> = [];

  for (const match of matches) {
    const attrs = match[1] ?? '';
    const hrefMatch = shouldSkipAnchorTag(attrs) ? null : /(?:^|\s)href\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    const rawHref = hrefMatch?.[2] ?? '';
    const candidates = rawHref ? resolveAttachmentCandidatePaths(rawHref, imageRoot, filePath, options?.workspaceFolderOverride) : [];
    if (!candidates.length) { plans.push({ match, rec: null }); continue; }
    let hit: Rec | null = null;
    for (const c of candidates) {
      const existing = byPath.get(dedupePathKey(c));
      if (existing) { existing.refCount += 1; hit = existing; break; }
    }
    if (!hit && !failedHrefs.has(rawHref)) {
      let foundBytes: Uint8Array | null = null, chosenPath = candidates[0], reason: SkippedAttachment['reason'] = 'missing';
      for (const c of candidates) {
        const attempt = await readAttempt(c);
        if (attempt.status === 'missing') continue;
        chosenPath = c;
        if (attempt.status === 'size-limit') { reason = Math.max(0, maxTotalBytes - totalBytes) < maxFileBytes ? 'budget-exceeded' : 'too-large'; break; }
        if (attempt.bytes.byteLength > maxFileBytes) { reason = 'too-large'; break; }
        if (totalBytes + attempt.bytes.byteLength > maxTotalBytes) { reason = 'budget-exceeded'; break; }
        foundBytes = attempt.bytes;
        break;
      }
      if (foundBytes !== null) {
        totalBytes += foundBytes.byteLength;
        const rec: Rec = { id: `att-${nextId++}`, path: chosenPath, name: attachmentDownloadName(chosenPath, false), mime: attachmentMimeForPath(chosenPath, false), bytes: foundBytes, refCount: 1 };
        byPath.set(dedupePathKey(chosenPath), rec);
        hit = rec;
      } else {
        failedHrefs.add(rawHref);
        skipped.push({ href: rawHref, path: chosenPath, reason });
      }
    }
    plans.push({ match, rec: hit });
  }
  if (byPath.size === 0) return { html: rawHtml, embeddedCount: 0, totalBytes: 0, skipped, storeScriptHtml: '' };

  const storePayload: Record<string, { name: string; mime: string; size: number; b64: string }> = {};
  const inlineDataUriById = new Map<string, string>();
  for (const rec of byPath.values()) {
    const b64 = bytesToBase64(rec.bytes), activeWeb = ACTIVE_WEB_MIMES.has(rec.mime);
    if (!activeWeb && rec.refCount === 1 && rec.bytes.byteLength <= inlineThresholdBytes) {
      inlineDataUriById.set(rec.id, `data:${rec.mime};base64,${b64}`);
    } else {
      storePayload[rec.id] = { name: rec.name, mime: activeWeb ? 'application/octet-stream' : rec.mime, size: rec.bytes.byteLength, b64 };
    }
  }

  let out = '', cursor = 0;
  for (const { match, rec } of plans) {
    const idx = match.index ?? 0;
    out += rawHtml.slice(cursor, idx); cursor = idx + match[0].length;
    if (!rec) { out += match[0]; continue; }
    const attrs = match[1] ?? '', inlineUri = inlineDataUriById.get(rec.id);
    const extraAttrs: Record<string, string> = {
      download: rec.name, 'data-solomd-attachment': inlineUri ? 'inline' : rec.id, 'data-solomd-filename': rec.name,
      'data-solomd-mime': ACTIVE_WEB_MIMES.has(rec.mime) ? 'application/octet-stream' : rec.mime, 'data-solomd-size': String(rec.bytes.byteLength),
    };
    if (!/(?:^|\s)title\s*=/i.test(attrs)) extraAttrs.title = `${rec.name} (${formatByteSize(rec.bytes.byteLength)})`;
    out += `<a${mergeAnchorAttributes(attrs, inlineUri ?? `#solomd-attachment-${rec.id}`, extraAttrs, 'solomd-embedded-attachment', true)}>`;
  }
  out += rawHtml.slice(cursor);
  const storeScriptHtml = Object.keys(storePayload).length > 0
    ? `<script id="solomd-attachments-data" type="application/json">${escapeJsonForScriptTag(JSON.stringify(storePayload))}</script>`
    : '';
  return { html: out, embeddedCount: byPath.size, totalBytes, skipped, storeScriptHtml };
}

export async function preparePdfAttachmentLinks(
  rawHtml: string, imageRoot: string | null, filePath?: string, options?: PreparePdfAttachmentsOptions,
): Promise<PreparePdfAttachmentsResult> {
  const filesExist = options?.filesExist ?? defaultFilesExist;
  const matches = [...rawHtml.matchAll(HTML_ANCHOR_TOKEN_RE)].filter((m) => m[1] !== undefined);
  if (!matches.length) return { html: rawHtml, attachments: [] };

  const allPathsSet = new Set<string>();
  const entries = matches.map((match) => {
    const attrs = match[1] ?? '';
    const hrefMatch = shouldSkipAnchorTag(attrs) ? null : /(?:^|\s)href\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    const candidates = hrefMatch?.[2]
      ? resolveAttachmentCandidatePaths(hrefMatch[2], imageRoot, filePath, options?.workspaceFolderOverride).filter((p) => !p.startsWith('saf:'))
      : [];
    for (const c of candidates) allPathsSet.add(c);
    return { match, candidates };
  });
  if (allPathsSet.size === 0) return { html: rawHtml, attachments: [] };

  const allPaths = Array.from(allPathsSet);
  const existsFlags = await filesExist(allPaths);
  const existingSet = new Set(allPaths.filter((_, i) => existsFlags[i]));
  if (existingSet.size === 0) return { html: rawHtml, attachments: [] };

  const specByPath = new Map<string, PdfAttachmentSpec>(), attachments: PdfAttachmentSpec[] = [];
  let out = '', cursor = 0;
  for (const { match, candidates } of entries) {
    const idx = match.index ?? 0;
    out += rawHtml.slice(cursor, idx); cursor = idx + match[0].length;
    const chosen = candidates.find((c) => existingSet.has(c));
    if (!chosen) { out += match[0]; continue; }
    const key = dedupePathKey(chosen);
    let spec = specByPath.get(key);
    if (!spec) {
      if (attachments.length >= MAX_PDF_ATTACHMENT_COUNT) { out += match[0]; continue; }
      spec = { index: attachments.length, name: attachmentDownloadName(chosen, false), path: chosen, mime: attachmentMimeForPath(chosen, false), fallbackUrl: toFileUrl(chosen) };
      specByPath.set(key, spec);
      attachments.push(spec);
    }
    out += `<a${mergeAnchorAttributes(match[1] ?? '', `${PDF_ATTACHMENT_SENTINEL_PREFIX}${spec.index}`, { 'data-solomd-pdf-attachment': String(spec.index) })}>`;
  }
  return { html: out + rawHtml.slice(cursor), attachments };
}
