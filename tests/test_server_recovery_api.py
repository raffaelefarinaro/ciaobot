"""Wire contract and auth boundary for server recovery routes."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao import server_recovery
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.web.auth import SESSION_COOKIE, AuthMiddleware
from ciao.web import routes_server_recovery
from ciao.web.request_limits import UPLOAD_BODY_LIMIT, _route_limit
from ciao.web.routes_server_recovery import (
    _BackupDownload,
    server_recovery_backup,
    server_recovery_restore,
    server_recovery_status,
)

SECRET = "test-secret"
ORIGIN = "https://ciao.example"
HOST = "ciao.example"
PASSWORD = "correct horse battery staple"


async def test_download_disconnect_cleans_up_and_releases_update_gate(tmp_path):
    state = SimpleNamespace(server_recovery_busy=True)
    request = SimpleNamespace(app=SimpleNamespace(state=state))
    folder = tmp_path / "private"
    folder.mkdir()
    archive = folder / "copy.ciaobak"
    archive.write_bytes(b"example")
    response = _BackupDownload(request, archive)

    async def disconnected():
        assert state.server_recovery_busy
        return {"type": "http.disconnect"}

    async def send(message):
        assert state.server_recovery_busy

    await response({"type": "http", "method": "GET", "headers": []}, disconnected, send)
    assert not folder.exists()
    assert not state.server_recovery_busy


def _download(tmp_path):
    state = SimpleNamespace(server_recovery_busy=True)
    folder = tmp_path / "private"
    folder.mkdir()
    archive = folder / "copy.ciaobak"
    archive.write_bytes(b"example-bytes")
    response = _BackupDownload(SimpleNamespace(app=SimpleNamespace(state=state)), archive)
    response.chunk_size = 1
    return state, folder, response


async def _connected():
    await asyncio.Event().wait()


async def test_stalled_download_is_aborted_and_releases_update_gate(tmp_path, monkeypatch):
    monkeypatch.setattr(routes_server_recovery, "_SEND_STALL_TIMEOUT_S", 0.05, raising=False)
    state, folder, response = _download(tmp_path)

    async def send(message):
        if message["type"] == "http.response.body":
            await asyncio.Event().wait()

    task = asyncio.create_task(response({"type": "http", "method": "POST", "headers": []}, _connected, send))
    done, _ = await asyncio.wait({task}, timeout=3)
    still_busy, folder_left = state.server_recovery_busy, folder.exists()
    task.cancel()
    result = (await asyncio.gather(task, return_exceptions=True))[0]
    assert done and isinstance(result, TimeoutError)
    assert not still_busy and not folder_left


async def test_slow_download_that_keeps_progressing_is_not_cut_off(tmp_path, monkeypatch):
    monkeypatch.setattr(routes_server_recovery, "_SEND_STALL_TIMEOUT_S", 0.5, raising=False)
    state, folder, response = _download(tmp_path)
    received = bytearray()

    async def send(message):
        assert state.server_recovery_busy
        await asyncio.sleep(0.06)  # 15 sends: longer in total than one send may take
        received.extend(message.get("body", b""))

    await response({"type": "http", "method": "POST", "headers": []}, _connected, send)
    assert received == b"example-bytes"
    assert not folder.exists() and not state.server_recovery_busy


def _workspace(tmp_path: Path) -> tuple[CiaoConfig, Path]:
    workspace = tmp_path / "install"
    (workspace / "personal" / "memory-vault" / "Notes").mkdir(parents=True)
    (workspace / "personal" / "memory-vault" / "Notes" / "day.md").write_text("note\n")
    (workspace / ".runtime").mkdir()
    (workspace / ".runtime" / "workspaces.json").write_text("[]\n")
    external = tmp_path / "external-vault"
    external.mkdir()
    (external / "client.md").write_text("client\n")
    config = CiaoConfig(
        pwa_auth_token="t",
        workspace_root=workspace,
        state_path=workspace / ".runtime" / "state.json",
        media_root=workspace / ".runtime" / "media",
        vault_root=workspace / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="personal/memory-vault"),
            "client": WorkspaceConfig(name="client", vault_root=str(external)),
        },
    )
    return config, workspace


def _client(config: CiaoConfig) -> TestClient:
    serializer = URLSafeTimedSerializer(SECRET)
    app = Starlette(
        routes=[
            Route("/api/local/server-recovery/status", server_recovery_status, methods=["GET"]),
            Route("/api/local/server-recovery/backup", server_recovery_backup, methods=["POST"]),
            Route("/api/local/server-recovery/restore", server_recovery_restore, methods=["POST"]),
        ],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.serializer = serializer
    app.state.config = config
    return TestClient(app, base_url=f"https://{HOST}", client=("127.0.0.1", 51000))


def _signed(client: TestClient) -> dict[str, str]:
    cookie = f"{SESSION_COOKIE}={client.app.state.serializer.dumps({'user': 'owner'})}"
    return {"Cookie": cookie, "Origin": ORIGIN}


@pytest.fixture
def fixed_now(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        server_recovery,
        "_utcnow",
        lambda: datetime(2026, 12, 29, 12, 0, 0, tzinfo=UTC),
    )


def test_routes_need_a_signed_session(tmp_path: Path) -> None:
    config, _ws = _workspace(tmp_path)
    with _client(config) as client:
        assert client.get("/api/local/server-recovery/status").status_code == 401
        assert client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True},
        ).status_code == 401
        assert client.post(
            "/api/local/server-recovery/restore",
            data={"password": PASSWORD, "confirm": "true"},
            files={"file": ("x.ciaobak", b"x")},
        ).status_code == 401


def test_cross_origin_backup_is_refused(tmp_path: Path) -> None:
    config, _ws = _workspace(tmp_path)
    with _client(config) as client:
        headers = _signed(client)
        headers["Origin"] = "https://evil.example"
        response = client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True},
            headers=headers,
        )
        assert response.status_code == 403


def test_status_backup_and_restore_roundtrip_without_leaking_password(
    tmp_path: Path, fixed_now: None, caplog: pytest.LogCaptureFixture
) -> None:
    config, workspace = _workspace(tmp_path)
    caplog.set_level(logging.DEBUG)
    with _client(config) as client:
        headers = _signed(client)
        status = client.get("/api/local/server-recovery/status", headers=headers)
        assert status.status_code == 200
        body = status.json()
        assert body["supported"] is True
        assert body["busy"] is False
        assert body["min_password_chars"] == server_recovery.MIN_PASSWORD_CHARS
        assert body["restore_root"].endswith(server_recovery.RESTORE_DIR_NAME)
        assert "transcripts" in body["scope"]["chat_history"]
        assert "Logs/Chats" in body["scope"]["chat_history"]
        assert "mirrors" in body["scope"]["excluded"]

        # Explicit confirmation and strict body shape are required.
        assert client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": False},
            headers=headers,
        ).status_code == 400
        assert client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True, "path": "/tmp/x"},
            headers=headers,
        ).status_code == 400
        assert client.post(
            "/api/local/server-recovery/backup",
            json={"password": "short", "confirm": True},
            headers=headers,
        ).status_code == 400

        backup = client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True},
            headers=headers,
        )
        assert backup.status_code == 200, backup.text
        assert backup.content.startswith(server_recovery.BACKUP_MAGIC)
        assert "application/octet-stream" in backup.headers["content-type"]
        assert "attachment" in backup.headers["content-disposition"]
        assert int(backup.headers["x-ciaobot-backup-files"]) >= 2

        missing_confirm = client.post(
            "/api/local/server-recovery/restore",
            data={"password": PASSWORD, "confirm": "false"},
            files={"file": ("backup.ciaobak", backup.content)},
            headers=headers,
        )
        assert missing_confirm.status_code == 400

        path_field = client.post(
            "/api/local/server-recovery/restore",
            data={"password": PASSWORD, "confirm": "true", "path": "/tmp/elsewhere"},
            files={"file": ("backup.ciaobak", backup.content)},
            headers=headers,
        )
        assert path_field.status_code == 400

        wrong = client.post(
            "/api/local/server-recovery/restore",
            data={"password": "wrong password but long enough", "confirm": "true"},
            files={"file": ("backup.ciaobak", backup.content)},
            headers=headers,
        )
        assert wrong.status_code == 400
        assert wrong.json()["code"] == "invalid_password"

        restored = client.post(
            "/api/local/server-recovery/restore",
            data={"password": PASSWORD, "confirm": "true"},
            files={"file": ("backup.ciaobak", backup.content)},
            headers=headers,
        )
        assert restored.status_code == 200, restored.text
        result = restored.json()
        assert result["ok"] is True
        dest = Path(result["restored_to"])
        assert dest.is_dir()
        assert (dest / "install" / "personal" / "memory-vault" / "Notes" / "day.md").read_text() == "note\n"
        assert (dest / "external-vaults" / "client" / "client.md").read_text() == "client\n"
        assert result["steps"]
        assert str(workspace) in result["guide"]
        # The running workspace was untouched.
        assert (workspace / "personal" / "memory-vault" / "Notes" / "day.md").read_text() == "note\n"
        assert not (workspace / "external-vaults").exists()

    assert PASSWORD not in caplog.text


def test_busy_engine_refuses_backup(tmp_path: Path) -> None:
    config, _ws = _workspace(tmp_path)
    with _client(config) as client:
        client.app.state.project_chat_manager = SimpleNamespace(
            active_chat_ids=lambda: ["chat-1"]
        )
        headers = _signed(client)
        status = client.get("/api/local/server-recovery/status", headers=headers).json()
        assert status["busy"] is True
        refused = client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True},
            headers=headers,
        )
        assert refused.status_code == 409
        assert refused.json()["code"] == "busy"


def test_restore_request_has_multipart_upload_limit() -> None:
    app = SimpleNamespace(
        router=SimpleNamespace(
            routes=[
                Route("/api/local/server-recovery/restore", server_recovery_restore, methods=["POST"]),
            ]
        )
    )
    limit, policy = _route_limit(
        app,
        {"type": "http", "path": "/api/local/server-recovery/restore", "method": "POST"},
    )
    assert (limit, policy) == (UPLOAD_BODY_LIMIT, "multipart_only")


def test_recovery_operation_sets_state_busy_flag(
    tmp_path: Path, fixed_now: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, _ws = _workspace(tmp_path)
    with _client(config) as client:
        headers = _signed(client)
        seen: list[tuple[str, bool]] = []
        real_create = server_recovery.create_backup_file
        real_restore = server_recovery.restore_backup

        def spy_create(*args, **kwargs):
            seen.append(("backup", getattr(client.app.state, "server_recovery_busy", False)))
            return real_create(*args, **kwargs)

        def spy_restore(*args, **kwargs):
            seen.append(("restore", getattr(client.app.state, "server_recovery_busy", False)))
            return real_restore(*args, **kwargs)

        monkeypatch.setattr(server_recovery, "create_backup_file", spy_create)
        monkeypatch.setattr(server_recovery, "restore_backup", spy_restore)
        backup = client.post(
            "/api/local/server-recovery/backup",
            json={"password": PASSWORD, "confirm": True},
            headers=headers,
        )
        assert backup.status_code == 200, backup.text
        assert seen == [("backup", True)]
        assert getattr(client.app.state, "server_recovery_busy", False) is False
        restored = client.post(
            "/api/local/server-recovery/restore",
            data={"password": PASSWORD, "confirm": "true"},
            files={"file": ("backup.ciaobak", backup.content)},
            headers=headers,
        )
        assert restored.status_code == 200, restored.text
        assert seen[-1] == ("restore", True)
        assert getattr(client.app.state, "server_recovery_busy", False) is False
