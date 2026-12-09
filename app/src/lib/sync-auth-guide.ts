/**
 * #835 — Unified classifier & guided recovery state for actionable sync auth,
 * credential, passphrase, and missing-directory errors across all sync channels
 * (Cloud Drive API / Baidu / Alipan / OneDrive / Dropbox / Google Drive / R2,
 * WebDAV, and Local Cloud Folder).
 *
 * Keeps users from getting stuck on opaque API codes like `errno=-6 Invalid Bduss`
 * or `HTTP 401` by providing:
 *   1. A 1-click guided confirmation dialog (debounced per issue key) that jumps
 *      straight to Settings → Sync → the exact failing sub-tab.
 *   2. A persistent clickable warning chip in `StatsPill` until the user fixes it.
 *   3. An inline actionable warning banner inside `WebdavSyncSettings` (with a
 *      1-click "Re-authorize" button for OAuth providers) that auto-clears as soon
 *      as credentials are updated or a sync succeeds.
 */

export type SyncIssueChannel = 'cloud_api' | 'webdav' | 'local_vault';

export type SyncIssueKind =
  | 'oauth_expired'
  | 'credentials_invalid'
  | 'passphrase_mismatch'
  | 'vault_dir_missing';

export interface SyncAuthGuideIssue {
  /** Deduplication key (e.g. `cloud_api:baidu:oauth_expired`). */
  key: string;
  channel: SyncIssueChannel;
  kind: SyncIssueKind;
  provider?: string;
  rawMessage: string;
  titleZh: string;
  titleEn: string;
  detailZh: string;
  detailEn: string;
  actionLabelZh: string;
  actionLabelEn: string;
  pillLabelZh: string;
  pillLabelEn: string;
  detectedAt: number;
}

export const SYNC_AUTH_ISSUE_EVENT = 'solomd:sync-auth-issue';

const PROVIDER_NAMES: Record<string, { zh: string; en: string }> = {
  baidu: { zh: '百度网盘', en: 'Baidu Netdisk' },
  alipan: { zh: '阿里云盘', en: 'Aliyun Drive' },
  onedrive: { zh: 'OneDrive', en: 'OneDrive' },
  dropbox: { zh: 'Dropbox', en: 'Dropbox' },
  gdrive: { zh: 'Google Drive', en: 'Google Drive' },
  r2: { zh: 'Cloudflare R2', en: 'Cloudflare R2' },
};

function providerLabel(provider?: string): { zh: string; en: string } {
  const key = (provider || '').trim().toLowerCase();
  return PROVIDER_NAMES[key] ?? { zh: '网盘直连', en: 'Cloud Drive' };
}

/**
 * Classify a sync failure message into an actionable user-fixable issue, or
 * return `null` for ordinary transient errors (network blips, conflicts, etc.).
 */
