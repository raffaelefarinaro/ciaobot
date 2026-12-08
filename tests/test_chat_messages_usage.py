"""The turn footer's token/context data on reload.

Claude chats render history from the SDK session JSONL, which carries no
token usage — the durable transcript records it (including the CLI's
context-window %). The assembly path must overlay that metadata the same
way the opencode branch does, or every reloaded Claude turn shows only
"13:13 · 1m 36s" in its footer while opencode turns show
"Tokens N in · N out · X% ctx".
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.web import transcript_service as ts


def _chat(**overrides) -> SimpleNamespace:
    base = dict(
        chat_id="chat-1",
        session_id="sess-1",
        previous_session_ids=[],
        provider="claude",
        archived=False,
        archive_path="",
        handover_messages=[],
        user_turn_images={},
        turn_index_base=0,
        user_turn_timings={},
        user_turn_unattended={},
        user_turn_steered={},
        user_turn_origin={},
        user_turn_send_ids={},
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def _pcm(transcript_rows: list[dict]) -> SimpleNamespace:
    return SimpleNamespace(
        _transcripts=SimpleNamespace(
            current_messages=lambda _ctx, _provider, **_kw: transcript_rows,
        ),
        _agent_root_for_chat=lambda _chat_id: "/tmp",
    )


def _config() -> SimpleNamespace:
    return SimpleNamespace(workspace_root="/tmp")


def _sdk_turn(user_text: str, answer_text: str) -> list:
    """One turn of SDK-shaped session entries (user + assistant)."""
    return [
        SimpleNamespace(type="user", message={"content": user_text}),
        SimpleNamespace(
            type="assistant",
            message={"content": [{"type": "text", "text": answer_text}]},
        ),
    ]


@pytest.mark.asyncio
async def test_claude_history_rows_carry_transcript_usage(monkeypatch) -> None:
    transcript_rows = [
        {"role": "user", "content": "hello", "turn_index": 0, "sent_at": "2026-08-31T11:11:39Z"},
        {
            "role": "assistant",
            "content": "The answer",
            "sent_at": "2026-08-31T11:13:15Z",
            "effective_model": "claude-opus-5",
            "usage": {
                "input_tokens": "14",
                "output_tokens": "5842",
                "context_pct": "95.7%",
            },
        },
    ]
    monkeypatch.setattr(
        ts, "_read_session_segment", lambda _sid, _dirs: _sdk_turn("hello", "The answer")
    )

    rows = await ts._assemble_chat_messages(
        _pcm(transcript_rows), _config(), _chat()
    )

    assistant = [r for r in rows if r.get("role") == "assistant"]
    assert len(assistant) == 1
    assert assistant[0].get("usage", {}).get("context_pct") == "95.7%"
    assert assistant[0].get("usage", {}).get("output_tokens") == "5842"
    assert assistant[0].get("effective_model") == "claude-opus-5"


@pytest.mark.asyncio
async def test_claude_history_usage_lands_on_the_turns_last_assistant_row(
    monkeypatch,
) -> None:
    """A Claude turn renders several assistant bubbles (multi-text turns);
    the footer reads the turn's meta off the LAST one."""
    transcript_rows = [
        {"role": "user", "content": "hi", "turn_index": 0},
        {
            "role": "assistant",
            "content": "second part",
            "usage": {"input_tokens": "6", "output_tokens": "571", "context_pct": "22.3%"},
        },
    ]
    segment = [
        SimpleNamespace(type="user", message={"content": "hi"}),
        SimpleNamespace(
            type="assistant",
            message={"content": [{"type": "text", "text": "first part"}]},
        ),
        SimpleNamespace(
            type="assistant",
            message={"content": [{"type": "text", "text": "second part"}]},
        ),
    ]
    monkeypatch.setattr(ts, "_read_session_segment", lambda _sid, _dirs: segment)

    rows = await ts._assemble_chat_messages(_pcm(transcript_rows), _config(), _chat())

    assistant = [r for r in rows if r.get("role") == "assistant"]
    assert [r["content"] for r in assistant] == ["first part", "second part"]
    assert "usage" not in assistant[0]
    assert assistant[-1].get("usage", {}).get("context_pct") == "22.3%"


@pytest.mark.asyncio
async def test_claude_history_without_transcript_still_renders(monkeypatch) -> None:
    """No durable transcript (pruned runtime) must not break history."""
    monkeypatch.setattr(
        ts, "_read_session_segment", lambda _sid, _dirs: _sdk_turn("hello", "Answer")
    )

    rows = await ts._assemble_chat_messages(_pcm([]), _config(), _chat())

    assert [r["content"] for r in rows if r.get("role") == "assistant"] == ["Answer"]


