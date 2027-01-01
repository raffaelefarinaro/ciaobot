"""A native continuation gets its own scoped grant; managed follow-ups get a fresh one."""

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from ciao.control_plane import CiaoControlPlane
from ciao.providers.acp.agents import OPENCODE, OpencodeAcpProvider
from ciao.providers.acp.session import AcpSession
from ciao.web.app import create_app
from tests.acp_helpers import write_scenario
from tests.test_acp_agents import _CHILD, _child_status
from tests.test_acp_provider import _text_turn, _until
from tests.test_chat_teardown_refusal import _chat, _make_manager


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["self", "other"])
async def test_native_late_reply_can_archive_with_its_grant(tmp_path, monkeypatch, target) -> None:
    pcm = _make_manager(tmp_path)
    pcm._config.persist_workspace_registry()
    project = pcm.create_project("late-archive", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Archive late", provider="opencode")
    chat.model = ""
    cid = chat.chat_id
    other = pcm.create_chat(project.project_id, title="Other chat", provider="claude") if target == "other" else None
    if other is not None:
        from ciao.models import AgentRequest, ChatContext

        pcm._transcripts.record_turn(
            AgentRequest(prompt="Brief", model="sonnet", mode="auto", resume_session=None, images=[]),
            ctx=ChatContext.for_web(other.chat_id), response_text="Finished",
            effective_model="sonnet", session_id="session", usage={}, quota={},
            input_kind="text", provider=other.provider,
        )
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    service = pcm._mcp_service
    service.bind(plane)

    spec, _ = write_scenario(
        tmp_path, provider_id="opencode", sessions=["ses_root"],
        initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        spec_extension_notifications=OPENCODE.extension_notifications,
        spec_continues_after_shell=True, spec_quiet_period_s=0.2,
        prompts=[_text_turn("Checking CI")],
    )
    monkeypatch.setattr(OpencodeAcpProvider, "spec", spec)
    monkeypatch.setattr(OpencodeAcpProvider, "delete_session", AsyncMock(return_value=True))
    monkeypatch.setattr(pcm, "run_archive_postprocess", AsyncMock())
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(pcm._config, mcp_service=service)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1234))
    credentials: list[str] = []
    sessions: list[AcpSession] = []
    gate = asyncio.Event()
    original_open = AcpSession.open.__func__
    original_prompt = AcpSession.prompt

    async def rpc(method, params):
        return await http.post(service.mcp_url, headers={
            "Authorization": f"Bearer {credentials[-1]}", "Accept": "application/json, text/event-stream",
        }, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})

    async def discover(cls, *args, **kwargs):
        session = await original_open(cls, *args, **kwargs)
        credentials.append(kwargs["managed_mcp"].bearer)
        (await rpc("tools/list", {})).raise_for_status()
        return session

    async def gated_prompt(session, *args, **kwargs):
        async for event in original_prompt(session, *args, **kwargs):
            yield event
            if not gate.is_set():
                sessions.append(session)
                await gate.wait()

    monkeypatch.setattr(AcpSession, "open", classmethod(discover))
    monkeypatch.setattr(AcpSession, "prompt", gated_prompt)

    async def call(verb, **args):
        response = await rpc("tools/call", {"name": "chat", "arguments": {"action": verb, **args}})
        response.raise_for_status()
        return response.json()["result"]["structuredContent"]

    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=transport) as http:
        first = pcm.start_stream(cid, "Check CI and archive this chat if green")
        provider = pcm._get_provider(cid)
        try:
            await _until(lambda: sessions or first.done)
            assert sessions, chat.last_response
            native = sessions[0]
            native.on_ext(_CHILD, _child_status("ses_child", "created"), provider.provider.ext_update)
            gate.set()
            await _until(lambda: first.done and pcm._broker.get(cid) is None)
            native.on_ext(_CHILD, _child_status("ses_child", "completed"), provider.provider.ext_update)
            native.on_update({"sessionId": "ses_root", **_text_turn("CI passed")["steps"][0]})
            await _until(lambda: pcm._broker.get(cid) is not None and pcm._broker.get(cid).background)
            late = pcm._broker.get(cid)
            assert late.managed_mcp is not None
            if other is not None:
                receipt = await call("archive", chat_id=other.chat_id)
                assert receipt["ok"], receipt
                assert not receipt["data"].get("deferred", False)
                assert other.archived and not chat.archived
            else:
                receipt = await call("archive")
                assert receipt["ok"], receipt
                assert receipt["data"]["deferred"] is True
            if native.late_turn_open:
                native._close_late()
            if other is not None:
                await _until(lambda: pcm._broker.get(cid) is None)
                closed = await rpc("tools/call", {"name": "chat", "arguments": {"action": "update", "title": "Closed"}})
                assert closed.status_code == 409
                assert pcm.get_chat(cid).title != "Closed"
                assert provider.late_managed_attachment is None
                assert service.registry.resolve(credentials[-1]) == ""
            else:
                await _until(lambda: chat.archived)
                transcript = (tmp_path / chat.archive_path).read_text()
                assert "CI passed" in transcript
            assert not late.managed_mcp.registry.execution_active(late.managed_mcp.bearer)
        finally:
            gate.set()
            await provider.disconnect()
            await pcm.stop_provider_reaper()


