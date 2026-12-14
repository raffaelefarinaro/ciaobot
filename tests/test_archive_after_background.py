"""A native OpenCode continuation has no grant; the archive review must get its own."""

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


@pytest.mark.parametrize("path", ["reuse", "rediscover", "host"])
async def test_fresh_archive_review_after_completion(tmp_path, monkeypatch, path):
    late_call = path == "rediscover"
    pcm = _make_manager(tmp_path)
    pcm._config.persist_workspace_registry()
    _, chat = _chat(pcm)
    chat.provider = "opencode"
    chat.model = ""
    cid = chat.chat_id
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    service = pcm._mcp_service
    service.bind(plane)

    def scenario(*answers, new_session="ses_root"):
        return write_scenario(
            tmp_path, provider_id="opencode", sessions=[new_session],
            initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
            spec_extension_notifications=OPENCODE.extension_notifications,
            spec_continues_after_shell=True, spec_quiet_period_s=0.1,
            prompts=[_text_turn(answer) for answer in answers],
        )

    spec, _ = scenario("Checking CI", "Verified green")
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

    async def archive(**args):
        response = await rpc("tools/call", {"name": "chat", "arguments": {"action": "archive", **args}})
        response.raise_for_status()
        return response.json()["result"]["structuredContent"]

    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=transport) as http:
        first = pcm.start_stream(cid, "Check CI and archive this chat if green")
        provider = pcm._get_provider(cid)
        try:
            await _until(lambda: sessions or first.done)
            assert sessions, chat.last_response
            assert provider.current_session_id == chat.session_id == "ses_root"
            native = sessions[0]
            native.on_ext(_CHILD, _child_status("ses_child", "created"), provider.provider.ext_update)
            assert provider.background_work_outstanding
            request = await archive(after_background=True)
            assert request["ok"], request
            check = plane._deferred_actions[request["data"]["action_id"]]
            gates[0].set()
            await _until(lambda: first.done and pcm._broker.get(cid) is None)
            assert await service.registry.verify_token(first.managed_mcp.bearer) is None
            if path == "host":
                monkeypatch.setattr("ciao.web.project_chats.SHELL_FINISHED_WINDOW_S", 0)
            native.on_ext(_CHILD, _child_status("ses_child", "completed"), provider.provider.ext_update)
            if path != "host":
                await _until(lambda: cid in pcm._shell_finished_pending)
                native.on_update({"sessionId": "ses_root", **_text_turn("CI passed")["steps"][0]})
                await _until(lambda: pcm._broker.get(cid) is not None)
                assert pcm._broker.get(cid).background
            if late_call:
                # A rejected process credential forces a respawn. Its script starts at prompt zero.
                scenario("Verified green", new_session="unexpected_new_session")
                late = await rpc("tools/call", {"name": "chat", "arguments": {"action": "archive"}})
                assert late.status_code == 403
                assert "www-authenticate" not in late.headers
            await _until(lambda: check["completed_at"])
            assert check["status"] == "completed", check
            await _until(lambda: len(sessions) == 2 or pcm._broker.get(cid) is None)
            wake = pcm._broker.get(cid)
            assert wake is not None, chat.last_response
            assert wake.foreground_origin == "background_run" and not wake.background
            assert wake.prompt_text.count("archive conditions") == 1
            if path == "host":
                assert "background run finished" in wake.prompt_text
            assert len(credentials) == (2 if late_call else 1)
            assert provider.current_session_id == chat.session_id == "ses_root"
            assert wake.managed_mcp.generation != first.managed_mcp.generation
            assert chat.user_turn_count == 2 and chat.user_turn_origin["1"] == "background_run"
            assert (await archive(after_background=True))["error"]["code"] == "chat_busy"
            receipt = await archive()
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
