#!/usr/bin/env python3
"""Find every pinned engine, model and native library, and what upstream ships now.

Nothing here lists a dependency by name. Pins are discovered from the tracked
files, so a new model or engine is covered as soon as it lands. Two things are
reported instead of skipped: a pin no parser understands ("unread"), and a
runtime component with no role in the register ("unregistered").
`tests/test_upstream_pins.py` fails on either.

`upstream-health.py` asks whether an upstream is still alive;
`dependency_updates.py` covers pyproject.toml and web/package.json.

    python3 scripts/upstream_pins.py             # compare with upstream
    python3 scripts/upstream_pins.py --offline   # list what was discovered

Read-only. Needs network access and an authenticated ``gh``.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import threading
import tomllib
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from fnmatch import fnmatch
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REGISTER = ROOT / "skills/ciao-upkeep/references/components.md"
OWN_REPO = "raffaelefarinaro/ciaobot"

#: Kinds that do a job another project could do better: each needs a role.
SWAPPABLE = {"model", "crate", "git", "release"}
DOCS_ONLY = "docs or samples only"
#: More parallel calls than this make GitHub drop connections.
_GITHUB = threading.Semaphore(4)
#: New models and advisories are listed for this long.
RECENT_DAYS = 90

_SKIP = re.compile(
    r"^(docs|tests|site|evals|skills|\.github/(?!workflows/))|(^|/)(Tests|androidTest|ThirdPartyLicenses)/"
    r"|\.(md|lock|resolved|svg|png|webp|jpg|ico|mp4|wav|strings)$|package-lock\.json$"
)
_SHA = r"[0-9a-f]{40}"
_REVISION = re.compile(rf"(?:\brev(?:ision)?\b\W{{1,6}}|/resolve/|/tree/|@|\b[\w.-]+/[\w.-]+ )({_SHA})\b", re.I)
_HF_URL = re.compile(r"huggingface\.co/(?:api/models/)?([\w.-]+/[\w.-]+)/(?:resolve|tree)/([^/\"'\s]+)")
_HF_ARG = re.compile(rf"^\s*model ([\w.-]+/[\w.-]+) ({_SHA})\b", re.M)
_HF_CATALOG = re.compile(r'huggingface\.co/api/models/([\w.-]+)/<id>')
_CATALOG_ROW = re.compile(rf'\bid: "([\w.-]+)"[^{{}}]*?revision: "({_SHA})"')
_DOWNLOAD = re.compile(r"github\.com/([\w.-]+/[\w.-]+)/releases/download/([^/\"'\s]+)/")
_ACTION = re.compile(r"uses:\s*([\w.-]+/[\w.-]+)(?:/[^@\s]*)?@([\w.-]+)")
_SWIFT = re.compile(
    r'url:\s*"?https://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?"?[,\s]+'
    r'(exact|revision|from|exactVersion|minorVersion|majorVersion|version):\s*"?([\w.-]+)'
)
#: Dependency manifests this script or a sibling reads. Another one is "unread".
_READ_MANIFESTS = re.compile(
    r"^(pyproject\.toml|web/package\.json|ciao/stock/adapters/[^/]+/package\.json)$"
    r"|(^|/)(Cargo\.toml|Package\.swift|project\.yml|[\w.]+\.gradle\.kts)$"
)
_MANIFESTS = re.compile(
    r"(^|/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt|Podfile|Cartfile|Gemfile|go\.mod|pom\.xml"
    r"|[\w.]+\.gradle|libs\.versions\.toml|pubspec\.yaml|Dockerfile[\w.-]*|[\w.]+\.csproj)$"
)


@dataclass(frozen=True, order=True)
class Pin:
    kind: str  # model | crate | git | release | maven | action
    name: str
    version: str
    file: str


def tracked() -> list[str]:
    out = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return [path for path in out.splitlines() if not _SKIP.search(path) and (ROOT / path).is_file()]


def _variable(text: str, value: str) -> str:
    """Resolve a shell, Kotlin, Python or Swift variable assigned in the same file."""
    name = re.fullmatch(r"(?:\$\{?|\{|\\\()(\w+)[})]?", value)
    if not name:
        return value
    found = re.search(rf"\b{name.group(1)}\b\s*=\s*[\"']?(?:\$\{{\w+:-)?([\w.-]+)", text)
    return found.group(1) if found else value


def read(path: str, text: str) -> tuple[set[Pin], list[str]]:
    """The pins in one file, and the lines that look like a pin but were not read."""
    pins: set[Pin] = set()

    def add(kind: str, name: str, version: str) -> None:
        if name != OWN_REPO:
            pins.add(Pin(kind, name.removesuffix(".git"), _variable(text, version), path))

    for name, version in _HF_URL.findall(text) + _HF_ARG.findall(text):
        add("model", name, version)
    if author := _HF_CATALOG.search(text):
        for name, version in _CATALOG_ROW.findall(text):
            add("model", f"{author.group(1)}/{name}", version)
    for name, version in _DOWNLOAD.findall(text):
        add("release", name, version)
    if path.startswith(".github/workflows/"):
        for name, version in _ACTION.findall(text):
            add("action", name, version)
    if path.endswith(("Package.swift", "project.yml")):
        for name, _, version in _SWIFT.findall(text):
            add("git", name, version)
    if path.endswith("Cargo.toml"):
        for name, spec in tomllib.loads(text).get("dependencies", {}).items():
            if isinstance(spec, dict) and "git" in spec:
                repo = re.sub(r"^https://github\.com/", "", spec["git"])
                add("git", repo, spec.get("rev") or spec.get("tag") or spec.get("branch") or "HEAD")
            elif not (isinstance(spec, dict) and "path" in spec):
                add("crate", name, (spec["version"] if isinstance(spec, dict) else spec).lstrip("=^~ "))
    if path.endswith(".gradle.kts"):
        for name, version in re.findall(r'id\("([\w.-]+)"\) version "([\w.-]+)"', text):
            add("maven", f"{name}:{name}.gradle.plugin", version)
        for name, version in re.findall(r'"([\w.-]+:[\w.-]+):([\w.-]+)"', text):
            add("maven", name, version)

    known = {pin.version for pin in pins}
    unread = [f"{path}: {m.group(0).strip()}" for m in _REVISION.finditer(text) if m.group(1) not in known]
    if _MANIFESTS.search(path) and not _READ_MANIFESTS.search(path):
        unread.append(f"{path}: dependency manifest nothing reads")
    return pins, unread


def discover() -> tuple[list[Pin], list[str]]:
    pins: set[Pin] = set()
    unread: list[str] = []
    for path in tracked():
        try:
            text = (ROOT / path).read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        found, missed = read(path, text)
        pins |= found
        unread += missed
    return sorted(pins), unread


def registered() -> list[str]:
    return re.findall(r"`([\w.*-]+(?:/[\w.*-]+)?)`", REGISTER.read_text(encoding="utf-8"))


def unregistered(pins: list[Pin]) -> list[str]:
    patterns = registered()
    names = {pin.name for pin in pins if pin.kind in SWAPPABLE}
    return sorted(name for name in names if not any(fnmatch(name, pattern) for pattern in patterns))


def stale_register(pins: list[Pin]) -> list[str]:
    """Names in the register's Uses column that nothing pins any more."""
    used = {pin.name for pin in pins}
    return sorted(
        name
        for row in REGISTER.read_text(encoding="utf-8").splitlines()
        if row.startswith("| **")
        for name in re.findall(r"`([^`]+)`", row.split("|")[2])
        if not any(fnmatch(pin, name) for pin in used)
    )


