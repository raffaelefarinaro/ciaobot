"""`CiaoControlPlane.chat_reload`: restart a chat's provider so changed tools load."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.control_plane import AgentPrincipal, CiaoControlPlane, ControlPlaneError
from ciao.agent_surface import AgentDispatcher
from ciao.mcp_server import CiaoMcpService
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.project_chats import ProjectChatManager


class _FakeProvider:
    background_work_outstanding = False
    background_activity_age = 0.0

    def __init__(self) -> None:
        self.disconnected = False

    async def disconnect(self) -> None:
        self.disconnected = True


def _setup(tmp_path: Path):
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    pcm = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )
    plane = CiaoControlPlane(
        config, project_chat_manager=pcm, schedule_manager=SimpleNamespace()
    )
    project = pcm.create_project("2026-q2-reload-cp", workspace="work")
    return pcm, plane, project


def _principal(chat_id: str, project_id: str) -> AgentPrincipal:
    return AgentPrincipal(
        token_id="t",
        chat_id=chat_id,
        project_id=project_id,
        workspace="work",
        provider="claude",
    )


async def test_own_chat_with_a_foreground_stream_arms_the_reload(tmp_path: Path) -> None:
    pcm, plane, project = _setup(tmp_path)
    chat = pcm.create_chat(project.project_id, title="own")
    gate = asyncio.Event()
    entered = asyncio.Event()

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        entered.set()
        await gate.wait()
        return
        yield

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    stream = pcm.start_stream(chat.chat_id, "initial")
    # A reload asked by the live turn itself arrives after the turn has
    # entered the provider, so the drive's pre-entry slot is already released.
    await asyncio.wait_for(entered.wait(), timeout=5)

    result = plane.chat_reload(_principal(chat.chat_id, project.project_id), "")

    assert result["data"]["reload"] == "after_turn"
    assert stream.reload_continue is True
    gate.set()


@pytest.mark.parametrize("unattended", [False, True])
async def test_mcp_reload_keeps_plan_scope_and_busy_guards(tmp_path: Path, unattended: bool) -> None:
    pcm, plane, project = _setup(tmp_path)
    chat = pcm.create_chat(project.project_id, title="own")
    service = CiaoMcpService(plane.config)
    service.bind(plane)
    dispatcher = AgentDispatcher(service)

    def grant(*, unattended: bool) -> str:
        token, _ = service.registry.issue(
            chat_id=chat.chat_id, project_id=project.project_id,
            workspace="work", provider="claude", fresh=True,
        )
        assert service.registry.mark_discovered(token)
        assert service.registry.begin_execution(token, unattended=unattended)
        return token

    token = grant(unattended=unattended)
    chat.mode = "plan"
    status, result = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 422 and result["error"]["code"] == "plan_mode_read_only"
    chat.mode = "auto"
    status, result = await dispatcher.dispatch(token, "chat_reload", {"chat_id": "missing"})
    assert status == 422 and result["error"]["code"] == "chat_not_found"
    provider = _FakeProvider()
    provider.background_work_outstanding = True
    pcm._providers[chat.chat_id] = provider  # type: ignore[assignment]
    status, result = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 422 and result["error"]["code"] == "chat_busy"
    provider.background_work_outstanding = False
    chat.pending_question = '{"request_id": "q-1"}'
    status, result = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 422 and result["error"]["code"] == "chat_busy"


async def test_busy_chat_is_refused(tmp_path: Path) -> None:
    pcm, plane, project = _setup(tmp_path)
    chat = pcm.create_chat(project.project_id, title="busy")
    provider = _FakeProvider()
    provider.background_work_outstanding = True
    pcm._providers[chat.chat_id] = provider  # type: ignore[assignment]

    with pytest.raises(ControlPlaneError) as exc:
        plane.chat_reload(_principal(chat.chat_id, project.project_id), chat.chat_id)
    assert exc.value.code == "chat_busy"


async def test_another_idle_chat_has_its_provider_popped(tmp_path: Path) -> None:
    pcm, plane, project = _setup(tmp_path)
    caller = pcm.create_chat(project.project_id, title="caller")
    other = pcm.create_chat(project.project_id, title="other")
    provider = _FakeProvider()
    pcm._providers[other.chat_id] = provider  # type: ignore[assignment]

    result = plane.chat_reload(_principal(caller.chat_id, project.project_id), other.chat_id)
    await asyncio.sleep(0.05)

    assert result["data"]["reload"] == "next_turn"
    assert other.chat_id not in pcm._providers
    assert provider.disconnected is True


async def test_another_active_chat_is_refused(tmp_path: Path) -> None:
    pcm, plane, project = _setup(tmp_path)
    caller = pcm.create_chat(project.project_id, title="caller")
    other = pcm.create_chat(project.project_id, title="other")
    pcm.active_chat_ids = lambda: {other.chat_id}  # type: ignore[method-assign]

    with pytest.raises(ControlPlaneError) as exc:
        plane.chat_reload(_principal(caller.chat_id, project.project_id), other.chat_id)
    assert exc.value.code == "chat_busy"


async def test_unknown_chat_is_not_found(tmp_path: Path) -> None:
    _, plane, project = _setup(tmp_path)
    with pytest.raises(ControlPlaneError) as exc:
        plane.chat_reload(_principal("chat-x", project.project_id), "missing")
    assert exc.value.code == "chat_not_found"


async def test_mcp_reload_uses_existing_foreground_lifecycle(tmp_path: Path) -> None:
    pcm, plane, project = _setup(tmp_path)
    chat = pcm.create_chat(project.project_id, title="own")
    service = CiaoMcpService(plane.config)
    service.bind(plane)
    token, _ = service.registry.issue(
        chat_id=chat.chat_id, project_id=project.project_id,
        workspace="work", provider="claude",
    )
    dispatcher = AgentDispatcher(service)
    assert service.registry.mark_discovered(token)
    status, result = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 422 and result["error"]["code"] == "execution_unverified"
    assert service.registry.begin_execution(token, unattended=False)

    gate = asyncio.Event()
    entered = asyncio.Event()

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        entered.set()
        await gate.wait()
        return
        yield

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    stream = pcm.start_stream(chat.chat_id, "initial")
    await asyncio.wait_for(entered.wait(), timeout=5)
    status, result = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 200 and result["data"]["reload"] == "after_turn"
    assert stream.reload_continue
    service.registry.revoke(token)
    status, _ = await dispatcher.dispatch(token, "chat_reload", {})
    assert status == 401
    gate.set()


@pytest.mark.parametrize("result_only", [False, True])
async def test_an_attended_self_reload_does_not_refill_the_turn_budget(tmp_path: Path, monkeypatch, result_only) -> None:
    """The hidden continuation after a self-reload gets a new grant but the same turn's budget."""
    from ciao.control_plane import MAX_TURN_STARTS_PER_RUN
    from ciao.models import ResultEvent
    from tests.test_chat_stop_force_close import _RealPathProviderService

    pcm, plane, project = _setup(tmp_path)
    config = pcm._config
    config.persist_workspace_registry()
    chat = pcm.create_chat(project.project_id, provider="claude", mode="auto")
    target = pcm.create_chat(project.project_id, provider="claude", mode="auto")
    service = pcm._mcp_service = CiaoMcpService(config)
    service.bind(plane)
    dispatcher = AgentDispatcher(service)
    observed: list[list[str]] = []
    resumes = []

    async def no_pop(_chat_id: str) -> str:
        return "reloaded"  # the scripted provider stays; the next turn still gets a fresh grant

    monkeypatch.setattr(pcm, "reload_provider", no_pop)

    async def execute(request):
        resumes.append(request.resume_session)
        attachment = request.managed_mcp
        assert attachment is not None and not request.unattended
        token = attachment.bearer
        assert service.registry.mark_discovered(token)
        assert service.registry.begin_execution(token, unattended=False)
        if request.on_prompt_written:
            request.on_prompt_written()

        async def call(name, args):
            result = (await dispatcher.dispatch(token, name, args))[1]
            return "OK" if result.get("ok") else result["error"]["code"]

        arm = {"chat_id": target.chat_id, "action": "set", "prompt": "job"}
        if not observed:
            codes = [await call("chat_retry", arm) for _ in range(MAX_TURN_STARTS_PER_RUN)]
            codes.append(await call("chat_reload", {}))
        else:
            codes = [await call("chat_retry", arm)]
        observed.append(codes)
        yield ResultEvent(type="result", result="Done", session_id="sess-native" if result_only else "")

    pcm._providers[chat.chat_id] = _RealPathProviderService(chat, execute, asyncio.Event())
    if result_only:
        pcm._providers[chat.chat_id].provider.current_session_id = ""
    stream = pcm.start_stream(chat.chat_id, "Reload your tools and carry on.")
    for _ in range(200):
        if len(observed) >= 2 and stream.done:
            break
        await asyncio.sleep(0.01)
    assert observed[0] == ["OK"] * MAX_TURN_STARTS_PER_RUN + ["OK"], observed
    assert resumes == [None, "sess-native"] and chat.session_id == "sess-native"
    assert observed[1:] == [["turn_start_limit"]], observed


