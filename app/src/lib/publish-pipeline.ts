/**
 * publish-pipeline.ts — Unified Social Media & Blog Publishing Pipeline (#932).
 *
 * Keeps SoloMD's core 100% platform-agnostic: all platform logic lives in
 * external plugins (`zhitongblog/solomd-plugins`), while this pipeline handles:
 *   1. Frontmatter extraction (title, summary, tags, cover, existing post IDs)
 *   2. Local image discovery (`![](...)`, `![[...]]`, `<img src="...">`)
 *   3. In-memory publish copy generation (`markdown`, `html`, `plainText`)
 *      without ever mutating the local source note's relative image paths
 *   4. Three-channel execution:
 *      - Channel A (`openapi`): Sandboxed JS plugin via Rust `plugin_http_request`
 *      - Channel B1 (`unzoo-plugin`): Native Unzoo plugin (`POST /api/v1/plugins/<id>/run`)
 *      - Channel B2 (`unzoo-flow`): Declarative `*.flow.json` via Unzoo REST API
 *      - Channel C (Fallback): Copy formatted content + open publish URL when Unzoo is absent
 *   5. Optional Frontmatter write-back of published post ID / URL / timestamp
 */

import { writeText as writeClipboardTextPlugin } from '@tauri-apps/plugin-clipboard-manager';
import { renderMarkdown } from './markdown';
import {
  createPublishLogSession,
  extractRedactedErrorSnippet,
  inferPublishConfigHint,
  redactPublishText,
  redactPublishUrl,
  type PublishLogEntry,
} from './publish-diagnostics';
import {
  pluginHttpRequest,
  readPluginAssetBase64,
  readPluginEntry,
  runSandboxedAsyncPlugin,
  runUnzooFlow,
  runUnzooPlugin,
  type InstalledPluginV2Info,
  type PluginPublisherSpec,
  type UnzooStatus,
  type UnzooStepOutcome,
} from './plugin-v2';

export interface PublishAsset {
  originalRef: string;
  /** Percent-encoded variant produced by markdown-it HTML rendering (for spaces/CJK). */
  encodedOriginalRef: string;
  localPath: string;
  fileName: string;
  mimeType: string;
  alt: string;
  uploadedUrl?: string;
}

export interface PublishPayload {
  title: string;
  summary: string;
  tags: string[];
  markdown: string;
  html: string;
  plainText: string;
  assets: PublishAsset[];
  coverImagePath?: string;
  publishMode: 'draft' | 'publish';
  existingPostId?: string;
  unzooProfilePath?: string;
}