@pytest.mark.asyncio
async def test_stop_before_drain_stream_revokes_late_grant(tmp_path, monkeypatch) -> None:
    pcm = _make_manager(tmp_path)
    pcm._config.persist_workspace_registry()
    project = pcm.create_project("late-stop", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Stop late", provider="opencode")
    chat.model = ""
    cid = chat.chat_id
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    service = pcm._mcp_service
    service.bind(plane)

    spec, _ = write_scenario(
        tmp_path, provider_id="opencode", sessions=["ses_root"],
        initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        spec_extension_notifications=OPENCODE.extension_notifications,
        spec_continues_after_shell=True, spec_quiet_period_s=30,
        prompts=[_text_turn("Checking CI")],
    )
    monkeypatch.setattr(OpencodeAcpProvider, "spec", spec)
    monkeypatch.setattr(OpencodeAcpProvider, "delete_session", AsyncMock(return_value=True))
    monkeypatch.setattr(pcm, "run_archive_postprocess", AsyncMock())
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    monkeypatch.setattr(pcm, "_start_between_turns_drain", lambda *_: None)
    app = create_app(pcm._config, mcp_service=service)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1234))
    credentials: list[str] = []
    original_open = AcpSession.open.__func__

    async def rpc(method, params):
        return await http.post(service.mcp_url, headers={
            "Authorization": f"Bearer {credentials[-1]}", "Accept": "application/json, text/event-stream",
        }, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})

    async def discover(cls, *args, **kwargs):
        session = await original_open(cls, *args, **kwargs)
        credentials.append(kwargs["managed_mcp"].bearer)
        (await rpc("tools/list", {})).raise_for_status()
        return session

    monkeypatch.setattr(AcpSession, "open", classmethod(discover))

    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=transport) as http:
        first = pcm.start_stream(cid, "Check CI")
        provider = pcm._get_provider(cid)
        try:
            await _until(lambda: first.done and pcm._broker.get(cid) is None)
            native = provider.provider._session
            native.on_update({"sessionId": "ses_root", **_text_turn("CI passed")["steps"][0]})
            await _until(lambda: provider.late_managed_attachment is not None)
            late_attachment = provider.late_managed_attachment
            assert late_attachment is not None and provider.late_turn_open
            assert pcm._broker.get(cid) is None
            assert service.registry.execution_active(late_attachment.bearer)
            assert await asyncio.wait_for(pcm.stop_chat(cid), timeout=5) is True
            await _until(lambda: not provider.late_turn_open)
            assert not service.registry.execution_active(late_attachment.bearer)
            assert provider.late_managed_attachment is None
            assert service.registry.resolve(credentials[-1]) == ""
        finally:
            await provider.disconnect()
            await pcm.stop_provider_reaper()


