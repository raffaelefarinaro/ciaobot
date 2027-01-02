"""Scoped provider settings handoffs never infer authentication."""
from types import SimpleNamespace
import asyncio
import socket
import threading
import time

import httpx2
import pytest
import uvicorn
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from ciao.control_plane import AgentPrincipal
from ciao.chat_actions import ChatActionError
from ciao.mcp_server import AgentSessionRegistry
from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import ChatActionConflictError
from ciao.web.routes_chat_actions import chat_action_continue, chat_action_start
from tests.test_chat_actions_runtime import make_manager
from tests.test_agent_surface import _offer_chat, _offer_service
from ciao.web.app import create_app


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["before", "after", "unattended", "attended"])
@pytest.mark.parametrize("destination", ["cli_mcp", "claude_hosted_connectors"])
async def test_mcp_provider_settings_requires_active_execution(tmp_path, monkeypatch, phase, destination):
    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token, _ = service.registry.issue(chat_id=chat.chat_id, project_id=project.project_id,
                                      workspace="personal", provider="claude")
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
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    assert "request_action" in {tool.name for tool in (await session.list_tools()).tools}
                    if phase != "before":
                        assert service.registry.begin_execution(
                            token, unattended=phase == "unattended"
                        )
                    if phase == "after":
                        service.registry.end_execution(token)
                    result = (await session.call_tool("request_action", {"action": "provider_settings", "destination": destination})).structured_content
    if phase in {"attended", "unattended"}:
        assert result["ok"] is True
        assert result["data"]["status"] == "pending"
        assert len(manager.chat_action_payloads(chat.chat_id)) == 1
    else:
        assert result["ok"] is False and result["error"]["code"] == "execution_unverified"
        assert manager.chat_action_payloads(chat.chat_id) == []


def pending(tmp_path, destination="cli_mcp", provider="claude"):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.provider = provider
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", provider)
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    receipt = manager.actions_runtime.request_provider_settings(principal, destination)
    stream.finish()
    return manager, chat, receipt


def route_client(manager, peer="127.0.0.1", signed=True):
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(
        routes=[
            Route("/api/chats/{chat_id}/actions/{action_id}/start", chat_action_start, methods=["POST"]),
            Route("/api/chats/{chat_id}/actions/{action_id}/continue", chat_action_continue, methods=["POST"]),
        ],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.serializer = serializer
    app.state.config = manager._config
    app.state.project_chat_manager = manager
    client = TestClient(app, base_url="http://localhost:8443", client=(peer, 50000))
    if signed:
        client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
    return client


def pending_with_real_grant(tmp_path, destination):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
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
    receipt = manager.actions_runtime.request_provider_settings(principal, destination)
    return manager, chat, receipt, registry, token, principal, stream


@pytest.mark.parametrize("destination", ["cli_mcp", "claude_hosted_connectors"])
def test_retired_successful_grant_keeps_provider_card_for_browser(tmp_path, monkeypatch, destination):
    manager, chat, receipt, registry, token, principal, stream = pending_with_real_grant(tmp_path, destination)
    # ACP calls this callback before revoking the short-lived managed bearer.
    manager.actions_runtime.finish_input_turn(chat.chat_id, principal.token_id, success=True)
    assert registry.revoke(token)
    assert registry.principal_for_token(token) is None
    stream.finish()
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    client = route_client(manager)
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}"
    headers = {"Origin": "http://localhost:8443"}
    if destination == "cli_mcp":
        opened = client.post(url + "/start", headers=headers, json={"step": "authorize_launch"})
        assert opened.status_code == 200 and opened.json()["action"]["state"] == "open"
    check = client.post(url + "/continue", headers=headers, json={})
    assert check.status_code == 200 and check.json()["delivery"] == "started"
    assert client.post(url + "/continue", headers=headers, json={}).status_code == 409
    assert len(sent) == 1 and "do not assume sign-in succeeded" in sent[0].lower()


@pytest.mark.parametrize("cause", ["failed_turn", "explicit_revocation", "revoked_before_completion"])
def test_failed_or_explicitly_revoked_grant_invalidates_provider_card(tmp_path, monkeypatch, cause):
    manager, chat, receipt, registry, token, principal, stream = pending_with_real_grant(tmp_path, "cli_mcp")
    if cause == "failed_turn":
        manager.actions_runtime.finish_input_turn(chat.chat_id, principal.token_id, success=False)
        assert registry.revoke(token)
    elif cause == "explicit_revocation":
        manager.actions_runtime.finish_input_turn(chat.chat_id, principal.token_id, success=True)
        assert registry.revoke(token)
        manager._revoke_mcp_chat(chat.chat_id)
    else:
        assert registry.revoke(token)
        manager.actions_runtime.finish_input_turn(chat.chat_id, principal.token_id, success=True)
    stream.finish()
    monkeypatch.setattr(manager, "start_stream", lambda *a, **kw: pytest.fail("revoked action woke chat"))
    client = route_client(manager)
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}"
    headers = {"Origin": "http://localhost:8443"}
    assert client.post(url + "/start", headers=headers, json={"step": "authorize_launch"}).status_code == 409
    assert client.post(url + "/continue", headers=headers, json={}).status_code == 409


