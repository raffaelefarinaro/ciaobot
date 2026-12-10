"""Monitor event wakes: background progress folds into Activity, the result stays a message.

A Claude Code ``Monitor`` wakes the agent once per event with a user record like the one below
(session JSONL: ``type: user``, ``origin: {kind: "task-notification", producer: "session-task"}``).
The agent answers each with one status line. Those replies are progress while the work they
report on still runs: they render as ``phase: commentary`` rows (the activity trace), never as a
message of their own. The answer before them stays an answer, and the reply once the work is
done (or one that asks the person something) is a normal message.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao import cli_envelopes
from ciao.background_notice import asks_the_person
from ciao.models import ResultEvent
from ciao.web import transcript_service
from ciao.web.chat_broker import event_to_json
from tests.test_transcript_service_contract import _chat, _config, _pcm


def _monitor_event(n: int) -> str:
    return (
        "<task-notification> <task-id>bocci6ouv</task-id> "
        '<summary>Monitor event: "SDK 8.7.2 vs 8.9.0 replay"</summary> '
        f"<event>done 872 {n}</event> </task-notification>"
    )


REPLAY_DONE = (
    "<task-notification>\n<task-id>b7replay1</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n"
    "<output-file>/tmp/tasks/b7replay1.output</output-file>\n<status>completed</status>\n"
    '<summary>Background command "Replay SDK 8.7.2 vs 8.9.0" completed (exit code 0)</summary>\n'
    "</task-notification>"
)

ANSWER = "Started the replay in the background and a Monitor on its log. I'll report as runs finish."
PROGRESS = [
    "Second 8.7.2 run done. 3 runs left.",
    "The third 8.7.2 run is done. Only the third 8.9.0 run is left.",
]
FINAL = (
    "All six replays finished.\n\n"
    "| SDK | median scan (ms) |\n|---|---|\n| 8.7.2 | 41 |\n| 8.9.0 | 37 |\n\n"
    "8.9.0 is about 10% faster on every run."
)


def _user(content: str) -> SimpleNamespace:
    return SimpleNamespace(type="user", message={"content": content})


def _assistant(text: str) -> SimpleNamespace:
    return SimpleNamespace(type="assistant", message={"content": [{"type": "text", "text": text}]})


async def _render_session(monkeypatch: pytest.MonkeyPatch, records: list[SimpleNamespace]) -> list[dict]:
    monkeypatch.setattr(transcript_service, "_read_session_segment", lambda _sid, _dirs: records)
    return await transcript_service._assemble_chat_messages(_pcm([]), _config(), _chat())


def _texts(rows: list[dict]) -> list[tuple[str, str | None, bool]]:
    return [
        (row["content"], row.get("phase"), bool(row.get("background_progress")))
        for row in rows
        if row.get("role") == "assistant" and not row.get("tool_name")
    ]


def test_monitor_event_summary_is_recognised_and_is_not_a_completion() -> None:
    fields = cli_envelopes.envelope_notification_fields(_monitor_event(3))
    assert fields is not None and cli_envelopes.is_monitor_event(fields)
    assert cli_envelopes.native_task_run(fields) is None
    done = cli_envelopes.envelope_notification_fields(REPLAY_DONE)
    assert done is not None and not cli_envelopes.is_monitor_event(done)
    ended = {"summary": 'Monitor "SDK replay" stream ended'}
    assert not cli_envelopes.is_monitor_event(ended)
    assert cli_envelopes.native_task_run(ended) is not None


def test_asks_the_person_reads_the_last_line_only() -> None:
    assert asks_the_person("Two runs failed.\n\nShould I rerun them?")
    assert asks_the_person("Rerun the failed ones? **")
    assert not asks_the_person("Second 8.7.2 run done. 3 runs left.")
    assert not asks_the_person("Why? Because it timed out.\nRetrying now.")
    assert not asks_the_person("")


# ---------------------------------------------------------------- session JSONL (Claude)
@pytest.mark.asyncio
async def test_session_monitor_replies_fold_and_the_final_reply_is_a_message(monkeypatch) -> None:
    rows = await _render_session(monkeypatch, [
        _user("Replay 8.7.2 against 8.9.0, three runs each, and tell me which is faster."),
        _assistant(ANSWER),
        _user(_monitor_event(1)),
        _assistant(PROGRESS[0]),
        _user(_monitor_event(2)),
        _assistant(PROGRESS[1]),
        _user(REPLAY_DONE),
        _assistant(FINAL),
    ])

    # No status bubble per Monitor event (it used to read "Subagent completed: Monitor event: ...").
    assert not any("Monitor event" in str(row.get("content")) for row in rows)
    assert not any("Subagent" in str(row.get("content")) for row in rows)
    assert _texts(rows) == [
        (ANSWER, "final_answer", False),
        (PROGRESS[0], "commentary", True),
        (PROGRESS[1], "commentary", True),
        (FINAL, None, False),
    ]
    # The replay's own end is still the background-run card, and the result follows it.
    card = next(row for row in rows if row.get("origin") == "background_run")
    assert rows.index(card) == len(rows) - 2
    # Only the person's message is a turn.
    assert [row["turn_index"] for row in rows if row["role"] == "user"] == [0]


@pytest.mark.asyncio
async def test_session_monitor_reply_with_tool_calls_folds_whole(monkeypatch) -> None:
    rows = await _render_session(monkeypatch, [
        _user("Watch the replay."),
        _assistant(ANSWER),
        _user(_monitor_event(1)),
        SimpleNamespace(type="assistant", message={"content": [
            {"type": "text", "text": "Checking the log."},
            {"type": "tool_use", "id": "tu1", "name": "Read", "input": {"file_path": "/tmp/replay.log"}},
        ]}),
        # A tool result carries no text: it does not end the Monitor reply.
        SimpleNamespace(type="user", message={"content": [{"type": "tool_result", "tool_use_id": "tu1", "content": ""}]}),
        _assistant(PROGRESS[0]),
    ])

    assert _texts(rows) == [
        (ANSWER, "final_answer", False),
        ("Checking the log.", "commentary", True),
        (PROGRESS[0], "commentary", True),
    ]


@pytest.mark.asyncio
async def test_session_monitor_reply_that_asks_a_question_stays_a_message(monkeypatch) -> None:
    question = "The third 8.9.0 run crashed. Should I rerun it?"
    rows = await _render_session(monkeypatch, [
        _user("Watch the replay."),
        _assistant(ANSWER),
        _user(_monitor_event(1)),
        _assistant(PROGRESS[0]),
        _user(_monitor_event(2)),
        _assistant(question),
        _user("yes"),
    ])

    assert _texts(rows) == [
        (ANSWER, "final_answer", False),
        (PROGRESS[0], "commentary", True),
        (question, None, False),
    ]


# ---------------------------------------------------------------- ACP journal (Mac app)
def _journal_chat() -> SimpleNamespace:
    return SimpleNamespace(
        user_turn_origin={}, user_turn_images={}, user_turn_unattended={}, user_turn_sent_at={},
        user_turn_timings={}, user_turn_meta={}, user_turn_usage={}, user_turn_quota={},
        user_turn_model={}, user_turn_mode={}, user_turn_effort={}, turn_index_base=0,
        title="t", model="m", provider="claude", session_id="", mode="bypass", user_turn_count=1,
    )


def _render_journal(records: list[dict]) -> list[dict]:
    return transcript_service._render_acp_journal(
        records, _journal_chat(), start_user_idx=0, workspace_root=Path("/tmp"), agent_root=Path("/tmp")
    )


def _late(text: str, *, progress: bool) -> list[dict]:
    """One late turn as the session journals it: its text, then its result payload."""
    event = ResultEvent(type="result", result=text, origin="task-notification", background_progress=progress)
    payload = event_to_json(event)
    assert payload is not None
    return [{"type": "text_delta", "text": text}, payload]


def test_result_payload_carries_background_progress_only_when_set() -> None:
    assert event_to_json(ResultEvent(type="result", result="x", background_progress=True))["background_progress"] is True
    assert "background_progress" not in event_to_json(ResultEvent(type="result", result="x"))


def test_journal_progress_wakes_fold_and_the_claimed_final_wake_is_a_message() -> None:
    rows = _render_journal([
        {"type": "user", "text": "Replay 8.7.2 against 8.9.0 and tell me which is faster."},
        {"type": "text_delta", "text": ANSWER},
        {"type": "result", "stop_reason": "end_turn"},
        *_late(PROGRESS[0], progress=True),
        *_late(PROGRESS[1], progress=True),
        # The replay shell ended: its notice is claimed by the continuation and journaled first.
        {"type": "user", "text": "[Ciaobot] 1 background run finished.", "turn_origin": "background_run"},
        *_late(FINAL, progress=False),
    ])

    assert [row["role"] for row in rows] == ["user", "assistant", "assistant", "assistant", "system", "assistant"]
    assert _texts(rows) == [
        (ANSWER, "final_answer", False),
        (PROGRESS[0], "commentary", True),
        (PROGRESS[1], "commentary", True),
        (FINAL, None, False),
    ]
    assert rows[4]["origin"] == "background_run"


def test_journal_final_wake_without_a_card_keeps_both_answers() -> None:
    rows = _render_journal([
        {"type": "user", "text": "Watch the replay."},
        {"type": "text_delta", "text": ANSWER},
        {"type": "result", "stop_reason": "end_turn"},
        *_late(PROGRESS[0], progress=True),
        *_late(FINAL, progress=False),
    ])

    # Nothing separates the wakes from the turn, so phases decide: the first answer is marked
    # final, the status line is a note, and the last reply is the turn's closing message.
    assert _texts(rows) == [
        (ANSWER, "final_answer", False),
        (PROGRESS[0], "commentary", True),
        (FINAL, None, False),
    ]


def test_journal_without_progress_flags_renders_as_before() -> None:
    records = [
        {"type": "user", "text": "Watch the replay."},
        {"type": "text_delta", "text": ANSWER},
        {"type": "result", "stop_reason": "end_turn"},
        {"type": "user", "text": "next"},
        {"type": "text_delta", "text": "next answer"},
        {"type": "result", "stop_reason": "end_turn"},
    ]
    assert _texts(_render_journal(records)) == [(ANSWER, None, False), ("next answer", None, False)]


def test_journal_progress_reply_with_a_question_is_not_folded() -> None:
    # The session never flags a question as progress; the renderer holds the same line.
    question = "The third run crashed. Should I rerun it?"
    rows = _render_journal([
        {"type": "user", "text": "Watch the replay."},
        {"type": "text_delta", "text": ANSWER},
        {"type": "result", "stop_reason": "end_turn"},
        *_late(question, progress=True),
    ])
    assert _texts(rows)[-1] == (question, None, False)
