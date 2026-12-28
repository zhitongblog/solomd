#!/usr/bin/env python3
"""
Generate & validate Google Play Store multilingual listings (`app-store/google-play/listings/`)
from `app-store/v5/shared.json` + `app-store/v5/ios.<locale>.md`.

Output follows the standard Google Play Console / Fastlane Supply directory layout:
  app-store/google-play/listings/<play-locale>/
    title.txt             (<= 30 chars)
    short_description.txt (<= 80 chars)
    full_description.txt  (<= 4000 chars)

Run:
  python3 scripts/sync-google-play-listings.py
"""

import json
import os
import re
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASC_DIR = os.path.join(REPO, "app-store", "v5")
PLAY_DIR = os.path.join(REPO, "app-store", "google-play", "listings")

# Official Google Play Developer API / Fastlane Supply BCP-47 locale codes
ASC_TO_PLAY = {
    "en-US": "en-US",
    "en-GB": "en-GB",
    "en-AU": "en-AU",
    "en-CA": "en-CA",
    "zh-Hans": "zh-CN",
    "zh-Hant": "zh-TW",
    "ja": "ja-JP",
    "ko": "ko-KR",
    "de-DE": "de-DE",
    "fr-FR": "fr-FR",
    "fr-CA": "fr-CA",
    "es-ES": "es-ES",
    "es-MX": "es-419",
    "pt-BR": "pt-BR",
    "pt-PT": "pt-PT",
    "it": "it-IT",
    "nl-NL": "nl-NL",
    "pl": "pl-PL",
    "ru": "ru-RU",
    "sv": "sv-SE",
    "tr": "tr-TR",
    "uk": "uk",
    "ar-SA": "ar",
    "vi": "vi",
    "id": "id",
    "th": "th",
    "hi": "hi-IN",
    "cs": "cs-CZ",
    "he": "iw-IL",
    "no": "no-NO",
    "da": "da-DK",
    "fi": "fi-FI",
    "ca": "ca",
    "ro": "ro",
    "hu": "hu-HU",
    "el": "el-GR",
    "sk": "sk",
    "ms": "ms",
    "hr": "hr",
}

PLAY_ONLY_MAP = {
    "fa": "fa-IR",
    "ur": "ur",
}

PLAY_LIMITS = {
    "title": 30,
    "short_description": 80,
    "full_description": 4000,
}


APPLE_LEAK_RE = re.compile(r"(?<![A-Za-z])(?:iPhone|iPad|iCloud)", re.IGNORECASE)
LOCALIZED_FILES_LEAK_RE = re.compile(
    r"(?:der\s+Dateien-App|l['’]app\s+Fichiers|de\s+la\s+app\s+Archivos|la\s+app\s+Archivos|"
    r"nell['’]app\s+File\b|「ファイル」\s*App|파일\s*앱|in\s+de\s+app\s+Bestanden|"
    r"w\s+aplikacji\s+Pliki|no\s+app\s+Arquivos|в\s+приложении\s*«Файлы»|"
    r"i\s+appen\s+Filer|Dosyalar\s+uygulamasındaki|у\s+застосунку\s*«Файли»|"
    r"appen\s+Arkiver|Files\s*ऐप|aplikasi\s+File\b|aplica[cç][aã]o\s+Ficheiros|"
    r"แอปไฟล์\s*\(Files\)|ứng\s+dụng\s+Tệp|「文件」\s*App|「檔案」\s*App|"
    r"تطبيق\s*«الملفات»|באפליקציית\s*קבצים|aplikaci\s+Soubory|"
    r"Tiedostot-sovelluksessa|Filer-appen|a\s+l['’]app\s+Arxius|"
    r"în\s+aplicația\s+Fișiere|a\s+Fájlok\s+appban|στην\s+εφαρμογή\s+Αρχεία|"
    r"aplikácii\s+Súbory|aplikasi\s+Fail|aplikaciji\s+Datoteke)",
    re.IGNORECASE,
)
DOUBLE_WEBDAV_RE = re.compile(r"\bWebDAV\s*[,،、・·و]\s*WebDAV\b", re.IGNORECASE)
GRAMMAR_BAD_RE = re.compile(
    r"(?:\bthe\s+device\s+storage\b|\bde\s+le\s+stockage\s+local\b|\bde\s+el\s+almacenamiento\s+local\b|"
    r"Android\s+위한|\bmuistiinpanoille\s+Android\.|\bmunkaterület\s+Android\.)",
    re.IGNORECASE,
)


