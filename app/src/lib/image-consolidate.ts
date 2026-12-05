/**
 * #794 — Consolidate local/temp images referenced by a Markdown note into the
 * note's configured attachments folder (`_assets`, `<stem>.assets`, or custom
 * Typora-style template) and rewrite the links accordingly.
 */

export interface AttachmentTargetOptions {
  attachmentMode: 'shared' | 'per-file' | 'custom' | 'base64';
  assetsDirName: string;
  attachmentCustomPath: string;
}

export interface NoteAttachmentTarget {
  /** Absolute OS directory path where images for this note belong. */
  targetDir: string;
  /** Markdown URL prefix (forward slashes, no trailing slash). Empty when front-matter `imageRoot` is used. */
  urlPrefix: string;
  /** Human-friendly folder label shown in dialogs & toasts (e.g. `mynote.assets/` or `_assets/`). */
  displayTarget: string;
}

export interface ConsolidateCandidate {
  /** Exact raw URL text inside Markdown `(...)` or HTML `src="..."`. */
  rawUrl: string;
  /** Absolute normalized filesystem path of the source image. */
  resolvedSourcePath: string;
  /** Basename of the image file. */
  filename: string;
  /** Whether the source lives in an OS temp folder (safe to move instead of copy). */
  isTempPath: boolean;
  /** Character start offset of the replaceable URL span in `content`. */
  replaceStart: number;
  /** Character end offset (exclusive) of the replaceable URL span in `content`. */
  replaceEnd: number;
  /** Whether the Markdown destination was wrapped in angle brackets `<...>`. */
  wasAngleBracketed: boolean;
  kind: 'md' | 'html';
}

export interface ConsolidateResultItem {
  source_path: string;
  final_name: string;
  final_path: string;
  moved: boolean;
  reused: boolean;
  skipped_missing: boolean;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|heic|heif|tiff?)$/i;
const REMOTE_OR_SPECIAL_RE = /^(https?:|data:|blob:|asset:|tauri:|mailto:|tel:|#)/i;

function detectSep(path: string): string {
  return path.includes('\\') && !path.startsWith('/') ? '\\' : '/';
}

function dirnameOf(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  if (idx < 0) return '.';
  if (idx === 0) return norm[0] === '/' ? '/' : norm.slice(0, 1);
  // Windows drive root `C:` -> `C:/`
  if (idx === 2 && norm[1] === ':') return norm.slice(0, 3);
  return norm.slice(0, idx);
}

function basenameOf(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function basenameNoExt(p: string): string {
  const base = basenameOf(p);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function normalizePosix(p: string): string {
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(p);
  const isUnc = p.startsWith('\\\\') || p.startsWith('//');
  const slash = p.replace(/\\/g, '/');
  let prefix = '';
  let rest = slash;
  if (isWinDrive) {
    prefix = slash.slice(0, 2);
    rest = slash.slice(2);
  } else if (isUnc) {
    prefix = '//';
    rest = slash.replace(/^\/+/, '');
  } else if (slash.startsWith('/')) {
    prefix = '/';
    rest = slash.slice(1);
  }
  const parts: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      }
    } else {
      parts.push(seg);
    }
  }
  if (isWinDrive) return `${prefix}/${parts.join('/')}`;
  if (isUnc) return `//${parts.join('/')}`;
  if (prefix === '/') return `/${parts.join('/')}`;
  return parts.join('/');
}

function joinNormalized(baseDir: string, rel: string): string {
  const b = baseDir.replace(/[\\/]+$/, '');
  const r = rel.replace(/^[\\/]+/, '');
  return normalizePosix(`${b}/${r}`);
}

