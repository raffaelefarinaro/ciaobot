"""ws_chat message handling: a dying socket must never drop the turn.

Regression test for the reported "page refreshed and removed my message"
bug. The handler used to write a `thinking` status to the socket BEFORE
starting the stream, so a client that disconnected right after sending its
message frame (WebKit suspension closes the socket in the same instant the
frame arrives) took the early `break` and `start_stream` was never called —
the turn silently vanished and the reconnecting client's history reload
wiped the optimistic bubble.

Also covers the idle keepalive: an open chat with no active stream used to
get no frames at all, so the PWA watchdog closed and reconnected the socket
every ~14 s. `_attach_streams` now sends `ciao.keepalive` on the
STREAM_KEEPALIVE_SECONDS cadence.
"""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.applications import Starlette
from starlette.routing import WebSocketRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from itsdangerous import URLSafeTimedSerializer

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.models import ResultEvent
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import routes_chat
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import SEND_ID_HISTORY_TURNS, ProjectChatManager
from ciao.web.routes_api import chat_prompt
from ciao.web.routes_chat import ws_chat
from tests.session import signed_in
from tests.test_start_stream_enospc_repro import admission_case, storage_fault


def _storage_app(manager):
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


def _send_run(ws, text="", **options):
    run = options.get("send_id", "test-run")
    ws.send_json({
        "threadId": ws.scope["path"].split("/")[-1], "runId": run,
        "messages": [{"id": run, "role": "user", "content": text}],
        "forwardedProps": {"ciao": options},
    })


def _raw_frame(ws):
    async def receive():
        return await asyncio.wait_for(ws._send_rx.receive(), 5)
    frame = ws.portal.call(receive)
    assert frame["type"] == "websocket.send", frame
    event = json.loads(frame.get("text") or frame["bytes"])
    assert event["type"].isupper()
    if event.get("name") == "ciao.permission_state":
        # Every socket opens with this snapshot; tests/test_permission_response.py covers it.
        return _raw_frame(ws)
    return event


def _bounded_frame(ws):
    event = _raw_frame(ws)
    if event["type"] == "CUSTOM":
        assert event["name"].startswith("ciao.")
        return {"type": event["name"][5:], **event["value"]}
    if event["type"] == "RUN_ERROR":
        return {"type": "error", "message": event["message"], **event["ciao"]}
    if event["type"] == "RUN_FINISHED":
        return {"type": "result", **event["result"]}
    return event


def _frames_until(ws, predicate):
    frames = []
    for _ in range(40):
        frame = _bounded_frame(ws)
        frames.append(frame)
        if predicate(frames):
            return frames
    pytest.fail(f"Expected frame not received; types: {[frame['type'] for frame in frames]}")


def _socket_probe(manager, chat, monkeypatch):
    probe = SimpleNamespace(calls=[], entered=asyncio.Event(), release=asyncio.Event())
    async def stream_chat(chat_id, prompt, images=None, **kwargs):
        probe.calls.append(prompt)
        probe.entered.set()
        await probe.release.wait()
        yield ResultEvent(type="result", result="ok", session_id="", is_error=False,
                          effective_model=chat.model, usage={}, quota={})
    monkeypatch.setattr(manager, "stream_chat", stream_chat)
    return probe


def _finish_socket_probe(ws, manager, probe):
    async def finish():
        probe.release.set()
        tasks = [task for _, task in list(manager._streaming._drive_tasks.values())]
        if tasks:
            await asyncio.wait_for(asyncio.gather(*tasks), 5)
    ws.portal.call(finish)


@pytest.mark.parametrize("transport", ["http", "ws"])
@pytest.mark.parametrize("terminal", ["stop", "error"])
def test_send_while_closed_turn_owns_broker_can_retry(admission_case, monkeypatch, transport, terminal):
    manager, chat, _ = admission_case
    entered, finish_turn = asyncio.Event(), asyncio.Event()
    refreshing, finish_refresh = asyncio.Event(), asyncio.Event()
    retry_entered = asyncio.Event()
    calls = []

    async def run(chat_id, prompt, **kwargs):
        calls.append(prompt)
        if prompt == "initial":
            entered.set()
            await finish_turn.wait()
        else:
            retry_entered.set()
        failed = prompt == "initial" and terminal == "error"
        yield ResultEvent(type="result", result="invalid command" if failed else "ok", is_error=failed)

    async def refresh(*args):
        refreshing.set()
        await finish_refresh.wait()

    monkeypatch.setattr(manager, "stream_chat", run)
    monkeypatch.setattr(manager, "refresh_repo_location", refresh)
    manager._providers[chat.chat_id] = SimpleNamespace(active_handle=lambda: None, can_drain=False, provider=None,
                                                       background_work_outstanding=False)
    app = _storage_app(manager)
    app.add_route("/api/chats/{chat_id}/prompt", chat_prompt, methods=["POST"])
    message = {"text": "retry me", "send_id": "same-id"}

    async def reach_teardown():
        stream = manager.start_stream(chat.chat_id, "initial")
        drive = manager._streaming.drive_task(chat.chat_id)
        await asyncio.wait_for(entered.wait(), 2)
        if terminal == "stop":
            asyncio.create_task(manager.stop_chat(chat.chat_id))
            await asyncio.sleep(0)
            assert stream.user_stopped
        finish_turn.set()
        await asyncio.wait_for(refreshing.wait(), 2)
        assert not stream.accepting_queue
        return drive

    with signed_in(TestClient(app)) as client, client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        drive = ws.portal.call(reach_teardown)
        try:
            if transport == "http":
                response = client.post(f"/api/chats/{chat.chat_id}/prompt", json={"prompt": "retry me"})
                assert response.status_code == 409 and response.json()["retryable"] is True
            else:
                _send_run(ws, **message)
                frames = _frames_until(ws, lambda frames: frames[-1].get("retryable")
                                       or frames[-1].get("message") == "thinking")
                assert frames[-1]["type"] == "error" and frames[-1]["send_id"] == "same-id"
            assert not manager.has_pending_send(chat.chat_id, "same-id")
            assert manager.find_turn_by_send_id(chat.chat_id, "same-id") is None
        finally:
            ws.portal.call(finish_refresh.set)
            ws.portal.call(asyncio.wait_for, drive, 2)

        if transport == "http":
            response = client.post(f"/api/chats/{chat.chat_id}/prompt", json={"prompt": "retry me"})
            assert response.status_code == 200
        else:
            _send_run(ws, **message)
            _frames_until(ws, lambda frames: frames[-1].get("message") == "thinking")
            _send_run(ws, **message)
            _frames_until(ws, lambda frames: frames[-1].get("duplicate") is True)
        ws.portal.call(asyncio.wait_for, retry_entered.wait(), 2)
        assert calls == ["initial", "retry me"]


