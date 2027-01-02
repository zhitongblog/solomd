/**
 * What a click on a rendered Markdown link does — shared by the preview and
 * the Windows live-edit blocks, so neither can ever let the webview follow
 * the link itself. Following it replaced the whole SoloMD UI with the web
 * page (and on Windows left no way out but right-click → Back).
 *
 *   - wikilink            → resolved in-app (`solomd:wiki-open`)
 *   - `#heading`          → left to the browser (in-page jump)
 *   - http(s) / mailto    → the system browser
 *   - a relative path     → opened against the current file (`openLinkedFile`)
 */
import { openUrl } from '@tauri-apps/plugin-opener';
import { useFiles } from '../composables/useFiles';
import { parseWikilinkTarget } from './obsidian-wikilinks';
import {
  findMdzByWorkFilePath,
  getMdzInfo,
  mdzEntryAbsPath,
  resolveMdzLink,
} from './mdz-links';

/**
 * #1000 — Split an href into its path part and optional decoded `#anchor`.
 */
export function extractHrefFragment(href: string): { pathPart: string; anchor?: string } {
  const raw = String(href ?? '').trim();
  const hashIdx = raw.indexOf('#');
  if (hashIdx < 0) return { pathPart: raw };
  const pathPart = raw.slice(0, hashIdx);
  const rawAnchor = raw.slice(hashIdx + 1);
  if (!rawAnchor) return { pathPart };
  let anchor = rawAnchor;
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    /* keep raw anchor */
  }
  return { pathPart, anchor: anchor.trim() || undefined };
}

/**
 * #380 — Convert a `file://...` URI (e.g. `file:///Users/me/doc.md` or
 * `file:///C:/Users/me/doc.pdf`) into a decoded local filesystem path.
 */
