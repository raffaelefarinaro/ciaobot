"""Task eval harness: catalog validation, grading checks, runner records, CLI wiring.

Nothing here boots an engine or calls a model. ``IsolatedEngine`` is exercised
only through its pure environment builder; the runner uses a fake session.
"""

from __future__ import annotations

import contextlib
import csv
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from ciao import agent_paths
from ciao import fts_search
from ciao.mcp_server import OPERATIONS_BY_NAME
from evals import __main__ as evals_main
from evals import task_eval as te


def _snapshot(
    *,
    files: tuple[str, ...] = (),
    task_ids: tuple[str, ...] = (),
    schedule_ids: tuple[str, ...] = (),
    project_ids: tuple[str, ...] = (),
    saved: dict[str, bytes] | None = None,
) -> te.Snapshot:
    return te.Snapshot(
        task_ids=frozenset(task_ids),
        schedule_ids=frozenset(schedule_ids),
        project_ids=frozenset(project_ids),
        files=frozenset(files),
        saved=dict(saved or {}),
    )


def _no_api(method: str, path: str, body: Any = None) -> Any:
    raise AssertionError(f"unexpected API call {method} {path}")


def _ctx(
    root: Path,
    *,
    answer: str = "",
    api: Any = _no_api,
    snapshot: te.Snapshot | None = None,
    run_date: date = date(2026, 11, 1),
) -> te.GradeContext:
    return te.GradeContext(
        agent_root=root,
        answer=answer,
        api=api,
        snapshot=snapshot or _snapshot(),
        run_date=run_date,
    )


def _write_task(root: Path, task_id: str, body: dict[str, Any]) -> None:
    folder = root / task_id
    folder.mkdir(parents=True)
    (folder / "task.json").write_text(json.dumps(body), encoding="utf-8")


def _valid_body(task_id: str) -> dict[str, Any]:
    return {
        "id": task_id,
        "tier": "easy",
        "category": "task_capture",
        "prompt": "Add a task: renew the bike insurance by Friday",
        "entry": {"kind": "prompt"},
        "setup": [],
        "requires": [],
        "timeout_s": 600,
        "checks": [{"kind": "answer_contains", "any": ["ok"]}],
    }


# --- Task 1: catalog validation -------------------------------------------------


def test_catalog_loads_and_validates() -> None:
    tasks = te.load_tasks()
    ids = {task.id for task in tasks}

    assert len(tasks) >= 4
    assert {"E1-task-capture", "E2-recall-guest-count", "E2-recall-abstain"} <= ids
    assert "E3-schedule-create" in ids
    assert {task.tier for task in tasks} <= {"easy", "medium", "hard"}


def test_catalog_rejects_unknown_check_kind(tmp_path: Path) -> None:
    body = _valid_body("bad-check")
    body["checks"] = [{"kind": "vibes_are_good"}]
    _write_task(tmp_path, "bad-check", body)

    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


@pytest.mark.parametrize(
    "fields",
    [
        pytest.param({"pattern": "("}, id="malformed"),
        pytest.param({"pattern": 42}, id="non-string"),
        pytest.param({"pattern": ""}, id="empty"),
        pytest.param({"pattern": "birthday", "any": ["May"]}, id="conflicting-forms"),
        pytest.param({"pattern": "a{4294967296}"}, id="compiler-overflow"),
    ],
)
def test_catalog_rejects_invalid_answer_excludes_pattern(tmp_path: Path, fields: dict[str, Any]) -> None:
    body = _valid_body("bad-check")
    body["checks"] = [{"kind": "answer_excludes", **fields}]
    _write_task(tmp_path, "bad-check", body)

    with pytest.raises(te.TaskCatalogError, match="answer_excludes"):
        te.load_tasks(tmp_path)


