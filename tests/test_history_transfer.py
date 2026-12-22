"""Exercise the real history response with a tool-heavy remote chat."""

import gzip
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from starlette.requests import Request

from ciao.web import routes_api


@pytest.mark.asyncio
async def test_remote_history_transfer(monkeypatch):
    pcm = SimpleNamespace(get_chat=lambda _: object(), schedule_repo_location_refresh=lambda _: None,
                          find_turn_by_send_id=lambda *_: None, has_pending_send=lambda *_: False)
    app = SimpleNamespace(state=SimpleNamespace(project_chat_manager=pcm))
    runs = [
        [{"type": "RUN_STARTED", "threadId": "chat", "runId": str(i)},
         *[event for j in range(72) for event in (
             {"type": "TOOL_CALL_START", "toolCallId": f"tool-{i}-{j}", "toolCallName": "Read"},
             {"type": "TOOL_CALL_ARGS", "toolCallId": f"tool-{i}-{j}",
              "delta": json.dumps({"input": f"Read file {j} in project {i} and check the result"})},
             {"type": "TOOL_CALL_END", "toolCallId": f"tool-{i}-{j}"},
         )],
         {"type": "RUN_FINISHED", "threadId": "chat", "runId": str(i), "result": {"text": "Done"}}]
        for i in range(52)
    ]
    history = AsyncMock(return_value=([], runs))
    monkeypatch.setattr(routes_api.conversation_log, "history", history)

    async def fetch(encoding, query=b"limit=50"):
        return await routes_api.chat_messages(Request({
            "type": "http", "app": app, "method": "GET", "path_params": {"chat_id": "chat"},
            "query_string": query, "headers": [(b"accept-encoding", encoding)],
        }))

    plain = await fetch(b"identity")
    packed = await fetch(b"br, GZip;q=0.8")
    assert len(packed.body) < len(plain.body) // 4
    assert packed.headers["content-encoding"] == "gzip"
    assert int(packed.headers["content-length"]) == len(packed.body)
    assert gzip.decompress(bytes(packed.body)) == plain.body
    page = json.loads(plain.body)
    assert page["total"] == 52 and page["nextOffset"] == 50
    assert page["events"] == [event for run in runs[-50:] for event in run]
    for response in (plain, packed):
        assert response.headers["vary"] == "Accept-Encoding"
        assert response.headers["cache-control"] == "private, no-store"
    for token in (b"gzip;q=0", b"xgzip", b"gzip;q=bad"):
        assert (await fetch(token)).body == plain.body
    for query in (b"", b"limit=50&send_id=owned"):
        assert "content-encoding" not in (await fetch(b"gzip", query)).headers
    history.return_value = ([], [])
    assert "content-encoding" not in (await fetch(b"gzip")).headers
