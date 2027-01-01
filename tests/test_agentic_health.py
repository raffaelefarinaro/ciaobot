"""The agent health check must count real use and never print private text."""

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import agentic_health as health  # noqa: E402

SINCE = datetime(2026, 12, 31, tzinfo=timezone.utc)
SECRET = "Alice Smith's invoice"


@pytest.fixture
def runtime(tmp_path):
    before, after = ((SINCE + timedelta(days=days)) for days in (-2, 1))
    old = SINCE - timedelta(days=90)

    def call(at, code, chat=SECRET, tool="chat_suggest_archive"):
        return {"timestamp": at.isoformat(), "tool": tool, "chat_id": chat,
                "status": "ok" if code == "ok" else "error", "error_code": "" if code == "ok" else code}

    calls = [call(before, "chat_busy")] * 9 + [call(before, "ok")] + [call(after, "ok")] * 9
    calls += [call(after, "chat_busy")] + [call(after, "invalid_action", tool="chat_interaction")] * 12
    calls += [call(old, "ok", tool="brain_link"), call(after, SECRET, tool=SECRET)]
    (tmp_path / "mcp_tool_calls.jsonl").write_text("not json\n" + "\n".join(map(json.dumps, calls)))

    def chat(*sources, **extra):
        return {"title": SECRET, "created_at": after.isoformat(), **extra, "interactions": {"events": [
            [after.timestamp(), "at:patch-ready", source, "intent:fix-bug", ""] for source in sources]}}

    (tmp_path / "web_projects.json").write_text(json.dumps({"chats": {
        "a": chat("offered", "accepted"), "b": chat("typed", "manual"), "c": chat("offered", "manual"),
        "d": chat(schedule_id="system-memory-curation@private", last_response_status="success"),
        "e": {"interactions": None, "schedule_id": SECRET},
    }}))
    (tmp_path / "job_runs.jsonl").write_text(json.dumps(
        {"job": "schedule_dispatch", "label": SECRET, "status": "error", "error": SECRET, "started_at": after.isoformat()}))
    captures = tmp_path / "memory-queue" / "ws-x"
    captures.mkdir(parents=True)
    for n in range(10):
        (captures / f"{n}.json").write_text(json.dumps(
            {"status": "ready", "evidence": SECRET, "evidence_observed_at": after.isoformat(), "proposals": []}))
    return tmp_path


def test_report_judges_real_use_without_private_text(runtime, capsys):
    data = json.loads(json.dumps(health.collect(runtime, SINCE)))
    assert SECRET not in json.dumps(data) and "private" not in json.dumps(data)
    health.show(data, ["brain_link", "webhook_list"], {"chat_interaction", "webhook_list"})
    out = capsys.readouterr().out
    lines = {tuple(line.split()[:2]) for line in out.splitlines()}
    assert {("better", "chat_suggest_archive"), ("IMPROVE", "chat_interaction"), ("UNUSED", "webhook_list"),
            ("STUCK", "chat_interaction:invalid_action:")} <= lines
    assert "Never called in the kept history: webhook_list\n" in out
    assert "nothing becomes a proposal" in out
    events = data["events"]["after"]
    assert (events["offered"], events["accepted"], events["manual"], events["manual_without_offer"]) == (2, 1, 2, 1)
    assert events["manual_agent_never_tried"] == 1
    assert data["care"]["after"] == {"system_memory_curation:success": 1}
    assert data["jobs"]["after"] == {"schedule_dispatch:error": 1}


def test_two_machines_add_up(runtime):
    data = json.loads(json.dumps(health.collect(runtime, SINCE)))
    both = health.merge(data, data)
    assert both["calls"]["chat_interaction"]["after"] == {"invalid_action": 24}
    assert both["queue"]["captures"] == 20 and both["used"] == data["used"]


@pytest.mark.parametrize(("before", "after", "expected"), [
    ({}, {}, ""), ({"ok": 50}, {"ok": 9}, "few calls"), ({"ok": 50}, {"ok": 50}, "ok"),
    ({"ok": 50}, {"ok": 42, "x": 8}, "WORSE"), ({"ok": 10, "x": 10}, {"ok": 95, "x": 5}, "better"),
    ({"ok": 2, "x": 10}, {"ok": 8, "x": 2}, "IMPROVE"),
])
def test_verdicts(before, after, expected):
    assert health.verdict(before, after) == expected


def test_every_operation_is_discovered():
    from ciao.mcp_server import OPERATIONS

    source = (ROOT / "ciao/mcp_server.py").read_text()
    assert health.OPERATION.findall(source) == [operation.name for operation in OPERATIONS]


def test_every_agent_behaviour_row_names_its_signal():
    register = (ROOT / "skills/ciao-upkeep/references/agentic.md").read_text()
    table = [line.strip("|").split("|") for line in register.splitlines() if line.startswith("| ")][1:]
    assert len(table) >= 5
    for row in table:
        assert len(row) == 5 and all(cell.strip() for cell in row), row
