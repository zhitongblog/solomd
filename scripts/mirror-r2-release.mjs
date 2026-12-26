#!/usr/bin/env node
/**
 * Mirror a published GitHub Release's assets + `latest.json` index to Cloudflare R2
 * (zero egress cost, global CDN, no 1 GB attachment cap like Gitee).
 *
 * Uses AWS Signature Version 4 directly via Node built-in `crypto` + `fetch`
 * (zero npm dependencies).
 *
 * Required env vars:
 *   R2_ENDPOINT          e.g. https://<account-id>.r2.cloudflarestorage.com
 *   R2_BUCKET            e.g. solomd-releases
 *   R2_ACCESS_KEY_ID
 *   R2_SECRET_ACCESS_KEY
 * Optional:
 *   R2_PUBLIC_BASE_URL   e.g. https://dl.solomd.app (written into latest.json)
 *
 * Usage:
 *   node scripts/mirror-r2-release.mjs --tag v5.6.5 --dir /tmp/release-assets
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--') && i + 1 < argv.length) {
      out[argv[i].slice(2)] = argv[++i];
    }
  }
  return out;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function r2Request({ method, endpoint, bucket, key, body = Buffer.alloc(0), contentType, accessKey, secretKey }) {
  const base = endpoint.replace(/\/+$/, '');
  const encodedKey = key.split('/').map(encodeRfc3986).join('/');
  const urlObj = new URL(`${base}/${encodeRfc3986(bucket)}/${encodedKey}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const payloadHash = method === 'HEAD' ? sha256Hex(Buffer.alloc(0)) : sha256Hex(body);

  const headers = {
    host: urlObj.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    method,
    urlObj.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const reqHeaders = { ...headers, Authorization: authHeader };
  delete reqHeaders.host;

  return fetch(urlObj.toString(), {
    method,
    headers: reqHeaders,
    body: method === 'PUT' ? body : undefined,
  });
}

function guessContentType(name) {
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (name.endsWith('.zip') || name.endsWith('.mcpb')) return 'application/zip';
  if (name.endsWith('.dmg')) return 'application/x-apple-diskimage';
  if (name.endsWith('.msi')) return 'application/x-msi';
  if (name.endsWith('.apk')) return 'application/vnd.android.package-archive';
  return 'application/octet-stream';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tag = (args.tag || '').trim();
  const dir = (args.dir || '').trim();
  const endpoint = (process.env.R2_ENDPOINT || '').trim();
  const bucket = (process.env.R2_BUCKET || '').trim();
  const accessKey = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const publicBase = (process.env.R2_PUBLIC_BASE_URL || 'https://dl.solomd.app').replace(/\/+$/, '');

  if (!tag || !dir) {
    console.error('Usage: node scripts/mirror-r2-release.mjs --tag vX.Y.Z --dir <assets-dir>');
    process.exit(1);
  }
  if (!endpoint || !bucket || !accessKey || !secretKey) {
    console.log('R2 secrets not configured (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY); skipping.');
    process.exit(0);
  }

  const files = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
  let uploaded = 0;
  let skipped = 0;
  const manifestAssets = [];

  for (const name of files) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    const key = `releases/${tag}/${name}`;
    manifestAssets.push({
      name,
      size: stat.size,
      url: `${publicBase}/${key}`,
    });

    // Idempotent check: skip if same byte size already in R2 (always overwrite SHA256SUMS.txt).
    if (name !== 'SHA256SUMS.txt') {
      const head = await r2Request({ method: 'HEAD', endpoint, bucket, key, accessKey, secretKey });
      if (head.ok && Number(head.headers.get('content-length') || -1) === stat.size) {
        console.log(`  = ${name} (already mirrored, ${stat.size} bytes)`);
        skipped += 1;
        continue;
      }
    }

    const body = fs.readFileSync(full);
    const res = await r2Request({
      method: 'PUT',
      endpoint,
      bucket,
      key,
      body,
      contentType: guessContentType(name),
      accessKey,
      secretKey,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`R2 PUT failed for ${key}: HTTP ${res.status} ${txt.slice(0, 200)}`);
    }
    console.log(`  ↑ ${name} (${stat.size} bytes)`);
    uploaded += 1;
  }

  const latestPayload = Buffer.from(
    JSON.stringify(
      {
        tag,
        version: tag.replace(/^v/, ''),
        updatedAt: new Date().toISOString(),
        assets: manifestAssets,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  const latestRes = await r2Request({
    method: 'PUT',
    endpoint,
    bucket,
    key: 'releases/latest.json',
    body: latestPayload,
    contentType: 'application/json; charset=utf-8',
    accessKey,
    secretKey,
  });
  if (!latestRes.ok) {
    throw new Error(`R2 PUT failed for releases/latest.json: HTTP ${latestRes.status}`);
  }
  console.log(`Done: ${uploaded} uploaded, ${skipped} skipped, updated releases/latest.json (${tag})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
