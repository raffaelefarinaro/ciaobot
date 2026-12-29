"""The service transaction, entirely inside a temporary installation."""

import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

from ciao import linux_supervisor as ls


REQUEST = {"owner": "operation-1", "version": "99.0.1"}
IDLE = {"draining": True, "schedule_work_count": 0, "active_chat_ids": []}


def process(pid, code=None):
    child = Mock(pid=pid)
    child.poll.return_value = code
    child.terminate.side_effect = lambda: setattr(child.poll, "return_value", -15)
    return child


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.delenv("PWA_PORT", raising=False)
    (tmp_path / ".env").write_text("PWA_PORT=8543\n")
    service = ls.Supervisor(tmp_path / "state", tmp_path)
    path = service.python(REQUEST["version"])
    path.parent.mkdir(parents=True)
    path.symlink_to(sys.executable)
    ls._write(service.result, dict(REQUEST, phase="restarting"))
    ls._write(service.request, REQUEST)
    monkeypatch.setattr(ls, "_loopback", Mock(side_effect=AssertionError("unexpected network call")))
    return service


def test_launch_selects_active_venv_and_keeps_base(service, monkeypatch):
    popen = Mock()
    monkeypatch.setattr(ls.subprocess, "Popen", popen)
    monkeypatch.setenv("PATH", f"{Path(sys.executable).parent}:/usr/bin")
    monkeypatch.setenv("CIAO_LINUX_TRIAL", "inherited")
    service.spawn(REQUEST["version"])
    assert service.port == 8543
    python = service.python(REQUEST["version"])
    assert popen.call_args.args[0] == [str(python), "-I", "-B", "-m", "ciao.cli", "run", "--supervised"]
    env = popen.call_args.kwargs["env"]
    assert env["PATH"].split(":")[0] == str(python.parent)
    assert env["CIAO_LINUX_SUPERVISED"] == "1"
    assert env["CIAO_LINUX_BASE_VERSION"] == ls.__version__
    assert "CIAO_LINUX_TRIAL" not in env
    service.spawn(REQUEST["version"], trial=REQUEST["owner"])
    assert popen.call_args.kwargs["env"]["CIAO_LINUX_TRIAL"] == REQUEST["owner"]


@pytest.mark.parametrize("answer", [
    {}, dict(IDLE, schedule_work_count=1), dict(IDLE, schedule_work_count=False),
    dict(IDLE, active_chat_ids=["busy"]), dict(IDLE, draining=False),
    {"draining": True, "active_chat_ids": []},
])
def test_refuses_unknown_owner_or_busy_engine(service, monkeypatch, answer):
    http = Mock(side_effect=[{"pid": 101}, answer])
    monkeypatch.setattr(ls, "_loopback", http)
    child = process(101)
    assert service.update(child, ls.__version__) == (child, ls.__version__)
    child.terminate.assert_not_called()
    http.assert_called_with(service.port, "/api/admin/drain", owner=REQUEST["owner"], require_existing=True)
    assert not service.request.exists()
    assert ls._read(service.result) == dict(REQUEST, phase="failed")


@pytest.mark.parametrize("version", ["../../bad", "1.0.0rc1", "1.0.0\n", "01.0.0", "90.0.0"])
def test_invalid_or_missing_release_never_stops_engine(service, version):
    ls._write(service.request, dict(REQUEST, version=version))
    child = process(101)
    service.update(child, ls.__version__)
    child.terminate.assert_not_called()
    assert ls._read(service.result)["phase"] == "failed"


def test_expired_handoff_never_reclaims_drain(service):
    ls._write(service.result, dict(REQUEST, phase="failed"))
    child = process(101)
    service.update(child, ls.__version__)
    child.terminate.assert_not_called()
    assert not service.pending.exists() and not service.request.exists()


def test_different_listener_never_gets_owner(service, monkeypatch):
    http = Mock(return_value={"pid": 999})
    monkeypatch.setattr(ls, "_loopback", http)
    child = process(101)
    service.update(child, ls.__version__)
    http.assert_called_once_with(service.port, "/api/startup-status")
    child.terminate.assert_not_called()


