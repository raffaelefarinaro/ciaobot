"""Background shell liveness: a launched shell settles when its process ends, never on a pid reuse.

The process table is a fake here: nothing is signalled and no real process is started.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock

import pytest

from ciao import shell_wake
from ciao.models import ToolUseEvent
from ciao.providers.acp import session as session_module
from ciao.providers.acp.agents import OPENCODE, OpencodeAcpProvider
from ciao.providers.acp.connection import AcpConnection
from ciao.providers.acp.normalize import UpdateNormalizer
from ciao.providers.acp.session import AcpSession
from ciao.providers.acp.shell_liveness import MAX_TRACKED, ShellLiveness

STARTED = "Thu Nov 20 10:00:00 2026"
LATER = "Thu Nov 20 11:30:00 2026"


def _ids(settled: list[tuple[str, object]]) -> list[str]:
    return [call_id for call_id, _ in settled]


def test_a_live_pid_with_its_start_time_is_not_settled() -> None:
    shells = ShellLiveness()
    assert shells.track("call-1", 4242, {4242: (1, STARTED)})
    assert shells.settled({4242: (1, STARTED), 1: (0, "boot")}) == []
    assert shells.tracking


def test_a_vanished_pid_settles_once_and_stops_being_tracked() -> None:
    shells = ShellLiveness()
    shells.track("call-1", 4242, {4242: (1, STARTED)})
    assert _ids(shells.settled({1: (0, "boot")})) == ["call-1"]
    assert not shells.tracking
    assert shells.settled({1: (0, "boot")}) == []


def test_a_reused_pid_with_a_different_start_time_counts_as_gone() -> None:
    shells = ShellLiveness()
    shells.track("call-1", 4242, {4242: (1, STARTED)})
    assert _ids(shells.settled({4242: (1, LATER)})) == ["call-1"]


def test_an_empty_table_settles_nothing_so_a_failed_ps_cannot_end_every_shell() -> None:
    shells = ShellLiveness()
    shells.track("call-1", 4242, {4242: (1, STARTED)})
    assert shells.settled({}) == []
    assert shells.tracking


def test_a_pid_absent_at_launch_is_not_tracked() -> None:
    shells = ShellLiveness()
    assert shells.track("call-1", 4242, {1: (0, "boot")}) is False
    assert not shells.tracking


def test_tracking_is_capped_and_a_repeat_is_idempotent() -> None:
    shells = ShellLiveness()
    table = {pid: (1, STARTED) for pid in range(100, 100 + MAX_TRACKED + 5)}
    accepted = [shells.track(f"call-{pid}", pid, table) for pid in table]
    assert accepted.count(True) == MAX_TRACKED
    assert shells.track("call-100", 100, table) is True


def _session_stub() -> AcpSession:
    # Only the state the shell watch touches; the rest of a session is not needed here.
    session = AcpSession.__new__(AcpSession)
    session.shells_hook = None
    session._shells_reported = 0
    session._agents_reported = 0
    session._shells = ShellLiveness()
    session._shell_task = None
    session._shell_commands = {}
    session._normalizer = UpdateNormalizer(OPENCODE, "root")
    session._deferred_ends = []
    session._end_tasks = set()
    session._ended_shells = {}
    session.continuation_hook = None
    session._late_speaking = False
    session._prompt_active = False
    session._idle_checkpoint_hook = None
    session._idle_generation = 0
    session._idle_checkpoint_pending = None
    session._idle_checkpoint_waiting = None
    session._idle_checkpoint_enabled = True
    session._idle_checkpoint_closed = False
    return session


async def _settle_ends(session: AcpSession) -> None:
    """Let the tasks that read a shell's output tail and deliver its end notice finish."""
    while session._end_tasks:
        await asyncio.wait(list(session._end_tasks), timeout=2)


def _background_ack(call_id: str, pid: int) -> ToolUseEvent:
    return ToolUseEvent(type="tool_result", tool_use_id=call_id, background=True, shell=True, shell_pid=pid)


