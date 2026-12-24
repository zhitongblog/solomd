/**
 * #956 — Font availability detection & monospace code-font presets.
 *
 * Uses Canvas 2D metric comparison against standard generic fallback families
 * (`monospace`, `sans-serif`, `serif`) to reliably determine whether at least
 * one concrete family in a CSS `font-family` stack is installed on the host OS
 * (works on Windows WebView2, macOS WKWebView, and Linux WebKitGTK without
 * requiring privileged native font-enumeration IPC).
 */

export interface FontPresetOption {
  label: string;
  value: string;
  /** Generic stacks (like System Default) are always available everywhere. */
  alwaysAvailable?: boolean;
}

export const CODE_FONT_PRESETS: readonly FontPresetOption[] = [
  { label: '系统默认等宽 (System Mono)', value: '', alwaysAvailable: true },
  { label: 'JetBrains Mono', value: '"JetBrains Mono", monospace' },
  { label: 'Cascadia Code', value: '"Cascadia Code", "Cascadia Mono", monospace' },
  { label: 'Consolas', value: 'Consolas, monospace' },
  { label: 'SF Mono', value: '"SF Mono", monospace' },
  { label: 'Menlo', value: 'Menlo, monospace' },
  { label: 'Fira Code', value: '"Fira Code", monospace' },
  { label: 'Source Code Pro', value: '"Source Code Pro", monospace' },
  { label: 'Sarasa Mono SC (更纱黑体)', value: '"Sarasa Mono SC", "Sarasa Term SC", monospace' },
  { label: 'Maple Mono', value: '"Maple Mono", "Maple Mono NF CN", monospace' },
  { label: 'Hack', value: 'Hack, monospace' },
  { label: 'Ubuntu Mono', value: '"Ubuntu Mono", monospace' },
  { label: 'DejaVu Sans Mono', value: '"DejaVu Sans Mono", monospace' },
  { label: 'Courier New', value: '"Courier New", monospace' },
];

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  '-apple-system',
  'blinkmacsystemfont',
  'emoji',
  'math',
  'fangsong',
]);

/**
 * Split a CSS `font-family` value into concrete (non-generic) family names.
 */
export function extractConcreteFontFamilies(stack: string): string[] {
  if (!stack || !stack.trim()) return [];
  return stack
    .split(',')
    .map((part) => part.trim().replace(/^["']|["']$/g, '').trim())
    .filter((name) => name.length > 0 && !GENERIC_FAMILIES.has(name.toLowerCase()));
}

const availabilityCache = new Map<string, boolean>();
let measureCtx: CanvasRenderingContext2D | null | undefined;
const BASE_FAMILIES = ['monospace', 'sans-serif', 'serif'] as const;
const PROBE_SAMPLE = 'mmmmmmmmmmlli10OQ中文永国楷宋';
const PROBE_SIZE_PX = 48;
let baseWidths: Record<string, number> | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  if (typeof document === 'undefined') {
    measureCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  } catch {
    measureCtx = null;
  }
  return measureCtx;
}

function getBaseWidths(ctx: CanvasRenderingContext2D): Record<string, number> {
  if (baseWidths) return baseWidths;
  const out: Record<string, number> = {};
  for (const base of BASE_FAMILIES) {
    ctx.font = `${PROBE_SIZE_PX}px ${base}`;
    out[base] = ctx.measureText(PROBE_SAMPLE).width;
  }
  baseWidths = out;
  return out;
}

function isSingleFamilyInstalled(family: string): boolean {
  const key = family.toLowerCase();
  const cached = availabilityCache.get(key);
  if (cached !== undefined) return cached;

  const ctx = getMeasureContext();
  if (!ctx) return true; // Non-DOM test environment: don't falsely mark uninstalled.

  const safeFamily = family.replace(/["\\]/g, '');
  const baselines = getBaseWidths(ctx);
  let installed = false;
  for (const base of BASE_FAMILIES) {
    ctx.font = `${PROBE_SIZE_PX}px "${safeFamily}", ${base}`;
    const width = ctx.measureText(PROBE_SAMPLE).width;
    if (Math.abs(width - baselines[base]) > 0.1) {
      installed = true;
      break;
    }
  }
  availabilityCache.set(key, installed);
  return installed;
}

/**
 * Returns true if the stack has no concrete families (i.e. generic system font)
 * OR if at least one concrete font family in the stack is installed locally.
 */
export function isFontStackInstalled(stack: string, alwaysAvailable = false): boolean {
  if (alwaysAvailable) return true;
  const families = extractConcreteFontFamilies(stack);
  if (families.length === 0) return true;
  return families.some((f) => isSingleFamilyInstalled(f));
}

export function clearFontAvailabilityCache(): void {
  availabilityCache.clear();
  baseWidths = null;
}

export function formatFontOptionLabel(
  label: string,
  installed: boolean,
  isZh: boolean,
): string {
  if (installed) return label;
  return isZh ? `${label}（未安装）` : `${label} (Not installed)`;
}