@pytest.mark.parametrize("draft", [False, True])
def test_managed_socket_queues_during_native_settlement(admission_case, monkeypatch, draft):
    manager, chat, _ = admission_case
    chat.session_id = "background-session"
    if draft:
        name = manager._projects[chat.project_id].workspace
        workspace = manager._config.workspaces.setdefault(name, WorkspaceConfig(name, "vault"))
        chat.memory_draft = (workspace.lifetime_id, "capture")
    expected_draft = chat.memory_draft
    service = SimpleNamespace(
        native_followups_unsettled=True, background_work_outstanding=False, can_drain=False,
        provider=None,
    )
    manager._providers[chat.chat_id] = service
    probe = _socket_probe(manager, chat, monkeypatch)
    client = signed_in(TestClient(_storage_app(manager)))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        frame = {"text": "wait for native", "send_id": "queued-send"}
        _send_run(ws, **frame)
        accepted = _bounded_frame(ws)
        assert accepted["type"] == "queued" and accepted["waiting"] is True
        assert accepted["settling"] is True
        assert chat.to_dict()["pending_queue"] == [{
            "id": accepted["id"], "text": frame["text"], "images": [], "settling": True,
        }]
        assert accepted["send_id"] == "queued-send"
        assert not probe.calls and chat.user_turn_count == 0
        assert chat.memory_draft == expected_draft

        _send_run(ws, **frame)
        assert _bounded_frame(ws)["duplicate"] is True
        assert [entry["id"] for entry in chat.pending_queue] == [accepted["id"]]
        ws.send_json({"type": "queue_send_now", "entry_ids": [accepted["id"]]})
        assert _bounded_frame(ws) == {
            "type": "queue_state",
            "queue": [{**chat.to_dict()["pending_queue"][0], "waiting": True}],
        }
        for ids, interrupt in [([accepted["id"], "missing"], False), ([accepted["id"]], True)]:
            ws.send_json({"type": "queue_send_now", "entry_ids": ids, "interrupt": interrupt})
            refusal = _bounded_frame(ws)
            assert refusal["type"] == "queue_send_error" and refusal["entry_ids"] == ids

        async def settle():
            service.native_followups_unsettled = False
            manager._native_followups_settled(chat.chat_id)
            await asyncio.wait_for(probe.entered.wait(), 2)

        ws.portal.call(settle)
        assert manager.get_active_stream(chat.chat_id).include_memory_draft is draft
        assert chat.memory_draft == expected_draft
        frames = _frames_until(ws, lambda frames: frames[-1]["type"] == "user_echo")
        assert frames[-1]["entry_id"] == accepted["id"]
        assert frames[-1]["send_id"] == "queued-send"
        assert probe.calls == ["wait for native"]
        _finish_socket_probe(ws, manager, probe)


def test_storage_failure_reports_error_without_active_turn(admission_case, storage_fault, monkeypatch):
    from ciao.control_plane import CiaoControlPlane

    manager, chat, registry = admission_case
    probe = _socket_probe(manager, chat, monkeypatch)
    fault = storage_fault(manager, registry)
    before = registry.read_bytes()
    client = signed_in(TestClient(_storage_app(manager)))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        _send_run(ws, "synthetic", send_id="storage-send")
        frames = _frames_until(ws, lambda frames: frames[-1]["type"] == "error")
        assert frames[-1]["send_id"] == "storage-send"
        assert not any(frame["type"] == "user_echo" or frame.get("message") == "thinking" for frame in frames)
    assert not probe.calls and manager.get_active_stream(chat.chat_id) is None
    assert CiaoControlPlane._chat_state_fields(SimpleNamespace(pcm=manager), chat)["active_turn"] is False
    assert registry.read_bytes() == before and chat.user_turn_count == 0
    fault.armed = False
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        ws.send_text("{")  # deterministic reply, not a timeout-based silence assertion
        frames = _frames_until(ws, lambda frames: frames[-1]["type"] == "error")
        assert not any(frame["type"] == "user_echo" for frame in frames)
    assert manager.find_turn_by_send_id(chat.chat_id, "storage-send") is None


def test_storage_recovery_accepts_same_send_id(admission_case, storage_fault, monkeypatch):
    manager, chat, registry = admission_case
    probe = _socket_probe(manager, chat, monkeypatch)
    fault = storage_fault(manager, registry)
    client = signed_in(TestClient(_storage_app(manager)))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        message = {"text": "synthetic", "send_id": "storage-send"}
        _send_run(ws, **message)
        _frames_until(ws, lambda frames: frames[-1]["type"] == "error")
        fault.armed = False
        try:
            _send_run(ws, **message)
            frames = _frames_until(ws, lambda frames:
                any(frame.get("message") == "thinking" for frame in frames)
                and any(frame["type"] == "user_echo" for frame in frames))
            assert not any(frame["type"] == "error" for frame in frames)
            async def entered():
                await asyncio.wait_for(probe.entered.wait(), 5)
            ws.portal.call(entered)
            assert probe.calls == ["synthetic"] and chat.user_turn_count == 1
            _finish_socket_probe(ws, manager, probe)
            terminal = _frames_until(ws, lambda frames: frames[-1]["type"] == "result")
            assert not any(frame["type"] == "error" for frame in terminal)
        finally:
            _finish_socket_probe(ws, manager, probe)


def test_postcommit_failure_does_not_report_rejected_send(admission_case, storage_fault, monkeypatch):
    manager, chat, registry = admission_case
    probe = _socket_probe(manager, chat, monkeypatch)
    fault = storage_fault(manager, registry, "audit")
    client = signed_in(TestClient(_storage_app(manager)))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        message = {"text": "synthetic", "send_id": "committed-send"}
        try:
            _send_run(ws, **message)
            frames = _frames_until(ws, lambda frames:
                any(frame.get("message") == "thinking" for frame in frames)
                and any(frame["type"] == "user_echo" for frame in frames))
            fault.armed = False
            assert not any(frame["type"] == "error" for frame in frames)
            assert manager._streaming.drive_task(chat.chat_id) is not None
            _send_run(ws, **message)
            duplicate = _frames_until(ws, lambda frames: frames[-1].get("duplicate") is True)
            assert not any(frame["type"] == "error" for frame in duplicate)
            assert duplicate[-1]["type"] == "user_echo"
            async def entered():
                await asyncio.wait_for(probe.entered.wait(), 5)
            ws.portal.call(entered)
            assert probe.calls == ["synthetic"] and chat.user_turn_count == 1
            _finish_socket_probe(ws, manager, probe)
            _frames_until(ws, lambda frames: frames[-1]["type"] == "result")
            # Replay after completion must still deduplicate, not just reuse a live stream.
            _send_run(ws, **message)
            replay = _frames_until(ws, lambda frames: frames[-1].get("duplicate") is True)
            assert replay[-1]["turn_index"] == 0
            assert probe.calls == ["synthetic"] and chat.user_turn_count == 1
        finally:
            fault.armed = False
            _finish_socket_probe(ws, manager, probe)


def _app(started: list[tuple[str, str]]) -> Starlette:
    """A minimal app around ws_chat with a recording manager."""

    def start_stream(
        chat_id: str, text: str, images=None, *, send_id: str = ""
    ) -> None:
        started.append((chat_id, text))

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False),
        get_active_stream=lambda _cid: None,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, _sid: False,
        queue_background_followup=lambda *_a, **_k: None,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


