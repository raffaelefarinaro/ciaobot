from __future__ import annotations

import asyncio
import json
import os
import threading
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao import server_health as sh
from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_server_health import server_health_endpoint


def _state(tmp_path: Path, **overrides):
    config = SimpleNamespace(
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        pwa_port=8443,
        disabled_providers=(),
    )
    state = SimpleNamespace(
        config=config,
        engine_started_monotonic=sh.time.monotonic() - 125,
    )
    for key, value in overrides.items():
        setattr(state, key, value)
    return state


def _patch_probes(monkeypatch, **overrides):
    values = {
        "platform_name": lambda: "linux",
        "cpu_percent": lambda platform: 12.5,
        "memory_usage": lambda platform: {"used": 2_000, "total": 8_000},
        "disk_usage_for": lambda path: {"used": 4_000, "total": 20_000},
        "service_check": lambda platform: sh._check("service", "ok", "Systemd service", "active"),
        "reverse_proxy_check": lambda platform, port: sh._check(
            "reverse_proxy", "ok", "Reverse proxy", "Caddy active"
        ),
        "diagnostic_events": lambda workspace, runtime: [],
        "_installed_providers": lambda config: [],
    }
    values.update(overrides)
    for name, value in values.items():
        monkeypatch.setattr(sh, name, value)


def _fixed_clock(monkeypatch, start: float = 1000.0):
    clock = {"now": start}
    monkeypatch.setattr(sh, "_clock", lambda: clock["now"])
    return clock


def test_snapshot_contract_alerts_and_bytes(tmp_path, monkeypatch):
    _patch_probes(
        monkeypatch,
        cpu_percent=lambda platform: 95.0,
        memory_usage=lambda platform: {"used": 7_500, "total": 8_000},
        disk_usage_for=lambda path: {"used": 19_000, "total": 20_000},
        service_check=lambda platform: sh._check("service", "warning", "Systemd service", "inactive"),
        reverse_proxy_check=lambda platform, port: sh._check(
            "reverse_proxy", "warning", "Reverse proxy", "not active"
        ),
    )

    async def backup_status():
        return {"state": "offline", "reason": "password=backup-secret /private/path"}

    updates = SimpleNamespace(status=lambda: {"phase": "failed", "version": "9.9.9"})
    state = _state(
        tmp_path,
        backup_service=SimpleNamespace(status=backup_status),
        linux_updates=updates,
    )

    payload = asyncio.run(sh.snapshot(state))
    assert set(payload) == {
        "platform",
        "cpu_percent",
        "memory",
        "disk",
        "uptime_seconds",
        "version",
        "checks",
        "events",
        "alerts",
    }
    assert payload["platform"] == "linux"
    assert payload["cpu_percent"] == 95.0
    assert payload["memory"] == {"used": 7_500, "total": 8_000}
    assert payload["disk"] == {"used": 19_000, "total": 20_000}
    assert isinstance(payload["uptime_seconds"], int) and payload["uptime_seconds"] >= 124
    assert payload["version"] == sh.__version__
    assert [check["id"] for check in payload["checks"]] == [
        "service",
        "reverse_proxy",
        "backup",
        "providers",
    ]
    assert payload["alerts"] == [
        "cpu_high",
        "memory_high",
        "disk_low",
        "service_unhealthy",
        "reverse_proxy_unhealthy",
        "update_failed",
        "backup_offline",
    ]
    assert "backup-secret" not in json.dumps(payload)
    assert "/private/path" not in json.dumps(payload)


def test_snapshot_without_optional_services_is_unknown_not_error(tmp_path, monkeypatch):
    _patch_probes(monkeypatch)
    payload = asyncio.run(sh.snapshot(_state(tmp_path)))
    checks = {check["id"]: check for check in payload["checks"]}
    assert checks["backup"]["status"] == "unknown"
    assert checks["providers"]["status"] == "unknown"
    assert payload["alerts"] == []


def test_update_alert_only_when_recent_on_linux(tmp_path, monkeypatch):
    _patch_probes(monkeypatch)
    root = tmp_path / "updates"
    root.mkdir()
    result = root / "result.json"
    result.write_text("{}")
    state = _state(
        tmp_path,
        linux_updates=SimpleNamespace(root=root, status=lambda: {"phase": "rolled_back"}),
    )
    payload = asyncio.run(sh.snapshot(state))
    assert "update_rolled_back" in payload["alerts"]

    old = sh.time.time() - sh.UPDATE_ALERT_WINDOW_S - 60
    os.utime(result, (old, old))
    payload = asyncio.run(sh.snapshot(state))
    assert "update_rolled_back" not in payload["alerts"]
    assert sh._recent_update_phase(state, "macos") == ""


