"""Automatic memory suggestions: tool-free calls, bounded passes, and nothing lost on failure."""

import json
from pathlib import Path
from typing import Any

import pytest

from ciao import job_runs, memory_queue_drafting as drafting
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef
from ciao.providers.oneshot import OneShotError
from tests.test_workspace_archive import _config as workspace_config

NONE = '{"proposals":[]}'


@pytest.fixture
def setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    config = workspace_config(tmp_path)
    config.persist_workspace_registry()
    workspace = config.workspace("personal")
    assert workspace is not None
    runs: list[Any] = []
    monkeypatch.setattr(job_runs, "record_run", runs.append)
    replies: list[Any] = []
    calls: list[dict[str, Any]] = []

    async def oneshot(prompt: str, **kwargs: Any) -> str:
        calls.append({"text": json.loads(prompt)["text"], **kwargs})
        reply = replies.pop(0) if replies else NONE
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(drafting, "run_oneshot", oneshot)

    def capture(name: str, provider: str = "opencode", model: str = "lab/model") -> str:
        source = SourceRef(
            workspace_lifetime_id=workspace.lifetime_id, kind="chat_archive", source_id=name, event_id=name, chat_id=name)
        store().capture(source, ModelRoute(provider=provider, model=model), name, private=False)
        return source.capture_id

    def store() -> CaptureStore:
        return CaptureStore(config.state_path.parent, workspace)

    return config, workspace, capture, store, replies, calls, runs


@pytest.mark.asyncio
async def test_pass_stages_suggestions_and_drops_checked_evidence(setup) -> None:
    config, workspace, capture, store, replies, calls, runs = setup
    old, new = capture("old"), capture("new")
    capture("codex", provider="codex")
    replies += ['```json\n{"proposals":[{"statement":"Peter prefers short updates.","basis":"user_said"}]}\n```']
    await drafting.draft_waiting(config, workspace)
    assert [call["text"] for call in calls] == ["new", "old"]
    assert [item.status for item in store().get(new).proposals] == ["pending"]
    assert store().get(old).status == "empty" and not store().get(old).evidence
    assert (runs[0].job, runs[0].status) == ("memory_drafting", "ok")
    assert runs[0].extra == {"workspace": "personal", "checked": 2, "with_suggestions": 1}
    await drafting.draft_waiting(config, workspace)
    assert len(calls) == 2 and len(runs) == 1


@pytest.mark.asyncio
async def test_unavailable_provider_keeps_evidence_and_stops_early(setup) -> None:
    config, workspace, capture, store, replies, calls, runs = setup
    ids = [capture(str(n)) for n in range(4)]
    replies += [OneShotError("signed out", transient=False)] * 2
    await drafting.draft_waiting(config, workspace)
    assert len(calls) == 2
    assert {(store().get(i).status, store().get(i).attempts, bool(store().get(i).evidence)) for i in ids} == {("ready", 0, True)}
    assert runs[0].status == "skipped" and "signed out" not in repr(runs[0])
    await drafting.draft_waiting(config, workspace)
    assert {store().get(i).status for i in ids} == {"empty"}


@pytest.mark.asyncio
async def test_signed_out_provider_does_not_block_a_working_one(setup, monkeypatch: pytest.MonkeyPatch) -> None:
    config, workspace, capture, store, replies, calls, runs = setup
    working = [capture(f"working {n}") for n in range(3)]
    # More rows than one pass handles, all newer than the working provider's.
    signed_out = [capture(f"signed out {n}", provider="claude", model="opus") for n in range(5)]
    monkeypatch.setattr(drafting, "PASS_LIMIT", 4)
    replies += [OneShotError("signed out", transient=False)] * 2
    await drafting.draft_waiting(config, workspace)
    assert [call["text"] for call in calls] == ["signed out 4", "signed out 3", "working 2", "working 1"]
    assert {store().get(i).status for i in working[1:]} == {"empty"}
    assert {store().get(i).status for i in [working[0], *signed_out]} == {"ready"}
    assert runs[0].status == "ok"
    assert runs[0].extra == {
        "workspace": "personal", "checked": 2, "with_suggestions": 0, "unavailable_providers": ["claude"],
        "unreachable": [signed_out[4], signed_out[3]],
    }


@pytest.mark.asyncio
async def test_failures_are_consecutive_per_provider(setup) -> None:
    config, workspace, capture, _store, replies, calls, _runs = setup
    for n in range(3):
        capture(f"opencode {n}")
        capture(f"claude {n}", provider="claude", model="opus")
    failure = OneShotError("signed out", transient=False)
    replies += [failure, NONE, failure, NONE, NONE]
    await drafting.draft_waiting(config, workspace)
    assert [call["text"] for call in calls] == ["claude 2", "opencode 2", "claude 1", "opencode 1", "opencode 0"]


@pytest.mark.asyncio
async def test_pass_is_bounded_and_skips_disabled_providers(setup, monkeypatch: pytest.MonkeyPatch) -> None:
    config, workspace, capture, _store, _replies, calls, _runs = setup
    for n in range(3):
        capture(str(n))
    capture("claude", provider="claude", model="opus")
    monkeypatch.setattr(config, "disabled_providers", ("claude",))
    monkeypatch.setattr(drafting, "PASS_LIMIT", 2)
    await drafting.draft_waiting(config, workspace)
    assert [call["text"] for call in calls] == ["2", "1"]


@pytest.mark.asyncio
async def test_every_call_is_isolated_from_the_users_setup(setup) -> None:
    config, workspace, capture, _store, _replies, calls, _runs = setup
    capture("claude", provider="claude", model="opus")
    capture("opencode")
    await drafting.draft_waiting(config, workspace)
    opencode, claude = calls
    assert all(call["require_selected_model"] and call["max_retries"] == 0 for call in calls)
    assert (claude["provider"], claude["model"]) == ("claude", "opus")
    env = opencode["env"]
    settings = json.loads(env["OPENCODE_CONFIG_CONTENT"])
    deny = [{"action": "*", "resource": "*", "effect": "deny"}]
    assert settings["permissions"] == settings["agents"]["plan"]["permissions"] == deny
    assert settings["agents"]["title"] == {"disabled": True}
    assert Path(env["XDG_CONFIG_HOME"]).name.startswith("ciaobot-memory-")
    assert not Path(env["XDG_CONFIG_HOME"]).exists()
    assert env["OPENCODE_DISABLE_PROJECT_CONFIG"] == "1" and env["OPENCODE_CONFIG"] == ""


@pytest.mark.asyncio
async def test_pass_reads_each_chat_through_the_given_reader(setup) -> None:
    config, workspace, capture, _store, _replies, _calls, _runs = setup
    capture("one")
    asked: list[str] = []
    await drafting.draft_waiting(config, workspace, lambda chat_id: asked.append(chat_id))
    assert asked == ["one"]


def test_last_check_finds_this_workspace_among_others(monkeypatch: pytest.MonkeyPatch) -> None:
    rows = [{"extra": {"workspace": name, "checked": n}} for n, name in enumerate(("work", "personal", "personal"))]
    monkeypatch.setattr(job_runs, "load_runs", lambda _limit: {"memory_drafting": {"recent": rows}})
    assert drafting.last_check("personal") == rows[1]
    assert drafting.last_check("other") is None