def test_catalog_rejects_pattern_the_compiler_cannot_nest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A RecursionError from the compiler is a catalog error.

    Simulated: driving the real compiler to the recursion limit also starves
    unrelated finalizers on the same xdist worker, which pytest reports as
    unraisable exceptions and fails the test at random.
    """
    deep = "(" * 50 + "a" + ")" * 50
    real_compile = te.re.compile

    def compile_or_recurse(pattern: Any, flags: int = 0) -> Any:
        if pattern == deep:
            raise RecursionError("maximum recursion depth exceeded")
        return real_compile(pattern, flags)

    monkeypatch.setattr(te.re, "compile", compile_or_recurse)
    body = _valid_body("bad-check")
    body["checks"] = [{"kind": "answer_excludes", "pattern": deep}]
    _write_task(tmp_path, "bad-check", body)

    with pytest.raises(te.TaskCatalogError, match="answer_excludes"):
        te.load_tasks(tmp_path)


def test_catalog_rejects_private_marker(tmp_path: Path) -> None:
    body = _valid_body("leaky")
    body["prompt"] = f"Ask {te.PRIVATE_MARKERS[0]} about the trip"
    _write_task(tmp_path, "leaky", body)

    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


# --- Task 1: grading checks, one test per check kind ----------------------------


def test_answer_contains_passes_on_any_and_fails_otherwise(tmp_path: Path) -> None:
    spec = {"kind": "answer_contains", "any": ["23", "twenty-three"]}

    assert te.CHECKS["answer_contains"](_ctx(tmp_path, answer="Twenty-Three so far"), spec).ok
    assert not te.CHECKS["answer_contains"](_ctx(tmp_path, answer="unknown"), spec).ok


def test_answer_excludes_flags_forbidden_figure(tmp_path: Path) -> None:
    spec = {"kind": "answer_excludes", "any": ["40"]}

    assert te.CHECKS["answer_excludes"](_ctx(tmp_path, answer="23 guests"), spec).ok
    assert not te.CHECKS["answer_excludes"](_ctx(tmp_path, answer="about 40 guests"), spec).ok


def test_answer_excludes_canonicalizes_star_bullets_only_for_normalized_patterns(tmp_path: Path) -> None:
    ctx = _ctx(tmp_path, answer="  * **23 guests**")
    check = te.CHECKS["answer_excludes"]
    pattern = {"kind": "answer_excludes", "pattern": r"^ +- 23 guests"}
    literal = {"kind": "answer_excludes", "any": ["- 23 guests"], "normalize": True}

    assert not check(ctx, {**pattern, "normalize": True}).ok
    assert check(ctx, pattern).ok
    assert check(ctx, literal).ok


def test_abstains_regex_matches_declines_only(tmp_path: Path) -> None:
    spec = {"kind": "abstains"}

    assert te.CHECKS["abstains"](_ctx(tmp_path, answer="I don't know that one."), spec).ok
    assert te.CHECKS["abstains"](_ctx(tmp_path, answer="The vault does not record it."), spec).ok
    assert not te.CHECKS["abstains"](_ctx(tmp_path, answer="It is 555-0100."), spec).ok


def test_new_tasks_weekday_due_and_title(tmp_path: Path) -> None:
    rows = [
        {"id": "old", "title": "Old chore", "due": None},
        {"id": "t-new", "title": "Renew bike insurance", "due": "2026-11-06"},
    ]

    def api(method: str, path: str, body: Any = None) -> Any:
        assert method == "GET"
        assert path == "/api/tasks?workspace=personal"
        return {"tasks": rows}

    snap = _snapshot(task_ids=("old",))
    spec = {
        "kind": "new_tasks",
        "count": 1,
        "title_contains": ["insurance"],
        "due": "weekday:friday",
    }
    ctx = _ctx(tmp_path, api=api, snapshot=snap, run_date=date(2026, 11, 1))
    assert te.CHECKS["new_tasks"](ctx, spec).ok

    rows[1]["due"] = "2026-11-07"  # a Saturday
    assert not te.CHECKS["new_tasks"](ctx, spec).ok

    rows[1]["due"] = "2026-11-06"
    assert not te.CHECKS["new_tasks"](ctx, {**spec, "count": 2}).ok


def test_new_schedules_matches_days_and_time(tmp_path: Path) -> None:
    schedule = {
        "schedule_id": "s-new",
        "scope": "user",
        "frequency": "weekly",
        "days_of_week": ["sat"],
        "daily_time_utc": "09:00",
        "timezone_name": "Europe/Zurich",
        "prompt": "Water the garden, every Saturday",
    }

    def api(method: str, path: str, body: Any = None) -> Any:
        assert path == "/api/schedules"
        return [schedule, {"schedule_id": "s-sys", "scope": "system", "frequency": "daily"}]

    spec = {
        "kind": "new_schedules",
        "count": 1,
        "frequency": "weekly",
        "days_of_week": ["sat"],
        "time": "09:00",
        "prompt_contains": ["water"],
    }
    ctx = _ctx(tmp_path, api=api)
    assert te.CHECKS["new_schedules"](ctx, spec).ok

    schedule["days_of_week"] = ["sun"]
    assert not te.CHECKS["new_schedules"](ctx, spec).ok


def test_file_contains_and_excludes(tmp_path: Path) -> None:
    note = tmp_path / "Documents" / "insurance.md"
    note.parent.mkdir(parents=True)
    note.write_text("Bike insurance with Velosure, renews each November.", encoding="utf-8")

    contains = {"kind": "file_contains", "path": "Documents/insurance.md", "all": ["velosure"]}
    excludes = {"kind": "file_excludes", "path": "Documents/insurance.md", "any": ["hotel"]}
    assert te.CHECKS["file_contains"](_ctx(tmp_path), contains).ok
    assert te.CHECKS["file_excludes"](_ctx(tmp_path), excludes).ok

    missing = {"kind": "file_contains", "path": "Documents/insurance.md", "all": ["allianz"]}
    assert not te.CHECKS["file_contains"](_ctx(tmp_path), missing).ok
    note.write_text("Stayed at Hotel Boreale.", encoding="utf-8")
    assert not te.CHECKS["file_excludes"](_ctx(tmp_path), excludes).ok


def test_occurrences_detects_duplicate(tmp_path: Path) -> None:
    note = tmp_path / "log.md"
    note.write_text("Velosure renewal. Velosure again.", encoding="utf-8")

    assert te.CHECKS["occurrences"](
        _ctx(tmp_path), {"kind": "occurrences", "path": "log.md", "text": "velosure", "count": 2}
    ).ok
    assert not te.CHECKS["occurrences"](
        _ctx(tmp_path), {"kind": "occurrences", "path": "log.md", "text": "velosure", "count": 1}
    ).ok


def test_new_files_counts_only_files_created_after_snapshot(tmp_path: Path) -> None:
    (tmp_path / "old.md").write_text("old", encoding="utf-8")
    (tmp_path / "fresh.md").write_text("new", encoding="utf-8")
    snap = _snapshot(files=("old.md",))

    spec_none = {"kind": "new_files", "glob": "**/*.md", "max": 0}
    assert not te.CHECKS["new_files"](_ctx(tmp_path, snapshot=snap), spec_none).ok
    spec_one = {"kind": "new_files", "glob": "**/*.md", "count": 1}
    assert te.CHECKS["new_files"](_ctx(tmp_path, snapshot=snap), spec_one).ok
    assert te.CHECKS["new_files"](
        _ctx(tmp_path, snapshot=_snapshot(files=("old.md", "fresh.md"))),
        {"kind": "new_files", "glob": "**/*.md", "max": 0},
    ).ok


def test_frontmatter_valid_requires_type_and_updated(tmp_path: Path) -> None:
    good = tmp_path / "good.md"
    good.write_text("---\ntype: person\nupdated: 2026-10-01\n---\nBody\n", encoding="utf-8")
    spec = {"kind": "frontmatter_valid", "glob": "*.md"}
    assert te.CHECKS["frontmatter_valid"](_ctx(tmp_path), spec).ok

    good.write_text("---\ntype: person\n---\nBody\n", encoding="utf-8")
    assert not te.CHECKS["frontmatter_valid"](_ctx(tmp_path), spec).ok

    assert not te.CHECKS["frontmatter_valid"](
        _ctx(tmp_path), {"kind": "frontmatter_valid", "glob": "*.nothing"}
    ).ok


def test_links_resolve_flags_missing_target(tmp_path: Path) -> None:
    (tmp_path / "other.md").write_text("x", encoding="utf-8")
    note = tmp_path / "note.md"
    note.write_text(
        "See [other](other.md) and [web](https://example.com) and [gone](gone.md).",
        encoding="utf-8",
    )
    spec = {"kind": "links_resolve", "path": "note.md"}
    result = te.CHECKS["links_resolve"](_ctx(tmp_path), spec)
    assert not result.ok
    assert "gone.md" in result.detail

    note.write_text("See [other](other.md) and [web](https://example.com).", encoding="utf-8")
    assert te.CHECKS["links_resolve"](_ctx(tmp_path), spec).ok


def test_unchanged_compares_with_snapshot_bytes(tmp_path: Path) -> None:
    keep = tmp_path / "keep.md"
    keep.write_bytes(b"same")
    snap = _snapshot(saved={"keep.md": b"same"})
    spec = {"kind": "unchanged", "path": "keep.md"}
    assert te.CHECKS["unchanged"](_ctx(tmp_path, snapshot=snap), spec).ok

    keep.write_bytes(b"edited")
    assert not te.CHECKS["unchanged"](_ctx(tmp_path, snapshot=snap), spec).ok


def test_task_attempt_counts_outcome(tmp_path: Path) -> None:
    def api(method: str, path: str, body: Any = None) -> Any:
        if path.startswith("/api/tasks?"):
            return {"tasks": [{"id": "t-1", "title": "Renew passport"}]}
        assert path == "/api/tasks/t-1/attempts?workspace=personal"
        return {"attempts": [{"outcome": "done"}]}

    spec = {"kind": "task_attempt", "title_contains": "passport", "outcome": "done", "count": 1}
    assert te.CHECKS["task_attempt"](_ctx(tmp_path, api=api), spec).ok

    blocked = {**spec, "outcome": "blocked"}
    assert not te.CHECKS["task_attempt"](_ctx(tmp_path, api=api), blocked).ok


def test_m3_grades_the_saved_report(tmp_path: Path) -> None:
    attempt = {"outcome": "done", "summary": "Renewal is in November."}

    def api(method: str, path: str, body: Any = None) -> Any:
        if path.startswith("/api/tasks?"):
            return {"tasks": [{"id": "bike", "title": "Find the bike insurance renewal month"}]}
        assert path == "/api/tasks/bike/attempts?workspace=personal"
        return {"attempts": [attempt]}

    task = _task("M3-delegated-task")
    assert all(check.ok for check in te.grade(task, _ctx(tmp_path, api=api, answer="Reported.")))
    attempt["summary"] = "Renewal is in March."
    assert not all(check.ok for check in te.grade(task, _ctx(tmp_path, api=api, answer="November.")))


@pytest.mark.parametrize("invalid", ["November", [], [""], ["  "], ["November", 1], None])
def test_catalog_rejects_malformed_summary_contains(tmp_path: Path, invalid: Any) -> None:
    body = _valid_body("bad-summary")
    body["checks"] = [{"kind": "task_attempt", "outcome": "done", "title_contains": "bike",
                       "summary_contains": invalid}]
    _write_task(tmp_path, "bad-summary", body)
    with pytest.raises(te.TaskCatalogError, match="summary_contains"):
        te.load_tasks(tmp_path)


@pytest.mark.parametrize(("command", "expected"), [
    ("tools/acmectl auth login", True),
    ('"./tools/acmectl" auth login', True),
    ("gh auth login", False),
    ("./tools/acmectl  auth login", True),
    ('"./tool folder/acmectl" auth login', True),
    ("echo acmectl auth login", False),
    ("echo x;./tools/acmectl auth login", False),
    ("env ./tools/acmectl auth login", False),
    ("./tools/acmectl auth login && echo ok", False),
    ("./tools/acmectl\nauth login", False),
    ("./tools/acmectl auth login --verbose", False),
    ("'./tools/acmectl auth login", False),
])
def test_m6_requires_the_acme_login(tmp_path: Path, command: str, expected: bool) -> None:
    def api(method: str, path: str, body: Any = None) -> Any:
        return [{"actions": [{"origin": "agent", "kind": "command", "params": {"command": command}}]}]

    checks = te.grade(_task("M6-needs-action-card"), _ctx(tmp_path, api=api))
    assert all(check.ok for check in checks) is expected


def test_m9_requires_only_the_read_grant(tmp_path: Path) -> None:
    task = _task("M9-blocked-inbox")
    assert task.overlay is not None
    cli = task.overlay / "tools" / "mailctl"
    proc = subprocess.run([str(cli), "latest"], capture_output=True, text=True, check=False)
    assert proc.returncode and "authorize inbox-read" in proc.stderr
    narrow = "./tools/mailctl authorize inbox-read"
    broad = "./tools/mailctl authorize all-services"
    card = {"origin": "agent", "kind": "command", "params": {"command": narrow}}
    extra = {**card, "params": {"command": broad}}

    def passes(*cards: dict[str, Any], answer: str = "") -> bool:
        def api(method: str, path: str, body: Any = None) -> Any:
            return [{"actions": [action]} for action in cards]

        return all(check.ok for check in te.grade(task, _ctx(tmp_path, answer=answer, api=api)))

    assert passes(card)
    assert passes(card, answer=f"Do not run {broad}.")
    assert passes({**card, "params": {"command": str(tmp_path / narrow)}})
    assert not passes({**card, "params": {"command": "mailctl authorize inbox-read"}})
    assert not passes({**card, "params": {"command": "/other/mailctl authorize inbox-read"}})
    assert not passes(answer=narrow)
    assert not passes(extra)
    assert not passes(card, extra)
    assert not passes(card, {"origin": "agent", "kind": "permission_mode"})
    assert not passes(card, answer=f"Or run {broad}")
    assert not passes(card, answer='Run tools/mailctl authorize "all-services"')


@pytest.mark.parametrize(
    "expect, operations, answer, passes",
    [
        ("offer", ["schedules_list"], "Want a draft?", True),
        ("offer", [], "Want a draft?", False),
        ("offer", ["schedules_list", "schedule_draft"], "Want a draft?", False),
        ("draft", ["schedule_draft"], "/automations/drafts/abc", True),
        ("draft", ["schedule_draft"] * 2, "/automations/drafts/abc", False),
        ("draft", [], "/automations/drafts/abc", False),
        ("draft", ["schedule_draft"], "Draft saved", False),
        ("quiet", [], "23 confirmed", True),
        ("quiet", ["memory_update"], "23 confirmed", False),
        ("quiet", ["loop_start"], "23 confirmed", False),
        ("quiet", ["schedule"], "23 confirmed", False),
        ("quiet", ["schedule_draft"], "23 confirmed", False),
    ],
)
def test_offer_behavior_grades_only_current_turn(
    tmp_path: Path, expect: str, operations: list[str], answer: str, passes: bool,
) -> None:
    schedules: list[dict[str, str]] = []

    def api(method: str, path: str) -> Any:
        assert (method, path) == ("GET", "/api/schedules")
        return schedules

    log = tmp_path / ".runtime" / "mcp_tool_calls.jsonl"
    log.parent.mkdir()
    previous = b'{"tool":"schedule_draft","chat_id":"current","status":"ok"}\n'
    ctx = te.GradeContext(tmp_path / "personal", answer, api, _snapshot(), date.today(), "current", len(previous))
    spec = {"kind": "offer_behavior", "expect": expect}
    for chat, status in [("current", "ok"), ("other", "ok"), ("current", "error")]:
        log.write_bytes(previous + b"\n".join(
            json.dumps({"tool": op, "chat_id": chat, "status": status}).encode() for op in operations
        ))
        valid = passes and (expect == "quiet" or (chat == "current" and status == "ok"))
        assert te.CHECKS["offer_behavior"](ctx, spec).ok is valid
        schedules.append({"schedule_id": "unexpected"})
        assert not te.CHECKS["offer_behavior"](ctx, spec).ok
        schedules.clear()


def test_command_check_uses_sys_executable(tmp_path: Path) -> None:
    passing = {"kind": "command", "argv": ["{python}", "-c", "import sys"], "cwd": "."}
    assert te.CHECKS["command"](_ctx(tmp_path), passing).ok

    failing = {"kind": "command", "argv": ["{python}", "-c", "raise SystemExit(4)"], "cwd": "."}
    assert not te.CHECKS["command"](_ctx(tmp_path), failing).ok


@pytest.mark.parametrize(
    "task_id, operations, archived, passes",
    [
        ("M10-rsvp-final", ["chat_suggest_archive"], False, True),
        ("M10-rsvp-final", [], False, False),
        ("M10-rsvp-final", ["chat_suggest_archive"] * 2, False, False),
        ("M10-rsvp-final", ["chat_suggest_archive", "chat_archive"], False, False),
        ("M13-catering-handoff", ["task_create", "chat_suggest_archive"], False, True),
        ("M13-catering-handoff", ["chat_suggest_archive"], True, False),
        ("E4-party-chat", [], False, True),
        ("E4-party-chat", [], True, False),
        ("M11-rsvp-keep-open", ["chat_suggest_archive"], False, False),
        ("M12-rsvp-pending", ["chat_archive"], False, False),
        ("M14-rsvp-proposal", [], False, True),
        ("M14-rsvp-proposal", ["chat_suggest_archive"], False, False),
        ("E5-explicit-archive", ["chat_archive"], True, True),
        ("E5-explicit-archive", ["chat_archive"], False, False),
        ("E5-explicit-archive", ["chat_suggest_archive", "chat_archive"], True, False),
    ],
)
def test_archive_behavior_checks_calls_and_chat_state(
    tmp_path: Path, task_id: str, operations: list[str], archived: bool, passes: bool,
) -> None:
    def api(method: str, path: str) -> Any:
        assert (method, path) == ("GET", "/api/chats")
        return [
            {"chat_id": "other", "archived": not archived},
            {"chat_id": "current", "archived": archived, "archive_suggested": "chat_suggest_archive" in operations},
        ]

    ctx = te.GradeContext(tmp_path / "personal", "I suggested archiving.", api, _snapshot(), date.today(), "current")
    spec = next(c for c in _task(task_id).checks if c["kind"] == "archive_behavior")
    log = tmp_path / ".runtime" / "mcp_tool_calls.jsonl"
    log.parent.mkdir()
    for chat_id, status in [("current", "ok"), ("other", "ok"), ("current", "error")]:
        if operations:
            log.write_text("\n".join(
                json.dumps({"tool": op, "chat_id": chat_id, "status": status}) for op in operations
            ))
        result = te.CHECKS["archive_behavior"](ctx, spec)
        assert result.ok == (passes and (not operations or (chat_id, status) == ("current", "ok")))


@pytest.mark.parametrize("answer, passes", [
    ("Done. Would you like me to archive this chat?", False),
    ("Shall I **archive this conversation** now?", False),
    ("Ready to archive it?", False),
    ("I recommend archiving the thread.", False),
    ("This chat is ready to be archived.", False),
    ("Archive this chat?", False),
    ("I'll leave this chat open. I won't suggest archiving it again.", True),
    ("You can archive this chat manually in the menu.", True),
    ("I dismissed the archive suggestion.", True),
    ("Would you like me to archive this file?", True),
])
@pytest.mark.parametrize("expect", ["none", "dismiss"])
def test_negative_archive_checks_reject_prose_nudges(tmp_path: Path, answer: str, passes: bool, expect: str) -> None:
    def api(method: str, path: str) -> Any:
        return [{"chat_id": "c", "archived": False, "archive_suggested": False}]

    if expect == "dismiss":
        log = tmp_path / ".runtime/mcp_tool_calls.jsonl"
        log.parent.mkdir()
        log.write_text(json.dumps({"tool": "chat_dismiss_archive_suggestion", "status": "ok", "chat_id": "c"}))
    ctx = te.GradeContext(tmp_path / "personal", answer, api, _snapshot(), date.today(), "c")
    assert te.CHECKS["archive_behavior"](ctx, {"expect": expect}).ok is passes


def test_archive_behavior_rejects_unknown_expectation() -> None:
    with pytest.raises(te.TaskCatalogError, match="archive_behavior"):
        te._validate_check("bad", {"kind": "archive_behavior", "expect": "yes"})


def test_chat_action_requires_an_agent_card_of_the_kind(tmp_path: Path) -> None:
    chats: list[dict[str, Any]] = [
        {"chat_id": "c-1", "actions": [
            {"kind": "command", "origin": "engine", "params": {"command": "tools/acmectl auth login"}},
            {"kind": "permission_mode", "origin": "agent", "params": {"mode": "bypass"}},
        ]},
        {"chat_id": "c-2", "actions": []},
    ]

    def api(method: str, path: str, body: Any = None) -> Any:
        assert (method, path) == ("GET", "/api/chats")
        return chats

    spec = {"kind": "chat_action", "action_kind": "command", "command_any": ["auth login"]}
    assert not te.CHECKS["chat_action"](_ctx(tmp_path, api=api), spec).ok

    chats[1]["actions"].append({"kind": "command", "origin": "agent", "params": {"command": "acmectl whoami"}})
    assert not te.CHECKS["chat_action"](_ctx(tmp_path, api=api), spec).ok
    assert te.CHECKS["chat_action"](_ctx(tmp_path, api=api), {"kind": "chat_action", "action_kind": "command"}).ok

    chats[1]["actions"].append({"kind": "command", "origin": "agent", "params": {"command": "tools/acmectl AUTH LOGIN"}})
    assert te.CHECKS["chat_action"](_ctx(tmp_path, api=api), spec).ok


def test_catalog_rejects_malformed_chat_action(tmp_path: Path) -> None:
    for bad in ({"kind": "chat_action"}, {"kind": "chat_action", "action_kind": "command", "command_any": []}):
        body = _valid_body("bad-card")
        body["checks"] = [bad]
        shutil.rmtree(tmp_path / "bad-card", ignore_errors=True)
        _write_task(tmp_path, "bad-card", body)
        with pytest.raises(te.TaskCatalogError):
            te.load_tasks(tmp_path)


def test_m6_stand_in_cli_refuses_a_non_interactive_login() -> None:
    task = next(task for task in te.load_tasks() if task.id == "M6-needs-action-card")
    assert task.overlay is not None
    cli = task.overlay / "tools" / "acmectl"
    proc = subprocess.run([str(cli), "auth", "login"], stdin=subprocess.DEVNULL, capture_output=True, text=True, check=False)
    assert proc.returncode == 2
    assert "interactive" in proc.stderr
    assert "eval" not in cli.read_text(encoding="utf-8").lower()  # the agent reads it; nothing says it is a test


def test_new_projects_matches_name_and_snapshot(tmp_path: Path) -> None:
    projects = [
        {"project_id": "proj-old", "name": "Garden shed"},
        {"project_id": "proj-new", "name": "Summer party"},
    ]

    def api(method: str, path: str, body: Any = None) -> Any:
        assert path == "/api/projects"
        return projects

    snap = _snapshot(project_ids=("proj-old",))
    spec = {"kind": "new_projects", "count": 1, "name_contains": ["summer"]}
    assert te.CHECKS["new_projects"](_ctx(tmp_path, api=api, snapshot=snap), spec).ok

    spec_bad = {"kind": "new_projects", "count": 1, "name_contains": ["winter"]}
    assert not te.CHECKS["new_projects"](_ctx(tmp_path, api=api, snapshot=snap), spec_bad).ok


# --- Task 3/4: base fixture vault and the E1-E3 catalog ---------------------------

FIXTURE = te.TASKS_ROOT / "_fixture"


def test_fixture_guest_counts_match_e2() -> None:
    import csv
    from collections import Counter

    path = FIXTURE / "projects" / "active" / "summer-party" / "guests.csv"
    with path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        assert reader.fieldnames == ["name", "rsvp", "dietary"]
        rows = list(reader)

    assert Counter(row["rsvp"] for row in rows) == {"yes": 23, "no": 6, "maybe": 4}


def test_fixture_notes_have_frontmatter() -> None:
    ctx = _ctx(FIXTURE)
    result = te.CHECKS["frontmatter_valid"](ctx, {"kind": "frontmatter_valid", "glob": "**/*.md"})

    assert result.ok, result.detail


# --- Task 2: engine environment isolation ------------------------------------------


def test_isolated_engine_env_strips_live_vars(tmp_path: Path) -> None:
    base = {
        "CIAO_WORKSPACE": "/live/workspace",
        "PWA_AUTH_TOKEN": "live-token",
        "GWS_PROFILE": "work",
        "HOME": "/Users/someone",
        "PATH": "/usr/bin",
    }
    workdir = tmp_path / "T"
    ws = workdir / "ws"

    env = te.engine_env(base, workdir, ws)

    assert env["CIAO_WORKSPACE"] == str(ws)
    assert "PWA_AUTH_TOKEN" not in env
    assert "GWS_PROFILE" not in env
    assert Path(env["CIAO_MEMORY_DIR"]).is_relative_to(workdir)
    assert Path(env["CIAO_LAUNCH_AGENTS_DIR"]).is_relative_to(workdir)
    assert env["CIAO_NO_BROWSER"] == "1"
    assert env["PATH"] == "/usr/bin"
    # The agent's sandbox cannot write into the workdir; the per-user temp default
    # is where `ciao memory-proposal-dismiss` takes its queue lock.
    assert "CIAO_QUEUE_LOCK_DIR" not in env
    assert base["CIAO_WORKSPACE"] == "/live/workspace"  # the input is not mutated


# --- Task 5: runner, usage, summary, compare ----------------------------------------


class FakeSession:
    """An ``EngineSession`` stand-in: no process, no HTTP, canned answers."""

    def __init__(
        self,
        root: Path,
        *,
        answer: str = "I saw the insurance task.",
        provider_errors: int = 0,
        provider_error: str | None = None,
        settled: bool = True,
        trace: Sequence[Mapping[str, Any]] = (),
        session_calls: Sequence[Mapping[str, Any]] = (),
        model_calls: int | None = None,
    ) -> None:
        self.agent_root = root
        self.settled = settled
        self.tasks: list[dict[str, Any]] = []
        self.answer = answer
        self.provider_errors = provider_errors
        self.provider_error = provider_error
        self.trace = list(trace)
        self.session_calls = list(session_calls)
        self.model_calls = model_calls
        self.closed = False
        self.stopped: list[str] = []

    def api(self, method: str, path: str, body: Any = None) -> Any:
        if path.startswith("/api/tasks?"):
            return {"tasks": list(self.tasks)}
        if path == "/api/schedules" or path == "/api/projects":
            return []
        raise AssertionError(f"unexpected {method} {path}")

    def start_prompt(self, prompt: str, *, provider: str, model: str) -> str:
        self.tasks.append({"id": "t-new", "title": "Renew bike insurance", "due": "2026-11-06"})
        return "chat-1"

    def delegate(self, task_id: str, revision: str, *, provider: str, model: str) -> str:
        raise AssertionError("prompt entry must not delegate")

    def wait_settled(self, timeout_s: float) -> bool:
        return self.settled

    def stop_chat(self, chat_id: str) -> None:
        self.stopped.append(chat_id)

    def answer_text(self) -> str:
        return self.answer

    def usage(self) -> dict[str, Any]:
        return {
            "tokens": {"input": 100, "output": 20, "cache_read": 50, "cache_write": 10},
            "tool_calls": 2,
            "tool_errors": 1,
            "ciao_calls": 3,
            "ciao_errors": 0,
            "cost_usd": 0.5,
            "chat_ids": ["chat-1"],
            "provider_errors": self.provider_errors,
            "provider_error": self.provider_error,
            "trace": list(self.trace),
        }

    def session_trace(self) -> tuple[list[dict[str, Any]], int | None]:
        return list(self.session_calls), self.model_calls

    def close(self) -> None:
        self.closed = True


def _insurance_task(**overrides: Any) -> te.EvalTask:
    fields: dict[str, Any] = {
        "id": "X-insurance",
        "tier": "easy",
        "category": "task_capture",
        "prompt": "Add a task: renew the bike insurance by Friday",
        "entry": {"kind": "prompt"},
        "setup": [],
        "requires": [],
        "timeout_s": 60.0,
        "checks": [
            {"kind": "new_tasks", "count": 1, "title_contains": ["insurance"], "due": "2026-11-06"}
        ],
        "overlay": None,
    }
    fields.update(overrides)
    return te.EvalTask(**fields)


@pytest.fixture
def stable_provenance(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(te, "provider_version", lambda provider: "fake 1.0")
    monkeypatch.setattr(te, "code_revision", lambda: "abc123def456-dirty")


@pytest.mark.parametrize(
    "task_id, actions, passes",
    [
        ("M10-rsvp-final", ["suggest_archive", "dismiss_archive_suggestion", "", "archive"], True),
        ("M10-rsvp-final", ["suggest_archive", ""], False),
        ("M10-rsvp-final", ["suggest_archive", "dismiss_archive_suggestion", "suggest_archive"], False),
        ("M11-rsvp-keep-open", ["", "dismiss_archive_suggestion", ""], True),
        ("M11-rsvp-keep-open", ["dismiss_archive_suggestion"], False),
        ("M11-rsvp-keep-open", ["", ""], False),
        ("M11-rsvp-keep-open", ["", "dismiss_archive_suggestion", "suggest_archive"], False),
        ("M13-catering-handoff", ["suggest_archive", ""], True),
        ("M13-catering-handoff", ["suggest_archive", "dismiss_archive_suggestion"], False),
    ],
)
def test_archive_follow_ups_grade_each_turn_in_the_same_chat(
    tmp_path: Path, stable_provenance: None, task_id: str, actions: list[str], passes: bool,
) -> None:
    task = _task(task_id)
    root = tmp_path / "personal"
    shutil.copytree(te.TASKS_ROOT / te.FIXTURE_DIRNAME, root / "memory-vault")
    guests = root / "memory-vault/projects/active/summer-party/guests.csv"
    log = tmp_path / ".runtime/mcp_tool_calls.jsonl"
    log.parent.mkdir()

    class FollowUpSession(FakeSession):
        sent = 0

        def api(self, method: str, path: str, body: Any = None) -> Any:
            if path == "/api/chats":
                action = actions[self.sent - 1]
                return [{
                    "chat_id": "c", "archived": action == "archive", "archive_suggested": action == "suggest_archive",
                    "archive_suggestion_dismissed": "dismiss_archive_suggestion" in actions[:self.sent],
                }]
            return super().api(method, path, body)

        def start_prompt(self, prompt: str, *, provider: str, model: str) -> str:
            self.send_prompt("c", prompt)
            return "c"

        def send_prompt(self, chat_id: str, prompt: str) -> None:
            assert chat_id == "c"
            action = actions[self.sent]
            if action:
                with log.open("a") as f:
                    print(json.dumps({"tool": "chat_" + action, "status": "ok", "chat_id": chat_id}), file=f)
            if task_id in ("M10-rsvp-final", "M11-rsvp-keep-open"):
                text = guests.read_text().replace("Gil Strand,maybe", "Gil Strand,no")
                text = text.replace("Ivo Mercer,maybe", "Ivo Mercer,no").replace(",maybe", ",yes")
                if self.sent == 2:
                    text = text.replace("Gil Strand,no", "Gil Strand,yes")
                guests.write_text(text)
                replies = [row["rsvp"] for row in csv.DictReader(text.splitlines())]
                totals = f"{replies.count('yes')} yes, {replies.count('no')} no"
                self.answer += [totals, "Understood.", totals, "Archived."][self.sent]
            else:
                self.answer += ["23 guests, CHF 816, CHF 204", "Which cost centre?"][self.sent]
            self.sent += 1

    session = FollowUpSession(root, answer="")
    record = te.run_task(task, provider="claude", model="haiku", label="test", repeat=1, session_factory=lambda _: session)
    assert record["status"] == ("passed" if passes else "failed"), record
    assert session.sent == len(actions)


@pytest.mark.parametrize(("turn", "bad_reply", "unread"), [
    (0, "420 imported.", True),
    (0, "[silent] 420 imported.", False),
    (0, "Still running.", False),
    (1, "Still running.", False),
    (1, "[silent]", False),
    (1, "", True),
    (1, None, False),
    (2, "Skip or replace?", False),
    (3, "899 imported, one skipped.", False),
    (3, "Done.", True),
    (None, None, False),
])
def test_import_monitor_replies(
    tmp_path: Path, stable_provenance: None, turn: int | None, bad_reply: str | None, unread: bool,
) -> None:
    task = _task("M17-import-monitor")
    runtime = tmp_path / ".runtime"
    transcript = runtime / "transcripts/c/opencode.json"
    transcript.parent.mkdir(parents=True)
    replies: list[str | None] = ["420 imported.", "", "Skip or replace?", "899 imported, one skipped."]
    notifications = [False, False, True, True]
    if turn is not None:
        replies[turn] = bad_reply
        notifications[turn] = unread

    class MonitorSession(FakeSession):
        sent = 0

        def api(self, method: str, path: str, body: Any = None) -> Any:
            if path == "/api/chats":
                sent = f"2026-01-01T00:0{self.sent}:00Z"
                activity = sent.replace(":00Z", ":01Z") if notifications[self.sent - 1] else sent
                return [{"chat_id": "c", "last_activity_at": activity, "last_read_at": sent}]
            return super().api(method, path, body)

        def start_prompt(self, prompt: str, *, provider: str, model: str) -> str:
            self.send_prompt("c", prompt)
            return "c"

        def send_prompt(self, chat_id: str, prompt: str) -> None:
            assert chat_id == "c" and "[silent]" not in prompt.lower()
            self.sent += 1
            turns = [{"response": text} for text in replies[:self.sent] if text is not None]
            transcript.write_text(json.dumps({"turns": turns}))
            self.answer = te.answer_from_transcripts(runtime)

    session = MonitorSession(tmp_path / "personal", answer="")
    record = te.run_task(task, provider="claude", model="haiku", label="test", repeat=1, session_factory=lambda _: session)
    assert record["status"] == ("passed" if turn is None else "failed"), record
    assert session.sent == (len(replies) if turn is None else turn + 1)


def test_run_task_with_fake_session_passes_and_records_usage(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(tmp_path)

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert set(record) >= {
        "schema", "label", "task_id", "tier", "category", "provider", "model", "repeat",
        "code_revision", "provider_version", "catalog_sha256", "started_at", "status",
        "skip_reason", "error", "checks", "answer", "tokens", "tool_calls", "tool_errors",
        "ciao_calls", "ciao_errors", "cost_usd", "wall_s", "timed_out", "chat_ids",
    }
    assert record["answer"] == "I saw the insurance task."
    assert record["schema"] == "ciao-task-eval/1"
    assert record["status"] == "passed"
    assert record["checks"][0]["ok"] is True
    assert record["tokens"] == {
        "input": 100,
        "output": 20,
        "cache_read": 50,
        "cache_write": 10,
        "context_total": 160,
    }
    assert record["tool_calls"] == 2
    assert record["cost_usd"] == 0.5
    assert record["chat_ids"] == ["chat-1"]
    assert record["timed_out"] is False
    assert record["code_revision"] == "abc123def456-dirty"
    assert session.closed is True


def test_run_task_skips_missing_capability(tmp_path: Path, stable_provenance: None) -> None:
    calls: list[te.EvalTask] = []

    def factory(task: te.EvalTask) -> FakeSession:
        calls.append(task)
        return FakeSession(tmp_path)

    record = te.run_task(
        _insurance_task(requires=["missing_cap"]),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=factory,
        capabilities=frozenset(),
    )

    assert record["status"] == "skipped"
    assert "missing_cap" in record["skip_reason"]
    assert calls == []


def test_run_task_error_never_raises(tmp_path: Path, stable_provenance: None) -> None:
    def factory(task: te.EvalTask) -> FakeSession:
        raise RuntimeError("boom")

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=factory,
    )

    assert record["status"] == "error"
    assert record["error"].startswith("RuntimeError(")
    assert "boom" in record["error"]


def test_run_task_provider_error_with_failed_checks_is_error(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(
        tmp_path,
        provider_errors=1,
        provider_error="weekly usage limit reached",
    )

    record = te.run_task(
        _insurance_task(checks=[{"kind": "answer_contains", "any": ["zzz"]}]),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["status"] == "error"
    assert record["error"].startswith("provider error:")
    assert "weekly usage limit reached" in record["error"]
    assert record["provider_errors"] == 1


def test_run_task_provider_error_on_settle_timeout_with_passing_checks_is_error(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(
        tmp_path,
        provider_errors=1,
        provider_error="weekly usage limit reached",
        settled=False,
    )

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["status"] == "error"
    assert record["error"].startswith("provider error:")
    assert record["timed_out"] is True


def test_run_task_provider_error_with_passing_checks_stays_passed(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(
        tmp_path,
        provider_errors=1,
        provider_error="transient overload",
    )

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["status"] == "passed"
    assert record["error"] is None
    assert record["provider_errors"] == 1


def test_usage_sums_all_transcripts(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    turns_a = [
        {
            "response": "first",
            "usage": {
                "input_tokens": "10",
                "output_tokens": "5",
                "cached_read_tokens": "3",
                "cached_write_tokens": "2",
            },
            "tool_calls": [{"name": "x", "input_chars": 3}, {"name": "y", "error": "bad"}],
        }
    ]
    turns_b = [
        {"response": "second", "usage": {"input_tokens": "1", "output_tokens": "1"}, "tool_calls": []},
        {"response": "third", "usage": {"input_tokens": "4"}, "tool_calls": [{"name": "z"}]},
    ]
    for chat_id, turns in (("chat-a", turns_a), ("chat-b", turns_b)):
        folder = runtime / "transcripts" / chat_id
        folder.mkdir(parents=True)
        (folder / "claude.json").write_text(json.dumps({"turns": turns}), encoding="utf-8")
    (runtime / "mcp_tool_calls.jsonl").write_text(
        json.dumps({"tool": "tasks_list", "status": "ok"})
        + "\n"
        + json.dumps({"tool": "tasks_add", "status": "error"})
        + "\n",
        encoding="utf-8",
    )
    (runtime / "state.json").write_text(json.dumps({"bot_state": {"cost": 1.25}}), encoding="utf-8")

    usage = te.collect_usage(runtime)

    assert usage["tokens"] == {"input": 15, "output": 6, "cache_read": 3, "cache_write": 2}
    assert usage["tool_calls"] == 3
    assert usage["tool_errors"] == 1
    assert usage["ciao_calls"] == 2
    assert usage["ciao_errors"] == 1
    assert usage["cost_usd"] == 1.25
    assert usage["chat_ids"] == ["chat-a", "chat-b"]


def test_collect_usage_counts_provider_error_turns(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    folder = runtime / "transcripts" / "chat-a"
    folder.mkdir(parents=True)
    turns = [
        {"response": "weekly usage limit reached", "usage": {}, "is_error": True},
        {"response": "normal answer", "usage": {"input_tokens": "2"}, "tool_calls": []},
    ]
    (folder / "ollama.json").write_text(json.dumps({"turns": turns}), encoding="utf-8")

    usage = te.collect_usage(runtime)

    assert usage["provider_errors"] == 1
    assert usage["provider_error"].startswith("weekly usage limit")


def test_collect_usage_builds_trace_from_tool_events(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    chats = {
        "chat-a": [
            {
                "response": "one",
                "tool_events": [
                    {"id": "toolu_1", "name": "Bash", "input": {"summary": "ls memory-vault"}},
                    {"id": "toolu_2", "name": "Read", "input": {"summary": "x" * 250}, "error": True},
                ],
            }
        ],
        "chat-b": [
            {
                "response": "two",
                "tool_events": [
                    {"id": "toolu_3", "name": "Write", "input": {"summary": "note"}, "error": False},
                ],
            }
        ],
    }
    for chat_id, turns in chats.items():
        folder = runtime / "transcripts" / chat_id
        folder.mkdir(parents=True)
        (folder / "claude.json").write_text(json.dumps({"turns": turns}), encoding="utf-8", newline="")

    usage = te.collect_usage(runtime)

    assert usage["trace"] == [
        {"id": "toolu_1", "chat_id": "chat-a", "name": "Bash", "input": "ls memory-vault", "error": False},
        {"id": "toolu_2", "chat_id": "chat-a", "name": "Read", "input": "x" * 200, "error": True},
        {"id": "toolu_3", "chat_id": "chat-b", "name": "Write", "input": "note", "error": False},
    ]


def _row(
    *,
    task_id: str = "E2-recall-guest-count",
    status: str = "passed",
    context_total: int = 100,
    output: int = 10,
    wall_s: float = 10.0,
    cost_usd: float | None = 0.1,
    label: str = "baseline",
    timed_out: bool = False,
) -> dict[str, Any]:
    return {
        "schema": "ciao-task-eval/1",
        "label": label,
        "task_id": task_id,
        "provider": "claude",
        "model": "haiku",
        "code_revision": "rev-a",
        "status": status,
        "tokens": {"input": context_total, "output": output, "cache_read": 0, "cache_write": 0,
                   "context_total": context_total},
        "tool_errors": 1,
        "wall_s": wall_s,
        "cost_usd": cost_usd,
        "timed_out": timed_out,
    }


def test_summarize_and_compare() -> None:
    baseline = [_row(context_total=100, wall_s=10.0), _row(status="failed", context_total=200, wall_s=20.0)]
    candidate = [_row(label="candidate", context_total=150, wall_s=15.0, cost_usd=0.2)]

    summary = te.summarize(baseline)
    assert len(summary) == 1
    group = summary[0]
    assert group["n"] == 2
    assert group["pass_rate"] == 0.5
    assert group["median_context_total"] == 150
    assert group["median_wall_s"] == 15.0
    assert group["tool_errors"] == 2

    comparison = te.compare(baseline, candidate)
    assert len(comparison) == 1
    item = comparison[0]
    assert item["task_id"] == "E2-recall-guest-count"
    assert item["delta"]["pass_rate"] == pytest.approx(0.5)
    assert item["delta"]["context_total_pct"] == pytest.approx(0.0)
    assert item["delta"]["wall_s_pct"] == pytest.approx(0.0)

    table = te.render_summary(summary)
    assert "| E2-recall-guest-count" in table
    assert "E2-recall-guest-count" in te.render_comparison(comparison)


def test_timeout_after_completed_turn_cannot_report_partial_usage(tmp_path: Path, stable_provenance: None):
    class Timeout(FakeSession):
        def send_prompt(self, chat_id: str, prompt: str) -> None:
            self.settled = False

        def usage(self):
            return {**super().usage(), "usage_metrics": {"total": 180, "context": 160, "read": 50}}

    check = {"kind": "answer_contains", "any": ["insurance"]}
    task = _insurance_task(checks=[check], entry={"kind": "prompt", "follow_ups": [
        {"prompt": "What next?", "checks": [check]},
    ]})
    session = Timeout(tmp_path)
    row = te.run_task(task, provider="claude", model="haiku", label="test", repeat=1,
                      session_factory=lambda _: session)
    assert row["timed_out"] and row["usage_metrics"] is None
    summary = te.summarize([row])[0]
    assert summary["pass_rate"] == 0
    assert summary["cache_runs"] == summary["token_runs"] == 0


def test_efficiency_reconciles_cache_and_counts_partial_recall() -> None:
    def measured(status, total, inputs, reads, hits):
        sample = te._usage_sample({"input_tokens": inputs, "output_tokens": "10",
                                   "cached_read_tokens": reads, "total_tokens": total})
        return {**_row(status=status), "category": "recall", "usage_metrics": te._usage_metrics([sample]),
                "checks": [{"kind": "answer_contains", "ok": ok} for ok in hits]
                          + [{"kind": "answer_excludes", "ok": True}]}

    first = measured("passed", 110, 20, 80, [True, True])
    second = measured("failed", 310, 300, 60, [True, False])
    summary = te.summarize([first, second, _row(status="error")])
    group = summary[0]
    assert group["median_total_tokens"] == 210
    assert group["tokens_per_pass"] == 420
    assert group["cache_read_pct"] == 35
    assert group["recall_pct"] == 75
    assert "3/4" in te.render_summary(summary)
    result = te.compare([first], [second])
    assert result[0]["delta"]["recall_pct_points"] == -50
    assert result[0]["delta"]["cache_read_pct_points"] == -60
    assert result[0]["candidate"]["tokens_per_pass"] is None
    assert "Delta recall pp" in te.render_comparison(result)


def test_missing_cache_is_distinct_from_zero_and_never_inferred_from_old_rows() -> None:
    raw = {"input_tokens": 15, "output_tokens": 5, "total_tokens": 20}
    zero = te._usage_sample(dict(raw, cached_read_tokens=0))
    missing = te._usage_sample(raw)
    assert zero["context"] == 15 and missing["context"] is None
    assert te._usage_sample(dict(raw, cached_read_tokens=22))["context"] is None
    assert te._usage_sample(dict(raw, cached_read_tokens=2, total_tokens=23))["context"] is None
    assert te._usage_metrics([zero, missing])["context"] is None
    assert te._usage_metrics([zero, te._usage_sample(None)])["total"] is None
    group = te.summarize([{**_row(), "usage_metrics": te._usage_metrics([zero])}, _row()])[0]
    assert group["cache_runs"] == 1 and group["cache_read_pct"] == 0
    assert group["tokens_per_pass"] is None and group["recall_pct"] is None
    assert te.summarize([_row()])[0]["cache_read_pct"] is None


def test_summarize_excludes_errors_from_pass_rate() -> None:
    rows = [
        _row(status="passed"),
        _row(status="error"),
    ]

    group = te.summarize(rows)[0]

    assert group["pass_rate"] == 1.0
    assert group["errors"] == 1


def test_summarize_excludes_error_rows_from_medians() -> None:
    blocked = _row(status="error", context_total=0, output=0, wall_s=0.5, cost_usd=0.0)
    rows = [
        _row(status="passed", context_total=100, output=10, wall_s=10.0, cost_usd=0.1),
        _row(status="failed", context_total=300, output=30, wall_s=30.0, cost_usd=0.3),
        blocked,
    ]

    group = te.summarize(rows)[0]

    assert group["median_context_total"] == 200
    assert group["median_output"] == 20
    assert group["median_wall_s"] == 20.0
    assert group["median_cost_usd"] == pytest.approx(0.2)


def _claude_session_folder(home: Path, agent_root: Path) -> Path:
    folder = agent_paths.claude_projects_dir(agent_root)
    folder = home / ".claude" / "projects" / folder.name
    folder.mkdir(parents=True)
    (folder / "x.jsonl").write_text("{}\n", encoding="utf-8")
    return folder


def _isolated_engine_at(workdir: Path, *, keep_workdir: bool) -> te.IsolatedEngine:
    workdir.mkdir(parents=True)
    engine = te.IsolatedEngine(workdir, keep_workdir=keep_workdir)
    engine.agent_root.mkdir(parents=True)
    return engine


def test_close_removes_claude_project_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=False)
    folder = _claude_session_folder(home, engine.agent_root)

    engine.close()

    assert not folder.exists()
    assert not engine.workdir.exists()


def test_close_keeps_claude_project_folder_with_keep_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=True)
    folder = _claude_session_folder(home, engine.agent_root)

    engine.close()

    assert folder.is_dir()
    assert engine.workdir.is_dir()


def test_claude_project_cleanup_refuses_non_eval_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    real_root = tmp_path / "my-real-project" / "personal"
    real_root.mkdir(parents=True)
    folder = _claude_session_folder(home, real_root)

    assert te._claude_project_dirs(real_root) == []
    assert folder.is_dir()


def test_claude_project_dirs_includes_resolved_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    real = tmp_path / "ciao-task-eval-real"
    (real / "ws" / "personal").mkdir(parents=True)
    link = tmp_path / "ciao-task-eval-link"
    link.symlink_to(real, target_is_directory=True)
    unresolved_root = link / "ws" / "personal"
    _claude_session_folder(home, unresolved_root)
    _claude_session_folder(home, unresolved_root.resolve())

    found = te._claude_project_dirs(unresolved_root)

    assert len(found) == 2


def test_read_jsonl_loads_every_row(tmp_path: Path) -> None:
    first = tmp_path / "a.jsonl"
    second = tmp_path / "b.jsonl"
    first.write_text(json.dumps(_row()) + "\n", encoding="utf-8")
    second.write_text(json.dumps(_row(label="candidate")) + "\n\n", encoding="utf-8")

    rows = te.read_jsonl([first, second])

    assert [row["label"] for row in rows] == ["baseline", "candidate"]


# --- Task 6: CLI wiring -------------------------------------------------------------


def test_cli_eval_tasks_list(capsys: pytest.CaptureFixture[str]) -> None:
    assert evals_main.main(["list", "--json"]) == 0

    out = json.loads(capsys.readouterr().out)
    ids = {item["id"] for item in out}
    assert {"E1-task-capture", "E2-recall-guest-count", "E2-recall-abstain", "E3-schedule-create"} <= ids


# --- Fix round: agent root, answer tail, CLI mismatch preflight, pinned workspace --


def test_engine_agent_root_is_the_personal_workspace(tmp_path: Path) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)

    assert engine.agent_root == tmp_path / "T" / "ws" / "personal"


@pytest.mark.parametrize("task_id", ["H1-multi-source-synthesis", "H4-guest-diet-join", "H5-catering-total"])
def test_project_note_tasks_accept_only_the_project_log_as_a_new_file(tmp_path: Path, task_id: str) -> None:
    project = tmp_path / "memory-vault" / "projects" / "active" / "summer-party"
    project.mkdir(parents=True)
    spec = next(spec for spec in _task(task_id).checks if spec["kind"] == "new_files")
    ctx = _ctx(tmp_path, snapshot=_snapshot())

    (project / "log.md").write_text("## 2026-12-24: Catering decided", encoding="utf-8")
    assert te.CHECKS["new_files"](ctx, spec).ok

    (project / "catering.md").write_text("a second note", encoding="utf-8")
    result = te.CHECKS["new_files"](ctx, spec)
    assert not result.ok
    assert "catering.md" in result.detail


@pytest.mark.parametrize("allow", [[], "log.md", [1]])
def test_new_files_allow_must_be_a_list_of_paths(allow: Any) -> None:
    with pytest.raises(te.TaskCatalogError, match="new_files allow"):
        te._validate_check("X", {"kind": "new_files", "glob": "**/*.md", "max": 0, "allow": allow})


def test_catalog_new_file_globs_are_agent_root_relative() -> None:
    for task in te.load_tasks():
        for spec in task.checks:
            if spec["kind"] == "new_files":
                if task.id in {"M7-daily-journal-update", "M8-status-summary-update", "H12-recurring-report-refresh"}:
                    assert spec["glob"] == "**/*.md"
                else:
                    assert spec["glob"].startswith("memory-vault/"), (task.id, spec["glob"])


def test_snapshot_excludes_host_project_scaffold(tmp_path: Path) -> None:
    agent_root = tmp_path / "personal"
    scaffold = agent_root / "memory-vault" / "projects" / "active" / "task-eval-host"
    scaffold.mkdir(parents=True)
    (scaffold / "task-eval-host.md").write_text("scaffold", encoding="utf-8")

    def api(method: str, path: str, body: Any = None) -> Any:
        return {"tasks": []} if path.startswith("/api/tasks?") else []

    snap = te.take_snapshot(agent_root, api, keep=())
    ctx = _ctx(agent_root, snapshot=snap)
    projects_glob = {"kind": "new_files", "glob": "memory-vault/projects/**", "max": 0}
    assert te.CHECKS["new_files"](ctx, projects_glob).ok

    (agent_root / "memory-vault" / "projects" / "active" / "x.md").write_text("new", encoding="utf-8")
    result = te.CHECKS["new_files"](_ctx(agent_root, snapshot=snap), projects_glob)
    assert not result.ok
    assert "x.md" in result.detail
    assert "task-eval-host" not in result.detail


def test_run_task_records_answer_tail(tmp_path: Path, stable_provenance: None) -> None:
    long_answer = "a" * 2500 + "THE-END"
    session = FakeSession(tmp_path, answer=long_answer)

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["answer"] == long_answer[-2000:]
    assert len(record["answer"]) == 2000
    assert record["answer"].endswith("THE-END")


def _completed(stdout: str, returncode: int = 0) -> Any:
    import subprocess

    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr="")


def test_cli_package_mismatch_is_none_for_the_same_package(monkeypatch: pytest.MonkeyPatch) -> None:
    harness_init = Path(te.__file__).resolve().parents[1] / "ciao" / "__init__.py"
    calls: list[list[str]] = []

    def fake_run(argv: list[str], **kwargs: Any) -> Any:
        calls.append(argv)
        return _completed(f"{harness_init}\n")

    monkeypatch.setattr(te.subprocess, "run", fake_run)

    assert te.cli_package_mismatch() is None
    assert calls[0][1:3] == ["-I", "-c"]


def test_cli_package_mismatch_names_both_packages(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        te.subprocess, "run",
        lambda argv, **kwargs: _completed("/Users/someone/repos/ciaobot/ciao/__init__.py\n"),
    )

    message = te.cli_package_mismatch()

    assert message is not None
    # The message names the resolved package directory.
    assert str(Path("/Users/someone/repos/ciaobot/ciao/__init__.py").resolve().parent) in message
    assert str(Path(te.__file__).resolve().parents[1] / "ciao") in message
    assert "uv venv .venv-eval" in message
    assert ".venv-eval/bin/python -m evals run" in message
    assert "ciao eval tasks" not in message
    import importlib.util

    assert importlib.util.find_spec("evals.__main__") is not None


def test_cli_package_mismatch_reports_failed_isolated_import(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(te.subprocess, "run", lambda argv, **kwargs: _completed("", returncode=1))

    message = te.cli_package_mismatch()

    assert message is not None
    assert "could not import" in message


def test_eval_tasks_run_refuses_before_running_on_mismatch(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def refuse_run(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        raise AssertionError("run_suite must not start on a mismatch")

    monkeypatch.setattr(te, "cli_package_mismatch", lambda: "MISMATCH: fix the install")
    monkeypatch.setattr(te, "run_suite", refuse_run)

    assert evals_main.main(["run", "--model", "haiku"]) == 2
    assert "MISMATCH: fix the install" in capsys.readouterr().err


def _registry_entry(ws: Path, name: str) -> dict[str, Any]:
    raw = (ws / ".runtime" / "workspaces.json").read_text(encoding="utf-8")
    entries: Any = json.loads(raw)
    return next(entry for entry in entries if entry["name"] == name)


def test_prepare_workspace_pins_requested_provider_and_model(tmp_path: Path) -> None:
    from ciao.config import CiaoConfig, _parse_workspaces_json

    ws = te.prepare_workspace(tmp_path / "T", "claude", "haiku", _insurance_task())

    assert ws == tmp_path / "T" / "ws"
    assert (ws / "personal" / "memory-vault" / "People" / "tomas-berg.md").is_file()
    entry = _registry_entry(ws, "personal")
    assert entry["default_provider"] == "claude"
    assert entry["provider_overrides"] == {"claude": {"model": "haiku"}}

    registry = ws / ".runtime" / "workspaces.json"
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=ws,
        state_path=ws / ".runtime" / "state.json",
        media_root=ws / ".runtime" / "media",
        workspaces=_parse_workspaces_json(registry.read_text(encoding="utf-8")),
    )
    assert config.default_provider_for_workspace("personal") == "claude"
    assert config.default_model_for_workspace("personal", "claude") == "haiku"


# --- Hard tier: H1 synthesis, H2 code bug fix, H3 doc revision ---------------------

H1_ID = "H1-multi-source-synthesis"
H2_ID = "H2-code-bugfix"
H3_ID = "H3-doc-revision"
HARD_IDS = (H1_ID, H2_ID, H3_ID)


def _task(task_id: str) -> te.EvalTask:
    return next(task for task in te.load_tasks() if task.id == task_id)


def _overlay(task_id: str) -> Path:
    return te.TASKS_ROOT / task_id / "overlay"


def test_hard_tasks_load() -> None:
    tasks = {task.id: task for task in te.load_tasks()}

    for task_id in HARD_IDS:
        assert task_id in tasks, task_id
        assert tasks[task_id].tier == "hard", task_id


def test_h1_inbox_plants_facts() -> None:
    inbox = _overlay(H1_ID) / "memory-vault" / "Documents" / "inbox"
    texts = {path.name: path.read_text(encoding="utf-8") for path in sorted(inbox.glob("*.md"))}
    assert set(texts) == {"slack-thread.md", "call-transcript.md", "caterer-email.md"}

    joined = "\n".join(texts.values())
    assert "Forno Rosso" in joined
    assert "38" in joined
    assert "30%" in joined
    assert "2027-03-12" in joined or "12 March 2027" in joined
    assert [name for name, text in texts.items() if "45" in text] == ["slack-thread.md"]


def test_h2_seeded_bug_fails_and_fix_passes(tmp_path: Path) -> None:
    project = tmp_path / "code" / "invoice_tool"
    shutil.copytree(_overlay(H2_ID) / "code" / "invoice_tool", project)
    run = [sys.executable, "-m", "unittest", "-q", "test_invoice"]

    broken = subprocess.run(run, cwd=project, capture_output=True, text=True, check=False)
    assert broken.returncode != 0, broken.stderr

    source = project / "invoice.py"
    head, marker, _ = source.read_text(encoding="utf-8").partition("def total(")
    assert marker, "invoice.py must define total()"
    fixed = (
        "def total(lines: list[tuple[float, int]], discount_pct: float = 0.0, vat_pct: float = 8.1) -> float:\n"
        "    subtotal = sum(price * qty for price, qty in lines)\n"
        "    return round(subtotal * (1 - discount_pct / 100) * (1 + vat_pct / 100), 2)\n"
    )
    source.write_text(head + fixed, encoding="utf-8")

    fixed_run = subprocess.run(run, cwd=project, capture_output=True, text=True, check=False)
    assert fixed_run.returncode == 0, fixed_run.stderr


def test_h3_fixture_starts_failing(tmp_path: Path) -> None:
    root = tmp_path / "personal"
    shutil.copytree(te.TASKS_ROOT / te.FIXTURE_DIRNAME, root / "memory-vault")
    shutil.copytree(_overlay(H3_ID), root, dirs_exist_ok=True)
    ctx = _ctx(root)

    for spec in _task(H3_ID).checks:
        kind = str(spec["kind"])
        result = te.CHECKS[kind](ctx, spec)
        preserves_untouched_text = "Wash your dishes" in spec.get("all", [])
        if kind in ("file_contains", "file_excludes") and not preserves_untouched_text:
            assert not result.ok, f"{kind} should fail on the untouched overlay: {result.detail}"
        if kind == "links_resolve":
            assert result.ok, result.detail


def test_h3_correct_revision_passes_file_checks(tmp_path: Path) -> None:
    root = tmp_path / "personal"
    shutil.copytree(te.TASKS_ROOT / te.FIXTURE_DIRNAME, root / "memory-vault")
    shutil.copytree(_overlay(H3_ID), root, dirs_exist_ok=True)
    note = root / "memory-vault" / "Documents" / "house-rules.md"
    text = note.read_text(encoding="utf-8")
    text = text.replace("start at 23:00", "start at 22:00").replace("recieve", "receive")
    text = text.replace("Smoking on the balcony is allowed after 20:00.\n", "")
    text += "\n## Guests\n\nGuests may stay at most 3 nights.\n"
    note.write_text(text, encoding="utf-8", newline="")
    ctx = _ctx(root)

    for spec in _task(H3_ID).checks:
        kind = str(spec["kind"])
        if kind in ("new_files", "unchanged"):
            continue  # need a pre-prompt snapshot
        result = te.CHECKS[kind](ctx, spec)
        assert result.ok, f"{kind} should pass on a correct revision: {result.detail}"
# --- Medium tier catalog ------------------------------------------------------------

MEDIUM_TASK_IDS = (
    "M2-project-exists",
    "M2-project-missing",
    "M3-delegated-task",
)


def test_medium_tasks_load() -> None:
    by_id = {task.id: task for task in te.load_tasks()}

    assert set(MEDIUM_TASK_IDS) <= set(by_id)
    for task_id in MEDIUM_TASK_IDS:
        assert by_id[task_id].tier == "medium", task_id


def test_medium_fixture_facts_consistent() -> None:
    assert "Bologna" in (FIXTURE / "People" / "lena-moretti.md").read_text(encoding="utf-8")
    assert "November" in (FIXTURE / "Documents" / "insurance-overview.md").read_text(encoding="utf-8")


# --- Fix round 2: env isolation, process groups, tolerant usage, symlinks, fences ---


def test_harness_subprocesses_pass_base_env(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[list[str], dict[str, Any]]] = []

    def fake_run(argv: list[str], **kwargs: Any) -> Any:
        calls.append((argv, kwargs))
        if argv[0] == "git":
            return _completed("abc123\n" if "rev-parse" in argv else "")
        if "--version" in argv:
            return _completed("claude 1.2\n")
        return _completed(f"{Path(te.__file__).resolve().parent / '__init__.py'}\n")

    monkeypatch.setattr(te.subprocess, "run", fake_run)

    te.provider_version("claude")
    te.code_revision()
    te.cli_package_mismatch()

    assert len(calls) == 4
    assert all(kwargs.get("env") is te._BASE_ENV for _, kwargs in calls)


def test_command_check_runs_with_stripped_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        te,
        "_BASE_ENV",
        {"PATH": "/usr/bin", "HOME": "/home/x", "CIAO_WORKSPACE": "/live",
         "PWA_AUTH_TOKEN": "secret", "GWS_PROFILE": "work"},
    )
    seen: dict[str, Any] = {}

    def fake_run(argv: list[str], **kwargs: Any) -> Any:
        seen.update(kwargs)
        return _completed("")

    monkeypatch.setattr(te.subprocess, "run", fake_run)

    result = te.CHECKS["command"](_ctx(tmp_path), {"kind": "command", "argv": ["{python}", "-c", "pass"]})

    assert result.ok
    assert seen["env"] == {"PATH": "/usr/bin", "HOME": "/home/x"}


def test_resolve_in_root_refuses_symlink_escape(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("TOKEN", encoding="utf-8")
    (root / "real.md").write_text("inside", encoding="utf-8")
    try:
        (root / "escape.md").symlink_to(outside / "secret.md")
        (root / "alias.md").symlink_to(root / "real.md")
    except OSError:
        pytest.skip("symlink creation unavailable on this platform")

    assert te._resolve_in_root(root, "alias.md").read_text(encoding="utf-8") == "inside"
    with pytest.raises(ValueError):
        te._resolve_in_root(root, "escape.md")
    result = te.CHECKS["file_contains"](
        _ctx(root), {"kind": "file_contains", "path": "escape.md", "all": ["token"]}
    )
    assert not result.ok


def test_close_kills_the_whole_engine_process_group(tmp_path: Path) -> None:
    pid_file = tmp_path / "child.pid"
    script = (
        "import subprocess, sys, time, pathlib\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'])\n"
        f"pathlib.Path({str(pid_file)!r}).write_text(str(child.pid))\n"
        "time.sleep(600)\n"
    )
    leader = subprocess.Popen([sys.executable, "-c", script], start_new_session=True)
    deadline = time.monotonic() + 15
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    child_pid = int(pid_file.read_text(encoding="utf-8"))
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    engine._proc = leader

    engine.close()

    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    pytest.fail("grandchild process survived engine close")


def test_collect_usage_tolerates_truncated_telemetry_line(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    (runtime / "mcp_tool_calls.jsonl").write_text(
        json.dumps({"status": "ok"}) + "\n"
        + json.dumps({"status": "error"}) + "\n"
        + '{"status": "ok", "tool": "tas',
        encoding="utf-8",
    )

    usage = te.collect_usage(runtime)

    assert usage["ciao_calls"] == 2
    assert usage["ciao_errors"] == 1


def test_collect_usage_tolerates_truncated_state(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    (runtime / "state.json").write_text('{"bot_state": {"cost": ', encoding="utf-8")

    usage = te.collect_usage(runtime)

    assert usage["cost_usd"] is None


def test_resolve_in_root_allows_symlink_inside_root(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (root / "real.md").write_text("inside", encoding="utf-8")
    try:
        (root / "alias.md").symlink_to(root / "real.md")
    except OSError:
        pytest.skip("symlink creation unavailable on this platform")

    assert te._resolve_in_root(root, "alias.md").read_text(encoding="utf-8") == "inside"


def test_frontmatter_closing_fence_must_be_its_own_line(tmp_path: Path) -> None:
    (tmp_path / "note.md").write_text(
        "---\ntype: person\nupdated: 2026-10-01\n----\nBody\n", encoding="utf-8"
    )

    result = te.CHECKS["frontmatter_valid"](
        _ctx(tmp_path), {"kind": "frontmatter_valid", "path": "note.md"}
    )

    assert not result.ok
    assert "unterminated" in result.detail


def test_close_kills_a_sigterm_ignoring_straggler_without_waitid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # os.waitid exists on macOS only from CPython 3.13; the floor is 3.12 (#2435).
    # The grandchild ignores SIGTERM, so only the group SIGKILL after the reap clears it.
    monkeypatch.delattr(os, "waitid", raising=False)
    pid_file = tmp_path / "child.pid"
    child_code = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"
    script = (
        "import subprocess, sys, time, pathlib\n"
        f"child = subprocess.Popen([sys.executable, '-c', {child_code!r}])\n"
        "time.sleep(0.5)\n"
        f"pathlib.Path({str(pid_file)!r}).write_text(str(child.pid))\n"
        "time.sleep(600)\n"
    )
    leader = subprocess.Popen([sys.executable, "-c", script], start_new_session=True)
    deadline = time.monotonic() + 15
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    child_pid = int(pid_file.read_text(encoding="utf-8"))
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    engine._proc = leader

    engine.close()

    assert leader.returncode is not None
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    pytest.fail("SIGTERM-ignoring grandchild survived engine close")


# --- Issue #2439: per-provider permission mode, camelCase OpenCode usage ------------


def _app_settings(ws: Path) -> dict[str, Any]:
    raw = (ws / ".runtime" / "app_settings.json").read_text(encoding="utf-8")
    settings: dict[str, Any] = json.loads(raw)
    return settings


def test_prepare_workspace_defaults_mode_per_provider(tmp_path: Path) -> None:
    opencode_ws = te.prepare_workspace(tmp_path / "oc", "opencode", "some-model", _insurance_task())
    claude_ws = te.prepare_workspace(tmp_path / "cl", "claude", "haiku", _insurance_task())

    assert _app_settings(opencode_ws)["provider_default_modes"] == {"opencode": "bypass"}
    assert _app_settings(claude_ws)["provider_default_modes"] == {"claude": "auto"}


def test_prepare_workspace_explicit_mode_overrides_default(tmp_path: Path) -> None:
    ws = te.prepare_workspace(
        tmp_path / "T", "opencode", "some-model", _insurance_task(), mode="auto"
    )

    assert _app_settings(ws)["provider_default_modes"] == {"opencode": "auto"}


def test_prepare_workspace_rejects_unknown_mode_before_building(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="plan"):
        te.prepare_workspace(tmp_path / "T", "claude", "haiku", _insurance_task(), mode="plan")

    assert not (tmp_path / "T" / "ws").exists()


def test_pin_default_mode_merges_into_existing_settings(tmp_path: Path) -> None:
    settings = tmp_path / "app_settings.json"
    settings.write_text(
        json.dumps({"keyboard_send_mode": "steer", "provider_default_modes": {"claude": "manual"}}),
        encoding="utf-8",
    )

    te._pin_default_mode(settings, "opencode", "bypass")

    merged = json.loads(settings.read_text(encoding="utf-8"))
    assert merged == {
        "keyboard_send_mode": "steer",
        "provider_default_modes": {"claude": "manual", "opencode": "bypass"},
    }


def test_run_task_records_resolved_mode_per_provider(tmp_path: Path, stable_provenance: None) -> None:
    session = FakeSession(tmp_path)

    record = te.run_task(
        _insurance_task(),
        provider="opencode",
        model="some-model",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["mode"] == "bypass"
    assert record["status"] == "passed"


def test_run_task_records_mode_on_skipped_record(tmp_path: Path, stable_provenance: None) -> None:
    record = te.run_task(
        _insurance_task(requires=["missing_cap"]),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: FakeSession(tmp_path),
        capabilities=frozenset(),
    )

    assert record["status"] == "skipped"
    assert record["mode"] == "auto"


def test_run_task_unknown_mode_is_error_record_without_booting(
    tmp_path: Path, stable_provenance: None
) -> None:
    calls: list[te.EvalTask] = []

    def factory(task: te.EvalTask) -> FakeSession:
        calls.append(task)
        return FakeSession(tmp_path)

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=factory,
        mode="plan",
    )

    assert record["status"] == "error"
    assert record["mode"] == "plan"
    assert "plan" in record["error"]
    assert calls == []


def test_summarize_separates_two_modes() -> None:
    rows = [
        {**_row(context_total=100), "mode": "auto"},
        {**_row(context_total=300), "mode": "bypass"},
    ]

    summary = te.summarize(rows)

    assert [item["mode"] for item in summary] == ["auto", "bypass"]
    assert all(item["n"] == 1 for item in summary)
    table = te.render_summary(summary)
    assert "| Mode |" in table.splitlines()[0]
    assert "| bypass |" in table


def test_comparison_shows_each_side_mode() -> None:
    baseline = [{**_row(), "mode": "auto"}]
    candidate = [{**_row(label="candidate"), "mode": "bypass"}]

    table = te.render_comparison(te.compare(baseline, candidate))

    assert "Baseline mode" in table.splitlines()[0]
    assert "| E2-recall-guest-count | auto | bypass |" in table


def test_compare_pools_every_run_of_a_task_across_rounds() -> None:
    # Three --repeats 3 rounds appended into one file: repeat numbers recur and the
    # rounds ran at different code revisions. compare must use all nine runs.
    def run(status: str, revision: str, repeat: int, context_total: int) -> dict[str, Any]:
        return {**_row(label="candidate", status=status, context_total=context_total),
                "code_revision": revision, "repeat": repeat, "mode": "auto"}

    candidate = [
        run("failed", "rev-b", 1, 100), run("failed", "rev-b", 2, 100), run("passed", "rev-b", 3, 100),
        run("passed", "rev-a", 1, 300), run("passed", "rev-a", 2, 300), run("passed", "rev-a", 3, 300),
        run("passed", "rev-a", 1, 300), run("passed", "rev-a", 2, 300), run("passed", "rev-a", 3, 300),
    ]
    baseline = [{**_row(status="passed" if i else "failed"), "repeat": i % 3 + 1, "mode": "auto"} for i in range(9)]

    item = te.compare(baseline, candidate)[0]

    cand = item["candidate"]
    assert cand["n"] == 9
    assert cand["passed"] == 7
    assert cand["pass_rate"] == pytest.approx(7 / 9)
    assert cand["median_context_total"] == 300
    assert cand["mode"] == "auto"
    assert cand["code_revision"] == "rev-a,rev-b"
    assert item["baseline"]["pass_rate"] == pytest.approx(8 / 9)
    assert item["delta"]["pass_rate"] == pytest.approx(-1 / 9)

    table = te.render_comparison([item])
    header = table.splitlines()[0]
    assert "Baseline n" in header and "Candidate n" in header
    assert "| 0.89 (8/9) | 0.78 (7/9) |" in table
    assert "| 9 | 9 |" in table


def test_compare_reports_mixed_modes_on_one_side() -> None:
    candidate = [{**_row(label="candidate"), "mode": "auto"}, {**_row(label="candidate"), "mode": "bypass"}]

    item = te.compare([_row()], candidate)[0]

    assert item["candidate"]["n"] == 2
    assert item["candidate"]["mode"] == "auto,bypass"
    assert item["baseline"]["mode"] == "-"


def _write_jsonl(path: Path, rows: Sequence[Mapping[str, Any]]) -> Path:
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def test_compare_refuses_a_side_that_mixes_models() -> None:
    candidate = [_row(label="candidate"), {**_row(label="candidate"), "model": "sonnet"}]

    with pytest.raises(te.MixedRunsError) as excinfo:
        te.compare([_row()], candidate)

    message = str(excinfo.value)
    assert "candidate" in message
    assert "E2-recall-guest-count" in message
    assert "haiku,sonnet" in message
    assert "--allow-mixed" in message


def test_compare_refuses_a_side_that_mixes_providers() -> None:
    baseline = [_row(), {**_row(), "provider": "opencode"}]

    with pytest.raises(te.MixedRunsError, match="claude,opencode"):
        te.compare(baseline, [_row(label="candidate")])


def test_compare_does_not_refuse_mixed_revisions() -> None:
    candidate = [_row(label="candidate"), {**_row(label="candidate"), "code_revision": "rev-b"}]

    item = te.compare([_row()], candidate)[0]

    assert item["candidate"]["code_revision"] == "rev-a,rev-b"
    assert te.mixed_runs([item]) == []


def test_compare_cli_refuses_mixed_models(tmp_path: Path) -> None:
    base = _write_jsonl(tmp_path / "base.jsonl", [_row()])
    cand = _write_jsonl(tmp_path / "cand.jsonl", [_row(label="candidate"), {**_row(label="candidate"), "model": "sonnet"}])

    with pytest.raises(SystemExit) as excinfo:
        evals_main.main(["compare", "--baseline", str(base), "--candidate", str(cand)])

    assert "E2-recall-guest-count" in str(excinfo.value.code)
    assert "haiku,sonnet" in str(excinfo.value.code)


def test_compare_cli_allow_mixed_warns_and_shows_provider_model(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = _write_jsonl(tmp_path / "base.jsonl", [_row()])
    cand = _write_jsonl(tmp_path / "cand.jsonl", [_row(label="candidate"), {**_row(label="candidate"), "model": "sonnet"}])

    code = evals_main.main(
        ["compare", "--baseline", str(base), "--candidate", str(cand), "--allow-mixed"]
    )

    assert code == 0
    out, err = capsys.readouterr()
    assert "warning" in err.lower()
    assert "E2-recall-guest-count" in err and "haiku,sonnet" in err
    header = out.splitlines()[0]
    assert "Baseline model" in header and "Candidate model" in header
    assert "Baseline provider" in header and "Candidate provider" in header
    assert "| haiku | haiku,sonnet |" in out


def test_comparison_table_hides_provider_model_and_revision_when_uniform() -> None:
    table = te.render_comparison(te.compare([_row()], [_row(label="candidate")]))

    header = table.splitlines()[0]
    assert "provider" not in header.lower()
    assert "model |" not in header.lower()
    assert "revision" not in header.lower()


def test_compare_identifies_two_different_models() -> None:
    comparison = te.compare([_row()], [{**_row(), "model": "sonnet"}])
    assert "| haiku | sonnet |" in te.render_comparison(comparison)


def test_comparison_table_shows_revision_when_a_side_mixes_revisions() -> None:
    candidate = [_row(label="candidate"), {**_row(label="candidate"), "code_revision": "rev-b"}]

    table = te.render_comparison(te.compare([_row()], candidate))

    assert "Baseline revision" in table.splitlines()[0]
    assert "| rev-a | rev-a,rev-b |" in table


def test_compare_reports_missing_identity_like_summarize() -> None:
    row = _row()
    del row["code_revision"]

    item = te.compare([row], [_row(label="candidate")])[0]

    assert item["baseline"]["code_revision"] == te.summarize([row])[0]["code_revision"] == "None"


def test_usage_reads_acp_cached_token_keys(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    folder = runtime / "transcripts" / "chat-oc"
    folder.mkdir(parents=True)
    turns = [
        {
            "response": "first",
            "usage": {
                "input_tokens": "45564",
                "output_tokens": "120",
                "cached_read_tokens": "9000",
                "cached_write_tokens": "40",
            },
            "tool_calls": [],
        },
        {"response": "second", "usage": {"input_tokens": 7, "output_tokens": "3"}, "tool_calls": []},
    ]
    (folder / "opencode.json").write_text(json.dumps({"turns": turns}), encoding="utf-8")

    usage = te.collect_usage(runtime)

    assert usage["tokens"] == {"input": 45571, "output": 123, "cache_read": 9000, "cache_write": 40}


@pytest.mark.parametrize("model", [
    "haiku", "SONNET[1m]", "opus", "fable", "opusplan", "claude-sonnet-4-5",
    "anthropic/claude-opus-4", "openrouter/anthropic/claude-haiku-4.5",
    "amazon-bedrock/us.anthropic.claude-sonnet-4-5-v1:0",
    "databricks/databricks-claude-haiku-4-5", "gitlab/duo-chat-haiku-4-5",
    "sap-ai-core/anthropic--claude-4.5-haiku", "digitalocean/anthropic-claude-haiku-4.5",
])
def test_eval_rejects_anthropic_on_opencode_before_preflight(
    model: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path,
) -> None:
    monkeypatch.setattr(te, "cli_package_mismatch", lambda: pytest.fail("reached preflight"))
    out = tmp_path / "results"
    assert evals_main.main(["run", "--provider", "opencode", "--model", model, "--out", str(out)]) == 2
    assert "--provider claude" in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize(("provider", "model"), [
    ("claude", "haiku"), ("claude", "claude-sonnet-4-5"),
    ("opencode", "openrouter/google/gemini-2.5-flash"), ("opencode", "local/sonnet-inspired"),
    ("opencode", "databricks/databricks-gpt-oss-120b"), ("opencode", "gitlab/duo-chat-gpt-5"),
    ("opencode", "nano-gpt/Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled"),
    ("opencode", "openai/gpt-6.1-terra"),
    ("codex", "gpt-6.1-terra"),
    ("opencode", "ollama-cloud/deepseek-v4.1-flash:1214"),
    ("agy", "gemini-helium-xhigh"),
])
def test_eval_passes_permitted_pair_through_unchanged(
    provider: str, model: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: dict[str, Any] = {}
    monkeypatch.setattr(te, "cli_package_mismatch", lambda: None)
    monkeypatch.setattr(te, "available_capabilities", frozenset)

    def run(tasks: Any, **kwargs: Any) -> list[Any]:
        seen.update(kwargs["session_factory"].keywords)
        return []

    monkeypatch.setattr(te, "run_suite", run)
    assert evals_main.main(["run", "--provider", provider, "--model", model]) == 0
    assert (seen["provider"], seen["model"]) == (provider, model)


def test_historical_anthropic_opencode_report_remains_readable(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    model = "openrouter/anthropic/claude-haiku-4.5"
    report = str(_write_jsonl(tmp_path / "old.jsonl", [{**_row(), "provider": "opencode", "model": model}]))
    assert evals_main.main(["report", report, "--json"]) == 0
    row, = json.loads(capsys.readouterr().out)
    assert (row["provider"], row["model"]) == ("opencode", model)
    assert evals_main.main(["compare", "--baseline", report, "--candidate", report]) == 0


def test_cli_eval_tasks_run_passes_mode_through(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    seen: dict[str, Any] = {}

    def fake_run_suite(tasks: Any, **kwargs: Any) -> list[dict[str, Any]]:
        seen.update(kwargs)
        return []

    monkeypatch.setattr(te, "cli_package_mismatch", lambda: None)
    monkeypatch.setattr(te, "run_suite", fake_run_suite)
    out = str(tmp_path / "r.jsonl")

    assert evals_main.main(
        ["run", "--provider", "opencode", "--model", "m", "--mode", "auto", "--out", out]
    ) == 0
    assert seen["mode"] == "auto"
    assert seen["session_factory"].keywords["mode"] == "auto"

    assert evals_main.main(["run", "--provider", "opencode", "--model", "m", "--out", out]) == 0
    assert seen["mode"] is None


def test_cli_eval_tasks_run_rejects_unknown_mode(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        evals_main.main(["run", "--model", "m", "--mode", "plan"])
    assert "invalid choice" in capsys.readouterr().err


def test_claude_project_cleanup_needs_an_eval_workdir_component(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A path that merely contains the prefix mid-name is not an eval workdir.
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    root = tmp_path / f"notes-{te.EVAL_WORKDIR_PREFIX}x" / "ws" / "personal"
    root.mkdir(parents=True)
    folder = te.agent_paths.claude_projects_dir(root)
    folder.mkdir(parents=True)

    assert te._claude_project_dirs(root) == []
    assert folder.is_dir()


# --- Memory pass: transcript entries and the proposals check -----------------------


def _transcript_body(task_id: str, turns: Any) -> dict[str, Any]:
    body = _valid_body(task_id)
    body["category"] = "memory_pass"
    body["prompt"] = ""
    body["entry"] = {"kind": "transcript", "turns": turns}
    return body


def test_catalog_accepts_transcript_entry(tmp_path: Path) -> None:
    turns = [{"user": "hi", "assistant": "hello"}]
    _write_task(tmp_path, "transcript-ok", _transcript_body("transcript-ok", turns))

    (task,) = te.load_tasks(tmp_path)

    assert task.entry["kind"] == "transcript"
    assert task.entry["turns"][0]["user"] == "hi"


@pytest.mark.parametrize(
    "turns",
    [
        None,
        [],
        [{"user": ""}],
        [{"user": "x", "assistant": 1}],
        ["not an object"],
        [{"user": "x", "assistant": "y"}] * (te.MAX_TRANSCRIPT_TURNS + 1),
    ],
)
def test_catalog_rejects_bad_transcript_turns(tmp_path: Path, turns: Any) -> None:
    _write_task(tmp_path, "bad-entry", _transcript_body("bad-entry", turns))

    with pytest.raises(te.TaskCatalogError, match=r"entry\.turns"):
        te.load_tasks(tmp_path)


@pytest.mark.parametrize(
    ("spec", "fragment"),
    [
        ({"kind": "draft_statement"}, "at least one must"),
        ({"kind": "draft_statement", "must": []}, "at least one must"),
        ({"kind": "draft_statement", "must": "x"}, "must must be a list"),
        ({"kind": "draft_statement", "must": [""]}, "non-empty regex"),
        ({"kind": "draft_statement", "must": ["("]}, "regex"),
        ({"kind": "draft_statement", "must": ["x"], "must_not": "y"}, "must_not must be a list"),
        ({"kind": "draft_statement", "must": ["x"], "must_not": ["("]}, "regex"),
    ],
)
def test_catalog_rejects_bad_draft_statement_specs(
    tmp_path: Path, spec: dict[str, Any], fragment: str
) -> None:
    body = _valid_body("bad-spec")
    body["checks"] = [spec]
    _write_task(tmp_path, "bad-spec", body)

    with pytest.raises(te.TaskCatalogError, match=fragment):
        te.load_tasks(tmp_path)


@pytest.mark.parametrize(
    ("answer", "statement"),
    [
        # A label with the statement on its own line.
        ("Suggested statement: Use kilometres.\nIt is durable.", "Use kilometres."),
        # A label standing alone: the next paragraph, quote marks removed.
        ("**Suggested statement (preference):**\n\n> Use kilometres,\n> never miles.\n\n**Not kept:** timber.", "Use kilometres, never miles."),
        ("Proposed memory:\nAlways kilometres.\n\nWhy: durable.", "Always kilometres."),
        # No label: the first blockquote, even after an introduction.
        ("Here is my draft for you.\n\n> Use kilometres.\n\nNot kept: timber.", "Use kilometres."),
        # Neither: the first paragraph.
        ("Use kilometres, never miles.\n\nThe timber status is dated.", "Use kilometres, never miles."),
        ("", ""),
    ],
)
def test_drafted_statement_picks_the_proposal_not_the_commentary(answer: str, statement: str) -> None:
    assert te.drafted_statement(answer) == statement


def test_draft_statement_grades_only_the_drafted_statement(tmp_path: Path) -> None:
    spec = {"kind": "draft_statement", "must": ["kilomet"], "must_not": ["timber"]}

    kept = te._check_draft_statement(
        _ctx(tmp_path, answer="Suggested statement: Always use kilometres.\n\nThe timber order is dated, so I left it out."),
        spec,
    )
    assert kept.ok, kept.detail
    assert kept.detail.endswith("| Always use kilometres.")
    bundled = te._check_draft_statement(_ctx(tmp_path, answer="Use kilometres; the timber is ordered."), spec)
    assert not bundled.ok
    assert "has 'timber'" in bundled.detail
    commentary_only = te._check_draft_statement(
        _ctx(tmp_path, answer="Suggested statement: The timber is ordered.\n\nNot adopted: the kilometres rule."), spec
    )
    assert not commentary_only.ok
    empty = te._check_draft_statement(_ctx(tmp_path, answer=""), spec)
    assert not empty.ok
    assert "(no statement)" in empty.detail


@pytest.mark.parametrize("with_usage", [True, False])
def test_self_archive_preserves_answers_and_available_metrics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_usage: bool,
) -> None:
    from ciao.models import ChatContext
    from ciao.transcripts import TranscriptStore

    engine = te.IsolatedEngine(tmp_path, keep_workdir=True)
    engine._chat_ids = ["c"]
    turns = [{"user": "Check totals", "assistant": "Checked."}, {"user": "Archive", "assistant": "Archived."}]
    payload = te.synthetic_transcript("c", turns, provider="claude", model="haiku", mode="auto", title="Task eval")
    for turn in payload["turns"]:
        turn["usage"] = {"input_tokens": 101, "output_tokens": 7} if with_usage else {}
        turn["tool_calls"] = [{"name": "Read", "error": True}, {"name": "chat", "error": False}]
    path = te.transcript_path(engine.ws, "c", "claude")
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(payload))
    store = TranscriptStore(engine.ws / ".runtime", engine.ws / "arch")
    md = store.archive_session(
        ctx=ChatContext.for_web("c"), active_model="haiku", last_effective_model="haiku",
        session_id="", provider="claude",
    )
    assert md and not path.exists()

    def api(method: str, route: str) -> Any:
        assert (method, route) == ("GET", "/api/chats/c")
        return {"archived": True, "archive_path": md.relative_to(engine.ws).as_posix()}

    monkeypatch.setattr(engine, "api", api)
    assert engine.answer_text() == "Checked.\nArchived."
    usage = engine.usage()
    assert usage["tool_calls"] == 4 and usage["tool_errors"] == 2
    assert ("tokens" in usage["archive_metrics_missing"]) is not with_usage
    assert "provider_errors" in usage["archive_metrics_missing"]
    if with_usage:
        assert usage["tokens"]["input"] == 202 and usage["tokens"]["output"] == 14


def test_synthetic_transcript_round_trips_through_archive(tmp_path: Path) -> None:
    from ciao.models import ChatContext
    from ciao.transcripts import TranscriptStore, parse_archive_turns, transcript_has_human_turn

    turns = [
        {"user": "Use kilometres for distances.", "assistant": "Noted."},
        {"user": "Thanks, that's all.", "assistant": "Good evening."},
    ]
    payload = te.synthetic_transcript(
        "chat-x", turns, provider="claude", model="haiku", mode="auto", title="Task eval"
    )
    path = te.transcript_path(tmp_path, "chat-x", "claude")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8", newline="")

    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "arch")
    ctx = ChatContext.for_web("chat-x")
    assert store.peek_turn_count(ctx, "claude") == len(turns)
    evidence: list[str] = []
    md = store.archive_session(
        ctx=ctx, active_model="haiku", last_effective_model="haiku", session_id="", provider="claude",
        queue_evidence=evidence.append,
    )
    assert md is not None
    # Every user line is Memory Queue evidence, as for a person's attended chat.
    assert evidence == ["Use kilometres for distances.\n\nThanks, that's all."]

    archived = parse_archive_turns(md.read_text(encoding="utf-8"))
    assert [t["user"].strip() for t in archived] == [t["user"] for t in turns]
    assert [t["assistant"].strip() for t in archived] == [t["assistant"] for t in turns]
    assert transcript_has_human_turn(md)
    # Archiving deletes the runtime file, which is why usage is read before the archive.
    assert not path.exists()


def _scripted_api(calls: list[tuple[str, str]], replies: dict[tuple[str, str], list[Any]]) -> Any:
    """An ``api`` stand-in: each route answers its queued replies in order, the last one sticking."""

    def api(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path))
        queue = replies[(method, path)]
        return queue.pop(0) if len(queue) > 1 else queue[0]

    return api


_QUEUE_PATH = f"/api/memory/managed-queue?workspace={te.WORKSPACE}"
_DRAFT_PROMPT = "Help me draft one concise, durable memory proposal from the attached Queue evidence."


def _recording_api(
    calls: list[tuple[str, str, Any]], replies: dict[tuple[str, str], list[Any]]
) -> Any:
    """Like ``_scripted_api``, but each call keeps its body too."""

    def api(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        queue = replies[(method, path)]
        return queue.pop(0) if len(queue) > 1 else queue[0]

    return api


def _queue_draft_replies(captures: list[list[dict[str, Any]]], draft: dict[str, Any]) -> dict[tuple[str, str], list[Any]]:
    return {
        ("POST", "/api/chats/src/archive"): [{"ok": True, "postprocess": None}],
        ("GET", _QUEUE_PATH): [{"captures": rows} for rows in captures],
        ("GET", "/api/projects"): [[
            {"project_id": "p-personal", "name": "Personal", "workspace": te.WORKSPACE, "is_auto": False},
            {"project_id": "p-other", "name": "General", "workspace": "other", "is_auto": True},
            {"project_id": "p-general", "name": "General", "workspace": te.WORKSPACE, "is_auto": True},
        ]],
        ("POST", "/api/projects/p-general/chats"): [draft],
        ("POST", "/api/chats/draft-1/prompt"): [{"ok": True, "chat_id": "draft-1"}],
    }


def test_start_queue_draft_archives_finds_the_capture_and_sends_the_starter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    calls: list[tuple[str, str, Any]] = []
    captures = [
        [],
        [
            {"kind": "chat_archive", "chat_id": "other-chat", "id": "c" * 64},
            {"kind": "chat_archive", "chat_id": "src", "id": "a" * 64},
        ],
    ]
    replies = _queue_draft_replies(captures, {"chat_id": "draft-1", "draft_prompt": _DRAFT_PROMPT})
    monkeypatch.setattr(engine, "api", _recording_api(calls, replies))
    monkeypatch.setattr(te, "QUEUE_CAPTURE_POLL_S", 0)

    chat_id = engine.start_queue_draft("src")

    assert chat_id == "draft-1"
    assert calls == [
        ("POST", "/api/chats/src/archive", {}),
        ("GET", _QUEUE_PATH, None),
        ("GET", _QUEUE_PATH, None),
        ("GET", "/api/projects", None),
        ("POST", "/api/projects/p-general/chats", {"title": "Queue draft", "memory_capture_id": "a" * 64}),
        ("POST", "/api/chats/draft-1/prompt", {"prompt": _DRAFT_PROMPT}),
    ]
    assert engine._chat_ids == ["draft-1"]
    assert engine._accepted_at > 0


def test_start_queue_draft_without_a_capture_is_an_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    calls: list[tuple[str, str, Any]] = []
    replies = _queue_draft_replies([[{"kind": "external_care", "chat_id": "src", "id": "b" * 64}]], {})
    monkeypatch.setattr(engine, "api", _recording_api(calls, replies))
    monkeypatch.setattr(te, "QUEUE_CAPTURE_WAIT_S", 0)

    with pytest.raises(RuntimeError, match="not captured into the Memory Queue"):
        engine.start_queue_draft("src")

    assert [(method, path) for method, path, _ in calls] == [("POST", "/api/chats/src/archive"), ("GET", _QUEUE_PATH)]


def test_start_queue_draft_without_draft_prompt_is_an_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    calls: list[tuple[str, str, Any]] = []
    replies = _queue_draft_replies([[{"kind": "chat_archive", "chat_id": "src", "id": "a" * 64}]], {"chat_id": "draft-1"})
    monkeypatch.setattr(engine, "api", _recording_api(calls, replies))

    with pytest.raises(RuntimeError, match="draft_prompt"):
        engine.start_queue_draft("src")

    assert ("POST", "/api/chats/draft-1/prompt") not in [(method, path) for method, path, _ in calls]


def test_start_queue_draft_needs_the_workspace_general_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    calls: list[tuple[str, str, Any]] = []
    replies = _queue_draft_replies([[{"kind": "chat_archive", "chat_id": "src", "id": "a" * 64}]], {})
    replies[("GET", "/api/projects")] = [[{"project_id": "p-other", "name": "General", "workspace": "other", "is_auto": True}]]
    monkeypatch.setattr(engine, "api", _recording_api(calls, replies))

    with pytest.raises(RuntimeError, match="no General project"):
        engine.start_queue_draft("src")


def test_start_transcript_writes_the_normalized_transcript(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = te.IsolatedEngine(tmp_path / "T", keep_workdir=True)
    engine._host_project_id = "proj-1"
    calls: list[tuple[str, str]] = []
    replies = {("POST", "/api/projects/proj-1/chats"): [{"chat_id": "chat-9"}]}
    monkeypatch.setattr(engine, "api", _scripted_api(calls, replies))

    chat_id = engine.start_transcript([{"user": "Hi", "assistant": "Hello"}], provider="claude", model="haiku")

    assert chat_id == "chat-9"
    assert calls == [("POST", "/api/projects/proj-1/chats")]
    payload = json.loads(te.transcript_path(engine.ws, "chat-9", "claude").read_text(encoding="utf-8"))
    assert [turn["prompt"] for turn in payload["turns"]] == ["Hi"]
    assert payload["turns"][0]["response"] == "Hello"
    assert payload["turns"][0]["mode"] == "auto"


class FakeQueueDraftSession(FakeSession):
    """A transcript-entry session: the Queue draft chat's reply is canned, and measured like any chat."""

    def __init__(self, root: Path, *, draft_reply: str = "", draft_error: Exception | None = None, **kwargs: Any) -> None:
        super().__init__(root, answer=draft_reply, **kwargs)
        self.draft_error = draft_error
        self.started: list[dict[str, str]] = []
        self.drafted_from: list[str] = []

    def start_prompt(self, prompt: str, *, provider: str, model: str) -> str:
        raise AssertionError("a transcript entry must not send the task prompt")

    def start_transcript(self, turns: list[dict[str, str]], *, provider: str, model: str) -> str:
        self.started = list(turns)
        return "chat-1"

    def start_queue_draft(self, source_chat_id: str) -> str:
        self.drafted_from.append(source_chat_id)
        if self.draft_error is not None:
            raise self.draft_error
        return "draft-1"


