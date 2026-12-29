import asyncio
from types import SimpleNamespace
from unittest.mock import Mock

from itsdangerous import URLSafeTimedSerializer
import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao import linux_updates as lu
from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_node import linux_update_endpoint, package_status_endpoint

TARGET = "999.1.0"
URL = "/api/package/linux-update"


@pytest.fixture
def updates(tmp_path, monkeypatch):
    pcm = Mock(restart_draining=False)
    pcm.restart_blockers.return_value = []
    schedules = Mock()
    schedules.work_count.return_value = 0
    state = SimpleNamespace(
        project_chat_manager=pcm, schedule_manager=schedules,
        package_status_fetcher=lambda: {"latest_version": TARGET, "update_available": True},
    )
    monkeypatch.setattr(lu.linux_release, "stage", Mock())
    monkeypatch.setattr(lu, "IDLE_POLL", 0.005)
    return lu.LinuxUpdates(state, tmp_path)


def test_service_only(monkeypatch):
    monkeypatch.setattr(lu.sys, "platform", "linux")
    monkeypatch.setattr(lu.os, "geteuid", lambda: 1000, raising=False)
    assert lu.for_service(None) is None
    monkeypatch.setenv("CIAO_LINUX_SUPERVISED", "1")
    monkeypatch.setenv("CIAO_LINUX_BASE_VERSION", lu.__version__)
    monkeypatch.setattr(lu, "detect_install_mode", lambda: "editable")
    assert lu.for_service(None) is None
    monkeypatch.setattr(lu, "detect_install_mode", lambda: "uv_tool")
    assert lu.for_service(None) is not None
    monkeypatch.setattr(lu.os, "geteuid", lambda: 0)
    assert lu.for_service(None) is None


def test_authenticated_settings_only(updates):
    app = Starlette(routes=[
        Route(URL, linux_update_endpoint, methods=["POST"]),
        Route("/api/package/status", package_status_endpoint),
    ])
    key = URLSafeTimedSerializer("isolated")
    app.add_middleware(AuthMiddleware, serializer=key)
    app.state.package_status_fetcher = updates.state.package_status_fetcher
    with TestClient(app) as client:
        body = {"automatic": True}
        assert client.post(URL, json=body).status_code == 401
        client.cookies.set(SESSION_COOKIE, key.dumps({"user": "owner"}))
        assert client.post(URL, json=body).status_code == 409
        assert "linux_update" not in client.get("/api/package/status").json()
        app.state.linux_updates = updates
        assert client.post(URL, content=b"{").status_code == 400
        assert client.post(URL, json=body, headers={"Origin": "https://example.org"}).status_code == 403
        for invalid in ([], {}, {"automatic": 1}, {"version": 1}, {**body, "command": "x"}):
            assert client.post(URL, json=invalid).status_code == 400
        assert not updates.automatic
        assert client.post(URL, json=body).json()["automatic"] is True
        assert lu.LinuxUpdates(updates.state, updates.root).automatic
        assert client.get("/api/package/status").json()["linux_update"]["automatic"]
        updates.phase = "restarting"
        assert client.post(URL, json={"automatic": False}).status_code == 409
        assert updates.automatic
        updates.phase = "idle"
        assert client.post(URL, json={"version": "999.0.0"}).status_code == 409
        updates.state.schedule_manager.work_count.return_value = 1
        assert client.post(URL, json={"version": TARGET}).status_code == 202
        assert client.post(URL, json={"version": TARGET}).status_code == 409


async def until(check):
    async with asyncio.timeout(3):
        while not check():
            await asyncio.sleep(0.005)


