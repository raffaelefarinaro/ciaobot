from datetime import UTC, datetime, timedelta
import json
from pathlib import Path

import pytest

from ciao import task_learning
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.task_board import TaskBoardStore, TaskDocument
from ciao.task_decisions import append_decision, decisions_path
from ciao.task_learning import task_learning_digest


@pytest.fixture
def config(tmp_path: Path) -> CiaoConfig:
    return CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            name: WorkspaceConfig(name=name, vault_root=f"memory-vault/{name}")
            for name in ("one", "two")
        },
    )


def _board(config: CiaoConfig, workspace="one", stamp=None) -> TaskBoardStore:
    return TaskBoardStore(
        workspace=workspace, vault_root=config.workspace_vault_root(workspace),
        runtime_dir=config.state_path.parent, clock=lambda: stamp or datetime.now(UTC),
    )


def _move(board, doc, status="done") -> TaskDocument:
    return board.update(
        doc.record.id, expected_revision=doc.revision, changes={"status": status},
        actor="user", resolution="private resolution" if status == "done" else None,
    )


def _decision(config, doc, kind, actor="user", now=None, reason="private reason"):
    append_decision(
        config.workspace_vault_root("one"), task_id=doc.record.id,
        task_title=doc.record.title, task_created_by="", project_id=doc.record.project_id or "",
        attempt_id="a" * 32, attempt_state="ready_for_review", kind=kind, actor=actor,
        via="pwa" if actor == "user" else "cli", reason=reason, now=now,
    )


def test_patterns_are_scoped_content_free_and_distinct(config):
    board = _board(config)
    title = "Private nightly review"
    first = _move(board, board.create(title=title, project_id="proj-abcd1234", body="private text"))
    second = _move(board, board.create(title=title.upper(), project_id="proj-abcd1234"))
    _decision(config, first, "reject")
    _decision(config, first, "reject")
    _decision(config, first, "approve")
    _decision(config, second, "complete", "agent")
    _decision(config, second, "approve", "agent")
    _move(board, board.create(title=title, project_id="other"))
    _move(board, board.create(title="Something else", project_id="proj-abcd1234"))
    other = _board(config, "two")
    _move(other, other.create(title=title, project_id="proj-abcd1234"))
    result = task_learning_digest(config, "one")
    assert result == task_learning_digest(config, "one")
    assert "private" not in json.dumps(result).lower()
    assert result["tasks_examined"] == 4
    assert result["repeated_patterns"] == 1
    assert result["reuse_confirmed"] is None
    assert result["incomplete"] is False
    assert result["quality"]["accepted_with_rejection"] == 1
    assert result["quality"]["agent_relayed"] == 1
    pattern, = result["patterns"]
    assert pattern["completed"] == 2
    assert pattern["accepted"] == pattern["rejected"] == 1
    assert pattern["action"] == "review_rejections"
    assert {e["task_id"]: e["weight"] for e in pattern["examples"]} == {
        first.record.id: "strong", second.record.id: "weak",
    }


def test_reopened_and_reclosed_do_not_supply_evidence(config):
    board = _board(config)
    doc = _move(board, board.create(title="Repeat"))
    _decision(config, doc, "approve")
    reopened = _move(board, doc, "backlog")
    _move(board, board.create(title="Repeat"))
    pending = _move(board, board.create(title="Repeat"), "in_review")
    for _ in range(2):
        result = task_learning_digest(config, "one")
        assert result["quality"]["reopened"] == 1
        assert result["quality"]["accepted"] == 0
        assert result["patterns"] == []
        assert result["waiting"] == [{"task_id": pending.record.id, "project_id": None, "action": "review"}]
        if reopened.record.status == "backlog":
            reopened = _move(board, reopened)