@pytest.mark.parametrize("outcome", ["ready", "crash", "timeout", "wrong-version", "wrong-pid", "exec-error", "bad-setup"])
def test_trial_and_reboot(service, monkeypatch, outcome):
    previous = "99.0.0"
    prior = service.python(previous)
    prior.parent.mkdir(parents=True)
    prior.symlink_to(sys.executable)
    ls._write(service.active, {"version": previous, "base": ls.__version__, "owner": "earlier"})
    child = process(101)
    trial = process(102, 1 if outcome == "crash" else None)
    fallback = process(103)
    spawn = Mock(side_effect=[OSError() if outcome == "exec-error" else trial, fallback])
    monkeypatch.setattr(service, "spawn", spawn)
    if outcome == "timeout":
        monkeypatch.setattr(ls, "READY_TIMEOUT", 0)
    status = {"pid": 104 if outcome == "wrong-pid" else 102, "overall_ready": True,
              "version": previous if outcome == "wrong-version" else REQUEST["version"],
              "phases": [{"status": "failed", "name": "update_skills" if outcome == "bad-setup" else "claude"}]}
    monkeypatch.setattr(ls, "_loopback", Mock(side_effect=[{"pid": 101}, IDLE, status]))
    selected, version = service.update(child, previous)
    assert spawn.call_args_list[0].kwargs == {"trial": REQUEST["owner"]}
    child.terminate.assert_called_once()
    if outcome == "ready":
        assert selected is trial and version == REQUEST["version"]
        phase = "updated"
    else:
        assert selected is fallback and version == previous
        spawn.assert_called_with(previous)
        phase = "rolled_back"
    assert not service.request.exists() and not service.pending.exists()
    assert ls._read(service.result) == dict(REQUEST, phase=phase)
    inode = service.result.stat().st_ino
    assert service.recover() == version
    assert service.result.stat().st_ino == inode
    monkeypatch.setattr(ls, "__version__", "100.0.0")
    assert service.recover() == "100.0.0"
    assert not service.active.exists()


@pytest.mark.parametrize("cleanup_error", [False, True])
def test_commit_waits_for_ready_and_cleanup_is_nonfatal(service, monkeypatch, cleanup_error):
    child, candidate = process(101), process(102)
    monkeypatch.setattr(service, "spawn", Mock(return_value=candidate))
    replies = iter([{"pid": 101}, IDLE, {"overall_ready": False},
                    {"pid": 102, "version": REQUEST["version"], "overall_ready": True}])

    def probe(*args, **kwargs):
        assert not service.active.exists()
        return next(replies)

    def cleanup(root, current, previous):
        assert ls._read(service.active) == dict(REQUEST, base=ls.__version__)
        assert ls._read(service.result)["phase"] == "updated"
        if cleanup_error:
            raise PermissionError("read only")

    monkeypatch.setattr(ls, "_loopback", probe)
    monkeypatch.setattr(ls.time, "sleep", lambda _: None)
    prune = Mock(side_effect=cleanup)
    monkeypatch.setattr(ls, "_prune", prune)
    assert service.update(child, ls.__version__) == (candidate, REQUEST["version"])
    prune.assert_called_once_with(service.root, REQUEST["version"], ls.__version__)
    candidate.terminate.assert_not_called()


def test_prune_only_managed_older_directories(tmp_path):
    releases = tmp_path / "releases"
    for name in ("1.0.0", "1.1.0", "1.2.0", "1.3.0", ".stage-work", "01.0.0"):
        (releases / name).mkdir(parents=True)
        (releases / name / ".ciaobot-staged").touch()
    (releases / "0.0.1").mkdir()
    (releases / "0.0.2").symlink_to(releases / "1.2.0", target_is_directory=True)
    (releases / "0.0.3").mkdir()
    (releases / "0.0.3/.ciaobot-staged").symlink_to(releases / "1.2.0/.ciaobot-staged")
    (releases / "1.0.0/other").symlink_to(releases / "1.2.0", target_is_directory=True)
    before = set(releases.iterdir())
    ls._prune(tmp_path, "1.2.0", "1.1.0")
    assert set(releases.iterdir()) == before - {releases / "1.0.0"}
    assert (releases / "1.2.0/.ciaobot-staged").exists()


@pytest.mark.parametrize("stage,phase", [
    ("before-request", "failed"), ("request", "failed"), ("pending", "rolled_back"), ("committed", "updated"),
])
def test_interrupted_request_never_replayed(service, stage, phase):
    if stage == "before-request":
        service.request.unlink()
    elif stage in ("pending", "committed"):
        service.request.replace(service.pending)
    if stage == "committed":
        ls._write(service.active, dict(REQUEST, base=ls.__version__))
    expected = REQUEST["version"] if stage == "committed" else ls.__version__
    assert service.recover() == expected
    assert ls._read(service.result) == dict(REQUEST, phase=phase)
    assert not service.request.exists() and not service.pending.exists()


def test_normal_restart_then_forward_shutdown(service, monkeypatch):
    service.request.unlink()
    service.result.unlink()
    first = process(101, ls.RESTART_EXIT_CODE)
    second = process(102)
    spawn = Mock(side_effect=[first, second])
    monkeypatch.setattr(service, "spawn", spawn)
    monkeypatch.setattr(ls.time, "sleep", lambda _: service.shutdown(15, None))
    assert service.run() == 0
    second.terminate.assert_called_once()
    assert not service.result.exists()