export interface PublishResult {
  success: boolean;
  channel: 'openapi' | 'unzoo-plugin' | 'unzoo-flow' | 'fallback';
  status: 'draft_ready' | 'published' | 'need_login' | 'fallback_copied' | 'failed';
  message: string;
  postId?: string;
  url?: string;
  steps?: UnzooStepOutcome[];
  /** True when the run was aborted by the user (suppresses config-error hints). */
  cancelled?: boolean;
  /** Redacted per-step diagnostic timeline for this publish run. */
  logs?: PublishLogEntry[];
  /** Ready-to-copy redacted plain-text diagnostic report. */
  diagnosticReport?: string;
  /** Optional troubleshooting hint when failure looks config/auth-related. */
  configHint?: string;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    await writeClipboardTextPlugin(text);
    return true;
  } catch {
    /* fall back to web clipboard */
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export interface ParsedNotePublishMeta {
  title: string;
  summary: string;
  /** True when the summary came from frontmatter rather than the truncated-body fallback. */
  hasExplicitSummary: boolean;
  tags: string[];
  cover?: string;
  existingPostIds: Record<string, string>;
  bodyWithoutFrontmatter: string;
}

/** Max plain-text characters sent to the AI summarizer. */
export const SUMMARY_INPUT_LIMIT = 6000;

/**
 * Plain article text (frontmatter/markdown stripped) for AI summary generation.
 */
export function extractSummarySource(markdown: string): string {
  return markdownToPlainText(String(markdown ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SUMMARY_INPUT_LIMIT);
}

/**
 * Normalize raw model output into a single publish summary line: drop
 * reasoning blocks, markdown fences, "Summary:" prefixes, wrapping quotes.
 */
export function normalizeAiSummary(raw: string): string {
  const s = String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .trim()
    .replace(/^(?:summary|摘要)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '');
  return s.trim();
}

const IMAGE_EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

function isAllowedImageFileName(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(IMAGE_EXT_MIME, ext);
}

function guessMime(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  return IMAGE_EXT_MIME[ext] ?? 'image/png';
}

function isExternalUrl(raw: string): boolean {
  return /^(?:https?:|data:|mailto:|tel:|blob:|#)/i.test(raw.trim());
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function resolveLocalPath(
  ref: string,
  docFilePath?: string | null,
  workspaceRoot?: string | null,
): string | null {
  const cleaned = ref.trim().replace(/^<|>$/g, '');
  if (!cleaned || isExternalUrl(cleaned)) return null;
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    /* keep raw */
  }
  const sep = (docFilePath || workspaceRoot || '').includes('\\') ? '\\' : '/';
  let resolved: string;
  if (decoded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(decoded)) {
    // Reject absolute paths unless they fall strictly inside the open workspace or note's parent dir.
    resolved = decoded;
  } else {
    if (!docFilePath) return null;
    const lastSep = Math.max(docFilePath.lastIndexOf('/'), docFilePath.lastIndexOf('\\'));
    if (lastSep < 0) return null;
    const baseDir = docFilePath.slice(0, lastSep);
    const parts = baseDir.split(/[\\/]/);
    for (const seg of decoded.split(/[\\/]/)) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 1) parts.pop();
      } else {
        parts.push(seg);
      }
    }
    resolved = parts.join(sep);
  }

  // Containment check: must remain within workspaceRoot OR the note's own parent directory
  // (so standalone .md files opened outside the current workspace still resolve `./cover.png`,
  // while `../` escapes and arbitrary `/etc/passwd` paths stay blocked).
  const normResolved = normalizePosix(resolved);
  const allowedBases: string[] = [];
  if (workspaceRoot) {
    const nb = normalizePosix(workspaceRoot);
    if (nb) allowedBases.push(nb);
  }
  if (docFilePath) {
    const lastSep = Math.max(docFilePath.lastIndexOf('/'), docFilePath.lastIndexOf('\\'));
    if (lastSep >= 0) {
      const nb = normalizePosix(docFilePath.slice(0, lastSep));
      if (nb) allowedBases.push(nb);
    }
  }
  if (allowedBases.length > 0) {
    const insideAny = allowedBases.some((base) => {
      const isCaseInsensitive = /^[A-Za-z]:/.test(base);
      const rCmp = isCaseInsensitive ? normResolved.toLowerCase() : normResolved;
      const bCmp = isCaseInsensitive ? base.toLowerCase() : base;
      return rCmp === bCmp || rCmp.startsWith(`${bCmp}/`);
    });
    if (!insideAny) return null;
  }
  return resolved;
}

/**
 * Extract title, summary, tags, cover, and previously recorded platform post IDs
 * from a Markdown note's YAML frontmatter + first H1 heading.
 */