@pytest.mark.asyncio
async def test_the_watch_emits_a_settle_through_the_session_path_when_the_process_ends(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table: dict[int, tuple[int, str]] = {4242: (1, STARTED)}
    monkeypatch.setattr(session_module, "process_table", lambda: dict(table))
    monkeypatch.setattr(session_module, "CHECK_INTERVAL_S", 0.01)
    session = _session_stub()
    emitted: list[tuple[list[Any], str]] = []
    session._note_update = lambda events, *, kind: emitted.append((events, kind))  # type: ignore[method-assign]
    ended: list[list[Any]] = []
    session._touch_late = lambda events, *, substantive: ended.append(events)  # type: ignore[method-assign]

    session._track_shells([_background_ack("call-bg", 4242)])
    assert session._shell_task is not None
    await asyncio.sleep(0.03)
    assert emitted == []  # still alive

    table.clear()
    table[1] = (0, "boot")  # launchd still there: a real table is never empty
    await asyncio.wait_for(session._shell_task, timeout=2)
    await _settle_ends(session)
    (events, kind), = emitted
    assert kind == "shell_settle"
    (settle,) = events
    assert (settle.type, settle.tool_use_id, settle.background, settle.is_error, settle.exit_code) == (
        "tool_result", "call-bg", False, False, None,
    )
    assert not session._shells.tracking
    # The end event goes once, on the late path, and names the shell (no output file here).
    (end,) = [e for batch in ended for e in batch]
    assert (end.type, end.tool_use_id, end.output_tail) == ("shell_finished", "call-bg", None)


@pytest.mark.asyncio
async def test_a_pid_reused_during_the_watch_is_settled_not_kept_alive(monkeypatch: pytest.MonkeyPatch) -> None:
    table: dict[int, tuple[int, str]] = {4242: (1, STARTED)}
    monkeypatch.setattr(session_module, "process_table", lambda: dict(table))
    monkeypatch.setattr(session_module, "CHECK_INTERVAL_S", 0.01)
    session = _session_stub()
    emitted: list[str] = []
    session._note_update = lambda events, *, kind: emitted.append(events[0].tool_use_id)  # type: ignore[method-assign,index]
    session._touch_late = lambda events, *, substantive: None  # type: ignore[method-assign]

    session._track_shells([_background_ack("call-bg", 4242)])
    table[4242] = (1, LATER)
    await asyncio.wait_for(session._shell_task, timeout=2)
    await _settle_ends(session)
    assert emitted == ["call-bg"]


def test_a_foreground_result_or_a_pidless_ack_starts_no_watch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_module, "process_table", lambda: {4242: (1, STARTED)})
    session = _session_stub()
    session._track_shells([
        ToolUseEvent(type="tool_result", tool_use_id="fg", exit_code=0),
        ToolUseEvent(type="tool_result", tool_use_id="bg", background=True, shell=True, shell_pid=None),
    ])
    # A pid-less background shell (Claude) is tracked to end by its settle, never polled.
    assert session._shell_task is None
    assert session._shells.tracking and not session._shells.polling
    assert session._shells.settled({1: (0, "boot")}) == []  # the poll never ends it


@pytest.mark.asyncio
async def test_a_launched_shell_keeps_its_command_and_output_path_for_the_end_notice(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_module, "process_table", lambda: {4242: (1, STARTED)})
    session = _session_stub()
    session._track_shells([
        ToolUseEvent(type="tool_use", tool_use_id="call-bg", tool_input="npm run dev", shell=True, shell_background=True),
    ])
    session._track_shells([
        ToolUseEvent(
            type="tool_result", tool_use_id="call-bg", background=True, shell=True, shell_pid=4242,
            output_path="/tmp/out.log",
        ),
    ])
    (_, shell), = [(c, s) for c, s in session._shells._tracked.items()]
    assert (shell.command, shell.output_path) == ("npm run dev", "/tmp/out.log")
    assert "call-bg" not in session._shell_commands
    assert session._shell_task is not None
    session._shell_task.cancel()


@pytest.mark.asyncio
async def test_a_settled_shell_is_never_tracked_again_from_a_replayed_acknowledgement() -> None:
    shells = ShellLiveness()
    assert shells.track("call-1", 4242, {4242: (1, STARTED)})
    assert _ids(shells.settled({1: (0, "boot")})) == ["call-1"]
    assert shells.track("call-1", 4242, {4242: (1, STARTED)}) is False
    assert not shells.tracking


