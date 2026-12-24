"""The Ciaobot core reaches ACP chats once per session, in the stable block (#3137, A4).

Non-ACP drivers keep sending the core as a system prompt, so their capsule
carries none of it.
"""

from __future__ import annotations

import dataclasses
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from ciao import provider_registry
from ciao.core_prompt import managed_mcp_core
from ciao.models import AgentRequest, ContextCompactedEvent, ResultEvent
from ciao.mcp_server import CiaoMcpService
from ciao.web.chat_broker import ChatStream
from ciao.web.chat_streaming import ChatStreaming, ChatStreamingHost, StreamOutcome
from tests.test_chat_streaming_boundary import _DriveHost
from tests.test_context_capsule import _make_manager


def _as_acp(monkeypatch: pytest.MonkeyPatch, provider: str) -> None:
    """Make ``provider`` look like an ACP provider to the registry; nothing is spawned."""
    real_get = provider_registry.get

    def fake_get(name: str):  # type: ignore[no-untyped-def]
        descriptor = real_get(name)
        if name == provider and descriptor is not None:
            return dataclasses.replace(descriptor, acp_spec_path="ciao.providers.acp.spec:UNUSED")
        return descriptor

    monkeypatch.setattr(provider_registry, "get", fake_get)


def test_normal_request_attaches_a_fresh_managed_mcp_grant(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    manager._config.pwa_port = 18443
    manager._mcp_service = CiaoMcpService(manager._config)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    request = manager.build_agent_request(chat, prompt="hello")
    assert request.managed_mcp is not None
    assert request.managed_mcp.url == "http://127.0.0.1:18443/agent/mcp"
    assert manager._mcp_service.registry.principal_for_token(
        request.managed_mcp.bearer
    ).chat_id == chat.chat_id
    next_request = manager.build_agent_request(chat, prompt="again")
    assert next_request.managed_mcp is not None
    assert next_request.managed_mcp.generation != request.managed_mcp.generation
    assert manager._mcp_service.registry.revoke(request.managed_mcp.bearer)
    assert manager._mcp_service.registry.principal_for_token(
        next_request.managed_mcp.bearer
    ) is not None
    probe = manager.build_agent_request(chat, prompt="probe", require_mcp=False)
    assert probe.managed_mcp is None


def test_archive_offer_and_dismissal_reach_resumed_turns_only_as_current_context(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Party", workspace="work")
    chat = manager.create_chat(project.project_id)
    _commit_first_turn(manager, chat)
    stream = ChatStream(prompt_text="No, not now")
    manager._broker.register(chat.chat_id, stream)
    offered = "An archive suggestion was offered"
    dismissed = "Archive suggestion dismissed for this chat"
    reminder = "Before replying: if the user’s final deliverable"
    assert reminder in manager._build_prompt_prefix(chat)
    assert "proposals or recommendations the user has not decided on" in manager._build_prompt_prefix(chat)
    assert reminder not in manager._build_prompt_prefix(chat, unattended=True)
    stream.background = True
    assert reminder not in manager._build_prompt_prefix(chat)
    stream.background = False
    assert offered not in manager._build_prompt_prefix(chat)
    stream.previous_archive_suggestion = True
    assert offered in manager._build_prompt_prefix(chat)
    assert reminder not in manager._build_prompt_prefix(chat)
    assert offered not in manager._build_prompt_prefix(chat, unattended=True)
    chat.archive_suggestion_dismissed = True
    prefix = manager._build_prompt_prefix(chat)
    assert dismissed in prefix and offered not in prefix
    assert reminder not in prefix
    assert "honor explicit archive requests" in prefix
    assert not manager._needs_stable_context(chat)
    assert dismissed not in manager._stable_context_prefix(chat)


def test_candidate_core_changes_restored_session_guidance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    _as_acp(monkeypatch, chat.provider)
    with monkeypatch.context() as old_core:
        old_core.setattr("ciao.core_prompt.managed_mcp_core", lambda: "an older core")
        _commit_first_turn(manager, chat)
        assert not manager._needs_stable_context(chat)
    assert manager._needs_stable_context(chat)
    prefix = manager._build_prompt_prefix(chat)
    assert "<ciaobot_managed_tools>" in prefix
    assert "<ciaobot_cli_reference>" not in prefix
    assert "ciao vault search" not in prefix
    assert "ciao task list" not in prefix
    assert "Only the user marks a task done" in prefix
    assert "Never route around permission checks" in prefix
    assert "schedule {action:'draft'}" in prefix
    assert "A prompt update does not run the routine" in prefix
    assert "regardless of how the turn started" in prefix
    assert "<ciaobot_managed_tools>" in manager._stable_context_prefix(chat)


def test_candidate_request_keeps_guidance_in_stable_capsule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    manager._mcp_service = CiaoMcpService(manager._config)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    _as_acp(monkeypatch, chat.provider)
    request = manager.build_agent_request(chat, prompt="hello")
    assert request.prompt.startswith("[CIAO_CONTEXT_BEGIN]")
    assert "<ciaobot_managed_tools>" in request.injected_context_prefix
    assert "If one is unavailable, report the blocker." in request.prompt
    assert "agent CLI" not in request.prompt
    assert "ciao task-rules" in request.prompt
    assert "<ciaobot_cli_reference>" not in request.prompt
    _commit_first_turn(manager, chat)
    second = manager.build_agent_request(chat, prompt="again")
    assert "<ciaobot_managed_tools>" not in second.prompt
    assert "<ciaobot_managed_tools>" in second.stable_context_prefix


def _commit_first_turn(manager, chat, session_id: str = "ses_1") -> None:  # type: ignore[no-untyped-def]
    """Send the first turn's capsule and record it as delivered in ``session_id``."""
    chat.session_id = session_id
    manager._build_prompt_prefix(chat)
    digest = manager._stable_context_marker(chat)[0]
    manager._commit_context_marker(chat, SimpleNamespace(context_digest=digest), session_id)


def test_acp_chat_first_turn_prompt_starts_with_context_and_core(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    _as_acp(monkeypatch, chat.provider)

    prefix = manager._build_prompt_prefix(chat)

    assert prefix.startswith("[CIAO_CONTEXT_BEGIN]")
    # The core is the first stable fact, ahead of the workspace line.
    assert "<ciao-context>\n" + managed_mcp_core() in prefix
    assert prefix.index(managed_mcp_core()) < prefix.index("workspace=work")


def test_acp_chat_second_turn_omits_core(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    _as_acp(monkeypatch, chat.provider)
    _commit_first_turn(manager, chat)

    prefix = manager._build_prompt_prefix(chat)

    assert "today=" in prefix
    assert managed_mcp_core() not in prefix


def test_editing_the_core_resends_the_stable_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    _as_acp(monkeypatch, chat.provider)
    monkeypatch.setattr("ciao.core_prompt.managed_mcp_core", lambda: "core a")
    _commit_first_turn(manager, chat)
    assert not manager._needs_stable_context(chat)

    monkeypatch.setattr("ciao.core_prompt.managed_mcp_core", lambda: "core b")

    assert manager._needs_stable_context(chat)


def test_non_acp_chat_capsule_has_no_core(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    # Every shipped provider runs over ACP now, so a non-ACP chat is one whose id no descriptor registers.
    chat.provider = "unregistered-agent"

    prefix = manager._build_prompt_prefix(chat)

    assert "workspace=work" in prefix
    assert managed_mcp_core() not in prefix


@pytest.mark.asyncio
async def test_context_compacted_event_resets_marker(tmp_path: Path) -> None:
    """The drive loop forgets the stable-context marker when the agent compacts mid-turn."""
    host = _DriveHost(
        [
            ContextCompactedEvent(type="context_compacted"),
            ResultEvent(type="result", result="done"),
        ],
        tmp_path,
    )
    host.chat.context_digest = "digest"
    host.chat.context_session_id = "ses_1"
    host._providers["chat-1"] = SimpleNamespace(
        provider=SimpleNamespace(current_session_id="ses_1")
    )
    host._notify_question = lambda *_a, **_k: None  # type: ignore[attr-defined]
    host._notify_permission = lambda *_a, **_k: None  # type: ignore[attr-defined]
    streaming = ChatStreaming(cast(ChatStreamingHost, host))
    stream = ChatStream(prompt_text="hello")
    host._broker.register("chat-1", stream)

    await streaming.drive(
        chat_id="chat-1",
        project_id="project-1",
        prompt="hello",
        images=None,
        turn_index=None,
        chat_meta=host.chat,
        stream=stream,
        is_retry=False,
        unattended=False,
    )

    assert host.chat.context_digest == ""
    assert host.chat.context_session_id == ""


@pytest.mark.asyncio
async def test_compaction_between_turns_resets_marker(tmp_path: Path) -> None:
    """A compaction the agent reports between turns clears the marker the same way."""
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.context_digest = "digest"
    chat.context_session_id = "ses_1"

    class _Service:
        provider = None
        background_work_outstanding = False

        async def drain_events(self):  # type: ignore[no-untyped-def]
            yield ContextCompactedEvent(type="context_compacted")

    manager._providers[chat.chat_id] = _Service()  # type: ignore[assignment]
    await manager._streaming.drain_between_turns(chat.chat_id, project.project_id)

    assert chat.context_digest == ""
    assert chat.context_session_id == ""


@pytest.mark.asyncio
async def test_context_compacted_event_survives_the_turns_result(tmp_path: Path) -> None:
    """Through the real drive_stream: a compaction event alone keeps the marker cleared.

    No status line precedes the event, so only the ContextCompactedEvent branch
    can mark the turn compacted. Without it the ResultEvent re-commits the
    marker for a session whose stable context was just compacted away.
    """
    manager = _make_manager(tmp_path)
    project = manager.create_project("Ciaobot", workspace="work")
    chat = manager.create_chat(project.project_id)
    chat.context_digest = "digest"
    chat.context_session_id = "ses_1"
    request = AgentRequest(
        prompt="Continue.", model=chat.model, mode=chat.mode, provider=chat.provider,
        context_digest="digest",
    )

    class _Service:
        """Provider service: the session id and the real streaming generator."""

        provider = SimpleNamespace(current_session_id="ses_1")
        current_session_id = "ses_1"
        background_work_outstanding = False

        async def execute_streaming(self, request):  # type: ignore[no-untyped-def]
            del request
            yield ContextCompactedEvent(type="context_compacted")
            yield ResultEvent(type="result", result="done", is_error=False)

    manager._providers[chat.chat_id] = _Service()  # type: ignore[assignment]
    outcome = StreamOutcome()
    async for _event in manager._streaming.drive_stream(
        chat_id=chat.chat_id, request=request, outcome=outcome
    ):
        pass

    assert outcome.response_text == "done"
    assert chat.context_digest == ""
    assert chat.context_session_id == ""
