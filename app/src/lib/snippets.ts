/**
 * #653 — User-defined Snippets (代码片段) with variable expansion, selection
 * wrapping (`%%` / `${sel}`), cursor placement (`@@`), and recently-used pinning.
 */

export interface SnippetItem {
  id: string;
  name: string;
  description?: string;
  content: string;
  category?: string;
  updatedAt: number;
}

export interface SnippetExpandContext {
  selection: string;
  filebase: string;
  title: string;
  filebaseprev: string;
  filebasenext: string;
  /** #811 — Current device ID (formatted as 8-char uppercase for `${uuid}`). */
  uuid?: string;
  now?: Date;
}

export interface ExpandedSnippet {
  /** Final text with `@@` stripped. */
  text: string;
  /** Caret offset inside `text` where `@@` appeared, or `text.length` if absent. */
  cursorOffset: number;
}

const STORAGE_KEY = 'solomd.snippets.v1';

const EN_WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const CN_WEEKDAYS = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
];

export const DEFAULT_SNIPPETS: SnippetItem[] = [
  {
    id: 'builtin-alert-info',
    name: 'Note · 信息提示块 (HTML)',
    category: 'Alert',
    content:
      '<div style="display:flex;gap:12px;padding:14px 16px;margin:16px 0;border-left:4px solid #185FA5;border-radius:6px;background:#E6F1FB;font-size:14px;line-height:1.6;color:#2C2C2A;"><span style="flex:0 0 auto;color:#185FA5;font-size:18px;line-height:1.4;">📖</span><div><div style="font-weight:600;color:#0C447C;margin-bottom:4px;">Note · 说明</div><div>%%@@</div></div></div>\n',
    updatedAt: 1,
  },
  {
    id: 'builtin-alert-warning',
    name: 'Warning · 警告提示块 (:::alert-warning)',
    category: 'Alert',
    content: ':::alert-warning 注意\n%%@@\n:::\n',
    updatedAt: 1,
  },
  {
    id: 'builtin-alert-danger',
    name: 'Danger · 危险提示块 (:::alert-danger)',
    category: 'Alert',
    content: ':::alert-danger 警告\n%%@@\n:::\n',
    updatedAt: 1,
  },
  {
    id: 'builtin-prev-next-links',
    name: '上下篇双链导航',
    category: 'Navigation',
    content: '上一篇：[[${filebaseprev}]] | 下一篇：[[${filebasenext}]]@@\n',
    updatedAt: 1,
  },
  {
    id: 'builtin-date-header',
    name: '日期时间戳头',
    category: 'Meta',
    content: '> ${date} ${weekdaycn} ${time} · ${filebase}\n\n%%@@',
    updatedAt: 1,
  },
];

export const SNIPPET_VARIABLES: Array<{ token: string; descZh: string; descEn: string }> = [
  { token: '%%', descZh: '选中内容（等价 ${sel}）', descEn: 'Selected text (alias of ${sel})' },
  { token: '@@', descZh: '插入后光标落点', descEn: 'Caret position after insert' },
  { token: '${sel}', descZh: '主编辑器中选中的内容', descEn: 'Selected text in editor' },
  { token: '${filebase}', descZh: '当前笔记文件名（不含扩展名）', descEn: 'Current note basename' },
  { token: '${title}', descZh: '当前笔记第 1 个一级标题', descEn: 'First H1 heading in note' },
  { token: '${filebaseprev}', descZh: '导航树前一个笔记文件名', descEn: 'Previous note basename in tree' },
  { token: '${filebasenext}', descZh: '导航树后一个笔记文件名', descEn: 'Next note basename in tree' },
  { token: '${date}', descZh: '当前日期 YYYY-MM-DD', descEn: 'Current date YYYY-MM-DD' },
  { token: '${time}', descZh: '当前时间 HH:MM:SS', descEn: 'Current time HH:MM:SS' },
  { token: '${ts}', descZh: '14 位时间戳 YYYYMMDDHHMMSS', descEn: '14-digit timestamp' },
  { token: '${year}', descZh: '4 位年份', descEn: '4-digit year' },
  { token: '${mm}', descZh: '2 位月份 (01-12)', descEn: '2-digit month' },
  { token: '${dd}', descZh: '2 位日期 (01-31)', descEn: '2-digit day' },
  { token: '${weekday}', descZh: '英文星期', descEn: 'English weekday' },
  { token: '${weekdaycn}', descZh: '中文星期', descEn: 'Chinese weekday' },
  { token: '${uuid}', descZh: '当前设备 ID（8 位大写）', descEn: 'Current device ID (8-char uppercase)' },
];