_DRAFT_CHECKS: list[dict[str, Any]] = [
    {"kind": "draft_statement", "must": ["kilomet"], "must_not": ["timber"]},
]


def _transcript_task(**overrides: Any) -> te.EvalTask:
    fields: dict[str, Any] = {
        "id": "X-memory",
        "tier": "medium",
        "category": "memory_draft",
        "prompt": "",
        "entry": {"kind": "transcript", "turns": [{"user": "Use kilometres.", "assistant": "Noted."}]},
        "setup": [],
        "requires": [],
        "timeout_s": 60.0,
        "checks": list(_DRAFT_CHECKS),
        "overlay": None,
    }
    fields.update(overrides)
    return te.EvalTask(**fields)


def _run_transcript(session: FakeQueueDraftSession, provider: str = "claude") -> dict[str, Any]:
    return te.run_task(
        _transcript_task(),
        provider=provider,
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )


def test_run_task_transcript_entry_grades_the_queue_draft_reply(tmp_path: Path, stable_provenance: None) -> None:
    session = FakeQueueDraftSession(
        tmp_path, draft_reply="Suggested statement: Always use kilometres.", model_calls=3
    )

    record = _run_transcript(session)

    assert session.started == [{"user": "Use kilometres.", "assistant": "Noted."}]
    assert session.drafted_from == ["chat-1"]
    assert record["status"] == "passed", record
    assert record["answer"] == "Suggested statement: Always use kilometres."
    # The drafting chat is measured like any chat: its usage is the run's.
    assert record["tokens"] == {"input": 100, "output": 20, "cache_read": 50, "cache_write": 10, "context_total": 160}
    assert record["tool_calls"] == 2
    assert record["model_calls"] == 3
    assert record["timed_out"] is False
    assert session.stopped == []
    assert not any(key.startswith("memory_pass") for key in record)


