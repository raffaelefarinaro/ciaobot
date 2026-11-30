"""Rotating engine error log and launchd service log maintenance."""

from __future__ import annotations

import asyncio
import logging
import logging.handlers
import re
from collections import deque
from datetime import datetime
from pathlib import Path

logger = logging.getLogger(__name__)

ERROR_LOG_NAME = "server_errors.log"
ERROR_LOG_MAX_BYTES = 5 * 1024 * 1024  # 5 MB
ERROR_LOG_BACKUP_COUNT = 3

SERVICE_STDERR_LOG_NAME = "ciao.stderr.log"
SERVICE_LOG_NAMES = ("ciao.stdout.log", SERVICE_STDERR_LOG_NAME, "ciao.menubar.stdout.log", "ciao.menubar.stderr.log")
SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024
SERVICE_LOG_KEEP_BYTES = 1024 * 1024


def cap_service_logs(runtime_dir: Path, *, max_bytes: int = SERVICE_LOG_MAX_BYTES, keep_bytes: int = SERVICE_LOG_KEEP_BYTES) -> list[str]:
    """Bound append-only launchd logs without moving their open files."""
    capped = []
    for name in SERVICE_LOG_NAMES:
        path = runtime_dir / name
        try:
            if not path.is_file() or path.stat().st_size <= max_bytes:
                continue
            with path.open("rb") as log:
                log.seek(-keep_bytes, 2)
                data = log.read(keep_bytes)
            newline = data.find(b"\n")
            if 0 <= newline < len(data) - 1:
                data = data[newline + 1:]
            header = f"[log truncated by ciaobot: kept the most recent {len(data)} bytes]\n".encode()
            path.write_bytes(header + data)
            capped.append(name)
        except OSError:
            logger.warning("Could not cap service log %s", path, exc_info=True)
    return capped


def setup_error_logging(workspace_root: Path) -> None:
    """Attach a rotating file handler for ERROR+ to the root logger."""
    log_dir = workspace_root / ".runtime"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / ERROR_LOG_NAME

    root = logging.getLogger()
    # Guard against duplicate handlers on reload / multiple calls
    for h in root.handlers:
        if isinstance(h, logging.handlers.RotatingFileHandler) and getattr(h, "baseFilename", "") == str(log_path):
            return

    handler = logging.handlers.RotatingFileHandler(
        log_path,
        maxBytes=ERROR_LOG_MAX_BYTES,
        backupCount=ERROR_LOG_BACKUP_COUNT,
    )
    handler.setLevel(logging.ERROR)
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )
    root.addHandler(handler)


def _is_benign_sdk_write_error(exc: BaseException | None) -> bool:
    """True for the Claude Agent SDK's harmless closed-transport write error.

    The SDK answers control requests (permission / hook callbacks) on
    fire-and-forget tasks it owns. When the CLI subprocess transport has
    already closed, ``Query._handle_control_request`` raises
    ``CLIConnectionError('ProcessTransport is not ready for writing')`` on both
    the success and the error write path. Matched by type name + message so we
    don't have to import the SDK here.
    """
    if exc is None:
        return False
    if type(exc).__name__ != "CLIConnectionError":
        return False
    return "not ready for writing" in str(exc).lower()


def install_asyncio_noise_filter() -> None:
    """Demote a known-benign orphaned-task error out of ``server_errors.log``.

    Nobody awaits the SDK's control-request task, so when it dies on a closed
    transport asyncio's default handler logs it at ERROR ("Task exception was
    never retrieved") — flooding the error log even though the visible turn
    already completed fine. Install a loop exception handler that demotes just
    that signature to debug and delegates everything else to the previous
    handler. Requires a running loop. See issue #163.
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    previous = loop.get_exception_handler()

    def handler(loop: asyncio.AbstractEventLoop, context: dict) -> None:
        if _is_benign_sdk_write_error(context.get("exception")):
            logger.debug(
                "Suppressed benign Claude SDK control-task error: %s",
                context.get("exception"),
            )
            return
        if previous is not None:
            previous(loop, context)
        else:
            loop.default_exception_handler(context)

    loop.set_exception_handler(handler)


def tail_error_log(workspace_root: Path, lines: int = 200) -> str:
    """Return the last *lines* of the error log, or an empty string."""
    return _tail_log(workspace_root / ".runtime" / ERROR_LOG_NAME, lines)


# A record starts with the handler's own format, "%(asctime)s %(levelname)s
# %(name)s: %(message)s". Only ERROR and CRITICAL reach this file, so every other
# line after a record is part of that record (its traceback or continuation).
_ERROR_RECORD_START = re.compile(
    r"^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:[,.]\d+)?)? (?:ERROR|CRITICAL) "
)


def split_error_records(text: str) -> list[str]:
    """Group error-log text into records: an ERROR line plus its continuation lines.

    A file can open with continuation lines whose header is gone; they form one
    leading record, so nothing is silently dropped. Blank-only groups are not
    records.
    """
    grouped: list[list[str]] = []
    for line in text.splitlines(keepends=True):
        if not grouped or _ERROR_RECORD_START.match(line):
            grouped.append([line])
        else:
            grouped[-1].append(line)
    records = ["".join(group) for group in grouped]
    return [record for record in records if record.strip()]


_RECORD_TIME = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")


def record_time(record: str) -> datetime | None:
    """The local wall-clock time a record was logged at (``%(asctime)s``), or ``None``."""
    match = _RECORD_TIME.match(record)
    if match is None:
        return None
    try:
        return datetime.strptime(match.group(1), "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None


def tail_error_records(
    workspace_root: Path, records: int = 200, *, since: datetime | None = None
) -> str:
    """Return the last *records* error records (not physical lines), or an empty string.

    Used by the runtime issue report, so its cap and its count both name the
    same unit: a traceback is one record however many lines it runs to.

    ``since`` (timezone-aware) keeps only records logged at or after it, before the cap is
    applied. The log stamps local time, so the floor is compared in local time. A record whose
    time cannot be read cannot be shown to be newer, so it is left out.
    """
    try:
        text = (workspace_root / ".runtime" / ERROR_LOG_NAME).read_text(
            encoding="utf-8", errors="replace"
        )
    except OSError:
        return ""
    kept = split_error_records(text)
    if since is not None:
        floor = since.astimezone().replace(tzinfo=None)
        kept = [r for r in kept if (when := record_time(r)) is not None and when >= floor]
    return "".join(kept[-max(1, records):])


def tail_service_log(workspace_root: Path, lines: int = 200) -> str:
    """Last *lines* of the service's stderr log (macOS LaunchAgent / Windows service), or "".

    A Linux service logs to journald, so this is empty there.
    """
    return _tail_log(workspace_root / ".runtime" / SERVICE_STDERR_LOG_NAME, lines)


def _tail_log(log_path: Path, lines: int) -> str:
    try:
        with log_path.open("r", encoding="utf-8", errors="replace") as f:
            last = deque(f, maxlen=max(1, lines))
        return "".join(last)
    except OSError:
        return ""


def clear_error_log(workspace_root: Path) -> None:
    """Truncate the error log so the next week starts fresh."""
    log_path = workspace_root / ".runtime" / ERROR_LOG_NAME
    try:
        log_path.write_text("", encoding="utf-8", newline="")
    except OSError:
        pass
