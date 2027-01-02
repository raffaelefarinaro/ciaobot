"""Coverage for the queued-message flush path in `_drive()`.

Context: while a turn is streaming, a user can type more messages — they get
queued via `ProjectChatManager.queue_message()` and flushed one at a time as
separate follow-up turns once the first one finishes. This matches the PWA
request to send queued messages individually and to be able to reorder or edit
them before they go out.

These tests pin the server-side contract so any regression on the publish
side is caught before it reaches the PWA.
"""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.requests import Request

from ciao import memory_queue_intake
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.mcp_server import CiaoMcpService
from ciao.models import ImageAttachment, PromptNotStartedEvent, ResultEvent, ShellFinishedEvent, ToolUseEvent
from ciao.providers.acp.connection import _StdioSender
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import AcpSession, ModeNotApplied, ModelNotConfirmed, SessionJournal
from ciao.schedules import ScheduleManager, ScheduleStore
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import project_chats
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import (
    MAX_SEND_IDS_PER_TURN,
    SEND_ID_HISTORY_TURNS,
    ProjectChatManager,
)
from ciao.web.routes_api import chat_prompt
from ciao.web.routes_chat import _admit_message
from tests.acp_helpers import read_calls, write_scenario


def _make_manager(tmp_path: Path) -> ProjectChatManager:
    """Build a ProjectChatManager backed by tmp_path-only stores."""
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    state = StateStore(config.state_path, tmp_path, config.media_root)
    transcripts = TranscriptStore(runtime, tmp_path / "transcripts")
    return ProjectChatManager(
        config,
        state_store=state,
        transcript_store=transcripts,
        path=runtime / "web_projects.json",
    )


async def _wait_for(predicate, timeout: float = 2.0, step: float = 0.01) -> None:
    """Poll `predicate()` until True or timeout (fails the test on timeout)."""
    deadline = asyncio.get_event_loop().time() + timeout
    while asyncio.get_event_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(step)
    raise AssertionError(f"timed out waiting for predicate {predicate!r}")


def _write_media(tmp_path: Path, filename: str = "shot.png") -> Path:
    """Write a real file under the manager's media_root so refs resolve."""
    media = tmp_path / ".runtime" / "media"
    media.mkdir(parents=True, exist_ok=True)
    (media / filename).write_bytes(b"\x89PNG\r\n\x1a\n")
    return media / filename


