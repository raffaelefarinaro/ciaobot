"""The SDK-free Claude session reader, pinned to claude-agent-sdk 0.2.178 output (#3138 C2a).

The ``*.golden.json`` lists were generated once with the SDK installed and are committed.
They do not change when the SDK is removed, so drift in the port shows up here.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from ciao import claude_sessions

FIXTURES = Path(__file__).parent / "fixtures" / "claude_sessions"
CWD = "/workspace/example"
# claude-agent-sdk's slug for CWD (non-alphanumerics become hyphens).
SLUG = "-workspace-example"
SESSIONS = {
    "tool_use": "11111111-2222-4333-8444-555555555551",
    "compact_summary": "11111111-2222-4333-8444-555555555552",
    "subagent_sidechain": "11111111-2222-4333-8444-555555555553",
}


@pytest.fixture
def claude_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "claude-config"
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(home))
    (home / "projects" / SLUG).mkdir(parents=True)
    return home


def _install(home: Path, name: str) -> Path:
    target = home / "projects" / SLUG / f"{SESSIONS[name]}.jsonl"
    shutil.copy(FIXTURES / f"{name}.jsonl", target)
    return target


def _rows(messages: list[claude_sessions.SessionMessage]) -> list[dict]:
    return [
        {
            "type": m.type,
            "uuid": m.uuid,
            "session_id": m.session_id,
            "message": m.message,
            "parent_tool_use_id": m.parent_tool_use_id,
            "parent_agent_id": m.parent_agent_id,
        }
        for m in messages
    ]


@pytest.mark.parametrize("name", sorted(SESSIONS))
def test_messages_match_the_sdk_golden(claude_home: Path, name: str) -> None:
    _install(claude_home, name)
    got = _rows(claude_sessions.get_session_messages(SESSIONS[name], directory=CWD))
    golden = json.loads((FIXTURES / f"{name}.golden.json").read_text(encoding="utf-8"))
    assert got == golden


def test_parallel_tool_result_is_recovered_onto_the_chain(claude_home: Path) -> None:
    # r1 answers the first of two parallel calls; a plain parentUuid walk drops it.
    _install(claude_home, "tool_use")
    uuids = [m.uuid for m in claude_sessions.get_session_messages(SESSIONS["tool_use"], directory=CWD)]
    assert "r1" in uuids


def test_sidechain_messages_are_not_visible(claude_home: Path) -> None:
    _install(claude_home, "subagent_sidechain")
    uuids = {m.uuid for m in claude_sessions.get_session_messages(SESSIONS["subagent_sidechain"], directory=CWD)}
    assert not uuids & {"s3", "s4"}


def test_invalid_or_missing_session_gives_no_messages(claude_home: Path) -> None:
    assert claude_sessions.get_session_messages("not-a-uuid", directory=CWD) == []
    assert claude_sessions.get_session_messages(SESSIONS["tool_use"], directory=CWD) == []


def test_read_session_file_returns_the_jsonl_text(claude_home: Path) -> None:
    _install(claude_home, "tool_use")
    content = claude_sessions.read_session_file(SESSIONS["tool_use"], CWD)
    assert content is not None and content.splitlines()[0].startswith("{")
    assert claude_sessions.read_session_file(SESSIONS["compact_summary"], CWD) is None


def test_a_transcript_with_a_non_utf8_byte_keeps_its_history(claude_home: Path) -> None:
    sid = SESSIONS["tool_use"]
    target = claude_home / "projects" / SLUG / f"{sid}.jsonl"
    first = b'{"type":"user","uuid":"u1","parentUuid":null,"sessionId":"%s","message":{"role":"user","content":"hi"}}\n'
    second = b'{"type":"user","uuid":"bad","parentUuid":"u1","sessionId":"%s","message":{"role":"user","content":"caf\xe9"}}\n'
    target.write_bytes(first % sid.encode() + second % sid.encode())

    content = claude_sessions.read_session_file(sid, CWD)
    messages = claude_sessions.get_session_messages(sid, directory=CWD)

    assert content is not None and "\ufffd" in content
    assert [m.uuid for m in messages] == ["u1", "bad"]


def test_corrupt_lines_are_skipped() -> None:
    content = '{"type":"user","uuid":"ok"}\nnot json\n{"type":"progress"}\n[1]\n'
    entries = claude_sessions.parse_transcript_entries(content)
    assert [e["uuid"] for e in entries] == ["ok"]


def test_delete_session_file_removes_jsonl_and_subagent_dir(claude_home: Path) -> None:
    jsonl = _install(claude_home, "subagent_sidechain")
    subagents = jsonl.parent / SESSIONS["subagent_sidechain"]
    subagents.mkdir()
    (subagents / "agent.jsonl").write_text("{}\n", encoding="utf-8")

    assert claude_sessions.delete_session_file(SESSIONS["subagent_sidechain"], CWD) is True
    assert not jsonl.exists()
    assert not subagents.exists()
    assert claude_sessions.delete_session_file(SESSIONS["subagent_sidechain"], CWD) is False
    assert claude_sessions.delete_session_file("not-a-uuid", CWD) is False


def test_a_traversing_session_id_cannot_reach_a_file_outside_the_project(claude_home: Path) -> None:
    # "../victim" resolves to projects/victim.jsonl, one level above the project directory.
    victim = claude_home / "projects" / "victim.jsonl"
    victim.write_text(
        '{"type":"user","uuid":"v1","message":{"role":"user","content":"secret"}}\n', encoding="utf-8"
    )
    assert claude_sessions.get_session_messages("../victim", directory=CWD) == []
    assert claude_sessions.delete_session_file("../victim", CWD) is False
    assert victim.exists()


def test_transcript_history_refuses_a_traversing_session_id(claude_home: Path) -> None:
    import ciao.transcripts as transcripts

    victim = claude_home / "projects" / "victim.jsonl"
    victim.write_text(
        '{"type":"user","uuid":"v1","message":{"role":"user","content":"secret"}}\n', encoding="utf-8"
    )
    assert transcripts.get_session_messages_full("../victim", directory=CWD) == []


def test_validate_uuid_rejects_a_valid_uuid_with_a_trailing_newline() -> None:
    # re.match with a `$` anchor accepts "<uuid>\n"; the id is used in a file name, so it must not.
    session = SESSIONS["tool_use"]
    assert claude_sessions.validate_uuid(session) == session
    assert claude_sessions.validate_uuid(session + "\n") is None
    assert claude_sessions.validate_uuid(" " + session) is None


def test_a_session_id_with_a_trailing_newline_reads_no_file(claude_home: Path) -> None:
    _install(claude_home, "tool_use")
    assert claude_sessions.get_session_messages(SESSIONS["tool_use"] + "\n", directory=CWD) == []
    assert claude_sessions.delete_session_file(SESSIONS["tool_use"] + "\n", CWD) is False


def test_a_line_of_nested_brackets_is_skipped_not_raised(claude_home: Path) -> None:
    # json.loads raises RecursionError on deep nesting; that line must be skipped like corrupt JSON.
    valid = _install(claude_home, "tool_use").read_text(encoding="utf-8")
    content = "[" * 200_000 + "\n" + valid
    entries = claude_sessions.parse_transcript_entries(content)
    assert entries, "the valid lines after the hostile one must still parse"
    assert all(isinstance(entry, dict) for entry in entries)


def test_transcript_history_survives_a_recursion_bomb_line(claude_home: Path) -> None:
    import ciao.transcripts as transcripts

    jsonl = _install(claude_home, "tool_use")
    jsonl.write_text("[" * 200_000 + "\n" + jsonl.read_text(encoding="utf-8"), encoding="utf-8")
    messages = transcripts.get_session_messages_full(SESSIONS["tool_use"], directory=CWD)
    assert messages


def test_a_transcript_above_the_size_ceiling_reports_history_unavailable(
    claude_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ciao.transcripts as transcripts

    _install(claude_home, "tool_use")
    assert claude_sessions.get_session_messages(SESSIONS["tool_use"], directory=CWD)
    # The ceiling is patched low so the test does not write a 64 MiB file.
    monkeypatch.setattr(claude_sessions, "MAX_TRANSCRIPT_BYTES", 100)

    assert claude_sessions.read_session_file(SESSIONS["tool_use"], CWD) is None
    assert claude_sessions.get_session_messages(SESSIONS["tool_use"], directory=CWD) == []
    assert transcripts.get_session_messages_full(SESSIONS["tool_use"], directory=CWD) == []


def test_delete_session_file_does_not_remove_through_a_symlinked_subagent_dir(
    claude_home: Path, tmp_path: Path
) -> None:
    jsonl = _install(claude_home, "subagent_sidechain")
    outside = tmp_path / "outside-the-project"
    outside.mkdir()
    keep = outside / "keep.txt"
    keep.write_text("not a session file", encoding="utf-8")
    link = jsonl.parent / SESSIONS["subagent_sidechain"]
    link.symlink_to(outside, target_is_directory=True)

    assert claude_sessions.delete_session_file(SESSIONS["subagent_sidechain"], CWD) is True

    assert not jsonl.exists()
    assert keep.read_text(encoding="utf-8") == "not a session file"
    assert not link.is_symlink()


def test_delete_session_file_unlinks_a_symlinked_session_file_without_touching_its_target(
    claude_home: Path, tmp_path: Path
) -> None:
    jsonl = jsonl_path = claude_home / "projects" / SLUG / f"{SESSIONS['tool_use']}.jsonl"
    target = tmp_path / "real-transcript.jsonl"
    shutil.copy(FIXTURES / "tool_use.jsonl", target)
    jsonl_path.symlink_to(target)

    assert claude_sessions.delete_session_file(SESSIONS["tool_use"], CWD) is True

    assert not jsonl.is_symlink() and not jsonl.exists()
    assert target.exists()


def test_session_turn_tail_reads_only_protocol_markers(claude_home: Path) -> None:
    from ciao.claude_sessions import SessionTurnTail, session_turn_tail

    target = claude_home / "projects" / SLUG / f"{SESSIONS['tool_use']}.jsonl"
    target.write_text(
        "\n".join(json.dumps(row) for row in [
            {"type": "assistant", "message": {"role": "assistant", "content": "private words", "stop_reason": "tool_use"}, "timestamp": "2026-01-01T10:00:00.000Z"},
            {"type": "result", "subtype": "success", "terminal_reason": "completed", "stop_reason": "end_turn", "result": "private final answer"},
            {"type": "system", "subtype": "stop_hook_summary", "preventedContinuation": False, "hookErrors": [], "failedHookErrorIndexes": []},
            {"type": "assistant", "message": {"role": "assistant", "content": "answer", "stop_reason": "end_turn"}, "timestamp": "2026-01-01T10:00:02.000Z"},
        ]) + "\n",
        encoding="utf-8",
    )
    tail = session_turn_tail(SESSIONS["tool_use"], CWD)
    assert tail == SessionTurnTail(
        result_subtype="success",
        terminal_reason="completed",
        stop_reason="end_turn",
        assistant_timestamp="2026-01-01T10:00:02.000Z",
        found=True,
    )


def test_session_turn_tail_is_empty_for_an_absent_or_invalid_session(claude_home: Path) -> None:
    from ciao.claude_sessions import SessionTurnTail, session_turn_tail

    assert session_turn_tail("not-a-uuid", CWD) == SessionTurnTail()
    assert session_turn_tail(SESSIONS["tool_use"], CWD) == SessionTurnTail()
