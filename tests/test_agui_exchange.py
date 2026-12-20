"""Exercise the public chat wire without using the engine's event encoder."""

from __future__ import annotations

import asyncio
import json

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.routing import WebSocketRoute
from starlette.testclient import TestClient

from ciao.models import AssistantTextDelta, ResultEvent
from ciao.web.routes_api import chat_messages
from ciao.web.routes_chat import ws_chat
from tests.session import signed_in
from tests.test_start_stream_enospc_repro import admission_case


@pytest.mark.parametrize("failed", [False, True])
def test_standard_run_preserves_identity_and_message_boundaries(admission_case, monkeypatch, failed):
    manager, chat, _ = admission_case
    prompts = []

    async def run(chat_id, prompt, **kwargs):
        prompts.append((chat_id, prompt))
        for chunk in ("hello ", "world"):
            yield AssistantTextDelta(type="text_delta", text=chunk)
        yield ResultEvent(type="result", result="provider unavailable" if failed else "hello world",
                          is_error=failed, effective_model="test-model")

    monkeypatch.setattr(manager, "stream_chat", run)
    app = Starlette(routes=[WebSocketRoute("/ws/chat/{chat_id}", ws_chat)])
    app.state.project_chat_manager = manager
    app.state.focused_chats = {}
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    app.state.config = manager._config
    app.add_route("/api/chats/{chat_id}/messages", chat_messages)
    request = {
        "protocolVersion": "1.0",
        "threadId": chat.chat_id,
        "runId": "client-run-1",
        "messages": [{"id": "client-message-1", "role": "user", "content": "say hello"}],
        "state": {},
        "tools": [],
        "context": [],
        "forwardedProps": {},
    }
    events = []
    with signed_in(TestClient(app)) as client, client.websocket_connect(f"/ws/chat/{chat.chat_id}") as ws:
        ws.send_json(request)

        async def receive():
            return await asyncio.wait_for(ws._send_rx.receive(), 5)

        for _ in range(32):
            frame = ws.portal.call(receive)
            assert frame["type"] == "websocket.send"
            event = json.loads(frame.get("text") or frame["bytes"])
            events.append(event)
            assert event["type"].isupper(), event
            if event["type"] in ("RUN_FINISHED", "RUN_ERROR"):
                break

    assert prompts == [(chat.chat_id, "say hello")]
    boundaries = [e for e in events if e["type"].startswith("RUN_")]
    terminal = "RUN_ERROR" if failed else "RUN_FINISHED"
    assert [e["type"] for e in boundaries] == ["RUN_STARTED", terminal]
    for event in boundaries:
        if event["type"] == "RUN_ERROR":
            assert event["message"] == "provider unavailable"
            continue
        assert event["threadId"] == request["threadId"]
        assert event["runId"] == request["runId"]
    start = next(e for e in events if e["type"] == "TEXT_MESSAGE_START" and e["role"] == "assistant")
    text = [e for e in events if e.get("messageId") == start["messageId"]]
    assert text[0] == start
    assert text[-1]["type"] == "TEXT_MESSAGE_END"
    assert "".join(e["delta"] for e in text if e["type"] == "TEXT_MESSAGE_CONTENT") == "hello world"
    with signed_in(TestClient(app)) as reopened:
        response = reopened.get(f"/api/chats/{chat.chat_id}/messages?limit=50")
        assert response.status_code == 200
        page = response.json()
        assert page["total"] == 1
        replay = page["events"]
        assert [e["runId"] for e in replay if e["type"] == "RUN_STARTED"] == [request["runId"]]
        assert [e["value"]["text"] for e in replay if e.get("name") == "ciao.user_echo"] == ["say hello"]
        assert [e for e in replay if e.get("messageId") == start["messageId"]] == text
        assert replay[-1]["type"] == terminal
        if failed:
            assert replay[-1]["message"] == "provider unavailable"
            assert replay[-1]["ciao"]["is_error"] is True
            assert replay[-1]["ciao"]["effective_model"] == "test-model"
