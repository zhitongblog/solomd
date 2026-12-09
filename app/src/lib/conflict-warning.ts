/**
 * #829 — Structured conflict warning parser & promise bridge for the
 * in-app `SyncConflictGuardModal` (Plan 2: highlighted headline + advice +
 * two-column Reason / File Path table).
 */

export interface ConflictWarningItem {
  reason: string;
  path: string;
}

export interface ParsedConflictWarning {
  headline: string;
  advice: string;
  items: ConflictWarningItem[];
  footerNote: string;
}

export interface SyncConflictGuardRequest {
  title: string;
  rawMessage: string;
  question: string;
  okLabel: string;
  cancelLabel: string;
  isZh: boolean;
  /** Optional explicit file/folder path (e.g. from FileTree rename guard). */
  targetPath?: string;
}

type GuardHostHandler = (req: SyncConflictGuardRequest) => Promise<boolean>;

let activeGuardHost: GuardHostHandler | null = null;

export function registerSyncConflictGuardHost(handler: GuardHostHandler | null): void {
  activeGuardHost = handler;
}

export function hasSyncConflictGuardHost(): boolean {
  return activeGuardHost !== null;
}

/**
 * Present the structured conflict guard modal when mounted, returning `null`
 * if no UI host is registered so callers can fall back to native confirm.
 */
export async function requestSyncConflictGuard(
  req: SyncConflictGuardRequest,
): Promise<boolean | null> {
  if (!activeGuardHost) return null;
  return activeGuardHost(req);
}