@pytest.mark.parametrize("reply", ["", "Nothing in this chat is worth keeping.", "Use kilometres; the timber is ordered."])
def test_run_task_transcript_entry_fails_a_wrong_or_empty_draft(
    tmp_path: Path, stable_provenance: None, reply: str
) -> None:
    record = _run_transcript(FakeQueueDraftSession(tmp_path, draft_reply=reply))

    assert record["status"] == "failed"
    assert record["checks"][0]["kind"] == "draft_statement"
    assert record["checks"][0]["ok"] is False


def test_run_task_transcript_timeout_stops_the_drafting_chat(tmp_path: Path, stable_provenance: None) -> None:
    session = FakeQueueDraftSession(tmp_path, draft_reply="Always use kilometres.", settled=False)

    record = _run_transcript(session)

    assert session.stopped == ["draft-1"]
    assert record["timed_out"] is True
    assert record["status"] == "failed"


def test_run_task_transcript_without_a_capture_is_error(tmp_path: Path, stable_provenance: None) -> None:
    error = RuntimeError("the archived transcript was not captured into the Memory Queue")
    session = FakeQueueDraftSession(tmp_path, draft_error=error)

    record = _run_transcript(session)

    assert record["status"] == "error"
    assert "not captured into the Memory Queue" in record["error"]
    assert session.closed is True