export function extractNotePublishMeta(
  markdown: string,
  fallbackTitle = 'Untitled',
): ParsedNotePublishMeta {
  const src = String(markdown ?? '');
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  const body = fmMatch ? src.slice(fmMatch[0].length) : src;
  const fmRaw = fmMatch ? fmMatch[1] : '';

  let title = '';
  let summary = '';
  let hasFrontmatterSummary = false;
  let cover: string | undefined;
  const tags: string[] = [];
  const existingPostIds: Record<string, string> = {};

  if (fmRaw) {
    const lines = fmRaw.split(/\r?\n/);
    let inTagsList = false;
    for (const line of lines) {
      if (inTagsList) {
        const item = /^\s*-\s+(.+)$/.exec(line);
        if (item) {
          const val = item[1].trim().replace(/^["']|["']$/g, '');
          if (val) tags.push(val);
          continue;
        }
        inTagsList = false;
      }
      const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const val = kv[2].trim().replace(/^["']|["']$/g, '');
      if (key === 'title' && val) title = val;
      else if ((key === 'summary' || key === 'description' || key === 'excerpt') && val) {
        summary = val;
        hasFrontmatterSummary = true;
      } else if ((key === 'cover' || key === 'image' || key === 'banner') && val) {
        cover = val;
      } else if (key === 'tags') {
        if (!val) {
          inTagsList = true;
        } else if (val.startsWith('[') && val.endsWith(']')) {
          for (const part of val.slice(1, -1).split(',')) {
            const t = part.trim().replace(/^["']|["']$/g, '');
            if (t) tags.push(t);
          }
        } else {
          for (const part of val.split(/[,，]/)) {
            const t = part.trim();
            if (t) tags.push(t);
          }
        }
      } else if (key.startsWith('published_') && key.endsWith('_id') && val) {
        const platform = key.slice('published_'.length, -'_id'.length);
        if (platform) existingPostIds[platform] = val;
      }
    }
  }

  if (!title) {
    const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(body);
    title = h1 ? h1[1].trim() : fallbackTitle.replace(/\.md$/i, '').trim() || 'Untitled';
  }
  if (!summary) {
    const plain = markdownToPlainText(body);
    summary = plain.replace(/\s+/g, ' ').trim().slice(0, 140);
  }

  return {
    title,
    summary,
    hasExplicitSummary: hasFrontmatterSummary,
    tags: Array.from(new Set(tags)),
    cover,
    existingPostIds,
    bodyWithoutFrontmatter: body,
  };
}

/**
 * Strip fenced code blocks and extract all unique local image references
 * (`![alt](url)`, `![[file.png|alt]]`, `<img src="...">`).
 */
export function extractLocalImageRefs(
  markdown: string,
  docFilePath?: string | null,
  workspaceRoot?: string | null,
): PublishAsset[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
  const seen = new Set<string>();
  const assets: PublishAsset[] = [];

  const pushAsset = (originalRef: string, rawPath: string, alt: string) => {
    const localPath = resolveLocalPath(rawPath, docFilePath, workspaceRoot);
    if (!localPath || seen.has(localPath)) return;
    const segs = localPath.split(/[\\/]/);
    const fileName = segs[segs.length - 1] || '';
    // Strictly allow recognized image extensions so untrusted notes cannot trigger upload of ~/.ssh/id_rsa etc.
    if (!isAllowedImageFileName(fileName)) return;
    seen.add(localPath);
    let encodedOriginalRef = originalRef;
    try {
      encodedOriginalRef = encodeURI(originalRef);
    } catch {
      /* keep raw */
    }
    assets.push({
      originalRef,
      encodedOriginalRef,
      localPath,
      fileName,
      mimeType: guessMime(fileName),
      alt,
    });
  };

  // 1. Standard Markdown images: ![alt](path "optional title") or ![alt](<path with spaces>)
  const mdImgRe = /!\[([^\]]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdImgRe.exec(withoutFences)) !== null) {
    pushAsset(m[2].replace(/^<|>$/g, ''), m[2], m[1]);
  }

  // 2. Obsidian image embeds: ![[photo.png]] or ![[sub/photo.jpg|alt]]
  const wikiImgRe = /!\[\[([^\]|\n]+\.(?:png|jpe?g|webp|gif|svg|bmp))(?:\|([^\]]*))?\]\]/gi;
  while ((m = wikiImgRe.exec(withoutFences)) !== null) {
    pushAsset(m[1], m[1], (m[2] ?? '').trim());
  }

  // 3. HTML <img src="...">
  const htmlImgRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
  while ((m = htmlImgRe.exec(withoutFences)) !== null) {
    const src = m[1] ?? m[2] ?? '';
    pushAsset(src, src, '');
  }

  return assets;
}

/**
 * Replace local image references ONLY inside an in-memory publish copy.
 * Never touches the user's original Markdown file on disk.
 */
export function replaceImageRefsInCopy(
  markdown: string,
  replacements: Record<string, string>,
): string {
  // Preserve fenced code blocks untouched while rewriting image references in prose.
  const fences: string[] = [];
  let out = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (block) => {
    const idx = fences.length;
    fences.push(block);
    return `\u0000SOLOMD_FENCE_${idx}\u0000`;
  });

  for (const [origRef, remoteUrl] of Object.entries(replacements)) {
    if (!origRef || !remoteUrl) continue;
    const escaped = origRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Use function replacers so `$&`, `$1`, `$$` inside remoteUrl are NEVER interpreted as backreferences!
    out = out.replace(
      new RegExp(`(!\\[[^\\]]*\\]\\(\\s*)<?${escaped}>?(\\s*(?:["'][^"']*["'])?\\s*\\))`, 'g'),
      (_m, pre: string, post: string) => `${pre}${remoteUrl}${post}`,
    );
    out = out.replace(
      new RegExp(`!\\[\\[${escaped}(?:\\|([^\\]]*))?\\]\\]`, 'g'),
      (_m, alt: string | undefined) => `![${(alt ?? '').trim()}](${remoteUrl})`,
    );
    out = out.replace(
      new RegExp(`(<img\\b[^>]*\\bsrc\\s*=\\s*["'])${escaped}(["'])`, 'gi'),
      (_m, pre: string, post: string) => `${pre}${remoteUrl}${post}`,
    );
  }

  return out.replace(/\u0000SOLOMD_FENCE_(\d+)\u0000/g, (_m, idx) => fences[Number(idx)] ?? '');
}

/** Convert Markdown into clean plain-text paragraphs for social platforms (Xiaohongshu / X / Weibo). */
export function markdownToPlainText(markdown: string): string {
  const withoutFm = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  return withoutFm
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|\n?```$/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
    .replace(/!\[\[[^\]]+\]\]/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Prepare a full `PublishPayload` from the active note and user overrides in `PublishModal`.
 */
export function preparePublishPayload(options: {
  markdown: string;
  docFilePath?: string | null;
  workspaceRoot?: string | null;
  title: string;
  summary: string;
  tags: string[];
  publishMode: 'draft' | 'publish';
  existingPostId?: string;
  unzooProfilePath?: string;
}): PublishPayload {
  const meta = extractNotePublishMeta(options.markdown, options.title);
  const bodyMd = meta.bodyWithoutFrontmatter.trim();
  const assets = extractLocalImageRefs(bodyMd, options.docFilePath, options.workspaceRoot);
  const resolvedCover = meta.cover
    ? resolveLocalPath(meta.cover, options.docFilePath, options.workspaceRoot)
    : null;
  const coverImagePath =
    (resolvedCover && isAllowedImageFileName(resolvedCover.split(/[\\/]/).pop() || '')
      ? resolvedCover
      : null) ?? assets[0]?.localPath;
  const html = renderMarkdown(bodyMd);
  const plainText = markdownToPlainText(bodyMd);

  return {
    title: options.title.trim() || meta.title,
    summary: options.summary.trim() || meta.summary,
    tags: options.tags,
    markdown: bodyMd,
    html,
    plainText,
    assets,
    coverImagePath,
    publishMode: options.publishMode,
    existingPostId: options.existingPostId,
    unzooProfilePath: options.unzooProfilePath,
  };
}

/**
 * Optionally record published platform post ID / URL / timestamp in YAML Frontmatter.
 */
export function recordPublishInFrontmatter(
  markdown: string,
  platformId: string,
  result: { postId?: string; url?: string },
  now: Date = new Date(),
): string {
  const safeSlug = platformId.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  const patch: Record<string, string> = {};
  if (result.postId) patch[`published_${safeSlug}_id`] = result.postId;
  if (result.url) patch[`published_${safeSlug}_url`] = result.url;
  patch[`published_${safeSlug}_at`] = now.toISOString();

  const fmtVal = (v: string) => {
    const clean = v.replace(/[\r\n]/g, ' ');
    if (
      clean === '' ||
      /^\s|\s$/.test(clean) ||
      /[:#"'[\]{},&*!?|>%@`\\]/.test(clean)
    ) {
      return JSON.stringify(clean);
    }
    return clean;
  };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) {
    const header = Object.entries(patch)
      .map(([k, v]) => `${k}: ${fmtVal(v)}`)
      .join('\n');
    return `---\n${header}\n---\n\n${markdown}`;
  }
  const existingLines = m[1].split(/\r?\n/);
  const remaining = new Map(Object.entries(patch));
  const nextLines = existingLines.map((line) => {
    const kv = /^(\s*)([A-Za-z0-9_-]+)(\s*:\s*).*$/.exec(line);
    if (kv && remaining.has(kv[2])) {
      const val = remaining.get(kv[2])!;
      remaining.delete(kv[2]);
      return `${kv[1]}${kv[2]}${kv[3]}${fmtVal(val)}`;
    }
    return line;
  });
  for (const [k, v] of remaining.entries()) {
    nextLines.push(`${k}: ${fmtVal(v)}`);
  }
  return `---\n${nextLines.join('\n')}\n---\n${markdown.slice(m[0].length)}`;
}

