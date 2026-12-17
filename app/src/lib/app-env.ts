/**
 * #890 / #888 — Cached app version and OS version strings shared by snippet
 * variables and script snippets. Both resolve once per session and degrade to
 * an empty string instead of rejecting when a command is unavailable.
 */
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';

let versionPromise: Promise<string> | null = null;
let osVersionPromise: Promise<string> | null = null;

export function getSoloMdVersion(): Promise<string> {
  if (!versionPromise) {
    versionPromise = Promise.resolve()
      .then(() => getVersion())
      .then((v) => String(v ?? '').trim())
      .catch(() => '');
  }
  return versionPromise;
}

export function getOsVersionString(): Promise<string> {
  if (!osVersionPromise) {
    osVersionPromise = invoke<string>('get_os_version')
      .then((v) => String(v ?? '').trim())
      .catch(() => '');
  }
  return osVersionPromise;
}
