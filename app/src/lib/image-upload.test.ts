import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatGithubImageKey,
  previewGithubImagePath,
  resolveUploader,
  sanitizeImagePathSegment,
  type ImageUploadSettings,
} from './image-upload.ts';

const FIXED_DATE = new Date(2026, 11, 10, 13, 49, 11, 577); // 2026-12-10 13:49:11.577 local

function baseSettings(overrides: Partial<ImageUploadSettings> = {}): ImageUploadSettings {
  return {
    imageUploader: 'github',
    imageUploadOnPaste: true,
    imageUploadKeepLocal: false,
    picgoEndpoint: '',
    imageUploadCommand: '',
    smmsToken: '',
    s3Endpoint: '',
    s3Region: 'us-east-1',
    s3Bucket: '',
    s3AccessKeyId: '',
    s3SecretAccessKey: '',
    s3PathPrefix: 'images/',
    s3CustomDomain: '',
    s3UsePathStyle: false,
    ghImageRepo: 'owner/img-bed',
    ghImageBranch: 'main',
    ghImageToken: 'ghp_test',
    ghImagePathPrefix: 'images/',
    ghImageDirTemplate: '',
    ghImageFilenameTemplate: '',
    ghImageCdn: 'jsdelivr',
    ...overrides,
  };
}

test('#847 empty templates stay 100% backward-compatible with ghImagePathPrefix + filename', () => {
  const key = formatGithubImageKey({
    dirTemplate: '',
    pathPrefix: 'images/',
    filenameTemplate: '',
    filename: 'paste-12345.png',
    now: FIXED_DATE,
  });
  assert.equal(key, 'images/paste-12345.png');

  const resolved = resolveUploader(baseSettings(), 'paste-12345.png');
  assert.ok(resolved);
  assert.equal(resolved.cfg.kind, 'github');
  assert.equal(resolved.cfg.key, 'images/paste-12345.png');
});

test('#847 supports PicGo-compatible directory & filename templates', () => {
  const key = formatGithubImageKey({
    dirTemplate: 'images/{y}/{m}/',
    pathPrefix: 'ignored/',
    filenameTemplate: '{y}{m}{d}{h}{i}{s}{ms}-{origin}',
    filename: 'demo-shot.png',
    now: FIXED_DATE,
  });
  assert.equal(key, 'images/2026/12/20261210134911577-demo-shot.png');

  // Explicit {ext} placeholder does not double-append extension.
  const explicitExt = formatGithubImageKey({
    dirTemplate: 'assets/{y}/{m}/{d}',
    filenameTemplate: '{origin}-{rand}.{ext}',
    filename: 'Cover.JPG',
    now: FIXED_DATE,
    rand: 'abc123',
  });
  assert.equal(explicitExt, 'assets/2026/12/10/Cover-abc123.jpg');

  // Placeholders inside legacy ghImagePathPrefix also work when dirTemplate is blank.
  const viaPrefix = formatGithubImageKey({
    dirTemplate: '',
    pathPrefix: 'blog/{y}/{m}/',
    filenameTemplate: '{y}{m}{d}-{origin}',
    filename: 'hero.webp',
    now: FIXED_DATE,
  });
  assert.equal(viaPrefix, 'blog/2026/12/20261210-hero.webp');
});

test('#847 sanitizes illegal characters and path traversal safely while keeping CJK', () => {
  assert.equal(
    sanitizeImagePathSegment('a:b<c>d|e"f\'g*h?i$j#k&l@m(n)[o]^p~q'),
    'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q',
  );

  const key = formatGithubImageKey({
    dirTemplate: '../images/{y}//{m}/../sub:dir/',
    filenameTemplate: '{y}{m}{d}-{origin}',
    filename: '架构图 (最终版) #1?.png',
    now: FIXED_DATE,
  });
  assert.equal(key, 'images/2026/12/sub-dir/20261210-架构图-最终版-1.png');
});

test('#847 previewGithubImagePath renders both repo key and encoded CDN URL', () => {
  const preview = previewGithubImagePath(
    baseSettings({
      ghImageDirTemplate: 'images/{y}/{m}/',
      ghImageFilenameTemplate: '{y}{m}{d}{h}{i}{s}{ms}-{origin}',
      ghImageCdn: 'jsdelivr',
    }),
    '架构图.png',
    FIXED_DATE,
  );
  assert.equal(preview.key, 'images/2026/12/20261210134911577-架构图.png');
  assert.equal(
    preview.url,
    'https://cdn.jsdelivr.net/gh/owner/img-bed@main/images/2026/12/20261210134911577-%E6%9E%B6%E6%9E%84%E5%9B%BE.png',
  );

  const rawPreview = previewGithubImagePath(
    baseSettings({
      ghImageDirTemplate: 'img/{y}/',
      ghImageFilenameTemplate: '{origin}-{rand}',
      ghImageCdn: 'raw',
    }),
    'test.png',
    FIXED_DATE,
  );
  assert.equal(
    rawPreview.url,
    'https://raw.githubusercontent.com/owner/img-bed/main/img/2026/test-a1b2c3.png',
  );
});