async def test_idle_handoff_and_supervisor_refusal(updates):
    pcm = updates.state.project_chat_manager
    pcm.restart_blockers.return_value = [{"reasons": ["background_work"]}]
    assert await updates.start(TARGET)
    await until(lambda: updates.phase == "waiting")
    pcm.begin_restart_drain.assert_not_called()
    updates.state.schedule_manager.work_count.return_value = 1
    pcm.restart_blockers.return_value = []
    await asyncio.sleep(0.02)
    pcm.begin_restart_drain.assert_not_called()
    updates.state.backup_service = SimpleNamespace(running=True)
    updates.state.schedule_manager.work_count.return_value = 0
    await asyncio.sleep(0.02)
    pcm.begin_restart_drain.assert_not_called()
    updates.state.server_recovery_busy = True
    updates.state.backup_service.running = False
    await asyncio.sleep(0.02)
    pcm.begin_restart_drain.assert_not_called()
    updates.state.server_recovery_busy = False
    await until(lambda: updates.phase == "restarting")
    record = updates._read("request")
    assert record["version"] == TARGET
    pcm.begin_restart_drain.assert_called_once_with(record["owner"])
    updates._write("result", **record, phase="failed")
    await updates.task
    pcm.cancel_restart_drain.assert_called_once_with(record["owner"])
    assert not updates.state.update_drain_active
    assert not updates._read("request")
    assert updates.status()["phase"] == "failed"


async def test_auto_off_by_default_and_no_rollback_loop(updates):
    assert not await updates.start(scheduled=True)
    updates.configure(True)
    updates._write("result", phase="rolled_back", version=TARGET)
    assert not await updates.start(scheduled=True)
    assert await updates.start(TARGET)
    await updates.close()


async def test_disable_while_waiting(updates):
    updates.configure(True)
    updates.state.schedule_manager.work_count.return_value = 1
    assert await updates.start(scheduled=True)
    await until(lambda: updates.phase == "waiting")
    updates.configure(False)
    await updates.task
    assert updates.status()["phase"] == "idle"
    updates.state.project_chat_manager.begin_restart_drain.assert_not_called()


async def test_timeout_reopens_admission(updates, monkeypatch):
    monkeypatch.setattr(lu, "HANDOFF_TIMEOUT", 0.01)
    assert await updates.start(TARGET)
    await updates.task
    assert updates.status()["phase"] == "failed"
    assert not updates._read("request")
    updates.state.project_chat_manager.cancel_restart_drain.assert_called_once()


async def test_bad_download_keeps_service_open(updates):
    lu.linux_release.stage.side_effect = RuntimeError("bad digest")
    assert await updates.start(TARGET)
    await updates.task
    assert updates.status()["phase"] == "failed"
    updates.state.project_chat_manager.begin_restart_drain.assert_not_called()


async def test_trial_blocks_work_until_matching_commit(updates, monkeypatch):
    monkeypatch.setattr(lu, "service_root", lambda: updates.root)
    activated = asyncio.Event()
    dispatch = Mock()

    async def startup():
        await lu.await_activation("trial", activated)
        dispatch()

    accepted = Mock()

    async def app(scope, receive, send):
        accepted(scope["path"])

    gate = lu.TrialGate(app, activated=activated)
    messages = []

    async def send(message):
        messages.append(message)

    updates._write("active", version=lu.__version__, owner="previous")
    task = asyncio.create_task(startup())
    await asyncio.sleep(0)
    await gate({"type": "http", "path": "/api/startup-status"}, None, send)
    await gate({"type": "http", "path": "/api/chats"}, None, send)
    await gate({"type": "websocket", "path": "/ws/chat"}, None, send)
    accepted.assert_called_once_with("/api/startup-status")
    assert messages[0]["status"] == 503
    assert messages[-1]["code"] == 1013
    dispatch.assert_not_called()
    updates._write("active", version=lu.__version__, owner="trial")
    await asyncio.wait_for(task, 2)
    dispatch.assert_called_once()
    await gate({"type": "http", "path": "/api/chats"}, None, send)
    accepted.assert_called_with("/api/chats")


def test_cli_reports_supervisor_result(updates, monkeypatch, capsys):
    from ciao import engine_update, linux_update_status

    monkeypatch.setattr(lu.sys, "platform", "linux")
    monkeypatch.setattr(linux_update_status, "service_root", lambda: updates.root)
    updates._write("result", version=TARGET, owner="private", phase="rolled_back")
    assert engine_update.main(["status", "--json"]) == 0
    output = capsys.readouterr().out
    assert "rolled_back" in output and TARGET in output and "private" not in output