async def test_queued_messages_flush_one_at_a_time(tmp_path: Path) -> None:
    """Two messages queued mid-turn must flush as two separate turns."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-queue", workspace="work")
    # Non-default title so the auto-title side-effect task doesn't spawn.
    chat = pcm.create_chat(project.project_id, title="queue-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        """Fake provider: block the first turn until the test releases it."""
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-x",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    # Monkeypatch the instance-level stream_chat so `_drive()` consumes the fake.
    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    # Let _drive() kick off and the subscriber register + replay the buffer.
    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    # Queue two messages while the first turn is still blocked. This must
    # succeed (broker.get() returns non-None) — otherwise the flush path
    # doesn't even get exercised.
    assert pcm.queue_message(chat.chat_id, "msg A", entry_id="q-a") is True
    assert pcm.queue_message(chat.chat_id, "msg B", entry_id="q-b") is True

    # Release the first turn; _drive will drain pending one by one.
    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    # Three stream_chat invocations expected: initial prompt + two follow-ups.
    assert len(turn_calls) == 3, f"expected 3 turns, got {turn_calls!r}"
    assert turn_calls[0] == "initial"
    assert turn_calls[1] == "msg A"
    assert turn_calls[2] == "msg B"

    echoes = [e for e in captured if e.get("type") == "user_echo"]
    assert len(echoes) == 3, (
        f"expected 3 user_echo events (initial + two follow-ups), got {echoes!r}"
    )

    # Initial echo carries the initial prompt and turn_index 0.
    assert echoes[0]["text"] == "initial"
    assert echoes[0].get("turn_index") == 0

    # Each queued follow-up gets its own echo and its own turn_index.
    assert echoes[1]["text"] == "msg A"
    assert echoes[1].get("turn_index") == 1
    assert echoes[1].get("entry_id") == "q-a"
    assert echoes[2]["text"] == "msg B"
    assert echoes[2].get("turn_index") == 2
    assert echoes[2].get("entry_id") == "q-b"


@asynccontextmanager
async def _opening_chat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, incoming: str):
    pcm = _make_manager(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    pcm._config.workspaces["work"] = WorkspaceConfig("work", str(tmp_path))
    project = pcm.create_project("opening", workspace="work")
    chat = pcm.create_chat(project.project_id, title="opening")
    chat.provider, chat.model = "opencode", ""
    if incoming == "draft":
        chat.memory_draft = (pcm._config.workspaces["work"].lifetime_id, "capture")
        monkeypatch.setattr(memory_queue_intake, "read_draft_evidence", lambda *_: "captured text")
    service = pcm._get_provider(chat.chat_id)
    service.provider.workspace_root.mkdir(parents=True, exist_ok=True)
    missing_resume = incoming in {"missing_resume", "warm_missing_resume", "replaced_during_fallback"}
    if missing_resume:
        chat.session_id = "missing"
    spec, calls = write_scenario(
        tmp_path, provider_id="opencode",
        initialize={"mcpCapabilities": {"http": True}, "promptCapabilities": {"image": True}, "loadSession": True},
        # The Claude and Codex reply. OpenCode 2.7.0 itself answers -32602, which replaces nothing.
        load_error="missing" if missing_resume else "", load_error_data={"sessionId": "missing"},
        spec_quiet_period_s=60, sessions=["new-session"],
        prompts=[{"steps": [{"crash": True}] if incoming == "accepted_error" else []}],
    )
    monkeypatch.setattr(type(service.provider), "spec", spec)
    if incoming in {"reconnect", "missing_resume"}:
        if not missing_resume:
            chat.session_id = "new-session"
        await service.disconnect()
        assert not service.cli_connected
    original_open = AcpSession.open.__func__
    registry = pcm._mcp_service.registry
    grants, activations = [], []
    begin = registry.begin_execution

    def record_activation(token, *, unattended):
        activations.append(token)
        return begin(token, unattended=unattended)

    monkeypatch.setattr(registry, "begin_execution", record_activation)

    async def discovered(cls, *args, **kwargs):
        opened = await original_open(cls, *args, **kwargs)
        attachment = kwargs["managed_mcp"]
        grants.append(registry.resolve(attachment.bearer))
        assert attachment.registry.mark_discovered(attachment.bearer)
        return opened

    def prompts():
        return [c["params"] for c in read_calls(calls) if c["method"] == "session/prompt"]

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    try:
        yield SimpleNamespace(
            pcm=pcm, chat=chat, service=service, calls=calls, prompts=prompts, registry=registry,
            grants=grants, activations=activations, missing_resume=missing_resume,
        )
    finally:
        await pcm._await_between_turns_drain(chat.chat_id)
        await service.disconnect()


def _native_reply(session):
    session.on_update({
        "sessionId": session.session_id, "sessionUpdate": "agent_message_chunk",
        "content": {"type": "text", "text": "native reply"},
    })


@pytest.mark.parametrize("incoming", [
    "message", "unread", "loop", "draft", "replaced", "accepted_error", "reconnect",
    "missing_resume", "warm_missing_resume", "replaced_during_fallback", "stale_mode", "stale_model",
])
async def test_managed_opening_session_defers_before_prompt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, incoming: str,
) -> None:
    original_apply = AcpSession.apply
    first = True

    async def apply(session, **kwargs):
        nonlocal first
        events = await original_apply(session, **kwargs)
        if first:
            first = False
            if incoming.startswith("stale_"):
                chat.session_id = "concurrent"
                raise ModeNotApplied("auto") if incoming == "stale_mode" else ModelNotConfirmed()
            _native_reply(session)
            if incoming == "unread":
                session._close_late()
            elif incoming in {"replaced", "replaced_during_fallback"}:
                chat.session_id = "different-session"
        elif incoming == "message":
            assert _admit_message(pcm, chat.chat_id, msg, "mine")["duplicate"]
        return events

    monkeypatch.setattr(AcpSession, "apply", apply)
    msg = {"text": "my input", "images": [_write_media(tmp_path).name]}
    async with _opening_chat(tmp_path, monkeypatch, incoming) as h:
        pcm, chat, service, prompts = h.pcm, h.chat, h.service, h.prompts
        registry, grants, activations = h.registry, h.grants, h.activations
        if incoming == "loop":
            stream = pcm.start_stream(chat.chat_id, "wake", origin="loop", unattended=True,
                                      _loop_dispatch=("schedule", "dispatch"))
            assert _admit_message(pcm, chat.chat_id, msg, "mine") is None
        else:
            assert _admit_message(pcm, chat.chat_id, msg, "mine")["type"] == "status"
            stream = pcm.get_active_stream(chat.chat_id)
            assert _admit_message(pcm, chat.chat_id, msg, "mine")["duplicate"]
        await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 5)
        assert not prompts()
        if incoming.startswith("stale_"):
            assert any(e["type"] == "RUN_ERROR" for e in stream._events)
            assert chat.last_response_status == "error" and not chat.pending_queue
            assert chat.session_id == "concurrent" and not chat.previous_session_ids
            return
        assert not [e["message"] for e in stream._events if e["type"] == "RUN_ERROR"]
        assert chat.last_response_status != "error", chat.last_response
        assert registry.principal_for_token(grants[0]) is None
        if incoming in {"replaced", "replaced_during_fallback"}:
            assert chat.session_id == "different-session"
            assert not activations and len(chat.pending_queue) == 1
            assert "background_batch" not in chat.pending_queue[0]
            assert not service.late_managed_attachment
            assert not pcm._streaming.has_live_drain(chat.chat_id)
            return
        assert chat.session_id == "new-session"
        if h.missing_resume:
            assert chat.previous_session_ids == ["missing"] and pcm._streaming.has_live_drain(chat.chat_id)
        if incoming == "loop":
            assert stream.loop_not_started and [e["text"] for e in chat.pending_queue] == ["my input"]
        if incoming == "reconnect":
            assert sum(c["method"] == "session/load" for c in read_calls(h.calls)) == 1
        if incoming != "unread":
            assert not activations
            assert chat.user_turn_count == 0 and pcm.has_pending_send(chat.chat_id, "mine")
            assert _admit_message(pcm, chat.chat_id, msg, "mine")["duplicate"]
            if incoming == "draft":
                assert chat.memory_draft is not None
            if incoming == "message":
                late = service.provider.late_managed_attachment
                assert late is not None and late.bearer != grants[0]
                principal = registry.principal_for_token(late.bearer)
                assert principal.chat_id == chat.chat_id and principal.project_id == chat.project_id
                assert registry.resolve(service.provider._mcp_link[1]) == late.bearer
                assert registry.execution_active(late.bearer)
                assert registry._current_unattended_execution(late.bearer, principal)
                assert not registry.execution_active(grants[0])
            service.provider._session._close_late()
            if incoming == "message":
                assert registry.principal_for_token(late.bearer) is None
        await _wait_for(lambda: bool(prompts()))
        await _wait_for(lambda: pcm._streaming.drive_task(chat.chat_id) is None)
        assert len(prompts()) == 1 and prompts()[0]["sessionId"] == "new-session"
        assert len(activations) == 1 and activations[0] != grants[0]
        assert registry.principal_for_token(activations[0]) is None
        assert "my input" in prompts()[0]["prompt"][0]["text"]
        if incoming == "draft":
            assert "captured text" in prompts()[0]["prompt"][0]["text"] and chat.memory_draft is None
        if incoming == "accepted_error":
            assert chat.last_response_status == "error" and chat.last_error
        assert any(b["type"] == "image" for b in prompts()[0]["prompt"])
        assert pcm.find_turn_by_send_id(chat.chat_id, "mine") is not None and not chat.pending_queue
        assert _admit_message(pcm, chat.chat_id, msg, "mine")["duplicate"]
        assert pcm._streaming.drive_task(chat.chat_id) is None


@pytest.mark.parametrize("queued_image,remaining", [(False, 0), (True, 0), (False, 1)])
async def test_native_reply_authority_after_rollback(tmp_path, monkeypatch, queued_image, remaining):
    from ciao.agent_surface import AgentDispatcher
    from ciao.control_plane import MAX_CREATES_PER_RUN, MAX_TURN_STARTS_PER_RUN, CiaoControlPlane

    apply = AcpSession.apply
    setup = []

    async def inject(session, **kwargs):
        events = await apply(session, **kwargs)
        if queued_image:
            image.unlink()
        _native_reply(session)
        setup.append((chat.agent_creates, chat.agent_turn_starts, chat.agent_retries))
        for op, args in [
            ("chat_create", {"title": "early"}),
            ("chat_send", {"chat_id": target.chat_id, "prompt": "early"}),
        ]:
            status, result = await dispatcher.dispatch(h.grants[0], op, args)
            setup.append((status, result.get("error", {}).get("code")))
        return events

    async with _opening_chat(tmp_path, monkeypatch, "native") as h:
        pcm, chat = h.pcm, h.chat
        plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
        pcm._mcp_service.bind(plane)
        dispatcher = AgentDispatcher(pcm._mcp_service)
        target = pcm.create_chat(chat.project_id, title="recipient", mode=chat.mode)
        spent = (MAX_CREATES_PER_RUN, MAX_TURN_STARTS_PER_RUN - remaining, 3)
        chat.agent_creates, chat.agent_turn_starts, chat.agent_retries = spent
        pcm._save()
        with monkeypatch.context() as patch:
            patch.setattr(AcpSession, "apply", inject)
            if queued_image:
                chat.session_id = "new-session"
                image = _write_media(tmp_path)
                pcm._defer_background_followups(chat, [
                    {"id": "one", "text": "first", "images": [image.name], "evidence_excluded": False},
                    {"id": "two", "text": "second", "images": [], "evidence_excluded": False},
                ])
                pcm._native_followups_settled(chat.chat_id)
            else:
                _admit_message(pcm, chat.chat_id, {"text": "first"}, "mine")
            await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 5)

        assert setup == [spent, (422, "execution_unverified"), (422, "execution_unverified")]
        assert (chat.agent_creates, chat.agent_turn_starts, chat.agent_retries) == spent
        assert chat.user_turn_count == 0 and not h.prompts() and not h.activations
        late = h.service.late_managed_attachment
        assert late is not None
        credential = h.service.provider._mcp_link[1]
        assert h.registry.resolve(credential) == late.bearer
        assert h.registry.principal_for_token(h.grants[0]) is None
        principal = h.registry.principal_for_token(late.bearer)
        assert principal.chat_id == chat.chat_id and principal.workspace == "work"
        assert h.registry._current_unattended_execution(late.bearer, principal)

        # Exercise token verification, the create budget and downstream
        # provenance with no remaining user turn to supply attendance.
        status, result = await dispatcher.dispatch(late.bearer, "chat_create", {"title": "over limit"})
        assert status == 422 and result["error"]["code"] == "create_limit", result
        assert not plane._person_typed_turn(principal) and plane._automation_hops(principal) == 1
        foreign = pcm.create_project("foreign", workspace="personal")
        other = pcm.create_chat(foreign.project_id, title="out of scope")
        status, result = await dispatcher.dispatch(late.bearer, "chat_get", {"chat_id": other.chat_id})
        assert status == 422 and result["error"]["code"] == "chat_not_found", result
        stream = ChatStream("in progress")
        pcm._broker.register(target.chat_id, stream)
        try:
            args = {"chat_id": target.chat_id, "prompt": "check"}
            if remaining:
                status, result = await dispatcher.dispatch(late.bearer, "chat_send", args)
                assert status == 200 and result["data"]["status"] == "queued", result
                entry, = stream.pending
                assert entry["unattended"] and entry["hops"] == 1 and entry["origin"] == "agent_send"
            status, result = await dispatcher.dispatch(late.bearer, "chat_send", args)
            assert status == 422 and result["error"]["code"] == "turn_start_limit", result
            assert chat.agent_turn_starts == MAX_TURN_STARTS_PER_RUN
            h.service.provider._session._close_late()
            assert not h.registry.resolve(credential)
            assert (await dispatcher.dispatch(late.bearer, "chat_send", args))[0] == 401
            assert len(stream.pending) == remaining
        finally:
            stream.finish()
            pcm._broker.clear(target.chat_id, stream)
        await _wait_for(lambda: not h.service.native_followups_unsettled)
        if queued_image:
            assert [e["text"] for e in chat.pending_queue] == ["first", "second"]
            assert not h.prompts() and not h.activations
            _write_media(tmp_path)
            pcm._native_followups_settled(chat.chat_id)
        await _wait_for(lambda: len(h.prompts()) == (2 if queued_image else 1))
        await _wait_for(lambda: pcm._streaming.drive_task(chat.chat_id) is None)
        assert not chat.pending_queue and "first" in h.prompts()[0]["prompt"][0]["text"]
        assert (chat.agent_creates, chat.agent_turn_starts, chat.agent_retries) == (0, 0, 0)
        if queued_image:
            head, tail = h.prompts()
            assert head["prompt"][1]["type"] == "image" and "second" in tail["prompt"][0]["text"]


async def test_live_queue_refusal_preserves_run_charges_until_actual_write(tmp_path, monkeypatch):
    apply, prompt = AcpSession.apply, AcpSession.prompt
    setups, accepted = [], []

    def counters():
        return chat.agent_creates, chat.agent_turn_starts, chat.agent_retries

    async def configure(session, **kwargs):
        events = await apply(session, **kwargs)
        setups.append(counters())
        if len(setups) == 2:
            # A legitimate charge while the queued admission is provisional
            # must survive refusal. Restoring an admission snapshot loses it.
            assert pcm.claim_agent_run_budget(chat.chat_id, "creates", 20)
            assert pcm.claim_agent_run_budget(chat.chat_id, "turn_starts", 10)
            _native_reply(session)
        return events

    async def observe(session, *args, **kwargs):
        async for event in prompt(session, *args, **kwargs):
            if isinstance(event, ResultEvent):
                accepted.append(counters())
                if len(accepted) == 1:
                    chat.agent_creates, chat.agent_turn_starts, chat.agent_retries = 4, 5, 2
                    assert _admit_message(pcm, chat.chat_id, {"text": "queued"}, "two") is None
                else:
                    assert pcm.claim_agent_run_budget(chat.chat_id, "creates", 20)
            yield event

    monkeypatch.setattr(AcpSession, "apply", configure)
    monkeypatch.setattr(AcpSession, "prompt", observe)
    async with _opening_chat(tmp_path, monkeypatch, "live") as h:
        pcm, chat = h.pcm, h.chat
        chat.agent_creates, chat.agent_turn_starts, chat.agent_retries = 9, 8, 3
        _admit_message(pcm, chat.chat_id, {"text": "first"}, "one")
        await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 5)
        assert setups == [(9, 8, 3), (4, 5, 2)]
        assert accepted == [(0, 0, 0)] and counters() == (5, 6, 2)
        assert pcm.has_pending_send(chat.chat_id, "two") and len(h.prompts()) == 1
        h.service.provider._session._close_late()
        await _wait_for(lambda: len(accepted) == 2 and pcm._streaming.drive_task(chat.chat_id) is None)
        assert setups[-1] == (5, 6, 2) and accepted[-1] == (0, 0, 0)
        assert counters() == (1, 0, 0) and len(h.prompts()) == 2


@pytest.mark.parametrize("options,expected", [
    ({"origin": "retry", "is_retry": True}, (0, 0, 3)),
    ({"origin": "retry", "is_retry": True, "unattended": True}, (4, 5, 3)),
    ({"origin": "agent_send", "is_retry": True, "hops": 1}, (4, 5, 3)),
    ({"origin": "background_run"}, (4, 5, 3)),
    ({"origin": "restart_resume"}, (4, 5, 3)),
    ({"origin": "schedule", "unattended": True}, (0, 0, 3)),
])
async def test_accepted_run_budget_policy(tmp_path, monkeypatch, options, expected):
    async with _opening_chat(tmp_path, monkeypatch, "policy") as h:
        chat = h.chat
        chat.agent_creates, chat.agent_turn_starts, chat.agent_retries = 4, 5, 3
        h.pcm.start_stream(chat.chat_id, "run", **options)
        await asyncio.wait_for(h.pcm._streaming.drive_task(chat.chat_id), 5)
        assert len(h.prompts()) == 1
        assert (chat.agent_creates, chat.agent_turn_starts, chat.agent_retries) == expected


@pytest.mark.parametrize("phase", ["setup", "sender"])
async def test_stop_while_first_prompt_is_blocked(tmp_path, monkeypatch, phase):
    entered, release = asyncio.Event(), asyncio.Event()
    original_apply, send = AcpSession.apply, _StdioSender.send
    locked = []

    async def pause_setup(session, **kwargs):
        events = await original_apply(session, **kwargs)
        _native_reply(session)
        entered.set()
        await release.wait()
        return events

    async def pause_send(sender, payload):
        if payload.get("method") == "session/prompt":
            await sender._lock.acquire()
            locked.append(sender._lock)
            entered.set()
        await send(sender, payload)

    if phase == "setup":
        monkeypatch.setattr(AcpSession, "apply", pause_setup)
    else:
        monkeypatch.setattr(_StdioSender, "send", pause_send)
    async with _opening_chat(tmp_path, monkeypatch, phase) as h:
        cid = h.chat.chat_id
        _admit_message(h.pcm, cid, {"text": "hold this"}, "mine")
        drive = h.pcm._streaming.drive_task(cid)
        await asyncio.wait_for(entered.wait(), 5)
        stop = asyncio.create_task(h.pcm.stop_chat(cid))
        try:
            await _wait_for(lambda: h.pcm._stop_count(cid) == 1)
        finally:
            release.set()
            for lock in locked:
                lock.release()
        assert await asyncio.wait_for(stop, 5)
        await asyncio.wait_for(drive, 5)
        assert not h.prompts() and not h.activations
        assert h.registry.principal_for_token(h.grants[0]) is None
        assert not h.service.late_managed_attachment
        assert not h.service.native_followups_unsettled
        assert h.pcm.has_pending_send(cid, "mine") and not h.chat.user_turn_count
        assert "background_batch" not in h.chat.pending_queue[0]
        h.pcm._native_followups_settled(cid)
        assert h.pcm._streaming.drive_task(cid) is None


async def test_initial_managed_prompt_write_failure_is_not_replayed(tmp_path, monkeypatch):
    send = _StdioSender.send
    writes = []

    async def fail_write(sender, payload):
        if payload.get("method") == "session/prompt":
            def broken(data):
                writes.append(True)
                raise BrokenPipeError()

            with monkeypatch.context() as patch:
                patch.setattr(sender._writer, "write", broken)
                await send(sender, payload)
        else:
            await send(sender, payload)

    monkeypatch.setattr(_StdioSender, "send", fail_write)
    async with _opening_chat(tmp_path, monkeypatch, "write") as h:
        h.chat.agent_creates, h.chat.agent_turn_starts, h.chat.agent_retries = 4, 5, 3
        stream = h.pcm.start_stream(h.chat.chat_id, "once", send_id="mine")
        await asyncio.wait_for(h.pcm._streaming.drive_task(h.chat.chat_id), 5)
        assert (h.chat.agent_creates, h.chat.agent_turn_starts, h.chat.agent_retries) == (4, 5, 3)
        assert writes == [True] and h.activations == h.grants and not h.prompts()
        assert h.registry.principal_for_token(h.grants[0]) is None
        assert any(e["type"] == "RUN_ERROR" for e in stream._events)
        assert h.chat.last_response_status == "error" and not h.chat.pending_queue
        assert h.chat.retry_status != "pending" and h.chat.user_turn_count == 1


@pytest.mark.parametrize("when", ["during_setup", "during_hold"])
async def test_first_refusal_missing_attachment_keeps_following_input_in_order(tmp_path, monkeypatch, when):
    apply = AcpSession.apply

    async def inject(session, **kwargs):
        events = await apply(session, **kwargs)
        if when == "during_setup":
            image.unlink()
        else:
            _native_reply(session)
        return events

    async with _opening_chat(tmp_path, monkeypatch, "image") as h:
        cid = h.chat.chat_id
        image = _write_media(tmp_path)
        with monkeypatch.context() as patch:
            patch.setattr(AcpSession, "apply", inject)
            _admit_message(h.pcm, cid, {"text": "head", "images": [image.name]}, "first")
            _admit_message(h.pcm, cid, {"text": "tail"}, "second")
            await asyncio.wait_for(h.pcm._streaming.drive_task(cid), 5)
        if when == "during_hold":
            image.unlink()
            h.service.provider._session._close_late()
        await _wait_for(lambda: not h.service.native_followups_unsettled)
        assert [e["text"] for e in h.chat.pending_queue] == ["head", "tail"]
        assert not h.prompts() and not h.activations
        _write_media(tmp_path)
        h.pcm._native_followups_settled(cid)
        await _wait_for(lambda: len(h.prompts()) == 2)
        await _wait_for(lambda: h.pcm._streaming.drive_task(cid) is None)
        head, tail = h.prompts()
        assert "head" in head["prompt"][0]["text"] and head["prompt"][1]["type"] == "image"
        assert "tail" in tail["prompt"][0]["text"] and not h.chat.pending_queue


async def test_first_loop_setup_refusal_refunds_dispatch_and_retries_once(tmp_path, monkeypatch):
    apply = AcpSession.apply
    jobs = []
    monkeypatch.setattr("ciao.web.schedule_dispatch.job_runs.record_run", jobs.append)

    async def inject(session, **kwargs):
        events = await apply(session, **kwargs)
        _native_reply(session)
        return events

    async with _opening_chat(tmp_path, monkeypatch, "scheduler") as h:
        pcm, chat = h.pcm, h.chat
        store = pcm.schedule_store = ScheduleStore(tmp_path)
        now = datetime.now(UTC)
        loop = store.create_owned_loop(
            owner_chat_id=chat.chat_id, workspace="work", prompt="check", interval_minutes=5,
            max_runs=3, now=now - timedelta(minutes=5),
        )

        async def dispatch(entry, model, mode, provider, *, target_chat_id):
            return await pcm.dispatch_schedule(
                entry, entry.prompt, model, mode, provider, target_chat_id=target_chat_id,
            )

        manager = ScheduleManager(
            store, dispatch_to_web=dispatch, prepare_chat=pcm.prepare_schedule_chat,
            chat_busy=pcm.chat_stream_active, chat_awaiting_answer=pcm.chat_needs_person,
            owner_alive=pcm.loop_owner_alive,
        )

        async def tick(seconds):
            await manager.tick(now + timedelta(seconds=seconds))
            await asyncio.wait_for(asyncio.gather(*manager._run_tasks), 5)

        with monkeypatch.context() as patch:
            patch.setattr(AcpSession, "apply", inject)
            await tick(0)
        row = store.get(loop.schedule_id)
        assert row.last_status == "busy" and row.run_count == row.fail_streak == 0
        assert not jobs and not chat.pending_queue and not h.prompts()
        h.service.provider._session._close_late()
        await _wait_for(lambda: not h.service.native_followups_unsettled)
        await tick(20)
        await tick(40)
        row = store.get(loop.schedule_id)
        assert row.last_status == "ok" and row.run_count == len(jobs) == len(h.prompts()) == 1
        assert "run 1 of 3" in h.prompts()[0]["prompt"][0]["text"]


async def test_managed_fifo_waits_for_native_settlement(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("managed-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="managed queue")
    chat.session_id = "native-session"
    service = SimpleNamespace(
        native_followups_unsettled=True, background_work_outstanding=False, can_drain=False,
    )
    pcm._providers[chat.chat_id] = service
    entered = asyncio.Event()
    release = asyncio.Event()
    delivered: asyncio.Queue[str] = asyncio.Queue()

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        if prompt == "initial":
            entered.set()
            await release.wait()
        else:
            delivered.put_nowait(prompt)
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    pcm.start_stream(chat.chat_id, "initial")
    first = pcm._streaming._drive_tasks[chat.chat_id][1]
    await asyncio.wait_for(entered.wait(), 2)
    assert pcm.queue_message(chat.chat_id, "one", send_id="send-one")
    assert pcm.queue_message(chat.chat_id, "two", send_id="send-two")
    release.set()
    await asyncio.wait_for(first, 2)
    assert delivered.empty()
    assert [entry["text"] for entry in chat.pending_queue] == ["one", "two"]
    assert pcm.find_turn_by_send_id(chat.chat_id, "send-one") is None
    assert pcm.has_pending_send(chat.chat_id, "send-one")

    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    assert await asyncio.wait_for(delivered.get(), 2) == "one"
    assert await asyncio.wait_for(delivered.get(), 2) == "two"
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 2)
    assert chat.pending_queue == []
    assert pcm.find_turn_by_send_id(chat.chat_id, "send-two")["turn_index"] == 2


async def test_managed_stop_keeps_followups_parked_and_retry_is_not_claimed(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("stop-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="stop queue")
    chat.session_id = "native-session"
    stopping = asyncio.Event()
    finish_stop = asyncio.Event()

    async def stop_active():
        stopping.set()
        await finish_stop.wait()
        return True

    service = SimpleNamespace(
        native_followups_unsettled=True, background_work_outstanding=False, stop_active=stop_active,
    )
    pcm._providers[chat.chat_id] = service
    chat.retry_status = "pending"
    chat.retry_kind = "connection"
    chat.retry_prompt = "retry me"
    assert pcm.try_chat_retry_now(chat.chat_id) is None
    assert chat.retry_status == "pending" and chat.retry_attempts == 0
    queued = pcm.queue_background_followup(chat.chat_id, "wait", send_id="waiting")
    assert queued and not await pcm.send_queued_now(chat.chat_id, [queued["id"]])

    stop = asyncio.create_task(pcm.stop_chat(chat.chat_id))
    await asyncio.wait_for(stopping.wait(), 2)
    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    assert pcm.get_active_stream(chat.chat_id) is None
    assert pcm.has_pending_send(chat.chat_id, "waiting")
    assert chat.retry_status == "stopped"
    finish_stop.set()
    assert await asyncio.wait_for(stop, 2)


async def test_managed_unresolved_image_holds_entire_fifo_head(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("image-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="image queue")
    chat.session_id = "native-session"
    service = SimpleNamespace(native_followups_unsettled=True, background_work_outstanding=False, can_drain=False)
    pcm._providers[chat.chat_id] = service
    available = _write_media(tmp_path, "available.png")
    missing = _write_media(tmp_path, "missing.png")
    assert pcm.queue_background_followup(chat.chat_id, "both images", [
        pcm.resolve_image_ref(available.name), pcm.resolve_image_ref(missing.name),
    ], send_id="head")
    assert pcm.queue_background_followup(chat.chat_id, "later", send_id="later")
    before = [dict(entry) for entry in chat.pending_queue]
    missing.unlink()

    service.native_followups_unsettled = False
    pcm._native_followups_settled(chat.chat_id)
    assert pcm.get_active_stream(chat.chat_id) is None
    assert chat.pending_queue == before and chat.user_turn_count == 0


@pytest.mark.parametrize("change", [
    "native_work", "draft", "workspace_replaced", "workspace_replaced_while_waiting", "stop",
])
async def test_managed_admitted_followup_can_roll_back_before_provider_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str,
) -> None:
    pcm = _make_manager(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    workspace = WorkspaceConfig("work", str(tmp_path / "vault"))
    pcm._config.workspaces["work"] = workspace
    project = pcm.create_project("roll-back", workspace="work")
    chat = pcm.create_chat(project.project_id, title="roll back queue")
    chat.session_id = "native-session"
    draft = (workspace.lifetime_id, "capture") if change == "draft" else None
    chat.memory_draft = draft
    if draft is not None:
        chat.retry_status = "pending"
        chat.retry_prompt = "previous draft attempt"
        monkeypatch.setattr(memory_queue_intake, "read_draft_evidence", lambda *_: "captured text")

    service = pcm._get_provider(chat.chat_id)
    provider = service.provider
    connection = SimpleNamespace(alive=True, agent_capabilities={"promptCapabilities": {"image": True}})
    provider._connection = connection
    provider._session = session = AcpSession(
        connection, provider.spec, session_id=chat.session_id, config_options=[],
        journal=SessionJournal(tmp_path / "native.jsonl"),
        broker=PermissionBroker(lambda _event: None),
    )
    session._late_followups_pending = True
    monkeypatch.setattr(pcm, "_start_between_turns_drain", lambda *_: None)
    media = _write_media(tmp_path)
    image = pcm.resolve_image_ref(media.name)
    entered: asyncio.Queue = asyncio.Queue()
    allow_first = asyncio.Event()
    allow_success = asyncio.Event()
    attempts = 0
    refused_events = []
    original_run = provider.run_streaming

    async def gated_run(request, register_handle):
        nonlocal attempts
        attempts += 1
        entered.put_nowait(request)
        if attempts == 1:
            await allow_first.wait()
            async for event in original_run(request, register_handle):
                refused_events.append(event)
                yield event
        else:
            await allow_success.wait()
            request.managed_mcp.registry.revoke(request.managed_mcp.bearer)
            yield ResultEvent(type="result", result="sent", session_id=chat.session_id)

    monkeypatch.setattr(provider, "run_streaming", gated_run)
    if draft is None:
        assert pcm.queue_background_followup(chat.chat_id, "one", [image], entry_id="head", send_id="send-one")
        chat.pending_queue[0]["send_ids"] = ["also-one"]
        assert pcm.queue_background_followup(chat.chat_id, "two", entry_id="tail", send_id="send-two")
    else:
        async def receive():
            return {"type": "http.request", "body": b'{"prompt":"one","images":["shot.png"]}'}

        response = await chat_prompt(Request({
            "type": "http",
            "app": SimpleNamespace(state=SimpleNamespace(project_chat_manager=pcm)),
            "path_params": {"chat_id": chat.chat_id},
        }, receive=receive))
        assert response.status_code == 200 and chat.user_turn_count == 0
    assert chat.memory_draft == draft
    before = [dict(entry) for entry in chat.pending_queue]
    # Stop or a scope change makes the entries manual: they lose the hold mark.
    manual = [{key: value for key, value in entry.items() if key != "background_batch"} for entry in before]
    session._late_followups_pending = False
    if change == "workspace_replaced_while_waiting":
        pcm._config.workspaces["work"] = WorkspaceConfig("work", workspace.vault_root)
        pcm._native_followups_settled(chat.chat_id)
        assert pcm.get_active_stream(chat.chat_id) is None and chat.pending_queue == manual
        return
    pcm._native_followups_settled(chat.chat_id)
    first = pcm._streaming._drive_tasks[chat.chat_id][1]
    refused_request = await asyncio.wait_for(entered.get(), 2)
    assert chat.user_turn_count == 1 and chat.pending_queue == before[1:]
    assert refused_request.images == [image]
    assert chat.memory_draft == draft  # even after the queue entry was admitted
    if draft is not None:
        assert "captured text" in refused_request.prompt and chat.retry_status == "pending"
    grant = refused_request.managed_mcp
    activations = []
    begin_execution = grant.registry.begin_execution

    def record_activation(*args, **kwargs):
        activations.append(True)
        return begin_execution(*args, **kwargs)

    monkeypatch.setattr(grant.registry, "begin_execution", record_activation)
    stop = None
    if change == "stop":
        stop_arrived = asyncio.Event()
        active_handle = service.active_handle

        def note_stop():
            stop_arrived.set()
            return active_handle()

        monkeypatch.setattr(service, "active_handle", note_stop)
        stop = asyncio.create_task(pcm.stop_chat(chat.chat_id))
        await asyncio.wait_for(stop_arrived.wait(), 2)
    if change == "workspace_replaced":
        pcm._config.workspaces["work"] = WorkspaceConfig("work", workspace.vault_root)
    else:
        session._late_followups_pending = True
    allow_first.set()
    await asyncio.wait_for(first, 2)
    if stop is not None:
        assert await asyncio.wait_for(stop, 2)

    assert activations == []
    assert len(refused_events) == 1 and isinstance(refused_events[0], PromptNotStartedEvent)
    reason = "scope_changed" if change in {"workspace_replaced", "stop"} else "native_work_resumed"
    assert refused_events[0].reason == reason
    assert grant.registry.principal_for_token(grant.bearer) is None
    restored = manual if change in {"workspace_replaced", "stop"} else before
    assert chat.user_turn_count == 0 and chat.pending_queue == restored
    assert json.loads(pcm._path.read_text())["chats"][chat.chat_id]["pending_queue"] == restored
    assert chat.user_turn_send_ids == {}
    assert chat.memory_draft == draft
    if draft is not None:
        assert chat.retry_status == "pending" and chat.retry_prompt == "previous draft attempt"
    session._late_followups_pending = False
    pcm._native_followups_settled(chat.chat_id)
    if change in {"workspace_replaced", "stop"}:
        assert pcm.get_active_stream(chat.chat_id) is None and chat.pending_queue == manual
        return

    accepted_request = await asyncio.wait_for(entered.get(), 2)
    assert accepted_request.managed_mcp.generation != grant.generation
    assert accepted_request.images == [image]
    allow_success.set()
    if draft is None:
        next_request = await asyncio.wait_for(entered.get(), 2)
        assert next_request.visible_prompt.endswith("two")
    if (task := pcm._streaming.drive_task(chat.chat_id)) is not None:
        await asyncio.wait_for(task, 2)
    assert chat.pending_queue == [] and chat.memory_draft is None
    if draft is None:
        assert pcm.find_turn_by_send_id(chat.chat_id, "send-one")["turn_index"] == 0
        assert pcm.find_turn_by_send_id(chat.chat_id, "also-one")["turn_index"] == 0
    else:
        assert chat.retry_status == ""


@pytest.mark.parametrize("case", ["foreground_stop", "background_stop_config", "missing_reader"])
async def test_idle_reader_releases_only_its_own_followup_once(tmp_path, monkeypatch, case):
    pcm = _make_manager(tmp_path)
    published = []
    monkeypatch.setattr(pcm._events, "publish", published.append)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    project = pcm.create_project("late-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="late queue")
    other = pcm.create_chat(project.project_id, title="other chat")
    other.session_id = "another-session"
    other_service = SimpleNamespace(native_followups_unsettled=True, can_drain=False)
    pcm._providers[other.chat_id] = other_service
    assert pcm.queue_background_followup(other.chat_id, "other", send_id="other-send")
    chat.session_id = "native-session"
    service = pcm._get_provider(chat.chat_id)
    provider = service.provider

    async def cancel(session_id):
        assert session_id == chat.session_id

    connection = SimpleNamespace(alive=True, conn=SimpleNamespace(cancel=cancel))
    provider._connection = connection
    session = AcpSession(
        connection, provider.spec, session_id=chat.session_id, config_options=[],
        journal=SessionJournal(tmp_path / "late.jsonl"), broker=PermissionBroker(lambda event: None),
        managed=True,
    )

    async def open_session(*args, **kwargs):
        return session, False

    monkeypatch.setattr(AcpSession, "open", open_session)
    request = pcm.build_agent_request(chat, prompt="initial", resume_session=chat.session_id)
    await provider._session_for(connection, request)
    if case == "foreground_stop":
        session._prompt_active = True
        await session.cancel()
        session._prompt_active = False
    elif case == "background_stop_config":
        session._shells.track_unpolled("shell", command="sleep 60")
        await session.cancel()
        assert session._background_stopped
    delivered = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        if case == "background_stop_config":
            assert chat.last_response == "native reply continued"
        delivered.append((chat_id, prompt))
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    monkeypatch.setattr(pcm, "stream_chat", fake_stream_chat)
    if case != "missing_reader":
        pcm._start_between_turns_drain(chat.chat_id, project.project_id)
    try:
        update = {
            "sessionId": chat.session_id, "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "native reply"},
        }
        if case == "background_stop_config":
            async def configure(config_id, session_id, value):
                session.on_update(update)

            connection.conn.set_config_option = configure
            await session._set_option("mode", "auto")
            assert provider._managed_entry_refusal(request) is not None
            session.on_update({**update, "content": {"type": "text", "text": " continued"}})
        else:
            session.on_update(update)
        queued = pcm.queue_background_followup(chat.chat_id, "mine", send_id="my-send")
        assert queued and queued["waiting"]
        assert pcm.result_pending(chat.chat_id)
        if case == "foreground_stop":
            for _ in range(2):
                assert not await pcm.send_queued_now(chat.chat_id, [queued["id"]])
        await asyncio.sleep(0)
        assert not delivered and service.native_followups_unsettled
        assert pcm._streaming.has_live_drain(chat.chat_id)
        session._close_late()
        assert service.native_followups_unsettled  # terminal still unread
        await _wait_for(lambda: bool(delivered))
        assert provider._managed_entry_refusal(request) is None
        pcm._native_followups_settled(chat.chat_id, service)
        assert not await pcm.send_queued_now(chat.chat_id, [queued["id"]])
        assert delivered == [(chat.chat_id, "mine")]
        if task := pcm._streaming.drive_task(chat.chat_id):
            await asyncio.wait_for(task, 2)
        assert not pcm.result_pending(chat.chat_id)
        assert [e["snippet"] for e in published if e["type"] == "chat_result_ready"] == ["ok"]
        assert pcm.find_turn_by_send_id(chat.chat_id, "my-send")["turn_index"] == 0
        assert pcm.has_pending_send(other.chat_id, "other-send")
    finally:
        if task := pcm._streaming.drive_task(chat.chat_id):
            await asyncio.wait_for(task, 2)
        await pcm._streaming.await_between_turns_drain(chat.chat_id)


async def test_managed_http_followup_waits_for_late_drain_not_the_host_wake(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    pcm = _make_manager(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    project = pcm.create_project("wake-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="wake queue")
    chat.session_id = "native-session"
    parked = {"id": "held", "text": "previously parked", "images": []}
    chat.pending_queue = [parked]
    service = pcm._get_provider(chat.chat_id)
    provider = service.provider
    connection = SimpleNamespace(alive=True)
    provider._connection = connection
    session = AcpSession(
        connection, provider.spec, session_id=chat.session_id, config_options=[],
        journal=SessionJournal(tmp_path / "native.jsonl"),
        broker=PermissionBroker(lambda _event: None),
    )

    async def open_session(*args, **kwargs):
        return session, False

    monkeypatch.setattr(AcpSession, "open", open_session)
    monkeypatch.setattr(project_chats, "SHELL_FINISHED_WINDOW_S", 0)
    initial = pcm.build_agent_request(chat, prompt="initial", resume_session=chat.session_id)
    await provider._session_for(connection, initial)
    prior = initial.managed_mcp
    registry = prior.registry
    registry.revoke(prior.bearer)

    calls: asyncio.Queue[tuple[str, str, str]] = asyncio.Queue()
    wake_release = asyncio.Event()

    async def fake_stream_chat(chat_id, prompt, images=None, *, origin="", **kwargs):
        grant = pcm.build_agent_request(chat, prompt=prompt).managed_mcp
        calls.put_nowait((origin, prompt, grant.generation))
        if prompt == "human follow-up":
            await wake_release.wait()
        registry.revoke(grant.bearer)
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    monkeypatch.setattr(pcm, "stream_chat", fake_stream_chat)
    session.on_update({
        "sessionId": chat.session_id, "sessionUpdate": "agent_message_chunk",
        "content": {"type": "text", "text": "native late reply"},
    })
    session._close_late()  # closed locally, but its events are still unread
    pcm._note_shell_finished(chat.chat_id, ShellFinishedEvent(
        type="shell_finished", tool_use_id="shell", command="echo finished",
    ))
    await asyncio.wait_for(pcm._shell_finished_flushes[chat.chat_id], 2)
    assert calls.empty()

    async def receive():
        return {"type": "http.request", "body": b'{"prompt":"human follow-up"}'}

    response = await chat_prompt(Request({
        "type": "http",
        "app": SimpleNamespace(state=SimpleNamespace(project_chat_manager=pcm)),
        "path_params": {"chat_id": chat.chat_id},
    }, receive=receive))
    assert response.status_code == 200
    assert [entry["text"] for entry in chat.pending_queue] == ["previously parked", "human follow-up"]
    assert not await pcm.send_queued_now(chat.chat_id, [entry["id"] for entry in chat.pending_queue])
    assert registry.principal_for_token(prior.bearer) is None
    assert calls.empty()

    pcm._start_between_turns_drain(chat.chat_id, project.project_id)
    # Once the late reply is consumed, the person's message goes first: it
    # does not wait for the engine's wake for the finished shell.
    origin, follow_up, user_generation = await asyncio.wait_for(calls.get(), 2)
    assert (origin, follow_up) == ("", "human follow-up")
    assert chat.last_response == "native late reply"
    assert user_generation != prior.generation
    assert calls.empty()
    assert pcm.queue_message(chat.chat_id, "sent during turn", send_id="during")

    wake_release.set()
    (_, earlier, _), *rest = [await asyncio.wait_for(calls.get(), 2) for _ in range(3)]
    assert earlier == "previously parked"
    # The wake is announced on its own timer, so it may land on either side.
    (origin, later, later_generation), (wake_origin, wake, wake_generation) = sorted(rest)
    assert wake_origin == "background_run" and "echo finished" in wake
    assert (origin, later) == ("", "sent during turn")
    assert len({prior.generation, user_generation, wake_generation, later_generation}) == 4
    await asyncio.wait_for(pcm._streaming._drive_tasks[chat.chat_id][1], 2)
    assert chat.pending_queue == []
    await pcm._await_between_turns_drain(chat.chat_id)


async def test_followups_flush_while_a_child_runs_then_its_wake(tmp_path, monkeypatch):
    pcm = _make_manager(tmp_path)
    published = []
    monkeypatch.setattr(pcm._events, "publish", published.append)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    project = pcm.create_project("child-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="child queue")
    chat.provider = "opencode"
    chat.session_id = "native-session"
    provider = pcm._get_provider(chat.chat_id).provider
    # Exercise both idle checkpoints without spending the test deadline
    # waiting for production-length silence after each child update.
    monkeypatch.setattr(provider, "spec", replace(provider.spec, quiet_period_s=0.05))
    connection = SimpleNamespace(alive=True)
    provider._connection = connection
    session = AcpSession(
        connection, provider.spec, session_id=chat.session_id, config_options=[],
        journal=SessionJournal(tmp_path / "native.jsonl"), broker=PermissionBroker(lambda _event: None),
    )

    async def open_session(*args, **kwargs):
        return session, False

    monkeypatch.setattr(AcpSession, "open", open_session)
    monkeypatch.setattr(project_chats, "SHELL_FINISHED_WINDOW_S", 0)
    refreshing, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def refresh(*args):
        refreshing.set()
        await release.wait()

    def child_status(status):
        session.on_ext("opencode/session/child_update", {
            "rootSessionId": chat.session_id, "parentSessionId": chat.session_id,
            "childSessionId": "child-session", "title": "check the queue", "type": "status", "status": status,
        }, provider.ext_update)

    async def run(request, register_handle):
        calls.append(request.visible_prompt)
        if len(calls) == 1:
            await provider._session_for(connection, request)
            session._shells.track_unpolled("independent", command="sleep 3600")
            child_status("running")
        request.managed_mcp.registry.revoke(request.managed_mcp.bearer)
        yield ResultEvent(type="result", result=f"answer {len(calls)}", session_id=chat.session_id)

    monkeypatch.setattr(pcm, "refresh_repo_location", refresh)
    monkeypatch.setattr(provider, "run_streaming", run)
    pcm.start_stream(chat.chat_id, "initial")
    drive = pcm._streaming.drive_task(chat.chat_id)
    await asyncio.wait_for(refreshing.wait(), 2)
    assert session.running_agents == 1
    for text in ("one", "two"):
        assert pcm.queue_message(chat.chat_id, text, send_id=text)
    release.set()
    # The running child does not hold the person's messages: they flush as
    # their own turns right after the turn they were sent during.
    await _wait_for(lambda: len(calls) >= 3 and not pcm._streaming.drive_task(chat.chat_id), timeout=10)
    assert session.running_agents == 1 and not chat.pending_queue
    assert pcm.result_pending(chat.chat_id)
    assert not any(e["type"] == "chat_result_ready" for e in published)
    assert calls[0].endswith("initial") and calls[1].endswith("one") and calls[2].endswith("two")
    assert [pcm.find_turn_by_send_id(chat.chat_id, text)["turn_index"] for text in ("one", "two")] == [1, 2]
    child_status("completed")
    assert pcm.result_pending(chat.chat_id)  # The child's notice is still in transit.
    await _wait_for(lambda: len(calls) >= 4 and not pcm._streaming.drive_task(chat.chat_id), timeout=10)
    assert len(calls) == 4 and "check the queue" in calls[3]
    assert session.running_shells == 1 and not pcm.result_pending(chat.chat_id)
    assert [e["snippet"] for e in published if e["type"] == "chat_result_ready"] == ["answer 4"]
    assert [e.get("pending", "ready") for e in published if e["type"].startswith("chat_result_")] == [
        True, False, "ready",
    ]
    assert chat.user_turn_origin == {"3": "background_run"}
    await pcm._await_between_turns_drain(chat.chat_id)


@pytest.mark.parametrize("with_person", [False, True])
async def test_managed_completion_wake_survives_native_work_resuming_before_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_person: bool,
) -> None:
    pcm = _make_manager(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    project = pcm.create_project("wake-race", workspace="work")
    chat = pcm.create_chat(project.project_id, title="wake race", provider="opencode")
    chat.session_id = "native-session"
    provider = pcm._get_provider(chat.chat_id).provider
    connection = SimpleNamespace(alive=True)
    provider._connection = connection
    provider._session = session = AcpSession(
        connection, provider.spec, session_id=chat.session_id, config_options=[],
        journal=SessionJournal(tmp_path / "native.jsonl"),
        broker=PermissionBroker(lambda _event: None),
    )
    monkeypatch.setattr(pcm, "_start_between_turns_drain", lambda *_: None)
    monkeypatch.setattr(project_chats, "SHELL_FINISHED_WINDOW_S", 0)
    attempts: asyncio.Queue = asyncio.Queue()
    enter = asyncio.Event()
    original_run = provider.run_streaming

    async def gated_run(request, register_handle):
        attempts.put_nowait(request)
        if not enter.is_set():
            await enter.wait()
            async for event in original_run(request, register_handle):
                yield event
        else:
            grant = request.managed_mcp
            if "verify build" in request.visible_prompt:
                assert pcm.queue_message(chat.chat_id, "third notice", origin="background_run")
            grant.registry.revoke(grant.bearer)
            yield ResultEvent(type="result", result="sent", session_id=chat.session_id)

    monkeypatch.setattr(provider, "run_streaming", gated_run)
    monkeypatch.setattr(pcm, "_continuation_hops", lambda _: 2)
    pcm._note_shell_finished(chat.chat_id, ShellFinishedEvent(
        type="shell_finished", tool_use_id="child", command="verify build",
        subagent=True,
    ))
    first = await asyncio.wait_for(attempts.get(), 2)
    task = pcm._streaming.drive_task(chat.chat_id)
    # Another shell finishes while the first notice is entering the provider.
    pcm._note_shell_finished(chat.chat_id, ShellFinishedEvent(
        type="shell_finished", tool_use_id="second", command="check types",
    ))
    await asyncio.wait_for(pcm._shell_finished_flushes[chat.chat_id], 2)
    session._late_followups_pending = True
    if with_person:
        assert pcm.queue_background_followup(chat.chat_id, "human follow-up")
    enter.set()
    await asyncio.wait_for(task, 2)

    assert chat.user_turn_count == 0
    assert all(entry.get("background_batch") for entry in chat.pending_queue)
    notice, second_notice, *rest = [entry["text"] for entry in chat.pending_queue]
    assert notice.startswith("[Ciaobot] 1 background run finished.")
    assert "verify build" in notice
    assert "check types" in second_notice
    assert rest == (["human follow-up"] if with_person else [])
    assert [item["text"] for item in chat.to_dict()["pending_queue"]] == rest
    assert [item["text"] for item in project_chats.public_queue([], chat.pending_queue)] == rest
    assert first.managed_mcp.registry.principal_for_token(first.managed_mcp.bearer) is None
    assert attempts.empty()

    session._late_followups_pending = False
    pcm._native_followups_settled(chat.chat_id)
    wake = await asyncio.wait_for(attempts.get(), 2)
    second_wake = await asyncio.wait_for(attempts.get(), 2)
    if with_person:
        followup = await asyncio.wait_for(attempts.get(), 2)
        assert followup.visible_prompt.endswith("human follow-up")
    third = await asyncio.wait_for(attempts.get(), 2)
    assert third.visible_prompt.endswith("third notice")
    if (task := pcm._streaming.drive_task(chat.chat_id)) is not None:
        await asyncio.wait_for(task, 2)
    assert wake.visible_prompt.endswith(notice)
    assert second_wake.visible_prompt.endswith(second_notice)
    assert attempts.empty()
    assert len({req.managed_mcp.generation for req in (first, wake, second_wake)}) == 3
    assert chat.user_turn_hops == {"0": 2, "1": 2}
    assert chat.user_turn_origin == {"0": "background_run", "1": "background_run",
                                     "3" if with_person else "2": "background_run"}
    assert chat.pending_queue == []


@pytest.mark.parametrize("card", ["question", "native_question", "permission"])
async def test_notice_queued_before_card_resumes_only_after_resolution(tmp_path: Path, card: str) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("wake-card", workspace="work")
    chat = pcm.create_chat(project.project_id, title="card race", provider="opencode")
    chat.session_id = "native-session"
    calls = []

    async def run(chat_id, prompt, **kwargs):
        calls.append(prompt)
        if prompt == "initial":
            assert pcm.queue_message(chat_id, "finished", origin="background_run")
            if card == "question":
                assert pcm.queue_message(chat_id, "hold for later")
                yield ToolUseEvent(type="assistant", tool_name="AskUserQuestion",
                                   tool_input='{"questions":[{"question":"Which?"}]}')
                return
            if card == "native_question":
                chat.pending_question = '{"request_id":"q"}'
            else:
                chat.pending_permission = '{"request_id":"p"}'
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = run
    pcm.start_stream(chat.chat_id, "initial")
    await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 2)
    assert calls == ["initial"]
    waiting = ["hold for later"] if card == "question" else []
    assert [item["text"] for item in chat.to_dict()["pending_queue"]] == waiting
    if card == "question":
        assert chat.pending_question
        assert _admit_message(pcm, chat.chat_id, {"text": "answer"}, "answer-id") == {
            "type": "status", "message": "thinking",
        }
        assert not chat.pending_question
    elif card == "native_question":
        assert pcm._should_defer_background_followups(chat)
        assert pcm._clear_question_state(chat.chat_id, "q")
    else:
        assert pcm._should_defer_background_followups(chat)
        assert pcm._clear_permission_state(chat.chat_id, "p")
    await _wait_for(lambda: "finished" in calls and not chat.pending_queue
                    and not pcm._streaming.drive_task(chat.chat_id))
    assert calls == (["initial", "answer", "finished", "hold for later"] if card == "question"
                     else ["initial", "finished"])
    assert all("background_batch" not in item for item in chat.pending_queue)


async def test_queued_flush_records_the_send_id(tmp_path: Path) -> None:
    """A queued send's id must be recorded on the turn it flushes into.

    The flush is a turn of its own: it allocates a turn index, records the
    turn's timing and echoes the message back. If it dropped the client's
    send id, the engine would own no turn for that id, and a recovery resend
    of the queued message (the client could not prove the delivery) would
    start a second turn — the duplicate this issue is about.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-queue-send-id", workspace="work")
    chat = pcm.create_chat(project.project_id, title="queue-send-id-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-sid",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    assert pcm.queue_message(chat.chat_id, "queued one", send_id="s-queued") is True

    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    # The flushed turn owns the send id: a repeat of that frame is a
    # duplicate, not a new turn.
    found = pcm.find_turn_by_send_id(chat.chat_id, "s-queued")
    assert found is not None, "the flushed turn must record the queued send id"
    assert found["turn_index"] == 1, found

    # And the echo that renders the queued message names it, so the client
    # can tell this bubble from its own optimistic copy.
    echoes = [e for e in captured if e.get("type") == "user_echo"]
    flushed = [e for e in echoes if e.get("text") == "queued one"]
    assert len(flushed) == 1, echoes
    assert flushed[0].get("send_id") == "s-queued", flushed[0]


async def test_send_id_stays_pending_during_provider_reload_before_flush(
    tmp_path: Path,
) -> None:
    provider = _SteerProvider()
    pcm, chat, _stream, release_turn, turn_calls, _captured, consumer = (
        await _start_blocked_turn(tmp_path, provider)
    )
    assert pcm.queue_message(chat.chat_id, "follow-up", send_id="s-follow-up")
    assert pcm.arm_reload_continuation(chat.chat_id) is True

    reload_started = asyncio.Event()
    finish_reload = asyncio.Event()

    async def pause_reload(_chat_id: str) -> str:
        reload_started.set()
        await finish_reload.wait()
        return "blocked"

    pcm.reload_provider = pause_reload  # type: ignore[method-assign]
    release_turn.set()
    await asyncio.wait_for(reload_started.wait(), timeout=5.0)

    owned_turn = pcm.find_turn_by_send_id(chat.chat_id, "s-follow-up")
    duplicate = owned_turn is not None or pcm.has_pending_send(
        chat.chat_id, "s-follow-up"
    )
    assert duplicate is True
    if not duplicate:
        pcm.queue_message(chat.chat_id, "follow-up", send_id="s-follow-up")

    finish_reload.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    assert turn_calls == ["initial", "follow-up"]
    owned = pcm.find_turn_by_send_id(chat.chat_id, "s-follow-up")
    assert owned is not None
    assert owned["turn_index"] == 1


@pytest.mark.parametrize("reloaded", ["reloaded", "blocked"])
async def test_send_arriving_during_empty_provider_reload_is_next(tmp_path: Path, reloaded: str) -> None:
    pcm, chat, _, release, calls, _, consumer = await _start_blocked_turn(tmp_path, _SteerProvider())
    entered, finish = asyncio.Event(), asyncio.Event()

    async def reload(chat_id):
        entered.set()
        await finish.wait()
        return reloaded

    pcm.reload_provider = reload
    assert pcm.arm_reload_continuation(chat.chat_id)
    release.set()
    await asyncio.wait_for(entered.wait(), 2)
    assert pcm.queue_message(chat.chat_id, "one", send_id="one")
    finish.set()
    await asyncio.wait_for(consumer, 2)
    assert calls == ["initial", "one"]
    assert pcm.find_turn_by_send_id(chat.chat_id, "one")["turn_index"] == 1


async def test_cancelled_provider_reload_parks_draining_and_pending_entries(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("cancel-reload-queue", workspace="work")
    chat = pcm.create_chat(project.project_id, title="cancel-reload-queue")
    release_turn = asyncio.Event()

    async def fake_stream_chat(_chat_id, _prompt, **_kwargs):
        await release_turn.wait()
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    stream = pcm.start_stream(chat.chat_id, "initial")
    assert pcm.queue_message(chat.chat_id, "first", entry_id="q-first", send_id="s-first")
    assert pcm.queue_message(chat.chat_id, "second", entry_id="q-second", send_id="s-second")
    assert pcm.arm_reload_continuation(chat.chat_id) is True

    reload_started = asyncio.Event()

    async def pause_reload(_chat_id: str) -> str:
        reload_started.set()
        await asyncio.Event().wait()
        return "blocked"

    pcm.reload_provider = pause_reload  # type: ignore[method-assign]
    release_turn.set()
    await asyncio.wait_for(reload_started.wait(), timeout=5.0)

    drive_task = pcm._streaming.drive_task(chat.chat_id, stream)
    assert drive_task is not None
    drive_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await drive_task

    parked = pcm.get_chat(chat.chat_id).pending_queue
    assert [(entry["id"], entry["text"]) for entry in parked] == [
        ("q-first", "first"),
        ("q-second", "second"),
    ]
    assert pcm._broker.get(chat.chat_id) is None
    for send_id in ("s-first", "s-second"):
        assert pcm.has_pending_send(chat.chat_id, send_id) is True


async def test_parked_queue_owns_send_id_without_a_live_stream(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("parked-send-id", workspace="work")
    chat = pcm.create_chat(project.project_id, title="parked-send-id")
    chat.pending_queue = [{"id": "q-1", "text": "waiting", "images": [], "send_id": "s-parked"}]

    assert pcm.has_pending_send(chat.chat_id, "s-parked") is True
    assert pcm.has_pending_send(chat.chat_id, "s-other") is False


async def test_adopting_waiting_entries_preserves_send_ids(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("adopt-send-id", workspace="work")
    chat = pcm.create_chat(project.project_id, title="adopt-send-id")
    stream = pcm.start_stream(chat.chat_id, "initial")
    stream.adopt_waiting(
        [{"id": "q-1", "text": "waiting", "images": [], "send_id": "s-adopt"}],
    )

    assert pcm.has_pending_send(chat.chat_id, "s-adopt") is True


async def test_a_blank_queued_follow_up_does_not_rerun_the_previous_prompt(
    tmp_path: Path,
) -> None:
    """A whitespace-only queued follow-up must be skipped, not re-run (#1102)."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-blank", workspace="work")
    chat = pcm.create_chat(project.project_id, title="blank-followup-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-x",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    # A blank follow-up, then a real one.
    assert pcm.queue_message(chat.chat_id, "   ", entry_id="q-blank") is True
    assert pcm.queue_message(chat.chat_id, "msg A", entry_id="q-a") is True

    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    # The blank follow-up must not re-run "initial"; only "msg A" runs next.
    assert turn_calls == ["initial", "msg A"], f"got {turn_calls!r}"

    echoes = [e for e in captured if e.get("type") == "user_echo"]
    assert len(echoes) == 2, f"expected 2 user_echo events, got {echoes!r}"

    queue_states = [e for e in captured if e.get("type") == "queue_state"]
    assert queue_states, "expected a queue_state event for the skipped blank entry"
    assert all(
        entry.get("id") != "q-blank"
        for state in queue_states
        for entry in state.get("queue", [])
    ), f"skipped entry still present in {queue_states!r}"
    assert [e.get("id") for e in queue_states[-1]["queue"]] == ["q-a"]


async def test_a_blank_last_follow_up_ends_the_stream_without_another_turn(
    tmp_path: Path,
) -> None:
    """A trailing whitespace-only follow-up must end the stream (#1102)."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-blank-last", workspace="work")
    chat = pcm.create_chat(project.project_id, title="blank-last-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-x",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    assert pcm.queue_message(chat.chat_id, "   ", entry_id="q-blank") is True

    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    assert turn_calls == ["initial"], f"got {turn_calls!r}"
    results = [e for e in captured if e.get("type") == "result"]
    assert len(results) == 1, f"expected 1 result event, got {results!r}"


async def test_a_blank_follow_up_before_an_errored_turn_keeps_the_real_chip(
    tmp_path: Path,
) -> None:
    """A blank skipped before an errored turn must not wipe the parked chip.

    When the turn ends in a non-retryable error, the real follow-up taken off
    the stream is parked onto `chat.pending_queue` and runs on the next send.
    The `queue_state` published for the skipped blank must still list it, or the
    PWA's whole-list replacement drops its chip while it is still queued.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-blank-error", workspace="work")
    chat = pcm.create_chat(project.project_id, title="blank-error-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="boom",
            session_id="sess-x",
            is_error=True,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    assert pcm.queue_message(chat.chat_id, "   ", entry_id="q-blank") is True
    assert pcm.queue_message(chat.chat_id, "msg A", entry_id="q-a") is True

    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    # The errored turn stopped the loop; the real follow-up is parked for the
    # next send.
    assert turn_calls == ["initial"], f"got {turn_calls!r}"
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [e["id"] for e in parked] == ["q-a"], parked

    queue_states = [e for e in captured if e.get("type") == "queue_state"]
    assert queue_states, "expected a queue_state event for the skipped blank entry"
    assert [e.get("id") for e in queue_states[-1]["queue"]] == ["q-a"], (
        f"parked follow-up lost its chip: {queue_states[-1]!r}"
    )


async def test_image_only_queued_follow_up_flushes_with_images(
    tmp_path: Path,
) -> None:
    """A queued follow-up with blank text but images must reach the provider.

    The drive loop's blank skip read "no text" as "nothing to send" and dropped
    the entry without a word, so the images the user attached never went out
    (#1112). Image-only is sendable: the turn goes out with an empty prompt and
    the resolved images.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-image-only", workspace="work")
    chat = pcm.create_chat(project.project_id, title="image-only-followup-test")
    shot = _write_media(tmp_path)

    first_turn_ready = asyncio.Event()
    turn_calls: list[tuple[str, list[str]]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(
            (prompt, [img.original_filename for img in images or []])
        )
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-img",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    # A follow-up whose text is blank and whose images are the content.
    assert (
        pcm.queue_message(
            chat.chat_id,
            "   ",
            images=[
                ImageAttachment(
                    path=shot,
                    mime_type="image/png",
                    original_filename="shot.png",
                )
            ],
            entry_id="q-img",
        )
        is True
    )

    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    # It ran: as its own turn, with the images attached and no invented
    # placeholder prompt text.
    assert [prompt for prompt, _ in turn_calls] == ["initial", ""], turn_calls
    assert turn_calls[1][1] == ["shot.png"], turn_calls

    echoes = [e for e in captured if e.get("type") == "user_echo"]
    assert [e["text"] for e in echoes] == ["initial", ""], echoes
    assert echoes[1]["images"] == ["shot.png"], echoes
    assert echoes[1].get("entry_id") == "q-img", echoes


async def test_whitespace_text_without_images_is_ignored(tmp_path: Path) -> None:
    """Blank text with no images is the one case that stays unsendable (#1112).

    Nothing is lost when it is skipped: the entry carries no images, so there
    is nothing to silently drop, and no provider call may happen for it.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-blank-no-images", workspace="work")
    chat = pcm.create_chat(project.project_id, title="blank-no-images-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[tuple[str, list[str]]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(
            (prompt, [img.original_filename for img in images or []])
        )
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-blank",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    assert pcm.queue_message(chat.chat_id, "   ", entry_id="q-blank") is True

    first_turn_ready.set()

    await asyncio.wait_for(consumer, timeout=5.0)

    # No second turn for an entry with neither text nor images...
    assert [prompt for prompt, _ in turn_calls] == ["initial"], turn_calls
    # ...and no turn carries images that would have been lost with it.
    assert all(not images for _, images in turn_calls), turn_calls

    echoes = [e for e in captured if e.get("type") == "user_echo"]
    assert [e["text"] for e in echoes] == ["initial"], echoes
    assert all(not e.get("images") for e in echoes), echoes


async def test_waiting_image_only_entries_are_sent_after_the_next_reply(tmp_path: Path) -> None:
    """An image-only parked entry keeps its images when it runs (#1112)."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-reseed-images", workspace="work")
    chat = pcm.create_chat(project.project_id, title="reseed-image-only-test")
    _write_media(tmp_path)

    pcm._chats[chat.chat_id].pending_queue = [
        {"id": "q-img", "text": "   ", "images": ["shot.png"]},
        {"id": "q-empty", "text": "", "images": []},
    ]

    turn_calls: list[tuple[str, list[str]]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(
            (prompt, [img.original_filename for img in images or []])
        )
        yield ResultEvent(
            type="result",
            result="assistant answer",
            session_id="sess-reseed",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    stream = pcm.start_stream(chat.chat_id, "answer")
    # Waiting entries stay persisted on the chat until their own turn.
    assert stream.pending == [], stream.pending

    captured: list[dict] = []

    async def consume(s) -> None:
        async for ev in s.subscribe():
            captured.append(ev)

    consumer = asyncio.create_task(consume(stream))
    await asyncio.wait_for(consumer, timeout=5.0)

    # The image-only entry ran; the blank one has nothing to send.
    assert turn_calls == [("answer", []), ("", ["shot.png"])], turn_calls
    assert pcm._chats[chat.chat_id].pending_queue == []


def test_question_notification_prefers_text_prompt_alias(tmp_path: Path) -> None:
    """Alternate AskUserQuestion shape uses `text` instead of `question`.

    MiniMax (Claude path) has been observed to emit
    ``{"text": "...", "type": "single_select", "options": [...]}``. Without
    accepting ``text``, the push body falls through to the raw JSON blob.
    """
    pcm = _make_manager(tmp_path)
    bodies: list[str] = []
    pcm.notify_question_cb = lambda _chat_id, body: bodies.append(body)

    payload = json.dumps(
        {
            "questions": [
                {
                    "text": "How do you want to handle the booking form?",
                    "type": "single_select",
                    "options": [{"label": "A. Link manually", "value": "manual"}],
                },
                {
                    "question": "Which guests first?",
                    "options": [{"label": "All Yes"}],
                },
            ]
        },
        ensure_ascii=False,
    )
    pcm._notify_question("chat-x", payload)

    assert bodies == [
        "How do you want to handle the booking form?\nWhich guests first?"
    ]


async def test_ask_user_question_pauses_turn_without_draining_as_queued(tmp_path: Path) -> None:
    """AskUserQuestion should stop the active turn so the user's answer starts
    the next turn immediately instead of sitting in the queued-message buffer.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-question", workspace="work")
    chat = pcm.create_chat(project.project_id, title="question-test")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ToolUseEvent(
            type="assistant",
            tool_name="AskUserQuestion",
            tool_input="",
        )
        yield ToolUseEvent(
            type="assistant",
            tool_name="AskUserQuestion",
            tool_input='{"questions":[{"question":"Which email?"}]}',
        )
        yield ResultEvent(
            type="result",
            result="kept working after the question",
            session_id="sess-q",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    await asyncio.wait_for(consume(stream), timeout=5.0)

    assert any(
        e.get("type") == "tool_use" and e.get("tool_name") == "AskUserQuestion"
        for e in captured
    )
    assert not any(e.get("type") == "result" for e in captured), captured
    assert pcm.get_active_stream(chat.chat_id) is None
    assert pcm.queue_message(chat.chat_id, "answer") is False
    # The question is persisted on the chat so a reloaded PWA can rebuild the
    # picker (surfaced via to_dict.pending_question).
    assert pcm._chats[chat.chat_id].pending_question == (
        '{"questions":[{"question":"Which email?"}]}'
    )
    assert pcm._chats[chat.chat_id].to_dict()["pending_question"] == (
        '{"questions":[{"question":"Which email?"}]}'
    )


async def test_queued_messages_survive_question_pause_and_follow_the_answer(
    tmp_path: Path,
) -> None:
    """Messages queued mid-turn must not be dropped when the turn pauses on an
    AskUserQuestion. They get parked on the chat, chips visible, and run in
    order after the user's answer (regression: queued messages disappeared after
    answering a question via the PWA).
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q3-park", workspace="work")
    chat = pcm.create_chat(project.project_id, title="park-test")

    queued_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if prompt == "initial":
            # Hold the first turn open until the test has queued follow-ups,
            # then pause on a question — which tears the stream down.
            await queued_ready.wait()
            yield ToolUseEvent(
                type="assistant",
                tool_name="AskUserQuestion",
                tool_input='{"questions":[{"question":"Which email?"}]}',
            )
            return
        yield ResultEvent(
            type="result",
            result=f"done: {prompt}",
            session_id="sess-park",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))
    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    # Queue two follow-ups while the first turn is still running.
    assert pcm.queue_message(chat.chat_id, "msg A") is True
    assert pcm.queue_message(chat.chat_id, "msg B") is True

    # Release the turn so it reaches the question and pauses.
    queued_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    # The paused turn produced no result and the stream is gone...
    assert not any(e.get("type") == "result" for e in captured), captured
    assert pcm.get_active_stream(chat.chat_id) is None
    # ...but the queued follow-ups were parked on the chat, not dropped.
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [p["text"] for p in parked] == ["msg A", "msg B"], parked

    # The park must tell a connected client. An empty queue_state here would
    # wipe the chips the PWA is about to keep across the torn-down stream.
    queue_states = [e for e in captured if e.get("type") == "queue_state"]
    assert queue_states, "parking follow-ups must publish queue_state"
    assert [entry.get("text") for entry in queue_states[-1]["queue"]] == [
        "msg A",
        "msg B",
    ], queue_states[-1]
    assert queue_states[-1]["queue"], "an empty queue_state would wipe the chips"

    public = pcm._chats[chat.chat_id].to_dict()["pending_queue"]
    assert [entry["text"] for entry in public] == ["msg A", "msg B"]
    assert [entry["id"] for entry in public] == [entry["id"] for entry in parked]
    assert all(set(entry) == {"id", "text", "images"} for entry in public)
    # A caller must not be able to mutate the live queue through the payload.
    assert public is not parked
    assert public[0] is not parked[0]
    assert public[0]["images"] is not parked[0]["images"]
    public[0]["text"] = "changed"
    public.append({"id": "extra", "text": "nope", "images": []})
    assert [entry["text"] for entry in pcm._chats[chat.chat_id].pending_queue] == [
        "msg A",
        "msg B",
    ]

    # The user answers, starting a fresh turn. The parked follow-ups run after it.
    captured2: list[dict] = []

    async def consume2(stream) -> None:
        async for ev in stream.subscribe():
            captured2.append(ev)

    stream2 = pcm.start_stream(chat.chat_id, "answer")
    await asyncio.wait_for(consume2(stream2), timeout=5.0)

    assert turn_calls == ["initial", "answer", "msg A", "msg B"], turn_calls
    echoes = [e["text"] for e in captured2 if e.get("type") == "user_echo"]
    assert echoes == ["answer", "msg A", "msg B"], echoes
    assert pcm._chats[chat.chat_id].pending_queue == []


async def test_queue_edit_remove_reorder_operate_on_parked_queue(tmp_path: Path) -> None:
    """reorder_queue/edit_queue/remove_queue must not silently no-op once the
    stream that queued them has torn down (error, question-pause, retry-armed
    — anything that parks onto `chat.pending_queue`). Regression: they only
    ever touched the live ChatStream's in-memory queue via `self._broker.get`,
    so once that returned None they returned False without checking the
    persisted parked queue — the client's QUEUED chip would show an edit or
    removal as successful (optimistic UI) while the original, untouched
    message still flushed on the next turn.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q3-parked-ops", workspace="work")
    chat = pcm.create_chat(project.project_id, title="parked-ops-test")

    # No live stream for this chat — simulates a turn that already tore down
    # after parking its queue (e.g. a non-retryable error, or question-pause).
    assert pcm.get_active_stream(chat.chat_id) is None
    pcm._chats[chat.chat_id].pending_queue = [
        {"id": "q-1", "text": "msg A", "images": []},
        {"id": "q-2", "text": "msg B", "images": []},
        {"id": "q-3", "text": "msg C", "images": []},
    ]

    # Edit operates on the parked queue, not a no-op.
    assert pcm.edit_queue(chat.chat_id, "q-2", "msg B edited") is True
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [p["text"] for p in parked] == ["msg A", "msg B edited", "msg C"], parked

    # Reorder likewise.
    assert pcm.reorder_queue(chat.chat_id, "q-3", before_id="q-1") is True
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [p["id"] for p in parked] == ["q-3", "q-1", "q-2"], parked

    # Remove likewise.
    assert pcm.remove_queue(chat.chat_id, "q-1") is True
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [p["id"] for p in parked] == ["q-3", "q-2"], parked

    # Unknown entry id still correctly fails.
    assert pcm.remove_queue(chat.chat_id, "nope") is False


async def test_new_session_clears_parked_question_queue(tmp_path: Path) -> None:
    """Starting a fresh session abandons a paused question and any follow-ups
    parked for its answer turn — they must not leak into the new conversation.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q3-reset", workspace="work")
    chat = pcm.create_chat(project.project_id, title="reset-test")
    pcm._chats[chat.chat_id].pending_question = '{"questions":[{"question":"x?"}]}'
    pcm._chats[chat.chat_id].pending_queue = [
        {"id": "q-1", "text": "stale follow-up", "images": []}
    ]

    pcm.new_session(chat.chat_id)

    assert pcm._chats[chat.chat_id].pending_question == ""
    assert pcm._chats[chat.chat_id].pending_queue == []


async def test_ask_user_question_interrupts_live_provider(tmp_path: Path) -> None:
    """When a live provider is attached, AskUserQuestion must interrupt the
    CLI turn. A live probe (claude-agent-sdk 0.2.93) confirmed interrupt is the
    only clean stop: a PreToolUse "defer" hook makes the CLI surface the tool
    as an internal error and the model chatters a fallback instead of stopping.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-interrupt", workspace="work")
    chat = pcm.create_chat(project.project_id, title="interrupt-test")

    stop_calls: list[str] = []

    class _FakeProvider:
        provider = None  # ProviderService.provider before a provider exists

        async def stop_active(self) -> bool:
            stop_calls.append(chat.chat_id)
            return True

    # Register a fake provider so _drive's interrupt branch fires.
    pcm._providers[chat.chat_id] = _FakeProvider()  # type: ignore[assignment]

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ToolUseEvent(
            type="assistant",
            tool_name="AskUserQuestion",
            tool_input="",
        )
        yield ToolUseEvent(
            type="assistant",
            tool_name="AskUserQuestion",
            tool_input='{"questions":[{"question":"Q3 or Q4?"}]}',
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    async def consume(stream) -> None:
        async for _ev in stream.subscribe():
            pass

    stream = pcm.start_stream(chat.chat_id, "initial")
    drive = pcm._streaming.drive_task(chat.chat_id, stream)
    assert drive is not None
    await asyncio.wait_for(consume(stream), timeout=5.0)
    # The stream ends before drive()'s post-turn tail; await the tail too.
    await asyncio.wait_for(drive, timeout=5.0)

    assert stop_calls == [chat.chat_id], "expected one interrupt on AskUserQuestion"
    assert pcm._chats[chat.chat_id].pending_question == (
        '{"questions":[{"question":"Q3 or Q4?"}]}'
    )


async def test_user_send_clears_pending_question(tmp_path: Path) -> None:
    """A new user turn answers/supersedes the paused question, so the persisted
    picker state must be cleared at send time."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-clear", workspace="work")
    chat = pcm.create_chat(project.project_id, title="clear-test")
    pcm._chats[chat.chat_id].pending_question = '{"questions":[{"question":"x?"}]}'

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ResultEvent(
            type="result",
            result="answered",
            session_id="sess-c",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    async def consume(stream) -> None:
        async for _ev in stream.subscribe():
            pass

    stream = pcm.start_stream(chat.chat_id, "Q3 please")
    await asyncio.wait_for(consume(stream), timeout=5.0)

    assert pcm._chats[chat.chat_id].pending_question == ""


async def test_queue_flush_bumps_user_turn_count_per_message(tmp_path: Path) -> None:
    """Each flushed queued message bumps `user_turn_count` exactly once so
    history replay (GET /messages) lines up with what the client rendered live.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-count", workspace="work")
    chat = pcm.create_chat(project.project_id, title="count-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="ok",
            session_id="sess-y",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    pcm.queue_message(chat.chat_id, "follow-up one")
    pcm.queue_message(chat.chat_id, "follow-up two")
    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    # Start: 0. Initial bump: 1. Each queued follow-up bumps once more: 3.
    assert pcm.get_chat(chat.chat_id).user_turn_count == 3


async def test_queued_message_survives_non_retryable_error(tmp_path: Path) -> None:
    """A follow-up turn that ends in a non-retryable error (not a quota or
    connection error eligible for auto-retry) must not silently drop whatever
    was still queued behind it. Regression: `_drive()` popped the next queued
    message off the stream before checking `had_error`, then discarded it on
    `break` without parking it — so with two messages queued, the first got
    sent as a follow-up turn and the second vanished when that turn errored.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q3-error-drop", workspace="work")
    chat = pcm.create_chat(project.project_id, title="error-drop-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if prompt == "initial":
            await first_turn_ready.wait()
            yield ResultEvent(
                type="result",
                result="assistant answer",
                session_id="sess-x",
                is_error=False,
                effective_model=chat.model,
                usage={},
                quota={},
                cost_usd=0.0,
            )
            return
        # The follow-up turn (msg A) fails with a non-retryable error: not a
        # quota or connection error, so it must not auto-retry, and any
        # message still queued behind it must be parked, not dropped.
        yield ResultEvent(
            type="result",
            result="permission denied: tool X is not allowed",
            session_id="sess-x",
            is_error=True,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    assert pcm.queue_message(chat.chat_id, "msg A") is True
    assert pcm.queue_message(chat.chat_id, "msg B") is True

    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    # msg A was sent as a follow-up turn and errored; msg B must be parked on
    # the chat rather than lost.
    assert turn_calls == ["initial", "msg A"], turn_calls
    parked = pcm._chats[chat.chat_id].pending_queue
    assert [p["text"] for p in parked] == ["msg B"], parked


def test_chat_stream_pending_reorder_edit_remove() -> None:
    """ChatStream exposes stable ids and supports reorder/edit/remove."""
    stream = ChatStream("hello")
    id_a = stream.enqueue("A")
    id_b = stream.enqueue("B")
    id_c = stream.enqueue("C")

    assert [p["text"] for p in stream.pending] == ["A", "B", "C"]

    # Move B before A.
    assert stream.reorder_pending(id_b, before_id=id_a) is True
    assert [p["text"] for p in stream.pending] == ["B", "A", "C"]

    # Move A to the end.
    assert stream.reorder_pending(id_a, before_id=None) is True
    assert [p["text"] for p in stream.pending] == ["B", "C", "A"]

    # Edit C.
    assert stream.edit_pending(id_c, "C-edited", images=["img.png"]) is True
    assert [p["text"] for p in stream.pending] == ["B", "C-edited", "A"]
    assert stream.pending[1]["images"] == ["img.png"]

    # Remove B.
    assert stream.remove_pending(id_b) is True
    assert [p["text"] for p in stream.pending] == ["C-edited", "A"]

    # Drain one at a time preserves the new order.
    first = stream.drain_one()
    assert first is not None and first["text"] == "C-edited"
    second = stream.drain_one()
    assert second is not None and second["text"] == "A"
    assert stream.drain_one() is None


def test_chat_stream_enqueue_accepts_client_id() -> None:
    """If the client supplies an entry id, the backend uses it."""
    stream = ChatStream("hello")
    client_id = "client-abc-123"
    resolved = stream.enqueue("hello", entry_id=client_id)
    assert resolved == client_id
    assert stream.pending[0]["id"] == client_id


async def test_queue_reorder_changes_flush_order(tmp_path: Path) -> None:
    """Reordering the backend queue changes the order in which queued messages
    are flushed as individual turns."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-reorder", workspace="work")
    chat = pcm.create_chat(project.project_id, title="reorder-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="ok",
            session_id="sess-r",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    id_a = pcm.get_active_stream(chat.chat_id).enqueue("A")
    pcm.get_active_stream(chat.chat_id).enqueue("B")

    # Swap order so B goes first.
    pcm.reorder_queue(chat.chat_id, id_a, before_id=None)

    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    assert turn_calls == ["initial", "B", "A"]


async def test_queue_edit_updates_flushed_text(tmp_path: Path) -> None:
    """Editing a queued message changes what is sent in its follow-up turn."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-edit", workspace="work")
    chat = pcm.create_chat(project.project_id, title="edit-test")

    first_turn_ready = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="ok",
            session_id="sess-e",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    entry_id = pcm.get_active_stream(chat.chat_id).enqueue("old")
    pcm.edit_queue(chat.chat_id, entry_id, "edited")

    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    assert turn_calls == ["initial", "edited"]


async def test_stream_finishes_when_turn_end_save_fails(tmp_path: Path) -> None:
    """A registry write that fails at turn end must not leave the stream open.

    On Windows `_save()` can raise PermissionError while another process holds
    the state file. That raise used to escape `drive()`'s finally before
    `stream.finish()`, so subscribers never got their sentinel.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q2-save-fail", workspace="work")
    chat = pcm.create_chat(project.project_id, title="save-fail-test")

    first_turn_ready = asyncio.Event()

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        await first_turn_ready.wait()
        yield ResultEvent(
            type="result",
            result="ok",
            session_id="sess-sf",
            is_error=False,
            effective_model=chat.model,
            usage={},
            quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))

    await _wait_for(
        lambda: any(e.get("type") == "user_echo" for e in captured),
        timeout=2.0,
    )

    def failing_save() -> None:
        raise PermissionError(13, "Access is denied")

    pcm._save = failing_save  # type: ignore[method-assign]

    first_turn_ready.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    assert pcm.get_active_stream(chat.chat_id) is None


# ── the close-the-queue race ────────────────────────────────────────────────


def test_a_finished_stream_stops_accepting_queued_messages() -> None:
    """Once the drive loop is done, queueing is a message with no reader.

    `drain_one()` and the stream teardown are not one atomic step. A send
    landing in that window was accepted into `_pending` that nothing would
    ever read — the loop had already looked — so the user kept a QUEUED chip
    for a message that was never going to be sent, and `queue_message`
    returning True stopped the caller starting a real turn for it.
    """
    stream = ChatStream("chat-1")
    assert stream.accepting_queue is True

    stream.accepting_queue = False

    # The stream itself still holds whatever was queued before it closed —
    # refusing new work must not discard the old.
    stream.accepting_queue = True
    stream.enqueue("earlier", [])
    stream.accepting_queue = False
    assert [entry["text"] for entry in stream.pending] == ["earlier"]


@pytest.mark.asyncio
async def test_queue_message_refuses_a_closed_stream(tmp_path: Path) -> None:
    """`queue_message` must report False so the caller starts a real turn.

    Returning True for a stream whose loop has finished is what turned this
    from a dropped message into a silent one: the caller trusted the queue
    and never fell through to `start_stream`.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("queue-close", workspace="work")
    chat = pcm.create_chat(project.project_id, title="queue-close-test")

    stream = ChatStream(chat.chat_id)
    pcm._broker.register(chat.chat_id, stream)
    assert pcm.queue_message(chat.chat_id, "while running") is True

    stream.accepting_queue = False
    assert pcm.queue_message(chat.chat_id, "after the loop gave up") is False

    # Refusing new work must not discard what was queued before the close.
    assert [entry["text"] for entry in stream.pending] == ["while running"]


@pytest.mark.asyncio
async def test_a_message_queued_as_the_turn_ends_runs_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A send accepted after the first empty read still owns the next turn."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("queue-race", workspace="work")
    chat = pcm.create_chat(project.project_id, title="queue-race-test")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ResultEvent(
            type="result", result="done", session_id="sess-race", is_error=False,
            effective_model=chat.model, usage={}, quota={}, cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]

    stream = pcm.start_stream(chat.chat_id, "initial")

    # `ChatStream` uses __slots__, so the hook goes on the class. Patching at
    # exactly `drain_one` puts the simulated send at the real boundary: the
    # loop has just looked and found nothing.
    raced: list[str] = []
    real_drain_one = ChatStream.drain_one

    def drain_one_then_race(self):
        entry = real_drain_one(self)
        if entry is None and not raced:
            raced.append("sent")
            self.enqueue("landed in the race window", [], entry_id="q-race")
        return entry

    monkeypatch.setattr(ChatStream, "drain_one", drain_one_then_race)

    captured: list[dict] = []

    async def consume(s) -> None:
        async for ev in s.subscribe():
            captured.append(ev)

    consumer = asyncio.create_task(consume(stream))
    await asyncio.wait_for(consumer, timeout=5.0)

    assert raced, "fixture must queue inside the race window"
    assert [ev["text"] for ev in captured if ev.get("type") == "user_echo"] == [
        "initial", "landed in the race window",
    ]
    assert not chat.pending_queue


@pytest.mark.parametrize("hold", ["none", "native", "stop"])
@pytest.mark.parametrize("http", [False, True], ids=["live-queue", "http"])
async def test_followups_arriving_during_end_refresh_run_in_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hold: str, http: bool,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("queue-tail", workspace="work")
    chat = pcm.create_chat(project.project_id, title="queue tail")
    chat.session_id = "native-session"
    native_busy = hold == "native"
    service = SimpleNamespace(
        native_followups_unsettled=native_busy, background_work_outstanding=native_busy, can_drain=False,
    )
    pcm._providers[chat.chat_id] = service
    refreshing, release = asyncio.Event(), asyncio.Event()
    calls: list[str] = []

    async def refresh(*args):
        refreshing.set()
        await release.wait()

    async def run(chat_id, prompt, **kwargs):
        calls.append(prompt)
        yield ResultEvent(type="result", result="done", session_id=chat.session_id)

    monkeypatch.setattr(pcm, "refresh_repo_location", refresh)
    monkeypatch.setattr(pcm, "stream_chat", run)
    pcm.start_stream(chat.chat_id, "initial")
    drive = pcm._streaming._drive_tasks[chat.chat_id][1]
    await asyncio.wait_for(refreshing.wait(), 2)
    stop = None
    try:
        for text in ("one", "two"):
            if http:
                async def receive():
                    return {"type": "http.request", "body": json.dumps({"prompt": text}).encode()}

                response = await chat_prompt(Request({
                    "type": "http", "path_params": {"chat_id": chat.chat_id},
                    "app": SimpleNamespace(state=SimpleNamespace(project_chat_manager=pcm)),
                }, receive=receive))
                assert response.status_code == 200
            else:
                assert pcm.queue_message(chat.chat_id, text, send_id=text)
                assert pcm.has_pending_send(chat.chat_id, text)
        if hold == "stop":
            stop = asyncio.create_task(pcm.stop_chat(chat.chat_id))
            await _wait_for(lambda: pcm._stop_count(chat.chat_id) > 0)
    finally:
        release.set()
        await asyncio.wait_for(drive, 2)
    if stop is not None:
        assert await asyncio.wait_for(stop, 2)
        assert calls == ["initial"]
        assert [entry["text"] for entry in chat.pending_queue] == ["one", "two"]
        return
    if native_busy:
        assert calls == ["initial"]
        assert [entry["text"] for entry in chat.pending_queue] == ["one", "two"]
        service.native_followups_unsettled = service.background_work_outstanding = False
        pcm._native_followups_settled(chat.chat_id)
        await _wait_for(lambda: len(calls) == 3 and pcm.get_active_stream(chat.chat_id) is None)
    assert calls == ["initial", "one", "two"]
    if not http:
        assert [pcm.find_turn_by_send_id(chat.chat_id, text)["turn_index"] for text in calls[1:]] == [1, 2]
    assert not chat.pending_queue


def test_park_pending_for_retry_publishes_the_parked_queue(tmp_path: Path) -> None:
    """A retry park publishes the parked entries and `to_dict` copies them.

    Publishing `stream.pending` after the drain would send an empty
    `queue_state` and wipe the chips. A stream that has already finished
    cannot deliver the event, so that case stays on the chat record only.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-retry-park", workspace="work")
    chat = pcm.create_chat(project.project_id, title="retry-park")

    stream = ChatStream("prompt")
    stream.enqueue("and then summarise it", ["shot.png"], entry_id="q-1")
    pcm._park_pending_for_retry(chat.chat_id, stream)

    states = [e for e in stream.buffered_events() if e.get("type") == "queue_state"]
    assert states == [
        {
            "type": "queue_state",
            "queue": [
                {
                    "id": "q-1",
                    "text": "and then summarise it",
                    "images": ["shot.png"],
                    "waiting": True,
                },
            ],
        }
    ]
    public = pcm._chats[chat.chat_id].to_dict()["pending_queue"]
    assert public == [
        {k: v for k, v in e.items() if k != "waiting"}
        for e in states[0]["queue"]
    ]
    assert public is not pcm._chats[chat.chat_id].pending_queue
    assert public[0] is not pcm._chats[chat.chat_id].pending_queue[0]

    # Nothing queued: do not publish an empty queue.
    quiet = ChatStream("prompt")
    pcm._park_pending_for_retry(chat.chat_id, quiet)
    assert not any(e.get("type") == "queue_state" for e in quiet.buffered_events())

    # Already finished: the list is stored, but the sentinel has gone out.
    done = ChatStream("prompt")
    done.enqueue("too late", [], entry_id="q-late")
    done.finish()
    pcm._park_pending_for_retry(chat.chat_id, done)
    # Parking appends to what already waits.
    assert pcm._chats[chat.chat_id].pending_queue == [
        {"id": "q-1", "text": "and then summarise it", "images": ["shot.png"], "evidence_excluded": False},
        {"id": "q-late", "text": "too late", "images": [], "evidence_excluded": False},
    ]
    assert not any(e.get("type") == "queue_state" for e in done.buffered_events())


# ── Steer delivery (#1392 A2) ────────────────────────────────────────────


class _SteerProvider:
    """Stands in for a ProviderService: records steer requests."""

    #: Stands in for the chat's ProviderService; no live implementation behind it.
    provider = None

    def __init__(self, *, delivery_id: str | None = "d1", on_stop=None) -> None:
        self.delivery_id = delivery_id
        self.requests: list = []
        self._on_stop = on_stop

    async def steer_turn(self, request):
        self.requests.append(request)
        return self.delivery_id

    def active_handle(self):
        on_stop = self._on_stop
        if on_stop is None:
            return None

        class _Handle:
            async def stop(self) -> None:
                on_stop()

        return _Handle()

    async def stop_active(self) -> bool:
        return True

    async def disconnect(self) -> None:
        return None


def _result(chat) -> ResultEvent:
    return ResultEvent(
        type="result",
        result="answer",
        session_id="sess-steer",
        is_error=False,
        effective_model=chat.model,
        usage={},
        quota={},
        cost_usd=0.0,
    )


async def _start_blocked_turn(tmp_path: Path, provider: _SteerProvider, *, events=()):
    """Run a first turn that blocks until released; returns the moving parts."""
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-steer", workspace="work")
    chat = pcm.create_chat(project.project_id, title="steer-test")
    pcm._providers[chat.chat_id] = provider  # type: ignore[assignment]
    release = asyncio.Event()
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        if len(turn_calls) == 1:
            await release.wait()
            for event in events:
                yield event
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    captured: list[dict] = []

    async def consume(stream) -> None:
        async for ev in stream.subscribe():
            captured.append(ev)

    stream = pcm.start_stream(chat.chat_id, "initial")
    consumer = asyncio.create_task(consume(stream))
    # The echo can precede provider dispatch. Stop and queue operations here
    # exercise a turn already blocked inside fake_stream_chat.
    await _wait_for(lambda: bool(turn_calls) and any(e.get("type") == "user_echo" for e in captured))
    return pcm, chat, stream, release, turn_calls, captured, consumer


def _queue_states(captured: list[dict]) -> list[list[dict]]:
    return [e["queue"] for e in captured if e.get("type") == "queue_state"]


async def test_mid_turn_message_queues_and_runs_after_the_result(tmp_path: Path) -> None:
    """A message sent while a turn runs queues, then starts the next turn."""
    provider = _SteerProvider()
    pcm, chat, _stream, release, turn_calls, captured, consumer = (
        await _start_blocked_turn(tmp_path, provider)
    )
    assert pcm.queue_message(chat.chat_id, "after", entry_id="q-after") is True
    await asyncio.sleep(0)
    assert turn_calls == ["initial"]
    await _wait_for(lambda: any(event.get("type") == "queued" for event in captured))
    queued = [event for event in captured if event.get("type") == "queued"]
    assert queued[-1]["text"] == "after"
    assert "delivery" not in queued[-1]
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)
    assert turn_calls == ["initial", "after"]




def test_public_queue_shape_is_id_text_images_waiting() -> None:
    stream = ChatStream("chat-1")
    stream.waiting = lambda: [{
        "id": "w", "text": "held", "images": ["a.png"], "delivery": "steer", "steer_id": "x",
    }]
    stream.enqueue("live", ["b.png"], entry_id="l")
    queue = stream.pending_public()
    assert queue == [
        {"id": "w", "text": "held", "images": ["a.png"], "waiting": True},
        {"id": "l", "text": "live", "images": ["b.png"], "waiting": False},
    ]
    assert all(set(entry) == {"id", "text", "images", "waiting"} for entry in queue)


def test_queue_state_marks_waiting_entries_and_live_entries() -> None:
    """The server says which chips are parked; the client does not infer it."""
    stream = ChatStream("chat-1")
    stream.waiting = lambda: [{"id": "w", "text": "held"}]
    stream.enqueue("live", entry_id="l")
    queue = stream.pending_public()
    assert [(e["id"], e["waiting"]) for e in queue] == [("w", True), ("l", False)]
    stream.publish_pending()
    last = [e for e in stream.buffered_events() if e["type"] == "queue_state"][-1]
    assert [(e["id"], e["waiting"]) for e in last["queue"]] == [("w", True), ("l", False)]


def test_a_parked_queue_state_marks_every_entry_waiting() -> None:
    stream = ChatStream("chat-1")
    stream.publish_queue_state([{"id": "p1", "text": "t"}, {"id": "p2", "text": "u"}])
    last = [e for e in stream.buffered_events() if e["type"] == "queue_state"][-1]
    assert [e["waiting"] for e in last["queue"]] == [True, True]



async def test_send_now_overflow_stays_waiting_and_keeps_accepted_ids_deduped(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("send-now-overflow", workspace="work")
    chat = pcm.create_chat(project.project_id, title="send-now-overflow")
    ids = [f"s-{index}" for index in range(MAX_SEND_IDS_PER_TURN + 3)]
    entry_ids = [f"q-{index}" for index in range(len(ids))]
    chat.pending_queue = [
        {"id": entry_ids[index], "text": f"message {index}", "images": [], "send_id": send_id}
        for index, send_id in enumerate(ids)
    ]
    turn_calls: list[str] = []
    release = asyncio.Event()

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        await release.wait()
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    assert await pcm.send_queued_now(chat.chat_id, entry_ids) is True
    await _wait_for(lambda: bool(turn_calls))
    assert turn_calls[0] == "\n\n".join(
        f"message {index}" for index in range(MAX_SEND_IDS_PER_TURN)
    )
    waiting = pcm.get_chat(chat.chat_id).pending_queue
    assert [entry["id"] for entry in waiting] == entry_ids[MAX_SEND_IDS_PER_TURN:]
    owned = chat.user_turn_send_ids[str(chat.user_turn_count - 1)]
    assert isinstance(owned, list)
    assert len(owned) == MAX_SEND_IDS_PER_TURN
    for send_id in ids[:MAX_SEND_IDS_PER_TURN]:
        assert pcm.find_turn_by_send_id(chat.chat_id, send_id) is not None
    for send_id in ids[MAX_SEND_IDS_PER_TURN:]:
        assert pcm.has_pending_send(chat.chat_id, send_id) is True
        assert pcm.find_turn_by_send_id(chat.chat_id, send_id) is None
    release.set()
    await _wait_for(lambda: pcm.get_active_stream(chat.chat_id) is None)
    assert turn_calls[1:] == ["message 100", "message 101", "message 102"]










# ── Steer delivery, review round 1 (#1392 A2) ────────────────────────────








async def test_send_now_starts_a_turn_from_waiting_entries(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-send-now", workspace="work")
    chat = pcm.create_chat(project.project_id, title="send-now")
    one = _write_media(tmp_path, "one.png")
    turn_calls: list[tuple[str, list[str]]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append((prompt, [i.original_filename for i in images or []]))
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    chat.pending_queue = [
        {"id": "p1", "text": "first", "images": ["one.png"], "send_id": "s-one"},
        {"id": "p2", "text": "second", "images": [], "send_id": "s-two"},
        {"id": "p3", "text": "stays", "images": []},
    ]
    del one

    assert await pcm.send_queued_now(chat.chat_id, ["p2", "p1"]) is True
    stream = pcm.get_active_stream(chat.chat_id)
    assert stream is not None
    # List order, not the order the ids were named.
    await _wait_for(lambda: bool(turn_calls))
    assert turn_calls[0][0] == "first\n\nsecond"
    assert turn_calls[0][1] == ["one.png"]
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-one")["turn_index"] == 0
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-two")["turn_index"] == 0
    # The unsent entry is not merged into the new turn; it follows it.
    await _wait_for(lambda: stream.done)
    assert [c[0] for c in turn_calls] == ["first\n\nsecond", "stays"]
    assert pcm.get_chat(chat.chat_id).pending_queue == []
    states = [e["queue"] for e in stream.buffered_events() if e.get("type") == "queue_state"]
    assert states
    assert [e["id"] for e in states[0]] == ["p3"]


async def test_failed_send_now_keeps_entries_and_does_not_record_delivery(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("failed-send-now", workspace="work")
    chat = pcm.create_chat(project.project_id, title="failed-send-now")
    chat.record_send_ids(0, ["s-preexisting", "s-extra"])
    chat.pending_queue = [{
        "id": "p1", "text": "first", "images": [], "send_id": "s-first",
    }]

    def fail_to_start(*_args, **_kwargs):
        raise RuntimeError("could not start")

    pcm.start_stream = fail_to_start  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="could not start"):
        await pcm.send_queued_now(chat.chat_id, ["p1"])

    assert chat.pending_queue[0]["send_id"] == "s-first"
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-first") is None
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-preexisting") is not None
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-extra") is not None


async def test_send_now_registry_failure_keeps_waiting_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("save failure", workspace="work").project_id)
    chat.pending_queue = [
        {"id": "a", "text": "first", "images": [], "send_id": "s-first"},
        {"id": "b", "text": "second", "images": [], "send_id": "s-second"},
    ]

    def fail_save(**kwargs):
        raise OSError("registry unavailable")

    monkeypatch.setattr(pcm, "_save_checked", fail_save)
    with pytest.raises(OSError, match="registry unavailable"):
        await pcm.send_queued_now(chat.chat_id, ["a", "b"])

    assert [entry["id"] for entry in chat.pending_queue] == ["a", "b"]
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-first") is None
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-second") is None
    assert pcm.get_active_stream(chat.chat_id) is None


async def test_send_now_owns_ids_during_stream_start_for_replayed_send(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("send-now-overlap", workspace="work")
    chat = pcm.create_chat(project.project_id, title="send-now-overlap")
    chat.pending_queue = [{
        "id": "p1", "text": "first", "images": [], "send_id": "s-first",
    }]
    original_start_stream = pcm.start_stream
    duplicate_suppressed_during_start: list[bool] = []

    def replay_while_starting(*args, **kwargs):
        # This is the synchronous overlap window in which another handler can
        # process a recovery replay before start_stream returns.
        owned_turn = pcm.find_turn_by_send_id(chat.chat_id, "s-first")
        duplicate_suppressed_during_start.append(
            owned_turn is not None or pcm.has_pending_send(chat.chat_id, "s-first")
        )
        return original_start_stream(*args, **kwargs)

    pcm.start_stream = replay_while_starting  # type: ignore[method-assign]
    assert await pcm.send_queued_now(chat.chat_id, ["p1"]) is True

    assert duplicate_suppressed_during_start == [True]


async def test_failed_send_now_prunes_history_after_concurrent_owner(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("failed-send-now-full-history", workspace="work")
    chat = pcm.create_chat(project.project_id, title="failed-send-now-full-history")
    chat.user_turn_count = SEND_ID_HISTORY_TURNS
    chat.user_turn_send_ids = {
        str(index): f"s-{index}" for index in range(SEND_ID_HISTORY_TURNS)
    }
    chat.pending_queue = [{
        "id": "p1", "text": "new", "images": [], "send_id": "s-new",
    }]

    def fail_to_start(*_args, **_kwargs):
        # Simulate another owner being recorded for this same turn while the
        # reserved send is entering the start path.
        chat.record_send_ids(SEND_ID_HISTORY_TURNS, ["s-preexisting"])
        raise RuntimeError("could not start")

    pcm.start_stream = fail_to_start  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="could not start"):
        await pcm.send_queued_now(chat.chat_id, ["p1"])

    assert len(chat.user_turn_send_ids) == SEND_ID_HISTORY_TURNS
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-0") is None
    assert pcm.find_turn_by_send_id(
        chat.chat_id, f"s-{SEND_ID_HISTORY_TURNS - 1}"
    ) is not None
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-preexisting") is not None
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-new") is None


async def test_failed_send_now_without_concurrent_owner_restores_exact_history(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("failed-send-now-exact-history", workspace="work")
    chat = pcm.create_chat(project.project_id, title="failed-send-now-exact-history")
    chat.user_turn_count = SEND_ID_HISTORY_TURNS
    original_history = {
        str(index): f"s-{index}" for index in range(SEND_ID_HISTORY_TURNS)
    }
    chat.user_turn_send_ids = dict(original_history)
    chat.pending_queue = [{
        "id": "p1", "text": "new", "images": [], "send_id": "s-new",
    }]

    def fail_to_start(*_args, **_kwargs):
        raise RuntimeError("could not start")

    pcm.start_stream = fail_to_start  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="could not start"):
        await pcm.send_queued_now(chat.chat_id, ["p1"])

    assert chat.user_turn_send_ids == original_history
    assert chat.pending_queue[0]["send_id"] == "s-new"
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-new") is None



async def test_a_plain_stop_parks_the_whole_queue(tmp_path: Path) -> None:
    release_holder: dict[str, asyncio.Event] = {}
    provider = _SteerProvider(on_stop=lambda: release_holder["e"].set())
    pcm, chat, stream, release, turn_calls, captured, consumer = (
        await _start_blocked_turn(tmp_path, provider)
    )
    release_holder["e"] = release
    pcm.queue_message(chat.chat_id, "queued", entry_id="q-a")
    pcm.queue_message(chat.chat_id, "also queued", entry_id="q-b")

    await pcm.stop_chat(chat.chat_id)
    await asyncio.wait_for(consumer, timeout=5.0)

    assert turn_calls == ["initial"]  # nothing was sent automatically
    parked = pcm.get_chat(chat.chat_id).pending_queue
    assert [e["id"] for e in parked] == ["q-a", "q-b"]
    assert [e["text"] for e in parked] == ["queued", "also queued"]
    last_state = _queue_states(captured)[-1]
    assert [e["id"] for e in last_state] == ["q-a", "q-b"]
    assert [e.get("type") for e in captured if e.get("type") == "steer_fallback"] == []

async def test_stop_and_send_runs_the_selected_message_before_the_rest(tmp_path: Path) -> None:
    release_holder: dict[str, asyncio.Event] = {}
    provider = _SteerProvider(on_stop=lambda: release_holder["event"].set())
    pcm, chat, stream, release, turn_calls, _, consumer = await _start_blocked_turn(tmp_path, provider)
    release_holder["event"] = release
    pcm.queue_message(chat.chat_id, "leave this waiting", entry_id="q-first")
    pcm.queue_message(chat.chat_id, "send this one", entry_id="q-second", send_id="chosen-send")

    assert not await pcm.stop_and_send_queued(chat.chat_id, "missing")
    assert not stream.user_stopped
    assert await pcm.stop_and_send_queued(chat.chat_id, "q-second")
    await asyncio.wait_for(consumer, timeout=5.0)
    await _wait_for(lambda: pcm.get_active_stream(chat.chat_id) is None)

    assert turn_calls == ["initial", "send this one", "leave this waiting"]
    assert chat.pending_queue == []
    assert pcm.find_turn_by_send_id(chat.chat_id, "chosen-send") is not None
    assert not await pcm.stop_and_send_queued(chat.chat_id, "q-second")






# ── Waiting entries follow the next reply ────────────────────────────────


async def test_waiting_entries_run_one_by_one_after_the_next_reply(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-waiting-stays", workspace="work")
    chat = pcm.create_chat(project.project_id, title="waiting-stays")
    turn_calls: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        turn_calls.append(prompt)
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    chat.pending_queue = [
        {"id": "w1", "text": "one", "images": []}, {"id": "w2", "text": "two", "images": []},
    ]
    saved_during: list[list[str]] = []
    original = fake_stream_chat

    async def record_saved(chat_id, prompt, images=None, **kwargs):
        rows = json.loads(pcm._path.read_text(encoding="utf-8"))["chats"]
        saved_during.append([e["id"] for e in rows[chat_id]["pending_queue"]])
        async for event in original(chat_id, prompt, images, **kwargs):
            yield event

    pcm.stream_chat = record_saved  # type: ignore[assignment]
    stream = pcm.start_stream(chat.chat_id, "new message")
    assert pcm.queue_message(chat.chat_id, "live", entry_id="q-live")
    await _wait_for(lambda: stream.done)

    assert turn_calls == ["new message", "one", "two", "live"]
    # Each entry stays on disk until its own turn starts, so a crash keeps it.
    assert saved_during == [["w1", "w2"], ["w2"], [], []]
    assert pcm.get_chat(chat.chat_id).pending_queue == []


async def test_a_stop_holds_the_queue_until_the_persons_next_turn(tmp_path: Path) -> None:
    release_holder: dict[str, asyncio.Event] = {}
    provider = _SteerProvider(on_stop=lambda: release_holder["e"].set())
    pcm, chat, _stream, release, calls, _captured, consumer = await _start_blocked_turn(tmp_path, provider)
    release_holder["e"] = release
    pcm.queue_message(chat.chat_id, "queued", entry_id="q-a")
    await pcm.stop_chat(chat.chat_id)
    await asyncio.wait_for(consumer, timeout=5.0)
    assert calls == ["initial"]
    assert chat.to_dict()["pending_queue"][0]["held"] is True
    assert _make_manager(tmp_path).get_chat(chat.chat_id).queue_held is True

    # The engine's own turn does not lift the hold.
    automated = pcm.start_stream(chat.chat_id, "loop run", origin="loop", unattended=True)
    await _wait_for(lambda: automated.done)
    assert calls == ["initial", "loop run"]
    assert [e["id"] for e in chat.pending_queue] == ["q-a"]

    typed = pcm.start_stream(chat.chat_id, "typed")
    await _wait_for(lambda: typed.done)
    assert calls == ["initial", "loop run", "typed", "queued"]
    assert chat.pending_queue == [] and chat.queue_held is False


async def test_a_message_during_an_automated_turn_lifts_a_stops_hold(tmp_path: Path) -> None:
    pcm, chat, _stream, release, calls, captured, consumer = await _start_blocked_turn(tmp_path, _SteerProvider())
    chat.pending_queue = [{"id": "w1", "text": "stopped", "images": []}]
    chat.queue_held = True
    assert pcm.queue_message(chat.chat_id, "agent", origin="agent_send", hops=1)
    assert chat.queue_held is True
    assert pcm.queue_message(chat.chat_id, "typed")
    assert chat.queue_held is False
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)
    assert calls == ["initial", "stopped", "agent", "typed"]
    assert all("held" not in entry for entry in _queue_states(captured)[-1])


async def test_a_failed_turn_keeps_the_queue_until_the_retry_succeeds(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("queue-after-error", workspace="work").project_id)
    calls: list[str] = []

    async def run(chat_id, prompt, images=None, **_kwargs):
        calls.append(prompt)
        if len(calls) == 1:
            pcm.queue_message(chat_id, "queued", entry_id="q-a")
            raise RuntimeError("provider failed")
        yield _result(chat)

    pcm.stream_chat = run  # type: ignore[assignment]
    failed = pcm.start_stream(chat.chat_id, "initial")
    await _wait_for(lambda: failed.done)
    assert calls == ["initial"]
    assert [e["id"] for e in chat.pending_queue] == ["q-a"]
    assert "held" not in chat.to_dict()["pending_queue"][0]

    retry = pcm.start_stream(chat.chat_id, "initial", is_retry=True, origin="retry")
    await _wait_for(lambda: retry.done)
    assert calls == ["initial", "initial", "queued"]
    assert chat.pending_queue == []


async def test_an_agent_entry_above_its_senders_mode_never_runs_on_its_own(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("ceiling", workspace="work").project_id)
    chat.mode = "bypass"
    calls: list[str] = []

    async def run(chat_id, prompt, images=None, **_kwargs):
        calls.append(prompt)
        yield _result(chat)

    pcm.stream_chat = run  # type: ignore[assignment]
    chat.pending_queue = [
        {"id": "agent", "text": "agent work", "images": [], "origin": "agent_send", "mode_ceiling": "normal"},
        {"id": "mine", "text": "my message", "images": []},
    ]
    stream = pcm.start_stream(chat.chat_id, "typed")
    await _wait_for(lambda: stream.done)
    assert calls == ["typed", "my message"]
    assert [e.get("held") for e in chat.to_dict()["pending_queue"]] == [True]


async def test_live_queue_state_keeps_waiting_chips_and_edits_reach_them(
    tmp_path: Path,
) -> None:
    provider = _SteerProvider()
    pcm, chat, stream, release, _calls, captured, consumer = await _start_blocked_turn(
        tmp_path, provider
    )
    pcm.get_chat(chat.chat_id).pending_queue = [
        {"id": "w1", "text": "waiting", "images": []},
        {"id": "w2", "text": "also waiting", "images": []},
    ]
    pcm.queue_message(chat.chat_id, "live", entry_id="q-live")
    assert pcm.edit_queue(chat.chat_id, "w1", "waiting edited")
    await _wait_for(lambda: bool(_queue_states(captured)) and len(_queue_states(captured)[-1]) == 3)
    assert [e["id"] for e in _queue_states(captured)[-1]] == ["w1", "w2", "q-live"]
    assert pcm.reorder_queue(chat.chat_id, "w2", "w1")
    assert pcm.remove_queue(chat.chat_id, "w1")
    waiting = pcm.get_chat(chat.chat_id).pending_queue
    assert [e["id"] for e in waiting] == ["w2"]
    assert pcm.edit_queue(chat.chat_id, "q-live", "live edited")
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)


async def test_parking_appends_to_the_waiting_queue(tmp_path: Path) -> None:
    provider = _SteerProvider()
    release_holder: dict[str, asyncio.Event] = {}
    provider = _SteerProvider(on_stop=lambda: release_holder["e"].set())
    pcm, chat, stream, release, _calls, captured, consumer = await _start_blocked_turn(
        tmp_path, provider
    )
    release_holder["e"] = release
    pcm.get_chat(chat.chat_id).pending_queue = [{"id": "w1", "text": "old", "images": []}]
    pcm.queue_message(chat.chat_id, "new", entry_id="q-new")
    await pcm.stop_chat(chat.chat_id)
    await asyncio.wait_for(consumer, timeout=5.0)
    assert [e["id"] for e in pcm.get_chat(chat.chat_id).pending_queue] == ["w1", "q-new"]


# ── Review round 2 fixes (#1392 A2, round 3) ─────────────────────────────


async def test_send_now_during_a_turn_moves_waiting_entries_into_the_live_queue(
    tmp_path: Path,
) -> None:
    provider = _SteerProvider()
    pcm, chat, stream, release, turn_calls, _captured, consumer = (
        await _start_blocked_turn(tmp_path, provider)
    )
    waiting = pcm.get_chat(chat.chat_id)
    waiting.pending_queue = [
        {"id": "w1", "text": "wait one", "images": []},
        {"id": "w2", "text": "wait two", "images": []},
    ]
    pcm.queue_message(chat.chat_id, "later live", entry_id="q-live")
    assert turn_calls == ["initial"]
    assert await pcm.send_queued_now(chat.chat_id, ["w2", "w1"]) is True
    assert waiting.pending_queue == []
    assert [e["id"] for e in stream.pending] == ["w1", "w2", "q-live"]
    assert turn_calls == ["initial"]
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)
    assert turn_calls == ["initial", "wait one", "wait two", "later live"]


async def test_failed_save_does_not_adopt_waiting_entries_into_the_live_queue(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    pcm, chat, stream, release, calls, _captured, consumer = await _start_blocked_turn(
        tmp_path, _SteerProvider(),
    )
    chat.pending_queue = [{"id": "waiting", "text": "hold this", "images": []}]

    def fail_save(**kwargs):
        raise OSError("registry unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(pcm, "_save", fail_save)
        with pytest.raises(OSError, match="registry unavailable"):
            await pcm.send_queued_now(chat.chat_id, ["waiting"])
    assert stream.pending == []
    assert [entry["id"] for entry in chat.pending_queue] == ["waiting"]
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)
    assert calls == ["initial", "hold this"]



async def test_blank_skip_queue_state_keeps_waiting_chips(tmp_path: Path) -> None:
    provider = _SteerProvider()
    pcm, chat, stream, release, _calls, captured, consumer = await _start_blocked_turn(
        tmp_path, provider
    )
    pcm.get_chat(chat.chat_id).pending_queue = [{"id": "w1", "text": "wait", "images": []}]
    chat.queue_held = True
    stream.enqueue("", [], entry_id="q-blank")
    stream.enqueue("real", [], entry_id="q-real")
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)
    blank_state = [
        q for q in _queue_states(captured) if "q-real" in [e["id"] for e in q]
    ]
    assert blank_state
    assert [e["id"] for e in blank_state[0]] == ["w1", "q-real"]


async def test_compaction_stream_shows_the_waiting_queue(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-compact-waiting", workspace="work")
    chat = pcm.create_chat(project.project_id, title="compact-waiting")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield _result(chat)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    chat.pending_queue = [{"id": "w1", "text": "wait", "images": []}]
    stream = pcm.start_stream(chat.chat_id, "/compact", compact=True)
    assert stream.waiting is not None
    assert [e["id"] for e in stream.waiting()] == ["w1"]
    await _wait_for(lambda: stream.done)
    assert chat.pending_queue == []


async def test_send_now_with_nothing_resolvable_leaves_entries_waiting(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("2026-q4-send-nothing", workspace="work")
    chat = pcm.create_chat(project.project_id, title="send-nothing")
    chat.pending_queue = [
        {"id": "p1", "text": "   ", "images": ["gone.png"]},
        {"id": "p2", "text": "", "images": []},
    ]
    with pytest.raises(ValueError, match="attached image is unavailable"):
        await pcm.send_queued_now(chat.chat_id, ["p1", "p2"])
    assert pcm.get_active_stream(chat.chat_id) is None
    assert [e["id"] for e in chat.pending_queue] == ["p1", "p2"]


async def test_send_all_with_a_missing_image_keeps_both_messages_waiting(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("missing attachment", workspace="work").project_id)
    chat.pending_queue = [
        {"id": "p1", "text": "look at this", "images": ["gone.png"]},
        {"id": "p2", "text": "another message", "images": []},
    ]
    with pytest.raises(ValueError, match="attached image is unavailable"):
        await pcm.send_queued_now(chat.chat_id, ["p1", "p2"])
    assert pcm.get_active_stream(chat.chat_id) is None
    assert [e["id"] for e in chat.pending_queue] == ["p1", "p2"]


async def test_parked_queue_state_has_the_live_entry_shape(tmp_path: Path) -> None:
    stream = ChatStream("prompt")
    stream.publish_queue_state([{"id": "p1", "text": "t", "images": ["a.png"]}])
    assert [e for e in stream.buffered_events() if e["type"] == "queue_state"] == [
        {
            "type": "queue_state",
            "queue": [
                {
                    "id": "p1",
                    "text": "t",
                    "images": ["a.png"],
                    "waiting": True,
                }
            ],
        }
    ]



# ── A prompt the provider cancelled before it ran (#1406) ────────────────


async def test_cancelled_prompt_waits_in_the_queue_instead_of_being_lost(
    tmp_path: Path,
) -> None:
    from ciao.models import PromptCancelledEvent

    provider = _SteerProvider()
    pcm, chat, stream, release, turn_calls, captured, consumer = (
        await _start_blocked_turn(
            tmp_path, provider, events=(PromptCancelledEvent(type="prompt_cancelled"),)
        )
    )
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    # The stopped prompt is a waiting entry now, not a new turn.
    assert turn_calls == ["initial"]
    waiting = pcm.get_chat(chat.chat_id).pending_queue
    assert [(e["text"], e["images"]) for e in waiting] == [("initial", [])]
    assert waiting[0]["id"]
    assert [e["text"] for e in _queue_states(captured)[-1]] == ["initial"]
    # The provider event itself is host bookkeeping; the client gets the
    # stream's own prompt_cancelled message instead.
    assert [e["type"] for e in captured if e.get("type") == "prompt_cancelled"] == [
        "prompt_cancelled"
    ]


async def test_cancelled_prompt_rolls_back_the_turn_bookkeeping(tmp_path: Path) -> None:
    from ciao.models import PromptCancelledEvent

    provider = _SteerProvider()
    pcm, chat, stream, release, turn_calls, captured, consumer = (
        await _start_blocked_turn(
            tmp_path, provider, events=(PromptCancelledEvent(type="prompt_cancelled"),)
        )
    )
    meta = pcm.get_chat(chat.chat_id)
    assert meta.user_turn_count == 1
    meta.user_turn_images["0"] = ["shot.png"]
    meta.user_turn_unattended["0"] = True
    meta.user_turn_steered["0"] = True
    meta.context_digest = "capsule-digest"
    meta.context_session_id = "sess-steer"
    assert "0" in meta.user_turn_timings
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    assert meta.user_turn_count == 0
    for key_map in (
        meta.user_turn_timings,
        meta.user_turn_images,
        meta.user_turn_unattended,
        meta.user_turn_steered,
    ):
        assert "0" not in key_map
    assert (chat.chat_id, 0) not in pcm._streaming._turn_perf_started
    # The capsule was not delivered, so the resend must carry it again.
    assert meta.context_digest == ""
    types = [e.get("type") for e in captured]
    assert types.index("prompt_cancelled") > types.index("user_echo")
    cancelled = [e for e in captured if e.get("type") == "prompt_cancelled"]
    assert cancelled == [{"type": "prompt_cancelled", "turn_index": 0}]


async def test_resend_after_a_cancelled_prompt_reuses_the_turn_index(
    tmp_path: Path,
) -> None:
    from ciao.models import PromptCancelledEvent

    provider = _SteerProvider()
    pcm, chat, stream, release, turn_calls, captured, consumer = (
        await _start_blocked_turn(
            tmp_path, provider, events=(PromptCancelledEvent(type="prompt_cancelled"),)
        )
    )
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)

    again: list[dict] = []
    second = pcm.start_stream(chat.chat_id, "again")

    async def consume() -> None:
        async for ev in second.subscribe():
            again.append(ev)

    await asyncio.wait_for(consume(), timeout=5.0)
    echoes = [e for e in again if e.get("type") == "user_echo"]
    assert echoes[0]["turn_index"] == 0
    # The cancelled prompt waited for this turn, then ran after it.
    assert [e["text"] for e in echoes] == ["again", "initial"]
    assert pcm.get_chat(chat.chat_id).user_turn_count == 2


async def test_cancelled_combined_send_now_keeps_all_ids_parked(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("cancelled-combined", workspace="work")
    chat = pcm.create_chat(project.project_id, title="cancelled-combined")
    pcm._streaming.start_drive = lambda **_kwargs: None
    stream = pcm.start_stream(chat.chat_id, "combined", send_id="s-one")
    chat.record_send_ids(0, ["s-two"])

    pcm.on_prompt_cancelled(chat.chat_id, stream, "combined", None, 0)

    assert chat.pending_queue[0]["send_ids"] == ["s-one", "s-two"]
    assert pcm.has_pending_send(chat.chat_id, "s-one") is True
    assert pcm.has_pending_send(chat.chat_id, "s-two") is True


async def test_cancelled_combined_ids_survive_reload_and_adoption(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("cancel-reload-steer", workspace="work")
    chat = pcm.create_chat(project.project_id, title="cancel-reload-steer")
    pcm._streaming.start_drive = lambda **_kwargs: None
    cancelled_stream = pcm.start_stream(
        chat.chat_id, "combined prompt", send_id="s-cancelled"
    )
    chat.record_send_ids(0, ["s-companion"])
    pcm.on_prompt_cancelled(
        chat.chat_id, cancelled_stream, "combined prompt", None, 0
    )

    config = pcm._config
    reloaded = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, config.workspace_root, config.media_root),
        transcript_store=TranscriptStore(
            Path(config.state_path).parent,
            Path(config.state_path).parent / "transcripts",
        ),
        path=pcm._path,
    )
    reloaded_chat = reloaded.get_chat(chat.chat_id)
    assert reloaded_chat is not None
    parked = reloaded_chat.pending_queue[0]
    assert parked["send_ids"] == ["s-cancelled", "s-companion"]

    provider = _SteerProvider()
    reloaded._providers[chat.chat_id] = provider  # type: ignore[assignment]
    release = asyncio.Event()

    async def fake_stream_chat(_chat_id, _prompt, **_kwargs):
        await release.wait()
        yield _result(reloaded_chat)

    reloaded.stream_chat = fake_stream_chat  # type: ignore[assignment]
    stream = reloaded.start_stream(chat.chat_id, "running turn")
    captured: list[dict] = []

    async def consume() -> None:
        async for event in stream.subscribe():
            captured.append(event)

    consumer = asyncio.create_task(consume())
    await _wait_for(lambda: any(e.get("type") == "user_echo" for e in captured))
    assert await reloaded.send_queued_now(chat.chat_id, [parked["id"]])
    assert stream.pending[0]["send_ids"] == ["s-cancelled", "s-companion"]
    assert reloaded.find_turn_by_send_id(chat.chat_id, "s-cancelled") is None

    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)


async def test_cancelled_prompt_skips_the_rollback_when_a_later_turn_exists(
    tmp_path: Path,
) -> None:
    provider = _SteerProvider()
    pcm, chat, stream, release, _calls, captured, consumer = await _start_blocked_turn(
        tmp_path, provider
    )
    meta = pcm.get_chat(chat.chat_id)
    meta.user_turn_count = 3  # a steer was delivered after the cancelled turn
    pcm.on_prompt_cancelled(chat.chat_id, stream, "initial", None, 0)
    assert meta.user_turn_count == 3
    assert [e["text"] for e in meta.pending_queue] == ["initial"]
    assert [
        e for e in stream.buffered_events() if e.get("type") == "prompt_cancelled"
    ] == [{"type": "prompt_cancelled", "turn_index": 0}]
    release.set()
    await asyncio.wait_for(consumer, timeout=5.0)


def _background_shell_running(pcm: ProjectChatManager, chat) -> SimpleNamespace:
    """A provider whose background shell still runs while no turn does."""
    service = SimpleNamespace(
        native_followups_unsettled=False, background_work_outstanding=True, can_drain=False,
        running_shells=1, running_agents=0,
    )
    pcm._providers[chat.chat_id] = service
    return service


async def test_a_message_while_background_work_runs_starts_a_turn_now(tmp_path: Path) -> None:
    from ciao.web.routes_chat import _admit_message

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("bg-shell", workspace="work")
    chat = pcm.create_chat(project.project_id, title="bg shell")
    chat.session_id = "native-session"
    _background_shell_running(pcm, chat)
    entered = asyncio.Event()
    release = asyncio.Event()
    delivered: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        delivered.append(prompt)
        if prompt == "now":
            entered.set()
            await release.wait()
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    # No foreground turn runs: the person's message starts one at once.
    assert _admit_message(pcm, chat.chat_id, {"text": "now"}, "send-now") == {"type": "status", "message": "thinking"}
    await asyncio.wait_for(entered.wait(), 2)
    assert chat.pending_queue == []
    # A message sent while that turn runs queues behind it, as before.
    assert _admit_message(pcm, chat.chat_id, {"text": "after"}, "send-after") is None
    assert [entry["text"] for entry in pcm.get_active_stream(chat.chat_id).pending] == ["after"]
    release.set()
    await _wait_for(lambda: delivered == ["now", "after"] and not pcm._streaming.drive_task(chat.chat_id))
    assert chat.pending_queue == []
    assert pcm.find_turn_by_send_id(chat.chat_id, "send-after")["turn_index"] == 1


async def test_send_now_runs_a_held_message_while_background_work_runs(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("bg-send-now", workspace="work")
    chat = pcm.create_chat(project.project_id, title="bg send now")
    chat.session_id = "native-session"
    _background_shell_running(pcm, chat)
    delivered: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        delivered.append(prompt)
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    # An entry an older engine held for the background shell.
    chat.pending_queue = [{"id": "held", "text": "held message", "images": [], "evidence_excluded": False,
                           "send_id": "held-send", "background_batch": "old-batch"}]
    assert await pcm.send_queued_now(chat.chat_id, ["held"])
    await _wait_for(lambda: delivered == ["held message"] and not pcm._streaming.drive_task(chat.chat_id))
    assert chat.pending_queue == []


@pytest.mark.parametrize("selected_ids, expected", [
    (["second"], "second message"),
    (["second", "first"], "first message\n\nsecond message"),
])
async def test_explicit_queue_send_can_pass_a_blocked_automatic_batch(
    tmp_path: Path, selected_ids: list[str], expected: str,
) -> None:
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("send waiting", workspace="work").project_id)
    chat.session_id = "native-session"
    _background_shell_running(pcm, chat)
    pcm._defer_background_followups(chat, [{
        "id": "blocked", "text": "", "images": ["missing.png"], "evidence_excluded": False,
    }])
    chat.pending_queue += [
        {"id": "first", "text": "first message", "images": []},
        {"id": "second", "text": "second message", "images": []},
    ]
    delivered: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        delivered.append(prompt)
        yield ResultEvent(type="result", result="ok", session_id=chat.session_id)

    pcm.stream_chat = fake_stream_chat
    assert await pcm.send_queued_now(chat.chat_id, selected_ids)
    await _wait_for(lambda: bool(delivered) and not pcm._streaming.drive_task(chat.chat_id))
    # The chosen message goes first, then the rest; the blocked batch stays.
    rest = [text for entry_id, text in (("first", "first message"), ("second", "second message"))
            if entry_id not in selected_ids]
    assert delivered == [expected, *rest]
    assert [entry["id"] for entry in chat.pending_queue] == ["blocked"]


async def test_boot_sends_messages_an_older_engine_held_for_background_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ciao.web import restart_resume

    monkeypatch.setattr(restart_resume, "RESUME_DELAY_SECONDS", 0)
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("bg-boot", workspace="work")
    chat = pcm.create_chat(project.project_id, title="bg boot")
    chat.session_id = "native-session"
    other = pcm.create_chat(project.project_id, title="manual hold")
    manual = {"id": "manual", "text": "parked by Stop", "images": []}
    other.pending_queue = [manual]
    chat.pending_queue = [
        {"id": f"held-{n}", "text": text, "images": [], "evidence_excluded": False,
         "send_id": f"send-{n}", "background_batch": "old-batch"}
        for n, text in enumerate(["one", "two"])
    ]
    delivered: list[tuple[str, str]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        delivered.append((chat_id, prompt))
        yield ResultEvent(type="result", result="ok", session_id="native-session")

    pcm.stream_chat = fake_stream_chat
    assert pcm.release_held_followups() == 1
    await _wait_for(lambda: len(delivered) == 2 and not pcm._streaming.drive_task(chat.chat_id))
    assert delivered == [(chat.chat_id, "one"), (chat.chat_id, "two")]
    assert chat.pending_queue == [] and other.pending_queue == [manual]
    assert [pcm.find_turn_by_send_id(chat.chat_id, f"send-{n}")["turn_index"] for n in range(2)] == [0, 1]


async def test_background_work_carries_the_least_trusted_turn_provenance(tmp_path: Path) -> None:
    # A scheduled, agent-hopped turn starts background work; the person then
    # types a turn while it runs. A tool call landing on the person's grant
    # (from that background work) must not get the person's authority.
    from ciao.control_plane import MAX_CREATES_PER_RUN, AgentPrincipal, CiaoControlPlane

    pcm = _make_manager(tmp_path)
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=SimpleNamespace())
    project = pcm.create_project("bg-provenance", workspace="work")
    chat = pcm.create_chat(project.project_id, title="bg provenance")
    chat.session_id = "native-session"
    service = _background_shell_running(pcm, chat)
    chat.user_turn_count = 1
    chat.user_turn_unattended = {"0": True}
    chat.user_turn_hops = {"0": 2}
    chat.user_turn_origin = {"0": "schedule"}
    pcm._note_turn_start(chat.chat_id, 1)  # the person's turn starts beside that work
    chat.user_turn_count = 2
    principal = AgentPrincipal(token_id="t", chat_id=chat.chat_id, project_id=project.project_id,
                               workspace="work", provider=chat.provider)
    assert pcm.background_turn_floor(chat.chat_id) == 0
    assert plane._unattended_turn(principal) and not plane._person_typed_turn(principal)
    assert plane._agent_turn(principal).hops == 3
    assert plane._automation_hops(principal) == 3
    for _ in range(MAX_CREATES_PER_RUN):
        assert plane.claim_create(principal)
    assert not plane.claim_create(principal)  # the person's turn alone would not be capped

    # Once the background work has ended, the person's turn stands alone.
    service.background_work_outstanding = False
    assert pcm.background_turn_floor(chat.chat_id) is None
    assert not plane._unattended_turn(principal) and plane._person_typed_turn(principal)
    assert plane._agent_turn(principal).hops == 1 and plane._automation_hops(principal) == 0
    assert plane.claim_create(principal)


async def test_a_turn_with_no_background_work_keeps_only_its_own_provenance(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("no-bg", workspace="work")
    chat = pcm.create_chat(project.project_id, title="no bg")
    pcm._background_turn_floor[chat.chat_id] = 0
    pcm._note_turn_start(chat.chat_id, 3)
    assert pcm.background_turn_floor(chat.chat_id) is None


async def test_a_stopped_held_followup_loses_its_background_mark(tmp_path: Path) -> None:
    # Stop drops the batch owner: the restored entry waits for the person and
    # is not sent again by the boot release.
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("stop-mark", workspace="work")
    chat = pcm.create_chat(project.project_id, title="stop mark")
    chat.session_id = "native-session"
    service = SimpleNamespace(native_followups_unsettled=True, background_work_outstanding=False,
                              can_drain=False, stop_active=None)
    pcm._providers[chat.chat_id] = service
    assert pcm.queue_background_followup(chat.chat_id, "held", send_id="held")
    assert chat.pending_queue[0].get("background_batch")
    pcm._stop_counts[chat.chat_id] = 1  # Stop changes the scope
    assert pcm._background_followup_owner(chat) is None
    assert "background_batch" not in chat.pending_queue[0]
    assert "settling" not in chat.to_dict()["pending_queue"][0]
    assert pcm.release_held_followups() == 0


async def test_stop_withdraws_unstarted_background_notice(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("wake-stop", workspace="work")
    chat = pcm.create_chat(project.project_id, title="wake stop")
    pcm._streaming.start_drive = lambda **_kwargs: None
    stream = pcm.start_stream(chat.chat_id, "notice", origin="background_run")
    stream.user_stopped = True
    pcm.on_prompt_cancelled(chat.chat_id, stream, "notice", None, 0)
    assert chat.user_turn_count == 0
    assert not chat.pending_queue


async def test_orphaned_notice_is_recoverable_after_restart(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("wake-restart", workspace="work")
    chat = pcm.create_chat(project.project_id, title="wake restart")
    chat.pending_queue = [{"id": "n", "text": "finished", "origin": "background_run", "background_batch": "old"}]
    pcm._save()
    reloaded = ProjectChatManager(
        pcm._config, state_store=pcm._state, transcript_store=pcm._transcripts, path=pcm._path,
    )
    assert reloaded.release_held_followups() == 0
    assert reloaded.get_chat(chat.chat_id).to_dict()["pending_queue"] == [
        {"id": "n", "text": "finished", "images": []},
    ]


async def test_boot_release_skips_entries_parked_for_another_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ciao.web import restart_resume

    monkeypatch.setattr(restart_resume, "RESUME_DELAY_SECONDS", 0)
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("bg-boot-skip", workspace="work")
    ceiling = pcm.create_chat(project.project_id, title="ceiling")
    ceiling.pending_queue = [{"id": "c", "text": "raised", "images": [], "background_batch": "b",
                              "mode_ceiling": "plan"}]
    engine = pcm.create_chat(project.project_id, title="engine")
    engine.pending_queue = [{"id": "e", "text": "wake", "images": [], "background_batch": "b",
                             "origin": "background_run"}]
    retrying = pcm.create_chat(project.project_id, title="retrying")
    retrying.retry_status = "pending"
    retrying.pending_queue = [{"id": "r", "text": "mine", "images": [], "background_batch": "b"}]
    delivered: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **kwargs):
        delivered.append(prompt)
        yield ResultEvent(type="result", result="ok")

    pcm.stream_chat = fake_stream_chat
    assert pcm.release_held_followups() == 1  # only the retrying chat has a person's held entry
    await asyncio.sleep(0.05)
    assert delivered == [] and [e["id"] for e in retrying.pending_queue] == ["r"]


async def test_a_cancelled_held_followup_is_restored_without_its_background_mark(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("cancel-mark", workspace="work")
    chat = pcm.create_chat(project.project_id, title="cancel mark")
    published: list = []
    stream = SimpleNamespace(
        foreground_origin="", followup_entry={"id": "h", "text": "held", "images": [], "background_batch": "b"},
        followup_scope=None, followup_position=None, user_stopped=True, archive_prompt_parts=(),
        publish_queue_state=published.append,
    )
    pcm.on_prompt_cancelled(chat.chat_id, stream, "held", None, None)
    assert chat.pending_queue == [{"id": "h", "text": "held", "images": []}]
    assert pcm.release_held_followups() == 0
