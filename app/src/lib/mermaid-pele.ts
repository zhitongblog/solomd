/**
 * Unified Pele Mermaid renderer & offline-safe Soft Modern SVG post-processor.
 *
 * Design goals:
 * 1. Lazily load zero-dependency `pele` (~275 KB gzip) supporting all 35
 *    Mermaid 12.1 diagram families (flowchart, sequence, class, er, state,
 *    gantt, pie, mindmap, timeline, gitGraph, c4, kanban, sankey, quadrant,
 *    xychart, etc.) without diagram-type split routing.
 * 2. Offer opt-in `soft` (Soft Modern Pastel preset) and `sharp` (Minimal Clean
 *    Pele default) styles alongside SoloMD's default `native` (Mermaid v11).
 * 3. Pre-resolve all internal CSS variables (`--_*`, `--pele-*`, and
 *    `--pele-series-1..8`) to static hex inside a scoped
 *    `<style>svg[data-pele-scope="..."] { ... }` block, evaluate nested
 *    subgraph `color-mix()` expressions statically (Safari 15 compatible),
 *    promote `rx:var(--_r)` to standard SVG `rx`/`ry` attributes, and preserve
 *    16px base typography even when DOCX/EPUB sanitizers strip `<svg style>`.
 */

export type MermaidRenderStyle = 'soft' | 'sharp' | 'native';
export type MermaidThemeName = 'dark' | 'default';

let currentMermaidRenderStyle: MermaidRenderStyle = 'native';

export function getMermaidRenderStyle(): MermaidRenderStyle {
  return currentMermaidRenderStyle;
}

export function setMermaidRenderStyle(style: MermaidRenderStyle): void {
  if (isMermaidRenderStyle(style)) {
    currentMermaidRenderStyle = style;
  }
}

export function isMermaidRenderStyle(v: unknown): v is MermaidRenderStyle {
  return v === 'soft' || v === 'sharp' || v === 'native';
}

/**
 * Returns true when the Mermaid source contains a JS-callback `click` directive
 * (e.g. `click A callback` or `click A call fn()`) that relies on Mermaid's
 * `bindFunctions`. Plain URL links (`click A "https://..."` or `click A href "..."`)
 * are natively emitted as `<a href>` with `<title>` by Pele.
 */