function cleanPathToken(raw: string): string {
  return raw
    .trim()
    .replace(/^[「"'\s]+/, '')
    .replace(/[」"'\s。，,]+$/, '')
    .trim();
}

function parseBulletLine(line: string, isZh: boolean): ConflictWarningItem | null {
  const stripped = line.replace(/^[•·\-*]\s*/, '').trim();
  if (!stripped) return null;

  // Format: `冲突类型：<reason>｜<detail>`
  const typedMatch = /^冲突类型[：:]\s*([^｜|]+?)\s*[｜|]\s*(.+)$/.exec(stripped);
  if (typedMatch) {
    const reason = typedMatch[1].trim();
    const detail = typedMatch[2].trim();

    // Extract quoted or arrow paths from known backend templates
    const arrowRename =
      /(?:原文件名|原目录)[：:]\s*(.+?)\s*→\s*(?:云端新文件名|云端新目录)[：:]\s*(.+)$/.exec(
        detail,
      );
    if (arrowRename) {
      return {
        reason,
        path: `${cleanPathToken(arrowRename[1])} → ${cleanPathToken(arrowRename[2])}`,
      };
    }

    const quotedAll = [...detail.matchAll(/「([^」]+)」/g)].map((m) => m[1].trim());
    if (quotedAll.length >= 2) {
      const affected = /（([^）]+)）/.exec(detail)?.[1]?.trim();
      const base = `${quotedAll[0]} → ${quotedAll[1]}`;
      return { reason, path: affected ? `${base}（${affected}）` : base };
    }
    if (quotedAll.length === 1) {
      return { reason, path: quotedAll[0] };
    }
    return { reason, path: detail };
  }

  return {
    reason: isZh ? '多端并发修改' : 'Concurrent edit',
    path: stripped,
  };
}

/**
 * Parse raw backend conflict protection messages into structured UI sections
 * (headline, advice, 2-column reason/path rows, optional footer note).
 */
export function parseConflictWarningMessage(
  rawMessage: string,
  isZh: boolean,
  targetPath?: string,
): ParsedConflictWarning {
  const text = (rawMessage || '').trim();
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const items: ConflictWarningItem[] = [];
  let footerNote = '';

  const uploadedNoteMatch = /（(其余\s*\d+\s*个无冲突文件已正常上传)）/.exec(text);
  if (uploadedNoteMatch) {
    footerNote = uploadedNoteMatch[1];
  }

  // 1. Bullet lines (`• 冲突类型：...｜...`)
  for (const line of lines) {
    if (/^[•·\-*]\s*/.test(line)) {
      const parsed = parseBulletLine(line, isZh);
      if (parsed) items.push(parsed);
    }
  }

  // 2. Inline list: `已阻止覆盖云端较新版本：<p1>、<p2>[，共 N 个文件 | 等共 N 个文件]。`
  if (items.length === 0) {
    const newerMatch = /已阻止覆盖云端较新版本[：:]\s*([^。\n]+)/.exec(text);
    if (newerMatch) {
      const rawList = newerMatch[1]
        .replace(/\s*(?:等共|，共|,共|共)\s*\d+\s*个文件.*$/, '')
        .trim();
      const totalMatch = /(?:等共|，共|,共|共)\s*(\d+)\s*个文件/.exec(newerMatch[1]);
      for (const part of rawList.split(/[、,，]/)) {
        const p = cleanPathToken(part);
        if (p) {
          items.push({
            reason: isZh ? '云端版本较新' : 'Newer cloud version',
            path: p,
          });
        }
      }
      if (totalMatch && !footerNote) {
        footerNote = isZh
          ? `共涉及 ${totalMatch[1]} 个冲突文件`
          : `${totalMatch[1]} conflicting files in total`;
      }
    }
  }

  // 2b. Repair-upload blocked or folder-rename guard parenthesized file lists (#831):
  //     `检测到云端存在其他设备的较新更新（a.md、b.md，共 2 个文件）`
  //     `云端本目录「dir」下已有其他设备的文件更新（a.md、b.md，共 2 个文件）`
  if (items.length === 0) {
    const parenListMatch =
      /(?:较新更新|文件更新)（([^）]+)）/.exec(text);
    if (parenListMatch) {
      const rawList = parenListMatch[1]
        .replace(/\s*(?:等共|，共|,共|等)\s*\d+\s*个文件.*$/, '')
        .trim();
      const totalMatch = /(?:等共|，共|,共|等)\s*(\d+)\s*个文件/.exec(parenListMatch[1]);
      const reason =
        text.includes('改名') || text.includes('rename')
          ? isZh
            ? '云端已有更新'
            : 'Updated in cloud'
          : isZh
            ? '云端版本较新'
            : 'Newer cloud version';
      for (const part of rawList.split(/[、,，]/)) {
        const p = cleanPathToken(part);
        if (p) {
          items.push({ reason, path: p });
        }
      }
      if (totalMatch && !footerNote) {
        footerNote = isZh
          ? `共涉及 ${totalMatch[1]} 个冲突文件`
          : `${totalMatch[1]} conflicting files in total`;
      }
    }
  }

  // 3. Rename guard or other single-item conflict messages
  if (items.length === 0) {
    const quoted = [...text.matchAll(/「([^」]+)」/g)]
      .map((m) => m[1].trim())
      .filter((q) => q !== '从网盘下载' && q !== '立即同步下载' && q !== '同步下载');
    const inferredReason = text.includes('改名') || text.includes('rename')
      ? isZh
        ? '云端已更新或更名'
        : 'Updated or renamed in cloud'
      : text.includes('同名')
        ? isZh
          ? '同名文件冲突'
          : 'Duplicate filename conflict'
        : isZh
          ? '多端并发修改'
          : 'Concurrent modification';

    if (quoted.length > 0) {
      for (const q of quoted) {
        items.push({ reason: inferredReason, path: q });
      }
    } else if (targetPath && targetPath.trim()) {
      items.push({ reason: inferredReason, path: targetPath.trim() });
    } else if (text) {
      items.push({ reason: inferredReason, path: text });
    }
  }

  if (items.length > 1 && !footerNote) {
    footerNote = isZh
      ? `共涉及 ${items.length} 个冲突项`
      : `${items.length} conflicting items in total`;
  }

  const isRenameGuard =
    text.includes('无法直接改名') ||
    text.includes('before renaming') ||
    text.includes('改名保护');

  const headline = isRenameGuard
    ? isZh
      ? '错误：云端目标文件/目录已有更新或已被移动！已阻止直接改名。'
      : 'Error: Target file/folder changed in the cloud! Rename blocked.'
    : isZh
      ? '错误：检测到多端并发修改！已阻止覆盖云端版本。'
      : 'Error: Concurrent multi-device edits detected! Cloud overwrite blocked.';

  const advice = isRenameGuard
    ? isZh
      ? '处理建议：请先执行同步下载获取最新目录与文件，再重新改名！'
      : 'Advice: Pull the latest cloud changes first, then retry renaming.'
    : isZh
      ? '处理建议：先执行同步下载，处理冲突后再同步上传！'
      : 'Advice: Pull from cloud first, resolve conflicts, then push again.';

  return { headline, advice, items, footerNote };
}