def test_message_starts_turn_even_when_socket_dies_immediately() -> None:
    started: list[tuple[str, str]] = []
    client = signed_in(TestClient(_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello there")
        # The client dies right after the frame (suspension). Exiting the
        # context closes the socket before the handler can write anything.
    # The turn must still have been started server-side; the reconnecting
    # client replays the buffered user_echo from the broker stream.
    assert started == [("chat-1", "hello there")]


def test_message_acks_thinking_when_socket_stays_open() -> None:
    started: list[tuple[str, str]] = []
    client = signed_in(TestClient(_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello there")
        assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}
    assert started == [("chat-1", "hello there")]


def test_only_run_agent_input_can_start_a_turn():
    started = []
    with signed_in(TestClient(_app(started))).websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_json({"type": "message", "text": "legacy"})
        assert _raw_frame(ws)["type"] == "RUN_ERROR"
        ws.send_json({"threadId": "wrong", "runId": "run",
                      "messages": [{"role": "user", "content": "wrong chat", "id": "id"}]})
        assert _raw_frame(ws)["type"] == "RUN_ERROR"
        _send_run(ws, "valid")
        assert _raw_frame(ws)["name"] == "ciao.status"
    assert started == [("chat-1", "valid")]


def test_failed_provider_run_on_raw_wire(admission_case, monkeypatch):
    manager, chat, _ = admission_case

    async def fail(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="invalid command", is_error=True, session_id="native",
                          effective_model="model", usage={"input_tokens": "3"}, quota={"left": "2"})

    monkeypatch.setattr(manager, "stream_chat", fail)
    with signed_in(TestClient(_storage_app(manager))).websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        ws.send_json({"threadId": chat.chat_id, "runId": "a.b",
                      "messages": [{"role": "user", "id": "user", "content": "fail"}]})
        events = []
        for _ in range(12):
            event = _raw_frame(ws)
            events.append(event)
            if event["type"] in ("RUN_ERROR", "RUN_FINISHED"):
                break
    assert [e["runId"] for e in events if e["type"] == "RUN_STARTED"] == ["a.b"]
    assert events[-1]["type"] == "RUN_ERROR"
    assert events[-1]["message"] == "invalid command"
    assert events[-1]["usage"] == [{"model": "model", "inputTokens": 3}]
    detail = events[-1]["ciao"]
    assert detail["text"] == "invalid command" and detail["is_error"] is True
    assert detail["quota"] == {"left": "2"} and detail["usage"] == {"input_tokens": "3"}
    assert detail["session_id"] == "native" and detail["effective_model"] == "model"
    assert detail["completed_at"] and detail["sent_at"] and detail["duration_ms"] >= 0
    assert detail["turn_timing"] == {"total_ms": detail["duration_ms"]}


def test_provider_exception_retry_has_one_new_wire_run(admission_case, monkeypatch):
    manager, chat, _ = admission_case
    attempts = []

    async def run(chat_id, prompt, **kwargs):
        attempts.append(prompt)
        if len(attempts) == 1:
            raise ConnectionError("Unable to connect to API (ENOTFOUND)")
        yield ResultEvent(type="result", result="recovered")

    monkeypatch.setattr(manager, "stream_chat", run)
    with signed_in(TestClient(_storage_app(manager))).websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        _send_run(ws, "try this", send_id="original")
        events = []
        for _ in range(12):
            events.append(_raw_frame(ws))
            if events[-1].get("name") == "ciao.chat_retry":
                break
        assert events[-1]["value"]["status"] == "pending"

        async def retry():
            task = manager._streaming.drive_task(chat.chat_id)
            if task is not None:
                await asyncio.wait_for(task, 5)
            assert manager.try_chat_retry_now(chat.chat_id) is not None

        ws.portal.call(retry)
        for _ in range(12):
            events.append(_raw_frame(ws))
            if events[-1]["type"] == "RUN_FINISHED":
                break
    runs = [e for e in events if e["type"].startswith("RUN_")]
    assert [e["type"] for e in runs] == ["RUN_STARTED", "RUN_ERROR", "RUN_STARTED", "RUN_FINISHED"]
    assert runs[0]["runId"] == "original" != runs[2]["runId"] == runs[3]["runId"]
    assert runs[1]["ciao"]["is_error"] and "ENOTFOUND" in runs[1]["message"]
    assert runs[3]["result"]["text"] == "recovered"
    assert attempts == ["try this", "try this"]


@pytest.mark.parametrize("ids", [("a.b", "ab"), ("x" * 64 + "1", "x" * 64 + "2"), ("...", "***")])
def test_distinct_implicit_send_ids_and_redelivery_on_raw_wire(ids):
    started = []
    with signed_in(TestClient(_duplicate_app(started))).websocket_connect("/ws/chat/chat-1") as ws:
        for run in ids:
            frame = {"threadId": "chat-1", "runId": run,
                     "messages": [{"role": "user", "id": "user", "content": "test"}]}
            ws.send_json(frame)
            assert _raw_frame(ws)["name"] == "ciao.status"
            ws.send_json(frame)
            duplicate = _raw_frame(ws)
            assert duplicate["name"] == "ciao.user_echo" and duplicate["value"]["duplicate"] is True
            assert duplicate["value"]["send_id"] == started[-1]["send_id"]
    assert len(started) == 2 and started[0]["send_id"] != started[1]["send_id"]


def test_only_voice_mode_messages_tell_the_model_they_were_spoken(admission_case, monkeypatch):
    """Sent at once or queued behind a turn, and never carried to a later one."""
    manager, chat, _ = admission_case
    probe = _socket_probe(manager, chat, monkeypatch)
    recorded = manager.stream_chat
    spoken = []

    async def stream_chat(chat_id, prompt, images=None, **kwargs):
        spoken.append((prompt, "voice=true" in manager._build_prompt_prefix(chat)))
        async for event in recorded(chat_id, prompt, images, **kwargs):
            yield event

    monkeypatch.setattr(manager, "stream_chat", stream_chat)
    with signed_in(TestClient(_storage_app(manager))).websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        try:
            _send_run(ws, "spoken", send_id="s1", voice=True)
            _send_run(ws, "queued", send_id="s2", voice=True)
            frames = _frames_until(ws, lambda f: f[-1]["type"] == "queued")
            _finish_socket_probe(ws, manager, probe)
            _frames_until(ws, lambda f: sum(e["type"] == "result" for e in frames + f) == 2)
            _send_run(ws, "typed", send_id="s3")
            _frames_until(ws, lambda f: f[-1]["type"] == "result")
        finally:
            _finish_socket_probe(ws, manager, probe)
    assert spoken == [("spoken", True), ("queued", True), ("typed", False)]


def test_queue_preserves_run_identity_distinct_from_send_id(admission_case, monkeypatch):
    manager, chat, _ = admission_case
    probe = _socket_probe(manager, chat, monkeypatch)
    with signed_in(TestClient(_storage_app(manager))).websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        try:
            for name in ("first", "second"):
                ws.send_json({"threadId": chat.chat_id, "runId": f"run-{name}",
                              "messages": [{"role": "user", "id": name, "content": name}],
                              "forwardedProps": {"ciao": {"send_id": name}}})
            frames = _frames_until(ws, lambda f: f[-1]["type"] == "queued")
            _finish_socket_probe(ws, manager, probe)
            frames += _frames_until(ws, lambda f: sum(e["type"] == "result" for e in f) == 2)
            assert [e["runId"] for e in frames if e["type"] == "RUN_STARTED"] == ["run-first", "run-second"]
        finally:
            _finish_socket_probe(ws, manager, probe)


def test_deeply_nested_frame_is_an_invalid_json_error_and_the_socket_stays_open() -> None:
    started: list[tuple[str, str]] = []
    client = signed_in(TestClient(_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_text('{"type":' * 20000 + "0" + "}" * 20000)
        assert _bounded_frame(ws) == {"type": "error", "message": "invalid json"}
        _send_run(ws, "still here")
        assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}
    assert started == [("chat-1", "still here")]


@pytest.mark.parametrize("frame", ["[1]", '"x"', "5", "null"])
def test_non_object_frame_is_an_error_and_the_socket_stays_open(frame: str) -> None:
    started: list[tuple[str, str]] = []
    client = signed_in(TestClient(_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_text(frame)
        assert _bounded_frame(ws) == {"type": "error", "message": "invalid frame"}
        _send_run(ws, "still here")
        assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}
    assert started == [("chat-1", "still here")]


def test_empty_message_is_ignored_without_starting_a_stream() -> None:
    started: list[tuple[str, str]] = []
    client = signed_in(TestClient(_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "")
    assert started == []


@pytest.mark.parametrize("failure", ["restart", "missing-image", "invalid-images", "deleted"])
def test_rejected_message_identifies_its_send(failure):
    from ciao.web.project_chats import RestartDrainingError

    started = []
    app = _app(started)
    pcm = app.state.project_chat_manager
    pcm.resolve_image_ref = lambda ref: None

    def draining(*args, **kwargs):
        raise RestartDrainingError()

    pcm.start_stream = draining
    frame = {"text": "go", "send_id": "rejected"}
    if failure in {"missing-image", "invalid-images"}:
        frame.update(text="", images=["missing.jpg"] if failure == "missing-image" else None)
    if failure == "deleted":
        states = iter([pcm.get_chat("chat-1"), None])
        pcm.get_chat = lambda _: next(states)
    with signed_in(TestClient(app)).websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, **frame)
        response = _bounded_frame(ws)
    assert response["send_id"] == "rejected"
    assert response["type"] == ("server_restarting" if failure == "restart" else "error")
    assert not started


@pytest.mark.parametrize("refs", [["missing.jpg"], ["ready.jpg", "missing.jpg"]])
def test_unavailable_image_rejects_the_entire_send(refs):
    started = []
    app = _duplicate_app(started)
    available = {"ready.jpg"}
    app.state.project_chat_manager.resolve_image_ref = lambda ref: (
        SimpleNamespace(original_filename=ref) if ref in available else None
    )
    frame = {"text": "compare these", "images": refs, "send_id": "with-images"}
    with signed_in(TestClient(app)).websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, **frame)
        response = _bounded_frame(ws)
        assert response["type"] == "error" and response["send_id"] == frame["send_id"]
        assert not started
        available.add("missing.jpg")
        _send_run(ws, **frame)
        assert _bounded_frame(ws)["message"] == "thinking"
    assert len(started) == 1


@pytest.mark.parametrize("queued", [False, True], ids=["admitted", "pending"])
def test_duplicate_send_with_expired_image_needs_no_image_lookup(queued):
    started = []
    app = _duplicate_app(started)
    pcm = app.state.project_chat_manager
    pcm.has_pending_send = lambda chat_id, send_id: queued
    pcm.find_turn_by_send_id = lambda chat_id, send_id: None if queued else {"turn_index": 4}
    pcm.resolve_image_ref = lambda ref: pytest.fail("a duplicate must not reopen an attachment")
    with signed_in(TestClient(app)).websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, images=["expired.jpg"], send_id="already-owned")
        echo = _bounded_frame(ws)
    assert echo["type"] == "user_echo" and echo["duplicate"] is True
    assert echo["send_id"] == "already-owned" and echo["images"] == ["expired.jpg"]
    assert not started


def test_ws_message_queues_image_only_follow_up() -> None:
    """Blank text with images is a sendable message, not a silent drop.

    The blank-text check ran before the image refs were resolved, so an
    image-only frame never reached the queue or `start_stream` and the user's
    images were lost without a word (#1112).
    """
    queued: list[tuple[str, list[str]]] = []

    def resolve_image_ref(ref: str) -> SimpleNamespace:
        return SimpleNamespace(original_filename=ref)

    def queue_message(
        chat_id: str, text: str, images=None, entry_id=None, delivery="queue",
        send_id: str = "",
    ) -> bool:
        queued.append((text, [img.original_filename for img in images or []]))
        return True

    # A turn is in flight, so the send buffers into the pending queue.
    stream = ChatStream("chat-1")
    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False),
        get_active_stream=lambda _cid: stream,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        resolve_image_ref=resolve_image_ref,
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, _sid: False,
        queue_message=queue_message,
        start_stream=lambda *_a, **_k: None,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")

    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, images=["shot.png"])

    assert queued == [("", ["shot.png"])], queued


def test_archived_chat_is_rejected_without_starting_a_stream() ->  None:
    started: list[tuple[str, str]] = []

    def start_stream(chat_id: str, text: str, images=None, **kwargs) -> None:
        started.append((chat_id, text))

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=True),
        get_active_stream=lambda _cid: None,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, _sid: False,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")

    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello", send_id="archived-id")
        frame = _bounded_frame(ws)
        assert frame["archived"] is True and frame["send_id"] == "archived-id"
    assert started == []


