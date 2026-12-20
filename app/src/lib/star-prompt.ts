/**
 * When to ask for a GitHub star from inside the app: only after SoloMD has
 * been used across at least 7 distinct days (and at least a week after first
 * launch), shown in a quiet one-line bar at most 3 sessions total, and
 * permanently suppressed the moment the user clicks Star, Dismiss, or reaches
 * the 3-impression cap.
 *
 * Pure state in, state out; App.vue owns storage and renders StarPromptBanner
 * (or triggers Apple's native review sheet on App Store builds).
 */

export interface StarPromptState {
  /** First day seen (YYYY-MM-DD). */
  first: string;
  /** Distinct days the app was opened, most recent last (capped). */
  days: string[];
  /** The prompt has been acknowledged/dismissed or hit the impression cap — never again. */
  shown: boolean;
  /** Number of sessions in which the quiet banner was actually displayed. */
  impressions?: number;
}

export const STAR_PROMPT_MIN_DAYS = 7;
export const STAR_PROMPT_MIN_AGE_DAYS = 7;
export const STAR_PROMPT_MAX_IMPRESSIONS = 3;

function normalizeImpressions(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * Safely parse and validate a persisted localStorage payload. Returns null on
 * malformed JSON or invalid shapes so corrupted storage can never crash startup.
 */
export function parseStarPromptState(raw: string | null | undefined): StarPromptState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.first !== 'string' || !Array.isArray(obj.days) || typeof obj.shown !== 'boolean') {
    return null;
  }
  const days = obj.days.filter((d): d is string => typeof d === 'string');
  return {
    first: obj.first,
    days,
    shown: obj.shown,
    impressions: normalizeImpressions(obj.impressions),
  };
}

export function recordDay(state: StarPromptState | null, today: string): StarPromptState {
  const validDays = state && Array.isArray(state.days) ? state.days : [];
  const s: StarPromptState =
    state && typeof state.first === 'string' && typeof state.shown === 'boolean'
      ? {
          first: state.first,
          days: validDays,
          shown: state.shown,
          impressions: normalizeImpressions(state.impressions),
        }
      : { first: today, days: [], shown: false, impressions: 0 };
  if (s.days[s.days.length - 1] === today) return s;
  return { ...s, days: [...s.days, today].slice(-STAR_PROMPT_MIN_DAYS * 2) };
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}

export function shouldPrompt(state: StarPromptState, today: string): boolean {
  if (!state || typeof state.first !== 'string' || !Array.isArray(state.days)) return false;
  const impressions = normalizeImpressions(state.impressions);
  return (
    !state.shown &&
    impressions < STAR_PROMPT_MAX_IMPRESSIONS &&
    state.days.length >= STAR_PROMPT_MIN_DAYS &&
    daysBetween(state.first, today) >= STAR_PROMPT_MIN_AGE_DAYS
  );
}

export function recordPromptImpression(
  state: StarPromptState | null,
  today: string,
): StarPromptState {
  const base: StarPromptState =
    state && typeof state.first === 'string' && Array.isArray(state.days)
      ? state
      : { first: today, days: [today], shown: false, impressions: 0 };
  const impressions = normalizeImpressions(base.impressions) + 1;
  return {
    ...base,
    impressions,
    shown: Boolean(base.shown) || impressions >= STAR_PROMPT_MAX_IMPRESSIONS,
  };
}

export function markPromptDismissed(state: StarPromptState | null, today: string): StarPromptState {
  const base: StarPromptState =
    state && typeof state.first === 'string' && Array.isArray(state.days)
      ? state
      : { first: today, days: [today], shown: true, impressions: 0 };
  return { ...base, shown: true };
}

export function shouldShowStarBanner(opts: {
  open: boolean;
  isAppStoreBuild: boolean;
  telemetryNoticeAck: boolean;
}): boolean {
  return opts.open && !opts.isAppStoreBuild && opts.telemetryNoticeAck;
}