def test_utc_window_filters_before_limit_and_ignores_recent_edits(config, monkeypatch):
    start = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=29)
    old = _board(config, stamp=start - timedelta(seconds=1))
    for _ in range(4):
        stale = _move(old, old.create(title="Repeat"))
    board = _board(config, stamp=start)
    board.update(stale.record.id, expected_revision=stale.revision, changes={},
                 resolution="edited", actor="user")
    recent = _move(board, board.create(title="Repeat"))
    _decision(config, recent, "reject", now=start - timedelta(seconds=1))
    _decision(config, recent, "approve", now=start)
    monkeypatch.setattr(task_learning, "MAX_TASKS", 2)
    result = task_learning_digest(config, "one")
    assert result["incomplete"] is False
    assert result["tasks_examined"] == 2
    assert result["quality"]["completed"] == result["quality"]["accepted"] == 1
    assert result["quality"]["rejected"] == result["repeated_patterns"] == 0


def test_unknown_empty_and_unsafe_inputs(config, tmp_path):
    with pytest.raises(ValueError):
        task_learning_digest(config, "../two")
    root = config.workspace_vault_root("one")
    assert task_learning_digest(config, "one")["tasks_examined"] == 0
    assert not root.exists()
    board = _board(config)
    _move(board, board.create(title="private", project_id="<private>"))
    safe = _move(board, board.create(title="private"))
    _decision(config, safe, "approve")
    other = tmp_path / "other"
    decisions_path(root).rename(other)
    decisions_path(root).symlink_to(other)
    result = task_learning_digest(config, "one")
    assert result["incomplete"]
    assert result["coverage"]["decisions_partial"]
    assert result["coverage"]["skipped"] == 1
    assert result["quality"]["accepted"] == 0
    assert "private" not in json.dumps(result)
    foreign = config.workspace_vault_root("two")
    foreign.mkdir(parents=True)
    (foreign / "Workspace").symlink_to(root / "Workspace", target_is_directory=True)
    unavailable = task_learning_digest(config, "two")
    assert unavailable["incomplete"] and unavailable["coverage"]["board_unavailable"]
    assert unavailable["tasks_examined"] == 0


def test_output_caps_keep_independent_totals(config, monkeypatch):
    board = _board(config)
    for title in ("A", "B"):
        for _ in range(2):
            _move(board, board.create(title=title))
        _move(board, board.create(title=title), "in_review")
    for name in ("MAX_PATTERNS", "MAX_WAITING", "MAX_EXAMPLES"):
        monkeypatch.setattr(task_learning, name, 1)
    result = task_learning_digest(config, "one")
    assert result["repeated_patterns"] == result["coverage"]["waiting"] == 2
    assert len(result["patterns"]) == len(result["waiting"]) == 1
    assert len(result["patterns"][0]["examples"]) == 1
    monkeypatch.setattr(task_learning, "MAX_TASKS", 1)
    assert task_learning_digest(config, "one")["incomplete"]


def test_named_procedure_crosses_titles_but_reuse_requires_the_person(config):
    skill = config.agent_root("one") / "skills" / "weekly-summary"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("# Weekly summary")
    board = _board(config)
    for index, (actor, note) in enumerate([
        ("user", "Procedure: weekly-summary"),
        ("agent", "Procedure: weekly-summary\nReused: weekly-summary"),
        ("user", "Procedure: weekly-summary"),
        ("user", "Procedure: private-unknown"),
        ("user", "Procedure: weekly-summary\nReused: weekly-summary"),
    ]):
        doc = _move(board, board.create(title=f"Report {index}"), "in_progress")
        doc = board.add_update(doc.record.id, expected_revision=doc.revision, actor=actor, text=note)
        doc = _move(board, doc)
        if index == 2:
            _decision(config, doc, "reject")
        _decision(config, doc, "approve", reason="Done.\nReused: weekly-summary" if index in (0, 2) else "")
    result = task_learning_digest(config, "one")
    assert result["reuse_confirmed"] == 1
    assert result["quality"]["user_updates"] == 4
    assert result["quality"]["agent_updates"] == 1
    pattern, = result["patterns"]
    assert pattern["skill"] == "weekly-summary"
    assert pattern["completed"] == 4
    assert "private-unknown" not in json.dumps(result)


