"""Security invariants for the managed MCP transport."""

import pytest
import httpx2
import json
import asyncio
import logging
import shlex
import sys
from dataclasses import replace
import threading
import contextlib
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.exceptions import MCPError
from contextlib import asynccontextmanager

from ciao.mcp_server import AgentSessionRegistry, Operation, _READ
from ciao.control_plane import CiaoControlPlane, ControlPlaneError
from ciao.agent_surface import AgentDispatcher
from mcp import types
from ciao.web.app import create_app
from tests.test_mcp_server import _service, _work_project_pcm, _chat_create_control_plane
from tests.test_agent_surface import _task_service
from tests.test_chat_teardown_refusal import _chat, _make_manager
from tests.test_task_delegation import (
    _world, _create, _delegate, _attempt_store, _end_turns, _tasks_dir,
    _register_agent_chat, _principal,
)


@pytest.mark.parametrize("case", ["wake", "host", "host_multiple", "host_stop", "host_queue", "host_error",
                                  "host_new_send", "host_early",
                                  "immediate", "error", "stop", "queue_removed", "workspace", "plan",
                                  "provider", "session", "question", "timeout", "new_turn", "wake_origin", "idle"])
async def test_managed_archive_check_after_background(tmp_path, monkeypatch, case):
    from ciao.models import ResultEvent, ShellFinishedEvent
    from ciao.web.chat_broker import ChatStream

    pcm = _make_manager(tmp_path)
    config = pcm._config
    config.persist_workspace_registry()
    project, chat = _chat(pcm)
    chat.session_id = "session"
    chat_id = chat.chat_id
    plane = CiaoControlPlane(config, project_chat_manager=pcm, schedule_manager=None)
    pcm._mcp_service.bind(plane)
    attachment = pcm._mcp_service.attachment_for_chat(chat, project)
    principal = replace(_principal(), chat_id=chat_id, project_id=project.project_id,
                        token_id=attachment.generation)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "original"
    stream = ChatStream()
    stream.managed_mcp = attachment
    stream.start_execution(chat.turn_reference(0))
    pcm._broker.register(chat_id, stream)

    async def drain():
        yield ResultEvent(type="result", result="CI has finished")

    provider = SimpleNamespace(background_work_outstanding=case != "idle", cli_connected=True,
                               current_session_id=chat.session_id, background_activity_age=0, drain_events=drain)
    pcm._providers[chat_id] = provider
    starts = []
    monkeypatch.setattr(pcm._streaming, "start_drive", lambda **kwargs: starts.append(kwargs))
    if case == "wake_origin":
        stream.foreground_origin = "background_run"
        chat.user_turn_origin["0"] = "background_run"
    if case == "timeout":
        monkeypatch.setattr("ciao.web.chat_service.SCHEDULE_FOLLOW_UP_MAX_S", 0)

    def request():
        return plane.request_managed_chat_archive(principal, after_background=case != "immediate")

    if case in {"idle", "wake_origin"}:
        with pytest.raises(ControlPlaneError):
            request()
        assert not plane._deferred_actions
        return
    receipt = request()["data"]
    if case != "immediate":
        assert receipt["action"] == "chat_archive_check"
        with pytest.raises(ControlPlaneError):
            request()
    assert len(plane._deferred_actions) == 1
    action = plane._deferred_actions[receipt["action_id"]]
    if case in {"queue_removed", "host_queue"}:
        assert pcm.queue_message(chat_id, "New request", entry_id="msg")
        assert pcm.remove_queue(chat_id, "msg")
    async def finish_shell(call_id):
        pcm._note_shell_finished(chat_id, ShellFinishedEvent(
            type="shell_finished", tool_use_id=call_id, command="check-ci", exit_code=0,
        ))
        await pcm._shell_finished_flushes[chat_id]

    monkeypatch.setattr("ciao.web.project_chats.SHELL_FINISHED_WINDOW_S", 0)
    if case == "host_early":
        provider.background_work_outstanding = False
        await finish_shell("final")
        assert not stream.has_pending and not starts
    if case not in {"error", "host_error"}:
        stream.completed_execution = stream.execution
    stream.finish()
    pcm._broker.clear(chat_id, stream)
    if case != "immediate":
        await asyncio.sleep(0)
    assert not starts
    if case.startswith("host"):
        if case == "host_new_send":
            newer = pcm.start_stream(chat_id, "New request")
            assert starts.pop()["prompt"] == "New request"
            newer.completed_execution = newer.start_execution(newer.admitted_turn)
            newer.finish()
            pcm._broker.clear(chat_id, newer)
        if case == "host_multiple":
            await finish_shell("first")
            first, = starts
            assert "archive" not in first["prompt"]
            earlier = first["stream"]
            earlier.completed_execution = earlier.start_execution(earlier.admitted_turn)
            earlier.finish()
            pcm._broker.clear(chat_id, earlier)
        if case == "host_stop":
            pcm._stop_counts[chat_id] = 1
        provider.background_work_outstanding = False
        if case == "host_early":
            pcm._background_followup_terminal(chat_id, park=False)
            await pcm._shell_finished_flushes[chat_id]
        else:
            await finish_shell("final")
        assert "check-ci" in starts[-1]["prompt"]
    elif case in {"wake", "immediate"}:
        await pcm._drain_between_turns(chat_id, project.project_id)
        assert chat.last_response == "CI has finished"
        provider.background_work_outstanding = False
    elif case == "stop":
        pcm._stop_counts[chat_id] = 1
    elif case == "workspace":
        config.workspace(project.workspace).lifetime_id = "replaced"
        config.persist_workspace_registry()
    elif case == "plan":
        chat.mode = "plan"
    elif case == "provider":
        pcm._providers.pop(chat_id)
    elif case == "session":
        provider.current_session_id = "different"
    elif case == "question":
        chat.pending_question = {"question": "Continue?"}
    elif case == "new_turn":
        chat.user_turn_count += 1
    async with asyncio.timeout(2):
        while not action["completed_at"]:
            await asyncio.sleep(0.01)
    assert not chat.archived
    assert chat.archive_review is None
    if case in {"wake", "host", "host_multiple", "host_early"}:
        assert action["status"] == "completed", action
        assert len(starts) == (2 if case == "host_multiple" else 1)
        wake = starts[-1]
        assert wake["chat_id"] == chat_id and wake["stream"].foreground_origin == "background_run"
        assert chat.user_turn_count == len(starts) + 1 and chat.user_turn_origin["1"] == "background_run"
        assert not wake["stream"].background and wake["stream"].followup_scope is not None
        prompt = wake["prompt"]
        assert "archive" in prompt and "only if" in prompt
    elif case == "immediate":
        assert action["status"] == "failed" and not starts
        assert "chat changed" in action["error"]
    else:
        assert action["status"] == "cancelled", action
        if case.startswith("host"):
            wake, = starts
            assert "archive" not in wake["prompt"]
        else:
            assert not starts


@pytest.mark.parametrize("case", ["success", "queued", "active", "review", "revoked", "foreign", "higher_mode"])
async def test_sdk_archive_another_chat(tmp_path, monkeypatch, case):
    from unittest.mock import AsyncMock
    from ciao.models import AgentRequest, ChatContext
    from ciao.web.chat_broker import ChatStream
    from tests.test_managed_chat_tools import _world, _session, _call

    world = _world(tmp_path, monkeypatch)
    pcm, caller, target = world.pcm, world.caller, world.target
    service = pcm._mcp_service
    caller.mode = target.mode = "auto"
    caller.user_turn_count = 1
    caller.user_turn_ids["0"] = "request"
    stream = ChatStream()
    stream.start_execution(caller.turn_reference(0))
    pcm._broker.register(caller.chat_id, stream)
    attachment = service.attachment_for_chat(caller, world.caller_project)
    stream.managed_mcp = attachment
    monkeypatch.setattr(service, "attachment_for_chat", lambda *_: attachment)
    postprocess = AsyncMock()
    monkeypatch.setattr(pcm, "run_archive_postprocess", postprocess)
    pcm._transcripts.record_turn(
        AgentRequest(prompt="Brief", model="sonnet", mode="auto", resume_session=None, images=[]),
        ctx=ChatContext.for_web(target.chat_id), response_text="Finished", effective_model="sonnet",
        session_id="session", usage={}, quota={}, input_kind="text", provider=target.provider,
    )
    read = pcm._read_archive_inputs

    def render(*args, **kwargs):
        result = read(*args, **kwargs)
        if case == "revoked":
            service.registry.stop_execution(attachment.bearer)
        return result

    monkeypatch.setattr(pcm, "_read_archive_inputs", render)
    if case == "queued":
        target.pending_queue.append({"id": "queued", "prompt": "New work"})
    if case == "active":
        pcm._broker.register(target.chat_id, ChatStream())
    if case == "review":
        # Native work drained but the managed follow-up hasn't been delivered yet.
        target.archive_review = lambda *_: True
    if case == "higher_mode":
        target.mode = "bypass"
    async with _session(world, execution="unattended") as session:
        result = await _call(session, "chat", {
            "action": "archive", "chat_id": world.foreign_chat.chat_id if case == "foreign" else target.chat_id,
        })
    assert not caller.archived and not world.foreign_chat.archived
    if case == "success":
        assert result["ok"] and result["data"]["chat_id"] == target.chat_id
        assert target.archived and "Finished" in (tmp_path / target.archive_path).read_text()
        postprocess.assert_awaited_once()
    else:
        assert result["error"]["code"] == {
            "queued": "chat_busy", "active": "chat_busy", "review": "chat_busy", "revoked": "execution_unverified",
            "foreign": "chat_not_found", "higher_mode": "mode_ceiling_refused",
        }[case]
        assert not target.archived
        postprocess.assert_not_awaited()


@pytest.mark.parametrize("case", ["success", "error", "stopped", "queue_removed", "automation", "refusal",
                                  "opt_out", "later_opt_out", "temporary", "broken_schedule", "mode_change", "plan",
                                  "learned", "pinned", "unsure"])
async def test_sdk_archive_suggestion(tmp_path, monkeypatch, case):
    from ciao.models import ResultEvent
    from ciao.schedules import ScheduleStore
    from ciao.task_board import TaskBoardStore

    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    pcm = _make_manager(tmp_path)
    config = pcm._config
    pcm.schedule_store = ScheduleStore(config.state_path.parent)
    if case == "broken_schedule":
        pcm.schedule_store.path.write_text("{")
    owner = threading.get_ident()
    board_list = TaskBoardStore.list
    scans = []

    def read_board(store):
        scans.append(threading.get_ident())
        return board_list(store)

    monkeypatch.setattr(TaskBoardStore, "list", read_board)
    config.persist_workspace_registry()
    project, chat = _chat(pcm)
    if case == "pinned":
        chat.pinned_file_path = str(tmp_path / "proposal.md")
    elif case == "unsure":
        chat.unsure_discussion = True
    other = pcm.create_chat(project.project_id, title="Untouched")
    service = pcm._mcp_service
    plane = CiaoControlPlane(config, project_chat_manager=pcm, schedule_manager=None)
    service.bind(plane)
    app = create_app(config, mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))

    async def flags():
        row = chat.to_dict()
        await pcm.add_archive_flags([row])
        return row["archive_suggested"], row["archive_eligible"]

    async def run(prompt, *, refusal=False, permanent=False, skip=False):
        attachment = service.attachment_for_chat(chat, project)
        token = attachment.bearer
        entered, finish = asyncio.Event(), asyncio.Event()

        async def provider_turn(chat_id, prompt, **kwargs):
            pcm._broker.get(chat_id).managed_mcp = attachment
            entered.set()
            await finish.wait()
            yield ResultEvent(type="result", result="Done", is_error=case == "error", stopped=case == "stopped")

        monkeypatch.setattr(pcm, "stream_chat", provider_turn)
        unattended = case == "automation"
        stream = pcm.start_stream(chat.chat_id, prompt, unattended=unattended,
                                  send_id="sample" if case == "learned" else "",
                                  _interaction_source="typed" if case == "learned" else "")
        try:
            await asyncio.wait_for(entered.wait(), 5)
            assert await flags() == (False, False)
            async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
                async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        await session.list_tools()
                        assert service.registry.begin_execution(token, unattended=unattended)
                        context = await session.call_tool("context", {"action": "get"})
                        assert context.structured_content["ok"], context

                        async def call(action, **args):
                            result = await session.call_tool("chat", {"action": action, **args})
                            return result.structured_content or {}

                        dismiss = "dismiss_archive_suggestion"
                        for action in ("suggest_archive", "suggest_replies", dismiss):
                            with pytest.raises(MCPError, match="Tool request rejected"):
                                await call(action, chat_id=other.chat_id)
                        if case == "learned":
                            import time
                            from ciao.web.commands import Command

                            monkeypatch.setattr("ciao.web.commands.list_picker_entries", lambda *_: (
                                [Command("inspect", "Read-only inspection", "", "project", "")], []))
                            now = int(time.time())
                            for n in range(26):
                                previous = pcm.create_chat(project.project_id, title="Separate chat")
                                previous.interactions = {
                                    "scope": [pcm.picker_scope(chat).workspace_lifetime, project.project_id],
                                    "events": [
                                        [now - 100 + n, "proposal", "typed", "other", ""],
                                        [now - 50 + n, "at:patch-ready", "typed", "/inspect", ""],
                                    ],
                                }
                            refused = (await call("interaction", workflow="private-address"))["error"]
                            assert refused["code"] == "label_not_recognised" and "fix-bug" in refused["message"]
                            result = await call("interaction", workflow="prepare-patch",
                                                situation="patch-ready", candidates=["inspect"])
                            assert result["data"]["suggestion_pending"], result
                            assert not chat.reply_suggestions
                            assert (await call("interaction", workflow="update-label-list"))["error"]["code"] == (
                                "already_labelled")
                        elif case == "plan":
                            pcm.update_chat(chat.chat_id, mode="plan")
                            result = await call("suggest_replies", items=[{"reply": "Show the tests"}])
                            assert result["error"]["code"] == "plan_mode_read_only"
                        elif permanent:
                            assert not stream.previous_archive_suggestion
                            assert not (await call(dismiss)).get("ok")
                            assert (await call(dismiss, permanent=True))["data"]["archive_suggestion_dismissed"]
                        elif refusal:
                            assert stream.previous_archive_suggestion
                            for _ in range(2):
                                assert (await call(dismiss))["data"]["archive_suggestion_dismissed"]
                            assert not (await call("suggest_archive"))["data"]["suggestion_pending"]
                        elif skip:
                            if case == "temporary":
                                assert not (await call(dismiss)).get("ok")
                        else:
                            assert not (await call(dismiss)).get("ok")
                            if unattended:
                                assert not (await call(dismiss, permanent=True)).get("ok")
                            result = await call("suggest_archive")
                            assert result["ok"] is (not unattended), result
                            if unattended:
                                assert result["error"]["code"] == "automated_turn"
                                assert (await call("interaction", workflow="fix-bug"))["error"]["code"] == "automated_turn"
                                assert (await call("follow_up"))["error"]["code"] == "automated_turn"
                            choices = [{"reply": "Show the tests"}]
                            if case == "success":
                                from ciao.web.commands import Command

                                def picker(root, provider, repo):
                                    assert root == config.agent_root(project.workspace)
                                    assert provider == chat.provider and repo == (project.repo_path or "")
                                    return [Command("review", "Inspect changes", "", "project", "private")], []

                                monkeypatch.setattr("ciao.web.commands.list_picker_entries", picker)
                                choices.append({"command": "review"})
                            replies = await call("suggest_replies", items=choices)
                            assert replies["ok"] is (not unattended), replies
                            assert chat.reply_suggestions is None
                            if case == "success":
                                for invalid in ([], [{"reply": "Yes", "label": "No"}], [{"reply": "/run"}],
                                                [{"command": "foreign"}],
                                                [{"command": "review", "description": "untrusted"}]):
                                    assert not (await call("suggest_replies", items=invalid)).get("ok")
                        assert await flags() == (False, False)
                        if case == "queue_removed":
                            assert pcm.queue_message(chat.chat_id, "Wait", entry_id="wait")
                            assert pcm.remove_queue(chat.chat_id, "wait")
                        if case == "mode_change":
                            initial = chat.mode
                            pcm.update_chat(chat.chat_id, mode="plan")
                            pcm.update_chat(chat.chat_id, mode=initial)
        finally:
            service.registry.end_execution(token)
            finish.set()
            async with asyncio.timeout(5):
                while not stream.done:
                    await asyncio.sleep(0.01)
        assert not chat.archived and not other.archived and not other.archive_suggestion_dismissed
        assert not plane._deferred_actions

    async with app.router.lifespan_context(app):
        if case == "temporary":
            await run("Keep this chat open for now", skip=True)
            assert not chat.archive_suggestion_dismissed
            return
        if case == "opt_out":
            await run("Never ask me to archive this chat again", permanent=True)
            assert chat.archive_suggestion_dismissed
            return
        await run("Finish the work")
        if case == "learned":
            assert chat.reply_suggestions["items"] == [{"command": "inspect", "description": "Read-only inspection"}]
            assert chat.interactions["next"] == "at:patch-ready"
            assert chat.interactions["events"][0][3] == "intent:prepare-patch"
            assert "interactions" not in chat.to_dict()
            return
        if case in {"success", "refusal", "later_opt_out", "broken_schedule", "pinned", "unsure"}:
            expected = [{"reply": "Show the tests"}]
            if case == "success":
                expected.append({"command": "review", "description": "Inspect changes"})
            assert chat.reply_suggestions["items"] == expected
            assert _make_manager(tmp_path).get_chat(chat.chat_id).reply_suggestions == chat.reply_suggestions
        else:
            assert chat.reply_suggestions is None
        offered = case in {"success", "refusal", "later_opt_out", "pinned", "unsure"}
        if offered:
            assert scans and owner not in scans
        assert (await flags())[0] is offered
        if case in {"pinned", "unsure"}:
            await run("One more thing", skip=True)
            assert await flags() == (False, False)
        if case == "later_opt_out":
            await run("One more thing", skip=True)
            await run("Never ask me to archive this chat again", permanent=True)
            assert chat.archive_suggestion_dismissed
        if case == "refusal":
            await run("No, keep chatting", refusal=True)
            assert await flags() == (False, False)
            assert _make_manager(tmp_path).get_chat(chat.chat_id).archive_suggestion_dismissed


