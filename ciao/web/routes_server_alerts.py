"""Opt-in host alerts shared by the browser and native event clients."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
import json
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.file_kernel import queue_lock, write_queue_atomically

log = logging.getLogger(__name__)
SAMPLE_SECONDS = 60
TITLE = "Ciaobot server"
GENERIC = "Your server needs attention. Open Settings → Server for details."


def _message(codes: set[str]) -> str:
    # Never forward arbitrary process output, hostnames, paths or error messages
    # to a lock screen. Only the stable incident category selects the copy.
    if len(codes) == 1:
        category = next(iter(codes)).split("_", 1)[0]
        return {
            "disk": "Disk space is running low. Open Settings → Server.",
            "memory": "Memory use is high. Open Settings → Server.",
            "cpu": "CPU usage is high. Open Settings → Server.",
            "service": "Check the system service in Settings → Server.",
            "reverse": "Check your reverse proxy in Settings → Server.",
            "update": "An update failed. Check Settings → Updates.",
            "backup": "Check your backup in Settings → Server.",
            "provider": "A provider needs attention. Open Settings → Providers.",
        }.get(category, GENERIC)
    return GENERIC


class ServerAlerts:
    """Debounce readings and remember an ongoing incident across engine restarts."""

    def __init__(self, state: Any, path: Path):
        self.state = state
        self.path = path
        self.enabled = False
        self.active: set[str] = set()
        self.previous: set[str] | None = None
        self.probes: dict[str, float] = {}
        self.event_id = ""
        self.time = ""
        self.revision = 0
        try:
            record = json.loads(path.read_bytes())
            if isinstance(record, dict) and record.get("enabled") is True:
                codes = record.get("active", [])
                if isinstance(codes, list) and all(isinstance(c, str) for c in codes):
                    self.enabled = True
                    if codes:
                        event_id = str(record["event_id"])
                        stamp = datetime.fromisoformat(record["time"])
                        if len(event_id) == 32 and all(c in "0123456789abcdef" for c in event_id):
                            self.active = set(codes)
                            self.event_id, self.time = event_id, stamp.isoformat()
        except (OSError, ValueError, TypeError, KeyError):
            pass

    def _save(self, enabled: bool, codes: set[str], event_id: str, stamp: str) -> None:
        data = {"enabled": enabled, "active": sorted(codes), "event_id": event_id, "time": stamp}
        with queue_lock(self.path, timeout_s=0):
            write_queue_atomically(self.path, json.dumps(data))
        self.enabled, self.active, self.event_id, self.time = enabled, codes, event_id, stamp

    def configure(self, enabled: bool) -> None:
        if self.enabled != enabled:
            self._save(enabled, set(), "", "")
            self.revision += 1
            self.previous = None

    def current(self) -> dict[str, str] | None:
        if not self.active:
            return None
        return {"event_id": self.event_id, "time": self.time, "title": TITLE, "body": _message(self.active)}

    def status(self) -> dict[str, Any]:
        pm = getattr(self.state, "push_manager", None)
        return {
            "enabled": self.enabled, "available": True, "latest": self.current(),
            "web_push": bool(pm and pm.configured and pm.count()),
        }

    async def observe(self, codes: set[str], probes: dict[str, float]) -> None:
        """Compare with the last reading. ``probes`` identifies the probe behind each cached code."""
        if not self.enabled:
            return
        repeated = {code for code, probe in probes.items() if self.probes.get(code) == probe}
        self.probes = probes
        previous, self.previous = self.previous, codes
        if previous is None:
            return
        # Two consecutive readings to raise or clear each particular condition.
        # The same cached probe read again confirms nothing, so its codes stay as they are.
        active = (codes & previous) | (self.active & (codes | previous))
        active = (active - repeated) | (self.active & repeated)
        if active == self.active:
            return
        notify = bool(active - self.active)
        event_id = uuid4().hex if notify else self.event_id
        stamp = datetime.now(UTC).isoformat() if notify else self.time
        self._save(True, active, event_id if active else "", stamp if active else "")
        event = self.current()
        if not notify or event is None:
            return
        self.state.project_chat_manager.events.publish({"type": "server_health_alert", **event})
        if self.status()["web_push"]:
            await asyncio.to_thread(self.state.push_manager.send, {"kind": "server_health", **event})

    async def run(self) -> None:
        while True:
            await asyncio.sleep(SAMPLE_SECONDS)
            if not self.enabled or self.state.project_chat_manager.restart_draining:
                continue
            revision = self.revision
            try:
                from ciao.server_health import sample

                health, probes = await sample(self.state)
                if revision == self.revision and not self.state.project_chat_manager.restart_draining:
                    await self.observe(set(health["alerts"]), probes)
            except Exception:
                self.previous = None
                log.exception("Server health check failed")


async def server_alerts_endpoint(request: Request) -> JSONResponse:
    monitor = getattr(request.app.state, "server_alerts", None)
    if monitor is None:
        return JSONResponse({"enabled": False, "available": False, "web_push": False, "latest": None},
                            status_code=409 if request.method == "POST" else 200)
    if request.method == "POST":
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or len(body) != 1 or type(body.get("enabled")) is not bool:
            return JSONResponse({"error": "Expected an enabled boolean"}, status_code=400)
        try:
            monitor.configure(body["enabled"])
        except (OSError, RuntimeError):
            return JSONResponse({"error": "Could not save server alerts"}, status_code=503)
    return JSONResponse(monitor.status(), headers={"Cache-Control": "no-store"})