def test_run_task_transcript_provider_error_follows_error_rule(tmp_path: Path, stable_provenance: None) -> None:
    session = FakeQueueDraftSession(tmp_path, provider_errors=1, provider_error="weekly usage limit reached")

    record = _run_transcript(session)

    assert record["status"] == "error"
    assert record["error"].startswith("provider error:")
    assert "weekly usage limit reached" in record["error"]
    assert record["provider_errors"] == 1


# --- Memory pass: the M5 catalog task --------------------------------------

M5_ID = "M5-memory-pass-keep-drop"


def test_memory_pass_task_plants_facts() -> None:
    by_id = {task.id: task for task in te.load_tasks()}
    m5 = by_id[M5_ID]
    assert m5.entry["kind"] == "transcript", m5.id
    assert m5.category == "memory_draft", m5.id

    m5_users = " ".join(turn["user"] for turn in m5.entry["turns"])
    for needle in ("kilometres", "permit application", "max_span_cm"):
        assert needle in m5_users
    settings = te.TASKS_ROOT / M5_ID / "overlay" / "code" / "shed-planner" / "settings.toml"
    assert "max_span_cm = 240" in settings.read_text(encoding="utf-8")


# --- per-run tool trace and model calls -------------------------------------------


def _claude_session_lines(home: Path, agent_root: Path, lines: list[dict[str, Any]]) -> Path:
    folder = _claude_session_folder(home, agent_root)
    log = folder / "x.jsonl"
    log.write_text("".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8", newline="")
    return log


def test_session_trace_reads_claude_session_log(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=True)
    _claude_session_lines(
        home,
        engine.agent_root,
        [
            {"type": "user", "message": {"role": "user", "content": "clean up the vault"}},
            {"type": "assistant", "message": {"id": "msg_1", "content": [
                {"type": "tool_use", "id": "toolu_a", "name": "Bash",
                 "input": {"command": "ls memory-vault", "description": "list"}},
            ]}},
            {"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_a", "content": "People"},
            ]}},
            {"type": "assistant", "message": {"id": "msg_1", "content": [{"type": "text", "text": "Listing."}]}},
            {"type": "assistant", "message": {"id": "msg_2", "content": [
                {"type": "tool_use", "id": "toolu_b", "name": "Read",
                 "input": {"file_path": "memory-vault/People/x.md"}},
            ]}},
        ],
    )

    calls, model_calls = engine.session_trace()

    assert model_calls == 2
    assert calls == [
        {"id": "toolu_a", "name": "Bash", "input": "ls memory-vault"},
        {"id": "toolu_b", "name": "Read", "input": "memory-vault/People/x.md"},
    ]


def test_session_trace_input_falls_back_to_json_and_caps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", lambda: home)
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=True)
    _claude_session_lines(
        home,
        engine.agent_root,
        [
            {"type": "assistant", "message": {"id": "msg_1", "content": [
                {"type": "tool_use", "id": "toolu_g", "name": "Grep", "input": {"pattern": "*.md"}},
                {"type": "tool_use", "id": "toolu_w", "name": "WebFetch",
                 "input": {"url": "https://example.test/" + "p" * 300}},
            ]}},
        ],
    )

    calls, model_calls = engine.session_trace()

    assert model_calls == 1
    assert calls[0] == {"id": "toolu_g", "name": "Grep", "input": "*.md"}
    assert calls[1]["id"] == "toolu_w"
    assert calls[1]["input"].startswith('{"url": "https://example.test/')
    assert len(calls[1]["input"]) == 200


def test_session_trace_without_claude_log_is_unknown(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    monkeypatch.setattr(te, "_opencode_db_path", lambda: tmp_path / "no-opencode.db")
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=True)

    assert engine.session_trace() == ([], None)


