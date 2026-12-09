"""Unsent mail handoff stays scoped and never dispatches delivery."""
import asyncio
from types import SimpleNamespace

import pytest
import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from ciao.chat_actions import ChatActionError
from ciao.control_plane import AgentPrincipal, ControlPlaneError
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import ChatActionConflictError
from tests.test_chat_actions_runtime import make_manager
from tests.test_agent_surface import _offer_service, _offer_chat


DRAFT = {
    "from_account": "sender@example.test", "to": ["to@example.test"],
    "subject": "private subject", "body": "private body",
    "attachments": ["report.txt"],
}


def pending(tmp_path):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.provider = "claude"
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    receipt = manager.actions_runtime.propose_mail_draft(principal, DRAFT)
    stream.finish()
    return manager, chat, receipt


@pytest.mark.asyncio
async def test_continue_once_is_status_only_and_start_refused(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    action = manager.chat_action_payloads(chat.chat_id)[0]
    assert action["kind"] == "mail_draft_handoff"
    assert action["draft"] == {**DRAFT, "cc": [], "bcc": []}
    assert action["revision"] == receipt["revision"]
    with pytest.raises(ChatActionError):
        await manager.actions_runtime.start(chat.chat_id, receipt["action_id"], {}, is_loopback=True)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    results = await asyncio.gather(
        *(manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"]) for _ in range(2)),
        return_exceptions=True,
    )
    assert sent == ["The user continued without Ciaobot sending a message."]
    assert sum(isinstance(result, ChatActionConflictError) for result in results) == 1
    assert manager.chat_action_payloads(chat.chat_id) == []


@pytest.mark.asyncio
async def test_dismiss_and_stale_scope_never_wake(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    monkeypatch.setattr(manager, "start_stream", lambda *a, **k: pytest.fail("unexpected wake"))
    await manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    manager, chat, receipt = pending(tmp_path / "second")
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="changed"))
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])


@pytest.mark.asyncio
async def test_mcp_transport_proposes_only_metadata_and_refuses_invalid_shapes(tmp_path, monkeypatch):
    from ciao.web.app import create_app
    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token, _ = service.registry.issue(
        chat_id=chat.chat_id, project_id=project.project_id, workspace="personal",
        provider="claude",
    )
    manager._mcp_service = service
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(SimpleNamespace(pwa_auth_token="test"), mcp_service=service)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write, _):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                    assert "propose_mail_draft" in tools
                    denied = (await session.call_tool("propose_mail_draft", {"draft": DRAFT})).structuredContent
                    assert denied["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    result = (await session.call_tool("propose_mail_draft", {"draft": DRAFT})).structuredContent
                    assert result["ok"] is True
                    assert set(result["data"]) == {"status", "action_id", "revision"}
                    assert "private" not in str(result)
                    with pytest.raises(Exception) as exc:
                        await session.call_tool("propose_mail_draft", {"draft": {**DRAFT, "to": ["SECRET", 42]}})
                    assert "SECRET" not in str(exc.value)
                    with pytest.raises(Exception) as exc:
                        await session.call_tool("propose_mail_draft", {"draft": {**DRAFT, "send": "SECRET"}})
                    assert "SECRET" not in str(exc.value)
                    service.registry.end_execution(token)
                    denied = (await session.call_tool("propose_mail_draft", {"draft": DRAFT})).structuredContent
                    assert denied["error"]["code"] == "execution_unverified"
    assert manager.chat_action_payloads(chat.chat_id)[0]["id"] == result["data"]["action_id"]


def test_unattended_and_legacy_action_refuse_mail(tmp_path):
    from ciao.mcp_server import OPERATIONS_BY_NAME
    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    _, principal = service.registry.issue(
        chat_id=chat.chat_id, project_id=project.project_id, workspace="personal",
        provider="claude",
    )
    cp = service.control_plane
    with pytest.raises(ControlPlaneError) as exc:
        cp.chat_needs_action(principal, "mail_draft_handoff", {})
    assert exc.value.code == "invalid_action_kind"
    chat.user_turn_unattended["0"] = True
    with pytest.raises(ControlPlaneError):
        cp.propose_mail_draft(principal, DRAFT)
    assert "propose_mail_draft" in OPERATIONS_BY_NAME


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["completed", "failed", "stopped", "revoked_first"])
async def test_retired_grant_retains_only_successful_mail(tmp_path, monkeypatch, outcome):
    from ciao.mcp_server import AgentSessionRegistry
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.provider = "claude"
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id=chat.chat_id, project_id=project.project_id,
                                      workspace="work", provider="claude")
    manager._mcp_service = SimpleNamespace(registry=registry)
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    receipt = manager.actions_runtime.propose_mail_draft(principal, DRAFT)
    if outcome == "revoked_first":
        registry.revoke(token)
    manager.actions_runtime.finish_input_turn(chat.chat_id, principal.token_id, success=outcome in ("completed", "revoked_first"))
    registry.revoke(token)
    stream.finish()
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    if outcome == "completed":
        assert manager.chat_action_payloads(chat.chat_id)[0]["id"] == receipt["action_id"]
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
        assert sent == ["The user continued without Ciaobot sending a message."]
    else:
        assert manager.chat_action_payloads(chat.chat_id) == []
        with pytest.raises(ChatActionConflictError):
            await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
        assert sent == []


@pytest.mark.asyncio
async def test_unattended_execution_can_propose_an_unsent_mail_draft(tmp_path):
    from ciao.agent_surface import AgentDispatcher
    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    manager._mcp_service = service
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    chat.user_turn_origin["0"] = "schedule"
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="Offer draft")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    token, _ = service.registry.issue(chat_id=chat.chat_id, project_id=project.project_id,
                                      workspace="personal", provider="claude")
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=True)
    status, result = await AgentDispatcher(service).dispatch(token, "propose_mail_draft", {"draft": DRAFT})
    assert status == 200 and result["data"]["status"] == "pending"
    assert manager.chat_action_payloads(chat.chat_id)[0]["kind"] == "mail_draft_handoff"
