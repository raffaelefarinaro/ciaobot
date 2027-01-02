"""Bounded remote administration for Ciaobot for Mac.

A signed-in browser (including a phone on Tailscale) can read the Mac app's
sleep-prevention, Start at Sign-In and Sparkle update state, and request a
small fixed set of actions.  The engine never touches macOS APIs itself: the
Mac app polls a host-only route with its own session cookie, executes the
action through the app's existing native bridge (``SMAppService``,
``IOPMAssertion``, Sparkle) and reports the new snapshot.

Nothing is persisted.  There is one in-flight action at a time, an unattended
action expires, and a Mac app that stops polling reads as disconnected rather
than leaving stale controls enabled.  Every string crossing the boundary is
validated, stripped of control/bidi characters and bounded before it is
returned to another client.
"""

from __future__ import annotations

import re
import sys
import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

PROTOCOL_VERSION = 1

#: The closed action vocabulary.  No commands, paths or free-form arguments.
BOOLEAN_ACTIONS = frozenset({"setKeepAwake", "setStartAtSignIn", "setAutomaticUpdates"})
ACTIONS = BOOLEAN_ACTIONS | {"checkForUpdates"}

#: The Mac app polls about every two seconds; three missed polls is offline.
NATIVE_TTL_S = 10.0
#: An action no running app answers stops blocking the next request after this.
ACTION_TIMEOUT_S = 30.0

MAX_TEXT_CHARS = 300
MAX_ID_CHARS = 64

