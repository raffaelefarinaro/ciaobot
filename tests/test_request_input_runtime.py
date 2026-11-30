"""Request-input lifecycle at the manager/runtime boundary."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.control_plane import AgentPrincipal
from ciao.chat_actions import ChatActionError
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import ChatActionConflictError
from tests.test_chat_actions_runtime import make_manager
from tests.test_agent_surface import _offer_service, _offer_chat, _offer_token, _client, _post


@pytest.mark.asyncio
async def test_request_answer_is_scoped_and_delivered_only_once(tmp_path: Path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_: principal))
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
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_: principal))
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
async def test_followup_is_only_authorized_for_the_input_operation(tmp_path: Path, monkeypatch):
    manager = make_manager(tmp_path)
    project = manager.create_project("P", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "one"
    principal = AgentPrincipal("token", chat.chat_id, project.project_id, "work", "claude")
    manager._mcp_service = SimpleNamespace(registry=SimpleNamespace(principal_for_chat=lambda *_: principal))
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
    assert manager.actions_runtime.is_input_answer_turn(principal)
    assert manager.actions_runtime.request_input(principal, "Second", fields)["action_id"] != receipt["action_id"]
    from ciao.control_plane import CiaoControlPlane
    assert not CiaoControlPlane._person_typed_turn(SimpleNamespace(pcm=manager, _ENGINE_HELPER_KINDS=frozenset({"memory_pass"}), _PERSON_TURN_ORIGINS=frozenset({"", "retry"})), principal)


def test_control_plane_registration_requires_real_live_turn(tmp_path: Path):
    from ciao.mcp_server import OPERATIONS_BY_NAME

    service, manager, _ = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    principal = service.registry.principal_for_token(token)
    manager._mcp_service = service
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "turn"
    manager._providers[chat.chat_id] = SimpleNamespace(provider=SimpleNamespace(current_session_id="session"))
    stream = ChatStream(prompt_text="question")
    stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, stream)
    assert "request_input" in OPERATIONS_BY_NAME
    with _client(service) as client:
        response = _post(client, token, "request_input", {"question": "Choose", "fields": [
            {"id": "a", "label": "Name", "kind": "text", "required": True}
        ]})
    result = response.json()
    assert result["ok"] is True
    assert result["data"]["status"] == "pending"
    assert result["data"]["action_id"] == manager.chat_action_payloads(chat.chat_id)[0]["id"]
