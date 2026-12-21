"""Read-only Mac takeover probes for engines predating the 1.7 startup identity."""

from __future__ import annotations

import json
import re
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

from ciao.macos_service import SERVER_LOCK_NAME, DesktopRuntime
from ciao.os_support.definition import read_bounded_file


def _lsof(*arguments: str) -> str:
    result = subprocess.run(
        ["/usr/sbin/lsof", "-nP", *arguments],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=2,
        check=True,
    )
    # A warning can mean an incomplete process listing.
    return "" if result.stderr else result.stdout


def _owns_both(pid: int, port: int, lock: Path) -> bool:
    # Never filter by pid: that would hide a second listener or lock opener.
    # The caller has established flock contention. Require the job to be
    # the sole opener, since Darwin need not report the flock in lsof's 'l'.
    # Darwin emits descriptor records even with -Fp. Request them explicitly
    # and accept only numeric descriptors belonging to this single PID.
    if not re.fullmatch(rf"p{pid}\n(?:f[0-9]+\n)+", _lsof("-Fpf", "--", str(lock))):
        return False
    listeners = _lsof("-Fpfn", f"-iTCP:{port}", "-sTCP:LISTEN")
    return re.fullmatch(
        rf"p{pid}\nf[0-9]+\nn(?:127\.0\.0\.1|\*):{port}\n", listeners
    ) is not None


def _same_directory(recorded: Any, configured: str) -> bool:
    return (
        isinstance(recorded, str)
        and Path(recorded).is_absolute()
        and Path(configured).is_absolute()
        and Path(configured).is_dir()
        and Path(recorded).samefile(configured)
    )


def identify(
    runtime: DesktopRuntime,
    job_pid: int | None,
    program_kind: str,
    owner: dict[str, Any] | None,
    get_json: Callable[[int, str], Any],
) -> str:
    """Return the legacy version only for a proven job with a held server.lock."""
    try:
        if (
            sys.platform != "darwin"
            or program_kind not in ("installer_env", "checkout", "python")
            or type(job_pid) is not int
            or job_pid <= 1
            or type(runtime.port) is not int
            or not 1 <= runtime.port <= 65535
            or not isinstance(owner, dict)
            or owner.get("status") != "running"
            or "startup_id" in owner
            or type(owner.get("pid")) is not int
            or owner["pid"] != job_pid
            or type(owner.get("port")) is not int
            or owner["port"] != runtime.port
            or not _same_directory(owner.get("workspace"), runtime.workspace)
            or not _same_directory(owner.get("runtime"), runtime.runtime_root)
        ):
            return ""

        lock = Path(runtime.runtime_root) / SERVER_LOCK_NAME
        before = lock.lstat()
        if not stat.S_ISREG(before.st_mode) or not _owns_both(job_pid, runtime.port, lock):
            return ""
        status = get_json(runtime.port, "/api/startup-status")
        if (
            not isinstance(status, dict)
            or "startup_id" in status
            or "pid" in status
            or status.get("overall_ready") is not True
            or status.get("port_in_use", False) is not False
            or type(status.get("desktop_api_version")) is not int
            or status["desktop_api_version"] != 1
        ):
            return ""
        version = status.get("version")
        if not isinstance(version, str) or not re.fullmatch(r"1\.[0-6]\.(?:0|[1-9][0-9]*)", version):
            return ""

        # Bracket the HTTP request so a listener change during startup or
        # shutdown cannot turn a stale ownership check into a positive result.
        if not _owns_both(job_pid, runtime.port, lock):
            return ""
        current = read_bounded_file(lock, max_bytes=64 * 1024, label="the engine lock")
        after = lock.lstat()
        if (before.st_dev, before.st_ino, before.st_ctime_ns) != (
            after.st_dev, after.st_ino, after.st_ctime_ns
        ):
            return ""
        if json.loads(current.data.decode("utf-8")) != owner:
            return ""
        return version
    except Exception:
        # Includes the injected bounded HTTP reader's private probe exception.
        return ""


def active_count(port: int, get_json: Callable[[int, str], Any]) -> int:
    """Count in-flight chats for 1.0–1.5 only; 1.6 introduced restart-blockers."""
    payload = get_json(port, "/api/active-chats")
    ids = payload.get("active_chat_ids") if isinstance(payload, dict) else None
    if not isinstance(ids, list) or any(not isinstance(item, str) or not item.strip() for item in ids):
        raise ValueError("Invalid active chat list")
    return len(ids)