def test_idle_chat_socket_receives_keepalive(monkeypatch) -> None:
    """An idle chat must get frames, or the PWA watchdog calls it half-open."""
    monkeypatch.setattr(routes_chat, "STREAM_KEEPALIVE_SECONDS", 0.05)
    monkeypatch.setattr(routes_chat, "_ATTACH_POLL_SECONDS", 0.01)
    client = signed_in(TestClient(_app([])))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        assert _bounded_frame(ws) == {"type": "keepalive"}
        # It repeats: the client stamps liveness on every keepalive.
        assert _bounded_frame(ws) == {"type": "keepalive"}


async def test_attach_streams_ends_when_keepalive_send_fails(monkeypatch) -> None:
    """A dead socket ends the attach loop instead of spinning forever."""
    monkeypatch.setattr(routes_chat, "STREAM_KEEPALIVE_SECONDS", 0.05)
    monkeypatch.setattr(routes_chat, "_ATTACH_POLL_SECONDS", 0.01)

    class _DeadWebSocket:
        async def send_json(self, payload) -> None:
            raise WebSocketDisconnect()

    pcm = SimpleNamespace(
        get_active_stream=lambda _cid: None,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
    )
    await asyncio.wait_for(
        routes_chat._attach_streams(_DeadWebSocket(), pcm, "chat-1"), 2
    )


