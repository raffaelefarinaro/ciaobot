import asyncio
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_server_alerts import ServerAlerts, server_alerts_endpoint
from ciao import server_health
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
        await monitor.observe({"disk_low"}, {})
    send.assert_not_called()
    monitor.configure(True)
    await monitor.observe({"disk_low"}, {})
    await monitor.observe(set(), {})
    await monitor.observe({"disk_low"}, {})
    publish.assert_not_called()
    await monitor.observe({"disk_low"}, {})
    first = monitor.current()
    publish.assert_called_once_with({"type": "server_health_alert", **first})
    send.assert_called_once_with({"kind": "server_health", **first})
    resumed = ServerAlerts(monitor.state, monitor.path)
    assert resumed.current() == first
    for _ in range(2):
        await resumed.observe({"disk_low"}, {})
    send.assert_called_once()
    await resumed.observe(set(), {})
    assert resumed.current() == first
    await resumed.observe(set(), {})
    assert resumed.current() is None
    for _ in range(2):
        await resumed.observe({"disk_low"}, {})
    assert resumed.current()["event_id"] != first["event_id"]
    resumed.configure(False)
    assert ServerAlerts(monitor.state, monitor.path).current() is None


async def test_no_raw_diagnostics_or_web_push_without_subscription(tmp_path):
    m = make_monitor(tmp_path)
    m.state.push_manager.count.return_value = 0
    m.configure(True)
    await m.observe({"unexpected_private_name"}, {})
    await m.observe({"unexpected_private_name"}, {})
    assert "private_name" not in str(m.status())
    m.state.push_manager.send.assert_not_called()
    m.state.project_chat_manager.events.publish.assert_called_once()


async def test_monitor_discards_readings_crossing_opt_out_and_recovers_from_probe_failure(tmp_path, monkeypatch):
    m = make_monitor(tmp_path)
    m.state.project_chat_manager.restart_draining = False
    m.configure(True)
    calls = []
    finished = asyncio.Event()

    async def sample(state):
        calls.append(state)
        if len(calls) == 1:
            m.configure(False)
            m.configure(True)
        if len(calls) == 3:
            raise OSError("probe failed")
        if len(calls) == 5:
            finished.set()
        return {"alerts": ["disk_low"]}, {}

    monkeypatch.setitem(sys.modules, "ciao.server_health", SimpleNamespace(sample=sample))
    monkeypatch.setattr(routes_server_alerts, "SAMPLE_SECONDS", 0.001)
    m.state.project_chat_manager.events.publish.side_effect = lambda _: calls.append("published")
    task = asyncio.create_task(m.run())
    try:
        await asyncio.wait_for(finished.wait(), 3)
        assert calls[:6] == [m.state] * 5 + ["published"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize(("code", "ttl"), [
    ("backup_offline", server_health.BACKUP_STATUS_TTL_S),
    ("provider_signed_out", server_health.PROVIDER_STATUS_TTL_S),
])
async def test_cached_probe_cannot_confirm_itself(tmp_path, monkeypatch, code, ttl):
    """Drive the real monitor loop and the real caches; only the clock and the probes are fake."""
    m = make_monitor(tmp_path)
    m.state.project_chat_manager.restart_draining = False
    m.configure(True)
    clock = [1000.0]
    failing = [True]
    probes = []  # clock time of each expensive probe
    active = []  # (clock time, alert raised) after each reading

    async def backup(state):
        if code == "backup_offline":
            probes.append(clock[0])
        return {"state": "offline" if failing[0] and code == "backup_offline" else "ready"}

    def providers(state, config, cache):
        if code == "provider_signed_out":
            probes.append(clock[0])
        lost = ["claude"] if failing[0] and code == "provider_signed_out" else []
        return {"checked": True, "lost": lost, "signed_out": bool(lost)}

    monkeypatch.setattr(server_health, "_clock", lambda: clock[0])
    monkeypatch.setattr(server_health, "_backup_status_safe", backup)
    monkeypatch.setattr(server_health, "_refresh_provider_health", providers)
    monkeypatch.setattr(server_health, "_build_base_snapshot", lambda state: {
        "platform": "linux", "cpu_percent": None, "memory": None, "disk": None,
        "uptime_seconds": 0, "version": "", "checks": [], "events": [], "alerts": [],
    })

    real_sleep = asyncio.sleep

    async def until(stop):
        """Run the monitor, one reading a minute, until the clock reaches ``stop``."""
        async def minute(_):
            active.append((clock[0], m.current() is not None))
            if clock[0] >= stop:
                raise asyncio.CancelledError
            clock[0] += 60
            await real_sleep(0)

        monkeypatch.setattr(routes_server_alerts.asyncio, "sleep", minute)
        with pytest.raises(asyncio.CancelledError):
            await m.run()

    # A probe fails once and recovers before the next probe: no alert at all.
    await until(1000 + ttl)
    assert len(probes) == 1
    failing[0] = False
    await until(1000 + 2 * ttl)
    assert not any(raised for _, raised in active)

    # A lasting failure is raised by the second failed probe, not the first.
    failing[0] = True
    start = len(probes)
    await until(clock[0] + 3 * ttl)
    raised_at = next(time for time, raised in active if raised)
    assert raised_at == probes[start + 1]

    # One good probe does not clear it, however often it is read. The second does.
    failing[0] = False
    start = len(probes)
    await until(clock[0] + 3 * ttl)
    cleared_at = next(time for time, raised in active if time > raised_at and not raised)
    assert cleared_at == probes[start + 1]
    assert all(later - earlier >= ttl for earlier, later in zip(probes, probes[1:]))


async def test_probe_refreshed_by_settings_still_confirms(tmp_path):
    m = make_monitor(tmp_path)
    m.configure(True)
    await m.observe({"backup_offline"}, {"backup_offline": 1.0})
    await m.observe({"backup_offline"}, {"backup_offline": 1.0})
    assert m.current() is None
    await m.observe({"backup_offline"}, {"backup_offline": 2.0})
    assert m.current() is not None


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
