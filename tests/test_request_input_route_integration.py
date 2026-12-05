"""Signed browser answer against the real request-input runtime."""

from tests.test_request_input_runtime import _pending
from tests.test_routes_chat_actions import _client, _HEADERS


def test_answer_route_delivers_once_without_echoing_private_value(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kwargs: sent.append(prompt))
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}/answer"
    body = {"revision": receipt["revision"], "answers": {"a": "private value"}}
    client = _client(manager)
    first = client.post(url, headers=_HEADERS, json=body)
    second = client.post(url, headers=_HEADERS, json=body)
    assert first.status_code == 200
    assert second.status_code == 409
    assert "private value" not in first.text + second.text
    assert len(sent) == 1 and "private value" in sent[0]
    assert "private value" not in str(manager.chat_action_states)