def _tool_result(call_id: str, exit_code: int | None = None) -> ToolUseEvent:
    return ToolUseEvent(type="tool_result", tool_use_id=call_id, is_error=False, exit_code=exit_code)


@pytest.mark.asyncio
async def test_a_claude_terminal_exit_settles_the_shell_once_with_its_exit_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The normalizer's settle (Claude terminal_exit) ends the shell with the real code. The poll
    # that follows must find it already released: exactly one end notice, never a second one.
    table: dict[int, tuple[int, str]] = {4242: (1, STARTED), 1: (0, "boot")}
    monkeypatch.setattr(session_module, "process_table", lambda: dict(table))
    session = _session_stub()
    ended: list[Any] = []
    session._touch_late = lambda events, *, substantive: ended.extend(events)  # type: ignore[method-assign]
    session._track_shells([_background_ack("call-bg", 4242)])
    session._note_update([_tool_result("call-bg", exit_code=3)], kind="tool_result")
    await _settle_ends(session)
    notices = [e for e in ended if e.type == "shell_finished"]
    assert [(e.tool_use_id, e.exit_code) for e in notices] == [("call-bg", 3)]
    assert not session._shells.tracking
    assert session._shells.settled({1: (0, "boot")}) == []  # the poll has nothing left to end


@pytest.mark.asyncio
async def test_a_poll_settle_then_a_late_terminal_exit_ends_the_shell_only_once() -> None:
    session = _session_stub()
    ended: list[Any] = []
    session._touch_late = lambda events, *, substantive: ended.extend(events)  # type: ignore[method-assign]
    session._shells.track("call-bg", 4242, {4242: (1, STARTED)}, command="make", output_path="")
    for call_id, shell in session._shells.settled({1: (0, "boot")}):
        session._end_shell(call_id, shell, None)
    session._note_update([_tool_result("call-bg", exit_code=0)], kind="tool_result")
    await _settle_ends(session)
    notices = [e for e in ended if e.type == "shell_finished"]
    assert [(e.tool_use_id, e.exit_code) for e in notices] == [("call-bg", None)]


@pytest.mark.asyncio
async def test_a_shell_ending_during_a_prompt_waits_and_never_opens_a_late_turn() -> None:
    session = _session_stub()
    session._late_open = False
    session._prompt_active = True
    ended: list[Any] = []
    session._touch_late = lambda events, *, substantive: ended.extend(events)  # type: ignore[method-assign]
    session._shells.track("call-bg", 4242, {4242: (1, STARTED)}, command="make")
    session._finish_shells([_tool_result("call-bg", exit_code=0)])
    await _settle_ends(session)
    assert ended == []  # not delivered while the prompt runs
    assert session._deferred_ends and session.background_shells_running
    session._prompt_active = False
    session._flush_deferred_ends()
    assert [e.tool_use_id for e in ended] == ["call-bg"]
    assert not session._deferred_ends


def test_a_tracked_shell_counts_as_background_work_until_it_settles() -> None:
    session = _session_stub()
    session._shells.track("call-bg", 4242, {4242: (1, STARTED)})
    assert session.background_shells_running
    session._shells.release("call-bg")
    assert not session.background_shells_running


def test_the_provider_reports_a_running_shell_as_background_work() -> None:
    from ciao.providers.acp.provider import AcpProvider

    session = _session_stub()
    session._late_open = False
    session._shells.track("call-bg", 4242, {4242: (1, STARTED)})
    provider = AcpProvider.__new__(AcpProvider)
    provider._session = session
    assert provider.background_work_outstanding is True
    session._shells.release("call-bg")
    assert provider.background_work_outstanding is False


def test_an_echoed_pid_and_path_in_command_output_are_never_tracked() -> None:
    # A command that prints "PID: 1234" and "streaming to: /x.output" (with a shell ID) is an
    # ordinary result: pid and path come only from structured metadata, so nothing is tracked.
    from ciao.providers.acp.agents import OPENCODE
    from ciao.providers.acp.normalize import UpdateNormalizer

    normalizer = UpdateNormalizer(OPENCODE, "ses_root")
    normalizer.feed({
        "sessionUpdate": "tool_call", "toolCallId": "c1", "name": "shell", "title": "shell",
        "kind": "execute", "status": "pending", "rawInput": {"command": "echo", "background": True},
    })
    events = normalizer.feed({
        "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "kind": "execute",
        "rawInput": {"command": "echo", "background": True},
        "content": [{"type": "content", "content": {
            "type": "text",
            "text": "shell ID: sh_fake1\nPID: 1234\nstreaming to: /tmp/x.output",
        }}],
    })
    results = [e for e in events if getattr(e, "type", "") == "tool_result"]
    assert results, events
    assert all(e.shell_pid is None and e.output_path == "" for e in results)


