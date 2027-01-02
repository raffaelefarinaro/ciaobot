"""AcpProvider over the scripted ACP agent: turns, reuse, permissions, persisted sessions (#3137).

Every turn goes through ``ProviderService`` (the host path), not the class directly, except
where a test is about a classmethod or a provider seam the host reaches only by name.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import socket
import threading
from collections.abc import AsyncIterator
from contextlib import aclosing
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest
from acp.exceptions import RequestError

from ciao import provider_registry
from ciao.models import (
    COMPACT_COMMAND,
    AgentRequest,
    ImageAttachment,
    ManagedMcpAttachment,
    PermissionRequestEvent,
    ResultEvent,
    StreamEvent,
    SystemStatusEvent,
)
from ciao.provider_registry import ProviderDescriptor
from ciao.provider_service import ProviderService
from ciao.mcp_server import AgentSessionRegistry, CiaoMcpService
from ciao.providers.acp.provider import AcpProvider
from ciao.providers.acp.connection import AcpConnection, _StdioSender
from ciao.providers.acp.session import AcpSession, ManagedMcpError, SessionJournal, journal_file
from ciao.providers.acp.spec import AgentSpec, ModeChoice
from tests.acp_helpers import read_calls, write_scenario

# Target of the fake descriptor's ``acp_spec_path``; each test installs its own spec here.
FAKE_SPEC: AgentSpec | None = None

_TEXT = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}


class FakeAcpProvider(AcpProvider):
    """The smallest ACP subclass: ``spec`` is installed per test, and ``meta`` drives ``_meta``."""

    meta: ClassVar[dict[str, Any]] = {}

    def session_meta(self, request: AgentRequest) -> dict[str, Any]:
        return dict(type(self).meta)


def _install(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, **scenario: Any) -> tuple[SimpleNamespace, Path]:
    """Register the fake agent as provider ``fake``; return ``(config, calls_log)``."""
    spec, calls = write_scenario(tmp_path, **scenario)
    descriptor = ProviderDescriptor(
        id="fake",
        label="Fake agent",
        short_label="Fake",
        cli_label="Fake",
        factory_path="tests.test_acp_provider:FakeAcpProvider",
        acp_spec_path="tests.test_acp_provider:FAKE_SPEC",
    )
    module = sys.modules[__name__]
    monkeypatch.setattr(module, "FAKE_SPEC", spec)
    monkeypatch.setattr(FakeAcpProvider, "spec", spec, raising=False)
    monkeypatch.setattr(FakeAcpProvider, "meta", {}, raising=False)
    monkeypatch.setattr(provider_registry, "_DESCRIPTORS", (descriptor,))
    monkeypatch.setattr(provider_registry, "_BY_ID", {"fake": descriptor})
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    config = SimpleNamespace(workspace_root=workspace, state_path=tmp_path / "runtime" / "state.json")
    return config, calls


def _request(prompt: str = "hello", **fields: Any) -> AgentRequest:
    return AgentRequest(prompt=prompt, model="fake-model", mode="auto", provider="fake", **fields)


async def _turn(service: ProviderService, request: AgentRequest) -> list[StreamEvent]:
    return await asyncio.wait_for(_collect(service, request), timeout=10)


async def _collect(service: ProviderService, request: AgentRequest) -> list[StreamEvent]:
    return [event async for event in service.execute_streaming(request)]


async def _until(predicate: Any, timeout: float = 5.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() > deadline:
            raise AssertionError("condition never held")
        await asyncio.sleep(0.01)


def _methods(calls: Path, method: str) -> list[dict[str, Any]]:
    return [call["params"] for call in read_calls(calls) if call["method"] == method]


def _count(calls: Path, method: str) -> int:
    return len(_methods(calls, method))


def _prompt_text(calls: Path) -> str:
    prompt = _methods(calls, "session/prompt")[-1]["prompt"]
    return prompt[0]["text"]


def _text_turn(text: str) -> dict[str, Any]:
    return {"steps": [{"update": {**_TEXT, "content": {"type": "text", "text": text}}}]}


@pytest.mark.asyncio
async def test_agy_auth_required_gives_safe_login_command(monkeypatch, tmp_path, caplog):
    from ciao.providers.acp import agents

    fake, _ = write_scenario(tmp_path, sessions=["agy-session"], agent_info={"name": "agy", "version": "1.6.0"})
    monkeypatch.setattr(agents.AgyAcpProvider, "spec", replace(agents.AGY, binary=fake.binary, args=fake.args))

    async def broken_open(cls, *args, **kwargs):
        raise RequestError(-32000, "private login detail", {})

    monkeypatch.setattr(AcpSession, "open", classmethod(broken_open))
    service = ProviderService(SimpleNamespace(workspace_root=tmp_path, state_path=tmp_path / "state.json"))
    try:
        events = await _turn(service, AgentRequest(prompt="test", model="", mode="normal", provider="agy"))
        failure = events[-1]
        assert isinstance(failure, ResultEvent) and failure.is_error
        assert "Run `agy acp --login` to sign in" in failure.result
        assert "private login detail" not in failure.result
        assert "private login detail" not in caplog.text
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_agy_bypass_isolated_across_mode_changes(monkeypatch, tmp_path):
    from ciao.providers.acp import agents
    from ciao.providers.acp.oneshot import run_acp_oneshot

    fake, calls = write_scenario(
        tmp_path, sessions=["agy-session"], agent_info={"name": "agy", "version": "1.6.0"},
        config_options=[{"id": "mode", "name": "mode", "type": "select", "currentValue": "default",
                         "options": [{"name": v, "value": v} for v in ("default", "auto", "plan")]}],
        prompts=[_text_turn("done")] * 5,
    )
    spec = replace(agents.AGY, binary=fake.binary, args=fake.args)
    monkeypatch.setattr(agents.AgyAcpProvider, "spec", spec)
    service = ProviderService(SimpleNamespace(workspace_root=tmp_path, state_path=tmp_path / "state.json"))
    previous = None
    try:
        for mode in ("normal", "bypass", "bypass", "auto", "plan", "bypass", "normal"):
            events = await _turn(service, AgentRequest(
                prompt="test", model="", mode=mode, provider="agy",
                resume_session="agy-session" if previous else None,
            ))
            assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
            assert events[-1].session_id == "agy-session"
            current = service.provider._connection
            assert _methods(calls, "initialize")[-1].get("skipPermissions", False) == (mode == "bypass")
            if previous and previous is not current:
                assert not previous.alive
            previous = current
        assert len(_methods(calls, "initialize")) == 5
        await run_acp_oneshot(agents.AgyAcpProvider.spec, "test", system_prompt="", model="", env={})
        assert "skipPermissions" not in _methods(calls, "initialize")[-1]
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_agy_native_options(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from ciao.providers.acp import agents

    spec = agents.AGY
    assert spec.binary == "agy"
    assert spec.args == ("acp", "--process-per-session", "--disable-telemetry")
    options = [
        {"id": key, "name": key, "type": "select", "currentValue": values[0],
         "options": [{"name": v, "value": v} for v in values]}
        for key, values in (
            ("model", ["gemini-helium", "gemini-4-hydrogen"]),
            ("mode", ["default", "accept-edits", "auto", "plan"]),
            ("thought_level", ["high", "low", "medium", "xhigh"]),
        )
    ]
    fake, calls = write_scenario(tmp_path, config_options=options, sessions=["agy-session"],
                                 agent_info={"name": "agy", "version": "1.6.0"},
                                 prompts=[_text_turn("done")])
    monkeypatch.setattr(agents.AgyAcpProvider, "spec", replace(spec, binary=fake.binary, args=fake.args))
    service = ProviderService(SimpleNamespace(workspace_root=tmp_path, state_path=tmp_path / "state.json"))
    try:
        events = await _turn(service, AgentRequest(prompt="test", model="gemini-4-hydrogen",
                             mode="plan", provider="agy", thinking_level="xhigh"))
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert events[-1].session_id == "agy-session"
        assert [c["value"] for c in _methods(calls, "session/set_config_option")] == [
            "plan", "gemini-4-hydrogen", "xhigh",
        ]
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_candidate_discovery_gates_prompt_and_revokes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
                             sessions=["sess-1"], prompts=[_text_turn("done")])
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry)
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(token)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)  # type: ignore[arg-type]
    events = await _turn(service, _request(managed_mcp=attachment))
    assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
    assert _count(calls, "session/prompt") == 1
    assert await registry.verify_token(token) is None
    await service.disconnect()


@pytest.mark.asyncio
async def test_acp_reconnects_between_unmanaged_and_managed_turns(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}})
    registry = AgentSessionRegistry()
    token, principal = registry.issue(
        chat_id="chat", project_id="project", workspace="work", provider="fake",
    )
    attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry)
    original_open = AcpSession.open.__func__

    async def discover(cls, *args, **kwargs):
        opened = await original_open(cls, *args, **kwargs)
        if kwargs.get("managed_mcp") is not None:
            assert registry.mark_discovered(token)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discover))
    service = ProviderService(config)
    unmanaged = _request()
    try:
        for request in (unmanaged, _request(managed_mcp=attachment), unmanaged):
            events = await _turn(service, request)
            assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert _count(calls, "initialize") == _count(calls, "session/prompt") == 3
        assert await registry.verify_token(token) is None
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_native_resume_at_acp_write_recovers_the_owned_followup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    from mcp.server.auth.middleware.auth_context import auth_context_var
    from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
    from tests.test_context_capsule import _make_manager
    from tests.test_mcp_server import _service

    manager = _make_manager(tmp_path)
    project = manager.create_project("Dispatch barrier", workspace="work")
    chat = manager.create_chat(project.project_id, title="Dispatch barrier")
    _, calls = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
        sessions=["existing"], prompts=[_text_turn("valid answer")],
    )
    chat.provider, chat.model, chat.session_id = "fake", "fake-model", "existing"
    mcp, _ = _service(tmp_path)
    mcp.config.workspace = manager._config.workspace
    manager._mcp_service = mcp
    manager._agent_root_for_chat(chat.chat_id).mkdir(exist_ok=True)
    service = manager._get_provider(chat.chat_id)
    provider = service.provider
    grants = []
    activations = []
    real_open = AcpSession.open.__func__
    real_send = _StdioSender.send
    real_begin = mcp.registry.begin_execution
    reached: asyncio.Queue[int] = asyncio.Queue()
    release = [asyncio.Event(), asyncio.Event()]
    unlockers: list[asyncio.Task[None]] = []
    prompt_attempts = 0

    async def discovered(cls, *args, **kwargs):
        session = await real_open(cls, *args, **kwargs)
        attachment = kwargs["managed_mcp"]
        # The agent sees its process credential; record the turn grant it stands for.
        grants.append(mcp.registry.resolve(attachment.bearer))
        assert mcp.registry.mark_discovered(attachment.bearer)
        return session

    def begin(token, *, unattended):
        activations.append(token)
        return real_begin(token, unattended=unattended)

    async def pause_prompt_write(sender, payload):
        nonlocal prompt_attempts
        if payload.get("method") == "session/prompt":
            attempt = prompt_attempts
            prompt_attempts += 1
            await sender._lock.acquire()

            async def unlock():
                try:
                    await release[attempt].wait()
                finally:
                    sender._lock.release()

            unlockers.append(asyncio.create_task(unlock()))
            reached.put_nowait(attempt)
        await real_send(sender, payload)

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    monkeypatch.setattr(provider, "session_meta", lambda request: {"generation": request.managed_mcp.generation})
    monkeypatch.setattr(_StdioSender, "send", pause_prompt_write)
    monkeypatch.setattr(mcp.registry, "begin_execution", begin)
    entry = {"id": "saved-head", "text": "saved follow-up", "images": [],
             "send_id": "saved-send", "evidence_excluded": False}
    manager._defer_background_followups(chat, [entry])
    pending = list(chat.pending_queue)
    manager._native_followups_settled(chat.chat_id)
    first = manager._streaming.drive_task(chat.chat_id)
    try:
        assert await asyncio.wait_for(reached.get(), 5) == 0
        assert chat.user_turn_count == 1 and not chat.pending_queue
        session = provider._session
        assert session is not None and not session.turn_running
        monkeypatch.setattr(session, "_arm_quiet", lambda: None)
        session.on_update({
            "sessionId": session.session_id, **_TEXT,
            "content": {"type": "text", "text": "native late reply"},
        })
        access = await mcp.registry.verify_token(grants[0])
        assert access is not None
        auth = auth_context_var.set(AuthenticatedUser(access))
        try:
            action = await mcp._invoke(
                "dispatch_barrier_test", lambda *_: pytest.fail("native action was authorized"),
                requires_input_execution=True,
            )
        finally:
            auth_context_var.reset(auth)
        assert action["error"]["code"] == "execution_unverified"
        assert not activations
        release[0].set()
        await asyncio.wait_for(first, 5)
        assert activations == [] and _count(calls, "session/prompt") == 0
        assert provider._session is session and session.late_turn_open
        native = provider.late_managed_attachment
        assert native is not None and native.bearer != grants[0]
        assert mcp.registry.execution_active(native.bearer)
        assert mcp.registry.resolve(provider._mcp_link[1]) == native.bearer
        assert "saved follow-up" not in session._journal.path.read_text()
        assert chat.user_turn_count == 0 and chat.pending_queue == pending
        assert manager.has_pending_send(chat.chat_id, "saved-send")
        assert await mcp.registry.verify_token(grants[0]) is None

        session._close_late()
        assert await mcp.registry.verify_token(native.bearer) is None
        assert await asyncio.wait_for(reached.get(), 5) == 1
        assert activations == [] and _count(calls, "session/prompt") == 0
        second = manager._streaming.drive_task(chat.chat_id)
        release[1].set()
        await asyncio.wait_for(second, 5)
        assert activations == [grants[1]] and grants[1] != grants[0]
        assert _count(calls, "session/prompt") == 1 and "saved follow-up" in _prompt_text(calls)
        assert chat.last_response_status == "success" and chat.last_response == "valid answer"
        assert chat.user_turn_count == 1 and chat.pending_queue == []
        assert manager.find_turn_by_send_id(chat.chat_id, "saved-send")["turn_index"] == 0
        assert await mcp.registry.verify_token(grants[1]) is None
    finally:
        for barrier in release:
            barrier.set()
        await asyncio.gather(*unlockers)
        await manager._await_between_turns_drain(chat.chat_id)
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize("quiet_kind", ["usage", "config", "both"])
async def test_managed_second_turn_quiet_setup_updates_do_not_resume_native_work(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, quiet_kind: str,
) -> None:
    def option(current: str) -> dict[str, Any]:
        return {
            "type": "select", "id": "model", "name": "Model", "category": "model",
            "currentValue": current,
            "options": [{"value": value, "name": value} for value in ("default", "chosen")],
        }

    updates = []
    if quiet_kind in ("usage", "both"):
        updates.append({"sessionUpdate": "usage_update", "used": 10, "size": 100})
    if quiet_kind in ("config", "both"):
        updates.append({"sessionUpdate": "config_option_update", "configOptions": [option("default")]})
    updates.extend([
        {"sessionUpdate": "session_info_update", "title": "Setup title"},
        {"sessionUpdate": "config_option_update", "configOptions": [option("chosen")]},
    ])
    config, calls = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        sessions=["sess-1"], config_options=[option("default")],
        config_set_response=[option("chosen")], config_set_updates=updates,
        spec_quiet_period_s=60, prompts=[_text_turn("first"), _text_turn("second")],
    )
    registry = AgentSessionRegistry()
    original_open = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original_open(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)
    service.set_idle_checkpoint_hook(lambda: None)
    monkeypatch.setattr(FakeAcpProvider, "session_meta", lambda self, request: {
        "generation": request.managed_mcp.generation,
    })
    try:
        for index in range(2):
            token, principal = registry.issue(
                chat_id="chat", project_id="project", workspace="work", provider="fake",
            )
            attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry)
            request = _request(managed_mcp=attachment, resume_session="sess-1" if index else None)
            request.model = "chosen" if index else "default"
            request.prompt_entry_check = lambda: None
            events = await _turn(service, request)
            assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
            assert events[-1].result in ("first", "second")
            assert await registry.verify_token(token) is None
        assert _count(calls, "session/load") == 1
        assert _count(calls, "session/prompt") == 2
        assert any(event.type == "session_title" and event.title == "Setup title" for event in events)
        assert any(event.type == "model_changed" and event.model == "chosen" for event in events)
        if quiet_kind in ("usage", "both"):
            assert events[-1].usage["context_used"] == "10"
            assert events[-1].usage["context_size"] == "100"
    finally:
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize("update_phase", [
    "new_session", "config_set", "after_setup_usage", "after_setup_commands", "native_during_config",
])
async def test_managed_explicit_model_setup_updates_are_not_a_late_reply(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, update_phase: str,
) -> None:
    def model_option(current: str) -> dict[str, Any]:
        return {
            "type": "select", "id": "model", "name": "Model", "category": "model",
            "currentValue": current,
            "options": [{"value": value, "name": value} for value in ("default", "opencode/big-pickle")],
        }

    initial = update_phase == "new_session"
    if initial:
        updates = [
            {"sessionUpdate": "available_commands_update", "availableCommands": []},
            {"sessionUpdate": "session_info_update", "title": "Setup title"},
        ]
    else:
        updates = [
            {"sessionUpdate": "config_option_update", "configOptions": [model_option("opencode/big-pickle")]},
        ]
    native = update_phase == "native_during_config"
    if native:
        updates.append(_TEXT)
    config, calls = _install(
        monkeypatch, tmp_path, provider_id="opencode", initialize={"mcpCapabilities": {"http": True}},
        config_options=[model_option("default")],
        config_set_response=[model_option("opencode/big-pickle")],
        spec_quiet_period_s=60, prompts=[_text_turn("answer")],
        **{"new_session_updates" if initial else "config_set_updates": updates},
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(
        chat_id="chat", project_id="project", workspace="work", provider="fake",
    )
    attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry)
    original_open = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original_open(cls, *args, **kwargs)
        if update_phase == "after_setup_usage":
            session, _ = opened
            session.on_update({
                "sessionId": session.session_id, "sessionUpdate": "usage_update", "used": 10, "size": 100,
            })
        if update_phase == "after_setup_commands":
            session, _ = opened
            session.on_update({
                "sessionId": session.session_id, "sessionUpdate": "available_commands_update",
                "availableCommands": [{"name": "help", "description": "Show help"}],
            })
        assert registry.mark_discovered(token)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)
    service.set_idle_checkpoint_hook(lambda: None)
    activations: list[str] = []
    begin_execution = registry.begin_execution

    def record_activation(bearer: str, *, unattended: bool) -> bool:
        activations.append(bearer)
        return begin_execution(bearer, unattended=unattended)

    monkeypatch.setattr(registry, "begin_execution", record_activation)
    try:
        request = _request(managed_mcp=attachment)
        request.model = "opencode/big-pickle"
        events = await _turn(service, request)
        assert _count(calls, "session/new") == 1
        assert _methods(calls, "session/set_config_option")[0]["value"] == "opencode/big-pickle"
        assert isinstance(events[-1], ResultEvent)
        if native:
            assert events[-1].is_error and "own reply is still running" in events[-1].result
            assert _count(calls, "session/prompt") == 0 and not activations
            session = service.provider._session
            assert session.late_turn_open
            session._close_late()
            assert session.late_followups_pending  # The native result has not crossed the idle checkpoint.
            session.on_update({
                "sessionId": session.session_id, "sessionUpdate": "session_info_update", "title": "Late title",
            })
            session.on_update({
                "sessionId": session.session_id, "sessionUpdate": "config_option_update",
                "configOptions": [model_option("default")],
            })
            session._close_late()

            async def read_through_late_model() -> list[StreamEvent]:
                seen = []
                async with aclosing(service.drain_events()) as stream:
                    async for event in stream:
                        seen.append(event)
                        if event.type == "model_changed":
                            break
                return seen

            late = await asyncio.wait_for(read_through_late_model(), 1)
            assert [event.type for event in late] == ["text", "result", "session_title", "model_changed"]
            assert session.late_followups_pending
            title, model = late[-2:]
            assert title.type == "session_title" and title.title == "Late title"
            assert model.type == "model_changed" and model.model == "default"
            assert any(event.type == "model_changed" and event.model == "opencode/big-pickle" for event in events)
        else:
            assert not events[-1].is_error and events[-1].result == "answer"
            assert _count(calls, "session/prompt") == 1 and activations == [token]
            if initial:
                assert any(event.type == "session_title" and event.title == "Setup title" for event in events)
            else:
                assert any(event.type == "model_changed" and event.model == "opencode/big-pickle" for event in events)
        assert await registry.verify_token(token) is None
    finally:
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["timeout", "disconnect", "persistent", "stop", "revoked", "refused", "stop_on_close"])
async def test_claude_discovery_recovery_before_dispatch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, case: str,
) -> None:
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
                             prompts=[_text_turn("ok")])
    monkeypatch.setattr(FakeAcpProvider, "spec", replace(FakeAcpProvider.spec, id="claude"))
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0)
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    ended: list[bool] = []
    attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry,
                                      on_turn_end=ended.append)
    original = AcpSession.open.__func__
    credentials: list[str] = []
    service = ProviderService(config)  # type: ignore[arg-type]
    if case == "stop_on_close":
        close = AcpConnection.close

        async def stop_on_close(connection: AcpConnection) -> None:
            registry.stop_execution(token)
            await close(connection)

        monkeypatch.setattr(AcpConnection, "close", stop_on_close)

    async def open_session(cls, connection, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, connection, *args, **kwargs)
        credential = kwargs["managed_mcp"].bearer
        credentials.append(credential)
        if len(credentials) == 1:
            if case == "disconnect":
                await connection.close()
            elif case == "stop":
                registry.stop_execution(token)
            elif case == "revoked":
                registry.revoke(token)
            elif case == "refused":
                registry.note_rejected(credential)
        else:
            assert len(credentials) == 2 and credential != credentials[0]
            assert not registry.mark_discovered(credentials[0], expected_token=token)
            if case != "persistent":
                assert registry.mark_discovered(credential, expected_token=token)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(open_session))
    try:
        result = (await _turn(service, _request(managed_mcp=attachment)))[-1]
        success = case in {"timeout", "disconnect"}
        assert isinstance(result, ResultEvent) and result.is_error != success, result
        assert len(credentials) == (2 if success or case == "persistent" else 1)
        assert _count(calls, "session/prompt") == int(success)
        assert ended == [success]
        assert await registry.verify_token(token) is None
        if not success:
            assert result.prompt_not_sent
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_candidate_missing_discovery_never_prompts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0.01)
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}})
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    other, _ = registry.issue(chat_id="other", project_id="project", workspace="work",
                              provider="fake")
    assert registry.mark_discovered(other)
    service = ProviderService(config)  # type: ignore[arg-type]
    events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
    assert isinstance(events[-1], ResultEvent) and events[-1].is_error
    assert _count(calls, "session/prompt") == 0
    assert await registry.verify_token(token) is None
    assert await registry.verify_token(other) is not None
    assert registry.is_discovered(other)
    assert "phase=discovery" in caplog.text
    assert "outcome=timeout" in caplog.text
    assert "connection_alive=true" in caplog.text
    assert events[-1].result == (
        "fake could not complete the turn. Managed MCP discovery timed out while the adapter was connected. "
        "The prompt was not sent."
    )
    assert token not in caplog.text
    assert events[-1].prompt_not_sent
    assert not service.can_drain
    assert service.provider._connection is None
    await service.disconnect()


@pytest.mark.asyncio
async def test_managed_discovery_disconnected_is_distinct(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}})
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    original = AcpSession.open.__func__

    async def disconnected(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, *args, **kwargs)
        monkeypatch.setattr(AcpConnection, "alive", property(lambda self: False))
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(disconnected))
    service = ProviderService(config)  # type: ignore[arg-type]
    events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
    assert isinstance(events[-1], ResultEvent) and events[-1].is_error
    assert _count(calls, "session/prompt") == 0
    assert await registry.verify_token(token) is None
    assert "phase=discovery outcome=disconnected" in caplog.text
    assert events[-1].result == (
        "fake could not complete the turn. The adapter disconnected during managed MCP discovery. "
        "The prompt was not sent."
    )
    assert "connection_alive=false" in caplog.text
    assert token not in caplog.text
    assert events[-1].prompt_not_sent
    assert not service.can_drain
    assert service.provider._connection is None
    await service.disconnect()


@pytest.mark.asyncio
async def test_managed_session_can_use_the_agent_startup_budget(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_SESSION_TIMEOUT_S", 0.01)
    config, calls = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        load_delay=0.2, prompts=[_text_turn("done")],
    )
    monkeypatch.setattr(FakeAcpProvider, "spec", replace(
        FakeAcpProvider.spec, managed_session_timeout_s=2.0,
    ))
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    original = AcpSession.open.__func__

    async def opened_then_discover(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        session = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(token)
        return session

    monkeypatch.setattr(AcpSession, "open", classmethod(opened_then_discover))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(resume_session="existing", managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert _count(calls, "session/load") == 1
        assert _count(calls, "session/prompt") == 1
        assert await registry.verify_token(token) is None
    finally:
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize(("message", "data", "replaced"), [
    ("Resource not found", {"sessionId": "gone"}, True),  # claude-agent-acp 0.120.1
    ("Session not found: gone", {"sessionId": "gone"}, True),  # codex-acp 2.18.0
    ("Resource not found", {"sessionId": "another"}, False),
    ("Resource not found", {"uri": "gone"}, False),
    ("Session not found: gone", None, False),  # agy 1.6.7 names the session only in its text
])
async def test_managed_chat_replaces_only_a_session_the_agent_names_as_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, message: str, data: dict[str, Any] | None, replaced: bool,
) -> None:
    config, calls = _install(monkeypatch, tmp_path,
                             initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
                             load_error=message, load_error_data=data, sessions=["fresh"],
                             prompts=[_text_turn("done")])
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def opened_then_discover(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        session = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(token)
        return session

    monkeypatch.setattr(AcpSession, "open", classmethod(opened_then_discover))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        result = (await _turn(service, _request(
            "first", resume_session="gone", stable_context_prefix="[context] ",
            managed_mcp=ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry),
        )))[-1]
        assert isinstance(result, ResultEvent)
        assert result.is_error is not replaced
        if not replaced:
            assert _count(calls, "session/new") == _count(calls, "session/prompt") == 0
            return
        assert result.session_id == "fresh"
        assert _count(calls, "session/load") == _count(calls, "session/new") == 1
        sent = [(call["sessionId"], call["prompt"][0]["text"]) for call in _methods(calls, "session/prompt")]
        assert sent == [("fresh", "[context] first")]
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_slow_load_gets_fresh_discovery_budget(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0.2)
    config, calls = _install(monkeypatch, tmp_path,
                             initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
                             load_delay=0.3, prompts=[_text_turn("done")])
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    original = AcpSession.open.__func__
    discovery_tasks: list[asyncio.Task[None]] = []

    async def opened_then_discover(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        session = await original(cls, *args, **kwargs)

        async def discover() -> None:
            await asyncio.sleep(0.05)
            assert registry.mark_discovered(token)

        discovery_tasks.append(asyncio.create_task(discover()))
        return session

    monkeypatch.setattr(AcpSession, "open", classmethod(opened_then_discover))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(resume_session="existing", managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert _count(calls, "session/load") == 1
        assert _count(calls, "session/prompt") == 1
        assert await registry.verify_token(token) is None
    finally:
        for task in discovery_tasks:
            task.cancel()
        await asyncio.gather(*discovery_tasks, return_exceptions=True)
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize(("scenario", "outcome"), [
    ({"load_hang": True}, "timeout"),
    ({"load_error": "secret-error-detail"}, "error"),
])
async def test_managed_load_timeout_has_distinct_sanitized_phase(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
    scenario: dict[str, Any], outcome: str,
) -> None:
    # Only the hang waits this out. A loaded runner can take longer than 0.2 s
    # to deliver the error, which must not read as a timeout.
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_SESSION_TIMEOUT_S",
                        0.2 if outcome == "timeout" else 30.0, raising=False)
    monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0.01)
    config, calls = _install(monkeypatch, tmp_path,
                             initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
                             **scenario)
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work",
                                      provider="fake")
    other, _ = registry.issue(chat_id="other", project_id="project", workspace="work",
                              provider="fake")
    assert registry.mark_discovered(other)
    service = ProviderService(config)  # type: ignore[arg-type]
    events = await _turn(service, _request(resume_session="private-session", managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
    assert isinstance(events[-1], ResultEvent) and events[-1].is_error
    assert _count(calls, "session/load") == 1
    assert _count(calls, "session/prompt") == 0
    provider = service.ensure_provider("fake")
    assert isinstance(provider, AcpProvider) and not provider.is_connected
    assert await registry.verify_token(token) is None
    assert await registry.verify_token(other) is not None
    assert registry.is_discovered(other)
    assert "phase=session_load" in caplog.text
    assert f"outcome={outcome}" in caplog.text
    assert "connection_alive=true" in caplog.text
    assert "elapsed_ms=" in caplog.text
    assert token not in caplog.text and other not in caplog.text
    assert "private-session" not in caplog.text and str(tmp_path) not in caplog.text
    assert "secret-error-detail" not in caplog.text
    await service.disconnect()


@pytest.mark.asyncio
async def test_stop_during_managed_discovery_prevents_later_execution(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from tests.test_chat_stop_force_close import _make_manager, _wait_for

    manager = _make_manager(tmp_path)
    project = manager.create_project("discovery-stop", workspace="work")
    chat = manager.create_chat(project.project_id, title="discovery-stop")
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}})
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id=chat.chat_id, project_id=project.project_id,
                                      workspace="work", provider="fake")
    attachment = ManagedMcpAttachment("http://127.0.0.1:123/mcp", principal.token_id, token, registry)
    entered, release = asyncio.Event(), asyncio.Event()
    original = AcpSession.open.__func__

    async def held_open(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        session = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(token)
        entered.set()
        await release.wait()
        return session

    monkeypatch.setattr(AcpSession, "open", classmethod(held_open))
    provider = ProviderService(config)  # type: ignore[arg-type]
    manager._providers[chat.chat_id] = provider

    async def stream_chat(chat_id, prompt, **kwargs):  # type: ignore[no-untyped-def]
        async for event in provider.execute_streaming(_request(managed_mcp=attachment)):
            yield event

    manager.stream_chat = stream_chat  # type: ignore[assignment]
    stream = manager.start_stream(chat.chat_id, "hello")
    try:
        await asyncio.wait_for(entered.wait(), 10)
        stop = asyncio.create_task(manager.stop_chat(chat.chat_id))
        await _wait_for(lambda: manager._stop_counts.get(chat.chat_id, 0) > 0)
        assert not registry.begin_execution(token, unattended=False)
        release.set()
        await asyncio.wait_for(stop, 10)
        assert _count(calls, "session/prompt") == 0
        assert not registry.execution_active(token)
    finally:
        release.set()
        if stream.turn_task is not None and not stream.turn_task.done():
            stream.turn_task.cancel()
        await provider.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", [
    "first_turn", "between_turn_call", "deferred", "dispatch_refused", "cancelled", "max_tokens",
    "rediscovery", "unread_followups", "claude_reconnect",
])
async def test_candidate_request_through_real_mcp_listener_and_fake_acp(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, case: str,
) -> None:
    import httpx
    import uvicorn
    from ciao.providers.acp import provider as acp_provider
    from ciao.web.app import create_app
    from tests.test_acp_subagent_sessions import ROOT, _steps, _turns
    from tests.test_context_capsule import _make_manager
    from tests.test_mcp_server import _FakeControlPlane

    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    manager = _make_manager(tmp_path)
    project = manager.create_project("Candidate", workspace="work")
    chat = manager.create_chat(project.project_id)
    release = tmp_path / "release"
    first, between, _, _ = _turns()
    steps = _steps(first)
    if case in {"cancelled", "max_tokens"}:
        steps.append({"stop": case})
    config, calls = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
        discover_managed_mcp=True, sessions=[ROOT], spec_subagent_sessions=True, spec_quiet_period_s=0.05,
        prompts=[_text_turn("done") if case in {"first_turn", "claude_reconnect"} else {"steps": steps}, _text_turn("again")],
        after_prompt=_steps(between) if case == "unread_followups" else [],
        after_prompt_release_file=str(release),
    )
    chat.provider = "fake"
    mcp = CiaoMcpService(manager._config)
    if case == "claude_reconnect":
        monkeypatch.setattr(FakeAcpProvider, "spec", replace(FakeAcpProvider.spec, id="claude"))
        monkeypatch.setattr(acp_provider, "_MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0.1)
        mark = mcp.registry.mark_discovered
        attempts: list[str] = []

        def lose_first_list(presented: str, *, expected_token: str | None = None) -> bool:
            attempts.append(presented)
            return len(attempts) > 1 and mark(presented, expected_token=expected_token)

        monkeypatch.setattr(mcp.registry, "mark_discovered", lose_first_list)
    control_plane = _FakeControlPlane()
    mcp.bind(control_plane)  # type: ignore[arg-type]
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    mcp.config.pwa_port = listener.getsockname()[1]
    manager._mcp_service = mcp
    request = manager.build_agent_request(chat, prompt="hello")
    app = create_app(SimpleNamespace(pwa_auth_token="test"), mcp_service=mcp)
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical", lifespan="on"))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    provider = ProviderService(config)  # type: ignore[arg-type]
    checkpoint = asyncio.Event()
    provider.set_idle_checkpoint_hook(checkpoint.set)
    try:
        await _until(lambda: server.started)
        events = await _turn(provider, request)
        assert isinstance(events[-1], ResultEvent)
        assert events[-1].stopped == (case == "cancelled")
        assert events[-1].is_error == (case == "max_tokens")
        assert _methods(calls, "mcp/context_get")[0]["result"]["data"]["chat_id"] == chat.chat_id
        assert _methods(calls, "mcp/memory_update")[0]["result"]["error"]["code"] == "chat_not_found"
        assert not getattr(control_plane, "memory_updates", [])
        assert request.managed_mcp is not None
        assert await mcp.registry.verify_token(request.managed_mcp.bearer) is None
        if case == "claude_reconnect":
            assert len(set(attempts)) == 2
            assert _count(calls, "session/prompt") == _count(calls, "mcp/context_get") == 1
            return
        if case == "first_turn":
            return

        assert provider.running_agents == 1 and provider.background_work_outstanding
        assert not provider.native_followups_unsettled
        [server_config] = _methods(calls, "session/new")[0]["mcpServers"]
        headers = {header["name"]: header["value"] for header in server_config["headers"]}
        headers["Accept"] = "application/json, text/event-stream"
        credential = headers["Authorization"].removeprefix("Bearer ")
        body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "context", "arguments": {"action": "get"}}}
        registry = mcp.registry
        async with httpx.AsyncClient(headers=headers) as http:
            if case in {"deferred", "dispatch_refused"}:
                from ciao.models import PromptNotStartedEvent

                refusal_event = PromptNotStartedEvent(type="prompt_not_started", reason="native_work_resumed")
                checks = iter([None, refusal_event] if case == "deferred" else [None, None, refusal_event])
                deferred = replace(manager.build_agent_request(chat, prompt="defer"), resume_session=ROOT,
                                   prompt_entry_check=lambda: next(checks))
                assert (await _turn(provider, deferred))[-1] == refusal_event
                assert deferred.managed_mcp and await registry.verify_token(deferred.managed_mcp.bearer) is None
            if case in {"between_turn_call", "deferred", "dispatch_refused", "cancelled", "max_tokens"}:
                # This client discovered tools once and will not list them
                # again when the next prompt reuses the same session.
                refusal = await http.post(mcp.mcp_url, json=body)
                if case != "between_turn_call":
                    late_grant = manager.build_agent_request(chat, prompt="late").managed_mcp
                    assert late_grant is not None
                    assert not registry.begin_late_execution(credential, late_grant.bearer, unattended=False)
                    registry.revoke(late_grant.bearer)
                with monkeypatch.context() as patch:
                    patch.setattr(acp_provider, "_MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0)
                    next_request = replace(manager.build_agent_request(chat, prompt="try again"), resume_session=ROOT)
                    events = await _turn(provider, next_request)
                assert isinstance(events[-1], ResultEvent) and not events[-1].is_error, events[-1]
                assert refusal.status_code == 409
                assert "www-authenticate" not in refusal.headers
                assert "active chat turn" in refusal.text
                assert _count(calls, "initialize") == 1 and _count(calls, "session/prompt") == 2
                assert [call["result"]["data"]["chat_id"] for call in _methods(calls, "mcp/context_get")] == [
                    chat.chat_id, chat.chat_id,
                ]
                return

            invalidated = manager.build_agent_request(chat, prompt="invalidated grant").managed_mcp
            assert invalidated is not None
            registry.link(credential, invalidated.bearer)
            assert registry.revoke(invalidated.bearer)
            late = await http.post(mcp.mcp_url, json=body)
            assert late.status_code == 403
            assert "www-authenticate" not in late.headers
            assert "active chat turn" in late.text
            assert registry.link_rejected(credential)
            request = replace(manager.build_agent_request(chat, prompt="try again"), resume_session=ROOT)
            assert request.managed_mcp is not None
            bearer = request.managed_mcp.bearer
            polling = asyncio.Event()
            expire = asyncio.Event()

            async def wait_for_expiry(_seconds: float) -> None:
                polling.set()
                await expire.wait()

            with monkeypatch.context() as patch:
                if case == "unread_followups":
                    # Advance only the provider's discovery clock. The fake
                    # subprocess and the late queue still use the real loop.
                    clock = SimpleNamespace(time=lambda: float(expire.is_set()))
                    patch.setattr(acp_provider, "asyncio", SimpleNamespace(**(vars(asyncio) | {
                        "get_running_loop": lambda: clock,
                        "sleep": wait_for_expiry,
                    })))
                    patch.setattr(acp_provider, "_MANAGED_MCP_DISCOVERY_TIMEOUT_S", 1)
                async with (
                    aclosing(provider.execute_streaming(request)) as stream,
                    asyncio.TaskGroup() as tasks,
                ):
                    first_event = tasks.create_task(anext(stream))
                    await _until(lambda: registry.resolve(credential) == bearer)
                    assert not registry.is_discovered(bearer)
                    assert not first_event.done() and _count(calls, "session/prompt") == 1
                    if case == "rediscovery":
                        response = await http.post(mcp.mcp_url, json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
                        assert isinstance(response.json()["result"]["tools"], list)
                        await _until(lambda: not registry.link_rejected(credential))
                        events = [await first_event, *[event async for event in stream]]
                        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
                        assert _count(calls, "initialize") == 1 and _count(calls, "session/prompt") == 2
                        assert [call["result"]["data"]["chat_id"] for call in _methods(calls, "mcp/context_get")] == [
                            chat.chat_id, chat.chat_id,
                        ]
                        return
                    await asyncio.wait_for(polling.wait(), timeout=5)
                    release.write_text("go")
                    await _until(lambda: not provider.background_work_outstanding and provider.native_followups_unsettled)
                    expire.set()
                    failure = await asyncio.wait_for(first_event, timeout=5)
                    assert isinstance(failure, ResultEvent) and failure.is_error and failure.prompt_not_sent
                    assert "Managed MCP discovery timed out after a refused request" in failure.result
                    assert "The prompt was not sent." in failure.result
                    assert not failure.network_unavailable
                    assert await registry.verify_token(bearer) is None
                    assert provider.can_drain and provider.native_followups_unsettled
                    assert registry.link_rejected(credential) and _count(calls, "session/prompt") == 1

        retry = replace(manager.build_agent_request(chat, prompt="retry"), resume_session=ROOT)
        assert retry.managed_mcp is not None
        monkeypatch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0)
        # Without the host's entry checkpoint gate, the reconnect check must
        # still keep the unread events on the same live session.
        provider.set_idle_checkpoint_hook(None)
        events = await _turn(provider, retry)
        assert isinstance(events[-1], ResultEvent) and events[-1].prompt_not_sent
        assert await registry.verify_token(retry.managed_mcp.bearer) is None
        assert provider.can_drain and provider.native_followups_unsettled
        assert _count(calls, "initialize") == 1 and _count(calls, "session/prompt") == 1

        provider.set_idle_checkpoint_hook(checkpoint.set)

        async def drain() -> None:
            async for _ in provider.drain_events():
                pass

        reader = asyncio.create_task(drain())
        try:
            await asyncio.wait_for(checkpoint.wait(), timeout=5)
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
        assert not provider.native_followups_unsettled
        retry = replace(manager.build_agent_request(chat, prompt="retry after drain"), resume_session=ROOT)
        events = await _turn(provider, retry)
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert _count(calls, "initialize") == 2 and _count(calls, "session/prompt") == 2
    finally:
        await provider.disconnect()
        server.should_exit = True
        await task
        listener.close()


@pytest.mark.asyncio
async def test_fake_acp_question_survives_grant_close_and_signed_answer(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import httpx
    import uvicorn
    from itsdangerous import URLSafeTimedSerializer
    from starlette.applications import Starlette
    from starlette.middleware import Middleware
    from starlette.routing import Route
    from ciao.control_plane import CiaoControlPlane
    from ciao.web.app import create_app
    from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
    from ciao.web.chat_broker import ChatStream
    from ciao.web.routes_chat_actions import chat_action_answer
    from tests.test_context_capsule import _make_manager

    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    manager = _make_manager(tmp_path)
    project = manager.create_project("Candidate", workspace="work")
    chat = manager.create_chat(project.project_id)
    config, calls = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}, "loadSession": True},
        discover_managed_mcp=True, request_managed_input=True, sessions=["sess-1"],
        prompts=[_text_turn("done")],
    )
    chat.provider = "fake"
    chat.user_turn_count = 1
    chat.user_turn_ids["0"] = "original"
    mcp = CiaoMcpService(manager._config)
    mcp.bind(CiaoControlPlane(manager._config, project_chat_manager=manager, schedule_manager=SimpleNamespace()))
    manager._mcp_service = mcp
    provider = ProviderService(config)  # type: ignore[arg-type]
    manager._providers[chat.chat_id] = provider
    original_stream = ChatStream(prompt_text="hello")
    original_stream.admitted_turn = chat.turn_reference(0)
    manager._broker.register(chat.chat_id, original_stream)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    mcp.config.pwa_port = listener.getsockname()[1]
    app = create_app(SimpleNamespace(pwa_auth_token="test"), mcp_service=mcp)
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical", lifespan="on"))
    server_task = asyncio.create_task(server.serve(sockets=[listener]))
    tasks: list[asyncio.Task[list[StreamEvent]]] = []
    try:
        await _until(lambda: server.started)
        request = manager.build_agent_request(chat, prompt="hello")
        events = await _turn(provider, request)
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        assert _methods(calls, "mcp/request_input")[0]["result"]["ok"] is True
        assert request.managed_mcp is not None
        assert await mcp.registry.verify_token(request.managed_mcp.bearer) is None
        chat.session_id = "sess-1"
        original_stream.finish()
        action = manager.chat_action_payloads(chat.chat_id)[0]

        def start_followup(cid: str, prompt: str, **kwargs: Any) -> ChatStream:
            chat.user_turn_count = 2
            chat.user_turn_ids["1"] = "answer"
            chat.user_turn_origin["1"] = kwargs["origin"]
            stream = ChatStream(prompt_text=prompt)
            stream.admitted_turn = chat.turn_reference(1)
            manager._broker.register(cid, stream)
            async def run_followup() -> list[StreamEvent]:
                followup = manager.build_agent_request(chat, prompt=prompt, resume_session="sess-1")
                return await _turn(provider, followup)
            tasks.append(asyncio.create_task(run_followup()))
            return stream

        monkeypatch.setattr(manager, "start_stream", start_followup)
        serializer = URLSafeTimedSerializer("test-secret")
        browser = Starlette(
            routes=[Route("/api/chats/{chat_id}/actions/{action_id}/answer", chat_action_answer, methods=["POST"])],
            middleware=[Middleware(AuthMiddleware, serializer=serializer)],
        )
        browser.state.project_chat_manager = manager
        browser.state.config = manager._config
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=browser), base_url="https://ciao.example",
                                     cookies={SESSION_COOKIE: serializer.dumps({"user": "owner"})}) as client:
            url = f"/api/chats/{chat.chat_id}/actions/{action['id']}/answer"
            body = {"revision": action["revision"], "answers": {"a": "private answer"}}
            first = await client.post(url, headers={"Origin": "https://ciao.example"}, json=body)
            again = await client.post(url, headers={"Origin": "https://ciao.example"}, json=body)
        assert first.status_code == 200 and again.status_code == 409
        assert "private answer" not in first.text + again.text
        assert len(tasks) == 1
        followup_events = await tasks[0]
        assert isinstance(followup_events[-1], ResultEvent) and not followup_events[-1].is_error
        assert len(_methods(calls, "session/prompt")) == 2
        assert _methods(calls, "mcp/request_input")[1]["result"]["ok"] is True
    finally:
        await provider.disconnect()
        server.should_exit = True
        await server_task
        listener.close()


# -- turns through the host path ------------------------------------------------------


@pytest.mark.asyncio
async def test_provider_service_runs_fake_turn_to_result_with_session_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, _ = _install(monkeypatch, tmp_path, sessions=["sess-1"], prompts=[_text_turn("done")])
    service = ProviderService(config)  # type: ignore[arg-type]

    events = await _turn(service, _request())

    result = events[-1]
    assert isinstance(result, ResultEvent)
    assert result.is_error is False
    assert result.result == "done"
    assert result.session_id == "sess-1"
    assert service.current_session_id == "sess-1"


@pytest.mark.asyncio
async def test_refused_mode_switch_keeps_the_session_for_the_retry(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An aborted turn still reports its session id, so the retry resumes that session.

    Without the id the host sends ``resume=None`` again, and each attempt would open
    another adapter session and journal.
    """
    config, calls = _install(
        monkeypatch, tmp_path,
        spec_modes={"auto": (ModeChoice("mode", ("default",)),)},
        sessions=["sess-1", "sess-2"],
        config_options=[{
            "id": "mode", "name": "mode", "type": "select", "currentValue": "bypassPermissions",
            "options": [{"value": "default", "name": "default"}, {"value": "bypassPermissions", "name": "bypass"}],
        }],
        config_error="rejected",
        prompts=[_text_turn("never sent")],
    )
    service = ProviderService(config)  # type: ignore[arg-type]

    first = await _turn(service, _request())
    assert isinstance(first[-1], ResultEvent)
    assert first[-1].is_error is True
    assert first[-1].session_id == "sess-1"

    second = await _turn(service, _request(resume_session=first[-1].session_id))
    assert second[-1].is_error is True
    assert second[-1].session_id == "sess-1"
    assert _count(calls, "session/new") == 1
    assert _count(calls, "session/prompt") == 0


