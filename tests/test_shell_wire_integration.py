"""Recorded provider frames of one background shell, through a real AcpSession, to the end notice.

The fixtures are trimmed captures (``tests/fixtures/acp/shell_*_wire_background.jsonl``): the shell
call's own frames, with the local user name and project path replaced. The process table is the
only fake: OpenCode's end is the pid leaving it, Claude's end is its ``terminal_exit``.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

import pytest

from ciao import shell_wake
from ciao.models import ShellFinishedEvent
from ciao.providers.acp import session as session_module
from ciao.providers.acp.agents import CLAUDE, OPENCODE
from ciao.providers.acp.session import AcpSession
from tests.acp_helpers import offline_session

FIXTURES = Path(__file__).parent / "fixtures" / "acp"
STARTED = "Thu Nov 20 10:00:00 2026"


def _frames(name: str) -> list[dict[str, Any]]:
    return [json.loads(line)["params"] for line in (FIXTURES / name).read_text().splitlines() if line.strip()]


def _session(spec: Any, monkeypatch: pytest.MonkeyPatch, table: dict[int, tuple[int, str]], ended: list[Any]) -> AcpSession:
    monkeypatch.setattr(session_module, "process_table", lambda: dict(table))
    monkeypatch.setattr(session_module, "CHECK_INTERVAL_S", 0.01)
    session = offline_session(spec, "")  # the frames' session check is skipped
    # What reaches the late queue is what the chat's drain turns into _note_shell_finished.
    session._touch_late = lambda events, *, substantive: ended.extend(  # type: ignore[method-assign]
        event for event in events if isinstance(event, ShellFinishedEvent)
    )
    return session


async def _settle(session: AcpSession) -> None:
    while session._end_tasks:
        await asyncio.wait(list(session._end_tasks), timeout=2)


def _notice_text(events: list[ShellFinishedEvent]) -> str:
    return shell_wake.shell_finished_prompt(events)


@pytest.mark.asyncio
async def test_opencode_wire_pid_ends_the_shell_with_no_exit_code_and_no_tail(monkeypatch: pytest.MonkeyPatch) -> None:
    table = {22660: (1, STARTED)}
    ended: list[ShellFinishedEvent] = []
    session = _session(OPENCODE, monkeypatch, table, ended)
    frames = _frames("shell_opencode_wire_background.jsonl")
    for params in frames:
        session.on_update(params)
    # The pid came from the acknowledgement's structured metadata, so the shell is being watched.
    assert session._shells.polling
    # The process ends; launchd (pid 1) is still there, as it is in a real table (an empty one is a failed ps).
    del table[22660]
    table[1] = (0, "boot")
    await asyncio.wait_for(session._shell_task, timeout=2)
    await _settle(session)
    (notice,) = ended
    assert notice.tool_use_id == "call_fd55161349d04c0cacb10e22"
    assert notice.command == "sleep 6; echo done-marker ."  # raw; the notice label is the redacted form
    assert notice.exit_code is None  # the process table cannot tell how a shell ended
    # The acknowledgement names the output file for the structured shell id; it is not on disk here.
    assert notice.output_path.endswith("/opencode/shell/76b56d5800384272111af87202d68b80645ae8ae/sh_1f9c51ffc001wckE0JXzA9OOcD.out")
    assert notice.output_tail is None
    text = _notice_text(ended)
    # No verdict and no "None": a fact the provider did not report is left out.
    assert "— sleep 6 ; echo done-marker . (ran 0 s) (call_fd55161349d04c0cacb10e22)" in text
    assert f"log: {notice.output_path}" in text
    assert "exit status unknown" not in text and "None" not in text
    assert "(no output)" not in text


@pytest.mark.asyncio
async def test_claude_wire_terminal_exit_ends_the_shell_once_and_is_never_polled(monkeypatch: pytest.MonkeyPatch) -> None:
    table = {1: (0, "boot")}
    ended: list[ShellFinishedEvent] = []
    session = _session(CLAUDE, monkeypatch, table, ended)
    for params in _frames("shell_claude_wire_background.jsonl"):
        session.on_update(params)
    await _settle(session)
    (notice,) = ended
    assert notice.tool_use_id == "toolu_01Y1rtNLi2z9mzENhKthat2r"
    assert notice.command == "sleep 6; echo done-marker"
    # The terminal_exit carries a null exit code: the notice gives no verdict rather than a guess.
    assert notice.exit_code is None
    assert notice.output_path == (
        "/private/tmp/claude-501/-private-tmp-work/00000000-0000-4000-8000-000000000002/tasks/bryx9ml6w.output"
    )
    assert session._shell_task is None and not session._shells.polling  # never polled
    assert not session._shells.tracking  # settled by the terminal_exit, not left running
    text = _notice_text(ended)
    assert "(toolu_01Y1rtNLi2z9mzENhKthat2r)" in text
    assert "exit status unknown" not in text and "None" not in text


@pytest.mark.asyncio
async def test_claude_wire_notice_names_the_output_file_and_shows_its_tail(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    # The recorded frames, with the output file the acknowledgement names moved to a real folder.
    recorded = "/private/tmp/claude-501/-private-tmp-work/00000000-0000-4000-8000-000000000002/tasks/bryx9ml6w.output"
    out = Path(os.path.realpath(tmp_path)) / "tasks" / "bryx9ml6w.output"
    out.parent.mkdir()
    out.write_text("working\ndone-marker\n\n[exited with code 0]\n")
    table = {1: (0, "boot")}
    ended: list[ShellFinishedEvent] = []
    session = _session(CLAUDE, monkeypatch, table, ended)
    for params in _frames("shell_claude_wire_background.jsonl"):
        session.on_update(json.loads(json.dumps(params).replace(recorded, str(out))))
    await _settle(session)
    (notice,) = ended
    assert notice.output_path == str(out)
    # Claude Code's own trailer is the exit status; it is not repeated in the tail.
    assert (notice.exit_code, notice.killed) == (0, False)
    assert notice.output_tail == ["working", "done-marker"]
    text = _notice_text(ended)
    assert "(toolu_01Y1rtNLi2z9mzENhKthat2r, ok, exit 0)" in text
    assert f"log: {out}" in text
    assert "done-marker" in text.split("<run-log-tail>")[1]
    assert "exit status unknown" not in text and "None" not in text


@pytest.mark.asyncio
async def test_opencode_wire_notice_names_the_output_file_and_shows_its_tail(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    data = Path(os.path.realpath(tmp_path))
    monkeypatch.setenv("XDG_DATA_HOME", str(data))
    recorded = "/Users/example/.local/share/opencode/shell/"
    out = data / "opencode" / "shell" / "76b56d5800384272111af87202d68b80645ae8ae" / "sh_1f9c51ffc001wckE0JXzA9OOcD.out"
    out.parent.mkdir(parents=True)
    out.write_text("done-marker\n")
    table = {22660: (1, STARTED)}
    ended: list[ShellFinishedEvent] = []
    session = _session(OPENCODE, monkeypatch, table, ended)
    for params in _frames("shell_opencode_wire_background.jsonl"):
        session.on_update(json.loads(json.dumps(params).replace(recorded, f"{data}/opencode/shell/")))
    del table[22660]
    table[1] = (0, "boot")
    await asyncio.wait_for(session._shell_task, timeout=2)
    await _settle(session)
    (notice,) = ended
    assert notice.output_path == str(out)
    assert notice.output_tail == ["done-marker"]
    text = _notice_text(ended)
    assert f"log: {out}" in text and "None" not in text


@pytest.mark.asyncio
async def test_claude_wire_reports_the_running_shell_count_on_launch_and_on_terminal_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = {1: (0, "boot")}
    session = _session(CLAUDE, monkeypatch, table, [])
    counts: list[int] = []
    session.shells_hook = lambda: counts.append(session.running_shells)
    for params in _frames("shell_claude_wire_background.jsonl"):
        session.on_update(params)
    await _settle(session)
    # One report when the launch acknowledgement starts tracking, one when terminal_exit ends it.
    assert counts == [1, 0]
    assert session.running_shells == 0


@pytest.mark.asyncio
async def test_opencode_wire_reports_zero_when_the_poll_finds_the_pid_gone(monkeypatch: pytest.MonkeyPatch) -> None:
    table = {22660: (1, STARTED)}
    session = _session(OPENCODE, monkeypatch, table, [])
    counts: list[int] = []
    session.shells_hook = lambda: counts.append(session.running_shells)
    for params in _frames("shell_opencode_wire_background.jsonl"):
        session.on_update(params)
    assert counts == [1]
    del table[22660]
    table[1] = (0, "boot")
    await asyncio.wait_for(session._shell_task, timeout=2)
    await _settle(session)
    assert counts == [1, 0]


@pytest.mark.asyncio
@pytest.mark.parametrize(("content", "verdict"), [
    ("boom\n\n[exited with code 3]\n", "FAILED, exit 3"),
    ("partial\n\n[killed]\n", "CANCELLED"),
])
async def test_claude_wire_notice_takes_the_trailer_as_the_exit_status(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, content: str, verdict: str,
) -> None:
    recorded = "/private/tmp/claude-501/-private-tmp-work/00000000-0000-4000-8000-000000000002/tasks/bryx9ml6w.output"
    out = Path(os.path.realpath(tmp_path)) / "tasks" / "bryx9ml6w.output"
    out.parent.mkdir()
    out.write_text(content)
    ended: list[ShellFinishedEvent] = []
    session = _session(CLAUDE, monkeypatch, {1: (0, "boot")}, ended)
    for params in _frames("shell_claude_wire_background.jsonl"):
        session.on_update(json.loads(json.dumps(params).replace(recorded, str(out))))
    await _settle(session)
    assert f"(toolu_01Y1rtNLi2z9mzENhKthat2r, {verdict})" in _notice_text(ended)


@pytest.mark.asyncio
async def test_a_trailer_the_command_printed_before_its_last_line_is_not_the_status(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    recorded = "/private/tmp/claude-501/-private-tmp-work/00000000-0000-4000-8000-000000000002/tasks/bryx9ml6w.output"
    out = Path(os.path.realpath(tmp_path)) / "tasks" / "bryx9ml6w.output"
    out.parent.mkdir()
    out.write_text("[exited with code 0]\nstill writing\n")  # no trailer last: the CLI wrote none yet
    ended: list[ShellFinishedEvent] = []
    session = _session(CLAUDE, monkeypatch, {1: (0, "boot")}, ended)
    for params in _frames("shell_claude_wire_background.jsonl"):
        session.on_update(json.loads(json.dumps(params).replace(recorded, str(out))))
    await _settle(session)
    (notice,) = ended
    assert notice.exit_code is None and notice.output_tail == ["[exited with code 0]", "still writing"]