@pytest.mark.parametrize("case", ["success", "error", "stopped", "stop_during_render",
                                  "send_during_render", "queue_then_remove", "schedule", "webhook", "loop",
                                  "request_during_turn", "approved_watcher",
                                  "workspace_changed", "background_during_render", "metadata_failure",
                                  "collision_success", "collision_metadata_failure"])
async def test_sdk_self_archive_is_bound_to_the_successful_turn(tmp_path, monkeypatch, case) -> None:
    from ciao.models import AgentRequest, ChatContext, ResultEvent
    from ciao.schedules import ScheduleEntry
    from ciao.web.schedule_dispatch import ScheduleDispatcher

    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    pcm = _make_manager(tmp_path)
    config = pcm._config
    config.persist_workspace_registry()
    project, chat = _chat(pcm)
    chat_id = chat.chat_id
    plane = CiaoControlPlane(config, project_chat_manager=pcm, schedule_manager=None)
    service = pcm._mcp_service
    service.bind(plane)
    attachment = service.attachment_for_chat(chat, project)
    token = attachment.bearer
    ctx = ChatContext.for_web(chat_id)
    def live_transcript() -> str:
        return json.dumps(pcm._transcripts._load_current(ctx, chat.provider), sort_keys=True)
    first_entered, finish_first = asyncio.Event(), asyncio.Event()
    second_entered, finish_second = asyncio.Event(), asyncio.Event()
    rendering, finish_render = asyncio.Event(), threading.Event()
    postprocessed = []
    events, pushes = [], []
    pcm._events = SimpleNamespace(publish=events.append)
    pcm.notify_result_cb = lambda cid, title, snippet, event_id: pushes.append(snippet)
    pcm._push_delay_seconds = 0

    def record(prompt, answer):
        pcm._transcripts.record_turn(
            AgentRequest(prompt=prompt, model="sonnet", mode="auto", resume_session=None, images=[]),
            ctx=ctx, response_text=answer, effective_model="sonnet", session_id="session",
            usage={}, quota={}, input_kind="text", provider=chat.provider,
        )

    async def provider_turn(_chat_id, prompt, **kwargs):
        if prompt == "Archive this chat" or (case == "approved_watcher" and "Merged example/repo#17" in prompt):
            pcm._broker.get(chat_id).managed_mcp = attachment
            first_entered.set()
            await finish_first.wait()
        else:
            record(prompt, "New turn is still here")
            second_entered.set()
            await finish_second.wait()
        reply = "Done"
        if case in {"success", "background_during_render", "metadata_failure", "stop_during_render"} or prompt == "New request":
            reply = "Archive queued."
        elif case == "collision_success":
            reply = "Deployment succeeded. Archive queued."
        yield ResultEvent(type="result", result=reply, is_error=case == "error",
                          stopped=case == "stopped")

    actual_read = pcm._read_archive_inputs
    loop = asyncio.get_running_loop()

    def render(*args, **kwargs):
        outcome = actual_read(*args, **kwargs)
        loop.call_soon_threadsafe(rendering.set)
        assert finish_render.wait(5)
        return outcome

    async def disconnect(*_args):
        assert json.loads(pcm._path.read_text())["chats"][chat_id]["archived"] is True
        assert await service.registry.verify_token(token) is None
        with pytest.raises(ValueError, match="archived chat"):
            pcm.start_stream(chat_id, "Send after the archive commit")
        assert pcm.queue_message(chat_id, "Queue after commit") is False
        assert not await pcm.send_queued_now(chat_id, ["old-entry"])

    save = pcm._save

    def fail_archive_commit(**kwargs):
        if chat.archived:
            raise OSError("archive write failed")
        save(**kwargs)

    async def postprocess(_chat_id, outcome, *_args):
        assert chat.archived and outcome.path.is_file()
        postprocessed.append(outcome.path)

    async def wait_until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(0.01)

    monkeypatch.setattr(pcm, "stream_chat", provider_turn)
    monkeypatch.setattr(pcm, "_read_archive_inputs", render)
    monkeypatch.setattr(pcm, "_disconnect_provider", disconnect)
    monkeypatch.setattr(pcm, "run_archive_postprocess", postprocess)
    if case in {"metadata_failure", "collision_metadata_failure"}:
        monkeypatch.setattr(pcm, "_save", fail_archive_commit)
    prior_archive = None
    if case in {"collision_success", "collision_metadata_failure"}:
        record("Earlier prompt", "Earlier reply")
        prior_outcome = actual_read(ctx, chat)
        assert prior_outcome is not None
        prior_archive = prior_outcome.path
        prior_bytes = prior_archive.read_bytes()
        prior_archive_path = prior_archive.relative_to(config.workspace_root).as_posix()
        chat.archive_path = prior_archive_path
        pcm._save()
    record("Archive this chat", "Final reply")
    live_bytes = live_transcript()
    unattended = case in {"schedule", "webhook", "loop", "request_during_turn", "approved_watcher"}
    schedule_task = None
    if case == "approved_watcher":
        ready = tmp_path / "ci-green"
        merged = tmp_path / "merged-pr"
        script = (
            "from pathlib import Path\n"
            f"if Path({str(ready)!r}).is_file():\n"
            f"    Path({str(merged)!r}).write_text('example/repo#17')\n"
            "    print('Merged example/repo#17')\n"
        )
        watcher = ScheduleEntry(
            "watcher", "", "Archive this chat", 0, "", frequency="interval",
            interval_minutes=5, workspace=project.workspace, web_chat_id=chat_id,
            command=shlex.join([sys.executable, "-c", script]),
        )
        workspace = config.workspace(project.workspace)
        watcher.command_approval = watcher.command_scope_key(project.project_id, workspace.lifetime_id)
        dispatcher = ScheduleDispatcher(pcm)

        async def tick(entry):
            return await dispatcher.dispatch_schedule(entry, entry.prompt, chat.model, chat.mode, chat.provider)

        assert await tick(watcher) == {"status": "ok"}
        assert not merged.exists() and pcm._broker.get(chat_id) is None
        ready.touch()
        assert await tick(replace(watcher, command=watcher.command.replace("#17", "#18"))) == {"status": "error"}
        assert not merged.exists()
        schedule_task = asyncio.create_task(tick(watcher))
        await asyncio.wait_for(first_entered.wait(), 5)
        first = pcm._broker.get(chat_id)
        assert merged.read_text() == "example/repo#17"
    else:
        first = pcm.start_stream(
            chat_id, "Archive this chat", unattended=unattended,
            origin="loop" if case == "request_during_turn" else case if unattended else "",
        )
    app = create_app(config, mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    try:
        await asyncio.wait_for(first_entered.wait(), 5)
        async with app.router.lifespan_context(app):
            async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
                async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        await session.list_tools()

                        async def archive_error(args=None):
                            result = await session.call_tool("chat", {"action": "archive", **(args or {})})
                            return result.structured_content["error"]["code"]

                        assert await archive_error() == "execution_unverified"
                        assert service.registry.begin_execution(token, unattended=unattended)
                        if case == "success":
                            assert await archive_error({"after_background": True}) == "chat_busy"
                            chat.mode = "plan"
                            assert await archive_error() == "plan_mode_read_only"
                            chat.mode = "auto"
                            assert await archive_error({"chat_id": "foreign-chat"}) == "chat_not_found"
                            first.managed_mcp = None
                            assert await archive_error() == "execution_unverified"
                            first.managed_mcp = attachment
                            assert pcm.queue_message(chat_id, "Waiting message", entry_id="waiting-entry")
                            assert await archive_error() == "chat_busy"
                            assert pcm.remove_queue(chat_id, "waiting-entry")
                        result = await session.call_tool("chat", {"action": "archive", "chat_id": "this chat"})
                        assert result.structured_content["ok"] is True, result.structured_content
                        receipt = result.structured_content["data"]
                        assert receipt["deferred"] and receipt["status"] == "queued"
                        assert not chat.archived and live_transcript() == live_bytes
                        action = plane._deferred_actions[receipt["action_id"]]
                        if case == "request_during_turn":
                            result = await session.call_tool("request_action", {
                                "action": "command", "params": {"command": "git status"},
                            })
                            assert result.structured_content["ok"] is True
        if case == "queue_then_remove":
            assert pcm.queue_message(chat_id, "New request", entry_id="new-entry")
            assert pcm.remove_queue(chat_id, "new-entry")
        service.registry.end_execution(token)
        finish_first.set()
        await wait_until(lambda: first.done)
        if case in {"success", "schedule", "webhook", "loop", "approved_watcher", "stop_during_render", "send_during_render", "workspace_changed",
                    "background_during_render", "metadata_failure", "collision_success",
                    "collision_metadata_failure"}:
            await asyncio.wait_for(rendering.wait(), 5)
            if case == "send_during_render":
                second = pcm.start_stream(chat_id, "New request")
                await asyncio.wait_for(second_entered.wait(), 5)
                live_bytes = live_transcript()
                finish_second.set()
                await wait_until(lambda: second.done)
            elif case == "stop_during_render":
                await pcm.stop_chat(chat_id)
            elif case == "workspace_changed":
                config.workspace(project.workspace).lifetime_id = "replacement-lifetime"
                config.persist_workspace_registry()
            elif case == "background_during_render":
                pcm._shell_finished_pending[chat_id] = [object()]
            finish_render.set()
        await wait_until(lambda: action["status"] in {"completed", "failed"})
        results = [e["snippet"] for e in events if e["type"] == "chat_result_ready"]
        if case in {"success", "stop_during_render"}:
            assert results == []
            assert pushes == []
        elif case in {"background_during_render", "metadata_failure"}:
            # The silenced receipt promised an archive that did not happen.
            assert results == pushes == [
                "This chat was not archived. Its state changed or the archive failed."
            ]
        elif case == "collision_success":
            assert results == pushes == ["Deployment succeeded. Archive queued."]
        elif case == "send_during_render":
            # Identical text from a different execution is an ordinary reply.
            assert results == pushes == ["Done", "Archive queued."]
        stored = json.loads(pcm._path.read_text())["chats"][chat_id]
        archives = set(pcm._transcripts.archive_dir(ctx, chat.provider).glob("*.md"))
        if prior_archive is not None:
            assert prior_archive.read_bytes() == prior_bytes
        if case in {"success", "schedule", "webhook", "loop", "collision_success", "approved_watcher"}:
            assert action["status"] == "completed"
            assert chat.archived and stored["archived"]
            assert not pcm._transcripts.has_current(ctx, chat.provider)
            archive, = postprocessed
            assert "Final reply" in archive.read_text()
            assert stored["archive_path"] == archive.relative_to(config.workspace_root).as_posix()
            if schedule_task is not None:
                assert (await schedule_task)["status"] == "ok"
                merged.unlink()
                assert await tick(watcher) == {"status": "error"}
                assert not merged.exists()
            if prior_archive is not None:
                assert archive != prior_archive
                assert archives == {archive, prior_archive}
        else:
            assert action["status"] == "failed"
            assert not chat.archived and not stored["archived"]
            assert live_transcript() == live_bytes
            assert not postprocessed
            if prior_archive is None:
                assert not archives
            else:
                assert chat.archive_path == stored["archive_path"] == prior_archive_path
                assert archives == {prior_archive}
    finally:
        finish_first.set()
        finish_second.set()
        finish_render.set()


@pytest.mark.asyncio
async def test_mcp_report_uses_real_delegation_holder_guard(tmp_path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Report through MCP")
    delegated = _delegate(plane, task)
    pcm.chats[delegated["chat_id"]].provider = "claude"  # the grant's provider
    service, _ = _service(tmp_path)
    service.control_plane = plane
    dispatcher = AgentDispatcher(service)

    async def call(chat, workspace="personal", unattended=False, op="task_report", arguments=None):
        token, _ = service.registry.issue(
            chat_id=chat, project_id=pcm.chats[chat].project_id, workspace=workspace,
            provider="claude", fresh=True,
        )
        assert service.registry.mark_discovered(token)
        assert service.registry.begin_execution(token, unattended=unattended)
        return await dispatcher.dispatch(token, op, arguments or {
            "task_id": task["id"], "outcome": "done", "summary": "## Result\nFinished.",
        })

    _register_agent_chat(pcm, "another-chat")
    pcm.chats["another-chat"].provider = "claude"
    status, denied = await call("another-chat")
    assert status == 422 and denied["error"]["code"] == "task_report_not_holder"
    # An unattended grant reports too (a schedule's delegated child), holder-checked the same.
    status, denied = await call("another-chat", unattended=True)
    assert status == 422 and denied["error"]["code"] == "task_report_not_holder"
    status, denied = await call(delegated["chat_id"], workspace="work")
    assert status == 422 and denied["error"]["code"] == "chat_not_found"
    pcm.chats[delegated["chat_id"]].mode = "plan"
    status, denied = await call(delegated["chat_id"])
    assert status == 422 and denied["error"]["code"] == "plan_mode_read_only"
    pcm.chats[delegated["chat_id"]].mode = "auto"
    status, result = await call(delegated["chat_id"])
    assert status == 200 and result["ok"], result
    attempt = _attempt_store(plane).get(delegated["attempt"]["attempt_id"])
    assert (attempt.outcome, attempt.summary) == ("done", "## Result\nFinished.")
    await _end_turns(pcm)
    assert _attempt_store(plane).get(delegated["attempt"]["attempt_id"]).state == "ready_for_review"


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["stopped", "failed"])
async def test_progress_write_serializes_with_attempt_settlement(tmp_path, monkeypatch, state) -> None:
    from ciao.task_board import TaskBoardStore
    from dataclasses import replace

    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Concurrent progress")
    delegated = _delegate(plane, task)
    attempt_id = delegated["attempt"]["attempt_id"]
    revision = plane.workspace_task_get("personal", task["id"])["revision"]
    principal = replace(_principal(), chat_id=delegated["chat_id"])
    authorized = threading.Event()
    settling = threading.Event()
    settled = threading.Event()
    observed = []
    live_read = plane._attempt_live
    original_write = TaskBoardStore.add_update

    def pause_after_read(workspace, task_id):
        live = live_read(workspace, task_id)
        authorized.set()
        assert settling.wait(2)
        settled.wait(0.3)
        return live

    def observe_write(store, *args, **kwargs):
        observed.append(_attempt_store(plane).get(attempt_id).state)
        return original_write(store, *args, **kwargs)

    monkeypatch.setattr(plane, "_attempt_live", pause_after_read)
    monkeypatch.setattr(TaskBoardStore, "add_update", observe_write)

    def settle():
        assert authorized.wait(2)
        settling.set()
        try:
            _attempt_store(plane).finish(attempt_id, state)
        finally:
            settled.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        settlement = pool.submit(settle)
        write = pool.submit(
            plane.task_add_update, principal, task["id"],
            expected_revision=revision, text="Concurrent note",
        )
        assert write.result(timeout=5)["ok"]
        settlement.result(timeout=5)
    assert observed == ["running"]
    assert _attempt_store(plane).get(attempt_id).state == state
    monkeypatch.setattr(plane, "_attempt_live", live_read)
    current = plane.workspace_task_get("personal", task["id"])
    with pytest.raises(ControlPlaneError) as denied:
        plane.task_add_update(principal, task["id"], expected_revision=current["revision"],
                              text="After settlement")
    assert denied.value.code == "task_report_not_holder"
    linked = plane._task_store("personal").set_linked_chats(
        task["id"], expected_revision=current["revision"], add=delegated["chat_id"],
    )
    result = plane.task_add_update(
        principal, task["id"], expected_revision=linked.revision, text="Linked note",
    )
    assert result["ok"]
    await _end_turns(pcm)


@pytest.mark.asyncio
async def test_progress_revision_bound_before_attempt_reopens(tmp_path, monkeypatch) -> None:
    from ciao import control_plane
    from ciao.task_attempts import TaskAttemptStore
    from ciao.task_board import TaskBoardStore
    from dataclasses import replace

    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reopened progress")
    delegated = _delegate(plane, task)
    attempt_id = delegated["attempt"]["attempt_id"]
    principal = replace(_principal(), chat_id=delegated["chat_id"])
    revision = plane.workspace_task_get("personal", task["id"])["revision"]
    board_written = threading.Event()
    reopened = threading.Event()
    actual_lock = control_plane._attempt_workspace_lock
    add_update = TaskBoardStore.add_update
    bind_revision = TaskAttemptStore.bind_revision
    late_bind = []

    def after_append(store, *args, **kwargs):
        result = add_update(store, *args, **kwargs)
        board_written.set()
        return result

    @contextlib.contextmanager
    def wait_after_unlock(*args, **kwargs):
        with actual_lock(*args, **kwargs):
            yield
        assert reopened.wait(3)

    def observe_bind(store, *args, **kwargs):
        if reopened.is_set():
            late_bind.append(True)
        return bind_revision(store, *args, **kwargs)

    monkeypatch.setattr(TaskBoardStore, "add_update", after_append)
    monkeypatch.setattr(control_plane, "_attempt_workspace_lock", wait_after_unlock)
    monkeypatch.setattr(TaskAttemptStore, "bind_revision", observe_bind)

    def settle_and_reopen():
        assert board_written.wait(3)
        store = _attempt_store(plane)
        store.finish(attempt_id, "stopped")
        store.reopen(attempt_id)
        reopened.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        settlement = pool.submit(settle_and_reopen)
        write = pool.submit(plane.task_add_update, principal, task["id"],
                            expected_revision=revision, text="Progress")
        result = write.result(timeout=6)
        settlement.result(timeout=6)
    assert result["ok"]
    assert not late_bind
    attempt = _attempt_store(plane).get(attempt_id)
    assert attempt.state == "running"
    assert attempt.task_revision == result["data"]["revision"]
    await _end_turns(pcm)


def test_delegation_prompt_candidate_uses_mcp_reporting_and_progress() -> None:
    from ciao.task_attempts import build_prompt, build_resume_prompt

    args = dict(title="Task", status="todo", due="", project_id="", task_id="abc",
                task_revision="rev", relative_path="task.md", body="Work")
    for prompt in (build_prompt(**args),
                   build_resume_prompt(title="Task", state="stopped", task_id="abc")):
        assert "`task` tool with action `report`" in prompt
        assert "Markdown" in prompt
        assert "ciao task report" not in prompt
        assert "ciao task add-update" not in prompt
        assert "`task` tool with action `get`" in prompt
        assert "`task` with action `add_update`" in prompt
        assert all(old not in prompt for old in ("task_report", "task_get", "task_add_update"))
        assert "expected_revision" in prompt


@pytest.mark.asyncio
async def test_mcp_progress_respects_revision_and_ownership(tmp_path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Progress through MCP")
    delegated = _delegate(plane, task)
    pcm.chats[delegated["chat_id"]].provider = "claude"  # the grant's provider
    service, _ = _service(tmp_path)
    service.control_plane = plane
    dispatcher = AgentDispatcher(service)

    async def call(chat, op, arguments, *, workspace="personal", unattended=False, active=True):
        token, _ = service.registry.issue(chat_id=chat, project_id=pcm.chats[chat].project_id,
                                          workspace=workspace, provider="claude", fresh=True)
        assert service.registry.mark_discovered(token)
        if active:
            assert service.registry.begin_execution(token, unattended=unattended)
        return await dispatcher.dispatch(token, op, arguments)

    chat = delegated["chat_id"]
    status, result = await call(chat, "task_get", {"task_id": task["id"]})
    assert status == 200
    revision = result["data"]["revision"]
    args = {"task_id": task["id"], "expected_revision": revision, "text": "## Milestone\nDone."}
    status, denied = await call(chat, "task_add_update", args, active=False)
    assert status == 422 and denied["error"]["code"] == "execution_unverified"
    pcm.chats[chat].mode = "plan"
    status, denied = await call(chat, "task_add_update", args)
    assert status == 422 and denied["error"]["code"] == "plan_mode_read_only"
    pcm.chats[chat].mode = "auto"
    _register_agent_chat(pcm, "another-chat")
    pcm.chats["another-chat"].provider = "claude"
    for unattended in (False, True):
        status, denied = await call("another-chat", "task_add_update", args, unattended=unattended)
        assert status == 422 and denied["error"]["code"] == "task_report_not_holder"
    status, denied = await call(chat, "task_add_update", args, workspace="work")
    assert status == 422 and not denied["ok"]
    status, result = await call(chat, "task_add_update", args)
    assert status == 200 and result["ok"]
    body = (_tasks_dir(plane) / f"{task['id']}.md").read_text()
    assert "## Milestone" in body and "Done." in body
    status, denied = await call(chat, "task_add_update", args)
    assert status == 422 and denied["error"]["code"] == "task_revision_conflict"
    _register_agent_chat(pcm)
    pcm.chats["chat-agent"].provider = "claude"
    linked_task = _create(plane, title="Linked chat progress")
    linked = plane._task_store("personal").set_linked_chats(
        linked_task["id"], expected_revision=linked_task["revision"], add="chat-agent",
    )
    moved = plane.workspace_task_update(
        "personal", linked_task["id"], expected_revision=linked.revision,
        changes={"status": "in_progress"}, actor="user",
    )
    linked_args = {"task_id": linked_task["id"], "expected_revision": moved["revision"],
                   "text": "Linked progress"}
    status, result = await call("chat-agent", "task_add_update", linked_args)
    assert status == 200 and result["ok"], result
    body = (_tasks_dir(plane) / f"{linked_task['id']}.md").read_text()
    assert "Linked progress" in body and "chat `chat-agent`" in body
    await _end_turns(pcm)


def test_managed_execution_is_single_use_for_all_origins() -> None:
    registry = AgentSessionRegistry()
    token, _ = registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                              provider="provider")
    assert registry.mark_discovered(token)
    assert not registry.execution_active(token)
    assert registry.begin_execution(token, unattended=False)
    assert registry.execution_active(token)
    registry.end_execution(token)
    assert not registry.begin_execution(token, unattended=False)
    assert not registry.execution_active(token)
    unattended, _ = registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                                    provider="provider", fresh=True)
    assert registry.mark_discovered(unattended)
    assert registry.begin_execution(unattended, unattended=True)
    assert registry.execution_active(unattended)


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", [{"project_id": "new-project"}, {"workspace": "new-workspace"}])
async def test_scope_change_invalidates_all_stale_chat_grants(changed) -> None:
    registry = AgentSessionRegistry()
    scope = dict(chat_id="chat", project_id="project", workspace="workspace", provider="provider")
    stale, _ = registry.issue(**scope)
    other_provider, _ = registry.issue(**{**scope, "provider": "other"})
    unrelated, _ = registry.issue(**{**scope, "chat_id": "other-chat"})
    assert registry.mark_discovered(stale)
    assert registry.mark_discovered(other_provider)
    replacement, _ = registry.issue(**{**scope, **changed})
    for token in (stale, other_provider):
        assert await registry.verify_token(token) is None
        assert not registry.is_discovered(token)
    assert await registry.verify_token(unrelated) is not None
    assert not registry.is_discovered(replacement)
    assert registry.issue(**{**scope, **changed})[0] == replacement
    assert registry.revoke(replacement)
    assert await registry.verify_token(replacement) is None


