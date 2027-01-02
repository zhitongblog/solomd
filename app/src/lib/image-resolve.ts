/**
 * Shared image URL resolution for SoloMD.
 * Used by Preview.vue, pdf-export.ts, image-export.ts, and docx-export.ts
 * to convert local image paths into URLs the webview can load or bytes for embedding.
 */

import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
  getCachedRemoteImageUrl,
  installRemoteImageCache,
  isRemoteHttpImageUrl,
  warmRemoteImage,
} from './remote-image-cache';

/**
 * Normalize a filesystem path so `convertFileSrc` produces a URL the
 * webview will actually load on every platform.
 *   1. Mixed `\` / `/` separators are unified.
 *   2. `./` and `../` segments are resolved.
 *   3. Windows drive prefixes (`C:`) survive normalization.
 */
export function normalizePath(p: string): string {
  if (!p) return p;
  let s = p.replace(/\\/g, '/');
  // #814 — Strip Windows extended-length verbatim path prefixes (`\\?\C:\...`
  // or `\\?\UNC\server\share\...`) so `convertFileSrc` and `read_binary_file`
  // receive standard Windows drive / UNC paths instead of broken `//?/C:/...`.
  if (/^\/\/\?\/UNC\//i.test(s)) {
    s = '//' + s.slice('//?/UNC/'.length);
  } else if (/^\/\/\?\/[a-zA-Z]:\//.test(s)) {
    s = s.slice('//?/'.length);
  }
  if (s.startsWith('saf:')) {
    const rest = s.slice(4);
    const colonIdx = rest.indexOf(':');
    const prefix = colonIdx >= 0 ? `saf:${rest.slice(0, colonIdx + 1)}` : 'saf:';
    const body = colonIdx >= 0 ? rest.slice(colonIdx + 1) : rest;
    const out: string[] = [];
    for (const seg of body.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (out.length > 0) out.pop();
        continue;
      }
      out.push(seg);
    }
    return prefix + out.join('/');
  }
  const driveMatch = s.match(/^([a-zA-Z]):\/(.*)$/);
  let prefix = '';
  let body = s;
  if (driveMatch) {
    prefix = driveMatch[1].toUpperCase() + ':/';
    body = driveMatch[2];
  } else if (s.startsWith('//')) {
    prefix = '//';
    body = s.slice(2);
  } else if (s.startsWith('/')) {
    prefix = '/';
    body = s.slice(1);
  }
  const out: string[] = [];
  for (const seg of body.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return prefix + out.join('/');
}

