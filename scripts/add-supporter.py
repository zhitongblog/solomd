#!/usr/bin/env python3
"""Add (or update) a sponsor, promoter, or anonymous tip entry, then sync README.

    # A promoter who registered on GitHub (📣 Promotion form):
    scripts/add-supporter.py --from-issue 412            # preview
    scripts/add-supporter.py --from-issue 412 --apply    # write + README
    scripts/add-supporter.py --from-issue 412 --apply --close   # + thank & close

    # A sponsor who checked in on GitHub (❤️ Sponsor & Tip Thank-You Wall form):
    scripts/add-supporter.py --from-sponsor-issue 999 --apply --close

    # Log an anonymous / silent tip (WeChat, Alipay, App Store / Google Play):
    scripts/add-supporter.py anon --platform wechat --name "微信匿名朋友" \\
        --date 2026-12-27 [--amount "¥20"] [--message "静默支持 ☕"] --apply

    # Registered on Gitee or by email — same fields by hand:
    scripts/add-supporter.py promoter --name 小明 --url https://… --platform 少数派 \\
        [--ref xiaoming] [--github xiaoming] [--quote "…"] [--featured] --apply

    # A named sponsor (with consent):
    scripts/add-supporter.py sponsor --name "tyysoft(太阳雨)" [--github …] [--url …] --apply

Everything lands in web/public/sponsors.json and/or web/src/data/thanks.json.
After --apply: commit, push, and deploy web/ — the app's About dialog picks up
sponsors.json at runtime with no release needed.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "web/public/sponsors.json"
THANKS = ROOT / "web/src/data/thanks.json"
REF_RE = re.compile(r"^[a-z0-9-]{1,40}$")
GH_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
URL_RE = re.compile(r"^https?://\S+$")
SINCE_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
CHECKBOX_RE = re.compile(r"^\s*-\s*\[([ xX])\]\s*(.+)$")

# Labels of .github/ISSUE_TEMPLATE/promotion.yml
PROMO_FORM = {
    "name": "Name to show",
    "url": "Link to your piece",
    "platform": "Platform",
    "ref": "Your ref code",
    "github": "GitHub username",
    "quote": "A sentence we may quote",
}

# Labels of .github/ISSUE_TEMPLATE/sponsor-thanks.yml
SPONSOR_FORM = {
    "name": "Display name",
    "platform": "Support channel",
    "date": "Approximate date",
    "github": "GitHub username",
    "url": "Homepage or blog link",
    "message": "Message or dedication",
}

CONSENT_HEADINGS = ("Consent", "Display preferences")
ANON_NAMES = {"匿名", "anonymous", "anon", "微信匿名朋友", "支付宝匿名朋友", "匿名支持者"}


def atomic_write_json(path: pathlib.Path, obj: dict) -> None:
    payload = json.dumps(obj, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(payload)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def normalize_platform(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if "wechat" in s or "微信" in s:
        return "wechat"
    if "alipay" in s or "支付宝" in s:
        return "alipay"
    if "app store" in s or "google play" in s or "in-app" in s or "inapp" in s or "徽章" in s:
        return "inapp"
    if "paypal" in s:
        return "paypal"
    if "github" in s:
        return "github"
    return "other"


def parse_issue(number: int, form_map: dict) -> dict:
    try:
        raw = subprocess.run(
            ["gh", "issue", "view", str(number), "--json", "body,labels,state,url"],
            check=True, capture_output=True, text=True, cwd=ROOT,
        ).stdout
    except (FileNotFoundError, subprocess.CalledProcessError) as exc:
        sys.exit(f"failed to fetch GitHub issue #{number}: {exc}")

    issue = json.loads(raw)
    body = issue["body"] or ""
    sections = re.split(r"^### ", body, flags=re.M)
    fields: dict = {}
    consent_boxes: list[bool] = []

    for sec in sections[1:]:
        head, _, value = sec.partition("\n")
        head_s = head.strip()
        val_s = value.strip()

        if any(head_s.startswith(ch) for ch in CONSENT_HEADINGS):
            # Only capture checkboxes from the last genuine consent section
            boxes = []
            for line in val_s.splitlines():
                m = CHECKBOX_RE.match(line)
                if m:
                    boxes.append(m.group(1).lower() == "x")
            if boxes:
                consent_boxes = boxes
            continue

        if val_s in ("", "_No response_"):
            val_s = None
        for key, label in form_map.items():
            # Keep the first occurrence so `### ...` injected inside a textarea cannot overwrite earlier fields
            if head_s.startswith(label) and key not in fields:
                fields[key] = val_s

    # The 1st checkbox in both promotion.yml and sponsor-thanks.yml is the required display consent
    if not consent_boxes or not consent_boxes[0]:
        sys.exit(f"#{number}: the required display consent checkbox is not ticked — ask before listing them.")

    fields["_amount_consent"] = len(consent_boxes) >= 2 and consent_boxes[1]
    fields["_issue"] = issue
    return fields


def validate_since(raw: str | None) -> str:
    since = (raw or "").strip() or datetime.date.today().strftime("%Y-%m")
    if not SINCE_RE.match(since):
        sys.exit(f"since must be YYYY-MM (01-12): {since!r}")
    return since


def clean(kind: str, f: dict) -> dict:
    name = (f.get("name") or "").strip()
    if not name or len(name) > 40:
        sys.exit("name is required (max 40 characters)")
    entry = {"name": name, "since": validate_since(f.get("since"))}
    gh = (f.get("github") or "").strip().lstrip("@")
    if gh:
        if not GH_RE.match(gh):
            sys.exit(f"not a GitHub username: {gh!r}")
        entry["github"] = gh
    url = (f.get("url") or "").strip()
    if kind == "promoter":
        if not URL_RE.match(url):
            sys.exit(f"promoter needs the link to their piece (http/https): {url!r}")
        platform = (f.get("platform") or "").strip()
        if not platform:
            sys.exit("promoter needs a platform (Blog, Bilibili, 少数派, …)")
        entry.update(platform=platform[:40], url=url)
        ref = (f.get("ref") or "").strip().lower()
        if ref:
            if not REF_RE.match(ref):
                sys.exit(f"ref code must be lowercase letters, digits or hyphens: {ref!r}")
            entry["ref"] = ref
        quote = (f.get("quote") or "").strip()
        if quote:
            entry["quote"] = quote[:200]
        if f.get("featured"):
            if not quote:
                sys.exit("--featured needs a --quote to show on the homepage")
            entry["featured"] = True
    elif url:
        if not URL_RE.match(url):
            sys.exit(f"not a link: {url!r}")
        entry["url"] = url
    return entry


def clean_donor(f: dict) -> dict:
    name = (f.get("name") or "").strip() or "匿名"
    if len(name) > 40:
        sys.exit("name must be <= 40 characters")
    date_str = (f.get("date") or "").strip() or datetime.date.today().isoformat()
    try:
        datetime.date.fromisoformat(date_str)
    except ValueError:
        sys.exit(f"date must be a valid calendar date YYYY-MM-DD: {date_str!r}")
    entry: dict = {
        "name": name,
        "date": date_str,
        "platform": normalize_platform(f.get("platform")),
    }
    amount = (f.get("amount") or "").strip()
    if amount:
        entry["amount"] = amount[:24]
    msg = (f.get("message") or "").strip()
    if msg:
        entry["message"] = msg[:240]
    return entry


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("kind", nargs="?", choices=["promoter", "sponsor", "anon"])
    ap.add_argument("--from-issue", type=int, help="import a 📣 Promotion issue from GitHub")
    ap.add_argument("--from-sponsor-issue", type=int, help="import a ❤️ Sponsor & Tip Thank-You Wall issue")
    ap.add_argument("--name")
    ap.add_argument("--url")
    ap.add_argument("--platform")
    ap.add_argument("--date", help="YYYY-MM-DD for thanks.json donor entry (default: today)")
    ap.add_argument("--amount", help="optional tip amount (only with explicit consent)")
    ap.add_argument("--message", help="optional donor dedication / message")
    ap.add_argument("--ref")
    ap.add_argument("--github")
    ap.add_argument("--quote")
    ap.add_argument("--featured", action="store_true")
    ap.add_argument("--since", help="YYYY-MM (default: this month)")
    ap.add_argument("--apply", action="store_true", help="write JSON files and regenerate README")
    ap.add_argument("--close", action="store_true", help="thank on the GitHub issue and close it")
    a = ap.parse_args()

    issue = None
    issue_num = None
    donor_entry = None
    sponsor_entry = None

    if a.from_sponsor_issue:
        issue_num = a.from_sponsor_issue
        fields = parse_issue(issue_num, SPONSOR_FORM)
        issue = fields.pop("_issue")
        amount_consent = fields.pop("_amount_consent", False)
        if a.amount and not amount_consent:
            sys.exit(
                f"#{issue_num}: the optional 'show amount' checkbox is NOT ticked — "
                "omit --amount to respect the supporter's privacy."
            )
        for k in ("name", "url", "platform", "date", "amount", "message", "github", "since"):
            if getattr(a, k):
                fields[k] = getattr(a, k)
        donor_entry = clean_donor(fields)
        if donor_entry["name"].strip().lower() not in ANON_NAMES:
            fields["since"] = a.since or donor_entry["date"][:7]
            sponsor_entry = clean("sponsor", fields)
        kind = "sponsor"
    elif a.from_issue:
        issue_num = a.from_issue
        fields = parse_issue(issue_num, PROMO_FORM)
        issue = fields.pop("_issue")
        fields.pop("_amount_consent", None)
        kind = "promoter"
        for k in ("name", "url", "platform", "ref", "github", "quote"):
            if getattr(a, k):
                fields[k] = getattr(a, k)
        fields["featured"] = a.featured
        fields["since"] = a.since
        sponsor_entry = clean(kind, fields)
    elif a.kind == "anon":
        kind = "anon"
        donor_entry = clean_donor({
            "name": a.name or "匿名",
            "platform": a.platform or "wechat",
            "date": a.date,
            "amount": a.amount,
            "message": a.message,
        })
    else:
        if not a.kind:
            ap.error("give a kind (promoter / sponsor / anon), --from-issue, or --from-sponsor-issue")
        kind = a.kind
        fields = {k: getattr(a, k) for k in ("name", "url", "platform", "ref", "github", "quote", "featured", "since")}
        sponsor_entry = clean(kind, fields)
        if kind == "sponsor" and (a.message or a.amount or a.platform or a.date):
            donor_entry = clean_donor({
                "name": sponsor_entry["name"],
                "platform": a.platform or "other",
                "date": a.date,
                "amount": a.amount,
                "message": a.message,
            })

    if sponsor_entry:
        print(f"sponsors.json ({kind}):")
        print(json.dumps(sponsor_entry, ensure_ascii=False, indent=2))
    if donor_entry:
        print("thanks.json (donor):")
        print(json.dumps(donor_entry, ensure_ascii=False, indent=2))

    if not a.apply:
        print("\n(preview only — re-run with --apply to write it)")
        return

    # Pre-load & validate both JSON files before mutating anything
    sdata = json.loads(DATA.read_text(encoding="utf-8")) if sponsor_entry else None
    tdata = json.loads(THANKS.read_text(encoding="utf-8")) if donor_entry else None

    touched = []
    if sponsor_entry and sdata is not None:
        key = "promoters" if kind == "promoter" else "sponsors"
        lst = sdata.setdefault(key, [])
        existing = next(
            (i for i, e in enumerate(lst) if e["name"] == sponsor_entry["name"] and
             (kind == "sponsor" or e.get("url") == sponsor_entry.get("url"))),
            None,
        )
        if existing is not None:
            lst[existing] = {**lst[existing], **sponsor_entry}
        else:
            lst.append(sponsor_entry)
        atomic_write_json(DATA, sdata)
        subprocess.run([sys.executable, str(ROOT / "scripts/update-sponsors-readme.py")], check=True, cwd=ROOT)
        touched.extend(["web/public/sponsors.json", "README.md", "README.zh.md"])

    if donor_entry and tdata is not None:
        dlst = tdata.setdefault("donors", [])
        existing = next(
            (
                i for i, e in enumerate(dlst)
                if e.get("name") == donor_entry["name"]
                and e.get("date") == donor_entry["date"]
                and e.get("platform") == donor_entry["platform"]
            ),
            None,
        )
        if existing is not None:
            dlst[existing] = {**dlst[existing], **donor_entry}
        else:
            dlst.append(donor_entry)
        dlst.sort(key=lambda e: str(e.get("date", "")), reverse=True)
        if isinstance(tdata.get("anonymousGratitude"), dict):
            tdata["anonymousGratitude"]["lastUpdated"] = datetime.date.today().isoformat()
        atomic_write_json(THANKS, tdata)
        touched.append("web/src/data/thanks.json")

    print(f"\nwrote {', '.join(touched)}")

    if issue and issue_num and a.close:
        display = (sponsor_entry or donor_entry or {}).get("name", "friend")
        body = (
            f"Thank you so much, {display}! You're now recorded on the [Wall of Thanks](https://solomd.app/thanks)"
            + (" (as well as the app's About dialog and README contributors table)" if sponsor_entry else "")
            + " — live once deployed. ❤️\n\n"
            f"非常感谢你，{display}！已加入 [官网鸣谢墙](https://solomd.app/zh/thanks)"
            + ("（以及应用「关于」窗口与 README 贡献者名单）" if sponsor_entry else "")
            + "，部署后即可看到。❤️"
        )
        subprocess.run(["gh", "issue", "comment", str(issue_num), "--body", body], check=True, cwd=ROOT)
        if issue.get("state") != "CLOSED":
            subprocess.run(["gh", "issue", "close", str(issue_num)], check=True, cwd=ROOT)
        print(f"thanked and closed #{issue_num}")
    print(f"next: git add {' '.join(touched)} && git commit && git push")


if __name__ == "__main__":
    main()
