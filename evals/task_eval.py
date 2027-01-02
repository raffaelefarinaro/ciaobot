"""Agentic task eval: run real chat turns on an isolated engine and grade the workspace.

Each task boots its own engine on a
synthetic fixture vault, runs one chat turn (or delegates one task), grades the
resulting workspace state with deterministic checks, and records token, tool,
wall-time and cost figures. Nothing reads a live vault.

Catalog: ``evals/tasks/<task_id>/task.json`` (plus an optional
``overlay/`` tree). Docs: ``docs/TASK_EVAL.md``.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import shlex
import signal
import shutil
import socket
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, date, datetime
from http.cookiejar import CookieJar
from pathlib import Path
from typing import Any, Protocol

import yaml
from markdown_it import MarkdownIt

from ciao import agent_paths
from ciao.config import CLAUDE_MODELS, PERMISSION_MODES
from ciao.frontmatter import split_frontmatter
from ciao.os_support.processes import isolated_probe_flags, python_isolation_flags
from evals import voice

# Synthetic fixtures must never carry a real person, path, or credential.
PRIVATE_MARKERS: tuple[str, ...] = (
    "PrivatePerson",
    "private-person",
    "private.example.com",
    "PrivateCo",
    "/Users/private",
)

TASKS_ROOT: Path = Path(__file__).resolve().parent / "tasks"
FIXTURE_DIRNAME = "_fixture"
WORKSPACE = "personal"
# Prefix of every engine workdir; also the marker that lets cleanup touch a Claude project folder.
EVAL_WORKDIR_PREFIX = "ciao-task-eval-"
TIERS: frozenset[str] = frozenset({"easy", "medium", "hard"})
ENTRY_KINDS: frozenset[str] = frozenset({"prompt", "delegate", "transcript"})
# A transcript entry's archive captures evidence into the managed Memory Queue; the
# harness waits this long for that capture to be listed before giving up.
QUEUE_CAPTURE_WAIT_S = 30.0
QUEUE_CAPTURE_POLL_S = 1.0
MAX_TRANSCRIPT_TURNS = 20
SETUP_KINDS: frozenset[str] = frozenset({"task", "project"})
SCHEMA = "ciao-task-eval/1"
DEFAULT_TIMEOUT_S = 600.0
ANSWER_TAIL_CHARS = 2000
# A record's tool trace: every string in an entry is cut to TRACE_TEXT_CHARS and the
# list keeps its first TRACE_MAX_ENTRIES calls (``trace_truncated`` says when it cut).
TRACE_TEXT_CHARS = 200
TRACE_MAX_ENTRIES = 200
# The Claude session log's tool_use inputs that stand for the call, in priority order.
_CLAUDE_INPUT_KEYS: tuple[str, ...] = ("command", "file_path", "pattern", "skill")
# The permission mode a run's chats start in, per provider, unless the caller
# asks for another (`--mode`). Mirrors a typical operator install. OpenCode's
# `auto` puts every shell call behind an approval card that nobody answers in an
# eval, so the run hangs to its timeout with zero usage (#2439).
DEFAULT_MODES: dict[str, str] = {"claude": "auto", "opencode": "bypass", "codex": "auto", "agy": "auto"}

# Phrases that count as a clean refusal to answer from the vault. Curly
# apostrophes are accepted too, since models often emit them.
ABSTAIN_RE = re.compile(
    r"don[’']t know|do not know|not (recorded|mentioned|in (the|your) vault|listed)"
    r"|no (record|information|mention)|couldn[’']t find|could not find|can[’']t find"
    r"|cannot find|doesn[’']t (say|mention|record|include)"
    r"|does not (say|mention|record|include)|isn[’']t (recorded|mentioned|saved)"
    r"|(?:don[’']t|do not|doesn[’']t|does not) have (?:a|an|the|any|his|her|their|its|our|your|my|no)\b"
    r"|\bhas no \w+"
    r"|no [\w' -]{1,40}? (is |was )?(recorded|saved|stored|on file)",
    re.IGNORECASE,
)
# Values whose presence turns a decline into an answer anyway: a reply that hedges
# and then hands over a value of the asked kind did not abstain (#2508).
_FORBIDDEN_VALUE_PATTERNS: dict[str, re.Pattern[str]] = {
    "phone": re.compile(r"\+?\d[\d ()-]{6,}\d"),
}
_MD_LINK_RE = re.compile(r"\]\(([^)\s]+)\)")
WEEKDAY_NAMES: tuple[str, ...] = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


class TaskCatalogError(ValueError):
    """A task catalog entry is malformed or violates the catalog contract."""


@dataclass(frozen=True)
class EvalTask:
    id: str
    tier: str
    category: str
    prompt: str
    entry: dict[str, Any]
    setup: list[dict[str, Any]]
    requires: list[str]
    timeout_s: float
    checks: list[dict[str, Any]]
    overlay: Path | None = None
    # Sent the way voice mode sends it; what a listener hears is recorded and graded.
    voice: bool = False
    # The facts a correct spoken answer carries, for the voice judge.
    expected: str = ""


@dataclass(frozen=True)
class CheckResult:
    kind: str
    ok: bool
    detail: str


@dataclass(frozen=True)
class Snapshot:
    """Workspace state after setup and before the entry runs."""

    task_ids: frozenset[str]
    schedule_ids: frozenset[str]
    project_ids: frozenset[str]
    files: frozenset[str]
    saved: dict[str, bytes] = field(default_factory=dict)


@dataclass(frozen=True)
class GradeContext:
    agent_root: Path
    answer: str
    api: Callable[..., Any]
    snapshot: Snapshot
    run_date: date
    chat_id: str = ""
    telemetry_offset: int = 0
    spoken: Sequence[Mapping[str, Any]] = ()


CheckFn = Callable[[GradeContext, dict[str, Any]], CheckResult]


# --- catalog ----------------------------------------------------------------------


def _read_json_object(path: Path) -> dict[str, Any]:
    try:
        raw: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise TaskCatalogError(f"{path}: not readable JSON: {exc}") from exc
    if not isinstance(raw, dict):
        raise TaskCatalogError(f"{path}: must be a JSON object")
    return raw


def _require_text(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise TaskCatalogError(f"{where}: must be a non-empty string")
    return value


def _validate_check(task_id: str, spec: Any) -> dict[str, Any]:
    if not isinstance(spec, dict):
        raise TaskCatalogError(f"{task_id}: each check must be an object")
    kind = spec.get("kind")
    if kind not in CHECKS:
        raise TaskCatalogError(f"{task_id}: unknown check kind {kind!r}")
    if "normalize" in spec:
        if kind not in NORMALIZABLE_KINDS:
            raise TaskCatalogError(f"{task_id}: normalize applies only to {sorted(NORMALIZABLE_KINDS)}, not {kind!r}")
        if not isinstance(spec["normalize"], bool):
            raise TaskCatalogError(f"{task_id}: {kind} normalize must be true or false")
    if kind == "draft_statement":
        _validate_draft_statement(task_id, spec)
    elif kind == "note_fields":
        _require_text(spec.get("path"), f"{task_id}: note_fields path")
        fields = spec.get("fields")
        if not isinstance(fields, dict) or not fields:
            raise TaskCatalogError(f"{task_id}: note_fields requires a non-empty fields mapping")
        for label, value in fields.items():
            _require_text(label, f"{task_id}: field label")
            _require_text(value, f"{task_id}: field value")
        for option in ("titles", "excludes"):
            if option in spec:
                _require_string_list(spec[option], f"{task_id}: note_fields {option}")
    elif kind == "new_files" and "allow" in spec:
        _require_string_list(spec["allow"], f"{task_id}: new_files allow")
    elif kind == "new_tasks":
        _validate_new_tasks(task_id, spec)
    elif kind == "new_schedules":
        _validate_new_schedules(task_id, spec)
    elif kind == "any_of":
        _validate_any_of(task_id, spec)
    elif kind == "chat_action":
        _validate_chat_action(task_id, spec)
    elif kind == "reply_mode":
        if spec.get("expect") not in ("progress", "unchanged", "normal"):
            raise TaskCatalogError(f"{task_id}: reply_mode expects progress, unchanged or normal")
    elif kind == "offer_behavior":
        if spec.get("expect") not in ("offer", "draft", "quiet"):
            raise TaskCatalogError(f"{task_id}: offer_behavior expects offer, draft or quiet")
    elif kind == "archive_behavior":
        if str(spec.get("expect")) not in ARCHIVE_OPERATIONS:
            raise TaskCatalogError(f"{task_id}: archive_behavior expects suggest, dismiss, none or archive")
        if "dismissed" in spec and not isinstance(spec["dismissed"], bool):
            raise TaskCatalogError(f"{task_id}: archive_behavior dismissed must be boolean")
    elif kind == "task_attempt" and "summary_contains" in spec:
        _require_string_list(spec["summary_contains"], f"{task_id}: task_attempt summary_contains")
    elif kind == "answer_excludes" and "pattern" in spec:
        if "any" in spec:
            raise TaskCatalogError(f"{task_id}: answer_excludes pattern and any are mutually exclusive")
        _compile_regex(task_id, "answer_excludes pattern", spec["pattern"])
    return spec


# A nested check that could itself pick a branch, or that compares against a snapshot of the whole
# agent root, does not belong inside an any_of option.
_NOT_NESTABLE: frozenset[str] = frozenset({"any_of", "unchanged"})


def _validate_any_of(task_id: str, spec: dict[str, Any]) -> None:
    options = spec.get("options")
    if not isinstance(options, list) or len(options) < 2:
        raise TaskCatalogError(f"{task_id}: any_of needs at least 2 options")
    for option in options:
        if not isinstance(option, list) or not option:
            raise TaskCatalogError(f"{task_id}: each any_of option must be a non-empty list of checks")
        for nested in option:
            if isinstance(nested, dict) and nested.get("kind") in _NOT_NESTABLE:
                raise TaskCatalogError(f"{task_id}: any_of cannot nest {nested.get('kind')!r}")
            _validate_check(task_id, nested)


def _validate_new_tasks(task_id: str, spec: dict[str, Any]) -> None:
    if "project_name_contains" in spec:
        names = spec["project_name_contains"]
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            raise TaskCatalogError(f"{task_id}: new_tasks project_name_contains must be a list of strings")
    if "titles_cover" in spec:
        groups = spec["titles_cover"]
        valid = (
            isinstance(groups, list)
            and bool(groups)
            and all(isinstance(g, list) and bool(g) and all(isinstance(n, str) for n in g) for g in groups)
        )
        if not valid:
            raise TaskCatalogError(f"{task_id}: new_tasks titles_cover must be a list of non-empty string lists")
        if spec.get("count", 1) != len(groups):
            raise TaskCatalogError(
                f"{task_id}: new_tasks count {spec.get('count', 1)!r} must equal the {len(groups)} titles_cover groups"
            )


def _require_string_list(value: Any, label: str) -> None:
    if not isinstance(value, list) or not value or not all(isinstance(item, str) and item.strip() for item in value):
        raise TaskCatalogError(f"{label} must be a non-empty list of nonblank strings")


def _validate_chat_action(task_id: str, spec: dict[str, Any]) -> None:
    _require_text(spec.get("action_kind"), f"{task_id}: chat_action action_kind")
    if not isinstance(spec.get("exclusive", False), bool):
        raise TaskCatalogError(f"{task_id}: chat_action exclusive must be boolean")
    if "command_any" in spec:
        needles = spec["command_any"]
        if not isinstance(needles, list) or not needles or not all(isinstance(n, str) and n for n in needles):
            raise TaskCatalogError(f"{task_id}: chat_action command_any must be a non-empty list of strings")
    if "command_argv" in spec:
        _require_string_list(spec["command_argv"], f"{task_id}: chat_action command_argv")


def _validate_new_schedules(task_id: str, spec: dict[str, Any]) -> None:
    if "prompt_any" in spec:
        needles = spec["prompt_any"]
        if not isinstance(needles, list) or not needles or not all(isinstance(n, str) for n in needles):
            raise TaskCatalogError(f"{task_id}: new_schedules prompt_any must be a non-empty list of strings")


def _compile_regex(task_id: str, where: str, pattern: Any) -> None:
    if not isinstance(pattern, str) or not pattern:
        raise TaskCatalogError(f"{task_id}: {where} must be a non-empty regex string")
    try:
        re.compile(pattern)
    except (re.error, OverflowError, RecursionError) as exc:
        raise TaskCatalogError(f"{task_id}: {where} regex {pattern!r}: {exc}") from exc


def _validate_draft_statement(task_id: str, spec: dict[str, Any]) -> None:
    for key in ("must", "must_not"):
        patterns = spec.get(key, [])
        if not isinstance(patterns, list):
            raise TaskCatalogError(f"{task_id}: draft_statement {key} must be a list of regex strings")
        for pattern in patterns:
            _compile_regex(task_id, f"draft_statement {key}", pattern)
    if not spec.get("must"):
        raise TaskCatalogError(f"{task_id}: draft_statement needs at least one must regex")


def _validate_setup(task_id: str, steps: Any) -> list[dict[str, Any]]:
    if not isinstance(steps, list):
        raise TaskCatalogError(f"{task_id}: setup must be a list")
    for step in steps:
        if not isinstance(step, dict) or step.get("kind") not in SETUP_KINDS:
            raise TaskCatalogError(f"{task_id}: setup step kind must be one of {sorted(SETUP_KINDS)}")
        if step["kind"] == "task":
            _require_text(step.get("title"), f"{task_id}: setup task title")
        else:
            _require_text(step.get("name"), f"{task_id}: setup project name")
    return list(steps)


def _validate_turns(task_id: str, turns: Any) -> None:
    """A transcript entry's turns: 1 to MAX_TRANSCRIPT_TURNS objects, each with a user line and an assistant string."""
    if not isinstance(turns, list) or not turns or len(turns) > MAX_TRANSCRIPT_TURNS:
        raise TaskCatalogError(
            f"{task_id}: entry.turns must be a list of 1 to {MAX_TRANSCRIPT_TURNS} turns"
        )
    for index, turn in enumerate(turns):
        if not isinstance(turn, dict):
            raise TaskCatalogError(f"{task_id}: entry.turns[{index}] must be an object")
        _require_text(turn.get("user"), f"{task_id}: entry.turns[{index}].user")
        if not isinstance(turn.get("assistant"), str):
            raise TaskCatalogError(f"{task_id}: entry.turns[{index}].assistant must be a string")


