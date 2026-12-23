"""A running turn that went silent is reported, and Stop always gets out of it."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from ciao import turn_stall
from ciao.models import ResultEvent
from ciao.turn_stall import STALL_IDLE_SECONDS, STALL_STEP_SECONDS, QuietTurn, disk_state, is_stalled
from tests.test_acp_session import _started
from tests.test_chat_retry import _make_manager


@pytest.mark.parametrize(("turn", "stalled"), [
    (None, False),
    (QuietTurn(STALL_IDLE_SECONDS - 1, False), False),
    (QuietTurn(STALL_IDLE_SECONDS, False), True),
    (QuietTurn(STALL_STEP_SECONDS - 1, True), False),
    (QuietTurn(STALL_STEP_SECONDS, True), True),
])
def test_an_open_step_earns_more_patience(turn: QuietTurn | None, stalled: bool) -> None:
    assert is_stalled(turn) is stalled


def test_low_disk_is_blamed_only_near_the_moment_the_turn_went_quiet() -> None:
    turn = QuietTurn(600, False)
    assert disk_state(turn, 0) == "full"
    assert disk_state(turn, 60) == disk_state(turn, 650) == "was_full"
    assert disk_state(turn, 600 + turn_stall.DISK_LOW_LEAD_SECONDS + 1) == ""
    assert disk_state(turn, None) == ""


async def test_session_tracks_silence_and_open_steps(tmp_path: Path) -> None:
    call = {"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "patch", "kind": "edit", "status": "in_progress"}
    done = {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed"}
    async with _started(
        tmp_path, prompts=[{"steps": [{"update": call}, {"sleep_ms": 300}, {"update": done}, {"await_cancel": True}]}],
    ) as h:
        session = h.session
        assert session.quiet_turn is None
        stream = session.prompt([{"type": "text", "text": "go"}], display="go")
        seen: list[tuple[str, bool]] = []

        async def consume() -> None:
            async for event in stream:
                turn = session.quiet_turn
                if turn is not None:
                    seen.append((event.type, turn.step_open))

        task = asyncio.create_task(consume())
        async with asyncio.timeout(10):
            while not any(kind == "tool_result" for kind, _ in seen):
                await asyncio.sleep(0.01)
        assert ("tool_use", True) in seen
        assert ("tool_result", False) in seen
        session._last_update_at -= STALL_IDLE_SECONDS
        assert is_stalled(session.quiet_turn)
        await session.cancel()
        await asyncio.wait_for(task, 10)
        assert session.quiet_turn is None


async def _hang(chat_id: str, prompt: str, images: Any = None, **kwargs: Any) -> Any:
    await asyncio.Event().wait()
    yield ResultEvent(type="result", result="never")


async def test_sweep_reports_a_silent_turn_once_and_clears_it(tmp_path: Path, monkeypatch) -> None:
    manager = _make_manager(tmp_path)
    chat = manager.create_chat(manager.create_project("p", workspace="personal").project_id, title="c")
    cid = chat.chat_id
    monkeypatch.setattr(manager, "stream_chat", _hang)
    monkeypatch.setattr("ciao.web.project_chats.shutil.disk_usage", lambda _path: SimpleNamespace(free=0))
    published: list[dict[str, Any]] = []
    stream = manager.start_stream(cid, "go")
    service = SimpleNamespace(quiet_turn=QuietTurn(STALL_IDLE_SECONDS + 5, False))
    manager._providers[cid] = service  # type: ignore[assignment]
    monkeypatch.setattr(manager._events, "publish", published.append)

    def reports() -> list[Any]:
        return [p["stalled"] for p in published if p["type"] == "chat_stalled"]

    try:
        chat.pending_question = "waiting for the person"
        await manager.sweep_stalled_turns()
        assert reports() == []
        chat.pending_question = ""

        await manager.sweep_stalled_turns()
        await manager.sweep_stalled_turns()
        assert len(reports()) == 1
        assert reports()[0]["disk"] == "full" and reports()[0]["step_open"] is False
        assert list(manager.stalled_turns_by_chat()) == [cid]

        service.quiet_turn = QuietTurn(1, False)
        assert manager.stalled_turns_by_chat() == {}
        await manager.sweep_stalled_turns()
        assert reports()[1:] == [None]
    finally:
        manager._providers.pop(cid, None)
        await asyncio.wait_for(manager.stop_chat(cid), 10)
        assert manager._broker.get(cid) is not stream


@pytest.mark.parametrize("abort_error", [False, True])
async def test_stop_ends_a_hung_recovery_and_its_retry(tmp_path: Path, monkeypatch, abort_error: bool) -> None:
    manager = _make_manager(tmp_path)
    manager._STOP_GRACE_S = 0.2
    chat = manager.create_chat(manager.create_project("p", workspace="personal").project_id, title="c")
    chat.session_id, chat.last_error, chat.last_response_status = "session", "failure", "error"
    manager._save()
    assert manager.schedule_continue_recovery(chat.chat_id, "session", "failure", 0)
    manager._cancel_retry_task(chat.chat_id)
    entered, aborted = asyncio.Event(), asyncio.Event()

    async def provider(chat_id: str, prompt: str, images: Any = None, **kwargs: Any) -> Any:
        entered.set()
        await aborted.wait()
        yield ResultEvent(type="result", result="aborted", is_error=True, session_id="session")

    class Handle:
        async def stop(self) -> None:
            if abort_error:
                aborted.set()

    async def disconnect() -> None:
        return None

    monkeypatch.setattr(manager, "stream_chat", provider)
    assert manager.try_chat_retry_now(chat.chat_id) is not None
    await asyncio.wait_for(entered.wait(), 5)
    assert manager.recovery_status(chat.chat_id)["recovery_state"] == "in_flight"  # type: ignore[index]
    manager._providers[chat.chat_id] = SimpleNamespace(  # type: ignore[assignment]
        active_handle=Handle, disconnect=disconnect, background_work_outstanding=False,
        can_drain=False, native_followups_unsettled=False, late_turn_open=False, late_managed_attachment=None,
    )

    assert await asyncio.wait_for(manager.stop_chat(chat.chat_id), 10) is True

    assert manager._broker.get(chat.chat_id) is None
    assert chat.retry_status == "stopped" and chat.retry_recovery == ""
    assert manager.try_chat_retry_now(chat.chat_id) is None
