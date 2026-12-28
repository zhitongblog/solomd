/**
 * #998 — Recognize errors caused by a file having been deleted or moved
 * externally (Android SAF returns `"openInputStream null"` or
 * `FileNotFoundException`; desktop std::fs returns ENOENT / OS error 2).
 */
function extractErrorText(err: unknown, depth = 0): string {
  if (err == null || depth > 3) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    return `${err.message} ${extractErrorText(cause, depth + 1)}`.trim();
  }
  if (typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const parts = [
      typeof rec.message === 'string' ? rec.message : '',
      typeof rec.error === 'string' ? rec.error : '',
      extractErrorText(rec.cause, depth + 1),
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
  }
  return String(err);
}

export function isMissingFileError(err: unknown): boolean {
  const msg = extractErrorText(err).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('openinputstream null') ||
    msg.includes('filenotfoundexception') ||
    msg.includes('no such file') ||
    msg.includes('enoent') ||
    msg.includes('file not found') ||
    msg.includes('cannot find the file') ||
    msg.includes('os error 2')
  );
}
