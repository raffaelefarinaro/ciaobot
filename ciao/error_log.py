"""Dedicated error and debug log files for the server.

Two RotatingFileHandlers are wired into the root logger:

- ``server_errors.log`` always receives every ERROR+ record. A schedule can
  tail the file, feed it to an error-triage automation, and clear it after a
  successful run.
- ``server_debug.log`` receives everything DEBUG+ when the log level setting
  (Settings → General → Engine maintenance → Diagnostics) is ``debug``, giving verbose runtime detail (provider stderr noise, lifecycle
  events) that survives console rotation and is surfaced through the debug
  issue report so the agent can inspect its own behavior.
"""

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

DEBUG_LOG_NAME = "server_debug.log"
DEBUG_LOG_MAX_BYTES = 10 * 1024 * 1024  # 10 MB
DEBUG_LOG_BACKUP_COUNT = 2

# Third-party loggers pinned to INFO even when the log level is DEBUG.
# httpcore: connection-pool traces that drown Ciaobot's own debug records
# (noise only, it logs no header values). websockets: at DEBUG it logs every
# handshake header line, including the session cookie. uvicorn already hands
# its own logger to websockets, which main.py keeps at INFO; the pin guards
# against a future uvicorn that stops doing so.
QUIET_AT_DEBUG = ("httpcore", "websockets")


def quiet_third_party_debug_loggers() -> None:
    """Pin the QUIET_AT_DEBUG logger families to INFO."""
    for name in QUIET_AT_DEBUG:
        logging.getLogger(name).setLevel(logging.INFO)


def resolve_log_level(raw: str) -> int:
    """Resolve the effective root-logger level from the log level setting.

    Accepts standard level names (case-insensitive) or numeric values;
    anything unrecognized falls back to INFO with a warning so a typo can
    never silence or flood logging by accident.
    """
    raw = (raw or "").strip()
    if not raw:
        return logging.INFO
    if raw.isdigit():
        return int(raw)
    resolved = logging.getLevelName(raw.upper())
    if isinstance(resolved, int):
        return resolved
    logger.warning(
        "Unrecognized log level %r; falling back to INFO", raw
    )
    return logging.INFO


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


def setup_debug_logging(workspace_root: Path, level: int) -> None:
    """Attach a rotating DEBUG file handler when verbose logging is enabled.

    A no-op unless ``level`` (the resolved log level setting, default INFO) is
    DEBUG or finer, so default installs keep exactly today's behavior.
    """
    effective = level
    if effective > logging.DEBUG:
        return

    root = logging.getLogger()
    if root.level > effective:
        root.setLevel(effective)

    log_dir = workspace_root / ".runtime"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / DEBUG_LOG_NAME
    for h in root.handlers:
        if isinstance(h, logging.handlers.RotatingFileHandler) and getattr(h, "baseFilename", "") == str(log_path):
            return

    handler = logging.handlers.RotatingFileHandler(
        log_path,
        maxBytes=DEBUG_LOG_MAX_BYTES,
        backupCount=DEBUG_LOG_BACKUP_COUNT,
    )
    handler.setLevel(logging.DEBUG)
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )
    root.addHandler(handler)
    logger.info("Debug logging enabled (%s)", log_path)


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


def tail_debug_log(workspace_root: Path, lines: int = 200) -> str:
    """Return the last *lines* of the debug log, or an empty string.

    Empty unless the debug log level produced a log this session.
    """
    return _tail_log(workspace_root / ".runtime" / DEBUG_LOG_NAME, lines)


SERVICE_STDERR_LOG_NAME = "ciao.stderr.log"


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
