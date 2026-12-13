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
};

/**
 * Map SoloMD's language setting (`en`, `zh`, `de`, …) to Excalidraw's bundled
 * locale code (`en`, `zh-CN`, `de-DE`, …).
 */
export function excalidrawLangCodeFor(appLang?: string | null): string {
  const key = (appLang || 'en').trim().toLowerCase();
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

export function renderExcalidrawSvg(raw: string): string {
  const scene = parseExcalidrawScene(raw);
  if (!scene || scene.elements.length === 0) {
    return `<svg class="solomd-excalidraw solomd-excalidraw--empty" viewBox="0 0 360 120" width="100%" style="max-width:360px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="352" height="112" rx="8" fill="none" stroke="currentColor" stroke-dasharray="5 4" opacity="0.38"/><text x="180" y="65" text-anchor="middle" fill="currentColor" opacity="0.65" font-size="13" font-family="system-ui, sans-serif">Excalidraw</text></svg>`;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const el of scene.elements) {
    const x = el.x ?? 0;
    const y = el.y ?? 0;
    const w = el.width ?? (el.text ? el.text.length * ((el.fontSize ?? 16) * 0.6) : 40);
    const h = el.height ?? (el.text ? (el.fontSize ?? 16) * 1.4 : 30);
    if (Array.isArray(el.points) && el.points.length > 0) {
      for (const [px, py] of el.points) {
        minX = Math.min(minX, x + px);
        minY = Math.min(minY, y + py);
        maxX = Math.max(maxX, x + px);
        maxY = Math.max(maxY, y + py);
      }
    } else {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
  }

  const pad = 24;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const vbW = Math.max(120, Math.ceil(maxX - minX + pad * 2));
  const vbH = Math.max(80, Math.ceil(maxY - minY + pad * 2));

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

  const resolveStrokeColor = (c?: string): string => {
    if (!c || c === 'transparent') return 'currentColor';
    if (!hasCustomCanvasBg && /^(?:#1e1e1e|#000000|#000|black)$/i.test(c.trim())) {
      return 'currentColor';
    }
    return c;
  };

  for (const el of scene.elements) {
    const stroke = resolveStrokeColor(el.strokeColor);
    const fill =
      el.backgroundColor && el.backgroundColor !== 'transparent' ? el.backgroundColor : 'none';
    const sw = el.strokeWidth ?? 1.8;
    const op = typeof el.opacity === 'number' ? Math.max(0.1, Math.min(1, el.opacity / 100)) : 1;
    const dashAttr =
      el.strokeStyle === 'dashed'
        ? ' stroke-dasharray="8 6"'
        : el.strokeStyle === 'dotted'
          ? ' stroke-dasharray="2 5"'
          : '';
    const x = el.x;
    const y = el.y;
    const w = el.width ?? 80;
    const h = el.height ?? 40;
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
      Array.isArray(el.points) &&
      el.points.length >= 2
    ) {
      const d = el.points
        .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'} ${x + px} ${y + py}`)
        .join(' ');
      const markerEnd = el.type === 'arrow' ? ` marker-end="url(#${arrowId})"` : '';
      body.push(
        `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} stroke-linecap="round" stroke-linejoin="round" opacity="${op}"${markerEnd}${rotAttr}/>`,
      );
    } else if (el.type === 'image' && el.fileId && scene.files?.[el.fileId]?.dataURL) {
      const dataUrl = scene.files[el.fileId].dataURL || '';
      if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,/i.test(dataUrl)) {
        body.push(
          `<image href="${escapeXml(dataUrl)}" x="${x}" y="${y}" width="${w}" height="${h}" opacity="${op}" preserveAspectRatio="none"${rotAttr}/>`,
        );
      }
    } else if (el.type === 'text' && el.text) {
      const fs = el.fontSize ?? 16;
      const align = el.textAlign || (el.containerId ? 'center' : 'left');
      const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
      const tx =
        align === 'center' && el.width
          ? x + el.width / 2
          : align === 'right' && el.width
            ? x + el.width
            : x;
      const lines = el.text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        body.push(
          `<text x="${tx}" y="${y + fs + idx * fs * 1.25}" text-anchor="${anchor}" fill="${escapeXml(stroke)}" font-size="${fs}" font-family="system-ui, -apple-system, sans-serif" opacity="${op}"${rotAttr}>${escapeXml(line)}</text>`,
        );
      });
    }
  }

  return `<svg class="solomd-excalidraw" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" style="max-width:${vbW}px;height:auto;display:block;margin:8px auto;" xmlns="http://www.w3.org/2000/svg">${body.join('')}</svg>`;
}