export function hasMermaidJsClickCallback(code: string): boolean {
  for (const rawLine of code.split('\n')) {
    const line = rawLine.trim();
    if (!/^click\s+\S+\s+/i.test(line)) continue;
    const rest = line.replace(/^click\s+\S+\s+/i, '').trim();
    if (/^href\b/i.test(rest) || /^["']/.test(rest)) continue;
    return true;
  }
  return false;
}

type PeleModule = typeof import('pele');
let peleLoading: Promise<PeleModule> | null = null;

function loadPele(): Promise<PeleModule> {
  if (!peleLoading) peleLoading = import('pele');
  return peleLoading;
}

export interface PeleThemePalette {
  bg: string;
  fg: string;
  muted: string;
  line: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  accent: string;
  fgOnLight: string;
  fgOnDark: string;
  error: string;
  radius: number;
  labelFill: string;
  labelStroke: string;
  labelText: string;
  decisionFill: string;
  decisionStroke: string;
  decisionText: string;
  series: readonly string[];
}

const PELE_SOFT_LIGHT: PeleThemePalette = {
  bg: '#FFFFFF',
  fg: '#1F2937',
  muted: '#1E508C',
  line: '#9CA3AF',
  surface: '#EAF2FF',
  surfaceAlt: '#F6F9FD',
  border: '#A5C2F2',
  accent: '#2563EB',
  fgOnLight: '#1F2937',
  fgOnDark: '#FFFFFF',
  error: '#DC2626',
  radius: 12,
  labelFill: '#F6FAFF',
  labelStroke: '#C6DCFA',
  labelText: '#1E508C',
  decisionFill: '#F4F8FF',
  decisionStroke: '#93B8F0',
  decisionText: '#1E508C',
  series: ['#60A5FA', '#34D399', '#A78BFA', '#FBBF24', '#F472B6', '#38BDF8', '#FB923C', '#818CF8'],
};

const PELE_SOFT_DARK: PeleThemePalette = {
  bg: '#161B22',
  fg: '#E2E8F0',
  muted: '#93C5FD',
  line: '#64748B',
  surface: '#1F2D42',
  surfaceAlt: '#1B222D',
  border: '#3D6299',
  accent: '#60A5FA',
  fgOnLight: '#1F2937',
  fgOnDark: '#F8FAFC',
  error: '#F87171',
  radius: 12,
  labelFill: '#1A2638',
  labelStroke: '#35527A',
  labelText: '#93C5FD',
  decisionFill: '#172336',
  decisionStroke: '#4B74B5',
  decisionText: '#93C5FD',
  series: ['#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899', '#0EA5E9', '#F97316', '#6366F1'],
};

const PELE_CLEAN_LIGHT: PeleThemePalette = {
  bg: '#FFFFFF',
  fg: '#1F2328',
  muted: '#656D76',
  line: '#57606A',
  surface: '#F6F8FA',
  surfaceAlt: '#EEF2F6',
  border: '#B6C0CC',
  accent: '#2563EB',
  fgOnLight: '#1F2328',
  fgOnDark: '#FFFFFF',
  error: '#CF222E',
  radius: 4,
  labelFill: '#FFFFFF',
  labelStroke: '#D0D7DE',
  labelText: '#57606A',
  decisionFill: '#F6F8FA',
  decisionStroke: '#B6C0CC',
  decisionText: '#1F2328',
  series: ['#4C78A8', '#F58518', '#E45756', '#72B7B2', '#54A24B', '#EECA3B', '#B279A2', '#FF9DA6'],
};

const PELE_CLEAN_DARK: PeleThemePalette = {
  bg: '#161B22',
  fg: '#E6EDF3',
  muted: '#8B949E',
  line: '#8B949E',
  surface: '#21262D',
  surfaceAlt: '#1B2027',
  border: '#484F58',
  accent: '#58A6FF',
  fgOnLight: '#1F2328',
  fgOnDark: '#F0F6FC',
  error: '#F85149',
  radius: 4,
  labelFill: '#161B22',
  labelStroke: '#30363D',
  labelText: '#8B949E',
  decisionFill: '#21262D',
  decisionStroke: '#484F58',
  decisionText: '#E6EDF3',
  series: ['#58A6FF', '#F0883E', '#F85149', '#56D364', '#3FB950', '#D29922', '#BC8CFF', '#F778BA'],
};

/** Blends two 6-digit hex colors so nested-subgraph `color-mix()` can be pre-resolved statically. */
function mixHex(c1: string, c2: string, w1: number): string {
  const parse = (hex: string): [number, number, number] | null => {
    const h = hex.trim().replace(/^#/, '');
    if (h.length !== 6) return null;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return Number.isNaN(r + g + b) ? null : [r, g, b];
  };
  const a = parse(c1);
  const b = parse(c2);
  if (!a || !b) return c1;
  const clamped = Math.max(0, Math.min(1, w1));
  const r = Math.round(a[0] * clamped + b[0] * (1 - clamped));
  const g = Math.round(a[1] * clamped + b[1] * (1 - clamped));
  const bl = Math.round(a[2] * clamped + b[2] * (1 - clamped));
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(bl)}`;
}

/**
 * Post-processes raw Pele SVG output for offline / Safari 15 / export safety
 * and applies the Soft Modern visual preset when `style === 'soft'`:
 * 1. Injects a scoped `<style>svg[data-pele-scope="..."]` block defining all
 *    `--_*` and `--pele-*` tokens as plain hex plus 16px base typography so
 *    mixed themes never leak across diagrams and DOCX/EPUB `<svg style>`
 *    stripping never breaks rendering.
 * 2. Statically resolves Pele's `color-mix(in srgb, var(--_a) X%, var(--_bg))`.
 * 3. Promotes inline `rx:var(--_r)` declarations to standard SVG `rx`/`ry`
 *    attributes (including on user-styled nodes carrying `fill`/`stroke`).
 * 4. In `soft` mode, upgrades solid triangle markers to open rounded chevrons,
 *    edge labels to pill badges, and decision diamonds to dashed soft accents.
 */
export function postProcessPeleSvg(
  rawSvg: string,
  theme: MermaidThemeName,
  style: 'soft' | 'sharp',
): string {
  const isSoft = style === 'soft';
  const isDark = theme === 'dark';
  const p = isSoft
    ? isDark ? PELE_SOFT_DARK : PELE_SOFT_LIGHT
    : isDark ? PELE_CLEAN_DARK : PELE_CLEAN_LIGHT;

  const scope = `pele-${style}-${theme}`;
  const rootSel = `svg[data-pele-scope="${scope}"]`;
  const fontStack = isSoft
    ? "'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif"
    : "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', system-ui, sans-serif";
  const monoStack = "'JetBrains Mono', 'SF Mono', 'Fira Code', ui-monospace, monospace";
  const seriesVars = p.series.map((c, i) => `    --pele-series-${i + 1}: ${c};`).join('\n');

  const softRules = isSoft
    ? `
  ${rootSel} .pele-node rect { stroke-width: 1.2; }
  ${rootSel} .pele-cluster rect { stroke-width: 1.1; stroke-opacity: 0.78; }
  ${rootSel} .pele-shape-diam polygon { fill: ${p.decisionFill}; stroke: ${p.decisionStroke}; stroke-dasharray: 4 3; stroke-width: 1.2; }
  ${rootSel} .pele-shape-diam text { fill: ${p.decisionText}; font-weight: 600; }
  ${rootSel} .pele-edge-label text { fill: ${p.labelText}; font-weight: 500; font-size: 12.5px; }`
    : '';

  const styleBlock = `<style>
  ${rootSel} {
    --pele-bg: ${p.bg};
    --pele-fg: ${p.fg};
    --pele-muted: ${p.muted};
    --pele-line: ${p.line};
    --pele-surface: ${p.surface};
    --pele-surface-alt: ${p.surfaceAlt};
    --pele-border: ${p.border};
    --pele-accent: ${p.accent};
    --pele-radius: ${p.radius}px;
    --pele-font: ${fontStack};
    --pele-font-mono: ${monoStack};
    --pele-fg-on-light: ${p.fgOnLight};
    --pele-fg-on-dark: ${p.fgOnDark};
    --pele-error: ${p.error};
    --pele-critical: ${p.error};
${seriesVars}
    --_bg: ${p.bg};
    --_fg: ${p.fg};
    --_m: ${p.muted};
    --_l: ${p.line};
    --_s: ${p.surface};
    --_a: ${p.surfaceAlt};
    --_b: ${p.border};
    --_c: ${p.accent};
    --_r: ${p.radius}px;
    --_fm: ${monoStack};
    --_w: bold;
    --_hw: bold;
    --_tw: bold;
    color: ${p.fg};
    fill: ${p.fg};
    font-size: 16px;
    font-family: ${fontStack};
    letter-spacing: normal;
    word-spacing: normal;
    text-transform: none;
    direction: ltr;
  }${softRules}
</style>`;

  // 1. Attach scope attribute on the opening `<svg>` tag and prepend `<style>`.
  let out = rawSvg.replace(/<svg\b([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\sdata-pele-scope="[^"]*"/, '');
    return `<svg data-pele-scope="${scope}"${cleaned}>${styleBlock}`;
  });

  // 2. Statically resolve nested-subgraph `color-mix()` for Safari 15 & raster export.
  out = out.replace(
    /color-mix\(\s*in\s+srgb\s*,\s*var\(--_a\)\s*([0-9.]+)%\s*,\s*var\(--_bg\)\s*\)/g,
    (_m, pctStr: string) => mixHex(p.surfaceAlt, p.bg, Number(pctStr) / 100),
  );

  // 3. Promote inline `rx:var(--_r)` declarations to standard SVG `rx`/`ry` attributes.
  const rAttr = String(p.radius);
  out = out.replace(/<([a-zA-Z][\w:-]*)\b([^>]*?)\bstyle="([^"]*rx:var\(--_r\)[^"]*)"([^>]*?)(\/?)>/g, (
    _m,
    tag: string,
    before: string,
    styleVal: string,
    after: string,
    selfClose: string,
  ) => {
    const restStyle = styleVal
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !/^rx\s*:\s*var\(--_r\)$/i.test(part))
      .join(';');
    const styleAttr = restStyle ? ` style="${restStyle}"` : '';
    const hasRx = /\brx="/.test(before) || /\brx="/.test(after);
    const radiusAttr = hasRx ? '' : ` rx="${rAttr}" ry="${rAttr}"`;
    return `<${tag}${before}${radiusAttr}${styleAttr}${after}${selfClose}>`;
  });

  if (!isSoft) return out;

  // 4. Soft mode: convert closed 3-point triangle markers into open rounded chevrons.
  out = out.replace(
    /<path class="pele-marker" d="M([^,]+),([^L]+)L([^,]+),([^L]+)L([^,]+),([^Z]+)Z" fill="([^"]+)" stroke="none"\/>/g,
    (_m, x1: string, y1: string, x2: string, y2: string, x3: string, y3: string, col: string) =>
      `<path class="pele-marker" d="M${x2},${y2}L${x1},${y1}L${x3},${y3}" fill="none" stroke="${col}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>`,
  );

  // 5. Soft mode: upgrade edge label rects into bordered pill badges.
  out = out.replace(
    /(<g class="pele-edge-label"[^>]*>)<rect x="([0-9.-]+)" y="([0-9.-]+)" width="([0-9.-]+)" height="([0-9.-]+)" rx="[^"]*" fill="var\(--_bg\)"\/>/g,
    (_m, prefix: string, xs: string, ys: string, ws: string, hs: string) => {
      const x = Number(xs) - 6;
      const y = Number(ys) - 1;
      const w = Number(ws) + 12;
      const h = Number(hs) + 2;
      const r = (h / 2).toFixed(1);
      return `${prefix}<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${r}" ry="${r}" fill="${p.labelFill}" stroke="${p.labelStroke}" stroke-width="1"/>`;
    },
  );

  return out;
}