@pytest.mark.asyncio
async def test_expired_mcp_grant_cannot_reuse_discovery(monkeypatch) -> None:
    now = [1000]
    monkeypatch.setattr("ciao.mcp_server.time.time", lambda: now[0])
    registry = AgentSessionRegistry(ttl_seconds=60)
    scope = dict(chat_id="chat", project_id="project", workspace="workspace", provider="provider")
    old, _ = registry.issue(**scope)
    assert registry.mark_discovered(old)
    now[0] += 61
    new, _ = registry.issue(**scope)
    assert new != old
    assert not registry.is_discovered(new)
    assert registry.revoke_chat("chat") == 1


@pytest.mark.asyncio
async def test_sdk_discovery_and_call(tmp_path, monkeypatch, caplog) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    token, _ = service.registry.issue(
        chat_id="chat", project_id="project", workspace="workspace",
        provider="provider",
    )
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(
            transport=transport, headers={"Authorization": f"Bearer {token}"},
        ) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    tools = {tool.name: tool for tool in listed.tools}
                    assert len(listed.tools) == 13
                    assert set(tools) == {
                        "chat", "task", "project", "schedule", "loop", "webhook", "memory",
                        "vault", "artifact", "context", "request_action", "request_input", "file_surface",
                    }
                    for item in listed.tools:
                        if item.name in {"request_input", "file_surface"}:
                            source = service.tool_for(service.operation_table[item.name])
                            assert item.input_schema == source.parameters
                            assert item.description == source.description
                            assert item.annotations == source.annotations
                        else:
                            schema = item.input_schema
                            assert schema["additionalProperties"] is False
                            assert schema["required"] == ["action"]
                            actions = schema["properties"]["action"]["enum"]
                            assert actions and all(action in item.description for action in actions)
                        expected_meta = {"anthropic/alwaysLoad": True} if item.name == "request_action" else None
                        assert item.meta == expected_meta
                    properties = {name: tool.input_schema["properties"] for name, tool in tools.items()}
                    assert {"retry_action", "chat_id", "prompt"} <= properties["chat"].keys()
                    assert {"task_id", "expected_revision", "attempt_id"} <= properties["task"].keys()
                    assert {"link", "complete", "detach", "delete"} <= set(properties["task"]["action"]["enum"])
                    assert "repo_candidates" in properties["project"]["action"]["enum"]
                    assert {"params", "destination"} <= properties["request_action"].keys()
                    assert "kind" not in properties["request_action"]
                    assert "provider_settings" in properties["request_action"]["action"]["enum"]
                    assert set(properties["context"]["action"]["enum"]) == {"get", "logs", "usage", "workspaces"}
                    assert set(properties["vault"]["action"]["enum"]) == {
                        "search", "create_note", "related", "brain_setup", "brain_find", "brain_template", "brain_sync",
                        "brain_list", "brain_create", "brain_link", "brain_scope", "brain_unlink",
                    }
                    assert set(properties["artifact"]["action"]["enum"]) == {"list", "get", "create", "publish"}
                    assert "artifact_id" in properties["schedule"]
                    assert set(properties["memory"]["action"]["enum"]) == {
                        "status", "add", "replace", "remove", "ask", "get_question",
                    }
                    result = await session.call_tool("context", {"action": "get"})
                    assert result.structured_content["data"]["workspace"] == "workspace"
                    idle = await session.call_tool("memory", {
                        "region": "memory", "action": "add", "entry": "idle"
                    })
                    assert idle.structured_content["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    changed = await session.call_tool("memory", {
                        "region": "memory", "action": "add", "entry": "sample"
                    })
                    assert changed.structured_content["error"]["code"] == "chat_not_found"
                    service.registry.end_execution(token)
                    late = await session.call_tool("memory", {
                        "region": "memory", "action": "add", "entry": "late"
                    })
                    assert late.structured_content["error"]["code"] == "execution_unverified"
                    for name, arguments in (
                        ("project", {}),
                        ("project", {"action": "not-a-valid-action"}),
                        ("context", {"action": "get", "extra": "SECRET_SENTINEL"}),
                        ("task", {"action": "get", "task_id": "x", "title": "SECRET_SENTINEL"}),
                        ("request_action", {"kind": "command", "params": {"command": "ls"}}),
                        ("context_get", {}),
                    ):
                        with pytest.raises(MCPError) as error:
                            await session.call_tool(name, arguments)
                        assert error.value.error.code == types.INVALID_PARAMS
                        assert "SECRET_SENTINEL" not in str(error.value)
                    assert service.registry.is_discovered(token)
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("vault", {"action": "search", "query": "x", "limit": "SECRET_SENTINEL"})
                    assert "SECRET_SENTINEL" not in str(error.value)
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("SECRET_UNKNOWN_TOOL", {})
                    assert "SECRET_UNKNOWN_TOOL" not in str(error.value)
            service.registry.revoke(token)
            assert not service.registry.is_discovered(token)
            response = await http.post(service.mcp_url, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            assert response.status_code == 401
    rows = [json.loads(line) for line in service._telemetry_path.read_text().splitlines()]
    assert rows[-1]["surface"] == "mcp"
    assert "SECRET_SENTINEL" not in json.dumps(rows)
    assert "SECRET_SENTINEL" not in caplog.text


@pytest.fixture
def managed_memory_turn(tmp_path):
    from ciao.web.chat_broker import ChatStream

    service = _task_service(tmp_path)
    plane = service.control_plane
    service.config = plane.config
    plane.config.persist_workspace_registry()
    plane.config.workspace_vault_root("personal").mkdir(parents=True, exist_ok=True)
    chat = SimpleNamespace(chat_id="chat-1", project_id="project-1", archived=False,
                           mode="auto", provider="claude")
    project = SimpleNamespace(workspace="personal")
    plane.pcm.get_chat = lambda _: chat
    plane.pcm.get_project = lambda _: project
    stream = ChatStream()
    stream.managed_mcp = service.attachment_for_chat(chat, project)
    plane.pcm._broker = SimpleNamespace(get=lambda _: stream)
    guide = plane.config.agent_root("personal") / "AGENTS.md"
    guide.parent.mkdir(parents=True, exist_ok=True)
    original = "<!-- ciao:memory:start cap=3000 -->\n## Agent memory\n\n<!-- ciao:memory:end -->\n"
    guide.write_text(original)
    return service, chat, project, stream, guide


@pytest.mark.asyncio
@pytest.mark.parametrize("unattended", [False, True])
async def test_live_turn_edits_the_workspace_guide(managed_memory_turn, monkeypatch, unattended) -> None:
    from ciao.workspaces import active_registry_owner

    service, _, _, stream, guide = managed_memory_turn
    plane = service.control_plane
    write_memory = plane.memory_update

    def checked_write(*args, **kwargs):
        assert active_registry_owner(plane.config.state_path.parent) is not None
        return write_memory(*args, **kwargs)

    monkeypatch.setattr(plane, "memory_update", checked_write)
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=unattended)
    dispatcher = AgentDispatcher(service)
    original = guide.read_text()

    async def update(action, **entries):
        return (await dispatcher.dispatch(token, "memory_update", {
            "region": "memory", "action": action, **entries,
        }))[1]

    assert (await update("add", entry="Original preference"))["ok"] is True
    assert "Original preference" in guide.read_text()
    assert (await update("replace", match="Original preference", entry="Updated preference"))["ok"] is True
    assert "Original preference" not in guide.read_text()
    assert "Updated preference" in guide.read_text()
    assert (await update("remove", match="Updated preference"))["ok"] is True
    assert guide.read_text() == original