const LOCAL_IMAGE_WITH_URL_SUFFIX =
  /^(.*?\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|avif|heic|heif|ico))([?#].*)$/i;

function decodeHtmlAttr(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function encodeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeUriOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    try {
      return decodeURI(value);
    } catch {
      return value;
    }
  }
}

function stripLocalImageUrlSuffix(value: string): string {
  const match = LOCAL_IMAGE_WITH_URL_SUFFIX.exec(value);
  return match ? match[1] : value;
}

function fileUrlToPath(value: string): string {
  if (!/^file:\/\//i.test(value)) return value;
  const rest = value.slice('file://'.length);
  if (/^[a-zA-Z]:[\\/]/.test(rest)) return rest;
  if (rest.startsWith('/') && /^\/[a-zA-Z]:[\\/]/.test(rest)) return rest.slice(1);
  if (/^localhost\//i.test(rest)) return rest.slice('localhost/'.length);
  if (!rest.startsWith('/')) return `//${rest}`;
  return rest;
}

function cleanLocalImageSrc(src: string): string {
  const attr = decodeHtmlAttr(src.trim());
  const withoutUrlSuffix = stripLocalImageUrlSuffix(attr);
  return fileUrlToPath(decodeUriOnce(withoutUrlSuffix));
}

export function isLocalSvgPath(value: string): boolean {
  return /\.svg$/i.test(stripLocalImageUrlSuffix(value));
}

/**
 * #814 — True when `value` points to a local filesystem / SAF image that can be
 * read via Tauri IPC if the WebView `asset://` / `http://asset.localhost` load fails.
 */
export function isLocalImagePath(value: string): boolean {
  if (!value || /^(https?|data|blob|asset|tauri):/i.test(value)) return false;
  if (value.startsWith('saf:') || isAndroidSharedStoragePath(value)) return true;
  return imageMimeForPath(value) !== null;
}

export function svgTextToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/** In-memory bounded LRU cache of resolved SAF image data URLs (`saf:...` → `data:image/...;base64,...`). */
const safImageDataUrlCache = new Map<string, string>();
let safImageCacheBytes = 0;
/** #814 — Bounded LRU cache for desktop local image IPC fallback data URLs. */
const localImageDataUrlCache = new Map<string, string>();
let localImageCacheBytes = 0;
const LOCAL_IMAGE_CACHE_MAX = 48;
/** Cap total cached base64 image data URLs (~24 MB) so image-heavy notes never bloat V8 heap. */
const IMAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const IMAGE_CACHE_MAX_SINGLE_BYTES = 6 * 1024 * 1024;

function putBoundedImageCache(
  cache: Map<string, string>,
  getBytes: () => number,
  setBytes: (n: number) => void,
  key: string,
  dataUrl: string,
): void {
  const bytes = dataUrl.length;
  if (bytes > IMAGE_CACHE_MAX_SINGLE_BYTES) return;
  const existing = cache.get(key);
  if (existing !== undefined) {
    setBytes(Math.max(0, getBytes() - existing.length));
    cache.delete(key);
  }
  while (cache.size >= LOCAL_IMAGE_CACHE_MAX || getBytes() + bytes > IMAGE_CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const oldVal = cache.get(oldest);
    cache.delete(oldest);
    if (oldVal) setBytes(Math.max(0, getBytes() - oldVal.length));
  }
  cache.set(key, dataUrl);
  setBytes(getBytes() + bytes);
}

function rememberLocalImageDataUrl(key: string, dataUrl: string): void {
  putBoundedImageCache(
    localImageDataUrlCache,
    () => localImageCacheBytes,
    (n) => { localImageCacheBytes = n; },
    key,
    dataUrl,
  );
}

function rememberSafImageDataUrl(key: string, dataUrl: string): void {
  putBoundedImageCache(
    safImageDataUrlCache,
    () => safImageCacheBytes,
    (n) => { safImageCacheBytes = n; },
    key,
    dataUrl,
  );
}

function isAndroidSharedStoragePath(p: string): boolean {
  return /^\/(?:storage\/emulated\/\d+|sdcard)\//i.test(p);
}

function androidSharedStorageToSafPath(p: string): string {
  const rel = p.replace(/^\/(?:storage\/emulated\/\d+|sdcard)\/+/i, '');
  return normalizePath(`saf:primary:${rel}`);
}

function activeSafTreeUri(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('solomd.workspace.v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { safTreeUri?: unknown };
    return typeof parsed.safTreeUri === 'string' && parsed.safTreeUri ? parsed.safTreeUri : null;
  } catch {
    return null;
  }
}

function activeWorkspaceFolder(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('solomd.workspace.v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { currentFolder?: unknown };
    if (typeof parsed.currentFolder === 'string' && parsed.currentFolder && !parsed.currentFolder.startsWith('saf:')) {
      return parsed.currentFolder;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * #768 — Detect Obsidian vault-root-relative embeds such as
 * `![[Netdisk AI Notes Importer/attachments/pic.jpg]]` inside a note located at
 * `.../Obsidian Vault/Netdisk AI Notes Importer/note.md`.
 *
 * When `relSrc` has >= 2 segments (not starting with `./` or `../`) and its
 * leading `k` folder segments match the trailing `k` folder segments of `baseDir`,
 * strip the duplicated trailing segments from `baseDir` so the joined path doesn't
 * double the folder name (`.../Folder/Folder/attachments/pic.jpg`).
 */
export function stripOverlappingTrailingSegments(baseDir: string, relSrc: string): string | null {
  const normBase = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const normRel = relSrc.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normBase || !normRel || normRel.startsWith('./') || normRel.startsWith('../')) return null;

  const relSegs = normRel.split('/').filter(Boolean);
  if (relSegs.length < 2) return null;

  const isWin = /^[a-zA-Z]:/.test(normBase);
  const drivePrefix = isWin ? normBase.slice(0, 2) : normBase.startsWith('/') ? '/' : '';
  const baseBody = isWin
    ? normBase.slice(2).replace(/^\/+/, '')
    : normBase.replace(/^\/+/, '');
  const baseSegs = baseBody.split('/').filter(Boolean);
  if (baseSegs.length === 0) return null;

  const eq = (a: string, b: string) => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);
  const maxOverlap = Math.min(baseSegs.length, relSegs.length - 1);
  for (let k = maxOverlap; k >= 1; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      if (!eq(baseSegs[baseSegs.length - k + i], relSegs[i])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const kept = baseSegs.slice(0, baseSegs.length - k);
      const prefix = isWin
        ? kept.length > 0
          ? `${drivePrefix}/${kept.join('/')}`
          : drivePrefix
        : kept.length > 0
          ? `${drivePrefix}${kept.join('/')}`
          : drivePrefix;
      return prefix ? `${prefix}/${normRel}` : normRel;
    }
  }
  return null;
}

function activeSafWorkspaceFolder(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('solomd.workspace.v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { currentFolder?: unknown };
    if (typeof parsed.currentFolder === 'string' && parsed.currentFolder.startsWith('saf:')) {
      return parsed.currentFolder;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * #768 — Compute ordered fallback local paths for an Obsidian-style vault-root-relative
 * or workspace-relative image path when the primary note-relative path 404s.
 */
export function resolveImageFallbackPaths(
  src: string,
  imageRoot: string | null,
  filePath?: string,
  workspaceFolderOverride?: string | null,
): string[] {
  if (!src || /^(https?|data|blob|asset|tauri):/i.test(src)) return [];
  const p = cleanLocalImageSrc(src);
  const isAbsolute = p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('saf:');
  if (isAbsolute || !filePath) return [];

  // #993 — Android SAF vault-root-relative Obsidian image link fallbacks.
  if (filePath.startsWith('saf:')) {
    const normP = p.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normP || normP.startsWith('./') || normP.startsWith('../')) return [];

    const primary = resolveImagePath(src, imageRoot, filePath);
    const candidates: string[] = [];
    const seen = new Set<string>([primary.toLowerCase()]);
    const addSaf = (raw: string) => {
      const norm = normalizePath(raw);
      const key = norm.toLowerCase();
      if (!norm || seen.has(key)) return;
      seen.add(key);
      candidates.push(norm);
    };

    const docId = filePath.slice(4).replace(/\\/g, '/');
    const colonIdx = docId.indexOf(':');
    const volPrefix = colonIdx >= 0 ? `saf:${docId.slice(0, colonIdx + 1)}` : 'saf:';
    const docRel = colonIdx >= 0 ? docId.slice(colonIdx + 1) : docId;
    const slashIdx = docRel.lastIndexOf('/');
    const docDir = slashIdx >= 0 ? docRel.slice(0, slashIdx) : '';
    const noteDirSaf = docDir ? `${volPrefix}${docDir}` : volPrefix;

    const wsRoot =
      workspaceFolderOverride !== undefined
        ? workspaceFolderOverride
        : activeSafWorkspaceFolder();
    if (wsRoot && wsRoot.startsWith('saf:')) {
      const normWs = wsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
      const normNote = noteDirSaf.replace(/\\/g, '/').replace(/\/+$/, '');
      if (
        normNote.toLowerCase() === normWs.toLowerCase() ||
        normNote.toLowerCase().startsWith(normWs.toLowerCase() + '/')
      ) {
        addSaf(`${normWs}/${normP}`);
      }
    }

    if (normP.includes('/')) {
      let cur = docDir;
      for (let depth = 0; depth < 3; depth++) {
        const s = cur.lastIndexOf('/');
        if (s < 0) break;
        const parent = cur.slice(0, s);
        if (!parent) break;
        addSaf(`${volPrefix}${parent}/${normP}`);
        cur = parent;
      }
    }
    return candidates;
  }

  const primary = resolveImagePath(src, imageRoot, filePath);
  const candidates: string[] = [];
  const seen = new Set<string>([primary.toLowerCase()]);
  const add = (raw: string) => {
    const norm = normalizePath(raw);
    const key = norm.toLowerCase();
    if (!norm || seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };

  const noteDir = filePath.replace(/[\\/][^\\/]*$/, '');
  if (!noteDir || noteDir === filePath) return [];

  // 1. Always keep the literal noteDir + '/' + p as fallback:
  //    - #768: when primary deduplicated an overlapping trailing prefix, in case a
  //      genuine `Folder/Folder/img.png` exists;
  //    - #814: when `imageRoot` / `typora-root-url` is set, an explicit `./img.png`
  //      stored beside the note still resolves if absent from `imageRoot`.
  add(`${noteDir}/${p}`);

  // 2. Skip ancestor/vault fallbacks for explicit relative prefixes (`./`, `../`).
  const normP = p.replace(/\\/g, '/');
  if (normP.startsWith('./') || normP.startsWith('../')) {
    return candidates;
  }

  // 3. Vault-root-relative (Obsidian default for sibling folders like `attachments/x.jpg`).
  const wsRoot = workspaceFolderOverride !== undefined ? workspaceFolderOverride : activeWorkspaceFolder();
  if (wsRoot) {
    const normWs = wsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const normNote = noteDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normNote.toLowerCase().startsWith(normWs.toLowerCase() + '/')) {
      add(`${normWs}/${normP}`);
    }
  }

  // 4. For folder-prefixed relative paths (e.g. `attachments/pic.jpg` or
  // `SubFolder/attachments/pic.jpg`), walk up to 3 ancestor directories above
  // `noteDir` so opening a standalone `.md` file from inside an Obsidian vault
  // still resolves vault-root-relative embeds even without an open workspace.
  if (normP.includes('/')) {
    let cur = noteDir.replace(/\\/g, '/').replace(/\/+$/, '');
    for (let depth = 0; depth < 3; depth++) {
      const slash = cur.lastIndexOf('/');
      if (slash <= 0) break;
      const parent = cur.slice(0, slash);
      // Stop at bare Windows drive root (`C:`)
      if (/^[a-zA-Z]:$/.test(parent)) break;
      add(`${parent}/${normP}`);
      cur = parent;
    }
  }

  return candidates;
}

export function resolveImageFallbackSrcs(
  src: string,
  imageRoot: string | null,
  filePath?: string,
): string[] {
  return resolveImageFallbackPaths(src, imageRoot, filePath)
    .map((fp) => {
      try {
        return convertFileSrc(fp);
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

/**
 * Resolve a local image src to an absolute filesystem path (or `saf:<docId>` on Android SAF).
 * Returns the original src unchanged for remote/data/blob/asset URLs.
 */
export function resolveImagePath(
  src: string,
  imageRoot: string | null,
  filePath?: string,
): string {
  if (!src) return src;
  if (/^(https?|data|blob|asset|tauri):/i.test(src)) return src;

  let p = cleanLocalImageSrc(src);

  // #476 — Android SAF workspace (`filePath = "saf:primary:MyNotes/note.md"`).
  if (filePath && filePath.startsWith('saf:')) {
    const cleanP = p.replace(/\\/g, '/');
    if (cleanP.startsWith('saf:')) {
      return normalizePath(cleanP);
    }
    if (isAndroidSharedStoragePath(cleanP)) {
      return androidSharedStorageToSafPath(cleanP);
    }
    const isAbs = cleanP.startsWith('/') || /^[a-zA-Z]:\//.test(cleanP);
    if (!isAbs) {
      const docId = filePath.slice(4).replace(/\\/g, '/');
      const colonIdx = docId.indexOf(':');
      const volPrefix = colonIdx >= 0 ? `saf:${docId.slice(0, colonIdx + 1)}` : 'saf:';
      const docRel = colonIdx >= 0 ? docId.slice(colonIdx + 1) : docId;
      const slashIdx = docRel.lastIndexOf('/');
      const docDir = slashIdx >= 0 ? docRel.slice(0, slashIdx) : '';
      let baseDir = docDir;
      if (imageRoot) {
        const cleanRoot = imageRoot.replace(/\\/g, '/');
        if (isAndroidSharedStoragePath(cleanRoot)) {
          baseDir = cleanRoot.replace(/^\/(?:storage\/emulated\/\d+|sdcard)\/+/i, '');
        } else if (cleanRoot.startsWith('/')) {
          baseDir = cleanRoot.slice(1);
        } else {
          baseDir = docDir ? `${docDir}/${cleanRoot}` : cleanRoot;
        }
      }
      const joined = baseDir ? `${baseDir}/${cleanP}` : cleanP;
      return normalizePath(`${volPrefix}${joined}`);
    }
  }

  const isAbsolute = p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('saf:');
  if (!isAbsolute) {
    let base: string | null = null;
    if (imageRoot) {
      const rootAbsolute = imageRoot.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(imageRoot);
      if (rootAbsolute) {
        base = imageRoot;
      } else if (filePath) {
        const dir = filePath.replace(/[\\/][^\\/]*$/, '');
        base = dir + '/' + imageRoot;
      }
    }
    if (!base && filePath) {
      base = filePath.replace(/[\\/][^\\/]*$/, '');
      const deduped = stripOverlappingTrailingSegments(base, p);
      if (deduped) {
        return normalizePath(deduped);
      }
    }
    // #814 — For unsaved tabs inside an open workspace, fall back to the active
    // workspace root so `./xxx.png` still resolves to a real local path.
    if (!base && !filePath) {
      base = activeWorkspaceFolder();
    }
    if (base) {
      p = base + '/' + p;
    }
  }

  return normalizePath(p);
}

/**
 * Resolve a single image src into something the webview can load.
 * Converts local paths to `asset://` URLs via Tauri's convertFileSrc(), or cached
 * data URLs for Android SAF paths (#476).
 */
export function resolveImageSrc(
  src: string,
  imageRoot: string | null,
  filePath?: string,
): string {
  const resolved = resolveImagePath(src, imageRoot, filePath);
  // #754 — Serve already-cached remote http(s) images from memory blob URLs
  // so tab switches never re-fetch over the network (and still work offline).
  if (isRemoteHttpImageUrl(resolved)) {
    const cached = getCachedRemoteImageUrl(resolved);
    if (cached) return cached;
    void warmRemoteImage(resolved);
    return resolved;
  }
  // If it's still a data/blob/asset URL, return as-is
  if (/^(https?|data|blob|asset|tauri):/i.test(resolved)) return resolved;
  if (resolved.startsWith('saf:')) {
    return safImageDataUrlCache.get(resolved) ?? TRANSPARENT_PIXEL;
  }
  const cachedLocal = localImageDataUrlCache.get(resolved);
  if (cachedLocal) return cachedLocal;
  try {
    return convertFileSrc(resolved);
  } catch {
    return src;
  }
}

export function resolveImageSrcWithMeta(
  src: string,
  imageRoot: string | null,
  filePath?: string,
): { src: string; localPath: string | null } {
  if (!src || /^(https?|data|blob|asset|tauri):/i.test(src)) {
    return { src, localPath: null };
  }
  const localPath = resolveImagePath(src, imageRoot, filePath);
  if (/^(https?|data|blob|asset|tauri):/i.test(localPath)) {
    return { src: localPath, localPath: null };
  }
  if (localPath.startsWith('saf:')) {
    return {
      src: safImageDataUrlCache.get(localPath) ?? TRANSPARENT_PIXEL,
      localPath,
    };
  }
  const cachedLocal = localImageDataUrlCache.get(localPath);
  if (cachedLocal) {
    return { src: cachedLocal, localPath };
  }
  try {
    return { src: convertFileSrc(localPath), localPath };
  } catch {
    return { src, localPath };
  }
}

/** Rewrite all `<img src=…>` URLs in the rendered markdown HTML. */
export function rewriteImageUrls(
  rawHtml: string,
  imageRoot: string | null,
  filePath?: string,
  opts?: { useRemoteCache?: boolean },
): string {
  const useRemoteCache = opts?.useRemoteCache === true;
  return rawHtml.replace(
    /(<img[^>]*\bsrc=)(["'])([^"']*)\2/gi,
    (_match, prefix: string, q: string, src: string) => {
      // markdown-it percent-encodes non-ASCII in image URLs (`感` → `%E6%84%9F`).
      // Passing that straight to convertFileSrc encodes the `%` again, yielding
      // `%25E6…` — a double-encoded path that 404s, so images under a Chinese
      // (or space-containing) folder never load (顾河 report, Typora `./images/
      // <笔记名>/` paths). Decode the local path first so it's encoded exactly
      // once — mirroring rewriteLinkUrls. Remote/data/asset URLs are left alone
      // unless live UI caching (`useRemoteCache: true`, #754) is opted in.
      if (!src || /^(https?|data|blob|asset|tauri):/i.test(src)) {
        if (useRemoteCache && isRemoteHttpImageUrl(src)) {
          const decoded = decodeHtmlAttr(src);
          const cached = getCachedRemoteImageUrl(decoded);
          const remotePrefix = prefix.replace(
            /^<img\b/i,
            `<img data-solomd-remote-src="${encodeHtmlAttr(decoded)}"`,
          );
          if (cached) {
            return `${remotePrefix}${q}${cached}${q}`;
          }
          void warmRemoteImage(decoded);
          return `${remotePrefix}${q}${src}${q}`;
        }
        return `${prefix}${q}${src}${q}`;
      }
      const resolved = resolveImageSrcWithMeta(src, imageRoot, filePath);
      const fallbackPaths = resolveImageFallbackPaths(src, imageRoot, filePath);
      const fallbackUrls = fallbackPaths
        .map((fp) => {
          try {
            return convertFileSrc(fp);
          } catch {
            return '';
          }
        })
        .filter(Boolean);
      const needsLocalSrcAttr =
        !!resolved.localPath && isLocalImagePath(resolved.localPath);
      let nextPrefix = prefix;
      if (needsLocalSrcAttr && resolved.localPath) {
        nextPrefix = nextPrefix.replace(
          /^<img\b/i,
          `<img data-solomd-local-src="${encodeHtmlAttr(resolved.localPath)}"`,
        );
      }
      if (fallbackPaths.length > 0) {
        nextPrefix = nextPrefix.replace(
          /^<img\b/i,
          `<img data-solomd-fallback-paths="${encodeHtmlAttr(JSON.stringify(fallbackPaths))}"`,
        );
      }
      if (fallbackUrls.length > 0) {
        nextPrefix = nextPrefix.replace(
          /^<img\b/i,
          `<img data-solomd-fallbacks="${encodeHtmlAttr(JSON.stringify(fallbackUrls))}"`,
        );
      }
      return `${nextPrefix}${q}${resolved.src}${q}`;
    },
  );
}

async function loadLocalSvgDataUrl(path: string): Promise<string | null> {
  try {
    const result = await invoke<{ content: string }>('read_file', { path });
    const svg = result.content.trimStart();
    if (!svg.startsWith('<svg') && !svg.startsWith('<?xml')) return null;
    return svgTextToDataUrl(result.content);
  } catch {
    return null;
  }
}

/** MIME type for an image path, or `null` when the extension is not an image. */
function imageMimeForPath(path: string): string | null {
  const ext = stripLocalImageUrlSuffix(path).split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
    case 'apng':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'bmp':
      return 'image/bmp';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    case 'avif':
      return 'image/avif';
    case 'heic':
    case 'heif':
      return 'image/heic';
    case 'ico':
      return 'image/x-icon';
    default:
      return null;
  }
}

const ATTACHMENT_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  mdz: 'application/zip',
  textpack: 'application/zip',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  tgz: 'application/gzip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  epub: 'application/epub+zip',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  py: 'text/x-python',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

function attachmentMimeForPath(path: string): string {
  const cleaned = path.replace(/[?#].*$/, '');
  const imageMime = imageMimeForPath(cleaned);
  if (imageMime) return imageMime;
  const ext = cleaned.split('.').pop()?.toLowerCase() ?? '';
  return ATTACHMENT_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export interface LocalAttachmentRef {
  name: string;
  path: string;
  rawPath: string;
}

/**
 * #1015 — Resolve a local-file `<a href>` (relative, absolute, or `file://`) to
 * an attachment on disk. Remote links, anchors, and data URLs return null.
 */
export function resolveLocalAttachmentHref(
  href: string,
  imageRoot: string | null,
  filePath?: string,
): LocalAttachmentRef | null {
  const rawHref = decodeHtmlAttr(String(href ?? '').trim());
  if (!rawHref || rawHref.startsWith('#')) return null;
  // Reject any RFC 3986 scheme except file: and Windows drive paths.
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(rawHref);
  const isFileScheme = /^file:/i.test(rawHref);
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(rawHref);
  if (hasScheme && !isFileScheme && !isWindowsDrive) return null;
  let rawPath = rawHref.replace(/[?#].*$/, '');
  if (!rawPath) return null;
  const resolved = resolveImagePath(rawPath, imageRoot, filePath);
  if (!resolved || /^(https?|data|blob|asset|tauri):/i.test(resolved)) return null;
  const isAbs =
    resolved.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(resolved) || resolved.startsWith('saf:');
  if (!isAbs) return null;
  const norm = resolved.replace(/\\/g, '/');
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return { name: base || 'attachment', path: resolved, rawPath };
}

/**
 * #1015 — Embed local file links as Base64 `data:` URLs with a `download`
 * attribute so exported HTML/PDF docs carry their attachments. Missing files
 * and non-local links stay untouched.
 */
export async function inlineLocalAttachments(
  rawHtml: string,
  imageRoot: string | null,
  filePath?: string,
  readBytes: BinaryReader = readBinaryViaTauri,
): Promise<string> {
  const matches = [...rawHtml.matchAll(/(<a\b[^>]*?\shref=)(["'])([^"']*)\2([^>]*>)/gi)];
  if (!matches.length) return rawHtml;

  const cache = new Map<string, { dataUrl: string; name: string } | null>();
  const attachmentFor = async (href: string): Promise<{ dataUrl: string; name: string } | null> => {
    const ref = resolveLocalAttachmentHref(href, imageRoot, filePath);
    if (!ref) return null;
    const cached = cache.get(ref.path);
    if (cached !== undefined) return cached;
    const candidates = [ref.path, ...resolveImageFallbackPaths(ref.rawPath, imageRoot, filePath)];
    let loaded: { dataUrl: string; name: string } | null = null;
    for (const cand of candidates) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = await readBytes(cand);
      } catch {
        bytes = null;
      }
      if (bytes) {
        loaded = {
          dataUrl: `data:${attachmentMimeForPath(cand)};base64,${bytesToBase64(bytes)}`,
          name: ref.name,
        };
        break;
      }
    }
    cache.set(ref.path, loaded);
    return loaded;
  };

  let out = '';
  let cursor = 0;
  for (const match of matches) {
    const [full, prefix, quote, href, rest] = match;
    const index = match.index ?? 0;
    out += rawHtml.slice(cursor, index);
    cursor = index + full.length;
    const loaded = await attachmentFor(href);
    if (!loaded) {
      out += full;
      continue;
    }
    let tag = `${prefix}${quote}${loaded.dataUrl}${quote}${rest}`;
    if (!/\sdownload(?:\s*=|[\s>])/i.test(tag)) {
      tag = tag.replace(/^<a\b/i, `<a download="${encodeHtmlAttr(loaded.name)}"`);
    }
    out += tag;
  }
  return out + rawHtml.slice(cursor);
}

/** #1015 — Local file attachment links in rendered HTML, deduped for PDF embedding. */
export function collectLocalAttachments(
  rawHtml: string,
  imageRoot: string | null,
  filePath?: string,
): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();
  for (const match of rawHtml.matchAll(/(<a\b[^>]*?\shref=)(["'])([^"']*)\2([^>]*>)/gi)) {
    const ref = resolveLocalAttachmentHref(match[3], imageRoot, filePath);
    if (!ref) continue;
    const key = ref.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: ref.name, path: ref.path });
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  // Chunked: spreading a multi-megabyte array into fromCharCode overflows the
  // argument limit.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * #476 — Load an image from an Android SAF path (`saf:<docId>`) or Android
 * shared storage (`/storage/emulated/0/…`) via `saf_read_base64` and return a
 * `data:image/…;base64,…` URL. Cached in memory so repeat renders are instant.
 */
export async function loadSafImageDataUrl(localPath: string): Promise<string | null> {
  const safPath = localPath.startsWith('saf:')
    ? normalizePath(localPath)
    : isAndroidSharedStoragePath(localPath)
      ? androidSharedStorageToSafPath(localPath)
      : null;
  if (!safPath) return null;
  const cached = safImageDataUrlCache.get(safPath);
  if (cached) return cached;
  const treeUri = activeSafTreeUri();
  if (!treeUri) return null;
  const mime = imageMimeForPath(safPath);
  if (!mime) return null;
  const docId = safPath.slice(4);
  try {
    const b64 = await invoke<string>('saf_read_base64', { treeUri, docId });
    if (!b64) return null;
    const dataUrl = `data:${mime};base64,${b64}`;
    rememberSafImageDataUrl(safPath, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

/** Reads a file's bytes — injectable so the inlining can be unit tested. */
export type BinaryReader = (path: string) => Promise<Uint8Array | null>;

const readBinaryViaTauri: BinaryReader = async (path) => {
  if (path.startsWith('saf:')) {
    const treeUri = activeSafTreeUri();
    if (!treeUri) return null;
    try {
      const b64 = await invoke<string>('saf_read_base64', { treeUri, docId: path.slice(4) });
      return b64 ? base64ToBytes(b64) : null;
    } catch {
      return null;
    }
  }
  try {
    return new Uint8Array(await invoke<number[]>('read_binary_file', { path }));
  } catch {
    if (isAndroidSharedStoragePath(path)) {
      const treeUri = activeSafTreeUri();
      if (treeUri) {
        try {
          const safPath = androidSharedStorageToSafPath(path);
          const b64 = await invoke<string>('saf_read_base64', { treeUri, docId: safPath.slice(4) });
          return b64 ? base64ToBytes(b64) : null;
        } catch {
          return null;
        }
      }
    }
    return null;
  }
};

/**
 * Embed every local image in rendered markdown HTML as a `data:` URL.
 *
 * Exported HTML is a standalone file, so the `asset.localhost` URLs the app
 * rewrites local paths to — which is what makes images show up in the webview
 * — are unreachable the moment that file leaves the app: a shared .html opens
 * with broken images (issue reported with a note whose figures are local SVGs).
 * Inlining the bytes keeps the export self-contained and offline, matching what
 * the rest of the export path promises.
 *
 * Remote / `data:` / blob sources are left alone, and so is anything that can't
 * be read (a missing file stays a broken link rather than vanishing).
 */
export async function inlineLocalImages(
  rawHtml: string,
  imageRoot: string | null,
  filePath?: string,
  readBytes: BinaryReader = readBinaryViaTauri,
): Promise<string> {
  const matches = [...rawHtml.matchAll(/(<img[^>]*\bsrc=)(["'])([^"']*)\2/gi)];
  if (!matches.length) return rawHtml;

  const cache = new Map<string, string | null>();
  const dataUrlFor = async (src: string): Promise<string | null> => {
    if (!src || /^(https?|data|blob|asset|tauri):/i.test(src)) return null;
    const path = resolveImagePath(src, imageRoot, filePath);
    if (/^(https?|data|blob|asset|tauri):/i.test(path)) return null;
    const cached = cache.get(path);
    if (cached !== undefined) return cached;

    const candidates = [path, ...resolveImageFallbackPaths(src, imageRoot, filePath)];
    let url: string | null = null;
    for (const cand of candidates) {
      const mime = imageMimeForPath(cand);
      if (!mime) continue;
      const bytes = await readBytes(cand);
      if (bytes && bytes.length) {
        url = `data:${mime};base64,${bytesToBase64(bytes)}`;
        break;
      }
    }
    cache.set(path, url);
    return url;
  };

  let out = '';
  let cursor = 0;
  for (const match of matches) {
    const [full, prefix, quote, src] = match;
    const index = match.index ?? 0;
    out += rawHtml.slice(cursor, index);
    cursor = index + full.length;
    const dataUrl = await dataUrlFor(src);
    out += dataUrl ? `${prefix}${quote}${dataUrl}${quote}` : full;
  }
  return out + rawHtml.slice(cursor);
}

/**
 * #814 — Read a local image (PNG/JPG/WEBP/GIF/SVG/etc.) through Tauri IPC
 * (`read_binary_file` / `read_file` / `saf_read_base64`) as a `data:` URL when
 * the WebView `asset://` / `http://asset.localhost` request fails (e.g. Windows
 * system proxy/VPN intercepting `asset.localhost`, UNC paths, or special chars).
 */
export async function loadLocalImageDataUrl(
  paths: string | string[],
  readBytes: BinaryReader = readBinaryViaTauri,
): Promise<string | null> {
  const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  for (const rawPath of list) {
    const cleanPath = stripLocalImageUrlSuffix(rawPath);
    if (!cleanPath || /^(https?|data|blob|asset|tauri):/i.test(cleanPath)) continue;
    const cached = localImageDataUrlCache.get(cleanPath);
    if (cached) return cached;
    if (cleanPath.startsWith('saf:') || isAndroidSharedStoragePath(cleanPath)) {
      const safUrl = await loadSafImageDataUrl(cleanPath);
      if (safUrl) return safUrl;
    }
    if (isLocalSvgPath(cleanPath) && readBytes === readBinaryViaTauri) {
      const svgUrl = await loadLocalSvgDataUrl(cleanPath);
      if (svgUrl) {
        rememberLocalImageDataUrl(cleanPath, svgUrl);
        return svgUrl;
      }
    }
    const mime = imageMimeForPath(cleanPath);
    if (!mime) continue;
    const bytes = await readBytes(cleanPath);
    if (bytes && bytes.length > 0) {
      const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
      rememberLocalImageDataUrl(cleanPath, dataUrl);
      return dataUrl;
    }
  }
  return null;
}

export function installSvgImageFallbacks(root: ParentNode): void {
  // #754 — Warm & bind in-memory cache for remote http(s) images in the same pass
  // so every Preview / Live Edit surface shares zero-reload tab-switch caching.
  installRemoteImageCache(root);
  // #768 & #814 — Unified local-image fallback pipeline:
  // 1) Try any `data-solomd-fallbacks` `asset://` URLs (vault/note-dir fallbacks).
  // 2) If all `asset://` URLs fail (e.g. Windows proxy blocking `asset.localhost`
  //    or SVG/SAF/UNC paths), read bytes directly via Tauri IPC as a `data:` URL.
  const targets = root.querySelectorAll<HTMLImageElement>(
    'img[data-solomd-fallbacks], img[data-solomd-local-src]',
  );
  for (const img of Array.from(targets)) {
    if (img.dataset.solomdLocalFallbackBound === '1') continue;
    img.dataset.solomdLocalFallbackBound = '1';

    let urlQueue: string[] = [];
    try {
      const parsed = JSON.parse(img.dataset.solomdFallbacks || '[]');
      if (Array.isArray(parsed)) {
        urlQueue = parsed.filter((u): u is string => typeof u === 'string' && u.length > 0);
      }
    } catch {
      urlQueue = [];
    }

    const primaryLocalPath = img.dataset.solomdLocalSrc || '';
    let fallbackLocalPaths: string[] = [];
    try {
      const parsed = JSON.parse(img.dataset.solomdFallbackPaths || '[]');
      if (Array.isArray(parsed)) {
        fallbackLocalPaths = parsed.filter((p): p is string => typeof p === 'string' && p.length > 0);
      }
    } catch {
      fallbackLocalPaths = [];
    }
    const candidateLocalPaths = [primaryLocalPath, ...fallbackLocalPaths].filter(Boolean);

    if (primaryLocalPath.startsWith('saf:')) {
      const safCandidates = candidateLocalPaths.filter((c) => c.startsWith('saf:'));
      const cachedHit = safCandidates
        .map((c) => safImageDataUrlCache.get(c))
        .find((u): u is string => Boolean(u));
      if (cachedHit) {
        img.src = cachedHit;
      } else {
        void (async () => {
          for (const candidate of safCandidates) {
            const dataUrl = await loadSafImageDataUrl(candidate);
            if (dataUrl) {
              img.src = dataUrl;
              return;
            }
          }
        })();
      }
      continue;
    }

    let urlIdx = 0;
    let ipcAttempted = false;
    const handleError = () => {
      if (img.src.startsWith('data:image/')) return;
      while (urlIdx < urlQueue.length) {
        const nextUrl = urlQueue[urlIdx++];
        if (nextUrl && img.src !== nextUrl) {
          img.src = nextUrl;
          return;
        }
      }
      if (ipcAttempted || candidateLocalPaths.length === 0) return;
      ipcAttempted = true;
      void loadLocalImageDataUrl(candidateLocalPaths).then((dataUrl) => {
        if (dataUrl && !img.src.startsWith('data:image/')) {
          img.src = dataUrl;
        }
      });
    };

    img.addEventListener('error', handleError);
    if (img.complete && img.naturalWidth === 0) {
      handleError();
    }
  }
}

/**
 * v4.3.0 issue #77 — local-file `<a href=…>` URLs in rendered markdown
 * resolve against the webview's base URL (`http://tauri.localhost/`),
 * which then bakes into exported PDFs / DOCX / images as a useless
 * `http://tauri.localhost/foo.factoryio` link.
 *
 * This rewrites local-file hrefs to absolute `file://` URLs so the link
 * (a) still works on the original machine and (b) shows a meaningful
 * file-system path when the PDF is shared. Remote schemes (http/https/
 * mailto/tel/data/etc.) and in-page anchors (`#section`) are left alone.
 */
export function rewriteLinkUrls(
  rawHtml: string,
  imageRoot: string | null,
  filePath?: string,
): string {
  return rawHtml.replace(
    /(<a\b[^>]*\bhref=)(["'])([^"']*)\2/gi,
    (_match, prefix: string, q: string, href: string) => {
      // Leave anchors / remote / data-style URLs as-is.
      if (!href) return `${prefix}${q}${q}`;
      if (href.startsWith('#')) return `${prefix}${q}${href}${q}`;
      if (/^(https?|mailto|tel|sms|data|blob|asset|tauri|ftp|file):/i.test(href)) {
        return `${prefix}${q}${href}${q}`;
      }
      // Decode the path so `%20` etc. don't go through resolution twice.
      let decoded: string;
      try { decoded = decodeURI(href); } catch { decoded = href; }
      const resolved = resolveImagePath(decoded, imageRoot, filePath);
      const isAbs = resolved.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(resolved);
      if (!isAbs) return `${prefix}${q}${href}${q}`;
      // Build a `file://` URL — encodeURI keeps the path readable while
      // escaping spaces / unicode. Windows drives need an extra `/`.
      const fileUrl = /^[a-zA-Z]:/.test(resolved)
        ? `file:///${encodeURI(resolved.replace(/\\/g, '/'))}`
        : `file://${encodeURI(resolved)}`;
      return `${prefix}${q}${fileUrl}${q}`;
    },
  );
}
