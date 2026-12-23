"""Managed artifact outputs survive a compact history reload without carrying HTML."""

import json
from types import SimpleNamespace

import pytest

from ciao.models import ToolUseEvent
from ciao.providers.acp.normalize import UpdateNormalizer
from ciao.web.chat_broker import event_to_json
from ciao.web.conversation_events import Conversation
from ciao.web.conversation_log import _display_events
from ciao.web.routes_api import _collapsed_run
from ciao.web.transcript_service import _render_acp_journal


def _record(action, *, tool="ciaobot_artifact", status="completed", ok=True, key="report"):
    normalizer = UpdateNormalizer(SimpleNamespace(model_config_id="model"), "s1")
    calls = normalizer.feed({
        "sessionUpdate": "tool_call", "toolCallId": "c", "name": tool, "kind": "other",
        "rawInput": {"html": "private source", "action": action},
    })
    if tool == "ciaobot_artifact":
        assert "private" not in calls[0].tool_input
    data = {"id": key, "folder": f"Artifacts/active/{key}", "title": "Sales", "summary": "private"}
    events = normalizer.feed({
        "sessionUpdate": "tool_call_update", "toolCallId": "c", "status": status,
        "rawOutput": {"output": json.dumps({"ok": ok, "data": data})},
    })
    return event_to_json(next(e for e in events if isinstance(e, ToolUseEvent)))


@pytest.mark.parametrize(("action", "verb"), [("create", "created"), ("publish", "edited")])
def test_artifact_output(action, verb):
    record = _record(action)
    assert record["artifact"] == {"id": "report", "action": verb, "title": "Sales"}
    assert "private" not in json.dumps(record)
    chat = SimpleNamespace(turn_index_base=0, user_turn_images={}, user_turn_timings={},
                           user_turn_unattended={}, user_turn_origin={})
    rows = _render_acp_journal([{"type": "user", "text": "go"}, record], chat, start_user_idx=0,
                               workspace_root=None, agent_root=None)
    assert rows[-1]["file_path"] == "Artifacts/active/report/index.html"
    assert rows[-1]["content"] == "Sales"
    assert rows[-1]["action"] == verb


@pytest.mark.parametrize("extra", [{"tool": "other_artifact"}, {"ok": False}, {"status": "failed"},
                                   {"key": "../outside"}])
def test_only_successful_managed_saves(extra):
    assert "artifact" not in _record("create", **extra)
    assert "artifact" not in _record("get")


def test_compact_history_preserves_only_the_artifact_reference(tmp_path):
    key = "1234567890abcdef1234567890abcdef"
    record = _record("publish", key=key)
    stream = Conversation("chat", "run")
    events = stream.publish({"type": "tool_use", "tool_use_id": "c", "tool_name": "Tool: ciaobot/artifact"})
    events.extend(stream.publish(record))
    events.extend(stream.publish({"type": "result", "text": "Done"}))
    stored = _display_events("chat", events, tmp_path / "journal")
    compact = _collapsed_run(stored, "chat", 0)
    result, = [e for e in compact if e["type"] == "TOOL_CALL_RESULT"]
    assert result["ciao"]["artifact"] == record["artifact"]
    assert "private" not in json.dumps(compact)