@pytest.fixture
def managed_question_turn(managed_memory_turn):
    from ciao.web.project_chats import ChatInfo

    service, chat, project, stream, _ = managed_memory_turn
    current_chat = ChatInfo(chat.chat_id, chat.project_id, provider=chat.provider)
    current_chat.user_turn_count = 1
    current_chat.user_turn_ids["0"] = "typed-turn"
    service.control_plane.pcm.get_chat = lambda _: current_chat
    stream.admitted_turn = current_chat.turn_reference(0)
    stream.start_execution(stream.admitted_turn)
    return service, current_chat, project, stream


@pytest.mark.asyncio
async def test_brain_review_sdk_disposable_chat(managed_question_turn, monkeypatch) -> None:
    from ciao.brain_management import SETUP_NEXT
    from ciao.web.auth import SESSION_COOKIE

    service, chat, project, stream = managed_question_turn
    project.kind = "project"
    project.to_dict = lambda: {"project_id": chat.project_id}
    service.control_plane.pcm.is_session_local = lambda _: True
    service.control_plane.pcm.active_chat_ids = lambda: [chat.chat_id]
    token = stream.managed_mcp.bearer
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(service.config, mcp_service=service)
    project.project_id = chat.project_id
    app.state.project_chat_manager = service.control_plane.pcm
    app.state.project_chat_manager.list_projects = lambda _: [project]
    folder = service.config.workspace_root.parent / "synthetic-sdk-brain"
    folder.mkdir()
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with (
        app.router.lifespan_context(app),
        httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http,
        streamable_http_client(service.mcp_url, http_client=http) as (read, write),
        ClientSession(read, write) as session,
    ):
        await session.initialize()
        await session.list_tools()
        await session.send_roots_list_changed()
        context = await session.call_tool("context", {"action": "get"})
        assert context.structured_content["data"]["chat"]["chat_id"] == chat.chat_id
        assert service.registry.begin_execution(token, unattended=False)
        review = await session.call_tool("vault", {"action": "brain_link", "brain": "example", "path": str(folder)})
        assert review.structured_content["data"]["project_ids"] == [chat.project_id]
        result = await session.call_tool("vault", {"action": "brain_list"})
        assert result.structured_content["data"]["brains"] == []
        key = review.structured_content["data"]["href"].split("brainReview=")[1].split("#")[0]
        endpoint = service.mcp_url.split("/agent/mcp")[0] + "/api/workspaces/personal"
        url = endpoint + "/shared-brains?review=" + key
        assert (await http.get(url)).status_code == 401
        async with httpx2.AsyncClient(transport=transport) as browser:
            browser.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
            draft = (await browser.get(url)).json()
            assert draft["path"] == str(folder)
            body = {"brain_review": key, "confirmation": draft["confirmation"]}
            assert (await http.patch(endpoint, json=body)).status_code == 401
            assert (await browser.patch(endpoint, json=body)).status_code == 200
        result = await session.call_tool("vault", {"action": "brain_list"})
        assert result.structured_content["data"]["brains"] == [
            {"name": "example", "scope": "selected", "setup": "empty", "next_step": SETUP_NEXT["empty"]}]


@pytest.mark.asyncio
async def test_brain_registration_reviews_never_grant_access(managed_question_turn) -> None:
    from ciao.brain_management import SETUP_NEXT
    from ciao.config import SharedBrainLink

    service, chat, project, stream = managed_question_turn
    project.kind = "project"
    projects = {chat.project_id: project, "second": project, "foreign": SimpleNamespace(workspace="work")}
    service.control_plane.pcm.get_project = projects.get
    workspace = service.config.workspace("personal")
    link = SharedBrainLink(name="team", path="/synthetic/team", identity="folder:/synthetic/team",
                           kind="folder", project_ids=(chat.project_id, "second"))
    workspace.shared_brains = [
        link, replace(link, name="all", project_ids=()),
        replace(link, name="hidden", project_ids=("second",)), replace(link, name="off", enabled=False),
    ]
    service.config.persist_workspace_registry()
    before = service.config._workspace_registry_bytes
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)

    async def call(action, **kwargs):
        return (await dispatcher.dispatch(token, action, kwargs))[1]

    unavailable = {"setup": "unavailable", "next_step": SETUP_NEXT["unavailable"]}
    visible = [{"name": "team", "scope": "selected", **unavailable}, {"name": "all", "scope": "workspace", **unavailable}]
    assert (await call("brain_list"))["data"] == {"brains": visible}
    for action in ("brain_create", "brain_link"):
        draft = (await call(action, brain="example", path="/synthetic"))["data"]
        assert draft.pop("href").startswith("/settings/workspace?brainReview=")
        assert draft == {
            "state": "review_required", "action": action, "workspace": "personal", "brain": "example",
            "scope": "selected",
            "project_ids": [chat.project_id], "enabled": True,
        }
        for args in ({"confirmed": True}, {"path": "/synthetic/../other"}, {"project_ids": []},
                     {"project_ids": ["second", "second"]}, {"project_ids": ["foreign"]},
                     {"scope": "workspace", "project_ids": []}, {"scope": "other"}):
            assert not (await call(action, brain="example", **{"path": "/synthetic", **args}))["ok"]
        disabled = (await call(action, brain="example", path="/synthetic", scope="disabled"))["data"]
        assert not disabled["enabled"] and disabled["project_ids"] == [chat.project_id]
    for brain in ("hidden", "off", "unknown"):
        for action in ("brain_scope", "brain_unlink"):
            assert (await call(action, brain=brain))["error"]["code"] == "brain_unavailable"
    for args in ({"scope": "workspace"}, {"project_ids": [chat.project_id, "second"]}, {"scope": "disabled"}):
        assert (await call("brain_scope", brain="team", **args))["data"]["state"] == "review_required"
    assert (await call("brain_unlink", brain="team"))["data"]["state"] == "review_required"
    assert service.config._workspace_registry_bytes == before
    assert (await call("brain_list"))["data"] == {"brains": visible}
    chat.mode = "plan"
    assert (await call("brain_link", brain="team", path="/synthetic"))["error"]["code"] == "plan_mode_read_only"
    chat.mode = "bypass"
    chat.user_turn_hops["0"] = 1
    assert not (await call("brain_scope", brain="team", scope="workspace"))["ok"]
    chat.user_turn_hops.clear()
    chat.user_turn_unattended["0"] = True
    assert not (await call("brain_unlink", brain="team"))["ok"]
    chat.queue_care = True
    assert not (await call("brain_list"))["ok"]
    chat.queue_care = False
    service.registry.stop_execution(token)
    assert not (await call("brain_list"))["ok"]


@pytest.mark.asyncio
async def test_brain_setup_resumes_only_matching_unfinished_starters(managed_question_turn, monkeypatch):
    from ciao import brain_management
    from ciao.config import SharedBrainLink
    from tests.test_shared_brain_graph import approved_identity

    service, chat, project, stream = managed_question_turn
    project.kind = "project"
    config = service.config
    root = config.workspace_root.parent / "resume-setup"
    root.mkdir()
    config.workspace("personal").shared_brains = [
        SharedBrainLink(name="team", path=str(root), identity=f"folder:{root}", kind="folder",
                        directory_identity=approved_identity(root), project_ids=(chat.project_id,)),
    ]
    config.persist_workspace_registry()
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)

    async def setup(purpose="Delivery decisions"):
        return (await dispatcher.dispatch(token, "brain_setup", {
            "brain": "team", "public_purpose": purpose, "categories": ["decision"],
        }))[1]

    original = brain_management.publish_new_from_fd

    def stop_at_template(fd, parent, name):
        if name == "decision.md":
            raise OSError("interrupted")
        original(fd, parent, name)

    with monkeypatch.context() as patch:
        patch.setattr(brain_management, "publish_new_from_fd", stop_at_template)
        assert (await setup())["error"]["code"] == "brain_setup_failed"
    readme = root / "README.md"
    before = (readme.stat().st_ino, readme.read_bytes())
    assert (await setup("Different purpose"))["data"]["status"] == "existing"
    assert not (root / "INDEX.md").exists()
    assert (await setup())["data"]["created"] == ["Templates/decision.md", "INDEX.md"]
    assert (readme.stat().st_ino, readme.read_bytes()) == before
    assert (await setup())["data"]["status"] == "existing"


@pytest.mark.asyncio
async def test_brain_setup_and_find_are_scoped_to_the_project(managed_question_turn) -> None:
    from ciao.config import SharedBrainLink
    from tests.test_shared_brain_graph import approved_identity

    service, chat, _, stream = managed_question_turn
    service.control_plane.pcm.get_project(chat.project_id).kind = "project"
    config = service.config
    root = config.workspace_root.parent / "shared-decision-fixture"
    root.mkdir()
    link = SharedBrainLink(
        name="team", path=str(root), identity=f"folder:{root}", kind="folder",
        directory_identity=approved_identity(root), project_ids=(chat.project_id,),
        audience="Private setting", exclude_topics="Budget",
    )
    workspace = config.workspace("personal")
    workspace.shared_brains = [link]
    config.persist_workspace_registry()
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)

    async def call(action, **kwargs):
        return (await dispatcher.dispatch(token, action, kwargs))[1]

    args = dict(brain="team", public_purpose="Delivery decisions", categories=["decision"])
    chat.mode = "plan"
    assert [row["name"] for row in (await call("brain_find"))["data"]["brains"]] == ["team"]
    assert (await call("brain_setup", **args))["error"]["code"] == "plan_mode_read_only"
    chat.mode = "auto"
    chat.user_turn_unattended["0"] = True
    assert not (await call("brain_setup", **args))["ok"]
    chat.user_turn_unattended.clear()
    assert not (await call("brain_setup", **{**args, "categories": ["../invalid"]}))["ok"]
    assert not list(root.iterdir())
    result = await call("brain_setup", **args)
    assert result["ok"], result
    assert result["data"]["status"] == "initialized"
    assert result["data"]["collections"] == ["Decisions"]
    assert (root / "Decisions").is_dir() and not (root / "People").exists()
    assert "Private setting" not in (root / "README.md").read_text()
    assert (root / "Templates/decision.md").is_file()
    assert (await call("brain_setup", **args))["data"]["status"] == "existing"
    target = root / "Delivery.md"
    rendered = await call("brain_template", note_type="decision", title="Delivery", aliases=["Rollout"],
                          related=["Owner.md"])
    assert rendered["ok"], rendered
    target.write_text(rendered["data"]["markdown"])
    (root / "Owner.md").write_text("# Owner\n")
    found = await call("brain_find", brain="team", query="rollout")
    assert found["ok"], found
    assert found["data"]["matches"] == [
        {"path": "Delivery.md", "exact": True, "title": "Delivery", "related": ["Owner.md"]},
    ]
    chat.helper = {"kind": "memory_pass", "source_chat_id": "chat-source", "archive_policy": "when_clean"}
    assert not (await call("brain_find", brain="team", query="Rollout"))["ok"]
    chat.helper = {}
    chat.queue_care = True
    assert not (await call("brain_find"))["ok"]
    chat.queue_care = False
    assert not (await call("brain_sync", brain="team", path="Delivery.md", expected_sha256="a"*64))["ok"]
    workspace.shared_brains = [replace(link, project_ids=("different-project",))]
    config.persist_workspace_registry()
    assert (await call("brain_find"))["data"]["brains"] == []
    assert not (await call("brain_find", brain="team", query="rollout"))["ok"]
    assert not (await call("brain_setup", **args))["ok"]