def _steer_app(calls: list, stream: ChatStream | None) -> Starlette:
    async def send_queued_now(chat_id: str, entry_ids) -> bool:
        calls.append(("send_queued_now", chat_id, entry_ids))
        return True

    async def stop_and_send_queued(chat_id: str, entry_id: str) -> bool:
        calls.append(("stop_and_send_queued", chat_id, entry_id))
        return True

    def queue_message(chat_id, text, images=None, entry_id=None, **kwargs) -> bool:
        calls.append(("queue_message", text, entry_id, kwargs))
        return True

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False, pending_queue=[]),
        get_active_stream=lambda _cid: stream,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        resolve_image_ref=lambda ref: None,
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, _sid: False,
        queue_message=queue_message,
        send_queued_now=send_queued_now,
        stop_and_send_queued=stop_and_send_queued,
        start_stream=lambda *_a, **_k: None,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


def test_ws_message_delivery_field_is_ignored_mid_turn(tmp_path: Path) -> None:
    """A mid-turn message queues even when the frame says delivery steer."""
    from tests.test_project_chats_queue import _make_manager

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("delivery-ignored", workspace="work")
    chat = pcm.create_chat(project.project_id, title="delivery-ignored")
    stream = ChatStream("running")
    pcm._broker.register(chat.chat_id, stream)
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = pcm
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    client = signed_in(TestClient(app))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        _send_run(ws, "x", delivery="steer", entry_id="e1", send_id="s1")
        _send_run(ws, "y", entry_id="e2", send_id="s2")
        _send_run(ws, "z", delivery="bogus", entry_id="e3", send_id="s3")
    queued = [event for event in stream.buffered_events() if event.get("type") == "queued"]
    assert [event["text"] for event in queued] == ["x", "y", "z"]
    assert all("delivery" not in event for event in queued)
    assert [entry["id"] for entry in stream.pending] == ["e1", "e2", "e3"]


