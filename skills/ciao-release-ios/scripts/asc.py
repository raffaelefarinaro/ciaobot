#!/usr/bin/env python3
"""App Store Connect helper for shipping the Ciaobot iOS app.

Used by skills/ciao-release-ios/SKILL.md. Reads its configuration from the
environment (the main checkout's git-excluded .env) and never prints a secret:

  ASC_ISSUER_ID, ASC_ADMIN_KEY_ID, ASC_ADMIN_KEY_PATH  API key (Admin role)
  ASC_APP_ID                                            the app's Apple id
  IOS_REVIEW_SERVER_PASSWORD                            only for --review-notes-file

Needs PyJWT and cryptography; run it from a scratch venv:

  python3 -m venv "$TMPDIR/asc-venv" && "$TMPDIR/asc-venv/bin/pip" install PyJWT cryptography
  ( set -a; . ~/repos/ciaobot/.env; set +a; "$TMPDIR/asc-venv/bin/python" asc.py state )

Every subcommand that writes accepts --dry-run, which prints the requests it
would send (method, path, attribute names) and sends none of them.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import jwt

API = "https://api.appstoreconnect.apple.com"
PLATFORM = "IOS"
LOCALE = "en-US"
TESTFLIGHT_GROUP = "Owner"
EDITABLE_STATES = {
    "PREPARE_FOR_SUBMISSION",
    "DEVELOPER_REJECTED",
    "REJECTED",
    "METADATA_REJECTED",
    "INVALID_BINARY",
}
REVIEW_PASSWORD_PLACEHOLDER = "{{REVIEW_PASSWORD}}"

DRY_RUN = False
_token: tuple[str, float] | None = None


def env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(f"asc.py: {name} is not set (source the main checkout's .env in a subshell)")
    return value


def token() -> str:
    """ES256 JWT for the App Store Connect API, cached until a minute before it expires."""
    global _token
    now = time.time()
    if _token and _token[1] - 60 > now:
        return _token[0]
    key = Path(os.path.expanduser(env("ASC_ADMIN_KEY_PATH"))).read_text()
    expires = now + 19 * 60  # Apple rejects tokens that live longer than 20 minutes.
    encoded = jwt.encode(
        {"iss": env("ASC_ISSUER_ID"), "iat": int(now), "exp": int(expires), "aud": "appstoreconnect-v1"},
        key,
        algorithm="ES256",
        headers={"kid": env("ASC_ADMIN_KEY_ID"), "typ": "JWT"},
    )
    _token = (encoded, expires)
    return encoded


def call(method: str, path: str, params: dict[str, Any] | None = None, body: dict[str, Any] | None = None) -> dict[str, Any]:
    url = API + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    if method != "GET" and DRY_RUN:
        attrs = sorted(((body or {}).get("data") or {}).get("attributes", {}) if isinstance((body or {}).get("data"), dict) else [])
        print(f"[dry-run] {method} {path} attributes={attrs}")
        return {"data": {"id": "dry-run", "attributes": {}}}
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Authorization", f"Bearer {token()}")
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        raw = _send(request, retries=3 if method == "GET" else 1)
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")
        try:
            errors = json.loads(detail).get("errors", [])
            detail = "; ".join(f"{e.get('code')}: {e.get('detail') or e.get('title')}" for e in errors)
        except ValueError:
            pass
        sys.exit(f"asc.py: {method} {path} -> HTTP {error.code}: {detail}")
    return json.loads(raw) if raw else {}


def _send(request: urllib.request.Request, retries: int) -> bytes:
    """Send once; a GET retries a dropped connection (only reads are safe to repeat)."""
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return bytes(response.read())
        except urllib.error.HTTPError:
            raise
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt == retries - 1:
                sys.exit(f"asc.py: {request.get_method()} {request.full_url.split('?')[0]} failed: {error}")
            time.sleep(5 * (attempt + 1))
    raise AssertionError("unreachable")


def get(path: str, **params: Any) -> dict[str, Any]:
    return call("GET", path, params)


def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
    return call("POST", path, body=body)


def patch(path: str, body: dict[str, Any]) -> dict[str, Any]:
    return call("PATCH", path, body=body)


def app_id() -> str:
    return env("ASC_APP_ID")


# --- lookups ---------------------------------------------------------------


def find_build(build: str, marketing_version: str | None = None) -> dict[str, Any] | None:
    params: dict[str, Any] = {
        "filter[app]": app_id(),
        "filter[version]": build,
        "include": "preReleaseVersion",
        "limit": 10,
    }
    if marketing_version:
        params["filter[preReleaseVersion.version]"] = marketing_version
    data = get("/v1/builds", **params).get("data", [])
    return data[0] if data else None


def require_build(build: str) -> dict[str, Any]:
    found = find_build(build)
    if not found:
        sys.exit(f"asc.py: build {build} is not in App Store Connect (has the upload finished?)")
    return found


def find_version(version: str) -> dict[str, Any] | None:
    data = get(
        f"/v1/apps/{app_id()}/appStoreVersions",
        **{"filter[versionString]": version, "filter[platform]": PLATFORM, "limit": 5},
    ).get("data", [])
    return data[0] if data else None


def require_version(version: str) -> dict[str, Any]:
    found = find_version(version)
    if not found:
        sys.exit(f"asc.py: App Store version {version} does not exist (run prepare-version)")
    return found


# --- subcommands -------------------------------------------------------------


def cmd_state(_: argparse.Namespace) -> None:
    app = get(f"/v1/apps/{app_id()}", **{"fields[apps]": "name,bundleId"})["data"]["attributes"]
    print(f"app: {app['name']} ({app['bundleId']})")
    print("App Store versions:")
    versions = get(
        f"/v1/apps/{app_id()}/appStoreVersions",
        **{"filter[platform]": PLATFORM, "limit": 5, "include": "build"},
    )
    builds_by_id = {b["id"]: b for b in versions.get("included", []) if b["type"] == "builds"}
    for item in versions.get("data", []):
        attrs = item["attributes"]
        rel = (item.get("relationships", {}).get("build", {}) or {}).get("data") or {}
        build = builds_by_id.get(rel.get("id", ""), {}).get("attributes", {}).get("version", "-")
        state = attrs.get("appVersionState") or attrs.get("appStoreState")
        print(f"  {attrs['versionString']:<10} {state:<28} build {build:<5} release {attrs.get('releaseType')}")
    print("Builds (newest first):")
    builds = get(
        "/v1/builds",
        **{"filter[app]": app_id(), "sort": "-uploadedDate", "limit": 5, "include": "preReleaseVersion"},
    )
    pre = {p["id"]: p["attributes"]["version"] for p in builds.get("included", []) if p["type"] == "preReleaseVersions"}
    for item in builds.get("data", []):
        attrs = item["attributes"]
        rel = (item.get("relationships", {}).get("preReleaseVersion", {}) or {}).get("data") or {}
        print(
            f"  {pre.get(rel.get('id', ''), '?'):<10} build {attrs['version']:<5} {attrs['processingState']:<11}"
            f" encryption={attrs.get('usesNonExemptEncryption')} uploaded {attrs['uploadedDate']}"
        )
    print("Review submissions:")
    subs = get("/v1/reviewSubmissions", **{"filter[app]": app_id(), "filter[platform]": PLATFORM, "limit": 5})
    for item in subs.get("data", []):
        attrs = item["attributes"]
        print(f"  {item['id']}  {attrs.get('state'):<20} submitted {attrs.get('submittedDate')}")


def cmd_wait_build(args: argparse.Namespace) -> None:
    deadline = time.time() + args.timeout
    while True:
        found = find_build(args.build)
        state = found["attributes"]["processingState"] if found else "NOT_YET_LISTED"
        print(f"build {args.build}: {state}", flush=True)
        if state == "VALID":
            return
        if state in {"FAILED", "INVALID"}:
            sys.exit(f"asc.py: build {args.build} is {state}; read the email from App Store Connect")
        if time.time() > deadline:
            sys.exit(f"asc.py: build {args.build} still {state} after {args.timeout}s")
        time.sleep(args.interval)


def cmd_testflight(args: argparse.Namespace) -> None:
    build = require_build(args.build)
    if build["attributes"]["processingState"] != "VALID":
        sys.exit(f"asc.py: build {args.build} is {build['attributes']['processingState']}; run wait-build first")
    if build["attributes"].get("usesNonExemptEncryption") is None:
        patch(
            f"/v1/builds/{build['id']}",
            {"data": {"type": "builds", "id": build["id"], "attributes": {"usesNonExemptEncryption": False}}},
        )
        print("set usesNonExemptEncryption=false (export compliance)")
    groups = get("/v1/betaGroups", **{"filter[app]": app_id(), "filter[name]": args.group}).get("data", [])
    if not groups:
        sys.exit(f"asc.py: no TestFlight group named {args.group!r}")
    group = groups[0]
    if group["attributes"].get("hasAccessToAllBuilds"):
        print(f"group {args.group!r} receives every build automatically; nothing to add")
        return
    in_group = get(f"/v1/betaGroups/{group['id']}/builds", **{"filter[version]": args.build, "limit": 5}).get("data", [])
    if any(item["id"] == build["id"] for item in in_group):
        print(f"build {args.build} is already in {args.group!r}")
        return
    post(
        f"/v1/betaGroups/{group['id']}/relationships/builds",
        {"data": [{"type": "builds", "id": build["id"]}]},
    )
    print(f"added build {args.build} to TestFlight group {args.group!r}")


def ensure_version(version: str) -> dict[str, Any]:
    found = find_version(version)
    if found:
        state = found["attributes"].get("appVersionState") or found["attributes"].get("appStoreState")
        print(f"version {version} exists ({state})")
        return found
    editable: list[dict[str, Any]] = [
        item
        for item in get(f"/v1/apps/{app_id()}/appStoreVersions", **{"filter[platform]": PLATFORM, "limit": 10}).get("data", [])
        if item["attributes"].get("appStoreState") in EDITABLE_STATES
    ]
    if editable:
        # Apple allows one editable version per platform: rename it instead of creating another.
        item = editable[0]
        patch(
            f"/v1/appStoreVersions/{item['id']}",
            {"data": {"type": "appStoreVersions", "id": item["id"], "attributes": {"versionString": version}}},
        )
        print(f"renamed editable version {item['attributes']['versionString']} to {version}")
        return item
    created: dict[str, Any] = post(
        "/v1/appStoreVersions",
        {
            "data": {
                "type": "appStoreVersions",
                "attributes": {"platform": PLATFORM, "versionString": version},
                "relationships": {"app": {"data": {"type": "apps", "id": app_id()}}},
            }
        },
    )["data"]
    print(f"created App Store version {version}")
    return created


def set_whats_new(version_id: str, text: str, description: str = "") -> None:
    if version_id == "dry-run":
        print("[dry-run] PATCH /v1/appStoreVersionLocalizations/<each locale> attributes=['whatsNew']")
        return
    locs = get(f"/v1/appStoreVersions/{version_id}/appStoreVersionLocalizations", limit=50).get("data", [])
    if not locs and not DRY_RUN:
        sys.exit("asc.py: the version has no localizations; add one in App Store Connect")
    attributes = {"whatsNew": text, **({"description": description} if description else {})}
    for loc in locs:
        patch(
            f"/v1/appStoreVersionLocalizations/{loc['id']}",
            {"data": {"type": "appStoreVersionLocalizations", "id": loc["id"], "attributes": attributes}},
        )
        print(f"set {' and '.join(attributes)} for {loc['attributes']['locale']}")


def set_review_notes(version_id: str, template: str) -> None:
    if REVIEW_PASSWORD_PLACEHOLDER not in template:
        sys.exit(f"asc.py: the review notes have no {REVIEW_PASSWORD_PLACEHOLDER} placeholder")
    notes = template.replace(REVIEW_PASSWORD_PLACEHOLDER, env("IOS_REVIEW_SERVER_PASSWORD"))
    if version_id == "dry-run":
        print("[dry-run] POST or PATCH /v1/appStoreReviewDetails attributes=['notes', contact...]")
        return
    detail = get(f"/v1/appStoreVersions/{version_id}/appStoreReviewDetail").get("data")
    if detail:
        patch(
            f"/v1/appStoreReviewDetails/{detail['id']}",
            {"data": {"type": "appStoreReviewDetails", "id": detail["id"], "attributes": {"notes": notes}}},
        )
        print("updated the review notes (password filled from the environment, not printed)")
        return
    # A new version starts without review details: copy the contact from the last version that has them.
    contact: dict[str, Any] = {}
    for item in get(f"/v1/apps/{app_id()}/appStoreVersions", **{"filter[platform]": PLATFORM, "limit": 10}).get("data", []):
        if item["id"] == version_id:
            continue
        previous = get(f"/v1/appStoreVersions/{item['id']}/appStoreReviewDetail").get("data")
        if previous:
            keys = ("contactFirstName", "contactLastName", "contactPhone", "contactEmail", "demoAccountRequired")
            contact = {k: previous["attributes"].get(k) for k in keys if previous["attributes"].get(k) is not None}
            break
    if "contactPhone" not in contact:
        sys.exit("asc.py: no previous review contact to copy; fill App Review Information once in App Store Connect")
    post(
        "/v1/appStoreReviewDetails",
        {
            "data": {
                "type": "appStoreReviewDetails",
                "attributes": {**contact, "notes": notes},
                "relationships": {"appStoreVersion": {"data": {"type": "appStoreVersions", "id": version_id}}},
            }
        },
    )
    print("created the review details (contact copied, password filled from the environment)")


def cmd_prepare_version(args: argparse.Namespace) -> None:
    whats_new = Path(args.whats_new_file).read_text().strip()
    if not whats_new:
        sys.exit("asc.py: the whatsNew file is empty; Apple requires release notes after the first version")
    build = require_build(args.build)
    if build["attributes"]["processingState"] != "VALID":
        sys.exit(f"asc.py: build {args.build} is {build['attributes']['processingState']}; run wait-build first")
    version = ensure_version(args.version)
    version_id = version["id"]
    description = Path(args.description_file).read_text().strip() if args.description_file else ""
    set_whats_new(version_id, whats_new, description)
    patch(
        f"/v1/appStoreVersions/{version_id}/relationships/build",
        {"data": {"type": "builds", "id": build["id"]}},
    )
    print(f"attached build {args.build} to version {args.version}")
    patch(
        f"/v1/appStoreVersions/{version_id}",
        {"data": {"type": "appStoreVersions", "id": version_id, "attributes": {"releaseType": args.release_type}}},
    )
    print(f"release type {args.release_type}")
    if args.review_notes_file:
        set_review_notes(version_id, Path(args.review_notes_file).read_text())


def cmd_screenshots(args: argparse.Namespace) -> None:
    """Replace one display type's screenshots, in the order given."""
    version = require_version(args.version)
    if version["attributes"]["appStoreState"] not in EDITABLE_STATES:
        sys.exit(f"asc.py: version {args.version} is not editable")
    files = [Path(name) for name in args.files]
    images = [(file.name, file.read_bytes()) for file in files]
    localizations = get(f"/v1/appStoreVersions/{version['id']}/appStoreVersionLocalizations")["data"]
    localization = next((x for x in localizations if x["attributes"]["locale"] == LOCALE), None)
    if localization is None:
        sys.exit(f"asc.py: no {LOCALE} localization")
    sets = get(f"/v1/appStoreVersionLocalizations/{localization['id']}/appScreenshotSets")["data"]
    current = next((x for x in sets if x["attributes"]["screenshotDisplayType"] == args.display_type), None)
    if current is None:
        current = post("/v1/appScreenshotSets", {"data": {
            "type": "appScreenshotSets",
            "attributes": {"screenshotDisplayType": args.display_type},
            "relationships": {"appStoreVersionLocalization": {
                "data": {"type": "appStoreVersionLocalizations", "id": localization["id"]}}},
        }})["data"]
        old = []
    else:
        old = get(f"/v1/appScreenshotSets/{current['id']}/appScreenshots")["data"]
    for shot in old:
        call("DELETE", f"/v1/appScreenshots/{shot['id']}")
    for name, content in images:
        shot = post("/v1/appScreenshots", {"data": {
            "type": "appScreenshots",
            "attributes": {"fileName": name, "fileSize": len(content)},
            "relationships": {"appScreenshotSet": {"data": {"type": "appScreenshotSets", "id": current["id"]}}},
        }})["data"]
        for part in shot["attributes"].get("uploadOperations", []):
            chunk = content[part["offset"] : part["offset"] + part["length"]]
            request = urllib.request.Request(part["url"], data=chunk, method=part["method"])
            for header in part["requestHeaders"]:
                request.add_header(header["name"], header["value"])
            _send(request, retries=1)
        patch(f"/v1/appScreenshots/{shot['id']}", {"data": {
            "type": "appScreenshots",
            "id": shot["id"],
            "attributes": {"uploaded": True, "sourceFileChecksum": hashlib.md5(content).hexdigest()},
        }})
        print(f"uploaded {name}")


