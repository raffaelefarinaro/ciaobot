"""Subagents-RFD child sessions (Claude): start, resume, end and stop of a background subagent.

``claude_rfd_background_subagent.jsonl`` is the wire of a real claude-agent-acp 0.115.0 run with
``clientCapabilities.subagents`` declared (inbound ``session/update`` frames and the two prompt
results; auth, usage and command frames left out): a background Agent launch, the turn ending
while it runs, its end, a SendMessage resume in the next turn, and its second end.

``claude_rfd_subagent_waits_on_shell.jsonl`` is another real run: the background subagent starts
a background Bash and ends its turn waiting on it (``idle``), Claude resumes it when the shell
exits (``running`` with no delegation), and it replies and ends.
"""

from __future__ import annotations

import asyncio
import json
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest

from ciao import provider_registry
from ciao.models import AgentRequest, ChildRoundEvent, ModelChangedEvent, ShellFinishedEvent, StreamEvent, ToolUseEvent
from ciao.provider_registry import ProviderDescriptor
from ciao.provider_service import ProviderService
from ciao.providers.acp.agents import CLAUDE, ClaudeAcpProvider
from ciao.providers.acp.connection import SUBAGENT_SESSION_UPDATE, SUBAGENT_UPDATE_KINDS
from ciao.providers.acp.normalize import UpdateNormalizer
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.provider import AcpProvider, AgentClient
from ciao.providers.acp.session import AcpSession, SessionJournal, _IdleCheckpoint
from tests.acp_helpers import read_calls, write_scenario

FIXTURE = Path(__file__).parent / "fixtures" / "acp" / "claude_rfd_background_subagent.jsonl"
WAITS = Path(__file__).parent / "fixtures" / "acp" / "claude_rfd_subagent_waits_on_shell.jsonl"
ROOT = "f467155e-199c-47e0-be4e-478363dec7af"
CHILD = "abf2ee00de7db2b33"
LAUNCH = "toolu_01BCGMzTJr8HcPPdQEA2tpM6"  # the hidden Agent call, named by the first delegation
RESUME = "toolu_01Ne7goFwB8YfQhuuEq2pAxM"  # the hidden SendMessage call that resumed the child


def _frames(path: Path = FIXTURE) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _raw(frame: dict[str, Any]) -> bool:
    update = frame.get("params", {}).get("update", {})
    return frame.get("method") == "session/update" and update.get("sessionUpdate") in SUBAGENT_UPDATE_KINDS


def _turns() -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """(first turn, after it, second turn, after it): the frames split at each prompt result."""
    frames = _frames()
    results = [index for index, frame in enumerate(frames) if "result" in frame]
    first, second = results
    # The second prompt starts at its ToolSearch call, the first root tool call after the first end.
    start = next(
        index for index, frame in enumerate(frames)
        if index > first and frame.get("params", {}).get("update", {}).get("sessionUpdate") == "tool_call"
        and frame["params"]["sessionId"] == ROOT
    )
    return frames[:first], frames[first + 1:start], frames[start:second], frames[second + 1:]


class _NoConnection:
    alive = True
    agent_capabilities: dict[str, Any] = {}


def _session(tmp_path: Path, root: str = ROOT) -> AcpSession:
    return AcpSession(
        _NoConnection(),  # type: ignore[arg-type]
        replace(CLAUDE, quiet_period_s=0.05),
        session_id=root,
        config_options=[],
        journal=SessionJournal(tmp_path / "journal.jsonl"),
        broker=PermissionBroker(lambda _event: None),
    )


def _feed(session: AcpSession, provider: AcpProvider, frames: list[dict[str, Any]]) -> list[StreamEvent]:
    """Deliver frames as the client does, and return every event they queued."""
    for frame in frames:
        if _raw(frame):
            session.on_ext(SUBAGENT_SESSION_UPDATE, frame["params"], provider.ext_update)
        elif frame.get("method") == "session/update":
            session.on_update(frame["params"])
    events: list[StreamEvent] = []
    for queue in (session._queue, session._late_queue):
        while not queue.empty():
            item = queue.get_nowait()
            if not isinstance(item, _IdleCheckpoint):
                events.append(item)
    return events