def test_archived_transcript_parses_usage_section() -> None:
    from ciao.web.project_chats import ProjectChatManager

    md = """# Chat

## Turn 1

- Time: 2026-08-31T11:13:15Z

### User

```text
hello
```

### Assistant

```text
The answer.
```

### Usage

- cache_creation_input_tokens: 140052
- cache_read_input_tokens: 811277
- context_pct: 95.7%
- input_tokens: 14
- output_tokens: 5842

### Quota

- rateLimitType: seven_day
- status: allowed_warning

## Turn 2

- Time: 2026-08-31T11:15:06Z

### User

```text
again
```

### Assistant

```text
More.
```
"""
    from ciao.web.project_chats import ProjectChatManager

    pcm = ProjectChatManager.__new__(ProjectChatManager)
    pcm._stop_notice_chats = set()
    pcm._held_stop_notes = {}
    pcm.schedule_store = None
    rows = pcm._parse_transcript_messages(md)

    assistant = [r for r in rows if r["role"] == "assistant"]
    assert [r["content"] for r in assistant] == ["The answer.", "More."]
    assert assistant[0]["usage"] == {
        "cache_creation_input_tokens": "140052",
        "cache_read_input_tokens": "811277",
        "context_pct": "95.7%",
        "input_tokens": "14",
        "output_tokens": "5842",
    }
    # A turn without a Usage section simply carries none.
    assert "usage" not in assistant[1]
    # Quota lines are not leaked into usage.
    assert "rateLimitType" not in assistant[0]["usage"]


def test_archived_reply_with_inner_fences_is_read_whole(tmp_path: Path) -> None:
    """A reply holding its own fenced block round-trips through the archive.

    The writer fences each message in a backtick run longer than any inside it,
    so the reader gets the reply back in full, not just the text before the
    first inner fence (#1241).
    """
    from ciao.models import AgentRequest, ChatContext
    from ciao.transcripts import TranscriptStore
    from ciao.web.project_chats import ProjectChatManager

    response = "line A\n```\n(eval):1: command not found: hi\n```\nline B\n\n`hi` isn't a command."
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "memory-vault")
    store.record_turn(
        AgentRequest(
            prompt="run hi",
            model="sonnet",
            mode="bypass",
            resume_session=None,
            images=[],
        ),
        ctx=ChatContext(chat_id=1),
        response_text=response,
        effective_model="sonnet",
        session_id="ses_1",
        usage={},
        quota={},
        input_kind="text",
        tool_events=[],
    )
    archived = store.archive_session(
        ctx=ChatContext(chat_id=1),
        active_model="sonnet",
        last_effective_model="sonnet",
        session_id="ses_1",
    )
    assert archived is not None
    pcm = ProjectChatManager.__new__(ProjectChatManager)
    pcm._stop_notice_chats = set()
    pcm._held_stop_notes = {}
    pcm.schedule_store = None
    rows = pcm._parse_transcript_messages(archived.read_text(encoding="utf-8"))

    assert [r["content"] for r in rows if r["role"] == "assistant"] == [response]
    assert [r["content"] for r in rows if r["role"] == "user"] == ["run hi"]


def test_legacy_three_backtick_archive_with_inner_fences_is_read_in_full() -> None:
    from ciao.web.project_chats import ProjectChatManager

    """A transcript written before the fence grew still parses to its end.

    The body holds a three-backtick block of its own; the wrapper is the last
    closing fence before the ``### Usage`` heading, so the reply is read whole
    (#1241).
    """
    md = """## Turn 1

- Time: 2026-10-09T14:12:07Z
- Input kind: text
- Mode: auto
- Effective model: claude-sonnet-5-5
- Images: 0

### User

```text
run hi
```

### Assistant

```text
line A
```
(eval):1: command not found: hi
```
line B

`hi` isn't a command on this machine, so Bash exited with code 127.
```

### Usage

- input_tokens: 4
- output_tokens: 157

### Quota

- status: allowed
"""
    pcm = ProjectChatManager.__new__(ProjectChatManager)
    pcm._stop_notice_chats = set()
    pcm._held_stop_notes = {}
    pcm.schedule_store = None
    rows = pcm._parse_transcript_messages(md)

    assistant = [r for r in rows if r["role"] == "assistant"]
    assert assistant[0]["content"] == (
        "line A\n```\n(eval):1: command not found: hi\n```\nline B\n\n"
        "`hi` isn't a command on this machine, so Bash exited with code 127."
    )
    assert assistant[0]["timestamp"] == "2026-10-09T14:12:07Z"
    assert assistant[0]["usage"] == {"input_tokens": "4", "output_tokens": "157"}
    assert [r["content"] for r in rows if r["role"] == "user"] == ["run hi"]