def test_backup_status_cached_and_problem_is_sanitized(tmp_path, monkeypatch):
    clock = _fixed_clock(monkeypatch)
    calls = []

    async def backup_status():
        calls.append(1)
        return {
            "state": "needs_attention" if len(calls) > 1 else "ready",
            "reason": "token=ghp_secret /home/owner/private",
            "remote": "https://token@example.test/repo",
        }

    _patch_probes(monkeypatch)
    state = _state(tmp_path, backup_service=SimpleNamespace(status=backup_status))

    first = asyncio.run(sh.snapshot(state))
    again = asyncio.run(sh.snapshot(state))
    assert len(calls) == 1
    assert "backup_needs_attention" not in first["alerts"]
    assert "backup_needs_attention" not in again["alerts"]

    clock["now"] += sh.BACKUP_STATUS_TTL_S + 1
    later = asyncio.run(sh.snapshot(state))
    assert len(calls) == 2
    assert "backup_needs_attention" in later["alerts"]
    assert "ghp_secret" not in json.dumps(later)
    assert "owner/private" not in json.dumps(later)


def test_provider_probe_is_installed_enabled_only_off_loop_cached_and_detects_loss(tmp_path, monkeypatch):
    clock = _fixed_clock(monkeypatch)
    monkeypatch.setattr(sh, "_provider_cli_present", lambda provider: True)
    seen_calls = []
    current_auth = {"value": "oauth"}

    thread_ids = []
    main_thread = threading.get_ident()

    def fake_status(descriptor, config, env, **kwargs):
        seen_calls.append((descriptor.id, kwargs))
        thread_ids.append(threading.get_ident())
        auth = current_auth["value"]
        return {"auth": auth, "ok": auth == "oauth"}

    monkeypatch.setattr("ciao.setup_status.provider_connection_status", fake_status)
    _patch_probes(monkeypatch, _installed_providers=sh._installed_providers)
    state = _state(tmp_path)
    state.config.disabled_providers = ("opencode",)

    first = asyncio.run(sh.snapshot(state))
    # Only installed, enabled local probes run; agy is never polled here.
    assert {call[0] for call in seen_calls} == {"claude", "codex"}
    assert all(thread != main_thread for thread in thread_ids)
    assert "provider_signed_out" not in first["alerts"]
    checks = {check["id"]: check for check in first["checks"]}
    assert checks["providers"]["status"] == "ok"

    asyncio.run(sh.snapshot(state))
    assert len(seen_calls) == 2  # cached for 10 minutes

    clock["now"] += sh.PROVIDER_STATUS_TTL_S + 1
    second = asyncio.run(sh.snapshot(state))
    assert len(seen_calls) == 4  # both claude and codex refreshed once
    assert "provider_signed_out" not in second["alerts"]  # still signed in on refresh

    current_auth["value"] = "logged_out"
    clock["now"] += sh.PROVIDER_STATUS_TTL_S + 1
    third = asyncio.run(sh.snapshot(state))
    assert "provider_signed_out" in third["alerts"]
    provider_check = {check["id"]: check for check in third["checks"]}["providers"]
    assert provider_check["status"] == "warning"
    assert "Claude Code" in provider_check["detail"]

    clock["now"] += sh.PROVIDER_STATUS_TTL_S + 1
    fourth = asyncio.run(sh.snapshot(state))
    assert "provider_signed_out" in fourth["alerts"]  # persistent while still lost


def test_provider_signed_out_without_prior_connection_does_not_alert(tmp_path, monkeypatch):
    _fixed_clock(monkeypatch)
    monkeypatch.setattr(sh, "_provider_cli_present", lambda provider: True)
    seen = []

    def fake_status(descriptor, config, env, **kwargs):
        seen.append(descriptor.id)
        return {"auth": "logged_out", "ok": False}

    monkeypatch.setattr("ciao.setup_status.provider_connection_status", fake_status)
    _patch_probes(monkeypatch, _installed_providers=sh._installed_providers)
    payload = asyncio.run(sh.snapshot(_state(tmp_path)))
    assert seen
    assert "provider_signed_out" not in payload["alerts"]
    provider_check = {check["id"]: check for check in payload["checks"]}["providers"]
    assert provider_check["status"] == "unknown"