def _get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "upstream-check"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return response.read()


def _gh(*args: str):
    error = ""
    for _ in range(2):  # one retry: parallel gh calls hit transient errors
        try:
            with _GITHUB:
                out = subprocess.run(["gh", "api", *args], capture_output=True, text=True, timeout=12)
        except subprocess.TimeoutExpired:
            error = "timed out"
            continue
        if not out.returncode:
            return json.loads(out.stdout)
        error = out.stderr.strip()
    raise RuntimeError(f"gh api {args[0]}: {error}")


def _blobs(name: str, revision: str) -> tuple[str, dict[str, str]]:
    data = json.loads(_get(f"https://huggingface.co/api/models/{name}/revision/{revision}?blobs=true"))
    return data["sha"], {item["rfilename"]: item.get("blobId", "") for item in data["siblings"]}


def _model(name: str, version: str) -> str:
    latest, now = _blobs(name, "main")
    if latest == version:
        return ""
    _, then = _blobs(name, version)
    changed = sorted(f for f in now.keys() | then.keys() if now.get(f) != then.get(f))
    real = [f for f in changed if not re.search(r"\.(md|gitattributes|png|jpg|ogg|wav|mp3|mp4)$", f)]
    what = ", ".join(real[:4]) + (f" and {len(real) - 4} more" if len(real) > 4 else "") if real else DOCS_ONLY
    return f"{latest[:12]} ({what})"