@pytest.mark.parametrize("peer,headers,signed,status", [
    ("127.0.0.1", {"Origin": "http://localhost:8443"}, True, 200),
    ("192.0.2.10", {"Origin": "http://localhost:8443"}, True, 403),
    ("127.0.0.1", {"Origin": "http://localhost:8443", "X-Forwarded-Host": "localhost:8443"}, True, 403),
    ("127.0.0.1", {"Origin": "http://localhost:8444"}, True, 403),
    ("127.0.0.1", {"Origin": "http://localhost:8443"}, False, 401),
    ("127.0.0.1", {"Origin": "http://localhost:8443", "Authorization": "Bearer agent"}, False, 401),
])
def test_start_requires_signed_host_browser(tmp_path, monkeypatch, peer, headers, signed, status):
    manager, chat, receipt = pending(tmp_path)
    monkeypatch.setattr("ciao.host_terminal.launch", lambda *a, **kw: pytest.fail("route launched terminal"))
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}/start"
    response = route_client(manager, peer, signed).post(url, headers=headers, json={"step": "authorize_launch"})
    assert response.status_code == status
    assert manager.get_action(chat.chat_id, receipt["action_id"]).state == "open"


def test_start_rejects_stale_and_hosted(tmp_path):
    manager, chat, receipt = pending(tmp_path, "claude_hosted_connectors")
    client = route_client(manager)
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}/start"
    assert client.post(url, headers={"Origin": "http://localhost:8443"}, json={"step": "authorize_launch"}).status_code == 400
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="changed"))
    assert client.post(url, headers={"Origin": "http://localhost:8443"}, json={"step": "authorize_launch"}).status_code == 409


def test_start_over_tcp_rejects_proxy_and_requires_session(tmp_path):
    manager, chat, receipt = pending(tmp_path)
    app = route_client(manager).app
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 5
        while not server.started and time.monotonic() < deadline:
            time.sleep(.01)
        assert server.started
        base = f"http://127.0.0.1:{port}"
        url = f"{base}/api/chats/{chat.chat_id}/actions/{receipt['action_id']}/start"
        cookie = app.state.serializer.dumps({"user": "owner"})
        headers = {"Origin": base}
        body = {"step": "authorize_launch"}
        with httpx2.Client(trust_env=False, timeout=5) as client:
            assert client.post(url, headers=headers, json=body).status_code == 401
            client.cookies.set(SESSION_COOKIE, cookie)
            assert client.post(url, headers=headers, json=body).status_code == 200
            assert client.post(url, headers={**headers, "X-Forwarded-Host": f"127.0.0.1:{port}"}, json=body).status_code == 403
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        sock.close()
    assert not thread.is_alive()


@pytest.mark.asyncio
@pytest.mark.parametrize("first", ["check", "dismiss"])
async def test_check_and_dismiss_have_one_winner(tmp_path, monkeypatch, first):
    manager, chat, receipt = pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    check = lambda: manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    dismiss = lambda: manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])
    results = await asyncio.gather(*(f() for f in ([check, dismiss] if first == "check" else [dismiss, check])), return_exceptions=True)
    assert len(sent) == (1 if first == "check" else 0)
    if first == "dismiss":
        assert any(isinstance(result, ChatActionConflictError) for result in results)
    with pytest.raises(ChatActionConflictError):
        await check()
    assert all("verify" in prompt.lower() and "do not assume" in prompt.lower() for prompt in sent)