def test_events_are_fixed_summaries_without_raw_text(tmp_path, monkeypatch):
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    secrets = [
        "password=secret123",
        "CIAO_AUTH_TOKEN=envsecret",
        "ghp_abcdefghijk",
        "https://user:pass@host.example/private",
        str(tmp_path),
    ]
    (runtime / "server_errors.log").write_text(
        f"{stamp} ERROR app: {secrets[0]} {secrets[1]} at {secrets[4]}\r\n"
        f"{stamp} WARNING app: {secrets[2]} {secrets[3]}\r\n",
        encoding="utf-8",
    )
    (runtime / "job_runs.jsonl").write_text(
        json.dumps({
            "job": "branch_backup",
            "label": "Secret label " + secrets[0],
            "status": "error",
            "ended_at": "2026-01-02T03:04:05Z",
            "error": "api_key=jobsecret /home/someone/private",
        }) + "\n"
        + json.dumps({
            "job": "attacker_job_id",
            "label": "private label",
            "status": "error",
            "ended_at": "2026-01-03T03:04:05Z",
            "error": "private error",
        }) + "\n",
        encoding="utf-8",
    )
    _patch_probes(monkeypatch, diagnostic_events=sh.diagnostic_events)
    payload = asyncio.run(sh.snapshot(_state(tmp_path)))
    events = payload["events"]
    assert len(events) == 4
    assert {event["message"] for event in events} <= {
        "Engine error recorded",
        "Engine warning recorded",
        "Memory backup failed",
        "Background job failed",
    }
    rendered = json.dumps(payload)
    for secret in [*secrets, "secret label", "jobsecret", "attacker_job_id", "private label", "private error"]:
        assert secret not in rendered
    for event in events:
        parsed = datetime.fromisoformat(event["time"])
        assert parsed.tzinfo is not None and parsed.utcoffset() == timedelta(0)
        assert event["level"] in {"error", "warning", "info"}


def test_event_reads_reject_symlinks_fifos_and_bound_bytes(tmp_path):
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    target = tmp_path / "outside.log"
    target.write_text("2026-01-02 03:04:05 ERROR hidden: secret\n", encoding="utf-8")
    link = runtime / "server_errors.log"
    link.symlink_to(target)
    assert sh._error_events(tmp_path) == []
    link.unlink()

    fifo = runtime / "server_errors.log"
    if hasattr(os, "mkfifo"):
        os.mkfifo(fifo)
        assert sh._read_tail(fifo, 1024) is None
        assert sh._error_events(tmp_path) == []
        fifo.unlink()

    big = runtime / "server_errors.log"
    head = "2026-01-01 00:00:00 ERROR old: " + "X" * (sh.MAX_ERROR_LOG_READ_BYTES + 5000) + "\n"
    tail = "2026-01-02 03:04:05 ERROR recent: secret\n"
    big.write_text(head + tail, encoding="utf-8")
    data = sh._read_tail(big, sh.MAX_ERROR_LOG_READ_BYTES)
    assert data is not None and len(data) <= sh.MAX_ERROR_LOG_READ_BYTES
    assert sh._read_tail(big, 20) is not None
    assert len(sh._read_tail(big, 20) or b"") <= 20
    expected = (
        datetime.strptime("2026-01-02 03:04:05", "%Y-%m-%d %H:%M:%S")
        .astimezone(sh.UTC)
        .isoformat(timespec="seconds")
    )
    events = sh._error_events(tmp_path)
    assert events == [{
        "time": expected,
        "level": "error",
        "message": "Engine error recorded",
    }]


def test_metric_parsers():
    assert sh.parse_proc_stat_cpu("cpu 100 0 50 850 0 0 0 0 0 0\n") == (1000, 850)
    assert sh.cpu_percent_between((1000, 850), (1200, 950)) == 50.0
    mem = sh.parse_meminfo("MemTotal: 1024 kB\nMemAvailable: 256 kB\nMemFree: 1 kB\n")
    assert mem == {"used": 768 * 1024, "total": 1024 * 1024}
    vm = sh.parse_vm_stat(
        "Mach Virtual Memory Statistics: (page size of 4096 bytes)\n"
        "Pages free: 100.\nPages inactive: 50.\nPages speculative: 50.\n",
        total=4096 * 1000,
    )
    assert vm == {"used": 4096 * 800, "total": 4096 * 1000}


def test_systemd_and_reverse_proxy_use_fixed_commands_no_shell(tmp_path, monkeypatch):
    calls: list[list[str]] = []

    def fake_run(argv, *, timeout=3.0):
        calls.append(list(argv))
        if "ciaobot.service" in argv:
            return SimpleNamespace(
                returncode=0,
                stdout="LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\n",
            )
        if "caddy.service" in argv:
            return SimpleNamespace(
                returncode=0,
                stdout="LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\n",
            )
        return SimpleNamespace(
            returncode=0,
            stdout="LoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\n",
        )

    monkeypatch.setattr(sh, "_run_command", fake_run)
    monkeypatch.setattr(sh, "_tailscale_serve_configured", lambda port: False)
    service = sh.service_check("linux")
    assert service["status"] == "ok"
    # An active Caddy unit alone does not prove it routes this engine.
    proxy = sh.reverse_proxy_check("linux", 8443)
    assert proxy["status"] == "unknown"
    assert all(call[0].endswith("systemctl") for call in calls)
    assert all("-c" not in call for call in calls)
    assert all(
        "ciaobot.service" in call or "caddy.service" in call or "nginx.service" in call
        for call in calls
    )


