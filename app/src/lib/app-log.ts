import { invoke } from '@tauri-apps/api/core';

/**
 * #824 — Append a diagnostic local event line to the unified daily log
 * (`solomd(<short_uuid>)_YYYY-MM-DD.log`). Fire-and-forget and safe to call
 * in non-Tauri browser/unit-test environments.
 */
export function appendLocalLog(message: string, category = 'local'): void {
  const clean = message.trim();
  if (!clean) return;
  try {
    void invoke('append_app_log', { category, message: clean }).catch(() => {});
  } catch {
    // non-Tauri host
  }
}
