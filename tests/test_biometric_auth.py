from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.os_support.private import is_private
from ciao.web import biometric, routes_auth as auth
from ciao.web.auth import SESSION_COOKIE, AuthMiddleware
from tests.test_auth_settings_route import _app

REGISTER = "/api/auth/biometric/register"
LOGIN = "/api/auth/biometric/login"
REVOKE = "/api/auth/biometric/revoke"
PASSWORD = {"token": "old-secret"}


@pytest.fixture(autouse=True)
def isolated_limits(monkeypatch):
    monkeypatch.setattr(auth, "_login_attempts", {})
    monkeypatch.setattr(auth, "_password_change_failures", {})


def client(root: Path, *, password="old-secret", url="https://ciao.example"):
    app = _app(root, token=password)
    app.add_middleware(AuthMiddleware, serializer=app.state.serializer)
    for path, handler in [
        (REGISTER, auth.biometric_register), (LOGIN, auth.biometric_login),
        (REVOKE, auth.biometric_revoke), ("/api/auth", auth.auth_login),
    ]:
        app.routes.append(Route(path, handler, methods=["POST"]))
    app.routes.append(Route("/api/auth/check", auth.auth_check))
    return TestClient(app, base_url=url, client=("10.0.0.5", 5555))


def enroll(c):
    assert c.post("/api/auth", json=PASSWORD).status_code == 200
    res = c.post(REGISTER, json=PASSWORD)
    assert res.status_code == 200
    assert res.headers["cache-control"] == "no-store"
    assert set(res.json()) == {"credential", "revocation"}
    return res.json()


def test_restart_login_and_independent_revocation(tmp_path, caplog):
    first = enroll(client(tmp_path))
    second = enroll(client(tmp_path))
    path = biometric.store_path(tmp_path)
    assert is_private(path)
    assert len(set([*first.values(), *second.values()])) == 4
    for secret in [*first.values(), *second.values(), PASSWORD["token"]]:
        assert secret not in path.read_text()
        assert secret not in caplog.text
    c = client(tmp_path)
    assert c.post(LOGIN, json={"credential": first["revocation"]}).status_code == 401
    assert c.post(REVOKE, json={"credential": first["credential"]}).status_code == 400
    assert c.post(REVOKE, json={"revocation": first["credential"]}).json() == {"ok": True}
    login = {"credential": first["credential"]}
    res = c.post(LOGIN, json=login)
    assert res.json() == {"ok": True}
    assert res.headers["cache-control"] == "no-store"
    assert all(s in res.headers["set-cookie"] for s in [SESSION_COOKIE, "Secure", "HttpOnly", "SameSite=lax"])
    assert c.get("/api/auth/check").status_code == 200
    c.cookies.clear()
    c.cookies.set(SESSION_COOKIE, "expired")
    for _ in range(2):
        res = c.post(REVOKE, json={"revocation": first["revocation"]})
        assert res.json() == {"ok": True}
        assert "set-cookie" not in res.headers
    assert client(tmp_path).post(LOGIN, json=login).status_code == 401
    assert c.post(LOGIN, json={"credential": second["credential"]}).status_code == 200


def test_registration_requires_both_and_limits_password_guesses(tmp_path):
    c = client(tmp_path)
    assert c.post(REGISTER, json=PASSWORD).status_code == 401
    c.post("/api/auth", json=PASSWORD)
    for _ in range(auth._MAX_PASSWORD_CHANGE_FAILURES):
        assert c.post(REGISTER, json={"token": "wrong"}).status_code == 403
    assert c.post(REGISTER, json=PASSWORD).status_code == 429
    assert not biometric.store_path(tmp_path).exists()


@pytest.mark.parametrize("new", ["old-secret", "new-secret"])
def test_password_rotation(tmp_path, new):
    c = client(tmp_path)
    login = {"credential": enroll(c)["credential"]}
    assert client(tmp_path, password="changed").post(LOGIN, json=login).status_code == 401
    settings = "/api/auth/settings"
    assert c.post(settings, json={"password": new, "current_password": "bad"}).status_code == 403
    assert c.post(LOGIN, json=login).status_code == 200
    assert c.post(settings, json={"password": new, "current_password": "old-secret"}).status_code == 200
    assert client(tmp_path).post(LOGIN, json=login).status_code == 401