def latest_tags(names: list[str]) -> dict[str, str]:
    """The highest stable version of each project, in one GitHub query.

    "Latest" on GitHub can be a model upload or a nightly, and REST sends every
    asset of every release, which times out.
    """
    fields = """releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isPrerelease isDraft}}
      refs(refPrefix:"refs/tags/",first:100,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name}}"""
    parts = []
    for index, name in enumerate(names):
        owner, repo = name.split("/")
        parts.append(f'r{index}:repository(owner:"{owner}",name:"{repo}"){{{fields}}}')
    found = _gh("graphql", "-f", f"query={{{' '.join(parts)}}}")["data"]
    latest = {}
    for index, name in enumerate(names):
        releases = found[f"r{index}"]["releases"]["nodes"]
        tags = [r["tagName"] for r in releases if not (r["isPrerelease"] or r["isDraft"])]
        tags = tags or [ref["name"] for ref in found[f"r{index}"]["refs"]["nodes"]]
        latest[name] = max((tag for tag in tags if re.fullmatch(r"v?\d+(\.\d+)*", tag)), key=_numbers, default="")
    return latest


def _numbers(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", version))


def _maven(name: str) -> str:
    group, artifact = name.split(":")
    for base in ("https://dl.google.com/dl/android/maven2", "https://repo1.maven.org/maven2", "https://plugins.gradle.org/m2"):
        try:
            text = _get(f"{base}/{group.replace('.', '/')}/{artifact}/maven-metadata.xml").decode()
        except OSError:
            continue
        stable = [v for v in re.findall(r"<version>([^<]+)</version>", text) if re.fullmatch(r"[\d.]+", v)]
        if stable:
            return max(stable, key=_numbers)
    raise RuntimeError("not found in Google, Central or Gradle repositories")


def newer(pin: Pin, tags: dict[str, str]) -> str:
    """What upstream has beyond the pin, or an empty string."""
    if pin.kind == "model":
        return _model(pin.name, pin.version)
    if pin.kind == "git" and re.fullmatch(_SHA, pin.version):
        ahead = _gh(f"repos/{pin.name}/compare/{pin.version}...HEAD?per_page=1&page=2")["ahead_by"]  # page 2 skips the diff
        return f"{ahead} newer commits" if ahead else ""
    if pin.kind == "crate":
        latest = json.loads(_get(f"https://crates.io/api/v1/crates/{pin.name}"))["crate"]["max_stable_version"]
    elif pin.kind == "maven":
        latest = _maven(pin.name)
    else:
        latest = tags.get(pin.name, "")
        if not latest:
            raise RuntimeError("no version tag found")
    if pin.kind == "action":  # workflows follow a moving major tag
        return "" if latest == pin.version or latest.startswith(f"{pin.version}.") else latest
    return latest if _numbers(latest) > _numbers(pin.version) else ""


def new_models(pins: list[Pin]) -> list[str]:
    """Recent models for the same job from the authors of those we use."""
    used = {pin.name for pin in pins if pin.kind == "model"}
    since = (datetime.now(UTC) - timedelta(days=RECENT_DAYS)).isoformat()
    found = []
    for author in sorted({name.split("/")[0] for name in used}):
        url = f"https://huggingface.co/api/models?author={author}&sort=createdAt&direction=-1&limit=1000"
        models = json.loads(_get(url))
        jobs = {model.get("pipeline_tag") for model in models if model["id"] in used}
        found += [
            f"{model['createdAt'][:10]}  {model['id']}"
            for model in models
            if model["createdAt"] > since and model["id"] not in used and model.get("pipeline_tag") in jobs
        ]
    return found


def advisories(pins: list[Pin]) -> list[str]:
    """Recent high and critical advisories for the GitHub projects we pin."""
    since = (datetime.now(UTC) - timedelta(days=RECENT_DAYS)).isoformat()
    names = sorted({pin.name for pin in pins if pin.kind in {"git", "release", "action"}})
    with ThreadPoolExecutor(max_workers=8) as pool:
        listed = pool.map(lambda name: _gh(f"repos/{name}/security-advisories?per_page=50&state=published"), names)
    found = []
    for name, items in zip(names, listed, strict=True):
        for item in items:
            if item["severity"] in {"high", "critical"} and item["published_at"] > since:
                affected = ", ".join(v["vulnerable_version_range"] or "?" for v in item["vulnerabilities"] or [])
                found.append(f"{item['published_at'][:10]}  {name} {item['severity']} {affected}  {item['html_url']}")
    return found


def _try(check, *args):
    try:
        return check(*args), ""
    except Exception as exc:  # report the failed lookup, keep checking the rest
        return None, f"{type(exc).__name__}: {exc}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--offline", action="store_true", help="list the discovered pins without any lookup")
    args = parser.parse_args(argv)
    pins, unread = discover()

    failed = 0
    if args.offline:
        for pin in pins:
            print(f"{pin.kind:8} {pin.name:44} {pin.version[:16]:17} {pin.file}")
    else:
        unique = sorted({(pin.kind, pin.name, pin.version): pin for pin in pins}.values())
        tagged = {p.name for p in unique if p.kind in {"release", "action"} or (p.kind == "git" and len(p.version) != 40)}
        tags, error = _try(latest_tags, sorted(tagged))
        if error:
            print(f"ERR  version tags: {error}")
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda pin: _try(newer, pin, tags or {}), unique))
        docs_only = 0
        for pin, (update, error) in zip(unique, results, strict=True):
            if update and DOCS_ONLY in update:
                docs_only += 1
            elif error or update:
                print(f"{'ERR' if error else 'NEW':4} {pin.kind:8} {pin.name:44} {pin.version[:12]:13} -> {error or update}")
            failed += bool(error)
        for title, check in (
            ("High and critical advisories", advisories),
            ("Models for the same job by authors we use", new_models),
        ):
            lines, error = _try(check, pins)
            failed += bool(error)
            print(f"\n{title}, published in the last {RECENT_DAYS} days:")
            print(*[f"  {line}" for line in lines or [error or "none"]], sep="\n")
        print(
            f"\n{len(unique)} pins checked: {sum(bool(u) for u, _ in results) - docs_only} with something newer, "
            f"{docs_only} models with new docs only, {failed} lookups failed."
        )

    problems = [f"unread pin, teach a parser: {line}" for line in unread]
    problems += [f"no role in components.md: {name}" for name in unregistered(pins)]
    problems += [f"in components.md but no longer pinned: {name}" for name in stale_register(pins)]
    print(*problems, sep="\n")
    return 1 if problems or failed else 0


if __name__ == "__main__":
    sys.exit(main())
