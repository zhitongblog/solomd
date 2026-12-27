/**
 * Gitee #IK9BC3 — Excalidraw (`.excalidraw` JSON & ```excalidraw fence)
 * renderer, fence splicer, and helper utilities.
 *
 * Converts Excalidraw JSON scenes (`{ "type": "excalidraw", "elements": [...] }`)
 * into clean, theme-aware vector SVGs for instant lightweight rendering in
 * Preview, Live Edit, and exports, while pairing with `excalidraw-runtime.ts`
 * (lazy-loaded `@excalidraw/excalidraw` React editor) for full interactive
 * visual drawing.
 */

export interface ExcalidrawElement {
  id?: string;
  type: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  angle?: number;
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: string;
  strokeWidth?: number;
  strokeStyle?: 'solid' | 'dashed' | 'dotted' | string;
  roundness?: null | { type: number; value?: number };
  roughness?: number;
  opacity?: number;
  text?: string;
  fontSize?: number;
  textAlign?: 'left' | 'center' | 'right' | string;
  containerId?: string | null;
  fileId?: string | null;
  points?: Array<[number, number]>;
  isDeleted?: boolean;
  version?: number;
}

export interface ExcalidrawBinaryFile {
  id?: string;
  mimeType?: string;
  dataURL?: string;
  created?: number;
}

export interface ExcalidrawScene {
  type?: string;
  version?: number;
  elements: ExcalidrawElement[];
  appState?: Record<string, unknown>;
  files?: Record<string, ExcalidrawBinaryFile>;
}

export interface ExcalidrawFenceMatch {
  /** 0-based ordinal among ```excalidraw fences in the document. */
  index: number;
  /** Optional `id="..."` attribute on the opening fence line ('' if omitted). */
  boardId: string;
  /** Start offset of the opening fence line in `source`. */
  from: number;
  /** End offset of the closing fence line in `source` (excluding trailing `\n`). */
  to: number;
  /** Leading whitespace indentation on the opening fence line. */
  indent: string;
  /** Backticks or tildes used to open the fence (` ``` ` or `~~~`). */
  ticks: string;
  /** Raw info string after opening ticks (e.g. `excalidraw` or `excalidraw id="ex-1"`). */
  info: string;
  /** Unindented raw JSON body inside the fence. */
  body: string;
}

export function isExcalidrawPath(path: string): boolean {
  const lower = (path || '').toLowerCase();
  return (
    lower.endsWith('.excalidraw') ||
    lower.endsWith('.excalidraw.json') ||
    lower.endsWith('.excalidraw.svg') ||
    lower.endsWith('.excalidraw.png')
  );
}

/**
 * True for JSON-backed standalone Excalidraw scene files (`.excalidraw` /
 * `.excalidraw.json`) that can be opened directly in the interactive canvas.
 */
export function isStandaloneExcalidrawFile(pathOrName?: string | null): boolean {
  const lower = (pathOrName || '').trim().toLowerCase();
  return lower.endsWith('.excalidraw') || lower.endsWith('.excalidraw.json');
}

export function isExcalidrawTab(
  tab?: { filePath?: string | null; fileName?: string | null } | null,
): boolean {
  if (!tab) return false;
  return isStandaloneExcalidrawFile(tab.filePath || tab.fileName);
}

export function newExcalidrawId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `ex-${Date.now().toString(36)}-${rand}`;
}

export function extractExcalidrawFenceId(infoLine: string): string {
  const m = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/i.exec(infoLine || '');
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
}

const EXCALIDRAW_LOCALE_MAP: Record<string, string> = {
  en: 'en',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hant': 'zh-TW',
  'zh-hk': 'zh-HK',
  de: 'de-DE',
  es: 'es-ES',
  fr: 'fr-FR',
  it: 'it-IT',
  ja: 'ja-JP',
  ko: 'ko-KR',
  nl: 'nl-NL',
  pl: 'pl-PL',
  pt: 'pt-PT',
  ru: 'ru-RU',
  sv: 'sv-SE',
  tr: 'tr-TR',
  uk: 'uk-UA',
  ar: 'ar-SA',
  vi: 'vi-VN',
  id: 'id-ID',
  th: 'th-TH',
  hi: 'hi-IN',
  cs: 'cs-CZ',
  he: 'he-IL',
  no: 'nb-NO',
  da: 'da-DK',
  fi: 'fi-FI',
  ca: 'ca-ES',
  ro: 'ro-RO',
  hu: 'hu-HU',
  el: 'el-GR',
  sk: 'sk-SK',
  fa: 'fa-IR',
};

