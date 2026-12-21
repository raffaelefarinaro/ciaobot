"""Fake old engines plus a disposable macOS socket and lock. No launchd jobs."""

import json
import os
import socket
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest

from ciao import legacy_listener as legacy
from ciao.macos_service import DesktopRuntime


@pytest.mark.skipif(sys.platform != "darwin", reason="Darwin lsof output contract")
def test_darwin_proves_real_lock_and_listener_in_disposable_directory(tmp_path):
    import fcntl

    workspace = tmp_path / "Disposable install"
    runtime = workspace / ".runtime"
    runtime.mkdir(parents=True)
    with socket.socket() as listener, (runtime / "server.lock").open("w", encoding="utf-8") as lock:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        owner = dict(pid=os.getpid(), workspace=str(workspace), runtime=str(runtime), status="running", port=port)
        json.dump(owner, lock)
        lock.flush()
        old = DesktopRuntime(str(workspace), str(runtime), port, "", "")
        probe = Mock(return_value={"version": "1.6.1", "overall_ready": True, "desktop_api_version": 1})
        assert legacy.identify(old, os.getpid(), "python", owner, probe) == "1.6.1"
        probe.assert_called_once_with(port, "/api/startup-status")


@pytest.fixture
def engine(tmp_path, monkeypatch):
    workspace = tmp_path / "Old workspace"
    root = workspace / ".runtime"
    root.mkdir(parents=True)
    runtime = DesktopRuntime(str(workspace), str(root), 8443, "", "")
    owner = dict(pid=321, status="running", workspace=str(workspace), runtime=str(root), port=8443)
    lock = root / "server.lock"
    lock.write_text(json.dumps(owner))
    status = dict(version="1.5.0", desktop_api_version=1, overall_ready=True)
    get = Mock(return_value=status)
    opened = SimpleNamespace(stdout="p321\nf4\n", stderr="")
    listening = SimpleNamespace(stdout="p321\nf10\nn127.0.0.1:8443\n", stderr="")
    run = Mock(side_effect=[opened, listening, opened, listening])
    monkeypatch.setattr(legacy, "subprocess", SimpleNamespace(run=run))
    monkeypatch.setattr(legacy, "sys", SimpleNamespace(platform="darwin"))

    def identify(pid=321, kind="installer_env"):
        return legacy.identify(runtime, pid, kind, owner, get)

    return SimpleNamespace(
        identify=identify, owner=owner, lock=lock, status=status, get=get, run=run,
        opened=opened, listening=listening,
    )


@pytest.mark.parametrize("version", [
    "1.0.0", "1.0.1", "1.1.0", "1.2.0", "1.2.1", "1.3.0", "1.4.0", "1.5.0", "1.6.0", "1.6.1",
])
def test_proves_unfiltered_ownership_around_status(engine, version):
    engine.status["version"] = version
    assert engine.identify() == version
    engine.get.assert_called_once_with(8443, "/api/startup-status")
    flags = dict(capture_output=True, text=True, encoding="utf-8", timeout=2, check=True)
    assert engine.run.call_args_list == [
        call(["/usr/sbin/lsof", "-nP", "-Fpf", "--", str(engine.lock)], **flags),
        call(["/usr/sbin/lsof", "-nP", "-Fpfn", "-iTCP:8443", "-sTCP:LISTEN"], **flags),
    ] * 2


def test_wildcard_listener(engine):
    engine.listening.stdout = "p321\nf8\nn*:8443\n"
    assert engine.identify(kind="checkout") == "1.5.0"


@pytest.mark.parametrize("pid", [None, 0, 1, True, 321.0, 322])
def test_unknown_or_different_job(engine, pid):
    assert engine.identify(pid) == ""
    engine.run.assert_not_called()


@pytest.mark.parametrize("kind", ["", "unknown", "server_host"])
def test_requires_direct_job(engine, kind):
    assert engine.identify(kind=kind) == ""
    engine.run.assert_not_called()


