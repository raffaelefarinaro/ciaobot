"""Request-input lifecycle at the manager/runtime boundary."""

from pathlib import Path
import asyncio
from types import SimpleNamespace

import httpx2
import pytest
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from ciao.control_plane import AgentPrincipal
from ciao.chat_actions import ChatActionError
from ciao.web.app import create_app
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import ChatActionConflictError
from tests.test_chat_actions_runtime import make_manager
from tests.test_agent_surface import _offer_service, _offer_chat


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["", "schedule", "webhook", "loop"])
async def test_request_answer_is_scoped_and_delivered_only_once(tmp_path: Path, monkeypatch, origin):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    if origin:
        chat.user_turn_origin["0"] = origin
        chat.user_turn_unattended["0"] = True
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    provider = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    manager._providers[chat.chat_id] = provider
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    request = manager.actions_runtime.request_input(principal, "Choose", [
        {"id": "a", "label": "Name", "kind": "text", "required": True}
    ])
    action = manager.chat_action_payloads(chat.chat_id)[0]
    assert action["input"]["question"] == "Choose"
    assert action["revision"] == request["revision"]
    assert action["params"] == {}
    stream.finish()
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kw: sent.append(prompt))
    receipt = await manager.actions_runtime.answer_input(
        chat.chat_id, request["action_id"], request["revision"], {"a": "private answer"}
    )
    assert receipt == {"status": "submitted", **request}
    assert len(sent) == 1 and "private answer" in sent[0]
    assert "private answer" not in str(manager.chat_action_payloads(chat.chat_id))
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, request["action_id"], request["revision"], {"a": "again"})


@pytest.mark.asyncio
async def test_busy_dismiss_and_replaced_provider_do_not_deliver(tmp_path: Path, monkeypatch):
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
    fields = [{"id": "a", "label": "Name", "kind": "text", "required": True}]
    receipt = manager.actions_runtime.request_input(principal, "Choose", fields)
    assert manager.actions_runtime.request_input(principal, "Choose", fields) == receipt
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is not None
    with pytest.raises(ChatActionError):
        await manager.actions_runtime.continue_action(chat.chat_id, receipt["action_id"])
    await manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    second = manager.actions_runtime.request_input(principal, "Choose", fields)
    stream.finish()
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, second["action_id"], second["revision"], {"a": "x"})


@pytest.mark.asyncio
async def test_followup_can_request_input_with_its_current_grant(tmp_path: Path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "one"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    fields = [{"id": "a", "label": "Name", "kind": "text", "required": True}]
    receipt = manager.actions_runtime.request_input(principal, "First", fields)
    stream.finish()

    def start(cid, prompt, **kwargs):
        chat.user_turn_count = 2
        chat.user_turn_ids["1"] = "two"
        chat.user_turn_origin["1"] = kwargs["origin"]
        followup = ChatStream(prompt_text=prompt)
        followup.admitted_turn = chat.turn_reference(1)
        manager._broker.register(cid, followup)
        return followup

    monkeypatch.setattr(manager, "start_stream", start)
    await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    followup_principal = AgentPrincipal("new-token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service.registry.principal_for_chat = lambda *_, **__: followup_principal
    with pytest.raises(ChatActionError):
        manager.actions_runtime.request_input(principal, "Second", fields)
    unrelated = AgentPrincipal("other-token", chat.chat_id, project.project_id, "work", "claude")
    with pytest.raises(ChatActionError):
        manager.actions_runtime.request_input(unrelated, "Second", fields)
    assert manager.actions_runtime.request_input(followup_principal, "Second", fields)["action_id"] != receipt["action_id"]


@pytest.mark.asyncio
async def test_successful_grant_close_preserves_answer_but_failure_does_not(tmp_path: Path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    manager.actions_runtime.finish_input_turn(chat.chat_id, "token", success=True)
    manager._mcp_service.registry.principal_for_chat = lambda *_, **__: None
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kwargs: sent.append(prompt))
    assert (await manager.actions_runtime.answer_input(
        chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "yes"}
    ))["status"] == "submitted"
    assert len(sent) == 1

    other, chat2, receipt2 = _pending(tmp_path / "other")
    other.actions_runtime.finish_input_turn(chat2.chat_id, "token", success=False)
    with pytest.raises(ChatActionConflictError):
        await other.actions_runtime.answer_input(chat2.chat_id, receipt2["action_id"], receipt2["revision"], {"a": "no"})


@pytest.mark.asyncio
async def test_control_plane_registration_requires_real_live_turn(tmp_path: Path, monkeypatch):
    from ciao.mcp_server import OPERATIONS_BY_NAME

    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token, principal = service.registry.issue(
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
    assert "request_input" in OPERATIONS_BY_NAME
    description = OPERATIONS_BY_NAME["request_input"].description
    assert all(word in description for word in ("single", "multi", "text", "choices", "required", "min", "max"))
    typed = {"id": "a", "label": "Name", "kind": "text", "required": True}
    args = {"question": "Choose", "fields": [
        {"id": "pick", "label": "Pick", "kind": "single", "required": True,
         "choices": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]},
        {**typed, "required": False},
    ]}
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(SimpleNamespace(pwa_auth_token="test"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    assert "request_input" in {tool.name for tool in (await session.list_tools()).tools}
                    denied = (await session.call_tool("request_input", args)).structured_content
                    assert denied["error"]["code"] == "execution_unverified"
                    assert service.registry.begin_execution(token, unattended=False)
                    # A lone text box repeats the composer, so the agent must ask in its reply.
                    lone = (await session.call_tool("request_input", {"question": "Which?", "fields": [typed]})).structured_content
                    assert lone["error"]["code"] == "question_needs_choices"
                    assert "in your reply" in lone["error"]["message"]
                    assert manager.chat_action_payloads(chat.chat_id) == []
                    several = (await session.call_tool("request_input", {
                        "question": "Trip details", "fields": [typed, {**typed, "id": "b", "label": "Date"}],
                    })).structured_content
                    assert several["ok"] is True
                    result = (await session.call_tool("request_input", args)).structured_content
    assert service.registry.principal_for_chat(chat.chat_id, "claude") == principal
    assert result["ok"] is True
    assert result["data"]["status"] == "pending"
    assert result["data"]["action_id"] == manager.chat_action_payloads(chat.chat_id)[0]["id"]


@pytest.mark.asyncio
async def test_registered_stream_without_driver_is_not_success(tmp_path: Path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    origin = ChatStream(prompt_text="question")
    origin.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, origin)
    receipt = manager.actions_runtime.request_input(principal, "Choose", [
        {"id": "a", "label": "Name", "kind": "text", "required": True}
    ])
    origin.finish()

    def failed_start(cid, prompt, **kwargs):
        chat.user_turn_count = 2
        chat.user_turn_ids["1"] = "two"
        stream = ChatStream(prompt_text=prompt)
        stream.admitted_turn = chat.turn_reference(1)
        manager._broker.register(cid, stream)
        raise RuntimeError("before driver")

    monkeypatch.setattr(manager, "start_stream", failed_start)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "private"})
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is None


def _pending(tmp_path):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id, title="Existing")
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_, **__: principal))
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    receipt = manager.actions_runtime.request_input(principal, "Choose", [
        {"id": "a", "label": "Name", "kind": "text", "required": True}
    ])
    stream.finish()
    return manager, chat, receipt


