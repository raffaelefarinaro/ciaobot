#!/usr/bin/env python3
"""Are the agent tools, offers and care routines paying off in real use?

Reads the local runtime, compares use before and after a date, and prints
counts only: no chat ID, title, prompt, path or note text ever leaves it. Read-only.

    python3 scripts/agentic_health.py                      # since the last release tag
    python3 scripts/agentic_health.py --host other-mac       # add another Mac over ssh
    python3 scripts/agentic_health.py --since 2026-12-31T08:30:00+00:00

Standard library and Python 3.9 only, because ``--host`` runs this file as is there.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import Counter
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

WINDOW_DAYS = 30
MIN_CALLS = 10  # fewer calls than this is not a verdict
HIGH_FAILURE = 20  # percent
STUCK = 3  # the same refusal this often in one chat means the error does not help
NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")
OPERATION = re.compile(r'^    Operation\("([a-z_]+)"', re.M)
ENGINE = Path.home() / "Library/Application Support/Ciaobot/engine/workspace.json"


def when(value: Any) -> datetime | None:
    try:
        stamp = (datetime.fromtimestamp(value, timezone.utc) if isinstance(value, (int, float))
                 else datetime.fromisoformat(str(value).replace("Z", "+00:00")))
    except (ValueError, OverflowError, OSError):
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def rows(path: Path) -> Iterator[dict[str, Any]]:
    if not path.exists():
        return
    with path.open(errors="replace") as handle:
        for line in handle:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                yield row


def name(value: Any) -> str:
    """Only identifiers from our own code. Anything else could be private text."""
    return value if isinstance(value, str) and NAME.fullmatch(value) else "other"


def collect(runtime: Path, since: datetime) -> dict[str, Any]:
    start = since - timedelta(days=WINDOW_DAYS)

    def era(value: Any) -> str:
        stamp = when(value)
        return "" if stamp is None or stamp < start else "after" if stamp >= since else "before"

    calls: dict[str, dict[str, Counter[str]]] = {}
    refused: Counter[tuple[str, str, str]] = Counter()
    used = set()
    tried = set()  # chats where the agent called the archive offer at all
    for row in rows(runtime / "mcp_tool_calls.jsonl"):
        tool, period = name(row.get("tool")), era(row.get("timestamp"))
        used.add(tool)
        if tool == "chat_suggest_archive":
            tried.add(row.get("chat_id"))
        if not period:
            continue
        code = "ok" if row.get("status") == "ok" else name(row.get("error_code"))
        calls.setdefault(tool, {"before": Counter(), "after": Counter()})[period][code] += 1
        if code != "ok" and period == "after":
            refused[tool, code, str(row.get("chat_id"))] += 1
    stuck: Counter[str] = Counter(f"{tool}:{code}" for (tool, code, _), n in refused.items() if n >= STUCK)

    events = {"before": Counter(), "after": Counter()}
    care = {"before": Counter(), "after": Counter()}
    try:
        chats = json.loads((runtime / "web_projects.json").read_bytes()).get("chats", {})
    except (OSError, ValueError):
        chats = {}
    for chat_id, chat in chats.items():
        offered = False
        for event in (chat.get("interactions") or {}).get("events") or []:
            if not (isinstance(event, list) and len(event) == 5):
                continue
            at, context, source, action, _ = event
            offered = offered or source == "offered"
            period = era(at)
            if not period:
                continue
            events[period][name(source)] += 1
            if source == "manual" and not offered:
                events[period]["manual_without_offer"] += 1
                events[period]["manual_agent_never_tried"] += chat_id not in tried
            if source == "typed":
                events[period]["typed_labelled"] += str(action).startswith("intent:")
                events[period]["typed_after_known_state"] += str(context).startswith("at:")
        schedule = str(chat.get("schedule_id") or "").split("@")[0].replace("-", "_")
        period = era(chat.get("created_at"))
        if period and schedule.startswith("system_"):
            care[period][f"{name(schedule)}:{name(chat.get('last_response_status') or 'no_result')}"] += 1

    jobs = {"before": Counter(), "after": Counter()}
    for row in rows(runtime / "job_runs.jsonl"):
        period = era(row.get("started_at"))
        if period:
            jobs[period][f"{name(row.get('job'))}:{name(row.get('status'))}"] += 1

    queue: Counter[str] = Counter()
    for path in (runtime / "memory-queue").glob("ws-*/*.json"):
        try:
            capture = json.loads(path.read_bytes())
        except (OSError, ValueError):
            continue
        if capture.get("evidence_observed_at") and not era(capture["evidence_observed_at"]):
            continue
        queue["captures"] += 1
        queue["waiting"] += capture.get("status") == "ready"
        for proposal in capture.get("proposals") or []:
            queue["proposals"] += 1
            queue[name(proposal.get("outcome") or proposal.get("status"))] += 1
    return dict(calls=calls, used=sorted(used), stuck=stuck, events=events, care=care, jobs=jobs, queue=queue)


def merge(a: Any, b: Any) -> Any:
    """Add two machines' counts."""
    if isinstance(a, dict) or isinstance(b, dict):
        a, b = a or {}, b or {}
        return {key: merge(a.get(key), b.get(key)) for key in [*a, *(k for k in b if k not in a)]}
    if isinstance(a, list) or isinstance(b, list):
        return sorted({*(a or []), *(b or [])})
    return (a or 0) + (b or 0)


def failure(counts: dict[str, int]) -> float | None:
    total = sum(counts.values())
    return 100 * (total - counts.get("ok", 0)) / total if total else None


