import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createPublishLogSession,
  extractRedactedErrorSnippet,
  inferPublishConfigHint,
  isValidCnblogsBlogAppSlug,
  normalizeCnblogsBlogApp,
  redactPublishText,
  redactPublishUrl,
  validatePublisherConfig,
} from './publish-diagnostics.ts';
import type { InstalledPluginV2Info } from './plugin-v2.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_SRC = join(HERE, '..');

function makeCnblogsPlugin(
  configValues: Record<string, unknown> = {},
  configuredSecrets: string[] = ['accessToken'],
): InstalledPluginV2Info {
  return {
    source: 'installed',
    rootDir: '/tmp/plugins/solomd.publisher.cnblogs',
    configValues,
    configuredSecrets,
    manifest: {
      manifestVersion: 2,
      id: 'solomd.publisher.cnblogs',
      name: '博客园发布器 (CNBlogs)',
      version: '1.0.3',
      capabilities: ['doc:read', 'http:request', 'secrets:inject'],
      permissions: { allowedDomains: ['rpc.cnblogs.com'], allowedUnzooPlugins: [] },
      config: {
        fields: [
          { key: 'blogApp', label: 'BlogApp', type: 'string', required: true },
          { key: 'username', label: 'Username', type: 'string', required: true },
          { key: 'accessToken', label: 'Access Tokens', type: 'secret', required: true },
          { key: 'category', label: 'Category', type: 'string', required: false },
        ],
      },
      publishers: [
        {
          id: 'cnblogs',
          name: '博客园 (CNBlogs)',
          transport: 'openapi',
          entry: 'main.js',
          supportsConnectionTest: true,
        },
      ],
    },
  };
}