@pytest.mark.asyncio
async def test_pre_start_failure_keeps_request_editable(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    def refuse(*args, **kwargs):
        raise RuntimeError("pre-start")
    monkeypatch.setattr(manager, "start_stream", refuse)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    assert manager.get_action(chat.chat_id, receipt["action_id"]) is not None


@pytest.mark.asyncio
async def test_exception_after_owned_driver_is_consumed_once(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    tasks = []
    async def driver():
        await asyncio.Event().wait()
    def start_then_raise(cid, prompt, **kwargs):
        chat.user_turn_count = 2
        chat.user_turn_ids["1"] = "two"
        stream = ChatStream(prompt_text=prompt)
        stream.admitted_turn = chat.turn_reference(1)
        manager._broker.register(cid, stream)
        task = asyncio.create_task(driver())
        tasks.append(task)
        manager._streaming._drive_tasks[cid] = (stream, task)
        raise RuntimeError("after ownership")
    monkeypatch.setattr(manager, "start_stream", start_then_raise)
    try:
        result = await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
        assert result["status"] == "submitted"
        with pytest.raises(ChatActionConflictError):
            await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_two_tabs_submit_once_and_dismiss_cannot_replay(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda cid, prompt, **kwargs: sent.append(prompt))
    async def answer():
        return await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    results = await asyncio.gather(answer(), answer(), return_exceptions=True)
    assert sum(isinstance(result, dict) for result in results) == 1
    assert sum(isinstance(result, ChatActionConflictError) for result in results) == 1
    assert len(sent) == 1
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])


@pytest.mark.asyncio
async def test_dismiss_wins_before_answer(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    sent = []
    monkeypatch.setattr(manager, "start_stream", lambda *args, **kwargs: sent.append(args))
    await manager.actions_runtime.dismiss(chat.chat_id, receipt["action_id"])
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
    assert sent == []


@pytest.mark.asyncio
async def test_new_session_invalidates_pending_answer(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    monkeypatch.setattr(manager, "_revoke_mcp_chat", lambda *_: None)
    monkeypatch.setattr(manager, "_schedule_provider_cleanup", lambda *args: None)
    manager.new_session(chat.chat_id)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})


@pytest.mark.asyncio
async def test_archive_invalidates_pending_answer(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    monkeypatch.setattr(manager, "_revoke_mcp_chat", lambda *_: None)
    async def disconnect(*args):
        pass
    monkeypatch.setattr(manager, "_disconnect_provider", disconnect)
    monkeypatch.setattr(manager, "_reclaim_provider_sessions_async", disconnect)
    await manager.archive_chat(chat.chat_id)
    assert chat.archived
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})


@pytest.mark.asyncio
async def test_new_turn_invalidates_pending_answer(tmp_path, monkeypatch):
    manager, chat, receipt = _pending(tmp_path)
    monkeypatch.setattr(manager._streaming, "start_drive", lambda **kwargs: None)
    manager.start_stream(chat.chat_id, "new typed turn")
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})


@pytest.mark.asyncio
async def test_stop_invalidates_completed_question(tmp_path):
    manager, chat, receipt = _pending(tmp_path)
    manager.actions_runtime.finish_input_turn(chat.chat_id, "token", success=True)
    manager._mcp_service.registry.principal_for_chat = lambda *_, **__: None
    await manager.stop_chat(chat.chat_id)
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["session", "turn", "project"])
async def test_completed_question_still_requires_its_exact_origin(tmp_path, change):
    manager, chat, receipt = _pending(tmp_path)
    manager.actions_runtime.finish_input_turn(chat.chat_id, "token", success=True)
    manager._mcp_service.registry.principal_for_chat = lambda *_, **__: None
    if change == "session":
        manager._providers[chat.chat_id].provider.current_session_id = "different"
    elif change == "turn":
        chat.user_turn_ids["0"] = "different"
    else:
        chat.project_id = "different"
    with pytest.raises(ChatActionConflictError):
        await manager.actions_runtime.answer_input(chat.chat_id, receipt["action_id"], receipt["revision"], {"a": "x"})