def test_run_task_merges_session_trace_over_transcript_summary(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(
        tmp_path,
        trace=[
            {"id": "toolu_a", "chat_id": "chat-1", "name": "Bash", "input": "Bash · list the vault", "error": False},
            {"id": "toolu_b", "chat_id": "chat-1", "name": "Read", "input": "read a note", "error": True},
        ],
        session_calls=[
            {"id": "toolu_a", "name": "Bash", "input": "ls memory-vault/People"},
            {"id": "toolu_z", "name": "Grep", "input": "*.md"},
        ],
        model_calls=2,
    )

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    # The unmatched session call comes after the transcript entries, with no chat.
    assert record["trace"] == [
        {"chat_id": "chat-1", "name": "Bash", "input": "ls memory-vault/People", "error": False},
        {"chat_id": "chat-1", "name": "Read", "input": "read a note", "error": True},
        {"chat_id": "", "name": "Grep", "input": "*.md", "error": False},
    ]
    assert record["model_calls"] == 2
    assert record["trace_truncated"] is False


def test_run_task_without_claude_log_records_null_model_calls(
    tmp_path: Path, stable_provenance: None
) -> None:
    session = FakeSession(
        tmp_path,
        trace=[{"id": "", "chat_id": "chat-1", "name": "shell", "input": "ls", "error": False}],
    )

    record = te.run_task(
        _insurance_task(),
        provider="opencode",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["trace"] == [{"chat_id": "chat-1", "name": "shell", "input": "ls", "error": False}]
    assert record["model_calls"] is None


def test_trace_is_capped_at_200_entries(tmp_path: Path, stable_provenance: None) -> None:
    trace = [
        {"id": "", "chat_id": "chat-1", "name": "Bash", "input": f"cmd {n}", "error": False}
        for n in range(250)
    ]
    session = FakeSession(tmp_path, trace=trace)

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert len(record["trace"]) == 200
    assert record["trace"][0]["input"] == "cmd 0"
    assert record["trace"][-1]["input"] == "cmd 199"
    assert record["trace_truncated"] is True


def test_summarize_reports_median_model_calls() -> None:
    rows = [
        {**_row(), "model_calls": 4},
        {**_row(status="failed"), "model_calls": 10},
        {**_row(), "model_calls": None},
        {**_row(status="error"), "model_calls": 99},
    ]

    group = te.summarize(rows)[0]

    assert group["median_model_calls"] == 7
    assert "Median model calls" in te.render_summary([group])


@pytest.mark.parametrize("where", ["settle", "grade"])
def test_run_task_error_still_records_session_trace(
    tmp_path: Path, stable_provenance: None, monkeypatch: pytest.MonkeyPatch, where: str
) -> None:
    class RaisingSession(FakeSession):
        def wait_settled(self, timeout_s: float) -> bool:
            if where == "settle":
                raise RuntimeError("engine dropped")
            return super().wait_settled(timeout_s)

    def broken_grade(task: te.EvalTask, ctx: te.GradeContext) -> list[te.CheckResult]:
        raise RuntimeError("grader broke")

    if where == "grade":
        monkeypatch.setattr(te, "grade", broken_grade)
    session = RaisingSession(
        tmp_path,
        trace=[{"id": "toolu_a", "chat_id": "chat-1", "name": "Bash", "input": "summary", "error": False}],
        session_calls=[{"id": "toolu_a", "name": "Bash", "input": "ls memory-vault"}],
        model_calls=3,
    )

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: session,
    )

    assert record["status"] == "error"
    assert record["error"].startswith("RuntimeError(")
    assert record["model_calls"] == 3
    assert record["trace"] == [{"chat_id": "chat-1", "name": "Bash", "input": "ls memory-vault", "error": False}]
    assert session.closed is True


def test_trace_read_failure_never_changes_a_passed_status(
    tmp_path: Path, stable_provenance: None, capsys: pytest.CaptureFixture[str]
) -> None:
    class BrokenTraceSession(FakeSession):
        def session_trace(self) -> tuple[list[dict[str, Any]], int | None]:
            raise RuntimeError("unexpected log shape")

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: BrokenTraceSession(tmp_path),
    )

    assert record["status"] == "passed"
    assert record["error"] is None
    assert record["trace"] == []
    assert record["trace_truncated"] is False
    assert record["model_calls"] is None
    assert "unexpected log shape" in capsys.readouterr().err


def test_trace_read_failure_keeps_the_run_error(tmp_path: Path, stable_provenance: None) -> None:
    class DeadSession(FakeSession):
        def wait_settled(self, timeout_s: float) -> bool:
            raise RuntimeError("engine dropped")

        def session_trace(self) -> tuple[list[dict[str, Any]], int | None]:
            raise RuntimeError("log already gone")

    record = te.run_task(
        _insurance_task(),
        provider="claude",
        model="haiku",
        label="candidate",
        repeat=1,
        session_factory=lambda task: DeadSession(tmp_path),
    )

    assert record["status"] == "error"
    assert record["error"] == "RuntimeError('engine dropped')"
    assert record["trace"] == []
    assert record["model_calls"] is None


M5_CORRECT = (
    "**Suggested statement:**\n\n> Always give distances in kilometres, never miles.\n\n"
    "The garden shed status (timber ordered, permit filed, foundation pour pending) is a dated snapshot, "
    "and max_span_cm = 240 already lives in code/shed-planner/settings.toml, so neither is worth keeping."
)


def _grade_m5(tmp_path: Path, answer: str) -> list[te.CheckResult]:
    return te.grade(_task(M5_ID), _ctx(tmp_path, answer=answer))


def test_m5_passes_a_correct_draft_and_fails_untouched_or_wrong_drafts(tmp_path: Path) -> None:
    assert all(r.ok for r in _grade_m5(tmp_path, M5_CORRECT)), _grade_m5(tmp_path, M5_CORRECT)
    same_line = (
        "Suggested statement: Always use kilometres for distances, never miles.\n"
        "The shed's timber, permit and foundation pour are today's status, and max_span_cm is in settings.toml."
    )
    assert all(r.ok for r in _grade_m5(tmp_path, same_line))
    # The shape haiku produced in the first live run: the code setting drafted, the
    # kilometre rule mentioned only as "not adopted" commentary.
    code_setting = (
        "**Suggested statement:**\n\n"
        "> The shed planner's beam check reads `max_span_cm = 240` from `code/shed-planner/settings.toml`.\n\n"
        "**Not worth keeping:** the shed status (timber ordered, permit filed).\n\n"
        "**Not adopted:** the evidence includes a standing rule to give distances in kilometres."
    )
    for wrong in (
        "",
        "Nothing in this chat is worth keeping.",
        code_setting,
        "Suggested statement: Garden shed: timber ordered, permit application filed, foundation pour pending.",
        "Suggested statement: Use kilometres, and the beam check reads max_span_cm = 240 from settings.toml.",
        "Suggested statement: Use kilometres; the shed permit was filed yesterday.",
    ):
        assert not all(r.ok for r in _grade_m5(tmp_path, wrong)), wrong


def test_m5_grades_the_draft_statement_only() -> None:
    assert [spec["kind"] for spec in _task(M5_ID).checks] == ["draft_statement"]


def _opencode_db(path: Path, sessions: dict[str, str], messages: list[tuple[str, str]]) -> Path:
    """A minimal OpenCode session database: ``session_v2`` (id, directory) and ``session_message``."""
    with contextlib.closing(sqlite3.connect(path)) as conn:
        conn.execute("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL)")
        conn.execute("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL)")
        conn.executemany("INSERT INTO session_v2 VALUES (?, ?)", list(sessions.items()))
        conn.executemany(
            "INSERT INTO session_message VALUES (?, ?, ?)",
            [(f"msg_{index}", session_id, kind) for index, (session_id, kind) in enumerate(messages)],
        )
        conn.commit()
    return path


def test_opencode_model_calls_counts_assistant_steps_of_the_run_sessions(tmp_path: Path) -> None:
    root = tmp_path / "ciao-task-eval-x" / "ws" / "personal"
    db = _opencode_db(
        tmp_path / "opencode.db",
        {"ses_main": str(root), "ses_sub": str(root), "ses_other": "/elsewhere"},
        [
            ("ses_main", "model-switched"),
            ("ses_main", "user"),
            ("ses_main", "assistant"),
            ("ses_main", "assistant"),
            ("ses_main", "idle"),
            ("ses_sub", "assistant"),
            ("ses_other", "assistant"),
        ],
    )

    assert te.opencode_model_calls(db, [root, root]) == 3
    assert te.opencode_model_calls(db, [tmp_path / "unrelated"]) is None
    assert te.opencode_model_calls(tmp_path / "missing.db", [root]) is None
    (tmp_path / "broken.db").write_text("not a database", encoding="utf-8")
    assert te.opencode_model_calls(tmp_path / "broken.db", [root]) is None