@pytest.mark.parametrize("early_update", [False, True])
@pytest.mark.parametrize("change", [None, "model", "session_id", "thinking_level"])
async def test_self_reload_with_agent_resolved_model(tmp_path, monkeypatch, early_update, change):
    from ciao.models import ResultEvent, SystemStatusEvent
    from tests.test_chat_stop_force_close import _RealPathProviderService

    pcm, plane, project = _setup(tmp_path)
    pcm._mcp_service = CiaoMcpService(pcm._config)
    pcm._mcp_service.bind(plane)
    chat = pcm.create_chat(project.project_id, provider="claude", mode="auto", title="Reload")
    chat.model = ""
    resumes = []

    async def execute(request):
        resumes.append((request.resume_session, chat.model))
        if len(resumes) == 1:
            assert pcm.arm_reload_continuation(chat.chat_id)
            if early_update:
                yield SystemStatusEvent(type="system", status="Ready")
                assert chat.session_id == "sess-native"
            if change:
                setattr(chat, change, "concurrent")
        yield ResultEvent(type="result", result="Done", session_id="sess-native", effective_model="sonnet")

    pcm._providers[chat.chat_id] = _RealPathProviderService(chat, execute, asyncio.Event())

    async def reload_provider(chat_id):
        return "reloaded"

    monkeypatch.setattr(pcm, "reload_provider", reload_provider)
    pcm.start_stream(chat.chat_id, "Reload your tools.")
    await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 5)
    if change:
        assert resumes == [(None, "")]
        assert getattr(chat, change) == "concurrent"
        assert chat.model == ("concurrent" if change == "model" else "")
        if change != "session_id":
            assert chat.session_id == ("sess-native" if early_update else "")
    else:
        assert resumes == [(None, ""), ("sess-native", "sonnet")]
        assert chat.session_id == "sess-native" and chat.model == "sonnet"
