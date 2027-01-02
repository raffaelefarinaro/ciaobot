"""Private AG-UI replay log. One atomic migration snapshot, then one line per batch.

The engine holds the install's instance lock. A single bounded FIFO serializes
reads, writes and resets across brokers and event loops. Only the worker touches
files or incomplete tool arguments.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import stat
import threading
import weakref
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass, field
from io import StringIO
from pathlib import Path
from typing import Any, BinaryIO, Callable

from ciao.async_reads import keyed_lock
from ciao.os_support.private import is_private_descriptor_strict
from ciao.redact import redact_secret_line
from ciao.transcripts import _directory, _durable_directory, _write_atomically


logger = logging.getLogger(__name__)
_managers: weakref.WeakValueDictionary[Path, Any] = weakref.WeakValueDictionary()
_io = ThreadPoolExecutor(max_workers=1, thread_name_prefix="conversation-log")
_guard = threading.Lock()
_slots = threading.BoundedSemaphore(256)
_BATCH_EVENTS = 128
_queued: dict[Path, list[dict]] = {}
_failed: set[Path] = set()
# Batches a full or failing disk refused, oldest first: written before the next access,
# so the history has no gap once there is space. Past the cap the path joins ``_failed``.
_unsaved: dict[Path, list[list[dict]]] = {}
_MAX_UNSAVED_EVENTS = 20_000
_TYPES = {
    "RUN_STARTED", "RUN_FINISHED", "RUN_ERROR", "STEP_STARTED", "STEP_FINISHED",
    "SUBAGENT_STARTED", "SUBAGENT_FINISHED", "SUBAGENT_ERROR",
    "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "TEXT_MESSAGE_CHUNK",
    "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT",
    "REASONING_START", "REASONING_END", "REASONING_MESSAGE_START",
    "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_MESSAGE_CHUNK",
}
_DISPLAY = {
    "ciao.user_echo", "ciao.token_usage", "ciao.tool_denied", "ciao.wake_notice",
    "ciao.prompt_cancelled", "ciao.handover",
}
_PRIVATE = {
    "password", "secret", "accesstoken", "refreshtoken", "token", "apikey", "authorization",
    "authtoken", "clientsecret", "privatekey", "cookie", "rawevent", "forwardedprops",
    "actions", "controls", "permission", "pendingpermission", "pendingquestion", "sendid",
    "credentials", "credential", "secretkey", "passphrase", "passwd", "bearer", "xapikey",
    "sentcontext", "transcriptstart",
}
_DETAILS = {
    "phase", "workflow_tool_use_id", "parent_tool_use_id", "file_touch", "file_touches",
    "shell", "shell_background", "tool_name", "is_error", "background", "subagent_status",
    "exit_code", "output_tail", "shell_id", "shell_pid", "output_path", "schedule", "artifact",
}
_ERROR_DETAILS = _DETAILS | {"effective_model", "sent_at", "completed_at", "duration_ms", "turn_index", "turn_timing"}
_WIRE_IDS = {
    "runId", "threadId", "messageId", "toolCallId", "subagentRunId", "parentMessageId",
    "parentToolCallId", "parentSubagentRunId", "parentRunId",
}
_ID = re.compile(r"[A-Za-z0-9_.:-]{1,256}")
_FIELDS = {
    "type", "timestamp", "threadId", "runId", "parentRunId", "protocolVersion", "messageId",
    "role", "delta", "toolCallId", "toolCallName", "parentMessageId", "content", "subagentRunId",
    "parentSubagentRunId", "parentToolCallId", "stepName", "name", "value", "message", "code",
    "outcome", "result", "usage",
}
_CREDENTIAL = re.compile(
    r"""(?i)(?:\b(?:bearer\s+|sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)"""
    r"""|(?:token|password|secret|api[_-]?key|passwd|cookie|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+"""
)
# Anchor at the delimiter. Looking for a scheme from every word boundary
# repeatedly scans a long hyphenated identifier when it contains no URL.
_USERINFO = re.compile(r"://[^/\s]*@")
_MAX_ARGUMENT_CHARS = 1 << 20
_MAX_PENDING_CALLS = 64
_pending: dict[Path, dict[str, str]] = {}
_JSON_START = re.compile(r'\{(?=\s*("|\Z))')


@dataclass
class _TextState:
    prefix: str = ""
    partial: StringIO = field(default_factory=StringIO)
    depth: int = 0
    quoted: bool = False
    escaped: bool = False
    oversized: bool = False
    waiting_key: bool = False


_contexts: dict[Path, dict[str, _TextState]] = {}


def bind(pcm: Any) -> None:
    """Associate the broker's chat IDs with the install that owns them."""
    with _guard:
        _managers[pcm._config.state_path.parent] = pcm


def _submit(fn: Callable, *args: Any, reserved: bool = False) -> Future:
    """Reads may be refused. Mutations reserve capacity BEFORE taking _guard."""
    slots = _slots
    if not reserved and not slots.acquire(blocking=False):
        raise OSError("conversation log queue full")
    try:
        future = _io.submit(fn, *args)
    except BaseException:
        slots.release()
        raise
    future.add_done_callback(lambda _: slots.release())
    return future


class _BacklogLimit(OSError):
    """The pending batches were discarded at the memory limit."""


class _UnsafeFile(OSError):
    """The descriptor failed the private file checks."""


def _mutation(path: Path, fn: Callable, *args: Any) -> None:
    try:
        fn(*args)
    except Exception as exc:
        # An unsaved batch is retried by the next access; anything else is lost.
        if not (isinstance(exc, OSError) and _unsaved.get(path)):
            _failed.add(path)
        # Never log exception text, filenames or event payloads.
        reason = "os_error" if isinstance(exc, OSError) else "unexpected"
        if isinstance(exc, _BacklogLimit):
            reason = "backlog_limit"
        elif isinstance(exc, _UnsafeFile):
            reason = "unsafe_file"
        code = exc.errno if isinstance(exc, OSError) else None
        logger.error(
            "Could not persist conversation events (%s) reason=%s errno=%s history=%s",
            "OSError" if isinstance(exc, OSError) else "Exception",
            reason, code if type(code) is int else "none",
            "incomplete" if path in _failed else "retry_pending",
        )


def history_key(pcm: Any, chat: Any) -> str:
    project = pcm.get_project(chat.project_id)
    if project is None:
        raise ValueError("Conversation has no workspace")
    config = pcm._config
    workspace = config.workspace(project.workspace)
    lifetime = workspace.lifetime_id if workspace and workspace._lifetime_persisted else ""
    identity = [project.workspace, lifetime, chat.chat_id, chat.created_at]
    if generation := getattr(chat, "conversation_generation", ""):
        identity.append(generation)
    return hashlib.sha256(json.dumps(identity).encode()).hexdigest()


def _path(pcm: Any, chat: Any) -> Path:
    config = pcm._config
    key = history_key(pcm, chat)
    return Path(config.state_path).parent / "conversations" / f"{key}.jsonl"


def forget(pcm: Any, chat: Any) -> None:
    # Capture the old generation now, before the manager resets the chat.
    path = _path(pcm, chat)
    _slots.acquire()
    with _guard:
        _queued.pop(path, None)
        _submit(_mutation, path, _remove, path, reserved=True)


def _remove(path: Path) -> None:
    with keyed_lock(str(path)):
        _indexes.pop(path, None)
        _pending.pop(path, None)
        _contexts.pop(path, None)
        _unsaved.pop(path, None)
        try:
            with _directory(path.parent) as directory:
                os.unlink(path.name, dir_fd=directory)
                os.fsync(directory)
        except FileNotFoundError:
            pass
        _failed.discard(path)


def _clean_json(text: str) -> str:
    """Keep original formatting only when every original field survived."""
    duplicate = False

    def object_pairs(pairs: list[tuple[str, Any]]) -> dict:
        nonlocal duplicate
        obj = dict(pairs)
        duplicate |= len(pairs) != len(obj)
        return obj

    parsed = json.loads(text, object_pairs_hook=object_pairs)
    cleaned = _clean(parsed)
    if duplicate or cleaned != parsed:
        return json.dumps(cleaned, ensure_ascii=False)
    return text


def _clean(value: Any) -> Any:
    if isinstance(value, dict):
        safe = {}
        for key, item in value.items():
            label = str(key).lower().replace("_", "").replace("-", "")
            if label in _PRIVATE or label.endswith(("token", "secret", "password", "apikey")):
                continue
            safe[key] = _clean(item)
        return safe
    if isinstance(value, list):
        return [_clean(v) for v in value]
    if isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            try:
                return _clean_json(value)
            except (ValueError, RecursionError):
                pass
        lines = []
        for line in value.splitlines(keepends=True):
            body = line.rstrip("\r\n")
            # The shared CLI-flag matcher starts at every "--". Do not feed
            # it unbounded runs of repeated flag prefixes.
            if len(body) > 4096 and body.count("--") > 32:
                lines.append("[redacted]" + line[len(body):])
                continue
            # Preserve repeated display glyphs (including long thinking rows).
            scrubbed = (body if len(body) >= 40 and body.count(body[0]) == len(body)
                        else redact_secret_line(_USERINFO.sub("://[redacted]@", body)))
            lines.append(_CREDENTIAL.sub("[redacted]", scrubbed) + line[len(body):])
        return "".join(lines)
    return value


def _structured_text(state: _TextState, text: str) -> str:
    """Withhold JSON objects until complete, tracking nesting across publishes.

    Scan each character once. A quoted brace is data. Oversize and malformed
    objects never fall back to writing unsanitized fragments.
    """
    out: list[str] = []
    pos = 0
    while pos < len(text):
        if state.waiting_key and (rest := text.lstrip()):
            state.waiting_key = False
            if not rest.startswith('"') and not state.oversized:
                # An opening brace at a delta boundary may begin a code block.
                out.append(state.partial.getvalue())
                state.partial = StringIO()
                state.depth = 0
        if not state.depth:
            opening = _JSON_START.search(text, pos)
            if not opening:
                out.append(text[pos:])
                break
            out.append(text[pos:opening.start()])
            pos = opening.start()
            state.waiting_key = not opening[1]
        start = pos
        while pos < len(text):
            char = text[pos]
            pos += 1
            if state.escaped:
                state.escaped = False
            elif state.quoted and char == "\\":
                state.escaped = True
            elif char == '"':
                state.quoted = not state.quoted
            elif not state.quoted:
                if char == "{":
                    state.depth += 1
                elif char == "}":
                    state.depth -= 1
                    if not state.depth:
                        break
        if state.partial.tell() + pos - start > _MAX_ARGUMENT_CHARS:
            state.oversized = True
            state.partial = StringIO()
        if not state.oversized:
            state.partial.write(text[start:pos])
        if not state.depth:
            try:
                out.append(_clean_json(state.partial.getvalue()))
            except (ValueError, RecursionError):
                out.append("[redacted]")
            state.partial = StringIO()
            state.oversized = False
    return "".join(out)


def _stream_text(contexts: dict[str, _TextState], key: str, text: str) -> str:
    """A credential label and its value need not arrive in the same delta."""
    if key not in contexts:
        contexts[key] = _TextState()
    state = contexts[key]
    text = _structured_text(state, text)
    if not text:
        return ""
    prefix = state.prefix
    combined = prefix + text
    cleaned = _clean(combined) if not combined.isdecimal() else combined
    if cleaned != combined:
        # Once a value is being hidden, subsequent fragments must stay hidden
        # until the line ends. Keep no part of that credential in the context.
        state.prefix = "" if combined.endswith(("\n", "\r")) else "Bearer "
        return "[redacted]" if prefix else cleaned
    state.prefix = combined[-128:]
    return text


def _display_events(chat_id: str, events: list[dict], path: Path) -> list[dict]:
    """Never write incomplete argument fragments or provider payload copies.

    Only complete JSON objects reach disk, as one sanitized delta. If a crash
    interrupts a fragmented call, the call remains visible without arguments.
    """
    batch = []
    pending = _pending.setdefault(path, {})
    contexts = _contexts.setdefault(path, {})
    for event in events:
        kind = event.get("type")
        # Keep only the completed boundary. Other status text and control
        # fields must remain ephemeral, even on a compaction notice.
        if kind == "CUSTOM" and event.get("name") == "ciao.status":
            value = event.get("value")
            if not isinstance(value, dict) or value.get("message") != "Compacted context":
                continue
            event = {k: v for k, v in event.items() if k in {"type", "name", "timestamp", "threadId"}}
            event["value"] = {"message": "Compacted context"}
        elif kind not in _TYPES and not (kind == "CUSTOM" and event.get("name") in _DISPLAY):
            continue
        if event.get("threadId", chat_id) != chat_id:
            raise ValueError("Conversation thread mismatch")
        if kind in {"RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"}:
            pending.clear()
            contexts.clear()
        payload = {k: v for k, v in event.items() if k in _FIELDS}
        # Only syntactically valid top-level protocol IDs are exempt from
        # opaque-string detection. Nested user data always traverses _clean.
        for key in _WIRE_IDS.intersection(payload):
            ident = payload[key]
            if not isinstance(ident, str) or not _ID.fullmatch(ident) or _CREDENTIAL.search(ident):
                payload.pop(key)
        call = payload.get("toolCallId", "")
        if kind in {"TOOL_CALL_START", "TOOL_CALL_END"}:
            pending.pop(call, None)
        message = payload.get("messageId", "")
        if kind in {"TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CHUNK",
                    "REASONING_MESSAGE_CHUNK"} and isinstance(event.get("delta"), str):
            payload["delta"] = _stream_text(contexts, message, event["delta"])
            if not payload["delta"]:
                continue
        if kind in {"TEXT_MESSAGE_END", "REASONING_MESSAGE_END"}:
            contexts.pop(message, None)
        if kind == "TOOL_CALL_RESULT" and isinstance(event.get("content"), str):
            payload["content"] = _stream_text(contexts, f"result:{call}", event["content"])
        if kind == "TOOL_CALL_ARGS":
            raw = pending.pop(call, "") + event["delta"]
            if len(raw) > _MAX_ARGUMENT_CHARS:
                continue
            try:
                parsed = json.loads(raw)
            except (ValueError, RecursionError):
                if raw.lstrip().startswith("{") and len(pending) < _MAX_PENDING_CALLS:
                    pending[call] = raw
                continue
            if not isinstance(parsed, dict):
                continue
            payload["delta"] = json.dumps(_clean(parsed), ensure_ascii=False)
        clean = {k: v if k in _WIRE_IDS else _clean(v) for k, v in payload.items()}
        if isinstance(event.get("ciao"), dict):
            allowed = _ERROR_DETAILS if kind == "RUN_ERROR" else _DETAILS
            details = {k: v for k, v in event["ciao"].items() if k in allowed}
            if isinstance(details.get("output_tail"), str):
                details["output_tail"] = _stream_text(contexts, f"shell:{call}", details["output_tail"])
            clean["ciao"] = _clean(details)
        batch.append(clean)
    if not pending:
        _pending.pop(path, None)
    if not contexts:
        _contexts.pop(path, None)
    return batch


def snapshot(chat_id: str, rows: list[dict], start: int = 0) -> dict:
    messages = []
    for index, row in enumerate(rows, start):
        extra = dict(row)
        role = extra.pop("role", "assistant")
        if role not in {"user", "assistant"}:
            extra["role"] = role
            role = "assistant"
        content = extra.pop("content", "")
        messages.append({"id": f"{chat_id}:history:{index}", "role": role,
                         "content": content, "ciao": extra})
    return {"type": "MESSAGES_SNAPSHOT", "messages": messages}


def _migrate(
    pcm: Any, chat: Any, path: Path, directory: int, batch: list[dict], tail: bytes | None = None,
) -> dict:
    from ciao.web.transcript_service import _assemble_chat_messages, _messages_from_archived_transcript

    # Missing, inaccessible or unsafe is distinct from a readable archive
    # with zero visible turns. A pending header is retried only on history
    # reads; the native tail remains appendable while the source is away.
    pending = False
    if chat.archived and chat.archive_path:
        try:
            archive = _messages_from_archived_transcript(pcm, pcm._config, chat)
        except UnicodeDecodeError:
            archive = None
        pending = archive is None
        if archive == []:
            # A zero-byte file during restore is not a complete archive.
            from ciao.web.transcript_service import _read_search_file
            source = pcm._config.workspace_root / chat.archive_path
            pending = not _read_search_file(source, 0)
        rows = [*chat.handover_messages, *(archive or [])]
    else:
        rows = asyncio.run(_assemble_chat_messages(pcm, pcm._config, chat))
    # The handover is published after the manager commits its marker. When
    # this is the very first publish, that marker belongs to the native tail.
    marker = next((e["value"] for e in batch if e.get("name") == "ciao.handover"), None)
    if marker:
        for index in reversed(range(len(rows))):
            row = rows[index]
            if row.get("origin") == "handover" and row.get("content") == marker.get("content"):
                rows = rows[:index]
                break
    # A fast provider may already have journaled the first native turn while
    # this job waited in the FIFO. Keep only the prefix preceding its echo.
    echo = next((e["value"] for e in batch if e.get("name") == "ciao.user_echo"), None)
    if echo and echo.get("turn_index") is not None:
        for index in range(len(chat.handover_messages), len(rows)):
            row = rows[index]
            if (row.get("role") == "user" and row.get("turn_index") == echo["turn_index"]
                    and row.get("content") == echo.get("text")):
                rows = rows[:index]
                break
    event = snapshot(chat.chat_id, _clean(rows))
    if pending:
        event["pendingArchive"] = True
        if tail is not None:
            return event
    _write_atomically(path, json.dumps(event, allow_nan=False) + "\n" + (tail or b"").decode("ascii"), directory)
    return event


def _append_line(handle: BinaryIO, line: bytes) -> int:
    """Append one durable line and return where it starts, or leave the file as it was: a retry must not write it twice.

    Written past the handle's buffer, which would try the refused bytes again on close.
    """
    fd = handle.fileno()
    end = handle.seek(0, os.SEEK_END)
    try:
        written = 0
        while written < len(line):
            written += os.pwrite(fd, line[written:], end + written)
        os.fsync(fd)
    except OSError:
        os.ftruncate(fd, end)
        raise
    return end


def _repair_tail(handle: BinaryIO) -> None:
    end = handle.seek(0, os.SEEK_END)
    if end:
        handle.seek(end - 1)
        if handle.read(1) == b"\n":
            return
    while end:
        start = max(0, end - 4096)
        handle.seek(start)
        newline = handle.read(end - start).rfind(b"\n")
        if newline >= 0:
            handle.truncate(start + newline + 1)
            handle.seek(0, os.SEEK_END)
            return
        end = start
    raise ValueError("Missing conversation snapshot")


@dataclass
class HistoryWindow:
    """Tail page or absolute detail slot. The worker fills in the run range."""
    limit: int
    offset: int
    slot: int | None = None
    first_run: int = 0
    total_runs: int = 0


# Only offsets, never message contents. Owned by the conversation FIFO.
_INDEX_CHATS = 64
_INDEX_RUNS = 8192
_indexes: OrderedDict[Path, tuple[tuple[int, ...], list[tuple[int, int]]]] = OrderedDict()


def _stamp(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _record_starts(starts: list[tuple[int, int]], pos: int, batch: list[dict]) -> None:
    for i, event in enumerate(batch):
        if not starts or event["type"] == "RUN_STARTED":
            starts.append((pos, i))


def _run_window(handle: BinaryIO, path: Path, info: os.stat_result,
                window: HistoryWindow, row_count: int) -> list[list[dict]]:
    cached = _indexes.pop(path, None)
    if cached and cached[0] == _stamp(info):
        starts = cached[1]
    else:
        starts = []
        pos = handle.tell()
        for line in handle:
            if not line.endswith(b"\n"):
                break
            # The writer emits literal ASCII event types. Confirm matches in
            # parsed events: tool output can contain the same string.
            if not starts or b'"RUN_STARTED"' in line:
                _record_starts(starts, pos, json.loads(line))
            pos += len(line)
    if len(starts) <= _INDEX_RUNS:
        _indexes[path] = _stamp(info), starts
        if len(_indexes) > _INDEX_CHATS:
            _indexes.popitem(last=False)
    window.total_runs = len(starts)
    if window.slot is not None:
        start = window.slot - row_count
        end = start + 1
    else:
        end = len(starts) - window.offset
        start = max(0, end - window.limit)
    if start < 0 or start >= len(starts) or end <= start:
        return []
    window.first_run = start
    pos, skip = starts[start]
    stop_pos, stop_index = starts[end] if end < len(starts) else (info.st_size, 0)
    handle.seek(pos)
    runs: list[list[dict]] = []
    while pos < stop_pos or (pos == stop_pos and stop_index):
        line = handle.readline()
        if not line.endswith(b"\n"):
            break
        # A single batch can end one run and start several more.
        stop = stop_index if pos == stop_pos else None
        for event in json.loads(line)[skip:stop]:
            if not runs or event["type"] == "RUN_STARTED":
                runs.append([])
            runs[-1].append(event)
        skip = 0
        pos += len(line)
    return runs


def _access(pcm: Any, chat: Any, path: Path, events: list[dict] | None = None,
            prepare_only: bool = False, window: HistoryWindow | None = None) -> tuple[list[dict], list[list[dict]]]:
    if events is not None:
        with _guard:
            if _queued.get(path) is events:
                del _queued[path]
    elif path in _failed:
        raise OSError("Incomplete conversation history after a write failure")
    with keyed_lock(str(path)):
        if pcm.get_chat(chat.chat_id) is not chat or _path(pcm, chat) != path:
            return [], []
        batch = _display_events(chat.chat_id, events, path) if events else []
        if events and not batch:
            return [], []
        if batch and path not in _failed:
            backlog = _unsaved.setdefault(path, [])
            if sum(map(len, backlog)) + len(batch) > _MAX_UNSAVED_EVENTS:
                del _unsaved[path]
                raise _BacklogLimit("Too many unsaved conversation events")
            backlog.append(batch)
        elif batch:
            # Already incomplete: keep the later events, but never claim the history is whole.
            _unsaved[path] = [batch]
        backlog = _unsaved.get(path, [])
        if not path.parent.exists():
            _durable_directory(path.parent)
        with _directory(path.parent) as directory:
            flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
            migrated = False
            try:
                fd = os.open(path.name, flags, dir_fd=directory)
            except FileNotFoundError:
                _migrate(pcm, chat, path, directory, [event for part in backlog for event in part])
                migrated = True
                fd = os.open(path.name, flags, dir_fd=directory)
            with os.fdopen(fd, "r+b") as handle:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not is_private_descriptor_strict(fd):
                    raise _UnsafeFile("Unsafe conversation file")
                try:
                    while backlog:
                        _repair_tail(handle)
                        pos = _append_line(handle, json.dumps(backlog[0], allow_nan=False).encode() + b"\n")
                        saved = backlog.pop(0)
                        # A read can follow in this same call, so `info` must describe the file as written.
                        before, info = info, os.fstat(fd)
                        cached = _indexes.get(path)
                        if cached and cached[0] == _stamp(before):
                            _record_starts(cached[1], pos, saved)
                            if len(cached[1]) <= _INDEX_RUNS:
                                _indexes[path] = _stamp(info), cached[1]
                            else:
                                del _indexes[path]
                except OSError as exc:
                    # Readers see this error: keep the system's text, which can name a path, out of it.
                    raise OSError(exc.errno, "Could not save the pending conversation events") from None
                _unsaved.pop(path, None)
                if prepare_only or batch:
                    return [], []
                handle.seek(0)
                first = json.loads(handle.readline())
                if first["type"] != "MESSAGES_SNAPSHOT":
                    raise ValueError("Invalid conversation snapshot")
                if first.get("pendingArchive") and not migrated and chat.archived and chat.archive_path:
                    start = handle.tell()
                    tail = handle.read()
                    first = _migrate(pcm, chat, path, directory, batch, tail[:tail.rfind(b"\n") + 1])
                    handle.seek(start)
                rows = [{"role": m["role"], "content": m["content"], **m["ciao"]}
                        for m in first["messages"]]
                if window is not None:
                    selected = _run_window(handle, path, info, window, len(rows))
                    live = window.first_run + len(selected) == window.total_runs
                    _close_interrupted_runs(selected, chat.chat_id, pcm._broker.get(chat.chat_id) if live else None)
                    return rows, selected
                runs: list[list[dict]] = []
                for line in handle:
                    if not line.endswith(b"\n"):
                        break
                    for event in json.loads(line):
                        if event["type"] == "RUN_STARTED" or not runs:
                            runs.append([])
                        runs[-1].append(event)
                _close_interrupted_runs(runs, chat.chat_id, pcm._broker.get(chat.chat_id))
                return rows, runs


def append_events(chat_id: str, events: list[dict]) -> None:
    """Queue a private copy before fanout. Reads and resets seal the current batch."""
    if not events:
        return
    with _guard:
        owners = [(pcm, chat) for pcm in list(_managers.values())
                  if (chat := pcm.get_chat(chat_id)) is not None]
        if len(owners) > 1:
            raise ValueError("Ambiguous conversation owner")
        if not owners or owners[0][1].archived:
            return
        pcm, chat = owners[0]
        path = _path(pcm, chat)
    copied = deepcopy(events)
    with _guard:
        batch = _queued.get(path)
        if batch is not None and len(batch) + len(events) <= _BATCH_EVENTS:
            batch.extend(copied)
            return
    # The synchronous broker has no await point. When even coalescing
    # cannot admit this publish, apply backpressure outside the queue lock.
    _slots.acquire()
    with _guard:
        _submit(_mutation, path, _access, pcm, chat, path, copied, reserved=True)
        _queued[path] = copied


def _close_interrupted_runs(runs: list[list[dict]], chat_id: str, stream: Any) -> None:
    # A process crash can strand partial text in the reducer's stream buffer.
    # Flush interrupted runs for replay only; the broker owns the active tail.
    for run in runs:
        if run[0]["type"] != "RUN_STARTED" or any(
            event["type"] in {"RUN_FINISHED", "RUN_ERROR"} for event in run
        ):
            continue
        if run is runs[-1] and stream is not None and not stream.done:
            continue
        run.append({
            "type": "RUN_FINISHED", "threadId": chat_id, "runId": run[0]["runId"],
            "outcome": {"type": "cancelled"}, "result": {"stopped": True},
        })


async def history(pcm: Any, chat: Any, window: HistoryWindow | None = None) -> tuple[list[dict], list[list[dict]]]:
    path = _path(pcm, chat)
    with _guard:
        _queued.pop(path, None)
        future = _submit(_access, pcm, chat, path, None, False, window)
    rows, runs = await asyncio.wrap_future(future)
    return rows, runs


async def prepare(pcm: Any, chat: Any) -> None:
    """Finish initial migration before dispatch can mutate provider history."""
    path = _path(pcm, chat)

    def enqueue() -> Future:
        # Keep reservation and submission together: even cancellation during
        # saturation must not leak a semaphore slot.
        _slots.acquire()
        with _guard:
            _queued.pop(path, None)
            return _submit(_access, pcm, chat, path, None, True, reserved=True)

    future = await asyncio.to_thread(enqueue)
    await asyncio.wrap_future(future)


async def flush() -> None:
    """Wait for previously queued operations across all chats."""
    with _guard:
        _queued.clear()
        future = _submit(lambda: None)
    await asyncio.wrap_future(future)
