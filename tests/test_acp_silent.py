"""The ACP control prefix must never stream or persist as assistant prose."""

from pathlib import Path

import pytest

from ciao.models import AssistantTextDelta, ResultEvent, ToolUseEvent
from ciao.providers.acp.normalize import TurnText, result_event
from ciao.providers.acp.session import SessionJournal
from ciao.web.chat_broker import event_to_json
from tests.test_acp_session import _collect, _REPLAYED_TOOLS, _started, _text, _user_chunk


@pytest.mark.parametrize("raw, visible, silent", [
    (" \n[silent]\t\nDone", "Done", True),
    ("[silent]", "", True),
    ("[silent]  ", "", True),
    ("[silent] [silent] yes", "[silent] yes", True),
    *[(s, s, False) for s in (
        "  [sil", " \n", "[silent]x", "[Silent] text", "[silent](url)",
        "> [silent] quoted", "`[silent]`", "before\n[silent] text",
    )],
])
def test_all_chunk_splits(raw: str, visible: str, silent: bool) -> None:
    for i in range(len(raw) + 1):
        turn = TurnText()
        events = []
        for part in (raw[:i], raw[i:]):
            events.extend(turn.feed(AssistantTextDelta(type="text", text=part)))
        events.extend(turn.finish())
        assert all(isinstance(e, AssistantTextDelta) and e.text for e in events)
        assert "".join(e.text for e in events) == visible
        result = result_event("end_turn", text=turn, session_id="s", model="", usage={})
        assert result.result == visible and not result.is_error
        assert result.silent is silent
        assert "silent" not in event_to_json(result)


def test_child_and_refreshed_tool_do_not_reset_prefix() -> None:
    turn = TurnText()
    tool = ToolUseEvent(type="tool_use", tool_use_id="t")
    turn.feed(tool)
    assert not turn.feed(AssistantTextDelta(type="text", text="[silent]"))
    child = AssistantTextDelta(type="text", text="[silent] child", parent_tool_use_id="t")
    assert turn.feed(child) == [child]
    assert turn.feed(tool) == [tool]
    assert turn.feed(AssistantTextDelta(type="text", text=" now"))[0].text == "now"
    assert turn.final_text == "now"


@pytest.mark.asyncio
@pytest.mark.parametrize("last, visible, silent", [
    ("[silent]", "", True), ("[silent] done", "done", True),
    ("normal", "normal", False), ("[sil", "[sil", False),
])
async def test_stream_and_journal(tmp_path: Path, last: str, visible: str, silent: bool) -> None:
    updates = [_text("[si"), _text("lent] progress"), *_REPLAYED_TOOLS[1:], _text(last)]
    async with _started(tmp_path, prompts=[{"steps": [{"update": u} for u in updates]}]) as h:
        events = await _collect(h)
        rows = SessionJournal.read(h.session._journal.path)
    expected = ["progress"] + ([visible] if visible else [])
    assert [e.text for e in events if isinstance(e, AssistantTextDelta)] == expected
    assert [r["text"] for r in rows if r["type"] == "text_delta"] == expected
    result = events[-1]
    assert isinstance(result, ResultEvent) and not result.is_error
    assert result.result == "\n\n".join(expected)
    assert result.final_text == visible
    assert result.silent is silent


@pytest.mark.asyncio
async def test_rebuild_and_late_turn(tmp_path: Path) -> None:
    replay = [_text("[si"), _user_chunk("question"), _text("[silent]"), _text(" answer"),
              *_REPLAYED_TOOLS[1:], _text("[silent]")]
    async with _started(tmp_path, resume="old", initialize={"loadSession": True}, load_replay=replay) as h:
        rows = SessionJournal.read(h.session._journal.path)
        assert [r["text"] for r in rows if r["type"] == "text_delta"] == ["[si", "answer"]
        h.session.on_update(_text("[silent]"))
        result = h.session._end_late()
        assert result and result.silent and not result.is_error and result.result == ""
