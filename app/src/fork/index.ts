/**
 * Fork switches — the only place a fork-specific behaviour is decided.
 * Read by lib/telemetry.ts, lib/check-update.ts, components/SettingsPanel.vue,
 * components/TelemetryBanner.vue and stores/themes.ts.
 * See docs/fork.md.
 */
export const FORK_TELEMETRY_ENABLED = false;
export const FORK_UPDATE_CHECK_ENABLED = false;

/** Upstream endpoints. Swap these here if the fork ever self-hosts. */
export const FORK_ENDPOINTS = {
  themeManifest: 'https://solomd.app/themes/index.json',
} as const;