function toOsPath(posixPath: string, preferBackslash: boolean): string {
  if (!preferBackslash) return posixPath;
  return posixPath.replace(/\//g, '\\');
}

function parseFrontmatterImageRoot(content: string): string | null {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const line = m[1].match(/^\s*imageRoot\s*:\s*(.+?)\s*$/m);
  if (!line) return null;
  const raw = line[1].trim().replace(/^['"]|['"]$/g, '').trim();
  return raw || null;
}

/**
 * Resolve where images for `notePath` belong according to SoloMD's
 * 'Where to save pasted/dropped images' setting (`attachmentMode`,
 * `assetsDirName`, `attachmentCustomPath`) and optional front-matter `imageRoot`.
 */
export function resolveNoteAttachmentTarget(
  notePath: string,
  content: string,
  opts: AttachmentTargetOptions,
): NoteAttachmentTarget {
  const sepCh = detectSep(notePath);
  const preferWin = sepCh === '\\';
  const parent = dirnameOf(notePath);
  const stem = basenameNoExt(notePath);
  const sharedDir = (opts.assetsDirName || '_assets').replace(/[\\/]/g, '').trim() || '_assets';

  const imageRoot = parseFrontmatterImageRoot(content);
  if (imageRoot) {
    const isAbs = /^([/]|~[\\/]|[a-zA-Z]:[\\/])/.test(imageRoot);
    const normDir = isAbs ? normalizePosix(imageRoot) : joinNormalized(parent, imageRoot);
    return {
      targetDir: toOsPath(normDir, preferWin),
      urlPrefix: '',
      displayTarget: `${imageRoot.replace(/[\\/]+$/, '')}/`,
    };
  }

  if (opts.attachmentMode === 'per-file') {
    const folder = `${stem}.assets`;
    const normDir = joinNormalized(parent, folder);
    return {
      targetDir: toOsPath(normDir, preferWin),
      urlPrefix: folder,
      displayTarget: `${folder}/`,
    };
  }

  if (opts.attachmentMode === 'custom') {
    const raw = (opts.attachmentCustomPath || './images/${filename}/').trim();
    const expanded = raw
      .replace(/\$\{filename\}/g, stem)
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    const isAbs = /^([/]|~[\\/]|[a-zA-Z]:[\\/])/.test(expanded);
    const normDir = isAbs ? normalizePosix(expanded) : joinNormalized(parent, expanded);
    return {
      targetDir: toOsPath(normDir, preferWin),
      urlPrefix: expanded || sharedDir,
      displayTarget: `${expanded || sharedDir}/`,
    };
  }

  const normDir = joinNormalized(parent, sharedDir);
  return {
    targetDir: toOsPath(normDir, preferWin),
    urlPrefix: sharedDir,
    displayTarget: `${sharedDir}/`,
  };
}

/**
 * Heuristic check for OS temp directories (macOS `/var/folders/...`, Linux `/tmp/...`,
 * Windows `AppData/Local/Temp/...`, and SoloMD's `.../solomd/...` temp drops).
 */
export function isTempImagePath(filePath: string): boolean {
  const p = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    p.startsWith('/var/folders/') ||
    p.startsWith('/private/var/folders/') ||
    p.startsWith('/tmp/') ||
    p.startsWith('/private/tmp/') ||
    p.includes('/appdata/local/temp/') ||
    p.includes('/temp/solomd/') ||
    p.includes('/tmp/solomd/')
  );
}

function stripFileSchemeAndDecode(raw: string): string {
  let s = raw.trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(localhost)?/i, '');
    // Windows `file:///C:/...` -> `C:/...`
    if (/^\/[a-zA-Z]:\//.test(s)) {
      s = s.slice(1);
    }
  }
  // Drop query / hash if any
  const qIdx = s.search(/[?#]/);
  if (qIdx >= 0) s = s.slice(0, qIdx);
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep raw when percent-encoding is malformed */
  }
  return s;
}

function isAbsoluteFsPath(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function sameDir(dirA: string, dirB: string): boolean {
  const a = normalizePosix(dirA).replace(/\/+$/, '');
  const b = normalizePosix(dirB).replace(/\/+$/, '');
  if (/^[a-zA-Z]:\//.test(a) || /^[a-zA-Z]:\//.test(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function isAlreadyInTargetDir(resolvedPath: string, targetDir: string): boolean {
  const parent = dirnameOf(resolvedPath);
  return sameDir(parent, targetDir);
}

/**
 * Compute character ranges inside fenced code blocks (` ``` ` / `~~~`) and
 * inline code spans so we never rewrite documentation examples.
 */
function findCodeRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const lines = content.split('\n');
  let offset = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineEnd = offset + line.length;
    const trimmed = line.replace(/\r$/, '');
    const m = trimmed.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!fenceChar) {
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        fenceStart = offset;
      } else {
        // Inline code spans on non-fenced line
        let pos = 0;
        while (pos < trimmed.length) {
          if (trimmed[pos] === '`') {
            let ticks = 1;
            while (pos + ticks < trimmed.length && trimmed[pos + ticks] === '`') ticks++;
            const closer = trimmed.indexOf('`'.repeat(ticks), pos + ticks);
            if (closer !== -1) {
              ranges.push([offset + pos, offset + closer + ticks]);
              pos = closer + ticks;
              continue;
            }
          }
          pos++;
        }
      }
    } else if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && trimmed.slice(m[0].length).trim() === '') {
      ranges.push([fenceStart, lineEnd]);
      fenceChar = '';
      fenceLen = 0;
      fenceStart = -1;
    }
    offset = lineEnd + 1;
  }
  if (fenceStart >= 0) {
    ranges.push([fenceStart, content.length]);
  }
  return ranges;
}

function isInsideRanges(pos: number, ranges: Array<[number, number]>): boolean {
  for (const [s, e] of ranges) {
    if (pos >= s && pos < e) return true;
  }
  return false;
}

/**
 * Scan Markdown `![alt](url)` and HTML `<img src="url">` references in `content`
 * and return every local image whose file currently sits outside `targetDir`.
 */