/**
 * Map SoloMD's language setting (`en`, `zh`, `de`, …) to Excalidraw's bundled
 * locale code (`en`, `zh-CN`, `de-DE`, …).
 */
export function excalidrawLangCodeFor(appLang?: string | null): string {
  const key = (appLang || 'en').trim().toLowerCase().replace(/_/g, '-');
  if (EXCALIDRAW_LOCALE_MAP[key]) return EXCALIDRAW_LOCALE_MAP[key];
  const prefix = key.split('-')[0];
  return EXCALIDRAW_LOCALE_MAP[prefix] ?? 'en';
}

/**
 * Scan a Markdown document for every closed ```excalidraw / ~~~excalidraw fence.
 */
export function findExcalidrawFences(source: string): ExcalidrawFenceMatch[] {
  const matches: ExcalidrawFenceMatch[] = [];
  if (!source) return matches;

  const lines = source.split('\n');
  let offset = 0;
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const lineText = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const openMatch = /^(\s*)(`{3,}|~{3,})\s*(excalidraw(?:\b[^\n]*)?)$/i.exec(lineText);
    if (!openMatch) {
      offset += rawLine.length + 1;
      i += 1;
      continue;
    }

    const indent = openMatch[1];
    const ticks = openMatch[2];
    const tickChar = ticks[0];
    const minTicks = ticks.length;
    const info = openMatch[3].trim();
    const from = offset;

    let endI = i + 1;
    let endOffset = offset + rawLine.length + 1;
    let foundClose = false;

    while (endI < lines.length) {
      const nextRaw = lines[endI];
      const nextText = nextRaw.endsWith('\r') ? nextRaw.slice(0, -1) : nextRaw;
      const closeRe = new RegExp(`^\\s*\\${tickChar}{${minTicks},}\\s*$`);
      if (closeRe.test(nextText)) {
        foundClose = true;
        break;
      }
      endOffset += nextRaw.length + 1;
      endI += 1;
    }

    if (!foundClose) break;

    const closeRaw = lines[endI];
    const closeLen = closeRaw.endsWith('\r') ? closeRaw.length - 1 : closeRaw.length;
    const to = endOffset + closeLen;

    const bodyLines: string[] = [];
    for (let k = i + 1; k < endI; k++) {
      const bRaw = lines[k];
      const bText = bRaw.endsWith('\r') ? bRaw.slice(0, -1) : bRaw;
      bodyLines.push(indent && bText.startsWith(indent) ? bText.slice(indent.length) : bText);
    }

    matches.push({
      index: matches.length,
      boardId: extractExcalidrawFenceId(info),
      from,
      to,
      indent,
      ticks,
      info,
      body: bodyLines.join('\n'),
    });

    offset = endOffset + closeRaw.length + 1;
    i = endI + 1;
  }

  return matches;
}

/**
 * Splice an updated Excalidraw JSON scene back into the targeted ```excalidraw
 * fence in `source`, leaving everything outside that fence byte-identical.
 */
export function replaceExcalidrawFence(
  source: string,
  target: {
    fenceIndex: number;
    boardId?: string;
    expectedBody?: string;
  },
  nextSceneJson: string,
): string {
  const fences = findExcalidrawFences(source);
  if (fences.length === 0) return source;

  let chosen: ExcalidrawFenceMatch | undefined;
  const wantedId = (target.boardId || '').trim();
  if (wantedId) {
    chosen = fences.find((f) => f.boardId === wantedId);
  }
  if (!chosen && target.fenceIndex >= 0 && target.fenceIndex < fences.length) {
    const byIdx = fences[target.fenceIndex];
    if (
      target.expectedBody === undefined ||
      fences.length === 1 ||
      byIdx.body.trim() === target.expectedBody.trim()
    ) {
      chosen = byIdx;
    }
  }
  if (!chosen && target.expectedBody !== undefined) {
    const trimmedExpected = target.expectedBody.trim();
    const bodyMatches = fences.filter((f) => f.body.trim() === trimmedExpected);
    if (bodyMatches.length === 1) chosen = bodyMatches[0];
  }
  if (!chosen && fences.length === 1) {
    chosen = fences[0];
  }
  if (!chosen) return source;

  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n';
  const cleanBody = (nextSceneJson || '{}').trim();
  const indentedBody = cleanBody
    .split(/\r?\n/)
    .map((line) => (line ? `${chosen!.indent}${line}` : line))
    .join(lineEnding);

  let ticks = chosen.ticks;
  const tickChar = ticks[0];
  while (cleanBody.includes(ticks)) {
    ticks += tickChar;
  }

  const replacement = `${chosen.indent}${ticks}${chosen.info}${lineEnding}${indentedBody}${lineEnding}${chosen.indent}${ticks}`;
  return source.slice(0, chosen.from) + replacement + source.slice(chosen.to);
}

/**
 * Clean and compact an Excalidraw JSON scene before writing it into Markdown:
 * drops deleted elements and unreferenced binary files while keeping active
 * shapes, canvas background/grid settings, and embedded images intact.
 */
export function compactExcalidrawSceneJson(rawJson: string): string {
  try {
    const parsed = JSON.parse((rawJson || '').trim()) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return rawJson.trim();
    const rawElements = Array.isArray(parsed.elements) ? parsed.elements : [];
    const elements = rawElements.filter(
      (el): el is Record<string, unknown> => Boolean(el && typeof el === 'object' && !(el as { isDeleted?: boolean }).isDeleted),
    );
    const referencedFileIds = new Set<string>();
    for (const el of elements) {
      if (el.type === 'image' && typeof el.fileId === 'string' && el.fileId) {
        referencedFileIds.add(el.fileId);
      }
    }
    const rawAppState =
      parsed.appState && typeof parsed.appState === 'object'
        ? (parsed.appState as Record<string, unknown>)
        : {};
    const appState: Record<string, unknown> = {};
    if (typeof rawAppState.viewBackgroundColor === 'string') {
      appState.viewBackgroundColor = rawAppState.viewBackgroundColor;
    }
    if (typeof rawAppState.gridSize === 'number' || rawAppState.gridSize === null) {
      appState.gridSize = rawAppState.gridSize;
    }
    if (typeof rawAppState.gridModeEnabled === 'boolean') {
      appState.gridModeEnabled = rawAppState.gridModeEnabled;
    }

    const files: Record<string, unknown> = {};
    if (parsed.files && typeof parsed.files === 'object') {
      for (const [fid, fval] of Object.entries(parsed.files as Record<string, unknown>)) {
        if (referencedFileIds.has(fid) && fval && typeof fval === 'object') {
          files[fid] = fval;
        }
      }
    }

    const out: Record<string, unknown> = {
      type: 'excalidraw',
      version: typeof parsed.version === 'number' ? parsed.version : 2,
      elements,
    };
    if (Object.keys(appState).length > 0) out.appState = appState;
    if (Object.keys(files).length > 0) out.files = files;
    return JSON.stringify(out, null, 2);
  } catch {
    return (rawJson || '{}').trim();
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function parseExcalidrawScene(raw: string): ExcalidrawScene | null {
  try {
    const trimmed = (raw || '').trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as Partial<ExcalidrawScene>;
    if (!parsed || typeof parsed !== 'object') return null;
    const rawElements = Array.isArray(parsed.elements) ? parsed.elements : [];
    return {
      type: parsed.type ?? 'excalidraw',
      version: parsed.version ?? 2,
      elements: rawElements.filter(
        (el) => el && !el.isDeleted && typeof el.x === 'number' && typeof el.y === 'number',
      ),
      appState:
        parsed.appState && typeof parsed.appState === 'object'
          ? (parsed.appState as Record<string, unknown>)
          : undefined,
      files:
        parsed.files && typeof parsed.files === 'object'
          ? (parsed.files as Record<string, ExcalidrawBinaryFile>)
          : undefined,
    };
  } catch {
    return null;
  }
}

type ExcalidrawPoint = [number, number];

interface ExcalidrawDrawItem {
  el: ExcalidrawElement;
  x: number;
  y: number;
  w: number;
  h: number;
  points: ExcalidrawPoint[];
  stroke: string;
  fill: string;
  opacity: number;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function validPoints(el: ExcalidrawElement): ExcalidrawPoint[] {
  if (!Array.isArray(el.points)) return [];
  const out: ExcalidrawPoint[] = [];
  for (const point of el.points) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const px = finiteOrNull(point[0]);
    const py = finiteOrNull(point[1]);
    if (px === null || py === null) continue;
    out.push([px, py]);
  }
  return out;
}

function elementSize(el: ExcalidrawElement): { w: number; h: number } {
  const rawFont = finiteOrNull(el.fontSize);
  const fontSize = rawFont !== null && rawFont > 0 ? rawFont : 16;
  const fallbackW =
    el.type === 'text' ? Math.max(1, (el.text || '').length) * fontSize * 0.6 : 80;
  const fallbackH = el.type === 'text' ? fontSize * 1.4 : 40;
  const w = finiteOrNull(el.width);
  const h = finiteOrNull(el.height);
  return { w: w !== null ? w : fallbackW, h: h !== null ? h : fallbackH };
}

function boundArrowTextOrigin(
  el: ExcalidrawElement,
  byId: Map<string, ExcalidrawElement>,
): { x: number; y: number } | null {
  if (el.type !== 'text' || !el.containerId) return null;
  const container = byId.get(el.containerId);
  if (!container || (container.type !== 'arrow' && container.type !== 'line')) return null;
  const cx = finiteOrNull(container.x);
  const cy = finiteOrNull(container.y);
  if (cx === null || cy === null) return null;
  const pts = validPoints(container);
  if (pts.length < 2) return null;
  const globals = pts.map(([px, py]) => [cx + px, cy + py] as ExcalidrawPoint);
  let mid: ExcalidrawPoint;
  if (globals.length % 2 === 1) {
    mid = globals[Math.floor(globals.length / 2)];
  } else {
    const i = globals.length / 2 - 1;
    mid = [(globals[i][0] + globals[i + 1][0]) / 2, (globals[i][1] + globals[i + 1][1]) / 2];
  }
  const { w, h } = elementSize(el);
  return { x: mid[0] - w / 2, y: mid[1] - h / 2 };
}

const EXCALIDRAW_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,/i;

export function renderExcalidrawSvg(raw: string): string {
  const scene = parseExcalidrawScene(raw);
  if (!scene || scene.elements.length === 0) {
    return `<svg class="solomd-excalidraw solomd-excalidraw--empty" viewBox="0 0 360 120" width="100%" style="max-width:360px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="352" height="112" rx="8" fill="none" stroke="currentColor" stroke-dasharray="5 4" opacity="0.38"/><text x="180" y="65" text-anchor="middle" fill="currentColor" opacity="0.65" font-size="13" font-family="system-ui, sans-serif">Excalidraw</text></svg>`;
  }

  // Detect whether the user explicitly chose a custom non-white canvas background.
  // When using Excalidraw's default white/transparent canvas, map default black ink
  // (#1e1e1e / #000000 / #000) to `currentColor` so diagrams remain high-contrast
  // across ALL 5 dark themes (dark, nord, solarized-dark, monokai, dracula) AND
  // light themes, while preserving colored strokes (red, blue, green, etc.).
  const rawBg =
    typeof scene.appState?.viewBackgroundColor === 'string'
      ? scene.appState.viewBackgroundColor.trim()
      : '';
  const hasCustomCanvasBg =
    Boolean(rawBg) && !/^(?:#fff(?:fff)?|white|transparent)$/i.test(rawBg);

  const resolveStrokeColor = (el: ExcalidrawElement): string => {
    const c = typeof el.strokeColor === 'string' ? el.strokeColor.trim() : '';
    if (!c) return 'currentColor';
    if (/^(?:transparent|none)$/i.test(c)) return 'none';
    if (!hasCustomCanvasBg && /^(?:#1e1e1e|#000000|#000|black)$/i.test(c)) {
      return 'currentColor';
    }
    return c;
  };
  const resolveFillColor = (el: ExcalidrawElement): string => {
    const c = typeof el.backgroundColor === 'string' ? el.backgroundColor.trim() : '';
    if (!c || /^(?:transparent|none)$/i.test(c)) return 'none';
    return c;
  };

  const byId = new Map<string, ExcalidrawElement>();
  for (const el of scene.elements) {
    if (el.id && !byId.has(el.id)) byId.set(el.id, el);
  }

  // #891 — bounds and rendering must consider the exact same elements. Any
  // element the SVG renderer skips (hidden opacity, unsupported frame/embed
  // types, images with missing binary data, empty text, transparent shapes)
  // must not contribute to the viewBox, otherwise a single stray element
  // far from the drawing shrinks the visible diagram and floods the PDF page
  // with blank space.
  const items: ExcalidrawDrawItem[] = [];
  for (const el of scene.elements) {
    const x = finiteOrNull(el.x);
    const y = finiteOrNull(el.y);
    if (x === null || y === null) continue;
    const rawOpacity = finiteOrNull(el.opacity);
    const opacity = rawOpacity === null ? 1 : Math.max(0, Math.min(1, rawOpacity / 100));
    if (opacity <= 0) continue;
    const { w, h } = elementSize(el);
    if (!Number.isFinite(w) || !Number.isFinite(h)) continue;

    if (el.type === 'rectangle' || el.type === 'ellipse' || el.type === 'diamond') {
      const stroke = resolveStrokeColor(el);
      const fill = resolveFillColor(el);
      if (stroke === 'none' && fill === 'none') continue;
      items.push({ el, x, y, w, h, points: [], stroke, fill, opacity });
    } else if (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') {
      const points = validPoints(el);
      if (points.length < 2) continue;
      const stroke = resolveStrokeColor(el);
      if (stroke === 'none') continue;
      items.push({ el, x, y, w, h, points, stroke, fill: 'none', opacity });
    } else if (el.type === 'image') {
      const dataUrl = el.fileId ? scene.files?.[el.fileId]?.dataURL || '' : '';
      if (!EXCALIDRAW_DATA_IMAGE_RE.test(dataUrl)) continue;
      items.push({ el, x, y, w, h, points: [], stroke: 'none', fill: 'none', opacity });
    } else if (el.type === 'text') {
      if (typeof el.text !== 'string' || !el.text.trim()) continue;
      const stroke = resolveStrokeColor(el);
      if (stroke === 'none') continue;
      const origin = boundArrowTextOrigin(el, byId) ?? { x, y };
      items.push({ el, x: origin.x, y: origin.y, w, h, points: [], stroke, fill: 'none', opacity });
    }
  }

  if (items.length === 0) {
    return `<svg class="solomd-excalidraw solomd-excalidraw--empty" viewBox="0 0 360 120" width="100%" style="max-width:360px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="352" height="112" rx="8" fill="none" stroke="currentColor" stroke-dasharray="5 4" opacity="0.38"/><text x="180" y="65" text-anchor="middle" fill="currentColor" opacity="0.65" font-size="13" font-family="system-ui, sans-serif">Excalidraw</text></svg>`;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    if (item.points.length > 0) {
      for (const [px, py] of item.points) {
        minX = Math.min(minX, item.x + px);
        minY = Math.min(minY, item.y + py);
        maxX = Math.max(maxX, item.x + px);
        maxY = Math.max(maxY, item.y + py);
      }
    } else {
      minX = Math.min(minX, item.x, item.x + item.w);
      minY = Math.min(minY, item.y, item.y + item.h);
      maxX = Math.max(maxX, item.x, item.x + item.w);
      maxY = Math.max(maxY, item.y, item.y + item.h);
    }
  }

  // #891 — Tight bounding box padding so exported PDFs don't waste whitespace
  // around the diagram.
  const pad = 8;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const vbW = Math.max(120, Math.ceil(maxX - minX + pad * 2));
  const vbH = Math.max(80, Math.ceil(maxY - minY + pad * 2));

  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += Math.max(1, Math.floor(raw.length / 64))) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const arrowId = `excalidraw-arrow-${(hash >>> 0).toString(36)}`;

  const body: string[] = [];
  body.push(
    `<defs><marker id="${arrowId}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 8 5 L 0 9 z" fill="context-stroke"/></marker></defs>`,
  );
  if (hasCustomCanvasBg) {
    body.push(
      `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" rx="8" fill="${escapeXml(rawBg)}"/>`,
    );
  }

  for (const item of items) {
    const el = item.el;
    const { x, y, w, h, stroke, fill, opacity: op } = item;
    const sw = finiteOrNull(el.strokeWidth) ?? 1.8;
    const dashAttr =
      el.strokeStyle === 'dashed'
        ? ' stroke-dasharray="8 6"'
        : el.strokeStyle === 'dotted'
          ? ' stroke-dasharray="2 5"'
          : '';
    const deg = typeof el.angle === 'number' && el.angle !== 0 ? (el.angle * 180) / Math.PI : 0;
    const rotAttr = deg ? ` transform="rotate(${deg.toFixed(2)} ${x + w / 2} ${y + h / 2})"` : '';

    if (el.type === 'rectangle') {
      const rx = el.roundness === null ? 0 : 8;
      body.push(
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} opacity="${op}"${rotAttr}/>`,
      );
    } else if (el.type === 'ellipse') {
      body.push(
        `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${Math.abs(w) / 2}" ry="${Math.abs(h) / 2}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} opacity="${op}"${rotAttr}/>`,
      );
    } else if (el.type === 'diamond') {
      const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
      body.push(
        `<polygon points="${pts}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} opacity="${op}"${rotAttr}/>`,
      );
    } else if (
      (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') &&
      item.points.length >= 2
    ) {
      const d = item.points
        .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'} ${x + px} ${y + py}`)
        .join(' ');
      const markerEnd = el.type === 'arrow' ? ` marker-end="url(#${arrowId})"` : '';
      body.push(
        `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} stroke-linecap="round" stroke-linejoin="round" opacity="${op}"${markerEnd}${rotAttr}/>`,
      );
    } else if (el.type === 'image' && el.fileId) {
      const dataUrl = scene.files?.[el.fileId]?.dataURL || '';
      body.push(
        `<image href="${escapeXml(dataUrl)}" x="${x}" y="${y}" width="${w}" height="${h}" opacity="${op}" preserveAspectRatio="none"${rotAttr}/>`,
      );
    } else if (el.type === 'text' && el.text) {
      const rawFont = finiteOrNull(el.fontSize);
      const fs = rawFont !== null && rawFont > 0 ? rawFont : 16;
      const align = el.textAlign || (el.containerId ? 'center' : 'left');
      const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
      const tx =
        align === 'center' && el.width
          ? x + w / 2
          : align === 'right' && el.width
            ? x + w
            : x;
      const lines = el.text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        body.push(
          `<text x="${tx}" y="${y + fs + idx * fs * 1.25}" text-anchor="${anchor}" fill="${escapeXml(stroke)}" font-size="${fs}" font-family="system-ui, -apple-system, sans-serif" opacity="${op}"${rotAttr}>${escapeXml(line)}</text>`,
        );
      });
    }
  }

  // #891 — Use a CSS custom property for natural width so screen views cap
  // at natural size while PDF / print stylesheets can scale ~1.5x up to 100% width.
  const pdfTargetW = Math.round(vbW * 1.5);
  return `<svg class="solomd-excalidraw" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" style="--excalidraw-natural-w:${vbW}px;--excalidraw-pdf-w:${pdfTargetW}px;max-width:var(--excalidraw-render-max-w, ${vbW}px);height:auto;display:block;margin:0 auto;" xmlns="http://www.w3.org/2000/svg">${body.join('')}</svg>`;
}
