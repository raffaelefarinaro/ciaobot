from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.routing import WebSocketRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from ciao.web.auth import SESSION_COOKIE
from ciao.web.routes_chat import ws_events


class _IdleSubscription:
    def close(self) -> None:
        pass

    async def __aiter__(self):
        await asyncio.Event().wait()
        yield  # pragma: no cover


def _events_app() -> Starlette:
    app = Starlette(routes=[WebSocketRoute("/ws/events", ws_events)])
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    app.state.config = SimpleNamespace()
    app.state.project_chat_manager = SimpleNamespace(
        active_stream_chat_ids=lambda: [],
        get_chat=lambda _cid: None,
        chat_pin_states={},
        chat_action_states={},
        running_shells_by_chat=lambda: {},
        running_agents_by_chat=lambda: {},
        stalled_turns_by_chat=lambda: {},
        pending_result_chat_ids=lambda: [],
        events=SimpleNamespace(attach=_IdleSubscription),
    )
    return app


def _signed_client(app: Starlette) -> TestClient:
    client = TestClient(app)
    client.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
    return client


def test_ws_requires_session() -> None:
    client = TestClient(_events_app())
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/events"):
            pass


def test_ws_accepts_session_cookie() -> None:
    app = _events_app()
    client = TestClient(app)
    client.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
    with client.websocket_connect("/ws/events") as ws:
        assert ws.receive_json()["type"] == "snapshot"


def test_ws_rejects_cross_origin() -> None:
    client = TestClient(_events_app())
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            "/ws/events", headers={"Origin": "http://evil.example"}
        ):
            pass


def test_ws_rejects_a_scheme_mismatch() -> None:
    """The handshake's origin has to carry the engine's own scheme.

    The engine serves plain http here, so an `https` origin is a different
    origin even when the host and the port match.
    """
    client = _signed_client(_events_app())

    with pytest.raises(WebSocketDisconnect) as refused:
        with client.websocket_connect(
            "/ws/events", headers={"Origin": "https://testserver"}
        ):
            pass
    assert refused.value.code == 4003

    # The same host and the same port, only the scheme differs: the port
    # cannot carry the refusal on its own.
    with pytest.raises(WebSocketDisconnect) as refused:
        with client.websocket_connect(
            "/ws/events",
            headers={
                "Host": "testserver:8443",
                "Origin": "https://testserver:8443",
            },
        ):
            pass
    assert refused.value.code == 4003

    with client.websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as ws:
        assert ws.receive_json()["type"] == "snapshot"


def test_ws_accepts_a_tls_terminated_origin_behind_a_proxy() -> None:
    """A TLS-terminating proxy presents ws; the browser origin is https.

    The proxy declares the public host in `X-Forwarded-Host` and keeps it in
    `Host` as well, so the origin host is the request host too: the
    proxy-declared host carries the match, not the scheme the engine sees.
    """
    client = _signed_client(_events_app())

    with client.websocket_connect(
        "/ws/events",
        headers={
            "Host": "app.example",
            "X-Forwarded-Host": "app.example",
            "Origin": "https://app.example",
        },
    ) as ws:
        assert ws.receive_json()["type"] == "snapshot"


def test_event_published_while_the_snapshot_is_built_reaches_the_client() -> None:
    # A `chat_streaming_done` in the gap between the snapshot and the
    # subscription was lost, leaving the client's spinner on forever.
    from ciao.web.chat_broker import EventsHub

    hub = EventsHub()

    def _ids() -> list[str]:
        hub.publish({"type": "chat_streaming_done", "chat_id": "c1"})
        return []

    app = _events_app()
    app.state.project_chat_manager = SimpleNamespace(
        active_stream_chat_ids=_ids,
        get_chat=lambda _cid: None,
        chat_pin_states={},
        chat_action_states={},
        running_shells_by_chat=lambda: {},
        running_agents_by_chat=lambda: {},
        stalled_turns_by_chat=lambda: {},
        pending_result_chat_ids=lambda: [],
        events=hub,
    )
    with _signed_client(app).websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as ws:
        assert ws.receive_json()["type"] == "snapshot"
        assert ws.receive_json() == {"type": "chat_streaming_done", "chat_id": "c1"}


