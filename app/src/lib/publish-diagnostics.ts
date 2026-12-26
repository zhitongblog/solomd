/**
 * publish-diagnostics.ts — Sanitized Publish Diagnostics Logger & Config Validator.
 *
 * Provides three core capabilities for SoloMD's plugin publishing pipeline:
 * 1. Strict log redaction (`redactPublishText` / `redactPublishUrl`) so copied
 *    failure logs NEVER leak Access Tokens, API keys, Bearer/Basic/raw
 *    Authorization headers, Cookies, XML-RPC MetaWeblog credential params, URL
 *    query tokens, or OS home-directory usernames.
 * 2. Structured per-run diagnostic log session (`createPublishLogSession`) that
 *    captures stages, HTTP request/response summaries (status, duration,
 *    redacted error snippets), asset reads, and Unzoo steps, and formats a
 *    ready-to-share diagnostic report.
 * 3. Publisher configuration format validation (`validatePublisherConfig`) so
 *    common misconfigurations (e.g. pasting full CNBlogs URL into `blogApp`,
 *    missing `https://` on site URLs, unencoded `user:pass` in WordPress
 *    BasicAuth, leading `@` in Bluesky handle, whitespace/newlines) are caught
 *    BEFORE saving or publishing with actionable hints and auto-fix suggestions.
 */

import type { InstalledPluginV2Info, PluginConfigFieldV2, UnzooStepOutcome } from './plugin-v2';

export interface PublishLogEntry {
  time: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
  httpStatus?: number;
  durationMs?: number;
}

export interface ConfigValidationIssue {
  fieldKey: string;
  fieldLabel: string;
  code:
    | 'required'
    | 'cnblogs_url_in_blog_app'
    | 'invalid_blog_app'
    | 'url_in_username'
    | 'invalid_url'
    | 'https_required'
    | 'raw_basic_auth'
    | 'invalid_bluesky_handle'
    | 'invalid_number'
    | 'whitespace_in_value';
  message: string;
  /** Optional safe auto-fix value the UI can apply in one click (e.g. extracted BlogApp slug). */
  suggestedValue?: string;
  /**
   * Optional button label override when `suggestedValue` must NOT be echoed
   * verbatim into visible DOM (e.g. secret fields containing newlines).
   */
  suggestedLabel?: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  missingFields: string[];
  issues: ConfigValidationIssue[];
}

const MAX_SCAN_CHARS = 64 * 1024;

const SENSITIVE_QUERY_KEY_PATTERN =
  'access[_-]?token|api[_-]?key|api[_-]?token|apikey|token|secret|app[_-]?secret|client[_-]?secret|refresh[_-]?token|password|passwd|pwd|auth|authorization|key|sig|signature|cookie|session|jwt|bearer';

const SENSITIVE_QUERY_KEY_RE = new RegExp(`^(?:${SENSITIVE_QUERY_KEY_PATTERN})$`, 'i');

const SENSITIVE_URL_QUERY_RE = new RegExp(
  `([?&](?:${SENSITIVE_QUERY_KEY_PATTERN})=)([^&#\\s]+)`,
  'gi',
);

const SENSITIVE_FIELD_KEY_PATTERN =
  'access[_-]?token|api[_-]?key|api[_-]?token|apikey|app[_-]?secret|app[_-]?password|client[_-]?secret|basicAuthB64|access[_-]?jwt|refresh[_-]?jwt|password|passwd|pwd|secret|refresh[_-]?token|private[_-]?key|authorization|cookie|token';