@pytest.mark.asyncio
async def test_brain_reads_and_pushes_recheck_turn_ownership(managed_question_turn, monkeypatch) -> None:
    from ciao import brain_git, brain_management
    from ciao.config import SharedBrainLink

    service, chat, project, stream = managed_question_turn
    project.kind = "project"
    config = service.config
    root = config.workspace_root.parent / "team"
    root.mkdir()
    link = SharedBrainLink(
        name="team", path=str(root), identity="github.com/example/team",
        kind="git", git_push=True, project_ids=(chat.project_id,),
    )
    config.workspace("personal").shared_brains = [link]
    config.persist_workspace_registry()
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)
    args = {"brain": "team", "path": "Rollout.md", "expected_sha256": "f" * 64}

    async def conflict(*args, **kwargs):
        raise brain_git.BrainGitConflict()

    monkeypatch.setattr(brain_git, "sync_note", conflict)
    assert (await dispatcher.dispatch(token, "brain_sync", args))[1]["error"]["code"] == "brain_git_conflict"

    async def ahead(*args, **kwargs):
        raise brain_git.BrainLocalCommits()

    monkeypatch.setattr(brain_git, "sync_note", ahead)
    assert (await dispatcher.dispatch(token, "brain_sync", args))[1]["error"]["code"] == "brain_local_commits"

    async def stale(*args, before_push, **kwargs):
        stream.user_stopped = True
        before_push()
        pytest.fail("stale push reached transport")

    monkeypatch.setattr(brain_git, "sync_note", stale)
    assert (await dispatcher.dispatch(token, "brain_sync", args))[1]["error"]["code"] == "execution_unverified"
    stream.user_stopped = False

    def revoked(*args):
        service.registry.end_execution(token)
        return {"title": "never return this"}

    monkeypatch.setattr(brain_management, "find_notes", revoked)
    result = (await dispatcher.dispatch(token, "brain_find", {"brain": "team", "query": "needle"}))[1]
    assert result["error"]["code"] == "execution_unverified"
    assert "never return this" not in str(result)


@pytest.mark.asyncio
async def test_memory_queue_question_sdk_boundary(managed_question_turn, monkeypatch) -> None:
    from ciao.memory_queue_intake import registered_queue
    from ciao.memory_queue_question import QuestionConflict

    service, chat, project, stream = managed_question_turn
    token = stream.managed_mcp.bearer
    ask, get = "memory_queue_question_ask", "memory_queue_question_get"
    dispatcher = AgentDispatcher(service)
    for op in (ask, get):
        # Routing lives in the tool's own description, not the core.
        assert op in service.operation_table

    config = service.config
    vault = config.workspace_vault_root("personal")
    (vault / "Review.md").write_text("# Review\n")
    arguments = {
        "question": "  Keep this setting?  ",
        "choices": [{"id": "yes", "label": "  Keep  "}],
        "sources": [{"path": "Review.md", "label": "  Review  "}],
    }
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                    assert {"question", "choices", "sources", "question_id"} <= tools["memory"].input_schema["properties"].keys()
                    idle = await session.call_tool("memory", {"action": "ask", **arguments})
                    assert idle.structured_content["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    chat.mode = "plan"
                    plan = await session.call_tool("memory", {"action": "ask", **arguments})
                    assert plan.structured_content["error"]["code"] == "plan_mode_read_only"
                    chat.mode = "auto"
                    created = (await session.call_tool("memory", {"action": "ask", **arguments})).structured_content
                    assert created["ok"], created
                    question = created["data"]
                    question_id = question["id"]
                    assert question["href"] == f"/memory/queue?question={question_id}"
                    question_args = {"question_id": question_id}
                    workspace = config.workspace("personal")
                    with registered_queue(config, workspace) as store:
                        current = store.read_question(question_id)
                        assert current.model_dump(mode="json") == {k: v for k, v in question.items() if k != "href"}
                        assert current.question == "Keep this setting?"
                        assert current.choices[0].label == "Keep"
                        assert current.sources[0].label == "Review"
                        with pytest.raises(QuestionConflict):
                            store.answer_question(question_id, expected_revision=2, choice="yes")
                        answered = store.answer_question(question_id, expected_revision=1, choice="yes")
                    answer = (await session.call_tool("memory", {"action": "get_question", **question_args})).structured_content
                    assert answer == {"ok": True, "data": answered.model_dump(mode="json")}
                    service.registry.end_execution(token)
                    late = await session.call_tool("memory", {"action": "get_question", **question_args})
                    assert late.structured_content["error"]["code"] == "execution_unverified"

    chat.user_turn_count = 2
    chat.user_turn_ids["1"] = "later-typed-turn"
    stream.start_execution(chat.turn_reference(1))
    stream.managed_mcp = service.attachment_for_chat(chat, project)
    later_token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(later_token)
    assert service.registry.begin_execution(later_token, unattended=False)
    status, result = await dispatcher.dispatch(later_token, get, question_args)
    assert status == 200 and result == answer


@pytest.mark.asyncio
async def test_memory_queue_question_ask_binds_one_question_to_an_unsure_line(managed_question_turn) -> None:
    from ciao.unsure_list import line_id

    service, _, _, stream = managed_question_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    vault = service.config.workspace_vault_root("personal")
    unsure = vault / "Workspace" / "Unsure.md"
    unsure.parent.mkdir()
    line = "- [ ] Keep this setting?"
    original = f"# Unsure\n\n{line}\n"
    unsure.write_text(original)

    dispatcher = AgentDispatcher(service)

    async def ask(**arguments):
        return await dispatcher.dispatch(token, "memory_queue_question_ask", arguments)

    args = {"question": "Keep this setting?", "item_id": line_id(line)}
    status, result = await ask(**args)
    assert status == 200 and result["data"]["item_id"] == args["item_id"]
    assert await ask(**args) == (status, result)
    status, denied = await ask(**{**args, "question": "Keep a different setting?"})
    assert status == 422 and denied["error"]["code"] == "memory_queue_question_conflict"
    assert unsure.read_text() == original


@pytest.mark.asyncio
@pytest.mark.parametrize("provenance", ["unattended", "webhook", "excluded", "stale_turn", "stale_registry"])
async def test_memory_queue_questions_require_current_turn_and_workspace(
    managed_question_turn, provenance,
) -> None:
    from ciao.workspaces import acquire_workspace_registry

    service, chat, _, stream = managed_question_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=provenance == "unattended")
    if provenance == "webhook":
        chat.user_turn_origin["0"] = "webhook"
    elif provenance == "excluded":
        stream.foreground_origin = "excluded"
    elif provenance == "stale_turn":
        chat.user_turn_ids["0"] = "superseding-turn"
    elif provenance == "stale_registry":
        with acquire_workspace_registry(service.config) as owner:
            owner.replace(owner.current + b"\n", expected=owner.current)

    dispatcher = AgentDispatcher(service)
    if provenance not in {"stale_turn", "stale_registry"}:
        status, created = await dispatcher.dispatch(token, "memory_queue_question_ask", {"question": "Keep this setting?"})
        assert status == 200 and created["ok"]
        status, read = await dispatcher.dispatch(token, "memory_queue_question_get", {"question_id": created["data"]["id"]})
        assert status == 200 and read["ok"]
        return
    for op, args in (
        ("memory_queue_question_ask", {"question": "Keep this setting?"}),
        ("memory_queue_question_get", {"question_id": f"q-{'a' * 32}"}),
    ):
        status, denied = await dispatcher.dispatch(token, op, args)
        assert status == 422 and denied["error"]["code"] == "execution_unverified"
    assert not (service.config.state_path.parent / "memory-queue").exists()


@pytest.mark.asyncio
async def test_a_busy_registry_is_not_reported_as_a_missing_turn(managed_question_turn) -> None:
    from ciao.workspaces import acquire_workspace_registry

    service, _, _, stream = managed_question_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)
    args = {"question": "Keep this setting?"}
    with acquire_workspace_registry(service.config):
        _, denied = await dispatcher.dispatch(token, "memory_queue_question_ask", args)
    assert denied["error"]["code"] == "registry_busy" and denied["error"]["retryable"] is True
    _, created = await dispatcher.dispatch(token, "memory_queue_question_ask", args)
    assert created["ok"]


@pytest.mark.asyncio
async def test_memory_queue_questions_confine_sources_and_lookup_to_workspace(managed_question_turn) -> None:
    from ciao.memory_queue_intake import registered_queue

    service, _, _, stream = managed_question_turn
    config = service.config
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    foreign = config.workspace("work")
    foreign_vault = config.workspace_vault_root("work")
    foreign_vault.mkdir(parents=True, exist_ok=True)
    foreign_note = foreign_vault / "Other.md"
    foreign_note.write_text("# Other workspace\n")
    with registered_queue(config, foreign) as store:
        foreign_question = store.ask_question("Private question?")

    dispatcher = AgentDispatcher(service)
    for question_id in (foreign_question.id, f"q-{'a' * 32}"):
        status, denied = await dispatcher.dispatch(
            token, "memory_queue_question_get", {"question_id": question_id},
        )
        assert status == 422 and denied["error"]["code"] == "memory_queue_question_not_found"
        assert "Private question?" not in str(denied)

    vault = config.workspace_vault_root("personal")
    (vault / "Link.md").symlink_to(foreign_note)
    (vault / "Dir.md").mkdir()
    (vault / "File.txt").write_text("Not Markdown")
    (vault / "Review.md").write_text("# Review\n")
    for paths in ([str(foreign_note)], ["../work/Other.md"], ["Other.md"], ["Link.md"], ["Dir.md"],
                  ["File.txt"], ["Review.md", "Review.md"]):
        status, denied = await dispatcher.dispatch(
            token, "memory_queue_question_ask",
            {"question": "Keep this setting?", "sources": [{"path": p, "label": "Source"} for p in paths]},
        )
        assert status in (400, 422) and denied["error"]["code"] == "invalid_request"
        for path in paths:
            assert path not in str(denied)

    for extra in (
        {"question": "x" * 2001},
        {"choices": [{"id": "yes", "label": "Yes"}] * 9},
        {"sources": [{"path": "Review.md", "label": "Review", "workspace": "work"}]},
        {"workspace": "work"},
    ):
        status, denied = await dispatcher.dispatch(
            token, "memory_queue_question_ask", {"question": "Keep this setting?", **extra},
        )
        assert status == 400 and denied["error"]["code"] == "invalid_request"

@pytest.mark.asyncio
@pytest.mark.parametrize(("state", "error"), [
    ("replacement_stream", "execution_unverified"),
    ("remapped_workspace", "execution_unverified"),
    ("stale_registry", "execution_unverified"),
    ("stopped_stream", "execution_unverified"),
    ("stopped_grant", "execution_unverified"),
    ("plan", "plan_mode_read_only"),
])
async def test_managed_memory_refuses_ineligible_turns(managed_memory_turn, state, error) -> None:
    from ciao.web.chat_broker import ChatStream
    from ciao.workspaces import acquire_workspace_registry

    service, chat, project, stream, guide = managed_memory_turn
    plane = service.control_plane
    original = guide.read_text()
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=True)
    if state == "replacement_stream":
        replacement = ChatStream()
        replacement.managed_mcp = service.attachment_for_chat(chat, project)
        plane.pcm._broker.get = lambda _: replacement
    elif state == "remapped_workspace":
        workspace = plane.config.workspace("personal")
        plane.config.workspaces["personal"] = replace(workspace, lifetime_id="replacement-lifetime")
        plane.config.persist_workspace_registry()
    elif state == "stale_registry":
        with acquire_workspace_registry(plane.config) as owner:
            assert owner.current is not None
            owner.replace(owner.current + b"\n", expected=owner.current)
    elif state == "stopped_stream":
        stream.stop_publish_turn()
    elif state == "stopped_grant":
        service.registry.stop_execution(token)
    elif state == "plan":
        chat.mode = "plan"
    result = (await AgentDispatcher(service).dispatch(token, "memory_update", {
        "region": "memory", "action": "add", "entry": "denied",
    }))[1]
    assert result["error"]["code"] == error
    assert guide.read_text() == original


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", ["execute", "ciaobot_artifact"])
async def test_managed_artifact_cards_live_and_replayed(managed_memory_turn, tmp_path, tool):
    from ciao.providers.acp.agents import OPENCODE
    from ciao.providers.acp.permissions import PermissionBroker
    from ciao.providers.acp.session import AcpSession, SessionJournal
    from ciao.web.chat_broker import event_to_json
    from ciao.web.conversation_events import Conversation
    from ciao.web.conversation_log import _display_events
    from ciao.web.routes_api import _collapsed_run
    from ciao.web.transcript_service import _render_acp_journal

    service, chat, project, stream, _ = managed_memory_turn
    chat.provider = "opencode"
    stream.managed_mcp = service.attachment_for_chat(chat, project)
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    journal = SessionJournal(tmp_path / "session.jsonl")
    session = AcpSession(SimpleNamespace(alive=True, agent_capabilities={}), OPENCODE,
                         session_id="s", config_options=[], journal=journal,
                         broker=PermissionBroker(lambda _: None), managed=True)
    session._begin_prompt("go")
    service.registry.watch_artifacts(token, session.artifact_saved)
    dispatcher = AgentDispatcher(service)

    # One opaque execute can perform several writes before returning any result.
    if tool == "execute":
        session.on_update({"sessionUpdate": "tool_call", "toolCallId": "wrapper", "name": tool})

    async def save(action, **args):
        if tool != "execute":
            session.on_update({"sessionUpdate": "tool_call", "toolCallId": action, "name": tool,
                               "rawInput": {"action": action}})
        _, result = await dispatcher.dispatch(token, "artifact_" + action, args)
        assert result["ok"], result
        if tool != "execute":
            session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": action,
                               "status": "completed", "rawOutput": {"output": json.dumps(result)}})
        return result["data"]

    item = await save("create", title="Sales", html="<p>private</p>")
    target = {"artifact_id": item["id"], "expected_revision": item["revision"], "html": "new"}
    await save("publish", **target)
    assert not (await dispatcher.dispatch(token, "artifact_publish", target))[1]["ok"]
    if tool == "execute":
        session.on_update({"sessionUpdate": "tool_call_update", "toolCallId": "wrapper",
                           "status": "completed", "rawOutput": {"output": "done"}})
    service.registry.end_execution(token)
    service.registry.artifact_saved(token, "stale", "Wrong turn", "created")
    conversation = Conversation(chat.chat_id, "run")
    events = []
    while not session._queue.empty():
        events.extend(conversation.publish(event_to_json(session._queue.get_nowait())))
    events.extend(conversation.publish({"type": "result", "text": "Done"}))
    compact = _collapsed_run(_display_events(chat.chat_id, events, tmp_path / "log"), chat.chat_id, 0)
    for stream_events in (events, compact):
        saves = [e for e in stream_events if e["type"] == "TOOL_CALL_RESULT" and e.get("ciao", {}).get("artifact")]
        assert len({e["toolCallId"] for e in saves}) == 2
        assert [e["ciao"]["artifact"] for e in saves] == [
            {"id": item["id"], "action": verb, "title": "Sales"} for verb in ("created", "edited")]
    records = [json.loads(line) for line in journal.path.read_text().splitlines()]
    history = SimpleNamespace(turn_index_base=0, user_turn_images={}, user_turn_timings={},
                              user_turn_unattended={}, user_turn_origin={})
    rows = _render_acp_journal(records, history, start_user_idx=0, workspace_root=None, agent_root=None)
    assert [(r["action"], r["file_path"]) for r in rows if r.get("tool_name") == "_filecard"] == [
        (verb, f"{item['folder']}/index.html") for verb in ("created", "edited")]