def verdict(before: dict[str, int], after: dict[str, int], new: bool = False) -> str:
    total, rate, prior = sum(after.values()), failure(after), failure(before)
    if total == 0:
        return "UNUSED" if new else ""
    if total < MIN_CALLS:
        return "few calls"
    assert rate is not None
    if rate >= HIGH_FAILURE:
        return "IMPROVE"
    if prior is not None and sum(before.values()) >= MIN_CALLS and abs(rate - prior) >= 10:
        return "better" if rate < prior else "WORSE"
    return "ok"


def percent(value: float | None) -> str:
    return "-" if value is None else f"{value:.0f}%"


def show(data: dict[str, Any], operations: list[str], new: set[str]) -> None:
    print("\nTools (calls and failures, before -> after)")
    quiet = 0
    empty: dict[str, int] = {}
    for tool in sorted({*data["calls"], *new}):
        eras = data["calls"].get(tool, {})
        before, after = eras.get("before", empty), eras.get("after", empty)
        label = verdict(before, after, tool in new)
        if label in {"", "ok"} or (label == "few calls" and failure(after) == 0 and tool not in new):
            quiet += 1
            continue
        codes = " ".join(f"{code}={n}" for code, n in sorted(after.items(), key=lambda x: -x[1]) if code != "ok")
        print(f"  {label:9} {tool:32} {sum(before.values()):4} {percent(failure(before)):>4} -> "
              f"{sum(after.values()):4} {percent(failure(after)):>4}  {'NEW ' if tool in new else ''}{codes}")
    print(f"  {quiet} other tools: healthy or not called in the period")
    for key, n in data["stuck"].items():
        print(f"  STUCK     {key}: refused {STUCK}+ times in the same chat, in {n} chat(s)")
    unused = [op for op in operations if op not in data["used"]]
    if unused:
        print("  Never called in the kept history: " + ", ".join(unused))

    print("\nArchive offers and suggestions (before -> after)")
    before, after = (data["events"][era] for era in ("before", "after"))
    for key, text in (
        ("offered", "archive offers shown"), ("accepted", "  accepted"), ("deferred", "  kept open for now"),
        ("dismissed", "  never again"), ("continued", "  ignored, person kept writing"),
        ("resumed", "  reopened after archiving"), ("manual", "archived by hand"),
        ("manual_without_offer", "  with no offer first (missed)"),
        ("manual_agent_never_tried", "    the agent never tried to offer"),
        ("published", "reply suggestions shown"), ("selected", "  used"), ("edited", "  edited first"),
        ("alternative", "  wrote something else"), ("typed", "messages typed"),
        ("typed_labelled", "  labelled, so Ciaobot can learn from them"),
        ("typed_after_known_state", "  sent after a labelled state"),
    ):
        print(f"  {text:44} {before.get(key, 0):5} -> {after.get(key, 0):5}")

    for title, key in (("Built-in routines, last result per run", "care"), ("Background jobs", "jobs")):
        print(f"\n{title} (before -> after)")
        before, after = (data[key][era] for era in ("before", "after"))
        for item in sorted({*before, *after}):
            print(f"  {item:44} {before.get(item, 0):5} -> {after.get(item, 0):5}")

    queue = data["queue"]
    print(f"\nMemory Queue, kept evidence from {WINDOW_DAYS} days before the date until now")
    print("  " + (", ".join(f"{key} {n}" for key, n in queue.items()) or "empty"))
    if queue.get("captures", 0) >= MIN_CALLS and not queue.get("proposals"):
        print("  IMPROVE   evidence is collected but nothing becomes a proposal")


def remote(host: str, since: datetime) -> dict[str, Any]:
    result = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", host,
         f"python3 - --collect --since {since.isoformat()}"],
        input=Path(__file__).read_text(), capture_output=True, text=True, timeout=120, check=True,
    )
    data: dict[str, Any] = json.loads(result.stdout)
    return data


def git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(Path(__file__).resolve().parents[1]), *args],
                          capture_output=True, text=True, check=True).stdout


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("--runtime", type=Path, help="runtime folder; default: the installed Mac engine's")
    parser.add_argument("--since", help="ISO time the change reached this machine; default: last release tag")
    parser.add_argument("--host", action="append", default=[], help="also read this Mac over ssh")
    parser.add_argument("--collect", action="store_true", help="print the counts as JSON")
    args = parser.parse_args(argv)
    tag = "" if args.collect else git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "origin/main").strip()
    since = when(args.since or git("log", "-1", "--format=%cI", tag).strip())
    if since is None:
        parser.error("--since must be an ISO date or time")
    runtime = args.runtime or Path(json.loads(ENGINE.read_bytes())["runtime_root"])
    if not (runtime / "web_projects.json").exists():
        parser.error("no Ciaobot runtime in the given folder")
    data = collect(runtime, since)
    if args.collect:
        print(json.dumps(data))
        return 0
    failed = 0
    for host in args.host:
        try:
            data = merge(data, remote(host, since))
        except (subprocess.SubprocessError, OSError, ValueError) as exc:
            failed += 1
            print(f"NOT READ  {host} ({type(exc).__name__})")
    table = "ciao/mcp_server.py"
    operations = OPERATION.findall((Path(__file__).resolve().parents[1] / table).read_text())
    new = set(operations) - set(OPERATION.findall(git("show", f"{tag}:{table}")))
    print(f"Since {since.isoformat()} against the {WINDOW_DAYS} days before, {1 + len(args.host) - failed} machine(s). "
          f"{len(new)} operation(s) new since {tag}.")
    show(data, operations, new)
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