def test_snapshot_failure_detaches_the_events_subscription() -> None:
    from ciao.web.chat_broker import EventsHub

    hub = EventsHub()

    def _boom() -> list[str]:
        raise KeyError("boom")

    app = _events_app()
    app.state.project_chat_manager = SimpleNamespace(
        active_stream_chat_ids=_boom,
        get_chat=lambda _cid: None,
        chat_pin_states={},
        chat_action_states={},
        running_shells_by_chat=lambda: {},
        running_agents_by_chat=lambda: {},
        stalled_turns_by_chat=lambda: {},
        pending_result_chat_ids=lambda: [],
        events=hub,
    )
    with pytest.raises(KeyError):
        with _signed_client(app).websocket_connect(
            "/ws/events", headers={"Origin": "http://testserver"}
        ):
            pass  # pragma: no cover
    assert hub.subscriber_count == 0


def _real_events_app(tmp_path: Path) -> Starlette:
    """A `/ws/events` app over a real manager, so the snapshot is real state.

    The auth/origin tests above use a `SimpleNamespace` stub with empty maps.
    That cannot answer what the snapshot actually carries, and a stub that
    quietly grows a field is how a required snapshot key goes missing without
    any test noticing.
    """
    from ciao.config import CiaoConfig
    from ciao.sessions import StateStore
    from ciao.transcripts import TranscriptStore
    from ciao.web.project_chats import ProjectChatManager

    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    manager = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )
    app = Starlette(routes=[WebSocketRoute("/ws/events", ws_events)])
    app.state.serializer = URLSafeTimedSerializer("test-secret")
    app.state.config = config
    app.state.project_chat_manager = manager
    return app


def test_events_snapshot_contains_closed_and_open_chat_pins(tmp_path: Path) -> None:
    """The snapshot lists every chat, unpinned ones included.

    A reconnecting client has to be able to close a pin the engine no longer
    holds. It can only do that for a chat the map mentions, so a chat with an
    empty pin still has to appear — otherwise "absent" silently means "keep
    whatever you had", and a stale panel survives every reconnect.
    """
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Pins", workspace="work")
    pinned = manager.create_chat(project.project_id, title="Pinned")
    closed = manager.create_chat(project.project_id, title="Closed")
    manager.set_chat_pin(pinned.chat_id, "/tmp/some/file.md", expected_revision=0)

    with _signed_client(app).websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as ws:
        snapshot = ws.receive_json()

    assert snapshot["type"] == "snapshot"
    states = snapshot["chat_pins"]
    assert states[pinned.chat_id] == {
        "path": "/tmp/some/file.md",
        "dismissed_paths": [],
        "revision": 1,
    }
    assert states[closed.chat_id] == {"path": "", "dismissed_paths": [], "revision": 0}


def test_pin_event_is_delivered_to_two_subscribers(tmp_path: Path) -> None:
    """Two connected devices see the same persisted mutation.

    The event is what makes a pin cross-device at all, and it has to carry the
    complete payload (path, dismissals, revision) rather than a delta: a
    subscriber that missed the previous event cannot apply a delta, and the
    revision is what its next manual write has to quote.
    """
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Pins", workspace="work")
    chat = manager.create_chat(project.project_id, title="Pinned")

    client = _signed_client(app)
    with client.websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as first:
        assert first.receive_json()["type"] == "snapshot"
        with client.websocket_connect(
            "/ws/events", headers={"Origin": "http://testserver"}
        ) as second:
            assert second.receive_json()["type"] == "snapshot"
            manager.set_chat_pin(
                chat.chat_id, "/tmp/shared/file.md", expected_revision=0
            )
            expected = {
                "type": "chat_pin_changed",
                "chat_id": chat.chat_id,
                "path": "/tmp/shared/file.md",
                "dismissed_paths": [],
                "revision": 1,
            }
            assert first.receive_json() == expected
            assert second.receive_json() == expected


def test_events_snapshot_carries_no_terminal_offers(tmp_path: Path) -> None:
    """The snapshot has no offer map: the retired offer never reaches the wire."""
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Offers", workspace="work")
    manager.create_chat(project.project_id, title="Plain")

    with _signed_client(app).websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as ws:
        snapshot = ws.receive_json()

    assert snapshot["type"] == "snapshot"
    assert "chat_terminal_offers" not in snapshot
    assert snapshot["chat_actions"] == {}


class _ShellsService:
    """A chat's provider service reduced to the one figure the rows read: shells running now."""

    def __init__(self, count: int) -> None:
        self.running_shells = count
        self.running_agents = 0