/**
 * #811 — Format the machine-local Device ID for `${uuid}` watermarks:
 * uses the same 8-char Device ID shown in Settings, normalized to UPPERCASE.
 */
export function formatSnippetDeviceUuid(deviceId: string | null | undefined): string {
  const trimmed = (deviceId ?? '').trim();
  if (!trimmed) return '';
  return trimmed.slice(0, 8).toUpperCase();
}

export function extractFirstH1Title(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line.trim());
    if (m) return m[1].trim();
  }
  return '';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Expand a snippet template with all #653 built-in variables, `%%` / `${sel}`
 * selection wrapping, and `@@` caret positioning.
 */
export function expandSnippet(
  template: string,
  ctx: SnippetExpandContext,
): ExpandedSnippet {
  const now = ctx.now ?? new Date();
  const year = String(now.getFullYear());
  const m = String(now.getMonth() + 1);
  const mm = pad2(now.getMonth() + 1);
  const d = String(now.getDate());
  const dd = pad2(now.getDate());
  const H = String(now.getHours());
  const HH = pad2(now.getHours());
  const M = String(now.getMinutes());
  const MM = pad2(now.getMinutes());
  const S = String(now.getSeconds());
  const SS = pad2(now.getSeconds());

  const vars: Record<string, string> = {
    sel: ctx.selection,
    filebase: ctx.filebase,
    year,
    m,
    mm,
    d,
    dd,
    date: `${year}-${mm}-${dd}`,
    weekday: EN_WEEKDAYS[now.getDay()] ?? '',
    weekdaycn: CN_WEEKDAYS[now.getDay()] ?? '',
    H,
    HH,
    M,
    MM,
    S,
    SS,
    time: `${HH}:${MM}:${SS}`,
    ts: `${year}${mm}${dd}${HH}${MM}${SS}`,
    title: ctx.title,
    filebaseprev: ctx.filebaseprev,
    filebasenext: ctx.filebasenext,
    uuid: formatSnippetDeviceUuid(ctx.uuid),
  };

  // Replace `%%` (selection alias) and `${varName}` tokens.
  let expanded = template.replace(/%%/g, () => ctx.selection);
  expanded = expanded.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    key in vars ? vars[key] : match,
  );

  // Locate first `@@` caret marker and strip all `@@` markers.
  const caretIdx = expanded.indexOf('@@');
  if (caretIdx >= 0) {
    const text = expanded.replace(/@@/g, '');
    return { text, cursorOffset: caretIdx };
  }
  return { text: expanded, cursorOffset: expanded.length };
}

/** Convert an expanded snippet into SoloMD's `$|$` insertMarkdown payload. */
export function toInsertMarkdownPayload(expanded: ExpandedSnippet): string {
  return (
    expanded.text.slice(0, expanded.cursorOffset) +
    '$|$' +
    expanded.text.slice(expanded.cursorOffset)
  );
}

export interface SnippetsExportEnvelope {
  version: 1;
  exportedAt: string;
  snippets: SnippetItem[];
}

export function serializeSnippetsJson(items: SnippetItem[]): string {
  const payload: SnippetsExportEnvelope = {
    version: 1,
    exportedAt: new Date().toISOString(),
    snippets: items.map((s) => ({
      id: s.id,
      name: s.name,
      ...(s.category ? { category: s.category } : {}),
      content: s.content,
      updatedAt: s.updatedAt,
    })),
  };
  return JSON.stringify(payload, null, 2) + '\n';
}

function normalizeSnippetCandidate(x: unknown, idx: number): SnippetItem | null {
  if (!x || typeof x !== 'object') return null;
  const rec = x as Record<string, unknown>;
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const content = typeof rec.content === 'string' ? rec.content : '';
  if (!name || !content) return null;
  const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
  const id = rawId || `snip-imp-${Date.now()}-${idx}`;
  const rawCategory = typeof rec.category === 'string' ? rec.category.trim() : '';
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
      ? rec.updatedAt
      : Date.now();
  return {
    id,
    name,
    ...(rawCategory ? { category: rawCategory } : {}),
    content,
    updatedAt,
  };
}

/**
 * Parse an exported snippets JSON file. Accepts either SoloMD's versioned
 * envelope (`{ version: 1, snippets: [...] }`) or a bare `SnippetItem[]` array.
 * Returns `null` if the JSON is invalid or does not contain a snippets array.
 */