# -- a background subagent's end is named as a subagent, not a shell ------------------------

_SUBAGENT_RUN = Path(__file__).parent / "fixtures" / "acp" / "opencode_subagent_run.jsonl"
_CHILD_METHOD = "opencode/session/child_update"


@pytest.mark.asyncio
async def test_an_opencode_background_subagent_ends_with_a_subagent_notice(tmp_path: Path) -> None:
    # The captured OpenCode wire run: the subagent's launch is acknowledged as running, and the
    # child's terminal status ends it after the prompt. Its notice must not read as a shell.
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    ended: list[Any] = []
    counts: list[int] = []
    session.shells_hook = lambda: counts.append(session.running_agents)
    session._touch_late = lambda events, *, substantive: ended.extend(events)  # type: ignore[method-assign]
    for line in _SUBAGENT_RUN.read_text(encoding="utf-8").splitlines():
        _feed(session, provider, normalizer, line)
        if json.loads(line).get("params", {}).get("status") == "created":
            assert counts == [1]  # the child is live before the tool acknowledgement
            assert session.running_shells == 0
    await _settle_ends(session)

    (end,) = [event for event in ended if event.type == "shell_finished"]
    assert (end.tool_use_id, end.subagent, end.command) == (
        "call_6dad53e1b72a40bab9ed61ca", True, "[general] Sleep 5 then reply done",
    )
    head = shell_wake.shell_finished_prompt([end]).splitlines()[2]
    assert head.startswith("— subagent [general] Sleep 5 then reply done (ran ")
    assert "shell" not in head
    assert not session.background_shells_running
    assert counts == [1, 0]


def test_a_background_shell_keeps_its_command_label() -> None:
    session = _session_stub()
    session._track_shells([ToolUseEvent(
        type="tool_use", tool_name="shell", tool_input="npm run dev", tool_use_id="call-sh",
        shell=True, shell_background=True,
    )])
    session._track_shells([ToolUseEvent(type="tool_result", tool_use_id="call-sh", background=True, shell=True)])
    shell = session._shells.release("call-sh")
    assert shell is not None and shell.command == "npm run dev"


# -- a subagent launched by OpenCode's own continuation: only its child session reaches us -----

# Shapes from a real Workspace care run: after subagent A finished, OpenCode's continuation
# launched subagent B, and no subagent call for B reached the client, only B's child session.
_CONTINUATION = Path(__file__).parent / "fixtures" / "acp" / "opencode_continuation_subagent.jsonl"
_CHILD_B = "child:ses_dde8ee974ffeWXuOEWEM82ZMrG"


@pytest.mark.asyncio
async def test_terminal_first_child_never_becomes_running(tmp_path: Path) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "root")
    session = _session_stub()
    emitted: list[Any] = []
    session._touch_late = lambda events, *, substantive: emitted.extend(events)  # type: ignore[method-assign]
    message = {"method": _CHILD_METHOD, "params": {"rootSessionId": "root", "childSessionId": "child1",
               "parentSessionId": "root", "type": "status", "status": "completed", "title": "done"}}
    _feed(session, provider, normalizer, json.dumps(message))
    _feed(session, provider, normalizer, json.dumps(message))
    _feed(session, provider, normalizer, json.dumps({
        **message, "params": {**message["params"], "status": "created"},
    }))
    await _settle_ends(session)
    assert session.running_agents == 0
    assert [event.type for event in emitted] == ["tool_use", "tool_result"]