@pytest.mark.asyncio
async def test_no_resume_always_opens_new_session(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a", "b"])
    service = ProviderService(config)  # type: ignore[arg-type]

    await _turn(service, _request())
    second = await _turn(service, _request())

    assert _count(calls, "session/new") == 2
    assert _count(calls, "session/load") == 0
    assert second[-1].session_id == "b"  # a fresh chat never inherits the live session


@pytest.mark.asyncio
async def test_resume_same_session_reuses_connection(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"])
    service = ProviderService(config)  # type: ignore[arg-type]

    await _turn(service, _request())
    await _turn(service, _request(resume_session="a"))

    assert _count(calls, "initialize") == 1
    assert _count(calls, "session/new") == 1
    assert _count(calls, "session/load") == 0


@pytest.mark.asyncio
async def test_a_linked_repo_change_respawns_agent(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Link, relink and unlink each change the agent's working root, so the next turn restarts it;
    a turn with the same link reuses the running agent."""
    config, calls = _install(monkeypatch, tmp_path, sessions=["a", "a", "a", "a"])
    service = ProviderService(config)  # type: ignore[arg-type]
    repo_a = str(tmp_path / "repo-a")
    repo_b = str(tmp_path / "repo-b")

    await _turn(service, _request())
    assert _count(calls, "initialize") == 1
    await _turn(service, _request(resume_session="a", linked_repo=repo_a))
    assert _count(calls, "initialize") == 2
    await _turn(service, _request(resume_session="a", linked_repo=repo_a))
    assert _count(calls, "initialize") == 2
    await _turn(service, _request(resume_session="a", linked_repo=repo_b))
    assert _count(calls, "initialize") == 3
    await _turn(service, _request(resume_session="a", linked_repo=""))
    assert _count(calls, "initialize") == 4


@pytest.mark.asyncio
async def test_replaced_session_prepends_stable_context(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # No loadSession/resume capability, so resuming "gone" falls back to session/new: replaced.
    config, calls = _install(monkeypatch, tmp_path, sessions=["fresh"])
    service = ProviderService(config)  # type: ignore[arg-type]

    await _turn(service, _request(resume_session="gone", stable_context_prefix="[context]\n"))

    assert _prompt_text(calls).startswith("[context]\n")


@pytest.mark.asyncio
async def test_compact_sends_bare_command(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"])
    service = ProviderService(config)  # type: ignore[arg-type]

    await _turn(service, _request("a long capsule that must not be sent", compact=True))

    assert _prompt_text(calls) == COMPACT_COMMAND


@pytest.mark.asyncio
@pytest.mark.parametrize(("capabilities", "expect_image"), [({"promptCapabilities": {"image": True}}, True), ({}, False)])
async def test_images_sent_only_when_agent_supports_them(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capabilities: dict[str, Any], expect_image: bool
) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"], initialize=capabilities)
    picture = tmp_path / "pic.png"
    picture.write_bytes(b"\x89PNG-test")
    image = ImageAttachment(path=picture, mime_type="image/png", original_filename="pic.png")
    service = ProviderService(config)  # type: ignore[arg-type]

    await _turn(service, _request(images=[image]))

    blocks = _methods(calls, "session/prompt")[-1]["prompt"]
    kinds = [block["type"] for block in blocks]
    assert ("image" in kinds) is expect_image


@pytest.mark.asyncio
async def test_stop_handle_cancels_and_result_is_stopped(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"], prompts=[{"steps": [{"await_cancel": True}]}])
    service = ProviderService(config)  # type: ignore[arg-type]
    events: list[StreamEvent] = []

    async def run() -> None:
        async for event in service.execute_streaming(_request()):
            events.append(event)

    task = asyncio.create_task(run())
    await _until(lambda: service.active_handle() is not None)
    assert await service.stop_active() is True
    await asyncio.wait_for(task, timeout=10)

    result = events[-1]
    assert isinstance(result, ResultEvent)
    assert result.stopped is True
    assert result.is_error is False


@pytest.mark.asyncio
@pytest.mark.parametrize("unattended", [False, True])
async def test_respond_permission_through_service_contract(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, unattended: bool,
) -> None:
    steps = [{
        "permission": {
            "toolCall": {"toolCallId": "call-1", "title": "Bash", "kind": "execute", "rawInput": {"command": "ls"}},
            "options": [
                {"optionId": "once", "name": "Once", "kind": "allow_once"},
                {"optionId": "reject", "name": "Reject", "kind": "reject_once"},
            ],
        },
    }]
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"], prompts=[{"steps": steps}])
    service = ProviderService(config)  # type: ignore[arg-type]
    events: list[StreamEvent] = []

    async def run() -> None:
        async for event in service.execute_streaming(_request(unattended=unattended)):
            events.append(event)

    task = asyncio.create_task(run())
    await _until(lambda: any(isinstance(event, PermissionRequestEvent) for event in events))
    asking = next(event for event in events if isinstance(event, PermissionRequestEvent))
    provider = service.provider
    assert provider is not None
    assert provider.has_permission_request(asking.request_id, asking.session_id)

    answer = await provider.respond_permission(asking.request_id, True, session_id=asking.session_id)
    await asyncio.wait_for(task, timeout=10)

    assert answer.ok is True
    outcomes = _methods(calls, "permission_outcome")
    assert outcomes == [{"outcome": {"outcome": "selected", "optionId": "once"}}]


@pytest.mark.asyncio
async def test_drain_events_yields_late_turn_result_with_origin(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, _ = _install(
        monkeypatch, tmp_path, sessions=["a"],
        after_prompt=[{"update": {**_TEXT, "content": {"type": "text", "text": "late words"}}}],
        after_prompt_delay_ms=20, spec_quiet_period_s=0.2,
    )
    service = ProviderService(config)  # type: ignore[arg-type]
    await _turn(service, _request())
    await _until(lambda: service.background_work_outstanding)

    async def first_result() -> ResultEvent:
        async for event in service.drain_events():
            if isinstance(event, ResultEvent):
                return event
        raise AssertionError("late stream ended without a result")

    late = await asyncio.wait_for(first_result(), timeout=5)
    assert late.origin == "task-notification"
    assert late.result == "late words"


@pytest.mark.asyncio
async def test_disconnect_twice_is_safe(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])
    service = ProviderService(config)  # type: ignore[arg-type]
    await _turn(service, _request())
    provider = service.provider
    assert provider is not None

    await provider.disconnect()
    await provider.disconnect()

    assert provider.is_connected is False
    assert provider.current_session_id is None


# -- persisted sessions and start failures ----------------------------------------------


@pytest.mark.asyncio
async def test_delete_session_removes_journal_without_spawning(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, _ = _install(monkeypatch, tmp_path)
    workspace: Path = config.workspace_root
    runtime = workspace / ".runtime"
    path = journal_file(runtime, "fake", "sess-9")
    SessionJournal(path).user("hi")

    async def no_spawn(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("delete_session must not spawn the agent")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", no_spawn)

    assert await FakeAcpProvider.delete_session(workspace, "sess-9", runtime_root=runtime) is True
    assert not path.exists()
    assert await FakeAcpProvider.delete_session(workspace, "sess-9", runtime_root=runtime) is None


@pytest.mark.asyncio
async def test_read_thread_returns_journal(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, _ = _install(monkeypatch, tmp_path)
    workspace: Path = config.workspace_root
    runtime = workspace / ".runtime"
    assert await FakeAcpProvider.read_thread(workspace, "sess-9", runtime_root=runtime) == {}

    journal = SessionJournal(journal_file(runtime, "fake", "sess-9"))
    journal.user("hi")
    journal.user("again")

    thread = await FakeAcpProvider.read_thread(workspace, "sess-9", runtime_root=runtime)
    assert [row["text"] for row in thread["acp_journal"]] == ["hi", "again"]


@pytest.mark.asyncio
async def test_persisted_session_follows_configured_runtime_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # Real macOS installs point CIAO_RUNTIME_ROOT outside <workspace>/.runtime; the
    # journal the turn writes and the one delete/read address must be the same file.
    config, _ = _install(monkeypatch, tmp_path, sessions=["sess-5"], prompts=[_text_turn("ok")])
    workspace: Path = config.workspace_root
    runtime = config.state_path.parent
    assert runtime != workspace / ".runtime"
    provider = FakeAcpProvider(workspace, config=config)
    try:
        await _run_turn(provider, _request())
    finally:
        await provider.disconnect()

    journal = journal_file(runtime, "fake", "sess-5")
    assert journal.exists()
    assert not journal_file(workspace / ".runtime", "fake", "sess-5").exists()

    thread = await FakeAcpProvider.read_thread(workspace, "sess-5", runtime_root=runtime)
    assert [row["text"] for row in thread["acp_journal"]][0] == "hello"

    assert await FakeAcpProvider.delete_session(workspace, "sess-5", runtime_root=runtime) is True
    assert not journal.exists()


async def _run_turn(provider: AcpProvider, request: AgentRequest) -> list[StreamEvent]:
    """Drive the provider's own ``run_streaming``: the seam every yielded event crosses."""
    return [event async for event in provider.run_streaming(request, lambda _handle: None)]


@pytest.mark.asyncio
@pytest.mark.parametrize("managed", [False, True])
async def test_crash_mid_turn_provider_yields_no_adapter_stderr(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture, managed: bool,
) -> None:
    secret = "SECRET_DIED_TOKEN_321"
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    config, _ = _install(
        monkeypatch, tmp_path, sessions=["a"],
        initialize={"mcpCapabilities": {"http": True}},
        stderr=[f"fatal {secret} while reading /Users/alice/.ssh/id_ed25519"],
        prompts=[{"steps": [{"update": _TEXT}, {"crash": True}]}],
    )
    request = _request()
    if managed:
        registry = AgentSessionRegistry()
        token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
        request = replace(request, managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry,
        ))
        original = AcpSession.open.__func__

        async def discovered(cls, *args, **kwargs):
            opened = await original(cls, *args, **kwargs)
            assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
            return opened

        monkeypatch.setattr(AcpSession, "open", classmethod(discovered))

        # EOF can precede asyncio recording the exit. Exercise the dead-process
        # branch, where the credential still points to the revoked grant.
        prompt = AcpSession.prompt

        async def prompt_after_exit(self: AcpSession, *args: Any, **kwargs: Any) -> AsyncIterator[StreamEvent]:
            async with aclosing(prompt(self, *args, **kwargs)) as stream:
                async for event in stream:
                    if isinstance(event, ResultEvent):
                        await _until(lambda: self._connection.exit_code is not None)
                    yield event

        monkeypatch.setattr(AcpSession, "prompt", prompt_after_exit)

    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, request), timeout=10)
        if managed:
            assert provider._mcp_link is not None
            assert registry.resolve(provider._mcp_link[1]) == token
            assert await registry.verify_token(token) is None
    finally:
        await provider.disconnect()

    result = events[-1]
    assert isinstance(result, ResultEvent)
    assert result.is_error is True
    assert result.result == "fake stopped unexpectedly."
    for event in events:
        assert secret not in repr(event)
        assert "/Users/alice" not in repr(event)
    assert secret in caplog.text


