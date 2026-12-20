import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  markPromptDismissed,
  recordDay,
  shouldPrompt,
  shouldShowStarBanner,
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

test('after five distinct days of use, at least three days in', () => {
  const s = useOn(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-05', '2026-10-06']);
  assert.equal(shouldPrompt(s, '2026-10-06'), true);
});

test('five days crammed into a short span is not enough on its own', () => {
  const s: StarPromptState = { first: '2026-10-01', days: ['a', 'b', 'c', 'd', 'e'], shown: false };
  assert.equal(shouldPrompt(s, '2026-10-02'), false);
});

test('once shown, never again', () => {
  const s = { ...useOn(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']), shown: true };
  assert.equal(shouldPrompt(recordDay(s, '2026-11-01'), '2026-11-01'), false);
});

test('markPromptDismissed permanently suppresses future prompts', () => {
  const s = useOn(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']);
  const dismissed = markPromptDismissed(s, '2026-10-05');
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