def _cards(events: list[StreamEvent]) -> list[ToolUseEvent]:
    return [e for e in events if isinstance(e, ToolUseEvent) and e.type == "tool_use" and e.tool_name == "Agent"]


def _results(events: list[StreamEvent], call_id: str) -> list[ToolUseEvent]:
    return [e for e in events if isinstance(e, ToolUseEvent) and e.type == "tool_result" and e.tool_use_id == call_id]


@pytest.mark.asyncio
async def test_recorded_background_subagent_runs_until_its_real_end_and_again_when_resumed(tmp_path: Path) -> None:
    session = _session(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    reported: list[int] = []
    session.shells_hook = lambda: reported.append(session.running_agents)
    first, between, second, after = _turns()

    events = _feed(session, provider, first)
    # The launch's tool call is hidden: the card comes from the announcement and the delegation.
    [card] = _cards(events)
    assert card.tool_use_id == LAUNCH
    assert card.tool_input == "[general-purpose] Sleep probe"
    assert card.parent_tool_use_id is None
    assert not _results(events, LAUNCH)  # nothing settles the card at launch
    assert session.running_agents == 1
    assert any(isinstance(e, ChildRoundEvent) and e.status == "started" for e in events)
    assert session._normalizer.working_child_sessions == [CHILD]
    await asyncio.sleep(0.1)  # the first turn's text closes as its own turn before the child goes on
    _feed(session, provider, [])

    events = _feed(session, provider, between)
    steps = [e for e in events if isinstance(e, ToolUseEvent) and e.type == "tool_use" and e.tool_name == "Bash"]
    assert [step.parent_tool_use_id for step in steps] == [LAUNCH]
    [settled] = _results(events, LAUNCH)
    assert settled.subagent_status == "completed" and settled.is_error is False
    assert session.running_agents == 0
    # The child's reply is nested; only the main agent's own continuation is top-level text.
    top = "".join(e.text for e in events if getattr(e, "type", "") == "text" and e.parent_tool_use_id is None)  # type: ignore[attr-defined]
    assert top.startswith("The background sleep probe finished")
    child_text = [e for e in events if getattr(e, "type", "") == "text" and e.parent_tool_use_id == LAUNCH]  # type: ignore[attr-defined]
    assert [e.text for e in child_text] == ["done-1"]  # type: ignore[attr-defined]
    await asyncio.sleep(0.3)
    ends = [e for e in _feed(session, provider, []) if isinstance(e, ShellFinishedEvent)]
    assert [(end.tool_use_id, end.subagent, end.command) for end in ends] == [(LAUNCH, True, "Sleep probe")]

    events = _feed(session, provider, second)
    [resumed] = _cards(events)
    assert resumed.tool_use_id == RESUME
    assert resumed.tool_input == "[general-purpose] Sleep probe"
    assert session.running_agents == 1
    steps = [e for e in events if isinstance(e, ToolUseEvent) and e.type == "tool_use" and e.tool_name == "Bash"]
    assert [step.parent_tool_use_id for step in steps] == [RESUME]

    events = _feed(session, provider, after)
    [settled] = _results(events, RESUME)
    assert settled.subagent_status == "completed"
    assert session.running_agents == 0
    assert reported == [1, 0, 1, 0]


@pytest.mark.asyncio
async def test_a_subagent_waiting_on_its_own_shell_runs_until_the_shell_ends(tmp_path: Path) -> None:
    frames = _frames(WAITS)
    session = _session(tmp_path, frames[0]["params"]["sessionId"])
    provider = ClaudeAcpProvider(tmp_path)
    reported: list[int] = []
    session.shells_hook = lambda: reported.append(session.running_agents)
    end = next(i for i, f in enumerate(frames) if "result" in f)
    pause = next(i for i, f in enumerate(frames) if f.get("params", {}).get("update", {}).get("state") == {
        "state": "idle", "stopReason": "end_turn"})
    shell_exit = next(i for i, f in enumerate(frames) if "terminal_exit" in json.dumps(f))
    launch = "toolu_017VHwWrn4dkJQZ7zZXQ8uBZ"
    session._prompt_active = True
    events = _feed(session, provider, frames[:end])
    session._prompt_active = False
    assert [card.tool_use_id for card in _cards(events)] == [launch]
    events = _feed(session, provider, frames[end + 1:pause + 1])
    # The child's turn ended on a wait for its background Bash: it still runs, and its card too.
    assert session.running_agents == 1 and not _results(events, launch)
    events = _feed(session, provider, frames[pause + 1:shell_exit + 1])
    [settled] = _results(events, launch)
    assert settled.subagent_status == "completed"
    events = _feed(session, provider, frames[shell_exit + 1:])
    # Claude resumes it on its own when the shell exits: a round of its own, under its own card.
    [resumed] = _cards(events)
    assert resumed.tool_use_id.startswith("child-round:")
    assert _results(events, resumed.tool_use_id)[0].subagent_status == "completed"
    assert session.running_agents == 0
    # The count drops only at the shell's exit, the real end of the first round's work.
    assert [count for index, count in enumerate(reported) if index == 0 or reported[index - 1] != count] == [
        1, 0, 1, 0]


@pytest.mark.asyncio
async def test_a_subagent_that_ends_inside_a_turn_sends_no_notice(tmp_path: Path) -> None:
    session = _session(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    session._prompt_active = True  # a foreground subagent, or a background one ending in a later turn
    for update in (_announce(CHILD, {"state": "running"}), _delegate(CHILD, LAUNCH),
                   _announce(CHILD, {"state": "idle", "stopReason": "end_turn"})):
        session.on_ext(SUBAGENT_SESSION_UPDATE, update, provider.ext_update)
    await asyncio.sleep(0)
    assert session.running_agents == 0
    assert not session._deferred_ends and not session._end_tasks and not session._ended_shells


def test_a_load_replay_journals_each_subagent_card_settled(tmp_path: Path) -> None:
    frames = _frames(WAITS)
    root = frames[0]["params"]["sessionId"]
    session = _session(tmp_path, root)
    provider = ClaudeAcpProvider(tmp_path)
    session._replaying = True  # as `session/load` delivers them: child sessions and RFD updates included
    for frame in frames:
        if _raw(frame):
            session.on_ext(SUBAGENT_SESSION_UPDATE, frame["params"], provider.ext_update)
        elif frame.get("method") == "session/update":
            session.on_update(frame["params"])
    session._replaying = False
    assert session.running_agents == 0  # a replay is history: nothing runs from it
    session._rebuild(session._replay)
    rows = [json.loads(line) for line in (tmp_path / "journal.jsonl").read_text().splitlines()]
    cards = [row["tool_use_id"] for row in rows if row.get("type") == "tool_use" and row.get("tool_name") == "Agent"]
    assert cards[0] == "toolu_017VHwWrn4dkJQZ7zZXQ8uBZ" and len(cards) == 2
    settled = {row["tool_use_id"]: row["subagent_status"] for row in rows
               if row.get("type") == "tool_result" and row.get("tool_use_id") in cards}
    assert settled == dict.fromkeys(cards, "completed")
    steps = [row for row in rows if row.get("type") == "tool_use" and row.get("tool_name") == "Bash"]
    assert [row["parent_tool_use_id"] for row in steps] == [cards[0]]


def test_a_failed_end_with_an_error_is_failed_and_a_cancel_does_not_wait_on_shells() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    events = normalizer.feed_subagent(_announce(CHILD, {
        "state": "idle", "stopReason": "end_turn", "error": {"code": -32603, "message": "x"}}))
    assert _results(events, f"child:{CHILD}")[0].subagent_status == "failed"
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    normalizer._child_shells[CHILD] = {"toolu_shell": None}
    events = normalizer.feed_subagent(_announce(CHILD, {"state": "idle", "stopReason": "cancelled"}))
    assert normalizer.running_agents == 0
    assert [e.subagent_status for e in events if isinstance(e, ToolUseEvent) and e.type == "tool_result"] == [
        "interrupted"]


@pytest.mark.parametrize(("state", "status", "is_error"), [
    ({"state": "idle", "stopReason": "end_turn"}, "completed", False),
    ({"state": "idle", "stopReason": "cancelled"}, "interrupted", True),
    ({"state": "idle", "stopReason": "error"}, "failed", True),
    ({"state": "idle"}, "interrupted", True),
    ({"state": "unknown"}, "interrupted", True),
])
def test_every_end_state_settles_the_round(state: dict[str, Any], status: str, is_error: bool) -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    normalizer.feed_subagent(_delegate(CHILD, LAUNCH))
    events = normalizer.feed_subagent(_announce(CHILD, state))
    [result] = _results(events, LAUNCH)
    assert (result.subagent_status, result.is_error) == (status, is_error)
    assert normalizer.running_agents == 0
    assert [child.notice_id for child in normalizer.take_finished_children()] == [LAUNCH]


def test_requires_action_keeps_the_child_running_and_a_second_running_is_not_a_new_round() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    normalizer.feed_subagent(_announce(CHILD, {"state": "requires_action"}))
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    assert normalizer.running_agents == 1
    assert [e.status for e in normalizer.take_child_lifecycle()] == ["started"]


def test_child_traffic_before_any_delegation_shows_the_card_under_the_child_node() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    events = normalizer.feed_child_session(CHILD, _text("working"))
    [card] = _cards(events)
    assert card.tool_use_id == f"child:{CHILD}"
    assert events[-1].parent_tool_use_id == f"child:{CHILD}"  # type: ignore[union-attr]
    # A late delegation does not rename a card already shown.
    assert normalizer.feed_subagent(_delegate(CHILD, LAUNCH)) == []
    [result] = _results(normalizer.feed_subagent(_announce(CHILD, {"state": "idle", "stopReason": "end_turn"})),
                        f"child:{CHILD}")
    assert result.subagent_status == "completed"


def test_an_end_with_no_card_shown_still_shows_and_settles_one() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    events = normalizer.feed_subagent(_announce(CHILD, {"state": "idle", "stopReason": "end_turn"}))
    assert [card.tool_use_id for card in _cards(events)] == [f"child:{CHILD}"]
    assert _results(events, f"child:{CHILD}")[0].subagent_status == "completed"


def test_foreign_and_malformed_announcements_are_ignored() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    assert normalizer.feed_subagent({"sessionId": "someone-else", "update": {
        "sessionUpdate": "subagent_update", "sessionId": CHILD, "state": {"state": "running"}}}) == []
    for child in ("", ROOT, "a\nb", "x" * 200, 7):
        normalizer.feed_subagent(_announce(child, {"state": "running"}))  # type: ignore[arg-type]
    assert normalizer.running_agents == 0
    assert normalizer.feed_child_session(CHILD, _text("unannounced")) == []
    # A known child announced again by another parent is not re-parented.
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    nested = {"sessionId": "other-child", "update": {
        "sessionUpdate": "subagent_update", "sessionId": CHILD, "state": {"state": "idle", "stopReason": "end_turn"}}}
    assert normalizer.feed_subagent(nested) == []
    assert normalizer.running_agents == 1


def test_a_nested_subagent_nests_its_card_under_its_parent_card() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    normalizer.feed_subagent(_delegate(CHILD, LAUNCH))
    grandchild = "a0000000000000001"
    normalizer.feed_subagent({"sessionId": CHILD, "update": {
        "sessionUpdate": "subagent_update", "sessionId": grandchild, "title": "Inner", "state": {"state": "running"}}})
    events = normalizer.feed_subagent({"sessionId": CHILD, "update": {
        "sessionUpdate": "session_message", "messageId": "toolu_inner", "senderSessionId": CHILD,
        "recipientSessionId": grandchild, "content": []}})
    [card] = _cards(events)
    assert (card.tool_use_id, card.parent_tool_use_id, card.tool_input) == ("toolu_inner", LAUNCH, "Inner")
    assert normalizer.running_agents == 2


def test_child_session_metadata_never_reaches_the_root() -> None:
    normalizer = UpdateNormalizer(CLAUDE, ROOT)
    normalizer.current_values["model"] = "opus"
    normalizer.feed_subagent(_announce(CHILD, {"state": "running"}))
    update = {"sessionUpdate": "config_option_update", "configOptions": [{"id": "model", "currentValue": "haiku"}]}
    assert normalizer.feed_child_session(CHILD, update) == []
    assert normalizer.feed_child_session(CHILD, {"sessionUpdate": "usage_update", "used": 1, "size": 2}) == []
    assert normalizer.current_values["model"] == "opus" and "context_used" not in normalizer.usage
    assert not any(isinstance(e, ModelChangedEvent) for e in normalizer.feed_child_session(CHILD, update))


@pytest.mark.asyncio
async def test_agent_exit_clears_the_count_and_settles_the_card_in_the_journal(tmp_path: Path) -> None:
    session = _session(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    first, _between, _second, _after = _turns()
    _feed(session, provider, first)
    assert session.running_agents == 1
    session.on_agent_exit()
    assert session.running_agents == 0
    rows = [json.loads(line) for line in (tmp_path / "journal.jsonl").read_text().splitlines()]
    settles = [row for row in rows if row.get("type") == "tool_result" and row.get("tool_use_id") == LAUNCH]
    assert settles and settles[-1]["subagent_status"] == "interrupted"
    # A late end after the exit changes nothing.
    assert _feed(session, provider, [_frame(_announce(CHILD, {"state": "idle", "stopReason": "end_turn"}))]) == []


@pytest.mark.asyncio
async def test_a_subagent_permission_request_is_brokered_under_the_chat_session(tmp_path: Path) -> None:
    session = _session(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    _feed(session, provider, _turns()[0])
    asked: list[str] = []

    class Broker:
        async def request(self, session_id: str, call: Any, options: Any) -> dict[str, Any]:
            asked.append(session_id)
            return {"outcome": "cancelled"}

    client = AgentClient()  # type: ignore[abstract]
    client.session = session
    client.broker = Broker()  # type: ignore[assignment]
    call = SimpleNamespace(model_dump=lambda **_: {"toolCallId": "toolu_x"})
    await client.request_permission(CHILD, call, [])
    await client.request_permission("not-a-child", call, [])
    assert asked == [ROOT, "not-a-child"]


# -- through the real connection, against the scripted agent -------------------------------------


class RfdAcpProvider(AcpProvider):
    spec: ClassVar[Any]


def _install(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, **scenario: Any) -> tuple[SimpleNamespace, Path]:
    spec, calls = write_scenario(tmp_path, **scenario)
    descriptor = ProviderDescriptor(
        id="fake", label="Fake agent", short_label="Fake", cli_label="Fake",
        factory_path="tests.test_acp_subagent_sessions:RfdAcpProvider",
        acp_spec_path="tests.test_acp_subagent_sessions:RFD_SPEC",
    )
    monkeypatch.setattr(sys.modules[__name__], "RFD_SPEC", spec, raising=False)
    monkeypatch.setattr(RfdAcpProvider, "spec", spec, raising=False)
    monkeypatch.setattr(provider_registry, "_DESCRIPTORS", (descriptor,))
    monkeypatch.setattr(provider_registry, "_BY_ID", {"fake": descriptor})
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    return SimpleNamespace(workspace_root=workspace, state_path=tmp_path / "runtime" / "state.json"), calls


def _request() -> AgentRequest:
    return AgentRequest(prompt="hello", model="fake-model", mode="auto", provider="fake")


async def _until(predicate: Any, timeout: float = 5.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition never held")
        await asyncio.sleep(0.01)


def _steps(frames: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{"raw": frame["params"]} for frame in frames if frame.get("method") == "session/update"]


@pytest.mark.asyncio
async def test_the_turn_ends_while_the_subagent_runs_and_the_count_follows_its_real_end(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first, between, _second, _after = _turns()
    release = tmp_path / "release"
    config, calls = _install(
        monkeypatch, tmp_path, sessions=[ROOT], prompts=[{"steps": _steps(first)}],
        after_prompt=_steps(between), after_prompt_release_file=str(release),
        spec_subagent_sessions=True, spec_quiet_period_s=0.2,
    )
    service = ProviderService(config)  # type: ignore[arg-type]
    events = await asyncio.wait_for(_collect(service), timeout=10)

    [raw_init] = [call["params"] for call in read_calls(calls) if call["method"] == "raw_initialize"]
    assert raw_init["clientCapabilities"]["subagents"] == {}
    assert [card.tool_use_id for card in _cards(events)] == [LAUNCH]
    provider = service.provider
    assert provider is not None
    assert provider.running_agents == 1  # the turn is over; its background subagent is not
    assert service.background_work_outstanding

    release.write_text("go")
    late: list[StreamEvent] = []

    async def drain() -> None:
        async for event in service.drain_events():
            late.append(event)
            if _results(late, LAUNCH) and any(isinstance(e, ShellFinishedEvent) for e in late):
                return

    await asyncio.wait_for(drain(), timeout=10)
    assert _results(late, LAUNCH)[0].subagent_status == "completed"
    assert provider.running_agents == 0


@pytest.mark.asyncio
async def test_a_spec_without_subagent_sessions_declares_none(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"])
    service = ProviderService(config)  # type: ignore[arg-type]
    await asyncio.wait_for(_collect(service), timeout=10)
    [raw_init] = [call["params"] for call in read_calls(calls) if call["method"] == "raw_initialize"]
    assert "subagents" not in raw_init["clientCapabilities"]


@pytest.mark.asyncio
async def test_stop_between_turns_cancels_the_working_child_session_and_clears_the_count(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first, _between, _second, _after = _turns()
    config, calls = _install(
        monkeypatch, tmp_path, sessions=[ROOT], prompts=[{"steps": _steps(first)}],
        spec_subagent_sessions=True,
    )
    service = ProviderService(config)  # type: ignore[arg-type]
    await asyncio.wait_for(_collect(service), timeout=10)
    provider = service.provider
    assert provider is not None and provider.running_agents == 1

    await provider.abort_session(ROOT)

    assert provider.running_agents == 0
    await _until(lambda: len([c for c in read_calls(calls) if c["method"] == "session/cancel"]) == 2)
    cancelled = [c["params"]["sessionId"] for c in read_calls(calls) if c["method"] == "session/cancel"]
    assert cancelled == [ROOT, CHILD]


async def _collect(service: ProviderService) -> list[StreamEvent]:
    return [event async for event in service.execute_streaming(_request())]


def _announce(child: str, state: dict[str, Any]) -> dict[str, Any]:
    return {"sessionId": ROOT, "update": {
        "sessionUpdate": "subagent_update", "sessionId": child, "title": "Sleep probe",
        "description": "general-purpose", "state": state}}


def _delegate(child: str, message: str) -> dict[str, Any]:
    return {"sessionId": ROOT, "update": {
        "sessionUpdate": "session_message", "messageId": message, "senderSessionId": ROOT,
        "recipientSessionId": child, "content": [{"type": "text", "text": "prompt text"}]}}


def _frame(params: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "method": "session/update", "params": params}


def _text(text: str) -> dict[str, Any]:
    return {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}
