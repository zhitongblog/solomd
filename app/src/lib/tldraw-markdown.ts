/**
 * tldraw-markdown.ts — pure, framework-free parse/serialize for the
 * Markdown-backed whiteboard fence.
 *
 * This is a direct port of Tolaria's `src/utils/tldrawMarkdown.ts` fence
 * format so the on-disk bytes are byte-compatible across both apps. A
 * whiteboard lives entirely inside the note's Markdown as a fenced block:
 *
 *     ```tldraw id="<uuid>" height="520" width=""
 *     { ...JSON.stringify(TLStoreSnapshot, null, 2)... }
 *     ```
 *
 * Key invariants ported 1:1 from Tolaria:
 *   - Attributes (`id` / `height` / `width`) live on the fence info string,
 *     NOT in frontmatter — the board is self-describing inline.
 *   - Attribute values are `&quot;`-escaped when serialized and read back via
 *     a tolerant regex that accepts `"…"`, `'…'`, or bare tokens.
 *   - The fence length auto-grows past the longest backtick run inside the
 *     JSON body (`fenceLengthForSnapshot`), so a snapshot containing
 *     backticks can never corrupt the file.
 *   - The body is the pretty-printed snapshot + a trailing newline.
 *
 * NO tldraw import here — this module is the shared, unit-testable string
 * layer used by the editor widget, the preview/export pipeline, and the
 * round-trip checks. It compiles cleanly with or without the tldraw package.
 */

export const TLDRAW_DEFAULT_HEIGHT = '520';

export interface TldrawFence {
  /** Stable board id (the fence `id="…"` attribute). May be '' if absent. */
  boardId: string;
  /** Fence `height="…"` in CSS px (string). Defaults to TLDRAW_DEFAULT_HEIGHT. */
  height: string;
  /** Fence `width="…"`; '' means "full width / auto". */
  width: string;
  /** Pretty-printed `JSON.stringify(TLStoreSnapshot, null, 2)` body (no trailing newline). */
  snapshot: string;
}

interface FenceAttributeRequest {
  info: string;
  name: 'height' | 'id' | 'width';
}

/**
 * Read a single attribute off a fence info string. Ported from Tolaria:
 * accepts double-quoted, single-quoted, or bare values, returns '' if
 * the attribute is absent.
 */
export function readFenceAttribute({ info, name }: FenceAttributeRequest): string {
  for (const match of info.matchAll(/\b([A-Za-z][\w-]*)=(?:"([^"]*)"|'([^']*)'|([^\s]+))/gu)) {
    if (match[1] === name) {
      return decodeFenceAttribute(match[2] ?? match[3] ?? match[4] ?? '');
    }
  }
  return '';
}

function decodeFenceAttribute(value: string): string {
  return value.replace(/&quot;/gu, '"');
}