/**
 * Execute publishing through the appropriate channel (A: OpenAPI, B1: Unzoo Plugin,
 * B2: Unzoo Flow, or C: Graceful Clipboard Fallback when Unzoo is unavailable).
 */
export async function executePublish(options: {
  plugin: InstalledPluginV2Info;
  publisher: PluginPublisherSpec;
  payload: PublishPayload;
  unzooStatus?: UnzooStatus | null;
  onProgress?: (percent: number, message: string) => void;
  onToast?: (message: string) => void;
  signal?: AbortSignal;
  locale?: string;
}): Promise<PublishResult> {
  const { plugin, publisher, payload, unzooStatus, onProgress, onToast, signal, locale } = options;
  const log = createPublishLogSession({
    pluginId: plugin.manifest.id,
    pluginVersion: plugin.manifest.version,
    publisherId: publisher.id,
    publisherName: publisher.name,
    transport: publisher.transport,
    mode: payload.publishMode,
    assetCount: payload.assets.length,
    existingPostId: payload.existingPostId,
  });

  const finalize = (res: Omit<PublishResult, 'logs' | 'diagnosticReport' | 'configHint'>): PublishResult => {
    const cancelled = Boolean(res.cancelled || signal?.aborted);
    const cleanMsg = redactPublishText(
      cancelled
        ? (locale || '').startsWith('zh')
          ? '已取消发布'
          : 'Publishing cancelled'
        : res.message,
      undefined,
      800,
    );
    if (res.success && !cancelled) {
      log.info('done', cleanMsg);
    } else if (cancelled) {
      log.warn('cancelled', cleanMsg);
    } else {
      log.error('done', cleanMsg);
    }
    const configHint =
      res.success || cancelled
        ? undefined
        : inferPublishConfigHint(plugin.manifest.id, cleanMsg, log.lastHttpStatus, locale);
    if (configHint) {
      log.info('hint', configHint);
    }
    const outcomeSummary = {
      success: cancelled ? false : res.success,
      status: cancelled ? 'cancelled' : res.status,
      message: cleanMsg,
    };
    // #981 — Always persist redacted publish logs to SoloMD's daily log file so
    // users can retrieve them even after closing the publish modal.
    log.persistToAppLog(outcomeSummary);
    return {
      ...res,
      success: cancelled ? false : res.success,
      status: cancelled ? 'failed' : res.status,
      cancelled: cancelled || undefined,
      message: cleanMsg,
      logs: [...log.entries],
      diagnosticReport: log.formatReport(outcomeSummary),
      configHint,
    };
  };

  const ensureNotAborted = () => {
    if (signal?.aborted) {
      throw new Error('Publishing cancelled');
    }
  };

  try {
    ensureNotAborted();
    // Channel A: OpenAPI / standard protocol plugin executed in isolated Worker sandbox.
    if (publisher.transport === 'openapi') {
      const entry = publisher.entry || 'main.js';
      onProgress?.(10, `Loading ${plugin.manifest.name}…`);
      log.info('load', `Reading plugin entrypoint ${entry}`);
      const scriptSource = await readPluginEntry(plugin.manifest.id, entry);
      ensureNotAborted();
      const allowedAssetPaths = new Set(payload.assets.map((a) => a.localPath));
      if (payload.coverImagePath) allowedAssetPaths.add(payload.coverImagePath);

      const raw = (await runSandboxedAsyncPlugin(scriptSource, {
        pluginId: plugin.manifest.id,
        capabilities: plugin.manifest.capabilities,
        config: plugin.configValues,
        payload,
        allowedAssetPaths,
        signal,
        rpc: {
          httpRequest: async (req) => {
            ensureNotAborted();
            const method = (req.method || 'GET').toUpperCase();
            const safeUrl = redactPublishUrl(req.url);
            const t0 = Date.now();
            log.info('http:req', `${method} ${safeUrl}`);
            try {
              const resp = await pluginHttpRequest({
                ...req,
                pluginId: plugin.manifest.id,
              });
              const elapsed = Date.now() - t0;
              if (!resp.ok) {
                const snippet = extractRedactedErrorSnippet(resp.body);
                log.error(
                  'http:res',
                  `${method} ${safeUrl} failed${snippet ? ` — ${snippet}` : ''}`,
                  { httpStatus: resp.status, durationMs: elapsed },
                );
              } else {
                const faultSnippet = /<name>faultString<\/name>/i.test(resp.body)
                  ? extractRedactedErrorSnippet(resp.body)
                  : '';
                if (faultSnippet) {
                  log.error('http:fault', `${method} ${safeUrl} XML-RPC fault — ${faultSnippet}`, {
                    httpStatus: resp.status,
                    durationMs: elapsed,
                  });
                } else {
                  log.info('http:res', `${method} ${safeUrl} OK (${resp.body.length} bytes)`, {
                    httpStatus: resp.status,
                    durationMs: elapsed,
                  });
                }
              }
              return resp;
            } catch (err) {
              const elapsed = Date.now() - t0;
              const errMsg = err instanceof Error ? err.message : String(err);
              log.error('http:err', `${method} ${safeUrl} — ${errMsg}`, { durationMs: elapsed });
              throw err;
            }
          },
          readAssetBase64: async (localPath) => {
            ensureNotAborted();
            const fileName = localPath.split(/[\\/]/).pop() || 'asset';
            const t0 = Date.now();
            try {
              const b64 = await readPluginAssetBase64(localPath);
              const kb = Math.max(1, Math.round((b64.length * 0.75) / 1024));
              log.info('asset:read', `Read image ${fileName} (~${kb} KB)`, {
                durationMs: Date.now() - t0,
              });
              return b64;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              log.error('asset:err', `Failed to read image ${fileName}: ${errMsg}`, {
                durationMs: Date.now() - t0,
              });
              throw err;
            }
          },
          onProgress: (pct, msg) => {
            if (signal?.aborted) return;
            log.info('progress', `${pct}% ${msg}`);
            onProgress?.(pct, msg);
          },
          onToast: (msg) => {
            if (!signal?.aborted) onToast?.(msg);
          },
          onPhase: (phase) => {
            if (!signal?.aborted) log.info('sandbox', `phase -> ${phase}`);
          },
        },
      })) as Record<string, unknown> | null;

      ensureNotAborted();
      const ok = raw ? raw.success !== false : true;
      const status =
        raw && typeof raw.status === 'string'
          ? (raw.status as PublishResult['status'])
          : payload.publishMode === 'publish'
            ? 'published'
            : 'draft_ready';
      return finalize({
        success: ok,
        channel: 'openapi',
        status: ok ? status : 'failed',
        message:
          (raw && typeof raw.message === 'string' && raw.message) ||
          (ok ? `Published to ${publisher.name}` : `Failed to publish to ${publisher.name}`),
        postId: raw && typeof raw.postId === 'string' ? raw.postId : undefined,
        url: raw && typeof raw.url === 'string' ? raw.url : undefined,
      });
    }

    // Channel B1 / B2: Unzoo Browser required.
    const unzooConnected = Boolean(unzooStatus?.connected);
    if (!unzooConnected) {
      log.warn('unzoo', 'Unzoo Browser not connected; falling back to clipboard copy');
      // Channel C: Graceful fallback when Unzoo is not installed or not running.
      const textToCopy =
        publisher.contentFormat === 'plainText'
          ? `${payload.title}\n\n${payload.plainText}`
          : publisher.contentFormat === 'html'
            ? payload.html
            : `# ${payload.title}\n\n${payload.markdown}`;
      const copied = await copyTextWithFallback(textToCopy);
      if (!copied) {
        log.warn('clipboard', 'Clipboard write unavailable in current environment');
      }
      return finalize({
        success: true,
        channel: 'fallback',
        status: 'fallback_copied',
        message: copied
          ? 'Unzoo Browser is not connected. Content has been copied to your clipboard — open the target publish page or launch Unzoo for full auto-fill & image upload.'
          : 'Unzoo Browser is not connected and clipboard write was unavailable — click "Copy" below or launch Unzoo Browser.',
        url: publisher.publishUrl,
      });
    }

    // Mode B1: Delegate directly to an installed native Unzoo plugin if present & allowed.
    if (publisher.transport === 'unzoo-plugin' && publisher.unzooPluginId) {
      const allowedUnzoo = plugin.manifest.permissions.allowedUnzooPlugins ?? [];
      if (!allowedUnzoo.includes(publisher.unzooPluginId)) {
        throw new Error(
          `Capability denied: Unzoo plugin '${publisher.unzooPluginId}' is not declared in allowedUnzooPlugins`,
        );
      }
      const installedInUnzoo = unzooStatus?.plugins.some(
        (p) => p.id === publisher.unzooPluginId && p.enabled,
      );
      if (installedInUnzoo) {
        ensureNotAborted();
        onProgress?.(25, `Delegating to Unzoo plugin "${publisher.unzooPluginId}"…`);
        log.info('unzoo:plugin', `Running native Unzoo plugin "${publisher.unzooPluginId}"`);
        const t0 = Date.now();
        const res = await runUnzooPlugin(plugin.manifest.id, publisher.unzooPluginId, {
          title: payload.title,
          content: payload.plainText || payload.markdown,
          markdown: payload.markdown,
          html: payload.html,
          images: payload.assets.map((a) => a.localPath).join('\n'),
          custom_tags: payload.tags.join(','),
          publish_mode: payload.publishMode === 'publish' ? '立即发布' : '存为草稿',
          profile_path: payload.unzooProfilePath || '',
        });
        log.recordUnzooSteps(res.steps);
        log.info('unzoo:plugin', `Completed in ${Date.now() - t0}ms (status=${res.status})`, {
          durationMs: Date.now() - t0,
        });
        ensureNotAborted();
        return finalize({
          success: res.success,
          channel: 'unzoo-plugin',
          status: res.status,
          message: res.message,
          url: res.url ?? publisher.publishUrl,
          steps: res.steps,
        });
      }
      // Seamless fallback to Mode B2 if the plugin ships a declarative `flowEntry`.
      if (!publisher.flowEntry) {
        throw new Error(
          `Unzoo plugin "${publisher.unzooPluginId}" is not installed in Unzoo Browser`,
        );
      }
      log.warn(
        'unzoo:plugin',
        `Native Unzoo plugin "${publisher.unzooPluginId}" not found; falling back to declarative flow`,
      );
    }

    // Mode B2: Execute declarative `*.flow.json` over Unzoo REST API.
    const flowEntry = publisher.flowEntry;
    if (!flowEntry) {
      throw new Error(`Publisher "${publisher.id}" is missing flowEntry`);
    }
    ensureNotAborted();
    onProgress?.(20, `Running ${publisher.name} flow in Unzoo Browser…`);
    log.info('unzoo:flow', `Loading flow ${flowEntry}`);
    const flowRaw = await readPluginEntry(plugin.manifest.id, flowEntry);
    ensureNotAborted();
    const flowJson = JSON.parse(flowRaw) as Record<string, unknown>;
    const t0 = Date.now();
    const res = await runUnzooFlow(plugin.manifest.id, flowJson, {
      title: payload.title,
      summary: payload.summary,
      markdown: payload.markdown,
      html: payload.html,
      plainText: payload.plainText,
      tags: payload.tags,
      images: payload.assets.map((a) => a.localPath),
      coverImage: payload.coverImagePath ?? null,
      publishMode: payload.publishMode,
      profilePath: payload.unzooProfilePath ?? null,
      extra: plugin.configValues,
    });
    log.recordUnzooSteps(res.steps);
    log.info('unzoo:flow', `Completed in ${Date.now() - t0}ms (status=${res.status})`, {
      durationMs: Date.now() - t0,
    });
    ensureNotAborted();

    return finalize({
      success: res.success,
      channel: 'unzoo-flow',
      status: res.status,
      message: res.message,
      url: res.url ?? publisher.publishUrl,
      steps: res.steps,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return finalize({
      success: false,
      channel: publisher.transport === 'openapi' ? 'openapi' : 'unzoo-flow',
      status: 'failed',
      cancelled: Boolean(signal?.aborted),
      message: errMsg,
    });
  }
}