@pytest.mark.asyncio
async def test_unexpected_turn_exception_yields_fixed_error_and_logs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_PROMPT_FAIL_654"
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])

    async def broken_prompt(self: AcpSession, blocks: list[dict[str, Any]]) -> Any:
        raise RuntimeError(f"prompt rejected {secret} at /Users/alice/work")

    monkeypatch.setattr(AcpSession, "_run_prompt", broken_prompt)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == "fake could not complete the turn."
    assert secret not in repr(events)
    assert "/Users/alice" not in repr(events)
    assert secret in caplog.text


@pytest.mark.asyncio
async def test_failed_shell_with_four_running_agents_does_not_fail_prompt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    steps = [{"update": {
        "sessionUpdate": "tool_call", "toolCallId": f"agent-{i}", "title": "Agent",
        "status": "in_progress", "_meta": {"claudeCode": {"toolName": "Agent"}},
    }} for i in range(4)]
    steps.extend([
        {"update": {"sessionUpdate": "tool_call", "toolCallId": "shell", "title": "Bash",
                    "kind": "execute", "status": "in_progress"}},
        {"update": {"sessionUpdate": "tool_call_update", "toolCallId": "shell",
                    "status": "failed", "rawOutput": "Exit code 1"}},
        {"update": _TEXT},
    ])
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"], prompts=[{"steps": steps}])
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request())
        result = events[-1]
        assert isinstance(result, ResultEvent) and not result.is_error and result.result == "hi"
        assert sum(event.type == "tool_use" for event in events) == 5
        assert any(event.type == "tool_result" and event.is_error for event in events)
    finally:
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize(("message", "reason"), [
    ("API Error: 529 private", "The provider is overloaded (HTTP 529)."),
    ("API Error: 503 private", "The provider reported a server error (HTTP 503)."),
    ("API Error: 429 private", "The provider rate-limited the request (HTTP 429)."),
    ("Claude Code process exited with code 1\nprivate", "Claude Code exited with code 1."),
    ("API Error: Request timed out. private", "The provider request timed out."),
    ("private tool result: exit code 1", "The adapter reported an unclassified error (ACP -32603)."),
])
async def test_managed_prompt_error_without_kind(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
    message: str, reason: str,
) -> None:
    config, _ = _install(
        monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        prompts=[{"steps": [{"prompt_error": {"code": -32603, "message": message}}]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        failure = events[-1]
        assert isinstance(failure, ResultEvent) and failure.is_error and not failure.prompt_not_sent
        assert failure.result == f"fake could not complete the turn. {reason}"
        assert "rpc_code=-32603" in caplog.text and reason in caplog.text
        assert "private" not in caplog.text and token not in caplog.text
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_failure_after_streamed_answer_keeps_it_with_warning(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    """#4108: an error after the final answer streamed keeps the answer and warns."""
    private = "SECRET_AFTER_ANSWER_4110"
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        prompts=[{"steps": [
            {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "The complete answer."}}},
            {"prompt_error": {"code": -32603, "message": f"API Error: 500 {private}"}},
        ]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        kept = events[-1]
        assert isinstance(kept, ResultEvent)
        assert kept.is_error is False and kept.result == "The complete answer."
        assert kept.warning.startswith("Warning:") and "The answer is kept." in kept.warning
        assert private not in repr(events) and private not in kept.warning
        assert private not in caplog.text and token not in caplog.text
        rows = SessionJournal.read(journal_file(config.state_path.parent, "fake", "sess-1"))
        assert any(row.get("type") == "result" and row.get("warning") == kept.warning for row in rows)
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_unclassified_managed_failure_logs_safe_diagnostics(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    """No-kind failures log the stream/CLI state and redacted stderr, never message text."""
    private = "SECRET_UNCLASSIFIED_4111"
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        stderr=["adapter failed access_token=abc123secret"],
        prompts=[{"steps": [{"prompt_error": {"code": -32603, "message": f"private {private}"}}]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        failure = events[-1]
        assert isinstance(failure, ResultEvent) and failure.is_error
        assert "stream=interrupted" in caplog.text
        assert "cli=running" in caplog.text
        assert "stderr=adapter failed access_token=[redacted]" in caplog.text
        assert "private" not in caplog.text and private not in caplog.text
        assert "abc123secret" not in caplog.text and token not in caplog.text
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_managed_failure_after_commentary_only_stays_an_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """Text before a tool call is not a final answer: a failure after it stays an error."""
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        prompts=[{"steps": [
            {"update": _TEXT},
            {"update": {"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Read", "status": "in_progress"}},
            {"prompt_error": {"code": -32603, "message": "failed"}},
        ]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
        failure = events[-1]
        assert isinstance(failure, ResultEvent) and failure.is_error
        assert failure.result.startswith("fake could not complete the turn.")
    finally:
        await service.disconnect()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (RequestError.internal_error({"errorKind": "server_error"}),
         "fake could not complete the turn. The provider reported a server error."),
        (RequestError.internal_error({"errorKind": "overloaded"}),
         "fake could not complete the turn. The provider is overloaded."),
        (
            RequestError.internal_error({"errorKind": "transport_lost"}),
            "fake could not complete the turn. The agent process stopped during the turn.",
        ),
        (
            RequestError.internal_error({"errorKind": "no_result"}),
            "fake could not complete the turn. The agent ended the turn without a reply.",
        ),
        (RequestError.internal_error({"errorKind": "something_new"}), "fake could not complete the turn."),
        (TimeoutError(), "fake could not complete the turn. The turn timed out."),
        (
            # OpenCode sends the same empty auth_required error for timeouts and expired sign-ins.
            RequestError(-32000, "Authentication required: provider authentication required", {}),
            "fake could not complete the turn. Provider authentication failed. "
            "Try again. If the error persists, reconnect the provider.",
        ),
    ],
)
async def test_turn_failure_names_the_adapter_reason_without_its_message(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, error: BaseException, expected: str
) -> None:
    """#3995: the chat error says why, from the adapter's error kind, never its text."""
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])

    async def broken_prompt(self: AcpSession, blocks: list[dict[str, Any]]) -> Any:
        raise error

    monkeypatch.setattr(AcpSession, "_run_prompt", broken_prompt)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == expected


def test_opencode_lock_evidence_bounds(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import os

    from ciao.providers.acp.provider import _opencode_session_locked

    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path.resolve()))
    log = tmp_path / "opencode/log/opencode.log"
    log.parent.mkdir(parents=True)
    stamp = "2026-12-23T13:00:00.000Z"
    t = datetime.fromisoformat(stamp).timestamp()
    line = (
        f'timestamp={stamp} level=ERROR run=abcd message="Failed to drain Session" '
        'cause="effect/sql/SqlError: SQLiteError: database is locked" role=server sessionID=ses_test\n'
    )
    log.write_text(line)
    assert _opencode_session_locked("ses_test", t - 10, t + 5)
    # OpenCode 2.7.0 reported the ACP error 9.084s after the drain failed.
    assert _opencode_session_locked("ses_test", t - 400, t + 9.084)
    assert not _opencode_session_locked("ses_other", t - 400, t + 9.084)
    assert _opencode_session_locked("ses_test", t - 10, t + 15)
    assert not _opencode_session_locked("ses_test", t - 10, t + 15.01)
    assert not _opencode_session_locked("ses_test", t + 1, t + 2)
    assert not _opencode_session_locked("ses_test", t - 10, t - 1)

    log.write_text(
        f'timestamp={stamp} level=ERROR run=abcd message="request failed" '
        'cause="effect/sql/SqlError: SQLiteError: database is locked" '
        'role=server route="POST /api/session/ses_test/prompt"\n'
    )
    assert _opencode_session_locked("ses_test", t - 10, t + 5)
    assert not _opencode_session_locked("ses_test", t - 10, t + 5.01)

    log.write_text(line + "x" * 65536)
    assert not _opencode_session_locked("ses_test", t - 1, t + 1)
    log.write_text(line)
    target = log.rename(log.with_suffix(".old"))
    log.symlink_to(target)
    assert not _opencode_session_locked("ses_test", t - 1, t + 1)
    log.unlink()
    target.rename(log)

    def denied(fd: int, count: int, offset: int) -> bytes:
        raise PermissionError

    monkeypatch.setattr(os, "pread", denied)
    assert not _opencode_session_locked("ses_test", t - 1, t + 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("match", ["current", "dispatch", "other_session", "stale", "other_failure", "rate_limit"])
async def test_opencode_lock_does_not_replay_prompt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture, match: str,
) -> None:
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    log = tmp_path / "opencode/log/opencode.log"
    log.parent.mkdir(parents=True)
    run_prompt = AcpSession._run_prompt

    async def locked(self, *args, **kwargs):
        stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if match == "stale":
            stamp = "2020-01-01T00:00:00.000Z"
        session = "ses_current2" if match == "other_session" else "ses_current"
        cause = "SQLiteError: database is locked" if match != "other_failure" else "disk full"
        message = "Failed to drain Session"
        fields = f"role=server sessionID={session}"
        if match == "dispatch":
            message = "request failed"
            fields = f'http.span=5005 role=server ref=err_abcd route="POST /api/session/{session}/prompt"'
        log.write_text(
            f'timestamp={stamp} level=ERROR run=abcd message="{message}" '
            f'cause="effect/sql/SqlError: PRIVATE_LOCK_DETAIL LockTimeoutError: {cause}" {fields}\n'
        )
        return await run_prompt(self, *args, **kwargs)

    monkeypatch.setattr(AcpSession, "_run_prompt", locked)
    rpc = {
        "code": -32603, "message": "Internal error: Failed to execute statement",
        "data": {"service": "session", "errorName": "unknown"},
    }
    if match == "dispatch":
        rpc.update(message="Internal error: Internal service failure", data={"errorName": "ClientError"})
    elif match == "rate_limit":
        rpc.update(message="API Error: 429")
    config, calls = _install(
        monkeypatch, tmp_path, sessions=["ses_current"],
        initialize={"mcpCapabilities": {"http": True}},
        prompts=[{"steps": [{"prompt_error": rpc}]}],
    )
    monkeypatch.setattr(FakeAcpProvider, "spec", replace(FakeAcpProvider.spec, id="opencode"))
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="opencode")
    request = replace(_request(), provider="opencode", managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", principal.token_id, token, registry,
    ))
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, request), timeout=10)
    finally:
        await provider.disconnect()
    failure = events[-1]
    assert isinstance(failure, ResultEvent) and failure.is_error
    if match in {"current", "dispatch"}:
        assert "session database was locked" in failure.result
    elif match == "rate_limit":
        assert "HTTP 429" in failure.result
    else:
        assert "unclassified error (ACP -32603)" in failure.result
    assert not failure.prompt_not_sent and not failure.network_unavailable
    assert len(_methods(calls, "session/prompt")) == 1
    assert "PRIVATE_LOCK_DETAIL" not in failure.result + caplog.text