def test_queue_send_now_frame() -> None:
    calls: list = []
    client = signed_in(TestClient(_steer_app(calls, None)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_text('{"type":"queue_send_now","entry_ids":["e1"]}')
    assert calls == [("send_queued_now", "chat-1", ["e1"])]


def test_queue_send_now_interrupt_frame_targets_one_entry() -> None:
    calls: list = []
    client = signed_in(TestClient(_steer_app(calls, None)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_json({"type": "queue_send_now", "entry_ids": ["e2"], "interrupt": True})
    assert calls == [("stop_and_send_queued", "chat-1", "e2")]


def test_queue_send_now_frame_rejects_malformed_input() -> None:
    calls: list = []
    client = signed_in(TestClient(_steer_app(calls, None)))
    frames = [
        '{"type":"queue_send_now","entry_ids":"e1"}',
        '{"type":"queue_send_now","entry_ids":[1,{"a":1}]}',
        '{"type":"queue_send_now","entry_ids":[]}',
        '{"type":"queue_send_now","entry_ids":["e1","e2"],"interrupt":true}',
        '{"type":"queue_send_now","entry_ids":["e1"],"interrupt":"true"}',
        '{"type":"queue_send_now","entry_ids":["' + "x" * 300 + '"]}',
        '{"type":"queue_send_now"}',
    ]
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        for frame in frames:
            ws.send_text(frame)
    assert calls == []


def test_queue_send_now_during_restart_drain_answers_server_restarting() -> None:
    from ciao.web.project_chats import RestartDrainingError

    calls: list = []
    app = _steer_app(calls, None)

    async def draining(chat_id, entry_ids):
        raise RestartDrainingError()

    app.state.project_chat_manager.send_queued_now = draining
    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_text('{"type":"queue_send_now","entry_ids":["e1"]}')
        assert _bounded_frame(ws)["type"] == "server_restarting"


@pytest.mark.parametrize("interrupt", [False, True])
def test_queue_send_now_refusal_answers_the_requesting_socket(interrupt) -> None:
    app = _steer_app([], None)
    manager = app.state.project_chat_manager
    manager.get_chat = lambda _cid: SimpleNamespace(
        archived=False, pending_queue=[{"id": "e1", "background_batch": "old-batch"}],
    )

    async def declined(chat_id, entry_ids):
        return False

    manager.send_queued_now = declined
    manager.stop_and_send_queued = declined
    ids = ["e1"] if interrupt else ["e1", "e2"]
    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_json({"type": "queue_send_now", "entry_ids": ids, "interrupt": interrupt})
        error = _bounded_frame(ws)
        assert error["type"] == "queue_send_error"
        assert error["entry_ids"] == ids


def test_queue_send_now_duplicate_refusal_identifies_the_missing_entry() -> None:
    app = _steer_app([], None)

    async def already_sent(chat_id, entry_ids):
        return False

    app.state.project_chat_manager.send_queued_now = already_sent
    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_json({"type": "queue_send_now", "entry_ids": ["gone"]})
        error = _bounded_frame(ws)
        assert error["type"] == "queue_send_error"
        assert error["entry_ids"] == ["gone"]


def test_queue_send_now_reports_too_many_entries_without_dispatching() -> None:
    calls: list = []
    client = signed_in(TestClient(_steer_app(calls, None)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_json({"type": "queue_send_now", "entry_ids": [f"e{i}" for i in range(101)]})
        error = _bounded_frame(ws)
        assert error["type"] == "queue_send_error"
        assert "entry_ids" not in error
    assert calls == []


def test_queue_send_now_failure_is_an_error_frame_not_a_crash() -> None:
    calls: list = []
    app = _steer_app(calls, None)

    async def boom(chat_id, entry_ids):
        raise ValueError("This chat has been archived.")

    app.state.project_chat_manager.send_queued_now = boom
    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        ws.send_text('{"type":"queue_send_now","entry_ids":["e1"]}')
        assert _bounded_frame(ws) == {
            "type": "queue_send_error", "message": "This chat has been archived.", "entry_ids": ["e1"],
        }


# ── Idempotent sends: one logical send, one turn ─────────────────────────
#
# A recovery resend of a message the engine already owns used to start a
# second turn: the client could not prove delivery, and nothing on the wire
# told the server the frame was a repeat. The client now mints a send id per
# logical send and puts it on the frame; the engine records it per user turn
# and answers a repeat with a duplicate echo.


def _duplicate_app(started: list[dict]) -> Starlette:
    """A manager that records the sends and owns one recorded turn."""

    turns: dict[str, dict] = {}

    def find_turn_by_send_id(chat_id: str, send_id: str):
        return turns.get(send_id)

    def start_stream(chat_id: str, text: str, images=None, send_id: str = "", run_id: str = "") -> None:
        started.append({"chat_id": chat_id, "text": text, "send_id": send_id})
        if send_id:
            turns[send_id] = {"turn_index": 7, "sent_at": "2026-10-20T12:20:40Z"}

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False, user_turn_origin={}),
        get_active_stream=lambda _cid: None,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        find_turn_by_send_id=find_turn_by_send_id,
        has_pending_send=lambda _cid, _sid: False,
        queue_background_followup=lambda *_a, **_k: None,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


def test_duplicate_send_id_does_not_start_a_second_turn() -> None:
    started: list[dict] = []
    client = signed_in(TestClient(_duplicate_app(started)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello", send_id="s-1")
        assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}
        # The same logical send arrives a second time (a recovery resend).
        _send_run(ws, "hello", send_id="s-1")
        echo = _bounded_frame(ws)

    # Only the first frame started a turn.
    assert len(started) == 1
    assert started[0]["send_id"] == "s-1"
    # The second one is answered with a duplicate echo naming the turn the
    # send id already owns.
    assert echo["type"] == "user_echo"
    assert echo["duplicate"] is True
    assert echo["send_id"] == "s-1"
    assert echo["turn_index"] == 7


def test_replayed_parked_send_id_is_suppressed_by_real_manager(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("parked-send", workspace="personal")
    chat = manager.create_chat(project.project_id, title="parked-send")
    chat.pending_queue = [{
        "id": "q-parked", "text": "hello", "images": [], "send_id": "s-parked",
    }]
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")

    client = signed_in(TestClient(app))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        _send_run(ws, "hello", send_id="s-parked")
        echo = _bounded_frame(ws)

    assert echo["type"] == "user_echo"
    assert echo["duplicate"] is True
    assert echo["send_id"] == "s-parked"
    assert manager.get_active_stream(chat.chat_id) is None


def test_every_send_frame_is_logged_with_its_send_id(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A send frame leaves a trace: who sent what, and was it a duplicate.

    Without it, a duplicated turn cannot be attributed to a frame afterwards:
    the ws frames were never written down.
    """
    started: list[dict] = []
    with caplog.at_level(logging.DEBUG, logger="ciao.web.routes_chat"):
        client = signed_in(TestClient(_duplicate_app(started)))
        with client.websocket_connect("/ws/chat/chat-1") as ws:
            _send_run(ws, "hello there", send_id="s-1")
            assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}

    send_lines = [
        rec.getMessage() for rec in caplog.records
        if rec.name == "ciao.web.routes_chat" and "ws send" in rec.getMessage()
    ]
    assert len(send_lines) == 1, caplog.records
    line = send_lines[0]
    assert "chat-1" in line, line
    assert "s-1" in line, line
    # The text length, not the text: the message itself never reaches a log.
    assert "len=11" in line, line
    assert "duplicate=False" in line, line
    assert "hello there" not in line, line


def test_a_send_id_with_unsafe_characters_is_sanitized(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A send id is written to a log line and to chat metadata.

    Encode the full ID so a newline cannot forge a log record or alias an
    otherwise distinct ID.
    """
    started: list[dict] = []
    with caplog.at_level(logging.DEBUG, logger="ciao.web.routes_chat"):
        client = signed_in(TestClient(_duplicate_app(started)))
        with client.websocket_connect("/ws/chat/chat-1") as ws:
            _send_run(ws, "hello", send_id="a b\nc")
            assert _bounded_frame(ws) == {"type": "status", "message": "thinking"}

    token = started[0]["send_id"]
    assert token != "abc" and len(token) <= 64 and token.isascii()
    assert token.replace("_", "").isalnum()
    # No log record carries a newline out of the id.
    for rec in caplog.records:
        assert "\n" not in rec.getMessage(), rec.getMessage()
    send_lines = [
        rec.getMessage() for rec in caplog.records
        if rec.name == "ciao.web.routes_chat" and "ws send" in rec.getMessage()
    ]
    assert len(send_lines) == 1, caplog.records
    assert token in send_lines[0], send_lines[0]


def _make_manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    return ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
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


async def test_send_id_survives_a_metadata_reload(tmp_path: Path) -> None:
    """The recorded send id is engine state, not request state.

    A recovery resend arrives after the engine wrote its metadata to disk, so
    the id has to be found again from the reloaded registry — otherwise the
    repeat starts a second turn.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id")

    pcm.start_stream(chat.chat_id, "hello", send_id="s-1")
    chat.record_send_ids(0, ["s-2"])
    pcm._save()
    found = pcm.find_turn_by_send_id(chat.chat_id, "s-1")
    assert found is not None
    assert found["turn_index"] == 0

    # A fresh manager over the same registry, as an engine restart would.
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
    found_again = reloaded.find_turn_by_send_id(chat.chat_id, "s-1")
    assert found_again is not None
    assert found_again["turn_index"] == 0
    assert reloaded.find_turn_by_send_id(chat.chat_id, "s-2")["turn_index"] == 0
    # An unknown id owns no turn.
    assert reloaded.find_turn_by_send_id(chat.chat_id, "s-unknown") is None


async def test_the_send_id_history_is_bounded(tmp_path: Path) -> None:
    """The recorded send ids are a recent window, not the whole chat.

    The map exists to recognise a duplicate resend, and the PWA stops
    resending a send older than 30 s, so dedup only needs the recent
    sends. Without a bound the map grew with every turn of every chat,
    and it is persisted with the chat metadata.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id-window")
    # The turn is recorded by the send path; the provider drive is not what
    # this test is about.
    pcm._streaming.start_drive = lambda **_kwargs: None

    total = SEND_ID_HISTORY_TURNS + 6
    for index in range(total):
        stream = pcm.start_stream(chat.chat_id, f"turn {index}", send_id=f"s-{index}")
        # The next send must open a new turn, so the finished stream is not
        # reused by the broker.
        stream.finish()

    chat_info = pcm.get_chat(chat.chat_id)
    assert chat_info is not None
    chat_info.record_send_ids(total - 1, ["s-last-companion"])
    pcm._save()

    chat_info = pcm.get_chat(chat.chat_id)
    assert chat_info is not None
    assert len(chat_info.user_turn_send_ids) == SEND_ID_HISTORY_TURNS
    # The oldest turns are gone; the newest is still found.
    assert pcm.find_turn_by_send_id(chat.chat_id, "s-0") is None
    found = pcm.find_turn_by_send_id(chat.chat_id, f"s-{total - 1}")
    assert found is not None
    assert found["turn_index"] == total - 1
    companion = pcm.find_turn_by_send_id(chat.chat_id, "s-last-companion")
    assert companion is not None
    assert companion["turn_index"] == total - 1


async def test_a_queued_flush_prunes_the_send_id_history(tmp_path: Path) -> None:
    """The queued follow-up path prunes the send-id map as well.

    A queued message flushes into a turn of its own, and that turn records
    the client's send id. The write goes through the same bounded map a
    direct send uses, so a chat driven by queued messages is bounded too —
    and a key that names no turn is dropped on the way.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id-queued")
    chat_info = pcm.get_chat(chat.chat_id)
    assert chat_info is not None
    # A map at its bound: 64 recorded ids, plus a key that names no turn.
    chat_info.user_turn_send_ids = {
        **{str(index): f"s-{index}" for index in range(SEND_ID_HISTORY_TURNS)},
        "not-a-turn": "s-bad",
    }
    # The next turn is the one after the recorded ones.
    chat_info.user_turn_count = SEND_ID_HISTORY_TURNS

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
            session_id="1c446bfc-cecb-571e-85c3-f55a9429df79",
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

    # And the map is still the newest 64 turns: the flushed turn's id is
    # in, the oldest recorded one is out, and the malformed key is gone.
    assert set(chat_info.user_turn_send_ids) == {
        *(str(index) for index in range(1, SEND_ID_HISTORY_TURNS)),
        str(SEND_ID_HISTORY_TURNS + 1),
    }


async def test_a_key_that_is_not_a_turn_owns_no_send(tmp_path: Path) -> None:
    """Only a decimal turn index names a turn.

    The engine writes decimal turn indices, and a key that is not one does
    not name a turn, so it cannot own a send id — and looking it up must
    not raise either. The persisted metadata can carry such a key, and the
    next send prunes it away.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id-keys")
    chat_info = pcm.get_chat(chat.chat_id)
    assert chat_info is not None
    chat_info.user_turn_send_ids = {"not-a-turn": "s-1", "5": "s-5"}
    pcm._save()

    # A fresh manager over the same registry, as an engine restart would:
    # the malformed key is persisted metadata, not just in-memory state.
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
    assert "not-a-turn" in reloaded_chat.user_turn_send_ids

    # The lookup ignores a key that names no turn.
    assert reloaded.find_turn_by_send_id(chat.chat_id, "s-1") is None
    found = reloaded.find_turn_by_send_id(chat.chat_id, "s-5")
    assert found is not None
    assert found["turn_index"] == 5

    # One real send records its own id and prunes the malformed key.
    reloaded.start_stream(chat.chat_id, "hello", send_id="s-2")
    assert "not-a-turn" not in reloaded_chat.user_turn_send_ids
    assert reloaded_chat.user_turn_send_ids == {"0": "s-2", "5": "s-5"}


async def test_the_newest_turn_wins_when_a_send_id_is_recorded_twice(
    tmp_path: Path,
) -> None:
    """A send id on two turns is owned by the newer one.

    The engine records the id per turn, so the last turn carrying it is the
    one a repeated frame would duplicate. The older turn comes first in the
    map, so a scan that stopped at the first match would answer with it —
    and with the wrong send time.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id-twice")
    chat_info = pcm.get_chat(chat.chat_id)
    assert chat_info is not None
    chat_info.user_turn_send_ids = {"0": "s-1", "3": "s-1"}
    chat_info.user_turn_timings = {
        "0": {"sent_at": "2026-10-22T09:00:00Z"},
        "3": {"sent_at": "2026-10-22T10:00:00Z"},
    }

    found = pcm.find_turn_by_send_id(chat.chat_id, "s-1")
    assert found is not None
    assert found["turn_index"] == 3
    # The send time is the newer turn's, not the first match's.
    assert found["sent_at"] == "2026-10-22T10:00:00Z"


async def test_the_history_row_does_not_carry_the_send_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The history row must not claim the client's send id.

    The id marks the client's OWN optimistic bubble, so a recovery can tell
    it from the server's copy of the same turn. A history row that carried
    the id would be indistinguishable from the optimistic copy, and the
    delivery proof would never fire.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("sendids", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="send-id")
    pcm.start_stream(chat.chat_id, "hello", send_id="s-1")
    chat.session_id = "a0764c30-d9b6-57fb-a0ea-c0b1a04c9f50"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: [
                SimpleNamespace(
                    type="user",
                    message={"role": "user", "content": "hello"},
                ),
            ])

    from ciao.web import transcript_service

    rows = await transcript_service._assemble_chat_messages(
        pcm, pcm._config, pcm.get_chat(chat.chat_id)
    )
    user_rows = [r for r in rows if r.get("role") == "user"]
    assert user_rows, rows
    assert not any(r.get("send_id") for r in user_rows), rows


def test_a_duplicate_send_id_is_not_queued_twice() -> None:
    """With a turn in flight, two frames with one send id leave one entry.

    The duplicate check belongs to the route, not to the queue: the route
    sees the pending id before it queues anything, so the second frame is
    answered with a duplicate echo and never reaches the queue. `start_stream`
    is never reached either — a second turn for one logical send is the
    duplicate this issue is about.
    """
    queued_ids: list[str] = []
    started: list[dict] = []

    def queue_message(
        chat_id: str, text: str, images=None, entry_id=None, delivery="queue",
        send_id: str = "",
    ) -> bool:
        queued_ids.append(send_id)
        return True

    def start_stream(chat_id: str, text: str, images=None, send_id: str = "") -> None:
        started.append({"chat_id": chat_id, "text": text, "send_id": send_id})

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False),
        get_active_stream=lambda _cid: ChatStream("chat-1"),
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        resolve_image_ref=lambda ref: None,
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, send_id: send_id in queued_ids,
        queue_message=queue_message,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")

    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello", send_id="s-1")
        # The same logical send arrives a second time (a recovery resend).
        _send_run(ws, "hello", send_id="s-1")
        echo = _bounded_frame(ws)

    # Only one queue entry: the second frame was refused at the route.
    assert queued_ids == ["s-1"], queued_ids
    # The second frame is answered with the duplicate echo.
    assert echo["type"] == "user_echo"
    assert echo["duplicate"] is True
    assert echo["send_id"] == "s-1"
    # And no turn was started for it.
    assert started == [], started


# ── Retry origin: the client may tag its own retry ───────────────────────
#
# A deliberate retry of a failed turn is still the user's message, but the
# PWA draws it as a notice instead of a bubble. The tag rides on the frame as
# `origin: "retry"`: it is presentation metadata, and no engine origin
# (schedule, background_run, …) can be forged from the wire.


def _origin_app(calls: list, stream: ChatStream | None = None) -> Starlette:
    """A manager that records what the send path was handed."""

    def start_stream(chat_id: str, text: str, images=None, **kwargs) -> None:
        calls.append(("start_stream", text, dict(kwargs)))

    def queue_message(chat_id: str, text: str, images=None, **kwargs) -> bool:
        calls.append(("queue_message", text, dict(kwargs)))
        return True

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False, user_turn_origin={}),
        get_active_stream=lambda _cid: stream,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        resolve_image_ref=lambda ref: None,
        find_turn_by_send_id=lambda _cid, _sid: None,
        has_pending_send=lambda _cid, _sid: False,
        queue_message=queue_message,
        queue_background_followup=lambda *_a, **_k: None,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


def test_a_retry_tagged_send_starts_a_retry_tagged_turn() -> None:
    calls: list = []
    client = signed_in(TestClient(_origin_app(calls)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", origin="retry")
    assert calls == [
        ("start_stream", "try again", {"send_id": "test-run", "origin": "retry"}),
    ], calls


def test_an_ordinary_send_passes_no_origin() -> None:
    """An untagged send is untouched: the route adds nothing to the call."""
    calls: list = []
    client = signed_in(TestClient(_origin_app(calls)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "hello")
    assert calls == [("start_stream", "hello", {"send_id": "test-run"})], calls


def test_no_origin_other_than_retry_is_accepted_from_the_wire() -> None:
    """The client may not forge an engine origin.

    ``schedule``/``background_run`` and friends say the ENGINE wrote the turn;
    a client that could set them could make its own message look like an
    automation notice. Only the exact "retry" value is honoured; every other
    value (including a near miss) is ignored, as any other extra field is.
    """
    forged_values = [
        "schedule", "background_run", "cli_task_wake", "task_delegation",
        "task_resume", "webhook", "update_task", "cron", "RETRY", "Retry",
        "retry ", 5, True, ["retry"], {"origin": "retry"},
    ]
    for forged in forged_values:
        calls: list = []
        client = signed_in(TestClient(_origin_app(calls)))
        with client.websocket_connect("/ws/chat/chat-1") as ws:
            _send_run(ws, "hello", origin=forged)
        assert calls == [("start_stream", "hello", {"send_id": "test-run"})], forged


def test_a_retry_tagged_send_is_queued_with_its_origin() -> None:
    """A retry sent while a turn runs keeps its tag in the queue."""
    calls: list = []
    client = signed_in(TestClient(_origin_app(calls, ChatStream("chat-1"))))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", origin="retry")
    assert calls == [
        (
            "queue_message",
            "try again",
            {"entry_id": None, "send_id": "test-run", "origin": "retry"},
        ),
    ], calls


def test_a_retry_tagged_mid_turn_message_is_queued_with_its_origin() -> None:
    calls: list = []
    client = signed_in(TestClient(_origin_app(calls, ChatStream("chat-1"))))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", origin="retry", delivery="steer")
    assert calls == [
        (
            "queue_message",
            "try again",
            {"entry_id": None, "send_id": "test-run", "origin": "retry"},
        ),
    ], calls


def test_an_archived_chat_refuses_a_retry_tagged_send() -> None:
    """The tag buys nothing: an archived chat is still refused."""
    calls: list = []
    app = _origin_app(calls)
    app.state.project_chat_manager.get_chat = lambda _cid: SimpleNamespace(
        archived=True, user_turn_origin={}
    )
    client = signed_in(TestClient(app))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", origin="retry")
        frame = _bounded_frame(ws)
    assert frame["type"] == "error"
    assert frame["archived"] is True
    assert calls == [], calls


def _duplicate_origin_app(
    calls: list,
    recorded_origin: str = "",
    owned: bool = True,
    pending: bool = False,
) -> Starlette:
    """A manager that owns a recorded turn, and the chat meta that records it."""
    turns: dict[str, dict] = {
        "s-1": {"turn_index": 7, "sent_at": "2026-10-20T12:20:40Z"}
    }
    origins = {"7": recorded_origin} if recorded_origin else {}

    def find_turn_by_send_id(chat_id: str, send_id: str):
        return turns.get(send_id) if owned else None

    def start_stream(chat_id: str, text: str, images=None, **kwargs) -> None:
        calls.append(("start_stream", text, dict(kwargs)))

    manager = SimpleNamespace(
        get_chat=lambda _cid: SimpleNamespace(archived=False, user_turn_origin=origins),
        get_active_stream=lambda _cid: None,
        permission_state=lambda _cid: {"requests": [], "pending_permission": ""},
        find_turn_by_send_id=find_turn_by_send_id,
        has_pending_send=lambda _cid, _sid: pending,
        start_stream=start_stream,
    )
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    return app


@pytest.mark.parametrize("recorded_origin", ["retry", "background_run"])
def test_a_duplicate_send_echoes_the_recorded_origin(recorded_origin: str) -> None:
    """A repeat of a retry turn repeats the tag the engine recorded.

    The client that reconnects after a recovery resend must not lose the
    notice it was told about.
    """
    calls: list = []
    client = signed_in(TestClient(_duplicate_origin_app(calls, recorded_origin)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", send_id="s-1", origin="retry")
        echo = _bounded_frame(ws)
    assert echo["type"] == "user_echo"
    assert echo["duplicate"] is True
    assert echo["turn_index"] == 7
    assert echo["origin"] == recorded_origin
    # And the repeat started no second turn.
    assert calls == [], calls


def test_a_duplicate_send_does_not_take_the_origin_from_the_frame() -> None:
    """A repeat cannot tag a turn the engine never tagged."""
    calls: list = []
    client = signed_in(TestClient(_duplicate_origin_app(calls, "")))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", send_id="s-1", origin="retry")
        echo = _bounded_frame(ws)
    assert echo["duplicate"] is True
    assert "origin" not in echo
    assert calls == [], calls


def test_a_pending_duplicate_is_not_tagged_as_a_retry() -> None:
    """A queued send owns no turn yet, so it has no tag to repeat.

    The eventual echo and the history carry the authoritative one.
    """
    calls: list = []
    client = signed_in(TestClient(_duplicate_origin_app(calls, "", owned=False, pending=True)))
    with client.websocket_connect("/ws/chat/chat-1") as ws:
        _send_run(ws, "try again", send_id="s-1", origin="retry")
        echo = _bounded_frame(ws)
    assert echo["duplicate"] is True
    assert "origin" not in echo
    assert calls == [], calls


def test_queue_frames_reorder_edit_take_and_remove_the_live_queue(tmp_path: Path) -> None:
    """The composer's queue controls, end to end through the chat socket.

    Every frame is client input: a take with a malformed or oversized id, or
    without a request id, is dropped without an answer, while a valid take
    answers on the same socket with the entry it removed from the queue.
    """
    from tests.test_project_chats_queue import _make_manager

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("queue-frames", workspace="work")
    chat = pcm.create_chat(project.project_id, title="queue-frames")
    stream = ChatStream("running")
    pcm._broker.register(chat.chat_id, stream)
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = pcm
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    client = signed_in(TestClient(app))
    with client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        for entry_id, text in (("e1", "first"), ("e2", "second"), ("e3", "third")):
            _send_run(ws, text, entry_id=entry_id, send_id=entry_id)
        ws.send_json({"type": "queue_reorder", "entry_id": "e3", "before_id": "e1"})
        ws.send_json({"type": "queue_edit", "entry_id": "e1", "text": "first, edited"})
        ws.send_json({"type": "queue_remove", "entry_id": "e2"})
        for bad in (
            {"type": "queue_take", "entry_id": 3, "request_id": "r0"},
            {"type": "queue_take", "entry_id": "x" * 500, "request_id": "r0"},
            {"type": "queue_take", "entry_id": "e1"},
            {"type": "queue_take", "entry_id": "e1", "request_id": "r" * 500},
        ):
            ws.send_json(bad)
        ws.send_json({"type": "queue_take", "entry_id": "e3", "request_id": "r1"})
        ws.send_json({"type": "queue_take", "entry_id": "gone", "request_id": "r2"})
        # The socket also relays the stream's own queue events; keep the answers.
        answers = []
        for _ in range(50):
            frame = _bounded_frame(ws)
            if frame["type"] == "queue_take_result":
                answers.append(frame)
                if len(answers) == 2:
                    break

    assert answers == [
        {"type": "queue_take_result", "request_id": "r1", "entry_id": "e3", "ok": True,
         "text": "third", "images": []},
        {"type": "queue_take_result", "request_id": "r2", "entry_id": "gone", "ok": False,
         "text": "", "images": []},
    ]
    assert [(entry["id"], entry["text"]) for entry in stream.pending] == [("e1", "first, edited")]