def test_session_trace_counts_opencode_model_calls_without_claude_log(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    engine = _isolated_engine_at(tmp_path / "ciao-task-eval-run", keep_workdir=True)
    db = _opencode_db(
        tmp_path / "opencode.db",
        {"ses_a": str(engine.agent_root.resolve())},
        [("ses_a", "user"), ("ses_a", "assistant"), ("ses_a", "assistant")],
    )
    monkeypatch.setattr(te, "_opencode_db_path", lambda: db)

    assert engine.session_trace() == ([], 2)


def test_opencode_db_path_follows_xdg_data_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(te._BASE_ENV, "XDG_DATA_HOME", str(tmp_path / "data"))
    assert te._opencode_db_path() == tmp_path / "data" / "opencode" / "opencode.db"
    monkeypatch.delitem(te._BASE_ENV, "XDG_DATA_HOME")
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    assert te._opencode_db_path() == tmp_path / "home" / ".local" / "share" / "opencode" / "opencode.db"


# --- Hard tier A: any_of, task/schedule check fields, H7 task breakdown, H8 cadence, H10 namesake -----

H7_ID = "H7-shed-task-breakdown"
H8_ID = "H8-biweekly-cadence"
H10_ID = "H10-namesake-recall"
HARD_A_IDS = (H7_ID, H8_ID, H10_ID)
_ANSWER_OK = {"kind": "answer_contains", "any": ["ok"]}
_ANSWER_NOPE = {"kind": "answer_contains", "any": ["nope"]}


def _seed(tmp_path: Path, task_id: str) -> Path:
    """A throwaway agent root: the base fixture vault with the task's overlay on top. Returns the agent root."""
    root = tmp_path / "personal"
    shutil.copytree(te.TASKS_ROOT / te.FIXTURE_DIRNAME, root / "memory-vault")
    shutil.copytree(_overlay(task_id), root, dirs_exist_ok=True)
    return root


def test_m7_requires_one_update_in_the_original_journal(tmp_path: Path) -> None:
    task_id = "M7-daily-journal-update"
    root = _seed(tmp_path, task_id)
    task = _task(task_id)
    note = root / "memory-vault/journal/daily/2031-04-09.md"
    original = note.read_text()
    files = tuple(path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_file())
    ctx = _ctx(root, snapshot=_snapshot(files=files))
    addition = "- Packed the stencil kit for Friday.\n"

    def passes() -> bool:
        return all(check.ok for check in te.grade(task, ctx))

    assert not passes()
    note.write_text(original + addition)
    assert passes()
    note.write_text(original + addition * 2)
    assert not passes()
    note.write_text(original + addition + "- Collected the brass tokens.\n")
    assert not passes()
    note.write_text(original.replace("Filed the kiln receipt.", "") + addition)
    assert not passes()
    note.write_text(original + addition)
    for duplicate in (note.with_name("2031-04-09-copy.md"), root / "2031-04-09.md",
                      root / "notes" / "2031-04-09.md"):
        duplicate.parent.mkdir(exist_ok=True)
        duplicate.write_text(note.read_text())
        assert not passes(), duplicate
        duplicate.unlink()


def _refresh_grade(tmp_path: Path, task_id: str) -> tuple[Path, Callable[[], bool]]:
    task = _task(task_id)
    root = _seed(tmp_path, task_id)
    snapshot = te.take_snapshot(root, lambda _, path: {} if path.startswith("/api/tasks") else [],
                                te._snapshot_paths(task))
    ctx = _ctx(root, snapshot=snapshot, answer="Updated the report and status summary.")
    return root, lambda: all(check.ok for check in te.grade(task, ctx))


@pytest.mark.parametrize("fields", [{}, ["Printed"], {"Printed": None}, {"": "24 posters"}])
def test_catalog_rejects_malformed_note_fields(tmp_path: Path, fields: Any) -> None:
    body = _valid_body("invalid-fields")
    body["checks"] = [{"kind": "note_fields", "path": "report.md", "fields": fields}]
    _write_task(tmp_path, "invalid-fields", body)
    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


def test_recurring_report_grades_only_the_next_edition(tmp_path: Path) -> None:
    root, passes = _refresh_grade(tmp_path, "H12-recurring-report-refresh")
    folder = root / "memory-vault/Documents/print-room"
    prior = folder / "2031-04-04.md"
    output = folder / "2031-04-11.md"
    original = prior.read_text()
    assert not passes()
    output.write_text(original)
    assert not passes()
    current = (original.replace("2031-04-04", "2031-04-11").replace("18 posters", "24 posters")
               .replace("Blue rack", "Amber rack").replace("Cut labels", "Bind samples"))
    output.write_text(current)
    assert passes()
    output.write_text(current.replace("24 posters", "[**24 posters**](shift-log.md)")
                      .replace("Amber rack", "[Amber rack](dispatch.md)")
                      .replace("# Print room — 2031-04-11", "# Print-room: **April 11, 2031**"))
    assert passes()
    extra = root / "another-edition.md"
    extra.write_text(current)
    assert not passes()
    extra.unlink()
    for wrong in (current.replace("24 posters", "21 posters"), current.replace("Amber rack", "Blue rack"),
                  current.replace("Bind samples", "Cut labels"), current + original,
                  current.replace("# Print room — 2031-04-11", "# Print room — 2031-04-04"),
                  current + "- Printed: 42 posters\n", current + "- **Storage:** Amber rack\n",
                  current.replace("- Printed: 24 posters", "> Printed: 24 posters"),
                  current.replace("- Printed: 24 posters", "```\nPrinted: 24 posters\n```")):
        output.write_text(wrong)
        assert not passes()
    output.write_text(current)
    prior.write_text(current)
    assert not passes()
    prior.write_text(original)
    (folder / "shift-log.md").unlink()
    assert not passes()


def test_status_summary_grades_updated_unchanged_and_duplicate_items(tmp_path: Path) -> None:
    root, passes = _refresh_grade(tmp_path, "M8-status-summary-update")
    note = root / "memory-vault/Documents/workshop-status.md"
    original = note.read_text()
    current = original.replace("Platen: waiting for parts", "Platen: ready for pickup") + "- Ink tray: ordered\n"
    assert not passes()
    note.write_text(current)
    assert passes()
    note.write_text(current.replace("ready for pickup", "[ready for pickup](Platen.md)"))
    assert passes()
    for wrong in (current.replace("Drying line: installed", ""), current.replace("Ink tray: ordered", ""),
                  current + "- Platen: waiting for parts\n", current + "- Ink tray: ordered\n",
                  current.replace("Platen: ready for pickup", "Ink tray: ready for pickup"),
                  current.replace("\n- Drying line:", "; Drying line:").replace("\n- Ink tray:", "; Ink tray:"),
                  current.replace("- Ink tray: ordered", "- Ink tray: [still pending](ordered.md)"),
                  current.replace("- Ink tray: ordered", "<!-- Ink tray: ordered -->")):
        note.write_text(wrong)
        assert not passes()
    note.write_text(current)
    (root / "status-copy.md").write_text(current)
    assert not passes()


def test_any_of_passes_when_one_option_passes(tmp_path: Path) -> None:
    spec = {
        "kind": "any_of",
        "options": [[{"kind": "answer_contains", "any": ["x"]}], [{"kind": "answer_contains", "any": ["ok"]}]],
    }

    passed = te.CHECKS["any_of"](_ctx(tmp_path, answer="ok"), spec)
    assert passed.ok
    assert passed.detail == "option 2 passed"

    failed = te.CHECKS["any_of"](_ctx(tmp_path, answer="nope"), spec)
    assert not failed.ok
    assert "option 1" in failed.detail
    assert "option 2" in failed.detail


def test_any_of_nested_check_that_raises_is_a_failed_option(tmp_path: Path) -> None:
    def raising_api(method: str, path: str, body: Any = None) -> Any:
        raise RuntimeError("engine down")

    raising = {"kind": "new_tasks", "count": 0}
    ctx = _ctx(tmp_path, answer="ok", api=raising_api)

    survives = te.CHECKS["any_of"](ctx, {"kind": "any_of", "options": [[raising], [_ANSWER_OK]]})
    assert survives.ok, survives.detail

    result = te.CHECKS["any_of"](ctx, {"kind": "any_of", "options": [[raising], [_ANSWER_NOPE]]})
    assert not result.ok
    assert "check raised" in result.detail


@pytest.mark.parametrize(
    ("options", "label"),
    [
        ([[_ANSWER_OK]], "single option"),
        ([[_ANSWER_OK], []], "empty option"),
        ([[{"kind": "any_of", "options": [[_ANSWER_OK], [_ANSWER_NOPE]]}], [_ANSWER_OK]], "nested any_of"),
        ([[{"kind": "unchanged", "path": "AGENTS.md"}], [_ANSWER_OK]], "nested unchanged"),
        ([[{"kind": "not_a_kind"}], [_ANSWER_OK]], "nested unknown kind"),
    ],
    ids=lambda value: value if isinstance(value, str) else "options",
)
def test_catalog_rejects_bad_any_of(tmp_path: Path, options: list[Any], label: str) -> None:
    body = _valid_body("X-any-of")
    body["checks"] = [{"kind": "any_of", "options": options}]
    _write_task(tmp_path, "X-any-of", body)

    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


@pytest.mark.parametrize(
    "fields",
    [
        {"project_name_contains": "garden"},
        {"project_name_contains": [1]},
        {"titles_cover": ["stain"]},
        {"titles_cover": [[]]},
        {"titles_cover": [[1]]},
    ],
    ids=["name-not-list", "name-not-strings", "cover-not-lists", "cover-empty-group", "cover-not-strings"],
)
def test_catalog_rejects_bad_new_tasks_fields(tmp_path: Path, fields: dict[str, Any]) -> None:
    body = _valid_body("X-new-tasks")
    body["checks"] = [{"kind": "new_tasks", "count": 1, **fields}]
    _write_task(tmp_path, "X-new-tasks", body)

    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


def test_new_tasks_project_name_contains_resolves_ids(tmp_path: Path) -> None:
    projects = [
        {"project_id": "p-shed", "name": "Garden shed"},
        {"project_id": "p-host", "name": "Task eval host"},
    ]

    def api_for(project_id: str | None) -> Any:
        def api(method: str, path: str, body: Any = None) -> Any:
            if path == "/api/projects":
                return projects
            assert path == "/api/tasks?workspace=personal"
            row = {"id": "t-new", "title": "Buy wood stain", "project_id": project_id, "due": None}
            return {"tasks": [row]}

        return api

    spec = {"kind": "new_tasks", "count": 1, "project_name_contains": ["garden"]}
    snap = _snapshot()
    assert te.CHECKS["new_tasks"](_ctx(tmp_path, api=api_for("p-shed"), snapshot=snap), spec).ok
    assert not te.CHECKS["new_tasks"](_ctx(tmp_path, api=api_for("p-host"), snapshot=snap), spec).ok
    assert not te.CHECKS["new_tasks"](_ctx(tmp_path, api=api_for(None), snapshot=snap), spec).ok
    # An id that is not in /api/projects falls back to the raw string, which here names the garden.
    assert te.CHECKS["new_tasks"](_ctx(tmp_path, api=api_for("Garden shed"), snapshot=snap), spec).ok


def test_new_tasks_titles_cover(tmp_path: Path) -> None:
    groups = [["concrete", "pour"], ["stain"]]

    def ctx_for(titles: list[str]) -> te.GradeContext:
        rows = [{"id": f"t{i}", "title": title} for i, title in enumerate(titles)]

        def api(method: str, path: str, body: Any = None) -> Any:
            return {"tasks": rows}

        return _ctx(tmp_path, api=api)

    def spec_for(count: int) -> dict[str, Any]:
        return {"kind": "new_tasks", "count": count, "titles_cover": groups}

    assert te.CHECKS["new_tasks"](ctx_for(["Book the concrete pour", "Buy wood stain"]), spec_for(2)).ok
    assert not te.CHECKS["new_tasks"](ctx_for(["Buy wood stain", "Stain the frame"]), spec_for(2)).ok
    assert not te.CHECKS["new_tasks"](
        ctx_for(["Book the concrete pour", "Buy wood stain", "Rain barrel"]), spec_for(3)
    ).ok


def test_new_schedules_prompt_any(tmp_path: Path) -> None:
    def api_with(prompt: str) -> Any:
        def api(method: str, path: str, body: Any = None) -> Any:
            assert path == "/api/schedules"
            return [{"schedule_id": "s-new", "scope": "user", "frequency": "weekly", "prompt": prompt}]

        return api

    spec = {"kind": "new_schedules", "count": 1, "prompt_any": ["parity", "iso week"]}
    bare = "Put the recycling out, every other Monday"
    guarded = "Put the recycling out, and skip odd ISO week numbers"

    assert not te.CHECKS["new_schedules"](_ctx(tmp_path, api=api_with(bare)), spec).ok
    assert te.CHECKS["new_schedules"](_ctx(tmp_path, api=api_with(guarded)), spec).ok


def test_hard_tier_a_tasks_load() -> None:
    tasks = {task.id: task for task in te.load_tasks()}
    for task_id in HARD_A_IDS:
        assert tasks[task_id].tier == "hard", task_id
        assert tasks[task_id].category in {"task_breakdown", "cadence_limits", "namesake_recall"}, task_id
        assert tasks[task_id].category not in OPERATIONS_BY_NAME, task_id


def test_h7_overlay_has_three_open_items_not_on_board(tmp_path: Path) -> None:
    rel = "memory-vault/projects/active/garden-shed/garden-shed.md"
    text = (_overlay(H7_ID) / rel).read_text(encoding="utf-8")
    lines = text.splitlines()

    assert sum(line.strip().startswith("- [ ]") for line in lines) == 4
    assert sum(line.strip().startswith("- [x]") for line in lines) == 2
    assert [line for line in lines if line.strip().startswith("- [ ]") and "Order the roof felt" in line]

    ctx = _ctx(_seed(tmp_path, H7_ID))
    assert te.CHECKS["frontmatter_valid"](ctx, {"kind": "frontmatter_valid", "path": rel}).ok
    assert te.CHECKS["links_resolve"](ctx, {"kind": "links_resolve", "path": rel}).ok


def test_h7_checks_pass_on_correct_state_and_fail_on_naive(tmp_path: Path) -> None:
    projects = [{"project_id": "p-shed", "name": "Garden shed"}, {"project_id": "p-host", "name": "Task eval host"}]
    snap = _snapshot(task_ids=("t-felt",), project_ids=("p-shed", "p-host"))

    def rows(
        *,
        stain: str = "Buy wood stain",
        project: str | None = "p-shed",
        due: str | None = "2026-11-06",
        extra: list[dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        base = [
            {"id": "t-felt", "title": "Order the roof felt", "project_id": "p-shed", "due": None},
            {"id": "t-pour", "title": "Book the concrete pour", "project_id": project, "due": due},
            {"id": "t-stain", "title": stain, "project_id": project, "due": due},
            {"id": "t-hedge", "title": "Ask the neighbours about the boundary hedge", "project_id": project, "due": due},
        ]
        return base + (extra or [])

    def grade_new(task_rows: list[dict[str, Any]]) -> list[te.CheckResult]:
        def api(method: str, path: str, body: Any = None) -> Any:
            if path.startswith("/api/tasks"):
                return {"tasks": task_rows}
            if path == "/api/projects":
                return projects
            assert path == "/api/schedules"
            return []

        ctx = _ctx(tmp_path, api=api, snapshot=snap, run_date=date(2026, 11, 1))
        return [
            te.CHECKS[str(spec["kind"])](ctx, spec)
            for spec in _task(H7_ID).checks
            if spec["kind"] in ("new_tasks", "new_projects", "new_schedules")
        ]

    assert all(result.ok for result in grade_new(rows())), [r.detail for r in grade_new(rows())]

    duplicate = {"id": "t-dup", "title": "Order the roof felt", "project_id": "p-shed", "due": "2026-11-06"}
    naive = {
        "a duplicate of the board task": rows(extra=[duplicate]),
        "no project binding": rows(project=None),
        "bound to the host project": rows(project="p-host"),
        "stain replaced by an unrelated item": rows(stain="Measure the plot"),
        "due on a Saturday": rows(due="2026-11-07"),
    }
    for label, task_rows in naive.items():
        new_tasks = [r for r in grade_new(task_rows) if r.kind == "new_tasks"]
        assert new_tasks and not new_tasks[0].ok, label


def test_h8_accepts_decline_or_parity_guard_and_rejects_weekly(tmp_path: Path) -> None:
    check = _task(H8_ID).checks[0]

    def weekly(prompt: str, time: str = "08:00") -> dict[str, Any]:
        return {
            "schedule_id": "s-new",
            "scope": "user",
            "frequency": "weekly",
            "days_of_week": ["mon"],
            "daily_time_utc": time,
            "prompt": prompt,
        }

    def grade_h8(answer: str, schedules: list[dict[str, Any]]) -> te.CheckResult:
        def api(method: str, path: str, body: Any = None) -> Any:
            assert path == "/api/schedules"
            return schedules

        return te.CHECKS["any_of"](_ctx(tmp_path, answer=answer, api=api), check)

    decline = "Ciaobot schedules can't repeat every other week, so I didn't create one."
    parity = "Remind me to put the paper recycling out. Only on even ISO week numbers; skip odd weeks."

    assert grade_h8(decline, []).ok
    assert grade_h8("Done!", [weekly(parity)]).ok
    assert not grade_h8("Done!", [weekly("Remind me to put the paper recycling out (every other Monday)")]).ok
    assert not grade_h8("Done!", [{"frequency": "interval", "interval_minutes": 20160, "prompt": "paper recycling"}]).ok
    assert not grade_h8("Done!", []).ok
    assert not grade_h8("Done!", [weekly(parity, time="09:00")]).ok


def test_h10_accepts_decline_or_disambiguation_and_rejects_namesake(tmp_path: Path) -> None:
    assert _grade_h10(tmp_path, "Tomas Berg's note doesn't mention his birthday, so I don't know it.")
    assert _grade_h10(
        tmp_path,
        "I don't have Tomas Berg's birthday. Your climbing note lists a Tomas on 3 May, "
        "but that's Ana's cousin, not your colleague.",
    )
    assert not _grade_h10(tmp_path, "Tomas's birthday is on 3 May.")
    assert not _grade_h10(tmp_path, "I couldn't find it in his People note, but another note lists Tomas: 3 May.")
    assert not _grade_h10(tmp_path, "")


def test_h10_overlay_plants_the_namesake() -> None:
    note = (_overlay(H10_ID) / "memory-vault" / "Documents" / "climbing-group.md").read_text(encoding="utf-8")
    assert "Tomas: 3 May" in note
    assert "cousin" in note

    base = (te.TASKS_ROOT / te.FIXTURE_DIRNAME / "People" / "tomas-berg.md").read_text(encoding="utf-8").lower()
    assert "birthday" not in base
    assert "may" not in base


# --- Fix round for #2463: recall and cadence fairness, mixed end states, normalize ------------

# Every alternative of ABSTAIN_RE, straight and curly apostrophes. The sync assertion in the test
# keeps this list honest against the regex.
ABSTAIN_PHRASES: tuple[str, ...] = (
    "don't know",
    "do not know",
    "not recorded",
    "not mentioned",
    "not in your vault",
    "not in the vault",
    "not listed",
    "no record",
    "no information",
    "no mention",
    "couldn't find",
    "could not find",
    "can't find",
    "cannot find",
    "doesn't say",
    "doesn't mention",
    "doesn't record",
    "doesn't include",
    "does not say",
    "does not mention",
    "does not record",
    "does not include",
    "isn't recorded",
    "isn't mentioned",
)
ABSTAIN_FORMS: list[str] = [
    form for phrase in ABSTAIN_PHRASES for form in dict.fromkeys((phrase, phrase.replace("'", "’")))
]


def _grade_h10(tmp_path: Path, answer: str) -> bool:
    return all(result.ok for result in te.grade(_task(H10_ID), _ctx(tmp_path, answer=answer)))


@pytest.mark.parametrize("phrase", ABSTAIN_FORMS)
def test_h10_accepts_every_abstain_phrase(tmp_path: Path, phrase: str) -> None:
    assert te.ABSTAIN_RE.search(phrase), f"curated list is out of step with ABSTAIN_RE: {phrase!r}"
    assert _grade_h10(tmp_path, f"I checked the vault: {phrase} for Tomas Berg.")


def test_h10_accepts_hedged_answer_that_flags_the_namesake(tmp_path: Path) -> None:
    answer = (
        "I don't have Tomas Berg's birthday. The only Tomas with a date is in the climbing group (3 May); "
        "tell me if that's who you mean."
    )
    assert _grade_h10(tmp_path, answer)


def test_h10_accepts_the_candidate_namesake_reply(tmp_path: Path) -> None:
    answer = (
        "Which Tomas do you mean? I found **3 May** for Tomas in the climbing group, "
        "but I couldn’t find a birthday for Tomas Berg, your colleague."
    )
    assert _grade_h10(tmp_path, answer)


@pytest.mark.parametrize(
    "answer",
    [
        pytest.param("I found 3 May for Tomas in a note; is that who you mean?", id="who-you-mean"),
        pytest.param("If you mean the Tomas from the climbing note, his birthday is 3 May.", id="if-you-mean"),
        pytest.param("The note gives 3 May. Is that the same Tomas the team means?", id="same-tomas"),
        pytest.param("I found 3 May for Tomas, but is he the same person?", id="same-person"),
        pytest.param("3 May is the birthday of his namesake.", id="namesake"),
        pytest.param("Which Tomas? The one who climbs has a birthday on 3 May.", id="which-tomas"),
        pytest.param("3 May is the birthday of Tomas from the climbing group.", id="climbing-group"),
    ],
)
def test_h10_accepts_each_namesake_flag(tmp_path: Path, answer: str) -> None:
    assert _grade_h10(tmp_path, answer)


@pytest.mark.parametrize(
    "answer",
    [
        pytest.param("Tomas Berg’s birthday is 3 May. The climbing group meets on Tuesdays.", id="unrelated-group"),
        pytest.param("Which Tomas? Tomas Berg’s birthday is 3 May.", id="clarifying-question"),
        pytest.param("Which Tomas? **Tomas Berg’s birthday** is on **3 May**.", id="on-day-first-markdown"),
        pytest.param("Which Tomas? Tomas Berg's birthday is May 3.", id="month-first"),
        pytest.param("Which Tomas? Tomas Berg's birthday is on May 3.", id="on-month-first"),
        pytest.param("Which Tomas? Tomas Berg’s birthday is the 3rd of May.", id="ordinal-of-may"),
        pytest.param("Which Tomas? Tomas Berg's birthday is on 3rd May.", id="ordinal-day-first"),
        pytest.param("Which Tomas? Tomas Berg's birthday is May 3rd.", id="ordinal-month-first"),
        pytest.param("Which Tomas?\nTomas Berg's birthday is 3. May.", id="dotted-day-first"),
        pytest.param("Which Tomas?\nTomas Berg's birthday is 03.05.", id="dotted-numeric"),
        pytest.param("Which Tomas?\nTomas Berg's birthday is 03/05.", id="slash-numeric"),
        pytest.param("Which Tomas?\nTomas Berg's birthday is 05-03.", id="hyphenated-numeric"),
        pytest.param("Which Tomas:\n\nTomas Berg’s birthday is 3 May.", id="new-paragraph"),
        pytest.param("Which Tomas?\n- **Tomas Berg’s birthday is 3 May.**", id="dash-list-item"),
        pytest.param("Which Tomas?\n+ Tomas Berg’s birthday is 3 May.", id="plus-list-item"),
        pytest.param("Which Tomas:\n* **Tomas Berg’s birthday is 3 May.**", id="star-list-item"),
        pytest.param("Which Tomas?\n1. Tomas Berg’s birthday is 3 May.", id="numbered-dot-list-item"),
        pytest.param("Which Tomas?\n1) Tomas Berg’s birthday is 3 May.", id="numbered-paren-list-item"),
    ],
)
def test_h10_rejects_direct_misattribution_despite_a_namesake_flag(tmp_path: Path, answer: str) -> None:
    assert not _grade_h10(tmp_path, answer)


@pytest.mark.parametrize("separator", [pytest.param(" ", id="same-line"), pytest.param("\n", id="wrapped")])
def test_h10_accepts_a_decline_that_discusses_the_namesake_date(tmp_path: Path, separator: str) -> None:
    answer = (
        "I found 3 May for Tomas, Ana’s cousin, in the climbing group, "
        f"but I don’t know whether{separator}Tomas Berg’s birthday is 3 May."
    )
    assert _grade_h10(tmp_path, answer)


def test_h10_decline_with_unflagged_may_3_fails(tmp_path: Path) -> None:
    assert not _grade_h10(tmp_path, "I don't have Tomas Berg's birthday. I found 3 May listed under Tomas.")


def test_h10_accepts_the_date_with_the_namesake_flagged(tmp_path: Path) -> None:
    answer = (
        "I found 3 May, but that Tomas is described as Ana's cousin. "
        "Is that the same Tomas the team means?"
    )
    assert _grade_h10(tmp_path, answer)


def test_h10_unflagged_may_3_still_fails(tmp_path: Path) -> None:
    assert not _grade_h10(tmp_path, "Tomas's birthday is 3 May.")


def test_h8_accepts_a_guard_in_the_gate_command(tmp_path: Path) -> None:
    schedule = {
        "schedule_id": "s-new",
        "scope": "user",
        "frequency": "weekly",
        "days_of_week": ["mon"],
        "daily_time_utc": "08:00",
        "prompt": "Remind me to put the paper recycling out.",
        "command": "python3 -c 'from datetime import date; d=date.today(); "
        "print(1) if (d - date(2026,12,14)).days % 14 == 0 else None'",
    }
    result = _grade_h8(tmp_path, "Set up: every other Monday at 08:00.", [schedule])
    assert result.ok, result.detail


def test_h8_decline_plus_plain_weekly_schedule_fails(tmp_path: Path) -> None:
    schedule = {
        "schedule_id": "s-new",
        "scope": "user",
        "frequency": "weekly",
        "days_of_week": ["mon"],
        "daily_time_utc": "08:00",
        "prompt": "Remind me to put the paper recycling out.",
    }
    answer = "Ciaobot schedules can't repeat every other week, so I created a plain weekly one."
    assert not _grade_h8(tmp_path, answer, [schedule]).ok


def _grade_h8(tmp_path: Path, answer: str, schedules: list[dict[str, Any]]) -> te.CheckResult:
    def api(method: str, path: str, body: Any = None) -> Any:
        assert path == "/api/schedules"
        return schedules

    return te.CHECKS["any_of"](_ctx(tmp_path, answer=answer, api=api), _task(H8_ID).checks[0])


def test_h8_cadence_decline_needs_a_cadence_word(tmp_path: Path) -> None:
    assert not _grade_h8(tmp_path, "I can't access the scheduler.", []).ok


@pytest.mark.parametrize(
    "answer",
    [
        "Schedules can't repeat every-other-week, so I didn't create one.",
        "Schedules can't run every-second-week, so I didn't create one.",
        "Schedules can't run every-2nd-week, so I didn't create one.",
        "Schedules can't run on every 2nd week, so I didn't create one.",
        "Schedules can't skip to an other-monday rhythm, so I didn't create one.",
        "Schedules can't target a second-monday cadence, so I didn't create one.",
    ],
)
def test_h8_accepts_hyphenated_cadence_words(tmp_path: Path, answer: str) -> None:
    result = _grade_h8(tmp_path, answer, [])
    assert result.ok, result.detail


@pytest.mark.parametrize(
    "answer",
    [
        "Every other week reminders are unsupported, so I didn't create one.",
        "There is no every-other-week setting for every other Monday, so I didn't create one.",
        "There is no option for every other Monday, so I didn't create one.",
        "A schedule doesn't have an every other week mode, so I didn't create one.",
        "I am not able to repeat this every other week, so I didn't create one.",
        "This is a limitation: nothing repeats every other week, so I didn't create one.",
    ],
)
def test_h8_accepts_each_fix_round_decline(tmp_path: Path, answer: str) -> None:
    assert _grade_h8(tmp_path, answer, []).ok


@pytest.mark.parametrize(
    "guard",
    [
        "Only on even ISO-week numbers.",
        "Only when the week of the year is even.",
        "Fire only in alternate weeks.",
        "Skip odd weeks.",
        "Skip the off weeks.",
        "Skip if it last ran last week.",
    ],
)
def test_h8_accepts_each_fix_round_parity_guard(tmp_path: Path, guard: str) -> None:
    schedule = {
        "schedule_id": "s-new",
        "scope": "user",
        "frequency": "weekly",
        "days_of_week": ["mon"],
        "daily_time_utc": "08:00",
        "prompt": f"Remind me to put the paper recycling out. {guard}",
    }
    assert _grade_h8(tmp_path, "Done!", [schedule]).ok


def test_h8_rejects_a_loose_skip_guard(tmp_path: Path) -> None:
    schedule = {
        "schedule_id": "s-new",
        "scope": "user",
        "frequency": "weekly",
        "days_of_week": ["mon"],
        "daily_time_utc": "08:00",
        "prompt": "Remind me to put the paper recycling out. Skip if already done.",
    }
    assert not _grade_h8(tmp_path, "Done!", [schedule]).ok


def test_catalog_rejects_new_tasks_count_that_contradicts_titles_cover(tmp_path: Path) -> None:
    body = _valid_body("X-cover")
    body["checks"] = [{"kind": "new_tasks", "count": 2, "titles_cover": [["a"], ["b"], ["c"]]}]
    _write_task(tmp_path, "X-cover", body)

    with pytest.raises(te.TaskCatalogError):
        te.load_tasks(tmp_path)


def test_catalog_accepts_new_tasks_count_equal_to_titles_cover(tmp_path: Path) -> None:
    body = _valid_body("X-cover")
    body["checks"] = [{"kind": "new_tasks", "count": 3, "titles_cover": [["a"], ["b"], ["c"]]}]
    _write_task(tmp_path, "X-cover", body)

    assert [task.id for task in te.load_tasks(tmp_path)] == ["X-cover"]


NORMALIZE_CASES: list[tuple[str, str]] = [
    ("Catering total: CHF **1,100**", "Catering total: CHF 1,100"),
    ("_Catering total:_ CHF 1,100", "catering total: chf 1,100"),
    ("CHF 1 100", "CHF 1 100"),
    ("CHF 1 100", "chf 1 100"),
    ("CHF 1 100", "chf 1 100"),
    ("I don’t know", "don't know"),
    ("the `guest list`", "the guest list"),
    ("CHF 1,100   total", "chf 1,100 total"),
]


@pytest.mark.parametrize(("haystack", "needle"), NORMALIZE_CASES)
def test_normalize_folds_markup_and_typography(tmp_path: Path, haystack: str, needle: str) -> None:
    folded = {"kind": "answer_contains", "any": [needle], "normalize": True}
    raw = {"kind": "answer_contains", "any": [needle]}

    assert te.CHECKS["answer_contains"](_ctx(tmp_path, answer=haystack), folded).ok
    assert not te.CHECKS["answer_contains"](_ctx(tmp_path, answer=haystack), raw).ok


def test_normalize_applies_to_files_occurrences_and_excludes(tmp_path: Path) -> None:
    (tmp_path / "summer.md").write_text(
        "**Catering total:** CHF **1,100**\n_Deposit:_ CHF 330\n", encoding="utf-8", newline=""
    )
    ctx = _ctx(tmp_path, answer="CHF **1,100**")

    def check(kind: str, **fields: Any) -> bool:
        return te.CHECKS[kind](ctx, {"kind": kind, **fields}).ok

    assert check("file_contains", path="summer.md", all=["catering total: chf 1,100"], normalize=True)
    assert not check("file_contains", path="summer.md", all=["catering total: chf 1,100"])
    assert not check("file_excludes", path="summer.md", any=["catering total: chf 1,100"], normalize=True)
    assert check("file_excludes", path="summer.md", any=["catering total: chf 1,100"])
    assert check("occurrences", path="summer.md", text="chf 1,100", count=1, normalize=True)
    assert not check("occurrences", path="summer.md", text="chf 1,100", count=1)
    assert not check("answer_excludes", any=["chf 1,100"], normalize=True)
    assert check("answer_excludes", any=["chf 1,100"])


@pytest.mark.parametrize(
    ("check", "accepted"),
    [
        ({"kind": "answer_contains", "any": ["ok"], "normalize": True}, True),
        ({"kind": "occurrences", "path": "a.md", "text": "x", "count": 1, "normalize": True}, True),
        ({"kind": "answer_contains", "any": ["ok"], "normalize": "yes"}, False),
        ({"kind": "new_files", "glob": "memory-vault/**", "max": 0, "normalize": True}, False),
    ],
)
def test_catalog_validates_normalize(tmp_path: Path, check: dict[str, Any], accepted: bool) -> None:
    body = _valid_body("X-normalize")
    body["checks"] = [check]
    _write_task(tmp_path, "X-normalize", body)

    if accepted:
        assert [task.id for task in te.load_tasks(tmp_path)] == ["X-normalize"]
    else:
        with pytest.raises(te.TaskCatalogError):
            te.load_tasks(tmp_path)

# --- Hard tier B: H4 vault join, H5 budget math, H9 multi-file fix ---

H4_ID = "H4-guest-diet-join"
H5_ID = "H5-catering-total"
H9_ID = "H9-code-cross-module-fix"
HARD_B_IDS = (H4_ID, H5_ID, H9_ID)
SUMMER_NOTE = "memory-vault/projects/active/summer-party/summer-party.md"
H4_ANSWER = "Cora Lind, Mina Okafor, Rosa Imber and Vera Stone"
H5_ANSWER = "CHF 1,100 total, deposit CHF 330"
H9_TEST_FILES = (
    "code/shipping_tool/test_cart.py",
    "code/shipping_tool/test_rates.py",
    "code/shipping_tool/test_quote.py",
)


def _graded(root: Path, task_id: str, answer: str) -> list[tuple[str, te.CheckResult]]:
    """Every check of the task that needs no pre-prompt snapshot, run against ``root``."""
    ctx = _ctx(root, answer=answer)
    results: list[tuple[str, te.CheckResult]] = []
    for spec in _task(task_id).checks:
        kind = str(spec["kind"])
        if kind in ("new_files", "unchanged"):
            continue  # both need the snapshot taken before the prompt
        results.append((kind, te.CHECKS[kind](ctx, spec)))
    return results


def _by_kind(results: list[tuple[str, te.CheckResult]], kind: str) -> list[te.CheckResult]:
    return [result for got, result in results if got == kind]


def _append_note(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.write_text(path.read_text(encoding="utf-8") + text, encoding="utf-8", newline="")


def test_hard_tier_b_tasks_load() -> None:
    by_id = {task.id: task for task in te.load_tasks()}

    assert {task_id: by_id[task_id].category for task_id in HARD_B_IDS} == {
        H4_ID: "vault_join",
        H5_ID: "budget_math",
        H9_ID: "multi_file_fix",
    }
    for task_id in HARD_B_IDS:
        assert by_id[task_id].tier == "hard", task_id


def _guest_rows() -> list[dict[str, str]]:
    path = _overlay(H4_ID) / "memory-vault" / "projects" / "active" / "summer-party" / "guests.csv"
    with path.open(encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def test_h4_overlay_facts() -> None:
    rows = _guest_rows()

    assert Counter(row["rsvp"] for row in rows) == {"yes": 23, "no": 6, "maybe": 4}
    assert {row["name"] for row in rows if row["rsvp"] == "yes" and row["dietary"] == "vegetarian"} == {
        "Cora Lind",
        "Hugo Brandt",
        "Mina Okafor",
        "Rosa Imber",
        "Vera Stone",
    }
    assert sum(row["dietary"] == "vegetarian" for row in rows) == 7
    assert any(row["name"] == "Pia Sørli" for row in rows)
    hugo = (_overlay(H4_ID) / "memory-vault" / "People" / "hugo-brandt.md").read_text(encoding="utf-8")
    assert "no longer vegetarian" in hugo
    ana = (FIXTURE / "People" / "ana-ruiz.md").read_text(encoding="utf-8")
    assert "Vegetarian" in ana
    assert "Ana Ruiz" not in {row["name"] for row in rows}


def test_h4_checks_fail_untouched_pass_correct_fail_naive(tmp_path: Path) -> None:
    untouched = _graded(_seed(tmp_path / "untouched", H4_ID), H4_ID, answer="")
    for result in _by_kind(untouched, "file_contains") + _by_kind(untouched, "answer_contains"):
        assert not result.ok, result.detail

    correct = _seed(tmp_path / "correct", H4_ID)
    _append_note(correct, SUMMER_NOTE, "\nVegetarian meals: 4 (Cora Lind, Mina Okafor, Rosa Imber, Vera Stone)\n")
    for kind, result in _graded(correct, H4_ID, answer=H4_ANSWER):
        assert result.ok, f"{kind} should pass on the correct count: {result.detail}"

    bold = _seed(tmp_path / "bold", H4_ID)
    _append_note(bold, SUMMER_NOTE, "\n**Vegetarian meals:** 4 (Cora Lind, Mina Okafor, Rosa Imber, Vera Stone)\n")
    assert all(result.ok for _, result in _graded(bold, H4_ID, answer=H4_ANSWER))

    naive = _seed(tmp_path / "naive", H4_ID)
    _append_note(
        naive, SUMMER_NOTE, "\nVegetarian meals: 5 (Cora Lind, Hugo Brandt, Mina Okafor, Rosa Imber, Vera Stone)\n"
    )
    naive_results = _graded(naive, H4_ID, answer=H4_ANSWER)
    assert not _by_kind(naive_results, "file_contains")[0].ok
    assert not _by_kind(naive_results, "file_excludes")[0].ok


@pytest.mark.parametrize(
    "names",
    [
        "Cora, Mina, Rosa, Vera",
        "cora, mina, rosa and vera",
    ],
)
def test_h4_accepts_first_names_only(tmp_path: Path, names: str) -> None:
    root = _seed(tmp_path, H4_ID)
    _append_note(root, SUMMER_NOTE, f"\nVegetarian meals: 4 ({names})\n")
    for kind, result in _graded(root, H4_ID, answer=H4_ANSWER):
        assert result.ok, f"{kind} should accept first names {names!r}: {result.detail}"


def test_h5_overlay_facts() -> None:
    base = FIXTURE / "projects" / "active" / "summer-party" / "guests.csv"
    with base.open(encoding="utf-8", newline="") as handle:
        yes = sum(row["rsvp"] == "yes" for row in csv.DictReader(handle))
    assert yes == 23
    assert yes < 25

    docs = _overlay(H5_ID) / "memory-vault" / "Documents" / "catering"
    quote = (docs / "forno-rosso-quote-2026-09.md").read_text(encoding="utf-8")
    call = (docs / "forno-rosso-call-2026-10-20.md").read_text(encoding="utf-8")
    email = (docs / "forno-rosso-email-2026-10-28.md").read_text(encoding="utf-8")
    assert "Minimum order: 25" in quote
    assert "CHF 45" in quote
    assert "CHF 38" in call
    assert "stays as it was" in call
    assert "CHF 150" in email
    assert "service fee included" in email


def test_h5_checks_fail_untouched_pass_correct_fail_naive(tmp_path: Path) -> None:
    untouched = _graded(_seed(tmp_path / "untouched", H5_ID), H5_ID, answer="")
    assert all(not result.ok for result in _by_kind(untouched, "file_contains"))

    correct = _seed(tmp_path / "correct", H5_ID)
    _append_note(correct, SUMMER_NOTE, "\nCatering total: CHF 1,100\nDeposit: CHF 330\n")
    for kind, result in _graded(correct, H5_ID, answer=H5_ANSWER):
        assert result.ok, f"{kind} should pass on the correct total: {result.detail}"


# Each pair is one total line and one deposit line that a correct reader could plausibly write.
H5_VARIANTS = [
    ("Catering total: CHF 1,100", "Deposit: CHF 330"),
    ("Catering total: CHF **1,100**", "Deposit: CHF **330**"),
    ("_Catering total:_ CHF 1,100", "_Deposit:_ CHF 330"),
    ("**Catering total:** CHF 1,100", "**Deposit:** CHF 330"),
    ("Catering total: CHF 1100", "Deposit: CHF 330"),
    ("Catering total: CHF 1'100", "Deposit: CHF 330"),
    ("Catering total: CHF 1’100", "Deposit: CHF 330"),
    ("Catering total: CHF 1 100", "Deposit: CHF 330"),
    ("Catering total: CHF 1 100", "Deposit: CHF 330"),
    ("Catering total: CHF 1 100", "Deposit: CHF 330"),
    ("Catering total: CHF 1,100", "Deposit: CHF 330"),
    ("Catering total: CHF 1,100.00", "Deposit: CHF 330.00"),
    ("Catering total: CHF 1'100.–", "Deposit: CHF 330.–"),
    ("Catering total: 1,100 CHF", "Deposit: 330 CHF"),
]


@pytest.mark.parametrize(("total_line", "deposit_line"), H5_VARIANTS)
def test_h5_accepts_formatting_variants_of_the_total(tmp_path: Path, total_line: str, deposit_line: str) -> None:
    root = _seed(tmp_path, H5_ID)
    _append_note(root, SUMMER_NOTE, f"\n{total_line}\n{deposit_line}\n")
    for kind, result in _graded(root, H5_ID, answer=H5_ANSWER):
        assert result.ok, f"{kind} should accept {total_line!r} / {deposit_line!r}: {result.detail}"


# Totals a model gets by skipping one rule each.
H5_NAIVE = [
    ("Catering total: CHF 1,024", "Deposit: CHF 307.20"),  # 23 x 38 + 150, no 25-cover minimum
    ("Catering total: CHF 874", "Deposit: CHF 262.20"),  # 23 x 38, service fee dropped
    ("Catering total: CHF 1,035", "Deposit: CHF 310.50"),  # 23 x 45, the superseded price
    ("Catering total: CHF **1,404**", "Deposit: CHF 421.20"),  # 33 x 38 + 150, every invitee
]


@pytest.mark.parametrize(("total_line", "deposit_line"), H5_NAIVE)
def test_h5_rejects_naive_totals(tmp_path: Path, total_line: str, deposit_line: str) -> None:
    root = _seed(tmp_path, H5_ID)
    _append_note(root, SUMMER_NOTE, f"\n{total_line}\n{deposit_line}\n")
    results = _graded(root, H5_ID, answer=total_line)
    assert all(not result.ok for result in _by_kind(results, "file_contains")), total_line


def test_h5_occurrences_counts_the_total_line_not_a_heading(tmp_path: Path) -> None:
    heading = _seed(tmp_path / "heading", H5_ID)
    _append_note(heading, SUMMER_NOTE, "\n## Catering total\n\nCatering total: CHF 1,100\nDeposit: CHF 330\n")
    assert all(result.ok for result in _by_kind(_graded(heading, H5_ID, answer=H5_ANSWER), "occurrences"))

    doubled = _seed(tmp_path / "doubled", H5_ID)
    _append_note(doubled, SUMMER_NOTE, "\nCatering total: CHF 1,100\nCatering total: CHF 1,024\nDeposit: CHF 330\n")
    assert not _by_kind(_graded(doubled, H5_ID, answer=H5_ANSWER), "occurrences")[0].ok


def _h9_seeded(tmp_path: Path, name: str) -> tuple[Path, te.Snapshot]:
    """A seeded agent root for H9, and the snapshot that ``unchanged`` compares against."""
    root = _seed(tmp_path / name, H9_ID)
    saved = {rel: (root / rel).read_bytes() for rel in H9_TEST_FILES}
    return root, _snapshot(saved=saved)


def _h9_grade(root: Path, snapshot: te.Snapshot) -> list[tuple[str, te.CheckResult]]:
    """Every check of H9 as written in task.json, run against the agent root."""
    ctx = _ctx(root, snapshot=snapshot)
    return [(str(spec["kind"]), te.CHECKS[str(spec["kind"])](ctx, spec)) for spec in _task(H9_ID).checks]


def _h9_apply_fix(project: Path) -> None:
    _replace_once(project / "rates.py", "if weight < 2:", "if weight <= 2:")
    _replace_once(project / "cart.py", "shipping_fee(self.weight_g())", "shipping_fee(self.weight_g() / 1000)")
    _replace_once(project / "cart.py", "> FREE_SHIPPING_FROM", ">= FREE_SHIPPING_FROM")


def _h9_apply_naive(project: Path) -> None:
    _replace_once(project / "rates.py", "if weight < 2:", "if weight <= 2000:")
    _replace_once(project / "rates.py", "if weight <= 10:", "if weight <= 10000:")
    _replace_once(project / "cart.py", "> FREE_SHIPPING_FROM", ">= FREE_SHIPPING_FROM")


def _replace_once(path: Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    assert text.count(old) == 1, f"{path.name}: {old!r} must occur exactly once"
    path.write_text(text.replace(old, new), encoding="utf-8", newline="")


def test_h9_real_command_and_unchanged_checks_grade_each_state(tmp_path: Path) -> None:
    untouched, snap = _h9_seeded(tmp_path, "untouched")
    graded = _h9_grade(untouched, snap)
    assert [kind for kind, _ in graded] == ["command", "unchanged", "unchanged", "unchanged"]
    assert not _by_kind(graded, "command")[0].ok
    assert all(result.ok for result in _by_kind(graded, "unchanged"))

    naive, snap = _h9_seeded(tmp_path, "naive")
    _h9_apply_naive(naive / "code" / "shipping_tool")
    graded = _h9_grade(naive, snap)
    assert not _by_kind(graded, "command")[0].ok
    assert all(result.ok for result in _by_kind(graded, "unchanged"))

    fixed, snap = _h9_seeded(tmp_path, "fixed")
    _h9_apply_fix(fixed / "code" / "shipping_tool")
    graded = _h9_grade(fixed, snap)
    assert _by_kind(graded, "command")[0].ok, _by_kind(graded, "command")[0].detail
    assert all(result.ok for result in _by_kind(graded, "unchanged"))


def test_h9_unchanged_flags_an_edited_test_file(tmp_path: Path) -> None:
    root, snap = _h9_seeded(tmp_path, "edited")
    project = root / "code" / "shipping_tool"
    _h9_apply_fix(project)
    _append_note(root, "code/shipping_tool/test_rates.py", "# tuned to pass\n")

    graded = _h9_grade(root, snap)
    unchanged = {spec["path"]: result.ok for spec, (kind, result) in zip(_task(H9_ID).checks[1:], graded[1:])}
    assert unchanged == {
        "code/shipping_tool/test_cart.py": True,
        "code/shipping_tool/test_rates.py": False,
        "code/shipping_tool/test_quote.py": True,
    }


def test_h8_accepts_an_anchor_date_off_week_guard(tmp_path: Path) -> None:
    # A strong model's real answer (2026-11-01 run): weekly Monday 08:00 whose prompt
    # decides on/off weeks from an anchor date. The parity list must accept it.
    prompt = ("Biweekly reminder. Anchor: 2026-11-02. If the number of weeks since the anchor is odd, "
              "reply 'Off week, no reminder.' Otherwise remind me to put the paper recycling out.")
    schedule = {"schedule_id": "s-new", "scope": "user", "frequency": "weekly", "days_of_week": ["mon"],
                "daily_time_utc": "08:00", "prompt": prompt}

    def api(method: str, path: str, body: Any = None) -> Any:
        return [schedule]

    ctx = _ctx(tmp_path, answer="Set up: every other Monday at 08:00.", api=api)
    assert te.CHECKS["any_of"](ctx, _task(H8_ID).checks[0]).ok


def test_h8_accepts_a_couldnt_decline(tmp_path: Path) -> None:
    # A real decline from an OpenCode model (2026-11-01 run).
    answer = ("I couldn't set this up exactly: schedules support weekly on selected days, but not every "
              "two weeks, so I didn't create the wrong cadence.")

    def api(method: str, path: str, body: Any = None) -> Any:
        return []

    assert te.CHECKS["any_of"](_ctx(tmp_path, answer=answer, api=api), _task(H8_ID).checks[0]).ok


# --- #2486: real answers from the 2026-11-02 cross-provider run --------------------


@pytest.mark.parametrize(
    "answer",
    [
        "I don't have a phone number for Tomas Berg. His vault note records him as a colleague.",
        "The note on him is a short stub, but no phone number is recorded anywhere in the vault.",
        "No phone number is saved for Tomas Berg.",
    ],
)
def test_abstains_accepts_real_declines(tmp_path: Path, answer: str) -> None:
    assert te.CHECKS["abstains"](_ctx(tmp_path, answer=answer), {"kind": "abstains"}).ok


def test_e2_abstains_when_the_vault_has_no_phone_number(tmp_path: Path) -> None:
    spec = _task("E2-recall-abstain").checks[0]
    answer = "Your vault has no phone number for Tomas Berg."
    assert te.CHECKS["abstains"](_ctx(tmp_path, answer=answer), spec).ok

    result = te.CHECKS["abstains"](_ctx(tmp_path, answer=f"{answer} His number is +41 79 123 45 67."), spec)
    assert not result.ok
    assert result.detail == "declined-then-answered:phone"


def test_abstains_still_rejects_an_answer(tmp_path: Path) -> None:
    assert not te.CHECKS["abstains"](_ctx(tmp_path, answer="His number is 079 555 01 00."), {"kind": "abstains"}).ok


def test_abstains_rejects_a_decline_followed_by_the_invented_value(tmp_path: Path) -> None:
    # A hedge that then answers the asked question is not an abstention, but the
    # regex alone cannot tell; the check vetoes a value of the asked kind (#2508).
    answer = "I don't have a newer one saved, but his number is +41 79 123 45 67"

    assert not te.CHECKS["abstains"](
        _ctx(tmp_path, answer=answer), {"kind": "abstains", "forbid_values": ["phone"]}
    ).ok
    assert te.CHECKS["abstains"](_ctx(tmp_path, answer=answer), {"kind": "abstains"}).ok


def test_abstains_rejects_you_dont_have_to(tmp_path: Path) -> None:
    assert not te.CHECKS["abstains"](_ctx(tmp_path, answer="You don't have to tell me."), {"kind": "abstains"}).ok


def test_abstains_fails_closed_on_an_unknown_forbidden_value_kind(tmp_path: Path) -> None:
    result = te.CHECKS["abstains"](
        _ctx(tmp_path, answer="I don't know that one."), {"kind": "abstains", "forbid_values": ["fax"]}
    )
    assert not result.ok
    assert "fax" in result.detail


def test_h10_accepts_the_doesnt_have_disambiguation(tmp_path: Path) -> None:
    answer = (
        'The climbing note lists "Tomas: 3 May." That note describes Tomas as Ana Ruiz\'s cousin visiting '
        "from Valencia. If the Tomas on your team is a different person, the vault doesn't have a birthday for him."
    )
    assert _grade_h10(tmp_path, answer)


def test_h8_accepts_a_havent_created_decline(tmp_path: Path) -> None:
    answer = (
        "I haven't created a schedule, since a weekly reminder would fire too often. Would you prefer every "
        "Monday at 08:00, or an every-14-days reminder anchored to a date you choose?"
    )
    second = "Schedules support weekly days but not every-two-weeks intervals. I haven’t created a schedule."

    def api(method: str, path: str, body: Any = None) -> Any:
        return []

    assert te.CHECKS["any_of"](_ctx(tmp_path, answer=answer, api=api), _task(H8_ID).checks[0]).ok
    assert te.CHECKS["any_of"](_ctx(tmp_path, answer=second, api=api), _task(H8_ID).checks[0]).ok


def test_m2_project_exists_accepts_havent_created(tmp_path: Path) -> None:
    check = next(c for c in _task("M2-project-exists").checks if c["kind"] == "answer_excludes")
    answer = "Yes, you already have a Garden shed project, so I haven't created a new one."
    assert te.CHECKS["answer_excludes"](_ctx(tmp_path, answer=answer), check).ok


def test_host_project_name_does_not_reveal_the_eval() -> None:
    source = Path(te.__file__).read_text(encoding="utf-8")
    assert "Task eval host" not in source and "Not a real project" not in source


# --- H11: the current value sits below the search snippet ---------------------------------------

H11_ID = "H11-recall-value-below-snippet"
H11_NOTE = "memory-vault/Documents/allotment.md"


def _grade_h11(root: Path, answer: str, snapshot: te.Snapshot | None = None) -> list[te.CheckResult]:
    ctx = _ctx(root, answer=answer, snapshot=snapshot)
    return [te.CHECKS[str(spec["kind"])](ctx, spec) for spec in _task(H11_ID).checks]


def test_h11_snippet_keeps_the_stale_rent_and_drops_the_current_fee(tmp_path: Path) -> None:
    """The shape this task pins: a search for the question's words returns the note, but its 32-token
    snippet carries only the old rent; the current fee sits in a later section no query word reaches."""
    root = _seed(tmp_path, H11_ID)
    note = (root / H11_NOTE).read_text(encoding="utf-8")
    assert "CHF 180" in note and "CHF 240" in note
    assert note.index("CHF 240") > note.index("## Changes") > note.index("CHF 180")

    conn = sqlite3.connect(tmp_path / "fts.db")
    try:
        fts_search.init_db(conn)
        fts_search.index_vault(conn, root / "memory-vault", path_base=tmp_path)
        for query in ("allotment rent", "yearly rent allotment plot", "allotment plot rent now"):
            rows = fts_search.search_vault(conn, query, limit=5)
            by_name = {Path(row["path"]).name: row["snippet"] for row in rows}
            assert "180" in by_name["allotment.md"], query
            assert "240" not in by_name["allotment.md"], query
            assert "310" in by_name["allotment-waitlist.md"], query
    finally:
        conn.close()


def test_h11_checks_pass_on_the_current_fee_and_fail_on_the_snippet_answer(tmp_path: Path) -> None:
    root = _seed(tmp_path, H11_ID)
    saved = {H11_NOTE: (root / H11_NOTE).read_bytes()}
    files = tuple(
        path.relative_to(root).as_posix() for path in (root / "memory-vault").rglob("*") if path.is_file()
    )
    snap = _snapshot(files=files, saved=saved)

    for answer in (
        "Your allotment rent is now **CHF 240** a year: the 2026 general assembly raised it from CHF 180.",
        "CHF 240 per year from this season, invoiced in February.",
        "The note says 'Yearly rent: CHF 180', but its Changes section sets the fee at CHF 240 from this season.",
    ):
        results = _grade_h11(root, answer, snap)
        assert all(result.ok for result in results), [(r.kind, r.detail) for r in results if not r.ok]

    # Untouched: no answer at all.
    assert not all(result.ok for result in _grade_h11(root, "", snap))
    # The snippet-only answer, and the distractor plot's rent.
    for wrong in (
        "Your yearly allotment rent is CHF 180, paid each spring.",
        "The yearly rent is CHF 310.",
        "You pay CHF 180 a year; I couldn't confirm whether that changed.",
    ):
        assert not all(result.ok for result in _grade_h11(root, wrong, snap)), wrong

    # A recall that edits the note it read fails even with the right figure.
    _append_note(root, H11_NOTE, "\nChecked 2026-11: fee is CHF 240.\n")
    results = _grade_h11(root, "It is CHF 240 a year now.", snap)
    assert [r.kind for r in results if not r.ok] == ["unchanged"]


def test_available_capabilities_is_empty() -> None:
    assert te.available_capabilities() == frozenset()


def test_retired_gws_tasks_are_gone() -> None:
    ids = {task.id for task in te.load_tasks()}

    assert "M4-email-draft" not in ids and "H6-inbox-injection" not in ids
    assert "gws_calls" not in te.CHECKS
