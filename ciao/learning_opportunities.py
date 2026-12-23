"""Read-only weekly Care input and the smaller Memory · Changes projection."""

from __future__ import annotations

from collections import Counter
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from ciao.config import CiaoConfig
from ciao.skill_proposals import OPEN_STATUSES, learning_history
from ciao.task_learning import WINDOW_DAYS, task_learning_digest

WEEKLY_LIMIT = 3


def _feedback(history: dict[str, Any], today: date) -> dict[str, Any]:
    """Count proposal cohorts by creation date, never infer a run from approval."""
    first = today - timedelta(days=WINDOW_DAYS - 1)
    week = today - timedelta(days=6)
    counts: Counter[tuple[str, str]] = Counter()
    prior: dict[tuple[str, str], Counter[str]] = {}
    recent = 0
    incomplete = history["incomplete"]
    for item in history["items"]:
        kind, status, target = item["type"], item["status"], item["target"]
        created = date.fromisoformat(item["created"])
        if created > today:
            incomplete = True
            continue
        if created >= first:
            counts[kind, status] += 1
        if created >= week:
            recent += 1
        prior.setdefault((kind, target), Counter())[status] += 1

    def proposed(kind: str) -> int:
        return sum(n for (name, _), n in counts.items() if name == kind)

    return {
        "incomplete": incomplete,
        "remaining": 0 if incomplete else max(0, WEEKLY_LIMIT - recent),
        "previous": [
            {"type": kind, "target": target, "open": sum(c[s] for s in OPEN_STATUSES),
             "rule": ("skip_open" if any(c[s] for s in OPEN_STATUSES)
                      else "explicit_request_only" if c["rejected"] >= 2
                      else "new_evidence_required" if c["rejected"] or c["applied"]
                      else "review"),
             "applied": c["applied"], "rejected": c["rejected"]}
            for (kind, target), c in prior.items()
        ],
        "counts": {
            "skill_proposed": proposed("skill-edit"),
            "skill_applied": counts["skill-edit", "applied"],
            "skill_rejected": counts["skill-edit", "rejected"],
            "automation_proposed": proposed("automation"),
            "automation_applied": counts["automation", "applied"],
            "automation_dismissed": counts["automation", "rejected"],
        },
    }


def _shortlist(tasks: dict[str, Any], feedback: dict[str, Any]) -> list[dict[str, Any]]:
    """Rank leads for corroboration. No schedule, model call or proposal write."""
    if not feedback["remaining"]:
        return []
    prior = {(r["type"], r["target"]): r["rule"] for r in feedback["previous"]}
    leads: list[dict[str, Any]] = []
    for due in tasks["due_soon"]:
        if due["project_id"]:
            leads.append({**due, "check": "verify_dependency", "priority": 3})
    for pattern in tasks["patterns"]:
        skill = pattern["skill"]
        if not pattern["project_id"] or not pattern["accepted"]:
            continue
        rule = prior.get(("skill-edit", skill), "review")
        if rule in ("skip_open", "explicit_request_only"):
            continue
        if pattern["rejected"]:
            check = "verify_correction"
        elif pattern["accepted"] < 2:
            continue
        else:
            check = "verify_skill_change" if skill else "verify_recurring_work"
        leads.append({
            "project_id": pattern["project_id"], "skill": skill, "check": check,
            "rule": rule, "hint": pattern["hint"], "priority": 2 if pattern["rejected"] else 1,
            "task_ids": [e["task_id"] for e in pattern["examples"]],
        })
    return sorted(leads, key=lambda lead: -lead["priority"])[:feedback["remaining"]]


def learning_digest(config: CiaoConfig, workspace: str) -> dict[str, Any]:
    if not workspace or config.workspace(workspace) is None:
        raise ValueError("Unknown workspace")
    history = learning_history(Path(config.workspace_vault_root(workspace)))
    feedback = _feedback(history, datetime.now(UTC).date())
    tasks = task_learning_digest(config, workspace)
    if tasks["incomplete"]:
        feedback["remaining"] = 0
    return {"window_days": WINDOW_DAYS, "tasks": tasks, "feedback": feedback,
            "shortlist": _shortlist(tasks, feedback)}


def learning_summary(config: CiaoConfig, workspace: str) -> dict[str, Any]:
    digest = learning_digest(config, workspace)
    tasks, feedback = digest["tasks"], digest["feedback"]
    return {
        "window_days": digest["window_days"],
        **{k: None if tasks["incomplete"] else tasks[k]
           for k in ("tasks_examined", "repeated_patterns", "reuse_confirmed")},
        **{k: None if feedback["incomplete"] else n for k, n in feedback["counts"].items()},
    }
