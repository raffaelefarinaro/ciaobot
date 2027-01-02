"""Workspace opt-in and sanitized, read-only OpenUsage snapshots."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import sys
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse

_HELPER = Path("/Applications/OpenUsage.app/Contents/Helpers/openusage")
_LABELS = {"claude": "Claude", "codex": "Codex", "ollama": "Ollama"}
_DEFAULTS = {"today": True, "home": False, "connected": False, "dismissed": False}
_TTL = 300
_RETRY = 3
_TIMEOUT = 2
_CLEANUP_TIMEOUT = 0.25
_MAX_BYTES = 1024 * 1024
_MAX_ACCOUNTS = 512
_LOCK = threading.Lock()


class _Disconnected(Exception):
    pass


class _UnknownAccount(Exception):
    pass


def _detect() -> dict[str, bool]:
    supported = sys.platform == "darwin"
    return {"supported": supported, "installed": supported and _HELPER.is_file() and os.access(_HELPER, os.X_OK)}


def _timestamp(value: Any) -> str | None:
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)", value
    ):
        return None
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return None
    return value


def _window(resource: Any) -> dict[str, Any] | None:
    if not isinstance(resource, dict) or resource.get("unit") != "percent":
        return None
    value = resource.get("remaining")
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not 0 <= value <= 100:
        return None
    return {"remaining": value, "resets_at": _timestamp(resource.get("resetsAt"))}


def _parse(data: bytes) -> list[dict[str, Any]]:
    doc = json.loads(data)
    if not isinstance(doc, dict) or doc.get("schema") != "openusage.limits.v2":
        raise ValueError
    providers = doc.get("providers")
    if not isinstance(providers, dict):
        raise ValueError
    accounts = []
    for identifier, item in sorted(providers.items()):
        provider = identifier.partition("@")[0]
        if provider not in _LABELS or not isinstance(item, dict):
            continue
        resources = item.get("resources")
        fetched = _timestamp(item.get("fetchedAt"))
        if not isinstance(resources, dict) or not fetched or type(item.get("stale")) is not bool:
            continue
        session = _window(resources.get("session"))
        weekly = _window(resources.get("weekly"))
        if session is None and weekly is None:
            continue
        accounts.append({
            "key": hashlib.sha256(identifier.encode()).hexdigest(),
            "provider": provider, "session": session, "weekly": weekly,
            "fetched_at": fetched, "stale": item["stale"],
        })
    if len(accounts) > _MAX_ACCOUNTS:
        raise ValueError
    return accounts


async def _read() -> list[dict[str, Any]]:
    async with asyncio.timeout(_TIMEOUT):
        proc = await asyncio.create_subprocess_exec(
            str(_HELPER), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env={"HOME": str(Path.home()), "PATH": "/usr/bin:/bin"},
        )
        assert proc.stdout is not None
        try:
            try:
                await proc.stdout.readexactly(_MAX_BYTES + 1)
            except asyncio.IncompleteReadError as exc:
                data = exc.partial
            else:
                raise ValueError
            code = await proc.wait()
        finally:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                # A descendant may keep stdout open after the helper exits.
                # Drain without buffering extra output or waiting indefinitely.
                try:
                    async with asyncio.timeout(_CLEANUP_TIMEOUT):
                        while await proc.stdout.read(65536):
                            pass
                        await proc.wait()
                except TimeoutError:
                    pass
    if code == 4:
        return []
    if code:
        raise ValueError
    return _parse(data)


class _Cache:
    """One host snapshot, including empty and failed attempts, across paired clients."""

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.checked = -math.inf
        self.retried = -math.inf
        self.accounts: list[dict[str, Any]] | None = None

    async def get(self, retry: bool) -> list[dict[str, Any]]:
        async with self.lock:
            now = time.monotonic()
            if now - self.checked >= _TTL or (retry and now - self.retried >= _RETRY):
                try:
                    self.accounts = await _read()
                except (OSError, ValueError, RecursionError):
                    self.accounts = None
                self.checked = time.monotonic()
                if retry:
                    self.retried = self.checked
            if self.accounts is None:
                raise ValueError
            return self.accounts


def _valid_patch(patch: Any) -> bool:
    if not isinstance(patch, dict) or not patch:
        return False
    if patch.keys() == {"account", "enabled"}:
        return (
            isinstance(patch["account"], str)
            and re.fullmatch("[a-f0-9]{32}", patch["account"]) is not None
            and type(patch["enabled"]) is bool
        )
    return all(key in _DEFAULTS and type(value) is bool for key, value in patch.items())


def _valid_keys(keys: Any) -> bool:
    return (
        isinstance(keys, list)
        and all(isinstance(key, str) and re.fullmatch("[a-f0-9]{32}", key) for key in keys)
        and len(set(keys)) == len(keys)
    )


def _present(
    accounts: list[dict[str, Any]], salt: str, order: dict[str, list[str]],
) -> list[dict[str, Any]]:
    """Keep numbered labels stable even when a new ID sorts before an existing one."""
    visible = []
    for account in accounts:
        provider = account["provider"]
        key = hmac.digest(salt.encode(), account["key"].encode(), "sha256").hex()[:32]
        keys = order.setdefault(provider, [])
        if key not in keys:
            keys.append(key)
        n = keys.index(key) + 1
        label = _LABELS[provider] + (f" {n}" if n > 1 else "")
        visible.append({**account, "key": key, "label": label})
    return visible


def _save(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(json.dumps(data).encode())
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _preferences(
    path: Path, patch: dict[str, Any] | None = None, accounts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    # Re-read under the same lock after helper I/O: a concurrent disconnect or
    # explicit empty selection must win over automatic first-run selection.
    with _LOCK:
        try:
            stored = json.loads(path.read_bytes())
        except FileNotFoundError:
            stored = {"salt": secrets.token_hex(32)}
        if not isinstance(stored, dict) or not isinstance(stored.get("salt"), str):
            raise ValueError
        salt = stored.pop("salt")
        order = stored.pop("order", {})
        if not isinstance(order, dict) or not all(_valid_keys(v) for v in order.values()):
            raise ValueError
        if not all(
            _valid_keys(value) if key == "selected" else key in _DEFAULTS and type(value) is bool
            for key, value in stored.items()
        ):
            raise ValueError
        prefs = {**_DEFAULTS, **stored}
        save = bool(patch)
        if patch and "account" in patch:
            key = patch["account"]
            if not any(key in keys for keys in order.values()):
                raise _UnknownAccount
            selected = prefs.setdefault("selected", [])
            save = (key in selected) != patch["enabled"]
            if save:
                if patch["enabled"]:
                    selected.append(key)
                else:
                    selected.remove(key)
        elif patch:
            prefs.update(patch)
        visible: list[dict[str, Any]] = []
        if accounts and prefs["connected"]:
            before = sum(map(len, order.values()))
            visible = _present(accounts, salt, order)
            save = save or before != sum(map(len, order.values()))
            if "selected" not in prefs:
                prefs["selected"] = [a["key"] for a in visible]
                save = True
        if save:
            _save(path, {"salt": salt, "order": order, **prefs})
        if accounts is not None:
            if not prefs["connected"]:
                raise _Disconnected
            return {"accounts": visible, "selected": prefs.get("selected")}
        return {"selected": None, **prefs}


def _path(request: Request) -> Path | None:
    config = request.app.state.config
    name = request.query_params.get("workspace", "").strip()
    workspace = config.workspace(name)
    if workspace is None:
        return None
    scope = hashlib.sha256(json.dumps([name, workspace.lifetime_id]).encode()).hexdigest()
    return Path(config.state_path).parent / f"openusage-{scope}.json"


def _response(data: dict[str, Any], status: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status, headers={"Cache-Control": "no-store"})


async def openusage_preferences(request: Request) -> JSONResponse:
    path = _path(request)
    if path is None:
        return _response({"error": "Unknown workspace"}, 400)
    patch = None
    if request.method == "PATCH":
        try:
            patch = await request.json()
        except (ValueError, RecursionError):
            patch = None
        if not _valid_patch(patch):
            return _response({"error": "Invalid OpenUsage preferences"}, 400)
    try:
        prefs = await asyncio.to_thread(_preferences, path, patch)
    except _UnknownAccount:
        return _response({"error": "Unknown OpenUsage account"}, 400)
    except (OSError, ValueError, RecursionError):
        return _response({"error": "OpenUsage preferences unavailable"}, 503)
    return _response({**_detect(), **prefs})


async def openusage_limits(request: Request) -> JSONResponse:
    path = _path(request)
    if path is None:
        return _response({"error": "Unknown workspace"}, 400)
    try:
        prefs = await asyncio.to_thread(_preferences, path)
        if not prefs["connected"]:
            raise _Disconnected
        if not _detect()["installed"]:
            return _response({"error": "OpenUsage unavailable"}, 503)
        state = request.app.state
        if not hasattr(state, "openusage_cache"):
            state.openusage_cache = _Cache()
        accounts = await state.openusage_cache.get(request.query_params.get("retry") == "1")
        if _path(request) != path:
            return _response({"error": "Workspace changed"}, 409)
        return _response(await asyncio.to_thread(_preferences, path, None, accounts))
    except _Disconnected:
        return _response({"error": "OpenUsage is not connected"}, 409)
    except (OSError, ValueError, RecursionError):
        return _response({"error": "OpenUsage limits unavailable"}, 503)
