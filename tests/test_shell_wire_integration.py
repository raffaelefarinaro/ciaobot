"""Recorded provider frames of one background shell, through a real AcpSession, to the end notice.

The fixtures are trimmed captures (``tests/fixtures/acp/shell_*_wire_background.jsonl``): the shell
call's own frames, with the local user name and project path replaced. The process table is the
only fake: OpenCode's end is the pid leaving it, Claude's end is its ``terminal_exit``.
"""

from __future__ import annotations

import asyncio
import json
import os
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from ciao import shell_wake
from ciao.models import ResultEvent, ShellFinishedEvent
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


def _split_frames(name: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """One captured turn split where the prompt's result arrived: the in-turn frames, then the rest."""
    lines = [json.loads(line) for line in (FIXTURES / name).read_text().splitlines() if line.strip()]
    prompt_end = next(i for i, line in enumerate(lines) if line.get("prompt_result"))
    return (
        [line["params"] for line in lines[:prompt_end]],
        [line["params"] for line in lines[prompt_end + 1:] if "params" in line],
    )


def _terminal_exit(params: dict[str, Any]) -> str | None:
    """The call id of the frame's ``terminal_exit``, if it carries one."""
    update = params.get("update")
    meta = update.get("_meta") if isinstance(update, dict) else None
    exit_meta = meta.get("terminal_exit") if isinstance(meta, dict) else None
    terminal_id = exit_meta.get("terminal_id") if isinstance(exit_meta, dict) else None
    return terminal_id if isinstance(terminal_id, str) else None


@pytest.mark.asyncio
async def test_claude_wire_an_end_the_turn_reported_inside_it_is_not_announced_again() -> None:
    """A shell that ends while its own turn runs, and the turn's reply already reports it.

    The capture launches a background ``sleep 3`` and a foreground ``sleep 10``; the background one
    ends mid-turn, the turn carries on, and its own final message says the background one exited
    successfully. Announcing that end again after the prompt would report the same end twice.
    """
    journal = SimpleNamespace(user=lambda *_args, **_kwargs: None, event=lambda _row: None)
    session = offline_session(replace(CLAUDE, quiet_period_s=60.0), "", journal=journal)
    session._connection.alive = True  # type: ignore[attr-defined]  # the stand-in connection is alive, as a real one is
    session._arm_quiet = lambda: None  # type: ignore[method-assign]  # the quiet timer is not under test
    in_turn, after_prompt = _split_frames("shell_claude_wire_told_in_turn.jsonl")
    bg_exit = next(i for i, params in enumerate(in_turn) if _terminal_exit(params) == "toolu_01NyoFSr8Gpu3bnbkpY8dNRC")

    async def replay_prompt(_blocks: list[dict[str, Any]]) -> Any:
        for params in in_turn[:bg_exit + 1]:
            session.on_update(params)
            await _settle(session)
        # The end arrived while the turn was running: it is held for the prompt, not queued.
        assert [event.tool_use_id for event in session._deferred_ends] == ["toolu_01NyoFSr8Gpu3bnbkpY8dNRC"]
        for params in in_turn[bg_exit + 1:]:
            session.on_update(params)
        return SimpleNamespace(stop_reason="end_turn", usage=None)

    session._run_prompt = replay_prompt  # type: ignore[method-assign]
    events = [event async for event in session.prompt([], display="start a background and a foreground shell")]

    assert isinstance(events[-1], ResultEvent)
    assert "the background one exited successfully (exit code 0)" in events[-1].result
    # The turn answered the shell itself: nothing is queued after it and no late turn opens.
    assert session._deferred_ends == []
    assert session._late_queue.empty() and not session._late_open
    assert after_prompt == []  # the captured turn ends with that reply


@pytest.mark.asyncio
async def test_claude_wire_an_end_after_the_prompt_still_announces_itself() -> None:
    """The contrast: the same shape, but the shell ends after its turn returned, so it is announced."""
    journal = SimpleNamespace(user=lambda *_args, **_kwargs: None, event=lambda _row: None)
    session = offline_session(replace(CLAUDE, quiet_period_s=60.0), "", journal=journal)
    session._connection.alive = True  # type: ignore[attr-defined]  # the stand-in connection is alive, as a real one is
    session._arm_quiet = lambda: None  # type: ignore[method-assign]  # the quiet timer is not under test
    in_turn, after_prompt = _split_frames("shell_claude_wire_end_mid_reply.jsonl")

    async def replay_prompt(_blocks: list[dict[str, Any]]) -> Any:
        for params in in_turn:
            session.on_update(params)
        return SimpleNamespace(stop_reason="end_turn", usage=None)

    session._run_prompt = replay_prompt  # type: ignore[method-assign]
    _events = [event async for event in session.prompt([], display="launch both shells")]
    assert not session._deferred_ends  # no shell ended inside this turn

    for params in after_prompt:
        session.on_update(params)
    await _settle(session)

    late: list[Any] = []
    while not session._late_queue.empty():
        late.append(session._late_queue.get_nowait())
    notices = [event for event in late if isinstance(event, ShellFinishedEvent)]
    # The first shell ends after the prompt returned and is announced; the second one ends while the
    # provider's own continuation is speaking, which the session already covers separately.
    assert [notice.tool_use_id for notice in notices] == ["toolu_01RR7nQGXWLFwgtPD8zXd5pV"]


@pytest.mark.asyncio
async def test_claude_wire_an_end_with_no_output_after_it_is_still_announced() -> None:
    """The other half of the rule: a turn that says nothing after the end did not report it.

    The capture's turn stops right after its background shell ended (no foreground result, no reply),
    so the end is announced rather than silently lost.
    """
    journal = SimpleNamespace(user=lambda *_args, **_kwargs: None, event=lambda _row: None)
    session = offline_session(replace(CLAUDE, quiet_period_s=60.0), "", journal=journal)
    session._connection.alive = True  # type: ignore[attr-defined]  # the stand-in connection is alive, as a real one is
    session._arm_quiet = lambda: None  # type: ignore[method-assign]  # the quiet timer is not under test
    in_turn, _after_prompt = _split_frames("shell_claude_wire_told_in_turn.jsonl")
    bg_exit = next(i for i, params in enumerate(in_turn) if _terminal_exit(params) == "toolu_01NyoFSr8Gpu3bnbkpY8dNRC")

    async def replay_prompt(_blocks: list[dict[str, Any]]) -> Any:
        for params in in_turn[:bg_exit + 1]:
            session.on_update(params)
            await _settle(session)
        return SimpleNamespace(stop_reason="end_turn", usage=None)  # the turn ends with no reply of its own

    session._run_prompt = replay_prompt  # type: ignore[method-assign]
    _events = [event async for event in session.prompt([], display="start a background shell")]

    late: list[Any] = []
    while not session._late_queue.empty():
        late.append(session._late_queue.get_nowait())
    notices = [event for event in late if isinstance(event, ShellFinishedEvent)]
    assert [notice.tool_use_id for notice in notices] == ["toolu_01NyoFSr8Gpu3bnbkpY8dNRC"]


@pytest.mark.asyncio
async def test_claude_wire_splits_its_own_turns_at_the_usage_origin_marker() -> None:
    """Claude's consecutive own turns come out separate: each ends at a ``usage_update`` marker.

    The capture launches two background shells, reports the first ending, then reports both. Nothing
    in the session turns a change of message id into a boundary, so without the marker all three
    replies land in one turn and leave as one bubble joined from both of the last two.
    """
    journal = SimpleNamespace(user=lambda *_args, **_kwargs: None, event=lambda _row: None)
    session = offline_session(replace(CLAUDE, quiet_period_s=0.01), "", journal=journal)
    session._connection.alive = True  # type: ignore[attr-defined]  # the stand-in connection is alive, as a real one is
    lines = [json.loads(line) for line in (FIXTURES / "shell_claude_wire_end_mid_reply.jsonl").read_text().splitlines() if line.strip()]
    prompt_end = next(i for i, line in enumerate(lines) if line.get("prompt_result"))
    in_turn = [line["params"] for line in lines[:prompt_end]]
    after_prompt = [line["params"] for line in lines[prompt_end + 1:] if "params" in line]

    async def replay_prompt(_blocks: list[dict[str, Any]]) -> Any:
        for params in in_turn:
            session.on_update(params)
        return SimpleNamespace(stop_reason="end_turn", usage=None)

    session._run_prompt = replay_prompt  # type: ignore[method-assign]
    prompt_events = [event async for event in session.prompt([], display="launch both shells")]
    assert isinstance(prompt_events[-1], ResultEvent)
    assert prompt_events[-1].result == (
        "I started both commands in the background, and I'll be notified when each one finishes."
    )

    for params in after_prompt:
        session.on_update(params)
    await _settle(session)
    # The last turn has no marker after it: the quiet period closes it, as it does in a real chat.
    await asyncio.sleep(0.05)

    late: list[Any] = []
    while not session._late_queue.empty():
        late.append(session._late_queue.get_nowait())
    replies = [event.result for event in late if isinstance(event, ResultEvent)]
    assert replies == [
        "`sleep 6; echo bg-ok` finished successfully (exit code 0). "
        "`sleep 7; echo bg-fail >&2; exit 3` is still running, and I'll get a notice when it ends.",
        "Both commands have now finished. `sleep 6; echo bg-ok` exited with code 0. "
        "`sleep 7; echo bg-fail >&2; exit 3` exited with code 3, as the script intended.",
    ]


def test_only_an_end_this_turn_could_have_answered_is_covered() -> None:
    """A subagent's end, or one observed before the turn began, is still announced.

    Neither is something the running turn was told about: a background subagent ends with no reply
    of its own, and an end seen before the prompt started is not one this turn could answer, even
    when its tail read lands after the turn opened.
    """
    journal = SimpleNamespace(user=lambda *_args, **_kwargs: None, event=lambda _row: None)
    session = offline_session(replace(CLAUDE, quiet_period_s=60.0), "", journal=journal)
    session._arm_quiet = lambda: None  # type: ignore[method-assign]  # the quiet timer is not under test
    session._prompt_active = False
    session._prompt_started_at = 100.0
    session._last_turn_output_at = 200.0
    session._deferred_ends = [
        ShellFinishedEvent(type="shell_finished", tool_use_id="call_shell", ended_at=150.0),
        ShellFinishedEvent(type="shell_finished", tool_use_id="call_subagent", ended_at=150.0, subagent=True),
        ShellFinishedEvent(type="shell_finished", tool_use_id="call_early", ended_at=50.0),
    ]

    session._flush_deferred_ends()

    queued = []
    while not session._late_queue.empty():
        queued.append(session._late_queue.get_nowait())
    assert [event.tool_use_id for event in queued if isinstance(event, ShellFinishedEvent)] == [
        "call_subagent",
        "call_early",
    ]
