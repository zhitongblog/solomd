/**
 * Full-text search over an Android SAF folder (A12, 5.0 round 2). The Rust
 * `search_in_dir` walks real paths and returned nothing for `saf:` ones, so a
 * picked folder could not be searched at all. This mirrors search.rs — same
 * extensions, same skipped names, case-insensitive line match, 200-char
 * snippets, same cap — over the SAF list/read commands. The I/O is injected
 * so the walk is unit-testable.
 */
export interface SafSearchHit {
  file: string;
  line: number;
  snippet: string;
}

export interface SearchQueryOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  wholeWord?: boolean;
}

interface Entry {
  name: string;
  path: string;
  is_dir: boolean;
}

const ALLOWED_EXT = new Set(['md', 'markdown', 'mdown', 'mkd', 'txt']);
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', 'dist']);

function isCjkChar(c: string): boolean {
  const cp = c.codePointAt(0) ?? 0;
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0x20000 && cp <= 0x2ceaf)
  );
}

function isLatinWordChar(c: string): boolean {
  if (!c || isCjkChar(c)) return false;
  return /[\p{L}\p{N}_]/u.test(c);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildLineMatcher(
  query: string,
  options?: SearchQueryOptions,
): ((line: string) => boolean) | null {
  if (!query) return null;
  const caseSensitive = Boolean(options?.caseSensitive);
  const useRegex = Boolean(options?.regex);
  const wholeWord = Boolean(options?.wholeWord);

  if (!useRegex && !wholeWord) {
    if (caseSensitive) return (line) => line.includes(query);
    const needle = query.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }

  let re: RegExp;
  try {
    const src = useRegex ? query : escapeRe(query);
    re = new RegExp(src, caseSensitive ? 'gu' : 'giu');
  } catch {
    return null;
  }

  return (line: string) => {
    re.lastIndex = 0;
    if (!wholeWord) return re.test(line);
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const first = [...m[0]][0] ?? '';
      const last = [...m[0]].pop() ?? first;
      const start = m.index;
      const end = start + m[0].length;
      const prev = start > 0 ? [...line.slice(0, start)].pop() ?? '' : '';
      const next = end < line.length ? [...line.slice(end)][0] ?? '' : '';
      const leftOk = !isLatinWordChar(first) || !isLatinWordChar(prev);
      const rightOk = !isLatinWordChar(last) || !isLatinWordChar(next);
      if (leftOk && rightOk) return true;
    }
    return false;
  };
}

export function searchTextLines(
  filePath: string,
  content: string,
  query: string,
  options?: SearchQueryOptions,
  maxResults = 200,
): SafSearchHit[] {
  const matcher = buildLineMatcher(query, options);
  if (!matcher) return [];
  const lines = content.split(/\r?\n/);
  const hits: SafSearchHit[] = [];
  for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
    if (matcher(lines[i])) {
      hits.push({
        file: filePath,
        line: i + 1,
        snippet: [...lines[i]].slice(0, 200).join(''),
      });
    }
  }
  return hits;
}

export async function searchSafTree(
  root: string,
  query: string,
  maxResults: number,
  list: (dir: string) => Promise<Entry[]>,
  read: (file: string) => Promise<string>,
  options?: SearchQueryOptions,
): Promise<SafSearchHit[]> {
  const matcher = buildLineMatcher(query, options);
  const hits: SafSearchHit[] = [];
  if (!matcher) return hits;
  const queue = [root];
  while (queue.length && hits.length < maxResults) {
    const dir = queue.shift()!;
    let entries: Entry[];
    try {
      entries = await list(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (hits.length >= maxResults) break;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      if (e.is_dir) {
        queue.push(e.path);
        continue;
      }
      const ext = (e.name.split('.').pop() || '').toLowerCase();
      if (!e.name.includes('.') || !ALLOWED_EXT.has(ext)) continue;
      let content: string;
      try {
        content = await read(e.path);
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      const perFileCap = maxResults >= 50 ? 25 : maxResults;
      let fileHits = 0;
      for (let i = 0; i < lines.length && hits.length < maxResults && fileHits < perFileCap; i++) {
        if (matcher(lines[i])) {
          hits.push({ file: e.path, line: i + 1, snippet: [...lines[i]].slice(0, 200).join('') });
          fileHits += 1;
        }
      }
    }
  }
  return hits;
}