export function fileUrlToLocalPath(href: string): string | null {
  const trimmed = String(href ?? '').trim();
  if (!/^file:/i.test(trimmed)) return null;
  let rest = trimmed.replace(/^file:(?:\/\/(?:localhost)?)?/i, '').replace(/[#?].*$/, '');
  try {
    rest = decodeURIComponent(rest);
  } catch {
    /* keep raw rest */
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(rest)) {
    return rest.slice(1).replace(/\//g, '\\');
  }
  if (/^[a-zA-Z]:[\\/]/.test(rest)) {
    return rest.replace(/\//g, '\\');
  }
  return rest.startsWith('/') ? rest : `/${rest}`;
}

/**
 * #1000 — Parse a local absolute file href (with optional `#heading` anchor):
 *   - `file:///...` URIs
 *   - Windows drive paths (`D:\data\note.md`, `D:/data/note.md`, or markdown-it
 *     percent-encoded `D:%5Cdata%5Cnote.md`)
 *   - Windows UNC paths (`\\server\share\note.md` or `%5C%5Cserver%5C...`)
 *   - POSIX absolute paths (`/Users/me/note.md`, excluding `//protocol-relative`)
 */
export function localPathFromHref(href: string): { path: string; anchor?: string } | null {
  const trimmed = String(href ?? '').trim();
  if (!trimmed) return null;
  const { pathPart, anchor } = extractHrefFragment(trimmed);
  const fileTarget = fileUrlToLocalPath(trimmed);
  if (fileTarget) return { path: fileTarget, anchor };
  // Strip raw `?query` BEFORE decoding so percent-encoded `%3F` stays part of the filename.
  const withoutQuery = pathPart.replace(/\?.*$/, '');
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    /* keep raw withoutQuery */
  }
  if (/^[a-zA-Z]:[\\/]/.test(decoded)) {
    return { path: decoded.replace(/\//g, '\\'), anchor };
  }
  if (/^\\\\[^\\]/.test(decoded)) {
    return { path: decoded.replace(/\//g, '\\'), anchor };
  }
  if (decoded.startsWith('/') && !decoded.startsWith('//')) {
    return { path: decoded, anchor };
  }
  return null;
}

let pendingAnchorJumpSeq = 0;
let pendingAnchorJumpTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPendingAnchorJump(): void {
  pendingAnchorJumpSeq += 1;
  if (pendingAnchorJumpTimer) {
    clearTimeout(pendingAnchorJumpTimer);
    pendingAnchorJumpTimer = null;
  }
}

function beginAnchorJump(): number {
  const seq = ++pendingAnchorJumpSeq;
  if (pendingAnchorJumpTimer) {
    clearTimeout(pendingAnchorJumpTimer);
    pendingAnchorJumpTimer = null;
  }
  return seq;
}

function scheduleAnchorJumpAfterOpen(
  seq: number,
  targetPath: string,
  anchor?: string,
  paneId?: string,
) {
  const clean = (anchor || '').trim();
  if (!clean || seq !== pendingAnchorJumpSeq || typeof window === 'undefined') return;
  const fire = () => {
    if (seq !== pendingAnchorJumpSeq) return;
    window.dispatchEvent(
      new CustomEvent('solomd:anchor-goto', {
        detail: { anchor: clean, highlight: true, paneId, decoded: true, targetPath },
      }),
    );
  };
  const raf = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : (cb: () => void) => setTimeout(cb, 0);
  raf(() => {
    if (seq !== pendingAnchorJumpSeq) return;
    fire();
    pendingAnchorJumpTimer = setTimeout(() => {
      pendingAnchorJumpTimer = null;
      fire();
    }, 120);
  });
}

function openLocalFileWithAnchor(targetPath: string, anchor?: string, paneId?: string) {
  const seq = beginAnchorJump();
  useFiles()
    .openLinkedFile(targetPath, { bypassNewWindow: true })
    .then((opened) => {
      if (opened !== true || seq !== pendingAnchorJumpSeq) return;
      if (shouldJumpToAnchorForPath(targetPath, anchor)) {
        scheduleAnchorJumpAfterOpen(seq, targetPath, anchor, paneId);
      }
    })
    .catch((err) => {
      console.warn('[link] openLinkedFile failed:', targetPath, err);
    });
}

/**
 * #942 — Resolve `href` against the current file, treating a file extracted
 * from an `.mdz` as an archive member (archive-relative links stay inside the
 * archive and open through `openMdzEntry`; links that climb out open the host
 * file next to the archive). Returns false when `filePath` is not inside an
 * archive so callers fall back to ordinary relative-path handling.
 */
function openArchiveRelativeLink(href: string, filePath: string, paneId?: string): boolean {
  const mdz = findMdzByWorkFilePath(filePath);
  if (!mdz) return false;
  const resolved = resolveMdzLink(mdz.info.archivePath, mdz.entry, href, mdz.info.files);
  if (resolved.kind === 'internal') {
    const seq = beginAnchorJump();
    const absTarget = mdzEntryAbsPath(mdz.info, resolved.entry);
    useFiles()
      .openMdzEntry(mdz.info.archivePath, resolved.entry)
      .then((opened) => {
        if (opened !== true || seq !== pendingAnchorJumpSeq) return;
        if (shouldJumpToAnchorForPath(absTarget, resolved.fragment)) {
          scheduleAnchorJumpAfterOpen(seq, absTarget, resolved.fragment, paneId);
        }
      })
      .catch((err) => {
        console.warn('[link] openMdzEntry failed:', resolved.entry, err);
      });
    return true;
  }
  if (resolved.kind === 'host') {
    openLocalFileWithAnchor(resolved.path, resolved.fragment, paneId);
    return true;
  }
  if (resolved.kind === 'archive') {
    const openArchive = getMdzInfo(resolved.archive);
    if (openArchive) {
      void useFiles().openMdzEntry(resolved.archive, resolved.entry);
    } else {
      // The target archive is not open yet: open its entry point first, then
      // switch to the linked member once extraction has populated the cache.
      void useFiles()
        .openPath(resolved.archive, { bypassNewWindow: true })
        .then((opened) => {
          if (opened === true) void useFiles().openMdzEntry(resolved.archive, resolved.entry);
        })
        .catch(() => {});
    }
    return true;
  }
  console.warn('[link] unresolved archive link:', href, resolved.reason);
  return true;
}

function shouldJumpToAnchorForPath(path: string, anchor?: string): boolean {
  return !!anchor && /\.(?:md|markdown|mdx|txt)$/i.test(path);
}

/**
 * Handle a click that landed on (or inside) `anchor`. Returns true when the
 * click was consumed — the caller's event has been prevented.
 */
export function openRenderedLink(anchor: Element, e: Event, filePath?: string | null): boolean {
  // Wikilink (F1, v2.0 / #825): intercept and dispatch resolution + optional
  // `#heading` / `#^blockid` anchor to App.vue.
  if (anchor.classList.contains('md-wikilink')) {
    const target = anchor.getAttribute('data-wikilink-target') || '';
    const heading = anchor.getAttribute('data-wikilink-heading') || undefined;
    if (!target && !heading) return false;
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(
      new CustomEvent('solomd:wiki-open', { detail: { target, heading } }),
    );
    return true;
  }
  const href =
    anchor.getAttribute('href') ||
    anchor.getAttribute('xlink:href') ||
    anchor.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') ||
    null;
  if (!href) return false;
  // #667 — In-page anchor jumps (`#heading`) across Live Edit, Source, Split & Preview.
  if (href.startsWith('#')) {
    e.preventDefault();
    e.stopPropagation();
    const paneId = (anchor.closest('[data-pane-id]') as HTMLElement | null)?.dataset.paneId;
    window.dispatchEvent(
      new CustomEvent('solomd:anchor-goto', { detail: { anchor: href.slice(1), paneId } }),
    );
    return true;
  }
  e.preventDefault();
  e.stopPropagation();
  // #380 / #1000 — `file:///...` URIs and bare/encoded absolute local paths
  // (e.g. `D:\data\note.md`, `D:%5Cdata%5Cnote.md#标题`, `\\server\share\doc.pdf`).
  const paneId = (anchor.closest('[data-pane-id]') as HTMLElement | null)?.dataset.paneId;
  const localTarget = localPathFromHref(href);
  if (localTarget) {
    openLocalFileWithAnchor(localTarget.path, localTarget.anchor, paneId);
    return true;
  }
  // External URL: open in system browser
  if (/^(https?|mailto|tel):/i.test(href)) {
    openUrl(href).catch((err) => {
      console.warn('[link] openUrl failed:', href, err);
    });
    return true;
  }
  // Relative path: resolve against current file's directory. #163-followup —
  // route through openLinkedFile so a link to a PDF / Office / etc. opens with
  // the OS default app (when openLinkedFilesExternally is on) instead of being
  // converted to Markdown; md / text / images still open in-app.
  if (filePath) {
    if (openArchiveRelativeLink(href, filePath, paneId)) return true;
    const resolved = resolveRelativePath(filePath, href);
    const { anchor: relAnchor } = extractHrefFragment(href);
    openLocalFileWithAnchor(resolved, relAnchor, paneId);
  }
  return true;
}

/**
 * #116 — resolve a relative markdown link against the current file's path.
 * Robust to (a) Windows back-slash separators, (b) percent-encoded hrefs
 * (CJK filenames / spaces are URL-encoded by the renderer), and (c) `../` /
 * `./` traversal. The result is emitted in the base path's separator style so
 * the Rust side opens it on every platform.
 */
export interface MarkdownLinkMatch {
  href: string;
  wikilink?: boolean;
}

/**
 * Find a Markdown link (`[label](url)`, `[[wikilink]]`, `<https://...>`, or bare
 * `https?://...` URL) covering offset `pos` in `doc`. Excludes image links
 * (`![alt](src)`).
 */
export function findMarkdownLinkAt(doc: string, pos: number): MarkdownLinkMatch | null {
  if (pos < 0 || pos > doc.length) return null;
  const lineStart = pos > 0 ? doc.lastIndexOf('\n', pos - 1) + 1 : 0;
  let lineEnd = doc.indexOf('\n', pos);
  if (lineEnd < 0) lineEnd = doc.length;
  const line = doc.slice(lineStart, lineEnd);
  const col = pos - lineStart;

  // 1. Wikilinks: `[[target]]` or `[[target|alias]]`
  const wikiRe = /\[\[([^[\]|]+?)(?:\|[^[\]]*?)?\]\]/g;
  for (let m = wikiRe.exec(line); m; m = wikiRe.exec(line)) {
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      const target = m[1].trim();
      if (target) return { href: target, wikilink: true };
    }
  }

  // 2. Inline Markdown links: `[label](url)` or `[label](<url> "title")` (not `![alt](src)`)
  const mdLinkRe = /(!?)\[(?:\\.|[^[\]\\])*\]\(\s*(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  for (let m = mdLinkRe.exec(line); m; m = mdLinkRe.exec(line)) {
    if (m[1] === '!') continue;
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      const href = (m[2] ?? m[3] ?? '').trim();
      if (href) return { href };
    }
  }

  // 3. Angle-bracket autolinks: `<https://...>`, `<mailto:...>`, or `<file://...>`
  const autoRe = /<((?:https?|mailto|tel|file):[^>\s]+)>/gi;
  for (let m = autoRe.exec(line); m; m = autoRe.exec(line)) {
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      return { href: m[1] };
    }
  }

  // 4. Bare URLs: `https://...`, `http://...`, or `file:///...`
  const bareUrlRe = /(?:https?|file):\/\/[^\s<>()[\]"'`]+/gi;
  for (let m = bareUrlRe.exec(line); m; m = bareUrlRe.exec(line)) {
    const raw = m[0].replace(/[.,;:!?]+$/, '');
    const start = m.index;
    const end = start + raw.length;
    if (col >= start && col <= end) {
      return { href: raw };
    }
  }

  return null;
}

/**
 * Open a parsed Markdown link target (`href` or `wikilink`) using the same
 * routing as `openRenderedLink`.
 */
export function openMarkdownHref(
  href: string,
  filePath?: string | null,
  wikilink = false,
  paneId?: string,
): boolean {
  if (wikilink) {
    if (!href) return false;
    const parsed = parseWikilinkTarget(href);
    if (!parsed.target && !parsed.heading) return false;
    window.dispatchEvent(
      new CustomEvent('solomd:wiki-open', {
        detail: { target: parsed.target, heading: parsed.heading },
      }),
    );
    return true;
  }
  if (!href) return false;
  if (href.startsWith('#')) {
    window.dispatchEvent(
      new CustomEvent('solomd:anchor-goto', { detail: { anchor: href.slice(1), paneId } }),
    );
    return true;
  }
  const localTarget = localPathFromHref(href);
  if (localTarget) {
    openLocalFileWithAnchor(localTarget.path, localTarget.anchor, paneId);
    return true;
  }
  if (/^(https?|mailto|tel):/i.test(href)) {
    openUrl(href).catch((err) => {
      console.warn('[link] openUrl failed:', href, err);
    });
    return true;
  }
  if (filePath) {
    if (openArchiveRelativeLink(href, filePath, paneId)) return true;
    const resolved = resolveRelativePath(filePath, href);
    const { anchor: relAnchor } = extractHrefFragment(href);
    openLocalFileWithAnchor(resolved, relAnchor, paneId);
    return true;
  }
  return false;
}

export function resolveRelativePath(basePath: string, href: string): string {
  // Strip any #fragment / ?query the anchor may carry, then decode.
  let rel = href.replace(/[#?].*$/, '');
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* malformed encoding — fall back to the raw href */
  }
  const winStyle = basePath.includes('\\') && !basePath.includes('/');
  const sepCh = winStyle ? '\\' : '/';
  // #138 — a UNC path (`\\server\share\…`, or WSL's `\\wsl$\Ubuntu\…` /
  // `\\wsl.localhost\…`) starts with a DOUBLE separator. Splitting on
  // `[\\/]+` collapses that pair into one match, so a naive join emits a
  // single leading `\` — an invalid path that Rust's `fs::read` rejects with
  // os error 3. Detect it and restore the second leading separator.
  const isUnc = /^[\\/]{2}/.test(basePath);
  // Directory segments of the current file (drop the file name itself).
  const segs = basePath.split(/[\\/]+/);
  segs.pop();
  for (const part of rel.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segs.length > 1) segs.pop();
      continue;
    }
    segs.push(part);
  }
  const joined = segs.join(sepCh);
  return isUnc ? sepCh + joined : joined;
}
