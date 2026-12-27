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


def adapt_for_android(text: str) -> str:
    """Replace Apple-only platform nouns with Android equivalents cleanly across all 41 locales."""
    replacements = [
        # Combined iPhone + iPad forms across scripts (case-insensitive, incl. Hungarian -ra/-re, Romanian și, Greek και, Urdu اور)
        (
            r"iPhone(?:-[a-z\u00C0-\u024F]{1,4})?\s*(?:and|&|/|و|ו-?|和|與|と|및|과|와|und|et|y|e|i|en|och|ve|та|и|và|dan|และ|और|a|og|ja|și|és|και|اور)\s*iPad(?:['’\-]?[a-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF]*)?",
            "Android",
        ),
        (r"iPhone(?:['’\-]?[a-z\u00C0-\u024F]{1,4})?", "Android"),
        (r"iPad(?:['’\-]?[a-z\u00C0-\u024F]{1,4})?", "Android"),
        (r"iCloud\s*Drive", "Google Drive"),
        (r"iCloud(?:[a-z\u00C0-\u024F]{1,5})?(?=\s*[,،、]\s*WebDAV)", "Google Drive"),
        (r"iCloud(?:[a-z\u00C0-\u024F]{1,5})?", "WebDAV"),
        # Localized Apple Files app references
        (r"Files\s+app", "device storage"),
        (r"「文件」\s*App", "本地文件夹"),
        (r"「檔案」\s*App", "本機資料夾"),
        (r"تطبيق\s*«الملفات»", "التخزين المحلي"),
        (r"באפליקציית\s*קבצים", "באחסון המקומי"),
        (r"aplikaci\s+Soubory", "místním úložišti"),
        (r"Tiedostot-sovelluksessa", "laitteen tallennustilassa"),
        (r"Filer-appen", "lokal lagring"),
        (r"la\s+app\s+Archivos", "el almacenamiento local"),
        (r"a\s+l['’]app\s+Arxius", "a l'emmagatzematge del dispositiu"),
        (r"în\s+aplicația\s+Fișiere", "în stocarea locală"),
        (r"a\s+Fájlok\s+appban", "a helyi tárhelyen"),
        (r"στην\s+εφαρμογή\s+Αρχεία", "στον τοπικό χώρο αποθήκευσης"),
        (r"aplikácii\s+Súbory", "miestnom úložisku"),
        (r"aplikasi\s+Fail", "storan peranti"),
        (r"aplikaciji\s+Datoteke", "lokalnoj pohrani"),
    ]
    out = text
    for pat, repl in replacements:
        out = re.sub(pat, repl, out, flags=re.IGNORECASE)
    # Collapse duplicate "Android / Android" or "WebDAV, WebDAV" if both nouns collapsed
    out = re.sub(r"Android\s*(?:/|&|and|et|und|y|e|i|og|ja|ו-?|و|اور|és|și|και|a|dan)\s*Android", "Android", out, flags=re.IGNORECASE)
    out = re.sub(r"\bWebDAV\s*[,،、]\s*WebDAV\b", "Google Drive, WebDAV", out)
    return out


def build_short_description(subtitle: str, promo: str) -> str:
    """Fit an engaging Android short description strictly within Google Play's 80-char cap."""
    sub = adapt_for_android(subtitle).strip()
    pr = adapt_for_android(promo).strip()
    if len(pr) <= 80:
        return pr
    # Try first sentence of promotional text if <= 80 chars (incl. Urdu full stop ۔ U+06D4)
    first_sent = re.split(r"(?<=[.。!?۔])\s+", pr)[0].strip()
    if 24 <= len(first_sent) <= 80:
        return first_sent
    if len(sub) <= 80:
        return sub
    return sub[:80].rstrip()


def main():
    shared = json.load(open(os.path.join(ASC_DIR, "shared.json"), encoding="utf-8"))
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
        title = adapt_for_android(entry["name"]).strip()[:30].rstrip()
        short_desc = build_short_description(entry["subtitle"], entry.get("promotionalText", ""))
        full_desc = adapt_for_android(open(ios_md_path, encoding="utf-8").read().strip())
        if len(full_desc) > 4000:
            full_desc = full_desc[:3997].rstrip() + "..."

        for field, val in [("title", title), ("short_description", short_desc), ("full_description", full_desc)]:
            lim = PLAY_LIMITS[field]
            if not val or len(val) > lim:
                errors.append(f"{play_loc} {field}: len={len(val)} limit={lim}")

        loc_dir = os.path.join(PLAY_DIR, play_loc)
        os.makedirs(loc_dir, exist_ok=True)
        with open(os.path.join(loc_dir, "title.txt"), "w", encoding="utf-8") as f:
            f.write(title + "\n")
        with open(os.path.join(loc_dir, "short_description.txt"), "w", encoding="utf-8") as f:
            f.write(short_desc + "\n")
        with open(os.path.join(loc_dir, "full_description.txt"), "w", encoding="utf-8") as f:
            f.write(full_desc + "\n")
        written += 1

    play_extra_path = os.path.join(REPO, "app-store", "google-play", "play-only-locales.json")
    if os.path.exists(play_extra_path):
        play_extra = json.load(open(play_extra_path, encoding="utf-8"))
        for code, play_loc in sorted(PLAY_ONLY_MAP.items()):
            entry = play_extra.get(code)
            if not entry:
                continue
            title = adapt_for_android(entry["name"]).strip()[:30].rstrip()
            short_desc = build_short_description(entry["subtitle"], entry.get("promotionalText", ""))
            full_desc = adapt_for_android(entry["description"].strip())
            if len(full_desc) > 4000:
                full_desc = full_desc[:3997].rstrip() + "..."
            for field, val in [("title", title), ("short_description", short_desc), ("full_description", full_desc)]:
                lim = PLAY_LIMITS[field]
                if not val or len(val) > lim:
                    errors.append(f"{play_loc} {field}: len={len(val)} limit={lim}")
            loc_dir = os.path.join(PLAY_DIR, play_loc)
            os.makedirs(loc_dir, exist_ok=True)
            with open(os.path.join(loc_dir, "title.txt"), "w", encoding="utf-8") as f:
                f.write(title + "\n")
            with open(os.path.join(loc_dir, "short_description.txt"), "w", encoding="utf-8") as f:
                f.write(short_desc + "\n")
            with open(os.path.join(loc_dir, "full_description.txt"), "w", encoding="utf-8") as f:
                f.write(full_desc + "\n")
            written += 1

    if errors:
        sys.exit("Google Play listing validation errors:\n  " + "\n  ".join(errors))
    print(f"✅ Generated & validated {written} Google Play listings in {PLAY_DIR}")


if __name__ == "__main__":
    main()