def test_no_probe_outside_mac(engine):
    legacy.sys.platform = "linux"
    assert engine.identify() == ""
    engine.run.assert_not_called()


@pytest.mark.parametrize("change", [
    {"status": "stopped"}, {"workspace": "."}, {"runtime": None}, {"pid": 321.0},
    {"port": 8443.0}, {"port": 8444}, {"startup_id": "newer"}, {"pid": None},
])
def test_bad_lock_metadata(engine, change):
    engine.owner.update(change)
    assert engine.identify() == ""
    engine.run.assert_not_called()


@pytest.mark.parametrize("change", [
    {"version": v} for v in (
        "1.7.0", "1.8.0", "1.9.0", "1.10.0", "2.0.0", "1.5", "1.5.0rc1", "1.6.0\n", 1.0, None,
    )
] + [
    {"pid": 321}, {"startup_id": ""}, {"overall_ready": 1}, {"port_in_use": True},
    {"desktop_api_version": True},
])
def test_never_downgrade_identity_proof(engine, change):
    engine.status.update(change)
    assert engine.identify() == ""


@pytest.mark.parametrize("listing", [
    "", "p322\nf8\nn*:8443\n", "p321\nf8\nn*:8443\np999\nf9\nn127.0.0.1:8443\n",
    "p321\nf8\nn192.168.0.1:8443\n", "p321\nf8\nn*:8444\n", "p321\n",
])
def test_listener_must_be_unambiguous(engine, listing):
    engine.listening.stdout = listing
    assert engine.identify() == ""
    engine.get.assert_not_called()


@pytest.mark.parametrize("listing", ["", "p321\n", "p322\nf4\n", "p321\nf4\np322\nf5\n", "p3210\nf4\n"])
def test_job_must_be_only_lock_opener(engine, listing):
    engine.opened.stdout = listing
    assert engine.identify() == ""
    engine.get.assert_not_called()


def test_refuses_partial_listing(engine):
    engine.opened.stderr = "warning"
    assert engine.identify() == ""


@pytest.mark.parametrize("failure", [
    OSError(), subprocess.TimeoutExpired("lsof", 2), subprocess.CalledProcessError(1, "lsof"),
])
def test_failed_system_probe(engine, failure):
    engine.run.side_effect = failure
    assert engine.identify() == ""


def test_failed_status_probe(engine):
    engine.get.side_effect = RuntimeError("probe failed")
    assert engine.identify() == ""


def test_listener_changed_during_request(engine):
    foreign = SimpleNamespace(stdout="p322\nf8\nn*:8443\n", stderr="")
    engine.run.side_effect = [engine.opened, engine.listening, engine.opened, foreign]
    assert engine.identify() == ""


def test_lock_replaced_during_request(engine):
    def replace(port, path):
        copy = engine.lock.with_suffix(".copy")
        copy.write_bytes(engine.lock.read_bytes())
        copy.replace(engine.lock)
        return engine.status

    engine.get.side_effect = replace
    assert engine.identify() == ""


def test_stale_owner(engine):
    engine.lock.write_text(json.dumps({**engine.owner, "status": "stopped"}))
    assert engine.identify() == ""


@pytest.mark.parametrize("ids", [[], ["chat-a", "chat-b"]])
def test_active_chats(ids):
    get = Mock(return_value={"active_chat_ids": ids})
    assert legacy.active_count(9090, get) == len(ids)
    get.assert_called_once_with(9090, "/api/active-chats")


@pytest.mark.parametrize("payload", [
    None, [], {}, {"active_chat_ids": "abc"}, {"active_chat_ids": ["a", None]},
    {"active_chat_ids": [" "]}, {"active_chat_ids": [False]},
])
def test_malformed_answer_is_never_idle(payload):
    with pytest.raises(ValueError):
        legacy.active_count(8443, Mock(return_value=payload))