describe('publish diagnostics, log redaction, config validation & i18n', () => {
  it('redactPublishText scrubs tokens, auth headers, cookies, XML-RPC MetaWeblog passwords, base64 blobs, and OS user paths', () => {
    const raw = [
      'Authorization: Bearer super_secret_token_999',
      'Cookie: .CNBlogsCookie=abcdef123456; sid=xyz',
      '{"accessToken":"tok_abc12345","appSecret":"wx_secret_777","ok":false}',
      'https://alice:myPass123@rpc.cnblogs.com/metaweblog/demo?access_token=qtok_888&foo=bar',
      'File /Users/alexlee/notes/pic.png and C:\\Users\\Alex\\docs\\a.png',
      'JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890',
      '<methodCall><methodName>metaWeblog.newPost</methodName><params><param><value><string>demo</string></value></param><param><value><string>alice</string></value></param><param><value><string>CNBLOGS_SUPER_TOKEN</string></value></param></params></methodCall>',
      '<base64>iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==</base64>',
    ].join('\n');

    const safe = redactPublishText(raw, ['MY_EXPLICIT_SECRET'], 4000);
    assert.ok(!safe.includes('super_secret_token_999'), 'Bearer token must be redacted');
    assert.ok(!safe.includes('abcdef123456'), 'Cookie value must be redacted');
    assert.ok(!safe.includes('tok_abc12345'), 'JSON accessToken must be redacted');
    assert.ok(!safe.includes('wx_secret_777'), 'JSON appSecret must be redacted');
    assert.ok(!safe.includes('myPass123'), 'URL basic auth password must be redacted');
    assert.ok(!safe.includes('qtok_888'), 'URL query token must be redacted');
    assert.ok(!safe.includes('alexlee'), 'macOS username must be redacted');
    assert.ok(!safe.includes('\\Alex\\'), 'Windows username must be redacted');
    assert.ok(!safe.includes('abcDEF1234567890'), 'JWT must be redacted');
    assert.ok(!safe.includes('CNBLOGS_SUPER_TOKEN'), 'XML-RPC 3rd param token must be redacted');
    assert.ok(!safe.includes('iVBORw0KGgo'), 'Base64 image blob must be omitted');
    assert.match(safe, /\[REDACTED\]/);
    assert.match(safe, /\[BASE64_OMITTED\]/);
    assert.match(safe, /\/Users\/\[USER\]\/notes\/pic\.png/);
    assert.match(safe, /C:\\Users\\\[USER\]\\docs\\a\.png/);
  });

  it('redactPublishText blocks adversarial bypasses: quoted key=value, raw Authorization, Set-Cookie with Expires comma, escaped JSON quotes, apiToken/accessJwt, colon-less URL userinfo, JSON-escaped Windows paths, and XML/URI-escaped extraSecrets', () => {
    const raw = [
      'token="quoted_secret_111" access_token=\'single_secret_222\'',
      'Authorization: hn_pat_raw_hashnode_333',
      'Invalid Bearer bare_bearer_token_444',
      'Set-Cookie: Expires=Wed, 21 Oct 2026 07:28:00 GMT; session=COOKIE_SECRET_555',
      '{"password":"abc\\"def_escaped_666","apiToken":"hn_777","accessJwt":"bsky_888","client_secret":"cli_999"}',
      '{ accessToken: "unquoted_js_key_101" }',
      'https://solo_token_202@api.example.com/v1?pwd=p303&refresh_token=r404',
      '{"path":"C:\\\\Users\\\\AlexSecret\\\\note.md"}',
      'Reflected XML secret: a&amp;b&lt;secret&gt; and URI: a%26b%3Csecret%3E',
    ].join('\n');

    const safe = redactPublishText(raw, ['a&b<secret>'], 4000);
    for (const forbidden of [
      'quoted_secret_111',
      'single_secret_222',
      'hn_pat_raw_hashnode_333',
      'bare_bearer_token_444',
      'COOKIE_SECRET_555',
      'def_escaped_666',
      'hn_777',
      'bsky_888',
      'cli_999',
      'unquoted_js_key_101',
      'solo_token_202',
      'p303',
      'r404',
      'AlexSecret',
      'a&amp;b&lt;secret&gt;',
      'a%26b%3Csecret%3E',
    ]) {
      assert.ok(!safe.includes(forbidden), `must redact "${forbidden}", got:\n${safe}`);
    }
  });

  it('redactPublishUrl strips credentials and query tokens while keeping host/path intact', () => {
    const clean = redactPublishUrl(
      'https://u:p@api.example.com/v1/posts?access_token=abc123&page=2&api_key=secret99',
    );
    assert.ok(!clean.includes('abc123'));
    assert.ok(!clean.includes('secret99'));
    assert.ok(!clean.includes('u:p@'));
    assert.match(clean, /https:\/\/api\.example\.com\/v1\/posts/);
    assert.match(clean, /page=2/);
  });

  it('extractRedactedErrorSnippet parses XML-RPC faultString, JSON error, and stripped HTML safely', () => {
    const xml = '<methodResponse><fault><value><struct><member><name>faultString</name><value><string>Invalid token access_token=leak123</string></value></member></struct></value></fault></methodResponse>';
    const s1 = extractRedactedErrorSnippet(xml);
    assert.ok(s1.includes('Invalid token'));
    assert.ok(!s1.includes('leak123'));

    const json = JSON.stringify({ code: 401, message: 'Bad Authorization: Bearer xyz987654' });
    const s2 = extractRedactedErrorSnippet(json);
    assert.ok(s2.includes('Bad Authorization'));
    assert.ok(!s2.includes('xyz987654'));

    const html = '<html><head><style>body{color:red}</style></head><body><h1>404 Not Found</h1><p>Blog not found</p></body></html>';
    const s3 = extractRedactedErrorSnippet(html);
    assert.equal(s3, '404 Not Found Blog not found');
  });

  it('normalizeCnblogsBlogApp extracts slug from full CNBlogs URLs and preserves clean slugs', () => {
    assert.deepEqual(normalizeCnblogsBlogApp('https://www.cnblogs.com/alice/'), {
      slug: 'alice',
      extractedFromUrl: true,
    });
    assert.deepEqual(normalizeCnblogsBlogApp('https://rpc.cnblogs.com/metaweblog/bob_dev'), {
      slug: 'bob_dev',
      extractedFromUrl: true,
    });
    assert.deepEqual(normalizeCnblogsBlogApp('cnblogs.com/my-blog/p/12345.html'), {
      slug: 'my-blog',
      extractedFromUrl: true,
    });
    assert.deepEqual(normalizeCnblogsBlogApp('https://www.cnblogs.com/mr.chen/'), {
      slug: 'mr.chen',
      extractedFromUrl: true,
    });
    assert.equal(isValidCnblogsBlogAppSlug('mr.chen'), true);
    assert.equal(isValidCnblogsBlogAppSlug('bad..slug'), false);
    assert.equal(isValidCnblogsBlogAppSlug('www.cnblogs.com'), false);
    assert.deepEqual(normalizeCnblogsBlogApp('clean-slug'), {
      slug: 'clean-slug',
      extractedFromUrl: false,
    });
  });

  it('validatePublisherConfig detects CNBlogs URL-in-blogApp, invalid slug, URL-in-username, missing secrets, WordPress HTTP/raw BasicAuth, and Bluesky @handle', () => {
    // 1. CNBlogs URL pasted into blogApp -> suggests exact slug
    const cnUrlRes = validatePublisherConfig(
      makeCnblogsPlugin({ blogApp: 'https://www.cnblogs.com/alice/', username: 'alice' }),
      { locale: 'zh' },
    );
    assert.equal(cnUrlRes.valid, false);
    assert.equal(cnUrlRes.issues[0].code, 'cnblogs_url_in_blog_app');
    assert.equal(cnUrlRes.issues[0].suggestedValue, 'alice');

    // 2. CNBlogs invalid email/spaces in blogApp & URL in username & missing secret
    const cnBadRes = validatePublisherConfig(
      makeCnblogsPlugin({ blogApp: 'alice@qq.com', username: 'https://cnblogs.com/alice' }, []),
      { locale: 'zh' },
    );
    assert.equal(cnBadRes.valid, false);
    assert.ok(cnBadRes.issues.some((i) => i.code === 'invalid_blog_app'));
    assert.ok(cnBadRes.issues.some((i) => i.code === 'url_in_username'));
    assert.ok(cnBadRes.issues.some((i) => i.fieldKey === 'accessToken' && i.code === 'required'));

    // 3. Valid CNBlogs config passes (including dotted legacy slug mr.chen)
    const cnOk = validatePublisherConfig(
      makeCnblogsPlugin({ blogApp: 'mr.chen', username: 'alice' }),
      { locale: 'zh' },
    );
    assert.equal(cnOk.valid, true);

    // 3b. Secret with newline provides non-echoing suggestedLabel (NEVER leaks secret into visible DOM button!)
    const secretNlRes = validatePublisherConfig(makeCnblogsPlugin({ blogApp: 'alice', username: 'alice' }, []), {
      draftSecrets: { accessToken: 'TOP_SECRET_TOKEN\n' },
      locale: 'zh',
    });
    assert.equal(secretNlRes.valid, false);
    assert.equal(secretNlRes.issues[0].code, 'whitespace_in_value');
    assert.ok(secretNlRes.issues[0].suggestedLabel);
    assert.ok(!secretNlRes.issues[0].suggestedLabel!.includes('TOP_SECRET_TOKEN'));

    // 4. WordPress http:// siteUrl + raw user:pass in basicAuthB64
    const wpPlugin: InstalledPluginV2Info = {
      ...makeCnblogsPlugin({ siteUrl: 'http://myblog.example.com' }, []),
      manifest: {
        ...makeCnblogsPlugin().manifest,
        id: 'solomd.publisher.wordpress',
        config: {
          fields: [
            { key: 'siteUrl', label: 'Site URL', type: 'string', required: true },
            { key: 'basicAuthB64', label: 'Basic Auth', type: 'secret', required: true },
          ],
        },
      },
    };
    const wpRes = validatePublisherConfig(wpPlugin, {
      draftValues: { siteUrl: 'http://myblog.example.com' },
      draftSecrets: { basicAuthB64: 'admin:secretpass' },
      locale: 'en',
    });
    assert.equal(wpRes.valid, false);
    assert.ok(wpRes.issues.some((i) => i.code === 'https_required' && i.suggestedValue === 'https://myblog.example.com'));
    assert.ok(wpRes.issues.some((i) => i.code === 'raw_basic_auth'));

    // 5. Bluesky leading @ suggests stripped handle
    const bskyPlugin: InstalledPluginV2Info = {
      ...makeCnblogsPlugin({ handle: '@alice.bsky.social' }, ['appPassword']),
      manifest: {
        ...makeCnblogsPlugin().manifest,
        id: 'solomd.publisher.bluesky',
        config: {
          fields: [
            { key: 'handle', label: 'Handle', type: 'string', required: true },
            { key: 'appPassword', label: 'App Password', type: 'secret', required: true },
          ],
        },
      },
    };
    const bskyRes = validatePublisherConfig(bskyPlugin, { locale: 'en' });
    assert.equal(bskyRes.valid, false);
    assert.equal(bskyRes.issues[0].code, 'invalid_bluesky_handle');
    assert.equal(bskyRes.issues[0].suggestedValue, 'alice.bsky.social');
  });

  it('inferPublishConfigHint maps CNBlogs 401/403/404/500 errors to actionable troubleshooting hints', () => {
    const h404 = inferPublishConfigHint('solomd.publisher.cnblogs', 'HTTP 404', 404, 'zh');
    assert.ok(h404 && h404.includes('BlogApp'));
    const h401 = inferPublishConfigHint('solomd.publisher.cnblogs', 'HTTP 401', 401, 'zh');
    assert.ok(h401 && h401.includes('Access Token'));
    const h500 = inferPublishConfigHint('solomd.publisher.cnblogs', 'HTTP 500', 500, 'zh');
    assert.ok(h500 && h500.includes('published_cnblogs_id'));
  });

  it('createPublishLogSession produces a redacted diagnostic report', () => {
    const log = createPublishLogSession({
      pluginId: 'solomd.publisher.cnblogs',
      pluginVersion: '1.0.3',
      publisherId: 'cnblogs',
      publisherName: '博客园 (CNBlogs)',
      transport: 'openapi',
      mode: 'draft',
      assetCount: 1,
    });
    log.info('http:req', 'POST https://rpc.cnblogs.com/metaweblog/demo?token=secret_123');
    log.error('http:res', 'HTTP 401 Authorization: Bearer my_secret_bearer', {
      httpStatus: 401,
      durationMs: 245,
    });
    const report = log.formatReport({
      success: false,
      status: 'failed',
      message: '博客园鉴权失败 access_token=tok_xyz',
    });
    assert.ok(report.includes('SoloMD Publish Diagnostic Log'));
    assert.ok(report.includes('HTTP 401, 245ms'));
    assert.ok(!report.includes('secret_123'));
    assert.ok(!report.includes('my_secret_bearer'));
    assert.ok(!report.includes('tok_xyz'));
  });

  it('defines localized cmd.publish.open and publish diagnostic keys across all 35 locales and wires UI', () => {
    const locales = [
      'en', 'zh', 'zh-TW', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'nl', 'pl', 'pt',
      'ru', 'sv', 'tr', 'uk', 'ar', 'vi', 'id', 'th', 'hi', 'cs', 'he', 'no', 'da', 'fi',
      'ca', 'ro', 'hu', 'el', 'sk', 'ms', 'hr', 'fa', 'ur',
    ];
    for (const loc of locales) {
      const src = readFileSync(join(APP_SRC, 'i18n', `${loc}.ts`), 'utf8');
      assert.match(src, /publish:\s*\{\s*\n\s*open:/, `${loc}.ts must define cmd.publish.open`);
      assert.match(src, /diagnosticLogTitle:/, `${loc}.ts must define publish.diagnosticLogTitle`);
      assert.match(src, /copyLogBtn:/, `${loc}.ts must define publish.copyLogBtn`);
      assert.match(src, /missingOrInvalidConfig:/, `${loc}.ts must define publish.missingOrInvalidConfig`);
      assert.equal(src.includes('\r\n'), false, `${loc}.ts must keep LF line endings`);
    }

    const modal = readFileSync(join(APP_SRC, 'components', 'PublishModal.vue'), 'utf8');
    assert.match(modal, /validatePublisherConfig/);
    assert.match(modal, /copyDiagnosticLog/);
    assert.match(modal, /diagnosticRedactedNote/);

    const pv2 = readFileSync(join(APP_SRC, 'components', 'PluginsV2Section.vue'), 'utf8');
    assert.match(pv2, /validatePublisherConfig/);
    assert.match(pv2, /applySuggestedFieldValue/);
    assert.match(pv2, /createPublishLogSession/);
  });
});