# C0/C1 controls plus bidi marks, embeddings, overrides and isolates.  Mirrors
# the PWA's macAppSettings.ts sanitizer: native text is data, never markup.
_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def _clean_text(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    clean = _UNSAFE_TEXT.sub("", value)
    return clean[:MAX_TEXT_CHARS]


def _parse_login(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("startAtSignIn must be an object or null")
    enabled = raw.get("enabled")
    retry = raw.get("retry")
    if enabled is not None and not isinstance(enabled, bool):
        raise ValueError("startAtSignIn.enabled must be a boolean or null")
    if retry is not None and not isinstance(retry, bool):
        raise ValueError("startAtSignIn.retry must be a boolean or null")
    if enabled is not None and retry is not None:
        raise ValueError("startAtSignIn cannot have both enabled and retry")
    detail = _clean_text(raw.get("detail"))
    if detail is None:
        raise ValueError("startAtSignIn.detail must be a string")
    return {"enabled": enabled, "detail": detail, "retry": retry}


def _parse_updates(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("updates must be an object or null")
    available = raw.get("available")
    automatic = raw.get("automatic")
    can_check = raw.get("canCheck")
    if not isinstance(available, bool) or not isinstance(automatic, bool) or not isinstance(can_check, bool):
        raise ValueError("updates flags must be booleans")
    reason = _clean_text(raw.get("reason"))
    if reason is None:
        raise ValueError("updates.reason must be a string")
    if available != (reason == ""):
        raise ValueError("updates.available must match an empty reason")
    if not available and (not reason.strip() or can_check):
        raise ValueError("unavailable updates need a reason and cannot check")
    return {
        "available": available,
        "automatic": automatic,
        "canCheck": can_check,
        "reason": reason,
    }


def _parse_snapshot(raw: object) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("snapshot must be an object")
    if not {"keepAwake", "startAtSignIn", "updates"} <= set(raw):
        raise ValueError("snapshot must include keepAwake, startAtSignIn and updates")
    keep_awake = raw.get("keepAwake")
    if keep_awake is not None and not isinstance(keep_awake, bool):
        raise ValueError("keepAwake must be a boolean or null")
    return {
        "keepAwake": keep_awake,
        "startAtSignIn": _parse_login(raw.get("startAtSignIn")),
        "updates": _parse_updates(raw.get("updates")),
    }


def _parse_result(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("result must be an object or null")
    result_id = raw.get("id")
    if not isinstance(result_id, str) or not result_id or len(result_id) > MAX_ID_CHARS:
        raise ValueError("result.id must be a short nonempty string")
    ok = raw.get("ok")
    if not isinstance(ok, bool):
        raise ValueError("result.ok must be a boolean")
    error = _clean_text(raw.get("error", ""))
    prompt = _clean_text(raw.get("prompt", ""))
    if error is None or prompt is None:
        raise ValueError("result.error and result.prompt must be strings")
    return {"id": result_id, "ok": ok, "error": error, "prompt": prompt}


class MacManagement:
    """In-memory state shared by the client and native Mac bridge routes."""

    def __init__(
        self,
        *,
        is_mac: bool | None = None,
        mono: Callable[[], float] = time.monotonic,
        wall: Callable[[], datetime] | None = None,
        ttl: float = NATIVE_TTL_S,
        action_timeout: float = ACTION_TIMEOUT_S,
    ) -> None:
        self._is_mac = (sys.platform == "darwin") if is_mac is None else is_mac
        self._mono = mono
        self._wall = wall or (lambda: datetime.now(UTC))
        self._ttl = ttl
        self._action_timeout = action_timeout
        self._last_seen_mono: float | None = None
        self._last_seen_iso: str | None = None
        self._snapshot: dict[str, Any] | None = None
        self._pending: dict[str, Any] | None = None
        self._last_action: dict[str, Any] | None = None

    def _iso_now(self) -> str:
        return self._wall().isoformat()

    def _expire(self, now: float) -> None:
        """Drop stale presence and an unanswered action.

        Called before every read or write so an app that vanished is never
        presented as connected and an abandoned action cannot block forever.
        """
        if self._last_seen_mono is not None and now - self._last_seen_mono > self._ttl:
            if self._pending is not None:
                self._last_action = {
                    "id": self._pending["id"],
                    "action": self._pending["action"],
                    "ok": False,
                    "code": "disconnected",
                    "detail": "",
                    "hostPrompt": "",
                    "at": self._iso_now(),
                }
                self._pending = None
            self._snapshot = None
            self._last_seen_mono = None
        if self._pending is not None and now - self._pending["created_mono"] > self._action_timeout:
            self._last_action = {
                "id": self._pending["id"],
                "action": self._pending["action"],
                "ok": False,
                "code": "timeout",
                "detail": "",
                "hostPrompt": "",
                "at": self._iso_now(),
            }
            self._pending = None

    def _connected(self, now: float) -> bool:
        return (
            self._is_mac
            and self._snapshot is not None
            and self._last_seen_mono is not None
            and now - self._last_seen_mono <= self._ttl
        )

    def _unavailable_reason(self) -> str:
        return "not_mac_host" if not self._is_mac else "mac_app_not_connected"

    def client_snapshot(self) -> dict[str, Any]:
        now = self._mono()
        self._expire(now)
        available = self._connected(now)
        pending = self._pending
        return {
            "v": PROTOCOL_VERSION,
            "host": "mac_os" if self._is_mac else "other",
            "available": available,
            "reason": "" if available else self._unavailable_reason(),
            "native": self._snapshot if available else None,
            "lastSeen": self._last_seen_iso,
            "pending": (
                {
                    "id": pending["id"],
                    "action": pending["action"],
                    "on": pending["on"],
                    "since": pending["since"],
                }
                if pending is not None and available
                else None
            ),
            "lastAction": dict(self._last_action) if self._last_action is not None else None,
        }

    def accept_action(self, payload: object) -> tuple[int, dict[str, Any]]:
        """Validate and queue one fixed action for the Mac app to execute."""
        if not isinstance(payload, dict):
            return 400, {"error": "Expected a JSON object.", "reason": "invalid_request"}
        action = payload.get("action")
        if not isinstance(action, str) or action not in ACTIONS:
            return 400, {"error": "Unknown Mac action.", "reason": "invalid_action"}
        if not set(payload) <= {"action", "on"}:
            return 400, {"error": "Unexpected fields for Mac action.", "reason": "invalid_request"}
        on: bool | None = None
        if action in BOOLEAN_ACTIONS:
            if "on" not in payload or not isinstance(payload["on"], bool):
                return 400, {"error": "on must be a boolean.", "reason": "invalid_request"}
            on = payload["on"]
        elif "on" in payload:
            # checkForUpdates takes no argument; reject an extra field rather
            # than silently ignoring a malformed request.
            return 400, {"error": "checkForUpdates takes no arguments.", "reason": "invalid_request"}

        now = self._mono()
        self._expire(now)
        if not self._connected(now):
            return 503, {
                "error": "Ciaobot for Mac is not connected to this server.",
                "reason": self._unavailable_reason(),
            }
        if self._pending is not None:
            return 409, {"error": "Another Mac action is still running.", "reason": "busy"}
        action_id = uuid.uuid4().hex
        self._pending = {
            "id": action_id,
            "action": action,
            "on": on,
            "created_mono": now,
            "since": self._iso_now(),
        }
        # A new action replaces the last result shown in the UI; the fresh
        # snapshot arrives after the app executes it.
        self._last_action = None
        return 202, {"ok": True, "queued": True, "id": action_id, "action": action, "on": on}

    def native_exchange(self, payload: object) -> tuple[int, dict[str, Any]]:
        """Heartbeat, snapshot report and action result from the Mac app.

        Returns the single pending action, if any.  The route calling this
        enforces the host-only boundary and the session cookie; this method
        only validates and tracks state.
        """
        if not isinstance(payload, dict):
            return 400, {"error": "Expected a JSON object.", "reason": "invalid_request"}
        version = payload.get("v")
        if type(version) is not int or version != PROTOCOL_VERSION:
            return 400, {"error": "Unsupported Mac management protocol.", "reason": "unsupported_protocol"}
        if not set(payload) <= {"v", "snapshot", "result"}:
            return 400, {"error": "Unexpected fields in Mac report.", "reason": "invalid_request"}
        try:
            snapshot = _parse_snapshot(payload.get("snapshot"))
            result = _parse_result(payload.get("result"))
        except ValueError as exc:
            return 400, {"error": str(exc), "reason": "invalid_request"}

        if not self._is_mac:
            return 409, {"error": "This host is not macOS.", "reason": "not_mac_host"}

        now = self._mono()
        self._expire(now)
        self._snapshot = snapshot
        self._last_seen_mono = now
        self._last_seen_iso = self._iso_now()

        ack: str | None = None
        if result is not None:
            ack = result["id"]
            if self._pending is not None and result["id"] == self._pending["id"]:
                action = self._pending["action"]
                self._pending = None
                self._last_action = {
                    "id": result["id"],
                    "action": action,
                    "ok": result["ok"],
                    "code": "ok" if result["ok"] else "failed",
                    "detail": result["error"],
                    "hostPrompt": result["prompt"],
                    "at": self._iso_now(),
                }

        pending = None
        if self._pending is not None:
            pending = {
                "id": self._pending["id"],
                "action": self._pending["action"],
                "on": self._pending["on"],
            }
        return 200, {"v": PROTOCOL_VERSION, "pending": pending, "ack": ack}