def test_failed_password_write_preserves_registration(tmp_path, monkeypatch):
    c = client(tmp_path)
    login = {"credential": enroll(c)["credential"]}

    def fail_write(*args):
        raise OSError("write failed")

    monkeypatch.setattr("ciao.web.routes_api._write_env_values", fail_write)
    with pytest.raises(OSError, match="write failed"):
        c.post("/api/auth/settings", json={"password": "new-secret", "current_password": "old-secret"})
    assert client(tmp_path).post(LOGIN, json=login).status_code == 200


def test_cleanup_failure_cannot_revive_registration_on_password_reuse(tmp_path, monkeypatch):
    c = client(tmp_path)
    login = {"credential": enroll(c)["credential"]}
    retired = biometric.store_path(tmp_path).with_suffix(".retired")
    unlink = Path.unlink

    def fail_cleanup(path, *args, **kwargs):
        if path == retired:
            raise OSError("cleanup failed")
        return unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_cleanup)
    for old, new in [("old-secret", "new-secret"), ("new-secret", "old-secret")]:
        res = c.post("/api/auth/settings", json={"password": new, "current_password": old})
        assert res.status_code == 200
    assert retired.exists()
    assert client(tmp_path).post(LOGIN, json=login).status_code == 401


def test_expiry_does_not_slide_and_capacity_recovers(tmp_path, monkeypatch):
    monkeypatch.setattr(biometric, "MAX_DEVICES", 1)
    now = 1000
    monkeypatch.setattr(biometric, "time", SimpleNamespace(time=lambda: now))
    c = client(tmp_path)
    login = {"credential": enroll(c)["credential"]}
    assert c.post(REGISTER, json=PASSWORD).status_code == 409
    now += biometric.LIFETIME - 1
    assert c.post(LOGIN, json=login).status_code == 200
    now += 1
    assert c.post(LOGIN, json=login).status_code == 401
    assert c.post(REGISTER, json=PASSWORD).status_code == 200


def test_origin_transport_and_bootstrap(tmp_path):
    c = client(tmp_path)
    pair = enroll(c)
    for route, payload in [(REGISTER, PASSWORD), (LOGIN, {"credential": pair["credential"]}),
                           (REVOKE, {"revocation": pair["revocation"]})]:
        assert c.post(route, json=payload, headers={"Origin": "https://evil.example"}).status_code == 403
        assert c.post(route, json=[]).status_code == 400
    http = client(tmp_path, url="http://ciao.example")
    assert http.post(LOGIN, json={"credential": pair["credential"]}).status_code == 403
    c.app.state.config.bootstrap_mode = True
    assert c.post(REGISTER, json=PASSWORD).status_code == 409
    assert c.post(LOGIN, json={"credential": pair["credential"]}).status_code == 409


def test_rate_limit_does_not_block_revocation(tmp_path, monkeypatch):
    c = client(tmp_path)
    pair = enroll(c)
    monkeypatch.setattr(auth, "_MAX_LOGIN_ATTEMPTS", 3)
    assert c.post(LOGIN, json={"credential": "wrong"}).status_code == 401
    assert c.post(LOGIN, json={"credential": pair["credential"]}).status_code == 429
    for _ in range(3):
        assert c.post(REVOKE, json={"revocation": pair["revocation"]}).status_code == 200
    assert c.post(REVOKE, json={"revocation": pair["revocation"]}).status_code == 429


def test_corrupt_store_fails_closed(tmp_path):
    c = client(tmp_path)
    pair = enroll(c)
    path = biometric.store_path(tmp_path)
    path.write_text("broken")
    res = c.post(LOGIN, json={"credential": pair["credential"]})
    assert res.status_code == 503 and "set-cookie" not in res.headers
    assert c.post(REGISTER, json=PASSWORD).status_code == 503
    assert path.read_text() == "broken"