@pytest.mark.asyncio
async def test_unreadable_image_yields_fixed_error_without_path(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    config, _ = _install(
        monkeypatch, tmp_path, sessions=["a"], initialize={"promptCapabilities": {"image": True}},
    )
    missing = tmp_path / "vanished-picture.png"
    image = ImageAttachment(path=missing, mime_type="image/png", original_filename="pic.png")
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request(images=[image])), timeout=10)
    finally:
        await provider.disconnect()

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == "fake could not complete the turn."
    assert str(tmp_path) not in repr(events)
    assert "vanished-picture" not in repr(events)


@pytest.mark.asyncio
async def test_session_open_failure_yields_fixed_error_and_leaves_no_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_NEW_SESSION_987"
    config, _ = _install(monkeypatch, tmp_path, new_error=f"cannot create {secret} in /Users/alice/x")
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
        assert len(events) == 1
        assert isinstance(events[0], ResultEvent)
        assert events[0].is_error is True
        assert events[0].result == "fake could not complete the turn."
        assert secret not in repr(events)
        assert "/Users/alice" not in repr(events)
        assert secret in caplog.text
        assert provider.current_session_id is None
        assert provider._client.broker is None
        assert provider._client.session is None
        assert provider._connection is not None
        assert getattr(provider._connection, "_pending_session", None) is None
    finally:
        await provider.disconnect()