/** Lazily loads zero-dependency Pele and renders any supported Mermaid diagram. */
export async function renderWithPele(
  theme: MermaidThemeName,
  code: string,
  style: 'soft' | 'sharp',
): Promise<string> {
  const pele = await loadPele();
  const { svg } = pele.render(code);
  return postProcessPeleSvg(svg, theme, style);
}

/** Builds native Mermaid v11 initialization config for `native` mode or Pele fallback. */
export function buildNativeMermaidConfig(
  theme: MermaidThemeName,
  style: MermaidRenderStyle,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    startOnLoad: false,
    securityLevel: 'strict',
  };

  if (style !== 'soft') {
    return { ...base, theme };
  }

  const isDark = theme === 'dark';
  const p = isDark ? PELE_SOFT_DARK : PELE_SOFT_LIGHT;
  const fontFamily =
    "Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

  return {
    ...base,
    theme: 'base',
    fontFamily,
    themeVariables: {
      darkMode: isDark,
      background: p.bg,
      primaryColor: p.surface,
      primaryTextColor: p.fg,
      primaryBorderColor: p.border,
      secondaryColor: p.decisionFill,
      secondaryTextColor: p.decisionText,
      secondaryBorderColor: p.decisionStroke,
      tertiaryColor: p.surfaceAlt,
      tertiaryTextColor: p.fg,
      tertiaryBorderColor: p.border,
      lineColor: p.line,
      textColor: p.fg,
      mainBkg: p.surface,
      nodeBorder: p.border,
      clusterBkg: p.surfaceAlt,
      clusterBorder: p.border,
      edgeLabelBackground: p.labelFill,
      fontFamily,
      fontSize: '13px',
    },
  };
}
