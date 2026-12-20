"""Tests for stitching /messages history across a mid-conversation SDK
session rotation (autocompact, or a resume-failure fallback that forks a
new session).

Context: the CLI can start a brand-new SDK session file mid-conversation
without any explicit user action. Each session file only holds the turns
written after it started, so once ciaobot's tracked `session_id` rotates,
the earlier turns become invisible in the PWA even though they're still on
disk under the old session_id — unless `/messages` walks the full
`previous_session_ids` lineage instead of reading only the current one.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.requests import Request

from ciao.config import CiaoConfig
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.project_chats import ProjectChatManager
from ciao.web.routes_api import chat_messages
from tests.history_snapshot import snapshot_rows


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
    def __init__(self, type_: str, content: str) -> None:
        self.type = type_
        self.message = {"role": type_, "content": [{"type": "text", "text": content}]}


def _request(pcm: ProjectChatManager, config: CiaoConfig, chat_id: str) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": f"/api/chats/{chat_id}/messages",
        "headers": [],
        "path_params": {"chat_id": chat_id},
        "app": SimpleNamespace(
            state=SimpleNamespace(project_chat_manager=pcm, config=config),
        ),
    }
    return Request(scope)


_SEGMENTS = {
    "46ebb681-ac37-5a9b-8fcf-a938423f292c": [
        _Msg("user", "what should we build first"),
        _Msg("assistant", "let's start with the backend"),
    ],
    "9e473bb3-e1e6-5203-9611-a951d9317fe6": [
        _Msg("user", "This session is being continued from a previous conversation"),
        _Msg("assistant", "continuing: backend is done, testing now"),
    ],
}


@pytest.mark.asyncio
async def test_messages_stitches_history_across_session_rotation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A chat that rotated through an older session_id must still render the
    older segment's turns ahead of the current session's, in order.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Rotation test", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="rotation-test")
    chat.previous_session_ids = ["46ebb681-ac37-5a9b-8fcf-a938423f292c"]
    chat.session_id = "9e473bb3-e1e6-5203-9611-a951d9317fe6"
    pcm._save()

    fake_sdk = SimpleNamespace(
        get_session_messages=lambda session_id, directory: _SEGMENTS[session_id]
    )
    monkeypatch.setattr("ciao.transcripts.get_session_messages", fake_sdk.get_session_messages)

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    payload = response.body.decode()
    rows = snapshot_rows(json.loads(payload))

    old_pos = payload.index("what should we build first")
    new_pos = payload.index("continuing: backend is done")
    assert old_pos < new_pos, payload
    assert '"content":"let\'s start with the backend"' in payload
    assert not any(row.get("origin") == "compaction" for row in rows)
    assert any(
        row.get("role") == "user"
        and row.get("content") == "This session is being continued from a previous conversation"
        for row in rows
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "recap",
    [
        "  No response requested.  ",
        " <task-notification>\n<task-id>agent-1</task-id>\n</task-notification> ",
    ],
)
async def test_flagged_compaction_precedes_user_filters_and_keeps_turn_indices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, recap: str
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Compaction ordering", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="compaction-ordering")
    chat.session_id = "06f5c971-b66c-58b8-be7d-45da8579389b"
    pcm._save()

    compact = SimpleNamespace(
        type="user",
        uuid="compact-summary",
        message={"role": "user", "content": recap, "isCompactSummary": True},
    )
    fake_sdk = SimpleNamespace(
        get_session_messages=lambda _session_id, directory=None: [
            compact,
            _Msg("user", "next human turn"),
        ]
    )
    monkeypatch.setattr("ciao.transcripts.get_session_messages", fake_sdk.get_session_messages)

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    rows = snapshot_rows(json.loads(response.body))

    assert {
        "role": "system",
        "content": recap,
        "origin": "compaction",
    } in rows
    assert not any(row.get("content") == recap and row.get("role") == "user" for row in rows)
    human_rows = [row for row in rows if row.get("role") == "user"]
    assert [(row["content"], row["turn_index"]) for row in human_rows] == [
        ("next human turn", 0)
    ]


@pytest.mark.asyncio
async def test_messages_skips_missing_rotated_segment_without_blanking_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If an older rotated-away session file is gone (pruned, or a remote
    chat opened on a different machine), the current segment must still
    render instead of the whole history going blank.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Rotation missing", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="rotation-missing-test")
    chat.previous_session_ids = ["820c7806-7cb6-5b6c-af50-1b59011e8a8f"]
    chat.session_id = "9e473bb3-e1e6-5203-9611-a951d9317fe6"
    pcm._save()

    def _fake_get(session_id: str, directory: str):
        if session_id == "820c7806-7cb6-5b6c-af50-1b59011e8a8f":
            raise FileNotFoundError("gone")
        return _SEGMENTS[session_id]

    fake_sdk = SimpleNamespace(get_session_messages=_fake_get)
    monkeypatch.setattr("ciao.transcripts.get_session_messages", fake_sdk.get_session_messages)

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    payload = response.body.decode()

    assert '"content":"continuing: backend is done, testing now"' in payload
    assert "what should we build first" not in payload


@pytest.mark.asyncio
async def test_new_session_clears_previous_session_ids(tmp_path: Path) -> None:
    """Starting a fresh session severs the old lineage — it must not leak
    into the brand-new conversation.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Rotation reset", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="rotation-reset-test")
    chat.previous_session_ids = ["46ebb681-ac37-5a9b-8fcf-a938423f292c"]
    chat.session_id = "9e473bb3-e1e6-5203-9611-a951d9317fe6"
    pcm._save()

    pcm.new_session(chat.chat_id)

    assert pcm._chats[chat.chat_id].previous_session_ids == []
    assert pcm._chats[chat.chat_id].session_id == ""