def cmd_submit(args: argparse.Namespace) -> None:
    version = require_version(args.version)
    if not ((version.get("relationships") or {}).get("build") or {}).get("data"):
        linked = get(f"/v1/appStoreVersions/{version['id']}/relationships/build").get("data")
        if not linked:
            sys.exit(f"asc.py: version {args.version} has no build attached (run prepare-version)")
    open_subs = get(
        "/v1/reviewSubmissions",
        **{"filter[app]": app_id(), "filter[platform]": PLATFORM, "filter[state]": "READY_FOR_REVIEW", "limit": 5},
    ).get("data", [])
    if open_subs:
        submission = open_subs[0]
        print(f"reusing open review submission {submission['id']}")
    else:
        submission = post(
            "/v1/reviewSubmissions",
            {
                "data": {
                    "type": "reviewSubmissions",
                    "attributes": {"platform": PLATFORM},
                    "relationships": {"app": {"data": {"type": "apps", "id": app_id()}}},
                }
            },
        )["data"]
        print("created a review submission")
    items = get(f"/v1/reviewSubmissions/{submission['id']}/items", include="appStoreVersion", limit=20).get("data", []) if not DRY_RUN else []
    has_version = any(
        ((item.get("relationships") or {}).get("appStoreVersion") or {}).get("data", {}) == {"type": "appStoreVersions", "id": version["id"]}
        for item in items
    )
    if not has_version:
        post(
            "/v1/reviewSubmissionItems",
            {
                "data": {
                    "type": "reviewSubmissionItems",
                    "relationships": {
                        "reviewSubmission": {"data": {"type": "reviewSubmissions", "id": submission["id"]}},
                        "appStoreVersion": {"data": {"type": "appStoreVersions", "id": version["id"]}},
                    },
                }
            },
        )
        print(f"added version {args.version} to the submission")
    patch(
        f"/v1/reviewSubmissions/{submission['id']}",
        {"data": {"type": "reviewSubmissions", "id": submission["id"], "attributes": {"submitted": True}}},
    )
    print(f"submitted version {args.version} for App Review")