export function classifySyncAuthIssue(
  channel: SyncIssueChannel,
  err: unknown,
  provider?: string,
): SyncAuthGuideIssue | null {
  const rawMessage = String((err as Error)?.message ?? err ?? '').trim();
  if (!rawMessage) return null;

  // Never treat multi-device conflict protection as an auth/credential issue.
  if (rawMessage.includes('检测到多端并发修改') || /concurrent modification/i.test(rawMessage)) {
    return null;
  }

  const prov = (provider || '').trim().toLowerCase();
  const pname = providerLabel(prov);
  const now = Date.now();

  // 1. E2EE passphrase mismatch (applies to any encrypted sync channel)
  if (
    /加密口令|口令错误|口令不匹配|解密失败|无法解密|wrong passphrase|invalid passphrase|decryption failed|aead/i.test(
      rawMessage,
    )
  ) {
    const chZh =
      channel === 'webdav' ? 'WebDAV' : channel === 'local_vault' ? '本地网盘目录' : pname.zh;
    const chEn =
      channel === 'webdav' ? 'WebDAV' : channel === 'local_vault' ? 'Local Cloud Folder' : pname.en;
    return {
      key: `${channel}:${prov || 'default'}:passphrase_mismatch`,
      channel,
      kind: 'passphrase_mismatch',
      provider: prov || undefined,
      rawMessage,
      titleZh: `${chZh} 加密口令不匹配`,
      titleEn: `${chEn} Encryption Passphrase Mismatch`,
      detailZh: `无法使用当前口令解密云端同步数据，多端同步已暂停。请前往「设置 → 同步」核对各设备填写的端到端加密口令是否完全一致。`,
      detailEn: `Sync paused because the current passphrase could not decrypt remote data. Open Settings → Sync and verify that every device uses the exact same encryption passphrase.`,
      actionLabelZh: '检查加密口令',
      actionLabelEn: 'Check Passphrase',
      pillLabelZh: `${chZh}口令不匹配 · 点击检查`,
      pillLabelEn: `${chEn} passphrase error · Fix`,
      detectedAt: now,
    };
  }

  // 2. Cloud Drive API — OAuth token expiry or R2 key error
  if (channel === 'cloud_api') {
    if (prov === 'r2') {
      if (
        /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|HTTP\s*(?:401|403)|\b401\b|\b403\b|密钥|凭据/i.test(
          rawMessage,
        )
      ) {
        return {
          key: 'cloud_api:r2:credentials_invalid',
          channel: 'cloud_api',
          kind: 'credentials_invalid',
          provider: 'r2',
          rawMessage,
          titleZh: 'Cloudflare R2 访问密钥无效或无权限',
          titleEn: 'Cloudflare R2 Credentials Invalid',
          detailZh:
            'Cloudflare R2 拒绝了当前 Access Key / Secret Key 或存储桶权限不足。请前往「设置 → 同步 → 网盘直连 API」核对 Endpoint、Bucket 与 API Token。',
          detailEn:
            'Cloudflare R2 rejected your Access Key / Secret Key or bucket permissions. Open Settings → Sync → Direct Cloud API to verify your credentials.',
          actionLabelZh: '检查 R2 密钥',
          actionLabelEn: 'Check R2 Keys',
          pillLabelZh: 'R2 密钥失效 · 点击检查',
          pillLabelEn: 'R2 credentials invalid · Fix',
          detectedAt: now,
        };
      }
      return null;
    }

    if (
      /errno\s*=\s*(?:-6|110|111)\b|Invalid Bduss|授权已过期|重新授权登录|AccessTokenInvalid|AccessTokenExpired|InvalidAuthenticationToken|CompactToken|expired_access_token|invalid_access_token|UNAUTHENTICATED|Invalid Credentials|invalid_grant|HTTP\s*401|\b401\b|Unauthorized/i.test(
        rawMessage,
      )
    ) {
      const ttlHintZh =
        prov === 'baidu'
          ? '百度网盘开放平台 OAuth 令牌默认有效期 30 天（或因账号登录态变更失效），过期后云端笔记完全安全，只需重新授权登录一次即可立即恢复同步。'
          : `${pname.zh} 授权令牌已过期或失效，云端笔记不受影响，只需重新授权登录一次即可立即恢复多端同步。`;
      const ttlHintEn =
        prov === 'baidu'
          ? 'Baidu Netdisk OAuth tokens expire after ~30 days (or when your login session changes). Your cloud notes are safe — re-authorize once to resume syncing.'
          : `Your ${pname.en} authorization token has expired or been revoked. Your cloud notes are safe — re-authorize once to resume syncing.`;
      return {
        key: `cloud_api:${prov || 'oauth'}:oauth_expired`,
        channel: 'cloud_api',
        kind: 'oauth_expired',
        provider: prov || undefined,
        rawMessage,
        titleZh: `${pname.zh}授权已过期`,
        titleEn: `${pname.en} Authorization Expired`,
        detailZh: ttlHintZh,
        detailEn: ttlHintEn,
        actionLabelZh: '立即重新授权',
        actionLabelEn: 'Re-authorize Now',
        pillLabelZh: `${pname.zh}授权已过期 · 点击重新授权`,
        pillLabelEn: `${pname.en} auth expired · Re-authorize`,
        detectedAt: now,
      };
    }
    return null;
  }

  // 3. WebDAV — 401 / 403 / password failure
  if (channel === 'webdav') {
    if (
      /HTTP\s*(?:401|403)|\b401\b|\b403\b|Unauthorized|Forbidden|身份验证失败|认证失败|密码错误|账号或密码/i.test(
        rawMessage,
      )
    ) {
      return {
        key: 'webdav:default:credentials_invalid',
        channel: 'webdav',
        kind: 'credentials_invalid',
        rawMessage,
        titleZh: 'WebDAV 账号或应用密码失效',
        titleEn: 'WebDAV Authentication Failed',
        detailZh:
          'WebDAV 服务器拒绝了当前登录凭据（常见于坚果云/Nextcloud 应用密码过期或变更）。请前往「设置 → 同步 → WebDAV」更新账号与应用密码。',
        detailEn:
          'Your WebDAV server rejected the current credentials (e.g. an expired app password). Open Settings → Sync → WebDAV to update your username and password.',
        actionLabelZh: '更新 WebDAV 凭据',
        actionLabelEn: 'Update WebDAV Credentials',
        pillLabelZh: 'WebDAV 认证失败 · 点击修复',
        pillLabelEn: 'WebDAV auth failed · Fix',
        detectedAt: now,
      };
    }
    return null;
  }

  // 4. Local Cloud Folder — missing / unmounted sync directory
  if (channel === 'local_vault') {
    if (
      /目录不存在|路径不存在|找不到.*目录|无法访问|does not exist|no such file|cannot find the path|not a directory/i.test(
        rawMessage,
      )
    ) {
      return {
        key: 'local_vault:default:vault_dir_missing',
        channel: 'local_vault',
        kind: 'vault_dir_missing',
        rawMessage,
        titleZh: '本地网盘同步目录不可访问',
        titleEn: 'Local Cloud Sync Folder Unavailable',
        detailZh:
          '配置的本地网盘同步目录当前不存在或尚未挂载（如网盘客户端未启动或磁盘路径变化）。请前往「设置 → 同步 → 本地网盘目录」检查或重新选择。',
        detailEn:
          'The configured local cloud sync directory is missing or unmounted. Open Settings → Sync → Local Cloud Folder to verify or re-select it.',
        actionLabelZh: '检查同步目录',
        actionLabelEn: 'Check Sync Folder',
        pillLabelZh: '同步目录不可访问 · 点击检查',
        pillLabelEn: 'Sync folder missing · Fix',
        detectedAt: now,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Lightweight shared in-memory state + CustomEvent broadcast (browser/Tauri)
// ---------------------------------------------------------------------------

let activeIssue: SyncAuthGuideIssue | null = null;
const promptedIssueKeys = new Set<string>();

function broadcastIssue(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<SyncAuthGuideIssue | null>(SYNC_AUTH_ISSUE_EVENT, {
      detail: activeIssue,
    }),
  );
}

export function getActiveSyncAuthIssue(): SyncAuthGuideIssue | null {
  return activeIssue;
}

export function reportSyncAuthIssue(issue: SyncAuthGuideIssue): void {
  activeIssue = issue;
  broadcastIssue();
}

export function clearSyncAuthIssue(channel?: SyncIssueChannel): void {
  if (!activeIssue) return;
  if (!channel || activeIssue.channel === channel) {
    promptedIssueKeys.delete(activeIssue.key);
    activeIssue = null;
    broadcastIssue();
  }
}

export function hasPromptedSyncAuthIssue(key: string): boolean {
  return promptedIssueKeys.has(key);
}

export function markSyncAuthIssuePrompted(key: string): void {
  promptedIssueKeys.add(key);
}

export function resetSyncAuthGuideStateForTests(): void {
  activeIssue = null;
  promptedIssueKeys.clear();
}

/**
 * Open Settings → Sync and switch directly to the exact sub-tab for `issue`.
 */
export function openSyncSettingsForIssue(issue: Pick<SyncAuthGuideIssue, 'channel'>): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('solomd:open-settings', {
      detail: { section: 'sync', syncBranch: issue.channel },
    }),
  );
}