function xmlEscapeSimple(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function expandSecretVariants(extraSecrets?: Iterable<string>): string[] {
  if (!extraSecrets) return [];
  const set = new Set<string>();
  for (const raw of extraSecrets) {
    const s = String(raw ?? '').trim();
    if (s.length < 4) continue;
    set.add(s);
    const xmlEsc = xmlEscapeSimple(s);
    if (xmlEsc !== s) set.add(xmlEsc);
    try {
      const uriEsc = encodeURIComponent(s);
      if (uriEsc !== s) set.add(uriEsc);
    } catch {
      /* ignore malformed surrogate */
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length);
}

/**
 * Redact query-string secrets and userinfo (`https://user:pass@host` or
 * `https://token@host`) from a URL.
 */
export function redactPublishUrl(rawUrl: string): string {
  const s = String(rawUrl ?? '').trim().slice(0, 4096);
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return s
      .replace(/(\bhttps?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@')
      .replace(SENSITIVE_URL_QUERY_RE, '$1[REDACTED]');
  }
}

/**
 * Linear-time redaction of XML-RPC MetaWeblog 3rd `<param>` (password / Access Token)
 * without quadratic regex backtracking on malformed XML.
 */
function redactXmlRpcCredentialParam(input: string): string {
  const methodRe =
    /<methodName>\s*(?:blogger\.getUsersBlogs|metaWeblog\.(?:newPost|editPost|newMediaObject|getPost|getRecentPosts|getCategories))\s*<\/methodName>/gi;
  let out = input;
  let searchFrom = 0;
  while (true) {
    methodRe.lastIndex = searchFrom;
    const m = methodRe.exec(out);
    if (!m) break;
    const paramsStart = out.indexOf('<params>', m.index + m[0].length);
    if (paramsStart < 0) break;
    // Locate the 3rd <param>...</param> linearly.
    let cursor = paramsStart + '<params>'.length;
    let thirdParamStart = -1;
    let thirdParamEnd = -1;
    for (let p = 1; p <= 3; p += 1) {
      const open = out.indexOf('<param>', cursor);
      if (open < 0) break;
      const close = out.indexOf('</param>', open + '<param>'.length);
      if (close < 0) break;
      if (p === 3) {
        thirdParamStart = open;
        thirdParamEnd = close + '</param>'.length;
      }
      cursor = close + '</param>'.length;
    }
    if (thirdParamStart >= 0 && thirdParamEnd > thirdParamStart) {
      const replacement = '<param><value><string>[REDACTED]</string></value></param>';
      out = out.slice(0, thirdParamStart) + replacement + out.slice(thirdParamEnd);
      searchFrom = thirdParamStart + replacement.length;
    } else {
      searchFrom = m.index + m[0].length;
    }
  }
  return out;
}

/**
 * Redact secrets, auth headers, cookies, XML-RPC credential params, base64
 * image blobs, URL tokens, and OS user home directories from any log string.
 */
export function redactPublishText(
  raw: string,
  extraSecrets?: Iterable<string>,
  maxLen = 1200,
): string {
  const full = String(raw ?? '');
  if (!full) return '';
  // Cap scanned buffer before regex passes to eliminate ReDoS / multi-MB work.
  let out = full.length > MAX_SCAN_CHARS ? full.slice(0, MAX_SCAN_CHARS) : full;

  // 1. Explicit secrets first (raw + XML-escaped + URI-encoded, longest first).
  for (const secret of expandSecretVariants(extraSecrets)) {
    out = out.split(secret).join('[REDACTED]');
  }

  // 2. Strip giant base64 image payloads (e.g. XML-RPC <base64>...</base64> or data:image).
  out = out.replace(/<base64>[^<]*<\/base64>/gi, '<base64>[BASE64_OMITTED]</base64>');
  out = out.replace(
    /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{32,}/gi,
    'data:image/[BASE64_OMITTED]',
  );

  // 3. XML-RPC MetaWeblog 3rd <param> (password / Access Token) linearly.
  if (out.includes('<methodName>')) {
    out = redactXmlRpcCredentialParam(out);
  }

  // 4. HTTP Authorization / Proxy-Authorization headers (with or without scheme,
  //    e.g. Bearer/Basic/Token/Digest OR raw Hashnode `Authorization: <token>`).
  out = out.replace(
    /((?:proxy-)?authorization\s*[:=]\s*["']?(?:(?:bearer|basic|token|digest|apikey|oauth)\s+)?)([^\r\n"',;}]+)/gi,
    '$1[REDACTED]',
  );
  // Standalone `Bearer <token>` mentions even without `Authorization:` prefix.
  out = out.replace(/\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi, '$1[REDACTED]');

  // 5. Cookie / Set-Cookie header lines (consume entire line including Expires commas)
  //    and X-Api-Key / X-Auth-Token / X-Access-Token headers.
  out = out.replace(
    /(^|[\r\n{,;]\s*)((?:set-cookie|cookie)\s*[:=]\s*)([^\r\n}]+)/gi,
    '$1$2[REDACTED]',
  );
  out = out.replace(
    /((?:x-api-key|api-key|apikey|x-auth-token|x-access-token)\s*[:=]\s*["']?)([^\r\n"',;}]+)/gi,
    '$1[REDACTED]',
  );

  // 6. JSON / JS object credential fields (double-quoted, single-quoted, escaped quotes, unquoted keys).
  const jsonDoubleRe = new RegExp(
    `(["']?(?:${SENSITIVE_FIELD_KEY_PATTERN})["']?\\s*:\\s*")((?:\\\\.|[^"\\\\])*)(")`,
    'gi',
  );
  out = out.replace(jsonDoubleRe, '$1[REDACTED]$3');
  const jsonSingleRe = new RegExp(
    `(["']?(?:${SENSITIVE_FIELD_KEY_PATTERN})["']?\\s*:\\s*')((?:\\\\.|[^'\\\\])*)(')`,
    'gi',
  );
  out = out.replace(jsonSingleRe, '$1[REDACTED]$3');

  // 7. Key=value credential pairs (quoted or unquoted).
  const kvRe = new RegExp(
    `(\\b(?:${SENSITIVE_FIELD_KEY_PATTERN})\\s*=\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s&"',;\\r\\n}]+)`,
    'gi',
  );
  out = out.replace(kvRe, '$1[REDACTED]');

  // 8. URL userinfo (with or without `:pass`) & sensitive query parameters.
  out = out.replace(/(\bhttps?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@');
  out = out.replace(SENSITIVE_URL_QUERY_RE, '$1[REDACTED]');

  // 9. Common API token prefixes (JWTs, GitHub, OpenAI, Hashnode-style).
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED_JWT]',
  );
  out = out.replace(
    /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk)_[A-Za-z0-9_-]{16,}\b/g,
    '[REDACTED_TOKEN]',
  );

  // 10. Local OS home directory usernames (macOS / Linux / Windows including JSON-escaped `\\`).
  out = out.replace(/(\/(?:Users|home)\/)[^/\s"'`]+/g, '$1[USER]');
  out = out.replace(/([A-Za-z]:\\+Users\\+)[^\\\s"'`]+/g, '$1[USER]');

  // 11. Enforce cap so logs never bloat.
  if (out.length > maxLen) {
    out = `${out.slice(0, maxLen)}… [truncated ${Math.max(out.length, full.length) - maxLen} chars]`;
  }
  return out;
}

/**
 * Extract a clean, redacted error snippet from an HTTP response body (XML fault,
 * JSON message, or stripped HTML text).
 */
export function extractRedactedErrorSnippet(
  body: string,
  extraSecrets?: Iterable<string>,
  maxLen = 280,
): string {
  const raw = String(body ?? '').trim();
  if (!raw) return '';
  const bounded = raw.length > MAX_SCAN_CHARS ? raw.slice(0, MAX_SCAN_CHARS) : raw;

  // XML-RPC faultString
  const xmlFault =
    /<name>faultString<\/name>\s*<value>\s*(?:<string>)?([^<]{1,2000})(?:<\/string>)?\s*<\/value>/i.exec(
      bounded,
    );
  if (xmlFault && xmlFault[1].trim()) {
    return redactPublishText(xmlFault[1].trim(), extraSecrets, maxLen);
  }
  // JSON error / message / errmsg
  if (bounded.startsWith('{') || bounded.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const msg =
        parsed?.message ??
        parsed?.error_description ??
        parsed?.errmsg ??
        (typeof parsed?.error === 'string'
          ? parsed.error
          : (parsed?.error as Record<string, unknown> | undefined)?.message);
      if (typeof msg === 'string' && msg.trim()) {
        return redactPublishText(msg.trim(), extraSecrets, maxLen);
      }
    } catch {
      /* fall through */
    }
  }
  // Strip HTML tags & collapse whitespace (bounded to MAX_SCAN_CHARS)
  const plain = bounded
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return redactPublishText(plain, extraSecrets, maxLen);
}

/**
 * Extract CNBlogs `BlogApp` slug if the user pasted a full blog/RPC URL.
 * Supports slugs containing letters, digits, `_`, `-`, and internal `.` (e.g. `mr.chen`).
 */
export function normalizeCnblogsBlogApp(raw: string): {
  slug: string;
  extractedFromUrl: boolean;
} {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { slug: '', extractedFromUrl: false };
  const urlMatch =
    /^(?:https?:\/\/)?(?:www\.|rpc\.)?cnblogs\.com\/(?:metaweblog\/)?([A-Za-z0-9][A-Za-z0-9_.-]*)(?:[/?#].*)?$/i.exec(
      trimmed,
    );
  if (urlMatch && urlMatch[1]) {
    const cleaned = urlMatch[1].replace(/\.+$/, '');
    if (cleaned) return { slug: cleaned, extractedFromUrl: true };
  }
  return { slug: trimmed, extractedFromUrl: false };
}

export function isValidCnblogsBlogAppSlug(slug: string): boolean {
  const s = String(slug ?? '').trim();
  if (!s || s.length > 64) return false;
  if (s.includes('..')) return false;
  const lower = s.toLowerCase();
  if (lower === 'cnblogs.com' || lower === 'www.cnblogs.com' || lower === 'rpc.cnblogs.com') {
    return false;
  }
  return /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9_-])?$/.test(s);
}

/**
 * Validate a plugin's configuration values & secrets before saving or publishing.
 * Detects both missing required fields and common formatting mistakes.
 */
export function validatePublisherConfig(
  plugin: InstalledPluginV2Info,
  opts?: {
    draftValues?: Record<string, unknown>;
    draftSecrets?: Record<string, string>;
    locale?: string;
  },
): ConfigValidationResult {
  const isZh = (opts?.locale || '').startsWith('zh');
  const fields: PluginConfigFieldV2[] = plugin.manifest.config?.fields ?? [];
  const values = opts?.draftValues ?? plugin.configValues ?? {};
  const draftSecrets = opts?.draftSecrets ?? {};
  const pluginId = plugin.manifest.id;

  const missingFields: string[] = [];
  const issues: ConfigValidationIssue[] = [];

  for (const field of fields) {
    if (field.type === 'secret') {
      const pending = String(draftSecrets[field.key] ?? '');
      const hasSaved = plugin.configuredSecrets.includes(field.key);
      if (field.required && !hasSaved && !pending.trim()) {
        missingFields.push(field.label);
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'required',
          message: isZh
            ? `请填写必填密钥「${field.label}」`
            : `Required secret "${field.label}" is not configured`,
        });
        continue;
      }
      if (pending) {
        if (/[\r\n]/.test(pending)) {
          issues.push({
            fieldKey: field.key,
            fieldLabel: field.label,
            code: 'whitespace_in_value',
            message: isZh
              ? `「${field.label}」包含换行符，请检查是否多粘贴了空白行`
              : `"${field.label}" contains newline characters`,
            suggestedValue: pending.replace(/[\r\n]+/g, '').trim(),
            // NEVER echo secret value into visible DOM button text.
            suggestedLabel: isZh ? '一键清除换行符' : 'Remove newlines',
          });
        }
        if (field.key === 'basicAuthB64' && pending.trim().includes(':')) {
          issues.push({
            fieldKey: field.key,
            fieldLabel: field.label,
            code: 'raw_basic_auth',
            message: isZh
              ? '此处需填写 Base64 编码后的「用户名:应用密码」，不能直接填明文冒号格式'
              : 'Must be Base64(username:application-password), not raw "user:pass"',
          });
        }
      }
      continue;
    }

    const rawVal = values[field.key];
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    const trimmed = strVal.trim();

    if (field.required && !trimmed) {
      missingFields.push(field.label);
      issues.push({
        fieldKey: field.key,
        fieldLabel: field.label,
        code: 'required',
        message: isZh
          ? `请填写必填项「${field.label}」`
          : `Required field "${field.label}" is empty`,
      });
      continue;
    }
    if (!trimmed) continue;

    // CNBlogs-specific format checks
    if (pluginId === 'solomd.publisher.cnblogs' && field.key === 'blogApp') {
      const norm = normalizeCnblogsBlogApp(trimmed);
      if (norm.extractedFromUrl && isValidCnblogsBlogAppSlug(norm.slug)) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'cnblogs_url_in_blog_app',
          message: isZh
            ? `BlogApp 只需填写博客地址末尾的短名「${norm.slug}」，请不要填完整网址`
            : `BlogApp should be only the slug "${norm.slug}", not the full URL`,
          suggestedValue: norm.slug,
        });
      } else if (!isValidCnblogsBlogAppSlug(trimmed)) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_blog_app',
          message: isZh
            ? 'BlogApp 格式有误：请填写 https://www.cnblogs.com/xxx 中的 xxx（不能含斜杠、空格或邮箱）'
            : 'Invalid BlogApp: enter the "xxx" slug from https://www.cnblogs.com/xxx (no slashes, spaces, or email)',
        });
      }
      continue;
    }

    if (pluginId === 'solomd.publisher.cnblogs' && field.key === 'username') {
      if (/^https?:\/\//i.test(trimmed) || trimmed.includes('/')) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'url_in_username',
          message: isZh
            ? '登录用户名不能是网址，请填写博客园「设置 → MetaWeblog 登录用户名」'
            : 'Username cannot be a URL; enter your CNBlogs MetaWeblog login username',
        });
      }
      continue;
    }

    if (pluginId === 'solomd.publisher.bluesky' && field.key === 'handle') {
      if (trimmed.startsWith('@')) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_bluesky_handle',
          message: isZh
            ? `Bluesky Handle 无需前缀 @，建议改为「${trimmed.slice(1)}」`
            : `Remove leading "@" from Bluesky handle (use "${trimmed.slice(1)}")`,
          suggestedValue: trimmed.slice(1),
        });
      } else if (!trimmed.includes('.') || /\s/.test(trimmed)) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_bluesky_handle',
          message: isZh
            ? 'Bluesky Handle 格式应类似 alice.bsky.social（需包含域名且不含空格）'
            : 'Bluesky handle should look like alice.bsky.social (domain without spaces)',
        });
      }
      continue;
    }

    if (/url$/i.test(field.key)) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(trimmed);
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_url',
          message: isZh
            ? `「${field.label}」必须是完整的 http(s):// 网址`
            : `"${field.label}" must be a valid http(s):// URL`,
          suggestedValue: /^[^\s/]+\.[^\s/]+/.test(trimmed) ? `https://${trimmed}` : undefined,
        });
      } else if (
        parsed.protocol !== 'https:' &&
        (field.key === 'siteUrl' || field.key === 'instanceUrl') &&
        plugin.manifest.capabilities.includes('secrets:inject')
      ) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'https_required',
          message: isZh
            ? `「${field.label}」需使用 https://（安全策略要求注入密钥的请求必须走 HTTPS）`
            : `"${field.label}" must use https:// (secret injection requires HTTPS)`,
          suggestedValue: trimmed.replace(/^http:\/\//i, 'https://'),
        });
      }
      continue;
    }

    if (/^max(?:ThreadPosts|CharLimit)$/i.test(field.key)) {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n <= 0) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_number',
          message: isZh
            ? `「${field.label}」必须为正整数`
            : `"${field.label}" must be a positive integer`,
        });
      }
    } else if (field.type === 'number') {
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        issues.push({
          fieldKey: field.key,
          fieldLabel: field.label,
          code: 'invalid_number',
          message: isZh
            ? `「${field.label}」必须为有效数字`
            : `"${field.label}" must be a valid number`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    missingFields,
    issues,
  };
}

/**
 * Infer whether a failure message is likely caused by wrong/expired configuration
 * so the UI can highlight a "Check Configuration / Test Connection" button.
 */
export function inferPublishConfigHint(
  pluginId: string,
  errorMessage: string,
  httpStatus?: number,
  locale?: string,
): string | undefined {
  const isZh = (locale || '').startsWith('zh');
  const msg = String(errorMessage || '');
  const lower = msg.toLowerCase();

  if (pluginId === 'solomd.publisher.cnblogs') {
    if (httpStatus === 404 || lower.includes('404')) {
      return isZh
        ? '常见原因：BlogApp 填错（只能填 https://www.cnblogs.com/xxx 中的 xxx，不能带完整链接）或博客未开通 MetaWeblog。'
        : 'Likely cause: invalid BlogApp (use only the "xxx" slug from cnblogs.com/xxx) or MetaWeblog is not enabled.';
    }
    if (
      httpStatus === 401 ||
      httpStatus === 403 ||
      lower.includes('401') ||
      lower.includes('403') ||
      lower.includes('鉴权') ||
      lower.includes('auth') ||
      lower.includes('token') ||
      lower.includes('login') ||
      lower.includes('密码') ||
      lower.includes('用户名')
    ) {
      return isZh
        ? '常见原因：MetaWeblog 用户名或 Access Token 错误/已过期，或博客园后台 → 设置 → 底部未勾选「允许 MetaWeblog 博客客户端访问」。'
        : 'Likely cause: wrong/expired MetaWeblog username or Access Token, or MetaWeblog access is disabled in CNBlogs settings.';
    }
    if (httpStatus === 500 || lower.includes('500')) {
      return isZh
        ? '常见原因：博客园服务端拒绝请求（如默认分类不存在、Access Token 权限不足、单张图片过大，或 Frontmatter 中 published_cnblogs_id 对应的旧文章已被删除）。'
        : 'Likely cause: CNBlogs rejected the RPC call (invalid category, insufficient Access Token scope, oversized image, or deleted existing post ID).';
    }
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    httpStatus === 404 ||
    lower.includes('not configured') ||
    lower.includes('secret') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('token') ||
    lower.includes('鉴权') ||
    lower.includes('alloweddomains') ||
    lower.includes('allowlist')
  ) {
    return isZh
      ? '请前往「设置 → 插件与发布」核对账号配置与密钥，并点击「测试连接」验证。'
      : 'Open Settings → Plugins & Publish to verify credentials and run "Test Connection".';
  }

  return undefined;
}

export interface PublishLogSessionMeta {
  pluginId: string;
  pluginVersion?: string;
  publisherId: string;
  publisherName: string;
  transport: string;
  mode: 'draft' | 'publish' | 'test';
  assetCount: number;
  existingPostId?: string;
}

export interface PublishLogSession {
  readonly entries: PublishLogEntry[];
  lastHttpStatus?: number;
  info: (stage: string, message: string, extra?: { httpStatus?: number; durationMs?: number }) => void;
  warn: (stage: string, message: string, extra?: { httpStatus?: number; durationMs?: number }) => void;
  error: (stage: string, message: string, extra?: { httpStatus?: number; durationMs?: number }) => void;
  recordUnzooSteps: (steps?: UnzooStepOutcome[]) => void;
  formatReport: (outcome: { success: boolean; status: string; message: string }) => string;
}

function nowTimeStamp(): string {
  const d = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * Create a per-run sanitized diagnostic log session.
 * All logged messages are scrubbed via `redactPublishText` before storage.
 */
export function createPublishLogSession(
  meta: PublishLogSessionMeta,
  extraSecrets?: Iterable<string>,
): PublishLogSession {
  const startedAt = new Date().toISOString();
  const secrets = extraSecrets ? Array.from(extraSecrets) : [];
  const entries: PublishLogEntry[] = [];

  const push = (
    level: PublishLogEntry['level'],
    stage: string,
    message: string,
    extra?: { httpStatus?: number; durationMs?: number },
  ) => {
    if (extra?.httpStatus !== undefined) session.lastHttpStatus = extra.httpStatus;
    entries.push({
      time: nowTimeStamp(),
      level,
      stage,
      message: redactPublishText(message, secrets, 600),
      httpStatus: extra?.httpStatus,
      durationMs: extra?.durationMs,
    });
  };

  const session: PublishLogSession = {
    entries,
    lastHttpStatus: undefined,
    info: (stage, message, extra) => push('info', stage, message, extra),
    warn: (stage, message, extra) => push('warn', stage, message, extra),
    error: (stage, message, extra) => push('error', stage, message, extra),
    recordUnzooSteps(steps) {
      if (!Array.isArray(steps)) return;
      for (const st of steps) {
        const level: PublishLogEntry['level'] =
          st.status === 'failed' ? 'error' : st.status === 'skipped' ? 'warn' : 'info';
        push(level, `unzoo:${st.step}`, st.detail ? `${st.status} — ${st.detail}` : st.status);
      }
    },
    formatReport(outcome) {
      const lines: string[] = [
        '=== SoloMD Publish Diagnostic Log (Redacted / 已脱敏) ===',
        `Time: ${startedAt}`,
        `Plugin: ${meta.pluginId}${meta.pluginVersion ? ` v${meta.pluginVersion}` : ''}`,
        `Publisher: ${meta.publisherName} (${meta.publisherId}, transport=${meta.transport})`,
        `Mode: ${meta.mode} | Local Assets: ${meta.assetCount}${meta.existingPostId ? ` | UpdatePostId: ${meta.existingPostId}` : ''}`,
        `Outcome: ${outcome.success ? 'SUCCESS' : 'FAILED'} (${outcome.status})`,
        `Summary: ${redactPublishText(outcome.message, secrets, 500)}`,
        '--- Timeline ---',
      ];
      for (const e of entries) {
        const metaBits: string[] = [];
        if (e.httpStatus !== undefined) metaBits.push(`HTTP ${e.httpStatus}`);
        if (e.durationMs !== undefined) metaBits.push(`${e.durationMs}ms`);
        const suffix = metaBits.length > 0 ? ` [${metaBits.join(', ')}]` : '';
        lines.push(`[${e.time}] [${e.level.toUpperCase()}] [${e.stage}] ${e.message}${suffix}`);
      }
      lines.push('=== End of Redacted Log (Tokens, Passwords, Cookies & User Paths Removed) ===');
      return lines.join('\n');
    },
  };

  session.info(
    'init',
    `Start ${meta.mode} via ${meta.pluginId} (${meta.transport}), assets=${meta.assetCount}`,
  );
  return session;
}
