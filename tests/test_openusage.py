import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.web import routes_openusage as ou
from ciao.web.auth import SESSION_COOKIE, AuthMiddleware

PREFS = "/api/openusage?workspace=work"
LIMITS = "/api/openusage/limits?workspace=work"
STAMP = "2026-12-18T12:30:00Z"


def _wire(*ids):
    return json.dumps({
        "schema": "openusage.limits.v2",
        "providers": {identifier: {
            "displayName": "Private Person", "plan": "TOP_SECRET",
            "stale": True, "fetchedAt": STAMP,
            "resources": {
                "session": {"unit": "percent", "remaining": 0, "resetsAt": STAMP},
                "weekly": {"unit": "percent", "remaining": 7.5, "resetsAt": "private"},
            },
        } for identifier in ids},
    }).encode()


@pytest.fixture
def client(tmp_path, monkeypatch):
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(routes=[
        Route("/api/openusage", ou.openusage_preferences, methods=["GET", "PATCH"]),
        Route("/api/openusage/limits", ou.openusage_limits),
    ], middleware=[Middleware(AuthMiddleware, serializer=serializer)])
    app.state.serializer = serializer
    app.state.config = CiaoConfig(
        pwa_auth_token="test", workspace_root=tmp_path, state_path=tmp_path / ".runtime/state.json",
        media_root=tmp_path / ".runtime/media", vault_root=tmp_path / "memory-vault",
        workspaces={k: WorkspaceConfig(name=k, vault_root=f"memory-vault/{k}") for k in ("work", "home")},
    )
    monkeypatch.setattr(ou, "_detect", lambda: {"supported": True, "installed": True})
    monkeypatch.setattr(ou, "_read", AsyncMock(return_value=[]))
    with TestClient(app, base_url="https://ciao.example") as browser:
        browser.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
        yield browser


def test_discovery_auth_and_scope(client):
    assert client.get(PREFS).json() == {
        "supported": True, "installed": True, "connected": False, "home": False,
        "today": True, "selected": None, "dismissed": False,
    }
    for url in (PREFS, LIMITS):
        assert client.get(url.split("?")[0]).status_code == 400
        assert client.get(url.replace("=work", "=unknown")).status_code == 400
    assert client.patch(PREFS, json={"today": False}).json()["today"] is False
    assert client.patch(PREFS, json={"dismissed": True}).json()["today"] is False
    assert client.get(PREFS.replace("=work", "=home")).json()["today"]
    assert client.get(LIMITS).status_code == 409
    assert client.patch(PREFS, json={"home": True}, headers={"Origin": "https://wrong.example"}).status_code == 403
    client.cookies.clear()
    assert client.get(PREFS).status_code == client.get(LIMITS).status_code == 401
    assert client.patch(PREFS, json={"connected": True}).status_code == 401
    ou._read.assert_not_awaited()


@pytest.mark.parametrize("patch", [
    {}, [], {"home": 1}, {"connected": "yes"}, {"installed": True}, {"selected": None},
    {"selected": []}, {"selected": ["a" * 32]}, {"account": "a" * 32}, {"enabled": True},
    {"account": "a" * 32, "enabled": 1}, {"account": "private@example.com", "enabled": True},
    {"account": "a" * 32, "enabled": True, "home": True},
])
def test_bad_patch(client, patch):
    assert client.patch(PREFS, json=patch).status_code == 400


def test_first_selection_cache_and_retry(client, tmp_path):
    client.patch(PREFS, json={"connected": True, "home": True})
    ou._read.assert_not_awaited()
    assert client.get(LIMITS).json() == {"accounts": [], "selected": None}
    ou._read.return_value = ou._parse(_wire("claude@private", "claude@secret", "codex", "unknown"))
    assert client.get(LIMITS).json()["accounts"] == []
    first = client.get(LIMITS + "&retry=1").json()
    assert [a["label"] for a in first["accounts"]] == ["Claude", "Claude 2", "Codex"]
    keys = [a["key"] for a in first["accounts"]]
    assert len(set(keys)) == 3
    assert first["selected"] == client.get(PREFS).json()["selected"] == keys
    assert client.get(LIMITS + "&retry=1").json() == first
    assert ou._read.await_count == 2
    assert client.patch(PREFS, json={"home": False}).json()["connected"]
    cache = client.app.state.openusage_cache
    cache.checked -= 301
    ou._read.return_value = ou._parse(_wire("claude@aaa", "claude@private", "claude@secret", "codex", "ollama"))
    later = client.get(LIMITS).json()
    assert later["selected"] == keys
    assert later["accounts"][1:4] == first["accounts"]
    assert later["accounts"][0]["label"] == "Claude 3"
    assert later["accounts"][0]["key"] not in keys
    for key in keys:
        assert client.patch(PREFS, json={"account": key, "enabled": False}).status_code == 200
    assert client.get(LIMITS).json()["selected"] == []
    client.patch(PREFS.replace("=work", "=home"), json={"connected": True})
    other = client.get(LIMITS.replace("=work", "=home")).json()
    assert set(other["selected"]).isdisjoint(keys)
    foreign = {"account": other["selected"][0], "enabled": True}
    assert client.patch(PREFS, json=foreign).status_code == 400
    assert client.get(PREFS).json()["selected"] == []
    for path in (tmp_path / ".runtime").glob("openusage-*.json"):
        assert "private" not in path.read_text()


