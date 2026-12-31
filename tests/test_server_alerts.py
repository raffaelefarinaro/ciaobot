import asyncio
import sys
from types import SimpleNamespace
from unittest.mock import Mock

from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_server_alerts import ServerAlerts, server_alerts_endpoint
from ciao.web import routes_server_alerts

PATH = "/api/server/alerts"


def make_monitor(tmp_path):
    push = Mock(configured=True)
    push.count.return_value = 1
    state = SimpleNamespace(push_manager=push, project_chat_manager=Mock())
    return ServerAlerts(state, tmp_path / "alerts.json")


async def test_opt_in_two_samples_and_persistent_deduplication(tmp_path):
    monitor = make_monitor(tmp_path)
    publish = monitor.state.project_chat_manager.events.publish
    send = monitor.state.push_manager.send
    for _ in range(2):
        await monitor.observe({"disk_low"})
    send.assert_not_called()
    monitor.configure(True)
    await monitor.observe({"disk_low"})
    await monitor.observe(set())
    await monitor.observe({"disk_low"})
    publish.assert_not_called()
    await monitor.observe({"disk_low"})
    first = monitor.current()
    publish.assert_called_once_with({"type": "server_health_alert", **first})
    send.assert_called_once_with({"kind": "server_health", **first})
    resumed = ServerAlerts(monitor.state, monitor.path)
    assert resumed.current() == first
    for _ in range(2):
        await resumed.observe({"disk_low"})
    send.assert_called_once()
    await resumed.observe(set())
    assert resumed.current() == first
    await resumed.observe(set())
    assert resumed.current() is None
    for _ in range(2):
        await resumed.observe({"disk_low"})
    assert resumed.current()["event_id"] != first["event_id"]
    resumed.configure(False)
    assert ServerAlerts(monitor.state, monitor.path).current() is None


async def test_no_raw_diagnostics_or_web_push_without_subscription(tmp_path):
    m = make_monitor(tmp_path)
    m.state.push_manager.count.return_value = 0
    m.configure(True)
    await m.observe({"unexpected_private_name"})
    await m.observe({"unexpected_private_name"})
    assert "private_name" not in str(m.status())
    m.state.push_manager.send.assert_not_called()
    m.state.project_chat_manager.events.publish.assert_called_once()


async def test_monitor_discards_readings_crossing_opt_out_and_recovers_from_probe_failure(tmp_path, monkeypatch):
    m = make_monitor(tmp_path)
    m.state.project_chat_manager.restart_draining = False
    m.configure(True)
    calls = []
    finished = asyncio.Event()

    async def snapshot(state):
        calls.append(state)
        if len(calls) == 1:
            m.configure(False)
            m.configure(True)
        if len(calls) == 3:
            raise OSError("probe failed")
        if len(calls) == 5:
            finished.set()
        return {"alerts": ["disk_low"]}

    monkeypatch.setitem(sys.modules, "ciao.server_health", SimpleNamespace(snapshot=snapshot))
    monkeypatch.setattr(routes_server_alerts, "SAMPLE_SECONDS", 0.001)
    m.state.project_chat_manager.events.publish.side_effect = lambda _: calls.append("published")
    task = asyncio.create_task(m.run())
    try:
        await asyncio.wait_for(finished.wait(), 3)
        assert calls[:6] == [m.state] * 5 + ["published"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def test_signed_in_same_origin_preference_only(tmp_path, monkeypatch):
    app = Starlette(routes=[Route(PATH, server_alerts_endpoint, methods=["GET", "POST"])])
    serializer = URLSafeTimedSerializer("temporary")
    app.add_middleware(AuthMiddleware, serializer=serializer)
    with TestClient(app) as client:
        opt_in = {"enabled": True}
        assert client.post(PATH, json=opt_in).status_code == 401
        client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
        assert client.post(PATH, json=opt_in).status_code == 409
        app.state.server_alerts = monitor = make_monitor(tmp_path)
        assert client.post(PATH, json=opt_in, headers={"Origin": "https://other.test"}).status_code == 403
        for body in ([], {}, {"enabled": 1}, {"enabled": "false"}, {**opt_in, "url": "anything"}):
            assert client.post(PATH, json=body).status_code == 400
        assert client.get(PATH).json()["enabled"] is False
        assert client.post(PATH, json=opt_in).json()["enabled"] is True
        monkeypatch.setattr(monitor, "_save", Mock(side_effect=OSError()))
        assert client.post(PATH, json={"enabled": False}).status_code == 503
        assert monitor.enabled
