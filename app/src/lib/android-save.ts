import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';

export interface SaveDialogFilter { name: string; extensions: string[]; }

const MIME_BY_EXT: Record<string, string> = {
  md: 'text/markdown', markdown: 'text/markdown', mdown: 'text/markdown', mkd: 'text/markdown',
  txt: 'text/plain', html: 'text/html', htm: 'text/html', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml',
  json: 'application/json', zip: 'application/zip', mdz: 'application/zip', textpack: 'application/zip',
};

export function mimeTypeForSave(filename: string, filters?: readonly SaveDialogFilter[]): string {
  const ext = /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase();
  if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const filterExt = filters?.[0]?.extensions?.[0]?.toLowerCase();
  return (filterExt && MIME_BY_EXT[filterExt]) || '*/*';
}

/** Pick a writable SAF URI on Android via `saf_create_document` (persistable RW grant). */
export async function pickAndroidSaveUri(
  filename: string,
  filters?: SaveDialogFilter[],
  invoker: typeof invoke = invoke,
  fallbackSave: typeof saveDialog = saveDialog,
): Promise<string | null> {
  try {
    return (await invoker<string | null>('saf_create_document', { fileName: filename, mimeType: mimeTypeForSave(filename, filters) })) || null;
  } catch (e) {
    if (/save dialog already active|no activity/i.test(String(e))) return null;
    return await fallbackSave({ defaultPath: filename, filters });
  }
}

/** Classify save errors caused by read-only files or Android SAF/DownloadProvider Permission Denial. */
export function isPermissionOrReadonlySaveError(errStr: string): boolean {
  return /read[- ]?only|只读|permission denied|permission denial|securityexception|downloadstorageprovider|manage_documents|granturipermission|access is denied|eacces|eperm|os error 5\b|os error 13\b/i.test(errStr);
}