@pytest.mark.parametrize("action", ["archive", "follow_up"])
@pytest.mark.parametrize("path", ["reuse", "late_call", "host"])
async def test_fresh_managed_turn_after_completion(tmp_path, monkeypatch, path, action):
    pcm = _make_manager(tmp_path)
    pcm._config.persist_workspace_registry()
    _, chat = _chat(pcm)
    chat.provider = "opencode"
    chat.model = ""
    cid = chat.chat_id
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    service = pcm._mcp_service
    service.bind(plane)

    spec, _ = write_scenario(
        tmp_path, provider_id="opencode", sessions=["ses_root"],
        initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        spec_extension_notifications=OPENCODE.extension_notifications,
        spec_continues_after_shell=True, spec_quiet_period_s=0.1,
        prompts=[_text_turn("Checking CI"), _text_turn("Verified green")],
    )
    monkeypatch.setattr(OpencodeAcpProvider, "spec", spec)
    monkeypatch.setattr(OpencodeAcpProvider, "delete_session", AsyncMock(return_value=True))
    monkeypatch.setattr(pcm, "run_archive_postprocess", AsyncMock())
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(pcm._config, mcp_service=service)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1234))
    credentials = []
    original_open = AcpSession.open.__func__
    original_prompt = AcpSession.prompt
    gates = [asyncio.Event(), asyncio.Event()]
    sessions = []

    async def rpc(method, params):
        return await http.post(service.mcp_url, headers={
            "Authorization": f"Bearer {credentials[-1]}", "Accept": "application/json, text/event-stream",
        }, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})

    async def discover(cls, *args, **kwargs):
        session = await original_open(cls, *args, **kwargs)
        credentials.append(kwargs["managed_mcp"].bearer)
        (await rpc("tools/list", {})).raise_for_status()
        return session

    async def gated_prompt(session, *args, **kwargs):
        gate = gates[len(sessions)]
        async for event in original_prompt(session, *args, **kwargs):
            yield event
            if not gate.is_set():
                sessions.append(session)
                await gate.wait()

    monkeypatch.setattr(AcpSession, "open", classmethod(discover))
    monkeypatch.setattr(AcpSession, "prompt", gated_prompt)

    async def call(verb, **args):
        response = await rpc("tools/call", {"name": "chat", "arguments": {"action": verb, **args}})
        response.raise_for_status()
        return response.json()["result"]["structuredContent"]

    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=transport) as http:
        task = "archive this chat" if action == "archive" else "create seven chats"
        first = pcm.start_stream(cid, f"Check CI and {task} if green")
        provider = pcm._get_provider(cid)
        try:
            await _until(lambda: sessions or first.done)
            assert sessions, chat.last_response
            assert provider.current_session_id == chat.session_id == "ses_root"
            native = sessions[0]
            assert (await call("follow_up"))["error"]["code"] == "no_background_work"
            native.on_ext(_CHILD, _child_status("ses_child", "created"), provider.provider.ext_update)
            assert provider.background_work_outstanding
            invalid = await rpc("tools/call", {"name": "chat", "arguments": {
                "action": "follow_up", "prompt": "Replace the user's request",
            }})
            assert invalid.json()["error"]["code"] == -32602
            options = {"after_background": True} if action == "archive" else {}
            request = await call(action, **options)
            assert request["ok"], request
            check = plane._deferred_actions[request["data"]["action_id"]]
            assert check["action"] == ("chat_archive_check" if action == "archive" else "chat_follow_up")
            assert (await call("follow_up"))["error"]["code"] == "follow_up_already_set"
            assert (await call("archive", after_background=True))["error"]["code"] == "follow_up_already_set"
            assert (await call("archive"))["error"]["code"] == "follow_up_already_set"
            gates[0].set()
            await _until(lambda: first.done and pcm._broker.get(cid) is None)
            assert await service.registry.verify_token(first.managed_mcp.bearer) is None
            if path == "host":
                monkeypatch.setattr("ciao.web.project_chats.SHELL_FINISHED_WINDOW_S", 0)
            native.on_ext(_CHILD, _child_status("ses_child", "completed"), provider.provider.ext_update)
            if path != "host":
                await _until(lambda: cid in pcm._shell_finished_pending)
                if path == "late_call":
                    # Keep this simulated reply open through its MCP call even
                    # when the test runner takes longer than the quiet period.
                    # Let _arm_quiet cancel the prior child-completion timer.
                    monkeypatch.setattr(native, "_quiet_wait", asyncio.Event().wait)
                native.on_update({"sessionId": "ses_root", **_text_turn("CI passed")["steps"][0]})
                await _until(lambda: pcm._broker.get(cid) is not None)
                assert pcm._broker.get(cid).background
            if path == "late_call":
                updated = await call("update", title="Late reply")
                assert updated["ok"], updated
                native._close_late()
            await _until(lambda: check["completed_at"])
            assert check["status"] == "completed", check
            await _until(lambda: len(sessions) == 2 or pcm._broker.get(cid) is None)
            wake = pcm._broker.get(cid)
            assert wake is not None, chat.last_response
            assert wake.foreground_origin == "background_run" and not wake.background
            if action == "archive":
                assert wake.prompt_text.count("archive conditions") == 1
            else:
                assert "archive" not in wake.prompt_text
                assert wake.prompt_text.count("original user request") == 1
                assert "no new approval" in wake.prompt_text
            if path == "host":
                assert "background run finished" in wake.prompt_text
            assert len(credentials) == 1
            assert provider.current_session_id == chat.session_id == "ses_root"
            assert wake.managed_mcp.generation != first.managed_mcp.generation
            assert chat.user_turn_count == 2 and chat.user_turn_origin["1"] == "background_run"
            if action == "follow_up":
                # A new tracked child must not let the wake schedule another wake.
                native.on_ext(_CHILD, _child_status("ses_next", "created"), provider.provider.ext_update)
                assert provider.background_work_outstanding
            assert (await call("archive", after_background=True))["error"]["code"] == "automated_turn"
            assert (await call("follow_up"))["error"]["code"] == "automated_turn"
            if action == "follow_up":
                created = set()
                for i in range(7):
                    result = await call("create", title=f"Review {i}")
                    assert result["ok"], result
                    child = pcm.get_chat(result["data"]["chat_id"])
                    assert child.project_id == chat.project_id and child.title == f"Review {i}"
                    created.add(child.chat_id)
                assert len(created) == 7
                gates[1].set()
                await _until(lambda: wake.done and pcm._broker.get(cid) is None)
                assert not chat.archived and len(sessions) == 2
                assert await service.registry.verify_token(wake.managed_mcp.bearer) is None
                return
            receipt = await call("archive")
            assert receipt["ok"], receipt
            action = plane._deferred_actions[receipt["data"]["action_id"]]
            gates[1].set()
            await _until(lambda: action["completed_at"])
            assert action["status"] == "completed", action
            assert chat.archived and len(sessions) == 2
            assert await service.registry.verify_token(wake.managed_mcp.bearer) is None
            transcript = (tmp_path / chat.archive_path).read_text()
            assert "Verified green" in transcript
            if path != "host":
                assert "CI passed" in transcript
        finally:
            for gate in gates:
                gate.set()
            await provider.disconnect()
            await pcm.stop_provider_reaper()