def _durable_turn(user_text: str, answer_text: str, turn_index: int, pct: str) -> list[dict]:
    return [
        {"role": "user", "content": user_text, "turn_index": turn_index},
        {
            "role": "assistant",
            "content": answer_text,
            "usage": {"input_tokens": "1", "output_tokens": "2", "context_pct": pct},
        },
    ]


@pytest.mark.asyncio
async def test_claude_usage_follows_text_pairing_across_a_missing_middle_turn(
    monkeypatch,
) -> None:
    """A send that never reached record_turn leaves a hole in the MIDDLE of the
    durable transcript; usage must follow the user text, not the position."""
    transcript_rows = [
        *_durable_turn("one", "a1", 0, "10.0%"),
        *_durable_turn("three", "a3", 2, "30.0%"),
    ]
    segment = [
        *_sdk_turn("one", "a1"),
        *_sdk_turn("two", "a2"),
        *_sdk_turn("three", "a3"),
    ]
    monkeypatch.setattr(ts, "_read_session_segment", lambda _sid, _dirs: segment)

    rows = await ts._assemble_chat_messages(
        _pcm(transcript_rows), _config(), _chat(user_turn_count=3)
    )

    assert [r["turn_index"] for r in rows if r.get("role") == "user"] == [0, 1, 2]
    by_text = {r["content"]: r for r in rows if r.get("role") == "assistant"}
    assert by_text["a1"].get("usage", {}).get("context_pct") == "10.0%"
    assert "usage" not in by_text["a2"]
    assert by_text["a3"].get("usage", {}).get("context_pct") == "30.0%"


@pytest.mark.asyncio
async def test_claude_usage_in_flight_turn_still_gets_no_metadata(monkeypatch) -> None:
    transcript_rows = [
        *_durable_turn("one", "a1", 0, "10.0%"),
        *_durable_turn("two", "a2", 1, "20.0%"),
    ]
    segment = [
        *_sdk_turn("one", "a1"),
        *_sdk_turn("two", "a2"),
        *_sdk_turn("three", "a3"),
    ]
    monkeypatch.setattr(ts, "_read_session_segment", lambda _sid, _dirs: segment)

    rows = await ts._assemble_chat_messages(
        _pcm(transcript_rows), _config(), _chat(user_turn_count=3)
    )

    by_text = {r["content"]: r for r in rows if r.get("role") == "assistant"}
    assert by_text["a1"].get("usage", {}).get("context_pct") == "10.0%"
    assert by_text["a2"].get("usage", {}).get("context_pct") == "20.0%"
    assert "usage" not in by_text["a3"]


def _durable_error_turn(user_text: str, turn_index: int, pct: str) -> list[dict]:
    rows = _durable_turn(user_text, "failed", turn_index, pct)
    rows[1]["is_error"] = True
    return rows


@pytest.mark.asyncio
async def test_claude_usage_failed_send_retried_later_keeps_its_own_turns(
    monkeypatch,
) -> None:
    transcript_rows = [
        *_durable_error_turn("continue", 0, "1.0%"),
        *_durable_turn("B", "aB", 1, "2.0%"),
        *_durable_turn("continue", "ac", 2, "3.0%"),
    ]
    segment = [*_sdk_turn("B", "aB"), *_sdk_turn("continue", "ac")]
    monkeypatch.setattr(ts, "_read_session_segment", lambda _sid, _dirs: segment)

    rows = await ts._assemble_chat_messages(
        _pcm(transcript_rows), _config(), _chat(user_turn_count=3)
    )

    by_text = {r["content"]: r for r in rows if r.get("role") == "assistant"}
    assert by_text["aB"].get("usage", {}).get("context_pct") == "2.0%"
    assert by_text["ac"].get("usage", {}).get("context_pct") == "3.0%"


@pytest.mark.asyncio
async def test_claude_usage_failed_send_between_turns_does_not_shift_usage(
    monkeypatch,
) -> None:
    transcript_rows = [
        *_durable_turn("A", "aA", 0, "1.0%"),
        *_durable_error_turn("continue", 1, "2.0%"),
        *_durable_turn("B", "aB", 2, "3.0%"),
        *_durable_turn("continue", "ac", 3, "4.0%"),
    ]
    segment = [*_sdk_turn("A", "aA"), *_sdk_turn("B", "aB"), *_sdk_turn("continue", "ac")]
    monkeypatch.setattr(ts, "_read_session_segment", lambda _sid, _dirs: segment)

    rows = await ts._assemble_chat_messages(
        _pcm(transcript_rows), _config(), _chat(user_turn_count=4)
    )

    by_text = {r["content"]: r for r in rows if r.get("role") == "assistant"}
    assert by_text["aA"].get("usage", {}).get("context_pct") == "1.0%"
    assert by_text["aB"].get("usage", {}).get("context_pct") == "3.0%"
    assert by_text["ac"].get("usage", {}).get("context_pct") == "4.0%"
