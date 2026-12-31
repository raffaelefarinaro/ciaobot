"""A turn that fails before its prompt reaches the agent.

Incident: a Mac woke after a day asleep and the catch-up fired eight missed
schedules in the same second, before the network was usable. Each ACP
``session/new`` failed (``phase=session_new``), the result was the opaque
"claude could not complete the turn.", nothing retried, and the error card's
Retry stayed disabled because recovery needs a session to "continue".

Covered here:
- which pre-agent failures are network failures (narrow classification),
- the provider flags them (``prompt_not_sent`` / ``network_unavailable``),
- the engine arms the existing network retry for an unattended run (schedule
  row "retrying") and the connection retry for a person's turn, and arms
  nothing for any other failure,
- a failure that never reached the agent is re-sent by Retry
  (``resend_failed``), never "continued".
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from acp.exceptions import RequestError
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.models import ChatContext, ResultEvent, SystemStatusEvent
from ciao.providers import reachability
from ciao.providers.acp.provider import pre_agent_failure_cause
from ciao.providers.acp.session import ManagedMcpError
from ciao.schedules import ScheduleManager, ScheduleStore
from tests.test_acp_provider import FakeAcpProvider, _install, _request, _run_turn
from tests.test_chat_retry import _consume, _make_manager


# -- classification -----------------------------------------------------------


def _internal(message: str = "Internal error", data: Any = None) -> RequestError:
    return RequestError(-32603, message, data)


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        # Node and the SDKs name the network cause in the error's details.
        (_internal(data={"details": "getaddrinfo ENOTFOUND api.anthropic.com"}), "network"),
        (_internal(data={"details": "connect ECONNREFUSED 127.0.0.1:443"}), "network"),
        (_internal(data={"details": "TypeError: fetch failed"}), "network"),
        (_internal(data={"details": "getaddrinfo EAI_AGAIN api.anthropic.com"}), "network"),
        (_internal(data={"details": "connect ENETUNREACH"}), "network"),
        (_internal("API Error: Unable to connect to API (ECONNRESET)"), "network"),
        # Not the network: the account, the login, the request.
        (_internal(data={"details": "Invalid API key · Please run /login"}), "other"),
        (_internal(data={"details": "OAuth token has been revoked"}), "other"),
        (_internal(data={"details": "rate limit exceeded"}), "other"),
        (_internal(data={"errorKind": "rate_limit", "details": "ECONNRESET"}), "other"),
        (_internal(data={"details": "usage limit reached"}), "other"),
        (RequestError(-32000, "Authentication required", {"details": "fetch failed"}), "other"),
        (RequestError(-32602, "Invalid params", {"details": "ENOTFOUND"}), "other"),
        (RequestError(-32002, "Resource not found"), "other"),
        # A local failure is never the network.
        (ManagedMcpError("Managed MCP discovery failed."), "other"),
        (FileNotFoundError("missing image"), "other"),
        (ConnectionResetError("pipe"), "other"),
        # Names no cause: the caller probes the endpoint.
        (_internal(data={"details": "Query closed before response received"}), "unknown"),
        (_internal(), "unknown"),
        (_internal(data={"details": "Request timed out"}), "unknown"),
        (TimeoutError(), "unknown"),
    ],
)
def test_pre_agent_failure_cause(exc: BaseException, expected: str) -> None:
    assert pre_agent_failure_cause(exc, connection_alive=True) == expected


def test_a_dead_adapter_is_never_a_network_failure() -> None:
    exc = _internal(data={"details": "getaddrinfo ENOTFOUND api.anthropic.com"})
    assert pre_agent_failure_cause(exc, connection_alive=False) == "other"
    assert pre_agent_failure_cause(TimeoutError(), connection_alive=False) == "other"


def test_provider_endpoints() -> None:
    assert reachability.provider_endpoint("claude") == "https://api.anthropic.com/"
    assert reachability.provider_endpoint("codex") == "https://api.openai.com/"
    assert reachability.provider_endpoint("agy") == "https://daily-cloudcode-pa.googleapis.com/"
    assert reachability.provider_endpoint("opencode", "anthropic/claude-sonnet-4-5") == "https://api.anthropic.com/"
    assert reachability.provider_endpoint("opencode", "ollama-cloud/kimi") is None
    assert reachability.provider_endpoint("opencode", "") is None
    assert reachability.provider_endpoint("fake") is None


async def test_endpoint_reachable_reads_any_http_answer_as_reachable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def answers(self: httpx.AsyncClient, url: str, **_: Any) -> httpx.Response:
        return httpx.Response(404)

    monkeypatch.setattr(httpx.AsyncClient, "head", answers)
    assert await reachability.endpoint_reachable("https://api.example.test/") is True

    async def refuses(self: httpx.AsyncClient, url: str, **_: Any) -> httpx.Response:
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(httpx.AsyncClient, "head", refuses)
    assert await reachability.endpoint_reachable("https://api.example.test/") is False

    async def stalls(self: httpx.AsyncClient, url: str, **_: Any) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out")

    monkeypatch.setattr(httpx.AsyncClient, "head", stalls)
    assert await reachability.endpoint_reachable("https://api.example.test/") is False


# -- the provider's result ----------------------------------------------------


async def _failed_session_new(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *, reachable: bool | None = None, **error: Any,
) -> ResultEvent:
    config, _ = _install(monkeypatch, tmp_path, new_error="boom", **error)
    probes: list[str] = []

    async def probe(provider: str, model: str = "", **_: Any) -> bool | None:
        probes.append(provider)
        return reachable

    monkeypatch.setattr(reachability, "provider_reachable", probe)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()
    assert len(events) == 1 and isinstance(events[0], ResultEvent)
    return events[0]


async def test_session_new_network_error_is_flagged(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    result = await _failed_session_new(
        monkeypatch, tmp_path, new_error_code=-32603,
        new_error_data={"details": "getaddrinfo ENOTFOUND api.anthropic.com"},
    )
    assert result.is_error and result.prompt_not_sent and result.network_unavailable
    assert result.result == "fake could not reach its provider: the network is unavailable. The turn did not run."


async def test_named_network_cause_is_local_when_the_endpoint_answers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    # A refused connection in session/new can be a local MCP server or proxy.
    result = await _failed_session_new(
        monkeypatch, tmp_path, reachable=True, new_error_code=-32603,
        new_error_data={"details": "connect ECONNREFUSED 127.0.0.1:8080"},
    )
    assert result.prompt_not_sent and not result.network_unavailable


async def test_opaque_session_new_error_is_network_only_when_the_endpoint_is_down(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    down = await _failed_session_new(
        monkeypatch, tmp_path, reachable=False, new_error_code=-32603,
        new_error_data={"details": "Query closed before response received"},
    )
    assert down.prompt_not_sent and down.network_unavailable

    up = await _failed_session_new(
        monkeypatch, tmp_path, reachable=True, new_error_code=-32603,
        new_error_data={"details": "Query closed before response received"},
    )
    assert up.prompt_not_sent and not up.network_unavailable
    assert up.result == "fake could not complete the turn."


@pytest.mark.parametrize("may_timeout", [False, True])
async def test_auth_error_at_session_new_is_not_a_network_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, may_timeout: bool,
) -> None:
    monkeypatch.setattr(FakeAcpProvider, "auth_required_may_timeout", may_timeout)
    result = await _failed_session_new(
        monkeypatch, tmp_path, reachable=False, new_error_code=-32000,
        new_error_data={"details": "fetch failed"},
    )
    assert result.prompt_not_sent and not result.network_unavailable
    assert result.retryable_setup_auth is may_timeout


@pytest.mark.parametrize(("unsent", "recovery"), [
    (False, "none"), (True, "retry"), (True, "unrelated"), (True, "denied"),
])
async def test_opencode_schedule_only_replays_auth_failure_before_submission(
    tmp_path: Path, unsent: bool, recovery: str,
) -> None:
    pcm = _make_manager(tmp_path)
    store = ScheduleStore(tmp_path / ".runtime")
    pcm.schedule_store = store
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Brief", provider="opencode")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model=chat.model, chat_id=0,
        frequency="daily", web_chat_id=chat.chat_id, workspace="personal",
    )
    entry.last_run_chat_id = chat.chat_id
    store.replace(entry)

    async def fail(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="Authentication required", is_error=True,
                          prompt_not_sent=unsent, retryable_setup_auth=True)

    pcm.stream_chat = fail
    result = await pcm.dispatch_schedule(entry, entry.prompt, chat.model, "auto", "opencode")
    if not unsent:
        assert result["status"] == "error"
        assert chat.retry_status != "pending"
        return
    assert result["status"] == "retrying"
    assert chat.retry_kind == "auth" and chat.retry_prompt == "brief"

    async def recover(chat_id, prompt, **kwargs):
        if recovery == "denied":
            yield SystemStatusEvent(type="system", status="Approval denied", denied_tool="Write")
        yield ResultEvent(type="result", result="brief ready", is_error=False)

    pcm.stream_chat = recover
    if recovery == "unrelated":
        stream = pcm.start_stream(chat.chat_id, "What time is it?")
    else:
        stream = pcm.try_chat_retry_now(chat.chat_id)
    assert stream is not None
    await _consume(stream)
    assert store.get(entry.schedule_id).last_status == ("ok" if recovery == "retry" else "error")


async def test_prompt_phase_failure_is_not_flagged_unsent(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from ciao.providers.acp.session import AcpSession

    config, _ = _install(monkeypatch, tmp_path, sessions=["a"])

    async def broken_prompt(self: AcpSession, blocks: list[dict[str, Any]]) -> Any:
        raise _internal(data={"details": "getaddrinfo ENOTFOUND api.anthropic.com"})

    monkeypatch.setattr(AcpSession, "_run_prompt", broken_prompt)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()
    result = events[-1]
    assert isinstance(result, ResultEvent) and result.is_error
    # The prompt may have reached the agent: neither flag, so no replay.
    assert not result.prompt_not_sent and not result.network_unavailable


# -- the engine's reaction ----------------------------------------------------


def _network_failure(chat_model: str) -> ResultEvent:
    return ResultEvent(
        type="result", result="claude could not reach its provider: the network is unavailable. The turn did not run.",
        session_id=None, is_error=True, effective_model=chat_model, usage={}, quota={},
        prompt_not_sent=True, network_unavailable=True,
    )


def _unsent_failure(chat_model: str) -> ResultEvent:
    return ResultEvent(
        type="result", result="claude could not complete the turn.", session_id=None, is_error=True,
        effective_model=chat_model, usage={}, quota={}, prompt_not_sent=True,
    )


async def test_unattended_network_failure_arms_the_network_retry(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield _network_failure(chat.model)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "daily digest", unattended=True)), timeout=10)

    updated = pcm.get_chat(chat.chat_id)
    assert updated.retry_status == "pending"
    assert updated.retry_kind == "network"
    assert updated.retry_prompt == "daily digest"
    assert updated.retry_interval_seconds == 600
    pcm.stop_chat_retry(chat.chat_id)


async def test_unattended_network_retry_keeps_the_turns_images(tmp_path: Path) -> None:
    from ciao.models import ImageAttachment

    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield _network_failure(chat.model)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    images = [ImageAttachment(path=tmp_path / "shot.png", mime_type="image/png", original_filename="shot.png")]
    await asyncio.wait_for(
        _consume(pcm.start_stream(chat.chat_id, "describe", images=images, unattended=True)), timeout=10,
    )
    assert chat.retry_kind == "network"
    assert chat.retry_image_refs == ["shot.png"]
    pcm.stop_chat_retry(chat.chat_id)


async def test_network_failure_on_a_network_retry_turn_counts_toward_the_cap(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    assert pcm.arm_network_retry(chat.chat_id, "daily digest") == "armed"
    prompts: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        prompts.append(prompt)
        yield _network_failure(chat.model)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    for attempt in (1, 2, 3):
        stream = pcm.try_chat_retry_now(chat.chat_id)
        assert stream is not None
        await asyncio.wait_for(_consume(stream), timeout=10)
        if attempt < 3:
            assert chat.retry_status == "pending"
            assert chat.retry_attempts == attempt
    assert prompts == ["daily digest"] * 3
    # The third failed replay hit the cap: the retry stops and the run fails.
    assert chat.retry_status == "stopped"


async def test_attended_network_failure_arms_a_connection_retry_with_the_original_prompt(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    chat.session_id = "sess-old"

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield _network_failure(chat.model)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "summarise the inbox")), timeout=10)

    updated = pcm.get_chat(chat.chat_id)
    assert updated.retry_status == "pending"
    assert updated.retry_kind == "connection"
    assert updated.retry_prompt == "summarise the inbox"
    assert updated.retry_unattended is False
    pcm.stop_chat_retry(chat.chat_id)


async def test_non_network_unsent_failure_arms_nothing_and_offers_a_resend(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    chat.session_id = "sess-old"

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield _unsent_failure(chat.model)

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "daily digest", unattended=True)), timeout=10)

    updated = pcm.get_chat(chat.chat_id)
    assert updated.retry_status == ""
    assert updated.failure_resend == {"prompt": "daily digest", "images": [], "unattended": True}
    payload = updated.to_dict()
    assert payload["resend_eligible"] is True
    # Even with a session, "continue" would answer a turn the agent never saw.
    assert payload["recovery_eligible"] is False
    reloaded = _make_manager(tmp_path).get_chat(chat.chat_id)
    assert reloaded.failure_resend == updated.failure_resend


@pytest.mark.parametrize("native_error", [False, True], ids=["announced-success", "error"])
async def test_unsent_failure_remains_retryable_after_native_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, native_error: bool,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="retry after native drain")
    chat.session_id = "sess-old"
    sent: list[str] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        sent.append(prompt)
        if len(sent) == 1:
            yield _unsent_failure(chat.model)
        else:
            yield ResultEvent(type="result", result="The replay succeeded.", session_id=chat.session_id)

    monkeypatch.setattr(pcm, "stream_chat", fake_stream_chat)
    published: list[dict] = []
    pushes: list[tuple] = []
    monkeypatch.setattr(pcm._events, "publish", published.append)
    monkeypatch.setattr(pcm, "_schedule_push", lambda *args: pushes.append(args))

    prompt = "Summarise the inbox."
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, prompt)), timeout=10)
    failure_id = chat.failure_id
    assert failure_id and chat.to_dict()["resend_eligible"]
    failed_response, failed_error = chat.last_response, chat.last_error
    published.clear()
    pushes.clear()
    native_result = "The earlier background task finished." if not native_error else "The earlier task failed."

    class FakeProvider:
        can_drain = True
        background_work_outstanding = False

        async def drain_events(self):
            yield ResultEvent(
                type="result", result=native_result, session_id=chat.session_id, is_error=native_error,
                origin="task-notification", wake_notice="An earlier background task returned.",
            )

    pcm._providers[chat.chat_id] = FakeProvider()  # type: ignore[assignment]
    await pcm._drain_between_turns(chat.chat_id, project.project_id)

    [done] = [event for event in published if event["type"] == "chat_streaming_done"]
    assert done["is_error"] is native_error
    ready = [event["snippet"] for event in published if event["type"] == "chat_result_ready"]
    assert ready == ([] if native_error else [native_result])
    assert [push[2] for push in pushes] == ready
    history = pcm._transcripts._load_current(ChatContext.for_web(chat.chat_id), chat.provider)
    assert any(turn["response"] == native_result for turn in history["turns"])

    reloaded = _make_manager(tmp_path).get_chat(chat.chat_id)
    assert reloaded is not None
    for stored in (chat, reloaded):
        assert stored.to_dict()["resend_eligible"]
        assert stored.failure_id == failure_id
        assert stored.failure_resend == {"prompt": prompt, "images": [], "unattended": False, "human_input": True}
        assert (stored.last_response_status, stored.last_response, stored.last_error) == (
            "error", failed_response, failed_error,
        )

    replay = pcm.resend_failed_turn(chat.chat_id, failure_id)
    assert replay is not None
    await asyncio.wait_for(_consume(replay), timeout=10)
    assert sent == [prompt, prompt]
    assert chat.last_response_status == "success"
    assert not chat.to_dict()["resend_eligible"]


async def test_a_failure_after_the_prompt_was_sent_offers_no_resend(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    chat.session_id = "sess-old"

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ResultEvent(
            type="result", result="claude could not complete the turn.", session_id="sess-old",
            is_error=True, effective_model=chat.model, usage={}, quota={},
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "task")), timeout=10)
    payload = pcm.get_chat(chat.chat_id).to_dict()
    assert payload["resend_eligible"] is False
    assert payload["recovery_eligible"] is True


def _retry_client(pcm) -> TestClient:
    from ciao.web.routes_api import chat_retry

    app = Starlette(routes=[Route("/chats/{chat_id}/retry", chat_retry, methods=["POST"])])
    app.state.project_chat_manager = pcm
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize("ambiguous", [False, True])
def test_resend_failed_route_replays_the_original_request(tmp_path: Path, ambiguous: bool) -> None:
    sent: list[tuple[str, dict]] = []

    async def scenario() -> None:
        pcm = _make_manager(tmp_path)
        project = pcm.create_project("retry", workspace="personal")
        chat = pcm.create_chat(project.project_id, title="net")

        async def failing(chat_id, prompt, images=None, **_kwargs):
            if ambiguous:
                yield ResultEvent(type="result", result="Provider authentication failed.", is_error=True)
                return
            yield _unsent_failure(chat.model)

        pcm.stream_chat = failing  # type: ignore[assignment]
        await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "daily digest")), timeout=10)
        failure_id = chat.failure_id
        assert failure_id and chat.to_dict()["resend_eligible"] is not ambiguous
        assert chat.to_dict()["replay_eligible"] is ambiguous
        assert chat.retry_status != "pending"
        if ambiguous:
            assert _make_manager(tmp_path).get_chat(chat.chat_id).to_dict()["replay_eligible"]
            assert pcm.resend_failed_turn(chat.chat_id, failure_id) is None
            chat.session_id = "changed"
            assert pcm.resend_failed_turn(chat.chat_id, failure_id, confirm_replay=True) is None
            chat.session_id = ""

        async def succeeding(chat_id, prompt, images=None, **kwargs):
            sent.append((prompt, kwargs))
            yield ResultEvent(
                type="result", result="digest", session_id="sess-new", is_error=False,
                effective_model=chat.model, usage={}, quota={},
            )

        pcm.stream_chat = succeeding  # type: ignore[assignment]
        stale_manager = _make_manager(tmp_path)
        transport = httpx.ASGITransport(app=_retry_client(pcm).app)
        url = f"/chats/{chat.chat_id}/retry"
        body = {"action": "confirm_replay" if ambiguous else "resend_failed", "failure_id": failure_id}
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.post(url, json=body | {"failure_id": "other"})).status_code == 409
            assert (await client.post(url, json=body | {"prompt": "x"})).status_code == 400
            assert (await client.post(url, json=body)).status_code == 200
        assert chat.retry_status != "pending"  # A crash must not leave an hourly duplicate.
        assert stale_manager.resend_failed_turn(chat.chat_id, failure_id, confirm_replay=ambiguous) is None
        stream = pcm._broker.get(chat.chat_id)
        assert stream is not None
        events = await asyncio.wait_for(_consume(stream), timeout=10)
        echo = next(e for e in events if e.get("type") == "user_echo")
        assert echo["origin"] == "retry"
        assert chat.retry_status == ""
        assert chat.last_response_status == "success"
        assert chat.to_dict()["resend_eligible"] is False

    asyncio.run(scenario())
    assert [prompt for prompt, _ in sent] == ["daily digest"]


def test_continue_recovery_is_refused_for_a_request_that_never_reached_the_agent(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    chat.session_id, chat.last_error, chat.last_response_status, chat.failure_id = "sess", "failed", "error", "failure"
    chat.failure_resend = {"prompt": "daily digest", "images": [], "unattended": True}
    pcm._save()
    response = _retry_client(pcm).post(
        f"/chats/{chat.chat_id}/retry", json={"action": "continue_recovery_now", "failure_id": "failure"},
    )
    assert response.status_code == 409
    assert response.json()["code"] == "resend_required"
    assert chat.retry_status != "pending"


@pytest.mark.parametrize("policy", ["manual", "auto"])
@pytest.mark.parametrize("superseded", [False, True])
@pytest.mark.parametrize("unsent", [False, True])
async def test_retrying_a_failed_schedule_settles_only_its_own_run(
    tmp_path: Path, superseded: bool, unsent: bool, policy: str,
) -> None:
    from unittest.mock import AsyncMock

    pcm = _make_manager(tmp_path)
    pcm._schedule_run_needs_user = AsyncMock(return_value=False)
    pcm.archive_chat = AsyncMock(return_value=None)
    store = ScheduleStore(tmp_path / ".runtime")
    pcm.schedule_store = store
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus",
        chat_id=0, frequency="daily", web_project_id=project.project_id, workspace="personal", archive_policy=policy,
    )
    cid = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert cid
    entry.last_run_chat_id = cid
    entry.last_dispatch_id = "2026-12-14#original"
    entry.last_status = "running"
    store.replace(entry)

    async def failing(chat_id, prompt, **kwargs):
        if unsent:
            yield _unsent_failure("opus")
        else:
            yield ResultEvent(type="result", result="provider failed", session_id="session", is_error=True,
                              effective_model="opus", usage={}, quota={})

    pcm.stream_chat = failing
    await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=cid)
    assert store.get(entry.schedule_id).last_status == "error"
    if superseded:
        newer = store.get(entry.schedule_id)
        newer.last_run_chat_id = "another-chat"
        newer.last_dispatch_id = "2026-12-15#next"
        store.replace(newer)

    async def succeeding(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="brief ready", session_id="new", is_error=False,
                          effective_model="opus", usage={}, quota={})

    pcm.stream_chat = succeeding
    chat = pcm._chats[cid]
    if unsent:
        stream = pcm.resend_failed_turn(cid, chat.failure_id)
    else:
        chat.session_id = "session"
        pcm._save()
        assert pcm.schedule_continue_recovery(
            cid, chat.session_id, chat.last_error, chat.user_turn_count, chat.failure_id, manual=True,
        )
        stream = pcm.try_chat_retry_now(cid)
    assert stream is not None
    assert store.get(entry.schedule_id).last_status == ("error" if superseded else "retrying")
    await _consume(stream)
    assert pcm._chats[cid].last_response_status == "success"
    stored = store.get(entry.schedule_id)
    assert stored.last_status == ("error" if superseded else "ok")
    assert stored.last_completed_on == ("" if superseded else "2026-12-14")
    if policy == "auto" and not superseded:
        pcm._schedule_run_needs_user.assert_awaited_once()
        assert pcm._schedule_run_needs_user.await_args.args[1].final_text == "brief ready"
        pcm.archive_chat.assert_awaited_once()
    else:
        pcm._schedule_run_needs_user.assert_not_awaited()
        pcm.archive_chat.assert_not_awaited()


@pytest.mark.parametrize("case", [
    "exact", "different", "newer", "failed", "fixed", "repeat", "archive", "archive-other", "archive-denied",
    "silent", "empty",
])
async def test_manual_resend_of_failed_schedule(tmp_path: Path, case: str) -> None:
    store = ScheduleStore(tmp_path / ".runtime")
    pcm = _make_manager(tmp_path, schedule_store=store)
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus", chat_id=0, frequency="daily",
        web_project_id=project.project_id, workspace="personal",
    )
    cid = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert cid
    entry.last_run_chat_id = cid
    entry.last_dispatch_id = "2026-12-14#original"
    entry.last_dispatched_at = "2026-12-14T08:00:00Z"
    entry.last_status = "running"
    if case == "fixed":
        entry.web_chat_id = cid
        entry.web_project_id = None
    store.replace(entry)

    async def failing(chat_id, prompt, **kwargs):
        yield _unsent_failure("opus")

    pcm.stream_chat = failing
    await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=cid)
    assert store.get(entry.schedule_id).last_status == "error"

    if case == "repeat":
        await _consume(pcm.start_stream(cid, entry.prompt))
        assert store.get(entry.schedule_id).last_status == "error"

    async def replying(chat_id, prompt, **kwargs):
        if case == "archive-denied":
            yield SystemStatusEvent(type="system", status="Denied", denied_tool="Bash")
        if case == "newer":
            row = store.get(entry.schedule_id)
            row.last_dispatch_id = "2026-12-15#newer"
            store.replace(row)
        yield ResultEvent(type="result", result="" if case in {"silent", "empty"} else "reply",
                          silent=case == "silent", is_error=case == "failed")

    pcm.stream_chat = replying
    prompt = "other" if case in {"different", "archive-other"} else entry.prompt
    await _consume(pcm.start_stream(cid, prompt))
    if case.startswith("archive"):
        if case == "archive-denied":
            assert pcm._chats[cid].last_response_status == "success"
            assert store.get(entry.schedule_id).last_status == "error"
        # Simulate an install predating live recovery.
        row = store.get(entry.schedule_id)
        row.last_status = "error"
        row.last_completed_on = ""
        store.replace(row)
        chat = pcm._chats[cid]
        chat.archived = True
        pcm._unlink_chat_images(chat)
        assert chat.user_turn_count == 0
        if case != "archive-denied":
            chat.schedule_prompt_digest = ""
        folder = pcm._config.chats_root("personal") / cid / chat.provider
        folder.mkdir(parents=True, exist_ok=True)
        chat.archive_path = str(folder / "run.md")
        chat.user_turn_timings["0"]["sent_at"] = entry.last_dispatched_at
        (tmp_path / chat.archive_path).write_text("".join(
            f"## Turn {i}\n- Images: 0\n### {'Notice' if i == 1 else 'User'}\n```text\n{text}\n```\n### Assistant\n```text\n{answer}\n```\n"
            for i, text, answer in [(1, entry.prompt, "failed"), (2, prompt, "reply")]
        ))
        pcm._save()
        _make_manager(tmp_path, schedule_store=store)
    stored = store.get(entry.schedule_id)
    recovered = case in {"exact", "repeat", "archive", "silent"}
    assert stored.last_status == ("ok" if recovered else "error")
    assert stored.last_completed_on == ("2026-12-14" if recovered else "")


@pytest.mark.parametrize("already_served", [False, True])
@pytest.mark.parametrize("interruption", ["none", "restart", "chat-save-only", "stop"])
async def test_failed_network_retry_armed_during_classification_preserves_slot_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, already_served: bool, interruption: str,
) -> None:
    store = ScheduleStore(tmp_path / ".runtime")
    pcm = _make_manager(tmp_path, schedule_store=store)
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", timezone_name="UTC", prompt="brief", model="opus",
        chat_id=0, frequency="daily", web_project_id=project.project_id,
        workspace="personal", archive_policy="auto",
    )
    entry.created_at = "2026-09-01T00:00:00Z"
    entry.last_completed_on = "2026-09-02" if already_served else "2026-09-01"
    store.replace(entry)
    manager = ScheduleManager(store=store, prepare_chat=pcm.prepare_schedule_chat)
    await manager.tick(now=datetime(2026, 9, 2, 8, tzinfo=UTC))
    running = store.get(entry.schedule_id)
    chat = pcm.get_chat(running.last_run_chat_id)
    restarting = interruption in {"restart", "chat-save-only"}

    async def reply(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="done", is_error=False)

    async def classify(entry, outcome, *, chat_id):
        provisional = store.get(entry.schedule_id)
        assert pcm.arm_network_retry(chat_id, entry.prompt) == "armed"
        if interruption == "chat-save-only":
            # Crash between the chat registry commit and schedule handoff.
            store.replace(provisional)
        if restarting:
            raise asyncio.CancelledError
        if interruption == "stop":
            pcm.stop_chat_retry(chat_id)
        return False

    pcm.stream_chat = reply
    monkeypatch.setattr(pcm, "_schedule_run_needs_user", classify)
    dispatch = pcm.dispatch_schedule(
        running, running.prompt, "opus", "auto", "claude", target_chat_id=chat.chat_id,
    )
    if restarting:
        with pytest.raises(asyncio.CancelledError):
            await dispatch
        pcm._cancel_retry_task(chat.chat_id)
        store = ScheduleStore(tmp_path / ".runtime")
        pcm = _make_manager(tmp_path, schedule_store=store)
        assert pcm.get_chat(chat.chat_id).retry_status == "pending"
        assert store.get(entry.schedule_id).last_status == "retrying"
        assert await ScheduleManager(store=store).catch_up(now=datetime(2026, 9, 2, 8, 20, tzinfo=UTC)) == []
        assert store.get(entry.schedule_id).last_status == "retrying"
    else:
        result = await dispatch
        assert result["status"] == ("error" if interruption == "stop" else "retrying")

    async def fail(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="failed", is_error=True)

    if interruption != "stop":
        pcm.stream_chat = fail
        stream = pcm.try_chat_retry_now(chat.chat_id)
        assert stream is not None
        await _consume(stream)
    failed = store.get(entry.schedule_id)
    assert failed.last_status == "error"
    restarted = ScheduleManager(store=ScheduleStore(tmp_path / ".runtime"))
    fired = await restarted.catch_up(now=datetime(2026, 9, 2, 8, 37, tzinfo=UTC))
    assert fired == ([] if already_served else [entry.schedule_id])
    assert failed.last_completed_on == entry.last_completed_on


def test_schedule_run_that_fails_before_the_agent_waits_as_retrying(tmp_path: Path) -> None:
    async def scenario():
        pcm = _make_manager(tmp_path)
        store = ScheduleStore(tmp_path / ".runtime")
        pcm.schedule_store = store
        project = pcm.create_project("Holder", workspace="personal")
        chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
        entry = store.create(
            daily_time_utc="08:00", prompt="brief", model="opus",
            chat_id=0, frequency="daily", web_chat_id=chat.chat_id, workspace="personal",
        )

        async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
            yield _network_failure(chat.model)

        pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
        result = await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
        stored = store.get(entry.schedule_id)
        retry = (chat.retry_status, chat.retry_kind, chat.retry_prompt)
        pcm.stop_chat_retry(chat.chat_id)
        return result, stored, retry

    result, stored, retry = asyncio.run(scenario())
    assert result["status"] == "retrying"
    assert stored is not None and stored.last_status == "retrying"
    assert retry == ("pending", "network", "brief")


@pytest.mark.parametrize(
    ("provider", "model", "env"),
    [
        ("claude", "", {"ANTHROPIC_BASE_URL": "https://gateway.internal/"}),
        ("claude", "", {"CLAUDE_CODE_USE_BEDROCK": "1"}),
        ("claude", "", {"CLAUDE_CODE_USE_VERTEX": "1"}),
        ("codex", "", {"OPENAI_BASE_URL": "https://proxy.internal/v1"}),
        ("opencode", "anthropic/claude-sonnet-4-5", {"ANTHROPIC_BASE_URL": "https://gateway.internal/"}),
    ],
)
def test_a_custom_endpoint_is_not_probed(provider: str, model: str, env: dict[str, str]) -> None:
    assert reachability.provider_endpoint(provider, model, env=env) is None
    assert reachability.provider_endpoint(provider, model, env={}) is not None


async def test_custom_endpoint_never_makes_an_opaque_failure_a_network_one(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    config, _ = _install(
        monkeypatch, tmp_path, new_error="boom", new_error_code=-32603,
        new_error_data={"details": "Query closed before response received"}, provider_id="claude",
    )
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://gateway.internal/")
    probed: list[str] = []

    async def head(self: httpx.AsyncClient, url: str, **_: Any) -> httpx.Response:
        probed.append(url)
        raise httpx.ConnectError("down")

    monkeypatch.setattr(httpx.AsyncClient, "head", head)
    provider = FakeAcpProvider(config.workspace_root, config=config)
    try:
        events = await asyncio.wait_for(_run_turn(provider, _request()), timeout=10)
    finally:
        await provider.disconnect()
    result = events[-1]
    assert isinstance(result, ResultEvent) and result.prompt_not_sent
    assert not result.network_unavailable
    assert probed == []


def test_resend_is_not_offered_on_a_queue_draft(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net")
    chat.last_error, chat.last_response_status, chat.failure_id = "failed", "error", "failure"
    chat.failure_resend = {"prompt": "x", "images": [], "unattended": False}
    assert chat.to_dict()["resend_eligible"] is True
    chat.memory_draft = ("workspace", "draft-1")
    assert chat.to_dict()["resend_eligible"] is False


@pytest.mark.parametrize("unsent", [False, True])
async def test_a_handover_after_a_failure_lets_the_new_agent_run_the_request(
    tmp_path: Path, unsent: bool,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net", provider="claude", model="opus")
    chat.session_id = "sess-old"
    sent: list[tuple[str, str]] = []

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        sent.append((chat.provider, prompt))
        failed = len(sent) == 1
        yield ResultEvent(
            type="result", result="Provider authentication failed." if failed else "Done.",
            session_id=chat.session_id or "sess-new", is_error=failed, prompt_not_sent=failed and unsent,
            effective_model=chat.model, usage={}, quota={},
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "task")), timeout=10)
    failure_id = chat.failure_id
    assert chat.to_dict()["recovery_eligible"] is not unsent

    # The saved request survives a restart between the failure and the handover.
    stored = _make_manager(tmp_path).get_chat(chat.chat_id)
    assert stored is not None
    assert (stored.failure_request, stored.failure_resend) == (chat.failure_request, chat.failure_resend)

    pcm.handover_chat(chat.chat_id, provider="opencode", model="openai/gpt-5.6")
    payload = chat.to_dict()
    assert payload["failure_id"] == failure_id
    assert (payload["resend_eligible"], payload["replay_eligible"]) == (unsent, not unsent)
    assert payload["recovery_eligible"] is False
    assert len(sent) == 1

    # A request that may have run still needs the person's confirmation.
    assert pcm.resend_failed_turn(chat.chat_id, failure_id, confirm_replay=unsent) is None
    stream = pcm.resend_failed_turn(chat.chat_id, failure_id, confirm_replay=not unsent)
    assert stream is not None
    await asyncio.wait_for(_consume(stream), timeout=10)
    assert sent == [("claude", "task"), ("opencode", "task")]
    assert chat.last_response_status == "success"
    assert not chat.failure_request and not chat.failure_resend


async def test_a_handover_after_a_success_offers_nothing_to_run(tmp_path: Path) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("retry", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="net", provider="claude", model="opus")

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        yield ResultEvent(type="result", result="Done.", session_id="sess-old")

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    await asyncio.wait_for(_consume(pcm.start_stream(chat.chat_id, "task")), timeout=10)
    pcm.handover_chat(chat.chat_id, provider="opencode", model="openai/gpt-5.6")
    payload = chat.to_dict()
    assert not (payload["resend_eligible"] or payload["replay_eligible"] or payload["recovery_eligible"])
