/**
 * Discussion #816 — One-shot post-upgrade session restoration marker.
 *
 * When the user installs an in-app update, SoloMD persists all open tabs,
 * active tab, cursor positions, and split-pane layout, and stamps this key
 * in `localStorage`. On the immediately following launch (within TTL),
 * `tabs.ts` and `tiles.ts` restore the pre-upgrade workspace state even if
 * the user normally keeps `settings.restoreSession` disabled.
 */

export const UPGRADE_RESTORE_KEY = 'solomd.upgradeRestore.v1';
export const UPGRADE_RESTORE_TTL_MS = 30 * 60 * 1000;

interface UpgradeRestoreMarker {
  at: number;
  version: string;
}

export function markUpgradeRestorePending(version: string, now: number = Date.now()): void {
  try {
    const payload: UpgradeRestoreMarker = {
      at: now,
      version: version.trim().replace(/^v/, ''),
    };
    localStorage.setItem(UPGRADE_RESTORE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function clearUpgradeRestorePending(): void {
  try {
    localStorage.removeItem(UPGRADE_RESTORE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Non-destructive check used during Pinia store hydration so both `tabs` and
 * `tiles` stores see the same pending upgrade-restore state in the same boot.
 */
export function hasUpgradeRestorePending(now: number = Date.now()): boolean {
  try {
    const raw = localStorage.getItem(UPGRADE_RESTORE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<UpgradeRestoreMarker>;
    if (typeof parsed?.at !== 'number' || !Number.isFinite(parsed.at)) {
      clearUpgradeRestorePending();
      return false;
    }
    const age = now - parsed.at;
    if (age < -60_000 || age > UPGRADE_RESTORE_TTL_MS) {
      clearUpgradeRestorePending();
      return false;
    }
    return true;
  } catch {
    clearUpgradeRestorePending();
    return false;
  }
}

/**
 * Consume the one-shot marker after `App.vue` finishes mounting so subsequent
 * normal launches return to respecting `settings.restoreSession`.
 */
export function consumeUpgradeRestorePending(now: number = Date.now()): boolean {
  const active = hasUpgradeRestorePending(now);
  clearUpgradeRestorePending();
  return active;
}
