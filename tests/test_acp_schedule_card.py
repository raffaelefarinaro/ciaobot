"""A managed ``schedule`` create or update that saved a schedule: the chat's schedule card.

The normalizer reads the saved schedule off the call's result; the journal renders it as one
``_schedule`` row, so the card comes back when the chat is reopened.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest

from ciao.models import ToolUseEvent
from ciao.providers.acp.normalize import UpdateNormalizer
from ciao.web import transcript_service
from ciao.web.chat_broker import event_to_json

CHAT = SimpleNamespace(turn_index_base=0, user_turn_images={}, user_turn_timings={}, user_turn_unattended={},
                       user_turn_origin={})


def _saved(schedule_id: str = "sch_1", title: str = "Morning digest") -> dict[str, Any]:
    return {"ok": True, "data": {"schedule_id": schedule_id, "title": title, "prompt": "Digest the inbox",
                                 "href": f"/schedules/{schedule_id}"}}


def _claude_frames(action: str, result: object, *, status: str = "completed",
                   tool: str = "mcp__ciaobot__schedule") -> list[dict[str, Any]]:
    text = result if isinstance(result, str) else json.dumps(result, indent=2)
    meta = {"claudeCode": {"toolName": tool}}
    return [
        {"sessionUpdate": "tool_call", "toolCallId": "call_1", "name": tool, "title": tool, "kind": "other",
         "status": "pending", "rawInput": {"action": action, "prompt": "Digest the inbox"}, "_meta": meta},
        {"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": status, "_meta": meta,
         "content": [{"type": "content", "content": {"type": "text", "text": text}}],
         "rawOutput": [{"type": "text", "text": text}]},
    ]


def _feed(frames: list[dict[str, Any]]) -> list[ToolUseEvent]:
    n = UpdateNormalizer(SimpleNamespace(model_config_id="model"), "s1")
    out: list[ToolUseEvent] = []
    for frame in frames:
        out.extend(e for e in n.feed(frame) if isinstance(e, ToolUseEvent))
    return out


def _result(events: list[ToolUseEvent]) -> ToolUseEvent:
    (found,) = [e for e in events if e.type == "tool_result"]
    return found


@pytest.mark.parametrize("action", ["create", "update"])
def test_saved_schedule_rides_the_result(action: str) -> None:
    result = _result(_feed(_claude_frames(action, _saved())))
    assert result.schedule == {"id": "sch_1", "action": action, "title": "Morning digest"}
    assert event_to_json(result)["schedule"] == result.schedule


@pytest.mark.parametrize(
    ("action", "result", "status"),
    [
        # A preview validates without saving: its payload has no link.
        ("preview", {"ok": True, "data": {"schedule_id": "preview", "title": ""}}, "completed"),
        ("create", {"ok": True, "data": {"schedule_id": "preview", "title": ""}}, "completed"),
        # A refusal and an error text save nothing.
        ("create", {"ok": False, "error": {"code": "agent_schedule_limit"}}, "completed"),
        ("create", "Error executing tool schedule: chat_binding_unsupported", "failed"),
        ("create", _saved(), "failed"),
        # A link that names another schedule is not this one's.
        ("update", {"ok": True, "data": {"schedule_id": "sch_1", "href": "/schedules/other"}}, "completed"),
    ],
)
def test_no_card_without_a_saved_schedule(action: str, result: object, status: str) -> None:
    event = _result(_feed(_claude_frames(action, result, status=status)))
    assert event.schedule is None
    assert "schedule" not in event_to_json(event)


def test_other_tools_never_carry_a_card() -> None:
    # schedule_draft saves a proposal, not a schedule.
    event = _result(_feed(_claude_frames("create", _saved(), tool="mcp__ciaobot__schedule_draft")))
    assert event.schedule is None


def test_agy_schedule_card_keeps_action_without_echoing_arguments() -> None:
    from ciao.providers.acp.agents import AGY

    n = UpdateNormalizer(AGY, "s1")
    (call,) = n.feed({
        "sessionUpdate": "tool_call", "toolCallId": "1", "name": "call_mcp_tool", "kind": "execute",
        "rawInput": {"ServerName": "ciaobot", "ToolName": "schedule",
                     "Arguments": {"action": "create", "prompt": "private text"}},
    })
    assert "private text" not in call.tool_input
    (result,) = n.feed({
        "sessionUpdate": "tool_call_update", "toolCallId": "1", "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": json.dumps(_saved())}}],
    })
    assert result.schedule == {"id": "sch_1", "action": "create", "title": "Morning digest"}


def test_opencode_and_codex_names_are_the_same_tool() -> None:
    opencode = [
        {"sessionUpdate": "tool_call", "toolCallId": "call_1", "name": "ciaobot_schedule", "title": "ciaobot_schedule",
         "kind": "other", "status": "pending", "rawInput": {"action": "create"}},
        {"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed",
         "rawOutput": {"output": json.dumps(_saved()), "metadata": {}}},
    ]
    assert _result(_feed(opencode)).schedule == {"id": "sch_1", "action": "create", "title": "Morning digest"}
    codex = [
        {"sessionUpdate": "tool_call", "toolCallId": "call_1", "title": "Tool: ciaobot/schedule", "kind": "other",
         "status": "in_progress",
         "rawInput": {"server": "ciaobot", "tool": "schedule", "arguments": {"action": "update"}}},
        {"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed",
         "content": [{"type": "content", "content": {"type": "text", "text": json.dumps(_saved())}}]},
    ]
    assert _result(_feed(codex)).schedule == {"id": "sch_1", "action": "update", "title": "Morning digest"}


def _render(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return transcript_service._render_acp_journal(records, CHAT, start_user_idx=0, workspace_root=None,
                                                  agent_root=None)


def test_journal_renders_one_schedule_row_after_its_call() -> None:
    records: list[dict[str, Any]] = [{"type": "user", "text": "every morning digest my inbox"}]
    for event in _feed(_claude_frames("create", _saved())):
        payload = event_to_json(event)
        if payload is not None:
            records.append(payload)
    rows = _render(records)
    assert [row.get("tool_name") for row in rows[1:]] == ["_activity", "_schedule"]
    assert rows[-1]["schedule"] == {"id": "sch_1", "action": "create", "title": "Morning digest"}
    assert rows[-1]["content"] == "Morning digest"


def test_journal_ignores_errors_and_malformed_schedule_fields() -> None:
    records = [
        {"type": "user", "text": "go"},
        {"type": "tool_result", "tool_use_id": "a", "is_error": True,
         "schedule": {"id": "sch_1", "action": "create", "title": ""}},
        {"type": "tool_result", "tool_use_id": "b", "schedule": {"id": "", "action": "create"}},
        {"type": "tool_result", "tool_use_id": "c", "schedule": {"id": "sch_1", "action": "preview"}},
        {"type": "tool_result", "tool_use_id": "d", "parent_tool_use_id": "p",
         "schedule": {"id": "sch_1", "action": "create"}},
    ]
    assert not [row for row in _render(records) if row.get("tool_name") == "_schedule"]


def test_action_from_the_completed_frame_when_the_call_had_no_input() -> None:
    frames = _claude_frames("create", _saved())
    del frames[0]["rawInput"]
    frames[1]["rawInput"] = {"action": "create"}
    assert _result(_feed(frames)).schedule == {"id": "sch_1", "action": "create", "title": "Morning digest"}
