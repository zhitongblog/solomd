import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = resolve(SRC_DIR, '../..');
const ASC_DIR = resolve(REPO_DIR, 'app-store/v5');
const PLAY_DIR = resolve(REPO_DIR, 'app-store/google-play/listings');

const APPLE_LEAK_RE = /(?<![A-Za-z])(?:iPhone|iPad|iCloud)/i;
const LOCALIZED_FILES_LEAK_RE =
  /(?:der\s+Dateien-App|l['’]app\s+Fichiers|de\s+la\s+app\s+Archivos|la\s+app\s+Archivos|nell['’]app\s+File\b|「ファイル」\s*App|파일\s*앱|in\s+de\s+app\s+Bestanden|w\s+aplikacji\s+Pliki|no\s+app\s+Arquivos|в\s+приложении\s*«Файлы»|i\s+appen\s+Filer|Dosyalar\s+uygulamasındaki|у\s+застосунку\s*«Файли»|appen\s+Arkiver|Files\s*ऐप|aplikasi\s+File\b|aplica[cç][aã]o\s+Ficheiros|แอปไฟล์\s*\(Files\)|ứng\s+dụng\s+Tệp|「文件」\s*App|「檔案」\s*App|تطبيق\s*«الملفات»|באפליקציית\s*קבצים|aplikaci\s+Soubory|Tiedostot-sovelluksessa|Filer-appen|a\s+l['’]app\s+Arxius|în\s+aplicația\s+Fișiere|a\s+Fájlok\s+appban|στην\s+εφαρμογή\s+Αρχεία|aplikácii\s+Súbory|aplikasi\s+Fail|aplikaciji\s+Datoteke)/i;
const DOUBLE_WEBDAV_RE = /\bWebDAV\s*[,،、・·و]\s*WebDAV\b/i;
const GRAMMAR_BAD_RE =
  /(?:\bthe\s+device\s+storage\b|\bde\s+le\s+stockage\s+local\b|\bde\s+el\s+almacenamiento\s+local\b|Android\s+위한|\bmuistiinpanoille\s+Android\.|\bmunkaterület\s+Android\.)/i;

interface AscEntry {
  name: string;
  subtitle: string;
  keywords: string;
  promotionalText: string;
}

test('App Store v5 metadata obeys strict character limits and keyword hygiene', (t) => {
  const sharedPath = resolve(ASC_DIR, 'shared.json');
  if (!existsSync(sharedPath)) {
    t.skip('app-store/v5 not present in sparse checkout');
    return;
  }
  const shared = JSON.parse(readFileSync(sharedPath, 'utf8')) as Record<string, AscEntry>;
  const locales = Object.keys(shared);
  assert.ok(locales.length >= 39, `expected >= 39 ASC locales, got ${locales.length}`);

  const cjkLocales = new Set(['zh-Hans', 'zh-Hant', 'ja', 'ko']);
  for (const [loc, entry] of Object.entries(shared)) {
    assert.ok(entry.name.length > 0 && entry.name.length <= 30, `${loc} name=${entry.name.length}`);
    assert.ok(entry.subtitle.length > 0 && entry.subtitle.length <= 30, `${loc} subtitle=${entry.subtitle.length}`);
    assert.ok(entry.keywords.length > 0 && entry.keywords.length <= 100, `${loc} keywords=${entry.keywords.length}`);
    assert.ok(entry.promotionalText.length > 0 && entry.promotionalText.length <= 170, `${loc} promo=${entry.promotionalText.length}`);
    assert.doesNotMatch(entry.keywords, /[\s，、]/, `${loc} keywords must not contain spaces or fullwidth commas`);
    assert.doesNotMatch(entry.keywords, /^,|,$|,,/, `${loc} keywords must not have empty slots`);

    const nsLower = `${entry.name} ${entry.subtitle}`.toLowerCase();
    // Include \p{M} so Hindi matras & Thai tone marks remain attached to base letters.
    const nsTokens = new Set(nsLower.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
    const seen = new Set<string>();
    for (const term of entry.keywords.split(',')) {
      const tl = term.toLowerCase();
      assert.ok(!seen.has(tl), `${loc} duplicate keyword '${term}'`);
      seen.add(tl);
      const isCjkTerm = cjkLocales.has(loc) && /[^\x00-\x7f]/.test(tl);
      if (isCjkTerm) {
        assert.ok(!nsLower.includes(tl), `${loc} CJK keyword '${term}' duplicates name/subtitle`);
      } else {
        assert.ok(!nsTokens.has(tl), `${loc} keyword '${term}' duplicates name/subtitle`);
      }
    }

    for (const platform of ['ios', 'macos'] as const) {
      const desc = readFileSync(resolve(ASC_DIR, `${platform}.${loc}.md`), 'utf8').replace(/\r\n/g, '\n').trim();
      assert.ok(desc.length > 0 && desc.length <= 4000, `${platform}.${loc}.md len=${desc.length}`);
      assert.doesNotMatch(desc, /\b(?:V5\.[0-7]|v5\.[0-7])\b/, `${platform}.${loc}.md has stale v5.0–5.7 tag`);
    }
  }
});

test('Google Play listings have zero Apple leaks, zero localized Files app leaks, and clean grammar', (t) => {
  if (!existsSync(PLAY_DIR)) {
    t.skip('app-store/google-play/listings not present in sparse checkout');
    return;
  }
  const dirs = readdirSync(PLAY_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.ok(dirs.length >= 41, `expected >= 41 Google Play listings, got ${dirs.length}`);

  const limits: Array<[string, number]> = [
    ['title.txt', 30],
    ['short_description.txt', 80],
    ['full_description.txt', 4000],
  ];
  for (const loc of dirs) {
    for (const [fname, maxLen] of limits) {
      const fp = resolve(PLAY_DIR, loc, fname);
      assert.ok(existsSync(fp), `missing ${loc}/${fname}`);
      const text = readFileSync(fp, 'utf8').replace(/\r\n/g, '\n').trim();
      assert.ok(text.length > 0 && text.length <= maxLen, `${loc}/${fname} len=${text.length} > ${maxLen}`);
      assert.doesNotMatch(text, APPLE_LEAK_RE, `${loc}/${fname} leaks Apple term`);
      assert.doesNotMatch(text, LOCALIZED_FILES_LEAK_RE, `${loc}/${fname} leaks localized Apple Files app`);
      assert.doesNotMatch(text, DOUBLE_WEBDAV_RE, `${loc}/${fname} has doubled WebDAV`);
      assert.doesNotMatch(text, GRAMMAR_BAD_RE, `${loc}/${fname} has broken adaptation grammar`);
    }
  }

  // Targeted regression checks for previously broken locale adaptations
  assert.match(readFileSync(resolve(PLAY_DIR, 'ar/full_description.txt'), 'utf8'), /Google Drive وWebDAV/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'ja-JP/full_description.txt'), 'utf8'), /Google Drive・WebDAV/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'ja-JP/full_description.txt'), 'utf8'), /ローカルストレージ/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'ko-KR/full_description.txt'), 'utf8'), /Android를 위한/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'ko-KR/full_description.txt'), 'utf8'), /기기 저장소의/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'fr-FR/full_description.txt'), 'utf8'), /du stockage local/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'es-ES/full_description.txt'), 'utf8'), /del almacenamiento local/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'de-DE/full_description.txt'), 'utf8'), /des lokalen Speichers/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'fi-FI/full_description.txt'), 'utf8'), /Androidilla/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'fi-FI/full_description.txt'), 'utf8'), /WebDAV:ssä/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'fi-FI/full_description.txt'), 'utf8'), /Google Driven, WebDAV:n/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'cs-CZ/full_description.txt'), 'utf8'), /\bve WebDAV\b/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'sk/full_description.txt'), 'utf8'), /\bvo WebDAV\b/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'hu-HU/full_description.txt'), 'utf8'), /\ba WebDAV-on\b/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'hu-HU/full_description.txt'), 'utf8'), /\bAndroidra\b/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'hr/full_description.txt'), 'utf8'), /\bu WebDAV-u\b/);
  assert.match(readFileSync(resolve(PLAY_DIR, 'pl-PL/full_description.txt'), 'utf8'), /\bna Androida\b/);
});