@pytest.mark.asyncio
async def test_artifact_sdk_workspace_revision_and_mode(managed_memory_turn, monkeypatch) -> None:
    from ciao.artifacts import ArtifactStore

    service, chat, project, stream, _ = managed_memory_turn
    token = stream.managed_mcp.bearer
    chat.to_dict = lambda local: {"chat_id": chat.chat_id}
    project.to_dict = lambda: {"project_id": chat.project_id}
    service.control_plane.pcm.is_session_local = lambda _: True
    service.control_plane.pcm.active_chat_ids = lambda: [chat.chat_id]
    root = service.config.workspace_vault_root("personal")
    other = service.config.workspace_vault_root("work")
    other.mkdir(parents=True, exist_ok=True)
    foreign = ArtifactStore(other).create("Private", "<p>Private</p>")
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with (
        app.router.lifespan_context(app),
        httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http,
        streamable_http_client(service.mcp_url, http_client=http) as (read, write),
        ClientSession(read, write) as session,
    ):
        await session.initialize()
        await session.list_tools()
        await session.send_roots_list_changed()
        context = await session.call_tool("context", {"action": "get"})
        assert context.structured_content["data"]["chat"]["chat_id"] == chat.chat_id

        async def call(action, **kwargs):
            return (await session.call_tool("artifact", {"action": action, **kwargs})).structured_content

        html = "<p>Sales</p><script>JSON.parse(document.getElementById('artifact-data').textContent)</script>"
        create = {"title": "Sales", "html": html}
        assert (await call("create", **create))["error"]["code"] == "execution_unverified"
        assert service.registry.begin_execution(token, unattended=True)
        chat.mode = "plan"
        assert (await call("list"))["data"] == []
        assert (await call("create", **create))["error"]["code"] == "plan_mode_read_only"
        assert (await call("get", artifact_id=foreign["id"]))["error"]["code"] == "artifact_not_found"
        chat.mode = "auto"
        created = (await call("create", **create))["data"]
        assert created["origin_chat_id"] == chat.chat_id and created["project_id"] == chat.project_id
        assert created["saved"] and (await call("list"))["data"] == [created]
        target = {"artifact_id": created["id"], "expected_revision": created["revision"]}
        chat.schedule_artifact_id = "another-target"
        assert (await call("publish", **target, html="wrong"))["error"]["code"] == "artifact_target_mismatch"
        assert (await call("create", **create))["error"]["code"] == "artifact_target_mismatch"
        chat.schedule_artifact_id = created["id"]
        assert (await call("publish", **target))["error"]["code"] == "invalid_request"
        for invalid in ("null", "[]oops", "NaN"):
            assert (await call("publish", **target, data_json=invalid))["error"]["code"] == "invalid_artifact_data"
        first = (await call("publish", **target, data_json='{"total":42}', summary="Updated"))["data"]
        assert first["summary"] == "Updated" and first["revision"] != created["revision"]
        assert (root / first["folder"] / "index.html").read_text() == html
        assert (await call("publish", **target, html="stale"))["error"]["code"] == "artifact_conflict"
        current = (await call("get", artifact_id=created["id"]))["data"]
        target["expected_revision"] = current["revision"]
        chat.mode = "plan"
        assert (await call("publish", **target, html="blocked"))["error"]["code"] == "plan_mode_read_only"
        chat.mode = "auto"
        assert (await call("publish", **target, html="<p>New</p>"))["ok"]
        assert json.loads((root / first["folder"] / "data.json").read_text()) == {"total": 42}
        latest = (await call("get", artifact_id=created["id"]))["data"]
        target["expected_revision"] = latest["revision"]
        both = await call("publish", **target, html="<p>Both</p>", data_json="[1,2]")
        assert both["ok"], both
        assert json.loads((root / first["folder"] / "data.json").read_text()) == [1, 2]
        assert (root / first["folder"] / "index.html").read_text() == "<p>Both</p>"
        archived = ArtifactStore(root).update(created["id"], archived=True)
        target["expected_revision"] = archived["revision"]
        assert (await call("publish", **target, html="blocked"))["error"]["code"] == "artifact_archived"
        assert ArtifactStore(other).get(foreign["id"]) == foreign


@pytest.mark.asyncio
async def test_attended_note_creates_canonical_workspace_note(managed_memory_turn) -> None:
    service, _, _, stream, _ = managed_memory_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    result = (await AgentDispatcher(service).dispatch(token, "note_create", {
        "note_type": "person", "title": "Sofia",
    }))[1]
    assert result["ok"] is True, result
    path = service.config.workspace_vault_root("personal") / "People" / "Sofia.md"
    assert result["data"]["relative_path"] == "People/Sofia.md"
    assert "type: person\n" in path.read_text()
    assert "# Sofia\n" in path.read_text()


@pytest.mark.asyncio
async def test_stop_does_not_cancel_started_note_transaction(managed_memory_turn, monkeypatch) -> None:
    from pathlib import Path

    service, _, _, stream, _ = managed_memory_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    entered, release = threading.Event(), threading.Event()
    original = Path.mkdir

    def started(path, *args, **kwargs):
        if path.name == "People":
            entered.set()
            assert release.wait(5)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "mkdir", started)
    task = asyncio.create_task(AgentDispatcher(service).dispatch(token, "note_create", {
        "note_type": "person", "title": "Started",
    }))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        service.registry.stop_execution(token)
    finally:
        release.set()
    result = (await task)[1]
    assert result["ok"] is True, result
    assert (service.config.workspace_vault_root("personal") / "People" / "Started.md").is_file()


@pytest.mark.asyncio
async def test_stop_during_note_preflight_refuses_before_mkdir(managed_memory_turn, monkeypatch) -> None:
    from ciao import note_create

    service, _, _, stream, _ = managed_memory_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    entered, release = threading.Event(), threading.Event()
    original = note_create.plan_destination

    def planned(*args, **kwargs):
        result = original(*args, **kwargs)
        entered.set()
        assert release.wait(5)
        return result

    monkeypatch.setattr(note_create, "plan_destination", planned)
    task = asyncio.create_task(AgentDispatcher(service).dispatch(token, "note_create", {
        "note_type": "person", "title": "Preflight",
    }))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        service.registry.stop_execution(token)
    finally:
        release.set()
    result = (await task)[1]
    assert result["ok"] is False, result
    assert result["error"]["code"] == "execution_unverified"
    assert not (service.config.workspace_vault_root("personal") / "People").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [
    "stop", "remap", "stale", "stream_replaced", "attachment_replaced", "same_grant_replaced",
    "plan", "project_moved", "plan_away_back", "project_away_back",
    "finish", "clear", "archived", "non_scope",
])
async def test_queued_note_denied_before_worker_effect(managed_memory_turn, monkeypatch, tmp_path, state) -> None:
    import ciao.control_plane as cp
    from ciao.web.chat_broker import ChatStream, ChatStreamBroker
    from ciao.web.project_chats import ChatInfo, ProjectInfo
    from ciao.workspaces import acquire_workspace_registry
    from tests.test_workspace_archive import _manager

    service, _, _, stream, _ = managed_memory_turn
    manager = _manager(tmp_path, service.config)
    chat = ChatInfo(chat_id="chat-1", project_id="project-1")
    project = ProjectInfo(project_id="project-1", name="First", workspace="personal")
    manager._chats[chat.chat_id] = chat
    manager._projects[project.project_id] = project
    manager._projects["another-project"] = ProjectInfo(
        project_id="another-project", name="Second", workspace="personal",
    )
    manager._save()
    manager._mcp_service = service
    service.control_plane.pcm = manager
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    broker = ChatStreamBroker()
    broker.register("chat-1", stream)
    manager._broker = broker
    arrived, release = asyncio.Event(), asyncio.Event()
    original_run_read = cp.run_read

    async def queued(key, operation, **kwargs):
        arrived.set()
        await release.wait()
        return await original_run_read(key, operation, **kwargs)

    monkeypatch.setattr(cp, "run_read", queued)
    task = asyncio.create_task(AgentDispatcher(service).dispatch(token, "note_create", {
        "note_type": "person", "title": "Queued",
    }))
    await asyncio.wait_for(arrived.wait(), 5)
    if state == "stop":
        service.registry.stop_execution(token)
    elif state == "remap":
        workspace = service.config.workspace("personal")
        service.config.workspaces["personal"] = replace(workspace, lifetime_id="replacement-lifetime")
        service.config.persist_workspace_registry()
    elif state == "stream_replaced":
        broker.register("chat-1", ChatStream())
        assert service.registry.execution_active(token)
    elif state == "attachment_replaced":
        stream.managed_mcp = service.attachment_for_chat(chat, project)
        assert stream.managed_mcp.bearer != token
        # The superseded grant can no longer act.
        assert not service.registry.execution_active(token)
    elif state == "same_grant_replaced":
        stream.managed_mcp = replace(stream.managed_mcp)
        assert stream.managed_mcp.bearer == token
        assert service.registry.execution_active(token)
    elif state == "plan":
        manager.update_chat(chat.chat_id, mode="plan")
    elif state == "project_moved":
        manager.update_chat(chat.chat_id, project_id="another-project")
    elif state == "plan_away_back":
        manager.update_chat(chat.chat_id, mode="plan")
        manager.update_chat(chat.chat_id, mode="auto")
    elif state == "project_away_back":
        manager.update_chat(chat.chat_id, project_id="another-project")
        manager.update_chat(chat.chat_id, project_id="project-1")
    elif state == "finish":
        stream.finish()
    elif state == "clear":
        broker.clear("chat-1", stream)
    elif state == "archived":
        await manager.archive_chat(chat.chat_id)
        assert chat.archived
    elif state == "non_scope":
        manager.update_chat(chat.chat_id, title="Updated")
    else:
        with acquire_workspace_registry(service.config) as owner:
            assert owner.current is not None
            owner.replace(owner.current + b"\n", expected=owner.current)
    release.set()
    result = (await task)[1]
    if state == "non_scope":
        assert result["ok"] is True, result
        return
    assert result["ok"] is False, result
    assert result["error"]["code"] == "execution_unverified"
    assert not (service.config.workspace_vault_root("personal") / "People").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(("state", "error"), [
    ("replacement_stream", "execution_unverified"),
    ("stopped_stream", "execution_unverified"),
    ("stopped_grant", "execution_unverified"),
    ("remapped_workspace", "execution_unverified"),
    ("plan", "plan_mode_read_only"),
])
async def test_note_denied_at_admission(managed_memory_turn, state, error) -> None:
    from ciao.web.chat_broker import ChatStream

    service, chat, project, stream, _ = managed_memory_turn
    token = stream.managed_mcp.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=True)
    if state == "replacement_stream":
        replacement = ChatStream()
        replacement.managed_mcp = service.attachment_for_chat(chat, project)
        service.control_plane.pcm._broker.get = lambda _: replacement
    elif state == "stopped_stream":
        stream.stop_publish_turn()
    elif state == "stopped_grant":
        service.registry.stop_execution(token)
    elif state == "remapped_workspace":
        workspace = service.config.workspace("personal")
        service.config.workspaces["personal"] = replace(workspace, lifetime_id="replacement-lifetime")
        service.config.persist_workspace_registry()
    elif state == "plan":
        chat.mode = "plan"
    result = (await AgentDispatcher(service).dispatch(token, "note_create", {
        "note_type": "person", "title": "Denied",
    }))[1]
    assert result["error"]["code"] == error
    assert not (service.config.workspace_vault_root("personal") / "People" / "Denied.md").exists()


@pytest.mark.asyncio
async def test_automated_memory_update_requires_the_live_attachment(managed_memory_turn) -> None:
    service, chat, _, stream, guide = managed_memory_turn
    attachment = stream.managed_mcp
    token = attachment.bearer
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=True)
    dispatcher = AgentDispatcher(service)

    async def update():
        return (await dispatcher.dispatch(token, "memory_update", {
            "region": "memory", "action": "add", "entry": "A verified preference",
        }))[1]

    assert (await update())["ok"] is True
    assert "A verified preference" in guide.read_text()
    stream.managed_mcp = None
    assert (await update())["error"]["code"] == "execution_unverified"
    stream.managed_mcp = attachment
    chat.mode = "plan"
    assert (await update())["error"]["code"] == "plan_mode_read_only"
    chat.mode = "auto"
    stream.user_stopped = True
    assert (await update())["error"]["code"] == "execution_unverified"
    stream.user_stopped = False
    service.registry.stop_execution(token)
    assert (await update())["error"]["code"] == "execution_unverified"
    assert guide.read_text().count("A verified preference") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("unattended", [False, True])
async def test_managed_schedule_writes_use_the_active_grant(tmp_path, unattended) -> None:
    from tests.test_mcp_server import _schedule_control_plane, _work_project_pcm

    pcm = _work_project_pcm()
    chat = SimpleNamespace(
        chat_id="chat-1", project_id="project-1", provider="opencode", archived=False,
        mode="auto", user_turn_count=1, user_turn_origin={"0": "schedule" if unattended else ""}, user_turn_hops={},
        user_turn_unattended={"0": unattended}, helper={},
    )
    pcm.get_chat = lambda _: chat
    plane, schedules = _schedule_control_plane(tmp_path, pcm)
    service, _ = _service(tmp_path)
    service.bind(plane)
    dispatcher = AgentDispatcher(service)
    token, _ = service.registry.issue(
        chat_id="chat-1", project_id="project-1", workspace="personal",
        provider="opencode",
    )
    assert service.registry.mark_discovered(token)

    async def call(name, **values):
        return (await dispatcher.dispatch(token, name, values))[1]

    create = {"action": "create", "prompt": "Original", "daily_time": "08:15"}
    assert (await call("schedule", **create))["error"]["code"] == "execution_unverified"
    assert service.registry.begin_execution(token, unattended=unattended)
    chat.mode = "plan"
    assert (await call("schedule", **create))["error"]["code"] == "plan_mode_read_only"
    chat.mode = "auto"
    result = await call("schedule", **create)
    assert result["ok"], result
    created = result["data"]
    schedule_id = created["schedule_id"]
    updated = await call(
        "schedule", action="update", schedule_id=schedule_id,
        revision=created["revision"], prompt="Replacement",
    )
    assert updated["data"]["prompt"] == "Replacement"
    assert updated["data"]["revision"] != created["revision"]
    assert updated["data"]["daily_time_utc"] == created["daily_time_utc"]
    current, _ = schedules.get_with_revision(schedule_id)
    assert not current.last_dispatch_id
    stale = await call("schedule_action", action="pause", schedule_id=schedule_id, revision=created["revision"])
    assert stale["error"]["code"] == "schedule_conflict"
    paused = await call("schedule_action", action="pause", schedule_id=schedule_id, revision=updated["data"]["revision"])
    assert paused["data"]["enabled"] is False
    service.registry.stop_execution(token)
    assert (await call("schedule_action", action="resume", schedule_id=schedule_id))["error"]["code"] == "execution_unverified"


