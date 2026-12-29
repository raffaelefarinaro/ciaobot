"""Shadow review with real proposal files and no schedule or model calls."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from ciao import cli, learning_opportunities as learning
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.proposal_files import check
from ciao.skill_proposals import learning_history, read_proposals
from tests.test_skill_proposals import _write, proposal


@pytest.fixture
def config(tmp_path: Path) -> CiaoConfig:
    cfg = CiaoConfig(
        pwa_auth_token="test-secret", workspace_root=tmp_path, state_path=tmp_path / ".runtime",
        media_root=tmp_path / "media", vault_root=tmp_path / "memory-vault",
        workspaces={name: WorkspaceConfig(name=name, vault_root=f"memory-vault/{name}")
                    for name in ("personal", "work")},
    )
    for name in cfg.workspace_names():
        cfg.workspace_vault_root(name).mkdir(parents=True, exist_ok=True)
    return cfg


def test_history_is_minimal_and_does_not_reopen_decisions(tmp_path: Path) -> None:
    today = datetime.now(UTC).date()
    for i, (kind, status, days) in enumerate([
        ("skill-edit", "applied", 29), ("skill-edit", "rejected", 30),
        ("automation", "rejected", 6), ("automation", "rejected", 7),
    ]):
        _write(tmp_path, f"case-{i}.md", proposal(
            kind=kind, status=status, created=(today - timedelta(days=days)).isoformat(),
            change="Private procedure", extra="Private body"))
    data = learning_history(tmp_path)
    assert not data["incomplete"]
    assert all(set(i) == {"created", "status", "type", "target"} for i in data["items"])
    assert read_proposals(tmp_path)["items"] == []
    result = learning._feedback(data, today)
    assert result["remaining"] == 2
    assert result["counts"] == {
        "skill_proposed": 1, "skill_applied": 1, "skill_rejected": 0,
        "command_proposed": 0, "command_applied": 0, "command_rejected": 0,
        "preference_proposed": 0, "preference_applied": 0, "preference_rejected": 0,
        "automation_proposed": 2, "automation_applied": 0, "automation_dismissed": 2,
    }
    assert {i["type"]: i["rule"] for i in result["previous"]} == {
        "automation": "explicit_request_only", "skill-edit": "new_evidence_required",
    }


def test_cli_only_emits_collapsed_interactions_in_active_workspace(config, monkeypatch, capsys):
    from types import SimpleNamespace

    from ciao.interaction_learning import record

    monkeypatch.setenv("CIAO_ACTIVE_WORKSPACE", "work")
    monkeypatch.setattr(CiaoConfig, "from_env", lambda *_: config)
    registry = {"projects": {}, "chats": {}}
    for workspace in ("work", "personal"):
        monkeypatch.setattr(config.workspace(workspace), "_lifetime_persisted", True)
        project = SimpleNamespace(workspace=workspace)
        registry["projects"][workspace] = vars(project)
        for i in range(5):
            chat = SimpleNamespace(project_id=workspace, schedule_id="", helper={}, forked_from_chat_id="",
                                   last_response="Tests passed.", interactions={})
            record(config, project, chat, "typed", "Review changes for Private Client" if workspace == "work"
                   else "Summarize email for Private Client")
            registry["chats"][f"{workspace}-{i}"] = vars(chat)
    path = config.state_path.parent / "web_projects.json"
    path.write_text(json.dumps(registry))
    before = path.read_bytes()
    assert cli.main(["learning-digest"]) == 0
    output = capsys.readouterr().out
    assert "Private Client" not in output and "summarize email" not in output
    patterns = json.loads(output)["interactions"]["patterns"]
    assert [(r["target"], r["chat_count"]) for r in patterns] == [("review changes", 5)]
    assert path.read_bytes() == before
    del registry["chats"]["work-1"]
    path.write_text(json.dumps(registry))
    assert cli.main(["learning-digest"]) == 0
    assert json.loads(capsys.readouterr().out)["interactions"]["patterns"] == []


def test_interaction_leads_share_budget_and_decision_history(config, monkeypatch):
    vault = config.workspace_vault_root("work")
    today = datetime.now(UTC).date()
    old = (today - timedelta(days=8)).isoformat()
    signals = {
        "patterns": [
            dict(project_id="atlas", kind=kind, target=target, count=8, chat_count=5, examples=["verified: 5"])
            for kind, target in [
                ("command-use", "/frequent"),
                ("command-improvement", "/weekly-summary"),
                ("command-improvement", "/weekly-summary"),
                ("interaction-preference", "verified:agree"),
                ("recurring-prompt", "review code"),
            ]
        ],
        "archive": {"manual": 2}, "evaluation": {"sample": 7},
    }

    def interactions(cfg, workspace):
        assert cfg is config and workspace == "work"
        return signals

    monkeypatch.setattr(learning, "interaction_digest", interactions)
    digest = learning.learning_digest(config, "work")
    assert digest["interactions"] == signals
    assert [lead["target"] for lead in digest["shortlist"]] == ["weekly-summary", "verified-agree", "review-code"]
    for i in range(2):
        _write(vault, f"declined-{i}.md", proposal(kind="command-edit", status="rejected", created=old))
    _write(vault, "preference.md", proposal(kind="interaction-preference", created=today.isoformat())
           .replace("weekly-summary", "verified-agree"))
    _write(vault, "prior.md", proposal(kind="skill-edit", status="applied", created=old)
           .replace("weekly-summary", "review-code"))
    digest = learning.learning_digest(config, "work")
    lead, = digest["shortlist"]
    assert lead["target"] == "review-code" and lead["rule"] == "new_evidence_required"
    assert digest["feedback"]["remaining"] == 2
    assert digest["feedback"]["counts"]["command_rejected"] == 2
    assert digest["feedback"]["counts"]["preference_proposed"] == 1
    for kind in ("command-edit", "automation"):
        _write(vault, f"{kind}.md", proposal(kind=kind, status="rejected", created=today.isoformat()))
    assert learning.learning_digest(config, "work")["shortlist"] == []


def test_shadow_command_is_scoped_read_only_and_retry_safe(
    config: CiaoConfig, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    vault = config.workspace_vault_root("work")
    date = datetime.now(UTC).date().isoformat()
    _write(config.workspace_vault_root("personal"), "private.md",
           proposal(created=date).replace("weekly-summary", "other-workspace"))
    for i in range(3):
        _write(vault, f"idea-{i}.md", proposal(kind="automation", created=date)
               .replace("weekly-summary", f"follow-up-{i}"))
    monkeypatch.setenv("CIAO_ACTIVE_WORKSPACE", "work")
    monkeypatch.setattr(CiaoConfig, "from_env", lambda *_: config)
    before = {p: p.read_bytes() for p in vault.rglob("*") if p.is_file()}
    for _ in range(2):
        assert cli.main(["learning-digest"]) == 0
        raw = capsys.readouterr().out
        assert "other-workspace" not in raw and "chat-a290cb48" not in raw
        result = json.loads(raw)
        assert result["feedback"]["remaining"] == 0
        assert len(result["feedback"]["previous"]) == 3
        assert {i["rule"] for i in result["feedback"]["previous"]} == {"skip_open"}
    assert before == {p: p.read_bytes() for p in vault.rglob("*") if p.is_file()}
    stats = learning.learning_summary(config, "work")
    assert stats["automation_proposed"] == 3 and stats["skill_proposed"] == 0
    assert "previous" not in stats and "tasks" not in stats


def test_missing_or_unregistered_workspace_never_falls_back(
    config: CiaoConfig, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CIAO_ACTIVE_WORKSPACE", raising=False)
    assert cli.main(["learning-digest"]) == 1
    monkeypatch.setenv("CIAO_ACTIVE_WORKSPACE", "unknown")
    monkeypatch.setattr(CiaoConfig, "from_env", lambda *_: config)
    assert cli.main(["learning-digest"]) == 1
    with pytest.raises(ValueError):
        learning.learning_digest(config, "unknown")


@pytest.mark.parametrize("change", [
    "See `/Users/someone/projects/example/Logs/Archive/`.",
    "/home/someone/projects/example/logs/archive",
    "/Users/alice/projects/550e8400-e29b-41d4-a716-446655440000/logs",
])
def test_paths_preserve_prior_decisions(config: CiaoConfig, change: str) -> None:
    vault = config.workspace_vault_root("work")
    text = proposal(change=change, status="rejected")
    assert check(text, filename="prior.md") == []
    _write(vault, "prior.md", text)
    feedback = learning.learning_digest(config, "work")["feedback"]
    assert not feedback["incomplete"] and feedback["remaining"] > 0
    assert feedback["previous"][0]["rule"] == "new_evidence_required"


@pytest.mark.parametrize("value", [
    "YWJj/" + "ZGVm" * 11 + "abc",
    "/Users/example/" + "a" * 44,
    r"\x61" * 44,
])
def test_digest_names_file_without_token(config: CiaoConfig, value: str) -> None:
    vault = config.workspace_vault_root("work")
    text = proposal(change=f'"See `{value}`."', status="applied")
    problems = check(text, filename="prior.md")
    assert len(problems) == 1 and "credential-shaped" in problems[0]
    _write(vault, "prior.md", text)
    assert learning_history(vault)["items"] == []
    feedback = learning.learning_digest(config, "work")["feedback"]
    assert feedback["incomplete"] and feedback["remaining"] == 0
    assert feedback["diagnostics"] == [
        {"path": "Workspace/Proposals/prior.md", "reason": "credential-shaped text"}
    ]
    assert value not in repr((feedback, problems)) and "a" * 44 not in repr((feedback, problems))


def test_incomplete_inventory_suppresses_suggestions(config: CiaoConfig) -> None:
    vault = config.workspace_vault_root("work")
    path = _write(vault, "normal.md", proposal())
    path.with_name("unsafe.md").symlink_to(path)
    result = learning.learning_digest(config, "work")
    assert result["feedback"]["incomplete"] and not result["feedback"]["remaining"]
    assert result["feedback"]["diagnostics"][0]["path"] == "Workspace/Proposals/unsafe.md"
    assert learning.learning_summary(config, "work")["skill_proposed"] is None


def test_numeric_yaml_date_does_not_crash_changes_feed(config: CiaoConfig) -> None:
    _write(config.workspace_vault_root("work"), "bad.md", proposal(created="20261223"))
    assert learning.learning_summary(config, "work")["skill_proposed"] is None


@pytest.mark.parametrize("broken", [
    "---\ntype: [invalid\n---\n", proposal(status="unknown"), proposal(created="9999-01-01"),
])
def test_unreadable_prior_decisions_block_a_repeat_offer(config, broken):
    _write(config.workspace_vault_root("work"), "prior.md", broken)
    result = learning.learning_digest(config, "work")
    assert result["feedback"]["remaining"] == 0 and result["feedback"]["incomplete"]
    assert result["feedback"]["diagnostics"][0]["path"] == "Workspace/Proposals/prior.md"


def test_incomplete_task_history_is_not_zero(
    config: CiaoConfig, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(learning, "task_learning_digest", lambda *_: {"incomplete": True})
    assert learning.learning_digest(config, "work")["feedback"]["remaining"] == 0
    assert learning.learning_summary(config, "work")["tasks_examined"] is None