@pytest.mark.asyncio
@pytest.mark.parametrize("ack_order", ["before_terminal", "after_terminal", "during_next_round"])
async def test_native_round_is_counted_once_when_the_title_differs(
    tmp_path: Path, ack_order: str,
) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    emitted: list[Any] = []
    counts: list[int] = []
    session._touch_late = lambda events, *, substantive: emitted.extend(events)  # type: ignore[method-assign]
    session.shells_hook = lambda: counts.append(session.running_agents)
    lines = [json.loads(line) for line in _SUBAGENT_RUN.read_text(encoding="utf-8").splitlines()]
    ack = next(line for line in lines if line.get("params", {}).get("update", {}).get("rawOutput", {}).get(
        "metadata", {},
    ).get("sessionID"))
    for line in lines:
        if line.get("method") == _CHILD_METHOD:
            line["params"]["title"] = "A different transcript title"
        if line is not ack or ack_order == "before_terminal":
            _feed(session, provider, normalizer, json.dumps(line))
    if ack_order == "during_next_round":
        running = next(line for line in lines if line.get("params", {}).get("status") == "running")
        _feed(session, provider, normalizer, json.dumps(running))
    _feed(session, provider, normalizer, json.dumps(ack))
    _feed(session, provider, normalizer, json.dumps(ack))
    await _settle_ends(session)

    assert counts == ([1, 0, 1] if ack_order == "during_next_round" else [1, 0])
    assert session.running_shells == 0
    assert sum(event.type == "shell_finished" for event in emitted) == 1
    call = ack["params"]["update"]["toolCallId"]
    assert [event.subagent_status for event in emitted
            if event.type == "tool_result" and event.tool_use_id == call and not event.background] == ["completed"]