def cmd_release(args: argparse.Namespace) -> None:
    version = require_version(args.version)
    state = version["attributes"].get("appStoreState")
    if state != "PENDING_DEVELOPER_RELEASE":
        sys.exit(f"asc.py: version {args.version} is {state}, not PENDING_DEVELOPER_RELEASE")
    post(
        "/v1/appStoreVersionReleaseRequests",
        {
            "data": {
                "type": "appStoreVersionReleaseRequests",
                "relationships": {"appStoreVersion": {"data": {"type": "appStoreVersions", "id": version["id"]}}},
            }
        },
    )
    print(f"released version {args.version} to the App Store")


def main() -> None:
    global DRY_RUN
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("state", help="versions, recent builds and review submissions").set_defaults(func=cmd_state)

    wait = sub.add_parser("wait-build", help="poll until a build number is VALID")
    wait.add_argument("build")
    wait.add_argument("--timeout", type=int, default=3600)
    wait.add_argument("--interval", type=int, default=60)
    wait.set_defaults(func=cmd_wait_build)

    tf = sub.add_parser("testflight", help="add a VALID build to the internal TestFlight group")
    tf.add_argument("build")
    tf.add_argument("--group", default=TESTFLIGHT_GROUP)
    tf.add_argument("--dry-run", action="store_true")
    tf.set_defaults(func=cmd_testflight)

    prep = sub.add_parser("prepare-version", help="create/rename the version, set whatsNew, attach the build")
    prep.add_argument("version")
    prep.add_argument("build")
    prep.add_argument("--whats-new-file", required=True)
    prep.add_argument("--description-file", help="also replace the store description")
    prep.add_argument("--review-notes-file", help="template with {{REVIEW_PASSWORD}}; filled from IOS_REVIEW_SERVER_PASSWORD")
    prep.add_argument("--release-type", choices=["MANUAL", "AFTER_APPROVAL"], default="MANUAL")
    prep.add_argument("--dry-run", action="store_true")
    prep.set_defaults(func=cmd_prepare_version)

    submit = sub.add_parser("submit", help="submit the version for App Review")
    submit.add_argument("version")
    submit.add_argument("--dry-run", action="store_true")
    submit.set_defaults(func=cmd_submit)

    shots = sub.add_parser("screenshots", help="replace one display type's screenshots, in order")
    shots.add_argument("version")
    shots.add_argument("display_type", help="APP_IPHONE_67 (1320x2868) or APP_IPAD_PRO_3GEN_129 (2064x2752)")
    shots.add_argument("files", nargs="+")
    shots.add_argument("--dry-run", action="store_true")
    shots.set_defaults(func=cmd_screenshots)

    release = sub.add_parser("release", help="release an approved MANUAL version")
    release.add_argument("version")
    release.add_argument("--dry-run", action="store_true")
    release.set_defaults(func=cmd_release)

    args = parser.parse_args()
    DRY_RUN = getattr(args, "dry_run", False)
    args.func(args)


if __name__ == "__main__":
    main()
