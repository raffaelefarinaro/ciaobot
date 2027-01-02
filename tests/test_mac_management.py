from __future__ import annotations

from typing import Any

from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.mac_management import MacManagement
from ciao.web.routes_mac_management import mac_management_endpoint, mac_management_native_endpoint


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _hub(*, is_mac: bool = True, ttl: float = 10.0, timeout: float = 30.0) -> tuple[MacManagement, _Clock]:
    clock = _Clock()
    return MacManagement(is_mac=is_mac, mono=clock, ttl=ttl, action_timeout=timeout), clock


def _snapshot(**overrides: Any) -> dict[str, Any]:
    snap: dict[str, Any] = {
        "keepAwake": False,
        "startAtSignIn": {"enabled": False, "detail": "", "retry": None},
        "updates": {"available": True, "automatic": True, "canCheck": True, "reason": ""},
    }
    snap.update(overrides)
    return snap


def _report(hub: MacManagement, snapshot: dict[str, Any] | None = None, result: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
    return hub.native_exchange({"v": 1, "snapshot": snapshot or _snapshot(), "result": result})


def test_non_mac_host_is_unavailable_and_refuses_actions() -> None:
    hub, _ = _hub(is_mac=False)
    view = hub.client_snapshot()
    assert view["host"] == "other"
    assert view["available"] is False
    assert view["reason"] == "not_mac_host"
    assert view["native"] is None
    status, body = hub.accept_action({"action": "setKeepAwake", "on": True})
    assert status == 503
    assert body["reason"] == "not_mac_host"
    status, body = _report(hub)
    assert status == 409
    assert body["reason"] == "not_mac_host"


def test_native_heartbeat_reports_snapshot_and_action_round_trip() -> None:
    hub, clock = _hub()
    assert hub.client_snapshot()["reason"] == "mac_app_not_connected"

    status, body = _report(hub, _snapshot(keepAwake=True))
    assert status == 200
    assert body == {"v": 1, "pending": None, "ack": None}
    view = hub.client_snapshot()
    assert view["host"] == "mac_os"
    assert view["available"] is True
    assert view["reason"] == ""
    assert view["native"] == _snapshot(keepAwake=True)
    assert view["lastSeen"] is not None

    status, queued = hub.accept_action({"action": "checkForUpdates"})
    assert status == 202
    assert queued["ok"] is True and queued["queued"] is True
    assert queued["action"] == "checkForUpdates"
    assert queued["on"] is None
    action_id = queued["id"]
    pending = hub.client_snapshot()["pending"]
    assert pending["id"] == action_id
    assert pending["action"] == "checkForUpdates"
    # One action at a time.
    status, busy = hub.accept_action({"action": "setKeepAwake", "on": True})
    assert status == 409
    assert busy["reason"] == "busy"

    # The app receives the pending action without consuming it.
    status, poll = _report(hub)
    assert status == 200
    assert poll["pending"] == {"id": action_id, "action": "checkForUpdates", "on": None}
    assert poll["ack"] is None

    clock.advance(1)
    status, done = _report(
        hub,
        _snapshot(keepAwake=True),
        {"id": action_id, "ok": True, "error": "", "prompt": "Update window opened on this Mac."},
    )
    assert status == 200
    assert done == {"v": 1, "pending": None, "ack": action_id}
    view = hub.client_snapshot()
    assert view["pending"] is None
    assert view["lastAction"]["action"] == "checkForUpdates"
    assert view["lastAction"]["ok"] is True
    assert view["lastAction"]["code"] == "ok"
    assert view["lastAction"]["hostPrompt"] == "Update window opened on this Mac."


def test_action_validation_is_strict() -> None:
    hub, _ = _hub()
    _report(hub)
    for payload, reason in [
        ([], "invalid_request"),
        ({}, "invalid_action"),
        ({"action": "runCommand"}, "invalid_action"),
        ({"action": "setKeepAwake"}, "invalid_request"),
        ({"action": "setKeepAwake", "on": "yes"}, "invalid_request"),
        ({"action": "setKeepAwake", "on": True, "path": "/tmp/x"}, "invalid_request"),
        ({"action": "checkForUpdates", "on": True}, "invalid_request"),
    ]:
        status, body = hub.accept_action(payload)
        assert status == 400, payload
        assert body["reason"] == reason, payload


def test_native_payload_validation_and_text_bounding() -> None:
    hub, _ = _hub()
    for payload in [
        {"v": 2, "snapshot": _snapshot(), "result": None},
        {"v": True, "snapshot": _snapshot(), "result": None},
        {"v": 1, "snapshot": {"keepAwake": "yes"}, "result": None},
        {"v": 1, "snapshot": {"updates": {"available": True, "automatic": True, "canCheck": True, "reason": "no"}}, "result": None},
        {"v": 1, "snapshot": {"startAtSignIn": {"enabled": True, "retry": True, "detail": ""}}, "result": None},
        {"v": 1, "snapshot": _snapshot(), "result": {"id": "", "ok": True}},
        {"v": 1, "snapshot": _snapshot(), "result": None, "extra": 1},
    ]:
        status, body = hub.native_exchange(payload)
        assert status == 400, payload
        assert body["reason"] in {"invalid_request", "unsupported_protocol"}

    hostile = "\x00" + "x" * 400 + "\u202e"
    status, _ = _report(
        hub,
        {
            "keepAwake": None,
            "startAtSignIn": None,
            "updates": {"available": False, "automatic": False, "canCheck": False, "reason": hostile},
        },
    )
    assert status == 200
    reason = hub.client_snapshot()["native"]["updates"]["reason"]
    assert "\x00" not in reason and "\u202e" not in reason
    assert len(reason) == 300


def test_app_disconnect_and_timeout_clear_pending_and_surface_truth() -> None:
    hub, clock = _hub(ttl=100.0, timeout=30.0)
    _report(hub)
    _, queued = hub.accept_action({"action": "setKeepAwake", "on": True})
    clock.advance(31)
    view = hub.client_snapshot()
    assert view["available"] is True
    assert view["pending"] is None
    assert view["lastAction"]["code"] == "timeout"
    assert view["lastAction"]["id"] == queued["id"]

    _report(hub)
    _, queued = hub.accept_action({"action": "setStartAtSignIn", "on": True})
    clock.advance(101)
    view = hub.client_snapshot()
    assert view["available"] is False
    assert view["reason"] == "mac_app_not_connected"
    assert view["native"] is None
    assert view["pending"] is None
    assert view["lastAction"]["code"] == "disconnected"
    assert view["lastAction"]["id"] == queued["id"]


def _client(hub: MacManagement, *, host: str = "127.0.0.1", remote: bool = False) -> TestClient:
    app = Starlette(
        routes=[
            Route("/api/mac/management", mac_management_endpoint, methods=["GET", "POST"]),
            Route("/api/mac/management/native", mac_management_native_endpoint, methods=["POST"]),
        ]
    )
    app.state.mac_management_hub = hub
    return TestClient(
        app,
        base_url=f"http://{host}:8443",
        client=("203.0.113.9", 5000) if remote else ("127.0.0.1", 5000),
    )


def test_routes_enforce_host_only_native_bridge_and_client_actions() -> None:
    hub, _ = _hub()
    local = _client(hub)
    native_body = {"v": 1, "snapshot": _snapshot(keepAwake=False), "result": None}
    assert local.post("/api/mac/management/native", json=native_body).status_code == 200
    assert local.get("/api/mac/management").json()["available"] is True

    remote = _client(hub, remote=True)
    refused = remote.post("/api/mac/management/native", json=native_body)
    assert refused.status_code == 403
    assert refused.json()["reason"] == "not_on_host"
    # A remote signed-in client can still read state and queue a fixed action.
    assert remote.get("/api/mac/management").status_code == 200
    queued = remote.post("/api/mac/management", json={"action": "setKeepAwake", "on": True})
    assert queued.status_code == 202
    assert local.post("/api/mac/management", content=b"not json", headers={"content-type": "application/json"}).status_code == 400
    # A proxied loopback request is not the host.
    proxied = _client(hub)
    assert proxied.post(
        "/api/mac/management/native",
        json=native_body,
        headers={"X-Forwarded-For": "203.0.113.9"},
    ).status_code == 403