@pytest.mark.asyncio
async def test_reassigned_title_match_finishes_without_a_transcript_result(tmp_path: Path) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    emitted: list[tuple[Any, bool]] = []
    counts: list[int] = []
    session._touch_late = lambda events, *, substantive: emitted.extend(  # type: ignore[method-assign]
        (event, substantive) for event in events
    )
    session.shells_hook = lambda: counts.append(session.running_agents)
    lines = [json.loads(line) for line in _SUBAGENT_RUN.read_text(encoding="utf-8").splitlines()]
    created = next(line for line in lines if line.get("params", {}).get("status") == "created")
    launch = next(line for line in lines if line.get("params", {}).get("update", {}).get("status") == "completed")

    def feed(frame: dict[str, Any]) -> None:
        _feed(session, provider, normalizer, json.dumps(frame))

    for frame in lines[:lines.index(created) + 1]:
        feed(frame)
    # The existing Agent row provisionally claimed A. The explicit acknowledgement names B.
    assert not any(getattr(event, "tool_name", "") == "Subagent" for event, _ in emitted)
    a_started, = (event for event, _ in emitted if event.type == "child_round")
    child_a = created["params"]["childSessionId"]
    child_b = {**created["params"], "childSessionId": "ses_b", "title": "Other title"}
    feed({**created, "params": child_b})
    launch["params"]["update"]["rawOutput"]["metadata"]["sessionID"] = child_b["childSessionId"]
    feed(launch)
    emitted.clear()

    feed({**created, "params": {**created["params"], "status": "completed"}})
    await _settle_ends(session)  # no subsequent wire traffic is needed to deliver A's end
    assert [(event.round_id, event.status, substantive) for event, substantive in emitted
            if event.type == "child_round"] == [(a_started.round_id, "completed", False)]
    assert [(event.type, event.tool_use_id, substantive) for event, substantive in emitted
            if event.type != "child_round"] == [
        ("shell_finished", f"child:{child_a}", False),
    ]
    assert counts == [1, 2, 1]

    feed({**created, "params": {**child_b, "status": "completed"}})
    await _settle_ends(session)
    assert counts == [1, 2, 1, 0]
    assert [event.tool_use_id for event, _ in emitted if event.type == "shell_finished"] == [
        f"child:{child_a}", launch["params"]["update"]["toolCallId"],
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("another_round", ["absent", "running", "completed"])
async def test_reused_child_that_finishes_before_its_id_is_populated_settles_the_named_call(
    tmp_path: Path, another_round: str,
) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    emitted: list[Any] = []
    session._touch_late = lambda events, *, substantive: emitted.extend(events)  # type: ignore[method-assign]
    lines = [json.loads(line) for line in _SUBAGENT_RUN.read_text(encoding="utf-8").splitlines()]
    pending = next(line for line in lines if line.get("params", {}).get("update", {}).get("status") == "pending")
    populated = next(line for line in lines if line.get("params", {}).get("update", {}).get("status") == "in_progress")
    launch = next(line for line in lines if line.get("params", {}).get("update", {}).get("status") == "completed")
    running = next(line for line in lines if line.get("params", {}).get("status") == "running")
    terminal = next(line for line in lines if line.get("params", {}).get("status") == "completed")
    child_id = running["params"]["childSessionId"]

    def feed(frame: dict[str, Any]) -> None:
        _feed(session, provider, normalizer, json.dumps(frame))

    for frame in lines:
        feed(frame)
    await _settle_ends(session)
    assert session.running_agents == 0
    for frame in (pending, populated, launch):
        frame["params"]["update"]["toolCallId"] = "call_followup"
    populated["params"]["update"]["rawInput"]["sessionID"] = child_id

    feed(pending)
    feed(running)
    feed({**terminal, "params": {**terminal["params"], "status": "failed"}})
    if another_round != "absent":
        feed(running)
    # The next round may start before populated input and settle before the acknowledgement.
    feed(populated)
    if another_round == "completed":
        feed(terminal)
    feed(launch)
    feed(launch)
    await _settle_ends(session)

    results = [event for event in emitted if event.type == "tool_result" and event.tool_use_id == "call_followup"]
    assert [(event.background, event.subagent_status, event.is_error) for event in results] == [(False, "failed", True)]
    assert session.running_agents == (1 if another_round == "running" else 0)


@pytest.mark.asyncio
async def test_repeated_native_child_round_and_nested_owner_count_independently(tmp_path: Path) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    emitted: list[Any] = []
    counts: list[int] = []
    session._touch_late = lambda events, *, substantive: emitted.extend(events)  # type: ignore[method-assign]
    session.shells_hook = lambda: counts.append(session.running_agents)
    lines = [json.loads(line) for line in _CONTINUATION.read_text(encoding="utf-8").splitlines()]
    created, running, *_, done = [line for line in lines if line.get("method") == _CHILD_METHOD]
    child = created["params"]["childSessionId"]

    def feed(frame: dict[str, Any]) -> None:
        _feed(session, provider, normalizer, json.dumps(frame))

    grandchild = {**running, "params": {**running["params"], "childSessionId": "ses_grandchild",
                                        "parentSessionId": child, "depth": 2}}
    feed(created)
    feed(running)
    feed(grandchild)
    feed(done)
    assert session.running_agents == 1  # the grandchild can outlive its parent
    feed(running)  # same child's next round has no second `created`
    feed({**grandchild, "params": {**grandchild["params"], "status": "interrupted"}})
    feed(done)
    feed(done)  # duplicate terminal cannot open a third round
    await _settle_ends(session)

    assert counts == [1, 2, 1, 2, 1, 0]
    (first, nested, second) = [event for event in emitted if event.type == "tool_use"]
    assert nested.parent_tool_use_id == first.tool_use_id
    (nested_result,) = [event for event in emitted
                        if event.type == "tool_result" and event.tool_use_id == nested.tool_use_id]
    assert nested_result.parent_tool_use_id == first.tool_use_id
    assert second.tool_use_id != first.tool_use_id
    assert len({event.tool_use_id for event in emitted if event.type == "shell_finished"}) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("exit_connection", [False, True], ids=["stop", "exit"])
async def test_native_rounds_clear_and_cannot_restart_from_old_connection_frames(
    tmp_path: Path, exit_connection: bool,
) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    session._late_open = False
    session._late_queue = asyncio.Queue()
    session._broker = SimpleNamespace(cancel_all=lambda: [])  # type: ignore[assignment]
    session._touch_late = lambda events, *, substantive: None  # type: ignore[method-assign]
    cancel = AsyncMock()
    connection = SimpleNamespace(alive=True, wait_exited=AsyncMock(), conn=SimpleNamespace(cancel=cancel))
    session._connection = provider._connection = cast(AcpConnection, connection)
    provider._session = session
    counts: list[int] = []
    provider.shells_hook = lambda: counts.append(provider.running_agents)
    session.shells_hook = provider.shells_hook

    frames = [line for line in _CONTINUATION.read_text(encoding="utf-8").splitlines() if _CHILD_METHOD in line]
    _feed(session, provider, normalizer, frames[0])
    assert counts == [1]
    if exit_connection:
        connection.alive = False
        await provider._report_exit(provider._connection)
    else:
        await session.cancel()
        cancel.assert_awaited_once_with(normalizer.session_id)
    for line in frames[1:]:
        _feed(session, provider, normalizer, line)
    assert counts == [1, 0]
    assert not session.background_shells_running
    assert not provider.background_work_outstanding

    if exit_connection:
        # A replacement connection starts with a new normalizer, even for the same root ID.
        connection.alive = True
        normalizer = UpdateNormalizer(OPENCODE, normalizer.session_id)
    else:
        normalizer.resume_children()  # the next prompt resumes live tracking
    _feed(session, provider, normalizer, frames[1])
    assert counts == [1, 0, 1]


def _feed(session: AcpSession, provider: OpencodeAcpProvider, normalizer: UpdateNormalizer, line: str) -> None:
    session._normalizer = normalizer
    session.session_id = normalizer.session_id
    session._replaying = False
    message = json.loads(line)
    if message.get("method") == "session/update":
        session.on_update(message["params"])
    elif message.get("method") == _CHILD_METHOD:
        session.on_ext(_CHILD_METHOD, message["params"], provider.ext_update)


@pytest.mark.asyncio
async def test_a_child_no_call_claims_is_background_work_until_it_ends(tmp_path: Path) -> None:
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_e0815d817ffeh7L7ocNuPWytBu")
    session = _session_stub()
    ended: list[Any] = []
    session._touch_late = lambda events, *, substantive: ended.extend(events)  # type: ignore[method-assign]
    # Turn 1: subagent A is launched by a call and finishes.
    for line in _SUBAGENT_RUN.read_text(encoding="utf-8").splitlines():
        _feed(session, provider, normalizer, line)
    await _settle_ends(session)
    assert not session.background_shells_running

    lines = _CONTINUATION.read_text(encoding="utf-8").splitlines()
    for line in lines[:-1]:
        _feed(session, provider, normalizer, line)
    # B runs: its child session is the only sign, and it counts as background work.
    assert session.background_shells_running
    assert session.running_shells == 0  # a subagent, not a shell
    assert session.running_agents == 1

    _feed(session, provider, normalizer, lines[-1])
    await _settle_ends(session)
    assert not session.background_shells_running
    assert session.running_agents == 0
    ends = [event for event in ended if event.type == "shell_finished"]
    assert [(event.tool_use_id, event.subagent, event.command) for event in ends][-1] == (
        _CHILD_B, True, "Review recent memory",
    )


def test_a_child_claimed_after_its_own_node_opened_closes_that_node_too(tmp_path: Path) -> None:
    # The child's title did not match the call's description, so it opened its own node; the
    # launch acknowledgement then claimed it. Its end must close both, or the node stays running.
    provider = OpencodeAcpProvider(tmp_path)
    normalizer = UpdateNormalizer(OPENCODE, "ses_root")
    provider.ext_update(normalizer, _CHILD_METHOD, {
        "rootSessionId": "ses_root", "childSessionId": "ses_b", "parentSessionId": "ses_root",
        "depth": 1, "title": "Other", "type": "status", "status": "created",
    })
    assert normalizer.running_agents == 1
    normalizer.feed({"sessionUpdate": "tool_call", "toolCallId": "call_a", "name": "subagent", "kind": "think",
                     "title": "subagent", "rawInput": {"agent": "general", "description": "Scan"}})
    normalizer.feed({"sessionUpdate": "tool_call_update", "toolCallId": "call_a", "status": "completed",
                     "rawOutput": {"metadata": {"sessionID": "ses_b", "status": "running"}}})
    done = provider.ext_update(normalizer, _CHILD_METHOD, {
        "rootSessionId": "ses_root", "childSessionId": "ses_b", "parentSessionId": "ses_root",
        "depth": 1, "title": "Other", "type": "status", "status": "completed",
    })
    assert {(event.tool_use_id, event.type) for event in done} == {
        ("child:ses_b", "tool_result"), ("call_a", "tool_result"),
    }
    assert normalizer.running_agents == 0
