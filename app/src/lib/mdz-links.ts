/**
 * #942 — MDZip (`.mdz`) archive link resolution and contents cache.
 *
 * Implements the relative-link rules of MDZip spec §9.1–9.5 (see
 * mdzip-spec fixtures/link-resolution-cases.json): a link inside an archive
 * resolves against the current file's archive path; a target that stays in
 * the archive is `internal`, one that climbs past the archive root is a `host`
 * file next to the archive, and anything else is `unresolved`.
 */

export interface MdzArchiveInfo {
  archivePath: string;
  workDir: string;
  entryPoint: string;
  files: string[];
  manifest: string | null;
}

export type MdzLinkResult =
  | { kind: 'internal'; entry: string; fragment?: string }
  | { kind: 'host'; path: string; fragment?: string }
  | { kind: 'archive'; archive: string; entry: string; path: string; fragment?: string }
  | { kind: 'unresolved'; reason: string };

const archiveCache = new Map<string, MdzArchiveInfo>();

function archiveKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function rememberMdzInfo(info: MdzArchiveInfo): void {
  archiveCache.set(archiveKey(info.archivePath), info);
}

export function forgetMdzInfo(archivePath: string): void {
  archiveCache.delete(archiveKey(archivePath));
}

/** Save-As of an open archive moves its cache entry to the new path. */
export function rekeyMdzInfo(oldPath: string, newPath: string): void {
  const oldKey = archiveKey(oldPath);
  const info = archiveCache.get(oldKey);
  if (!info) return;
  archiveCache.delete(oldKey);
  archiveCache.set(archiveKey(newPath), { ...info, archivePath: newPath });
}

export function getMdzInfo(archivePath: string): MdzArchiveInfo | undefined {
  return archiveCache.get(archiveKey(archivePath));
}

/** Absolute path of an extracted archive entry inside the archive work dir. */
export function mdzEntryAbsPath(info: Pick<MdzArchiveInfo, 'workDir'>, entry: string): string {
  const sep = info.workDir.includes('\\') ? '\\' : '/';
  return `${info.workDir.replace(/[/\\]+$/, '')}${sep}${entry.replace(/\//g, sep)}`;
}

export function isMdzMarkdownPath(entry: string): boolean {
  return /\.(?:md|markdown)$/i.test(entry);
}

/** Locate the open archive that owns an extracted work-dir file path, and
 * that file's archive-relative entry name. Returns null outside archives. */
export function findMdzByWorkFilePath(filePath: string): { info: MdzArchiveInfo; entry: string } | null {
  const norm = filePath.replace(/\\/g, '/');
  for (const info of archiveCache.values()) {
    const root = info.workDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root) continue;
    const prefix = root.toLowerCase() + '/';
    if (norm.toLowerCase().startsWith(prefix)) {
      const entry = norm.slice(prefix.length);
      if (entry && info.files.includes(entry)) return { info, entry };
    }
  }
  return null;
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Resolve `href` from `fromEntry` inside the archive at `archivePath`, given
 * the archive's file list (`files`). `archivePath` only supplies the host
 * directory used when the link climbs out of the archive.
 */
export function resolveMdzLink(
  archivePath: string,
  fromEntry: string,
  href: string,
  files: string[],
): MdzLinkResult {
  const raw = String(href ?? '').trim();
  if (!raw) return { kind: 'unresolved', reason: 'invalid' };
  // External URLs and protocol-relative URLs are not archive paths.
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
    return { kind: 'unresolved', reason: 'unsupported' };
  }

  // Split the fragment before any decoding; a `?` inside the fragment stays.
  const hashIdx = raw.indexOf('#');
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const rawFragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
  const fragment = rawFragment ? safeDecode(rawFragment) ?? rawFragment : undefined;

  // Strip the query before the fragment; query-only links mean the same file.
  const qIdx = beforeHash.indexOf('?');
  const pathPart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  if (!pathPart) return { kind: 'internal', entry: fromEntry, ...(fragment ? { fragment } : {}) };

  // Root-relative paths and backslash separators are not valid archive links.
  if (pathPart.startsWith('/') || pathPart.includes('\\')) {
    return { kind: 'unresolved', reason: 'invalid' };
  }
  // A percent-encoded slash (or backslash/NUL) must not create a path step;
  // decode only once, so `%252e%252e` stays a literal segment name.
  if (/%2f|%5c|%00/i.test(pathPart)) return { kind: 'unresolved', reason: 'invalid' };
  const decoded = safeDecode(pathPart);
  if (decoded === null || decoded.includes('\\') || decoded.includes('\0') || decoded.startsWith('/')) {
    return { kind: 'unresolved', reason: 'invalid' };
  }

  const hadTrailingSlash = decoded.endsWith('/');
  const segs = decoded.split('/').filter((s) => s !== '' && s !== '.');

  const sep = archivePath.includes('\\') ? '\\' : '/';
  const hostParts = archivePath.split(/[\\/]/);
  const archiveName = hostParts.pop() ?? '';
  const hostRootLen = hostParts[0] === '' ? 1 : 0;

  // Virtual path stack: host directories + archive file name + entry dirs.
  // The archive file name sits at depth `hostParts.length`, so the first `..`
  // past the archive root steps out to the host directory holding the archive.
  const stack = [...hostParts, archiveName, ...fromEntry.split('/').slice(0, -1).filter(Boolean)];
  let inside = true;
  for (const seg of segs) {
    if (seg === '..') {
      if (inside && stack.length === hostParts.length + 1) {
        stack.pop(); // pop the archive file name — now on the host side
        inside = false;
      } else if (inside) {
        stack.pop();
      } else if (stack.length > hostRootLen) {
        stack.pop();
      } else {
        return { kind: 'unresolved', reason: 'not-found' };
      }
    } else if (inside) {
      stack.push(seg);
    } else {
      stack.push(seg);
    }
  }

  if (inside) {
    if (hadTrailingSlash) return { kind: 'unresolved', reason: 'not-found' };
    const entry = stack.slice(hostParts.length + 1).join('/');
    if (!files.includes(entry)) return { kind: 'unresolved', reason: 'not-found' };
    return { kind: 'internal', entry, ...(fragment ? { fragment } : {}) };
  }
  if (hadTrailingSlash) return { kind: 'unresolved', reason: 'not-found' };

  // A host-side path that passes through an `.mdz` segment names an entry
  // inside that archive rather than a loose file (§9.4). A nested archive
  // (a second `.mdz` below the first) is unsupported.
  const archiveIdx = stack.findIndex((s) => /\.mdz$/i.test(s));
  if (archiveIdx >= 0) {
    const rest = stack.slice(archiveIdx + 1);
    if (rest.some((s) => /\.mdz$/i.test(s))) {
      return { kind: 'unresolved', reason: 'unsupported' };
    }
    const targetArchive = stack.slice(0, archiveIdx + 1).join(sep);
    if (targetArchive.toLowerCase() === archivePath.toLowerCase()) {
      const entry = rest.length > 0 ? rest.join('/') : fromEntry;
      if (!files.includes(entry)) return { kind: 'unresolved', reason: 'not-found' };
      return { kind: 'internal', entry, ...(fragment ? { fragment } : {}) };
    }
    const entry = rest.length > 0 ? rest.join('/') : 'index.md';
    return {
      kind: 'archive',
      archive: targetArchive,
      entry,
      path: stack.join(sep),
      ...(fragment ? { fragment } : {}),
    };
  }

  return {
    kind: 'host',
    path: stack.join(sep),
    ...(fragment ? { fragment } : {}),
  };
}