def test_stopped_unused_proxy_does_not_override_running_proxy(monkeypatch):
    monkeypatch.setattr(sh, "_tailscale_serve_configured", lambda port: False)
    monkeypatch.setattr(sh, "_unit_properties", lambda unit: {
        "LoadState": "loaded",
        "ActiveState": "active" if unit == "caddy.service" else "inactive",
        "SubState": "running" if unit == "caddy.service" else "dead",
    })
    result = sh.reverse_proxy_check("linux", 8443)
    assert result["status"] == "unknown"
    assert "Caddy" in result["detail"]


def test_reverse_proxy_warning_tailscale_ok_and_unknown(monkeypatch):
    monkeypatch.setattr(
        sh,
        "_run_command",
        lambda argv, *, timeout=3.0: SimpleNamespace(
            returncode=0,
            stdout="LoadState=loaded\nActiveState=failed\nSubState=failed\nUnitFileState=enabled\n",
        ),
    )
    monkeypatch.setattr(sh, "_tailscale_serve_configured", lambda port: False)
    assert sh.reverse_proxy_check("linux", 8443)["status"] == "warning"
    monkeypatch.setattr(sh, "_tailscale_serve_configured", lambda port: True)
    result = sh.reverse_proxy_check("linux", 8443)
    assert result["status"] == "ok"
    assert "Tailscale Serve" in result["detail"]


@pytest.mark.parametrize(
    ("in_app", "expected"),
    [(True, ["backup", "providers"]), (False, ["service", "backup", "providers"])],
)
def test_macos_snapshot_omits_checks_that_do_not_apply(tmp_path, monkeypatch, in_app, expected):
    _patch_probes(
        monkeypatch,
        platform_name=lambda: "macos",
        service_check=sh.service_check,
        reverse_proxy_check=sh.reverse_proxy_check,
    )
    monkeypatch.setattr(sh, "running_from_app_bundle", lambda: in_app)
    monkeypatch.setattr(
        sh,
        "_run_command",
        lambda argv, *, timeout=3.0: SimpleNamespace(returncode=0, stdout="\tstate = not running\n"),
    )
    payload = asyncio.run(sh.snapshot(_state(tmp_path)))
    assert [check["id"] for check in payload["checks"]] == expected
    # A LaunchAgent install still warns when its service is down.
    assert payload["alerts"] == ([] if in_app else ["service_unhealthy"])


async def test_concurrent_snapshots_share_one_probe_and_do_not_cache_completed(tmp_path, monkeypatch):
    _patch_probes(monkeypatch)
    calls = 0
    original = sh._build_base_snapshot

    def slow_base(state):
        nonlocal calls
        calls += 1
        sh.time.sleep(0.05)
        return original(state)

    monkeypatch.setattr(sh, "_build_base_snapshot", slow_base)
    state = _state(tmp_path)
    results = await asyncio.gather(*(sh.snapshot(state) for _ in range(5)))
    assert calls == 1
    assert all(result == results[0] for result in results)
    await sh.snapshot(state)
    assert calls == 2


def test_route_returns_no_store_and_requires_session(tmp_path, monkeypatch):
    _patch_probes(monkeypatch)
    path = "/api/server/health"
    serializer = URLSafeTimedSerializer("test")
    app = Starlette(
        routes=[Route(path, server_health_endpoint)],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.config = SimpleNamespace(
        workspace_root=tmp_path, pwa_port=8443, disabled_providers=()
    )
    app.state.engine_started_monotonic = sh.time.monotonic() - 5
    with TestClient(app) as client:
        assert client.get(path).status_code == 401
        client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
        response = client.get(path, headers={"X-Forwarded-Host": "attacker.test"})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        body = response.json()
        assert body["platform"] in {"macos", "linux", "other"}
        assert "alerts" in body and "checks" in body and "events" in body


def test_route_hides_snapshot_exception(monkeypatch):
    async def boom(state):
        raise RuntimeError("secret internal path")

    monkeypatch.setattr("ciao.web.routes_server_health.snapshot", boom)
    app = Starlette(routes=[Route("/api/server/health", server_health_endpoint)])
    with TestClient(app) as client:
        response = client.get("/api/server/health")
        assert response.status_code == 500
        assert response.json() == {"error": "Server health unavailable"}
        assert "secret" not in response.text
        assert response.headers["cache-control"] == "no-store"