def test_atomic_account_changes_across_clients(client):
    client.patch(PREFS, json={"connected": True})
    ou._read.return_value = ou._parse(_wire("claude", "codex", "ollama"))
    a, b, c = client.get(LIMITS).json()["selected"]

    def disable(key):
        response = client.patch(PREFS, json={"account": key, "enabled": False})
        assert response.status_code == 200
        assert key not in response.json()["selected"]

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(disable, [a, b]))
    assert client.get(PREFS).json()["selected"] == [c]
    for _ in range(2):
        prefs = client.patch(PREFS, json={"account": b, "enabled": True}).json()
        assert prefs["selected"] == [c, b]
        assert "account" not in prefs and "enabled" not in prefs
    assert client.get(LIMITS).json()["selected"] == [c, b]
    ou._read.assert_awaited_once()


def test_duplicate_lifetime_and_recreated_workspace_do_not_inherit_consent(client):
    registry = client.app.state.config.workspaces
    registry["home"].lifetime_id = registry["work"].lifetime_id
    client.patch(PREFS, json={"connected": True, "home": True})
    ou._read.return_value = ou._parse(_wire("claude"))
    key = client.get(LIMITS).json()["selected"][0]
    other = PREFS.replace("=work", "=home")
    assert client.get(other).json()["connected"] is False
    assert client.get(LIMITS.replace("=work", "=home")).status_code == 409
    assert client.patch(other, json={"account": key, "enabled": False}).status_code == 400
    registry["work"].lifetime_id = "recreated"
    assert client.get(PREFS).json()["selected"] is None
    assert client.get(LIMITS).status_code == 409


def test_concurrent_selection_wins_during_refresh(client, tmp_path):
    client.patch(PREFS, json={"connected": True})
    ou._read.return_value = ou._parse(_wire("claude"))
    key = client.get(LIMITS).json()["selected"][0]

    async def read():
        path = next((tmp_path / ".runtime").glob("openusage-*.json"))
        ou._preferences(path, {"account": key, "enabled": False})
        ou._preferences(path, {"today": False})
        return ou._parse(_wire("claude", "codex"))

    ou._read.side_effect = read
    response = client.get(LIMITS + "&retry=1").json()
    assert response["accounts"] and response["selected"] == []
    assert client.get(PREFS).json()["today"] is False


def test_sanitized_before_caching():
    wire = json.loads(_wire("claude@private", "codex", "secret@provider"))
    wire["providers"]["codex"]["resources"]["session"]["remaining"] = True
    accounts = ou._parse(json.dumps(wire).encode())
    assert len(accounts) == 2
    assert accounts[0]["session"] == {"remaining": 0, "resets_at": STAMP}
    assert accounts[1]["session"] is None
    assert accounts[1]["weekly"] == {"remaining": 7.5, "resets_at": None}
    assert accounts[1]["stale"] is True
    for unsafe in ("private", "secret", "person", "plan", "displayname"):
        assert unsafe not in json.dumps(accounts).lower()
    with pytest.raises(ValueError):
        ou._parse(b'{"schema":"openusage.limits.v1","providers":{}}')


def test_reject_non_browser_offsets():
    wire = json.loads(_wire("claude", "codex"))
    wire["providers"]["claude"]["fetchedAt"] = STAMP.replace("Z", "+00:60")
    item = wire["providers"]["codex"]
    item["fetchedAt"] = STAMP.replace("Z", "-03:30")
    item["resources"]["session"]["resetsAt"] = STAMP.replace("Z", "+24:00")
    account, = ou._parse(json.dumps(wire).encode())
    assert account["fetched_at"].endswith("-03:30")
    assert account["session"]["resets_at"] is None


@pytest.mark.asyncio
async def test_cleanup_bounds_inherited_open_pipe(monkeypatch):
    proc = Mock(returncode=None, stdout=asyncio.StreamReader())
    proc.stdout.feed_data(b"x" * 33)
    monkeypatch.setattr(ou, "_MAX_BYTES", 32)
    monkeypatch.setattr(ou, "_CLEANUP_TIMEOUT", 0.02)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc))
    with pytest.raises(ValueError):
        await asyncio.wait_for(ou._read(), timeout=1)
    proc.kill.assert_called_once()


def test_missing_and_failed_helper(client, monkeypatch):
    client.patch(PREFS, json={"connected": True})
    with monkeypatch.context() as mp:
        mp.setattr(ou, "_detect", lambda: {"supported": True, "installed": False})
        assert client.get(LIMITS).status_code == 503
        ou._read.assert_not_awaited()
    ou._read.side_effect = TimeoutError("private")
    response = client.get(LIMITS)
    assert response.status_code == 503 and "private" not in response.text
    assert client.get(LIMITS).status_code == 503
    ou._read.assert_awaited_once()
    ou._read.side_effect = None
    assert client.get(LIMITS + "&retry=1").status_code == 200


@pytest.mark.asyncio
async def test_helper_v2_exit_codes_and_bounds(tmp_path: Path, monkeypatch):
    helper = tmp_path / "openusage"
    monkeypatch.setattr(ou, "_HELPER", helper)
    helper.write_text("#!/bin/sh\nexit 4\n")
    helper.chmod(0o700)
    assert await ou._read() == []
    helper.write_text(f"#!/bin/sh\n[ $# = 0 ] || exit 2\necho '{_wire('claude').decode()}'\n")
    assert await ou._read() == ou._parse(_wire("claude"))
    monkeypatch.setattr(ou, "_MAX_BYTES", 32)
    with pytest.raises(ValueError):
        await ou._read()
    helper.write_text("#!/bin/sh\nexec sleep 5\n")
    monkeypatch.setattr(ou, "_TIMEOUT", 0.1)
    with pytest.raises(asyncio.TimeoutError):
        await ou._read()
