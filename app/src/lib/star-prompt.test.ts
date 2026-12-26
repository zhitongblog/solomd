import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  markPromptDismissed,
  parseStarPromptState,
  recordDay,
  recordPromptImpression,
  shouldPrompt,
  shouldShowStarBanner,
  STAR_PROMPT_MAX_IMPRESSIONS,
  type StarPromptState,
} from './star-prompt.ts';

function useOn(days: string[]): StarPromptState {
  let s: StarPromptState | null = null;
  for (const d of days) s = recordDay(s, d);
  return s!;
}

test('not on the first days, however many launches', () => {
  const s = useOn(['2026-10-01', '2026-10-01', '2026-10-01']);
  assert.equal(s.days.length, 1);
  assert.equal(shouldPrompt(s, '2026-10-01'), false);
});

test('not before seven distinct days and seven days of age', () => {
  const fiveDays = useOn(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-05', '2026-10-06']);
  assert.equal(shouldPrompt(fiveDays, '2026-10-06'), false);
  assert.equal(shouldPrompt(fiveDays, '2026-10-10'), false);

  const sevenDaysEarly: StarPromptState = {
    first: '2026-10-01',
    days: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    shown: false,
  };
  assert.equal(shouldPrompt(sevenDaysEarly, '2026-10-05'), false);
});

test('after seven distinct days of use, at least seven days in', () => {
  const s = useOn([
    '2026-10-01',
    '2026-10-02',
    '2026-10-03',
    '2026-10-04',
    '2026-10-05',
    '2026-10-06',
    '2026-10-08',
  ]);
  assert.equal(shouldPrompt(s, '2026-10-08'), true);
});

test('auto-retires permanently after max impressions even if user never clicks dismiss', () => {
  let s = useOn([
    '2026-10-01',
    '2026-10-02',
    '2026-10-03',
    '2026-10-04',
    '2026-10-05',
    '2026-10-06',
    '2026-10-08',
  ]);
  for (let i = 1; i < STAR_PROMPT_MAX_IMPRESSIONS; i++) {
    s = recordPromptImpression(s, '2026-10-08');
    assert.equal(s.impressions, i);
    assert.equal(s.shown, false);
    assert.equal(shouldPrompt(s, '2026-10-09'), true);
  }
  s = recordPromptImpression(s, '2026-10-10');
  assert.equal(s.impressions, STAR_PROMPT_MAX_IMPRESSIONS);
  assert.equal(s.shown, true);
  assert.equal(shouldPrompt(recordDay(s, '2026-12-01'), '2026-12-01'), false);
});

test('legacy objects without impressions and corrupted/negative payloads are handled safely', () => {
  const legacyRaw = JSON.stringify({
    first: '2026-10-01',
    days: ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-08'],
    shown: false,
  });
  const parsed = parseStarPromptState(legacyRaw)!;
  assert.equal(parsed.impressions, 0);
  assert.equal(shouldPrompt(parsed, '2026-10-08'), true);
  const afterOne = recordPromptImpression(parsed, '2026-10-08');
  assert.equal(afterOne.impressions, 1);

  // Negative/fractional impressions clamp to >= 0 integer so they cannot bypass cap
  const neg = parseStarPromptState(
    JSON.stringify({ first: '2026-10-01', days: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], shown: false, impressions: -10 }),
  )!;
  assert.equal(neg.impressions, 0);
  const afterNeg = recordPromptImpression({ ...neg, impressions: -5 }, '2026-10-10');
  assert.equal(afterNeg.impressions, 1);

  // Corrupted shapes return null instead of crashing startup
  for (const bad of ['{}', '[]', '123', '"bad"', '{"shown":false}', 'not-json', 'null']) {
    assert.equal(parseStarPromptState(bad), null);
  }
  assert.equal(shouldPrompt({} as any, '2026-10-10'), false);
});

test('markPromptDismissed permanently suppresses future prompts on first click', () => {
  const s = useOn([
    '2026-10-01',
    '2026-10-02',
    '2026-10-03',
    '2026-10-04',
    '2026-10-05',
    '2026-10-06',
    '2026-10-08',
  ]);
  const dismissed = markPromptDismissed(s, '2026-10-08');
  assert.equal(dismissed.shown, true);
  assert.equal(shouldPrompt(recordDay(dismissed, '2026-12-01'), '2026-12-01'), false);
});

test('shouldShowStarBanner never shows on App Store builds or while TelemetryBanner is visible', () => {
  assert.equal(
    shouldShowStarBanner({ open: true, isAppStoreBuild: true, telemetryNoticeAck: true }),
    false,
  );
  assert.equal(
    shouldShowStarBanner({ open: true, isAppStoreBuild: false, telemetryNoticeAck: false }),
    false,
  );
  assert.equal(
    shouldShowStarBanner({ open: false, isAppStoreBuild: false, telemetryNoticeAck: true }),
    false,
  );
  assert.equal(
    shouldShowStarBanner({ open: true, isAppStoreBuild: false, telemetryNoticeAck: true }),
    true,
  );
});
