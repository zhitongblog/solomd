#!/usr/bin/env python3
"""
Create (or update) a TestFlight external Public Beta group for SoloMD iOS,
enable its public invite link (up to 10,000 testers), attach the latest VALID
iOS build, populate bilingual "What to Test" notes, submit it for Beta App
Review if needed, and print the shareable `https://testflight.apple.com/join/...`
URL.

    python3 scripts/asc-testflight-public.py --dry-run
    python3 scripts/asc-testflight-public.py
    python3 scripts/asc-testflight-public.py --group "Public Beta" --limit 10000

Auth:
  Reads `.env.local` (if present), env vars `ASC_KEY_ID` / `ASC_ISSUER_ID` /
  `ASC_KEY_PATH`, or `~/.appstoreconnect/private_keys/AuthKey_<id>.p8` +
  `~/.appstoreconnect/issuer_id`.
"""

import argparse
import glob
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
sys.path.insert(0, os.path.join(SCRIPT_DIR, "lib"))
from asc_api import Client, make_token  # noqa: E402

BUNDLE_ID = "app.solomd"
DEFAULT_NOTES_ZH = (
    "SoloMD iOS / iPadOS 公开测试版：支持纯本地 Markdown 实时编辑与预览、"
    "「文件」App / iCloud 原地打开与保存、Wiki 双链、多端加密同步与 9 种格式导出。"
    "遇到问题欢迎在 TestFlight 内直接截图反馈。"
)
DEFAULT_NOTES_EN = (
    "SoloMD iOS / iPadOS Public Beta: local-first Markdown live editing & preview, "
    "in-place Files app / iCloud editing, [[Wikilinks]], encrypted multi-device sync, "
    "and 9 export formats. Please share feedback directly via TestFlight."
)


