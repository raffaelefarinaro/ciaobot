"""Coordinate a confirmed or opted-in Linux release with the service supervisor."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path
import sys
from typing import Any
from uuid import uuid4

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from ciao import __version__, linux_release
from ciao.file_kernel import queue_lock, write_queue_atomically
from ciao.package_version import detect_install_mode

log = logging.getLogger(__name__)
CHECK_INTERVAL = 6 * 3600
IDLE_POLL = 5
HANDOFF_TIMEOUT = 90


def service_root() -> Path:
    return Path.home() / ".local/state/ciaobot/linux-updates"


class TrialGate:
    """Expose readiness to the parent without accepting work during a trial."""

    def __init__(self, app: ASGIApp, *, activated: asyncio.Event):
        self.app = app
        self.activated = activated

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if not self.activated.is_set():
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1013})
                return
            if scope["type"] == "http" and scope["path"] != "/api/startup-status":
                response = JSONResponse({"error": "Server restarting"}, status_code=503,
                                        headers={"Retry-After": "2"})
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


async def await_activation(owner: str, activated: asyncio.Event) -> None:
    # The parent stops an unsuccessful trial. Never fail open on a timeout.
    while True:
        try:
            active = json.loads((service_root() / "active.json").read_bytes())
        except (ValueError, OSError):
            active = None
        if (isinstance(active, dict) and active.get("owner") == owner
                and active.get("version") == __version__):
            activated.set()
            return
        await asyncio.sleep(0.1)


def for_service(state: Any) -> LinuxUpdates | None:
    """Only the installed supervisor can perform the cutover and recover it."""
    if (sys.platform != "linux" or os.geteuid() == 0
            or os.getenv("CIAO_LINUX_SUPERVISED") != "1"
            or not os.getenv("CIAO_LINUX_BASE_VERSION")):
        return None
    root = service_root()
    mode = detect_install_mode()
    if mode != "uv_tool" and not (
        mode == "unknown" and Path(sys.prefix) == root / "releases" / __version__
    ):
        return None
    return LinuxUpdates(state, root)


class LinuxUpdates:
    """One engine per systemd service. All admission decisions run on its event loop."""

    def __init__(self, state: Any, root: Path):
        self.state = state
        self.root = root
        self.automatic = self._read("settings").get("automatic") is True
        self.task: asyncio.Task[None] | None = None
        self.timer: asyncio.Task[None] | None = None
        self.phase = ""
        self.version = ""
        self.scheduled = False

    def _read(self, name: str) -> dict[str, Any]:
        try:
            data = json.loads((self.root / f"{name}.json").read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write(self, name: str, **data: object) -> None:
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = self.root / f"{name}.json"
        with queue_lock(path, timeout_s=0):
            write_queue_atomically(path, json.dumps(data))

    def status(self) -> dict[str, object]:
        result = self._read("result")
        phase = result.get("phase")
        if phase not in ("updated", "failed", "rolled_back", "restarting"):
            phase = "idle"
        return {
            "automatic": self.automatic,
            "phase": self.phase or phase,
            "version": self.version or str(result.get("version", "")),
        }

    def configure(self, automatic: bool) -> None:
        self._write("settings", automatic=automatic)
        self.automatic = automatic

    async def start(self, version: str = "", *, scheduled: bool = False) -> bool:
        if not scheduled and not linux_release.validate_target(version):
            return False
        status = await asyncio.to_thread(self.state.package_status_fetcher)
        latest = str(status.get("latest_version") or "")
        if (not status.get("update_available") or not linux_release.validate_target(latest)
                or (not scheduled and version != latest)):
            return False
        # Re-check after the network await. No yield between admission and reservation.
        previous = self.status()
        if (self.task is not None or previous["phase"] == "restarting"
                or self.state.project_chat_manager.restart_draining):
            return False
        if scheduled and (not self.automatic or (
            previous["version"] == latest and previous["phase"] == "rolled_back"
        )):
            return False
        self.phase, self.version, self.scheduled = "staging", latest, scheduled
        self.task = asyncio.create_task(self._apply(latest), name="linux-update")
        return True

    async def periodic(self) -> None:
        await asyncio.sleep(60)
        while True:
            if self.automatic and self.task is None:
                try:
                    await self.start(scheduled=True)
                except Exception:
                    log.exception("Linux release check failed")
            await asyncio.sleep(CHECK_INTERVAL)

    async def close(self) -> None:
        jobs = [task for task in (self.timer, self.task) if task is not None]
        for task in jobs:
            task.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)

    async def _apply(self, version: str) -> None:
        owner = uuid4().hex
        pcm = self.state.project_chat_manager
        schedules = self.state.schedule_manager
        claimed = False
        try:
            await asyncio.to_thread(linux_release.stage, self.root, version)
            self.phase = "waiting"
            while True:
                if self.scheduled and not self.automatic:
                    return
                if pcm.restart_draining:
                    raise RuntimeError("another restart has priority")
                backup = getattr(self.state, "backup_service", None)
                if (not pcm.restart_blockers() and schedules.work_count() == 0
                        and not getattr(self.state, "server_recovery_busy", False)
                        and not (backup and backup.running)):
                    break
                await asyncio.sleep(IDLE_POLL)
            # Do not close admission while waiting for a user to answer a question.
            # Claim only in the same event-loop turn that observed an idle engine.
            pcm.begin_restart_drain(owner)
            claimed = True
            self.state.update_drain_active = True
            self.phase = "restarting"
            self._write("result", version=version, owner=owner, phase=self.phase)
            self._write("request", version=version, owner=owner)
            # Normal success stops this process. A supervisor refusal must reopen
            # admission, including when the supervisor never reads the request.
            async with asyncio.timeout(HANDOFF_TIMEOUT):
                while True:
                    await asyncio.sleep(1)
                    result = self._read("result")
                    if result.get("owner") == owner and result.get("phase") != "restarting":
                        return
        except Exception:
            log.exception("Linux update to %s failed", version)
            try:
                self._write("result", version=version, owner=owner, phase="failed")
            except Exception:
                log.exception("Cannot persist Linux update failure")
                self.phase = "failed"
        finally:
            if claimed and pcm.cancel_restart_drain(owner):
                self.state.update_drain_active = False
            self.task = None
            if self.phase != "failed":
                self.phase = self.version = ""
            if claimed and self._read("request").get("owner") == owner:
                (self.root / "request.json").unlink(missing_ok=True)
