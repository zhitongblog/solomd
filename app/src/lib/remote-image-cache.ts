/**
 * #754 — In-memory LRU cache for remote http(s) Markdown images.
 *
 * Switching tabs destroys and re-mounts Preview / Live-Edit DOM nodes; without
 * an app-level cache, remote `<img>` elements trigger fresh network requests on
 * every tab switch (and break completely once offline).
 *
 * Caching fetched bytes into `blob:` URLs keyed by original `http(s)` URL lets
 * repeat renders resolve synchronously with zero network traffic, while
 * `data-solomd-remote-src` preserves the real URL for copy/export paths.
 */

import { invoke } from '@tauri-apps/api/core';

export interface RemoteImageCacheEntry {
  url: string;
  objectUrl: string;
  byteLength: number;
  mime: string;
  cachedAt: number;
}

export interface RemoteImageCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  fetcher?: (url: string) => Promise<Uint8Array | null>;
  createObjectUrl?: (bytes: Uint8Array, mime: string) => string;
  revokeObjectUrl?: (objectUrl: string) => void;
}

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

export function isRemoteHttpImageUrl(url: string): boolean {
  return /^https?:\/\//i.test((url || '').trim());
}

/** Sniff common raster/vector image MIME types from magic bytes or URL extension. */
export function sniffImageMime(bytes: Uint8Array, url = ''): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon';
  }
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return 'image/heic';
  }
  // Check leading text for SVG
  const headLen = Math.min(bytes.length, 256);
  let head = '';
  for (let i = 0; i < headLen; i++) head += String.fromCharCode(bytes[i]);
  if (/^\s*(?:<\?xml[\s\S]*?)?<svg[\s>]/i.test(head)) {
    return 'image/svg+xml';
  }

  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.avif')) return 'image/avif';
  if (clean.endsWith('.bmp')) return 'image/bmp';
  if (clean.endsWith('.ico')) return 'image/x-icon';
  return 'application/octet-stream';
}

function defaultCreateObjectUrl(bytes: Uint8Array, mime: string): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return URL.createObjectURL(new Blob([copy.buffer], { type: mime }));
  }
  // Headless / test fallback
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function defaultRevokeObjectUrl(objectUrl: string): void {
  if (objectUrl.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore
    }
  }
}

async function defaultFetchRemoteImageBytes(url: string): Promise<Uint8Array | null> {
  // Prefer Tauri's Rust command — bypasses WebView CORS restrictions on Chinese
  // image hosts (WeChat, Zhihu, Yuque, OSS/COS without Access-Control-Allow-Origin).
  try {
    const arr = await invoke<number[]>('fetch_image_bytes', { url });
    if (Array.isArray(arr) && arr.length > 0) {
      return new Uint8Array(arr);
    }
  } catch {
    // Fall through to browser fetch when running outside Tauri or if unavailable.
  }
  try {
    if (typeof fetch !== 'function') return null;
    const resp = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!resp.ok) return null;
    const buf = await resp.arrayBuffer();
    return buf.byteLength > 0 ? new Uint8Array(buf) : null;
  } catch {
    return null;
  }
}

export class RemoteImageCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly fetcher: (url: string) => Promise<Uint8Array | null>;
  private readonly createObjectUrl: (bytes: Uint8Array, mime: string) => string;
  private readonly revokeObjectUrl: (objectUrl: string) => void;
  private readonly entries = new Map<string, RemoteImageCacheEntry>();
  private readonly inflight = new Map<string, Promise<string | null>>();
  private totalBytes = 0;

  constructor(opts: RemoteImageCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.fetcher = opts.fetcher ?? defaultFetchRemoteImageBytes;
    this.createObjectUrl = opts.createObjectUrl ?? defaultCreateObjectUrl;
    this.revokeObjectUrl = opts.revokeObjectUrl ?? defaultRevokeObjectUrl;
  }

  get(url: string): string | null {
    const key = (url || '').trim();
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Refresh LRU recency
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.objectUrl;
  }

  has(url: string): boolean {
    return this.entries.has((url || '').trim());
  }

  get size(): number {
    return this.entries.size;
  }

  get bytesUsed(): number {
    return this.totalBytes;
  }

  put(url: string, bytes: Uint8Array, explicitMime?: string): string {
    const key = (url || '').trim();
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.revokeObjectUrl(existing.objectUrl);
      this.entries.delete(key);
    }
    const mime = explicitMime || sniffImageMime(bytes, key);
    const objectUrl = this.createObjectUrl(bytes, mime);
    const entry: RemoteImageCacheEntry = {
      url: key,
      objectUrl,
      byteLength: bytes.byteLength,
      mime,
      cachedAt: Date.now(),
    };
    this.entries.set(key, entry);
    this.totalBytes += entry.byteLength;
    this.evictIfNeeded();
    return objectUrl;
  }

  warm(url: string): Promise<string | null> {
    const key = (url || '').trim();
    if (!isRemoteHttpImageUrl(key)) return Promise.resolve(null);
    const cached = this.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const p = (async () => {
      try {
        const bytes = await this.fetcher(key);
        if (!bytes || bytes.byteLength === 0) return null;
        if (bytes.byteLength > this.maxBytes) return null;
        return this.put(key, bytes);
      } catch {
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.revokeObjectUrl(entry.objectUrl);
    }
    this.entries.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }

  private evictIfNeeded(): void {
    while (
      this.entries.size > 1 &&
      (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.byteLength;
      this.revokeObjectUrl(oldest.objectUrl);
    }
  }
}

export const remoteImageCache = new RemoteImageCache();

export function getCachedRemoteImageUrl(url: string): string | null {
  return remoteImageCache.get(url);
}

export function warmRemoteImage(url: string): Promise<string | null> {
  return remoteImageCache.warm(url);
}

/**
 * Scan rendered DOM for remote `<img>` elements (`data-solomd-remote-src` or
 * `http(s)://` src) and warm the in-memory cache so subsequent tab switches
 * render instantly without re-fetching over the network (even offline).
 */
export function installRemoteImageCache(root: ParentNode): void {
  const images = root.querySelectorAll<HTMLImageElement>('img');
  for (const img of Array.from(images)) {
    const remoteUrl = (img.dataset.solomdRemoteSrc || img.getAttribute('src') || '').trim();
    if (!isRemoteHttpImageUrl(remoteUrl)) continue;
    if (!img.dataset.solomdRemoteSrc) {
      img.dataset.solomdRemoteSrc = remoteUrl;
    }
    const cached = remoteImageCache.get(remoteUrl);
    if (cached) {
      if (img.src !== cached) img.src = cached;
      continue;
    }
    if (img.dataset.solomdRemoteWarmBound === '1') continue;
    img.dataset.solomdRemoteWarmBound = '1';
    void remoteImageCache.warm(remoteUrl).then((objectUrl) => {
      if (!objectUrl || !img.isConnected) return;
      // If the original network load failed (e.g. offline/CORS) or hasn't finished yet,
      // swap to the cached blob URL immediately; otherwise leave the already-painted
      // image untouched to avoid flicker and let the next tab switch use the blob URL.
      if (!img.complete || img.naturalWidth === 0) {
        img.src = objectUrl;
      }
    });
  }
}
