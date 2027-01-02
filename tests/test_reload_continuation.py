"""The drive loop's reload after an agent called `chat_reload` mid-turn."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
from pathlib import Path
from types import SimpleNamespace

from ciao.cli_envelopes import RELOAD_CONTINUE_PROMPT
from ciao.control_plane import AgentPrincipal
from ciao.mcp_server import CiaoMcpService
from ciao.models import PromptNotStartedEvent, ResultEvent, ShellFinishedEvent
from ciao.provider_service import ProviderService
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import AcpSession, SessionJournal
from ciao.web import project_chats
from ciao.web.chat_actions_runtime import ACTION_HANDLERS
from ciao.web.routes_chat import _admit_message
from ciao.chat_actions import _VALIDATORS
from tests.test_chat_actions_runtime import ScriptedHandler
from tests.test_project_chats_queue import _make_manager


def _result(chat, *, is_error: bool = False) -> ResultEvent:
    return ResultEvent(
        type="result",
        result="assistant answer",
        session_id="sess-x",
        is_error=is_error,
        effective_model=chat.model,
        usage={},
        quota={},
        cost_usd=0.0,
    )


class _FakeProvider:
    provider = None  # ProviderService.provider before a provider exists
    background_work_outstanding = False
    background_activity_age = 0.0
    can_drain = False

    def __init__(self) -> None:
        self.disconnected = False

    async def disconnect(self) -> None:
        self.disconnected = True


async def _run(tmp_path: Path, first_turn, *, queue_during_first: str | None = None):
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-reload", workspace="work")
    chat = pcm.create_chat(project.project_id, title="reload")
    provider = _FakeProvider()
    pcm._providers[chat.chat_id] = provider  # type: ignore[assignment]
    turn_calls: list[str] = []
    seen_at_turn: list[tuple[bool, bool]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        seen_at_turn.append((provider.disconnected, chat_id in pcm._providers))
        is_error = False
        if len(turn_calls) == 1:
            is_error = bool(first_turn(pcm, chat_id))
            if queue_during_first:
                assert pcm.queue_message(chat_id, queue_during_first) is True
        yield _result(chat, is_error=is_error)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    drive = pcm._streaming.drive_task(chat.chat_id, stream)
    assert drive is not None
    await asyncio.wait_for(asyncio.create_task(consume(stream)), timeout=5.0)
    # The stream ends before drive()'s post-turn tail; await the tail too.
    await asyncio.wait_for(drive, timeout=5.0)
    return pcm, chat, provider, turn_calls, seen_at_turn, captured


def _arm(pcm, cid):
    assert pcm.arm_reload_continuation(cid) is True


async def test_reload_runs_one_hidden_continuation_after_disconnecting(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, seen, captured = await _run(tmp_path, _arm)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    assert len([e for e in captured if e.get("type") == "user_echo"]) == 1
    assert provider.disconnected is True
    assert seen[1] == (True, False)
    assert chat.user_turn_count == 1


async def test_reload_with_a_queued_message_reloads_without_a_hidden_turn(
    tmp_path: Path,
) -> None:
    _, _, provider, turn_calls, seen, _ = await _run(
        tmp_path, _arm, queue_during_first="msg A"
    )
    assert turn_calls == ["initial", "msg A"]
    assert RELOAD_CONTINUE_PROMPT not in turn_calls
    assert provider.disconnected is True
    assert seen[1] == (True, False)


async def test_no_reload_after_a_user_stop(tmp_path: Path) -> None:
    def first(pcm, cid):
        _arm(pcm, cid)
        pcm.get_active_stream(cid).user_stopped = True

    _, _, provider, turn_calls, _, _ = await _run(tmp_path, first)
    assert turn_calls == ["initial"]
    assert provider.disconnected is False


async def test_reload_skipped_while_background_work_outstanding(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)

    def first(pcm, cid):
        _arm(pcm, cid)
        pcm._providers[cid].background_work_outstanding = True

    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, first)
    assert turn_calls == ["initial"]
    assert provider.disconnected is False
    assert f"Reload continuation for chat {chat.chat_id} dropped" in caplog.text
    assert chat.chat_id not in pcm._reload_continuations


async def test_a_stop_during_the_reload_runs_no_hidden_turn(tmp_path: Path) -> None:
    """Stop pressed while the provider disconnects: the between-turns stop check (#1109) runs no hidden turn."""
    holder: dict = {}

    def first(pcm, cid):
        _arm(pcm, cid)
        stream = pcm.get_active_stream(cid)
        holder["stream"] = stream
        provider = pcm._providers[cid]

        async def stopping_disconnect() -> None:
            provider.disconnected = True
            stream.user_stopped = True

        provider.disconnect = stopping_disconnect

    _, _, provider, turn_calls, _, _ = await _run(tmp_path, first)
    assert turn_calls == ["initial"]
    assert provider.disconnected is True
    assert holder["stream"].user_stopped is False


class _Impl:
    """The provider instance the first ProviderService builds: it runs the turn that calls chat_reload."""

    cli_connected = True
    native_followups_unsettled = False
    background_work_outstanding = False
    background_activity_age = 0.0
    seconds_since_activity = 0.0
    can_drain = False
    current_session_id = "native-session"
    continuation_hook = shells_hook = idle_checkpoint_hook = None

    def __init__(self, pcm, chat):
        self.pcm, self.chat = pcm, chat

    async def run_streaming(self, request, register_handle):
        assert self.pcm.arm_reload_continuation(self.chat.chat_id)
        yield ResultEvent(type="result", result="reloading", session_id="native-session")

    async def disconnect(self):
        return None


def _manager(tmp_path):
    pcm = _make_manager(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    project = pcm.create_project("reload", workspace="work")
    chat = pcm.create_chat(project.project_id, title="reload")
    chat.session_id = "native-session"
    return pcm, chat


async def _refused_reload(tmp_path, monkeypatch, before_entry=lambda chat: None, *, live_drain=False):
    """Run a person's turn that calls chat_reload; the reloaded session has an unread late update."""
    pcm, chat = _manager(tmp_path)
    original = ProviderService._ensure_provider
    h = SimpleNamespace(pcm=pcm, chat=chat, services=[], sessions=[], entered=[], refusals=[])

    def ensure(self, provider):
        if self._provider is not None:
            return self._provider
        h.services.append(self)
        if len(h.services) == 1:
            self._provider = _Impl(pcm, chat)
            return self._provider
        real = original(self, provider)
        connection = SimpleNamespace(alive=True, agent_capabilities={})
        real._connection = connection
        real._session = session = AcpSession(
            connection, real.spec, session_id=chat.session_id, config_options=[],
            journal=SessionJournal(tmp_path / "native.jsonl"), broker=PermissionBroker(lambda _e: None),
        )
        h.sessions.append(session)
        if live_drain:
            # As `AcpProvider._session_for` wires a managed session: the late reader reports settling.
            real.spec = session.spec = dataclasses.replace(real.spec, quiet_period_s=0.05)
            session._managed = True
            session._set_idle_checkpoint_hook(lambda: real.idle_checkpoint_hook())
        run = real.run_streaming

        async def recording_run(request, register_handle):
            if not h.refusals:
                # An update the adapter sent after the session load, before the prompt:
                # the provider's own entry check (`_managed_entry_refusal`) refuses.
                if live_drain:
                    session.on_update({"sessionId": chat.session_id, "sessionUpdate": "session_info_update",
                                       "title": "Reloaded"})
                else:
                    session._late_followups_pending = True
                before_entry(chat)
                async for event in run(request, register_handle):
                    yield event
                return
            h.entered.append(request.prompt)
            yield ResultEvent(type="result", result="continued", session_id=chat.session_id)

        real.run_streaming = recording_run
        return real

    monkeypatch.setattr(ProviderService, "_ensure_provider", ensure)
    cancelled = pcm.on_prompt_cancelled

    def record_cancel(chat_id, stream, prompt, images, turn_index, *, not_started=None):
        if not_started is not None:
            h.refusals.append(not_started)
        return cancelled(chat_id, stream, prompt, images, turn_index, not_started=not_started)

    monkeypatch.setattr(pcm, "on_prompt_cancelled", record_cancel)
    pcm.start_stream(chat.chat_id, "please reload")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    assert len(h.services) == 2 and len(h.refusals) == 1
    return h


async def _settle(h) -> None:
    h.sessions[0]._late_followups_pending = False
    h.pcm._native_followups_settled(h.chat.chat_id, h.services[1])
    await asyncio.sleep(0.2)


async def test_refused_reload_continuation_runs_after_settle(tmp_path: Path, monkeypatch, caplog) -> None:
    """Path B: the hidden turn is refused at the reloaded provider's entry check; settling runs it."""
    caplog.set_level(logging.WARNING)
    h = await _refused_reload(tmp_path, monkeypatch)
    assert h.refusals[0].reason == "native_work_resumed"
    invalidated: list[str] = []
    monkeypatch.setattr(h.pcm.actions_runtime, "invalidate_input", invalidated.append)
    await _settle(h)
    assert len(h.entered) == 1 and RELOAD_CONTINUE_PROMPT in h.entered[0]
    assert h.chat.user_turn_count == 1 and invalidated == []
    assert "deferred" in caplog.text and h.chat.chat_id in caplog.text


async def test_refused_reload_continuation_for_a_changed_scope_is_dropped(tmp_path, monkeypatch, caplog) -> None:
    caplog.set_level(logging.WARNING)
    h = await _refused_reload(tmp_path, monkeypatch, before_entry=lambda chat: setattr(chat, "model", "other"))
    assert h.refusals[0].reason == "scope_changed"
    assert "dropped: scope_changed" in caplog.text
    await _settle(h)
    assert h.entered == []


async def test_pending_reload_continuation_is_dropped_when_the_scope_changes(tmp_path, monkeypatch, caplog) -> None:
    caplog.set_level(logging.WARNING)
    h = await _refused_reload(tmp_path, monkeypatch)
    h.chat.model = "other"  # a mode or model switch, Stop or archive changes the follow-up scope
    await _settle(h)
    assert h.entered == [] and "dropped: scope changed" in caplog.text


async def test_pending_reload_continuation_is_dropped_with_its_provider(tmp_path, monkeypatch, caplog) -> None:
    caplog.set_level(logging.WARNING)
    h = await _refused_reload(tmp_path, monkeypatch)
    h.pcm._pop_provider(h.chat.chat_id)
    await _settle(h)
    assert h.entered == [] and "dropped: provider gone" in caplog.text


async def test_held_message_supersedes_pending_reload_continuation(tmp_path, monkeypatch, caplog) -> None:
    """A message typed while the reloaded session settles is held, then runs instead of the continuation."""
    caplog.set_level(logging.INFO)
    h = await _refused_reload(tmp_path, monkeypatch, live_drain=True)
    reply = _admit_message(h.pcm, h.chat.chat_id, {"text": "hello?"}, "s1")
    assert reply is not None and reply["type"] == "queued" and reply["waiting"] is True
    async with asyncio.timeout(10):  # the late turn goes quiet; the between-turns drain reads the checkpoint
        while not h.entered:
            await asyncio.sleep(0.02)
    await asyncio.sleep(0.1)  # a continuation that wrongly follows would show up here
    assert [p.rsplit("\n", 1)[-1] for p in h.entered] == ["hello?"]
    assert h.chat.pending_queue == [] and h.chat.chat_id not in h.pcm._reload_continuations
    assert f"Holding a follow-up for chat {h.chat.chat_id}" in caplog.text


# ── Path A and the races, on the `_run` harness above ──


def _owe_reload(pcm, cid):
    """Arm the reload; background shells are still running when the turn ends."""
    _arm(pcm, cid)
    pcm.get_chat(cid).session_id = "sess-x"
    pcm._providers[cid].can_drain = False
    pcm._providers[cid].background_work_outstanding = True


async def _join(pcm, cid) -> None:
    for _ in range(50):
        entry = pcm._streaming._drive_tasks.get(cid)
        if entry is not None:
            await asyncio.wait_for(entry[1], 5)
        await asyncio.sleep(0.02)
        if pcm._streaming._drive_tasks.get(cid) is None:
            return


async def test_blocked_reload_runs_once_native_work_settles(tmp_path: Path, caplog) -> None:
    """Path A: late native events block the reload at turn end; settling must run it."""
    caplog.set_level(logging.WARNING)
    pcm, chat = _manager(tmp_path)
    service = SimpleNamespace(
        provider=None, native_followups_unsettled=False, background_work_outstanding=False,
        background_activity_age=0.0, can_drain=False, disconnected=False,
    )

    async def disconnect():
        service.disconnected = True

    service.disconnect = disconnect
    pcm._providers[chat.chat_id] = service
    prompts: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        prompts.append(prompt)
        if len(prompts) == 1:
            assert pcm.arm_reload_continuation(chat_id)
            service.native_followups_unsettled = True  # an update after the prompt ended
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "please reload")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    assert prompts == ["please reload"] and service.disconnected is False
    assert f"Reload continuation for chat {chat.chat_id} deferred" in caplog.text

    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert service.disconnected is True
    assert prompts == ["please reload", RELOAD_CONTINUE_PROMPT]
    assert chat.user_turn_count == 1 and chat.chat_id not in pcm._reload_continuations


async def test_reload_deferred_while_background_work_outstanding(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    assert turn_calls == ["initial"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True


async def test_send_now_carries_the_owed_reload(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    chat.pending_queue.append({"id": "q-go", "text": "go on", "images": [], "evidence_excluded": False})
    assert await pcm.send_queued_now(chat.chat_id, ["q-go"]) is True
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "go on", RELOAD_CONTINUE_PROMPT]
    assert provider.disconnected is True and chat.chat_id not in pcm._reload_continuations


async def test_shell_wake_carries_the_owed_reload(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(project_chats, "SHELL_FINISHED_WINDOW_S", 0)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    pcm._note_shell_finished(chat.chat_id, ShellFinishedEvent(
        type="shell_finished", tool_use_id="sh-1", command="echo built",
    ))
    await asyncio.wait_for(pcm._shell_finished_flushes[chat.chat_id], 5)
    await _join(pcm, chat.chat_id)
    assert len(turn_calls) == 3 and "echo built" in turn_calls[1] and turn_calls[2] == RELOAD_CONTINUE_PROMPT
    assert provider.disconnected is True and chat.chat_id not in pcm._reload_continuations


async def test_shells_settling_without_a_wake_run_the_reload(tmp_path: Path, monkeypatch) -> None:
    """No idle checkpoint and no wake (wakes paused): the end of the shell flush still runs it."""
    monkeypatch.setattr(project_chats, "SHELL_FINISHED_WINDOW_S", 0)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    pcm._shell_wakes_paused[chat.chat_id] = chat.user_turn_count
    pcm._note_shell_finished(chat.chat_id, ShellFinishedEvent(
        type="shell_finished", tool_use_id="sh-1", command="echo built",
    ))
    await asyncio.wait_for(pcm._shell_finished_flushes[chat.chat_id], 5)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    assert provider.disconnected is True and chat.user_turn_count == 1


async def test_message_admitted_during_the_deferred_reload_runs_on_the_fresh_provider(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, seen, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    entered, release = asyncio.Event(), asyncio.Event()

    async def slow_disconnect():
        entered.set()
        await release.wait()
        provider.disconnected = True

    provider.disconnect = slow_disconnect
    pcm._native_followups_settled(chat.chat_id)
    await asyncio.wait_for(entered.wait(), 5)
    assert chat.chat_id not in pcm._reload_continuations  # owned by the registered hidden stream
    assert pcm.queue_message(chat.chat_id, "msg", send_id="s-msg") is True
    release.set()
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "msg"]
    assert seen[1] == (True, False)  # the message ran after the disconnect, on a fresh provider


async def test_hidden_start_announces_no_turn_and_echoes_nothing(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    started: list[str] = []
    pcm.on_turn_started(lambda cid, stream: started.append(cid))
    provider.background_work_outstanding = False
    pcm._native_followups_settled(chat.chat_id)
    hidden = pcm._streaming._drive_tasks[chat.chat_id][0]
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    assert started == []
    assert [e for e in hidden.buffered_events() if e.get("type") == "user_echo"] == []


async def test_pending_retry_keeps_the_reload_continuation(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.INFO)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    chat.retry_status, chat.retry_kind, chat.retry_prompt = "pending", "connection", "retry me"
    pcm._native_followups_settled(chat.chat_id)
    await asyncio.sleep(0.1)
    assert turn_calls == ["initial"] and chat.retry_status == "pending"
    assert chat.chat_id in pcm._reload_continuations
    assert f"Reload continuation for chat {chat.chat_id} kept: retry pending" in caplog.text


async def test_unattended_reload_continuation_stays_unattended(tmp_path: Path) -> None:
    pcm, chat = _manager(tmp_path)
    service = SimpleNamespace(
        provider=None, native_followups_unsettled=False, background_work_outstanding=False,
        background_activity_age=0.0, can_drain=False, disconnected=False,
    )

    async def disconnect():
        service.disconnected = True

    service.disconnect = disconnect
    pcm._providers[chat.chat_id] = service
    calls: list[tuple[str, bool]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, *, unattended=False, **_kwargs):
        calls.append((prompt, unattended))
        if len(calls) == 1:
            assert pcm.arm_reload_continuation(chat_id)
            service.native_followups_unsettled = True
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "scheduled work", unattended=True, origin="schedule")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    assert pcm._reload_continuations[chat.chat_id].unattended is True
    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert calls == [("scheduled work", True), (RELOAD_CONTINUE_PROMPT, True)]


async def test_failed_disconnect_still_runs_the_hidden_turn(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)

    def first(pcm, cid):
        _arm(pcm, cid)
        provider = pcm._providers[cid]

        async def failing_disconnect():
            # What `AcpConnection.close` lets through when its process-tree stop
            # (`asyncio.to_thread(process_table)`) runs after the executor shut down.
            raise RuntimeError("cannot schedule new futures after shutdown")

        provider.disconnect = failing_disconnect

    pcm, chat, _, turn_calls, _, _ = await _run(tmp_path, first)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    assert chat.chat_id not in pcm._reload_continuations
    errors = [r.getMessage() for r in caplog.records if r.levelno == logging.ERROR]
    assert f"Provider disconnect failed during the reload for chat {chat.chat_id}; continuing on a fresh provider" in errors


async def test_compaction_does_not_supersede_the_reload_continuation(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    pcm.start_stream(chat.chat_id, "/compact", compact=True)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "/compact"]
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True


# ── Review round 1 amendments ──


def _script(pcm, turn_calls, provider, *, refuse=(), fail=()):
    """Replace the harness turn: refuse or raise once for the named prompts, else answer."""
    refused: set[str] = set()

    async def stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if prompt in refuse and prompt not in refused:
            refused.add(prompt)
            provider.native_followups_unsettled = True  # the agent's own late output
            yield PromptNotStartedEvent(type="prompt_not_started", reason="native_work_resumed")
            return
        if prompt in fail:
            raise RuntimeError("provider connection lost")
        yield _result(pcm.get_chat(chat_id))

    pcm.stream_chat = stream_chat


async def test_superseding_turn_refused_at_entry_keeps_the_owed_reload(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    _script(pcm, turn_calls, provider, refuse={"go on"})
    pcm.start_stream(chat.chat_id, "go on")
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "go on"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True
    assert [entry["text"] for entry in chat.pending_queue] == ["go on"]
    provider.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert provider.disconnected is True
    # The refused message is held and released first; its tail pays the owed reload.
    assert turn_calls == ["initial", "go on", "go on", RELOAD_CONTINUE_PROMPT]
    assert chat.pending_queue == []
    assert chat.chat_id not in pcm._reload_continuations


async def test_superseding_turn_that_raises_re_defers_the_owed_reload(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    _script(pcm, turn_calls, provider, fail={"go on"})
    pcm.start_stream(chat.chat_id, "go on")
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "go on"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True
    assert f"Reload continuation for chat {chat.chat_id} deferred until background work settles: turn failed" in caplog.text


async def test_stop_drops_the_pending_reload_continuation(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    await pcm.stop_chat(chat.chat_id)
    assert f"Reload continuation for chat {chat.chat_id} dropped: stopped" in caplog.text
    provider.native_followups_unsettled = True
    reply = _admit_message(pcm, chat.chat_id, {"text": "hello?"}, "s1")
    assert reply is not None and reply["waiting"] is True
    provider.native_followups_unsettled = False
    provider.background_work_outstanding = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "hello?"]
    assert provider.disconnected is False


async def test_scope_change_before_the_next_send_drops_the_owed_reload(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    chat.model = "other"
    pcm.start_stream(chat.chat_id, "next")
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "next"] and provider.disconnected is False
    assert f"Reload continuation for chat {chat.chat_id} dropped: scope changed" in caplog.text


async def test_superseded_unattended_reload_keeps_its_hidden_pass_unattended(tmp_path: Path) -> None:
    pcm, chat = _manager(tmp_path)
    service = SimpleNamespace(
        provider=None, native_followups_unsettled=False, background_work_outstanding=False,
        background_activity_age=0.0, can_drain=False, disconnected=False,
    )

    async def disconnect():
        service.disconnected = True

    service.disconnect = disconnect
    pcm._providers[chat.chat_id] = service
    calls: list[tuple[str, bool]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, *, unattended=False, **_kwargs):
        calls.append((prompt, unattended))
        if len(calls) == 1:
            assert pcm.arm_reload_continuation(chat_id)
            service.native_followups_unsettled = True
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "scheduled work", unattended=True, origin="schedule")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    service.native_followups_unsettled = False
    pcm.start_stream(chat.chat_id, "person")
    await _join(pcm, chat.chat_id)
    assert calls == [("scheduled work", True), ("person", False), (RELOAD_CONTINUE_PROMPT, True)]
    assert service.disconnected is True


async def test_blocked_reload_with_no_provider_mapped_runs_the_hidden_turn(
    tmp_path: Path, monkeypatch, caplog,
) -> None:
    caplog.set_level(logging.WARNING)

    def first(pcm, cid):
        _arm(pcm, cid)
        pcm._providers.pop(cid)
        monkeypatch.setattr(pcm, "provider_reload_blocked", lambda _cid: True)

    pcm, chat, _, turn_calls, _, _ = await _run(tmp_path, first)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert f"Provider reload for chat {chat.chat_id} was blocked but no provider is mapped; continuing on a fresh provider" in warnings
    assert "disconnect failed" not in caplog.text


async def test_hidden_stream_has_no_prompt_to_retry(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    armed: list[str] = []
    seen_prompt: list[str] = []

    async def stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        seen_prompt.append(pcm.get_active_stream(chat_id).prompt_text)
        armed.append(pcm.arm_network_retry(chat_id))
        yield _result(pcm.get_chat(chat_id))

    pcm.stream_chat = stream_chat
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", RELOAD_CONTINUE_PROMPT]
    assert seen_prompt == [""] and armed == ["no_prompt"]


# ── Review round 2 amendments ──


async def test_a_pending_continuation_waits_for_an_open_card(tmp_path: Path, caplog) -> None:
    """The armed turn opened a request_input card: the deferred reload must not take it away."""
    caplog.set_level(logging.INFO)
    pcm, chat = _manager(tmp_path)
    principal = AgentPrincipal("token", chat.chat_id, chat.project_id, "work", "claude")
    pcm._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_a, **_k: principal))
    service = SimpleNamespace(
        provider=SimpleNamespace(current_session_id="native-session"), native_followups_unsettled=False,
        background_work_outstanding=False, background_activity_age=0.0, can_drain=False, disconnected=0,
    )

    async def disconnect():
        service.disconnected += 1

    service.disconnect = disconnect
    pcm._providers[chat.chat_id] = service
    prompts: list[str] = []
    cards: list[dict] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        prompts.append(prompt)
        if len(prompts) == 1:
            assert pcm.arm_reload_continuation(chat_id)
            cards.append(pcm.actions_runtime.request_input(principal, "Which branch?", [
                {"id": "branch", "label": "Branch", "kind": "text", "required": True},
            ]))
            service.native_followups_unsettled = True
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "please reload")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert [action.kind for action in chat.actions] == ["request_input"]
    assert chat.chat_id in pcm._reload_continuations
    assert prompts == ["please reload"] and service.disconnected == 0
    assert f"Reload continuation for chat {chat.chat_id} kept: card open" in caplog.text

    await pcm.actions_runtime.dismiss(chat.chat_id, cards[0]["action_id"])  # no settle follows
    await asyncio.sleep(0.05)
    await _join(pcm, chat.chat_id)
    assert prompts == ["please reload", RELOAD_CONTINUE_PROMPT]
    assert service.disconnected == 1 and chat.chat_id not in pcm._reload_continuations


async def test_a_blocked_reload_is_paid_by_the_queued_turn_that_runs_next(tmp_path: Path) -> None:
    def first(pcm, cid):
        _arm(pcm, cid)
        provider = pcm._providers[cid]
        provider.background_work_outstanding = True
        real = pcm.reload_provider

        async def blocked_once(chat_id):
            outcome = await real(chat_id)
            provider.background_work_outstanding = False  # the shells finish while "msg A" runs
            return outcome

        pcm.reload_provider = blocked_once

    pcm, chat, provider, turn_calls, seen, _ = await _run(tmp_path, first, queue_during_first="msg A")
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial", "msg A", RELOAD_CONTINUE_PROMPT]
    assert seen[1] == (False, True)  # "msg A" ran on the old provider
    assert seen[2] == (True, False)  # its tail paid the reload
    assert provider.disconnected is True and chat.chat_id not in pcm._reload_continuations


async def test_the_hidden_start_after_a_scope_change_runs_nothing(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    chat.model = "other"
    pcm.start_stream(chat.chat_id, RELOAD_CONTINUE_PROMPT, _reload_continuation=True)
    await _join(pcm, chat.chat_id)
    assert pcm.get_active_stream(chat.chat_id) is None
    assert turn_calls == ["initial"] and provider.disconnected is False
    assert chat.chat_id not in pcm._reload_continuations
    assert f"Reload continuation for chat {chat.chat_id} dropped: scope changed" in caplog.text


async def test_the_hidden_start_without_a_pending_entry_runs_nothing(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, lambda pcm, cid: None)
    pcm.start_stream(chat.chat_id, RELOAD_CONTINUE_PROMPT, _reload_continuation=True)
    await _join(pcm, chat.chat_id)
    assert pcm.get_active_stream(chat.chat_id) is None
    assert turn_calls == ["initial"] and provider.disconnected is False
    assert f"Reload continuation for chat {chat.chat_id} dropped: not pending" in caplog.text


# ── Review round 3 amendments ──


def _card_opener(pcm, cid, provider):
    """Let `request_input` open a card from inside a turn, as the agent's tool call does."""
    principal = AgentPrincipal("token", cid, pcm.get_chat(cid).project_id, "work", "claude")
    pcm._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_a, **_k: principal))
    provider.provider = SimpleNamespace(current_session_id="sess-x")

    def open_card() -> None:
        pcm.actions_runtime.request_input(principal, "Which branch?", [
            {"id": "branch", "label": "Branch", "kind": "text", "required": True},
        ])

    return open_card


async def test_a_turn_that_takes_over_the_reload_keeps_the_card_it_opened(tmp_path: Path) -> None:
    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, _owe_reload)
    provider.background_work_outstanding = False
    open_card = _card_opener(pcm, chat.chat_id, provider)

    async def stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if prompt == "person":
            open_card()
        yield _result(pcm.get_chat(chat_id))

    pcm.stream_chat = stream_chat
    pcm.start_stream(chat.chat_id, "person")
    await _join(pcm, chat.chat_id)
    assert [action.kind for action in chat.actions] == ["request_input"]
    assert turn_calls == ["initial", "person"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True


async def test_a_queued_turn_that_inherits_the_reload_keeps_the_card_it_opened(
    tmp_path: Path, monkeypatch, caplog,
) -> None:
    # A queued pass keeps the first turn's `admitted_turn`, so `request_input` refuses it
    # (`invalid_state`); the card here is an engine card raised through `raise_action`.
    caplog.set_level(logging.WARNING)
    monkeypatch.setitem(ACTION_HANDLERS, "restart", ScriptedHandler())
    monkeypatch.setitem(_VALIDATORS, "restart", lambda raw: {})

    def first(pcm, cid):
        _owe_reload(pcm, cid)
        provider = pcm._providers[cid]
        real = pcm.stream_chat

        async def stream_chat(chat_id, prompt, images=None, **kwargs):
            if prompt == "msg A":
                provider.background_work_outstanding = False
                assert pcm.raise_action(chat_id, "restart", {}, origin="engine") is not None
            async for event in real(chat_id, prompt, images, **kwargs):
                yield event

        pcm.stream_chat = stream_chat

    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, first, queue_during_first="msg A")
    await _join(pcm, chat.chat_id)
    assert [(action.kind, action.state) for action in chat.actions] == [("restart", "open")]
    assert turn_calls == ["initial", "msg A"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True
    assert f"Reload continuation for chat {chat.chat_id} deferred until background work settles: card open" in caplog.text


class _ContinueWhileOpen(ScriptedHandler):
    continue_states = frozenset({"open"})


async def test_a_card_continued_by_the_person_runs_the_continuation_once(tmp_path: Path, monkeypatch) -> None:
    """Continue removes the open card, then delivers its wake: the wake supersedes the entry."""
    monkeypatch.setitem(ACTION_HANDLERS, "restart", _ContinueWhileOpen())
    monkeypatch.setitem(_VALIDATORS, "restart", lambda raw: {})
    pcm, chat = _manager(tmp_path)
    service = SimpleNamespace(
        provider=None, native_followups_unsettled=False, background_work_outstanding=False,
        background_activity_age=0.0, can_drain=False, disconnected=0,
    )

    async def disconnect():
        service.disconnected += 1

    service.disconnect = disconnect
    pcm._providers[chat.chat_id] = service
    prompts: list[str] = []
    cards: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        prompts.append(prompt)
        if len(prompts) == 1:
            assert pcm.arm_reload_continuation(chat_id)
            cards.append(str(pcm.raise_action(chat_id, "restart", {}, origin="engine")["id"]))
            service.native_followups_unsettled = True
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "please reload")
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 5)
    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    await _join(pcm, chat.chat_id)
    assert prompts == ["please reload"] and chat.chat_id in pcm._reload_continuations

    await pcm.actions_runtime.continue_action(chat.chat_id, cards[0])
    await asyncio.sleep(0.05)
    await _join(pcm, chat.chat_id)
    assert len(prompts) == 3 and "the user finished the step" in prompts[1]
    assert prompts[2] == RELOAD_CONTINUE_PROMPT
    assert service.disconnected == 1 and chat.chat_id not in pcm._reload_continuations
    assert chat.actions == []


async def test_an_error_result_with_background_work_defers_the_owed_reload(tmp_path: Path, caplog) -> None:
    caplog.set_level(logging.WARNING)

    def first(pcm, cid):
        _owe_reload(pcm, cid)
        return True  # the turn ends with an error result

    pcm, chat, provider, turn_calls, _, _ = await _run(tmp_path, first)
    await _join(pcm, chat.chat_id)
    assert turn_calls == ["initial"] and provider.disconnected is False
    assert pcm._reload_continuations[chat.chat_id].needs_reload is True
    assert caplog.text.count(
        f"Reload continuation for chat {chat.chat_id} deferred until background work settles: turn failed"
    ) == 1
