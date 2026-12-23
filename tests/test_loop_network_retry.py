"""A chat-owned loop and the network retry one of its runs can leave behind."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from ciao.control_plane import CiaoControlPlane, McpPrincipal
from ciao.schedules import ScheduleEntry, ScheduleStore
from ciao.web.project_chats import _load_retry_provenance
from tests.test_chat_retry import _consume, _make_manager, _ok_result


def _setup(tmp_path: Path, *, every: int, max_runs: int = 12) -> tuple[Any, Any, ScheduleEntry, Any]:
    store = ScheduleStore(tmp_path)
    pcm = _make_manager(tmp_path, schedule_store=store)
    project = pcm.create_project("loops", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="loop")
    loop = store.create_owned_loop(
        owner_chat_id=chat.chat_id, prompt="check", interval_minutes=every,
        max_runs=max_runs, now=datetime.now(UTC),
    )
    cp = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    principal = McpPrincipal(
        token_id="t", chat_id=chat.chat_id, project_id=project.project_id,
        workspace="personal", provider="opencode",
    )

    def set_retry(prompt: str = "") -> dict[str, Any]:
        return cp.chat_retry_update(principal, chat.chat_id, "set", prompt=prompt, kind="network")["data"]

    return pcm, chat, loop, set_retry


async def _turn(pcm: Any, chat: Any, during: Any = None, **kwargs: Any) -> Any:
    """Run one turn; ``during`` is called while it is in flight and its answer returned."""
    seen: list[Any] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        if during is not None:
            seen.append(during())
        yield _ok_result(chat)

    pcm.stream_chat = fake_stream_chat
    stream = pcm.start_stream(chat.chat_id, "wake", **kwargs)
    await asyncio.wait_for(_consume(stream), timeout=10.0)
    return seen[0] if seen else None


def _wake(loop_id: str) -> dict[str, Any]:
    return {"unattended": True, "origin": "loop", "_loop_dispatch": (loop_id, "-#1")}


async def test_no_retry_is_set_when_the_loop_runs_again_first(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=5)
    out = await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))
    assert out["status"] == "not_needed"
    assert out["loop_next_run"]
    assert chat.retry_status == ""


@pytest.mark.parametrize("case", ["slow_loop", "last_run", "other_prompt"])
async def test_a_retry_is_set_when_the_loop_does_not_cover_it(tmp_path: Path, case: str) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60 if case == "slow_loop" else 5)
    if case == "last_run":
        pcm.schedule_store.update_fields(loop.schedule_id, {"run_count": loop.max_runs})
    prompt = "something else" if case == "other_prompt" else ""
    await _turn(pcm, chat, lambda: set_retry(prompt), **_wake(loop.schedule_id))
    assert chat.retry_status == "pending"
    assert chat.retry_provenance.get("loop_id") == (None if case == "other_prompt" else loop.schedule_id)
    pcm.stop_chat_retry(chat.chat_id)


async def test_the_loops_next_successful_run_drops_its_retry(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60)
    await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))
    assert chat.retry_status == "pending"
    await _turn(pcm, chat, **_wake(loop.schedule_id))
    assert chat.retry_status == ""


async def test_a_run_that_sets_a_new_retry_keeps_it(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60)
    for _ in range(2):
        await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))
        assert chat.retry_status == "pending"
    pcm.stop_chat_retry(chat.chat_id)


async def test_another_loops_run_leaves_the_retry_alone(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60)
    await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))
    await _turn(pcm, chat, **_wake("sched-other"))
    assert chat.retry_status == "pending"
    pcm.stop_chat_retry(chat.chat_id)


async def test_a_loop_run_leaves_a_retry_no_loop_set(tmp_path: Path) -> None:
    pcm, chat, loop, _set_retry = _setup(tmp_path, every=5)
    assert pcm.arm_network_retry(chat.chat_id, "job") == "armed"
    await _turn(pcm, chat, **_wake(loop.schedule_id))
    assert chat.retry_status == "pending"
    pcm.stop_chat_retry(chat.chat_id)


async def test_a_fired_retry_still_belongs_to_its_loop(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60)
    await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        set_retry()
        yield _ok_result(chat)

    pcm.stream_chat = fake_stream_chat
    stream = pcm.try_chat_retry_now(chat.chat_id)
    assert stream is not None
    await asyncio.wait_for(_consume(stream), timeout=10.0)
    assert chat.retry_status == "pending"
    assert chat.retry_provenance["loop_id"] == loop.schedule_id
    await _turn(pcm, chat, **_wake(loop.schedule_id))
    assert chat.retry_status == ""


def test_the_loop_id_survives_a_reload_and_a_malformed_one_is_dropped() -> None:
    row = {"origin": "agent_send", "hops": 1}
    assert _load_retry_provenance({**row, "loop_id": "sched-1"}) == {**row, "loop_id": "sched-1"}
    assert _load_retry_provenance({**row, "loop_id": 7}) == row
    failure = {"failed_at": "2026-12-23T15:33:00Z", "loop_run": 10}
    assert _load_retry_provenance({**row, **failure}) == {**row, **failure}
    assert _load_retry_provenance({**row, "failed_at": 5, "loop_run": True}) == row


async def test_the_retry_names_the_loop_run_that_failed(tmp_path: Path) -> None:
    pcm, chat, loop, set_retry = _setup(tmp_path, every=60)
    pcm.schedule_store.update_fields(loop.schedule_id, {"run_count": 3})
    await _turn(pcm, chat, set_retry, **_wake(loop.schedule_id))
    retry = chat.to_dict(local=True)["retry"]
    assert retry["loop_run"] == 3
    assert retry["failed_at"]
    pcm.stop_chat_retry(chat.chat_id)
    assert "failed_at" not in chat.to_dict(local=True)["retry"]
