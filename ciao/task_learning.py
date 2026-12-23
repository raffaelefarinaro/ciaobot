"""Read-only task evidence for Care. Never export prose or infer procedure success."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from heapq import nlargest
from pathlib import Path
from typing import Any

from ciao.care_report import list_vault_folder, read_vault_file
from ciao.config import CiaoConfig
from ciao.redact import redact_text
from ciao.task_board import TaskBoardError, TaskBoardStore
from ciao.task_decisions import DECISIONS_NAME, ROW_VERSION
from ciao.task_resolution import parse_completions
from ciao.task_updates import parse_updates

MAX_TASKS = 500
MAX_DECISION_BYTES = 2 * 1024 * 1024
MAX_PATTERNS = 12
MAX_EXAMPLES = 5
MAX_WAITING = 12
WINDOW_DAYS = 30
_PROCEDURE = re.compile(r"Procedure: ([a-z][a-z0-9-]{0,38})")
_REUSE = re.compile(r"Reused: ([a-z][a-z0-9-]{0,38})")
_PERIOD = re.compile(r"\b\d{4}-(?:\d{2}-\d{2}|w\d{2})\b")
_ACTIONS = {
    "follow_up": ("follow up", "follow-up", "check for reply", "chase"),
    "report": ("report", "prepare report", "summarize", "summarise"),
    "compare": ("compare", "analyse", "analyze"),
    "review": ("review", "audit", "verify", "check", "monitor"),
}


def _action_hint(title: str) -> str:
    """Export only fixed labels. A label cannot join unrelated tasks."""
    return next((label for label, words in _ACTIONS.items()
                 if any(title == word or title.startswith(word + " ") for word in words)), "other")


def _decisions(root: Path, start: datetime, end: datetime) -> tuple[dict[str, set[str]], bool]:
    """Keep only decision kinds per task. The append-only log can outlive the board."""
    result: dict[str, set[str]] = defaultdict(set)
    try:
        status, data, _ = read_vault_file(
            root, ("Workspace", DECISIONS_NAME), limit=MAX_DECISION_BYTES, tail=True,
        )
    except FileNotFoundError:
        return result, False
    except OSError:
        return result, True
    if status not in ("ok", "tail"):
        return result, True
    partial = status == "tail"
    if partial:
        data = data.partition(b"\n")[2]
    for line in data.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            partial = True
            continue
        if not isinstance(row, dict) or row.get("v") != ROW_VERSION:
            partial = True
            continue
        try:
            at = datetime.fromisoformat(row["at"])
            if not start <= at < end:
                continue
        except (TypeError, KeyError, ValueError):
            partial = True
            continue
        task_id = row.get("task_id")
        if not isinstance(task_id, str) or not re.fullmatch("[0-9a-f]{32}", task_id):
            continue
        kind = row.get("kind")
        if row.get("actor") == "user" and kind in ("approve", "reject"):
            result[task_id].add(kind)
            reason = row.get("reason")
            if kind == "approve" and row.get("via") == "pwa" and isinstance(reason, str):
                for reason_line in reason.splitlines():
                    match = _REUSE.fullmatch(reason_line.strip())
                    if match:
                        result[task_id].add("reuse:" + match[1])
        elif row.get("actor") == "agent" and kind == "complete":
            result[task_id].add("relayed")
    return result, partial


def task_learning_digest(config: CiaoConfig, workspace: str) -> dict[str, Any]:
    """Count distinct tasks, not attempts. A task can have both rejection and approval.

    The completion record has no actor. Only a logged user approval establishes
    acceptance; neither a resolution nor an agent's report does. The board has
    no procedure ID, so equal titles are a local grouping hint only.
    """
    if not workspace or config.workspace(workspace) is None:
        raise ValueError("Unknown workspace")
    root = Path(config.workspace_vault_root(workspace))
    store = TaskBoardStore(
        workspace=workspace, vault_root=root, runtime_dir=Path(config.state_path).parent,
        clock=lambda: datetime.now(UTC),
    )
    end = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
    start = end - timedelta(days=WINDOW_DAYS)
    try:
        board = store.list()
    except TaskBoardError:
        board = None
    # The board checks Workspace/ for links before we read its sibling log.
    decisions: dict[str, set[str]] = {}
    partial = True
    if board is not None:
        try:
            decisions, partial = _decisions(root, start, end)
        except OSError:
            partial = True
    due_start = end.date().isoformat()
    due_end = (end.date() + timedelta(days=7)).isoformat()
    recent = [d for d in (board.tasks if board else ())
              if start <= d.record.updated_at < end or
              (d.record.status != "done" and due_start <= (d.record.due or "") < due_end)]
    invalid = len(board.invalid) if board else 0
    tasks = nlargest(MAX_TASKS, recent, key=lambda d: (d.record.updated_at, d.record.id))
    skipped = 0
    groups: dict[tuple[str | None, str, str], list[dict[str, Any]]] = defaultdict(list)
    skills_root = config.agent_root(workspace)
    try:
        installed = set(list_vault_folder(skills_root, ("skills",)))
    except OSError:
        installed = set()
    known: dict[str, bool] = {}
    confirmed = 0
    tracked = False
    waiting: list[dict[str, Any]] = []
    due_soon: list[dict[str, Any]] = []
    quality = dict(completed=0, accepted=0, rejected=0, accepted_with_rejection=0,
                   agent_relayed=0, reopened=0, missing_completion=0,
                   user_updates=0, agent_updates=0)
    for doc in tasks:
        task = doc.record
        project = task.project_id
        if project and (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", project)
                        or redact_text(project) != project):
            skipped += 1
            continue
        history = parse_completions(doc.body)
        if history and (task.status != "done" or len(history) > 1):
            quality["reopened"] += 1
            continue
        if history and not start <= history[0].completed_at < end:
            continue
        kinds = decisions.get(task.id, set())
        rejected = "reject" in kinds
        quality["rejected"] += int(rejected)
        if task.status == "in_review":
            waiting.append({"task_id": task.id, "project_id": project, "action": "review"})
        if task.status != "done":
            if task.due and due_start <= task.due < due_end:
                due_soon.append({"task_id": task.id, "project_id": project, "due": task.due,
                                 "hint": _action_hint(task.title.casefold())})
            continue
        if not history:
            quality["missing_completion"] += 1
            continue
        accepted = "approve" in kinds
        relayed = "relayed" in kinds
        quality["completed"] += 1
        quality["accepted"] += int(accepted)
        quality["accepted_with_rejection"] += int(accepted and rejected)
        quality["agent_relayed"] += int(relayed)
        procedures: set[str] = set()
        for update in parse_updates(doc.body):
            quality[f"{update.actor}_updates"] += 1
            for line in update.text.splitlines():
                match = _PROCEDURE.fullmatch(line)
                if not match or match[1] not in installed:
                    continue
                if match[1] not in known:
                    try:
                        known[match[1]] = "SKILL.md" in list_vault_folder(
                            skills_root, ("skills", match[1]),
                        )
                    except OSError:
                        known[match[1]] = False
                if known[match[1]]:
                    procedures.add(match[1])
        tracked |= bool(procedures)
        # Markdown can contain pasted progress sections. Only the separate
        # approval decision can attest to reuse of the named procedure.
        confirmed += int(accepted and not rejected and not relayed
                         and any("reuse:" + name in kinds for name in procedures))
        # Ambiguous references cannot assign one task to multiple patterns.
        title_key = " ".join(_PERIOD.sub("", task.title.casefold()).split())
        if len(procedures) == 1:
            signal, key = "procedure", next(iter(procedures))
        elif title_key:
            signal, key = "repeated_title", title_key
        else:
            continue
        groups[project, signal, key].append({
            "task_id": task.id,
            "outcome": "approved" if accepted else "agent_relayed" if relayed else "completed",
            "weight": "strong" if accepted else "weak" if relayed else "unverified",
            "rejected": rejected,
            "resolution_edited": history[0].edited_at is not None,
        })

    patterns: list[dict[str, Any]] = []
    for (project_id, signal, key), examples in groups.items():
        if len(examples) < 2:
            continue
        approvals = sum(e["outcome"] == "approved" for e in examples)
        rejections = sum(e["rejected"] for e in examples)
        patterns.append({
            "project_id": project_id,
            "signal": signal,
            "hint": _action_hint(key) if signal == "repeated_title" else "procedure",
            "skill": key if signal == "procedure" else None,
            "action": "review_rejections" if rejections else "check_for_reusable_procedure",
            "completed": len(examples),
            "accepted": approvals,
            "rejected": rejections,
            "examples": examples[:MAX_EXAMPLES],
        })
    patterns.sort(key=lambda p: (p["accepted"], p["completed"]), reverse=True)
    return {
        "tasks_examined": len(tasks),
        "repeated_patterns": len(patterns),
        "reuse_confirmed": confirmed if tracked else None,
        "incomplete": bool(partial or invalid or skipped or len(tasks) < len(recent)),
        "quality": quality,
        "patterns": patterns[:MAX_PATTERNS],
        "waiting": waiting[:MAX_WAITING],
        "due_soon": sorted(due_soon, key=lambda d: d["due"])[:MAX_WAITING],
        "coverage": {
            "window_days": WINDOW_DAYS, "invalid": invalid, "skipped": skipped,
            "board_unavailable": board is None,
            "tasks_truncated": len(tasks) < len(recent), "decisions_partial": partial,
            "waiting": len(waiting), "due_soon": len(due_soon),
        },
    }
