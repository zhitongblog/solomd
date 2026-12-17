/**
 * #881 — Extensions that must never be handed to the OS default handler from
 * a note link. Mirrors the Tauri opener capability deny list, but also covers
 * the Windows trailing-dot / trailing-space / `::$DATA` tricks where
 * ShellExecute resolves `payload.bat.` to `payload.bat` before the opener
 * plugin's raw-path glob can see it.
 */
export const BLOCKED_EXTERNAL_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe', 'com', 'bat', 'cmd', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'msi',
  'msc', 'scr', 'pif', 'cpl', 'hta', 'reg', 'lnk', 'app', 'command', 'sh',
  'ps1', 'jar', 'py', 'pyw', 'pyc', 'pl', 'rb', 'psm1', 'psd1', 'ps1xml',
  'psc1', 'msp', 'mst', 'appref-ms', 'application', 'gadget', 'url', 'scf',
  'inf', 'sct', 'wsc', 'chm', 'library-ms', 'settingcontent-ms', 'diagcab',
  'xbap', 'terminal', 'workflow', 'tool', 'action', 'desktop', 'appimage',
  'run', 'bash', 'zsh', 'csh', 'ksh', 'fish',
]);

export interface ExternalOpenCheck {
  /** Path with Windows-ignored trailing dots/spaces (and `::$DATA` streams) stripped. */
  path: string;
  ext: string;
  blocked: boolean;
  reason: '' | 'dangerous-extension' | 'no-extension';
}

/**
 * Apply the path normalization Windows performs before ShellExecute opens a
 * file: trailing dots/spaces on the last component are ignored, and an NTFS
 * `::$DATA` stream suffix refers to the plain file. A note link whose target
 * differs under these rules must be classified by the normalized name.
 */
export function normalizeWindowsOpenPath(raw: string): string {
  const s = String(raw ?? '');
  const sep = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  const head = sep >= 0 ? s.slice(0, sep + 1) : '';
  let tail = sep >= 0 ? s.slice(sep + 1) : s;
  for (let i = 0; i < 8; i++) {
    const next = tail.replace(/[. ]+$/, '').replace(/::\$DATA$/i, '');
    if (next === tail) break;
    tail = next;
  }
  return head + tail;
}

/**
 * Decide whether a link target may be passed to the OS default app. Any
 * trailing-dot/space or `::$DATA` target is classified after normalization;
 * dangerous extensions and extensionless targets are refused outright.
 */
export function checkExternalOpenPath(raw: string): ExternalOpenCheck {
  const path = normalizeWindowsOpenPath(raw);
  const tail = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = tail.lastIndexOf('.');
  if (dot <= 0 || dot === tail.length - 1) {
    return { path, ext: '', blocked: true, reason: 'no-extension' };
  }
  const ext = tail.slice(dot + 1).toLowerCase();
  if (BLOCKED_EXTERNAL_OPEN_EXTENSIONS.has(ext)) {
    return { path, ext, blocked: true, reason: 'dangerous-extension' };
  }
  return { path, ext, blocked: false, reason: '' };
}