def load_dotenv_local():
    env_file = os.path.join(REPO_ROOT, ".env.local")
    if not os.path.exists(env_file):
        return
    with open(env_file, encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = os.path.expandvars(os.path.expanduser(v))


def credentials():
    load_dotenv_local()
    key_id = os.environ.get("ASC_KEY_ID")
    issuer = os.environ.get("ASC_ISSUER_ID")
    path = os.environ.get("ASC_KEY_PATH")
    home = os.path.expanduser("~/.appstoreconnect")
    search_dirs = [
        os.path.join(REPO_ROOT, "private_keys"),
        os.path.join(home, "private_keys"),
        os.path.expanduser("~/private_keys"),
        os.path.expanduser("~/.private_keys"),
    ]
    if path:
        path = os.path.expanduser(path)
    if not path:
        for d in search_dirs:
            keys = sorted(glob.glob(os.path.join(d, "AuthKey_*.p8")))
            if keys:
                path = keys[0]
                break
    if path and not key_id:
        base = os.path.basename(path)
        if base.startswith("AuthKey_") and base.endswith(".p8"):
            key_id = base[len("AuthKey_"):-len(".p8")]
    if not issuer and os.path.exists(os.path.join(home, "issuer_id")):
        issuer = open(os.path.join(home, "issuer_id"), encoding="utf-8").read().strip()
    if not (key_id and issuer and path and os.path.exists(path)):
        sys.exit(
            "ERROR: App Store Connect API credentials not found.\n"
            "Set ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_PATH (in env or .env.local),\n"
            "or place AuthKey_<id>.p8 + issuer_id in ~/.appstoreconnect/."
        )
    return path, key_id, issuer


def find_or_create_public_group(client: Client, app_id: str, group_name: str, limit: int):
    groups = client.get(
        "/v1/betaGroups",
        **{"filter[app]": app_id, "limit": 50},
    ).get("data", [])

    target = None
    for g in groups:
        attrs = g.get("attributes", {})
        if attrs.get("isInternalGroup"):
            continue
        if attrs.get("name") == group_name:
            target = g
            break

    if target is None:
        print(f"Creating external beta group '{group_name}' (public link enabled, limit={limit})...")
        resp = client.post(
            "/v1/betaGroups",
            {
                "data": {
                    "type": "betaGroups",
                    "attributes": {
                        "name": group_name,
                        "publicLinkEnabled": True,
                        "publicLinkLimitEnabled": True,
                        "publicLinkLimit": limit,
                        "feedbackEnabled": True,
                    },
                    "relationships": {
                        "app": {"data": {"type": "apps", "id": app_id}},
                    },
                }
            },
        )
        return resp["data"]

    gid = target["id"]
    attrs = target.get("attributes", {})
    print(f"Found existing external beta group '{group_name}' (id={gid})")
    need_patch = (
        not attrs.get("publicLinkEnabled")
        or not attrs.get("publicLinkLimitEnabled")
        or attrs.get("publicLinkLimit") != limit
        or not attrs.get("feedbackEnabled")
    )
    if need_patch:
        print(f"Enabling public link on group '{group_name}' (limit={limit})...")
        resp = client.patch(
            f"/v1/betaGroups/{gid}",
            {
                "data": {
                    "type": "betaGroups",
                    "id": gid,
                    "attributes": {
                        "publicLinkEnabled": True,
                        "publicLinkLimitEnabled": True,
                        "publicLinkLimit": limit,
                        "feedbackEnabled": True,
                    },
                }
            },
        )
        return resp["data"]
    return target


def pick_ios_build(client: Client, app_id: str, cf_version: str | None):
    params = {
        "filter[app]": app_id,
        "filter[preReleaseVersion.platform]": "IOS",
        "filter[processingState]": "VALID",
        "filter[expired]": "false",
        "sort": "-uploadedDate",
        "limit": 10,
    }
    if cf_version:
        params["filter[version]"] = cf_version
    builds = client.get("/v1/builds", **params).get("data", [])
    if not builds:
        hint = f"version={cf_version}" if cf_version else "latest non-expired VALID iOS build"
        sys.exit(f"ERROR: no {hint} found in App Store Connect for app {app_id}.")
    return builds[0]


def ensure_build_ready_for_external(client: Client, build: dict, notes_zh: str, notes_en: str):
    bid = build["id"]
    attrs = build.get("attributes", {})
    ver = attrs.get("version", "?")
    print(f"Selected iOS build id={bid} (CFBundleVersion={ver}, uploaded={attrs.get('uploadedDate', '?')})")

    # Export compliance: SoloMD uses only standard OS/HTTPS encryption (exempt).
    if attrs.get("usesNonExemptEncryption") is None:
        print("Setting usesNonExemptEncryption=false on build...")
        client.patch(
            f"/v1/builds/{bid}",
            {
                "data": {
                    "type": "builds",
                    "id": bid,
                    "attributes": {"usesNonExemptEncryption": False},
                }
            },
        )

    # Bilingual "What to Test" localizations (required for Beta App Review).
    existing = client.get(f"/v1/builds/{bid}/betaBuildLocalizations").get("data", [])
    by_locale = {loc["attributes"]["locale"]: loc for loc in existing}
    for locale, text in (("zh-Hans", notes_zh), ("en-US", notes_en)):
        if locale in by_locale:
            loc_id = by_locale[locale]["id"]
            if (by_locale[locale]["attributes"].get("whatsNew") or "").strip() != text:
                print(f"Updating What to Test ({locale})...")
                client.patch(
                    f"/v1/betaBuildLocalizations/{loc_id}",
                    {
                        "data": {
                            "type": "betaBuildLocalizations",
                            "id": loc_id,
                            "attributes": {"whatsNew": text},
                        }
                    },
                )
        else:
            print(f"Creating What to Test ({locale})...")
            client.post(
                "/v1/betaBuildLocalizations",
                {
                    "data": {
                        "type": "betaBuildLocalizations",
                        "attributes": {"locale": locale, "whatsNew": text},
                        "relationships": {
                            "build": {"data": {"type": "builds", "id": bid}},
                        },
                    }
                },
            )


def ensure_beta_app_localizations(client: Client, app_id: str):
    """Populate required Beta App Description / feedback email before external submission."""
    existing = {}
    for loc in client.get(f"/v1/apps/{app_id}/betaAppLocalizations").get("data", []):
        locale = loc.get("attributes", {}).get("locale")
        if locale:
            existing[locale] = loc

    desired = {
        "zh-Hans": {
            "description": (
                "SoloMD 是一款轻量、离线优先的 Markdown 编辑器与个人知识库，支持实时编辑与预览、"
                "「文件」App 与 iCloud 原地读写、Wiki 双链、多端加密云同步以及 9 种格式导出。"
            ),
            "feedbackEmail": "lixd220@gmail.com",
            "marketingUrl": "https://solomd.app/zh/",
            "privacyPolicyUrl": "https://solomd.app/zh/privacy/",
        },
        "en-US": {
            "description": (
                "SoloMD is a lightweight, local-first Markdown editor and personal knowledge workspace "
                "with live editing & preview, in-place Files app / iCloud support, [[Wikilinks]], "
                "encrypted multi-device sync, and 9 export formats."
            ),
            "feedbackEmail": "lixd220@gmail.com",
            "marketingUrl": "https://solomd.app/",
            "privacyPolicyUrl": "https://solomd.app/privacy/",
        },
    }

    for locale, attrs in desired.items():
        if locale in existing:
            cur_attrs = existing[locale].get("attributes", {})
            if not cur_attrs.get("description") or not cur_attrs.get("feedbackEmail"):
                print(f"Updating Beta App Localization ({locale})...")
                client.patch(
                    f"/v1/betaAppLocalizations/{existing[locale]['id']}",
                    {
                        "data": {
                            "type": "betaAppLocalizations",
                            "id": existing[locale]["id"],
                            "attributes": attrs,
                        }
                    },
                )
        else:
            print(f"Creating Beta App Localization ({locale})...")
            client.post(
                "/v1/betaAppLocalizations",
                {
                    "data": {
                        "type": "betaAppLocalizations",
                        "attributes": {"locale": locale, **attrs},
                        "relationships": {
                            "app": {"data": {"type": "apps", "id": app_id}},
                        },
                    }
                },
            )


def ensure_beta_app_review_detail(client: Client, app_id: str):
    """Copy verified App Store review contact info into betaAppReviewDetail if missing."""
    detail = client.get(f"/v1/apps/{app_id}/betaAppReviewDetail").get("data", {})
    attrs = detail.get("attributes", {})
    if attrs.get("contactFirstName") and attrs.get("contactLastName") and attrs.get("contactEmail") and attrs.get("contactPhone"):
        return

    vers = client.get(f"/v1/apps/{app_id}/appStoreVersions?limit=1").get("data", [])
    if not vers:
        return
    src = client.get(f"/v1/appStoreVersions/{vers[0]['id']}/appStoreReviewDetail").get("data", {}).get("attributes", {})
    patch_attrs = {
        "contactFirstName": src.get("contactFirstName"),
        "contactLastName": src.get("contactLastName"),
        "contactPhone": src.get("contactPhone"),
        "contactEmail": src.get("contactEmail"),
        "demoAccountRequired": bool(src.get("demoAccountRequired", False)),
    }
    if src.get("notes"):
        patch_attrs["notes"] = src["notes"]
    print("Populating Beta App Review contact details from App Store review detail...")
    client.patch(
        f"/v1/betaAppReviewDetails/{detail['id']}",
        {
            "data": {
                "type": "betaAppReviewDetails",
                "id": detail["id"],
                "attributes": patch_attrs,
            }
        },
    )


def attach_and_submit_beta_review(client: Client, group_id: str, build_id: str):
    print(f"Attaching build {build_id} to external beta group {group_id}...")
    client.post(
        f"/v1/betaGroups/{group_id}/relationships/builds",
        {"data": [{"type": "builds", "id": build_id}]},
    )

    # Check existing Beta App Review submission state before submitting.
    existing_sub = None
    try:
        sub_resp = client.get(f"/v1/builds/{build_id}/betaAppReviewSubmission")
        existing_sub = sub_resp.get("data")
    except RuntimeError:
        existing_sub = None

    if existing_sub:
        state = existing_sub.get("attributes", {}).get("betaReviewState", "UNKNOWN")
        print(f"Beta App Review status: {state}")
        if state in ("APPROVED", "WAITING_FOR_REVIEW", "IN_REVIEW"):
            return

    print("Submitting build for TestFlight Beta App Review...")
    res = client.post(
        "/v1/betaAppReviewSubmissions",
        {
            "data": {
                "type": "betaAppReviewSubmissions",
                "relationships": {
                    "build": {"data": {"type": "builds", "id": build_id}},
                },
            }
        },
    )
    state = res.get("data", {}).get("attributes", {}).get("betaReviewState", "SUBMITTED")
    print(f"Beta App Review submission state: {state}")


def main():
    ap = argparse.ArgumentParser(description="Enable & print SoloMD iOS TestFlight public link.")
    ap.add_argument("--group", default="Public Beta", help="External beta group name (default: Public Beta)")
    ap.add_argument("--limit", type=int, default=10000, help="Max public link testers (1..10000, default: 10000)")
    ap.add_argument("--build", default=None, help="Specific CFBundleVersion to attach (default: latest VALID iOS build)")
    ap.add_argument("--whats-new-zh", default=DEFAULT_NOTES_ZH, help="Chinese 'What to Test' text")
    ap.add_argument("--whats-new-en", default=DEFAULT_NOTES_EN, help="English 'What to Test' text")
    ap.add_argument("--dry-run", action="store_true", help="Read-only preview without mutating App Store Connect")
    args = ap.parse_args()

    if not (1 <= args.limit <= 10000):
        sys.exit("ERROR: --limit must be between 1 and 10000.")

    key_path, key_id, issuer_id = credentials()
    token = make_token(key_path, key_id, issuer_id)
    client = Client(token, dry_run=args.dry_run)

    app_id = client.app_id(BUNDLE_ID)
    print(f"App: {BUNDLE_ID} (id={app_id})")

    group = find_or_create_public_group(client, app_id, args.group, args.limit)
    group_id = group["id"]

    build = pick_ios_build(client, app_id, args.build)
    ensure_beta_app_localizations(client, app_id)
    ensure_beta_app_review_detail(client, app_id)
    ensure_build_ready_for_external(client, build, args.whats_new_zh, args.whats_new_en)
    attach_and_submit_beta_review(client, group_id, build["id"])

    # Re-fetch group to read Apple's assigned publicLink URL.
    if not args.dry_run:
        fresh = client.get(f"/v1/betaGroups/{group_id}").get("data", {})
        public_link = fresh.get("attributes", {}).get("publicLink")
        print("\n============================================================")
        if public_link:
            print(f"TestFlight Public Link: {public_link}")
        else:
            print(
                "Public link will become active as soon as Beta App Review approves the build.\n"
                f"Check status: https://appstoreconnect.apple.com/apps/{app_id}/testflight/ios"
            )
        print("============================================================")
    else:
        print("\n[dry-run] Completed without changes. Re-run without --dry-run to apply.")


if __name__ == "__main__":
    main()