def adapt_for_android(text: str, play_loc: str = "") -> str:
    """Replace Apple-only platform nouns with Android equivalents cleanly across all 41 locales."""
    replacements = [
        # Inflected multi-platform phrases BEFORE generic combined iPhone+iPad regex
        (r"(?<![A-Za-z])iPhone과\s+iPad를(?![A-Za-z])", "Android를"),
        (r"(?<![A-Za-z])iPhonessa\s+ja\s+iPadissa(?![A-Za-z])", "Androidilla"),
        (r"(?<![A-Za-z])iPhone-ra\s+és\s+iPadre(?![A-Za-z])", "Androidra"),
        (r"(?<![A-Za-z])na\s+iPhone['’]a\s+i\s+iPada(?![A-Za-z])", "na Androida"),
        # Combined iPhone + iPad forms across scripts (case-insensitive, incl. Hungarian -ra/-re, Romanian și, Greek και, Urdu اور)
        (
            r"(?<![A-Za-z])iPhone(?:-[a-z\u00C0-\u024F]{1,4})?\s*(?:and|&|/|و|ו-?|和|與|と|및|과|와|und|et|y|e|i|en|och|ve|та|и|và|dan|และ|और|a|og|ja|și|és|και|اور)\s*iPad(?:['’\-]?[a-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF]*)?",
            "Android",
        ),
        (r"(?<![A-Za-z])iPhone(?:['’\-]?[a-z\u00C0-\u024F]{1,4})?", "Android"),
        (r"(?<![A-Za-z])iPad(?:['’\-]?[a-z\u00C0-\u024F]{1,4})?", "Android"),
        (r"(?<![A-Za-z])iCloud\s*Drive", "Google Drive"),
        # Inflected Finnish iCloud forms
        (r"(?<![A-Za-z])iCloudissa(?![A-Za-z])", "WebDAV:ssä"),
        (r"(?<![A-Za-z])iCloudin(?=\s*,\s*WebDAV)", "Google Driven"),
        # Map iCloud -> Google Drive whenever immediately followed by WebDAV (incl. Arabic و, JP ・, KR ·)
        (r"(?<![A-Za-z])iCloud(?:[a-z\u00C0-\u024F]{1,5})?(?=\s*[,،、・·و]\s*WebDAV)", "Google Drive"),
        (r"(?<![A-Za-z])iCloud(?:[a-z\u00C0-\u024F]{1,5})?", "WebDAV"),
        # Localized Apple Files app references (longer/preposition forms first!)
        (r"\bthe\s+Files\s+app\b", "device storage"),
        (r"\bFiles\s+app\b", "device storage"),
        (r"「文件」\s*App", "本地文件夹"),
        (r"「檔案」\s*App", "本機資料夾"),
        (r"「ファイル」\s*App", "ローカルストレージ"),
        (r"파일\s*앱의", "기기 저장소의"),
        (r"파일\s*앱", "기기 저장소"),
        (r"تطبيق\s*«الملفات»", "التخزين المحلي"),
        (r"באפליקציית\s*קבצים", "באחסון המקומי"),
        (r"der\s+Dateien-App", "des lokalen Speichers"),
        (r"aplikaci\s+Soubory", "místním úložišti"),
        (r"Tiedostot-sovelluksessa", "laitteen tallennustilassa"),
        (r"i\s+appen\s+Filer", "i lokal lagring"),
        (r"Filer-appen", "lokal lagring"),
        (r"appen\s+Arkiver", "lokal lagring"),
        (r"\bde\s+l['’]app\s+Fichiers", "du stockage local"),
        (r"l['’]app\s+Fichiers", "le stockage local"),
        (r"nell['’]app\s+File\b", "nella memoria locale"),
        (r"in\s+de\s+app\s+Bestanden", "in de lokale opslag"),
        (r"w\s+aplikacji\s+Pliki", "w pamięci lokalnej"),
        (r"no\s+app\s+Arquivos", "no armazenamento local"),
        (r"в\s+приложении\s*«Файлы»", "в локальном хранилище"),
        (r"у\s+застосунку\s*«Файли»", "у локальному сховищі"),
        (r"Dosyalar\s+uygulamasındaki", "yerel depolamadaki"),
        (r"Files\s*ऐप", "डिवाइस स्टोरेज"),
        (r"aplikasi\s+File\b", "penyimpanan perangkat"),
        (r"\bde\s+la\s+app\s+Archivos", "del almacenamiento local"),
        (r"la\s+app\s+Archivos", "el almacenamiento local"),
        (r"a\s+l['’]app\s+Arxius", "a l'emmagatzematge del dispositiu"),
        (r"na\s+aplicação\s+Ficheiros", "no armazenamento local"),
        (r"în\s+aplicația\s+Fișiere", "în stocarea locală"),
        (r"a\s+Fájlok\s+appban", "a helyi tárhelyen"),
        (r"στην\s+εφαρμογή\s+Αρχεία", "στον τοπικό χώρο αποθήκευσης"),
        (r"aplikácii\s+Súbory", "miestnom úložisku"),
        (r"aplikasi\s+Fail", "storan peranti"),
        (r"aplikaciji\s+Datoteke", "lokalnoj pohrani"),
        (r"แอปไฟล์\s*\(Files\)", "พื้นที่จัดเก็บในเครื่อง"),
        (r"ứng\s+dụng\s+Tệp", "bộ nhớ thiết bị"),
    ]
    out = text
    for pat, repl in replacements:
        out = re.sub(pat, repl, out, flags=re.IGNORECASE)
    # Collapse duplicate "Android / Android" or "WebDAV, WebDAV" if both nouns collapsed
    out = re.sub(r"Android\s*(?:/|&|and|et|und|y|e|i|og|ja|ו-?|و|اور|és|și|και|a|dan)\s*Android", "Android", out, flags=re.IGNORECASE)
    out = re.sub(r"\bWebDAV(\s*[,،、・·و]\s*)WebDAV\b", r"Google Drive\1WebDAV", out)
    # Locale-specific preposition/article/case grammar after `iCloud` -> `WebDAV`
    if play_loc == "cs-CZ":
        out = re.sub(r"\bv\s+WebDAV\b", "ve WebDAV", out)
    elif play_loc == "sk":
        out = re.sub(r"\bv\s+WebDAV\b", "vo WebDAV", out)
    elif play_loc == "hu-HU":
        out = re.sub(r"\baz\s+WebDAV\b", "a WebDAV-on", out)
    elif play_loc == "hr":
        out = re.sub(r"\bu\s+WebDAV(?=\s*,)", "u WebDAV-u", out)
    return out