@pytest.mark.asyncio
async def test_meta_reload_open_failure_closes_cleanly(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_RELOAD_FAIL_111"
    config, _ = _install(monkeypatch, tmp_path, sessions=["a", "b"], initialize={"loadSession": True})
    provider = FakeAcpProvider(config.workspace_root, config=config)
    real_open = AcpSession.open
    attempts = 0

    async def flaky_open(*args: Any, **kwargs: Any) -> Any:
        nonlocal attempts
        attempts += 1
        if attempts == 2:
            raise RuntimeError(f"reload failed {secret} at /Users/alice/x")
        return await real_open(*args, **kwargs)

    monkeypatch.setattr(AcpSession, "open", flaky_open)
    try:
        FakeAcpProvider.meta = {"claudeCode": {"options": {"first": True}}}
        await _run_turn(provider, _request())
        FakeAcpProvider.meta = {"claudeCode": {"options": {"second": True}}}
        failed = await asyncio.wait_for(_run_turn(provider, _request(resume_session="a")), timeout=10)

        assert len(failed) == 1
        assert isinstance(failed[0], ResultEvent)
        assert failed[0].is_error is True
        assert failed[0].result == "fake could not complete the turn."
        assert secret not in repr(failed)
        assert "/Users/alice" not in repr(failed)
        assert secret in caplog.text
        # No half-closed provider: no live session, no broker still wired to the client.
        assert provider.current_session_id is None
        assert provider._client.broker is None
        assert provider._client.session is None

        recovered = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
        assert isinstance(recovered[-1], ResultEvent)
        assert recovered[-1].is_error is False
        assert recovered[-1].session_id == "b"
    finally:
        FakeAcpProvider.meta = {}
        await provider.disconnect()


@pytest.mark.asyncio
async def test_agent_start_error_becomes_error_result(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_STDERR_TOKEN_123"
    config, _ = _install(
        monkeypatch, tmp_path, exit_during_initialize=True,
        stderr=[f"boom {secret} while reading /Users/alice/.ssh/id_rsa"],
    )
    service = ProviderService(config)  # type: ignore[arg-type]
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")

    events = await _turn(service, _request())

    assert len(events) == 1
    event = events[0]
    assert isinstance(event, ResultEvent)
    assert event.is_error is True
    # The exit is reported as the fixed sentence, never the exit detail or the adapter output.
    assert event.result == "fake agent did not start."
    assert secret not in repr(events)
    assert "/Users/alice" not in repr(events)
    # ...and the adapter output reaches the log, so the failure stays diagnosable.
    assert "fake agent did not start" in caplog.text
    assert "exited with code 1" in caplog.text


@pytest.mark.asyncio
async def test_initialize_error_secret_and_path_never_reach_events(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "sk-live-INIT_SECRET_777"
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize_error=f"invalid API key {secret} for org Acme at /Users/alice/.cfg",
    )
    service = ProviderService(config)  # type: ignore[arg-type]

    events = await _turn(service, _request())

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == "fake agent did not start."
    assert secret not in repr(events)
    assert "/Users/alice" not in repr(events)
    # The adapter's own error text is what the log is for.
    assert secret in caplog.text
    assert "/Users/alice/.cfg" in caplog.text


@pytest.mark.asyncio
async def test_start_failure_stderr_is_redacted_in_warning_log(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    config, _ = _install(
        monkeypatch, tmp_path, exit_during_initialize=True,
        stderr=["boom access_token=abc123secret"],
    )
    service = ProviderService(config)  # type: ignore[arg-type]
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")

    events = await _turn(service, _request())

    assert events[0].result == "fake agent did not start."
    assert "abc123secret" not in caplog.text
    assert "access_token=[redacted]" in caplog.text


@pytest.mark.asyncio
async def test_unknown_provider_root_fails_loudly_instead_of_using_workspace_runtime(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])
    no_state = SimpleNamespace(workspace_root=config.workspace_root)
    provider = FakeAcpProvider(config.workspace_root, config=no_state)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == "fake could not complete the turn."
    assert "state_path" in caplog.text
    assert not (config.workspace_root / ".runtime").exists()


@pytest.mark.asyncio
async def test_late_update_after_close_is_not_routed_to_closed_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])
    provider = FakeAcpProvider(config.workspace_root, config=config)
    routed: list[AcpSession] = []
    real_on_update = AcpSession.on_update

    def recording_on_update(self: AcpSession, update: Any) -> Any:
        routed.append(self)
        return real_on_update(self, update)

    try:
        await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
        connection = provider._connection
        assert connection is not None
        # Once the session is open, the connection no longer routes updates to it on its own.
        assert getattr(connection, "_pending_session", None) is None

        await provider._close_session()
        monkeypatch.setattr(AcpSession, "on_update", recording_on_update)
        late = SimpleNamespace(model_dump=lambda **_: dict(_TEXT))
        await provider._client.session_update("a", late)
        assert routed == []
    finally:
        await provider.disconnect()




