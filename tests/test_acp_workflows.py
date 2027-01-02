"""Claude Workflow's run journal supplements the ACP wrapper, not the parent reply."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from ciao import claude_sessions
from ciao.models import AgentRequest, ChildRoundEvent
from ciao.providers.acp import workflows
from ciao.providers.acp.agents import ClaudeAcpProvider
from ciao.providers.acp.session import SessionJournal, journal_file
from ciao.web.chat_broker import event_to_json
from ciao.web.routes_chat import _attach_streams
from tests.test_acp_journal_subagents import _cards, _render
from tests.test_acp_subagent_sessions import ROOT, _session, _until
from tests.test_chat_streaming_boundary import _drain_case, _join, _ticks
from tests.test_start_stream_enospc_repro import admission_case


def append(path, *rows):
    with path.open("a") as out:
        for row in rows:
            print(json.dumps(row), file=out)


@pytest.fixture
def workflow(tmp_path, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    project = claude_sessions._get_project_dir(str(tmp_path.resolve()))
    run = project / ROOT / "subagents" / "workflows" / "run1"
    run.mkdir(parents=True)
    parent = project / f"{ROOT}.jsonl"
    append(parent, {
        "type": "user", "sessionId": ROOT,
        "message": {"content": [{"type": "tool_result", "tool_use_id": "w1"}]},
        "toolUseResult": {"status": "async_launched", "taskType": "local_workflow", "taskId": "task1",
                          "runId": "run1", "transcriptDir": str(run), "scriptPath": "/private/script"},
    })
    return parent, run / "journal.jsonl"


def start(i):
    return {"type": "started", "key": f"k{i}", "label": f"Check {i}", "agentId": f"a{i}"}


def result(i):
    return {"type": "result", "key": f"k{i}", "agentId": f"a{i}", "sessionId": ROOT, "result": "private"}


def complete(parent, task="task1"):
    append(parent, {
        "type": "user", "sessionId": ROOT, "turnOrigin": "task_notification",
        "message": {"content": f"<task-notification><task-id>{task}</task-id><tool-use-id>w1</tool-use-id>"
                               "<status>completed</status><result>private</result></task-notification>"},
    })


def launched(tmp_path):
    session = _session(tmp_path)
    session._cwd = tmp_path
    session._connection.conn = SimpleNamespace(cancel=AsyncMock())
    session._begin_prompt("launch")
    session.on_update({"sessionUpdate": "tool_call", "toolCallId": "w1", "title": "Workflow"})
    session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": "w1", "status": "completed"})
    session._prompt_active = False
    return session


@pytest.mark.asyncio
async def test_terminal_replay_does_not_start_a_native_turn(workflow, tmp_path):
    session = launched(tmp_path)
    armed = []
    session.late_turn_hook = lambda: armed.append(True)
    try:
        for status in ("completed", "failed"):
            session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": "w1", "status": status})
        assert not armed and not session.late_turn_open
        assert [r["type"] for r in SessionJournal.read(session._journal.path)] == ["user", "tool_use", "tool_result"]
    finally:
        await session.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("between_waves", [False, True])
async def test_workflow_keeps_provider_not_prompt_and_stop_fences_future_children(
    workflow, tmp_path, monkeypatch, between_waves,
):
    monkeypatch.setattr(workflows, "POLL_SECONDS", 0.01)
    _, run = workflow
    session = launched(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    provider._session = session
    provider._connection = session._connection
    try:
        if between_waves:
            append(run, start(1), result(1))
            await _until(lambda: "workflow:w1:a1" in session._journal.path.read_text())
        assert provider.background_work_outstanding and session.running_agents == 0
        assert not provider.native_followups_unsettled
        request = AgentRequest(prompt="continue", model="opus", mode="auto", provider="claude", resume_session=ROOT)
        assert provider._managed_entry_refusal(request) is None
        assert await provider._session_for(session._connection, request) == (session, False)
        await session.cancel()
        session._connection.conn.cancel.assert_awaited_once_with(ROOT)
        assert not provider.background_work_outstanding
        append(run, start(2), result(2))
        history = workflows.history_rows(tmp_path, ROOT, SessionJournal.read(session._journal.path))
        assert len(_cards(_render(history))) == int(between_waves)
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_terminal_notification_before_journal_flush(workflow, tmp_path, monkeypatch):
    monkeypatch.setattr(workflows, "POLL_SECONDS", 0.1)
    parent, run = workflow
    append(run, start(1), start(2))
    complete(parent)
    session = launched(tmp_path)
    try:
        await _until(lambda: "workflow:w1:a1" in session._journal.path.read_text())
        mid_flush = workflows.history_rows(tmp_path, ROOT, SessionJournal.read(session._journal.path))
        assert [c["state"] for c in _cards(_render(mid_flush))] == ["running", "running"]
        append(run, result(1))
        await _until(lambda: not session._workflows)
        rows = SessionJournal.read(session._journal.path)
        assert [r["subagent_status"] for r in rows if r.get("subagent_status")] == ["completed", "interrupted"]
        append(run, result(2))
        recovered = workflows.history_rows(tmp_path, ROOT, rows)
        assert [c["state"] for c in _cards(_render(recovered))] == ["done", "done"]
        assert len([r for r in recovered if r.get("subagent_status")]) == 2
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_failed_wrapper_releases_ownership_before_first_poll(workflow, tmp_path):
    session = _session(tmp_path)
    session._cwd = tmp_path
    session._begin_prompt("go")
    session.on_update({"sessionUpdate": "tool_call", "toolCallId": "w1", "title": "Workflow"})
    session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": "w1", "status": "failed"})
    assert not session.background_shells_running
    await session.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("shell_running", [False, True])
async def test_last_reader_releases_parked_native_reply_without_ending_drain(
    workflow, tmp_path, monkeypatch, admission_case, shell_running,
):
    manager, chat, _ = admission_case
    parent, run = workflow
    monkeypatch.setattr(workflows, "POLL_SECONDS", 0.1)
    append(run, start(1), result(1))
    complete(parent)
    session = launched(tmp_path)
    if shell_running:
        session._shells.track_unpolled("another", command="check")
    provider = ClaudeAcpProvider(tmp_path)
    provider._session = session
    provider._connection = session._connection
    manager._providers[chat.chat_id] = provider
    announced = []
    monkeypatch.setattr(manager, "_announce_result_ready", lambda *args: announced.append(args))
    task = asyncio.create_task(manager._drain_between_turns(chat.chat_id, chat.project_id))
    try:
        await _until(lambda: "workflow:w1:a1" in session._journal.path.read_text())
        answer = "The review is complete and the four reports are ready."
        session.on_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": answer}})
        session._close_late()
        await _ticks(20)
        assert chat.chat_id in manager._parked_result_announce and not announced
        await _until(lambda: not session.workflow_open)
        await _ticks(20)
        assert not task.done()
        assert [item[-1] for item in announced] == [answer]
        assert chat.chat_id not in manager._parked_result_announce
        assert manager.get_active_stream(chat.chat_id) is None
    finally:
        task.cancel()
        await _join(task)
        await session.close()
        manager._providers.pop(chat.chat_id, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("answer", ["none", "queued", "interrupted", "interrupted_with_retry"])
async def test_agent_exit_drains_queued_answer_before_releasing_park(
    workflow, tmp_path, monkeypatch, admission_case, answer,
):
    manager, chat, _ = admission_case
    session = launched(tmp_path)
    provider = ClaudeAcpProvider(tmp_path)
    provider._session = session
    provider._connection = session._connection
    session._connection.wait_exited = AsyncMock()
    manager._providers[chat.chat_id] = provider
    events = []
    monkeypatch.setattr(manager._events, "publish", events.append)
    manager._park_result_announce(chat.chat_id, chat.project_id, chat.title, "Earlier answer")
    task = asyncio.create_task(manager._drain_between_turns(chat.chat_id, chat.project_id))
    try:
        await _ticks(2)
        assert manager.result_pending(chat.chat_id)
        if answer == "queued":
            session.on_update({"sessionUpdate": "agent_message_chunk",
                               "content": {"type": "text", "text": "Queued answer"}})
            session._close_late()
        elif answer.startswith("interrupted"):
            if answer == "interrupted_with_retry":
                chat.failure_resend = {"prompt": "Unsent request"}
                chat.last_response_status = "error"
                chat.last_error = "Earlier failure"
            session.on_update({"sessionUpdate": "agent_message_chunk",
                               "content": {"type": "text", "text": "Partially streamed answer"}})
            assert session.own_late_turn_open
        await provider._report_exit(session._connection)
        await asyncio.wait_for(task, 2)
        assert not manager.result_pending(chat.chat_id)
        assert chat.chat_id not in manager._parked_result_announce
        ready = [e for e in events if e["type"] == "chat_result_ready"]
        if answer.startswith("interrupted"):
            [result] = [r for r in SessionJournal.read(session._journal.path) if r["type"] == "result"]
            assert result["is_error"] and "disconnected" in result["text"]
            assert chat.last_response_status == "error"
            assert any(e["type"] == "chat_streaming_done" and e["is_error"] for e in events)
            if answer == "interrupted_with_retry":
                assert chat.last_error == "Earlier failure" and not ready
            else:
                [notice] = ready
                assert notice["event_id"].startswith("notice:")
                assert notice["snippet"] == chat.last_error == result["text"]
        else:
            assert [e["snippet"] for e in ready] == ["Queued answer" if answer == "queued" else "Earlier answer"]
    finally:
        task.cancel()
        await _join(task)
        await session.close()
        manager._providers.pop(chat.chat_id, None)


@pytest.mark.asyncio
async def test_chat_stop_between_monitor_updates_cancels_the_monitor(tmp_path, admission_case):
    manager, chat, _ = admission_case
    service = manager._get_provider(chat.chat_id)
    provider = service.ensure_provider("claude")
    session = _session(tmp_path)
    session._connection.conn = SimpleNamespace(cancel=AsyncMock())
    provider._session = session
    provider._connection = session._connection
    try:
        session.on_update({"sessionUpdate": "tool_call", "toolCallId": "watch", "title": "Monitor"})
        session._close_late()
        assert not session.late_turn_open and manager.result_pending(chat.chat_id)
        assert await manager.stop_chat(chat.chat_id)
        session._connection.conn.cancel.assert_awaited_once_with(session.session_id)
        assert not session.monitor_open and not manager.result_pending(chat.chat_id)
    finally:
        await session.close()
        manager._providers.pop(chat.chat_id, None)


@pytest.mark.asyncio
async def test_explicit_stop_wins_over_delayed_child_result(workflow, tmp_path):
    parent, run = workflow
    append(run, start(1))
    session = launched(tmp_path)
    await _until(lambda: session.running_agents == 1)
    await session.cancel()
    complete(parent)
    append(run, result(1))
    rows = workflows.history_rows(tmp_path, ROOT, SessionJournal.read(session._journal.path))
    assert [c["state"] for c in _cards(_render(rows))] == ["failed"]


@pytest.mark.asyncio
async def test_four_children_after_prompt_and_reload(workflow, tmp_path, monkeypatch):
    monkeypatch.setattr(workflows, "POLL_SECONDS", 0.01)
    parent, run = workflow
    append(run, *map(start, range(4)), start(2))
    session = _session(tmp_path)
    session._cwd = tmp_path
    session._begin_prompt("go")
    launch = {"sessionUpdate": "tool_call", "toolCallId": "w1", "title": "Workflow",
              "_meta": {"claudeCode": {"toolName": "Workflow"}}, "rawInput": {"script": "private"}}
    session.on_update(launch)
    assert "private" not in session._journal.path.read_text()
    session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": "w1", "status": "completed"})
    await _until(lambda: session.running_agents == 4)
    session._prompt_active = False
    session.late_turn_hook = lambda: pytest.fail("reading a journal must not arm a managed turn")
    session._journal.event({"type": "result", "text": "Parent finished"})

    def rows():
        return SessionJournal.read(session._journal.path)

    cards = _cards(_render(rows()))
    assert [(c["agent_type"], c["description"], c["state"], c["workflow_tool_use_id"]) for c in cards] == [
        ("Workflow", f"Check {i}", "running", "w1") for i in range(4)
    ]
    append(run, result(2), result(2), {**result(0), "isError": True}, start(0))
    complete(parent, "other")
    await _until(lambda: session.running_agents == 2)
    append(run, result(3), result(1))
    complete(parent)
    await _until(lambda: session.running_agents == 0)
    assert [c["state"] for c in _cards(_render(rows()))] == ["failed", "done", "done", "done"]
    assert not session.own_late_turn_open
    events = []
    for queue in (session._queue, session._late_queue):
        while not queue.empty():
            events.append(queue.get_nowait())
    assert len([e for e in events if isinstance(e, ChildRoundEvent)]) == 8
    frames = [event_to_json(e) for e in events]
    assert [f["tool_use_id"] for f in frames if f and f.get("subagent_status")] == [
        f"workflow:w1:a{i}" for i in (2, 0, 3, 1)
    ]
    assert "private" not in str(frames) and str(tmp_path) not in str(rows())
    await _until(lambda: not session._workflows)
    session.on_update(launch)
    assert not session._workflows
    await session.close()


@pytest.mark.asyncio
async def test_existing_wrapper_backfill_missing_metadata_and_isolation(workflow, tmp_path):
    parent, run = workflow
    journal = SessionJournal(journal_file(tmp_path, "claude", ROOT))
    journal.event({"type": "tool_use", "tool_name": "Workflow", "tool_use_id": "w1", "tool_input": "private"})
    journal.event({"type": "text_delta", "text": "Answer"})
    append(run, {"type": "started"}, {"type": "started", "agentId": "a0"},
           {**result(0), "sessionId": "elsewhere"}, start(1), result(1))

    async def history():
        thread = await ClaudeAcpProvider.read_thread(tmp_path, ROOT, runtime_root=tmp_path)
        assert "private" not in str(thread)
        rendered = _render(thread["acp_journal"])
        assert rendered[-1]["content"] == "Answer"
        assert rendered[1]["tool_name"] == "_activity" and rendered[1]["tool_use_id"] == "w1"
        assert all(row["workflow_tool_use_id"] == "w1" for row in rendered[1:-1])
        return _cards(rendered)

    assert [c["state"] for c in await history()] == ["running", "done"]
    complete(parent)
    assert [c["state"] for c in await history()] == ["failed", "done"]
    outside = tmp_path / "outside"
    run.rename(outside)
    run.symlink_to(outside)
    assert not await history()
    run.unlink()
    outside.rename(run)
    parent.write_text(parent.read_text().replace('"runId": "run1"', '"runId": "../run1"'))
    assert not await history()


def test_same_child_id_in_distinct_runs_and_wrong_workspace(workflow, tmp_path):
    parent, run = workflow
    other = run.parent.with_name("run2") / "journal.jsonl"
    other.parent.mkdir()
    second = json.loads(parent.read_text())
    second["message"]["content"][0]["tool_use_id"] = "w2"
    second["toolUseResult"].update(taskId="task2", runId="run2", transcriptDir=str(other.parent))
    append(parent, second)
    append(run, start(0), result(0))
    append(other, start(0))
    rows = [{"type": "tool_use", "tool_name": "Workflow", "tool_use_id": call} for call in ("w1", "w2")]
    assert not _cards(_render(workflows.history_rows(tmp_path / "other", ROOT, rows)))
    once = workflows.history_rows(tmp_path, ROOT, rows)
    twice = workflows.history_rows(tmp_path, ROOT, once)
    assert once == twice
    assert [(c["tool_use_id"], c["state"]) for c in _cards(_render(twice))] == [
        ("workflow:w1:a0", "done"), ("workflow:w2:a0", "running"),
    ]


@pytest.mark.asyncio
async def test_stop_settles_only_owned_children_and_no_detached_reader(workflow, tmp_path):
    parent, run = workflow
    append(run, start(1), {**start(2), "sessionId": "another"})
    session = _session(tmp_path)
    session._cwd = tmp_path
    session._begin_prompt("go")
    session.on_update({"sessionUpdate": "tool_call", "toolCallId": "w1", "title": "Workflow"})
    await _until(lambda: session.running_agents == 1)
    await session.close()
    assert not session.running_agents and not session._workflows
    assert SessionJournal.read(session._journal.path)[-1]["subagent_status"] == "interrupted"


@pytest.mark.asyncio
async def test_late_workflow_batch_closes_without_replacing_answer(admission_case, monkeypatch):
    manager, chat, _ = admission_case
    chat.last_response = "Original answer"
    chat.failure_id = "retry-me"
    delivered = asyncio.Queue()
    unrelated = asyncio.Queue()
    sockets = [
        asyncio.create_task(_attach_streams(SimpleNamespace(send_json=queue.put), manager, key))
        for key, queue in ((chat.chat_id, delivered), ("other", unrelated))
    ]
    await _ticks(2)
    for queue in (delivered, unrelated):
        assert queue.get_nowait()["name"] == "ciao.permission_state"  # Every socket opens with it.
    watch = manager._broker.watch_dispatch(chat.chat_id)

    async def script(release):
        yield ChildRoundEvent("child_round", "workflow:w1:a1", "started")
        event = workflows.child_event("w1", "a1", label="Check")
        event.workflow_batch_end = True
        yield event
        await release.wait()

    _, release, seen = _drain_case(manager, chat, monkeypatch, script)
    manager._streaming.start_between_turns_drain(chat.chat_id, chat.project_id)
    task = manager._between_turn_drains[chat.chat_id]
    try:
        await _ticks(20)
        assert not any(e["type"].startswith("chat_streaming_") for e in seen.published)
        assert not seen.registered and manager.get_active_stream(chat.chat_id) is None
        frame = await asyncio.wait_for(delivered.get(), 2)
        assert frame["type"] == "TOOL_CALL_START" and frame["ciao"]["workflow_tool_use_id"] == "w1"
        assert frame["toolCallName"] == "Agent"
        for kind in ("TOOL_CALL_ARGS", "TOOL_CALL_END", "SUBAGENT_STARTED", "SUBAGENT_FINISHED"):
            part = await asyncio.wait_for(delivered.get(), 2)
            assert part["type"] == kind
            key = "subagentRunId" if kind.startswith("SUBAGENT_") else "toolCallId"
            assert part[key] == frame["toolCallId"]
        assert part["outcome"]["type"] == "suspended"
        assert unrelated.empty() and delivered.empty()
        assert chat.last_response == "Original answer" and chat.failure_id == "retry-me"
        batch = watch.take()
        assert batch.done and [e["type"] async for e in batch.subscribe()] == ["child_round", "tool_use"]
    finally:
        manager._broker.release_dispatch_watch(chat.chat_id, watch)
        for socket in sockets:
            socket.cancel()
        release.set()
        await _join(task, *sockets)
