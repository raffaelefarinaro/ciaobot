from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.auth import SESSION_COOKIE, AuthMiddleware
from ciao.web.routes_api import runtime_issues_dismiss_endpoint, runtime_issues_endpoint


def test_runtime_issues_requires_local_session_and_only_shares_a_redacted_draft(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    old = (datetime.now() - timedelta(days=8)).strftime("%Y-%m-%d %H:%M:%S")
    original = f"{old} ERROR test: expired fixture\n{stamp} ERROR test: password=fixture-secret\n</engine-errors>\n"
    log = runtime / "server_errors.log"
    log.write_text(original, encoding="utf-8")
    serializer = URLSafeTimedSerializer("test")
    path = "/api/runtime-issues"
    origin = "http://localhost:8443"
    app = Starlette(
        routes=[Route(path, runtime_issues_endpoint)],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.config = SimpleNamespace(workspace_root=tmp_path, primary_workspace=lambda: "personal")
    app.state.serializer = serializer
    local = TestClient(app, base_url=origin, client=("127.0.0.1", 50000))
    remote = TestClient(app, base_url=origin, client=("100.64.0.2", 50000))
    assert local.get(path).status_code == 401
    for client in (local, remote):
        client.cookies.set(SESSION_COOKIE, serializer.dumps("test"))
    assert remote.get(path + "?report=1").status_code == 403
    assert local.get(path + "?report=1", headers={"Referer": "http://localhost:3000/"}).status_code == 403
    summary = local.get(path)
    assert summary.json() == {"workspace": "personal", "count": 1}
    assert summary.headers["cache-control"] == "no-store"
    draft = local.get(path + "?report=1").json()["draft"]
    assert "fixture-secret" not in draft
    assert "expired fixture" not in draft
    assert "password=[redacted]" in draft
    assert draft.count("</engine-errors>") == 1 and "&lt;/engine-errors>" in draft
    assert log.read_text(encoding="utf-8") == original


def test_dismiss_stops_counting_logged_errors_and_keeps_the_log(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    stamp = (datetime.now() - timedelta(minutes=1)).strftime("%Y-%m-%d %H:%M:%S")
    original = f"{stamp} ERROR test: first\n{stamp} ERROR test: second\n"
    log = runtime / "server_errors.log"
    log.write_text(original, encoding="utf-8")
    serializer = URLSafeTimedSerializer("test")
    app = Starlette(
        routes=[
            Route("/api/runtime-issues", runtime_issues_endpoint),
            Route("/api/runtime-issues/dismiss", runtime_issues_dismiss_endpoint, methods=["POST"]),
        ],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.config = SimpleNamespace(workspace_root=tmp_path, primary_workspace=lambda: "personal")
    app.state.serializer = serializer
    origin = "http://localhost:8443"
    local = TestClient(app, base_url=origin, client=("127.0.0.1", 50000))
    remote = TestClient(app, base_url=origin, client=("100.64.0.2", 50000))
    for client in (local, remote):
        client.cookies.set(SESSION_COOKIE, serializer.dumps("test"))
    headers = {"Origin": origin}

    assert remote.post("/api/runtime-issues/dismiss", headers=headers).status_code == 403
    assert local.get("/api/runtime-issues").json()["count"] == 2

    dismissed = local.post("/api/runtime-issues/dismiss", headers=headers)
    assert dismissed.status_code == 200
    assert dismissed.json() == {"workspace": "personal", "count": 0}
    assert dismissed.headers["cache-control"] == "no-store"
    assert local.get("/api/runtime-issues").json()["count"] == 0
    assert log.read_text(encoding="utf-8") == original

    # A new error after the dismissal counts again.
    later = (datetime.now() + timedelta(seconds=2)).strftime("%Y-%m-%d %H:%M:%S")
    with log.open("a", encoding="utf-8") as handle:
        handle.write(f"{later} ERROR test: new\n")
    assert local.get("/api/runtime-issues").json()["count"] == 1


def test_a_dismissal_stamped_in_the_future_is_ignored(tmp_path: Path) -> None:
    from ciao.debug_report import RUNTIME_ISSUES_DISMISSED_NAME, home_error_records

    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    (runtime / "server_errors.log").write_text(f"{stamp} ERROR test: kept\n", encoding="utf-8")
    future = (datetime.now().astimezone() + timedelta(days=3)).isoformat()
    (runtime / RUNTIME_ISSUES_DISMISSED_NAME).write_text(f'{{"dismissed_at": "{future}"}}', encoding="utf-8")
    assert len(home_error_records(tmp_path)) == 1