export function findConsolidatableImages(
  content: string,
  notePath: string,
  targetDir: string,
  _urlPrefix: string,
  previousNotePath?: string,
): ConsolidateCandidate[] {
  const candidates: ConsolidateCandidate[] = [];
  const codeRanges = findCodeRanges(content);
  const preferWin = detectSep(notePath) === '\\';
  const relativeBaseDir = dirnameOf(previousNotePath || notePath);

  // 1) Markdown images: ![alt](<url> "title") or ![alt](url "title")
  const mdRe = /!\[[^\]]*\]\(([ \t]*(?:<([^>\r\n]+)>|([^\s)\r\n]+)))(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(content)) !== null) {
    if (isInsideRanges(m.index, codeRanges)) continue;
    const isAngle = m[2] !== undefined;
    const rawUrl = (isAngle ? m[2] : m[3]) ?? '';
    if (!rawUrl || REMOTE_OR_SPECIAL_RE.test(rawUrl)) continue;

    const decoded = stripFileSchemeAndDecode(rawUrl);
    if (!decoded) continue;
    const resolvedPosix = isAbsoluteFsPath(decoded)
      ? normalizePosix(decoded)
      : joinNormalized(relativeBaseDir, decoded);

    if (isAlreadyInTargetDir(resolvedPosix, targetDir)) continue;
    // Only consolidate recognizable image files (or temp files dropped into solomd temp)
    const fname = basenameOf(resolvedPosix);
    if (!fname || (!IMAGE_EXT_RE.test(fname) && !isTempImagePath(resolvedPosix))) continue;

    // Exact span of `<url>` or `url` inside the match
    const parenIdx = content.indexOf('](', m.index) + 2;
    const leadingWsLen = m[1].length - (isAngle ? rawUrl.length + 2 : rawUrl.length);
    const replaceStart = parenIdx + leadingWsLen;
    const replaceEnd = parenIdx + m[1].length;

    candidates.push({
      rawUrl,
      resolvedSourcePath: toOsPath(resolvedPosix, preferWin),
      filename: fname,
      isTempPath: isTempImagePath(resolvedPosix),
      replaceStart,
      replaceEnd,
      wasAngleBracketed: isAngle,
      kind: 'md',
    });
  }

  // 2) HTML <img ... src="..."> tags
  const htmlRe = /<img\b[^>]*?\bsrc=(["'])([^"'\r\n]+)\1/gi;
  while ((m = htmlRe.exec(content)) !== null) {
    if (isInsideRanges(m.index, codeRanges)) continue;
    const rawUrl = m[2] ?? '';
    if (!rawUrl || REMOTE_OR_SPECIAL_RE.test(rawUrl)) continue;

    const decoded = stripFileSchemeAndDecode(rawUrl);
    if (!decoded) continue;
    const resolvedPosix = isAbsoluteFsPath(decoded)
      ? normalizePosix(decoded)
      : joinNormalized(relativeBaseDir, decoded);

    if (isAlreadyInTargetDir(resolvedPosix, targetDir)) continue;
    const fname = basenameOf(resolvedPosix);
    if (!fname || (!IMAGE_EXT_RE.test(fname) && !isTempImagePath(resolvedPosix))) continue;

    const quote = m[1];
    const srcOffset = m[0].lastIndexOf(`=${quote}${rawUrl}${quote}`) + 2;
    const replaceStart = m.index + srcOffset;
    const replaceEnd = replaceStart + rawUrl.length;

    candidates.push({
      rawUrl,
      resolvedSourcePath: toOsPath(resolvedPosix, preferWin),
      filename: fname,
      isTempPath: isTempImagePath(resolvedPosix),
      replaceStart,
      replaceEnd,
      wasAngleBracketed: false,
      kind: 'html',
    });
  }

  candidates.sort((a, b) => a.replaceStart - b.replaceStart);
  return candidates;
}

function formatMarkdownDest(url: string): string {
  // Match cm-image-paste.ts: wrap in `<...>` when the path contains spaces or parens.
  return /[\s()]/.test(url) ? `<${url}>` : url;
}

/**
 * Rewrite all consolidated image references in `content` (right-to-left splice so
 * earlier offsets remain exact) and return `{ content, rewrittenCount }`.
 */
export function rewriteConsolidatedImageLinks(
  content: string,
  candidates: ConsolidateCandidate[],
  results: ConsolidateResultItem[],
  urlPrefix: string,
): { content: string; rewrittenCount: number } {
  const bySource = new Map<string, ConsolidateResultItem>();
  for (const r of results) {
    if (!r.skipped_missing && r.final_name) {
      bySource.set(r.source_path, r);
    }
  }
  const sorted = [...candidates].sort((a, b) => b.replaceStart - a.replaceStart);
  let out = content;
  let rewrittenCount = 0;
  for (const c of sorted) {
    const res = bySource.get(c.resolvedSourcePath);
    if (!res) continue;
    const nextUrl = urlPrefix ? `${urlPrefix}/${res.final_name}` : res.final_name;
    const replacement = c.kind === 'md' ? formatMarkdownDest(nextUrl) : nextUrl;
    out = out.slice(0, c.replaceStart) + replacement + out.slice(c.replaceEnd);
    rewrittenCount += 1;
  }
  return { content: out, rewrittenCount };
}
