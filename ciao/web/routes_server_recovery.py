"""Signed-in Settings routes for encrypted server backup and recovery.

Three session-protected ``/api/local/server-recovery/*`` routes sit over
:mod:`ciao.server_recovery`:

* ``GET  /api/local/server-recovery/status`` — read-only capability, scope and
  busy answer for this engine;
* ``POST /api/local/server-recovery/backup`` — build and download one encrypted
  portable backup after explicit confirmation;
* ``POST /api/local/server-recovery/restore`` — upload an encrypted backup,
  restore it to a fresh separate directory, and return cutover instructions.

No route accepts a filesystem path.  The backup password is read from the
request body/form, used once, and never written to logs, disk or responses.
The restore destination is chosen by the server under ``~/Ciaobot Restore`` and
is refused if it overlaps the running workspace.  While a backup or restore
runs, ``app.state.server_recovery_busy`` is true so update coordination can wait
instead of racing a portable recovery operation.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any

from starlette.types import Message, Receive, Scope, Send
from starlette.datastructures import FormData
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse

from ciao import server_recovery
from ciao.server_recovery import RecoveryError
from ciao.web.routes_helpers import api_error

logger = logging.getLogger(__name__)

# One backup or restore at a time for the whole process.  A restore also
# consumes a large upload, so overlapping operations are refused with 409
# rather than queued behind a slow download.
_OPERATION_LOCK = asyncio.Lock()

# A half-open connection never reports a disconnect. Each send hands over at
# most 64 KiB, so only a transfer slower than about 1 KiB/s looks stalled.
_SEND_STALL_TIMEOUT_S = 60.0


class _BackupDownload(FileResponse):
    """Keep the update gate closed until the transfer ends, disconnects or stalls."""

    def __init__(self, request: Request, path: Path, **kwargs: Any):
        super().__init__(path, **kwargs)
        self.state = request.app.state
        self.folder = path.parent

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_or_abort(message: Message) -> None:
            await asyncio.wait_for(send(message), _SEND_STALL_TIMEOUT_S)

        try:
            await super().__call__(scope, receive, send_or_abort)
        finally:
            self.state.server_recovery_busy = False
            shutil.rmtree(self.folder, ignore_errors=True)


def _config(request: Request) -> Any:
    return getattr(request.app.state, "config", None)


def _busy_reason(request: Request) -> str:
    """Return a short reason when the engine is not idle, else ""."""
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is not None:
        if getattr(pcm, "update_drain_active", False):
            return "an update is in progress"
        draining = getattr(pcm, "restart_draining", False)
        if draining:
            return "a restart or update is in progress"
        blockers = getattr(pcm, "restart_blockers", None)
        if callable(blockers):
            try:
                if blockers():
                    return "a chat or background task is still running"
            except Exception:  # noqa: BLE001 — fail closed on an idle check error
                return "Ciaobot could not confirm it is idle"
        active = getattr(pcm, "active_chat_ids", None)
        if callable(active):
            try:
                if active():
                    return "a chat is still running"
            except Exception:  # noqa: BLE001
                return "Ciaobot could not confirm it is idle"
    schedules = getattr(request.app.state, "schedule_manager", None)
    if schedules is not None:
        work_count = getattr(schedules, "work_count", None)
        if callable(work_count):
            try:
                if work_count():
                    return "a scheduled task is still running"
            except Exception:  # noqa: BLE001
                return "Ciaobot could not confirm it is idle"
    if getattr(request.app.state, "update_drain_active", False):
        return "an update is in progress"
    move_task = getattr(request.app.state, "workspace_move_task", None)
    if move_task is not None and not getattr(move_task, "done", lambda: True)():
        return "a workspace move is in progress"
    backup_service = getattr(request.app.state, "backup_service", None)
    if backup_service is not None and bool(getattr(backup_service, "running", False)):
        return "the memory backup is running"
    return ""


def _is_idle(request: Request) -> bool:
    return not _busy_reason(request)


def _error(exc: RecoveryError, *, status: int | None = None) -> JSONResponse:
    code = exc.code
    if status is None:
        if code == "busy":
            status = 409
        elif code in {"backup_too_large"}:
            status = 413
        elif code == "unsafe_restore_location":
            status = 400
        elif code == "internal":
            status = 500
        else:
            status = 400
    return JSONResponse({"error": exc.message, "code": code}, status_code=status)


async def _save_upload_limited(upload: Any, dest: Path, limit: int) -> None:
    total = 0
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(dest, flags, 0o600)
    with os.fdopen(fd, "wb") as out:
        while True:
            chunk = await upload.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise RecoveryError(
                    "backup_too_large", "This backup exceeds the 500 MB restore limit."
                )
            out.write(chunk)
        out.flush()
        os.fsync(out.fileno())
    if total == 0:
        raise RecoveryError("invalid_archive", "The uploaded backup file is empty.")


async def server_recovery_status(request: Request) -> JSONResponse:
    """Read-only capability and scope for the Settings recovery card."""
    config = _config(request)
    if config is None:
        return api_error("workspace root is not configured", 500)
    busy = ("another backup or restore is in progress"
            if getattr(request.app.state, "server_recovery_busy", False) else _busy_reason(request))
    scope = {
        "notes": "Configured vault and every registered workspace vault, including separate external vaults.",
        "chat_history": (
            "Ciaobot-owned chat history: active transcripts in the runtime transcripts directory "
            "(normally .runtime/transcripts) and each Logs archive directory (per-workspace and "
            "shared, including Logs/Chats)."
        ),
        "state": "Workspace registry, app settings, schedules, chat/project registry and onboarding state.",
        "assets": "Per-workspace skills, subagents, commands, workspace guide and archived workspaces.",
        "excluded": (
            "Provider credentials and sessions, .env files, secrets, provider mirrors "
            "(.claude/.agents/.opencode/.codex), raw provider SDK sessions, caches, "
            "dependency trees and temporary files."
        ),
    }
    restore_root = server_recovery.default_restore_root()
    return JSONResponse(
        {
            "supported": True,
            "platforms": ["macos", "linux"],
            "busy": bool(busy),
            "busy_reason": busy,
            "restore_root": str(restore_root),
            "min_password_chars": server_recovery.MIN_PASSWORD_CHARS,
            "max_password_chars": server_recovery.MAX_PASSWORD_CHARS,
            "max_archive_bytes": server_recovery.MAX_ARCHIVE_BYTES,
            "backup_suffix": server_recovery.BACKUP_SUFFIX,
            "scope": scope,
        },
        headers={"Cache-Control": "no-store"},
    )


async def server_recovery_backup(request: Request) -> FileResponse | JSONResponse:
    """Create one encrypted backup and stream it as an attachment download.

    Body: exactly ``{"password": "...", "confirm": true}``.  Refused with 409
    while chats, scheduled work, updates or the Git backup hold the install
    busy, so the snapshot is taken against an idle engine.
    """
    config = _config(request)
    if config is None:
        return api_error("workspace root is not configured", 500)
    try:
        body = await request.json()
    except (json.JSONDecodeError, ValueError):
        body = None
    if not isinstance(body, dict) or set(body) != {"password", "confirm"}:
        return api_error(
            'send a JSON object with exactly "password" and "confirm": true', 400
        )
    if body.get("confirm") is not True:
        return api_error(
            "confirm must be true to create a portable backup", 400
        )
    password = body.get("password")
    if not isinstance(password, str):
        return api_error("password is required", 400)
    try:
        server_recovery._validate_password(password)
    except RecoveryError as exc:
        return _error(exc)
    busy = _busy_reason(request)
    if busy:
        return JSONResponse(
            {
                "error": f"Ciaobot is busy: {busy}. Wait until it is idle, then try again.",
                "code": "busy",
            },
            status_code=409,
        )
    if _OPERATION_LOCK.locked() or getattr(request.app.state, "server_recovery_busy", False):
        return JSONResponse(
            {"error": "Another backup or restore is already running.", "code": "busy"},
            status_code=409,
        )
    async with _OPERATION_LOCK:
        request.app.state.server_recovery_busy = True
        streaming = False
        temp_dir: Path | None = None
        try:
            temp_dir = Path(
                tempfile.mkdtemp(prefix="ciaobot-recovery-", dir=server_recovery._private_temp_root())
            )
            temp_dir.chmod(0o700)
            now = server_recovery._utcnow()
            filename = f"ciaobot-backup-{now.strftime('%Y%m%d-%H%M%S')}{server_recovery.BACKUP_SUFFIX}"
            dest = temp_dir / filename
            summary = await asyncio.to_thread(
                server_recovery.create_backup_file,
                config,
                password,
                dest,
                now=now,
                is_idle=lambda: _is_idle(request),
            )
            response = _BackupDownload(
                request,
                dest,
                media_type="application/octet-stream",
                filename=filename,
                headers={
                    "Cache-Control": "no-store",
                    "X-Ciaobot-Backup-Files": str(summary.file_count),
                    "X-Ciaobot-Backup-Bytes": str(summary.total_bytes),
                    "X-Ciaobot-Backup-Created": summary.created_at,
                },
            )
            streaming = True
            temp_dir = None
            return response
        except RecoveryError as exc:
            logger.info("Server backup refused: %s", exc.code)
            return _error(exc)
        except Exception as exc:  # noqa: BLE001 — never echo request data or password
            logger.error("Server backup failed unexpectedly: %s", type(exc).__name__)
            return api_error("Could not create the backup.", 500)
        finally:
            if not streaming:
                request.app.state.server_recovery_busy = False
            if temp_dir is not None:
                shutil.rmtree(temp_dir, ignore_errors=True)


async def server_recovery_restore(request: Request) -> JSONResponse:
    """Restore an uploaded encrypted backup into a fresh separate directory.

    Multipart fields: ``file`` (the ``.ciaobak`` upload), ``password``, and
    ``confirm=true``.  The running workspace is never modified; the response
    carries the restored path and cutover steps.
    """
    config = _config(request)
    if config is None:
        return api_error("workspace root is not configured", 500)
    content_length = request.headers.get("content-length")
    try:
        declared = int(content_length) if content_length else -1
    except ValueError:
        declared = -1
    # The request middleware caps the whole multipart body at ~513 MiB; refuse
    # anything implausibly large before parsing as well.
    if declared <= 0 or declared > server_recovery.MAX_ARCHIVE_BYTES + 8 * 1024 * 1024:
        return JSONResponse(
            {
                "error": "Upload a Ciaobot backup file (maximum 500 MB).",
                "code": "backup_too_large",
            },
            status_code=413,
        )
    try:
        form = await request.form(max_files=1, max_fields=10)
    except Exception:  # noqa: BLE001 — malformed multipart is a client error
        return api_error("Invalid upload form.", 400)
    try:
        return await _restore_form(request, config, form)
    finally:
        await form.close()


async def _restore_form(request: Request, config: Any, form: FormData) -> JSONResponse:
    allowed_fields = {"file", "password", "confirm"}
    if set(form.keys()) - allowed_fields or len(form.multi_items()) != len(form):
        return api_error("Unexpected form field(s).", 400)
    confirm = str(form.get("confirm") or "").strip().lower()
    if confirm != "true":
        return api_error("confirm=true is required to restore a backup", 400)
    password = form.get("password")
    if not isinstance(password, str):
        return api_error("password is required", 400)
    try:
        server_recovery._validate_password(password)
    except RecoveryError as exc:
        return _error(exc)
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        return api_error("Missing file field 'file' (multipart backup upload required).", 400)
    if (_OPERATION_LOCK.locked() or getattr(request.app.state, "server_recovery_busy", False)
            or _busy_reason(request)):
        return JSONResponse(
            {"error": "Wait until Ciaobot is idle to restore a backup.", "code": "busy"},
            status_code=409,
        )
    async with _OPERATION_LOCK:
        request.app.state.server_recovery_busy = True
        temp_dir: Path | None = None
        try:
            temp_dir = Path(
                tempfile.mkdtemp(prefix="ciaobot-restore-", dir=server_recovery._private_temp_root())
            )
            temp_dir.chmod(0o700)
            archive_path = temp_dir / f"upload{server_recovery.BACKUP_SUFFIX}"
            await _save_upload_limited(upload, archive_path, server_recovery.MAX_ARCHIVE_BYTES)
            result = await asyncio.to_thread(
                server_recovery.restore_backup,
                archive_path,
                password,
                config=config,
            )
            return JSONResponse({"ok": True, **result.as_dict()}, headers={"Cache-Control": "no-store"})
        except RecoveryError as exc:
            logger.info("Server restore refused: %s", exc.code)
            return _error(exc)
        except Exception as exc:  # noqa: BLE001 — never echo request data or password
            logger.error("Server restore failed unexpectedly: %s", type(exc).__name__)
            return api_error("Could not restore the backup.", 500)
        finally:
            request.app.state.server_recovery_busy = False
            if temp_dir is not None:
                shutil.rmtree(temp_dir, ignore_errors=True)
