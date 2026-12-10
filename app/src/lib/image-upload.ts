/**
 * Image-upload (图床 / external image hosting) helpers.
 *
 * Translates the flat `imageUploader*` / `s3*` / `ghImage*` settings into the
 * tagged `UploaderConfig` object that the Rust `upload_image` command expects,
 * and wraps the actual invoke. Mirrors Typora / MarkText: a pasted, dropped or
 * picked image is uploaded to a host and the returned URL is inserted instead
 * of (or alongside) a local copy.
 *
 * The Rust side (`src-tauri/src/image_upload.rs`) deserializes the `config`
 * with `#[serde(tag = "kind")]`, so the `kind` field selects the backend and
 * the remaining fields are backend-specific (camelCase).
 */

import { invoke } from '@tauri-apps/api/core';

export type UploaderKind = 'none' | 'picgo' | 'command' | 'smms' | 's3' | 'github';

/** The structural subset of the settings store this module reads. Declared
 *  locally (not imported) to avoid a store↔lib import cycle. */
export interface ImageUploadSettings {
  imageUploader: UploaderKind;
  imageUploadOnPaste: boolean;
  imageUploadKeepLocal: boolean;
  picgoEndpoint: string;
  imageUploadCommand: string;
  smmsToken: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3PathPrefix: string;
  s3CustomDomain: string;
  s3UsePathStyle: boolean;
  ghImageRepo: string;
  ghImageBranch: string;
  ghImageToken: string;
  ghImagePathPrefix: string;
  ghImageDirTemplate?: string;
  ghImageFilenameTemplate?: string;
  ghImageCdn: 'raw' | 'jsdelivr';
}

/** Tagged config forwarded to the Rust command. `kind` picks the backend. */
export type UploaderConfig =
  | { kind: 'picgo'; endpoint: string }
  | { kind: 'command'; command: string }
  | { kind: 'smms'; token: string }
  | {
      kind: 's3';
      endpoint: string;
      region: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      key: string;
      customDomain: string;
      usePathStyle: boolean;
    }
  | { kind: 'github'; repo: string; branch: string; token: string; key: string; cdn: string };

export interface ResolvedUploader {
  cfg: UploaderConfig;
  onPaste: boolean;
  keepLocal: boolean;
}

/** Normalize a key prefix: drop leading slashes, ensure a single trailing
 *  slash when non-empty (so `prefix + filename` is a clean object key). */
function normPrefix(p: string): string {
  const t = (p || '').replace(/^[/\\]+/, '').replace(/[\\]/g, '/').trim();
  if (!t) return '';
  return t.endsWith('/') ? t : t + '/';
}