def validate_listing(play_loc: str, title: str, short_desc: str, full_desc: str, errors: list):
    """Validate character caps, Apple/Files leaks, doubled WebDAV, and known grammar artifacts."""
    for field, val in [("title", title), ("short_description", short_desc), ("full_description", full_desc)]:
        lim = PLAY_LIMITS[field]
        if not val or len(val) > lim:
            errors.append(f"{play_loc} {field}: len={len(val)} limit={lim}")
        if APPLE_LEAK_RE.search(val):
            errors.append(f"{play_loc} {field}: Apple leak detected ({APPLE_LEAK_RE.search(val).group(0)})")
        if LOCALIZED_FILES_LEAK_RE.search(val):
            errors.append(f"{play_loc} {field}: localized Apple Files leak ({LOCALIZED_FILES_LEAK_RE.search(val).group(0)})")
        if DOUBLE_WEBDAV_RE.search(val):
            errors.append(f"{play_loc} {field}: doubled WebDAV artifact detected")
        if GRAMMAR_BAD_RE.search(val):
            errors.append(f"{play_loc} {field}: grammar artifact ({GRAMMAR_BAD_RE.search(val).group(0)})")


def build_short_description(subtitle: str, promo: str, play_loc: str = "") -> str:
    """Fit an engaging Android short description strictly within Google Play's 80-char cap."""
    sub = adapt_for_android(subtitle, play_loc).strip()
    pr = adapt_for_android(promo, play_loc).strip()
    if len(pr) <= 80:
        return pr
    # Try first sentence of promotional text if <= 80 chars (incl. Urdu full stop ۔ U+06D4)
    first_sent = re.split(r"(?<=[.。!?۔])\s+", pr)[0].strip()
    if 24 <= len(first_sent) <= 80:
        return first_sent
    if len(sub) <= 80:
        return sub
    return sub[:80].rstrip()