def test_live_subagents_snapshot_and_events_follow_owner_and_completion(tmp_path: Path) -> None:
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Work", workspace="work")
    other_project = manager.create_project("Personal", workspace="personal")
    chat = manager.create_chat(project.project_id, title="Owner")
    other = manager.create_chat(other_project.project_id, title="Other")
    service = _ShellsService(0)
    service.running_agents = 2
    manager._providers[chat.chat_id] = service
    manager._providers[other.chat_id] = _ShellsService(0)
    published: list[dict] = []
    manager._events.publish = lambda payload: published.append(payload)  # type: ignore[method-assign]
    manager._publish_running_shells(chat.chat_id)
    with _signed_client(app).websocket_connect("/ws/events", headers={"Origin": "http://testserver"}) as ws:
        snapshot = ws.receive_json()
        assert snapshot["running_agents"] == {chat.chat_id: 2}
        assert snapshot["result_pending"] == [chat.chat_id]
    service.running_agents = 1
    manager._publish_running_shells(chat.chat_id)
    manager._pop_provider(chat.chat_id)
    assert [event["running_agents"] for event in published if event["type"] == "chat_agents"] == [2, 1, 0]
    assert all(event["project_id"] == project.project_id for event in published if event["type"] == "chat_agents")
    assert manager.running_agents_by_chat() == {}
    assert [event["pending"] for event in published if event["type"] == "chat_result_pending"] == [True, False]


def test_events_snapshot_carries_running_shells_read_from_live_providers(tmp_path: Path) -> None:
    """The snapshot's map is sparse and complete, and read from the providers held right now.

    A chat with no provider (the state after an engine restart) or one whose provider runs no
    shell is absent, so a reconnecting client drops a mark it still showed.
    """
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Shells", workspace="work")
    running = manager.create_chat(project.project_id, title="Running")
    idle = manager.create_chat(project.project_id, title="Idle")
    manager.create_chat(project.project_id, title="No provider")
    manager._providers[running.chat_id] = _ShellsService(3)
    manager._providers[idle.chat_id] = _ShellsService(0)

    with _signed_client(app).websocket_connect(
        "/ws/events", headers={"Origin": "http://testserver"}
    ) as ws:
        snapshot = ws.receive_json()

    assert snapshot["running_shells"] == {running.chat_id: 3}
    assert snapshot["result_pending"] == []


def test_running_shells_publish_on_change_only_and_drop_to_zero_with_the_provider(tmp_path: Path) -> None:
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Shells", workspace="work")
    chat = manager.create_chat(project.project_id, title="Running")
    service = _ShellsService(2)
    manager._providers[chat.chat_id] = service

    published: list[dict] = []
    original = manager._events.publish
    manager._events.publish = lambda payload: (published.append(payload), original(payload))  # type: ignore[method-assign]

    manager._publish_running_shells(chat.chat_id)
    manager._publish_running_shells(chat.chat_id)  # unchanged: no second event
    service.running_shells = 1
    manager._publish_running_shells(chat.chat_id)
    manager._pop_provider(chat.chat_id)  # the provider goes: the row loses the mark now

    shells = [p for p in published if p["type"] == "chat_shells"]
    assert shells == [
        {"type": "chat_shells", "chat_id": chat.chat_id, "project_id": project.project_id, "running_shells": 2},
        {"type": "chat_shells", "chat_id": chat.chat_id, "project_id": project.project_id, "running_shells": 1},
        {"type": "chat_shells", "chat_id": chat.chat_id, "project_id": project.project_id, "running_shells": 0},
    ]
    assert manager.running_shells_by_chat() == {}


def test_a_provider_shell_count_change_publishes_through_the_chat_provider(tmp_path: Path) -> None:
    """The host wiring: the provider a chat gets from ``_get_provider`` reports to ``chat_shells``."""
    app = _real_events_app(tmp_path)
    manager = app.state.project_chat_manager
    project = manager.create_project("Shells", workspace="work")
    chat = manager.create_chat(project.project_id, title="Running")
    service = manager._get_provider(chat.chat_id)
    provider = service.ensure_provider(chat.provider or "claude")

    published: list[dict] = []
    original = manager._events.publish
    manager._events.publish = lambda payload: (published.append(payload), original(payload))  # type: ignore[method-assign]

    provider._session = SimpleNamespace(running_shells=2, running_agents=0)
    provider._connection = SimpleNamespace(alive=True)
    provider._shells_changed()  # what the session's hook calls

    assert [p for p in published if p["type"] == "chat_shells"] == [
        {"type": "chat_shells", "chat_id": chat.chat_id, "project_id": project.project_id, "running_shells": 2},
    ]
    provider._session = None
    provider._connection = None