export function parseImportedSnippetsJson(raw: string): SnippetItem[] | null {
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { snippets?: unknown }).snippets)
        ? (parsed as { snippets: unknown[] }).snippets
        : null;
    if (!list) return null;
    const out: SnippetItem[] = [];
    for (let i = 0; i < list.length; i++) {
      const item = normalizeSnippetCandidate(list[i], i);
      if (item) out.push(item);
    }
    return out;
  } catch {
    return null;
  }
}

export function mergeImportedSnippets(
  existing: SnippetItem[],
  incoming: SnippetItem[],
  mode: 'merge' | 'replace' = 'merge',
): { items: SnippetItem[]; added: number; updated: number; skipped: number } {
  if (mode === 'replace') {
    const deduped: SnippetItem[] = [];
    const seen = new Set<string>();
    for (const s of incoming) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      deduped.push({ ...s });
    }
    return { items: deduped, added: deduped.length, updated: 0, skipped: 0 };
  }

  const next = existing.map((s) => ({ ...s }));
  const byId = new Map<string, number>();
  for (let i = 0; i < next.length; i++) byId.set(next[i].id, i);

  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const item of incoming) {
    const hitIdx = byId.get(item.id);
    if (hitIdx !== undefined) {
      const cur = next[hitIdx];
      if (
        cur.name === item.name &&
        (cur.category || '') === (item.category || '') &&
        cur.content === item.content
      ) {
        skipped += 1;
      } else {
        next[hitIdx] = { ...item, updatedAt: Math.max(cur.updatedAt || 0, item.updatedAt || Date.now()) };
        updated += 1;
      }
      continue;
    }
    // Avoid duplicates when importing a snippet with a different id but identical name & content.
    const dup = next.some(
      (s) =>
        s.name === item.name &&
        (s.category || '') === (item.category || '') &&
        s.content === item.content,
    );
    if (dup) {
      skipped += 1;
      continue;
    }
    next.push({ ...item });
    byId.set(item.id, next.length - 1);
    added += 1;
  }

  return { items: next, added, updated, skipped };
}

function saveSnippetsLocalOnly(items: SnippetItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* quota */
  }
}

/** Mirror snippets to `<app_config_dir>/snippets.json` when running in Tauri. */
export async function mirrorSnippetsToDisk(items: SnippetItem[]): Promise<string | null> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return null;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('write_snippets_file', {
      content: serializeSnippetsJson(items),
    });
  } catch {
    return null;
  }
}

/**
 * Synchronize snippets with `<app_config_dir>/snippets.json` on panel mount:
 * - If `snippets.json` exists on disk, load it (so copying `snippets.json` to a
 *   new machine works out of the box) and update `localStorage`.
 * - If `snippets.json` does not exist yet, migrate the current `localStorage`
 *   snippets to disk automatically.
 */
export async function syncSnippetsWithDisk(
  currentItems?: SnippetItem[],
): Promise<{ items: SnippetItem[]; filePath: string | null; loadedFromDisk: boolean }> {
  const fallback = currentItems ?? loadSnippets();
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return { items: fallback, filePath: null, loadedFromDisk: false };
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<{ path: string; content: string | null }>('read_snippets_file');
    if (res.content !== null) {
      const parsed = parseImportedSnippetsJson(res.content);
      if (parsed) {
        saveSnippetsLocalOnly(parsed);
        return { items: parsed, filePath: res.path, loadedFromDisk: true };
      }
    }
    // First-time migration from localStorage → snippets.json
    const writtenPath = await mirrorSnippetsToDisk(fallback);
    return { items: fallback, filePath: writtenPath ?? res.path, loadedFromDisk: false };
  } catch {
    return { items: fallback, filePath: null, loadedFromDisk: false };
  }
}

export function loadSnippets(): SnippetItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SNIPPETS.map((s) => ({ ...s }));
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (x): x is SnippetItem =>
          x && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.content === 'string',
      );
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_SNIPPETS.map((s) => ({ ...s }));
}

export function saveSnippets(items: SnippetItem[]): void {
  saveSnippetsLocalOnly(items);
  void mirrorSnippetsToDisk(items);
}

/** Move the most recently used snippet to index 0 (auto-pin recent). */
export function pinSnippetToTop(items: SnippetItem[], id: string): SnippetItem[] {
  const idx = items.findIndex((s) => s.id === id);
  if (idx <= 0) return items;
  const next = items.slice();
  const [item] = next.splice(idx, 1);
  next.unshift({ ...item, updatedAt: Date.now() });
  return next;
}