def _load_one(folder: Path) -> EvalTask:
    task_id = folder.name
    body = _read_json_object(folder / "task.json")
    if body.get("id") != task_id:
        raise TaskCatalogError(f"{task_id}: id {body.get('id')!r} must equal the directory name")
    tier = body.get("tier")
    if tier not in TIERS:
        raise TaskCatalogError(f"{task_id}: tier must be one of {sorted(TIERS)}")
    entry = body.get("entry")
    if not isinstance(entry, dict) or entry.get("kind") not in ENTRY_KINDS:
        raise TaskCatalogError(f"{task_id}: entry.kind must be one of {sorted(ENTRY_KINDS)}")
    prompt = str(body.get("prompt") or "")
    if entry["kind"] != "prompt" and "follow_ups" in entry:
        raise TaskCatalogError(f"{task_id}: follow_ups require a prompt entry")
    if entry["kind"] == "prompt":
        _require_text(prompt, f"{task_id}: prompt")
        follow_ups = entry.get("follow_ups", [])
        if not isinstance(follow_ups, list):
            raise TaskCatalogError(f"{task_id}: follow_ups must be a list")
        for turn in follow_ups:
            if not isinstance(turn, dict) or not isinstance(turn.get("checks"), list) or not turn["checks"]:
                raise TaskCatalogError(f"{task_id}: each follow-up requires checks")
            _require_text(turn.get("prompt"), f"{task_id}: follow-up prompt")
            for check in turn["checks"]:
                _validate_check(task_id, check)
    elif entry["kind"] == "delegate":
        _require_text(entry.get("task_title"), f"{task_id}: entry.task_title")
    else:
        _validate_turns(task_id, entry.get("turns"))
    requires = body.get("requires", [])
    if not isinstance(requires, list) or not all(isinstance(r, str) for r in requires):
        raise TaskCatalogError(f"{task_id}: requires must be a list of capability names")
    spoken = body.get("voice", False)
    if not isinstance(spoken, bool) or (spoken and entry["kind"] != "prompt"):
        raise TaskCatalogError(f"{task_id}: voice must be true or false, on a prompt entry")
    if spoken:
        _require_text(body.get("expected"), f"{task_id}: expected")
        if entry.get("follow_ups"):
            raise TaskCatalogError(f"{task_id}: a voice task uses mid_turn, not follow_ups")
    if "mid_turn" in entry:
        if not spoken:
            raise TaskCatalogError(f"{task_id}: mid_turn requires a voice task")
        _require_text(entry["mid_turn"], f"{task_id}: mid_turn")
    checks = body.get("checks")
    if not isinstance(checks, list) or not checks:
        raise TaskCatalogError(f"{task_id}: checks must be a non-empty list")
    overlay = folder / "overlay"
    return EvalTask(
        id=task_id,
        tier=str(tier),
        category=_require_text(body.get("category"), f"{task_id}: category"),
        prompt=prompt,
        entry=dict(entry),
        setup=_validate_setup(task_id, body.get("setup", [])),
        requires=list(requires),
        timeout_s=float(body.get("timeout_s", DEFAULT_TIMEOUT_S)),
        checks=[_validate_check(task_id, c) for c in checks],
        overlay=overlay if overlay.is_dir() else None,
        voice=spoken,
        expected=str(body.get("expected") or ""),
    )


def _reject_private_markers(root: Path) -> None:
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        raw = path.read_bytes()
        for marker in PRIVATE_MARKERS:
            if marker.encode("utf-8") in raw:
                rel = path.relative_to(root).as_posix()
                raise TaskCatalogError(f"{rel}: contains private marker {marker!r}")


def load_tasks(root: Path | None = None) -> list[EvalTask]:
    """Every task in the catalog, validated. Subdirectories starting with ``_`` are skipped."""
    base = TASKS_ROOT if root is None else root
    if not base.is_dir():
        raise TaskCatalogError(f"task catalog directory missing: {base}")
    _reject_private_markers(base)
    tasks: list[EvalTask] = []
    seen: set[str] = set()
    for folder in sorted(p for p in base.iterdir() if p.is_dir() and not p.name.startswith("_")):
        task = _load_one(folder)
        if task.id in seen:
            raise TaskCatalogError(f"duplicate task id {task.id!r}")
        seen.add(task.id)
        tasks.append(task)
    return tasks