function escapeFenceAttribute(value: string): string {
  return value.replace(/"/gu, '&quot;');
}

/**
 * Compute the fence length: at least 3 backticks, always one more than the
 * longest backtick run inside the snapshot body. Ported 1:1 from Tolaria's
 * `fenceLengthForSnapshot` so a board whose JSON contains backticks (e.g. a
 * text shape with code) never breaks out of its fence.
 */
export function fenceLengthForSnapshot(snapshot: string): number {
  const longestRun = Math.max(
    0,
    ...Array.from(snapshot.matchAll(/`+/gu), (m) => m[0].length),
  );
  return Math.max(3, longestRun + 1);
}

function fenceMetadata({ boardId, height, width }: Omit<TldrawFence, 'snapshot'>): string {
  const attributes: string[] = [];
  if (boardId) attributes.push(`id="${escapeFenceAttribute(boardId)}"`);
  if (height) attributes.push(`height="${escapeFenceAttribute(height)}"`);
  // width is always emitted (even empty) to mirror Tolaria's default board
  // header `width=""`, which keeps round-trips byte-stable.
  attributes.push(`width="${escapeFenceAttribute(width)}"`);
  return attributes.length > 0 ? ` ${attributes.join(' ')}` : '';
}

/**
 * Serialize a whiteboard back to its exact on-disk fence. Mirrors Tolaria's
 * `tldrawFenceSource`: opening fence + ` tldraw` + attributes, the snapshot
 * body, a trailing newline, then the closing fence.
 */
export function serializeTldrawFence(fence: TldrawFence): string {
  const snapshot = fence.snapshot.trim() || '{}';
  const ticks = '`'.repeat(fenceLengthForSnapshot(snapshot));
  const metadata = fenceMetadata({
    boardId: fence.boardId,
    height: fence.height || TLDRAW_DEFAULT_HEIGHT,
    width: fence.width,
  });
  const body = snapshot.endsWith('\n') ? snapshot : `${snapshot}\n`;
  return `${ticks}tldraw${metadata}\n${body}${ticks}`;
}

/**
 * True when `info` (the text after the opening backticks) names a tldraw
 * fence. Tolerant of leading/trailing whitespace and case.
 */
export function isTldrawFenceInfo(info: string): boolean {
  const [language = ''] = info.trim().split(/\s+/u);
  return language.toLowerCase() === 'tldraw';
}

/**
 * Parse a fence's info string + body into a {@link TldrawFence}. `info` is
 * everything after the opening backticks on the fence line (e.g.
 * `tldraw id="…" height="520" width=""`). `body` is the raw text between the
 * fences (the JSON snapshot, possibly with surrounding whitespace).
 *
 * Returns null when `info` is not a tldraw fence.
 */
export function parseTldrawFence(info: string, body: string): TldrawFence | null {
  if (!isTldrawFenceInfo(info)) return null;
  const [, ...infoParts] = info.trim().split(/\s+/u);
  const attrs = infoParts.join(' ');
  return {
    boardId: readFenceAttribute({ info: attrs, name: 'id' }),
    height: readFenceAttribute({ info: attrs, name: 'height' }) || TLDRAW_DEFAULT_HEIGHT,
    width: readFenceAttribute({ info: attrs, name: 'width' }),
    snapshot: body.trim(),
  };
}

/**
 * Validate / normalize a snapshot string. Hand-edited or corrupt JSON falls
 * back to an empty board (`{}`) so the editor never throws on load — the
 * board widget treats `{}` as "fresh empty board". Returns the parsed object
 * on success, or null when the JSON is unusable.
 */
export function parseSnapshotJson(snapshot: string): unknown | null {
  const trimmed = (snapshot || '').trim();
  if (!trimmed || trimmed === '{}') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** Generate a fresh board id. Prefers crypto.randomUUID, falls back to a v4-ish id. */
export function newBoardId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through */
  }
  // RFC4122-ish fallback (not cryptographically strong, fine for a doc id).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/gu, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** An empty board fence snippet (used by the slash command + insert path). */
export function emptyBoardFence(boardId: string = newBoardId()): string {
  return serializeTldrawFence({
    boardId,
    height: TLDRAW_DEFAULT_HEIGHT,
    width: '',
    snapshot: '{}',
  });
}

export interface TldrawFenceMatch extends TldrawFence {
  /** Character offset (in the source) of the opening fence line start. */
  from: number;
  /** Character offset (in the source) just past the closing fence line. */
  to: number;
  /** Character offset of the snapshot body start (first body char). */
  bodyFrom: number;
  /** Character offset of the snapshot body end (just past last body char). */
  bodyTo: number;
}

/**
 * Scan a whole Markdown document for every ```tldraw fence. Pure string
 * logic — used by preview/export to locate boards and by the round-trip
 * checks. Honours the variable fence length (3+ backticks): a fence is
 * closed by a line containing the same number of backticks (or more).
 */
export function findTldrawFences(source: string): TldrawFenceMatch[] {
  const matches: TldrawFenceMatch[] = [];
  const lines = source.split('\n');
  // Precompute the char offset at the start of each line.
  const lineStart: number[] = new Array(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStart[i] = acc;
    acc += lines[i].length + 1; // +1 for the '\n' separator
  }
  const OPEN_RE = /^(\s*)(`{3,})\s*(tldraw\b[^\n]*)$/iu;
  let i = 0;
  while (i < lines.length) {
    const m = OPEN_RE.exec(lines[i]);
    if (!m) {
      i++;
      continue;
    }
    const fenceTicks = m[2].length;
    const info = m[3];
    const CLOSE_RE = new RegExp(`^\\s*\`{${fenceTicks},}\\s*$`);
    let endLine = i + 1;
    while (endLine < lines.length && !CLOSE_RE.test(lines[endLine])) {
      endLine++;
    }
    if (endLine >= lines.length) {
      // Unclosed fence — stop scanning (matches markdown-it's tolerance).
      break;
    }
    const bodyLines = lines.slice(i + 1, endLine);
    const body = bodyLines.join('\n');
    const parsed = parseTldrawFence(info, body);
    if (parsed) {
      const from = lineStart[i];
      const bodyFrom = lineStart[i + 1] ?? lineStart[i] + lines[i].length + 1;
      const bodyTo =
        bodyLines.length > 0
          ? lineStart[endLine - 1] + lines[endLine - 1].length
          : bodyFrom;
      const to = lineStart[endLine] + lines[endLine].length;
      matches.push({ ...parsed, from, to, bodyFrom, bodyTo });
    }
    i = endLine + 1;
  }
  return matches;
}

const TLDRAW_COLORS: Record<string, string> = {
  black: '#1d1d1d',
  grey: '#9fa8b2',
  'light-violet': '#e085f4',
  violet: '#ae3ec9',
  blue: '#4465e9',
  'light-blue': '#4ba1f1',
  yellow: '#f1ac4b',
  orange: '#e16919',
  green: '#099268',
  'light-green': '#4cb05e',
  'light-red': '#f87777',
  red: '#e03131',
  white: '#ffffff',
};

function escapeSvgXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractTldrawRichText(props: Record<string, unknown>): string {
  if (typeof props.text === 'string' && props.text.trim()) return props.text;
  // tldraw v3/v4 stores ProseMirror-style `richText: { type: 'doc', content: [...] }`
  const rt = props.richText as { content?: unknown[] } | undefined;
  if (!rt || !Array.isArray(rt.content)) return '';
  const lines: string[] = [];
  const walkText = (node: unknown): string => {
    if (!node || typeof node !== 'object') return '';
    const rec = node as { text?: unknown; content?: unknown[] };
    if (typeof rec.text === 'string') return rec.text;
    if (Array.isArray(rec.content)) return rec.content.map(walkText).join('');
    return '';
  };
  for (const para of rt.content) {
    lines.push(walkText(para));
  }
  return lines.join('\n').trim();
}

/**
 * Pure-TS static SVG renderer for a serialized TLStoreSnapshot JSON (#870).
 * Used in DOM-less environments (Node unit tests / SSR) and as an instant
 * fallback whenever the offscreen React tldraw exporter is unavailable or empty.
 */
export function renderTldrawSnapshotSvg(snapshot: string): string {
  const emptySvg =
    '<svg class="solomd-tldraw solomd-tldraw--empty" viewBox="0 0 360 120" width="100%" style="max-width:360px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="352" height="112" rx="8" fill="none" stroke="currentColor" stroke-dasharray="5 4" opacity="0.38"/><text x="180" y="65" text-anchor="middle" fill="currentColor" opacity="0.65" font-size="13" font-family="system-ui, sans-serif">Whiteboard</text></svg>';

  const parsed = parseSnapshotJson(snapshot) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object') return emptySvg;

  // Support both `{ document: { store: { ... } } }` (v3/v4) and `{ store: { ... } }` (v2)
  const docObj =
    parsed.document && typeof parsed.document === 'object'
      ? (parsed.document as Record<string, unknown>)
      : parsed;
  const store =
    docObj.store && typeof docObj.store === 'object'
      ? (docObj.store as Record<string, Record<string, unknown>>)
      : null;
  if (!store) return emptySvg;

  const shapes = Object.entries(store)
    .filter(([k, v]) => k.startsWith('shape:') && v && typeof v === 'object')
    .map(([, v]) => v);
  if (shapes.length === 0) return emptySvg;

  shapes.sort((a, b) => String(a.index || '').localeCompare(String(b.index || '')));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expandBounds = (x: number, y: number, w: number, h: number) => {
    minX = Math.min(minX, x, x + w);
    minY = Math.min(minY, y, y + h);
    maxX = Math.max(maxX, x, x + w);
    maxY = Math.max(maxY, y, y + h);
  };

  for (const sh of shapes) {
    const x = typeof sh.x === 'number' ? sh.x : 0;
    const y = typeof sh.y === 'number' ? sh.y : 0;
    const props = (sh.props && typeof sh.props === 'object' ? sh.props : {}) as Record<string, unknown>;
    const type = String(sh.type || '');
    if (type === 'arrow') {
      const start = (props.start && typeof props.start === 'object' ? props.start : {}) as Record<string, number>;
      const end = (props.end && typeof props.end === 'object' ? props.end : {}) as Record<string, number>;
      expandBounds(x + (start.x || 0), y + (start.y || 0), (end.x || 80) - (start.x || 0), (end.y || 0) - (start.y || 0));
    } else if (type === 'draw' && Array.isArray(props.segments)) {
      let drew = false;
      for (const seg of props.segments as Array<{ points?: Array<{ x?: number; y?: number }> }>) {
        for (const pt of seg?.points || []) {
          if (typeof pt?.x === 'number' && typeof pt?.y === 'number') {
            expandBounds(x + pt.x, y + pt.y, 1, 1);
            drew = true;
          }
        }
      }
      if (!drew) expandBounds(x, y, 80, 40);
    } else if (type === 'line' && props.points && typeof props.points === 'object') {
      const pts = Object.values(props.points as Record<string, { x?: number; y?: number }>);
      for (const pt of pts) {
        if (typeof pt?.x === 'number' && typeof pt?.y === 'number') {
          expandBounds(x + pt.x, y + pt.y, 1, 1);
        }
      }
    } else {
      const w = typeof props.w === 'number' ? props.w : type === 'note' ? 200 : 120;
      const h = typeof props.h === 'number' ? props.h : type === 'note' ? 200 : 60;
      expandBounds(x, y, w, h);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return emptySvg;

  const pad = 24;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const vbW = Math.max(160, Math.ceil(maxX - minX + pad * 2));
  const vbH = Math.max(100, Math.ceil(maxY - minY + pad * 2));

  let hash = 2166136261;
  for (let i = 0; i < snapshot.length; i += Math.max(1, Math.floor(snapshot.length / 64))) {
    hash ^= snapshot.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const arrowId = `tldraw-arrow-${(hash >>> 0).toString(36)}`;

  const body: string[] = [
    `<defs><marker id="${arrowId}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 8 5 L 0 9 z" fill="context-stroke"/></marker></defs>`,
  ];

  for (const sh of shapes) {
    const x = typeof sh.x === 'number' ? sh.x : 0;
    const y = typeof sh.y === 'number' ? sh.y : 0;
    const rot = typeof sh.rotation === 'number' && sh.rotation !== 0 ? (sh.rotation * 180) / Math.PI : 0;
    const op = typeof sh.opacity === 'number' ? Math.max(0.1, Math.min(1, sh.opacity)) : 1;
    const props = (sh.props && typeof sh.props === 'object' ? sh.props : {}) as Record<string, unknown>;
    const type = String(sh.type || '');
    const colorName = String(props.color || 'black');
    const stroke = colorName === 'black' ? 'currentColor' : (TLDRAW_COLORS[colorName] || '#1d1d1d');
    const fillProp = String(props.fill || 'none');
    const fill =
      type === 'note'
        ? '#fff3bf'
        : fillProp === 'solid' || fillProp === 'semi'
          ? (TLDRAW_COLORS[colorName] ? `${TLDRAW_COLORS[colorName]}26` : 'rgba(128,128,128,0.14)')
          : 'none';
    const sw = props.size === 'l' || props.size === 'xl' ? 3.2 : props.size === 's' ? 1.6 : 2.2;
    const dash =
      props.dash === 'dashed'
        ? ' stroke-dasharray="8 6"'
        : props.dash === 'dotted'
          ? ' stroke-dasharray="2 5"'
          : '';
    const label = extractTldrawRichText(props);

    if (type === 'geo' || type === 'note' || type === 'frame') {
      const w = typeof props.w === 'number' ? props.w : type === 'note' ? 200 : 120;
      const h = typeof props.h === 'number' ? props.h : type === 'note' ? 200 : 60;
      const geo = String(props.geo || 'rectangle');
      const rotAttr = rot ? ` transform="rotate(${rot.toFixed(2)} ${x + w / 2} ${y + h / 2})"` : '';
      if (geo === 'ellipse' || geo === 'oval') {
        body.push(
          `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${Math.abs(w) / 2}" ry="${Math.abs(h) / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash} opacity="${op}"${rotAttr}/>`,
        );
      } else if (geo === 'diamond') {
        const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
        body.push(
          `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash} opacity="${op}"${rotAttr}/>`,
        );
      } else {
        body.push(
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${fill}" stroke="${type === 'note' ? '#e6b800' : stroke}" stroke-width="${sw}"${dash} opacity="${op}"${rotAttr}/>`,
        );
      }
      const textStr = label || (type === 'frame' && typeof props.name === 'string' ? props.name : '');
      if (textStr) {
        const lines = textStr.split(/\r?\n/);
        const fs = 15;
        const startY = y + h / 2 - ((lines.length - 1) * fs * 1.25) / 2 + fs * 0.35;
        lines.forEach((ln, idx) => {
          body.push(
            `<text x="${x + w / 2}" y="${startY + idx * fs * 1.25}" text-anchor="middle" fill="${type === 'note' ? '#1d1d1d' : stroke}" font-size="${fs}" font-family="system-ui, sans-serif" opacity="${op}"${rotAttr}>${escapeSvgXml(ln)}</text>`,
          );
        });
      }
    } else if (type === 'arrow') {
      const start = (props.start && typeof props.start === 'object' ? props.start : {}) as Record<string, number>;
      const end = (props.end && typeof props.end === 'object' ? props.end : {}) as Record<string, number>;
      const x1 = x + (start.x || 0);
      const y1 = y + (start.y || 0);
      const x2 = x + (end.x ?? 80);
      const y2 = y + (end.y ?? 0);
      body.push(
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}"${dash} stroke-linecap="round" marker-end="url(#${arrowId})" opacity="${op}"/>`,
      );
      if (label) {
        body.push(
          `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle" fill="${stroke}" font-size="14" font-family="system-ui, sans-serif" opacity="${op}">${escapeSvgXml(label)}</text>`,
        );
      }
    } else if (type === 'draw' && Array.isArray(props.segments)) {
      const dParts: string[] = [];
      for (const seg of props.segments as Array<{ points?: Array<{ x?: number; y?: number }> }>) {
        const pts = (seg?.points || []).filter((p) => typeof p?.x === 'number' && typeof p?.y === 'number');
        pts.forEach((pt, idx) => {
          dParts.push(`${idx === 0 ? 'M' : 'L'} ${(x + (pt.x ?? 0)).toFixed(1)} ${(y + (pt.y ?? 0)).toFixed(1)}`);
        });
      }
      if (dParts.length >= 2) {
        body.push(
          `<path d="${dParts.join(' ')}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash} stroke-linecap="round" stroke-linejoin="round" opacity="${op}"/>`,
        );
      }
    } else if (type === 'line' && props.points && typeof props.points === 'object') {
      const entries = Object.entries(props.points as Record<string, { x?: number; y?: number; index?: string }>)
        .sort((a, b) => String(a[1]?.index || a[0]).localeCompare(String(b[1]?.index || b[0])))
        .map(([, p]) => p)
        .filter((p) => typeof p?.x === 'number' && typeof p?.y === 'number');
      if (entries.length >= 2) {
        const d = entries
          .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${(x + (pt.x ?? 0)).toFixed(1)} ${(y + (pt.y ?? 0)).toFixed(1)}`)
          .join(' ');
        body.push(
          `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash} stroke-linecap="round" stroke-linejoin="round" opacity="${op}"/>`,
        );
      }
    } else if (type === 'text' && label) {
      const fs = props.size === 'xl' ? 28 : props.size === 'l' ? 22 : props.size === 's' ? 14 : 17;
      const lines = label.split(/\r?\n/);
      lines.forEach((ln, idx) => {
        body.push(
          `<text x="${x}" y="${y + fs + idx * fs * 1.25}" fill="${stroke}" font-size="${fs}" font-family="system-ui, sans-serif" opacity="${op}">${escapeSvgXml(ln)}</text>`,
        );
      });
    }
  }

  return `<svg class="solomd-tldraw" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" style="max-width:${vbW}px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg">${body.join('')}</svg>`;
}