# -- session metadata reload ------------------------------------------------------------


@pytest.mark.asyncio
async def test_changed_session_meta_reloads_same_session(monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
                                                        caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="ciao.providers.acp.provider")
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"], initialize={"loadSession": True})
    service = ProviderService(config)  # type: ignore[arg-type]
    first_meta = {"claudeCode": {"options": {"disallowedTools": ["CronCreate"]}}}
    second_meta = {"claudeCode": {"options": {"disallowedTools": ["ScheduleWakeup"]}}}

    FakeAcpProvider.meta = first_meta
    await _turn(service, _request())
    FakeAcpProvider.meta = second_meta
    await _turn(service, _request(resume_session="a"))

    assert _count(calls, "initialize") == 1  # same connection
    assert _count(calls, "session/new") == 1  # same session id, never a new one
    loads = _methods(calls, "session/load")
    assert len(loads) == 1
    assert loads[0]["sessionId"] == "a"
    assert loads[0]["_meta"] == second_meta
    assert service.current_session_id == "a"
    assert "Reloading fake session a: options changed" in caplog.text


@pytest.mark.asyncio
async def test_managed_meta_reload_does_not_log_session_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO, logger="ciao.providers.acp.provider")
    config, calls = _install(monkeypatch, tmp_path, sessions=["private-session"],
                             initialize={"loadSession": True, "mcpCapabilities": {"http": True}})
    service = ProviderService(config)  # type: ignore[arg-type]
    registry = AgentSessionRegistry()
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    first, _ = registry.issue(chat_id="chat", project_id="project", workspace="work",
                              provider="fake")
    await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", "generation", first, registry)))
    FakeAcpProvider.meta = {"changed": True}
    token, _ = registry.issue(chat_id="chat", project_id="project", workspace="work",
                              provider="fake")
    caplog.clear()
    events = await _turn(service, _request(resume_session="private-session", managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", "generation", token, registry)))
    assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
    assert _count(calls, "session/load") == 1
    assert "options changed" in caplog.text
    assert "private-session" not in caplog.text and token not in caplog.text
    await service.disconnect()


@pytest.mark.asyncio
async def test_changed_session_meta_waits_for_late_turn(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    config, calls = _install(monkeypatch, tmp_path, sessions=["a"], initialize={"loadSession": True},
                             spec_quiet_period_s=30)
    service = ProviderService(config)  # type: ignore[arg-type]
    FakeAcpProvider.meta = {"claudeCode": {"options": {"a": 1}}}
    await _turn(service, _request())
    provider = service.provider
    assert provider is not None
    session = provider._session  # the open session, to start a late turn the way a background update would
    assert session is not None
    session.on_update({
        "sessionId": "a", "sessionUpdate": "agent_message_chunk",
        "content": {"type": "text", "text": "still working"},
    })
    assert provider.background_work_outstanding is True

    FakeAcpProvider.meta = {"claudeCode": {"options": {"a": 2}}}
    await _turn(service, _request(resume_session="a"))

    # The change waits: reloading now would close the late turn that is still running.
    assert _count(calls, "session/load") == 0
    assert _count(calls, "session/new") == 1

    # The next turn that starts with no late turn open applies the new options.
    await _turn(service, _request(resume_session="a"))
    loads = _methods(calls, "session/load")
    assert len(loads) == 1
    assert loads[0]["_meta"] == {"claudeCode": {"options": {"a": 2}}}


# -- registry hook ----------------------------------------------------------------------


def test_descriptor_acp_spec_resolves_module_attr(monkeypatch: pytest.MonkeyPatch) -> None:
    spec = AgentSpec(id="fake", binary="fake-binary")
    monkeypatch.setattr(sys.modules[__name__], "FAKE_SPEC", spec)
    acp_descriptor = ProviderDescriptor(
        id="fake", label="F", short_label="F", cli_label="F",
        factory_path="tests.test_acp_provider:FakeAcpProvider",
        acp_spec_path="tests.test_acp_provider:FAKE_SPEC",
    )
    plain = ProviderDescriptor(id="plain", label="P", short_label="P", cli_label="P", factory_path="x:Y")

    assert acp_descriptor.acp_spec() is spec
    assert plain.acp_spec() is None


def test_shipped_providers_that_run_over_acp() -> None:
    assert {item.id for item in provider_registry.descriptors() if item.acp_spec() is not None} == {
        "agy",
        "claude",
        "codex",
        "opencode",
    }



@pytest.mark.asyncio
async def test_unexpected_stop_log_redacts_keyword_secrets(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """The crash log keeps the stderr tail, but a ``key=value`` secret in it is redacted."""
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    config, _ = _install(
        monkeypatch, tmp_path, sessions=["a"],
        stderr=["fatal access_token=abc123secret"],
        prompts=[{"steps": [{"update": _TEXT}, {"crash": True}]}],
    )
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()

    assert events[-1].result == "fake stopped unexpectedly."
    assert "abc123secret" not in caplog.text
    assert "access_token=[redacted]" in caplog.text


@pytest.mark.asyncio
async def test_start_failure_log_redacts_keyword_secrets_in_adapter_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """The adapter's initialize error text is logged, with its ``key=value`` secrets redacted."""
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")
    config, _ = _install(
        monkeypatch, tmp_path, initialize_error="invalid login access_token=xyz987secret",
    )
    service = ProviderService(config)  # type: ignore[arg-type]

    events = await _turn(service, _request())

    assert events[0].result == "fake agent did not start."
    assert "xyz987secret" not in caplog.text
    assert "access_token=[redacted]" in caplog.text


@pytest.mark.asyncio
async def test_config_error_log_omits_adapter_text(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """A rejected config write is reported to the PWA as a status; the log names only the error's type."""
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    config, _ = _install(
        monkeypatch, tmp_path,
        config_options=[{
            "id": "model", "name": "Model", "type": "select", "currentValue": "other",
            "options": [{"value": "fake-model", "name": "Fake"}, {"value": "other", "name": "Other"}],
        }],
        config_error="rejected access_token=qqq555secret",
        prompts=[{"steps": [{"update": _TEXT}, {"stop": "end_turn"}]}],
    )
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()

    statuses = [e.status for e in events if isinstance(e, SystemStatusEvent)]
    assert statuses == ["fake could not set model."]
    assert "qqq555secret" not in caplog.text
    assert "access_token" not in caplog.text
    assert "could not set model (RequestError)" in caplog.text


# -- running background shells reach the host ------------------------------------------


@pytest.mark.asyncio
async def test_shell_count_changes_reach_the_service_hook_and_a_dead_agent_reports_zero(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The hook chain the chat rows depend on: session -> AcpProvider -> ProviderService -> host.

    The hook is installed before the provider exists, so the service hands it to the provider it
    creates, and the provider to the session it opens. When the agent process exits, the count
    is reported again and reads 0: a dead agent's shells are never seen to end.
    """
    config, _ = _install(monkeypatch, tmp_path, sessions=["sess-sh"], prompts=[_text_turn("ok")])
    service = ProviderService(config)  # type: ignore[arg-type]
    seen: list[int] = []
    service.set_shells_hook(lambda: seen.append(service.running_shells))
    try:
        await _turn(service, _request())
        provider = service.provider
        assert isinstance(provider, AcpProvider)
        session = provider._session
        assert session is not None
        session._shells.track_unpolled("call-1", command="sleep 60")
        session._shells.track_unpolled("call-2", command="sleep 61")
        session._report_shells()
        assert seen == [2]
        assert service.running_shells == 2

        connection = provider._connection
        assert connection is not None
        connection._process.kill()
        await _until(lambda: len(seen) == 2, timeout=10)
        assert seen == [2, 0]
        assert provider.running_shells == 0
        # The session still tracks both: the count is 0 because the connection is not alive.
        assert session.running_shells == 2
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_running_shells_is_zero_once_the_connection_is_not_alive(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, _ = _install(monkeypatch, tmp_path)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    provider._session = SimpleNamespace(running_shells=3)  # type: ignore[assignment]
    provider._connection = SimpleNamespace(alive=True)  # type: ignore[assignment]
    assert provider.running_shells == 3
    provider._connection = SimpleNamespace(alive=False)  # type: ignore[assignment]
    assert provider.running_shells == 0
    provider._connection = None
    assert provider.running_shells == 0


def _as_managed_adapter(monkeypatch: pytest.MonkeyPatch) -> None:
    """Run the installed fake spec as if it were the pinned claude-agent-acp adapter."""
    import dataclasses

    assert FAKE_SPEC is not None
    spec = dataclasses.replace(FAKE_SPEC, binary="claude-agent-acp", args=(*FAKE_SPEC.args,))
    monkeypatch.setattr(sys.modules[__name__], "FAKE_SPEC", spec)
    monkeypatch.setattr(FakeAcpProvider, "spec", spec, raising=False)


@pytest.mark.asyncio
async def test_a_start_during_the_adapter_install_says_so_and_waits(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from ciao import adapter_install
    from ciao.providers.acp import connection as connection_module

    config, _ = _install(monkeypatch, tmp_path)
    _as_managed_adapter(monkeypatch)
    installed = threading.Event()
    launches: list[str] = []

    def launch(name: str) -> list[str]:
        launches.append(name)
        if not installed.is_set():
            raise adapter_install.AdapterInstalling("being installed")
        return [sys.executable]

    monkeypatch.setattr(adapter_install, "install_in_progress", lambda name: not installed.is_set())
    monkeypatch.setattr(connection_module, "launch_argv", launch)
    monkeypatch.setattr(connection_module, "_INSTALL_POLL_S", 0.01)
    monkeypatch.setattr(connection_module, "_GAVE_UP", {})
    service = ProviderService(config)  # type: ignore[arg-type]
    stream = service.execute_streaming(_request())
    try:
        first = await asyncio.wait_for(anext(stream), timeout=5)
        assert isinstance(first, SystemStatusEvent)
        assert first.status == "Setting up Fake, one moment."

        # The turn is now blocked on the install: it keeps polling and yields nothing more.
        following = asyncio.ensure_future(anext(stream))
        await _until(lambda: len(launches) >= 3)
        assert not following.done(), "the turn went on before the install finished"

        installed.set()
        events = [await asyncio.wait_for(following, timeout=10)]
        events += [event async for event in stream]
    finally:
        await stream.aclose()

    assert not any(isinstance(event, SystemStatusEvent) for event in events)
    assert isinstance(events[-1], ResultEvent)
    assert events[-1].is_error is False


@pytest.mark.asyncio
async def test_an_adapter_that_is_not_ready_says_why_in_the_result(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from ciao import adapter_install
    from ciao.providers.acp import connection as connection_module

    config, _ = _install(monkeypatch, tmp_path)
    _as_managed_adapter(monkeypatch)
    sentence = "The ACP adapter claude-agent-acp 0.120.1 is not installed for Ciaobot yet. npm was not found on this machine."

    def launch(name: str) -> list[str]:
        raise adapter_install.AdapterNotReady(sentence)

    monkeypatch.setattr(adapter_install, "install_in_progress", lambda name: False)
    monkeypatch.setattr(connection_module, "launch_argv", launch)
    service = ProviderService(config)  # type: ignore[arg-type]

    events = await _turn(service, _request())

    assert len(events) == 1
    assert isinstance(events[0], ResultEvent)
    assert events[0].is_error is True
    assert events[0].result == f"fake agent did not start: {sentence}"


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (RuntimeError("private /Users/alice detail"), "RuntimeError"),
        (RequestError(-32603, "private detail", {"errorName": "provider.chatgpt-limit"}), "RequestError:provider.chatgpt-limit"),
        (RequestError(-32603, "x", {"codexErrorInfo": "usage limit; rm -rf /"}), "RequestError:usagelimitrm-rf"),
        (RequestError(-32603, "x", {"errorName": 7}), "RequestError"),
        (RequestError(-32603, "x", {"errorName": "!" * 64 + "provider.auth"}), "RequestError:provider.auth"),
        (RequestError(-32603, "x", {"errorName": "a" * 100}), "RequestError:" + "a" * 64),
        (RequestError(-32603, "x", {"errorName": "\n%\x1b", "errorKind": "rate_limit"}), "RequestError:rate_limit"),
        (RequestError(-32603, "x", {"errorName": "ünïcode"}), "RequestError:ncode"),
        (RequestError(-32603, "x", None), "RequestError"),
        (RequestError.auth_required({}), "RequestError:auth_required"),
        (RequestError(-32000, "x", {"errorKind": "rate_limit"}), "RequestError:rate_limit"),
    ],
)
def test_error_kind_names_failure_without_message(exc: BaseException, expected: str) -> None:
    from ciao.providers.acp.provider import _error_kind

    assert _error_kind(exc) == expected


@pytest.mark.asyncio
async def test_managed_turn_reuses_the_process_while_background_work_runs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # A person's next turn must not respawn the agent: that would kill the
    # background shell it still runs. The new grant is linked to the
    # process's fixed credential instead.
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
                             sessions=["sess-1"], prompts=[_text_turn("first"), _text_turn("second")])
    service = ProviderService(config)  # type: ignore[arg-type]
    registry = AgentSessionRegistry()
    original = AcpSession.open.__func__
    credentials: list[str] = []

    async def discovered(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, *args, **kwargs)
        credentials.append(kwargs["managed_mcp"].bearer)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    first, first_principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", first_principal.token_id, first, registry)))
    assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
    credential, = credentials
    assert credential != first and registry.resolve(credential) == ""
    assert await registry.verify_token(first) is None
    session = service.provider._session
    monkeypatch.setattr(AcpSession, "background_shells_running", property(lambda self: True))
    assert service.background_work_outstanding and not service.native_followups_unsettled

    second, second_principal = registry.issue(
        chat_id="chat", project_id="project", workspace="work", provider="fake", fresh=True,
    )
    events = await _turn(service, _request(
        "next", resume_session=session.session_id, managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", second_principal.token_id, second, registry,
        ),
    ))
    assert isinstance(events[-1], ResultEvent) and not events[-1].is_error, events[-1]
    assert _count(calls, "initialize") == 1 and _count(calls, "session/prompt") == 2
    assert service.provider._session is session and credentials == [credential]
    # Both turns' grants are closed when their turns end; the credential
    # resolves to nothing usable between turns.
    assert registry.resolve(credential) == ""
    assert await registry.verify_token(second) is None
    await service.disconnect()
    assert registry.resolve(credential) == credential


@pytest.mark.asyncio
async def test_a_managed_turn_failing_after_link_unlinks_the_credential(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
                             sessions=["sess-1"], prompts=[_text_turn("never")])
    service = ProviderService(config)  # type: ignore[arg-type]
    registry = AgentSessionRegistry()
    seen: list[str] = []

    async def failing_open(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        seen.append(kwargs["managed_mcp"].bearer)
        raise ManagedMcpError("Managed MCP session attachment failed.")

    monkeypatch.setattr(AcpSession, "open", classmethod(failing_open))
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
        "http://127.0.0.1:123/mcp", principal.token_id, token, registry)))
    assert isinstance(events[-1], ResultEvent) and events[-1].is_error
    credential, = seen
    # The process is gone, its credential no longer resolves, and the grant is closed.
    assert service.provider._connection is None and service.provider._mcp_link is None
    assert registry.resolve(credential) == credential
    assert await registry.verify_token(token) is None
    assert _count(calls, "session/prompt") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("agent", ["fake", "claude"])
@pytest.mark.parametrize("pending", [None, "shell", "unread"])
async def test_a_refused_credential_respawns_only_an_idle_process(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, agent: str, pending: str | None,
) -> None:
    """Neither the respawn nor Claude's discovery reconnect may discard running work or an unread completion (#4193)."""
    config, calls = _install(monkeypatch, tmp_path, initialize={"mcpCapabilities": {"http": True}},
                             sessions=["sess-1", "sess-2"], prompts=[_text_turn("first"), _text_turn("second")])
    monkeypatch.setattr(FakeAcpProvider, "spec", replace(FakeAcpProvider.spec, id=agent))
    service = ProviderService(config)  # type: ignore[arg-type]
    registry = AgentSessionRegistry()
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):  # type: ignore[no-untyped-def]
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    scope = dict(chat_id="chat", project_id="project", workspace="work", provider="fake")
    try:
        first, first_principal = registry.issue(**scope)
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", first_principal.token_id, first, registry)))
        assert isinstance(events[-1], ResultEvent) and not events[-1].is_error
        session = service.provider._session
        connection = service.provider._connection
        credential = service.provider._mcp_link[1]
        assert registry.note_rejected(credential) and registry.link_rejected(credential)

        async def next_turn() -> tuple[ResultEvent, str]:
            token, principal = registry.issue(**scope, fresh=True)
            events = await _turn(service, _request(
                "next", resume_session=session.session_id, managed_mcp=ManagedMcpAttachment(
                    "http://127.0.0.1:123/mcp", principal.token_id, token, registry,
                ),
            ))
            assert isinstance(events[-1], ResultEvent)
            return events[-1], token

        if pending:
            with monkeypatch.context() as patch:
                if pending == "shell":
                    patch.setattr(AcpSession, "background_shells_running", property(lambda self: True))
                else:
                    patch.setattr(session, "_late_followups_pending", True)
                    assert not service.provider.background_work_outstanding
                patch.setattr("ciao.providers.acp.provider._MANAGED_MCP_DISCOVERY_TIMEOUT_S", 0)
                result, rejected_grant = await next_turn()
                assert result.is_error and result.prompt_not_sent
                assert result.result == (
                    f"{agent} could not complete the turn. Managed MCP discovery timed out after a refused request. "
                    "The session was kept open for background work. The prompt was not sent."
                )
                assert not result.network_unavailable
                assert await registry.verify_token(rejected_grant) is None
                assert _count(calls, "initialize") == 1 and _count(calls, "session/prompt") == 1
                assert service.provider._connection is connection and service.provider._session is session
                assert registry.resolve(credential) == rejected_grant and registry.link_rejected(credential)
                assert session.late_followups_pending == (pending == "unread")
        result, _ = await next_turn()
        assert not result.is_error
        assert _count(calls, "initialize") == 2 and _count(calls, "session/prompt") == 2
        assert service.provider._mcp_link[1] != credential
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_unclassified_managed_failure_after_chunk_logs_stream_interrupted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    """A prompt error raised after a streamed chunk logs stream=interrupted, not stream=ended."""
    private = "SECRET_INTERRUPTED_4111"
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        prompts=[{"steps": [
            {"update": _TEXT},
            {"prompt_error": {"code": -32603, "message": f"private {private}"}},
        ]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry,
        )))
        kept = events[-1]
        assert isinstance(kept, ResultEvent)
        assert kept.is_error is False and kept.result == "hi"
        assert "The answer is kept." in kept.warning
        assert "stream=interrupted" in caplog.text
        assert "stream=ended" not in caplog.text
        assert private not in caplog.text and token not in caplog.text
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_unclassified_managed_failure_after_finished_stream_logs_stream_ended(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    """An error after ResultEvent arrived still logs stream=ended."""
    config, _ = _install(
        monkeypatch, tmp_path,
        initialize={"mcpCapabilities": {"http": True}}, sessions=["sess-1"],
        prompts=[{"steps": [{"update": _TEXT}]}],
    )
    registry = AgentSessionRegistry()
    token, principal = registry.issue(chat_id="chat", project_id="project", workspace="work", provider="fake")
    original = AcpSession.open.__func__
    raised = False

    def fail_after_result(_completed: bool) -> None:
        nonlocal raised
        if not raised:
            raised = True
            raise RuntimeError("post-stream boom")

    async def discovered(cls, *args, **kwargs):
        opened = await original(cls, *args, **kwargs)
        assert registry.mark_discovered(kwargs["managed_mcp"].bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discovered))
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.provider")
    service = ProviderService(config)  # type: ignore[arg-type]
    try:
        events = await _turn(service, _request(managed_mcp=ManagedMcpAttachment(
            "http://127.0.0.1:123/mcp", principal.token_id, token, registry,
            on_turn_end=fail_after_result,
        )))
        assert raised is True
        kept = events[-1]
        assert isinstance(kept, ResultEvent)
        assert kept.is_error is False and kept.result == "hi"
        assert "The answer is kept." in kept.warning
        assert "stream=ended" in caplog.text
        assert "stream=interrupted" not in caplog.text
        assert "post-stream boom" not in caplog.text and token not in caplog.text
    finally:
        await service.disconnect()


@pytest.mark.asyncio
async def test_unclassified_failure_stderr_redacts_before_truncating(tmp_path: Path) -> None:
    """A secret straddling the 2000-char stderr cutoff must be redacted before slicing."""
    from acp.exceptions import RequestError
    from ciao.providers.acp.provider import _unclassified_failure_details

    # Spaces keep line 1 from matching _OPAQUE_BLOB_RE; line 2 is a 48-char opaque token.
    # Both raw (1980 + 1) and flattened (1980 + 3) lengths place the 2000-char cutoff inside the secret.
    prefix = ("err " * 494) + "err!"
    assert len(prefix) == 1980
    secret = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijkl"
    assert len(secret) == 48

    class _FakeConn:
        exit_code = None

        def stderr_tail(self, lines: int = 5) -> str:
            return f"{prefix}\n{secret}"

    details = await _unclassified_failure_details(
        RequestError(-32603, "boom"),
        connection=_FakeConn(),  # type: ignore[arg-type]
        session_id="",
        workspace_root=tmp_path,
        phase="prompt",
        stream_ended=False,
        connection_alive=True,
    )
    assert f"stderr={prefix} | [redacted]" in details
    assert secret[:17] not in details
    assert "stream=interrupted" in details