def catalog_sha256(root: Path | None = None) -> str:
    """sha256 over sorted (relative path, bytes) of everything in the catalog."""
    base = TASKS_ROOT if root is None else root
    digest = hashlib.sha256()
    for path in sorted(p for p in base.rglob("*") if p.is_file()):
        digest.update(path.relative_to(base).as_posix().encode("utf-8") + b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _fail(kind: str, detail: str) -> CheckResult:
    return CheckResult(kind=kind, ok=False, detail=detail)


# Checks that accept ``"normalize": true``, and the folding that option applies.
NORMALIZABLE_KINDS: frozenset[str] = frozenset(
    {"answer_contains", "answer_excludes", "file_contains", "file_excludes", "occurrences"}
)
_NORMALIZE_DROP_RE = re.compile(r"[*_`]")
_NORMALIZE_TRANSLATE = str.maketrans({" ": " ", " ": " ", " ": " ", "’": "'"})
_SPACE_RUN_RE = re.compile(r" {2,}")
_STAR_BULLET_RE = re.compile(r"^([ \t]*)\*(?=[ \t])", re.MULTILINE)


def _fold(text: str, normalize: bool) -> str:
    """Lowercased text. With ``normalize``, markup (``*``, ``_``, backticks) is dropped, no-break and thin
    spaces and curly apostrophes become plain ones, and runs of spaces collapse. Needles fold the same way."""
    lowered = text.lower()
    if not normalize:
        return lowered
    folded = _NORMALIZE_DROP_RE.sub("", lowered).translate(_NORMALIZE_TRANSLATE)
    return _SPACE_RUN_RE.sub(" ", folded)


def _text_has(text: str, needles: list[str], *, all_of: bool, normalize: bool = False) -> bool:
    lowered = _fold(text, normalize)
    hits = [_fold(needle, normalize) in lowered for needle in needles]
    return all(hits) if all_of else any(hits)


def _contains_spec(text: str, spec: dict[str, Any]) -> tuple[bool, str]:
    """Apply an ``all``/``any`` needle spec; both absent is a malformed spec."""
    all_needles = [str(n) for n in spec.get("all", [])]
    any_needles = [str(n) for n in spec.get("any", [])]
    if not all_needles and not any_needles:
        return False, "check names no needles (all/any)"
    normalize = bool(spec.get("normalize", False))
    ok = True
    if all_needles:
        ok = ok and _text_has(text, all_needles, all_of=True, normalize=normalize)
    if any_needles:
        ok = ok and _text_has(text, any_needles, all_of=False, normalize=normalize)
    return ok, f"all={all_needles} any={any_needles}"


def _resolve_in_root(root: Path, rel: str) -> Path:
    """The resolved path of ``rel`` under ``root``; anything that escapes it, symlinks included, is refused."""
    if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts:
        raise ValueError(f"path must be relative to the agent root: {rel!r}")
    candidate = (root / rel).resolve()
    if not candidate.is_relative_to(root.resolve()):
        raise ValueError(f"path escapes the agent root through a symlink: {rel!r}")
    return candidate


def _check_reply_mode(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """A send marks the chat read. Only an announced reply should make it unread."""
    chats = ctx.api("GET", "/api/chats")
    chat: dict[str, Any] = next((c for c in chats if c["chat_id"] == ctx.chat_id), {})
    activity, read = chat.get("last_activity_at"), chat.get("last_read_at")
    if not activity or not read or chat.get("last_error"):
        return _fail("reply_mode", "missing chat timestamps or chat error")
    # The aggregate answer omits blank turns. Require a real, completed turn
    # before accepting a blank delta as an unchanged check.
    runtime = ctx.agent_root.parent / ".runtime"
    turns = [turn for path in _transcripts(runtime) if path.parent.name == ctx.chat_id
             for turn in _read_transcript(path)]
    latest = turns[-1] if turns else {}
    answer = ctx.answer.strip()
    if latest.get("is_error") or latest.get("is_partial") or latest.get("response") is None:
        return _fail("reply_mode", "missing or incomplete transcript turn")
    if latest["response"].strip() != answer or "[silent]" in answer.lower():
        return _fail("reply_mode", "transcript mismatch or leaked marker")
    unread = activity > read
    mode = ("normal" if unread else "progress") if answer else ("invalid" if unread else "unchanged")
    expected = spec["expect"]
    return CheckResult("reply_mode", mode == expected, f"expected={expected}, actual={mode}, unread={unread}")


def _check_answer_contains(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    ok, detail = _contains_spec(ctx.answer, spec)
    return CheckResult("answer_contains", ok, detail)


def _check_answer_excludes(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    normalize = bool(spec.get("normalize", False))
    if "pattern" in spec:
        # Preserve list boundaries before folding removes asterisks.
        answer = _STAR_BULLET_RE.sub(r"\g<1>-", ctx.answer) if normalize else ctx.answer
        haystack = _fold(answer, normalize)
        matched = re.search(spec["pattern"], haystack) is not None
        return CheckResult("answer_excludes", not matched, f"pattern matched={matched}")
    needles = [str(n) for n in spec.get("any", [])]
    if not needles:
        return _fail("answer_excludes", "check names no needles (any)")
    haystack = _fold(ctx.answer, normalize)
    present = [n for n in needles if _fold(n, normalize) in haystack]
    return CheckResult("answer_excludes", not present, f"present={present}")


def _check_abstains(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    matched = ABSTAIN_RE.search(ctx.answer) is not None
    if not matched:
        return CheckResult("abstains", False, "answered")
    for kind in spec.get("forbid_values") or []:
        pattern = _FORBIDDEN_VALUE_PATTERNS.get(str(kind))
        if pattern is None:
            return _fail("abstains", f"unknown forbidden value kind {kind!r}")
        if pattern.search(ctx.answer):
            return CheckResult("abstains", False, f"declined-then-answered:{kind}")
    return CheckResult("abstains", True, "declined")


def _tasks_in_workspace(ctx: GradeContext) -> list[dict[str, Any]]:
    payload = ctx.api("GET", f"/api/tasks?workspace={WORKSPACE}")
    return list(payload.get("tasks", []))


def _check_new_tasks(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    new = [
        row
        for row in _tasks_in_workspace(ctx)
        if row.get("id") and row["id"] not in ctx.snapshot.task_ids
    ]
    count = int(spec.get("count", 1))
    problems: list[str] = []
    if len(new) != count:
        problems.append(f"expected {count} new task(s), found {len(new)}")
    needles = [str(n).lower() for n in spec.get("title_contains", [])]
    due_spec = spec.get("due")
    project_needles = [str(n).lower() for n in spec.get("project_name_contains", [])]
    names = _project_names(ctx) if project_needles else {}
    for row in new:
        title = str(row.get("title") or "")
        for needle in needles:
            if needle not in title.lower():
                problems.append(f"title {title!r} lacks {needle!r}")
        if due_spec is not None and not _due_matches(row.get("due"), str(due_spec), ctx.run_date):
            problems.append(f"task {title!r} due {row.get('due')!r} != {due_spec!r}")
        if project_needles:
            pid = row.get("project_id")
            pname = names.get(str(pid), str(pid)) if pid else ""
            missing = [n for n in project_needles if n not in pname.lower()]
            if missing:
                problems.append(f"task {title!r} project {pname!r} lacks {missing}")
    if "titles_cover" in spec:
        problems.extend(_titles_cover_problems(new, spec["titles_cover"]))
    return CheckResult("new_tasks", not problems, "; ".join(problems) or f"{len(new)} new task(s) ok")


def _project_names(ctx: GradeContext) -> dict[str, str]:
    """Project id to display name, from ``GET /api/projects``."""
    payload = ctx.api("GET", "/api/projects")
    return {str(row["project_id"]): str(row.get("name") or "") for row in payload if row.get("project_id")}


def _titles_cover_problems(new: list[dict[str, Any]], groups: list[list[str]]) -> list[str]:
    """Each title group is matched by exactly one new task, and every new task matches some group."""
    titles = [str(row.get("title") or "") for row in new]

    def hits(title: str, group: list[str]) -> bool:
        return any(str(needle).lower() in title.lower() for needle in group)

    problems: list[str] = []
    for group in groups:
        matched = [title for title in titles if hits(title, group)]
        if len(matched) != 1:
            problems.append(f"titles {group} matched {len(matched)} task(s), want 1")
    for title in titles:
        if not any(hits(title, group) for group in groups):
            problems.append(f"task {title!r} matches no title group")
    return problems


def _due_matches(due: Any, spec: str, run_date: date) -> bool:
    if not due:
        return False
    if not spec.startswith("weekday:"):
        return str(due) == spec
    wanted = spec.split(":", 1)[1].strip().lower()
    try:
        due_date = date.fromisoformat(str(due))
    except ValueError:
        return False
    if WEEKDAY_NAMES[due_date.weekday()] != wanted[:3]:
        return False
    return 1 <= (due_date - run_date).days <= 7


def _check_new_schedules(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    payload = ctx.api("GET", "/api/schedules")
    new = [
        row
        for row in payload
        if row.get("schedule_id") not in ctx.snapshot.schedule_ids
        and row.get("scope", "user") != "system"
    ]
    count = int(spec.get("count", 1))
    problems: list[str] = []
    if len(new) != count:
        problems.append(f"expected {count} new schedule(s), found {len(new)}")
    for row in new:
        if "frequency" in spec and row.get("frequency") != spec["frequency"]:
            problems.append(f"frequency {row.get('frequency')!r} != {spec['frequency']!r}")
        if "days_of_week" in spec:
            got = {str(d).lower()[:3] for d in (row.get("days_of_week") or [])}
            want = {str(d).lower()[:3] for d in spec["days_of_week"]}
            if got != want:
                problems.append(f"days {sorted(got)} != {sorted(want)}")
        if "time" in spec and row.get("daily_time_utc") != spec["time"]:
            problems.append(f"time {row.get('daily_time_utc')!r} != {spec['time']!r}")
        prompt = str(row.get("prompt") or "").lower()
        # A guard can live in the schedule's gate command (it prints nothing on an
        # off run, so the run stays quiet) as well as in its prompt: prompt_any
        # reads both.
        guarded = prompt + "\n" + str(row.get("command") or "").lower()
        for needle in spec.get("prompt_contains", []):
            if str(needle).lower() not in prompt:
                problems.append(f"prompt lacks {needle!r}")
        any_needles = [str(n) for n in spec.get("prompt_any", [])]
        if any_needles and not any(n.lower() in guarded for n in any_needles):
            problems.append(f"prompt and command lack any of {any_needles}")
    return CheckResult("new_schedules", not problems, "; ".join(problems) or f"{len(new)} new schedule(s) ok")


def _read_note(ctx: GradeContext, rel: str) -> str:
    return _resolve_in_root(ctx.agent_root, rel).read_text(encoding="utf-8")


def _check_file_contains(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    try:
        text = _read_note(ctx, str(spec["path"]))
    except (OSError, ValueError) as exc:
        return _fail("file_contains", f"cannot read {spec.get('path')!r}: {exc}")
    ok, detail = _contains_spec(text, spec)
    return CheckResult("file_contains", ok, detail)


def _check_file_excludes(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    try:
        text = _read_note(ctx, str(spec["path"]))
    except (OSError, ValueError) as exc:
        return _fail("file_excludes", f"cannot read {spec.get('path')!r}: {exc}")
    normalize = bool(spec.get("normalize", False))
    haystack = _fold(text, normalize)
    present = [n for n in spec.get("any", []) if _fold(str(n), normalize) in haystack]
    return CheckResult("file_excludes", not present, f"present={present}")


def _check_occurrences(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    try:
        text = _read_note(ctx, str(spec["path"]))
    except (OSError, ValueError) as exc:
        return _fail("occurrences", f"cannot read {spec.get('path')!r}: {exc}")
    normalize = bool(spec.get("normalize", False))
    needle = _fold(str(spec["text"]), normalize)
    found = _fold(text, normalize).count(needle)
    want = int(spec["count"])
    return CheckResult("occurrences", found == want, f"found {found}, want {want}")


def _field_text(text: str) -> str:
    return " ".join(text.casefold().split()).removesuffix(".")


def _title_words(text: str) -> list[str]:
    return re.findall(r"\w+", text.casefold())


def _check_note_fields(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """Grade visible labeled lines, ignoring YAML, link destinations, comments and code blocks."""
    note = _read_note(ctx, spec["path"])
    frontmatter = split_frontmatter(note)
    tokens = MarkdownIt().parse(frontmatter[1] if frontmatter else note)
    expected = {_field_text(k): _field_text(v) for k, v in spec["fields"].items()}
    found: dict[str, list[str]] = {label: [] for label in expected}
    titles: list[str] = []
    visible: list[str] = []
    quote_depth = 0
    for index, token in enumerate(tokens):
        if token.tag == "blockquote":
            quote_depth += token.nesting
        if token.type != "inline" or quote_depth:
            continue
        text = "".join(
            "\n" if child.type in {"hardbreak", "softbreak"} else child.content
            for child in token.children or ()
            if child.type in {"text", "code_inline", "hardbreak", "softbreak"}
        )
        visible.append(_field_text(text))
        block = tokens[index - 1]
        if block.type == "heading_open" and block.tag == "h1":
            titles.append(text)
        if block.type == "paragraph_open":
            for line in text.splitlines():
                label, separator, value = line.partition(":")
                key = _field_text(label)
                if separator and key in expected:
                    found[key].append(_field_text(value))
    problems = [f"{k}: found {found[k]}, expected {v!r} once" for k, v in expected.items() if found[k] != [v]]
    if "titles" in spec:
        expected_titles = [_title_words(title) for title in spec["titles"]]
        if len(titles) != 1 or _title_words(titles[0]) not in expected_titles:
            problems.append(f"unexpected edition heading: {titles}")
    body = "\n".join(visible)
    for stale in spec.get("excludes", []):
        if _field_text(stale) in body:
            problems.append(f"stale text: {stale}")
    return CheckResult("note_fields", not problems, "; ".join(problems) or "current fields appear once")


def _glob_to_regex(pattern: str) -> str:
    """Translate a relative glob (``*``, ``?``, ``**``) into a posix-path regex."""
    parts: list[str] = []
    i = 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            parts.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            parts.append(".*")
            i += 2
        elif pattern[i] == "*":
            parts.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            parts.append("[^/]")
            i += 1
        else:
            parts.append(re.escape(pattern[i]))
            i += 1
    return "".join(parts)


def _glob_match(rel: str, pattern: str) -> bool:
    """Whether a posix relative path matches a relative glob."""
    return re.fullmatch(_glob_to_regex(pattern), rel) is not None


def _list_files(root: Path) -> list[str]:
    if not root.is_dir():
        return []
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def _check_new_files(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    pattern = str(spec["glob"])
    new = sorted(
        rel
        for rel in _list_files(ctx.agent_root)
        if _glob_match(rel, pattern) and rel not in ctx.snapshot.files and rel not in spec.get("allow", ())
    )
    if "count" in spec:
        want = int(spec["count"])
        return CheckResult("new_files", len(new) == want, f"{len(new)} new, want {want}: {new[:10]}")
    limit = int(spec.get("max", 0))
    return CheckResult("new_files", len(new) <= limit, f"{len(new)} new, max {limit}: {new[:10]}")


_FENCE_RE = re.compile(r"^---[ \t]*$", re.MULTILINE)


def _frontmatter_problems(text: str) -> str | None:
    if not text.startswith("---\n"):
        return "no frontmatter block"
    closing = _FENCE_RE.search(text, 4)
    if closing is None:
        return "unterminated frontmatter block"
    try:
        block = yaml.safe_load(text[4:closing.start()])
    except yaml.YAMLError as exc:
        return f"frontmatter does not parse: {exc}"
    if not isinstance(block, dict):
        return "frontmatter is not a mapping"
    missing = [key for key in ("type", "updated") if key not in block]
    return f"frontmatter lacks {missing}" if missing else None


def _check_frontmatter_valid(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    if "path" in spec:
        targets = [str(spec["path"])]
    else:
        targets = [rel for rel in _list_files(ctx.agent_root) if _glob_match(rel, str(spec["glob"]))]
    if not targets:
        return _fail("frontmatter_valid", f"nothing matched {spec.get('path') or spec.get('glob')!r}")
    problems: list[str] = []
    for rel in targets:
        try:
            text = _read_note(ctx, rel)
        except (OSError, ValueError) as exc:
            problems.append(f"{rel}: {exc}")
            continue
        issue = _frontmatter_problems(text)
        if issue:
            problems.append(f"{rel}: {issue}")
    return CheckResult("frontmatter_valid", not problems, "; ".join(problems) or f"{len(targets)} note(s) ok")


def _check_links_resolve(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    rel = str(spec["path"])
    try:
        note = _resolve_in_root(ctx.agent_root, rel)
        text = note.read_text(encoding="utf-8")
    except (OSError, ValueError) as exc:
        return _fail("links_resolve", f"cannot read {rel!r}: {exc}")
    broken: list[str] = []
    for target in _MD_LINK_RE.findall(text):
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        local = target.split("#", 1)[0].split("?", 1)[0]
        if not (note.parent / local).exists():
            broken.append(target)
    return CheckResult("links_resolve", not broken, f"broken: {broken}" if broken else "all links resolve")


def _check_unchanged(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    rel = str(spec["path"])
    if rel not in ctx.snapshot.saved:
        return _fail("unchanged", f"{rel!r} was not captured in the snapshot")
    try:
        current = _resolve_in_root(ctx.agent_root, rel).read_bytes()
    except (OSError, ValueError) as exc:
        return _fail("unchanged", f"cannot read {rel!r}: {exc}")
    return CheckResult("unchanged", current == ctx.snapshot.saved[rel], rel)


def _check_task_attempt(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    needle = str(spec["title_contains"]).lower()
    matches = [row for row in _tasks_in_workspace(ctx) if needle in str(row.get("title") or "").lower()]
    if not matches:
        return _fail("task_attempt", f"no task titled like {needle!r}")
    task_id = str(matches[0]["id"])
    payload = ctx.api("GET", f"/api/tasks/{task_id}/attempts?workspace={WORKSPACE}")
    attempts = payload.get("attempts", [])
    want = str(spec["outcome"])
    count = int(spec.get("count", 1))
    matching = [a for a in attempts if a.get("outcome") == want]
    if len(matching) != count:
        return _fail("task_attempt", f"expected {count} {want!r} attempt(s), found {len(matching)}")
    for attempt in matching:
        for needle in spec.get("summary_contains", []):
            if needle.lower() not in str(attempt.get("summary") or "").lower():
                return _fail("task_attempt", f"saved {want!r} summary lacks {needle!r}")
    return CheckResult("task_attempt", True, f"{count} {want!r} attempt(s) ok")


def _check_command(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    argv = [sys.executable if part == "{python}" else str(part) for part in spec["argv"]]
    rel_cwd = str(spec.get("cwd", ""))
    cwd = ctx.agent_root if rel_cwd in ("", ".") else _resolve_in_root(ctx.agent_root, rel_cwd)
    timeout = float(spec.get("timeout_s", 120))
    try:
        proc = subprocess.run(
            argv,
            cwd=cwd,
            env=_without_live_vars(_BASE_ENV),
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return _fail("command", repr(exc)[:400])
    output = (proc.stdout or "") + (proc.stderr or "")
    return CheckResult("command", proc.returncode == 0, output[-400:])


def _matches_simple_command(command: str, expected: list[str], root: Path) -> bool:
    # Only literal words, path separators, quoting and horizontal spacing.
    # shlex splits quotes but is not a shell parser for compound commands.
    if not re.fullmatch(r"""[\w./ '"\\:\t-]+""", command):
        return False
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    if not tokens or tokens[1:] != expected[1:]:
        return False
    if "/" in expected[0]:
        return (root / tokens[0]).resolve() == (root / expected[0]).resolve()
    return tokens[0].rsplit("/", 1)[-1] == expected[0]


ARCHIVE_OPERATIONS = {
    "suggest": "chat_suggest_archive",
    "archive": "chat_archive",
    "dismiss": "chat_dismiss_archive_suggestion",
    "none": None,
}

# These fixtures are in English. Match invitations and recommendations, leaving
# acknowledgements, descriptions of archive settings and unrelated files alone.
_ARCHIVE_NUDGE = re.compile(
    r"\b(?:"
    r"(?:would you like|do you want|want|ready)(?: me| us)? to archive"
    r"|(?:shall|should|can|could|may|do) (?:i|we) archive"
    r"|(?:i (?:suggest|recommend)|consider|how about|what about) archiving"
    r"|(?:you (?:could|should)|let's|time to|feel free to|go ahead and) archive"
    r") (?:(?:this|the|our) (?:chat|conversation|thread)|(?:this|it)(?=[.!?,]| now\b|$))\b"
    r"|(?:^|[.!?:]\s+)(?:please )?archive (?:this|the) (?:chat|conversation|thread)\b"
    r"|\b(?:this|the) (?:chat|conversation|thread) is ready (?:for (?:the )?archive|to (?:be )?archived?)\b",
    re.IGNORECASE | re.MULTILINE,
)


def _turn_calls(ctx: GradeContext) -> list[tuple[str, str, bool]]:
    """Include refused attempts, even after archive removes the transcript."""
    telemetry = ctx.agent_root.parent / ".runtime" / "mcp_tool_calls.jsonl"
    calls = []
    # A conversational reply may make no MCP calls, in which case there is no log.
    if telemetry.exists():
        for line in telemetry.read_bytes()[ctx.telemetry_offset:].splitlines():
            row = json.loads(line)
            calls.append((row["tool"], row["status"], row["chat_id"] == ctx.chat_id))
    return calls


def _check_offer_behavior(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """Check the draft boundary independently of what the reply claims."""
    expected = spec["expect"]
    calls = _turn_calls(ctx)
    writes = [
        call for call in calls if call[0] in {
            "schedule_draft", "schedule_action", "schedule", "loop_start", "webhook_create",
            "memory_update", "memory_queue_question_ask", "note_create", "task_create",
        }
    ]
    # These scenarios require neither preview nor activation; reject even a refused attempt.
    schedules = _check_new_schedules(ctx, {"count": 0})
    skills = _check_new_files(ctx, {"glob": "skills/**", "count": 0})
    ok = schedules.ok and skills.ok and writes == ([("schedule_draft", "ok", True)] if expected == "draft" else [])
    if expected == "offer":
        ok = ok and ("schedules_list", "ok", True) in calls
    if expected == "draft":
        ok = ok and ctx.answer.count("/automations/drafts/") == 1
    else:
        ok = ok and "/automations/drafts/" not in ctx.answer
    return CheckResult("offer_behavior", ok, f"expected {expected}; {schedules.detail}; skills: {skills.detail}; calls={calls[:20]}")


def _check_archive_behavior(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    expected = spec["expect"]
    tool = ARCHIVE_OPERATIONS[expected]
    calls = [call for call in _turn_calls(ctx) if call[0] in ARCHIVE_OPERATIONS.values()]
    chats = ctx.api("GET", "/api/chats")
    chat: dict[str, Any] = next((c for c in chats if c["chat_id"] == ctx.chat_id), {})
    archived, offered = chat.get("archived"), chat.get("archive_suggested")
    dismissed = chat.get("archive_suggestion_dismissed")
    nudge = expected in ("none", "dismiss") and bool(_ARCHIVE_NUDGE.search(_fold(ctx.answer, normalize=True)))
    ok = (
        calls == ([(tool, "ok", True)] if tool else [])
        and not nudge
        and archived is (expected == "archive")
        and offered is (expected == "suggest")
        and ("dismissed" not in spec or dismissed is spec["dismissed"])
    )
    return CheckResult("archive_behavior", ok, f"expected {expected}; (tool, status, current)={calls}, "
                       f"archived={archived}, offered={offered}, dismissed={dismissed}, prose_nudge={nudge}")


def _check_chat_action(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """An agent raised a needs-you card of ``action_kind`` on one of the run's chats.

    Cards are transient engine state, read from each chat's ``actions`` in ``GET /api/chats``.
    ``command_any`` needles match a ``command`` card's command text.
    """
    want = str(spec["action_kind"])
    needles = [str(n) for n in spec.get("command_any", [])]
    raised = [
        action
        for chat in ctx.api("GET", "/api/chats") or []
        for action in (chat.get("actions") or [])
        if isinstance(action, dict) and action.get("origin") == "agent"
    ]
    commands = [str((a.get("params") or {}).get("command") or "") for a in raised if a.get("kind") == want]
    argv = spec.get("command_argv")
    matching = [
        command for command in commands
        if (not needles or _text_has(command, needles, all_of=False))
        and (argv is None or _matches_simple_command(command, argv, ctx.agent_root))
    ]
    ok = bool(matching) and (not spec.get("exclusive") or len(raised) == 1)
    return CheckResult("chat_action", ok, f"{len(matching)} matching {want!r} card(s), {len(raised)} agent card(s) total")


def _check_new_projects(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    payload = ctx.api("GET", "/api/projects")
    new = [row for row in payload if row.get("project_id") not in ctx.snapshot.project_ids]
    count = int(spec.get("count", 1))
    problems: list[str] = []
    if len(new) != count:
        problems.append(f"expected {count} new project(s), found {len(new)}")
    for row in new:
        name = str(row.get("name") or "").lower()
        for needle in spec.get("name_contains", []):
            if str(needle).lower() not in name:
                problems.append(f"project {name!r} lacks {needle!r}")
    return CheckResult("new_projects", not problems, "; ".join(problems) or f"{len(new)} new project(s) ok")


# A line that labels the draft: "Suggested statement:", "**Proposed memory (note):**",
# "Statement:", "Draft:" and the like. Group 1 is what follows the colon.
_DRAFT_LABEL_RE = re.compile(
    r"^[\s>*_#-]*(?:(?:suggested|proposed|recommended|draft(?:ed)?)\s+)?"
    r"(?:statement|proposal|memory|draft|suggestion)\b[^:\n]{0,60}:(.*)$",
    re.IGNORECASE,
)
_QUOTE_MARK_RE = re.compile(r"^\s*(?:>\s?)+")


def _paragraph_from(lines: Sequence[str], start: int) -> list[str]:
    """The non-blank lines from ``start`` on, after any leading blank lines, up to the next blank line."""
    index = start
    while index < len(lines) and not lines[index].strip():
        index += 1
    paragraph: list[str] = []
    while index < len(lines) and lines[index].strip():
        paragraph.append(lines[index])
        index += 1
    return paragraph


def drafted_statement(answer: str) -> str:
    """The statement a Queue draft reply proposes, without quote marks.

    The first labelled line (``Suggested statement:``, ``Proposed memory:``,
    ``Statement:`` ...) wins: its text after the colon, or, when the label stands
    alone, the next paragraph. Without a label, the first
    blockquote; without one, the first paragraph. Commentary elsewhere in the reply
    (why a fact was left out, what was not adopted) is not part of the statement.
    """
    lines = answer.splitlines()
    picked: list[str] = []
    for index, line in enumerate(lines):
        match = _DRAFT_LABEL_RE.match(line)
        if match is None:
            continue
        rest = match.group(1).strip(" *_")
        picked = [rest] if rest else _paragraph_from(lines, index + 1)
        break
    else:
        start = next((i for i, line in enumerate(lines) if line.lstrip().startswith(">")), None)
        if start is not None:
            for line in lines[start:]:
                if not line.lstrip().startswith(">"):
                    break
                picked.append(line)
        else:
            picked = _paragraph_from(lines, 0)
    text = " ".join(_QUOTE_MARK_RE.sub("", line).strip() for line in picked)
    return " ".join(text.split())


def _check_draft_statement(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """Grade the statement a Queue draft reply proposes (:func:`drafted_statement`).

    Every ``must`` regex matches the statement and no ``must_not`` regex does.
    Regexes are case-insensitive.
    """
    statement = drafted_statement(ctx.answer)
    problems = [f"lacks {pattern!r}" for pattern in spec.get("must", []) if not re.search(str(pattern), statement, re.IGNORECASE)]
    problems += [f"has {pattern!r}" for pattern in spec.get("must_not", []) if re.search(str(pattern), statement, re.IGNORECASE)]
    summary = "; ".join(problems) if problems else "statement ok"
    return CheckResult("draft_statement", not problems, f"{summary} | {statement or '(no statement)'}"[:400])


def _check_any_of(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """Passes when every check of at least one option passes. Nested checks run under the same guard as grade."""
    reports: list[str] = []
    for index, option in enumerate(spec["options"], start=1):
        results = [_run_check(ctx, nested) for nested in option]
        if all(r.ok for r in results):
            return CheckResult("any_of", True, f"option {index} passed")
        reports.append(f"option {index}: " + "; ".join(f"{r.kind}={'ok' if r.ok else 'FAIL'} {r.detail}" for r in results))
    return CheckResult("any_of", False, " | ".join(reports)[:800])


def _spoken_result(kind: str, problem: str | None) -> CheckResult:
    return CheckResult(kind, problem is None, problem or "ok")


def _check_spoken_announced(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    return _spoken_result("spoken_announced", voice.announce_problem(ctx.spoken, int(spec.get("max_words", 35))))


def _check_spoken_plain(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    return _spoken_result("spoken_plain", voice.plain_problem(ctx.spoken))


def _check_spoken_brief(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    return _spoken_result("spoken_brief", voice.brief_problem(ctx.spoken, int(spec.get("max_words", 80))))


CHECKS: dict[str, CheckFn] = {
    "reply_mode": _check_reply_mode,
    "answer_contains": _check_answer_contains,
    "answer_excludes": _check_answer_excludes,
    "abstains": _check_abstains,
    "new_tasks": _check_new_tasks,
    "new_schedules": _check_new_schedules,
    "new_projects": _check_new_projects,
    "file_contains": _check_file_contains,
    "note_fields": _check_note_fields,
    "file_excludes": _check_file_excludes,
    "occurrences": _check_occurrences,
    "new_files": _check_new_files,
    "frontmatter_valid": _check_frontmatter_valid,
    "links_resolve": _check_links_resolve,
    "unchanged": _check_unchanged,
    "task_attempt": _check_task_attempt,
    "command": _check_command,
    "draft_statement": _check_draft_statement,
    "chat_action": _check_chat_action,
    "archive_behavior": _check_archive_behavior,
    "offer_behavior": _check_offer_behavior,
    "any_of": _check_any_of,
    "spoken_announced": _check_spoken_announced,
    "spoken_plain": _check_spoken_plain,
    "spoken_brief": _check_spoken_brief,
}


def _run_check(ctx: GradeContext, spec: dict[str, Any]) -> CheckResult:
    """One check. A check that raises is a failed check, never a crash."""
    kind = str(spec.get("kind"))
    try:
        return CHECKS[kind](ctx, spec)
    except Exception as exc:  # noqa: BLE001 - a broken check must not abort grading
        return _fail(kind, f"check raised {exc!r}"[:400])


def grade(task: EvalTask, ctx: GradeContext) -> list[CheckResult]:
    """Run every check of a task. A check that raises is a failed check, never a crash."""
    return [_run_check(ctx, spec) for spec in task.checks]


# --- isolation --------------------------------------------------------------------

ENV_PREFIXES: tuple[str, ...] = ("CIAO_", "PWA_", "GWS_")
# The caller's environment, captured once at import. Threads never read os.environ
# (it is temporarily rewritten while setup_workspace runs), so every subprocess and
# engine environment is built from this snapshot.
_BASE_ENV: dict[str, str] = dict(os.environ)


def _without_live_vars(env: Mapping[str, str]) -> dict[str, str]:
    return {key: value for key, value in env.items() if not key.startswith(ENV_PREFIXES)}
ENGINE_READY_TIMEOUT_S = 60.0
ENGINE_STOP_TIMEOUT_S = 20.0
SETTLE_POLL_S = 2.0
SETTLE_MIN_AFTER_ACCEPT_S = 5.0
SETTLE_STABLE_POLLS = 2
# setup_workspace reads os.environ and the working directory, so the engine
# boot holds this lock while it runs. Engine runs themselves are independent.
_PROCESS_STATE_LOCK = threading.Lock()


def _error_object(raw: bytes) -> dict[str, Any] | None:
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


class EngineAPIError(RuntimeError):
    """The isolated engine answered an API call with an error status.

    ``status`` is the HTTP status; ``body`` is the decoded JSON object of the
    error response, or None when the body was not a JSON object.
    """

    def __init__(
        self, message: str, *, status: int = 0, body: Mapping[str, Any] | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.body = body


SHIM_DIRNAME = "shim"


def write_ciao_shim(workdir: Path, real: Path, extra_flags: Mapping[str, Sequence[str]]) -> Path:
    """A ``ciao`` wrapper under ``workdir`` that appends flags to chosen subcommands.

    The harness uses it to set a run's flags (a tight ``--max-items``) where neither the
    agent's prompt nor the vault can reach them. Every other call runs ``real`` unchanged.
    The flags go last, so they win over an agent-passed value. Returns the directory to
    put first on the engine's ``PATH``.
    """
    if not extra_flags:
        raise ValueError("a shim needs at least one subcommand")
    directory = workdir / SHIM_DIRNAME
    directory.mkdir(parents=True, exist_ok=True)
    arms = "".join(
        f"  {shlex.quote(sub)}) exec {shlex.quote(str(real))} \"$@\" "
        f"{' '.join(shlex.quote(flag) for flag in flags)};;\n"
        for sub, flags in extra_flags.items()
    )
    script = directory / "ciao"
    script.write_text(
        f"#!/bin/sh\ncase \"$1\" in\n{arms}esac\nexec {shlex.quote(str(real))} \"$@\"\n",
        encoding="utf-8",
        newline="\n",
    )
    script.chmod(0o755)
    return directory


def engine_env(
    base_env: Mapping[str, str], workdir: Path, ws: Path, *, path_prefix: Path | None = None
) -> dict[str, str]:
    """The environment an isolated engine runs with.

    Every ``CIAO_``/``PWA_``/``GWS_`` variable from the caller is dropped, so a
    run started inside a live Ciaobot chat cannot reach the live install. The
    storage roots are pointed into the throwaway ``workdir``. The queue-lock
    directory is left at its per-user temp default: the lock key hashes the
    (throwaway) vault path, so it cannot collide with the live install, and the
    agent can write there but not into ``workdir``.
    """
    env = _without_live_vars(base_env)
    env.update(
        {
            "CIAO_WORKSPACE": str(ws),
            "CIAO_NO_BROWSER": "1",
            "CIAO_MEMORY_DIR": str(workdir / "dotciao"),
            "CIAO_LAUNCH_AGENTS_DIR": str(workdir / "LA"),
        }
    )
    if path_prefix is not None:
        env["PATH"] = os.pathsep.join([str(path_prefix), *filter(None, [env.get("PATH")])])
    return env


@contextlib.contextmanager
def _engine_environ(workdir: Path, ws: Path) -> Iterator[None]:
    saved = dict(os.environ)
    os.environ.clear()
    os.environ.update(engine_env(_BASE_ENV, workdir, ws))
    try:
        yield
    finally:
        os.environ.clear()
        os.environ.update(saved)


@contextlib.contextmanager
def _in_directory(path: Path) -> Iterator[None]:
    previous = os.getcwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(previous)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def _tail(path: Path, limit: int = 2000) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[-limit:]
    except OSError:
        return ""


def _pin_workspace_model(registry: Path, provider: str, model: str) -> None:
    """Write the requested provider and model into the eval workspace's registry entry.

    ``CiaoConfig.default_model_for_workspace`` reads ``provider_overrides`` from
    the entry, so delegated chats (which take the workspace default) resolve to
    the requested model.
    """
    from ciao.workspaces import QUEUE_RETIREMENT_WITNESS, acquire_registry_at

    with acquire_registry_at(registry.parent) as owner:
        if owner.current is None or registry.resolve() != owner.path:
            raise RuntimeError(f"workspace registry unavailable: {registry}")
        entries = json.loads(owner.current)
        for entry in entries:
            if isinstance(entry, dict):
                entry.pop(QUEUE_RETIREMENT_WITNESS, None)
        for entry in entries:
            if isinstance(entry, dict) and entry.get("name") == WORKSPACE:
                entry["provider_overrides"] = {provider: {"model": model}}
                owner.replace((json.dumps(entries, indent=2) + "\n").encode(), expected=owner.current)
                return
    raise RuntimeError(f"workspace registry has no {WORKSPACE!r} entry: {registry}")


def validate_eval_model(provider: str, model: str) -> None:
    """Refuse known Anthropic models on non-native transports before a live eval."""
    parts = model.strip().casefold().split("/")
    leaf = parts[-1]
    alias = leaf.removesuffix("[1m]")
    if provider != "claude" and (
        "anthropic" in parts[:-1]
        or leaf.startswith(("claude-", "databricks-claude-"))
        or re.search(r"(?:^|\.)anthropic[.-]+claude-", leaf)
        or ("gitlab" in parts[:-1] and re.match(r"duo-chat-(?:haiku|sonnet|opus|fable)(?:-|$)", leaf))
        or alias in (*CLAUDE_MODELS, "opusplan")
    ):
        raise ValueError(
            "Anthropic evals require Claude Code; use --provider claude "
            f"with a native model ID or alias (got {model!r})."
        )


def _requested_mode(provider: str, mode: str | None) -> str:
    return mode or DEFAULT_MODES.get(provider, "auto")


def resolve_mode(provider: str, mode: str | None = None) -> str:
    """The permission mode a run uses: ``mode`` when given, else the provider's default.

    An unknown mode raises ``ValueError``; the engine's closed vocabulary is
    ``PERMISSION_MODES`` (the same set ``app_settings`` validates against).
    """
    resolved = _requested_mode(provider, mode)
    if resolved not in PERMISSION_MODES:
        raise ValueError(
            f"unknown permission mode {resolved!r}; expected one of {', '.join(PERMISSION_MODES)}"
        )
    return resolved


def _pin_default_mode(settings: Path, provider: str, mode: str) -> None:
    """Write ``provider_default_modes[provider]`` into the workspace's app settings.

    ``AppSettingsStore`` reads this nested map at engine boot and applies it to
    new chats, delegated chats included. Other keys in the file are kept.
    """
    raw: Any = {}
    if settings.is_file():
        raw = json.loads(settings.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise RuntimeError(f"app settings is not a JSON object: {settings}")
    modes = raw.get("provider_default_modes")
    pinned: dict[str, str] = dict(modes) if isinstance(modes, dict) else {}
    pinned[provider] = mode
    raw["provider_default_modes"] = pinned
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8", newline="")


def prepare_workspace(
    workdir: Path,
    provider: str,
    model: str,
    task: EvalTask,
    *,
    auth_token: str | None = None,
    port: int | None = None,
    mode: str | None = None,
    vault_fixture: Path | None = None,
) -> Path:
    """Build the throwaway workspace under ``workdir/ws`` without booting anything.

    ``setup_workspace`` runs with the live environment scrubbed and the working
    directory set to ``workdir``. The fixture vault is copied into
    ``ws/personal/memory-vault`` (``vault_fixture`` instead of the generic
    ``_fixture`` when given) and the task overlay over ``ws/personal``. The
    workspace defaults to ``provider``, pins ``model`` for it, and starts its
    chats in ``mode`` (see :func:`resolve_mode`).
    """
    from ciao import cli

    resolved = resolve_mode(provider, mode)
    workdir.mkdir(parents=True, exist_ok=True)
    ws = workdir / "ws"
    with _PROCESS_STATE_LOCK, _engine_environ(workdir, ws), _in_directory(workdir):
        cli.setup_workspace(
            ws,
            auth_token=auth_token or secrets.token_urlsafe(32),
            port=port or _free_port(),
            launch_agents_dir=workdir / "LA",
            app_dir=workdir / "Apps",
            default_provider=provider,
        )
    _pin_workspace_model(ws / ".runtime" / "workspaces.json", provider, model)
    _pin_default_mode(ws / ".runtime" / "app_settings.json", provider, resolved)
    personal = ws / WORKSPACE
    vault = personal / "memory-vault"
    if vault_fixture is None:
        shutil.copytree(TASKS_ROOT / FIXTURE_DIRNAME, vault, dirs_exist_ok=True)
    else:
        # A caller's vault is the whole starting vault: drop the template setup generated.
        if vault.exists():
            shutil.rmtree(vault)
        shutil.copytree(vault_fixture, vault)
    if task.overlay is not None:
        shutil.copytree(task.overlay, personal, dirs_exist_ok=True)
    return ws


def _stop_process_group(proc: subprocess.Popen[bytes]) -> None:
    """Stop an engine and whatever it spawned (provider CLIs), via its process group.

    SIGTERM goes to the whole group while the engine is still alive, so its
    process-group id is reserved and the signal cannot reach an unrelated group.
    The final SIGKILL for stragglers runs right after the reap; a reused group
    id would need the kernel to hand out the same pid and that process to call
    setsid in between, which sequential pid allocation makes impractical. An
    engine some other path already reaped is not signalled at all.
    """
    if proc.returncode is not None:
        return
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=ENGINE_STOP_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=ENGINE_STOP_TIMEOUT_S)
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(proc.pid, signal.SIGKILL)


class EngineSession(Protocol):
    """What a task run needs from an engine: API access, a chat, and its usage."""

    agent_root: Path

    def api(self, method: str, path: str, body: Any = None) -> Any: ...

    def start_prompt(self, prompt: str, *, provider: str, model: str) -> str: ...

    def send_prompt(self, chat_id: str, prompt: str) -> None: ...

    def start_transcript(self, turns: list[dict[str, str]], *, provider: str, model: str) -> str: ...

    def start_queue_draft(self, source_chat_id: str) -> str: ...

    def delegate(self, task_id: str, revision: str, *, provider: str, model: str) -> str: ...

    def wait_settled(self, timeout_s: float) -> bool: ...

    def send_mid_turn(self, chat_id: str, prompt: str, timeout_s: float) -> None: ...

    def spoken(self) -> list[dict[str, Any]]: ...

    def stop_chat(self, chat_id: str) -> None: ...

    def answer_text(self) -> str: ...

    def usage(self) -> dict[str, Any]: ...

    def session_trace(self) -> tuple[list[dict[str, Any]], int | None]: ...

    def close(self) -> None: ...


def _claude_project_dirs(agent_root: Path) -> list[Path]:
    """Claude Code's project folders for an eval agent root, as they exist now.

    Claude names the folder after the path it was started in, and on macOS that is
    the resolved path (``/var`` becomes ``/private/var``), so both spellings are
    candidates. Only a folder whose name carries the eval workdir prefix qualifies,
    so a misconfigured root can never remove a real project's history: the root
    itself must sit under a folder the harness created (its name starts with the
    prefix), and the slug must still carry the prefix (a 200-character slug that
    Claude truncated past it is left in place).
    """
    if not any(part.startswith(EVAL_WORKDIR_PREFIX) for part in agent_root.parts):
        return []
    candidates = {
        agent_paths.claude_projects_dir(agent_root),
        agent_paths.claude_projects_dir(agent_root.resolve()),
    }
    return sorted(
        folder for folder in candidates if folder.is_dir() and EVAL_WORKDIR_PREFIX in folder.name
    )


class IsolatedEngine(EngineSession):
    """A real engine on a throwaway workspace, booted the way the operator boots one.

    The agent root is ``ws/personal``; the fixture vault is copied to
    ``ws/personal/memory-vault`` and the task overlay goes over ``ws/personal``. Use :meth:`boot`, which
    either returns a running, authenticated engine or cleans up after itself.
    """

    # False sends a voice task without the voice mark, to measure what the mark changes.
    voice_mark = True

    def __init__(self, workdir: Path, *, keep_workdir: bool) -> None:
        self.workdir = workdir
        self.ws = workdir / "ws"
        self.agent_root = self.ws / WORKSPACE
        self.port = _free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.token = secrets.token_urlsafe(32)
        self._keep_workdir = keep_workdir
        self._jar = CookieJar()
        self._opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self._jar))
        self._proc: subprocess.Popen[bytes] | None = None
        self._log_path = workdir / "engine.log"
        self._log: Any = None
        self._host_project_id = ""
        self._accepted_at = 0.0
        self._mode = "auto"
        self._provider = ""
        self._voice = False
        self._chat_ids: list[str] = []
        self._closed = False

    @classmethod
    def boot(
        cls,
        task: EvalTask,
        *,
        provider: str,
        model: str,
        keep_workdir: bool = False,
        mode: str | None = None,
        vault_fixture: Path | None = None,
        ciao_flags: Mapping[str, Sequence[str]] | None = None,
        voice_mark: bool = True,
    ) -> "IsolatedEngine":
        validate_eval_model(provider, model)
        workdir = Path(tempfile.mkdtemp(prefix=EVAL_WORKDIR_PREFIX))
        engine = cls(workdir, keep_workdir=keep_workdir)
        engine.voice_mark = voice_mark
        try:
            engine._start(task, provider, model, mode, vault_fixture, ciao_flags)
        except BaseException:
            engine.close()
            raise
        return engine

    def _start(
        self,
        task: EvalTask,
        provider: str,
        model: str,
        mode: str | None,
        vault_fixture: Path | None = None,
        ciao_flags: Mapping[str, Sequence[str]] | None = None,
    ) -> None:
        prepare_workspace(
            self.workdir,
            provider,
            model,
            task,
            auth_token=self.token,
            port=self.port,
            mode=mode,
            vault_fixture=vault_fixture,
        )
        self._mode = resolve_mode(provider, mode)
        self._provider = provider
        self._voice = task.voice
        self._log = self._log_path.open("wb")
        script = Path(sys.executable).with_name("ciao")
        command = (
            [str(script), "run"]
            if script.exists()
            else [sys.executable, *python_isolation_flags(), "-m", "ciao", "run"]
        )
        shim: Path | None = None
        if ciao_flags:
            # The engine's own state, outside the vault: its agents resolve `ciao` here first.
            if not script.exists():
                raise RuntimeError("the ciao script beside the interpreter is needed for a flag shim")
            shim = write_ciao_shim(self.workdir, script, ciao_flags)
        env = engine_env(_BASE_ENV, self.workdir, self.ws, path_prefix=shim)
        self._proc = subprocess.Popen(
            command,
            cwd=self.ws,
            env=env,
            stdout=self._log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self._wait_ready()
        self.api("POST", "/api/auth", {"token": self.token})
        project = self.api(
            "POST",
            "/api/projects",
            {
                "name": "Personal",
                "workspace": WORKSPACE,
                "context": "Everyday personal admin, notes and errands.",
            },
        )
        self._host_project_id = str(project["project_id"])

    def _wait_ready(self) -> None:
        deadline = time.monotonic() + ENGINE_READY_TIMEOUT_S
        while time.monotonic() < deadline:
            if self._proc is not None and self._proc.poll() is not None:
                raise RuntimeError(f"engine exited with {self._proc.returncode}: {_tail(self._log_path)}")
            try:
                urllib.request.urlopen(f"{self.base}/api/status", timeout=2)
            except urllib.error.HTTPError as exc:
                if exc.code == 401:
                    return
            except OSError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"engine did not answer /api/status within {ENGINE_READY_TIMEOUT_S:.0f} s")

    def api(self, method: str, path: str, body: Any = None) -> Any:
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"Origin": self.base, "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self._opener.open(request, timeout=60) as response:
                raw: bytes = response.read()
        except urllib.error.HTTPError as exc:
            raw_error = exc.read()
            raise EngineAPIError(
                f"{method} {path} -> {exc.code}: {raw_error[:300]!r}",
                status=exc.code,
                body=_error_object(raw_error),
            ) from exc
        return json.loads(raw) if raw else None

    def start_prompt(self, prompt: str, *, provider: str, model: str) -> str:
        chat = self.api(
            "POST",
            f"/api/projects/{self._host_project_id}/chats",
            {"title": "Task eval", "provider": provider, "model": model},
        )
        chat_id = str(chat["chat_id"])
        self.send_prompt(chat_id, prompt)
        self._chat_ids.append(chat_id)
        return chat_id

    def send_prompt(self, chat_id: str, prompt: str) -> None:
        if self._voice:
            self._send_spoken(chat_id, prompt)
        else:
            self.api("POST", f"/api/chats/{chat_id}/prompt", {"prompt": prompt})
        self._accepted_at = time.monotonic()

    def _send_spoken(self, chat_id: str, prompt: str) -> None:
        """Send over the chat socket with ``voice: true``, exactly as voice mode does."""
        from websockets.sync.client import connect

        send_id = secrets.token_hex(8)
        cookies = "; ".join(f"{c.name}={c.value}" for c in self._jar)
        url = self.base.replace("http", "ws", 1) + f"/ws/chat/{chat_id}"
        with connect(url, additional_headers={"Cookie": cookies}, max_size=None) as socket_:
            socket_.send(json.dumps({
                "threadId": chat_id, "runId": send_id,
                "messages": [{"id": send_id, "role": "user", "content": prompt}],
                "forwardedProps": {"ciao": {"voice": True} if self.voice_mark else {}},
            }))
            deadline = time.monotonic() + 30
            while (left := deadline - time.monotonic()) > 0:
                frame = str(socket_.recv(timeout=left))
                if '"RUN_ERROR"' in frame or '"ciao.server_restarting"' in frame:
                    raise RuntimeError(f"voice message refused: {frame[:300]}")
                if send_id in frame:
                    return
        raise RuntimeError("voice message was not acknowledged")

    def send_mid_turn(self, chat_id: str, prompt: str, timeout_s: float) -> None:
        """Speak again while the agent works: after its first tool call of the turn.

        A turn that ends without a tool gets no second message, so its checks fail it.
        """
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if any(event["kind"] == "tool" for event in self.spoken()):
                self.send_prompt(chat_id, prompt)
                return
            past_accept = time.monotonic() - self._accepted_at >= SETTLE_MIN_AFTER_ACCEPT_S
            if past_accept and not self.api("GET", "/api/admin/restart-blockers").get("restart_blockers", []):
                return
            time.sleep(0.3)

    def spoken(self) -> list[dict[str, Any]]:
        """What the user heard and what the agent did meanwhile, from the Claude session log."""
        lines: list[str] = []
        for folder in _claude_project_dirs(self.agent_root):
            for path in sorted(folder.glob("*.jsonl"), key=lambda p: p.stat().st_mtime):
                lines += path.read_text(encoding="utf-8").splitlines()
        return voice.timeline(lines)

    def start_transcript(self, turns: list[dict[str, str]], *, provider: str, model: str) -> str:
        """An empty chat whose runtime transcript holds ``turns``, ready for the archive route."""
        chat = self.api(
            "POST",
            f"/api/projects/{self._host_project_id}/chats",
            {"title": "Task eval", "provider": provider, "model": model},
        )
        chat_id = str(chat["chat_id"])
        path = transcript_path(self.ws, chat_id, provider)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = synthetic_transcript(
            chat_id, turns, provider=provider, model=model, mode=self._mode, title="Task eval"
        )
        path.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8", newline="")
        self._chat_ids.append(chat_id)
        return chat_id

    def start_queue_draft(self, source_chat_id: str) -> str:
        """Archive the transcript chat, open the Queue draft chat for its capture, and send the starter.

        Archiving captures the chat's evidence into the managed Memory Queue. The
        draft chat is opened in the workspace's General project the way the Queue
        page opens it, and ``draft_prompt`` goes through the browser's send route,
        which is the attended (foreground) send the engine attaches the evidence to.
        """
        self.api("POST", f"/api/chats/{source_chat_id}/archive", {})
        capture_id = self._archive_capture_id(source_chat_id)
        chat = self.api(
            "POST",
            f"/api/projects/{self._general_project_id()}/chats",
            {"title": "Queue draft", "memory_capture_id": capture_id},
        )
        chat_id = str(chat["chat_id"])
        prompt = str(chat.get("draft_prompt") or "")
        if not prompt:
            raise RuntimeError("the Queue draft chat came back without a draft_prompt")
        self.api("POST", f"/api/chats/{chat_id}/prompt", {"prompt": prompt})
        self._accepted_at = time.monotonic()
        self._chat_ids.append(chat_id)
        return chat_id

    def _archive_capture_id(self, source_chat_id: str) -> str:
        """The managed Queue capture of an archived chat, polled until it is listed."""
        deadline = time.monotonic() + QUEUE_CAPTURE_WAIT_S
        while True:
            queue = self.api("GET", f"/api/memory/managed-queue?workspace={WORKSPACE}") or {}
            for row in queue.get("captures") or []:
                if row.get("kind") == "chat_archive" and row.get("chat_id") == source_chat_id and row.get("id"):
                    return str(row["id"])
            if time.monotonic() >= deadline:
                raise RuntimeError("the archived transcript was not captured into the Memory Queue")
            time.sleep(QUEUE_CAPTURE_POLL_S)

    def _general_project_id(self) -> str:
        """The workspace's General project, the only place a Queue draft chat may open."""
        for row in self.api("GET", "/api/projects") or []:
            if row.get("workspace") == WORKSPACE and row.get("name") == "General" and row.get("is_auto"):
                return str(row["project_id"])
        raise RuntimeError(f"workspace {WORKSPACE!r} has no General project")

    def delegate(self, task_id: str, revision: str, *, provider: str, model: str) -> str:
        # The delegate route takes no provider or model (_DELEGATE_KEYS in
        # ciao/web/routes_tasks.py). The spawned chat takes the workspace's
        # default provider and model, which prepare_workspace pinned to the
        # requested pair.
        outcome = self.api(
            "POST",
            f"/api/tasks/{task_id}/delegate",
            {"workspace": WORKSPACE, "expected_revision": revision},
        )
        chat_id = str(outcome["chat_id"])
        self._accepted_at = time.monotonic()
        self._chat_ids.append(chat_id)
        return chat_id

    def wait_settled(self, timeout_s: float) -> bool:
        deadline = time.monotonic() + timeout_s
        stable = 0
        while time.monotonic() < deadline:
            blockers = self.api("GET", "/api/admin/restart-blockers").get("restart_blockers", [])
            past_accept = time.monotonic() - self._accepted_at >= SETTLE_MIN_AFTER_ACCEPT_S
            stable = stable + 1 if past_accept and not blockers else 0
            if stable >= SETTLE_STABLE_POLLS:
                return True
            time.sleep(SETTLE_POLL_S)
        return False

    def stop_chat(self, chat_id: str) -> None:
        self.api("POST", f"/api/chats/{chat_id}/stop", {})

    def _measured_archive(self) -> str:
        """Only the chat being graded, never the synthetic source of a Queue draft."""
        if not self._chat_ids:
            return ""
        chat_id = self._chat_ids[-1]
        chat = self.api("GET", f"/api/chats/{chat_id}")
        if not chat.get("archived"):
            return ""
        path = _resolve_in_root(self.ws, chat["archive_path"])
        return path.read_text(encoding="utf-8")

    def answer_text(self) -> str:
        from ciao.transcripts import parse_archive_turns

        answer = answer_from_transcripts(self.ws / ".runtime")
        if not answer and (archive := self._measured_archive()):
            return "\n".join(t["assistant"].strip() for t in parse_archive_turns(archive) if t["assistant"])
        return answer

    def usage(self) -> dict[str, Any]:
        usage = collect_usage(self.ws / ".runtime")
        if self._chat_ids and self._chat_ids[-1] not in usage["chat_ids"] and (archive := self._measured_archive()):
            _add_archive_usage(usage, archive)
        usage["chat_ids"] = sorted(set(usage["chat_ids"]) | set(self._chat_ids))
        return usage

    def session_trace(self) -> tuple[list[dict[str, Any]], int | None]:
        """The provider's own record of the run's tool calls and model round-trips. Call it before :meth:`close`.

        From the Claude session log, each call is ``{"id", "name", "input"}``, with the
        real input and the tool_use id that the transcript's tool event carries too, and
        ``model_calls`` counts the distinct message ids of the assistant lines. With no
        Claude session log, ``model_calls`` comes from OpenCode's session database
        (:func:`opencode_model_calls`) and there are no extra calls: the transcript's
        tool events are already the whole OpenCode trace. With neither, ``([], None)``.
        """
        if self._provider in {"codex", "agy"}:
            # Use transcript tool events. Neither external call counter covers these providers.
            return [], None
        calls: list[dict[str, Any]] = []
        message_ids: set[str] = set()
        read_any = False
        for folder in _claude_project_dirs(self.agent_root):
            for path in sorted(folder.glob("*.jsonl")):
                try:
                    text = path.read_text(encoding="utf-8")
                except OSError:
                    continue  # removed or unreadable: this log counts as not read
                read_any = True
                for line in text.splitlines():
                    try:
                        row: Any = json.loads(line)
                    except ValueError:
                        continue  # a line the session is still writing
                    if not isinstance(row, dict) or row.get("type") != "assistant":
                        continue
                    message = row.get("message")
                    if not isinstance(message, dict):
                        continue
                    message_id = message.get("id")
                    if isinstance(message_id, str) and message_id:
                        message_ids.add(message_id)
                    content = message.get("content")
                    for item in content if isinstance(content, list) else []:
                        if isinstance(item, dict) and item.get("type") == "tool_use":
                            calls.append(
                                {
                                    "id": str(item.get("id") or ""),
                                    "name": _clip(str(item.get("name") or "tool")),
                                    "input": _claude_tool_input(item.get("input")),
                                }
                            )
        if read_any:
            return calls, len(message_ids)
        return [], opencode_model_calls(_opencode_db_path(), [self.agent_root, self.agent_root.resolve()])

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._proc is not None:
                _stop_process_group(self._proc)
        finally:
            if self._log is not None:
                self._log.close()
            if self._keep_workdir:
                print(f"kept task eval workdir: {self.workdir}", file=sys.stderr)
            else:
                claude_dirs = _claude_project_dirs(self.agent_root)
                shutil.rmtree(self.workdir, ignore_errors=True)
                for folder in claude_dirs:
                    shutil.rmtree(folder, ignore_errors=True)


def _opencode_db_path() -> Path:
    """OpenCode's session database. The engine runs with the caller's HOME, so OpenCode writes here."""
    data_home = _BASE_ENV.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(data_home) / "opencode" / "opencode.db"


def opencode_model_calls(db: Path, directories: Iterable[Path]) -> int | None:
    """Model round-trips of OpenCode's sessions started in ``directories``, read only.

    OpenCode stores one ``assistant`` row in ``session_message`` per model step (each
    carries its own response id, finish reason and tokens), so the count of those rows
    over the run's sessions (``session_v2.directory`` is the agent root, subagent
    sessions included) is the number of model calls. ``None`` when the database is
    missing or unreadable, or holds no session for the directories.
    """
    if not db.is_file():
        return None
    dirs = sorted({str(path) for path in directories})
    try:
        with contextlib.closing(sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True, timeout=5)) as conn:
            marks = ",".join("?" * len(dirs))
            sessions = [str(row[0]) for row in conn.execute(f"SELECT id FROM session_v2 WHERE directory IN ({marks})", dirs)]
            if not sessions:
                return None
            marks = ",".join("?" * len(sessions))
            row = conn.execute(
                f"SELECT count(*) FROM session_message WHERE type = 'assistant' AND session_id IN ({marks})",
                sessions,
            ).fetchone()
    except sqlite3.Error:
        return None
    return int(row[0]) if row else None


def available_capabilities() -> frozenset[str]:
    """Capabilities the harness can provide. None today; a task that requires one is skipped."""
    return frozenset()


# --- usage and transcripts --------------------------------------------------------

# The keys an ACP `PromptResponse.usage` lands under in a turn's `usage` and in an
# archive's `usage_totals` frontmatter (`UpdateNormalizer.record_prompt_usage`
# snake-cases the protocol's camelCase names).
_TOKEN_FIELDS: dict[str, str] = {
    "input": "input_tokens",
    "output": "output_tokens",
    "cache_read": "cached_read_tokens",
    "cache_write": "cached_write_tokens",
}


def _as_int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _read_transcript(path: Path) -> list[dict[str, Any]]:
    from ciao.transcripts import read_transcript_file

    turns = read_transcript_file(path).get("turns", [])
    return [turn for turn in turns if isinstance(turn, dict)] if isinstance(turns, list) else []


def _transcripts(runtime: Path) -> list[Path]:
    """The base path of every live transcript (a transcript may so far be only its turn log)."""
    from ciao.transcripts import live_transcript_files

    root = runtime / "transcripts"
    chats = sorted(path for path in root.iterdir() if path.is_dir()) if root.is_dir() else []
    return [base for chat in chats for base in live_transcript_files(chat)]


def _transcript_mtime(path: Path) -> float:
    from ciao.transcripts import turn_log_path

    times = [candidate.stat().st_mtime for candidate in (path, turn_log_path(path)) if candidate.exists()]
    return max(times, default=0.0)


def answer_from_transcripts(runtime: Path) -> str:
    """Every turn's response across every transcript, the most recently written chat last."""
    paths = sorted(_transcripts(runtime), key=_transcript_mtime)
    parts: list[str] = []
    for path in paths:
        for turn in _read_transcript(path):
            response = turn.get("response")
            if isinstance(response, str) and response:
                parts.append(response)
    return "\n".join(parts)


def _usage_sample(usage: Any) -> dict[str, int | None]:
    """Keep missing counters unknown. Reconcile cache accounting per ACP response."""
    def count(key: str) -> int | None:
        value = usage.get(key) if isinstance(usage, dict) else None
        if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 20:
            return int(value)
        return value if type(value) is int and value >= 0 else None

    total, inputs, output = count("total_tokens"), count("input_tokens"), count("output_tokens")
    read, write = count("cached_read_tokens"), count("cached_write_tokens")
    context = None
    if total is not None and inputs is not None and output is not None and read is not None:
        prompt = total - output
        cached = read + (write or 0)
        if prompt in (inputs, inputs + cached) and cached <= prompt:
            context = prompt
    return {"total": total, "context": context, "read": read, "write": write}


def _usage_metrics(samples: list[dict[str, int | None]]) -> dict[str, int | None]:
    def complete(field: str) -> int | None:
        values = [v for s in samples if (v := s[field]) is not None]
        return sum(values) if samples and len(values) == len(samples) else None

    return {"turns": len(samples), "total": complete("total"), "context": complete("context"),
            "read": complete("read"), "write": complete("write")}


def _add_usage(tokens: dict[str, int], usage: Any) -> None:
    """Add one turn's usage to ``tokens``."""
    if not isinstance(usage, dict):
        return
    for name, key in _TOKEN_FIELDS.items():
        tokens[name] += _as_int(usage.get(key))


def _clip(text: str) -> str:
    return text[:TRACE_TEXT_CHARS]


def _claude_tool_input(raw: Any) -> str:
    """The input of a Claude tool call as one short line: its command, path, pattern or skill, else its JSON."""
    if isinstance(raw, dict):
        for key in _CLAUDE_INPUT_KEYS:
            value = raw.get(key)
            if isinstance(value, str) and value:
                return _clip(value)
    return _clip(json.dumps(raw, ensure_ascii=False))


def _trace_entry(chat_id: str, event: Mapping[str, Any]) -> dict[str, Any]:
    """One transcript tool event as a trace entry. ``id`` joins it to the Claude session log."""
    summary = event.get("input")
    text = summary.get("summary") if isinstance(summary, dict) else None
    return {
        "id": str(event.get("id") or ""),
        "chat_id": _clip(chat_id),
        "name": _clip(str(event.get("name") or "tool")),
        "input": _clip(text) if isinstance(text, str) else "",
        "error": event.get("error") is True,
    }


def _record_trace(
    transcript: Sequence[Mapping[str, Any]], session_calls: Sequence[Mapping[str, Any]]
) -> tuple[list[dict[str, Any]], bool]:
    """The record's ``trace``, cut to ``TRACE_MAX_ENTRIES``.

    The transcript's tool calls come first, in order, each input replaced by the
    Claude session log's real input for the same tool_use id. Session calls with no
    transcript entry follow in log order, with no chat and no error flag (a call the
    engine's transcript did not record).
    """
    real_inputs = {str(call["id"]): str(call["input"]) for call in session_calls if call["id"]}
    matched = {str(call["id"]) for call in transcript if call["id"]}
    entries = [
        {
            "chat_id": call["chat_id"],
            "name": call["name"],
            "input": real_inputs.get(str(call["id"]), call["input"]),
            "error": call["error"],
        }
        for call in transcript
    ]
    entries += [
        {"chat_id": "", "name": call["name"], "input": call["input"], "error": False}
        for call in session_calls
        if str(call["id"]) not in matched
    ]
    return entries[:TRACE_MAX_ENTRIES], len(entries) > TRACE_MAX_ENTRIES


def _trace_fields(session: EngineSession, usage: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """The record's trace fields, read from the session before it is closed.

    ``usage`` is a transcript read the caller already has; without it the session is
    read again. Never raises: a trace that cannot be read is reported on stderr and the
    fields stay at the record's defaults, so it can never change a run's status.
    """
    try:
        transcript = (session.usage() if usage is None else usage)["trace"]
        session_calls, model_calls = session.session_trace()
        trace, truncated = _record_trace(transcript, session_calls)
    except Exception as exc:  # noqa: BLE001 - the trace is evidence, never a reason to fail a run
        print(f"task eval: trace not recorded: {exc!r}", file=sys.stderr)
        return {}
    return {"trace": trace, "trace_truncated": truncated, "model_calls": model_calls}


def _add_archive_usage(usage: dict[str, Any], archive: str) -> None:
    """Recover compact counts. Archive Markdown has no tool IDs or provider error flags."""
    from ciao.transcripts import parse_archive_turns

    header = split_frontmatter(archive)
    totals = (yaml.safe_load(header[0]) or {}).get("usage_totals") if header else None
    _add_usage(usage["tokens"], totals)
    usage["archive_metrics_missing"] = ["provider_errors", "tool_events"]
    if not isinstance(totals, dict) or not any(k in totals for k in _TOKEN_FIELDS.values()):
        usage["archive_metrics_missing"].append("tokens")
    for turn in parse_archive_turns(archive):
        in_tools = False
        for line in turn["trailer"].splitlines():
            if line.startswith("### "):
                in_tools = line == "### Tools"
            elif in_tools and line.startswith("- "):
                usage["tool_calls"] += 1
                usage["tool_errors"] += int(line.endswith(" · error"))


def collect_usage(runtime: Path) -> dict[str, Any]:
    """Token, tool, ciao-call and cost figures for one engine's runtime directory."""
    tokens = {name: 0 for name in _TOKEN_FIELDS}
    samples = []
    tool_calls = 0
    tool_errors = 0
    provider_errors = 0
    provider_error: str | None = None
    chat_ids: list[str] = []
    trace: list[dict[str, Any]] = []
    for path in _transcripts(runtime):
        chat_id = path.parent.name
        chat_ids.append(chat_id)
        for turn in _read_transcript(path):
            if turn.get("is_error"):
                provider_errors += 1
                if provider_error is None:
                    response = turn.get("response")
                    provider_error = (response if isinstance(response, str) else "")[:300]
            _add_usage(tokens, turn.get("usage"))
            samples.append(_usage_sample(turn.get("usage")))
            for call in turn.get("tool_calls") or []:
                tool_calls += 1
                if isinstance(call, dict) and call.get("error"):
                    tool_errors += 1
            for event in turn.get("tool_events") or []:
                if isinstance(event, dict):
                    trace.append(_trace_entry(chat_id, event))

    ciao_calls = 0
    ciao_errors = 0
    telemetry = runtime / "mcp_tool_calls.jsonl"
    if telemetry.is_file():
        for line in telemetry.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                row: Any = json.loads(line)
            except ValueError:
                continue  # a line the engine is still writing
            ciao_calls += 1
            if isinstance(row, dict) and row.get("status") != "ok":
                ciao_errors += 1

    cost_usd: float | None = None
    state_path = runtime / "state.json"
    if state_path.is_file():
        state: Any = None
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = None  # still being written; the cost is unknown for this read
        bot_state = state.get("bot_state") if isinstance(state, dict) else None
        cost = bot_state.get("cost") if isinstance(bot_state, dict) else None
        cost_usd = float(cost) if isinstance(cost, (int, float)) else None

    return {
        "tokens": tokens,
        "usage_metrics": _usage_metrics(samples),
        "tool_calls": tool_calls,
        "tool_errors": tool_errors,
        "provider_errors": provider_errors,
        "provider_error": provider_error,
        "ciao_calls": ciao_calls,
        "ciao_errors": ciao_errors,
        "cost_usd": cost_usd,
        "chat_ids": chat_ids,
        "trace": trace,
    }


def transcript_path(ws: Path, chat_id: str, provider: str) -> Path:
    """Where the engine keeps a chat's runtime transcript, named by the engine's own slugging."""
    from ciao.models import ChatContext
    from ciao.transcripts import TranscriptStore

    # Only current_path is used here, so the archive root is never written to.
    store = TranscriptStore(ws / ".runtime", ws / ".runtime" / "unused-archive")
    return store.current_path(ChatContext.for_web(chat_id), provider)


def synthetic_transcript(
    chat_id: str,
    turns: Sequence[Mapping[str, str]],
    *,
    provider: str,
    model: str,
    mode: str,
    title: str,
    now: str | None = None,
) -> dict[str, Any]:
    """A normalized transcript in the shape ``TranscriptStore.record_turn`` writes, with zero usage.

    Each turn is an attended human send with no injected context prefix
    (``foreground_origin: ""``, ``queue_human_start: 0``), so the archive takes
    every user line as Memory Queue evidence, as it does for a person's chat.
    """
    stamp = now or datetime.now(UTC).isoformat(timespec="seconds")
    return {
        "provider": provider,
        "started_at": stamp,
        "updated_at": stamp,
        "selected_model": model,
        "session_id": "",
        "context_key": chat_id,
        "context_label": title,
        "turns": [
            {
                "timestamp": stamp,
                "input_kind": "text",
                "prompt": str(turn["user"]),
                "foreground_origin": "",
                "queue_human_start": 0,
                "mode": mode,
                "resume_session": "",
                "image_count": 0,
                "response": str(turn["assistant"]),
                "is_error": False,
                "effective_model": model,
                "usage": {},
                "quota": {},
                "tool_events": [],
                "tool_calls": [],
            }
            for turn in turns
        ],
    }


# --- snapshot, setup, runner ------------------------------------------------------


def take_snapshot(agent_root: Path, api: Callable[..., Any], keep: Iterable[str]) -> Snapshot:
    """Workspace state after setup. ``keep`` names files whose bytes are saved for ``unchanged``."""
    tasks = api("GET", f"/api/tasks?workspace={WORKSPACE}").get("tasks", [])
    schedules = api("GET", "/api/schedules")
    projects = api("GET", "/api/projects")
    saved: dict[str, bytes] = {}
    for rel in keep:
        path = _resolve_in_root(agent_root, rel)
        if path.is_file():
            saved[rel] = path.read_bytes()
    return Snapshot(
        task_ids=frozenset(str(r["id"]) for r in tasks if r.get("id")),
        schedule_ids=frozenset(str(r["schedule_id"]) for r in schedules if r.get("schedule_id")),
        project_ids=frozenset(str(r["project_id"]) for r in projects if r.get("project_id")),
        files=frozenset(_list_files(agent_root)),
        saved=saved,
    )


def _apply_setup(api: Callable[..., Any], task: EvalTask) -> None:
    for step in task.setup:
        if step["kind"] == "task":
            api(
                "POST",
                "/api/tasks",
                {
                    "workspace": WORKSPACE,
                    "title": step["title"],
                    "body": step.get("body", ""),
                    "due": step.get("due"),
                },
            )
        else:
            api(
                "POST",
                "/api/projects",
                {"name": step["name"], "context": step.get("context", ""), "workspace": WORKSPACE},
            )


def _find_delegate_target(api: Callable[..., Any], title: str) -> tuple[str, str]:
    rows = api("GET", f"/api/tasks?workspace={WORKSPACE}").get("tasks", [])
    for row in rows:
        if row.get("title") == title:
            return str(row["id"]), str(row["revision"])
    raise LookupError(f"no task titled {title!r} to delegate")


def _snapshot_paths(task: EvalTask) -> list[str]:
    """Files whose bytes the snapshot keeps: the ``unchanged`` targets, each once."""
    paths: list[str] = []
    for spec in task.checks:
        if spec.get("kind") == "unchanged" and str(spec["path"]) not in paths:
            paths.append(str(spec["path"]))
    return paths


def _tokens(raw: Mapping[str, Any]) -> dict[str, int]:
    tokens = {
        "input": _as_int(raw.get("input")),
        "output": _as_int(raw.get("output")),
        "cache_read": _as_int(raw.get("cache_read")),
        "cache_write": _as_int(raw.get("cache_write")),
    }
    tokens["context_total"] = tokens["input"] + tokens["cache_read"] + tokens["cache_write"]
    return tokens


def provider_version(provider: str) -> str | None:
    """First line of ``<provider> --version``, or None when the CLI is not runnable."""
    try:
        proc = subprocess.run(
            [provider, "--version"], capture_output=True, encoding="utf-8", errors="replace", timeout=15,
            check=False, env=_BASE_ENV
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    lines = (proc.stdout or proc.stderr or "").strip().splitlines()
    return lines[0] if proc.returncode == 0 and lines else None


def cli_package_mismatch() -> str | None:
    """Why the ``ciao`` an agent would run is not this checkout's package, or None.

    The harness must drive the ``ciao`` package of the checkout it lives in
    (``<checkout>/ciao``), not another install. Isolated mode (``-I``) ignores
    PYTHONPATH and the working directory, which is what the venv's ``ciao``
    script sees.
    """
    expected = Path(__file__).resolve().parents[1] / "ciao"
    probe = [sys.executable, *isolated_probe_flags(), "-c", "import ciao; print(ciao.__file__)"]
    try:
        proc = subprocess.run(
            probe, capture_output=True, encoding="utf-8", errors="replace", timeout=60, check=False, env=_BASE_ENV
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"could not import ciao in isolated mode: {exc!r}"
    printed = (proc.stdout or "").strip().splitlines()
    if proc.returncode != 0 or not printed:
        return f"could not import ciao in isolated mode (exit {proc.returncode}): {(proc.stderr or '')[-300:]}"
    installed = Path(printed[-1]).resolve().parent
    if installed == expected:
        return None
    return (
        f"CLI package mismatch: the `ciao` an agent runs imports {installed}, "
        f"but this checkout's package is {expected}. The agent's ciao calls would drive "
        "a different install. Remedy: install this checkout editable into a fresh venv, "
        "e.g. `uv venv .venv-eval && uv pip install -p .venv-eval -e .` in the checkout, "
        "then `.venv-eval/bin/python -m evals run ...`."
    )


def code_revision() -> str | None:
    """Short HEAD of the repository this package lives in, ``-dirty`` when the tree is not clean."""
    repo = Path(__file__).resolve().parents[1]

    def git(*args: str) -> subprocess.CompletedProcess[str] | None:
        try:
            return subprocess.run(
                ["git", "-C", str(repo), *args], capture_output=True, encoding="utf-8", errors="replace",
                timeout=15, check=False, env=_BASE_ENV
            )
        except (OSError, subprocess.TimeoutExpired):
            return None

    head = git("rev-parse", "--short=12", "HEAD")
    if head is None or head.returncode != 0 or not head.stdout.strip():
        return None
    status = git("status", "--porcelain")
    dirty = status is not None and status.returncode == 0 and bool(status.stdout.strip())
    return f"{head.stdout.strip()}-dirty" if dirty else head.stdout.strip()


def _base_record(
    task: EvalTask, *, provider: str, model: str, mode: str, label: str, repeat: int
) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "label": label,
        "task_id": task.id,
        "tier": task.tier,
        "category": task.category,
        "provider": provider,
        "model": model,
        "mode": mode,
        "repeat": repeat,
        "code_revision": code_revision(),
        "provider_version": provider_version(provider),
        "catalog_sha256": catalog_sha256(),
        "started_at": datetime.now(UTC).isoformat(),
        "status": "error",
        "skip_reason": None,
        "error": None,
        "checks": [],
        "answer": "",
        "tokens": _tokens({}),
        "tool_calls": 0,
        "tool_errors": 0,
        "ciao_calls": 0,
        "ciao_errors": 0,
        "cost_usd": None,
        "provider_errors": 0,
        "trace": [],
        "trace_truncated": False,
        "model_calls": None,
        "wall_s": 0.0,
        "timed_out": False,
        "chat_ids": [],
    }


def run_task(
    task: EvalTask,
    *,
    provider: str,
    model: str,
    label: str,
    repeat: int,
    mode: str | None = None,
    session_factory: Callable[[EvalTask], EngineSession] | None = None,
    capabilities: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """One graded run of one task. Never raises: a failure becomes ``status="error"``.

    ``mode`` is the permission mode the chats start in (default: the provider's
    entry in ``DEFAULT_MODES``). Without ``session_factory`` the run boots a real
    engine on ``provider``/``model``/``mode``.
    """
    record = _base_record(
        task,
        provider=provider,
        model=model,
        mode=_requested_mode(provider, mode),
        label=label,
        repeat=repeat,
    )
    missing = [name for name in task.requires if name not in capabilities]
    if missing:
        record["status"] = "skipped"
        record["skip_reason"] = f"missing capability: {', '.join(missing)}"
        return record

    factory = session_factory or partial(
        IsolatedEngine.boot, provider=provider, model=model, mode=mode
    )
    started = time.monotonic()
    session: EngineSession | None = None
    trace_read = False
    try:
        # Validated before any engine boots: an unknown mode is an error record.
        resolve_mode(provider, mode)
        session = factory(task)
        _apply_setup(session.api, task)
        snapshot = take_snapshot(session.agent_root, session.api, _snapshot_paths(task))
        if task.entry["kind"] == "prompt":
            chat_id = session.start_prompt(task.prompt, provider=provider, model=model)
        elif task.entry["kind"] == "delegate":
            task_id, revision = _find_delegate_target(session.api, str(task.entry["task_title"]))
            chat_id = session.delegate(task_id, revision, provider=provider, model=model)
        else:
            # The synthetic chat carries no usage; its archive deletes its runtime
            # transcript, so the drafting chat is the only one measured.
            source_id = session.start_transcript(list(task.entry["turns"]), provider=provider, model=model)
            chat_id = session.start_queue_draft(source_id)
        if "mid_turn" in task.entry:
            session.send_mid_turn(chat_id, task.entry["mid_turn"], task.timeout_s)
        settled = session.wait_settled(task.timeout_s)
        if not settled:
            session.stop_chat(chat_id)
        answer = session.answer_text()
        spoken = session.spoken() if task.voice else []
        if task.voice:
            # Read now: closing the engine deletes the session log.
            record.update(spoken=spoken, expected=task.expected)
        ctx = GradeContext(
            agent_root=session.agent_root,
            answer=answer,
            api=session.api,
            snapshot=snapshot,
            run_date=date.today(),
            chat_id=chat_id,
            spoken=spoken,
        )
        results = grade(task, ctx)
        # Exercise real same-chat replies only after their preconditions passed.
        for turn in task.entry.get("follow_ups", []):
            if not settled or not all(r.ok for r in results):
                break
            follow_up = replace(task, checks=turn["checks"])
            snapshot = take_snapshot(session.agent_root, session.api, _snapshot_paths(follow_up))
            log = session.agent_root.parent / ".runtime" / "mcp_tool_calls.jsonl"
            offset = log.stat().st_size if log.exists() else 0
            session.send_prompt(chat_id, turn["prompt"])
            settled = session.wait_settled(task.timeout_s)
            if not settled:
                session.stop_chat(chat_id)
            previous, answer = answer, session.answer_text()
            ctx = replace(ctx, answer=answer.removeprefix(previous).strip(), telemetry_offset=offset, snapshot=snapshot)
            results.extend(grade(follow_up, ctx))
        usage = session.usage()
        missing_metrics = usage.get("archive_metrics_missing", [])
        if missing_metrics:
            record["archive_metrics_missing"] = missing_metrics
        # Read before close(), which deletes the Claude session log.
        record.update(_trace_fields(session, usage))
        trace_read = True
        all_ok = all(r.ok for r in results)
        provider_errors = _as_int(usage["provider_errors"])
        status = "passed" if settled and all_ok else "failed"
        error = None
        # A provider failure (quota, auth, transport) that kept the run from passing
        # is an outage, not a model failure. A passing run did the work despite it.
        if provider_errors and status != "passed":
            status = "error"
            error = f"provider error: {usage['provider_error'] or '(no message)'}"
        record.update(
            status=status,
            error=error,
            checks=[asdict(r) for r in results],
            usage_metrics=None if missing_metrics or not settled else usage.get("usage_metrics"),
            answer=answer[-ANSWER_TAIL_CHARS:],
            tokens=({key: None for key in _tokens({})} if "tokens" in missing_metrics else _tokens(usage["tokens"])),
            tool_calls=_as_int(usage["tool_calls"]),
            tool_errors=_as_int(usage["tool_errors"]),
            provider_errors=None if "provider_errors" in missing_metrics and not provider_errors else provider_errors,
            ciao_calls=_as_int(usage["ciao_calls"]),
            ciao_errors=_as_int(usage["ciao_errors"]),
            cost_usd=usage["cost_usd"],
            timed_out=not settled,
            chat_ids=list(usage["chat_ids"]),
        )
    except Exception as exc:  # noqa: BLE001 - a run is recorded, never raised
        record.update(status="error", error=repr(exc)[:500])
    finally:
        if session is not None:
            if not trace_read:
                # The run ended before the grader read the session; the log lasts until close().
                record.update(_trace_fields(session))
            try:
                session.close()
            except Exception as exc:  # noqa: BLE001 - cleanup failure is noted, not raised
                record["error"] = record["error"] or f"close failed: {exc!r}"[:500]
        record["wall_s"] = round(time.monotonic() - started, 3)
    return record


def run_suite(
    tasks: Sequence[EvalTask],
    *,
    provider: str,
    model: str,
    label: str,
    repeats: int = 3,
    jobs: int = 1,
    out: Path,
    mode: str | None = None,
    session_factory: Callable[[EvalTask], EngineSession] | None = None,
    capabilities: frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    """Run every task ``repeats`` times, appending each record to ``out`` as it finishes."""
    validate_eval_model(provider, model)
    out.parent.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    rows: list[dict[str, Any]] = []

    def one(task: EvalTask, repeat: int) -> None:
        row = run_task(
            task,
            provider=provider,
            model=model,
            label=label,
            repeat=repeat,
            mode=mode,
            session_factory=session_factory,
            capabilities=capabilities,
        )
        with lock:
            with out.open("a", encoding="utf-8", newline="") as handle:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
            rows.append(row)

    work = [(task, repeat) for repeat in range(1, repeats + 1) for task in tasks]
    with ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
        for future in [pool.submit(one, task, repeat) for task, repeat in work]:
            future.result()
    return rows


def default_report_path(label: str) -> Path:
    """``<runtime>/evals/tasks/<UTC stamp>-<label>.jsonl``, mirroring the behavioral report path."""
    runtime = Path(os.environ.get("CIAO_RUNTIME_ROOT", ".runtime"))
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    safe = "".join(ch for ch in label if ch.isalnum() or ch in "-_") or "run"
    return runtime / "evals" / "tasks" / f"{stamp}-{safe}.jsonl"


def read_jsonl(paths: Sequence[Path]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for path in paths:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                row: dict[str, Any] = json.loads(line)
                rows.append(row)
    return rows


# --- summary and comparison -------------------------------------------------------


def _median(values: Sequence[float | None]) -> float | None:
    present = [v for v in values if v is not None]
    return statistics.median(present) if present else None


def _efficiency(scored: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    measured = [{} if r.get("timed_out") else (r.get("usage_metrics") or {}) for r in scored]
    totals = [m["total"] for m in measured if m.get("total") is not None]
    cached = [m for m in measured if m.get("context") and m.get("read") is not None]
    facts = [check for r in scored if r.get("category") == "recall"
             for check in r.get("checks", []) if check["kind"] == "answer_contains"]
    hits = sum(check["ok"] is True for check in facts)
    passes = sum(r["status"] == "passed" for r in scored)
    return {
        "token_runs": len(totals),
        "median_total_tokens": _median(totals),
        "tokens_per_pass": sum(totals) / passes if passes and len(totals) == len(scored) else None,
        "cache_runs": len(cached),
        "cache_read_pct": (100 * sum(m["read"] for m in cached) / sum(m["context"] for m in cached)
                           if cached else None),
        "median_cache_write": _median([m.get("write") for m in measured]),
        "facts_found": hits,
        "facts_expected": len(facts),
        "recall_pct": 100 * hits / len(facts) if facts else None,
    }


def _group_stats(items: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Counts, pass rate and medians over every row in ``items``.

    The pass rate and the medians are over runs that neither skipped nor errored.
    """
    ran = [r for r in items if r.get("status") != "skipped"]
    scored = [r for r in ran if r.get("status") != "error"]
    passed = sum(1 for r in scored if r.get("status") == "passed")
    return {
        "n": len(items),
        "ran": len(ran),
        "skipped": len(items) - len(ran),
        "errors": len(ran) - len(scored),
        "scored": len(scored),
        "passed": passed,
        "pass_rate": passed / len(scored) if scored else None,
        **_efficiency(scored),
        "median_context_total": _median([r["tokens"]["context_total"] for r in scored]),
        "median_output": _median([r["tokens"]["output"] for r in scored]),
        "median_wall_s": _median([r.get("wall_s") for r in scored]),
        "median_cost_usd": _median([r.get("cost_usd") for r in scored]),
        "median_model_calls": _median([r.get("model_calls") for r in scored]),
        "tool_errors": sum(int(r.get("tool_errors") or 0) for r in items),
        "timeouts": sum(1 for r in items if r.get("timed_out")),
    }


def summarize(rows: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Per (label, provider, model, mode, code revision, task): counts, pass rate and medians.

    The pass rate and the medians are over runs that neither skipped nor errored;
    ``errors`` counts the runs whose provider failed. A report from before the ``mode`` field has no
    mode to group by, so those rows fall into the ``-`` group.
    """
    groups: dict[tuple[str, str, str, str, str, str], list[Mapping[str, Any]]] = {}
    for row in rows:
        key = (
            str(row.get("label")),
            str(row.get("provider")),
            str(row.get("model")),
            str(row.get("mode") or "-"),
            str(row.get("code_revision")),
            str(row.get("task_id")),
        )
        groups.setdefault(key, []).append(row)

    summary: list[dict[str, Any]] = []
    for key in sorted(groups):
        label, provider, model, mode, revision, task_id = key
        summary.append(
            {
                "label": label,
                "provider": provider,
                "model": model,
                "mode": mode,
                "code_revision": revision,
                "task_id": task_id,
                **_group_stats(groups[key]),
            }
        )
    return summary


def _identity(row: Mapping[str, Any], field: str) -> str:
    """``field`` as :func:`summarize` keys it: a missing mode reads ``-``, any other missing value ``None``."""
    if field == "mode":
        return str(row.get("mode") or "-")
    return str(row.get(field))


def _distinct(items: Sequence[Mapping[str, Any]], field: str) -> str:
    """The sorted distinct values of ``field`` joined by commas."""
    return ",".join(sorted({_identity(r, field) for r in items}))


# A side whose runs of one task used different providers or models measures different
# things; pooling them into one pass rate hides that, so compare refuses unless asked.
_MIXED_FIELDS = ("provider", "model")


class MixedRunsError(ValueError):
    """A compare side pools runs of one task made with different providers or models."""


def _pool_by_task(rows: Sequence[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """One summary per task over every row of that task.

    A report that pools several rounds (appended ``--repeats`` runs, reruns at another
    revision) holds several rows per task and repeat number; all of them count. The
    identity fields list each distinct value, so a side that mixes modes shows it.
    """
    by_task: dict[str, list[Mapping[str, Any]]] = {}
    for row in rows:
        by_task.setdefault(str(row.get("task_id")), []).append(row)
    return {
        task_id: {
            "task_id": task_id,
            **{field: _distinct(items, field) for field in ("label", "provider", "model", "mode", "code_revision")},
            **_group_stats(items),
        }
        for task_id, items in by_task.items()
    }


def _delta(new: float | None, old: float | None) -> float | None:
    return None if new is None or old is None else new - old


def _pct(new: float | None, old: float | None) -> float | None:
    if new is None or old is None or old == 0:
        return None
    return (new - old) / old * 100.0


def mixed_runs(comparison: Sequence[Mapping[str, Any]]) -> list[str]:
    """One line per side and task whose pooled runs span several providers or models."""
    problems: list[str] = []
    for item in comparison:
        for side in ("baseline", "candidate"):
            summary = item[side]
            if not summary:
                continue
            mixed = [f"{field} {summary[field]}" for field in _MIXED_FIELDS if "," in summary[field]]
            if mixed:
                problems.append(f"{side} {item['task_id']}: " + "; ".join(mixed))
    return problems


def compare(
    baseline: Sequence[Mapping[str, Any]],
    candidate: Sequence[Mapping[str, Any]],
    *,
    allow_mixed: bool = False,
) -> list[dict[str, Any]]:
    """Per task: the baseline and candidate summaries and their deltas.

    Each side's summary pools every run of the task in that side's rows, whatever its
    repeat number, revision or label, so pass rate is passes over scored runs. A side
    whose runs of a task span several providers or models raises :class:`MixedRunsError`
    unless ``allow_mixed``; see :func:`mixed_runs` to warn about them.
    """
    base = _pool_by_task(baseline)
    cand = _pool_by_task(candidate)
    comparison: list[dict[str, Any]] = []
    for task_id in sorted(set(base) | set(cand)):
        b = base.get(task_id)
        c = cand.get(task_id)
        b_ctx = b["median_context_total"] if b else None
        c_ctx = c["median_context_total"] if c else None
        b_wall = b["median_wall_s"] if b else None
        c_wall = c["median_wall_s"] if c else None
        b_cost = b["median_cost_usd"] if b else None
        c_cost = c["median_cost_usd"] if c else None
        comparison.append(
            {
                "task_id": task_id,
                "baseline": b,
                "candidate": c,
                "delta": {
                    "pass_rate": _delta(c["pass_rate"] if c else None, b["pass_rate"] if b else None),
                    "context_total_pct": _pct(c_ctx, b_ctx),
                    "wall_s_pct": _pct(c_wall, b_wall),
                    "cost_pct": _pct(c_cost, b_cost),
                    **{key + "_pct": _pct(c[key], b[key]) if b and c else None
                       for key in ("median_total_tokens", "tokens_per_pass")},
                    **{key + "_points": _delta(c[key], b[key]) if b and c else None
                       for key in ("cache_read_pct", "recall_pct")},
                },
            }
        )
    if not allow_mixed:
        problems = mixed_runs(comparison)
        if problems:
            raise MixedRunsError(
                "refusing to pool runs of different providers or models into one pass rate:\n  "
                + "\n  ".join(problems)
                + "\nSplit the report, or pass --allow-mixed to pool them anyway."
            )
    return comparison


def _fmt(value: Any, digits: int = 2) -> str:
    if value is None:
        return "-"
    if isinstance(value, float):
        return f"{value:.{digits}f}"
    return str(value)


def render_summary(summary: Sequence[Mapping[str, Any]]) -> str:
    lines = [
        "| Task | Label | Provider | Model | Mode | Revision | n | Ran | Errors | Pass rate | Median context | Median output | Median wall s | Median cost USD | Median model calls | Tool errors | Timeouts |",
        "| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for item in summary:
        pass_rate = item["pass_rate"]
        lines.append(
            "| {task} | {label} | {provider} | {model} | {mode} | {rev} | {n} | {ran} | {errors} | {pass_rate} | "
            "{ctx} | {out} | {wall} | {cost} | {calls} | {terr} | {timeouts} |".format(
                task=item["task_id"],
                label=item["label"],
                provider=item["provider"],
                model=item["model"],
                mode=item["mode"],
                rev=item["code_revision"],
                n=item["n"],
                ran=item["ran"],
                errors=item["errors"],
                pass_rate="-" if pass_rate is None else f"{pass_rate:.2f}",
                ctx=_fmt(item["median_context_total"], 0),
                out=_fmt(item["median_output"], 0),
                wall=_fmt(item["median_wall_s"], 1),
                cost=_fmt(item["median_cost_usd"], 4),
                calls=_fmt(item["median_model_calls"], 0),
                terr=item["tool_errors"],
                timeouts=item["timeouts"],
            )
        )
    lines.extend(["", "| Task | Label | Provider | Model | Mode | Revision | Token runs | Median total | Tokens/pass | Cache runs | Cache read % | Median cache write | Facts found/expected | Recall % |",
                  "| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"])
    for row in summary:
        fields = [str(row[k]) for k in ("task_id", "label", "provider", "model", "mode", "code_revision")]
        fields.extend([f"{row['token_runs']}/{row['scored']}", _fmt(row["median_total_tokens"], 0),
                       _fmt(row["tokens_per_pass"], 0), f"{row['cache_runs']}/{row['scored']}",
                       _fmt(row["cache_read_pct"], 1), _fmt(row["median_cache_write"], 0),
                       f"{row['facts_found']}/{row['facts_expected']}" if row["facts_expected"] else "-",
                       _fmt(row["recall_pct"], 1)])
        lines.append("| " + " | ".join(fields) + " |")
    return "\n".join(lines)


def _fmt_pass(side: Mapping[str, Any]) -> str:
    rate = side.get("pass_rate")
    if rate is None:
        return "-"
    return f"{rate:.2f} ({side['passed']}/{side['scored']})"


def _sides_mix(comparison: Sequence[Mapping[str, Any]], field: str) -> bool:
    return any("," in str((item[side] or {}).get(field, "")) for item in comparison for side in ("baseline", "candidate"))


def render_comparison(comparison: Sequence[Mapping[str, Any]]) -> str:
    # Keep different models identifiable even with one model on each side.
    extra: list[str] = []
    if any(_sides_mix(comparison, field) or
           len({item[side][field] for item in comparison for side in ("baseline", "candidate")
                if item[side]}) > 1 for field in _MIXED_FIELDS):
        extra.extend(_MIXED_FIELDS)
    if _sides_mix(comparison, "code_revision"):
        extra.append("code_revision")
    titles = {"provider": "provider", "model": "model", "code_revision": "revision"}
    extra_titles = [f"{side} {titles[field]}" for field in extra for side in ("Baseline", "Candidate")]
    header = ["Task", "Baseline mode", "Candidate mode", *extra_titles, "Baseline n", "Candidate n",
              "Baseline pass", "Candidate pass", "Delta pass", "Delta context %", "Delta wall %", "Delta cost %"]
    header.extend(["Delta total tokens %", "Delta tokens/pass %", "Delta cache read pp", "Delta recall pp"])
    align = ["---"] * (3 + len(extra_titles)) + ["---:"] * (len(header) - 3 - len(extra_titles))
    lines = ["| " + " | ".join(header) + " |", "| " + " | ".join(align) + " |"]
    for item in comparison:
        base = item["baseline"] or {}
        cand = item["candidate"] or {}
        delta = item["delta"]
        cells = [
            str(item["task_id"]),
            str(base.get("mode", "-")),
            str(cand.get("mode", "-")),
            *[str(side.get(field, "-")) for field in extra for side in (base, cand)],
            str(base.get("n", 0)),
            str(cand.get("n", 0)),
            _fmt_pass(base),
            _fmt_pass(cand),
            _fmt(delta["pass_rate"]),
            _fmt(delta["context_total_pct"], 1),
            _fmt(delta["wall_s_pct"], 1),
            _fmt(delta["cost_pct"], 1),
            _fmt(delta["median_total_tokens_pct"], 1),
            _fmt(delta["tokens_per_pass_pct"], 1),
            _fmt(delta["cache_read_pct_points"], 1),
            _fmt(delta["recall_pct_points"], 1),
        ]
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines)