/** #847 — Illegal characters for GitHub/URL path segments replaced with `-`. */
const ILLEGAL_SEGMENT_CHARS = /[\\/:<>|"'*?$#&@()[\]^~\s\x00-\x1f]+/g;

export function sanitizeImagePathSegment(raw: string): string {
  return (raw || '')
    .replace(ILLEGAL_SEGMENT_CHARS, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

function splitFilenameStemExt(filename: string): { origin: string; ext: string } {
  const base = (filename || '').split(/[\\/]/).pop() || 'image';
  const dot = base.lastIndexOf('.');
  if (dot > 0 && dot < base.length - 1) {
    return {
      origin: base.slice(0, dot),
      ext: base.slice(dot + 1).toLowerCase(),
    };
  }
  return { origin: base, ext: '' };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function randomToken(len = 6): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function buildTemplateVars(filename: string, now: Date, rand?: string): Record<string, string> {
  const { origin, ext } = splitFilenameStemExt(filename);
  const safeOrigin = sanitizeImagePathSegment(origin) || 'image';
  const safeExt = sanitizeImagePathSegment(ext);
  return {
    y: String(now.getFullYear()),
    m: pad2(now.getMonth() + 1),
    d: pad2(now.getDate()),
    h: pad2(now.getHours()),
    i: pad2(now.getMinutes()),
    s: pad2(now.getSeconds()),
    ms: pad3(now.getMilliseconds()),
    timestamp: String(now.getTime()),
    origin: safeOrigin,
    ext: safeExt,
    rand: rand ?? randomToken(6),
  };
}

function applyTemplateTokens(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(y|m|d|h|i|s|ms|timestamp|origin|ext|rand)\}/g, (_m, k: string) => vars[k] ?? '');
}

export interface GithubImageKeyOptions {
  /** Optional directory template, e.g. `images/{y}/{m}/`. Falls back to `pathPrefix` when blank. */
  dirTemplate?: string;
  /** Legacy static prefix (`images/`), also supports placeholders when `dirTemplate` is blank. */
  pathPrefix?: string;
  /** Optional filename template, e.g. `{y}{m}{d}{h}{i}{s}{ms}-{origin}`. */
  filenameTemplate?: string;
  /** Original basename, e.g. `screenshot.png`. */
  filename: string;
  /** Injectable timestamp for deterministic preview & testing. */
  now?: Date;
  /** Injectable random token for deterministic preview & testing. */
  rand?: string;
}

/**
 * #847 — Render a GitHub repository object key from optional save-directory
 * and filename templates (PicGo-compatible placeholders).
 *
 * When both `dirTemplate` and `filenameTemplate` are blank, preserves the
 * existing `normPrefix(pathPrefix) + filename` behavior for 100% backward
 * compatibility.
 */
export function formatGithubImageKey(opts: GithubImageKeyOptions): string {
  const now = opts.now ?? new Date();
  const vars = buildTemplateVars(opts.filename, now, opts.rand);

  const rawDirTemplate = (opts.dirTemplate || '').trim();
  const effectiveDirSource = rawDirTemplate || (opts.pathPrefix || '').trim();
  let dirPrefix = '';
  if (effectiveDirSource) {
    const expandedDir = applyTemplateTokens(effectiveDirSource, vars);
    const segments = expandedDir
      .replace(/\\/g, '/')
      .split('/')
      .map((seg) => sanitizeImagePathSegment(seg))
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
    if (segments.length > 0) {
      dirPrefix = segments.join('/') + '/';
    }
  }

  const rawNameTemplate = (opts.filenameTemplate || '').trim();
  let finalFilename: string;
  if (!rawNameTemplate) {
    finalFilename = opts.filename;
  } else {
    const hasExplicitExtToken = rawNameTemplate.includes('{ext}');
    const expandedName = applyTemplateTokens(rawNameTemplate, vars);
    if (hasExplicitExtToken) {
      // Split on last dot so the extension dot stays intact while stem & ext are sanitized.
      const dot = expandedName.lastIndexOf('.');
      if (dot > 0 && dot < expandedName.length - 1) {
        const stem = sanitizeImagePathSegment(expandedName.slice(0, dot)) || 'image';
        const extPart = sanitizeImagePathSegment(expandedName.slice(dot + 1));
        finalFilename = extPart ? `${stem}.${extPart}` : stem;
      } else {
        finalFilename = sanitizeImagePathSegment(expandedName) || 'image';
      }
    } else {
      const extSuffix = vars.ext ? `.${vars.ext}` : '';
      const trimmedAlreadyHasExt =
        extSuffix && expandedName.toLowerCase().endsWith(extSuffix.toLowerCase());
      const rawStem = trimmedAlreadyHasExt
        ? expandedName.slice(0, -extSuffix.length)
        : expandedName;
      const stem = sanitizeImagePathSegment(rawStem) || 'image';
      finalFilename = `${stem}${extSuffix}`;
    }
  }

  return dirPrefix + finalFilename;
}

/** Build a live preview of the repo key and final CDN URL for SettingsPanel (#847). */
export function previewGithubImagePath(
  s: Partial<ImageUploadSettings>,
  sampleFilename = 'screenshot.png',
  now = new Date(),
): { key: string; url: string } {
  const key = formatGithubImageKey({
    dirTemplate: s.ghImageDirTemplate,
    pathPrefix: s.ghImagePathPrefix,
    filenameTemplate: s.ghImageFilenameTemplate,
    filename: sampleFilename,
    now,
    rand: 'a1b2c3',
  });
  const repo = (s.ghImageRepo || '').trim().replace(/^\/+|\/+$/g, '') || 'owner/repo';
  const branch = (s.ghImageBranch || 'main').trim() || 'main';
  const encodedKey = key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url =
    s.ghImageCdn === 'raw'
      ? `https://raw.githubusercontent.com/${repo}/${branch}/${encodedKey}`
      : `https://cdn.jsdelivr.net/gh/${repo}@${branch}/${encodedKey}`;
  return { key, url };
}

/**
 * Build the uploader config for a given target filename, or `null` when no
 * uploader is configured (`imageUploader === 'none'`) or the chosen backend is
 * missing required fields (so callers cleanly fall back to local saving).
 *
 * `filename` is the basename to use as the remote object key (s3 / github).
 */
export function resolveUploader(
  s: ImageUploadSettings,
  filename: string,
): ResolvedUploader | null {
  const base = { onPaste: !!s.imageUploadOnPaste, keepLocal: !!s.imageUploadKeepLocal };
  switch (s.imageUploader) {
    case 'picgo': {
      const endpoint = (s.picgoEndpoint || '').trim();
      if (!endpoint) return null;
      return { cfg: { kind: 'picgo', endpoint }, ...base };
    }
    case 'command': {
      const command = (s.imageUploadCommand || '').trim();
      if (!command) return null;
      return { cfg: { kind: 'command', command }, ...base };
    }
    case 'smms':
      return { cfg: { kind: 'smms', token: (s.smmsToken || '').trim() }, ...base };
    case 's3': {
      if (!s.s3Bucket || !s.s3AccessKeyId || !s.s3SecretAccessKey || !s.s3Endpoint) return null;
      return {
        cfg: {
          kind: 's3',
          endpoint: s.s3Endpoint.trim().replace(/\/+$/, ''),
          region: (s.s3Region || 'us-east-1').trim(),
          bucket: s.s3Bucket.trim(),
          accessKeyId: s.s3AccessKeyId.trim(),
          secretAccessKey: s.s3SecretAccessKey.trim(),
          key: normPrefix(s.s3PathPrefix) + filename,
          customDomain: (s.s3CustomDomain || '').trim().replace(/\/+$/, ''),
          usePathStyle: !!s.s3UsePathStyle,
        },
        ...base,
      };
    }
    case 'github': {
      if (!s.ghImageRepo || !s.ghImageToken) return null;
      return {
        cfg: {
          kind: 'github',
          repo: s.ghImageRepo.trim().replace(/^\/+|\/+$/g, ''),
          branch: (s.ghImageBranch || 'main').trim(),
          token: s.ghImageToken.trim(),
          key: formatGithubImageKey({
            dirTemplate: s.ghImageDirTemplate,
            pathPrefix: s.ghImagePathPrefix,
            filenameTemplate: s.ghImageFilenameTemplate,
            filename,
          }),
          cdn: s.ghImageCdn === 'raw' ? 'raw' : 'jsdelivr',
        },
        ...base,
      };
    }
    default:
      return null;
  }
}

/** Whether an uploader is configured at all (used to gate menu items / cmds). */
export function hasUploader(s: ImageUploadSettings): boolean {
  return s.imageUploader !== 'none';
}

/** Invoke the Rust uploader. Resolves to the hosted URL; rejects with a
 *  human-readable message on failure. */
export async function uploadImage(cfg: UploaderConfig, path: string): Promise<string> {
  const url = await invoke<string>('upload_image', { config: cfg, path });
  if (!url || typeof url !== 'string') throw new Error('empty url');
  return url.trim();
}