def write_listing(play_loc: str, title: str, short_desc: str, full_desc: str):
    loc_dir = os.path.join(PLAY_DIR, play_loc)
    os.makedirs(loc_dir, exist_ok=True)
    for fname, content in [("title.txt", title), ("short_description.txt", short_desc), ("full_description.txt", full_desc)]:
        with open(os.path.join(loc_dir, fname), "w", encoding="utf-8") as f:
            f.write(content + "\n")


def main():
    with open(os.path.join(ASC_DIR, "shared.json"), encoding="utf-8") as f:
        shared = json.load(f)
    os.makedirs(PLAY_DIR, exist_ok=True)
    written = 0
    errors = []

    for asc_loc, play_loc in sorted(ASC_TO_PLAY.items()):
        if asc_loc not in shared:
            errors.append(f"Missing {asc_loc} in app-store/v5/shared.json")
            continue
        ios_md_path = os.path.join(ASC_DIR, f"ios.{asc_loc}.md")
        if not os.path.exists(ios_md_path):
            errors.append(f"Missing {ios_md_path}")
            continue

        entry = shared[asc_loc]
        with open(ios_md_path, encoding="utf-8") as f:
            ios_desc = f.read().strip()
        title = adapt_for_android(entry["name"], play_loc).strip()[:30].rstrip()
        short_desc = build_short_description(entry["subtitle"], entry.get("promotionalText", ""), play_loc)
        full_desc = adapt_for_android(ios_desc, play_loc)
        if len(full_desc) > 4000:
            full_desc = full_desc[:3997].rstrip() + "..."

        validate_listing(play_loc, title, short_desc, full_desc, errors)
        write_listing(play_loc, title, short_desc, full_desc)
        written += 1

    play_extra_path = os.path.join(REPO, "app-store", "google-play", "play-only-locales.json")
    if not os.path.exists(play_extra_path):
        errors.append(f"Missing {play_extra_path}")
    else:
        with open(play_extra_path, encoding="utf-8") as f:
            play_extra = json.load(f)
        for code, play_loc in sorted(PLAY_ONLY_MAP.items()):
            entry = play_extra.get(code)
            if not entry:
                errors.append(f"Missing '{code}' ({play_loc}) in {play_extra_path}")
                continue
            title = adapt_for_android(entry["name"], play_loc).strip()[:30].rstrip()
            short_desc = build_short_description(entry["subtitle"], entry.get("promotionalText", ""), play_loc)
            full_desc = adapt_for_android(entry["description"].strip(), play_loc)
            if len(full_desc) > 4000:
                full_desc = full_desc[:3997].rstrip() + "..."
            validate_listing(play_loc, title, short_desc, full_desc, errors)
            write_listing(play_loc, title, short_desc, full_desc)
            written += 1

    if errors:
        sys.exit("Google Play listing validation errors:\n  " + "\n  ".join(errors))
    print(f"✅ Generated & validated {written} Google Play listings in {PLAY_DIR}")


if __name__ == "__main__":
    main()