@pytest.mark.asyncio
async def test_concurrent_checks_wake_once(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    results = await asyncio.gather(
        *(manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"]) for _ in range(2)),
        return_exceptions=True,
    )
    assert len(sent) == 1
    assert sum(isinstance(result, ChatActionConflictError) for result in results) == 1


@pytest.mark.asyncio
async def test_check_definite_start_failure_remains_retryable(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    def refuse(*args, **kwargs):
        raise RuntimeError("before admission")
    monkeypatch.setattr(manager, "start_stream", refuse)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is not None
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kwargs: sent.append(prompt))
    _, delivery = await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert delivery == "started"
    assert len(sent) == 1


@pytest.mark.asyncio
async def test_check_ambiguous_admission_is_not_retryable(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    def ambiguous(cid, prompt, **kwargs):
        chat.user_turn_count = 2
        chat.user_turn_ids["1"] = "new"
        stream = ChatStream(prompt_text=prompt)
        stream.admitted_turn = chat.turn_reference(1)
        manager._broker.register(cid, stream)
        raise RuntimeError("after possible admission")
    monkeypatch.setattr(manager, "start_stream", ambiguous)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is None
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])


@pytest.mark.asyncio
async def test_check_does_not_defer_or_queue_when_busy(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda *args, **kw: sent.append(args))
    chat.retry_status = "pending"
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is not None
    assert not sent


@pytest.mark.asyncio
async def test_check_owned_driver_after_exception_is_admitted_once(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    tasks = []
    async def driver():
        await asyncio.Event().wait()
    def admitted(cid, prompt, **kwargs):
        chat.user_turn_count = 2
        chat.user_turn_ids["1"] = "new"
        stream = ChatStream(prompt_text=prompt)
        stream.admitted_turn = chat.turn_reference(1)
        manager._broker.register(cid, stream)
        task = asyncio.create_task(driver())
        tasks.append(task)
        manager._streaming._drive_tasks[cid] = (stream, task)
        raise RuntimeError("after admitted driver")
    monkeypatch.setattr(manager, "start_stream", admitted)
    try:
        _, delivery = await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
        assert delivery == "started"
        with pytest.raises(ChatActionConflictError):
            await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_check_busy_stream_stays_pending(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    stream = manager.actions_runtime._input_scopes[receipt["action_id"]].stream
    monkeypatch.setattr(manager._broker, "get", lambda cid: stream)
    monkeypatch.setattr(manager, "start_stream", lambda *args, **kwargs: pytest.fail("must not start"))
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is not None


@pytest.mark.asyncio
async def test_check_claim_survives_turn_invalidation_until_admitted(tmp_path, monkeypatch):
    manager, chat, receipt = pending(tmp_path)
    calls = []
    def admitted(cid, prompt, **kwargs):
        assert receipt["action_id"] in manager.actions_runtime._input_claims
        manager.actions_runtime.invalidate_input(cid)
        assert manager.get_action(cid, receipt["action_id"]) is not None
        calls.append(prompt)
    monkeypatch.setattr(manager, "start_stream", admitted)
    await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert len(calls) == 1
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is None


@pytest.mark.parametrize("provider", ["claude", "codex", "opencode", "agy"])
def test_repo_link_does_not_replace_registered_workspace(tmp_path, provider):
    manager, chat, receipt = pending(tmp_path, provider=provider)
    project = manager.get_project(chat.project_id)
    project.repo_path = str(tmp_path / "unrelated-repo")
    payload = manager.chat_action_payloads(chat.chat_id)[0]
    assert payload["id"] == receipt["action_id"]
    assert payload["params"] == {"destination": "cli_mcp", "provider": provider, "workspace": "work"}


def test_agy_handoff_authorizes_cli_only(tmp_path):
    manager, chat, receipt = pending(tmp_path, provider="agy")
    url = f"/api/chats/{chat.chat_id}/actions/{receipt['action_id']}/start"
    response = route_client(manager).post(
        url, headers={"Origin": "http://localhost:8443"}, json={"step": "authorize_launch"},
    )
    assert response.status_code == 200
    assert response.json()["action"]["params"]["provider"] == "agy"
    with pytest.raises(ChatActionError):
        pending(tmp_path / "hosted", destination="claude_hosted_connectors", provider="agy")


@pytest.mark.asyncio
async def test_hosted_handoff_is_scoped_and_consumed_once(tmp_path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    receipt = manager.actions_runtime.request_provider_settings(principal, "claude_hosted_connectors")
    action = manager.chat_action_payloads(chat.chat_id)[0]
    assert action["params"] == {"destination": "claude_hosted_connectors", "provider": "claude", "workspace": "work"}
    assert action["id"] == receipt["action_id"]
    stream.finish()
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert len(sent) == 1
    assert "verify" in sent[0].lower()
    assert "signed in" not in sent[0].lower()


@pytest.mark.asyncio
async def test_invalid_destination_and_cancel_do_not_wake(tmp_path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    with pytest.raises(ChatActionError):
        manager.actions_runtime.request_provider_settings(principal, "https://example.org")
    receipt = manager.actions_runtime.request_provider_settings(principal, "cli_mcp")
    sent = []
    monkeypatch.setattr(manager, "_deliver_wake", lambda *args, **kw: sent.append(args))
    await manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    assert not sent