@pytest.mark.asyncio
async def test_managed_schedule_artifact_binding(tmp_path) -> None:
    from ciao.artifacts import ArtifactStore
    from ciao.web.project_chats import ProjectChatManager
    from tests.test_mcp_server import _schedule_control_plane, _work_project_pcm

    pcm = _work_project_pcm()
    chat = pcm.get_chat("chat-1")
    chat.provider, chat.archived, chat.project_id = "opencode", False, "project-1"
    pcm.get_chat = lambda _: chat
    pcm._config = SimpleNamespace(workspace_names=lambda: ["personal", "work"])
    pcm._projects = pcm.projects
    pcm.projects["project-1"].kind = ""
    pcm._workspace_vault_root = lambda name: tmp_path / name
    pcm.resolve_schedule_artifact = ProjectChatManager.resolve_schedule_artifact.__get__(pcm)
    for name in ("personal", "work"):
        (tmp_path / name).mkdir()
    store = ArtifactStore(tmp_path / "personal")
    first, second = [store.create(title, "<p>Data</p>", project_id="project-1")["id"] for title in ("A", "B")]
    foreign = ArtifactStore(tmp_path / "work").create("Foreign", "<p>Private</p>")["id"]
    plane, schedules = _schedule_control_plane(tmp_path, pcm)
    service, _ = _service(tmp_path)
    service.bind(plane)
    token, _ = service.registry.issue(
        chat_id="chat-1", project_id="project-1", workspace="personal", provider="opencode",
    )
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    dispatcher = AgentDispatcher(service)

    async def call(action, **values):
        op = "schedule_action" if action == "resume" else "schedule"
        return (await dispatcher.dispatch(token, op, {"action": action, **values}))[1]

    assert (await call("create", artifact_id=foreign, prompt="Refresh"))["error"]["code"] == "artifact_not_found"
    assert not (await call("create", artifact_id=first, project_id="project-1", prompt="Refresh"))["ok"]
    assert not schedules.list_entries()
    preview = await call("preview", artifact_id=first, prompt="Refresh")
    assert preview["data"]["artifact_id"] == first and not preview["data"]["web_project_id"]
    created = (await call("create", artifact_id=first, prompt="Refresh"))["data"]
    sid = created["schedule_id"]
    assert created["artifact_id"] == first and created["workspace"] == "personal"
    switched = await call("update", schedule_id=sid, project_id="project-1")
    assert not switched["data"]["artifact_id"] and switched["data"]["web_project_id"] == "project-1"
    rebound = await call("update", schedule_id=sid, artifact_id=second)
    assert rebound["ok"], rebound
    stored, _ = schedules.get_with_revision(sid)
    assert stored.artifact_id == second and not stored.web_project_id and not stored.web_chat_id
    store.update(second, archived=True)
    assert (await call("resume", schedule_id=sid))["error"]["code"] == "artifact_not_found"
    detached = await call("update", schedule_id=sid, artifact_id="")
    assert detached["data"]["web_project_id"] == "project-1" and not detached["data"]["artifact_id"]


@pytest.mark.asyncio
async def test_schedule_draft_sdk_and_cli_boundary(tmp_path, monkeypatch) -> None:
    from tests.test_mcp_server import _schedule_control_plane, _work_project_pcm

    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    pcm = _work_project_pcm()
    chat = SimpleNamespace(chat_id="chat-1", project_id="project-1", archived=False, provider="opencode",
                           mode="auto", user_turn_count=1, user_turn_origin={"0": ""}, user_turn_hops={},
                           user_turn_unattended={}, helper={})
    pcm.get_chat = lambda _: chat
    plane, schedules = _schedule_control_plane(tmp_path, pcm)
    service, _ = _service(tmp_path)
    service.bind(plane)
    scope = dict(chat_id="chat-1", project_id="project-1", workspace="personal", provider="opencode")
    token, _ = service.registry.issue(**scope)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    tool = next(item for item in tools.tools if item.name == "schedule")
                    assert {"preview", "draft", "pause", "resume", "run"} <= set(
                        tool.input_schema["properties"]["action"]["enum"]
                    )
                    assert tool.input_schema["additionalProperties"] is False
                    assert {"command", "target_current_chat"} <= tool.input_schema["properties"].keys()
                    refused = await session.call_tool("schedule", {"action": "draft", "title": "Proposal"})
                    assert refused.structured_content["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    chat.mode = "plan"
                    refused = await session.call_tool("schedule", {"action": "draft", "title": "Proposal"})
                    assert refused.structured_content["error"]["code"] == "plan_mode_read_only"
                    chat.mode = "auto"
                    result = await session.call_tool("schedule", {"action": "draft", "title": "Proposal"})
                    assert result.structured_content["ok"]
                    draft_id = result.structured_content["data"]["draft_id"]
                    assert schedules._store.get_draft(draft_id)["fields"] == {"title": "Proposal"}
                    denied = await session.call_tool("schedule", {"action": "draft", "target_current_chat": True})
                    assert denied.structured_content["error"]["code"] == "invalid_schedule_draft"
    assert schedules.list_entries() == []


@pytest.mark.asyncio
async def test_rejections_before_reading_body(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    scope = dict(chat_id="chat", project_id="project", workspace="workspace", provider="provider")
    token, _ = service.registry.issue(**scope)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)

    class NeverRead(httpx2.AsyncByteStream):
        async def __aiter__(self):
            raise AssertionError("rejected request read its body")
            yield b""

    cases = [
        (("10.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("authorization", f"Bearer {token}")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("authorization", f"Bearer {token}"), ("x-forwarded-for", "10.0.0.1")]),
        (("127.0.0.1", 1234), [("host", "localhost:18443"), ("authorization", f"Bearer {token}")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("origin", "null"), ("authorization", f"Bearer {token}")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("authorization", f"Bearer {token}"), ("authorization", f"Bearer {token}")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("cookie", "ciao_session=anything")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("authorization", "Bearer not-a-grant")]),
        (("127.0.0.1", 1234), [("host", "127.0.0.1:18443"), ("authorization", f"Bearer {token}"), ("content-length", "1048577")]),
    ]
    async with app.router.lifespan_context(app):
        for peer, headers in cases:
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=peer)) as client:
                response = await client.post(service.mcp_url, headers=headers, content=NeverRead())
                assert response.status_code in (400, 401, 403, 413)

        credential = "discovered-process"
        service.registry.link(credential, token)
        assert service.registry.mark_discovered(credential)
        assert service.registry.begin_execution(token, unattended=False)
        service.registry.complete_linked_turn(credential, token)
        headers = {"Authorization": f"Bearer {credential}"}
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app)) as client:
            response = await client.post(service.mcp_url, headers=headers, content=NeverRead())
            assert response.status_code == 409
            service.registry.unlink(credential)
            response = await client.post(service.mcp_url, headers=headers, content=NeverRead())
            assert response.status_code == 401


@pytest.mark.asyncio
async def test_bounded_json_and_methods(tmp_path, monkeypatch, caplog) -> None:
    caplog.set_level(logging.DEBUG)
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    token, _ = service.registry.issue(
        chat_id="chat", project_id="project", workspace="workspace",
        provider="provider",
    )
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 5))) as client:
            body = b'{"jsonrpc":"2.0","id":1,"method":"ping"}'
            exact = body + b" " * (1_048_576 - len(body))
            assert (await client.post(service.mcp_url, headers=headers, content=exact)).status_code == 200
            assert (await client.post(service.mcp_url, headers=headers, content=exact + b" ")).status_code == 413
            async def chunks():
                yield exact
                yield b" "
            assert (await client.post(service.mcp_url, headers=headers, content=chunks())).status_code == 413
            assert (await client.post(service.mcp_url, headers=headers, content=b"{")).status_code == 400
            assert (await client.post(service.mcp_url, headers=headers, content=b"[" * 2000 + b"]" * 2000)).status_code == 400
            invalid = await client.post(service.mcp_url, headers=headers, json={
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": 42, "arguments": "SECRET_PROTOCOL_SENTINEL"},
            })
            assert invalid.json()["error"]["code"] == types.INVALID_PARAMS
            assert "SECRET_PROTOCOL_SENTINEL" not in invalid.text
            invalid_frame = await client.post(service.mcp_url, headers=headers, json={
                "jsonrpc": "2.0", "id": {"SECRET_FRAME_SENTINEL": 1}, "method": "ping",
            })
            assert "SECRET_FRAME_SENTINEL" not in invalid_frame.text
            notification = await client.post(service.mcp_url, headers=headers, json={
                "jsonrpc": "2.0", "method": "notifications/initialized",
                "params": {"secret": "SECRET_NOTIFICATION_SENTINEL"},
            })
            assert notification.status_code == 400
            roots = {"jsonrpc": "2.0", "method": "notifications/roots/list_changed", "params": {}}
            assert (await client.post(service.mcp_url, headers=headers, json=roots)).status_code == 202
            roots["params"] = {"secret": "SECRET_NOTIFICATION_SENTINEL"}
            assert (await client.post(service.mcp_url, headers=headers, json=roots)).status_code == 400
            assert "SECRET_PROTOCOL_SENTINEL" not in caplog.text
            assert "SECRET_FRAME_SENTINEL" not in caplog.text
            assert "SECRET_NOTIFICATION_SENTINEL" not in caplog.text
            assert token not in caplog.text
            assert (await client.get(service.mcp_url, headers=headers)).status_code == 405
            assert (await client.delete(service.mcp_url, headers=headers)).status_code == 405
            assert (await client.post(service.mcp_url + "/", headers=headers)).status_code == 404
            assert (await client.get(service.mcp_url + "/other", headers=headers)).status_code == 404


@pytest.mark.asyncio
async def test_revoke_after_admission_before_dispatch(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, control_plane = _service(tmp_path)
    token, _ = service.registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                                      provider="provider")
    verify = service.registry.verify_token
    async def revoke_after_verify(value):
        result = await verify(value)
        service.registry.revoke(value)
        return result
    monkeypatch.setattr(service.registry, "verify_token", revoke_after_verify)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"}
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "memory", "arguments": {"region": "memory", "action": "add", "entry": "x"}
    }}
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1))) as client:
            response = await client.post(service.mcp_url, headers=headers, json=body)
    assert response.json()["error"]["message"] == "Tool request rejected."
    assert not getattr(control_plane, "memory_updates", [])


@pytest.mark.asyncio
async def test_discovery_not_marked_when_response_send_fails(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    token, _ = service.registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                                      provider="provider")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)

    async def broken_send_app(scope, receive, send):
        async def broken_send(message):
            if message["type"] == "http.response.body":
                raise RuntimeError("disconnected")
            await send(message)
        await app(scope, receive, broken_send)

    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"}
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=broken_send_app, client=("127.0.0.1", 1))) as client:
            with pytest.raises(Exception):
                await client.post(service.mcp_url, headers=headers, json=body)
    assert not service.registry.is_discovered(token)


@pytest.mark.asyncio
async def test_discovery_response_only_marks_the_grant_that_admitted_it(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    registry = service.registry
    scope = dict(chat_id="chat", project_id="project", workspace="workspace", provider="provider")
    first, _ = registry.issue(**scope)
    credential = "process-credential"
    registry.link(credential, first)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    sending_first = asyncio.Event()
    finish_first = asyncio.Event()

    async def delayed_send_app(scope, receive, send):
        async def delayed_send(message):
            if message["type"] == "http.response.body" and not message.get("more_body", False):
                sending_first.set()
                await finish_first.wait()
            await send(message)

        await app(scope, receive, delayed_send)

    headers = {"Authorization": f"Bearer {credential}", "Accept": "application/json, text/event-stream"}
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    async with app.router.lifespan_context(app):
        async with (
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=delayed_send_app)) as delayed,
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app)) as client,
        ):
            async with asyncio.TaskGroup() as tasks:
                pending = tasks.create_task(delayed.post(service.mcp_url, headers=headers, json=body))
                try:
                    await asyncio.wait_for(sending_first.wait(), timeout=5)
                    assert registry.revoke(first)
                    assert (await client.post(service.mcp_url, headers=headers, json=body)).status_code == 403
                    second, _ = registry.issue(**scope, fresh=True)
                    registry.link(credential, second)
                finally:
                    finish_first.set()

            assert isinstance(pending.result().json()["result"]["tools"], list)
            assert not registry.is_discovered(second)
            assert registry.link_rejected(credential)

            response = await client.post(service.mcp_url, headers=headers, json=body)
            assert isinstance(response.json()["result"]["tools"], list)
            assert registry.is_discovered(second)
            assert not registry.link_rejected(credential)
            registry.unlink(credential)
            assert (await client.post(service.mcp_url, headers=headers, json=body)).status_code == 401


@pytest.mark.asyncio
async def test_tools_list_marks_only_request_action_always_load(tmp_path, monkeypatch) -> None:
    """Claude Code loads a tool upfront when its wire entry carries `_meta["anthropic/alwaysLoad"]`."""
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    token, _ = service.registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                                      provider="provider")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"}
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1))) as client:
            response = await client.post(service.mcp_url, headers=headers, json=body)
    assert response.status_code == 200
    tools = response.json()["result"]["tools"]
    always = {tool["name"] for tool in tools if tool.get("_meta", {}).get("anthropic/alwaysLoad") is True}
    assert always == {"request_action"}
    assert all("_meta" not in tool for tool in tools if tool["name"] != "request_action")


@pytest.mark.asyncio
async def test_sdk_domain_errors_do_not_echo_arguments(tmp_path, monkeypatch, caplog) -> None:
    caplog.set_level(logging.DEBUG)
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)

    async def sensitive(service, text: str, kind: str) -> dict[str, object]:
        if kind == "outside":
            raise ControlPlaneError("invalid_action", text)
        def fail(cp, principal):
            if kind == "domain":
                raise ControlPlaneError("invalid_action", text)
            raise ValueError(text)
        return await service._invoke("sensitive", fail)

    service.operation_table["sensitive"] = Operation("sensitive", _READ, "Test", sensitive)
    token, _ = service.registry.issue(chat_id="chat", project_id="project", workspace="workspace",
                                      provider="provider")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    for kind, code in (("domain", "invalid_action"), ("value", "invalid_request"),
                                       ("outside", "invalid_action")):
                        result = await session.call_tool("sensitive", {"text": "SENSITIVE_DOMAIN_SENTINEL", "kind": kind})
                        assert result.structured_content["error"]["code"] == code
                        assert result.is_error is True
                        assert "SENSITIVE_DOMAIN_SENTINEL" not in str(result)
    server_logs = "\n".join(record.getMessage() for record in caplog.records
                            if not record.name.startswith("mcp.client"))
    assert "SENSITIVE_DOMAIN_SENTINEL" not in server_logs
    assert token not in server_logs
    assert "SENSITIVE_DOMAIN_SENTINEL" not in service._telemetry_path.read_text()


