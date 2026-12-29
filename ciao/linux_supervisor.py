"""Unprivileged systemd parent, always run by the installer's base Python.

The engine stages releases. Only this process selects one, and only after a
successful trial does it change active.json. A pending trial after a reboot
therefore needs no filesystem repair or speculative launch of the candidate.
"""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time

from ciao import __version__
from ciao.cli import _pwa_port_from_env
from ciao.config import RESTART_EXIT_CODE
from ciao.file_kernel import queue_lock, write_queue_atomically
from ciao.linux_release import validate_target
from ciao.os_support.tool_path import dedupe_path


READY_TIMEOUT = 60
STOP_TIMEOUT = 100


def _prune(root: Path, current: str, previous: str) -> None:
    """Only remove older, managed venvs. Never follow a directory or marker link."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    releases = os.open(root / "releases", flags)
    try:
        for name in os.listdir(releases):
            if name in (current, previous) or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", name):
                continue
            if tuple(map(int, name.split("."))) >= tuple(map(int, current.split("."))):
                continue
            try:
                if not stat.S_ISDIR(os.stat(name, dir_fd=releases, follow_symlinks=False).st_mode):
                    continue
                directory = os.open(name, flags, dir_fd=releases)
                try:
                    marker = os.stat(".ciaobot-staged", dir_fd=directory, follow_symlinks=False)
                    if stat.S_ISREG(marker.st_mode):
                        shutil.rmtree(name, dir_fd=releases)
                finally:
                    os.close(directory)
            except FileNotFoundError:
                continue
    finally:
        os.close(releases)


def _read(path: Path) -> dict[str, str]:
    try:
        value = json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return {}
    if not isinstance(value, dict) or not all(isinstance(v, str) for v in value.values()):
        return {}
    return value


def _write(path: Path, record: dict[str, str]) -> None:
    with queue_lock(path):
        write_queue_atomically(path, json.dumps(record))


def _loopback(port: int, route: str, **payload: object) -> dict[str, object]:
    # No environment proxies or HTTP redirects for the owner token.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        if payload:
            conn.request("POST", route, json.dumps(payload), {"Content-Type": "application/json"})
        else:
            conn.request("GET", route)
        response = conn.getresponse()
        if response.status == 200:
            data = json.loads(response.read(65536))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, http.client.HTTPException):
        pass
    finally:
        conn.close()
    return {}


class Supervisor:
    def __init__(self, root: Path, workspace: Path) -> None:
        self.root = root
        self.workspace = workspace
        self.request = root / "request.json"
        self.pending = root / "pending.json"
        self.active = root / "active.json"
        self.result = root / "result.json"
        self.stopping = False
        self.port = 0

    def shutdown(self, signum: int, frame: object) -> None:
        self.stopping = True

    def python(self, version: str) -> Path:
        if version == __version__:
            return Path(sys.executable)
        if not validate_target(version):
            raise ValueError("Invalid Linux release version")
        return self.root / "releases" / version / "bin/python"

    def finish(self, record: dict[str, str], phase: str) -> None:
        _write(self.result, {
            "version": record.get("version", ""), "owner": record.get("owner", ""), "phase": phase,
        })
        self.pending.unlink(missing_ok=True)

    def recover(self) -> str:
        """Never replay a previous process's drain or an unverified trial."""
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        active = _read(self.active)
        version = active.get("version", "")
        if (active.get("base") != __version__ or not validate_target(version)
                or not os.access(self.python(version), os.X_OK)):
            self.active.unlink(missing_ok=True)
            version = __version__
            active = {}
        if self.pending.exists():
            pending = _read(self.pending)
            committed = (pending.get("owner") and pending.get("owner") == active.get("owner")
                         and pending.get("version") == version)
            self.finish(pending, "updated" if committed else "rolled_back")
        if self.request.exists():
            self.finish(_read(self.request), "failed")
            self.request.unlink(missing_ok=True)
        result = _read(self.result)
        if result.get("phase") == "restarting":
            self.finish(result, "failed")
        return version

    def spawn(self, version: str, *, trial: str = "") -> subprocess.Popen[bytes]:
        python = self.python(version)
        self.port = int(os.environ.get("PWA_PORT") or _pwa_port_from_env(self.workspace, 8443))
        env = dict(os.environ, CIAO_LINUX_SUPERVISED="1", CIAO_LINUX_BASE_VERSION=__version__)
        env.pop("CIAO_LINUX_TRIAL", None)
        if trial:
            env["CIAO_LINUX_TRIAL"] = trial
        env["PATH"] = dedupe_path(f"{python.parent}:{env.get('PATH', '')}")
        return subprocess.Popen(
            [str(python), "-I", "-B", "-m", "ciao.cli", "run", "--supervised"], env=env,
        )

    @staticmethod
    def stop(child: subprocess.Popen[bytes]) -> None:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=STOP_TIMEOUT)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()

    def drained(self, child: subprocess.Popen[bytes], owner: str) -> bool:
        status = _loopback(self.port, "/api/startup-status")
        if status.get("pid") != child.pid:
            return False
        drain = _loopback(self.port, "/api/admin/drain", owner=owner, require_existing=True)
        count = drain.get("schedule_work_count")
        return (drain.get("draining") is True and drain.get("active_chat_ids") == []
                and type(count) is int and count == 0 and child.poll() is None)

    def ready(self, child: subprocess.Popen[bytes], version: str) -> bool:
        deadline = time.monotonic() + READY_TIMEOUT
        while not self.stopping and child.poll() is None and time.monotonic() < deadline:
            status = _loopback(self.port, "/api/startup-status")
            if status.get("overall_ready") is True:
                # The tracker also finishes when an optional provider is offline.
                # A failed engine setup phase, however, must abort the trial.
                phases = status.get("phases", [])
                if not isinstance(phases, list) or any(
                    isinstance(p, dict) and p.get("status") == "failed"
                    and p.get("name") in ("server_starting", "update_skills", "recover_engine_update")
                    for p in phases
                ):
                    return False
                return (status.get("pid") == child.pid and status.get("version") == version
                        and child.poll() is None and not self.stopping)
            time.sleep(0.5)
        return False

    def update(self, child: subprocess.Popen[bytes], current: str) -> tuple[subprocess.Popen[bytes], str]:
        try:
            self.request.replace(self.pending)
        except FileNotFoundError:
            # The worker may have withdrawn it on timeout.
            return child, current
        record = _read(self.pending)
        owner, version = record.get("owner", ""), record.get("version", "")
        if (not owner or not validate_target(version)
                or tuple(map(int, version.split("."))) <= tuple(map(int, current.split(".")))
                or not os.access(self.python(version), os.X_OK)
                or _read(self.result) != {"owner": owner, "version": version, "phase": "restarting"}
                or not self.drained(child, owner) or self.stopping):
            self.finish(record, "failed")
            return child, current

        # Persist the rename before the old engine is stopped.
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        self.stop(child)
        if not self.stopping:
            try:
                candidate = self.spawn(version, trial=owner)
            except OSError as exc:
                print(f"Could not start Linux release {version}: {exc}", file=sys.stderr)
            else:
                if self.ready(candidate, version):
                    _write(self.active, {"base": __version__, "version": version, "owner": owner})
                    self.finish(record, "updated")
                    try:
                        _prune(self.root, version, current)
                    except OSError as exc:
                        print(f"Could not prune old Linux releases: {exc}", file=sys.stderr)
                    return candidate, version
                self.stop(candidate)
        self.finish(record, "rolled_back")
        return (child if self.stopping else self.spawn(current)), current

    def run(self) -> int:
        current = self.recover()
        child = self.spawn(current)
        try:
            while not self.stopping:
                code = child.poll()
                if code is not None:
                    if code != RESTART_EXIT_CODE:
                        self.recover()
                        return code
                    current = self.recover()
                    child = self.spawn(current)
                elif self.request.exists():
                    child, current = self.update(child, current)
                else:
                    time.sleep(0.5)
        finally:
            self.stop(child)
        self.recover()
        return 0


def main() -> int:
    if sys.platform != "linux" or os.geteuid() == 0:
        raise SystemExit("Linux supervisor requires an unprivileged Linux service account")
    supervisor = Supervisor(Path.home() / ".local/state/ciaobot/linux-updates", Path(os.environ["CIAO_WORKSPACE"]))
    signal.signal(signal.SIGTERM, supervisor.shutdown)
    signal.signal(signal.SIGINT, supervisor.shutdown)
    return supervisor.run()


if __name__ == "__main__":
    raise SystemExit(main())