def test_project_identifier_goes_through_redaction_before_ranking(config):
    board = _board(config)
    opaque = "a" * 44
    _move(board, board.create(title="Review", project_id=opaque), "in_review")
    data = task_learning_digest(config, "one")
    assert data["incomplete"] and data["waiting"] == []
    assert opaque not in json.dumps(data)


def test_dated_recurrence_and_portable_decision_read(config, monkeypatch):
    from ciao import care_report
    import os

    board = _board(config)
    for title in ("Pipeline 2026-W47", "Pipeline 2026-11-29", "2026-W47", "2026-W48"):
        _decision(config, _move(board, board.create(title=title)), "approve")
    monkeypatch.setattr(care_report, "_fd_relative_supported", lambda: False)
    with monkeypatch.context() as m:
        for flag in ("O_NONBLOCK", "O_NOFOLLOW"):
            m.delattr(os, flag, raising=False)
        rows, partial = task_learning._decisions(
            config.workspace_vault_root("one"), datetime.now(UTC) - timedelta(days=1),
            datetime.now(UTC) + timedelta(days=1),
        )
    assert len(rows) == 4 and not partial
    pattern, = task_learning_digest(config, "one")["patterns"]
    assert pattern["completed"] == 2 and pattern["signal"] == "repeated_title"


def test_shadow_review_ranks_future_checks_and_suppresses_weak_evidence(config):
    from ciao.learning_opportunities import learning_digest

    board = _board(config)
    today = datetime.now(UTC).date()
    for days in (8, 7, 1, 0, -1):
        board.create(title="Private follow-up", due=today + timedelta(days=days), project_id="sales")
    for title in ("Private report", "Weak claim"):
        for _ in range(2):
            doc = _move(board, board.create(title=title, project_id="sales"))
            if title == "Private report":
                _decision(config, doc, "approve")
            else:
                _decision(config, doc, "complete", "agent")
    digest = learning_digest(config, "one")
    assert "Private" not in json.dumps(digest)
    assert [r["check"] for r in digest["shortlist"]] == [
        "verify_dependency", "verify_dependency", "verify_recurring_work",
    ]
    assert digest["shortlist"][0]["due"] == (today + timedelta(days=1)).isoformat()


def test_long_running_wait_still_due_but_only_closed_vocabulary_leaves_board(config):
    board = _board(config, stamp=datetime.now(UTC) - timedelta(days=50))
    board.create(title="Follow up private negotiation", project_id="sales",
                 due=datetime.now(UTC).date() + timedelta(days=1))
    data = task_learning_digest(config, "one")
    assert data["due_soon"][0]["hint"] == "follow_up"
    assert "negotiation" not in json.dumps(data)


@pytest.mark.asyncio
@pytest.mark.parametrize(("feedback", "confirm"), [
    ("", False), ("Reused: weekly-summary", False), ("Use complete weeks.", True), ("", True),
])
async def test_approval_feedback_is_separate_from_reuse(tmp_path, feedback, confirm):
    from tests.test_task_delegation import _decisions, _review_ready

    plane, _, task, _ = await _review_ready(tmp_path)
    skill = plane.config.agent_root("personal") / "skills" / "weekly-summary"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("# Summary")
    updated = plane.workspace_task_add_update(
        "personal", task["id"], expected_revision=task["revision"],
        actor="user", text="Procedure: weekly-summary",
    )
    reason = "Reused: weekly-summary" if confirm else ""
    saved = plane.workspace_task_action(
        "personal", "complete", task["id"], expected_revision=updated["revision"],
        actor="user", resolution=feedback, reason=reason,
    )
    assert saved["resolution"] == feedback
    assert [row["reason"] for row in _decisions(plane)] == [reason]
    digest = task_learning_digest(plane.config, "personal")
    assert digest["quality"]["accepted"] == 1
    assert digest["reuse_confirmed"] == int(confirm)