@pytest.mark.asyncio
async def test_get_session_messages_full_traverses_logical_parent_uuid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When a session file contains a compact_boundary with logicalParentUuid,
    get_session_messages_full must walk across the boundary to return both
    pre-compaction and post-compaction turns in chronological order.
    """
    import json
    from ciao.claude_sessions import project_key_for_directory
    from ciao.transcripts import get_session_messages_full

    session_id = "11111111-2222-3333-4444-555555555555"
    key = project_key_for_directory(str(tmp_path))
    project_dir = tmp_path / ".claude" / "projects" / key
    project_dir.mkdir(parents=True, exist_ok=True)
    jsonl_path = project_dir / f"{session_id}.jsonl"

    monkeypatch.setattr(
        "ciao.claude_sessions._get_projects_dir",
        lambda: tmp_path / ".claude" / "projects",
    )

    entries = [
        {
            "type": "user",
            "uuid": "u1",
            "parentUuid": None,
            "sessionId": session_id,
            "message": {"role": "user", "content": "pre-compact question"},
        },
        {
            "type": "assistant",
            "uuid": "a1",
            "parentUuid": "u1",
            "sessionId": session_id,
            "message": {"role": "assistant", "content": "pre-compact answer"},
        },
        {
            "type": "system",
            "subtype": "compact_boundary",
            "uuid": "cb1",
            "parentUuid": None,
            "logicalParentUuid": "a1",
            "sessionId": session_id,
        },
        {
            "type": "user",
            "uuid": "u2",
            "parentUuid": "cb1",
            "isCompactSummary": True,
            "sessionId": session_id,
            "message": {
                "role": "user",
                "content": "A continuation recap with a different opening.",
            },
        },
        {
            "type": "assistant",
            "uuid": "a2",
            "parentUuid": "u2",
            "sessionId": session_id,
            "message": {"role": "assistant", "content": "post-compact answer"},
        },
    ]
    jsonl_path.write_text("\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8")

    # Fetch messages via get_session_messages_full
    messages = get_session_messages_full(session_id, directory=str(tmp_path))
    assert len(messages) == 4
    contents = [
        m.message.get("content") if isinstance(m.message, dict) else m.message
        for m in messages
    ]
    assert contents[0] == "pre-compact question"
    assert contents[1] == "pre-compact answer"
    assert contents[2] == "A continuation recap with a different opening."
    assert contents[3] == "post-compact answer"
    assert messages[2].message["isCompactSummary"] is True

    # Test /messages endpoint rendering
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Compact test", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="compact-test")
    chat.session_id = session_id
    pcm._save()

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    payload = response.body.decode()

    # Pre-compact, summary (as system), and post-compact items must all be present
    assert "pre-compact question" in payload
    assert "pre-compact answer" in payload
    assert "A continuation recap with a different opening." in payload
    assert "post-compact answer" in payload
    assert '"origin":"compaction"' in payload

    # Verify positions: pre-compact < summary < post-compact
    pos_pre = payload.index("pre-compact question")
    pos_sum = payload.index("A continuation recap with a different opening.")
    pos_post = payload.index("post-compact answer")
    assert pos_pre < pos_sum < pos_post


@pytest.mark.asyncio
async def test_flagged_compact_recap_is_hidden_on_the_fallback_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ciao.claude_sessions as sdk_sessions
    from ciao.claude_sessions import project_key_for_directory
    import ciao.transcripts as transcripts

    session_id = "11111111-2222-3333-4444-555555555555"
    project_dir = tmp_path / ".claude" / "projects" / project_key_for_directory(str(tmp_path / "personal"))
    project_dir.mkdir(parents=True, exist_ok=True)
    entries = [
        {
            "type": "user",
            "uuid": "u1",
            "parentUuid": None,
            "sessionId": session_id,
            "message": {"role": "user", "content": "before compact"},
        },
        {
            "type": "user",
            "uuid": "u2",
            "parentUuid": "u1",
            "sessionId": session_id,
            "isCompactSummary": True,
            "message": {"role": "user", "content": "A recap with a new opening."},
        },
        {
            "type": "user",
            "uuid": "u3",
            "parentUuid": "u2",
            "sessionId": session_id,
            "message": {"role": "user", "content": "after compact"},
        },
    ]
    (project_dir / f"{session_id}.jsonl").write_text(
        "\n".join(json.dumps(entry) for entry in entries) + "\n",
        encoding="utf-8",
    )

    fallback_messages = [
        SimpleNamespace(type="user", uuid=entry["uuid"], message=entry["message"])
        for entry in entries
    ]
    monkeypatch.setattr(
        sdk_sessions,
        "_get_projects_dir",
        lambda: tmp_path / ".claude" / "projects",
    )
    monkeypatch.setattr(
        transcripts,
        "get_session_messages",
        lambda _sid, directory=None: fallback_messages,
    )

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Compact fallback", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="compact-fallback")
    chat.session_id = session_id
    pcm._save()

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    rows = snapshot_rows(json.loads(response.body))
    user_rows = [row for row in rows if row.get("role") == "user"]
    assert [(row["content"], row["turn_index"]) for row in user_rows] == [
        ("before compact", 0),
        ("after compact", 1),
    ]
    assert any(
        row.get("role") == "system" and row.get("content") == "A recap with a new opening."
        for row in rows
    )


def test_compaction_metadata_is_lifted_by_uuid_not_duplicate_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ciao.transcripts as transcripts

    raw = json.dumps({
        "type": "user",
        "uuid": "flagged",
        "isCompactSummary": True,
        "message": {"role": "user", "content": "same recap text"},
    })
    monkeypatch.setattr(transcripts, "read_session_file", lambda *_args: raw)
    messages = [
        SimpleNamespace(
            type="user", uuid="flagged",
            message={"role": "user", "content": "same recap text"},
        ),
        SimpleNamespace(
            type="user", uuid="",
            message={"role": "user", "content": "same recap text"},
        ),
    ]

    transcripts._lift_compact_summary_flags(messages, "session", str(tmp_path))

    assert messages[0].message.get("isCompactSummary") is True
    assert "isCompactSummary" not in messages[1].message



@pytest.mark.asyncio
async def test_messages_number_post_handover_turns_after_earlier_ones(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first turn after a provider handover must render with the same
    turn_index its live echo carried. The new session numbers its own turns
    from zero; without the base the PWA saw two different turns and drew the
    user bubble twice.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Handover numbering", workspace="personal")
    chat = pcm.create_chat(project.project_id, model="opus", provider="claude")
    chat.session_id = "46ebb681-ac37-5a9b-8fcf-a938423f292c"
    chat.user_turn_count = 3
    pcm._save()

    # Set up a pre-event-log handover: the next provider turn below exists
    # only in the historical session, before the first migration.
    with monkeypatch.context() as before_migration:
        before_migration.setattr("ciao.web.conversation_log.append_events", lambda *_: None)
        pcm.handover_chat(
            chat.chat_id,
            provider="claude",
            model="haiku",
        )
    assert chat.turn_index_base == 3
    # What the send path records for the next turn.
    chat.user_turn_count = 4
    chat.user_turn_timings["3"] = {"sent_at": "2026-10-11T11:38:00Z"}
    chat.session_id = "929efa74-6056-5319-831a-5bc31ded7799"
    pcm._save()

    fake_sdk = SimpleNamespace(
        get_session_messages=lambda session_id, directory: [
            _Msg("user", "check childcare costs"),
            _Msg("assistant", "searching"),
        ]
    )
    monkeypatch.setattr("ciao.transcripts.get_session_messages", fake_sdk.get_session_messages)

    response = await chat_messages(_request(pcm, pcm._config, chat.chat_id))
    rows = snapshot_rows(json.loads(response.body))
    user = next(r for r in rows if r.get("content") == "check childcare costs")
    assert user["turn_index"] == 3
    assert user["sent_at"] == "2026-10-11T11:38:00Z"