@pytest.mark.asyncio
async def test_retired_tool_and_internal_error_framing(tmp_path, monkeypatch, caplog) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, control_plane = _service(tmp_path)
    async def broken_callback(service, count: int) -> dict[str, object]:
        if count == 2:
            from pydantic import TypeAdapter
            TypeAdapter(int).validate_python("CALLBACK_VALIDATION_SENTINEL")
        raise RuntimeError("CALLBACK_SECRET_SENTINEL")
    service.operation_table["broken_callback"] = Operation("broken_callback", _READ, "Test", broken_callback)
    scope = dict(chat_id="chat", project_id="project", workspace="workspace", provider="provider")
    token, _ = service.registry.issue(**scope)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    assert "memory_learn" not in {tool.name for tool in listed.tools}
                    assert service.registry.begin_execution(token, unattended=False)
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("memory_learn", {"text": "example"})
                    assert error.value.error.code == types.INVALID_PARAMS
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("broken_callback", {"count": "INVALID_ARGUMENT_SENTINEL"})
                    assert error.value.error.code == types.INVALID_PARAMS
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("broken_callback", {"count": 1})
                    assert error.value.error.code == types.INTERNAL_ERROR
                    assert "CALLBACK_SECRET_SENTINEL" not in str(error.value)
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("broken_callback", {"count": 2})
                    assert error.value.error.code == types.INTERNAL_ERROR
                    assert "CALLBACK_VALIDATION_SENTINEL" not in str(error.value)
                    original = service.tool_for
                    def fail_tool(operation):
                        if operation.name == "memory_status":
                            raise RuntimeError("SCHEMA_ERROR_SENTINEL")
                        return original(operation)
                    monkeypatch.setattr(service, "tool_for", fail_tool)
                    with pytest.raises(MCPError) as error:
                        await session.call_tool("memory", {"action": "status"})
                    assert error.value.error.code == types.INTERNAL_ERROR
                    assert "SCHEMA_ERROR_SENTINEL" not in str(error.value)
    rows = [json.loads(line) for line in service._telemetry_path.read_text().splitlines()]
    callback_rows = [row for row in rows if row["tool"] == "broken_callback"]
    assert [row["error_code"] for row in callback_rows] == ["invalid_request", "internal_error", "internal_error"]
    assert "CALLBACK_SECRET_SENTINEL" not in caplog.text
    assert "INVALID_ARGUMENT_SENTINEL" not in caplog.text
    assert "CALLBACK_VALIDATION_SENTINEL" not in caplog.text
    assert "CALLBACK_SECRET_SENTINEL" not in json.dumps(rows)


@pytest.mark.asyncio
async def test_concurrent_principals_plan_mode_and_mcp_only(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, control_plane = _service(tmp_path, mode="plan")

    async def synthetic(service) -> dict[str, object]:
        return await service._invoke("mcp_only", lambda cp, p: {"ok": True, "data": p.workspace})

    service.operation_table["mcp_only"] = Operation(
        "mcp_only", _READ, "MCP only", synthetic
    )
    service.tool_for(service.operation_table["mcp_only"])
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    tokens = [
        service.registry.issue(chat_id=workspace, project_id="project", workspace=workspace,
                               provider="provider")[0]
        for workspace in ("alpha", "beta")
    ]

    async def run(token, workspace):
        transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    assert "mcp_only" in {item.name for item in (await session.list_tools()).tools}
                    assert service.registry.begin_execution(token, unattended=False)
                    result = await session.call_tool("mcp_only", {})
                    assert result.structured_content == {"ok": True, "data": workspace}
                    blocked = await session.call_tool("memory", {"region": "memory", "action": "add", "entry": "x"})
                    assert blocked.structured_content["error"]["code"] == "plan_mode_read_only"
    async with app.router.lifespan_context(app):
        await asyncio.gather(*(run(token, workspace) for token, workspace in zip(tokens, ("alpha", "beta"))))
    assert not getattr(control_plane, "memory_updates", [])
    rows = [json.loads(line) for line in service._telemetry_path.read_text().splitlines()]
    assert len(rows) == 4
    assert {r["chat_id"] for r in rows} == {"alpha", "beta"}
    assert all(r["surface"] == "mcp" for r in rows)


@pytest.mark.asyncio
async def test_sdk_task_operations_keep_real_workspace_scope(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service = _task_service(tmp_path)
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)

    @asynccontextmanager
    async def connect(workspace):
        token, _ = service.registry.issue(
            chat_id={"personal": "chat-1", "work": "chat-w"}[workspace],
            project_id={"personal": "project-1", "work": "project-work"}[workspace],
            workspace=workspace, provider="claude",
        )
        transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
        async with httpx2.AsyncClient(
            transport=transport, headers={"Authorization": f"Bearer {token}"}
        ) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    assert service.registry.begin_execution(token, unattended=False)
                    yield session

    async with app.router.lifespan_context(app):
        async with connect("personal") as personal, connect("work") as work:
            created = await personal.call_tool("task", {"action": "create", "title": "Example task"})
            assert created.structured_content["ok"] is True
            task_id = created.structured_content["data"]["id"]
            denied = await work.call_tool("task", {"action": "get", "task_id": task_id})
            assert denied.is_error
            assert denied.structured_content["error"]["code"] == "task_not_found"
            own_task = await personal.call_tool("task", {"action": "get", "task_id": task_id})
            assert own_task.structured_content["data"]["title"] == "Example task"
            assert own_task.structured_content["data"]["href"] == f"/tasks/{task_id}"
            revision = own_task.structured_content["data"]["revision"]
            edit = {"task_id": task_id, "expected_revision": revision, "title": "Changed"}
            denied = await work.call_tool("task", {"action": "update", **edit})
            assert denied.structured_content["error"]["code"] == "task_not_found"
            updated = await personal.call_tool("task", {"action": "update", **edit})
            assert updated.structured_content["ok"] is True
            assert updated.structured_content["data"]["title"] == "Changed"
            stale = await personal.call_tool("task", {"action": "update", **edit})
            assert stale.structured_content["error"]["code"] == "task_revision_conflict"

            revision = updated.structured_content["data"]["revision"]
            completion = {"task_id": task_id, "expected_revision": revision,
                          "action": "complete", "reason": "The user confirmed the work is done."}
            chat = service.control_plane.pcm.chat
            chat.user_turn_origin = {"0": "schedule"}
            background_edit = {**edit, "expected_revision": revision}
            edited = await personal.call_tool("task", {"action": "update", **background_edit})
            assert edited.structured_content["ok"] is True
            done = await personal.call_tool("task", {
                **completion, "expected_revision": edited.structured_content["data"]["revision"],
            })
            assert done.structured_content["ok"] is True
            assert done.structured_content["data"]["status"] == "done"
            revision = done.structured_content["data"]["revision"]
            deletion = {"task_id": task_id, "expected_revision": revision}
            denied = await work.call_tool("task", {"action": "delete", **deletion})
            assert denied.structured_content["error"]["code"] == "task_not_found"
            stale = await personal.call_tool("task", {"action": "delete", **deletion, "expected_revision": edit["expected_revision"]})
            assert stale.structured_content["error"]["code"] == "task_revision_conflict"
            review = await personal.call_tool("task", {"action": "delete", **deletion})
            assert review.structured_content["data"]["state"] == "review_required"
            assert review.structured_content["data"]["href"] == f"/tasks/{task_id}?reviewDelete={revision}&reviewWorkspace=personal"
            saved = await personal.call_tool("task", {"action": "get", "task_id": task_id})
            assert saved.structured_content["data"]["status"] == "done"


@pytest.mark.asyncio
async def test_sdk_attended_task_create_uses_real_workspace_store(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service = _task_service(tmp_path)
    token, _ = service.registry.issue(chat_id="chat-1", project_id="project-1", workspace="personal", provider="claude")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234)), headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    idle = await session.call_tool("task", {"action": "create", "title": "Idle"})
                    assert idle.structured_content["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    created = await session.call_tool("task", {"action": "create", "title": "Attended task"})
                    assert created.structured_content["ok"] is True
                    task = created.structured_content["data"]
                    assert task["href"] == f"/tasks/{task['id']}"
                    listed = await session.call_tool("task", {"action": "list"})
                    assert "Attended task" in json.dumps(listed.structured_content)
                    blocked = await session.call_tool("memory", {"region": "memory", "action": "add", "entry": "no"})
                    assert blocked.structured_content["error"]["code"] == "managed_write_forbidden"
                    outside = await session.call_tool("task", {"action": "create", "title": "Outside", "project_id": "other-workspace-project"})
                    assert outside.structured_content["ok"] is False
                    service.control_plane.pcm.chat.mode = "plan"
                    plan = await session.call_tool("task", {"action": "create", "title": "Plan"})
                    assert plan.structured_content["error"]["code"] == "plan_mode_read_only"
                    service.control_plane.pcm.chat.mode = "auto"
                    service.registry.end_execution(token)
                    late = await session.call_tool("task", {"action": "create", "title": "Late"})
                    assert late.structured_content["error"]["code"] == "execution_unverified"


@pytest.mark.asyncio
async def test_sdk_chat_create_with_prompt_requires_active_execution(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, plane = _service(tmp_path)
    calls = []
    def create(_principal, _project_id, **kwargs):
        calls.append(kwargs)
        return {"ok": True, "data": {}}
    plane.chat_create = create
    token, _ = service.registry.issue(chat_id="chat", project_id="project-1", workspace="personal", provider="opencode")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234)), headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    assert service.registry.begin_execution(token, unattended=False)
                    for prompt in (None, "", "   "):
                        result = await session.call_tool("chat", {"action": "create", "prompt": prompt})
                        assert result.structured_content["ok"] is True
                    result = await session.call_tool("chat", {"action": "create", "prompt": "launch"})
                    assert result.structured_content["ok"] is True
                    assert len(calls) == 4
                    assert calls[-1]["prompt"] == "launch"
                    service.registry.stop_execution(token)
                    result = await session.call_tool("chat", {"action": "create", "prompt": "late"})
                    assert result.structured_content["error"]["code"] == "execution_unverified"
                    assert len(calls) == 4


@pytest.mark.asyncio
async def test_sdk_prompted_chat_uses_scoped_control_plane(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, _ = _service(tmp_path)
    pcm = _work_project_pcm()
    source = SimpleNamespace(
        chat_id="chat-1", project_id="project-1", mode="normal", archived=False, provider="provider",
        user_turn_count=1, user_turn_hops={}, user_turn_unattended={}, user_turn_origin={}, helper=None,
    )
    pcm.get_chat = lambda chat_id: source if chat_id == "chat-1" else None
    service.bind(_chat_create_control_plane(pcm, workspaces=("personal", "work")))
    token, _ = service.registry.issue(chat_id="chat-1", project_id="project-1", workspace="personal", provider="provider")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234)), headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    assert service.registry.begin_execution(token, unattended=False)
                    result = await session.call_tool("chat", {"action": "create", "prompt": "  investigate  ", "mode": "bypass"})
                    assert result.structured_content["data"]["send_status"] == "started"
                    assert result.structured_content["data"]["mode_clamped"] is True
                    assert pcm.created[-1]["mode"] == "normal"
                    assert pcm.started == [("chat-new", "investigate")]
                    child_token, _ = service.registry.issue(
                        chat_id="chat-new", project_id="project-1", workspace="personal",
                        provider="provider",
                    )
                    assert child_token != token
                    assert not service.registry.execution_active(child_token)
                    foreign = await session.call_tool("chat", {"action": "create", "prompt": "no", "project_id": "project-work"})
                    assert foreign.structured_content["ok"] is False
                    source.mode = "plan"
                    plan = await session.call_tool("chat", {"action": "create", "prompt": "no"})
                    assert plan.structured_content["error"]["code"] == "plan_mode_read_only"
                    source.mode = "normal"
                    source.project_id = "project-2"
                    stale = await session.call_tool("chat", {"action": "create", "prompt": "no"})
                    assert stale.structured_content["ok"] is False
                    assert len(pcm.created) == 1
                    source.project_id = "project-1"
                    def fail(*args, **kwargs):
                        raise RuntimeError("private error")
                    pcm.start_stream = fail
                    failed = await session.call_tool("chat", {"action": "create", "prompt": "failure"})
                    assert failed.structured_content["data"]["chat_id"] == "chat-new"
                    assert failed.structured_content["data"]["send_status"] == "unknown"
                    assert "private error" not in json.dumps(failed.structured_content)


@pytest.mark.asyncio
async def test_sdk_prompted_chat_accepts_an_unattended_grant(tmp_path, monkeypatch) -> None:
    """Unattended runs have the same tool access; the child's provenance is the control plane's."""
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service, plane = _service(tmp_path)
    calls = []

    def create(*args, **kwargs):
        calls.append(kwargs)
        return {"ok": True, "data": {}}

    plane.chat_create = create
    token, _ = service.registry.issue(chat_id="chat", project_id="project-1", workspace="personal", provider="opencode")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234)), headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    assert service.registry.begin_execution(token, unattended=True)
                    result = await session.call_tool("chat", {"action": "create", "prompt": "go"})
                    assert result.structured_content["ok"] is True
                    assert [call["prompt"] for call in calls] == ["go"]


@pytest.mark.asyncio
async def test_sdk_attended_project_create_is_a_managed_write(tmp_path, monkeypatch) -> None:
    """An attended chat can create a project; idle, plan-mode and other project actions stay refused."""
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    service = _task_service(tmp_path)
    created: list[dict[str, object]] = []

    def create_project(name, workspace, context, *, scaffold, repo_path):
        created.append({"name": name, "workspace": workspace, "context": context})
        return SimpleNamespace(to_dict=lambda: {"project_id": "project-new", "name": name, "workspace": workspace})

    service.control_plane.pcm.create_project = create_project
    token, _ = service.registry.issue(chat_id="chat-1", project_id="project-1", workspace="personal", provider="claude")
    app = create_app(SimpleNamespace(pwa_auth_token="secret"), mcp_service=service)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234)), headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    await session.list_tools()
                    request = {"action": "create", "name": "Kitchen renovation", "context": "Quotes and schedule"}
                    idle = await session.call_tool("project", request)
                    assert idle.structured_content["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    made = await session.call_tool("project", request)
                    assert made.structured_content["ok"] is True
                    assert created == [{"name": "Kitchen renovation", "workspace": "personal", "context": "Quotes and schedule"}]
                    linked = await session.call_tool("project", {**request, "repo_path": "/tmp/elsewhere"})
                    assert linked.structured_content["error"]["code"] == "managed_write_forbidden"
                    with pytest.raises(MCPError) as refused:
                        await session.call_tool("project", {"action": "restore", "stem": "old"})
                    assert refused.value.error.code == types.INVALID_PARAMS
                    service.control_plane.pcm.chat.mode = "plan"
                    plan = await session.call_tool("project", request)
                    assert plan.structured_content["error"]["code"] == "plan_mode_read_only"
                    assert len(created) == 1
