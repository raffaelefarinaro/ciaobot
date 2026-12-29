"""AG-UI migration, replay, newest-first pagination and lazy part reads."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.requests import Request
from starlette.datastructures import QueryParams

from ciao.config import CiaoConfig
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import conversation_log
from ciao.web.conversation_events import Conversation
from ciao.web.project_chats import MAX_SEND_IDS_PER_TURN, SEND_ID_HISTORY_TURNS, ProjectChatManager
from ciao.web.routes_api import _messages_json_response, chat_message_part, chat_messages


def _make_manager(tmp_path: Path) -> ProjectChatManager:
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


class _Msg:
    def __init__(self, type_: str, content) -> None:
        self.type = type_
        self.message = {"role": type_, "content": content}


def _text_msg(type_: str, text: str) -> _Msg:
    return _Msg(type_, [{"type": "text", "text": text}])


def _thinking_msg(thinking: str) -> _Msg:
    return _Msg("assistant", [{"type": "thinking", "thinking": thinking}])


def _request(
    pcm: ProjectChatManager,
    config: CiaoConfig,
    chat_id: str,
    query_string: bytes = b"",
) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": f"/api/chats/{chat_id}/messages",
        "headers": [],
        "path_params": {"chat_id": chat_id},
        "query_string": query_string,
        "app": SimpleNamespace(
            state=SimpleNamespace(project_chat_manager=pcm, config=config),
        ),
    }
    return Request(scope)


def _part_request(
    pcm: ProjectChatManager,
    config: CiaoConfig,
    chat_id: str,
    query_string: bytes,
) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": f"/api/chats/{chat_id}/messages/part",
        "headers": [],
        "path_params": {"chat_id": chat_id},
        "query_string": query_string,
        "app": SimpleNamespace(
            state=SimpleNamespace(project_chat_manager=pcm, config=config),
        ),
    }
    return Request(scope)


_SIX = [
    msg
    for n in range(3)
    for msg in (_text_msg("user", f"question {n}"), _text_msg("assistant", f"answer {n}"))
]

_SEGMENTS = {"a0764c30-d9b6-57fb-a0ea-c0b1a04c9f50": _SIX}


async def test_history_open_skips_old_tool_batches(tmp_path, monkeypatch):
    """Exercise the on-disk path, including a live tail and multi-run batches."""
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("History", workspace="personal").project_id, title="test")
    cid = chat.chat_id
    await conversation_log.prepare(pcm, chat)
    path = conversation_log._path(pcm, chat)
    with path.open("ab") as out:
        def write(*events):
            out.write(json.dumps(events).encode() + b"\n")

        for i in range(20):
            write({"type": "RUN_STARTED", "runId": str(i), "threadId": cid})
            write(*[{"type": "TOOL_CALL_RESULT", "toolCallId": str(j),
                     "content": "old-batch:" + "x" * 2048} for j in range(64)])
            write({"type": "RUN_FINISHED", "runId": str(i), "threadId": cid})
        write({"type": "RUN_STARTED", "runId": "recent"})
        write({"type": "RUN_FINISHED", "runId": "recent"},
              {"type": "RUN_STARTED", "runId": "live"})
        write({"type": "TEXT_MESSAGE_CONTENT", "messageId": "msg", "delta": "RUN_STARTED"})
        out.write(b'[{"type":"RUN_STARTED"')

    monkeypatch.setattr(pcm._broker, "get", lambda _: SimpleNamespace(done=False))
    loads = json.loads
    decoded = 0

    def track(data, *args, **kwargs):
        nonlocal decoded
        if isinstance(data, bytes) and b"old-batch:" in data[:128]:
            decoded += 1
        return loads(data, *args, **kwargs)

    monkeypatch.setattr(json, "loads", track)
    for offset in (b"0", b"-1"):
        response = await chat_messages(_request(pcm, pcm._config, cid, b"limit=1&activity=summary&offset=" + offset))
        page = loads(response.body)
        assert page["total"] == 22 and page["nextOffset"] == 1
        assert [event["type"] for event in page["events"]] == ["RUN_STARTED", "TEXT_MESSAGE_CONTENT"]
    assert decoded == 0
    previous = await chat_messages(_request(pcm, pcm._config, cid, b"limit=1&offset=1&activity=summary"))
    assert loads(previous.body)["events"][-1] == {"type": "RUN_FINISHED", "runId": "recent"}


async def test_activity_summary_and_revision_bound_detail(tmp_path):
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("History", workspace="personal").project_id, title="test")
    cid = chat.chat_id
    stream = Conversation(cid)
    path = conversation_log._path(pcm, chat)

    async def append(*payloads):
        batch = [event for payload in payloads for event in stream.publish(payload)]
        await asyncio.to_thread(conversation_log._access, pcm, chat, path, batch)

    async def fetch(query):
        return await chat_messages(_request(pcm, pcm._config, cid, query.encode()))

    await append(
        {"type": "user_echo", "text": "prompt", "turn_index": 0},
        {"type": "thinking", "text": "private reasoning"},
        {"type": "text_delta", "text": "Checking."},
        {"type": "tool_use", "tool_name": "Read", "tool_input": "large argument", "tool_use_id": "a"},
        {"type": "tool_result", "tool_use_id": "a", "detail": "large result"},
        {"type": "tool_use", "tool_name": "skill", "tool_input": "pr-review", "tool_use_id": "s"},
        {"type": "tool_result", "tool_use_id": "s", "detail": "large result"},
        {"type": "tool_use", "tool_name": "mcp__calendar__read", "tool_use_id": "m", "tool_input": "large argument"},
        {"type": "tool_result", "tool_use_id": "m", "detail": "large result"},
        {"type": "tool_use", "tool_name": "Write", "tool_use_id": "b", "file_touch": {"file_path": "report.md"}},
        {"type": "tool_result", "tool_use_id": "b", "schedule": {"id": "daily", "action": "create"}},
        {"type": "tool_use", "tool_name": "Shell", "tool_use_id": "c", "shell": True, "tool_input": "command"},
        {"type": "tool_result", "tool_use_id": "c", "output_tail": "shell output"},
        {"type": "tool_use", "tool_name": "Agent", "tool_use_id": "agent", "tool_input": "Inspect changes"},
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "nested", "parent_tool_use_id": "agent",
         "tool_input": "nested argument"},
        {"type": "tool_result", "tool_use_id": "nested", "detail": "nested result"},
        {"type": "tool_result", "tool_use_id": "agent", "subagent_status": "completed"},
        {"type": "text_delta", "text": "Done."},
        {"type": "result", "text": "Checking.Done.", "usage": {"input_tokens": 123}},
    )
    old = json.loads((await fetch("limit=1")).body)["events"]
    compact = await fetch("limit=1&activity=summary")
    events = json.loads(compact.body)["events"]
    assert events[-1] == old[-1] and events[-1]["usage"][0]["inputTokens"] == 123
    assert events[1] == old[1] and events[1]["value"]["text"] == "prompt"
    for text in (b"private reasoning", b"large argument", b"large result", b"shell output", b"command",
                 b"nested argument", b"nested result"):
        assert text in json.dumps(old).encode() and text not in compact.body
    for text in (b"report.md", b"daily", b"activity_count", b"Inspect changes", b"pr-review", b"mcp__calendar__read"):
        assert text in compact.body
    revision = events[0]["ciao"]["activity_revision"]
    query = f"activity_slot=0&revision={revision}"
    await append({"type": "user_echo", "text": "next"}, {"type": "result", "text": "failure", "is_error": True})
    assert json.loads((await fetch(query)).body) == {"events": old, "revision": revision}
    assert json.loads((await fetch("limit=1&offset=1&activity=summary")).body)["events"] == events
    assert json.loads((await fetch("limit=1&activity=summary")).body)["events"][-1]["type"] == "RUN_ERROR"
    assert (await fetch(query.replace("slot=0", "slot=1"))).status_code == 409
    assert (await fetch(query.replace("slot=0", "slot=-1"))).status_code == 404
    assert (await fetch(query + "bad")).status_code == 400
    project = pcm.get_project(chat.project_id)
    project.workspace = "other"
    assert (await fetch(query)).status_code == 404
    project.workspace = "personal"
    chat.conversation_generation = "replacement"
    assert (await fetch(query)).status_code == 404


def test_activity_summary_leaves_live_run_intact():
    stream = Conversation("chat")
    run = stream.publish({"type": "thinking", "text": "still streaming"})
    page = _messages_json_response(QueryParams("limit=1"), [], chat_id="chat", runs=[run], history_key="key")
    assert json.loads(page.body)["events"] == run


@pytest.mark.parametrize("parent_field", ["subagentRunId", "parent_tool_use_id"])
def test_only_run_with_external_child_tool_needs_full_replay(parent_field):
    stream = Conversation("chat")

    def run(*payloads):
        return [event for payload in (*payloads, {"type": "result", "text": "Done."})
                for event in stream.publish(payload)]

    first = run(
        {"type": "tool_use", "tool_name": "Agent", "tool_use_id": "bg", "tool_input": "Inspect"},
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "local", "parent_tool_use_id": "bg",
         "tool_input": "local.md"},
        {"type": "tool_result", "tool_use_id": "bg", "background": True},
    )
    later = run(
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "child", "parent_tool_use_id": "bg",
         "tool_input": "child.md"},
        {"type": "text_delta", "text": "Checking.", "phase": "commentary"},
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "main", "tool_input": "main.md"},
        {"type": "tool_use", "tool_name": "skill", "tool_use_id": "skill", "tool_input": "review"},
        {"type": "tool_use", "tool_name": "Write", "tool_use_id": "write",
         "file_touch": {"file_path": "report.md", "action": "created"}},
    )
    child = next(e for e in later if e["type"] == "TOOL_CALL_START")
    if parent_field == "subagentRunId":
        child["ciao"].pop("parent_tool_use_id")
    else:
        child.pop("subagentRunId")
    # Status-only updates carry no tool row that could shift an ordinal.
    last = run(
        {"type": "tool_result", "tool_use_id": "bg", "subagent_status": "completed"},
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "last", "tool_input": "last.md"},
    )
    response = _messages_json_response(QueryParams("limit=3"), [], chat_id="chat",
                                       runs=[first, later, last], history_key="key")
    events = json.loads(response.body)["events"]
    starts = [i for i, event in enumerate(events) if event["type"] == "RUN_STARTED"]
    assert len(starts) == 3
    assert events[starts[1]:starts[2]] == later
    assert all(events[starts[i]]["ciao"]["activity_revision"] for i in (0, 2))
    assert b"local.md" not in response.body and b"last.md" not in response.body


@pytest.mark.parametrize("finished", [True, False])
def test_intact_run_drops_child_prose_and_joins_deltas(finished):
    """A run kept whole for its tools must not ship text history never renders."""
    stream = Conversation("chat")
    payloads = [
        {"type": "tool_use", "tool_name": "Read", "tool_use_id": "child", "parent_tool_use_id": "earlier",
         "tool_input": "child.md"},
        *({"type": "thinking", "text": f"child-{n} ", "parent_tool_use_id": "earlier"} for n in range(5)),
        *({"type": "thinking", "text": f"main-{n} "} for n in range(5)),
        *({"type": "text_delta", "text": f"word-{n} "} for n in range(5)),
    ]
    if finished:
        payloads.append({"type": "result", "text": "Done."})
    run = [event for payload in payloads for event in stream.publish(payload)]
    before = json.dumps(run)
    response = _messages_json_response(QueryParams("limit=1"), [], chat_id="chat", runs=[run], history_key="key")
    events = json.loads(response.body)["events"]
    assert b"child-" not in response.body and b"child.md" in response.body
    assert [e["delta"] for e in events if e["type"] == "REASONING_MESSAGE_CONTENT"] == ["main-0 main-1 main-2 main-3 main-4 "]
    assert [e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT"] == ["word-0 word-1 word-2 word-3 word-4 "]
    assert json.dumps(run) == before


@pytest.mark.parametrize("local_wrapper", [True, False])
def test_workflow_child_replay_needs_its_wrapper(local_wrapper):
    stream = Conversation("chat")
    run = stream.publish({"type": "user_echo", "text": "Check"})
    if local_wrapper:
        run += stream.publish({"type": "tool_use", "tool_name": "Workflow", "tool_use_id": "wf"})
    run += stream.publish({"type": "tool_use", "tool_name": "Agent", "tool_use_id": "agent",
                           "workflow_tool_use_id": "wf"})
    run += stream.publish({"type": "tool_use", "tool_name": "Read", "tool_use_id": "nested",
                           "parent_tool_use_id": "agent", "tool_input": "nested.md"})
    run += stream.publish({"type": "tool_use", "tool_name": "Read", "tool_use_id": "main", "tool_input": "main.md"})
    run += stream.publish({"type": "result", "text": "Done."})
    response = _messages_json_response(QueryParams("limit=1"), [], chat_id="chat", runs=[run], history_key="key")
    if local_wrapper:
        assert b"activity_revision" in response.body and b"main.md" not in response.body
        assert b"nested.md" in response.body
    else:
        assert json.loads(response.body)["events"] == run


def test_only_visible_thinking_rows_are_pruned() -> None:
    class OffPageText(str):
        def __len__(self):
            raise AssertionError("measured off-page thinking")

    hidden = {"tool_name": "_thinking", "content": OffPageText("hidden")}
    visible = {"tool_name": "_thinking", "content": "x" * 10000}
    rows = [hidden, visible, hidden]
    page = json.loads(_messages_json_response(QueryParams("limit=1&offset=1"), rows, chat_id="c", runs=[]).body)
    assert page["events"][0]["messages"][0]["ciao"]["i"] == 1
    assert page["events"][0]["messages"][0]["ciao"]["lazy"] is True
    assert "i" not in visible


async def test_requested_send_receipts_use_chat_ownership_not_transcript_text(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("receipts", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="accepted")
    other = pcm.create_chat(project.project_id, title="unrelated")
    other.record_send_id(0, "elsewhere")
    for turn in range(SEND_ID_HISTORY_TURNS + 1):
        chat.record_send_id(turn, f"send-{turn}")
    chat.record_send_ids(SEND_ID_HISTORY_TURNS, ["combined", "also-combined"])
    chat.pending_queue = [{"id": "q", "text": "not yet sent", "send_id": "waiting", "images": []}]
    pcm._save()
    pcm = _make_manager(tmp_path)  # a reconnect after restart still sees retained owners
    query = b"limit=1&send_id=send-0&send_id=combined&send_id=also-combined&send_id=waiting&send_id=elsewhere"
    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id, query))
    assert json.loads(response.body)["send_receipts"] == {
        "combined": {"turn_index": SEND_ID_HISTORY_TURNS},
        "also-combined": {"turn_index": SEND_ID_HISTORY_TURNS},
        "waiting": {"pending": True},
    }
    assert response.headers["cache-control"] == "no-store"
    overflow = b"limit=1" + b"&send_id=waiting" * (MAX_SEND_IDS_PER_TURN + 1)
    assert (await chat_messages(_request(pcm, pcm._config, chat.chat_id, overflow))).status_code == 400


@pytest.mark.asyncio
async def test_no_params_returns_bare_event_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Legacy shape", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="legacy-shape")
    chat.session_id = "a0764c30-d9b6-57fb-a0ea-c0b1a04c9f50"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: _SEGMENTS[session_id])

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    events = json.loads(response.body.decode())
    assert [event["type"] for event in events] == ["MESSAGES_SNAPSHOT"]
    rows = events[0]["messages"]
    assert len({row["id"] for row in rows}) == 6

    assert isinstance(rows, list)
    assert [r["content"] for r in rows] == [
        "question 0", "answer 0", "question 1", "answer 1",
        "question 2", "answer 2",
    ]
    assert all("i" not in r and "lazy" not in r for r in rows)


@pytest.mark.asyncio
async def test_envelope_serves_newest_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Envelope tail", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="envelope-tail")
    chat.session_id = "a0764c30-d9b6-57fb-a0ea-c0b1a04c9f50"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: _SEGMENTS[session_id])

    response = await chat_messages(
        _request(pcm, pcm._config, chat.chat_id, b"limit=2")
    )
    body = json.loads(response.body.decode())

    assert body["total"] == 6
    assert body["offset"] == 0
    assert body["limit"] == 2
    assert body["hasMore"] is True
    assert body["nextOffset"] == 2
    # Newest end first window: the last two rows of the conversation.
    messages = body["events"][0]["messages"]
    assert [item["ciao"]["i"] for item in messages] == [4, 5]
    assert [item["content"] for item in messages] == ["question 2", "answer 2"]


@pytest.mark.asyncio
async def test_envelope_older_page_ends_with_has_more_false(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Envelope older", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="envelope-older")
    chat.session_id = "a0764c30-d9b6-57fb-a0ea-c0b1a04c9f50"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: _SEGMENTS[session_id])

    response = await chat_messages(
        _request(pcm, pcm._config, chat.chat_id, b"offset=2&limit=8")
    )
    body = json.loads(response.body.decode())

    assert [item["ciao"]["i"] for item in body["events"][0]["messages"]] == [0, 1, 2, 3]
    assert body["hasMore"] is False
    assert body["nextOffset"] is None


_LONG_THINKING = "x" * 1200


@pytest.mark.asyncio
async def test_envelope_prunes_long_thinking_with_lazy_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    segments = {"c37504ee-ea4d-5ce3-ac0b-f2b7770024ad": [_thinking_msg(_LONG_THINKING)]}
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Lazy think", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="lazy-think")
    chat.session_id = "c37504ee-ea4d-5ce3-ac0b-f2b7770024ad"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: segments[session_id])

    response = await chat_messages(
        _request(pcm, pcm._config, chat.chat_id, b"limit=10")
    )
    body = json.loads(response.body.decode())
    message = body["events"][0]["messages"][0]
    row = {**message["ciao"], "content": message["content"]}

    assert row["tool_name"] == "_thinking"
    assert row["lazy"] is True
    assert row["full_length"] == 1200
    assert "chars hidden" in row["content"]
    assert len(row["content"]) < 1200

    # Unpaginated snapshots stay verbatim: no pruning, no lazy flag.
    legacy = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    rows = json.loads(legacy.body.decode())[0]["messages"]
    assert rows[0]["content"] == _LONG_THINKING
    assert "lazy" not in rows[0]


@pytest.mark.asyncio
async def test_part_endpoint_returns_unpruned_row_by_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    segments = {
        "11b90425-0ba2-53f3-a491-345fb428c0cf": [_text_msg("user", "go"), _thinking_msg(_LONG_THINKING)],
    }
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Part fetch", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="part-fetch")
    chat.session_id = "11b90425-0ba2-53f3-a491-345fb428c0cf"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: segments[session_id])

    response = await chat_message_part(
        _part_request(pcm, pcm._config, chat.chat_id, b"i=1")
    )
    row = json.loads(response.body.decode())

    assert row["i"] == 1
    assert row["tool_name"] == "_thinking"
    assert row["content"] == _LONG_THINKING
    assert "lazy" not in row


@pytest.mark.asyncio
async def test_part_endpoint_rejects_bad_indices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    segments = {"6dd33e63-cbbc-50a8-a09e-bd803417c72a": [_text_msg("user", "only one")]}
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Part bounds", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="part-bounds")
    chat.session_id = "6dd33e63-cbbc-50a8-a09e-bd803417c72a"
    pcm._save()
    monkeypatch.setattr("ciao.transcripts.get_session_messages", lambda session_id, directory: segments[session_id])

    missing = await chat_message_part(
        _part_request(pcm, pcm._config, chat.chat_id, b"i=99")
    )
    assert missing.status_code == 404

    invalid = await chat_message_part(
        _part_request(pcm, pcm._config, chat.chat_id, b"i=abc")
    )
    assert invalid.status_code == 400


async def test_append_before_read_migrates_once_and_recovers_torn_batch(tmp_path, monkeypatch):
    from ciao.web import conversation_log, transcript_service

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Migration", workspace="personal").project_id, title="old")
    chat.handover_messages = [{"role": "user", "content": "before", "turn_index": 0}]
    pcm._save()
    cid = chat.chat_id
    start = {"type": "RUN_STARTED", "threadId": cid, "runId": "r"}
    text = {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "go"}
    finish = {"type": "RUN_FINISHED", "threadId": cid, "runId": "r"}
    conversation_log.append_events(cid, [
        {**start, "input": {"password": "forbidden"}},
        {"type": "CUSTOM", "name": "permission", "value": "forbidden"},
        {"type": "RAW", "event": "forbidden"},
        text, text,
    ])
    await conversation_log.history(pcm, chat)
    log, = (tmp_path / ".runtime" / "conversations").glob("*.jsonl")
    assert b"forbidden" not in log.read_bytes()
    assert log.stat().st_mode & 0o077 == 0
    with log.open("ab") as output:
        output.write(b'[{"type":"TEXT_MESSAGE_')
    pcm = _make_manager(tmp_path)
    assert pcm.get_chat(cid).handover_messages[0]["content"] == "before"
    monkeypatch.setattr(transcript_service, "_assemble_chat_messages", lambda *_: pytest.fail("remigrated"))
    conversation_log.append_events(cid, [finish])
    events = json.loads((await chat_messages(_request(pcm, pcm._config, cid))).body)
    assert events[0]["messages"][0]["content"] == "before"
    assert events[0]["messages"][0]["ciao"]["turn_index"] == 0
    assert events[1:] == [start, text, text, finish]
    page = json.loads((await chat_messages(_request(pcm, pcm._config, cid, b"limit=1"))).body)
    assert page["events"] == events[1:]
    assert page["nextOffset"] == 1
    pcm.get_chat(cid).archived = True
    conversation_log.append_events(cid, [text])
    assert json.loads((await chat_messages(_request(pcm, pcm._config, cid))).body) == events
    assert pcm.delete_chat(cid)
    await conversation_log.flush()
    assert not log.exists()


async def test_archive_migration_rejects_symlink_and_foreign_workspace(tmp_path):
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Mine", workspace="personal")
    foreign = tmp_path / "other" / "Logs" / "Chats" / "foreign.md"
    foreign.parent.mkdir(parents=True)
    from tests.test_chat_messages_archived import _TRANSCRIPT
    foreign.write_text(_TRANSCRIPT)
    for symbolic in (True, False):
        chat = pcm.create_chat(project.project_id, title="Archive")
        archive = pcm._config.chats_root(project.workspace) / chat.chat_id / "claude" / "turn.md"
        archive.parent.mkdir(parents=True)
        archive.symlink_to(foreign)
        chat.archived = True
        chat.archive_path = str(archive if symbolic else foreign)
        response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
        assert b"archived chat" not in response.body


async def test_new_session_resets_events_and_tool_credentials_stay_out(tmp_path):
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Test", workspace="personal").project_id, title="Tool")
    args = '{"password":"forbidden","file":"notes.md"}'
    conversation_log.append_events(chat.chat_id, [
        {"type": "TOOL_CALL_START", "toolCallId": "t", "toolCallName": "Read", "ciao": {"tool_input": args}},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "t", "delta": args},
        {"type": "TOOL_CALL_END", "toolCallId": "t"},
    ])
    await conversation_log.history(pcm, chat)
    log, = (tmp_path / ".runtime" / "conversations").glob("*.jsonl")
    assert b"forbidden" not in log.read_bytes()
    events = json.loads((await chat_messages(_request(pcm, pcm._config, chat.chat_id))).body)
    assert json.loads(events[1]["delta"])["file"] == "notes.md"
    pcm.new_session(chat.chat_id)
    await conversation_log.flush()
    assert not log.exists()
    assert json.loads((await chat_messages(_request(pcm, pcm._config, chat.chat_id))).body) == []


@pytest.mark.parametrize("separate_batches", [True, False])
async def test_fragmented_arguments_scrubbed_before_any_write(tmp_path, separate_batches):
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Fragments", workspace="personal").project_id, title="Tool")
    fragments = ['{"api', 'Key":"forbidden-first', '-forbidden-second","file":"notes.md"}']
    frames = [
        {"type": "TOOL_CALL_START", "toolCallName": "Read", "toolCallId": "t",
         "rawEvent": {"text": "forbidden-copy"},
         "ciao": {"tool_input": "".join(fragments), "rawEvent": "forbidden-raw",
                  "arguments": "forbidden-other", "parent_tool_use_id": "parent"}},
        *[{"type": "TOOL_CALL_ARGS", "toolCallId": "t", "delta": fragment,
           "rawEvent": fragment, "ciao": {"tool_input": fragment, "delta": fragment}}
          for fragment in fragments],
        {"type": "TOOL_CALL_END", "toolCallId": "t"},
    ]
    for batch in ([[event] for event in frames] if separate_batches else [frames]):
        conversation_log.append_events(chat.chat_id, batch)
        await conversation_log.history(pcm, chat)
        log, = (tmp_path / ".runtime" / "conversations").glob("*.jsonl")
        assert b"forbidden" not in log.read_bytes()
    events = json.loads((await chat_messages(_request(pcm, pcm._config, chat.chat_id))).body)
    assert events[0]["ciao"] == {"parent_tool_use_id": "parent"}
    assert json.loads("".join(e["delta"] for e in events if e["type"] == "TOOL_CALL_ARGS")) == {"file": "notes.md"}
    assert frames[1]["delta"] == fragments[0]


async def test_crashed_run_flushes_partial_response_before_next_turn(tmp_path):
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Partial", workspace="personal").project_id, title="Crash")
    cid = chat.chat_id
    start = {"type": "RUN_STARTED", "threadId": cid, "runId": "first"}
    conversation_log.append_events(cid, [
        start,
        {"type": "TEXT_MESSAGE_START", "messageId": "m", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "partial"},
    ])
    pcm = _make_manager(tmp_path)
    events = json.loads((await chat_messages(_request(pcm, pcm._config, cid))).body)
    assert events[-1]["type"] == "RUN_FINISHED"
    assert events[-1]["outcome"] == {"type": "cancelled"}
    assert events[-1]["runId"] == "first"
    conversation_log.append_events(cid, [{**start, "runId": "second"}])
    again = json.loads((await chat_messages(_request(pcm, pcm._config, cid))).body)
    assert again[:len(events)] == events
    assert again[len(events)]["runId"] == "second"


async def test_active_broker_replay_preserves_events_and_omits_controls(tmp_path):
    from ciao.web.chat_broker import ChatStream

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Live", workspace="personal").project_id, title="Live")
    stream = ChatStream()
    pcm._broker.register(chat.chat_id, stream)
    stream.publish({"type": "queue_state", "queue": [{"text": "forbidden"}]})
    stream.publish({"type": "user_echo", "text": "hi", "turn_index": 0})
    stream.publish({"type": "text_delta", "text": "hello"})
    request = _request(pcm, pcm._config, chat.chat_id)
    partial = json.loads((await chat_messages(request)).body)
    assert [event["type"] for event in partial] == [
        "RUN_STARTED", "CUSTOM", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT",
    ]
    stream.publish({"type": "result", "text": "hello", "usage": {"input_tokens": 1}})
    stream.finish()
    events = json.loads((await chat_messages(request)).body)
    assert events == [event async for event in stream.conversation_events()
                      if event.get("name") != "ciao.queue_state"]
    assert json.loads((await chat_messages(request)).body) == events


async def test_unavailable_archive_can_be_restored_without_losing_native_tail(tmp_path):
    from tests.test_chat_messages_archived import _TRANSCRIPT
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Restore", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Restore")
    archive = pcm._config.chats_root(project.workspace) / chat.chat_id / "claude" / "turn.md"
    archive.parent.mkdir(parents=True)
    chat.archived = True
    chat.archive_path = str(archive)
    chat.handover_messages = [{"role": "user", "content": "seed"}]
    req = _request(pcm, pcm._config, chat.chat_id)
    assert b"seed" in (await chat_messages(req)).body
    chat.archived = False
    event = {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "later"}
    conversation_log.append_events(chat.chat_id, [event])
    await conversation_log.flush()
    chat.archived = True
    archive.write_text(_TRANSCRIPT)
    body = json.loads((await chat_messages(req)).body)
    assert len(body[0]["messages"]) == 5
    assert body[1:] == [event]
    archive.unlink()
    assert json.loads((await chat_messages(req)).body) == body


async def test_publish_batches_off_loop_across_event_loops(tmp_path, monkeypatch):
    import asyncio
    import threading
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Threads", workspace="personal").project_id, title="Batch")
    entered, release = threading.Event(), threading.Event()
    calls = []
    real = conversation_log._migrate
    main = threading.get_ident()

    def slow(*args):
        assert threading.get_ident() != main
        entered.set()
        assert release.wait(5)
        return real(*args)

    def record(handle):
        calls.append(threading.get_ident())
        return repair(handle)

    repair = conversation_log._repair_tail
    monkeypatch.setattr(conversation_log, "_migrate", slow)
    monkeypatch.setattr(conversation_log, "_repair_tail", record)
    def publish(i):
        event = {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": str(i)}
        conversation_log.append_events(chat.chat_id, [event])
        event["delta"] = "mutated"

    try:
        publish(0)
        assert await asyncio.to_thread(entered.wait, 2)
        for i in range(1, 100):
            publish(i)
        async def other_loop():
            publish(100)
        await asyncio.to_thread(asyncio.run, other_loop())
    finally:
        release.set()
    _, runs = await conversation_log.history(pcm, chat)
    assert [event["delta"] for event in runs[0]] == list(map(str, range(101)))
    assert len(calls) <= 2 and main not in calls


async def test_write_failure_is_visible_and_reset_clears_failure(tmp_path, monkeypatch, caplog):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Errors", workspace="personal").project_id, title="Errors")
    def fail(_):
        raise OSError("sensitive path")
    with monkeypatch.context() as patch:
        patch.setattr(conversation_log, "_repair_tail", fail)
        conversation_log.append_events(chat.chat_id, [{"type": "RUN_ERROR", "message": "secret value"}])
        with pytest.raises(OSError, match="conversation"):
            await conversation_log.history(pcm, chat)
        assert (await chat_messages(_request(pcm, pcm._config, chat.chat_id))).status_code == 503
    assert "OSError" in caplog.text
    assert "sensitive path" not in caplog.text and "secret value" not in caplog.text
    # The refused events were kept, so the history is whole once the disk accepts them.
    _, batches = await conversation_log.history(pcm, chat)
    assert [event["message"] for batch in batches for event in batch] == ["secret value"]
    pcm.new_session(chat.chat_id)
    assert await conversation_log.history(pcm, chat) == ([], [])


async def test_reset_and_delete_ordered_behind_inflight_io(tmp_path, monkeypatch):
    import asyncio
    import threading
    from ciao.web import conversation_log

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Lifecycle", workspace="personal").project_id, title="Reset")
    entered, release = threading.Event(), threading.Event()
    repair = conversation_log._repair_tail
    def blocked(handle):
        entered.set()
        assert release.wait(5)
        return repair(handle)
    monkeypatch.setattr(conversation_log, "_repair_tail", blocked)
    frame = {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "old"}
    try:
        conversation_log.append_events(chat.chat_id, [frame])
        assert await asyncio.to_thread(entered.wait, 2)
        pcm.new_session(chat.chat_id)
        conversation_log.append_events(chat.chat_id, [{**frame, "delta": "new"}])
    finally:
        release.set()
    assert await conversation_log.history(pcm, chat) == ([], [[{**frame, "delta": "new"}]])
    conversation_log.append_events(chat.chat_id, [frame])
    pcm.delete_chat(chat.chat_id)
    await conversation_log.flush()
    assert not list((tmp_path / ".runtime" / "conversations").glob("*.jsonl"))


def test_hyphenated_nonmatch_and_credential_suffix():
    from ciao.web.conversation_log import _clean
    text = "a-" * 100_000 + " example"
    assert _clean(text) == text
    assert "forbidden" not in _clean("service-token=forbidden")


async def test_first_publish_excludes_its_turn_from_delayed_migration(tmp_path, monkeypatch):
    from ciao.web import conversation_log, transcript_service

    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Race", workspace="personal").project_id, title="Race")
    async def assembled(*_):
        return [{"role": "user", "turn_index": 0, "content": "old"},
                {"role": "assistant", "content": "old answer"},
                {"role": "user", "turn_index": 1, "content": "new"},
                {"role": "assistant", "content": "new answer"}]
    monkeypatch.setattr(transcript_service, "_assemble_chat_messages", assembled)
    echo = {"type": "CUSTOM", "name": "ciao.user_echo", "value": {"turn_index": 1, "text": "new"}}
    conversation_log.append_events(chat.chat_id, [echo])
    rows, runs = await conversation_log.history(pcm, chat)
    assert [row["content"] for row in rows] == ["old", "old answer"]
    assert runs == [[echo]]


@pytest.mark.parametrize("temporary", [None, b"", b"\xff"])
async def test_temporarily_unreadable_archive_retries_across_restart(tmp_path, temporary):
    from tests.test_chat_messages_archived import _TRANSCRIPT
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Missing", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Missing")
    archive = pcm._config.chats_root(project.workspace) / chat.chat_id / "claude" / "turn.md"
    archive.parent.mkdir(parents=True)
    chat.archived = True
    chat.archive_path = str(archive)
    pcm._save()
    if temporary is not None:
        archive.write_bytes(temporary)
    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    assert json.loads(response.body) == []
    archive.write_text(_TRANSCRIPT)
    pcm = _make_manager(tmp_path)
    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    assert len(json.loads(response.body)[0]["messages"]) == 4


async def test_saturated_writer_and_reset_wait_for_capacity(tmp_path, monkeypatch):
    import asyncio
    import threading
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Saturation", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Saturation")
    await conversation_log.flush()
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(conversation_log, "_slots", slots)
    for fn, args in [
        (conversation_log.append_events, (chat.chat_id, [{"type": "RUN_ERROR", "message": "oops"}])),
        (conversation_log.forget, (pcm, chat)),
    ]:
        assert slots.acquire(False)
        operation = asyncio.create_task(asyncio.to_thread(fn, *args))
        try:
            await asyncio.sleep(0.02)
            assert not operation.done()
            assert (await chat_messages(_request(pcm, pcm._config, chat.chat_id))).status_code == 503
        finally:
            slots.release()
        await asyncio.wait_for(operation, 2)
        assert await asyncio.to_thread(slots.acquire, True, 2)
        slots.release()
    assert not conversation_log._path(pcm, chat).exists()
    assert slots.acquire(False)
    prep = asyncio.create_task(conversation_log.prepare(pcm, chat))
    try:
        await asyncio.sleep(0.02)
        assert not prep.done()
    finally:
        slots.release()
        await asyncio.wait_for(prep, 2)
    assert conversation_log._path(pcm, chat).exists()


async def test_prepare_and_generation_fence(tmp_path, monkeypatch):
    from ciao.web import conversation_log, transcript_service
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Generation", workspace="personal").project_id, title="Gen")
    chat.handover_messages = [{"role": "user", "content": "old"}]
    await conversation_log.prepare(pcm, chat)
    old = conversation_log._path(pcm, chat)
    with monkeypatch.context() as patch:
        patch.setattr(transcript_service, "_assemble_chat_messages", lambda *_: pytest.fail("read twice"))
        await conversation_log.prepare(pcm, chat)
    conversation_log.forget(pcm, chat)
    chat.handover_messages = []
    chat.conversation_generation = "next"
    assert old != conversation_log._path(pcm, chat)
    await conversation_log.prepare(pcm, chat)
    assert not old.exists()
    assert await conversation_log.history(pcm, chat) == ([], [])


async def test_streaming_credentials_and_history_controls(tmp_path):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Credentials", workspace="personal").project_id, title="Secret")
    cid = chat.chat_id
    controls = [
        {"type": "CUSTOM", "name": "ciao.prompt_cancelled", "value": {"turn_index": 1}},
        {"type": "CUSTOM", "name": "ciao.handover", "value": {"content": "continuing"}},
    ]
    conversation_log.append_events(cid, controls)
    for kind in ("TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT"):
        for text in ("Bea", "rer ", "forbidden", "more-hidden", "\n", "forbidden" * 6):
            conversation_log.append_events(cid, [{"type": kind, "messageId": kind, "delta": text}])
    for text in ("forbidden" * 6, "\n", "Bearer ", "forbidden", "\n", "sk-proj-forbidden123"):
        conversation_log.append_events(cid, [{"type": "TOOL_CALL_RESULT", "toolCallId": "t",
                                               "content": text, "ciao": {"output_tail": text}}])
    _, runs = await conversation_log.history(pcm, chat)
    assert runs[0][:2] == controls
    raw = conversation_log._path(pcm, chat).read_bytes()
    assert b"forbidden" not in raw and b"more-hidden" not in raw


async def test_first_handover_marker_is_replayed_once_without_provider_context(tmp_path):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Switch", workspace="personal").project_id, title="Provider")
    marker = {"role": "system", "origin": "handover", "content": "Switch"}
    chat.handover_messages = [{"role": "user", "content": "previous"}, {**marker, "sent_context": "private"}]
    event = {"type": "CUSTOM", "name": "ciao.handover", "value": marker}
    conversation_log.append_events(chat.chat_id, [event])
    rows, runs = await conversation_log.history(pcm, chat)
    assert rows == [{"role": "user", "content": "previous"}]
    assert runs == [[event]]
    assert b"private" not in conversation_log._path(pcm, chat).read_bytes()


async def test_only_valid_top_level_protocol_ids_bypass_redaction(tmp_path):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("IDs", workspace="personal").project_id, title="IDs")
    good = "0123456789abcdef" * 4
    bad = {"runId": {"password": "forbidden"}, "messageId": [{"cookie": "forbidden"}],
           "toolCallId": "Bearer forbidden"}
    chat.handover_messages = [{"role": "user", "content": "previous", "extra": bad}]
    conversation_log.append_events(chat.chat_id, [
        {"type": "RUN_STARTED", "threadId": chat.chat_id, "runId": good},
        {"type": "TOOL_CALL_ARGS", "toolCallId": good, "delta": json.dumps(bad)},
        {"type": "RUN_ERROR", "message": "oops", "ciao": {"turn_index": 7, "schedule": bad}},
        {"type": "RUN_FINISHED", "threadId": chat.chat_id, "runId": {"password": "forbidden"},
         "result": bad},
    ])
    _, runs = await conversation_log.history(pcm, chat)
    assert b"forbidden" not in conversation_log._path(pcm, chat).read_bytes()
    assert runs[0][0]["runId"] == runs[0][1]["toolCallId"] == good
    assert runs[0][2]["ciao"]["turn_index"] == 7


@pytest.mark.parametrize("kind", ["TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT", "TOOL_CALL_RESULT"])
async def test_json_secret_never_reaches_disk_even_before_closing_brace(tmp_path, kind):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("JSON", workspace="personal").project_id, title="JSON")
    await conversation_log.prepare(pcm, chat)
    log = conversation_log._path(pcm, chat)
    for fragment in ('prefix ', '{', '"coo', 'kie":"', 'forbidden', 'fragment', '", "ok":',
                     '"visible } text", "nested": {"runId":{"password":"forbidden"}}', '} suffix'):
        event = {"type": kind, "messageId": "m", "delta": fragment}
        if kind == "TOOL_CALL_RESULT":
            event = {"type": kind, "toolCallId": "t", "content": fragment,
                     "ciao": {"output_tail": fragment}}
        conversation_log.append_events(chat.chat_id, [event])
        await conversation_log.flush()
        assert b"forbidden" not in log.read_bytes()
        assert b"fragment" not in log.read_bytes()
    assert b"visible } text" in log.read_bytes()
    assert b"suffix" in log.read_bytes()


async def test_buffered_safe_json_and_code_keep_original_format(tmp_path):
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Code", workspace="personal").project_id, title="Code")
    parts = ['function f() {', '\n  return ', '{"a":', '"b"}', ';\n}']
    for text in parts:
        conversation_log.append_events(chat.chat_id, [
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": text},
        ])
    _, runs = await conversation_log.history(pcm, chat)
    assert "".join(event["delta"] for event in runs[0]) == "".join(parts)


async def test_saturated_queue_still_coalesces_without_waiting(tmp_path, monkeypatch):
    import asyncio
    import threading
    from ciao.web import conversation_log
    pcm = _make_manager(tmp_path)
    chat = pcm.create_chat(pcm.create_project("Coalesce", workspace="personal").project_id, title="Batch")
    await conversation_log.flush()
    monkeypatch.setattr(conversation_log, "_slots", threading.BoundedSemaphore(2))
    entered, release = threading.Event(), threading.Event()
    original = conversation_log._repair_tail
    def block(handle):
        entered.set()
        assert release.wait(5)
        original(handle)
    monkeypatch.setattr(conversation_log, "_repair_tail", block)
    def publish(text):
        conversation_log.append_events(chat.chat_id, [
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": text},
        ])
    try:
        publish("a")
        assert await asyncio.to_thread(entered.wait, 2)
        publish("b")
        await asyncio.wait_for(asyncio.to_thread(publish, "c"), 1)
    finally:
        release.set()
    await conversation_log.prepare(pcm, chat)
    _, runs = await conversation_log.history(pcm, chat)
    assert [event["delta"] for event in runs[0]] == ["a", "b", "c"]
